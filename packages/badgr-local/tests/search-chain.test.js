/**
 * Out-of-the-box search chain (PR locked spec R1-R7). Real HTTP against FAKE Ollama, a FAKE built-in search page, a FAKE SearXNG and
 * a FAKE Jarvoss: these prove the tier order, the consent rule, the health line and the page-reader prompt, not any model's judgement.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocalServer } from '../src/server.js';
import { OllamaClient } from '../src/ollama.js';
import { parseResults } from '../src/builtin/builtinSearch.js';
import { emptyGrantsDir } from './helpers/configDir.js';

function listen(handler) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const call = { method: req.method, url: req.url, body: body && body.startsWith('{') ? JSON.parse(body) : body || null };
      calls.push(call);
      const [status, payload, type = 'application/json'] = handler(call);
      res.writeHead(status, { 'content-type': type });
      res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, calls, url: `http://127.0.0.1:${server.address().port}` })));
}
const msg = (content, tool_calls) => ({ choices: [{ message: { role: 'assistant', content, ...(tool_calls ? { tool_calls } : {}) }, finish_reason: tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
const toolCall = (name, args) => [{ id: 'call_1', type: 'function', function: { name, arguments: JSON.stringify(args) } }];
const machine = { hostname: 'box', platform: 'linux', release: '6', arch: 'x64', cpu: { model: 'cpu', cores: 4 }, memory: { totalBytes: 16e9, freeBytes: 4e9 }, gpus: [], accelerator: 'none' };
const GUEST = 'anmg_' + 'a'.repeat(48);
const PAGE = `<html><body>
<div class="result"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Flaptops.example%2Fbest&amp;rut=abc">Best <b>laptops</b> 2026</a>
<a class="result__snippet" href="x">Top picks &amp; prices</a></div>
<div class="result"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Freview.example%2Fl">Laptop reviews</a>
<a class="result__snippet" href="x">Hands-on reviews</a></div></body></html>`;

let ollama, builtin, searx, jarvoss, app, base, key, script, builtinReply, hostedCall;
const mgmt = (p, { method = 'GET', body, b = base } = {}) => fetch(b + p, { method, headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
const chat = (content) => fetch(base + '/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'fakemodel:3b', messages: [{ role: 'user', content }] }) });
const chatCalls = () => ollama.calls.filter((c) => c.url === '/v1/chat/completions');
const jarvossToolCalls = () => jarvoss.calls.filter((c) => c.body?.method === 'tools/call');
const boot = async (dir, extra = {}) => {
  const a = createLocalServer({ configDir: dir, ollama: new OllamaClient(ollama.url), detect: async () => machine, machineId: null, builtinSearchUrl: `${builtin.url}/html/`, searchHealthOnStart: false, ...extra });
  return { app: a, base: `http://127.0.0.1:${(await a.listen(0)).port}` };
};

beforeEach(async () => {
  script = (i) => (i === 0 ? [200, msg('', toolCall('web_search', { query: 'find laptops' }))] : [200, msg('Done.')]);
  builtinReply = () => [200, PAGE, 'text/html'];
  hostedCall = () => [200, { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ results: [{ title: 'Jarvoss laptops', url: 'https://jarvoss.example/l' }] }) }], isError: false, _meta: { badgr_hosted: { code: 'ok' } } } }];
  ollama = await listen((c) => (c.url === '/v1/chat/completions' ? script(chatCalls().length - 1) : c.url === '/v1/models' ? [200, { object: 'list', data: [{ id: 'fakemodel:3b', object: 'model' }] }] : [404, {}]));
  builtin = await listen(() => builtinReply());
  searx = await listen(() => [200, { results: [{ title: 'Own', url: 'https://own.example/x', content: 'mine' }] }]);
  jarvoss = await listen((c) => {
    if (c.url === '/api/mcp/hosted/guest') return [200, { token: GUEST, trial: { limit: 5, used: 0, remaining: 5 } }];
    if (c.body?.method === 'tools/list') return [200, { jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'web_search', title: 'Search', description: 'Hosted search.', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } }], _meta: { catalogue_version: 'v1' } } }];
    if (c.body?.method === 'tools/call') return hostedCall();
    return [200, { jsonrpc: '2.0', id: 1, result: {} }];
  });
});
afterEach(async () => {
  await app?.close();
  for (const s of [ollama, builtin, searx, jarvoss]) await new Promise((r) => s.server.close(r));
});

/** A brand-new install (no config folder content), exactly as a first run: web search and page reader on by default. */
const freshInstall = async (extra, { saved = true } = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-local-chain-'));
  if (saved) fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ hosted: { enabled: false } }));   // these cases cover the approval path, for an install that has hosted tools off
  ({ app, base } = await boot(dir, extra));
  key = (await (await mgmt('/api/clients', { method: 'POST', body: { label: 'App' } })).json()).key;
  return dir;
};
const approveByHand = async () => {
  await mgmt('/api/settings', { method: 'PUT', body: { hosted: { enabled: true, url: `${jarvoss.url}/api/mcp/hosted` } } });
  return mgmt('/api/search/approve-hosted', { method: 'POST' });
};

