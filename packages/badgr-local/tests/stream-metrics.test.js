/** Regression: a streamed reply on the automatic-skills path must record time to first word and speed, never null. */
import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import { createLocalServer } from '../src/server.js';
import { OllamaClient } from '../src/ollama.js';
import { emptyGrantsDir } from './helpers/configDir.js';

const machine = { hostname: 'box', platform: 'linux', release: '6', arch: 'x64', cpu: { model: 'cpu', cores: 4 }, memory: { totalBytes: 16e9, freeBytes: 4e9 }, gpus: [], accelerator: 'none' };
const sse = (o) => `data: ${JSON.stringify(o)}\n\n`;
let engine, app;
afterEach(async () => { await app?.close(); await new Promise((r) => engine?.close(r)); });

describe('streamed requests record real speed', () => {
  it('records time to first word and tokens per second for an automatic-skills stream', async () => {
    engine = http.createServer((req, res) => {
      req.resume();
      req.on('end', async () => {
        if (req.url !== '/v1/chat/completions') { res.writeHead(404); return res.end('{}'); }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        await new Promise((r) => setTimeout(r, 40));
        for (const w of ['Hello', ' from', ' this', ' computer']) { res.write(sse({ choices: [{ delta: { content: w }, finish_reason: null }] })); await new Promise((r) => setTimeout(r, 30)); }
        res.write(sse({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 4 } }));
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise((r) => engine.listen(0, '127.0.0.1', r));
    app = createLocalServer({ configDir: emptyGrantsDir('badgr-local-sm-'), ollama: new OllamaClient(`http://127.0.0.1:${engine.address().port}`), detect: async () => machine });
    const base = `http://127.0.0.1:${(await app.listen(0)).port}`;
    const H = { 'x-badgr-local': '1', 'content-type': 'application/json' };
    await fetch(`${base}/api/settings`, { method: 'PUT', headers: H, body: JSON.stringify({ searxngUrl: 'http://127.0.0.1:9' }) });
    await fetch(`${base}/api/capabilities/web_search/enable`, { method: 'POST', headers: H });
    const key = (await (await fetch(`${base}/api/clients`, { method: 'POST', headers: H, body: JSON.stringify({ label: 'App' }) })).json()).key;
    const r = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'llama3.2:3b', stream: true, messages: [{ role: 'user', content: 'What is the latest news today on the web?' }] }) });
    expect(await r.text()).toContain('Hello');
    await new Promise((r2) => setTimeout(r2, 100));
    const log = await (await fetch(`${base}/api/requests`, { headers: H })).json();
    const e = log.entries[0];
    expect(e.httpStatus).toBe(200);
    expect(e.ttftMs).toBeGreaterThan(0);
    expect(e.decodeTokensPerSecond).toBeGreaterThan(0);
  });
});
