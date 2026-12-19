/**
 * Integration tests: the real Badgr Local server over real HTTP, in front of a FAKE Ollama (a local http server that
 * mimics Ollama's API). These prove Badgr Local's behaviour, not Ollama's: see the PR notes for the real-Ollama gap.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocalServer } from '../src/server.js';
import { OllamaClient } from '../src/ollama.js';
import { emptyGrantsDir } from './helpers/configDir.js';

function startFakeOllama() {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      const json = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (req.url === '/api/version') return json({ version: '0.5.1' });
      if (req.url === '/api/tags') return json({ models: [{ name: 'llama3.2:3b', size: 2e9, modified_at: '2026-01-01', details: { parameter_size: '3B', quantization_level: 'Q4_K_M' } }] });
      if (req.url === '/api/ps') return json({ models: [{ name: 'llama3.2:3b', size: 2e9, size_vram: 2e9, context_length: 4096 }] });
      if (req.url === '/api/generate') return json({ done: true, load_duration: 2100000000 });
      if (req.url === '/api/chat') return json({ message: { content: 'hello there friend' }, prompt_eval_count: 7, eval_count: 4 });
      if (req.url === '/v1/models') return json({ data: [{ id: 'llama3.2:3b' }] });
      if (req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(body || '{}');
        if (parsed.model === 'missing') return json({ error: { message: 'model not found' } }, 404);
        if (parsed.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
          // A short gap after the first token, as a real model has, so decode speed can be measured.
          return setTimeout(() => {
            // Like Ollama: token counts on a streamed reply only when the caller asked for them.
            if (parsed.stream_options?.include_usage) res.write('data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":30}}\n\n');
            res.write('data: [DONE]\n\n');
            res.end();
          }, 40);
        }
        return json({ choices: [{ message: { content: 'the secret reply' } }], usage: { prompt_tokens: 11, completion_tokens: 22 } });
      }
      json({ error: 'nope' }, 404);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}` })));
}

const machine = { hostname: 'box', platform: 'linux', release: '6', arch: 'x64', cpu: { model: 'cpu', cores: 4 }, memory: { totalBytes: 16e9, freeBytes: 4e9 }, gpus: [], accelerator: 'none' };

let fake, app, base, dir;

async function boot({ ollamaUrl } = {}) {
  dir = emptyGrantsDir('badgr-local-srv-');
  app = createLocalServer({ configDir: dir, ollama: new OllamaClient(ollamaUrl ?? fake.url), detect: async () => machine });
  const { port } = await app.listen(0);
  base = `http://127.0.0.1:${port}`;
}

const mgmt = (p, { method = 'GET', body, headers } = {}) =>
  fetch(base + p, { method, headers: { 'x-badgr-local': '1', 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });

async function makeKey(label = 'OpenClaw') {
  return (await (await mgmt('/api/clients', { method: 'POST', body: { label } })).json()).key;
}

const chat = (key, body) => fetch(base + '/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });

beforeEach(async () => { fake = await startFakeOllama(); await boot(); });
afterEach(async () => { await app.close(); await new Promise((r) => fake.server.close(r)); });

describe('request timing', () => {
  it('records a measured first-token time for a streamed reply and leaves it unavailable otherwise', async () => {
    const key = await makeKey();
    await (await chat(key, { model: 'llama3.2:3b', stream: true, messages: [{ role: 'user', content: 'hi' }] })).text();
    await (await chat(key, { model: 'llama3.2:3b', messages: [{ role: 'user', content: 'hi' }] })).text();
    const [plain, streamed] = (await (await mgmt('/api/requests')).json()).entries;
    expect(Number.isInteger(streamed.ttftMs) && streamed.ttftMs >= 0).toBe(true);
    expect(plain.ttftMs).toBeNull();
    expect(plain.decodeTokensPerSecond).toBeNull();
  });
});

describe('streamed usage', () => {
  it('measures decode speed on a stream whose caller did not ask for usage, and does not hand that caller a usage chunk', async () => {
    const key = await makeKey();
    const text = await (await chat(key, { model: 'llama3.2:3b', stream: true, messages: [{ role: 'user', content: 'hi' }] })).text();
    expect(text).toContain('"content":"hi"');
    expect(text).not.toContain('"usage"');
    expect(text).toContain('data: [DONE]');
    const sent = JSON.parse(fake.seen.filter((x) => x.url === '/v1/chat/completions').at(-1).body);
    expect(sent.stream_options).toEqual({ include_usage: true });
    const [entry] = (await (await mgmt('/api/requests')).json()).entries;
    expect(entry.outputTokens).toBe(30);
    expect(Number.isFinite(entry.decodeTokensPerSecond)).toBe(true);
  });

  it('passes the usage chunk through when the caller asked for it', async () => {
    const key = await makeKey();
    const text = await (await chat(key, { model: 'llama3.2:3b', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'hi' }] })).text();
    expect(text).toContain('"completion_tokens":30');
  });

  it('leaves a non-streamed request exactly as sent', async () => {
    const key = await makeKey();
    await (await chat(key, { model: 'llama3.2:3b', messages: [{ role: 'user', content: 'hi' }] })).text();
    const sent = JSON.parse(fake.seen.filter((x) => x.url === '/v1/chat/completions').at(-1).body);
    expect(sent.stream_options).toBeUndefined();
  });
});

describe('performance', () => {
  it('joins each model\'s measured speed with the quantisation and memory Ollama reports', async () => {
    const key = await makeKey();
    await (await chat(key, { model: 'llama3.2:3b', stream: true, messages: [{ role: 'user', content: 'hi' }] })).text();
    await (await chat(key, { model: 'llama3.2:3b', messages: [{ role: 'user', content: 'hi' }] })).text();
    const { performance } = await (await mgmt('/api/requests')).json();
    expect(performance).toHaveLength(1);
    expect(performance[0]).toMatchObject({ model: 'llama3.2:3b', requests: 2, streamedRequests: 1, quantization: 'Q4_K_M', memoryBytes: 2.4e9 });
    expect(Number.isFinite(performance[0].medianLatencyMs)).toBe(true);
  });

  it('shows the context window Ollama loaded and the load time it measured, and nothing for an unloaded model', async () => {
    const before = (await (await mgmt('/api/overview')).json()).ollama.loaded[0];
    expect(before.loadMs).toBeNull();
    expect(before.contextLength).toBe(4096);
    expect((await mgmt('/api/models/' + encodeURIComponent('llama3.2:3b') + '/load', { method: 'POST' })).status).toBe(200);
    expect((await (await mgmt('/api/overview')).json()).ollama.loaded[0].loadMs).toBe(2100);
    await mgmt('/api/models/' + encodeURIComponent('llama3.2:3b') + '/unload', { method: 'POST' });
    expect((await (await mgmt('/api/overview')).json()).ollama.loaded[0].loadMs).toBeNull();
  });
});

describe('overview', () => {
  it('shows real machine data and the models Ollama reports, without installing anything', async () => {
    const d = await (await mgmt('/api/overview')).json();
    expect(d.machine.hostname).toBe('box');
    expect(d.ollama).toMatchObject({ reachable: true, version: '0.5.1' });
    expect(d.ollama.installed[0]).toMatchObject({ name: 'llama3.2:3b', parameterSize: '3B', estimatedMemoryBytes: 2.4e9 });
    expect(d.ollama.loaded[0].name).toBe('llama3.2:3b');
    expect(d.gateway.requiresKey).toBe(true);
    expect(fake.seen.every((r) => ['GET', 'POST'].includes(r.method) && r.url.startsWith('/api/'))).toBe(true);
  });

  it('says Ollama is unreachable instead of inventing models', async () => {
    await app.close();
    await boot({ ollamaUrl: 'http://127.0.0.1:1' });
    const d = await (await mgmt('/api/overview')).json();
    expect(d.ollama.reachable).toBe(false);
    expect(d.ollama.installed).toBeNull();
  });

  it('works with no Badgr cloud account at all: nothing in the server needs one', async () => {
    const key = await makeKey();
    const r = await chat(key, { model: 'llama3.2:3b', messages: [{ role: 'user', content: 'hi' }] });
    expect(r.status).toBe(200);
  });
});

describe('gateway', () => {
  it('rejects requests without a valid key and does not log them', async () => {
    expect((await chat('bl_wrong', { model: 'm' })).status).toBe(401);
    expect((await fetch(base + '/v1/chat/completions', { method: 'POST', body: '{}' })).status).toBe(401);
    expect((await (await mgmt('/api/requests')).json()).summary.total).toBe(0);
  });

  it('proxies a request and records accurate metadata without prompt, reply or key', async () => {
    const key = await makeKey('OpenClaw');
    const r = await chat(key, { model: 'llama3.2:3b', messages: [{ role: 'user', content: 'my private prompt' }] });
    expect(r.status).toBe(200);
    expect((await r.json()).choices[0].message.content).toBe('the secret reply');
    const { entries, summary } = await (await mgmt('/api/requests')).json();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ client: 'OpenClaw', model: 'llama3.2:3b', status: 'ok', httpStatus: 200, inputTokens: 11, outputTokens: 22, source: 'local-gateway' });
    expect(entries[0].latencyMs).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(entries)).not.toMatch(/private prompt|secret reply|bl_/);
    expect(summary).toMatchObject({ total: 1, ok: 1, inputTokens: 11, outputTokens: 22 });
    const upstream = fake.seen.find((s) => s.url === '/v1/chat/completions');
    expect(upstream.headers.authorization).toBeUndefined();
  });

  it('reads token usage from a streamed response', async () => {
    const key = await makeKey();
    const r = await chat(key, { model: 'llama3.2:3b', stream: true, messages: [] });
    expect(await r.text()).toContain('[DONE]');
    const [e] = (await (await mgmt('/api/requests')).json()).entries;
    expect(e).toMatchObject({ status: 'ok', inputTokens: 12, outputTokens: 30 });
  });

  it('records an upstream model-not-found as an error with a category', async () => {
    const key = await makeKey();
    expect((await chat(key, { model: 'missing' })).status).toBe(404);
    const [e] = (await (await mgmt('/api/requests?status=error')).json()).entries;
    expect(e).toMatchObject({ status: 'error', httpStatus: 404, errorCategory: 'model_not_found', model: 'missing' });
  });

  it('answers 502 and records an error when Ollama is down', async () => {
    const key = await makeKey();
    await new Promise((r) => fake.server.close(r));
    fake = await startFakeOllama();
    await app.close();
    await boot({ ollamaUrl: 'http://127.0.0.1:1' });
    const k2 = await makeKey();
    expect((await chat(k2, { model: 'm' })).status).toBe(502);
    const [e] = (await (await mgmt('/api/requests')).json()).entries;
    expect(e).toMatchObject({ status: 'error', errorCategory: 'ollama_unreachable' });
    expect(key).toBeTruthy();
  });

  it('records a malformed body as a bad request', async () => {
    const key = await makeKey();
    const r = await fetch(base + '/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: '{nope' });
    expect(r.status).toBe(400);
    expect((await (await mgmt('/api/requests')).json()).entries[0].errorCategory).toBe('bad_request');
  });

  it('does not claim requests that bypass the gateway', async () => {
    await fetch(`${fake.url}/v1/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'llama3.2:3b' }) });
    expect((await (await mgmt('/api/requests')).json()).summary.total).toBe(0);
  });

  it('stops accepting a revoked key', async () => {
    const created = await (await mgmt('/api/clients', { method: 'POST', body: { label: 'tmp' } })).json();
    expect((await chat(created.key, { model: 'llama3.2:3b' })).status).toBe(200);
    expect((await mgmt(`/api/clients/${created.client.id}`, { method: 'DELETE' })).status).toBe(200);
    expect((await chat(created.key, { model: 'llama3.2:3b' })).status).toBe(401);
  });

  it('only exposes the supported OpenAI routes', async () => {
    const key = await makeKey();
    const r = await fetch(base + '/v1/files', { headers: { authorization: `Bearer ${key}` } });
    expect(r.status).toBe(404);
    const models = await fetch(base + '/v1/models', { headers: { authorization: `Bearer ${key}` } });
    expect(models.status).toBe(200);
  });
});

describe('private by default', () => {
  it('binds to loopback unless remote access is switched on', async () => {
    expect(app.server.address().address).toBe('127.0.0.1');
    await app.close();
    dir = emptyGrantsDir('badgr-local-remote-');
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ remoteAccess: true }));
    app = createLocalServer({ configDir: dir, ollama: new OllamaClient(fake.url), detect: async () => machine });
    const { host } = await app.listen(0);
    expect(host).toBe('0.0.0.0');
  });

  it('refuses the settings API for a non-loopback Host (DNS rebinding)', async () => {
    const port = new URL(base).port;
    const status = await new Promise((resolve) => {
      http.get({ host: '127.0.0.1', port, path: '/api/overview', headers: { host: `evil.example:${port}` } }, (res) => { res.resume(); resolve(res.statusCode); });
    });
    expect(status).toBe(403);
  });

  it('refuses changes without the page header or from another origin (CSRF)', async () => {
    const noHeader = await fetch(base + '/api/clients', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ label: 'x' }) });
    expect(noHeader.status).toBe(403);
    const crossOrigin = await mgmt('/api/clients', { method: 'POST', body: { label: 'x' }, headers: { origin: 'http://evil.example' } });
    expect(crossOrigin.status).toBe(403);
    expect((await (await mgmt('/api/clients')).json()).clients).toHaveLength(0);
  });

  it('serves the three views from the local page', async () => {
    const html = await (await fetch(base + '/')).text();
    for (const v of ['Overview', 'Requests', 'Settings']) expect(html).toContain(v);
  });
});

describe('dashboard summary (the only cross-origin read)', () => {
  it('lets the Badgr dashboard origin read machine, Ollama and request metadata, with no keys or content', async () => {
    const key = await makeKey('OpenClaw');
    await chat(key, { model: 'llama3.2:3b', messages: [{ role: 'user', content: 'private prompt' }] });
    const r = await fetch(base + '/api/summary', { headers: { origin: 'https://aibadgr.com' } });
    expect(r.status).toBe(200);
    expect(r.headers.get('access-control-allow-origin')).toBe('https://aibadgr.com');
    const body = await r.json();
    expect(body).toMatchObject({ app: 'badgr-local', machine: { hostname: 'box' }, ollama: { reachable: true } });
    expect(body.recentRequests[0]).toMatchObject({ client: 'OpenClaw', model: 'llama3.2:3b' });
    expect(JSON.stringify(body)).not.toMatch(/private prompt|bl_/);
  });

  it('refuses any other origin and gives other API routes no CORS headers', async () => {
    expect((await fetch(base + '/api/summary', { headers: { origin: 'https://evil.example' } })).status).toBe(403);
    const other = await fetch(base + '/api/overview', { headers: { origin: 'https://aibadgr.com' } });
    expect(other.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('answers the browser preflight for private network access', async () => {
    const r = await fetch(base + '/api/summary', { method: 'OPTIONS', headers: { origin: 'https://aibadgr.com', 'access-control-request-method': 'GET' } });
    expect(r.status).toBe(204);
    expect(r.headers.get('access-control-allow-private-network')).toBe('true');
  });

  it('still refuses a non-loopback Host', async () => {
    const port = new URL(base).port;
    const status = await new Promise((resolve) => {
      http.get({ host: '127.0.0.1', port, path: '/api/summary', headers: { host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode); });
    });
    expect(status).toBe(403);
  });
});

describe('settings and models', () => {
  it('turning logging off stops recording, and unknown settings are rejected', async () => {
    const key = await makeKey();
    await chat(key, { model: 'llama3.2:3b' });
    const put = await mgmt('/api/settings', { method: 'PUT', body: { logRequests: false } });
    expect((await put.json()).restartRequired).toBe(false);
    await chat(key, { model: 'llama3.2:3b' });
    expect((await (await mgmt('/api/requests')).json()).entries).toHaveLength(0);
    expect((await mgmt('/api/settings', { method: 'PUT', body: { bogus: 1 } })).status).toBe(400);
  });

  it('flags a restart when remote access changes', async () => {
    const r = await (await mgmt('/api/settings', { method: 'PUT', body: { remoteAccess: true } })).json();
    expect(r.restartRequired).toBe(true);
  });

  it('starts, stops and removes models through Ollama, validating names', async () => {
    expect((await mgmt('/api/models/llama3.2%3A3b/load', { method: 'POST' })).status).toBe(200);
    expect((await mgmt('/api/models/llama3.2%3A3b/unload', { method: 'POST' })).status).toBe(200);
    expect((await mgmt('/api/models/..%2Fetc/load', { method: 'POST' })).status).toBe(400);
    const gen = fake.seen.filter((s) => s.url === '/api/generate').map((s) => JSON.parse(s.body));
    expect(gen[0]).toMatchObject({ model: 'llama3.2:3b', keep_alive: '5m' });
    expect(gen[1]).toMatchObject({ model: 'llama3.2:3b', keep_alive: 0 });
  });

  it('runs a local test and shows it as a Badgr Local test request with token counts', async () => {
    const r = await (await mgmt('/api/test', { method: 'POST', body: { model: 'llama3.2:3b' } })).json();
    expect(r).toMatchObject({ reply: 'hello there friend', inputTokens: 7, outputTokens: 4 });
    const [e] = (await (await mgmt('/api/requests')).json()).entries;
    expect(e).toMatchObject({ client: 'Badgr Local test', outputTokens: 4, status: 'ok' });
    expect(JSON.stringify(e)).not.toContain('hello there');
  });
});
