/**
 * llama.cpp runtime: a REAL child process (a fake llama-server script that speaks the same flags and endpoints) behind the real
 * Badgr Local gateway, and a FAKE Hugging Face (listing + Range-capable downloads). These prove Badgr's runtime management,
 * download safety and routing. They do not prove real llama.cpp binaries, real GGUF models, Metal or CUDA (see the PR's Known gaps).
 */
import { NO_LOCAL_SKILLS } from './helpers/configDir.js';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { spawnSync, spawn } from 'node:child_process';
import { createLocalServer } from '../src/server.js';
import { LlamaCppRuntime } from '../src/llamacpp.js';
import { findLlamaServer, installLlamaServer, managedBinaryPath } from '../src/llamaBinary.js';
import { launchModel, hfReference } from '../src/launch.js';
import { fileURLToPath } from 'node:url';
import { NO_SHEBANG_EXEC, spawnFake } from './helpers/platform.js';

const FAKE_BIN = fileURLToPath(new URL('./helpers/fake-llama-server.mjs', import.meta.url));
const machine = { hostname: 'box', platform: 'darwin', release: '24', arch: 'arm64', cpu: { model: 'cpu', cores: 8 }, memory: { totalBytes: 32e9, freeBytes: 20e9, availableBytes: 20e9 }, gpus: [], accelerator: 'apple-silicon' };
const GGUF = Buffer.alloc(300000, 7);
const sha = crypto.createHash('sha256').update(GGUF).digest('hex');
const REPO = 'acme/tiny-GGUF';
const NAME = `hf.co/${REPO}:Q4_K_M`;