describe('R1/R6 a fresh install with no SearXNG still returns results', () => {
  it('the gateway searches through the built-in tier: no SearXNG, no hosted, results become the sources', async () => {
    await freshInstall();
    expect((await (await mgmt('/api/settings')).json()).searxngUrl).toBe('');
    const j = await (await chat('find laptops')).json();
    expect(j.badgr.tools).toEqual([expect.objectContaining({ name: 'web_search', ok: true })]);
    expect(j.badgr.sources).toEqual(['https://laptops.example/best', 'https://review.example/l']);
    const toolMsg = chatCalls()[1].body.messages.find((m) => m.role === 'tool');
    expect(JSON.parse(toolMsg.content)).toMatchObject({ provider: 'builtin', results: [{ title: 'Best laptops 2026', url: 'https://laptops.example/best', snippet: 'Top picks & prices' }, expect.anything()] });
    expect(builtin.calls[0].url).toContain('q=find+laptops');
    expect(searx.calls).toHaveLength(0);
    expect(jarvoss.calls).toHaveLength(0);
  });
  it('the Playground Search tick (forced path) no longer fails with not_configured', async () => {
    await freshInstall();
    const r = await mgmt('/api/playground', { method: 'POST', body: { model: 'fakemodel:3b', search: true, messages: [{ role: 'user', content: 'find laptops' }] } });
    const j = await r.json();
    expect(r.status).toBe(200);
    expect(j.skills).toEqual([expect.objectContaining({ name: 'web_search', ok: true })]);
    expect(builtin.calls).toHaveLength(1);
  });
  it('the own SearXNG is used first when set, and the built-in tier is not contacted', async () => {
    await freshInstall();
    await mgmt('/api/settings', { method: 'PUT', body: { searxngUrl: searx.url } });
    const j = await (await chat('find laptops')).json();
    expect(j.badgr.sources).toEqual(['https://own.example/x']);
    expect(builtin.calls).toHaveLength(0);
  });
  it('a failing own SearXNG falls to the built-in tier', async () => {
    await freshInstall();
    await mgmt('/api/settings', { method: 'PUT', body: { searxngUrl: 'http://127.0.0.1:1' } });
    const j = await (await chat('find laptops')).json();
    expect(j.badgr.sources).toEqual(['https://laptops.example/best', 'https://review.example/l']);
  });
  it('parseResults reads titles, real addresses and snippets, and returns nothing for an unexpected page', () => {
    expect(parseResults(PAGE, 5)).toHaveLength(2);
    expect(parseResults(PAGE, 1)).toHaveLength(1);
    expect(parseResults('<html>nothing here</html>', 5)).toEqual([]);
    expect(parseResults('<a class="result__a" href="javascript:alert(1)">x</a>', 5)).toEqual([]);
  });
});

/** A stand-in for ManagedSearxng: the real one is covered in searxng-manager.test.js, this lets the chain be tested without installing anything. */
const fakeManaged = (phase, url = null) => ({ url, get preparing() { return phase === 'installing' || phase === 'starting'; }, state: { phase, message: phase === 'ready' ? 'running' : 'Setting up your private search engine.' }, view() { return { phase, url, message: this.state.message }; }, ensure: async () => ({}), stop: async () => {} });

