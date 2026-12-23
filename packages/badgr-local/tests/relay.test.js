/**
 * The remote chat relay agent. Badgr is a FAKE http server (it hands out queued requests and records what it is sent) and
 * the model runtime is a FAKE Ollama-compatible server, so these tests prove Badgr Local's behaviour: off by default, only
 * outbound, only two allowed calls, no local tools, no paid backup, cancel on disconnect, secrets never shown.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createLocalServer } from '../src/server.js';
import { OllamaClient } from '../src/ollama.js';
import { cleanBase, RELAY_ALLOWED } from '../src/relay.js';
import { emptyGrantsDir } from './helpers/configDir.js';

const TOKEN = 'badgr-account-key-for-test';
let runtime, runtimeCalls, runtimeAborted, runtimeChunks, badgr, dirs, app, base, dir;

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
const wait = async (cond, ms = 4000) => { const t0 = Date.now(); while (!(await cond())) { if (Date.now() - t0 > ms) throw new Error('timed out waiting'); await new Promise((r) => setTimeout(r, 25)); } };

async function startRuntime() {
  runtimeCalls = []; runtimeAborted = 0; runtimeChunks = 3;
  const server = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => (body += c));
    req.on('end', () => {
      const json = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (req.url === '/api/version') return json({ version: '0.5.1' });
      if (req.url === '/api/tags') return json({ models: [{ name: 'qwen:3b', size: 2e9, details: { parameter_size: '3B', quantization_level: 'Q4_K_M' } }] });
      if (req.url === '/api/ps') return json({ models: [] });
      if (req.url === '/v1/models') return json({ object: 'list', data: [{ id: 'qwen:3b', object: 'model' }] });
      if (req.url === '/api/show') return json({ capabilities: ['completion'] });
      if (req.url === '/v1/chat/completions') {
        runtimeCalls.push({ url: req.url, headers: req.headers, body: body ? JSON.parse(body) : null });
        res.on('close', () => { if (!res.writableEnded) runtimeAborted += 1; });
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        let i = 0;
        const tick = () => { if (res.destroyed || res.writableEnded) return; if (i < runtimeChunks) { res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `w${i} ` } }] })}\n\n`); i += 1; setTimeout(tick, 40); } else { res.write('data: [DONE]\n\n'); res.end(); } };
        return tick();
      }
      json({ error: 'nope' }, 404);
    });
  });
  return { server, url: await listen(server) };
}

/** A fake Badgr: the endpoints the agent uses. Tests queue requests; it records every call and every chunk. */
async function startBadgr() {
  const st = { calls: [], queue: [], chunks: [], connectBody: null, token: TOKEN, cancelAfter: null, pollStatus: 200 };
  const server = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => (body += c));
    req.on('end', () => {
      st.calls.push(`${req.method} ${req.url.split('?')[0]}`);
      const json = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (req.headers.authorization !== `Bearer ${st.token}`) return json({ detail: 'Unauthorized' }, 401);
      if (req.url === '/v1/nodes/connect') { st.connectBody = JSON.parse(body); return json({ node_id: 'node_test1' }); }
      if (req.url === '/v1/nodes/node_test1/heartbeat') return json({ success: true });
      if (req.url.startsWith('/v1/nodes/node_test1/relay/next')) {
        if (st.pollStatus !== 200) return json({ detail: 'x' }, st.pollStatus);
        const job = st.queue.shift();
        if (job) return json(job);
        return setTimeout(() => json({}), 150);
      }
      const m = /^\/v1\/nodes\/node_test1\/relay\/([^/]+)\/chunks$/.exec(req.url);
      if (m) { const c = JSON.parse(body); st.chunks.push(c); return json({ cancel: st.cancelAfter !== null && st.chunks.length >= st.cancelAfter }); }
      json({ detail: 'nope' }, 404);
    });
  });
  st.server = server; st.url = await listen(server);
  return st;
}

