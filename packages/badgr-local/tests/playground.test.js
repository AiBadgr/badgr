/**
 * The Playground: chat with a local model, optionally with Search or Research. Local and free, never the paid backup,
 * and the toggles never change which skills the user has turned on.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocalServer } from '../src/server.js';
import { OllamaClient } from '../src/ollama.js';
import { emptyGrantsDir } from './helpers/configDir.js';

function listen(handler) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const call = { url: req.url, body: body ? JSON.parse(body) : null };
      calls.push(call);
      const [status, obj] = handler(call);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, calls, url: `http://127.0.0.1:${server.address().port}` })));
}

const msg = (content, tool_calls) => ({ choices: [{ message: { role: 'assistant', content, ...(tool_calls ? { tool_calls } : {}) }, finish_reason: tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 8 } });
const searchCall = [{ id: 'call_1', type: 'function', function: { name: 'web_search', arguments: JSON.stringify({ query: 'RTX 4090 rental prices' }) } }];
const machine = { hostname: 'box', platform: 'darwin', release: '24', arch: 'arm64', cpu: { model: 'cpu', cores: 4 }, memory: { totalBytes: 8e9, freeBytes: 1e8, availableBytes: 2e9 }, gpus: [], accelerator: 'apple-silicon' };

let ollama, searx, backup, app, base, script, psModels;
const mgmt = (p, { method = 'GET', body } = {}) => fetch(base + p, { method, headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
const play = (body) => mgmt('/api/playground', { method: 'POST', body });
const ask = (extra = {}) => play({ model: 'qwen2.5:3b', messages: [{ role: 'user', content: 'Find RTX 4090 prices.' }], ...extra });
const chatCalls = () => ollama.calls.filter((c) => c.url === '/v1/chat/completions');

beforeEach(async () => {
  let n = 0;
  psModels = [];
  script = (i) => (i === 0 ? [200, msg('', searchCall)] : [200, msg('Prices start near $0.40 per hour, per https://a.example/x.')]);
  ollama = await listen((c) => {
    if (c.url === '/v1/chat/completions') return script(n++, c.body);
    if (c.url === '/api/version') return [200, { version: '0.5.1' }];
    if (c.url === '/api/tags') return [200, { models: [{ name: 'qwen2.5:3b', size: 2e9, details: {} }] }];
    if (c.url === '/api/ps') return [200, { models: psModels }];
    return [404, {}];
  });
  searx = await listen(() => [200, { results: [{ title: 'GPU prices', url: 'https://a.example/x', content: 'RTX 4090 from $0.40/hr' }] }]);
  backup = await listen(() => [200, { choices: [{ message: { role: 'assistant', content: 'PAID BACKUP' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }]);
  const dir = emptyGrantsDir('badgr-local-skills-');
  app = createLocalServer({ configDir: dir, ollama: new OllamaClient(ollama.url), detect: async () => machine });
  base = `http://127.0.0.1:${(await app.listen(0)).port}`;
});
afterEach(async () => {
  await app.close();
  for (const s of [ollama, searx, backup]) await new Promise((r) => s.server.close(r));
});


describe('Playground tab', () => {
  it('is the main part of AI API: automatic tools with no Search or Research toggles, the metrics line, and it does not auto-refresh while typing', async () => {
    const html = await (await fetch(base + '/')).text();
    expect(html).toContain("{ id: 'chat', load: chatNodes }");                 // no `every`: it never refreshes on a timer
    const ui = html.slice(html.indexOf('function renderPlayground'), html.indexOf('function renderModels'));
    for (const text of ['Tools: ', 'Automatic', '+ New chat', 'Send', '/api/playground', 's latency', 's first token', ' tok/s', 'Active model']) expect(ui).toContain(text);
    expect(ui).not.toContain("id: 'play-search'");
    expect(ui).not.toContain("id: 'play-research'");
    expect(ui).not.toMatch(/search: play\./);                                // no flags are sent: the server chooses skills itself
    expect(html).toContain('no API usage charges');
  });
});

describe('POST /api/playground', () => {
  it('chats with a local model with no tools and reports local, free', async () => {
    script = () => [200, msg('Hello there.')];
    const j = await (await ask()).json();
    expect(j).toMatchObject({ reply: 'Hello there.', route: 'local', costUsd: 0, toolCalls: 0, skills: [] });
    expect(chatCalls()[0].body.tools).toBeUndefined();
  });

  it('validates the model and the message', async () => {
    expect((await play({ model: '../bad', messages: [{ role: 'user', content: 'hi' }] })).status).toBe(400);
    expect((await play({ model: 'qwen2.5:3b', messages: [] })).status).toBe(400);
    expect((await play({ model: 'qwen2.5:3b', messages: [{ role: 'assistant', content: 'hi' }] })).status).toBe(400);
    expect((await play({ model: 'qwen2.5:3b', messages: [{ role: 'user', content: '   ' }] })).status).toBe(400);
    expect(chatCalls()).toHaveLength(0);
  });

  it('keeps the conversation history', async () => {
    script = () => [200, msg('ok')];
    await ask({ messages: [{ role: 'user', content: 'one' }, { role: 'assistant', content: 'two' }, { role: 'user', content: 'three' }] });
    expect(chatCalls()[0].body.messages.map((m) => m.content)).toEqual(['one', 'two', 'three']);
  });

  it('sizes the history to the loaded model\'s own context window, keeping the newest turn', async () => {
    script = () => [200, msg('ok')];
    // 4096 tokens: a quarter-or-3072 reserve leaves 3,072 characters of history.
    psModels = [{ name: 'qwen2.5:3b', size: 2e9, context_length: 4096 }];
    const turns = Array.from({ length: 13 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `turn ${i} ` + 'z'.repeat(590) }));
    await ask({ messages: turns });
    const sent = chatCalls()[0].body.messages.filter((m) => m.role !== 'system');
    expect(sent.reduce((n, m) => n + m.content.length, 0)).toBeLessThanOrEqual(3072);
    expect(sent.length).toBeLessThan(13);
    expect(sent[sent.length - 1].content.startsWith('turn 12 ')).toBe(true);
  });

  it('uses the fixed budget when the model is not loaded or reports no window', async () => {
    script = () => [200, msg('ok')];
    const turns = Array.from({ length: 13 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `turn ${i} ` + 'z'.repeat(590) }));
    await ask({ messages: turns });
    expect(chatCalls()[0].body.messages.filter((m) => m.role !== 'system')).toHaveLength(13);
  });

  it('search uses the turned-on web search tool and says it ran', async () => {
    await mgmt('/api/settings', { method: 'PUT', body: { searxngUrl: searx.url } });
    await mgmt('/api/capabilities/web_search/enable', { method: 'POST' });
    const j = await (await ask({ search: true })).json();
    expect(j.reply).toContain('$0.40');
    expect(j.skills).toEqual([expect.objectContaining({ name: 'web_search', ok: true })]);
    expect(searx.calls).toHaveLength(1);
    expect(chatCalls()[0].body.tools.map((t) => t.function.name)).toEqual(['web_search']);
  });

  it('asks to turn the tool on instead of silently enabling it, and sends nothing to the model', async () => {
    const r = await ask({ search: true });
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ code: 'capability_off', capability: 'web_search' });
    expect(chatCalls()).toHaveLength(0);
    const caps = await (await mgmt('/api/capabilities')).json();
    expect(caps.capabilities.find((c) => c.id === 'web_search').enabled).toBe(false);
  });

  it('research offers search and the page reader with a research instruction, and not other tools', async () => {
    await mgmt('/api/settings', { method: 'PUT', body: { searxngUrl: searx.url } });
    await mgmt('/api/capabilities/web_search/enable', { method: 'POST' });
    await mgmt('/api/capabilities/web_read_page/enable', { method: 'POST' });
    script = () => [200, msg('done')];
    await ask({ research: true });
    const b = chatCalls()[0].body;
    expect(b.tools.map((t) => t.function.name).sort()).toEqual(['web_read_page', 'web_search']);
    expect(b.messages[0].role).toBe('system');
    expect(b.messages[0].content).toMatch(/source/i);
  });

  it('research needs both tools on', async () => {
    await mgmt('/api/capabilities/web_search/enable', { method: 'POST' });
    const r = await ask({ research: true });
    expect(r.status).toBe(409);
    expect((await r.json()).capability).toBe('web_read_page');
  });

  it('search does not expose other turned-on tools to the model', async () => {
    await mgmt('/api/capabilities/web_search/enable', { method: 'POST' });
    await mgmt('/api/capabilities/web_read_page/enable', { method: 'POST' });
    script = () => [200, msg('done')];
    await ask({ search: true });
    expect(chatCalls()[0].body.tools.map((t) => t.function.name)).toEqual(['web_search']);
  });

  it('works with no account and no internet beyond the local model when no tool is used', async () => {
    script = () => [200, msg('offline answer')];
    expect((await (await ask()).json()).reply).toBe('offline answer');
  });

  it('never uses the paid backup, even when it is set up and the local model fails', async () => {
    await mgmt('/api/settings', { method: 'PUT', body: { fallback: { enabled: true, baseUrl: `${backup.url}/v1`, model: 'big', inputUsdPerMTok: 1, outputUsdPerMTok: 2, monthlyCapUsd: 5, maxOutputTokens: 100 } } });
    script = () => [503, { error: 'down' }];
    const r = await ask();
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(backup.calls).toHaveLength(0);
  });

  it('is logged as a Playground request', async () => {
    script = () => [200, msg('hi')];
    await ask();
    const { entries } = await (await mgmt('/api/requests')).json();
    expect(entries[0]).toMatchObject({ client: 'Badgr Local Playground', status: 'ok', route: 'local' });
  });
});

describe('long requests: speed, stopping and the deadline', () => {
  it('returns the measured speed of the answer and never estimates what it cannot measure', async () => {
    script = () => [200, msg('A short answer.')];
    const j = await (await ask()).json();
    expect(j.model).toBe('qwen2.5:3b');
    expect(j.perf.latencyMs).toBeGreaterThanOrEqual(0);
    expect(j.perf.outputTokens).toBe(j.outputTokens);
    if (j.perf.outputTokens) expect(Number.isFinite(j.perf.tokensPerSecond)).toBe(true);
  });

  // A model that never answers, to prove the page is never left waiting for ever.
  const hangingStack = async (deadlineMs) => {
    const sockets = [];
    const closed = [];
    const hang = http.createServer((req, res) => {
      if (req.url === '/api/version') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"version":"0.5.1"}'); }
      if (req.url === '/api/tags') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ models: [{ name: 'qwen2.5:3b', size: 2e9, details: {} }] })); }
      if (req.url === '/api/ps') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"models":[]}'); }
      sockets.push(res); req.on('close', () => closed.push(req.url));   // /v1/chat/completions: never answered
    });
    await new Promise((r) => hang.listen(0, '127.0.0.1', r));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-local-hang-'));
    const a = createLocalServer({ configDir: dir, ollama: new OllamaClient(`http://127.0.0.1:${hang.address().port}`), detect: async () => machine, playgroundDeadlineMs: deadlineMs });
    const b = `http://127.0.0.1:${(await a.listen(0)).port}`;
    return { a, b, closed, close: async () => { await a.close(); sockets.forEach((s) => s.destroy()); await new Promise((r) => hang.close(r)); } };
  };
  const post = (b, signal) => fetch(`${b}/api/playground`, { method: 'POST', signal, headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: JSON.stringify({ model: 'qwen2.5:3b', messages: [{ role: 'user', content: 'hello' }] }) });

  it('stops a request that runs past the deadline and says so', async () => {
    const s = await hangingStack(300);
    try {
      const r = await post(s.b);
      expect(r.status).toBe(504);
      expect(await r.json()).toMatchObject({ code: 'playground_timeout', error: expect.stringContaining('stopped') });
      const logged = (await (await fetch(`${s.b}/api/requests`, { headers: { 'x-badgr-local': '1' } })).json()).entries[0];
      expect(logged.errorCategory).toBe('local_timeout');
    } finally { await s.close(); }
  });

  it('stops the model call when the page presses Stop, and logs it as cancelled', async () => {
    const s = await hangingStack(60000);
    try {
      const ctl = new AbortController();
      const pending = post(s.b, ctl.signal).catch((e) => e.name);
      await new Promise((r) => setTimeout(r, 250));
      ctl.abort();
      expect(await pending).toBe('AbortError');
      await new Promise((r) => setTimeout(r, 300));
      expect(s.closed).toContain('/v1/chat/completions');   // Ollama was told to stop, not left working
      const logged = (await (await fetch(`${s.b}/api/requests`, { headers: { 'x-badgr-local': '1' } })).json()).entries[0];
      expect(logged.errorCategory).toBe('cancelled');
    } finally { await s.close(); }
  });
});

describe('the page finishes a request on the chat that is on screen', () => {
  it('repaints through the current painter, shows progress and offers Stop and Try again', () => {
    const html = fs.readFileSync(new URL('../src/ui.html', import.meta.url), 'utf8');
    expect(html).toContain('play.paint = paintLog;');                       // each redraw takes over, so a reply never paints a detached copy
    expect(html).toMatch(/play\.ctl = null; play\.paint\(\);/);             // the end of a request uses it
    expect(html).toContain("id: 'play-stop'");
    expect(html).toContain("id: 'play-retry'");
    expect(html).toContain('tokens/s overall');                            // the speed is output tokens over the whole answer time, said in its tooltip
  });
});
