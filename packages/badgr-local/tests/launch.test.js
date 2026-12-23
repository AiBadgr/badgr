/** `launchModel` end to end against a FAKE Ollama, with the real Badgr Local gateway started by it and a real request sent after. */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchModel, LaunchError, isHeadless } from '../src/launch.js';
import { OllamaClient } from '../src/ollama.js';
import { emptyGrantsDir } from './helpers/configDir.js';

const GB = 1024 ** 3;
const machine = { hostname: 'box', platform: 'linux', release: '6', arch: 'x64', cpu: { model: 'c', cores: 4 }, memory: { totalBytes: 16 * GB, freeBytes: 8 * GB }, gpus: [], accelerator: 'none' };

let fake, state, dir, apps, freePort;
const getPort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

beforeEach(async () => {
  state = { installed: [], loaded: [], pulls: [], loadFails: false, size: 2 * GB };
  fake = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      const j = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      const body = b ? JSON.parse(b) : {};
      if (req.url === '/api/version') return j({ version: '0.5.1' });
      if (req.url === '/api/tags') return j({ models: state.installed.map((name) => ({ name, size: 2e9, details: {} })) });
      if (req.url === '/api/ps') return j({ models: state.loaded.map((name) => ({ name })) });
      if (req.url === '/api/pull') { state.pulls.push(body.model); state.installed.push(body.model); return j({ status: 'success' }); }
      if (req.url === '/api/generate') { if (state.loadFails) return j({ error: 'out of memory' }, 500); state.loaded = [body.model]; return j({ done: true }); }
      if (req.url === '/v1/chat/completions') return j({ choices: [{ message: { role: 'assistant', content: 'served locally' } }], usage: { prompt_tokens: 1, completion_tokens: 2 } });
      j({}, 404);
    });
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  dir = emptyGrantsDir('badgr-local-launch-');
  apps = [];
  freePort = await getPort();
});
afterEach(async () => { for (const a of apps) await a.close(); await new Promise((r) => fake.close(r)); });

const registry = async (url) => (String(url).endsWith('/tags/list') ? Response.json({ tags: [] }) : Response.json({ layers: [{ size: state.size }] }));
const run = async (over = {}) => {
  const lines = [];
  const opened = [];
  const r = await launchModel({ model: 'qwen3:8b', port: freePort, configDir: dir, ollama: new OllamaClient(`http://127.0.0.1:${fake.address().port}`), detect: async () => machine, registryFetch: registry, say: (l) => lines.push(l), openUrl: (u) => opened.push(u), headless: false, waitMs: 0, ...over });
  if (r.app) apps.push(r.app);
  return { ...r, lines, opened };
};

