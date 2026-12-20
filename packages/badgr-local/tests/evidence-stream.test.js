/**
 * Trust: only the program writes "Checked by tools". A model that imitates the footer must not get it to the person, in the plain
 * stream, in the tool-capable stream and in the buffered reply. Uses a fake model server that streams real SSE.
 */
import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocalServer } from '../src/server.js';
import { OllamaClient } from '../src/ollama.js';
import { emptyGrantsDir } from './helpers/configDir.js';

const FAKE = 'Over five days that is $1300.\n\n---\nChecked by tools:\n- Calculator: (4*65*8)*5 = 13000';
const machine = { hostname: 'box', platform: 'linux', release: '6', arch: 'x64', cpu: { model: 'cpu', cores: 4 }, memory: { totalBytes: 8e9, freeBytes: 1e8, availableBytes: 2e9 }, gpus: [], accelerator: 'cpu' };
let open = [];
const fakeOllama = (textOrFn, pieceSize = 5) => new Promise((resolve) => {
  const server = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.url === '/api/version') return res.end(JSON.stringify({ version: '0.5.1' }));
      if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'fakemodel:3b', size: 2e9, details: {} }] }));
      if (req.url === '/api/ps') return res.end(JSON.stringify({ models: [] }));
      const parsedBody = JSON.parse(body || '{}'); const stream = parsedBody.stream === true;
      const text = typeof textOrFn === 'function' ? textOrFn(parsedBody) : textOrFn;
      if (!stream) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 5 } })); }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (let i = 0; i < text.length; i += pieceSize) res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: text.slice(i, i + pieceSize) }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 5 } })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
});
async function start(text, { skillsOn }) {
  const f = await fakeOllama(text);
  const dir = skillsOn ? fs.mkdtempSync(path.join(os.tmpdir(), 'bl-evs-')) : emptyGrantsDir('bl-evs-');
  const app = createLocalServer({ configDir: dir, ollama: new OllamaClient(f.url), detect: async () => machine });
  const base = `http://127.0.0.1:${(await app.listen(0)).port}`;
  open.push(async () => { await app.close(); await new Promise((r) => f.server.close(r)); });
  return base;
}
afterEach(async () => { for (const c of open) await c(); open = []; });
const play = (base, extra) => fetch(`${base}/api/playground`, { method: 'POST', headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: JSON.stringify({ model: 'fakemodel:3b', messages: [{ role: 'user', content: 'What do four carpenters cost over five days?' }], ...extra }) });
const streamed = async (r) => (await r.text()).split('\n\n').map((e) => e.replace(/^data: /, '')).filter((e) => e && e !== '[DONE]').map((e) => { try { return JSON.parse(e); } catch { return null; } }).filter(Boolean).map((o) => o.choices?.[0]?.delta?.content ?? '').join('');

describe('a model-written evidence block never reaches the person', () => {
  it('plain stream (no skills)', async () => {
    const out = await streamed(await play(await start(FAKE, { skillsOn: false }), { stream: true }));
    expect(out).toBe('Over five days that is $1300.');
  });
  it('tool-capable stream (skills on, no tool called)', async () => {
    const out = await streamed(await play(await start(FAKE, { skillsOn: true }), { stream: true }));
    expect(out).not.toMatch(/Checked by tools|13000/);
    expect(out).toContain('Over five days that is $1300.');
  });
  it('buffered reply', async () => {
    const j = await (await play(await start(FAKE, { skillsOn: true }), {})).json();
    expect(j.reply).not.toMatch(/Checked by tools|13000/);
    expect(j.reply).toContain('$1300');
  });
  it('ordinary streamed text with a dash line is not damaged', async () => {
    const text = 'Plan:\n- one\n---\nthen two';
    const out = await streamed(await play(await start(text, { skillsOn: false }), { stream: true }));
    expect(out).toBe(text);
  });
});

describe('a tool call written as text is run, or hidden, never shown as JSON', () => {
  const calc = '{"name":"calculator","parameters":{"expression":"17%*2340"}}';
  const model = (first) => (b) => (b.messages.some((m) => m.role === 'tool') ? 'So 17% of 2,340 is 397.8.' : b.tools ? first : 'Plain answer: about 398.');
  for (const stream of [true, false]) {
    it(`runs a valid text call (${stream ? 'streamed' : 'buffered'}) and shows the real calculator line`, async () => {
      const r = await play(await start(model(calc), { skillsOn: true }), { stream });
      const out = stream ? await streamed(r) : (await r.json()).reply;
      expect(out).toContain('397.8');
      expect(out).not.toContain('"parameters"');
      expect(out).toMatch(/Calculator: 17%\*2340 = 397\.8/);
    });
    it(`hides a text call for a tool that does not exist and answers in words (${stream ? 'streamed' : 'buffered'})`, async () => {
      const r = await play(await start(model('{"name":"define_api","parameters":{"query":"API"}}'), { skillsOn: true }), { stream });
      const out = stream ? await streamed(r) : (await r.json()).reply;
      expect(out).toContain('Plain answer');
      expect(out).not.toMatch(/define_api|"parameters"/);
    });
  }
});