let dir, hf, hfLog, interruptAfter, etag, rt, app, base, key;
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const mgmt = (p, { method = 'GET', body } = {}) => fetch(base + p, { method, headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
const chat = (body, headers = {}) => fetch(base + '/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

/** Fake Hugging Face as a fetch implementation (no network). */
function fakeHub(file = GGUF) {
  return async (url, init = {}) => {
    const u = String(url);
    hfLog.push({ url: u, range: init.headers?.range ?? null });
    if (u.includes('/api/models/')) {
      const repo = u.split('/api/models/')[1].split('?')[0];
      if (repo !== REPO) return new Response('no', { status: 404 });
      return Response.json({ siblings: [{ rfilename: 'tiny-Q4_K_M.gguf', size: file.length }, { rfilename: 'tiny-Q8_0.gguf', size: file.length * 2 }, { rfilename: 'README.md', size: 10 }] });
    }
    if (u.includes('/resolve/main/')) {
      const range = /bytes=(\d+)-/.exec(init.headers?.range ?? '');
      const start = range ? Number(range[1]) : 0;
      const slice = file.subarray(start);
      const cut = interruptAfter && !range ? interruptAfter : null;
      let sent = false;
      const body = new ReadableStream({ pull(c) { if (!sent) { sent = true; c.enqueue(cut ? slice.subarray(0, cut) : slice); if (!cut) c.close(); return; } c.error(new Error('connection lost')); } });
      return new Response(body, { status: range ? 206 : 200, headers: { 'x-linked-etag': `"${etag}"`, 'content-length': String(slice.length) } });
    }
    return new Response('no', { status: 404 });
  };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-local-llama-'));
  fs.writeFileSync(path.join(dir, 'capabilities.json'), NO_LOCAL_SKILLS);
  hfLog = []; interruptAfter = null; etag = sha;
  rt = new LlamaCppRuntime({ dir, binary: () => FAKE_BIN, spawnImpl: spawnFake, fetchImpl: fakeHub(), startTimeoutMs: 8000 });
});
afterEach(async () => { await rt.stop(); await app?.close(); app = null; });

describe('download', () => {
  it('downloads a GGUF straight from Hugging Face, verifies it, and lists it', async () => {
    expect((await rt.pull(NAME)).status).toBe('success');
    const [m] = await rt.installedModels();
    expect(m).toMatchObject({ name: NAME, sizeBytes: GGUF.length, quantization: 'Q4_K_M' });
    expect(fs.readFileSync(m.file).equals(GGUF)).toBe(true);
    expect(fs.readdirSync(path.dirname(m.file)).some((f) => f.endsWith('.part'))).toBe(false);
  });
  it('does not download the same model twice', async () => {
    await rt.pull(NAME);
    hfLog.length = 0;
    expect((await rt.pull(NAME)).status).toBe('already_downloaded');
    expect(hfLog.filter((l) => l.url.includes('/resolve/'))).toHaveLength(0);
  });
  it('an interrupted download is retried safely: it resumes with a Range request and ends identical', async () => {
    interruptAfter = 100000;
    await expect(rt.pull(NAME)).rejects.toThrow(/interrupted|resume/i);
    expect(await rt.installedModels()).toEqual([]);                       // a partial file is never a usable model
    interruptAfter = null; hfLog.length = 0;
    expect((await rt.pull(NAME)).status).toBe('success');
    expect(hfLog.find((l) => l.url.includes('/resolve/')).range).toBe('bytes=100000-');
    expect(fs.readFileSync((await rt.installedModels())[0].file).equals(GGUF)).toBe(true);
  });
  it('discards a complete download whose checksum does not match', async () => {
    etag = 'a'.repeat(64);
    await expect(rt.pull(NAME)).rejects.toThrow(/checksum/i);
    expect(await rt.installedModels()).toEqual([]);
  });
  it('refuses a model that is not on Hugging Face, with a clear error', async () => {
    await expect(rt.pull('hf.co/acme/missing-GGUF:Q4_K_M')).rejects.toThrow(/no such model/i);
  });
});

describe('managed llama-server', () => {
  beforeEach(async () => { await rt.pull(NAME); });
  it('starts privately: loopback only, with a key that direct callers do not have, and never with llama.cpp tools', async () => {
    await rt.load(NAME);
    expect(rt.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect((await fetch(`${rt.baseUrl}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(401);
    const r = await rt.request('/v1/chat/completions', { method: 'POST', body: { model: NAME, messages: [{ role: 'user', content: 'hi' }] } });
    expect(r.choices[0].message.content).toBe(`llama answer from ${NAME}`);
    expect((await rt.loadedModels()).map((m) => m.name)).toEqual([NAME]);
  });
  it('switches models and unloads', async () => {
    const other = path.join(dir, 'models', 'acme_other-GGUF');
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, 'o-Q4_K_M.gguf'), 'x'.repeat(50));
    fs.writeFileSync(path.join(other, 'o-Q4_K_M.json'), JSON.stringify({ name: 'hf.co/acme/other-GGUF:Q4_K_M', repo: 'acme/other-GGUF', quant: 'Q4_K_M', file: 'o-Q4_K_M.gguf', sizeBytes: 50 }));
    await rt.ensureModel(NAME);
    const first = rt.baseUrl;
    await rt.ensureModel('hf.co/acme/other-GGUF:Q4_K_M');
    expect((await rt.loadedModels()).map((m) => m.name)).toEqual(['hf.co/acme/other-GGUF:Q4_K_M']);
    expect(rt.baseUrl).not.toBe(first);
    await rt.unload();
    expect(await rt.loadedModels()).toEqual([]);
  });
  it('reports a crash clearly and restarts on the next request', async () => {
    await rt.load(NAME);
    rt.child.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 300));
    expect(await rt.loadedModels()).toEqual([]);
    expect((await rt.health()).error).toMatch(/stopped unexpectedly/);
    await rt.ensureModel(NAME);
    expect((await rt.loadedModels()).map((m) => m.name)).toEqual([NAME]);
  });
  it('removes only its own model files and stops the model first', async () => {
    await rt.load(NAME);
    await rt.remove(NAME);
    expect(await rt.installedModels()).toEqual([]);
    expect(await rt.loadedModels()).toEqual([]);
  });
  it('closing the gateway that started llama-server ends that process, and only that one', async () => {
    await rt.pull(NAME);
    const gateway = createLocalServer({ configDir: dir, ollama: rt, detect: async () => ({}), machineId: null });
    await gateway.listen(0);
    await rt.load(NAME);
    const pid = rt.child.pid;
    const bystander = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)']);   // an independent service Badgr did not start
    try {
      await gateway.close();
      await new Promise((r) => setTimeout(r, 300));
      expect(() => process.kill(pid, 0)).toThrow();          // llama-server is gone
      expect(await rt.loadedModels()).toEqual([]);
      expect(() => process.kill(bystander.pid, 0)).not.toThrow();   // the other process is untouched
    } finally { bystander.kill('SIGKILL'); }
  });
  it('says so when llama-server is missing', async () => {
    const noBin = new LlamaCppRuntime({ dir, binary: () => null, fetchImpl: fakeHub() });
    await expect(noBin.load(NAME)).rejects.toThrow(/llama-server was not found/);
    expect((await noBin.health()).reachable).toBe(false);
  });
});

describe('the existing gateway on llama.cpp', () => {
  beforeEach(async () => {
    await rt.pull(NAME);
    app = createLocalServer({ configDir: dir, ollama: rt, detect: async () => machine, machineId: null });
    base = `http://127.0.0.1:${(await app.listen(0)).port}`;
    key = (await (await mgmt('/api/clients', { method: 'POST', body: { label: 'App' } })).json()).key;
  });
  it('answers an ordinary OpenAI-compatible request locally, with the model started on demand', async () => {
    const j = await (await chat({ model: NAME, messages: [{ role: 'user', content: 'hello' }] })).json();
    expect(j.choices[0].message.content).toBe(`llama answer from ${NAME}`);
    expect((await (await mgmt('/api/overview')).json()).ollama).toMatchObject({ reachable: true, runtime: 'llama.cpp' });
  });
  it('streams, and keeps an application\'s own tools untouched', async () => {
    const s = await chat({ model: NAME, stream: true, messages: [{ role: 'user', content: 'hello' }] });
    expect(s.headers.get('content-type')).toContain('text/event-stream');
    expect(await s.text()).toContain('[DONE]');
    const tools = [{ type: 'function', function: { name: 'app_tool', parameters: { type: 'object', properties: {} } } }];
    const t = await (await chat({ model: NAME, tools, messages: [{ role: 'user', content: 'latest news' }] })).json();
    expect(t.badgr).toBeUndefined();
    expect(t.choices[0].message.tool_calls[0].function.name).toBe('app_tool');
  });
  /** Reads an SSE response, returning each content delta with the time (ms) it arrived. */
  async function readStream(r) {
    const t0 = Date.now(); const parts = []; let last = null; let buf = '';
    for await (const c of r.body) {
      buf += Buffer.from(c).toString('utf8');
      let i; while ((i = buf.indexOf('\n\n')) >= 0) { const ev = buf.slice(0, i); buf = buf.slice(i + 2); const line = ev.split('\n').find((l) => l.startsWith('data:')); if (!line || line.includes('[DONE]')) continue; const o = JSON.parse(line.slice(5)); const d = o.choices?.[0]?.delta?.content; if (d) parts.push({ t: Date.now() - t0, d }); if (o.badgr) last = o; }
    }
    return { parts, last, text: parts.map((p) => p.d).join('') };
  }
  it('true streaming with automatic capabilities on: words arrive progressively, then the evidence', async () => {
    await mgmt('/api/capabilities/web_read_page/enable', { method: 'POST' });
    const s = await readStream(await chat({ model: NAME, stream: true, messages: [{ role: 'user', content: 'Summarise https://example.com/a' }] }));
    expect(s.text).toBe(`llama answer from ${NAME}`);
    expect(s.parts.length).toBeGreaterThan(2);
    expect(s.parts.at(-1).t - s.parts[0].t).toBeGreaterThan(100);        // the first words arrived well before the last: not one buffered chunk
    expect(s.last.badgr.capabilities).toMatchObject({ mode: 'automatic', offered: ['web_read_page'] });
    expect(s.last.badgr.tools).toEqual([]);
  });
  it('streaming across a tool call: the tool runs between rounds and the final answer still streams', async () => {
    const searx = http.createServer((q, r) => { r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify({ results: [{ title: 'AI', url: 'https://news.example/a', content: 'news' }] })); });
    await new Promise((r) => searx.listen(0, '127.0.0.1', r));
    try {
      await mgmt('/api/capabilities/web_search/enable', { method: 'POST' });
      await mgmt('/api/settings', { method: 'PUT', body: { searxngUrl: `http://127.0.0.1:${searx.address().port}` } });
      const s = await readStream(await chat({ model: NAME, stream: true, messages: [{ role: 'user', content: 'what is the latest AI news' }] }));
      expect(s.last.badgr.tools).toEqual([expect.objectContaining({ name: 'web_search', ok: true })]);
      expect(s.last.badgr.sources).toEqual(['https://news.example/a']);
      expect(s.parts.length).toBeGreaterThan(2);
      expect(s.text).toBe(`llama answer from ${NAME}`);
    } finally { await new Promise((r) => searx.close(r)); }
  });
  it('only addresses the user typed are opened by the page reader', async () => {
    const { userUrls } = await import('../src/chat.js');
    expect([...userUrls([{ role: 'user', content: 'Summarise https://example.com/a/b, thanks' }, { role: 'assistant', content: 'https://evil.example/x' }, { role: 'tool', content: 'https://evil.example/y' }])]).toEqual(['https://example.com/a/b']);
  });
  it('automatic capabilities run on a llama.cpp model: the model calls the search tool, Badgr runs it, sources come back', async () => {
    const searx = http.createServer((q, r) => { r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify({ results: [{ title: 'AI', url: 'https://news.example/a', content: 'news' }] })); });
    await new Promise((r) => searx.listen(0, '127.0.0.1', r));
    try {
      await mgmt('/api/capabilities/web_search/enable', { method: 'POST' });
      await mgmt('/api/settings', { method: 'PUT', body: { searxngUrl: `http://127.0.0.1:${searx.address().port}` } });
      const j = await (await chat({ model: NAME, messages: [{ role: 'user', content: 'what is the latest AI news' }] })).json();
      expect(j.badgr.tools).toEqual([expect.objectContaining({ name: 'web_search', ok: true })]);
      expect(j.badgr.sources).toEqual(['https://news.example/a']);
      expect(j.choices[0].message.content).toBe(`llama answer from ${NAME}`);
    } finally { await new Promise((r) => searx.close(r)); }
  });
  it('an unknown model with nothing downloaded returns a clear error, not a hang', async () => {
    await rt.remove(NAME);
    const r = await chat({ model: 'hf.co/acme/none-GGUF:Q4_K_M', messages: [{ role: 'user', content: 'hi' }] });
    expect(r.status).toBe(502);
    expect((await r.json()).error.message).toMatch(/not downloaded/);
  });
});

describe('runtime binary', () => {
  it.skipIf(NO_SHEBANG_EXEC)('reuses an installed llama-server: explicit path, then the one Badgr installed, then PATH', () => {
    expect(findLlamaServer({ dir, env: { BADGR_LLAMA_SERVER: FAKE_BIN, PATH: '' } })).toBe(FAKE_BIN);
    fs.mkdirSync(path.join(dir, 'runtime'), { recursive: true });
    fs.writeFileSync(managedBinaryPath(dir), '#!/bin/sh');
    expect(findLlamaServer({ dir, env: { PATH: '' } })).toBe(managedBinaryPath(dir));
    expect(findLlamaServer({ dir: os.tmpdir() + '/none', env: { PATH: path.dirname(FAKE_BIN) }, exists: (f) => f === path.join(path.dirname(FAKE_BIN), 'llama-server') })).toBe(path.join(path.dirname(FAKE_BIN), 'llama-server'));
    expect(findLlamaServer({ dir: os.tmpdir() + '/none', env: { PATH: '' } })).toBeNull();
  });
  it('downloads nothing it cannot verify: no pinned build means a plain install hint', async () => {
    const r = await installLlamaServer({ dir, platform: 'darwin', arch: 'arm64', builds: {}, fetchImpl: async () => { throw new Error('must not download'); } });
    expect(r).toMatchObject({ ok: false, code: 'no_verified_build' });
    expect(r.message).toMatch(/brew install llama\.cpp/);
  });
  it.skipIf(NO_SHEBANG_EXEC)('installs a pinned build only when its SHA-256 matches', async () => {
    const src = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-local-pkg-'));
    fs.mkdirSync(path.join(src, 'llama-bX'));
    fs.writeFileSync(path.join(src, 'llama-bX', 'llama-server'), '#!/bin/sh\n');
    spawnSync('tar', ['-czf', path.join(src, 'b.tar.gz'), '-C', src, 'llama-bX']);
    const bytes = fs.readFileSync(path.join(src, 'b.tar.gz'));
    const entry = (sha256) => ({ 'linux-x64': { url: 'https://example.test/b.tar.gz', name: 'b.tar.gz', sha256 } });
    const fetchImpl = async () => new Response(bytes, { status: 200 });
    const bad = await installLlamaServer({ dir, platform: 'linux', arch: 'x64', builds: entry('0'.repeat(64)), fetchImpl });
    expect(bad).toMatchObject({ ok: false, code: 'checksum_mismatch' });
    expect(fs.existsSync(managedBinaryPath(dir, 'linux'))).toBe(false);
    const good = await installLlamaServer({ dir, platform: 'linux', arch: 'x64', builds: entry(crypto.createHash('sha256').update(bytes).digest('hex')), fetchImpl });
    expect(good).toMatchObject({ ok: true, path: managedBinaryPath(dir, 'linux') });
    expect(fs.statSync(good.path).mode & 0o111).not.toBe(0);
  });
});

describe('badgr launch with a Hugging Face model', () => {
  it('recognises Hugging Face references and leaves Ollama names alone', () => {
    expect(hfReference('hf.co/acme/tiny-GGUF:Q4_K_M')).toBe(NAME);
    expect(hfReference('https://huggingface.co/acme/tiny-GGUF')).toBe('hf.co/acme/tiny-GGUF');
    expect(hfReference('acme/tiny-GGUF:Q4_K_M')).toBe(NAME);
    expect(hfReference('qwen3:8b')).toBeNull();
  });
  it('downloads (with approval), starts llama.cpp and serves, without Ollama, with the Jarvoss backup on by default and no question about it', async () => {
    const said = []; const asked = [];
    const hosted = http.createServer((q, r) => { let b = ''; q.on('data', (c) => (b += c)); q.on('end', () => {
      const j = b ? JSON.parse(b) : {}; r.writeHead(200, { 'content-type': 'application/json' });
      if (q.url.endsWith('/guest')) return r.end(JSON.stringify({ token: 'anmg_' + 'a'.repeat(48), trial: { limit: 5, used: 0, remaining: 5 } }));
      const tool = (n) => ({ name: n, description: `Hosted ${n}.`, inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } });
      r.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: j.method === 'tools/list' ? { tools: [tool('web_search'), tool('web_read_page')] } : {} }));
    }); });
    await new Promise((r) => hosted.listen(0, '127.0.0.1', r));
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ hosted: { url: `http://127.0.0.1:${hosted.address().port}/mcp` } }));
    try {
      const r = await launchModel({ model: 'hf.co/acme/tiny-GGUF:Q4_K_M', configDir: dir, port: await freePort(), llama: rt, registryFetch: fakeHub(), detect: async () => machine, say: (m) => said.push(m), confirm: async (q) => { asked.push(q); return true; }, ollama: { never: true } });
      app = r.app; base = r.url;
      expect(asked.map((q) => q.split(' ')[0])).toEqual(['hf.co/acme/tiny-GGUF:Q4_K_M']);   // only the download is asked about; the Jarvoss backup needs no approval
      expect(said.join('\n')).toMatch(/running on llama\.cpp/);
      const overview = await (await mgmt('/api/overview')).json();
      expect(overview.ollama).toMatchObject({ runtime: 'llama.cpp', reachable: true });
      expect(overview.ollama.loaded.map((m) => m.name)).toEqual([NAME]);
      const caps = (await (await mgmt('/api/capabilities')).json()).capabilities.filter((c) => c.enabled).map((c) => c.id);
      expect(caps).toEqual(expect.arrayContaining(['hosted_web_search', 'hosted_web_read_page']));
    } finally { await new Promise((r) => hosted.close(r)); }
  });
  it('launches an already-downloaded model with no internet at all', async () => {
    await rt.pull(NAME);
    const offline = async () => { throw new Error('network is unreachable'); };
    const r = await launchModel({ model: NAME, configDir: dir, port: await freePort(), llama: rt, registryFetch: offline, detect: async () => machine, ollama: { never: true } });
    app = r.app;
    expect((await rt.loadedModels()).map((m) => m.name)).toEqual([NAME]);
  });
  it('without approval nothing is downloaded and nothing starts', async () => {
    await expect(launchModel({ model: NAME, configDir: dir, port: await freePort(), llama: rt, registryFetch: fakeHub(), detect: async () => machine })).rejects.toMatchObject({ code: 'approval_required' });
    expect(hfLog.filter((l) => l.url.includes('/resolve/'))).toHaveLength(0);
    await expect(launchModel({ model: NAME, configDir: dir, port: await freePort(), llama: rt, registryFetch: fakeHub(), detect: async () => machine, confirm: async () => false })).rejects.toMatchObject({ code: 'download_declined' });
  });
  it('without a quantisation, a smaller file of the same model is used when the usual one cannot fit', async () => {
    const G = 1024 ** 3;
    const little = { ...machine, accelerator: 'none', memory: { totalBytes: 8 * G, availableBytes: 2 * G } };
    const hub = async () => Response.json({ siblings: [{ rfilename: 'tiny-Q4_K_M.gguf', size: 4 * G }, { rfilename: 'tiny-Q2_K.gguf', size: 100 * 1024 ** 2 }] });
    const asked = [];
    await expect(launchModel({ model: 'hf.co/acme/tiny-GGUF', configDir: dir, port: await freePort(), llama: rt, registryFetch: hub, detect: async () => little, confirm: async (q) => { asked.push(q); return false; } })).rejects.toMatchObject({ code: 'download_declined' });
    expect(asked[0]).toMatch(/^hf\.co\/acme\/tiny-GGUF:Q2_K is not downloaded.*100 MB/);
  });
  it('a model too large for this computer is refused with a clear message unless forced', async () => {
    const small = { ...machine, memory: { totalBytes: 100000, freeBytes: 1000, availableBytes: 1000 } };
    await expect(launchModel({ model: NAME, configDir: dir, port: await freePort(), llama: rt, registryFetch: fakeHub(), detect: async () => small, yes: true })).rejects.toMatchObject({ code: 'model_too_large' });
  });
});