describe('1-2. serving a model', () => {
  it('fresh machine: downloads with approval, loads, serves, creates a key, opens the panel and answers a real request', async () => {
    const asked = [];
    const r = await run({ confirm: async (q) => { asked.push(q); return true; } });
    expect(asked[0]).toMatch(/qwen3:8b is not installed/);
    expect(state.pulls).toEqual(['qwen3:8b']);
    expect(r.opened).toEqual([`http://127.0.0.1:${freePort}`]);
    expect(r.key).toMatch(/^bl_/);
    const reply = await fetch(`${r.apiBase}/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${r.key}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'qwen3:8b', messages: [{ role: 'user', content: 'hi' }] }) });
    expect((await reply.json()).choices[0].message.content).toBe('served locally');
    expect(r.lines.join('\n')).toContain(`API:           http://127.0.0.1:${freePort}/v1`);
  });

  it('existing Ollama and model: no download, no question', async () => {
    state.installed = ['qwen3:8b'];
    const r = await run({ confirm: async () => { throw new Error('should not ask'); } });
    expect(state.pulls).toEqual([]);
    expect(r.lines.join('\n')).toContain('already installed');
    expect(state.loaded).toEqual(['qwen3:8b']);
  });

  it('says whether automatic tools suit the served model, and which model to use when they do not', async () => {
    state.installed = ['qwen3:8b'];
    const text = (await run({ confirm: async () => false })).lines.join('\n');
    expect(text).toMatch(/Automatic tools: unverified/);
    expect(text).toContain('badgr launch hf.co/bartowski/Qwen2.5-7B-Instruct-GGUF:Q4_K_M');
  });

  it('a second launch reuses the running gateway and starts no duplicate', async () => {
    state.installed = ['qwen3:8b'];
    const first = await run();
    let started = 0;
    const second = await run({ createServer: () => { started += 1; throw new Error('no duplicate'); } });
    expect(first.reused).toBe(false);
    expect(second.reused).toBe(true);
    expect(started).toBe(0);
    expect(second.key).toBeNull(); // the first launch already created the one key
  });
});

describe('4-7. prerequisites, approval, headless, recovery', () => {
  it('says what to do when Ollama is missing', async () => {
    await expect(run({ ollama: new OllamaClient('http://127.0.0.1:1') })).rejects.toMatchObject({ code: 'ollama_missing', message: expect.stringContaining('ollama.com/download') });
  });

  it('starts Ollama itself when it is installed but not running', async () => {
    state.installed = ['qwen3:8b'];
    const real = new OllamaClient(`http://127.0.0.1:${fake.address().port}`);
    let up = false;
    // Looks like the default local Ollama to the guard, while every request still goes to the fake.
    const ollama = new Proxy(real, { get: (t, k) => (k === 'baseUrl' ? 'http://127.0.0.1:11434' : k === 'health' ? async () => (up ? t.health() : { reachable: false }) : typeof t[k] === 'function' ? t[k].bind(t) : t[k]) });
    let starts = 0;
    const r = await run({ ollama, startOllama: async () => { starts += 1; up = true; return { started: true, via: 'the Ollama app' }; } });
    expect(starts).toBe(1);
    expect(r.lines.join('\n')).toContain('installed but was not running');
  });

  it('does not start anything when Ollama is already running', async () => {
    state.installed = ['qwen3:8b'];
    let starts = 0;
    await run({ startOllama: async () => { starts += 1; return { started: true, via: 'x' }; } });
    expect(starts).toBe(0);
  });

  it('gives install steps for the platform when Ollama is not installed', async () => {
    const ollama = { baseUrl: 'http://127.0.0.1:11434', health: async () => ({ reachable: false }) };
    const mac = run({ ollama, platform: 'darwin', startOllama: async () => ({ started: false }) });
    await expect(mac).rejects.toMatchObject({ code: 'ollama_missing', message: expect.stringContaining('brew install ollama') });
    const linux = run({ ollama, platform: 'linux', startOllama: async () => ({ started: false }) });
    await expect(linux).rejects.toMatchObject({ message: expect.stringContaining('ollama.com/install.sh') });
  });

  it('never tries to start a remote or non-default Ollama', async () => {
    let starts = 0;
    await expect(run({ ollama: new OllamaClient('http://127.0.0.1:1'), startOllama: async () => { starts += 1; return { started: true, via: 'x' }; } })).rejects.toMatchObject({ code: 'ollama_missing' });
    expect(starts).toBe(0);
  });

  it('recovers when Ollama comes up during the wait', async () => {
    state.installed = ['qwen3:8b'];
    const real = new OllamaClient(`http://127.0.0.1:${fake.address().port}`);
    let calls = 0;
    const flaky = Object.assign(Object.create(real), { health: async () => (++calls < 3 ? { reachable: false, version: null } : real.health()) });
    const r = await run({ ollama: flaky, waitMs: 60000, sleep: async () => {} });
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(r.lines.join('\n')).toContain('Waiting for Ollama');
  });

  it('will not download without approval, and a declined download starts nothing', async () => {
    await expect(run()).rejects.toMatchObject({ code: 'approval_required' });
    await expect(run({ confirm: async () => false })).rejects.toMatchObject({ code: 'download_declined' });
    expect(state.pulls).toEqual([]);
    await expect(fetch(`http://127.0.0.1:${freePort}/api/summary`)).rejects.toThrow();
  });

  it('--yes downloads without asking; a model too large for this computer is refused unless forced', async () => {
    await run({ yes: true });
    expect(state.pulls).toEqual(['qwen3:8b']);
    state.size = 40 * GB; state.installed = [];
    await expect(run({ model: 'big:70b', yes: true, port: await getPort() })).rejects.toMatchObject({ code: 'model_too_large' });
    expect(state.pulls).toEqual(['qwen3:8b']);
    await run({ model: 'big:70b', yes: true, force: true, port: await getPort() });
    expect(state.pulls).toContain('big:70b');
  });

  it('headless: prints the address and never tries to open a browser', async () => {
    state.installed = ['qwen3:8b'];
    const r = await run({ headless: true });
    expect(r.opened).toEqual([]);
    expect(r.lines.join('\n')).toContain(`Control panel: http://127.0.0.1:${freePort}`);
    expect(isHeadless({ DISPLAY: ':0' }, 'linux')).toBe(false);
    expect(isHeadless({}, 'linux')).toBe(true);
    expect(isHeadless({}, 'darwin')).toBe(false);
  });

  it('a browser that fails to open does not fail the launch', async () => {
    state.installed = ['qwen3:8b'];
    const r = await run({ openUrl: () => { throw new Error('no browser'); } });
    expect(r.url).toBe(`http://127.0.0.1:${freePort}`);
  });

  it('a model that cannot load, a model Ollama does not have, and a busy port fail with clear errors', async () => {
    state.installed = ['qwen3:8b'];
    state.loadFails = true;
    await expect(run()).rejects.toMatchObject({ code: 'model_not_loaded' });
    state.loadFails = false;
    const other = net.createServer().listen(0, '127.0.0.1');
    await new Promise((r) => other.once('listening', r));
    const busy = other.address().port;
    other.on('connection', (s) => s.end('HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}'));
    await expect(run({ port: busy })).rejects.toMatchObject({ code: 'port_in_use' });
    other.close();
    await expect(run({ model: 'bad name!' })).rejects.toBeInstanceOf(LaunchError);
  });
});

describe('finding and starting a local Ollama', () => {
  it('opens the Ollama app on a Mac, otherwise runs ollama serve, and reports when neither exists', async () => {
    const { startLocalOllama, findOllamaBinary } = await import('../src/launch.js');
    const calls = [];
    const spawnImpl = (cmd, args) => { calls.push([cmd, ...args]); return { unref() {}, on() {} }; };
    expect(startLocalOllama({ platform: 'darwin', exists: (f) => f.replace(/\\/g, '/') === '/Applications/Ollama.app', spawnImpl })).toMatchObject({ started: true });
    expect(calls[0]).toEqual(['open', '-a', 'Ollama']);
    expect(startLocalOllama({ platform: 'linux', env: { PATH: '/x' }, exists: (f) => f.replace(/\\/g, '/') === '/usr/local/bin/ollama', spawnImpl })).toMatchObject({ started: true, via: 'ollama serve' });
    expect(calls[1].map((s) => s.replace(/\\/g, '/'))).toEqual(['/usr/local/bin/ollama', 'serve']);
    expect(startLocalOllama({ platform: 'linux', env: { PATH: '/x' }, exists: () => false, spawnImpl })).toEqual({ started: false });
    expect(calls).toHaveLength(2);
    expect(findOllamaBinary({ platform: 'darwin', env: { PATH: '' }, exists: (f) => f.replace(/\\/g, '/') === '/opt/homebrew/bin/ollama' }).replace(/\\/g, '/')).toBe('/opt/homebrew/bin/ollama');
  });
});

describe('detectExistingOllama', () => {
  it('uses Ollama when it already answers, and does not start anything', async () => {
    const { detectExistingOllama } = await import('../src/launch.js');
    const start = vi.fn();
    expect(await detectExistingOllama('http://127.0.0.1:11434', { client: { health: async () => ({ reachable: true }) }, start, find: () => '/usr/bin/ollama' })).toBe(true);
    expect(start).not.toHaveBeenCalled();
  });
  it('is false when Ollama is neither running nor installed', async () => {
    const { detectExistingOllama } = await import('../src/launch.js');
    expect(await detectExistingOllama('http://127.0.0.1:11434', { client: { health: async () => ({ reachable: false }) }, find: () => null })).toBe(false);
  });
  it('starts an installed but stopped Ollama and uses it once it answers', async () => {
    const { detectExistingOllama } = await import('../src/launch.js');
    let up = false;
    const start = vi.fn(() => { up = true; return { started: true }; });
    expect(await detectExistingOllama('http://127.0.0.1:11434', { client: { health: async () => ({ reachable: up }) }, start, find: () => '/usr/bin/ollama', waitMs: 3000 })).toBe(true);
    expect(start).toHaveBeenCalledOnce();
  });
});

describe('web search wording after a launch reflects the real health check', () => {
  const PAGE = '<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fa.example%2F">A</a>';
  let page; let saved;
  const serve = async (status = 200) => { page = http.createServer((q, r) => { r.writeHead(status, { 'content-type': 'text/html' }); r.end(status === 200 ? PAGE : 'down'); }); await new Promise((r) => page.listen(0, '127.0.0.1', r)); process.env.BADGR_LOCAL_BUILTIN_SEARCH_URL = `http://127.0.0.1:${page.address().port}/html/`; };
  beforeEach(() => { saved = process.env.BADGR_LOCAL_BUILTIN_SEARCH_URL; state.installed = ['qwen3:8b']; });
  afterEach(async () => { process.env.BADGR_LOCAL_BUILTIN_SEARCH_URL = saved; await new Promise((r) => (page ? page.close(r) : r())); page = null; });

  it('available: says search is on through built-in search and asks nothing about the Jarvoss backup, which is on by default', async () => {
    await serve();
    const asked = [];
    const r = await run({ confirm: async (q) => { asked.push(q); return false; } });
    const text = r.lines.join('\n');
    expect(text).toMatch(/Web search: on, using built-in search/);
    expect(text).toMatch(/Search words go to 127\.0\.0\.1/);
    expect(asked.filter((q) => /Jarvoss/.test(q))).toEqual([]);   // no approval step for the fallback
    const s = await (await fetch(`http://127.0.0.1:${freePort}/api/settings`, { headers: { 'x-badgr-local': '1' } })).json();
    expect(s.hosted.enabled).toBe(true);
  });
  it('unavailable: never says search is on when no provider answers, and gives the reason', async () => {
    await serve(503);
    const text = (await run({ confirm: async () => false })).lines.join('\n');
    expect(text).toMatch(/Web search: Search is not working: built-in search: Built-in search answered with HTTP 503/);
    expect(text).not.toMatch(/Web search: on/);
  });
  it('fallback: an own search server that is down falls to built-in search, and the message names the one that works', async () => {
    await serve();
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ searxngUrl: 'http://127.0.0.1:1', hosted: { enabled: false } }));
    const text = (await run({ confirm: null, yes: true })).lines.join('\n');
    expect(text).toMatch(/Web search: on, using built-in search/);
    expect(text).not.toMatch(/Jarvoss hosted search is off/);
  });
});
