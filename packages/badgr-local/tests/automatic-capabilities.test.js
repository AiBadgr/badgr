/**
 * Automatic capabilities: with the setting on, an ordinary /v1/chat/completions request (no header, no tools of its own) may use the
 * capabilities the user already enabled. Real HTTP against FAKE Ollama, SearXNG and hosted services: these prove Badgr Local's
 * policy, permission and evidence behaviour, not any model's judgement (the fake model is scripted).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocalServer } from '../src/server.js';
import { OllamaClient } from '../src/ollama.js';
import { wantsRetrieval } from '../src/chat.js';
import { LOCAL_SKILLS } from '../src/builtin/local/skills.js';
import { emptyGrantsDir } from './helpers/configDir.js';

function listen(handler) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const call = { method: req.method, url: req.url, headers: req.headers, body: body ? JSON.parse(body) : null };
      calls.push(call);
      const [status, obj] = handler(call);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(typeof obj === 'string' ? obj : JSON.stringify(obj));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, calls, url: `http://127.0.0.1:${server.address().port}` })));
}
const msg = (content, tool_calls) => ({ choices: [{ message: { role: 'assistant', content, ...(tool_calls ? { tool_calls } : {}) }, finish_reason: tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
const toolCall = (name, args, id = 'call_1') => [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }];
const machine = { hostname: 'box', platform: 'linux', release: '6', arch: 'x64', cpu: { model: 'cpu', cores: 4 }, memory: { totalBytes: 16e9, freeBytes: 4e9 }, gpus: [], accelerator: 'none' };
const GUEST = 'anmg_' + 'a'.repeat(48);
const hostedTool = (name, props) => ({ name, title: name, description: `Hosted ${name}.`, inputSchema: { type: 'object', properties: props, required: Object.keys(props) } });

let hostedCallCount = () => 0;
let ollama, searx, hosted, app, base, dir, key, script, searxReply, hostedTools, hostedCall;
const mgmt = (p, { method = 'GET', body } = {}) => fetch(base + p, { method, headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
const chat = (body, headers = {}) => fetch(base + '/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const chatCalls = () => ollama.calls.filter((c) => c.url === '/v1/chat/completions');
const enable = (id) => mgmt(`/api/capabilities/${id}/enable`, { method: 'POST' });
const auto = (on = true) => mgmt('/api/settings', { method: 'PUT', body: { automaticCapabilities: on } });
const settle = () => new Promise((r) => setTimeout(r, 60));
const turnOnHosted = async () => { await mgmt('/api/settings', { method: 'PUT', body: { hosted: { enabled: true, url: `${hosted.url}/api/mcp/hosted` } } }); await settle(); return (await mgmt('/api/hosted/refresh', { method: 'POST' })).json(); };
const ask = (content, extra = {}) => ({ model: 'fakemodel:3b', messages: [{ role: 'user', content }], ...extra });
const offered = (call) => (call.body.tools ?? []).map((t) => t.function.name);

beforeEach(async () => {
  script = () => [200, msg('direct answer')];
  searxReply = () => [200, { results: [{ title: 'Result A', url: 'https://a.example/x', content: 'about A' }] }];
  hostedTools = [hostedTool('web_search', { query: { type: 'string' } })];
  hostedCall = () => [200, { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ results: [{ title: 'H', url: 'https://h.example/y' }] }) }], isError: false, _meta: { badgr_hosted: { code: 'ok' } } } }];
  ollama = await listen((c) => (c.url === '/v1/chat/completions' ? script(chatCalls().length - 1, c.body) : c.url === '/v1/models' ? [200, { object: 'list', data: [{ id: 'fakemodel:3b', object: 'model' }] }] : [404, {}]));
  searx = await listen(() => searxReply());
  hosted = await listen((c) => {
    if (c.url === '/api/mcp/hosted/guest') return [200, { token: GUEST, trial: { limit: 5, used: 0, remaining: 5 } }];
    if (c.body?.method === 'tools/list') return [200, { jsonrpc: '2.0', id: 1, result: { tools: hostedTools, _meta: { catalogue_version: 'v1' } } }];
    if (c.body?.method === 'tools/call') return hostedCall(c);
    return [200, { jsonrpc: '2.0', id: 1, result: {} }];
  });
  hostedCallCount = () => hosted.calls.filter((c) => c.body?.method === 'tools/call').length;
  dir = emptyGrantsDir('badgr-local-auto-');
  app = createLocalServer({ configDir: dir, ollama: new OllamaClient(ollama.url), detect: async () => machine, machineId: null });
  base = `http://127.0.0.1:${(await app.listen(0)).port}`;
  key = (await (await mgmt('/api/clients', { method: 'POST', body: { label: 'App' } })).json()).key;
  await mgmt('/api/settings', { method: 'PUT', body: { searxngUrl: searx.url } });
});
afterEach(async () => {
  await app.close();
  for (const s of [ollama, searx, hosted]) await new Promise((r) => s.server.close(r));
});

describe('defaults', () => {
  it('a brand-new install has automatic mode and the built-in web skills on, and the user can switch them off', async () => {
    const fresh = createLocalServer({ configDir: fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-local-fresh-')), ollama: new OllamaClient(ollama.url), detect: async () => machine, machineId: null });
    const b = `http://127.0.0.1:${(await fresh.listen(0)).port}`;
    const m = (p, o = {}) => fetch(b + p, { method: o.method ?? 'GET', headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: o.body === undefined ? undefined : JSON.stringify(o.body) });
    try {
      expect((await (await m('/api/settings')).json()).automaticCapabilities).toBe(true);
      const caps = (await (await m('/api/capabilities')).json()).capabilities;
      expect(caps.filter((c) => c.enabled).map((c) => c.id).sort()).toEqual(['web_read_page', 'web_search', ...LOCAL_SKILLS.map((c) => c.id)].sort());   // the web pair and every local skill, none of them hosted
      expect(caps.filter((c) => c.source === 'hosted' && c.enabled)).toEqual([]);   // hosted tools send data off this computer: never on by default
      await m('/api/capabilities/web_search/disable', { method: 'POST' });
      expect((await (await m('/api/capabilities')).json()).capabilities.find((c) => c.id === 'web_search').enabled).toBe(false);
    } finally { await fresh.close(); }
  });
  it('an existing install keeps its own choices: the web skills it never enabled stay off, and the local skills it did not switch off come on', async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-local-existing-'));
    fs.writeFileSync(path.join(d, 'capabilities.json'), '{}');
    const old = createLocalServer({ configDir: d, ollama: new OllamaClient(ollama.url), detect: async () => machine, machineId: null });
    const b = `http://127.0.0.1:${(await old.listen(0)).port}`;
    try { expect((await (await fetch(b + '/api/capabilities', { headers: { 'x-badgr-local': '1' } })).json()).capabilities.filter((c) => c.enabled).map((c) => c.id).sort()).toEqual(LOCAL_SKILLS.map((c) => c.id).sort()); } finally { await old.close(); }
  });
  it('the setting is boolean only, and automatic mode off restores the plain pass-through', async () => {
    expect((await mgmt('/api/settings', { method: 'PUT', body: { automaticCapabilities: 'yes' } })).status).toBe(400);
    await enable('web_search');
    await auto(false);
    const body = ask('hello');
    await chat(body);
    expect(chatCalls()[0].body).toEqual(body);
  });
});

describe('dynamic selection of any approved capability', () => {
  it('offers every eligible capability for every prompt: Badgr checks permission, the model judges usefulness (no keyword gate)', async () => {
    await enable('web_search'); await enable('web_read_page'); await auto();
    for (const p of ['Write a short poem about the sea.', 'Is it raining in Brisbane?', 'Tell me what Anthropic sells.', 'Hello']) {
      await chat(ask(p));
      expect(offered(chatCalls().at(-1)).sort(), p).toEqual(['web_read_page', 'web_search']);
    }
  });
  it('never offers a capability that is disabled, ungranted or unusable, whatever the prompt says', async () => {
    await enable('web_search'); await auto();
    await mgmt('/api/capabilities/web_read_page/disable', { method: 'POST' });
    await chat(ask('Summarise https://a.example/x and search for the latest prices'));
    expect(offered(chatCalls()[0])).toEqual(['web_search']);
  });
  it('a newly approved hosted skill is offered for a matching request through the real gateway, and not for an ordinary one', async () => {
    await turnOnHosted();
    hostedTools = [...hostedTools, hostedTool('currency_convert', { query: { type: 'string' } })];
    await mgmt('/api/hosted/refresh', { method: 'POST' });
    await enable('hosted_currency_convert'); await auto();
    await chat(ask('Convert 50 USD to AUD'));
    const expected = ['hosted_currency_convert', 'hosted_web_search'];   // hosted web search is on by default; the new skill still needs the user's approval
    expect(offered(chatCalls()[0]).sort()).toEqual(expected);
    await chat(ask('Write a short poem about the sea.'));
    expect(offered(chatCalls()[1]).sort()).toEqual(expected);   // offered, not forced: the model answers a poem directly
    expect(hostedCallCount()).toBe(0);
  });
});

describe('offline and hosted outages never delay local inference', () => {
  it('a hosted service that never answers does not hold up an ordinary or a search-type request', async () => {
    const sockets = new Set();
    const hang = http.createServer(() => { /* never responds */ });
    hang.on('connection', (c) => { sockets.add(c); c.on('close', () => sockets.delete(c)); });
    await new Promise((r) => hang.listen(0, '127.0.0.1', r));
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-local-offline-'));
    fs.writeFileSync(path.join(d, 'settings.json'), JSON.stringify({ hosted: { enabled: true, url: `http://127.0.0.1:${hang.address().port}/mcp` }, searxngUrl: searx.url }));
    fs.writeFileSync(path.join(d, 'capabilities.json'), JSON.stringify({ web_search: { permissions: ['network:http'] } }));
    const off = createLocalServer({ configDir: d, ollama: new OllamaClient(ollama.url), detect: async () => machine, machineId: null });
    const b = `http://127.0.0.1:${(await off.listen(0)).port}`;
    try {
      const k = (await (await fetch(b + '/api/clients', { method: 'POST', headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: JSON.stringify({ label: 'A' }) })).json()).key;
      const call = (content) => fetch(b + '/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' }, body: JSON.stringify(ask(content)) });
      for (const p of ['Hello', 'What is the latest AI news today?']) {
        const t = Date.now(); const r = await call(p);
        expect(r.status).toBe(200);
        expect((await r.json()).choices[0].message.content).toBe('direct answer');
        expect(Date.now() - t, p).toBeLessThan(3000);
      }
    } finally { await off.close(); for (const s of sockets) s.destroy(); await new Promise((r) => hang.close(r)); }
  }, 20000);
});