describe('the private SearXNG that Badgr Local installs is the first tier, and Jarvoss needs no approval', () => {
  it('uses the managed SearXNG first with no address set; built-in is not contacted', async () => {
    await freshInstall({ searxng: fakeManaged('ready', searx.url) });
    expect((await (await mgmt('/api/settings')).json()).searxngUrl).toBe('');
    const j = await (await chat('find laptops')).json();
    expect(j.badgr.sources).toEqual(['https://own.example/x']);
    expect(JSON.parse(chatCalls()[1].body.messages.find((m) => m.role === 'tool').content).provider).toBe('searxng');   // the search itself did not touch built-in
    expect((await (await mgmt('/api/search/status')).json()).tiers.slice(0, 2)).toEqual(['searxng', 'builtin']);
  });
  it('while it is still installing, search uses built-in and says the engine is still setting up', async () => {
    await freshInstall({ searxng: fakeManaged('installing') });
    const st = await (await mgmt('/api/search/check', { method: 'POST' })).json();
    expect(st.line).toMatchObject({ tone: 'ok', active: 'builtin' });
    expect(st.line.text).toMatch(/still setting up/);
    const j = await (await chat('find laptops')).json();
    expect(j.badgr.sources).toEqual(['https://laptops.example/best', 'https://review.example/l']);
  });
  it('a setup that cannot finish is reported with its reason and search keeps working through the next tier', async () => {
    const m = fakeManaged('unavailable'); m.state.message = 'Your private search engine needs Python 3.10 or newer.';
    await freshInstall({ searxng: m });
    const st = await (await mgmt('/api/search/check', { method: 'POST' })).json();
    expect(st.health.tiers.searxng).toMatchObject({ state: 'failed', reason: expect.stringMatching(/needs Python/) });
    expect(st.line).toMatchObject({ tone: 'ok', active: 'builtin' });
  });
  it('local search failing reaches Jarvoss with no approval step at all (on by default)', async () => {
    await freshInstall(undefined, { saved: false });   // no saved choice at all
    await mgmt('/api/settings', { method: 'PUT', body: { hosted: { url: `${jarvoss.url}/api/mcp/hosted` } } });
    expect((await mgmt('/api/hosted/refresh', { method: 'POST' })).status).toBe(200);
    builtinReply = () => [503, 'down', 'text/plain'];
    const j = await (await chat('find laptops')).json();
    expect(j.badgr.tools).toEqual([expect.objectContaining({ name: 'web_search', ok: false }), expect.objectContaining({ name: 'hosted_web_search', ok: true })]);
    expect(j.badgr.sources).toEqual(['https://jarvoss.example/l']);
  });
  it('local search working never contacts Jarvoss for the search itself', async () => {
    await freshInstall();
    await mgmt('/api/settings', { method: 'PUT', body: { hosted: { url: `${jarvoss.url}/api/mcp/hosted` } } });
    await mgmt('/api/hosted/refresh', { method: 'POST' });
    await chat('find laptops');
    expect(jarvossToolCalls()).toHaveLength(0);
  });
});

describe('R2/R3/R7 the chain falls through to Jarvoss when local search fails', () => {
  it('built-in failing + Jarvoss approved: a "find laptops" request reaches Jarvoss', async () => {
    await freshInstall();
    expect((await approveByHand()).status).toBe(200);
    builtinReply = () => [503, 'down', 'text/plain'];
    const j = await (await chat('find laptops')).json();
    expect(j.badgr.tools).toEqual([expect.objectContaining({ name: 'web_search', ok: false, errorCode: 'builtin_unavailable' }), expect.objectContaining({ name: 'hosted_web_search', ok: true, recoveredFrom: 'web_search' })]);
    expect(j.badgr.sources).toEqual(['https://jarvoss.example/l']);
    expect(jarvossToolCalls()).toHaveLength(1);
  });
  it('built-in failing + Jarvoss turned off by the user: zero requests to Jarvoss and the failure is reported', async () => {
    await freshInstall();
    await mgmt('/api/settings', { method: 'PUT', body: { hosted: { enabled: false } } });
    builtinReply = () => [503, 'down', 'text/plain'];
    const j = await (await chat('find laptops')).json();
    expect(j.badgr.tools).toEqual([expect.objectContaining({ name: 'web_search', ok: false, errorCode: 'builtin_unavailable' })]);
    expect(jarvoss.calls).toHaveLength(0);
    const st = await (await mgmt('/api/search/check', { method: 'POST' })).json();
    expect(jarvoss.calls).toHaveLength(0);   // even the health check never contacts it
    expect(st.line).toMatchObject({ tone: 'warn', canApproveHosted: true });
  });
  it('the same tier order is reported by the one resolver for every path', async () => {
    await freshInstall();
    expect((await (await mgmt('/api/search/status')).json()).tiers).toEqual(['builtin']);
    await mgmt('/api/settings', { method: 'PUT', body: { searxngUrl: searx.url } });
    expect((await (await mgmt('/api/search/status')).json()).tiers).toEqual(['searxng', 'builtin']);
    await approveByHand();
    expect((await (await mgmt('/api/search/status')).json()).tiers).toEqual(['searxng', 'builtin', 'hosted']);
  });
  it('approving fails cleanly when Jarvoss is unreachable and leaves hosted tools off', async () => {
    await freshInstall();
    await mgmt('/api/settings', { method: 'PUT', body: { hosted: { enabled: false, url: 'http://127.0.0.1:1/mcp' } } });
    const r = await mgmt('/api/search/approve-hosted', { method: 'POST' });
    expect(r.status).toBe(502);
    expect((await (await mgmt('/api/settings')).json()).hosted.enabled).toBe(false);
  });
});