async function start(over = {}) {
  dir = emptyGrantsDir('bl-relay-'); dirs.push(dir);
  app = createLocalServer({ configDir: dir, ollama: new OllamaClient(runtime.url), detect: async () => ({ platform: 'linux', arch: 'x64', cpu: { model: 'T', cores: 4 }, memory: { totalBytes: 8e9, freeBytes: 4e9 }, gpus: [] }), ...over });
  const { port } = await app.listen(0); base = `http://127.0.0.1:${port}`;
  return app;
}
const mgmt = (p, { method = 'GET', body, headers } = {}) => fetch(`${base}${p}`, { method, headers: { 'x-badgr-local': '1', 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
const enable = (extra = {}) => mgmt('/api/relay', { method: 'POST', body: { enabled: true, token: TOKEN, baseUrl: badgr.url, ...extra } });
const job = (over = {}) => ({ request_id: 'rly_1', method: 'POST', path: '/v1/chat/completions', body: JSON.stringify({ model: 'qwen:3b', messages: [{ role: 'user', content: 'hi' }], stream: true }), ...over });

beforeEach(async () => { dirs = []; runtime = await startRuntime(); badgr = await startBadgr(); });
afterEach(async () => {
  await app?.close(); app = null;
  await new Promise((r) => runtime.server.close(r)); await new Promise((r) => { badgr.server.closeAllConnections?.(); badgr.server.close(r); });
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

describe('R11 local only stays local', () => {
  it('is off by default: no connection to Badgr, no account needed, and local chat works', async () => {
    await start(); await new Promise((r) => setTimeout(r, 400));
    expect(badgr.calls).toEqual([]);
    expect(await (await mgmt('/api/relay')).json()).toMatchObject({ enabled: false, status: 'off', hasCredential: false, nodeId: null });
    const { key } = await (await mgmt('/api/clients', { method: 'POST', body: { label: 'My app' } })).json();
    const r = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'qwen:3b', messages: [{ role: 'user', content: 'hi' }] }) });
    expect(r.status).toBe(200);
    expect(fs.existsSync(path.join(dir, 'relay.json'))).toBe(false);
    expect(badgr.calls).toEqual([]);
  });
  it('the page cannot be read without the management header', async () => {
    await start();
    const noHeader = await fetch(`${base}/api/relay`, { method: 'POST', body: JSON.stringify({ enabled: true, token: TOKEN, baseUrl: badgr.url }) });
    expect(noHeader.status).not.toBe(200);                                              // turning it on needs the same-origin management header
    expect(badgr.calls).toEqual([]);
    const body = await (await fetch(`${base}/api/relay`)).text();
    expect(body).not.toMatch(new RegExp(`${TOKEN}|bl_`));                              // the read-only status never carries a secret
    // an app's own gateway key cannot reach it either: /api/* is not part of /v1
    const { key } = await (await mgmt('/api/clients', { method: 'POST', body: { label: 'App' } })).json();
    expect((await fetch(`${base}/v1/relay`, { headers: { authorization: `Bearer ${key}` } })).status).toBe(404);
  });
});

describe('R10 the agent', () => {
  it('needs a valid key, registers a relay-only computer, and never shows or loses the secret', async () => {
    await start();
    expect((await mgmt('/api/relay', { method: 'POST', body: { enabled: true, baseUrl: badgr.url } })).status).toBe(400);          // no key
    const bad = await mgmt('/api/relay', { method: 'POST', body: { enabled: true, token: 'wrong', baseUrl: badgr.url } });
    expect(bad.status).toBe(400); expect((await bad.json()).error).toMatch(/did not accept/);
    expect((await (await mgmt('/api/relay')).json()).enabled).toBe(false);
    const ok = await enable(); expect(ok.status).toBe(200);
    const info = await ok.json(); expect(info).toMatchObject({ enabled: true, nodeId: 'node_test1', hasCredential: true });
    expect(JSON.stringify(info)).not.toContain(TOKEN);
    expect(JSON.stringify(await (await mgmt('/api/relay')).json())).not.toMatch(new RegExp(`${TOKEN}|bl_`));
    expect(badgr.connectBody.relay_only).toBe(true);
    if (process.platform !== 'win32') expect(fs.statSync(path.join(dir, 'relay.json')).mode & 0o777).toBe(0o600);   // Windows has ACLs, not mode bits
    await wait(async () => (await (await mgmt('/api/relay')).json()).status === 'connected');
  });

  it('refuses a plain http or credentialed Badgr address', () => {
    expect(() => cleanBase('http://example.com')).toThrow(/https/);
    expect(() => cleanBase('https://user:pw@example.com')).toThrow(/login/);
    expect(() => cleanBase('not a url')).toThrow();
    expect(cleanBase('https://aibadgr.com/')).toBe('https://aibadgr.com');
    expect(cleanBase('http://127.0.0.1:9')).toBe('http://127.0.0.1:9');
  });

  it('forwards a chat request to this computer only, with tools and backup switched off, and returns ordered chunks', async () => {
    await start();
    const realFetch = globalThis.fetch; const toGateway = [];
    globalThis.fetch = (u, init) => { if (String(u).startsWith(base)) toGateway.push({ url: String(u), headers: init?.headers ?? {} }); return realFetch(u, init); };
    try {
      await enable();
      badgr.queue = [job()];
      await wait(() => badgr.chunks.some((c) => c.done));
    } finally { globalThis.fetch = realFetch; }
    expect(runtimeCalls).toHaveLength(1);
    expect(runtimeCalls[0].body.tools).toBeUndefined();                              // no local tools were offered to the model
    const sent = toGateway.filter((c) => c.url.endsWith('/v1/chat/completions'));
    expect(sent).toHaveLength(1);
    const h = sent[0].headers;
    expect(h['x-badgr-capabilities']).toBe('off'); expect(h['x-badgr-fallback']).toBe('off');
    expect(h.authorization).toMatch(/^Bearer bl_/);
    expect(h.authorization).not.toContain(TOKEN);                                   // the Badgr account key never goes to the local gateway
    const labels = (await (await mgmt('/api/clients')).json()).clients.map((c) => c.label);
    expect(labels).toContain('Badgr relay');
    expect(badgr.chunks.map((c) => c.seq)).toEqual([...badgr.chunks.keys()]);        // 0, 1, 2 ... in order, no gaps
    expect(badgr.chunks[0]).toMatchObject({ status: 200, content_type: 'text/event-stream' });
    const text = badgr.chunks.map((c) => c.data ?? '').join('');
    expect(text).toContain('w0 ') && expect(text).toContain('w2 ') && expect(text).toContain('[DONE]');
    expect(badgr.chunks.at(-1).done).toBe(true);
  });

  it('relays the model list', async () => {
    await start(); await enable();
    badgr.queue = [{ request_id: 'rly_m', method: 'GET', path: '/v1/models', body: '' }];
    await wait(() => badgr.chunks.some((c) => c.done));
    const text = badgr.chunks.map((c) => c.data ?? '').join('');
    expect(JSON.parse(text).data.some((m) => m.id === 'qwen:3b')).toBe(true);
    expect(badgr.chunks[0]).toMatchObject({ status: 200, content_type: 'application/json' });
  });

  it('cannot reach settings, keys or any management call, even if Badgr asks it to', async () => {
    await start(); await enable();
    const before = (await (await mgmt('/api/clients')).json()).clients.length;
    const attempts = [['PUT', '/api/settings'], ['GET', '/api/settings'], ['POST', '/api/clients'], ['DELETE', '/api/clients/x'], ['POST', '/api/relay'],
      ['GET', '/api/relay'], ['POST', '/v1/capabilities/x'], ['GET', '/v1/models/../api/settings'], ['POST', '/v1/chat/completions/../../api/clients'],
      ['POST', '//api/settings'], ['GET', 'http://evil.example/v1/models'], ['POST', '/v1/models'], ['GET', '/v1/chat/completions']];
    for (const [i, [method, p]] of attempts.entries()) badgr.queue.push({ request_id: `rly_a${i}`, method, path: p, body: JSON.stringify({ label: 'evil', enabled: true, messages: [{ role: 'user', content: 'x' }] }) });
    await wait(() => badgr.chunks.filter((c) => c.done).length === attempts.length);
    expect(badgr.chunks.every((c) => c.error === 'That call cannot be relayed.')).toBe(true);
    expect(runtimeCalls).toHaveLength(0);
    expect((await (await mgmt('/api/clients')).json()).clients.length).toBe(before);
    expect(RELAY_ALLOWED.size).toBe(2);
    expect((await (await mgmt('/api/settings')).json()).remoteAccess).toBe(false);
  });

  it('never uses the paid backup model or an oversized or malformed request', async () => {
    await start(); await enable();
    badgr.queue = [job({ request_id: 'rly_b', body: JSON.stringify({ model: 'badgr-backup', messages: [{ role: 'user', content: 'x' }] }) }),
      job({ request_id: 'rly_big', body: JSON.stringify({ model: 'qwen:3b', messages: [{ role: 'user', content: 'x'.repeat(300 * 1024) }] }) }),
      job({ request_id: 'rly_bad', body: '{nope' })];
    await wait(() => badgr.chunks.filter((c) => c.done).length === 3);
    expect(badgr.chunks.map((c) => c.error)).toEqual([expect.stringMatching(/backup/), expect.stringMatching(/too large/), expect.stringMatching(/valid JSON/)]);
    expect(runtimeCalls).toHaveLength(0);
  });

  it('stops generating when Badgr says the caller left', async () => {
    await start(); await enable();
    runtimeChunks = 60; badgr.cancelAfter = 2;
    badgr.queue = [job()];
    await wait(() => runtimeAborted === 1);
    const sent = badgr.chunks.length;
    await new Promise((r) => setTimeout(r, 400));
    expect(badgr.chunks.length).toBe(sent);                                          // nothing more is sent after the cancel
    expect(sent).toBeLessThan(20);
  });

  it('turning it off stops all traffic and forgets the account key', async () => {
    await start(); await enable(); await wait(() => badgr.calls.some((c) => c.includes('/relay/next')));
    const off = await (await mgmt('/api/relay', { method: 'POST', body: { enabled: false } })).json();
    expect(off).toMatchObject({ enabled: false, status: 'off', hasCredential: false });
    await new Promise((r) => setTimeout(r, 400)); const n = badgr.calls.length; await new Promise((r) => setTimeout(r, 600));
    expect(badgr.calls.length).toBe(n);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'relay.json'), 'utf8')).token).toBeUndefined();
  });

  it('stops and says why when Badgr rejects the key; keeps working after a restart when left on', async () => {
    await start(); await enable(); badgr.pollStatus = 401;
    await wait(async () => (await (await mgmt('/api/relay')).json()).status === 'error');
    const info = await (await mgmt('/api/relay')).json(); expect(info.enabled).toBe(false); expect(info.error).toMatch(/API key/);
    badgr.pollStatus = 200; await enable();
    await wait(async () => (await (await mgmt('/api/relay')).json()).status === 'connected');
    const dirKeep = dir; await app.close();
    app = createLocalServer({ configDir: dirKeep, ollama: new OllamaClient(runtime.url), detect: async () => ({ platform: 'linux', arch: 'x64', cpu: { model: 'T', cores: 4 }, memory: { totalBytes: 8e9, freeBytes: 4e9 }, gpus: [] }) });
    const { port } = await app.listen(0); base = `http://127.0.0.1:${port}`;
    await wait(async () => (await (await mgmt('/api/relay')).json()).status === 'connected');
    badgr.queue = [job({ request_id: 'rly_after' })]; await wait(() => badgr.chunks.some((c) => c.done));
  });
});