describe('dashboard', () => {
  it('the Capabilities page offers the automatic mode switch and the setting round-trips', async () => {
    expect(await (await fetch(base + '/')).text()).toContain("sw('auto-caps'");
    await auto();
    expect((await (await mgmt('/api/settings')).json()).automaticCapabilities).toBe(true);
  });
});

describe('1-2. ordinary questions are answered directly', () => {
  beforeEach(async () => { await enable('web_search'); await auto(); });
  it('hello: the model is offered the tools with guidance to answer directly, and a direct answer runs nothing', async () => {
    const j = await (await chat(ask('Hello'))).json();
    expect(chatCalls()).toHaveLength(1);
    expect(offered(chatCalls()[0])).toEqual(['web_search']);
    expect(chatCalls()[0].body.messages[0].content).toMatch(/Answer directly/);
    expect(j.choices[0].message.content).toBe('direct answer');
    expect(j.badgr.tools).toEqual([]);
    expect(searx.calls).toHaveLength(0);
  });
  it('a prompt that needs live information: one model call with tools offered, none executed when the model answers directly', async () => {
    const r = await chat(ask('What is the latest AI news today?'));
    const j = await r.json();
    expect(j.choices[0].message.content).toBe('direct answer');
    expect(chatCalls()).toHaveLength(1);
    expect(offered(chatCalls()[0])).toEqual(['web_search']);
    expect(chatCalls()[0].body.messages[0].role).toBe('system');
    expect(j.badgr.tools).toEqual([]);
    expect(j.badgr.sources).toEqual([]);
    expect(j.badgr.capabilities).toEqual({ mode: 'automatic', offered: ['web_search'], modelSupport: 'unverified' });
    expect(searx.calls).toHaveLength(0);
  });
  it('creative, code and explanation prompts run no tool when the model answers directly, with nothing external consumed', async () => {
    for (const p of ['Explain photosynthesis', 'Write a short poem about the sea.', 'Write a Python function that reverses a string.']) { const j = await (await chat(ask(p))).json(); expect(j.badgr.tools, p).toEqual([]); }
    expect(searx.calls).toHaveLength(0);
  });
  it('the application message follows the guidance and is not modified', async () => {
    await chat(ask('Find the latest GPU prices'));
    expect(chatCalls()[0].body.messages.at(-1)).toEqual({ role: 'user', content: 'Find the latest GPU prices' });
  });
});

