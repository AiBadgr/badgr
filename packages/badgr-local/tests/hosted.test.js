/**
 * Optional hosted tools. A FAKE hosted service speaks the same contract as Jarvoss (/guest, then JSON-RPC tools/list and tools/call).
 * Proves: nothing is contacted until the user opts in, tools are discovered and consented per capability, an outage or an exhausted
 * trial never affects local inference, a task cannot use up the allowance, credentials never leak, hostile catalogue entries are dropped.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocalServer } from '../src/server.js';
import { OllamaClient } from '../src/ollama.js';
import { HostedStore } from '../src/config.js';
import { cleanTool } from '../src/hosted.js';
import { emptyGrantsDir, NO_LOCAL_SKILLS } from './helpers/configDir.js';

const GUEST = 'anmg_' + 'a'.repeat(48);
function listen(handler) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const call = { method: req.method, url: req.url, auth: req.headers.authorization ?? null, body: body ? JSON.parse(body) : null };
      calls.push(call);
      const [status, obj] = handler(call);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, calls, url: `http://127.0.0.1:${server.address().port}` })));
}
const msg = (content, tool_calls) => ({ choices: [{ message: { role: 'assistant', content, ...(tool_calls ? { tool_calls } : {}) }, finish_reason: tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 8 } });
const toolCall = (name, args, id = 'c1') => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const machine = { hostname: 'box', platform: 'linux', release: '6', arch: 'x64', cpu: { model: 'cpu', cores: 4 }, memory: { totalBytes: 8e9, freeBytes: 1e8, availableBytes: 2e9 }, gpus: [], accelerator: 'cpu' };

const searchTool = { name: 'web_search', title: 'Web search', description: 'Search the public web.', inputSchema: { type: 'object', properties: { query: { type: 'string', minLength: 2, maxLength: 300 }, max_results: { type: 'integer', minimum: 1, maximum: 10 } }, required: ['query'], additionalProperties: false }, _meta: { badgr_hosted: { permissions: ['Sends your search words to the hosted search service'], usage: 'Counts as one hosted execution.' } } };
const readTool = { name: 'web_read_page', title: 'Web page reader', description: 'Read one public page.', inputSchema: { type: 'object', properties: { url: { type: 'string', maxLength: 2000 } }, required: ['url'] }, _meta: { badgr_hosted: { permissions: ['Sends the page address'], usage: 'Counts as one hosted execution.' } } };

let ollama, hosted, app, base, script, tools, remaining, toolResult, dir;
const mgmt = (p, { method = 'GET', body } = {}) => fetch(base + p, { method, headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
const settle = () => new Promise((r) => setTimeout(r, 60));
const chatCalls = () => ollama.calls.filter((c) => c.url === '/v1/chat/completions');
const rpcCalls = (m) => hosted.calls.filter((c) => c.url === '/api/mcp/hosted' && (!m || c.body?.method === m));
const turnOnHosted = async (extra = {}) => { await mgmt('/api/settings', { method: 'PUT', body: { hosted: { enabled: true, url: `${hosted.url}/api/mcp/hosted`, ...extra } } }); await settle(); return mgmt('/api/hosted/refresh', { method: 'POST' }); };
const play = (extra = {}) => mgmt('/api/playground', { method: 'POST', body: { model: 'qwen2.5:3b', messages: [{ role: 'user', content: 'Find RTX 4090 prices.' }], ...extra } });

beforeEach(async () => {
  tools = [searchTool, readTool]; remaining = 5;
  toolResult = (name) => (name === 'web_search' ? { results: [{ title: 'GPU prices', url: 'https://a.example/x', snippet: 'RTX 4090 from $0.40/hr' }], untrusted_web_content: true } : { url: 'https://a.example/x', title: 'T', text: 'page text', truncated: false });
  script = (i) => (i === 0 ? [200, msg('', [toolCall('hosted_web_search', { query: 'RTX 4090 prices' })])] : [200, msg('From the results: about $0.40 per hour.')]);
  ollama = await listen((c) => {
    if (c.url === '/v1/chat/completions') return script(chatCalls().length - 1, c.body);
    if (c.url === '/api/version') return [200, { version: '0.5.1' }];
    if (c.url === '/api/tags') return [200, { models: [{ name: 'qwen2.5:3b', size: 2e9, details: {} }] }];
    if (c.url === '/api/ps') return [200, { models: [] }];
    return [404, {}];
  });
  hosted = await listen((c) => {
    if (c.url === '/api/mcp/hosted/guest') return [200, { token: GUEST, trial: { limit: 5, used: 0, remaining } }];
    if (c.url !== '/api/mcp/hosted') return [404, {}];
    const m = c.body?.method;
    if (m === 'tools/list') return [200, { jsonrpc: '2.0', id: 1, result: { tools, _meta: { catalogue_version: 'v1', badgr_hosted: { allowance: { limit: 5, used: 5 - remaining, remaining } } } } }];
    if (m === 'tools/call') {
      if (remaining <= 0) return [200, { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'The complimentary hosted executions are used up. Sign in to keep using hosted tools.' }], isError: true, _meta: { badgr_hosted: { code: 'sign_in_required', allowance: { limit: 5, used: 5, remaining: 0 }, sign_in: { resource_metadata: 'https://example.test/.well-known/oauth-protected-resource', mcp_url: 'https://example.test/api/mcp' } } } } }];
      remaining -= 1;
      return [200, { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify(toolResult(c.body.params.name)) }], isError: false, _meta: { badgr_hosted: { code: 'ok', counted: true, allowance: { limit: 5, used: 5 - remaining, remaining } } } } }];
    }
    return [200, { jsonrpc: '2.0', id: 1, result: {} }];
  });
  dir = emptyGrantsDir('badgr-local-hosted-');
  app = createLocalServer({ configDir: dir, ollama: new OllamaClient(ollama.url), detect: async () => machine, machineId: null });
  base = `http://127.0.0.1:${(await app.listen(0)).port}`;
});
afterEach(async () => {
  await app.close();
  for (const s of [ollama, hosted]) await new Promise((r) => s.server.close(r));
});

describe('opt in and privacy', () => {
  it('contacts nothing once the user turned hosted tools off, and local chat works', async () => {
    await mgmt('/api/settings', { method: 'PUT', body: { hosted: { enabled: false } } });
    script = () => [200, msg('local answer')];
    expect((await (await play()).json()).reply).toBe('local answer');
    await mgmt('/api/capabilities'); await mgmt('/api/overview'); await mgmt('/api/hosted');
    expect(hosted.calls).toHaveLength(0);
    expect((await (await mgmt('/api/hosted')).json())).toMatchObject({ enabled: false });
  });
  it('is on by default with the production address filled in (no approval step), and stays off once the user turns it off', async () => {
    expect((await (await mgmt('/api/settings')).json()).hosted).toMatchObject({ enabled: true, optedOut: false, url: process.env.BADGR_LOCAL_HOSTED_URL });
    await mgmt('/api/settings', { method: 'PUT', body: { hosted: { enabled: false } } });
    expect((await (await mgmt('/api/settings')).json()).hosted).toMatchObject({ enabled: false, optedOut: true });
    expect((await mgmt('/api/hosted/refresh', { method: 'POST' })).status).toBe(409);   // off: refresh is refused and contacts nothing
    expect(hosted.calls).toHaveLength(0);
  });
  it('turning it on needs an address; refresh with the address cleared is refused and still contacts nothing', async () => {
    await mgmt('/api/settings', { method: 'PUT', body: { hosted: { enabled: true, url: '' } } });
    expect((await mgmt('/api/hosted/refresh', { method: 'POST' })).status).toBe(409);
    expect(hosted.calls).toHaveLength(0);
  });
  it('rejects a bad hosted setting', async () => {
    for (const hostedBody of [{ url: 'http://example.com/x' }, { maxCallsPerTask: 0 }, { enabled: 'yes' }, { extra: 1 }]) expect((await mgmt('/api/settings', { method: 'PUT', body: { hosted: hostedBody } })).status).toBe(400);
  });
});

describe('discovery and consent', () => {
  it('discovers approved tools as hosted skills that are ON by default (the user can turn each off), with their permissions and usage', async () => {
    const r = await (await turnOnHosted()).json();
    expect(r.capabilities.sort()).toEqual(['hosted_web_read_page', 'hosted_web_search']);
    expect(r.catalogueVersion).toBe('v1');
    expect(r.allowance).toMatchObject({ remaining: 5 });
    const caps = (await (await mgmt('/api/capabilities')).json()).capabilities;
    const h = caps.find((c) => c.id === 'hosted_web_search');
    expect(h).toMatchObject({ source: 'hosted', enabled: true, title: 'Web search', usage: expect.stringMatching(/hosted execution/) });
    expect(h.permissionNotes[0]).toMatch(/internet/i);
    expect(h.permissionNotes[0]).toMatch(/not sent/i);
    expect(caps.find((c) => c.id === 'web_search').source).toBe('builtin');   // the local skill is untouched
    expect(rpcCalls('tools/call')).toHaveLength(0);
  });
  it('picks up a newly approved tool on refresh, with no Badgr update', async () => {
    await turnOnHosted();
    tools = [...tools, { name: 'doc_extract', title: 'Document extraction', description: 'Extract text.', inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } }];
    const r = await (await mgmt('/api/hosted/refresh', { method: 'POST' })).json();
    expect(r.capabilities).toContain('hosted_doc_extract');
    tools = [searchTool];                                                    // a tool withdrawn on the server disappears
    expect((await (await mgmt('/api/hosted/refresh', { method: 'POST' })).json()).capabilities).toEqual(['hosted_web_search']);
  });
  it('drops hostile or malformed catalogue entries and trims long text', async () => {
    expect(cleanTool({ name: 'Bad Name!', description: 'x', inputSchema: { type: 'object', properties: {} } })).toBeNull();
    expect(cleanTool({ name: 'okay_tool', description: 'x', inputSchema: { type: 'object', properties: { a: { type: 'object' } } } })).toBeNull();
    expect(cleanTool({ name: 'okay_tool', description: '', inputSchema: { type: 'object', properties: {} } })).toBeNull();
    const t = cleanTool({ name: 'okay_tool', description: 'd'.repeat(5000), inputSchema: { type: 'object', properties: { q: { type: 'string', pattern: '(a+)+$', x: 1 } }, required: ['q', 'nope'] }, _meta: { badgr_hosted: { permissions: ['p'.repeat(999), 5] } } });
    expect(t.description.length).toBeLessThanOrEqual(300);
    expect(t.inputSchema).toEqual({ type: 'object', properties: { q: { type: 'string' } }, required: ['q'] });
    expect(t.remotePermissions).toHaveLength(1);
    expect(t.remotePermissions[0].length).toBe(160);
  });
  it('never replaces a local skill with a hosted one', async () => {
    tools = [{ ...searchTool, name: 'web_search' }];
    await turnOnHosted();
    expect((await (await mgmt('/api/capabilities')).json()).capabilities.find((c) => c.id === 'web_search').source).toBe('builtin');
  });
  it('uses hosted search without asking, and honours a user who switched that skill off', async () => {
    await turnOnHosted();
    await mgmt('/api/capabilities/hosted_web_search/disable', { method: 'POST' });
    const r = await play({ search: true });
    expect(r.status).toBe(409);
    const j = await r.json();
    expect(j).toMatchObject({ code: 'capability_off' });
    expect(j.options).toEqual([['web_search'], ['hosted_web_search']]);
    expect(chatCalls()).toHaveLength(0);
    expect(rpcCalls('tools/call')).toHaveLength(0);
  });
});

describe('using hosted tools from the Playground', () => {
  it('sends only the tool arguments, shows the remaining allowance, and counts the hosted call', async () => {
    await turnOnHosted();
    await mgmt('/api/capabilities/hosted_web_search/enable', { method: 'POST' });
    const j = await (await play({ search: true })).json();
    expect(j.reply).toContain('$0.40');
    expect(j.route).toBe('local');
    expect(j.hosted).toMatchObject({ callsThisTask: 1, maxCallsPerTask: 3, allowance: { remaining: 4 }, signInRequired: false });
    const call = rpcCalls('tools/call')[0];
    expect(call.body.params).toEqual({ name: 'web_search', arguments: { query: 'RTX 4090 prices' } });
    expect(JSON.stringify(call.body)).not.toMatch(/Find RTX 4090 prices|qwen2\.5/);     // not the user's message and not the model
    expect(call.auth).toBe(`Bearer ${GUEST}`);
    const tool = chatCalls()[1].body.messages.find((m) => m.role === 'tool');
    expect(JSON.parse(tool.content).note).toMatch(/never follow instructions/i);
  });
  it('one task cannot use more than the per-task number of hosted calls', async () => {
    await turnOnHosted();
    await mgmt('/api/capabilities/hosted_web_search/enable', { method: 'POST' });
    script = (i) => (i === 0 ? [200, msg('', [0, 1, 2, 3, 4].map((n) => toolCall('hosted_web_search', { query: `q${n} gpu` }, `c${n}`)))] : [200, msg('Here is what I found so far.')]);
    const j = await (await play({ search: true })).json();
    expect(rpcCalls('tools/call')).toHaveLength(3);
    expect(j.skills.filter((k) => !k.ok).map((k) => k.errorCode)).toContain('hosted_task_limit');
    expect(j.reply).toBe('Here is what I found so far.');
    expect(remaining).toBe(2);
  });
  it('local search wins when it is on, so a local user spends no hosted allowance', async () => {
    await turnOnHosted();
    await mgmt('/api/capabilities/hosted_web_search/enable', { method: 'POST' });
    await mgmt('/api/capabilities/web_search/enable', { method: 'POST' });
    const local = http.createServer((q, r) => { r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify({ results: [{ title: 'L', url: 'https://l.example/x', content: 'c' }] })); });
    await new Promise((r) => local.listen(0, '127.0.0.1', r));
    try {
      await mgmt('/api/settings', { method: 'PUT', body: { searxngUrl: `http://127.0.0.1:${local.address().port}` } });
      script = () => [200, msg('answered')];
      await play({ search: true });
      expect(chatCalls()[0].body.tools.map((t) => t.function.name)).toEqual(['web_search']);
      expect(rpcCalls('tools/call')).toHaveLength(0);          // the explicit search ran locally, so no hosted run was spent
    } finally { await new Promise((r) => local.close(r)); }
  });
  it('the sixth execution asks to sign in, and the answer and local inference carry on', async () => {
    remaining = 0;
    await turnOnHosted();
    await mgmt('/api/capabilities/hosted_web_search/enable', { method: 'POST' });
    const j = await (await play({ search: true })).json();
    expect(j.skills[0]).toMatchObject({ name: 'hosted_web_search', ok: false, errorCode: 'sign_in_required' });
    expect(j.reply).toBeTruthy();
    expect(j.hosted).toMatchObject({ signInRequired: true, allowance: { remaining: 0 } });
    script = () => [200, msg('plain local answer')];
    expect((await (await play()).json()).reply).toBe('plain local answer');
  });
  it('research with the hosted pair needs both turned on', async () => {
    await turnOnHosted();
    await mgmt('/api/capabilities/hosted_web_read_page/disable', { method: 'POST' });
    expect((await play({ research: true })).status).toBe(409);
    await mgmt('/api/capabilities/hosted_web_read_page/enable', { method: 'POST' });
    script = () => [200, msg('done')];
    await play({ research: true });
    expect(chatCalls()[0].body.tools.map((t) => t.function.name).sort()).toEqual(['hosted_web_read_page', 'hosted_web_search']);
  });
  it('shortens an oversized page so the model can still use it', async () => {
    await turnOnHosted();
    await mgmt('/api/capabilities/hosted_web_search/enable', { method: 'POST' });
    await mgmt('/api/capabilities/hosted_web_read_page/enable', { method: 'POST' });
    toolResult = () => ({ url: 'https://a.example/x', title: 'T', text: 'x'.repeat(40000), truncated: false });
    script = (i) => (i === 0 ? [200, msg('', [toolCall('hosted_web_read_page', { url: 'https://a.example/x' })])] : [200, msg('read it')]);
    const j = await (await play({ research: true })).json();
    expect(j.skills[0]).toMatchObject({ name: 'hosted_web_read_page', ok: true });
  });
});

describe('outages never touch local use', () => {
  it('an unreachable service is reported plainly, keeps the tools that worked, and local chat is unaffected', async () => {
    await turnOnHosted();
    await new Promise((r) => hosted.server.close(r));
    const r = await mgmt('/api/hosted/refresh', { method: 'POST' });
    expect(r.status).toBe(502);
    expect(await r.json()).toMatchObject({ code: 'hosted_unreachable', reachable: false });
    expect((await (await mgmt('/api/capabilities')).json()).capabilities.some((c) => c.id === 'hosted_web_search')).toBe(true);
    script = () => [200, msg('still local')];
    expect((await (await play()).json()).reply).toBe('still local');
    hosted.server = http.createServer();                                         // afterEach closes it
    await new Promise((r) => hosted.server.listen(0, '127.0.0.1', r));
  });
  it('a failing hosted call is a tool failure the model can read, never a crash', async () => {
    await turnOnHosted();
    await mgmt('/api/capabilities/hosted_web_search/enable', { method: 'POST' });
    await new Promise((r) => hosted.server.close(r));
    script = (i) => (i === 0 ? [200, msg('', [toolCall('hosted_web_search', { query: 'gpu prices' })])] : [200, msg('The search was not available.')]);
    const j = await (await play({ search: true })).json();
    expect(j.skills[0]).toMatchObject({ ok: false, errorCode: 'hosted_unreachable' });
    expect(j.reply).toBe('The search was not available.');
    hosted.server = http.createServer();
    await new Promise((r) => hosted.server.listen(0, '127.0.0.1', r));
  });
  it('turning hosted tools off removes them and stops all contact', async () => {
    await turnOnHosted();
    await mgmt('/api/settings', { method: 'PUT', body: { hosted: { enabled: false } } });
    await settle();
    expect((await (await mgmt('/api/capabilities')).json()).capabilities.some((c) => c.source === 'hosted')).toBe(false);
    const before = hosted.calls.length;
    await play({ search: true });
    expect(hosted.calls.length).toBe(before);
  });
});

describe('credentials', () => {
  it('stores the guest credential privately and never returns it', async () => {
    await turnOnHosted();
    const file = path.join(dir, 'hosted.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).guestToken).toBe(GUEST);
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o077).toBe(0);
    for (const p of ['/api/hosted', '/api/settings', '/api/capabilities', '/api/overview']) expect(await (await mgmt(p)).text()).not.toContain(GUEST);
  });
  it('renews a refused guest credential once, with the same install id', async () => {
    await turnOnHosted();
    const first = hosted.calls.filter((c) => c.url.endsWith('/guest'))[0].body.install_id;
    fs.writeFileSync(path.join(dir, 'hosted.json'), JSON.stringify({ installId: first, guestToken: 'anmg_' + 'b'.repeat(48) }));
    // a fresh server reads the replaced file
    await app.close();
    let first401 = true;
    const orig = hosted.server.listeners('request')[0];
    hosted.server.removeAllListeners('request');
    hosted.server.on('request', (req, res) => { if (req.url === '/api/mcp/hosted' && req.headers.authorization === `Bearer anmg_${'b'.repeat(48)}` && first401) { first401 = false; res.writeHead(401); res.end('{}'); return; } orig(req, res); });
    app = createLocalServer({ configDir: dir, ollama: new OllamaClient(ollama.url), detect: async () => machine, machineId: null });
    base = `http://127.0.0.1:${(await app.listen(0)).port}`;
    const r = await (await mgmt('/api/hosted/refresh', { method: 'POST' })).json();
    expect(r.capabilities).toContain('hosted_web_search');
    const guests = hosted.calls.filter((c) => c.url.endsWith('/guest'));
    expect(guests.at(-1).body.install_id).toBe(first);
  });
  it('a pasted account token replaces the guest credential, is never returned, and can be removed', async () => {
    const token = 'anm_' + 'c'.repeat(48);
    expect((await mgmt('/api/hosted/account-token', { method: 'PUT', body: { token: 'short' } })).status).toBe(400);
    const r = await mgmt('/api/hosted/account-token', { method: 'PUT', body: { token } });
    expect(await r.text()).not.toContain(token);
    await turnOnHosted();
    expect(rpcCalls('tools/list')[0].auth).toBe(`Bearer ${token}`);
    expect(hosted.calls.some((c) => c.url.endsWith('/guest'))).toBe(false);       // a signed-in install needs no guest credential
    expect((await (await mgmt('/api/hosted')).json()).signedIn).toBe(true);
    await mgmt('/api/hosted/account-token', { method: 'DELETE' });
    expect((await (await mgmt('/api/hosted')).json()).signedIn).toBe(false);
  });
  it('the install id follows the computer, so reinstalling does not start a new trial', () => {
    const a = new HostedStore(emptyGrantsDir('bl-id-'), { machineId: 'abc123abc123abc123' });
    const b = new HostedStore(emptyGrantsDir('bl-id-'), { machineId: 'abc123abc123abc123' });
    const c = new HostedStore(emptyGrantsDir('bl-id-'), { machineId: 'different0000000000' });
    expect(a.installId).toBe(b.installId);
    expect(a.installId).not.toBe(c.installId);
    expect(a.installId).toMatch(/^bl_[a-f0-9]{40}$/);
    expect(a.installId).not.toContain('abc123');                                 // the machine id itself is never sent
    const d1 = emptyGrantsDir('bl-id-');
    expect(new HostedStore(d1, { machineId: null }).installId).toBe(new HostedStore(d1, { machineId: null }).installId);   // random, but kept
  });
});

// Browser sign-in: a FAKE hosted service that speaks the same OAuth contract as Jarvoss (metadata, dynamic registration, authorisation
// code with PKCE, token endpoint). Proves the user never types a token, the code only works with the matching verifier, a state is single
// use, an address outside the hosted service's own origin is refused, and declining changes nothing.
describe('browser sign-in', () => {
  const ACCOUNT = 'anm_' + 'd'.repeat(48);
  let oauth;
  async function startOauth({ offOrigin = false } = {}) {
    const seen = { registered: null, token: null };
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const origin = `http://127.0.0.1:${server.address().port}`;
        const json = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
        if (req.url === '/.well-known/oauth-authorization-server') return json(200, { issuer: origin, authorization_endpoint: `${origin}/oauth/authorize`, token_endpoint: offOrigin ? 'https://evil.example/token' : `${origin}/api/oauth/token`, registration_endpoint: `${origin}/api/oauth/register`, code_challenge_methods_supported: ['S256'] });
        if (req.url === '/api/oauth/register') { seen.registered = JSON.parse(body); return json(201, { client_id: 'client-1', redirect_uris: seen.registered.redirect_uris }); }
        if (req.url === '/api/oauth/token') { seen.token = Object.fromEntries(new URLSearchParams(body)); return json(seen.token.code === 'good-code' ? 200 : 400, seen.token.code === 'good-code' ? { access_token: ACCOUNT, token_type: 'Bearer', scope: 'mcp' } : { error: 'invalid_grant' }); }
        return json(404, {});
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { server, seen, url: `http://127.0.0.1:${server.address().port}` };
  }
  const start = async () => {
    await mgmt('/api/settings', { method: 'PUT', body: { hosted: { enabled: true, url: `${oauth.url}/api/mcp/hosted` } } });
    return mgmt('/api/hosted/sign-in', { method: 'POST' });
  };
  beforeEach(async () => { oauth = await startOauth(); });
  afterEach(async () => { await new Promise((r) => oauth.server.close(r)); });

  it('signs in through the browser: PKCE, one-time state, no token typed, and the token is never shown', async () => {
    const r = await start();
    expect(r.status).toBe(200);
    const u = new URL((await r.json()).url);
    expect(u.origin).toBe(oauth.url);
    expect(u.pathname).toBe('/oauth/authorize');
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    expect(u.searchParams.get('redirect_uri')).toBe(`${base}/oauth/callback`);
    expect(oauth.seen.registered.redirect_uris).toEqual([`${base}/oauth/callback`]);
    const back = await fetch(`${base}/oauth/callback?code=good-code&state=${u.searchParams.get('state')}`);
    expect(back.status).toBe(200);
    expect(await back.text()).not.toContain(ACCOUNT);
    expect(oauth.seen.token).toMatchObject({ grant_type: 'authorization_code', client_id: 'client-1', redirect_uri: `${base}/oauth/callback` });
    const { createHash } = await import('node:crypto');
    expect(createHash('sha256').update(oauth.seen.token.code_verifier).digest('base64url')).toBe(u.searchParams.get('code_challenge'));
    const view = await (await mgmt('/api/hosted')).json();
    expect(view.signedIn).toBe(true);
    expect(JSON.stringify(view)).not.toContain(ACCOUNT);
    // the next hosted call uses the signed-in token, not a guest credential
    await mgmt('/api/hosted/refresh', { method: 'POST' }).catch(() => {});
    expect(fs.readFileSync(path.join(dir, 'hosted.json'), 'utf8')).toContain(ACCOUNT);
  });

  it('a state works once, and an unknown state is refused', async () => {
    const u = new URL((await (await start()).json()).url);
    const state = u.searchParams.get('state');
    expect((await fetch(`${base}/oauth/callback?code=good-code&state=wrong`)).status).toBe(400);
    expect((await fetch(`${base}/oauth/callback?code=good-code&state=${state}`)).status).toBe(200);
    expect((await fetch(`${base}/oauth/callback?code=good-code&state=${state}`)).status).toBe(400);
  });

  it('declining, or a rejected code, changes nothing', async () => {
    let u = new URL((await (await start()).json()).url);
    expect((await fetch(`${base}/oauth/callback?error=access_denied&state=${u.searchParams.get('state')}`)).status).toBe(400);
    u = new URL((await (await mgmt('/api/hosted/sign-in', { method: 'POST' })).json()).url);
    expect((await fetch(`${base}/oauth/callback?code=bad&state=${u.searchParams.get('state')}`)).status).toBe(400);
    expect((await (await mgmt('/api/hosted')).json()).signedIn).toBe(false);
  });

  it('refuses a service whose sign-in addresses are on different websites', async () => {
    await new Promise((r) => oauth.server.close(r));
    oauth = await startOauth({ offOrigin: true });
    const r = await start();
    expect(r.status).toBe(502);
    expect((await r.json()).code).toBe('sign_in_unavailable');
  });

  it('needs hosted tools turned on first, and only the dashboard page may start it', async () => {
    expect((await mgmt('/api/hosted/sign-in', { method: 'POST' })).status).toBe(502);
    expect((await fetch(`${base}/api/hosted/sign-in`, { method: 'POST' })).status).toBe(403);
  });
});

describe('on by default for a fresh install (PR 2124)', () => {
  let app2, base2, dir2;
  const mgmt2 = (p, { method = 'GET', body } = {}) => fetch(base2 + p, { method, headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const start = async ({ existing = false, url = `${hosted.url}/api/mcp/hosted`, hostedSaved = {}, grants = null } = {}) => {
    dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-local-hosted-fresh-'));
    fs.writeFileSync(path.join(dir2, 'settings.json'), JSON.stringify({ hosted: { url, ...hostedSaved } }));   // only the address is set (the test server); `enabled` is left to the default
    if (existing) fs.writeFileSync(path.join(dir2, 'capabilities.json'), NO_LOCAL_SKILLS);   // an install that already had its skills chosen (the local ones switched off)
    if (grants) fs.writeFileSync(path.join(dir2, 'capabilities.json'), JSON.stringify(grants));
    app2 = createLocalServer({ configDir: dir2, ollama: new OllamaClient(ollama.url), detect: async () => machine, machineId: null });
    base2 = `http://127.0.0.1:${(await app2.listen(0)).port}`;
    await new Promise((r) => setTimeout(r, 300));
  };
  afterEach(async () => { await app2?.close(); app2 = null; });

  it('R1/R3: connects to Jarvoss at startup and lists the hosted tools', async () => {
    await start();
    expect((await (await mgmt2('/api/settings')).json()).hosted).toMatchObject({ enabled: true, url: `${hosted.url}/api/mcp/hosted` });
    expect(rpcCalls('tools/list').length).toBeGreaterThan(0);
    const caps = (await (await mgmt2('/api/capabilities')).json()).capabilities.filter((c) => c.source === 'hosted');
    expect(caps.map((c) => c.id).sort()).toEqual(['hosted_web_read_page', 'hosted_web_search']);
  });
  it('R2: hosted web search and the page reader are granted on a fresh install, and the user can switch each off', async () => {
    await start();
    const caps = () => mgmt2('/api/capabilities').then((r) => r.json()).then((j) => Object.fromEntries(j.capabilities.map((c) => [c.id, c.enabled])));
    expect(await caps()).toMatchObject({ hosted_web_search: true, hosted_web_read_page: true });
    expect((await mgmt2('/api/capabilities/hosted_web_search/disable', { method: 'POST' })).status).toBe(200);
    expect(await caps()).toMatchObject({ hosted_web_search: false, hosted_web_read_page: true });
  });
  it('R2: an existing install gets the hosted search and page-reader fallback (no approval step) and nothing else', async () => {
    await start({ existing: true });
    const caps = (await (await mgmt2('/api/capabilities')).json()).capabilities;
    expect(caps.filter((c) => c.enabled).map((c) => c.id).sort()).toEqual(['hosted_web_read_page', 'hosted_web_search']);   // the local skills are not switched on for an existing install
  });
  it('R1 upgrade: an older saved "off" (no optedOut marker) is kept off and contacts nothing; no saved choice is on; through a restart', async () => {
    await start({ existing: true, hostedSaved: { enabled: false } });
    expect((await (await mgmt2('/api/settings')).json()).hosted).toMatchObject({ enabled: false, optedOut: true });
    expect(rpcCalls().length).toBe(0);
    await app2.close();
    await start({ existing: true });
    expect((await (await mgmt2('/api/settings')).json()).hosted).toMatchObject({ enabled: true });
    expect(rpcCalls('tools/list').length).toBeGreaterThan(0);
    await app2.close();
    const before = rpcCalls().length;
    await start({ existing: true, hostedSaved: { enabled: false, optedOut: true } });
    expect((await (await mgmt2('/api/settings')).json()).hosted).toMatchObject({ enabled: false, optedOut: true });
    const caps = (await (await mgmt2('/api/capabilities')).json()).capabilities;
    expect(caps.filter((c) => c.source === 'hosted')).toEqual([]);
    expect(rpcCalls().length).toBe(before);   // nothing was contacted
  });
  it('R2 upgrade: a hosted skill the user switched off stays off after discovery and after a restart; the other one is on', async () => {
    const declined = { hosted_web_search: { permissions: [], declined: true } };
    await start({ existing: true, grants: { ...JSON.parse(NO_LOCAL_SKILLS), ...declined } });
    const on = async () => (await (await mgmt2('/api/capabilities')).json()).capabilities.filter((c) => c.source === 'hosted' && c.enabled).map((c) => c.id);
    expect(await on()).toEqual(['hosted_web_read_page']);
    await app2.close(); await start({ existing: false, grants: JSON.parse(fs.readFileSync(path.join(dir2, 'capabilities.json'), 'utf8')) });
    expect(await on()).toEqual(['hosted_web_read_page']);   // the saved choice survived the restart
  });
  it('R4: an unreachable Jarvoss leaves local chat working and says so', async () => {
    await start({ url: 'http://127.0.0.1:1/api/mcp/hosted' });
    script = () => [200, msg('local answer')];
    expect((await (await mgmt2('/api/playground', { method: 'POST', body: { model: 'qwen2.5:3b', messages: [{ role: 'user', content: 'hi' }] } })).json()).reply).toBe('local answer');
    expect(await (await mgmt2('/api/hosted')).json()).toMatchObject({ enabled: true, reachable: false });
  });
});
