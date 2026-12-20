/**
 * R14: the Playground's explicit Search control works even when the model does not choose the search tool (a small model often will
 * not, and some cannot use tools at all). Real HTTP against a FAKE Ollama (JSON and streaming), a FAKE search page and a FAKE Jarvoss.
 * They prove Badgr's behaviour; they do not measure any real model.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocalServer } from '../src/server.js';
import { OllamaClient } from '../src/ollama.js';

const machine = { hostname: 'box', platform: 'linux', release: '6', arch: 'x64', cpu: { model: 'cpu', cores: 4 }, memory: { totalBytes: 16e9, freeBytes: 4e9 }, gpus: [], accelerator: 'none' };
const GUEST = 'anmg_' + 'a'.repeat(48);
const PAGE = '<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Flaptops.example%2Fbest">Best laptops 2026</a><a class="result__snippet" href="x">Top picks</a>';
const calls = (s) => s.calls.filter((c) => c.url === '/v1/chat/completions');

function start(handler) {
  const log = { calls: [] };
  const server = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => { const call = { url: req.url, body: b && b.startsWith('{') ? JSON.parse(b) : null }; log.calls.push(call); handler(call, res); });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ ...log, calls: log.calls, server, url: `http://127.0.0.1:${server.address().port}` })));
}
const json = (res, status, obj, type = 'application/json') => { res.writeHead(status, { 'content-type': type }); res.end(typeof obj === 'string' ? obj : JSON.stringify(obj)); };

let ollama, builtin, jarvoss, app, base, modelBehaviour, searchReply, hostedHits;
const mgmt = (p, { method = 'GET', body } = {}) => fetch(base + p, { method, headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
const play = (extra = {}) => mgmt('/api/playground', { method: 'POST', body: { model: 'tiny:1b', messages: [{ role: 'user', content: 'find laptops' }], search: true, ...extra } });

beforeEach(async () => {
  hostedHits = 0;
  searchReply = () => [200, PAGE, 'text/html'];
  modelBehaviour = () => ({ content: 'Here is my answer.' });       // never chooses the tool
  ollama = await start((c, res) => {
    if (c.url === '/api/version') return json(res, 200, { version: '0.5.1' });
    if (c.url === '/api/tags') return json(res, 200, { models: [{ name: 'tiny:1b', size: 1e9, details: {} }] });
    if (c.url === '/api/ps') return json(res, 200, { models: [{ name: 'tiny:1b' }] });
    if (c.url !== '/v1/chat/completions') return json(res, 404, {});
    const b = modelBehaviour(c.body, calls(ollama).length - 1);
    if (b.status) return json(res, b.status, { error: { message: b.error } });
    if (c.body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (b.tool_calls) res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: b.tool_calls.map((t, i) => ({ index: i, ...t })) }, finish_reason: null }] })}\n\n`);
      else res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: b.content }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: b.tool_calls ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`);
      return res.end();
    }
    return json(res, 200, { choices: [{ message: { role: 'assistant', content: b.content ?? '', ...(b.tool_calls ? { tool_calls: b.tool_calls } : {}) }, finish_reason: b.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 3 } });
  });
  builtin = await start((c, res) => { const [st, body, type] = searchReply(); json(res, st, body, type); });
  jarvoss = await start((c, res) => {
    if (c.url === '/api/mcp/hosted/guest') return json(res, 200, { token: GUEST, trial: { limit: 5, used: 0, remaining: 5 } });
    if (c.body?.method === 'tools/list') return json(res, 200, { jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'web_search', title: 'S', description: 'Hosted search.', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } }], _meta: { catalogue_version: 'v1' } } });
    if (c.body?.method === 'tools/call') { hostedHits += 1; return json(res, 200, { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ results: [{ title: 'Jarvoss laptops', url: 'https://jarvoss.example/l' }] }) }], isError: false, _meta: { badgr_hosted: { code: 'ok' } } } }); }
    return json(res, 200, { jsonrpc: '2.0', id: 1, result: {} });
  });
  const explicitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-local-explicit-'));
  fs.writeFileSync(path.join(explicitDir, 'settings.json'), JSON.stringify({ hosted: { enabled: false } }));   // covers the approval path, for an install that has hosted tools off
  app = createLocalServer({ configDir: explicitDir, ollama: new OllamaClient(ollama.url), detect: async () => machine, machineId: null, builtinSearchUrl: `${builtin.url}/html/`, searchHealthOnStart: false });
  base = `http://127.0.0.1:${(await app.listen(0)).port}`;
});
afterEach(async () => { await app.close(); for (const s of [ollama, builtin, jarvoss]) await new Promise((r) => s.server.close(r)); });

const toolMessage = (call) => call.body.messages.find((m) => m.role === 'tool');

describe('R14 explicit Search with a model that does not choose the tool', () => {
  it('buffered: Badgr runs the search, the model answers from real results, and the skill is reported', async () => {
    modelBehaviour = (body, i) => (i === 0 ? { content: 'No search needed.' } : { content: 'Best laptops: see https://laptops.example/best' });
    const j = await (await play()).json();
    expect(j.reply).toContain('laptops.example/best');
    expect(j.skills).toEqual([expect.objectContaining({ name: 'web_search', ok: true })]);
    expect(j.sources).toEqual(['https://laptops.example/best']);
    expect(calls(ollama)).toHaveLength(2);
    expect(JSON.parse(toolMessage(calls(ollama)[1]).content).results[0]).toMatchObject({ url: 'https://laptops.example/best' });
    expect(calls(ollama)[1].body.tools).toBeUndefined();          // it answers from the results; no second guess at tools
    expect(builtin.calls).toHaveLength(1);
  });
  it('streaming: the first answer is held back, the search runs, and only the grounded answer is streamed with its sources', async () => {
    modelBehaviour = (body, i) => (i === 0 ? { content: 'MODEL WITHOUT SEARCH' } : { content: 'Grounded answer.' });
    const text = await (await play({ stream: true })).text();
    expect(text).toContain('Grounded answer.');
    expect(text).not.toContain('MODEL WITHOUT SEARCH');
    const last = text.split('\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6))).find((o) => o.badgr);
    expect(last.badgr.tools).toEqual([expect.objectContaining({ name: 'web_search', ok: true })]);
    expect(last.badgr.sources).toEqual(['https://laptops.example/best']);
    expect(builtin.calls).toHaveLength(1);
  });
  it('a model that cannot use tools at all still gets a real search', async () => {
    modelBehaviour = (body) => (body.tools ? { status: 400, error: 'registry.ollama.ai/library/tiny:1b does not support tools' } : { content: 'Answer from results.' });
    const r = await play();
    const j = await r.json();
    expect(r.status).toBe(200);
    expect(j.reply).toBe('Answer from results.');
    expect(j.skills).toEqual([expect.objectContaining({ name: 'web_search', ok: true })]);
    expect(builtin.calls).toHaveLength(1);
  });
  it('a model that does choose the tool keeps its own query and is not searched a second time', async () => {
    modelBehaviour = (body, i) => (i === 0 ? { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'web_search', arguments: JSON.stringify({ query: 'best gaming laptops' }) } }] } : { content: 'done' });
    await (await play()).json();
    expect(builtin.calls).toHaveLength(1);
    expect(builtin.calls[0].url).toContain('q=best+gaming+laptops');
    modelBehaviour = (body, i) => (i === 0 ? { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'web_search', arguments: JSON.stringify({ query: 'best gaming laptops' }) } }] } : { content: 'done' });
    const text = await (await play({ stream: true })).text();
    expect(builtin.calls).toHaveLength(2);                      // one more call, from the streaming request, not two
    expect(text).toContain('done');
  });
  it('a failing search is reported to the model and the user, never hidden, and the answer still returns', async () => {
    searchReply = () => [503, 'down', 'text/plain'];
    modelBehaviour = (body, i) => (i === 0 ? { content: 'x' } : { content: 'I could not search.' });
    const j = await (await play()).json();
    expect(j.reply).toBe('I could not search.');
    expect(j.skills).toEqual([expect.objectContaining({ name: 'web_search', ok: false, errorCode: 'builtin_unavailable' })]);
    expect(JSON.parse(toolMessage(calls(ollama)[1]).content).error.code).toBe('search_unavailable');
    expect(toolMessage(calls(ollama)[1]).content).not.toMatch(/SearXNG|Built-in|Jarvoss/);   // the model never learns provider names, so it cannot repeat them to the user
    expect(hostedHits).toBe(0);                                  // Jarvoss was not approved
  });
  it('a failing search falls to Jarvoss only when it is approved', async () => {
    searchReply = () => [503, 'down', 'text/plain'];
    await mgmt('/api/settings', { method: 'PUT', body: { hosted: { enabled: true, url: `${jarvoss.url}/api/mcp/hosted` } } });
    expect((await mgmt('/api/search/approve-hosted', { method: 'POST' })).status).toBe(200);
    modelBehaviour = (body, i) => (i === 0 ? { content: 'x' } : { content: 'Found via backup.' });
    const j = await (await play()).json();
    expect(j.skills.map((s) => [s.name, s.ok])).toEqual([['web_search', false], ['hosted_web_search', true]]);
    expect(j.sources).toEqual(['https://jarvoss.example/l']);
    expect(hostedHits).toBe(1);
  });
  it('an ordinary message (no Search control) is never searched', async () => {
    const j = await (await play({ search: false })).json();
    expect(j.reply).toBe('Here is my answer.');
    expect(builtin.calls).toHaveLength(0);
  });
});