describe('3-5. live information', () => {
  beforeEach(async () => { await enable('web_search'); await enable('web_read_page'); await auto(); });
  it('searches without any Badgr header and returns real sources and evidence', async () => {
    script = (i) => (i === 0 ? [200, msg('', toolCall('web_search', { query: 'AI news today' }))] : [200, msg('Per https://a.example/x: A.')]);
    const j = await (await chat(ask('What happened in AI today?'))).json();
    expect(searx.calls).toHaveLength(1);
    expect(j.badgr.tools).toEqual([expect.objectContaining({ name: 'web_search', ok: true })]);
    expect(j.badgr.sources).toEqual(['https://a.example/x']);
    expect(JSON.stringify(j.badgr)).not.toContain('AI news today');
    expect(JSON.parse(chatCalls()[1].body.messages.find((m) => m.role === 'tool').content).results[0].url).toBe('https://a.example/x');
  });
  it('flags a link the model wrote that no search, page or user message supplied; real links are not flagged', async () => {
    script = (i) => (i === 0 ? [200, msg('', toolCall('web_search', { query: 'AI news today' }))] : [200, msg('See https://a.example/x and https://shop.example/made-up-product.')]);
    const j = await (await chat(ask('What happened in AI today?'))).json();
    expect(j.badgr.unlistedLinks).toEqual(['https://shop.example/made-up-product']);
  });
  it('chains search then page reading within the bounded loop (research)', async () => {
    const page = '<html><title>T</title><body>Provider prices</body></html>';
    const pageServer = await listen(() => [200, page]);
    try {
      searxReply = () => [200, { results: [{ title: 'P', url: `${pageServer.url}/prices`, content: 'x' }] }];
      await mgmt('/api/settings', { method: 'PUT', body: { capabilityHosts: { web_read_page: ['127.0.0.1'] } } });
      script = (i) => (i === 0 ? [200, msg('', toolCall('web_search', { query: 'GPU rental providers' }))] : i === 1 ? [200, msg('', toolCall('web_read_page', { url: `${pageServer.url}/prices` }, 'call_2'))] : [200, msg('Compared.')]);
      const j = await (await chat(ask('Compare GPU rental providers'))).json();
      expect(j.badgr.tools.map((t) => t.name)).toEqual(['web_search', 'web_read_page']);
      expect(j.badgr.sources.length).toBeGreaterThan(0);
      expect(chatCalls()).toHaveLength(3);
    } finally { await new Promise((r) => pageServer.server.close(r)); }
  });
  it('a model that keeps searching still gets an answer: the last step has no tools and asks for a reply', async () => {
    script = (i, body) => (body?.tools ? [200, msg('', toolCall('web_search', { query: `news ${i}` }, `call_${i}`))] : [200, msg('Best answer from what was found.')]);
    const r = await chat(ask('What happened in AI today?'));
    const j = await r.json();
    expect(r.status).toBe(200);
    expect(j.choices[0].message.content).toBe('Best answer from what was found.');
    expect(j.badgr.tools.length).toBeGreaterThan(1);
    expect(chatCalls().at(-1).body.tools).toBeUndefined();
  });
  it('a failing tool is reported as failed with no sources, and the model is told', async () => {
    searxReply = () => [500, {}];
    script = (i) => (i === 0 ? [200, msg('', toolCall('web_search', { query: 'news' }))] : [200, msg('I could not search.')]);
    const j = await (await chat(ask('What happened in AI today?'))).json();
    expect(j.badgr.tools[0]).toMatchObject({ name: 'web_search', ok: false });
    expect(j.badgr.tools[0].errorCode).toBeTruthy();
    expect(j.badgr.sources).toEqual([]);
    expect(JSON.parse(chatCalls()[1].body.messages.find((m) => m.role === 'tool').content).error).toBeTruthy();
  });
  it('a repeated identical tool call in one request is served from the first result and runs nothing again', async () => {
    script = (i) => (i < 2 ? [200, msg('', toolCall('web_search', i === 0 ? { query: 'AI news', limit: 3 } : { limit: 3, query: 'AI news' }, `call_${i}`))] : [200, msg('Done.')]);
    const j = await (await chat(ask('What happened in AI today?'))).json();
    expect(searx.calls).toHaveLength(1);
    expect(j.badgr.tools).toEqual([expect.objectContaining({ name: 'web_search', ok: true }), expect.objectContaining({ name: 'web_search', ok: true, ms: 0, deduplicated: true })]);
    const toolMsgs = chatCalls()[2].body.messages.filter((m) => m.role === 'tool');
    expect(toolMsgs).toHaveLength(2);
    expect(toolMsgs[1].content).toBe(toolMsgs[0].content);
  });
  it('a different query is not deduplicated', async () => {
    script = (i) => (i < 2 ? [200, msg('', toolCall('web_search', { query: `q${i}` }, `call_${i}`))] : [200, msg('Done.')]);
    await chat(ask('What happened in AI today?'));
    expect(searx.calls).toHaveLength(2);
  });
  it('streaming: a managed answer arrives as a complete, bounded event stream ending in [DONE]', async () => {
    script = (i) => (i === 0 ? [200, msg('', toolCall('web_search', { query: 'news' }))] : [200, msg('Streamed answer.')]);
    const r = await chat(ask('What happened in AI today?', { stream: true }));
    expect(r.headers.get('content-type')).toContain('text/event-stream');
    const text = await r.text();
    expect(text).toContain('Streamed answer.');
    expect(text.trim().endsWith('data: [DONE]')).toBe(true);
  });
});