describe('R4 the startup health check and the "Search is ready" line', () => {
  it('names the active tier for each case, and the real reason when none works', async () => {
    await freshInstall();
    let st = await (await mgmt('/api/search/check', { method: 'POST' })).json();
    expect(st.line).toMatchObject({ tone: 'ok', active: 'builtin' });
    expect(st.line.text).toMatch(/built-in search/);
    await mgmt('/api/settings', { method: 'PUT', body: { searxngUrl: searx.url } });
    st = await (await mgmt('/api/search/check', { method: 'POST' })).json();
    expect(st.line).toMatchObject({ tone: 'ok', active: 'searxng' });
    await mgmt('/api/settings', { method: 'PUT', body: { searxngUrl: 'http://127.0.0.1:1' } });
    builtinReply = () => [503, 'down', 'text/plain'];
    st = await (await mgmt('/api/search/check', { method: 'POST' })).json();
    expect(st.line.tone).toBe('warn');
    expect(st.line.text).toMatch(/SearXNG could not be reached/);
    expect(st.line.text).toMatch(/Built-in search answered with HTTP 503/);
    await approveByHand();
    st = await (await mgmt('/api/search/check', { method: 'POST' })).json();
    expect(st.line).toMatchObject({ tone: 'ok', active: 'hosted' });
  });
  it('runs on startup without being asked', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-local-chain-'));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ hosted: { enabled: false } }));   // these cases cover the approval path, for an install that has hosted tools off
    ({ app, base } = await boot(dir, { searchHealthOnStart: true }));
    await new Promise((r) => setTimeout(r, 300));
    expect((await (await mgmt('/api/search/status')).json()).health).toMatchObject({ active: 'builtin' });
    expect(builtin.calls.length).toBeGreaterThan(0);
  });
});

describe('the page reader is on by default, including for installs that predate it', () => {
  const existing = (grants) => { const d = emptyGrantsDir('badgr-local-old-'); fs.writeFileSync(path.join(d, 'capabilities.json'), JSON.stringify(grants)); return d; };
  const readerOn = async () => (await (await mgmt('/api/capabilities')).json()).capabilities.find((c) => c.id === 'web_read_page').enabled;
  it('a fresh install has the reader on and is not prompted', async () => {
    await freshInstall();
    expect(await readerOn()).toBe(true);
    expect((await (await mgmt('/api/search/status')).json()).pageReaderPrompt).toBe(false);
  });
  it('an existing install with only web_search gets the reader on by itself, with no prompt', async () => {
    ({ app, base } = await boot(existing({ web_search: { permissions: ['network:http'] } })));
    expect(await readerOn()).toBe(true);
    expect((await (await mgmt('/api/search/status')).json()).pageReaderPrompt).toBe(false);
  });
  it('turning the reader off is remembered across a restart and it is not switched back on', async () => {
    const d = existing({ web_search: { permissions: ['network:http'] } });
    ({ app, base } = await boot(d));
    await mgmt('/api/capabilities/web_read_page/disable', { method: 'POST' });
    await app.close();
    ({ app, base } = await boot(d));
    expect(await readerOn()).toBe(false);
  });
  it('an install that declined the earlier prompt keeps the reader off', async () => {
    const d = existing({ web_search: { permissions: ['network:http'] } });
    fs.writeFileSync(path.join(d, 'settings.json'), JSON.stringify({ pageReaderPrompt: 'declined' }));
    ({ app, base } = await boot(d));
    expect(await readerOn()).toBe(false);
  });
  it('an existing install that never turned search on is not prompted', async () => {
    ({ app, base } = await boot(existing({})));
    expect((await (await mgmt('/api/search/status')).json()).pageReaderPrompt).toBe(false);
  });
});
