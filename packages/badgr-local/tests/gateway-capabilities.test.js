/**
 * Integration tests over real HTTP: Badgr Local in front of a FAKE Ollama (scripted replies), a FAKE SearXNG and a FAKE
 * backup provider. They prove Badgr Local's routing, permission, fallback and spend-limit behaviour, not the models'.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocalServer } from '../src/server.js';
import { OllamaClient } from '../src/ollama.js';
import { LOCAL_SKILLS } from '../src/builtin/local/skills.js';
import { emptyGrantsDir } from './helpers/configDir.js';
import { extensionIsolation } from '../src/extensionHost.js';

function listen(handler) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const call = { method: req.method, url: req.url, headers: req.headers, body: body ? JSON.parse(body) : null };
      calls.push(call);
      handler(call, (status, obj, ctype = 'application/json') => { res.writeHead(status, { 'content-type': ctype }); res.end(typeof obj === 'string' ? obj : JSON.stringify(obj)); });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, calls, url: `http://127.0.0.1:${server.address().port}` })));
}

const msg = (content, tool_calls) => ({ choices: [{ message: { role: 'assistant', content, ...(tool_calls ? { tool_calls } : {}) }, finish_reason: tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
const toolCall = (name, args, id = 'call_1') => [{ id, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } }];
const machine = { hostname: 'box', platform: 'linux', release: '6', arch: 'x64', cpu: { model: 'cpu', cores: 4 }, memory: { totalBytes: 16e9, freeBytes: 4e9 }, gpus: [], accelerator: 'none' };

let ollama, searx, backup, app, base, dir, key;
const clock = { t: Date.now() };
let ollamaScript; // (callIndex, body) => [status, json]
let searxReply;
let backupReply;

const mgmt = (p, { method = 'GET', body } = {}) => fetch(base + p, { method, headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
const chat = (body, headers = {}) => fetch(base + '/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const gw = (p, body, method = 'POST') => fetch(base + p, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
const chatCalls = () => ollama.calls.filter((c) => c.url === '/v1/chat/completions');
const configureBackup = async (over = {}) => {
  await mgmt('/api/settings', { method: 'PUT', body: { fallback: { enabled: true, baseUrl: `${backup.url}/v1`, model: 'big-model', inputUsdPerMTok: 1, outputUsdPerMTok: 2, monthlyCapUsd: 5, maxOutputTokens: 100, ...over } } });
  await mgmt('/api/backup-key', { method: 'PUT', body: { key: 'sk-test-backup-key' } });
  await mgmt('/api/fallback/approve', { method: 'POST' });
};
const CAPS = { 'x-badgr-capabilities': 'on' };
const enable = (id) => mgmt(`/api/capabilities/${id}/enable`, { method: 'POST' });

async function boot({ extensions = true, isolation } = {}) {
  dir = emptyGrantsDir('badgr-local-gw-');
  fs.mkdirSync(path.join(dir, 'extensions'));
  if (extensions) fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ extensionsEnabled: true }));
  fs.copyFileSync(new URL('../examples/word-count.mjs', import.meta.url), path.join(dir, 'extensions', 'word-count.mjs'));
  app = createLocalServer({ configDir: dir, ollama: new OllamaClient(ollama.url), detect: async () => machine, now: () => clock.t, ...(isolation ? { extensionIsolationCheck: isolation } : {}) });
  base = `http://127.0.0.1:${(await app.listen(0)).port}`;
  await mgmt('/api/settings', { method: 'PUT', body: { features: { cloudBackup: true } } });   // backup is off in a new install; these tests are about the backup itself
  key = (await (await mgmt('/api/clients', { method: 'POST', body: { label: 'App' } })).json()).key;
}

beforeEach(async () => {
  let n = 0;
  ollamaScript = () => [200, msg('local answer')];
  searxReply = () => [200, { results: [{ title: 'Result A', url: 'https://a.example/x', content: 'about A' }] }];
  backupReply = () => [200, { choices: [{ message: { role: 'assistant', content: 'backup answer' } }], usage: { prompt_tokens: 100, completion_tokens: 50 } }];
  ollama = await listen((c, send) => {
    if (c.url === '/v1/chat/completions') { const [s, j, ct] = ollamaScript(n++, c.body); return send(s, j, ct); }
    if (c.url === '/v1/models') return send(200, { object: 'list', data: [{ id: 'llama3.2:3b', object: 'model' }, { id: 'llava', object: 'model' }] });
    if (c.url === '/api/show') return c.body.model === 'llava' ? send(200, { capabilities: ['completion', 'vision'] }) : send(200, { capabilities: ['completion'] });
    send(404, {});
  });
  searx = await listen((c, send) => { const [s, j] = searxReply(c); send(s, j); });
  backup = await listen((c, send) => { const [s, j] = backupReply(c); send(s, j); });
  await boot();
});
afterEach(async () => {
  await app.close();
  for (const s of [ollama, searx, backup]) await new Promise((r) => s.server.close(r));
});

const base1 = { model: 'llama3.2:3b', messages: [{ role: 'user', content: 'hi' }] };

describe('1. local-first', () => {
  it('answers locally with no backup call, no cost and the plain Ollama answer', async () => {
    await configureBackup();
    const r = await chat(base1);
    expect(r.headers.get('x-badgr-route')).toBeNull();
    const j = await r.json();
    expect(j.choices[0].message.content).toBe('local answer');
    expect(j.badgr).toBeUndefined();
    expect(backup.calls).toHaveLength(0);
    expect(chatCalls()).toHaveLength(1);
  });

  it('stays an exact pass-through when nothing is enabled', async () => {
    const body = { ...base1, stream: false, extra_field: 'kept' };
    const r = await chat(body);
    expect(r.headers.get('x-badgr-route')).toBeNull();
    expect((await r.json()).badgr).toBeUndefined();
    expect(chatCalls()[0].body).toEqual(body);
  });

  it('lists local models with modalities and capabilities, and the backup only when it can run', async () => {
    let j = await (await gw('/v1/models', undefined, 'GET')).json();
    expect(j.data.map((m) => m.id)).toEqual(['llama3.2:3b', 'llava']);
    expect(j.data[1].badgr.modalities.imageInput).toBe(true);
    expect(j.data[0].badgr.modalities.imageInput).toBe(false);
    expect(j.badgr.unsupported).toEqual(['image_generation', 'video', 'audio']);
    await configureBackup();
    j = await (await gw('/v1/models', undefined, 'GET')).json();
    expect(j.data.map((m) => m.id)).toContain('badgr-backup');
  });
});

describe('2-3. internet search', () => {
  beforeEach(async () => {
    await mgmt('/api/settings', { method: 'PUT', body: { searxngUrl: searx.url } });
    await enable('web_search');
    await enable('web_read_page');
  });

  it('a model calls web_search, receives bounded results and answers with the source', async () => {
    ollamaScript = (i) => (i === 0 ? [200, msg('', toolCall('web_search', { query: 'news' }))] : [200, msg('Per https://a.example/x it is A.')]);
    const j = await (await chat(base1, CAPS)).json();
    expect(j.choices[0].message.content).toContain('https://a.example/x');
    expect(chatCalls()[0].body.tools.map((t) => t.function.name)).toEqual(['web_search', 'web_read_page']);
    const toolMsg = chatCalls()[1].body.messages.find((m) => m.role === 'tool');
    expect(JSON.parse(toolMsg.content).results[0].url).toBe('https://a.example/x');
    expect(searx.calls[0].url).toContain('format=json');
    expect(j.badgr.tools).toEqual([expect.objectContaining({ name: 'web_search', ok: true })]);
    expect(j.badgr.sources).toEqual(['https://a.example/x']);
    expect(JSON.stringify(j.badgr)).not.toContain('news');
  });

  it('the page reader refuses a private address even when the model asks', async () => {
    ollamaScript = (i) => (i === 0 ? [200, msg('', toolCall('web_read_page', { url: `${searx.url}/secret` }))] : [200, msg('could not read it')]);
    searxReply = () => [200, '<html>internal</html>'];
    const j = await (await chat(base1, CAPS)).json();
    expect(j.badgr.tools[0]).toMatchObject({ name: 'web_read_page', ok: false, errorCode: 'host_not_allowed' });
    expect(searx.calls).toHaveLength(0);
  });

  it('SearXNG unavailable or invalid gives a clear structured error, and the model still answers', async () => {
    searxReply = () => [200, 'not json'];
    let r = await gw('/v1/capabilities/web_search/invoke', { arguments: { query: 'x' } });
    expect(r.status).toBe(502);
    expect((await r.json()).error.code).toBe('searxng_invalid_response');
    await app.settings.update({ searxngUrl: 'http://127.0.0.1:1' });
    r = await gw('/v1/capabilities/web_search/invoke', { arguments: { query: 'x' } });
    expect((await r.json()).error).toMatchObject({ code: 'searxng_unavailable' });
    ollamaScript = (i) => (i === 0 ? [200, msg('', toolCall('web_search', { query: 'x' }))] : [200, msg('Search is down.')]);
    const j = await (await chat(base1, CAPS)).json();
    expect(j.choices[0].message.content).toBe('Search is down.');
    expect(j.badgr.tools[0]).toMatchObject({ ok: false, errorCode: 'searxng_unavailable' });
  });

  it('a managed streaming request answers as one chunk plus DONE', async () => {
    const r = await chat({ ...base1, stream: true }, CAPS);
    const text = await r.text();
    expect(text).toContain('local answer');
    expect(text.trim().endsWith('data: [DONE]')).toBe(true);
  });

  it('with automatic mode off and no header, capabilities are never offered or run, even when turned on', async () => {
    await mgmt('/api/settings', { method: 'PUT', body: { automaticCapabilities: false } });
    await chat(base1);
    expect(chatCalls()[0].body.tools).toBeUndefined();
    expect(searx.calls).toHaveLength(0);
  });
});

describe('2/5. external applications keep their own agent loop', () => {
  const tools = [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }];

  it('forwards the client body untouched and returns its tool call without running it', async () => {
    await enable('web_search');
    const call = toolCall('read_file', { path: '/etc/hosts' });
    ollamaScript = () => [200, msg('', call)];
    const body = { ...base1, tools, tool_choice: 'auto', stream_options: { include_usage: true } };
    const j = await (await chat(body)).json();
    expect(chatCalls()).toHaveLength(1);
    expect(chatCalls()[0].body).toEqual(body);
    expect(j.choices[0].message.tool_calls).toEqual(call);
    expect(j.choices[0].finish_reason).toBe('tool_calls');
  });

  it('streams tool-call deltas and usage unchanged, chunk for chunk', async () => {
    const sse = 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"read_file","arguments":"{}"}}]}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\ndata: [DONE]\n\n';
    ollamaScript = () => [200, sse, 'text/event-stream'];
    await configureBackup();
    const r = await chat({ ...base1, stream: true, tools, stream_options: { include_usage: true } });   // usage reaches the caller only when it asked for it
    expect(r.headers.get('content-type')).toContain('text/event-stream');
    expect(await r.text()).toBe(sse);
    expect(backup.calls).toHaveLength(0);
  });

  it('refuses to mix its own tools with Badgr capabilities', async () => {
    await enable('word_count');
    const r = await chat({ ...base1, tools }, CAPS);
    expect(r.status).toBe(400);
    expect((await r.json()).error.code).toBe('capabilities_conflict');
    expect(chatCalls()).toHaveLength(0);
  });

  it('says so when the opt-in is used but nothing is turned on', async () => {
    expect((await chat(base1, CAPS)).status).toBe(409);
  });

  it('does not pretend to support audio or protocol features it does not have', async () => {
    expect((await gw('/v1/audio/speech', { input: 'hi' })).status).toBe(501);
    const r = await gw('/v1/responses', { model: 'x', input: 'hi' });
    expect(r.status).toBe(404);
    expect((await r.json()).error.type).toBe('not_found');
  });
});

// The sample extension is loaded in the network-isolated child process, which only Linux can provide; elsewhere the product refuses
// extensions (extension-isolation.test.js checks that refusal), so this block has nothing to run there.
const iso = await extensionIsolation();
// Only the tests that load the sample extension need Linux network isolation; permission, fallback and built-in tests run everywhere.
describe('4-6. capability permissions and the sample extension', () => {
  it.skipIf(!iso.ok)('a disabled capability cannot run, by direct call or when a model requests it', async () => {
    let r = await gw('/v1/capabilities/web_search/invoke', { arguments: { query: 'x' } });
    expect(r.status).toBe(403);
    expect((await r.json()).error.code).toBe('capability_disabled');
    await enable('word_count');
    ollamaScript = () => [200, msg('', toolCall('web_search', { query: 'x' }))];
    const j = await (await chat(base1, CAPS)).json();
    expect(j.error.code).toBe('tool_validation_failed');
    expect(searx.calls).toHaveLength(0);
    expect(chatCalls()).toHaveLength(2);
  });

  it.skipIf(!iso.ok)('the sample community capability is listed, denied until enabled, then runs', async () => {
    const list = await (await gw('/v1/capabilities', undefined, 'GET')).json();
    expect(list.data.find((c) => c.id === 'word_count')).toMatchObject({ source: 'extension', enabled: false, permissions: [] });
    expect((await gw('/v1/capabilities/word_count/invoke', { arguments: { text: 'a b' } })).status).toBe(403);
    expect((await enable('word_count')).status).toBe(200);
    const r = await gw('/v1/capabilities/word_count/invoke', { arguments: { text: 'one two three' } });
    expect(await r.json()).toMatchObject({ ok: true, result: { words: 3 } });
    await mgmt('/api/capabilities/word_count/disable', { method: 'POST' });
    expect((await gw('/v1/capabilities/word_count/invoke', { arguments: { text: 'a' } })).status).toBe(403);
  });

  it('does not load installed extensions unless the user turned them on', async () => {
    await app.close();
    await boot({ extensions: false });
    const list = await (await gw('/v1/capabilities', undefined, 'GET')).json();
    expect(list.data.map((c) => c.id)).toEqual(['web_search', 'web_read_page', ...LOCAL_SKILLS.map((c) => c.id)]);
    expect((await gw('/v1/capabilities/word_count/invoke', { arguments: { text: 'a' } })).status).toBe(404);
  });

  it('where the network sandbox is unavailable, extensions stay off even if the setting is on, and cannot be turned on; built-ins keep working', async () => {
    await app.close();
    await boot({ extensions: true, isolation: async () => ({ ok: false, reason: 'no network sandbox on this test machine.' }) });
    const list = await (await gw('/v1/capabilities', undefined, 'GET')).json();
    expect(list.data.map((c) => c.id)).toEqual(['web_search', 'web_read_page', ...LOCAL_SKILLS.map((c) => c.id)]);
    const caps = await (await mgmt('/api/capabilities')).json();
    expect(caps.loadErrors[0].message).toContain('no network sandbox');
    const turnOn = await mgmt('/api/settings', { method: 'PUT', body: { extensionsEnabled: true } });
    expect(turnOn.status).toBe(400);
    expect((await turnOn.json()).error).toContain('no network sandbox');
    expect((await (await mgmt('/api/settings')).json()).extensionIsolation).toMatchObject({ ok: false });
    expect((await mgmt('/api/settings', { method: 'PUT', body: { extensionsEnabled: false } })).status).toBe(200);
    expect((await enable('web_search')).status).toBe(200); // built-in capabilities are unaffected
  });

  it('an uncertain backup request is listed and can be reconciled with what the provider charged', async () => {
    const t = app.ledger.reserve(4.9, 5);
    app.ledger.submit(t); // sent, result never recorded
    let s = await (await mgmt('/api/settings')).json();
    expect(s.backup.uncertain).toHaveLength(1);
    expect((await mgmt('/api/backup/reconcile', { method: 'POST', body: { id: 'nope', actualUsd: 1 } })).status).toBe(404);
    expect((await mgmt('/api/backup/reconcile', { method: 'POST', body: { id: t.id, actualUsd: -1 } })).status).toBe(400);
    expect(s.backup.uncertain[0].canReconcile).toBe(false);
    expect((await mgmt('/api/backup/reconcile', { method: 'POST', body: { id: t.id, actualUsd: 0.2 } })).status).toBe(409); // may still be running
    clock.t += 10 * 60 * 1000;
    expect((await mgmt('/api/backup/reconcile', { method: 'POST', body: { id: t.id, actualUsd: 0.2 } })).status).toBe(409); // this server is still waiting on it
    app.ledger.inflight.clear(); // as after a restart: the request is no longer being waited on
    expect((await mgmt('/api/backup/reconcile', { method: 'POST', body: { id: t.id, actualUsd: 0.2 } })).status).toBe(200);
    s = await (await mgmt('/api/settings')).json();
    expect(s.backup.uncertain).toEqual([]);
    expect(s.backup.spentThisMonthUsd).toBe(0.2);
  });

  it.skipIf(!iso.ok)('rejects malformed invocations and unknown capabilities, and needs a client key', async () => {
    await enable('word_count');
    const bad = await gw('/v1/capabilities/word_count/invoke', { arguments: { text: 5 } });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error.code).toBe('invalid_arguments');
    expect((await gw('/v1/capabilities/word_count/invoke', { arguments: { other: 'x' } })).status).toBe(400);
    expect((await gw('/v1/capabilities/nothing_here/invoke', { arguments: {} })).status).toBe(404);
    expect((await fetch(base + '/v1/capabilities')).status).toBe(401);
  });

  it.skipIf(!iso.ok)('a model sending malformed tool JSON repeatedly is stopped after bounded rounds', async () => {
    await enable('word_count');
    ollamaScript = () => [200, msg('', toolCall('word_count', '{not json'))];
    const j = await (await chat(base1, CAPS)).json();
    expect(j.error.code).toBe('tool_validation_failed');
    expect(chatCalls()).toHaveLength(2);
  });
});

describe('7-10. backup model', () => {
  it('7. a failed local model hands the request to the approved backup and reports the cost', async () => {
    await configureBackup();
    ollamaScript = () => [500, { error: 'boom' }];
    const r = await chat(base1);
    expect(r.headers.get('x-badgr-route')).toBe('backup');
    const j = await r.json();
    expect(j.choices[0].message.content).toBe('backup answer');
    expect(chatCalls()).toHaveLength(1);
    expect(j.badgr).toMatchObject({ route: 'backup', model: 'big-model', fallback: { used: true, reason: 'ollama_error' } });
    expect(j.badgr.cost.usd).toBeCloseTo((100 * 1 + 50 * 2) / 1e6, 8);
    expect(backup.calls[0].headers.authorization).toBe('Bearer sk-test-backup-key');
    expect(backup.calls[0].body).toMatchObject({ model: 'big-model', max_tokens: 100, stream: false });
    expect(app.ledger.spentUsd()).toBeCloseTo(0.0002, 8);
    const log = (await (await mgmt('/api/requests')).json()).entries[0];
    expect(log).toMatchObject({ route: 'backup', status: 'ok' });
    expect(JSON.stringify(log)).not.toContain('hi');
  });

  it('a stuck tool loop also escalates, and the backup keeps the gathered messages', async () => {
    await configureBackup();
    await enable('web_search');
    ollamaScript = () => [200, msg('', toolCall('no_such_tool', {}))];
    const j = await (await chat(base1, CAPS)).json();
    expect(j.badgr.fallback).toMatchObject({ used: true, reason: 'tool_validation_failed' });
    expect(j.choices[0].message.content).toBe('backup answer');
  });

  it('8. nothing leaves the computer when fallback is off, not approved, not fully set up, or the request opts out', async () => {
    ollamaScript = () => [500, { error: 'boom' }];
    expect((await chat(base1)).status).toBe(500); // plain pass-through of Ollama's answer
    await enable('web_search');
    let r = await chat(base1, CAPS); // managed path, fallback off
    expect(r.status).toBe(502);
    expect((await r.json()).error.badgr.fallback.reason).toBe('disabled');
    await mgmt('/api/settings', { method: 'PUT', body: { fallback: { enabled: true, baseUrl: `${backup.url}/v1`, model: 'm' } } });
    r = await chat(base1, CAPS);
    expect((await r.json()).error.badgr.fallback.reason).toBe('not_configured');
    await configureBackup();
    r = await chat(base1, { ...CAPS, 'x-badgr-fallback': 'off' });
    expect((await r.json()).error.badgr.fallback.reason).toBe('denied_by_request');
    expect((await chat(base1, { 'x-badgr-fallback': 'off', 'x-badgr-capabilities': 'off' })).status).toBe(500);
    expect(backup.calls).toHaveLength(0);
  });

  it('14. needs the user\'s explicit approval, and changing the provider withdraws it', async () => {
    await mgmt('/api/settings', { method: 'PUT', body: { fallback: { enabled: true, baseUrl: `${backup.url}/v1`, model: 'm', inputUsdPerMTok: 1, outputUsdPerMTok: 2, monthlyCapUsd: 5 } } });
    await mgmt('/api/backup-key', { method: 'PUT', body: { key: 'sk-test-backup-key' } });
    ollamaScript = () => [500, {}];
    expect((await chat(base1)).status).toBe(500);
    expect((await (await mgmt('/api/settings')).json()).backup.missing).toEqual(['your approval']);
    expect(backup.calls).toHaveLength(0);
    await mgmt('/api/fallback/approve', { method: 'POST' });
    expect((await chat(base1)).headers.get('x-badgr-route')).toBe('backup');
    await mgmt('/api/settings', { method: 'PUT', body: { fallback: { baseUrl: 'https://other.example.com/v1' } } });
    expect((await (await mgmt('/api/settings')).json()).backup.ready).toBe(false);
    expect((await mgmt('/api/settings', { method: 'PUT', body: { fallback: { approvedHost: 'x' } } })).status).toBe(400);
  });

  it('13. a missing model or unreachable Ollama goes to the approved backup; a bad request does not', async () => {
    await configureBackup();
    ollamaScript = () => [404, { error: 'model not found' }];
    expect((await chat(base1)).headers.get('x-badgr-route')).toBe('backup');
    ollamaScript = () => [400, { error: 'bad' }];
    expect((await chat(base1)).status).toBe(400);
    expect(backup.calls).toHaveLength(1);
    await new Promise((res) => ollama.server.close(res));
    expect((await chat(base1)).headers.get('x-badgr-route')).toBe('backup');
    ollama.server = http.createServer(); // keep afterEach close() valid
  });

  it('a local timeout goes to the approved backup', async () => {
    await configureBackup();
    await mgmt('/api/settings', { method: 'PUT', body: { localTimeoutMs: 1000 } });
    ollama.server.removeAllListeners('request');
    ollama.server.on('request', () => {}); // accepts, never answers
    const r = await chat(base1);
    expect(r.headers.get('x-badgr-route')).toBe('backup');
    expect((await r.json()).badgr.fallback.reason).toBe('local_timeout');
  });

  it('9. blocks a request that could exceed the monthly limit, with no provider call', async () => {
    await configureBackup({ monthlyCapUsd: 0.0001 });
    ollamaScript = () => [500, {}];
    const r = await chat(base1);
    expect(r.status).toBe(402);
    expect((await r.json()).error.code).toBe('backup_cost_limit');
    expect(backup.calls).toHaveLength(0);
    expect(app.ledger.spentUsd()).toBe(0);
  });

  it('9. stops once cumulative spend reaches the limit', async () => {
    await configureBackup({ monthlyCapUsd: 0.0006, maxOutputTokens: 10 });
    ollamaScript = () => [500, {}];
    const codes = [];
    for (let i = 0; i < 4; i += 1) { const r = await chat(base1); codes.push(r.status); }
    expect(codes[0]).toBe(200);
    expect(codes).toContain(402);
    expect(app.ledger.spentUsd()).toBeLessThanOrEqual(0.0006);
  });

  it('10. a failing backup is reported once, never retried, and charges nothing for a refusal', async () => {
    await configureBackup();
    ollamaScript = () => [500, {}];
    backupReply = () => [503, { error: 'down' }];
    const r = await chat(base1);
    expect(r.status).toBe(502);
    const j = await r.json();
    expect(j.error.code).toBe('backup_failed');
    expect(j.error.badgr.attempts.map((a) => a.route)).toEqual(['local', 'backup']);
    expect(backup.calls).toHaveLength(1);
    expect(app.ledger.spentUsd()).toBe(0);
    expect(JSON.stringify(j)).not.toContain('sk-test');
  });

  it('explicit selection of the backup model skips local, and is refused when unavailable', async () => {
    let r = await chat({ ...base1, model: 'badgr-backup' });
    expect(r.status).toBe(403);
    expect(backup.calls).toHaveLength(0);
    await configureBackup();
    r = await chat({ ...base1, model: 'badgr-backup' });
    expect((await r.json()).choices[0].message.content).toBe('backup answer');
    expect(chatCalls()).toHaveLength(0);
  });

  it('never returns the backup key from any settings call', async () => {
    await configureBackup();
    const all = JSON.stringify(await (await mgmt('/api/settings')).json());
    expect(all).not.toContain('sk-test');
    expect(JSON.parse(all).backup).toMatchObject({ keySet: true, ready: true, missing: [] });
    if (process.platform !== 'win32') expect(fs.statSync(path.join(dir, 'backup-key.json')).mode & 0o777).toBe(0o600);   // Windows has ACLs, not mode bits
  });
});

describe('11-12. unsupported operations and existing behaviour', () => {
  it('image and video generation return an explicit capability error', async () => {
    for (const p of ['/v1/images/generations', '/v1/videos/generations', '/v1/audio/transcriptions']) {
      const r = await gw(p, { prompt: 'cat' });
      expect(r.status).toBe(501);
      expect((await r.json()).error.type).toBe('capability_unsupported');
    }
  });

  it('keeps authentication on the existing routes', async () => {
    expect((await fetch(base + '/v1/chat/completions', { method: 'POST', body: '{}' })).status).toBe(401);
    expect((await fetch(base + '/v1/images/generations', { method: 'POST' })).status).toBe(401);
  });
});