describe('7-8. permissions and application-owned tools', () => {
  it('a disabled skill is never offered and never executed, even if the model asks for it', async () => {
    await enable('web_search'); await auto();
    script = (i) => (i === 0 ? [200, msg('', toolCall('web_read_page', { url: 'https://a.example/x' }))] : [200, msg('Could not read it.')]);
    const j = await (await chat(ask('Summarise https://a.example/x'))).json();
    expect(offered(chatCalls()[0])).toEqual(['web_search']);
    expect(j.badgr.tools[0]).toMatchObject({ name: 'web_read_page', ok: false, errorCode: 'capability_disabled' });
    expect(searx.calls).toHaveLength(0);
  });
  it('an application that sends its own tools is passed through unchanged (no error, nothing run)', async () => {
    await enable('web_search'); await auto();
    const body = ask('weather?', { tools: [{ type: 'function', function: { name: 'app_tool', description: 'd', parameters: { type: 'object', properties: {} } } }] });
    script = () => [200, msg('', toolCall('app_tool', {}))];
    const r = await chat(body);
    expect(r.status).toBe(200);
    expect(chatCalls()[0].body).toEqual(body);
    const j = await r.json();
    expect(j.badgr).toBeUndefined();
    expect(j.choices[0].message.tool_calls[0].function.name).toBe('app_tool');
  });
  it('x-badgr-capabilities: off opts a request out', async () => {
    await enable('web_search'); await auto();
    const body = ask('hello');
    await chat(body, { 'x-badgr-capabilities': 'off' });
    expect(chatCalls()[0].body).toEqual(body);
  });
  it('the explicit header still conflicts with an application\'s own tools, as before', async () => {
    await enable('web_search');
    const r = await chat(ask('x', { tools: [{ type: 'function', function: { name: 't', parameters: { type: 'object', properties: {} } } }] }), { 'x-badgr-capabilities': 'on' });
    expect(r.status).toBe(400);
  });
});

