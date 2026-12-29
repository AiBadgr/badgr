/**
 * `badgr local` as the one-command path (PR locked spec R01): progress, a proven real completion before "ready", model + API address +
 * search status, a local API key created once and reused, and a repeat launch that reuses the running server. The subprocess tests run
 * the real bin against a FAKE Ollama and a FAKE search page. They do not prove a real llama.cpp download or the real search site.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createLocalServer } from '../src/server.js';
import { OllamaClient } from '../src/ollama.js';
import { announceReady, ensureApiKey } from '../src/firstRun.js';
import { fileURLToPath } from 'node:url';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'badgr-local.js');
const machine = { hostname: 'box', platform: 'linux', release: '6', arch: 'x64', cpu: { model: 'cpu', cores: 4 }, memory: { totalBytes: 16e9, freeBytes: 4e9 }, gpus: [], accelerator: 'none' };
const PAGE = '<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fa.example%2F">A</a>';
const listen = (handler) => new Promise((resolve) => {
  const calls = []; const sockets = new Set();
  const server = http.createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { calls.push(req.url); const [st, body, type = 'application/json'] = handler(req.url); res.writeHead(st, { 'content-type': type }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); }); });
  server.on('connection', (c) => { sockets.add(c); c.on('close', () => sockets.delete(c)); });
  server.listen(0, '127.0.0.1', () => resolve({ server, calls, sockets, url: `http://127.0.0.1:${server.address().port}`, close: () => { sockets.forEach((c) => c.destroy()); return new Promise((r) => server.close(r)); } }));
});
let reply, loaded, ollama, builtin, dir, app, base;
const fakeOllama = (u) => (u === '/v1/chat/completions' ? [200, { choices: [{ message: { role: 'assistant', content: reply } }], usage: { prompt_tokens: 3, completion_tokens: 1 } }]
  : u === '/api/version' ? [200, { version: '0.5.1' }] : u === '/api/tags' ? [200, { models: [{ name: 'qwen2.5:3b', size: 2e9, details: {} }] }]
    : u === '/api/ps' ? [200, { models: loaded ? [{ name: 'qwen2.5:3b', size: 2e9 }] : [] }] : u === '/v1/models' ? [200, { object: 'list', data: [{ id: 'qwen2.5:3b', object: 'model' }] }] : [404, {}]);

beforeEach(async () => {
  reply = 'Hello'; loaded = true;
  ollama = await listen(fakeOllama);
  builtin = await listen(() => [200, PAGE, 'text/html']);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-local-first-'));
});
afterEach(async () => { await app?.close(); app = null; await ollama.close(); await builtin.close(); });

const boot = async () => {
  app = createLocalServer({ configDir: dir, ollama: new OllamaClient(ollama.url), detect: async () => machine, machineId: null, builtinSearchUrl: `${builtin.url}/html/`, searchHealthOnStart: false });
  base = `http://127.0.0.1:${(await app.listen(0)).port}`;
};
const run = async () => { const lines = []; const r = await announceReady({ base, configDir: dir, say: (l) => lines.push(l), pollMs: 20 }); return { r, text: lines.join('\n') }; };

describe('announceReady', () => {
  it('proves a real completion, then prints the model, API address, a new API key and the real search status', async () => {
    await boot();
    const { r, text } = await run();
    expect(r).toEqual({ ok: true, model: 'qwen2.5:3b' });
    expect(text).toMatch(/Ready\. qwen2\.5:3b answered a real request/);
    expect(text).toContain(`API:     ${base}/v1`);
    const key = fs.readFileSync(path.join(dir, 'local-api-key'), 'utf8');
    expect(key).toMatch(/^anmg_|^[A-Za-z0-9_-]{20,}/);
    expect(text).toContain(`API key: ${key}`);
    if (process.platform !== 'win32') expect(fs.statSync(path.join(dir, 'local-api-key')).mode & 0o077).toBe(0); // Windows has no mode bits
    expect(text).toMatch(/Search is ready: using built-in search/);
    expect(text).toContain(`Search queries go to 127.0.0.1`);
    expect(text).toMatch(/Jarvoss hosted search is the backup if local search fails/);
    const ok = await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${key}` } });
    expect(ok.status).toBe(200);          // the printed key really works
  });
  it('reuses the saved key on a repeat run and never makes a second one', async () => {
    await boot();
    await run();
    const first = fs.readFileSync(path.join(dir, 'local-api-key'), 'utf8');
    const { text } = await run();
    expect(text).toContain(`API key: ${first}`);
    expect((await (await fetch(`${base}/api/clients`, { headers: { 'x-badgr-local': '1' } })).json()).clients).toHaveLength(1);
  });
  it('keeps keys the user already has and still gives a usable key when no saved one exists', async () => {
    await boot();
    const mine = await (await fetch(`${base}/api/clients`, { method: 'POST', headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: JSON.stringify({ label: 'mine' }) })).json();
    const { text } = await run();
    const key = fs.readFileSync(path.join(dir, 'local-api-key'), 'utf8');
    expect(text).toContain(`API key: ${key}`);
    expect(text).not.toMatch(/use one from Settings/);
    expect(key).not.toBe(mine.key);
    expect((await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${key}` } })).status).toBe(200);
    expect((await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${mine.key}` } })).status).toBe(200);   // the user's own key is untouched
    expect((await (await fetch(`${base}/api/clients`, { headers: { 'x-badgr-local': '1' } })).json()).clients).toHaveLength(2);
    await run();                                                                                                          // a repeat launch reuses the managed key
    expect((await (await fetch(`${base}/api/clients`, { headers: { 'x-badgr-local': '1' } })).json()).clients).toHaveLength(2);
  });
  it('never says ready when the model does not answer', async () => {
    await boot();
    reply = '';
    const { r, text } = await run();
    expect(r.ok).toBe(false);
    expect(text).not.toMatch(/Ready\./);
    expect(text).toMatch(/not answering/);
  });
  it('reports the real search failure instead of "ready" when no provider works', async () => {
    await boot();
    await builtin.close();
    const { text } = await run();
    expect(text).toMatch(/Ready\. /);        // the model is fine
    expect(text).toMatch(/Search is not working/);
    expect(text).not.toMatch(/Search is ready/);
  });
  it('prints each setup step once and a failure reason, and stops', async () => {
    const o = [{ runtime: { setup: { phase: 'downloading', step: 'Downloading your AI model', model: 'm1' } } }, { runtime: { setup: { phase: 'downloading', step: 'Downloading your AI model', model: 'm1' } } }, { runtime: { setup: { phase: 'failed', error: 'There is not enough free disk space.' } } }];
    let i = 0; const lines = [];
    const fetchImpl = async () => ({ json: async () => o[Math.min(i++, o.length - 1)] });
    const r = await announceReady({ base: 'http://x', configDir: dir, say: (l) => lines.push(l), fetchImpl, pollMs: 1 });
    expect(r).toMatchObject({ ok: false, error: 'There is not enough free disk space.' });
    expect(lines.filter((l) => /Downloading/.test(l))).toHaveLength(1);
    expect(lines.join('\n')).toMatch(/not enough free disk space/);
  });
  it('ensureApiKey replaces a saved key that no longer works with a new managed key', async () => {
    await boot();
    fs.writeFileSync(path.join(dir, 'local-api-key'), 'stale-key-that-is-invalid');
    const k = await ensureApiKey({ base, configDir: dir });
    expect(k.created).toBe(true);
    expect(k.key).not.toBe('stale-key-that-is-invalid');
  });
});

describe('badgr local (the real bin, fake Ollama and search page)', () => {
  const start = (port) => {
    const child = spawn(process.execPath, [BIN, '--runtime', 'ollama', '--port', String(port), '--no-open'], { env: { ...process.env, BADGR_LOCAL_HOME: dir, OLLAMA_HOST: ollama.url, BADGR_LOCAL_BUILTIN_SEARCH_URL: `${builtin.url}/html/`, CI: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d)); child.stderr.on('data', (d) => (out += d));
    const until = (re, ms = 20000) => new Promise((resolve, reject) => { const t0 = Date.now(); const tick = () => (re.test(out) ? resolve(out) : child.exitCode !== null && !re.test(out) ? reject(new Error(`exited ${child.exitCode}: ${out}`)) : Date.now() - t0 > ms ? reject(new Error(`timeout: ${out}`)) : setTimeout(tick, 100)); tick(); });
    return { child, until, out: () => out };
  };
  it('first launch reports ready with the API address and search status; a second launch reuses the running server and starts no duplicate', async () => {
    const port = 20000 + Math.floor(Math.random() * 20000);
    const a = start(port);
    try {
      const text = await a.until(/Search is ready/);
      expect(text).toMatch(/Badgr Local is running: http:\/\/127\.0\.0\.1:/);
      expect(text).toMatch(/Ready\. qwen2\.5:3b answered a real request/);
      expect(text).toContain(`API:     http://127.0.0.1:${port}/v1`);
      const b = start(port);
      const again = await new Promise((resolve) => b.child.on('exit', (code) => resolve({ code, out: b.out() })));
      expect(again.code, again.out).toBe(0);
      expect(again.out).toMatch(/already running.*Reusing it/s);
      expect(again.out).toMatch(/Ready\./);
      expect((await (await fetch(`http://127.0.0.1:${port}/api/clients`, { headers: { 'x-badgr-local': '1' } })).json()).clients).toHaveLength(1);   // the same key, no second one
      expect(a.child.exitCode).toBeNull();          // the first server is still the only one
    } finally { a.child.kill('SIGTERM'); await new Promise((r) => a.child.on('exit', r)); }
  }, 60000);
});