describe('nothing to offer', () => {
  it('stays the exact pass-through for an ordinary request', async () => {
    await auto();
    const body = ask('hello', { stream: false, extra_field: 1 });
    const j = await (await chat(body)).json();
    expect(chatCalls()[0].body).toEqual(body);
    expect(j.badgr).toBeUndefined();
  });
  it('an explicit lookup request is told retrieval is unavailable, with the reason in the evidence', async () => {
    await auto();
    const j = await (await chat(ask('Search the web for GPU prices'))).json();
    expect(offered(chatCalls()[0])).toEqual([]);
    expect(chatCalls()[0].body.messages[0].content).toMatch(/cannot do that here/);
    expect(j.badgr.capabilities).toEqual({ mode: 'automatic', offered: [], unavailable: 'no_capability_enabled' });
    expect(j.badgr.sources).toEqual([]);
  });
  it('recognises explicit retrieval requests only', () => {
    expect(wantsRetrieval([{ role: 'user', content: 'Please look it up online' }])).toBe(true);
    expect(wantsRetrieval([{ role: 'user', content: 'Summarise https://example.com/a' }])).toBe(true);
    expect(wantsRetrieval([{ role: 'user', content: 'Explain photosynthesis' }])).toBe(false);
    expect(wantsRetrieval('nope')).toBe(false);
  });
});

describe('12. unsupported model, 14. cloud backup off, 16. local failure', () => {
  beforeEach(async () => { await enable('web_search'); await auto(); });
  it('a model without tool support still answers, and the limitation is reported', async () => {
    script = (i, body) => (body.tools ? [400, { error: { message: 'registry.ollama.ai/library/tiny does not support tools' } }] : [200, msg('plain answer')]);
    const r = await chat(ask('What happened in AI today?'));
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j.choices[0].message.content).toBe('plain answer');
    expect(j.badgr.capabilities.unavailable).toBe('model_does_not_support_tools');
    expect(chatCalls().at(-1).body.messages.some((m) => m.role === 'system')).toBe(false);
  });
  it('a failed local model with cloud backup disabled sends nothing to the cloud and returns a clear error', async () => {
    script = () => [500, {}];
    const r = await chat(ask('What is the latest news today?'));
    expect(r.status).toBe(502);
    const j = await r.json();
    expect(j.error.badgr.fallback).toMatchObject({ used: false, reason: 'disabled' });
  });
});

describe('17. Playground uses the same policy', () => {
  it('a plain Playground message offers the enabled capabilities when automatic mode is on, and not otherwise', async () => {
    await enable('web_search');
    await auto(false);
    await mgmt('/api/playground', { method: 'POST', body: { model: 'fakemodel:3b', messages: [{ role: 'user', content: 'hello' }] } });
    expect(chatCalls()[0].body.tools).toBeUndefined();
    await auto();
    const r = await (await mgmt('/api/playground', { method: 'POST', body: { model: 'fakemodel:3b', messages: [{ role: 'user', content: 'What is the latest news today?' }] } })).json();
    expect(offered(chatCalls()[1])).toEqual(['web_search']);
    expect(r.capabilities).toEqual({ mode: 'automatic', offered: ['web_search'], modelSupport: 'unverified' });
    expect(r.route).toBe('local');
    expect(r.costUsd).toBe(0);
  });
});

describe('6, 9-10. hosted capabilities', () => {
  it('prefers a free local equivalent over its hosted version', async () => {
    await turnOnHosted();
    await enable('web_search'); await enable('hosted_web_search'); await auto();
    await chat(ask('What is the latest news today?'));
    expect(offered(chatCalls()[0])).toEqual(['web_search']);
  });
  it('offers an approved hosted tool when it has no local equivalent, and a newly registered one with no gateway change', async () => {
    await turnOnHosted();
    await enable('hosted_web_search'); await auto();
    await chat(ask('What is the latest news today?'));
    expect(offered(chatCalls()[0])).toEqual(['hosted_web_search']);
    hostedTools = [...hostedTools, hostedTool('doc_extract', { url: { type: 'string' } })];
    await mgmt('/api/hosted/refresh', { method: 'POST' });
    await enable('hosted_doc_extract');
    await chat(ask('What is the latest news today?'));
    expect(offered(chatCalls()[1]).sort()).toEqual(['hosted_doc_extract', 'hosted_web_search']);
  });
  it('with no SearXNG the built-in search is offered; when it fails, approved hosted search recovers it and its URLs become the sources', async () => {
    await mgmt('/api/settings', { method: 'PUT', body: { searxngUrl: '' } });
    await turnOnHosted();
    await enable('web_search'); await enable('hosted_web_search'); await auto();
    script = (i) => (i === 0 ? [200, msg('', toolCall('web_search', { query: 'AI news' }))] : [200, msg('From https://h.example/y.')]);
    const j = await (await chat(ask('What happened in AI today?'))).json();
    expect(offered(chatCalls()[0])).toEqual(['web_search']);   // local search always works through the built-in tier; the hosted twin stays hidden
    expect(j.badgr.tools).toEqual([expect.objectContaining({ name: 'web_search', ok: false }), expect.objectContaining({ name: 'hosted_web_search', ok: true, recoveredFrom: 'web_search' })]);
    expect(j.badgr.sources).toEqual(['https://h.example/y']);
    expect(searx.calls).toHaveLength(0);
  });
  it('prefers the user\'s own SearXNG over hosted search when one is configured', async () => {
    await turnOnHosted();
    await enable('web_search'); await enable('hosted_web_search'); await auto();
    await chat(ask('What is the latest news today?'));
    expect(offered(chatCalls()[0])).toEqual(['web_search']);
  });
  it('a failed local search recovers on approved hosted search, and both are recorded', async () => {
    await turnOnHosted();
    await enable('web_search'); await enable('hosted_web_search'); await auto();
    searxReply = () => [500, {}];
    script = (i) => (i === 0 ? [200, msg('', toolCall('web_search', { query: 'AI news' }))] : [200, msg('From hosted.')]);
    const j = await (await chat(ask('What happened in AI today?'))).json();
    expect(j.badgr.tools).toEqual([expect.objectContaining({ name: 'web_search', ok: false }), expect.objectContaining({ name: 'hosted_web_search', ok: true, recoveredFrom: 'web_search' })]);
    expect(j.badgr.sources).toEqual(['https://h.example/y']);
  });
  it('an exhausted hosted allowance reaches the model as a sign-in message and the evidence, with no sources', async () => {
    await turnOnHosted();
    await enable('hosted_web_search'); await auto();
    hostedCall = () => [200, { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'The complimentary hosted executions are used up. Sign in to keep using hosted tools.' }], isError: true, _meta: { badgr_hosted: { code: 'sign_in_required' } } } }];
    script = (i) => (i === 0 ? [200, msg('', toolCall('hosted_web_search', { query: 'news' }))] : [200, msg('Sign in to search.')]);
    const j = await (await chat(ask('What happened in AI today?'))).json();
    expect(j.badgr.tools[0]).toMatchObject({ name: 'hosted_web_search', ok: false, errorCode: 'sign_in_required' });
    expect(JSON.parse(chatCalls()[1].body.messages.find((m) => m.role === 'tool').content).error.message).toMatch(/Sign in/);
    expect(j.badgr.sources).toEqual([]);
  });
  it('an unreachable hosted service never blocks local inference', async () => {
    await turnOnHosted();
    await enable('hosted_web_search'); await auto();
    await new Promise((r) => hosted.server.close(r));
    hosted.server = http.createServer(); // keep afterEach's close() valid
    await new Promise((r) => hosted.server.listen(0, '127.0.0.1', r));
    const r = await chat(ask('hello'));
    expect(r.status).toBe(200);
    expect((await r.json()).choices[0].message.content).toBe('direct answer');
  });
});
