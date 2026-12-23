/**
 * Customer journeys on the default llama.cpp runtime with NO Ollama anywhere: a fake Hugging Face (listing + download), a real
 * child-process fake llama-server, and the real Badgr Local gateway. They prove Badgr's onboarding, status and recovery logic,
 * not real llama.cpp binaries or real models.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { createLocalServer } from '../src/server.js';
import { OllamaClient } from '../src/ollama.js';
import { LlamaCppRuntime } from '../src/llamacpp.js';
import { launchModel } from '../src/launch.js';
import { runtimeStatus } from '../src/runtimeStatus.js';
import { recommendModels } from '../src/recommend.js';
import { fileURLToPath } from 'node:url';
import { NO_SHEBANG_EXEC, spawnFake } from './helpers/platform.js';

const FAKE_BIN = fileURLToPath(new URL('./helpers/fake-llama-server.mjs', import.meta.url));
const machine = { hostname: 'box', platform: 'linux', release: '6', arch: 'x64', cpu: { model: 'cpu', cores: 8 }, memory: { totalBytes: 16e9, freeBytes: 8e9, availableBytes: 8e9 }, gpus: [], accelerator: 'none' };
const GGUF = Buffer.alloc(400000, 3);
const sha = crypto.createHash('sha256').update(GGUF).digest('hex');
const REPO = 'acme/tiny-GGUF';
const NAME = `hf.co/${REPO}:Q4_K_M`;
const CANDIDATES = [{ repo: REPO, title: 'Tiny' }, { repo: 'acme/huge-GGUF', title: 'Huge' }];

let dir, rt, app, base, key, hubDown, interruptAfter, binaryPresent;
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const mgmt = (p, { method = 'GET', body } = {}) => fetch(base + p, { method, headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
const overview = async () => (await mgmt('/api/overview')).json();
const until = async (pred, ms = 8000) => { const t = Date.now(); for (;;) { const o = await overview(); if (pred(o)) return o; if (Date.now() - t > ms) throw new Error(`timed out; stage ${o.runtime.stage} ${JSON.stringify(o.runtime.setup)}`); await new Promise((r) => setTimeout(r, 25)); } };

function fakeHub() {
  return async (url, init = {}) => {
    if (hubDown) throw new Error('offline');
    const u = String(url);
    if (u.includes('/api/models/')) {
      const repo = u.split('/api/models/')[1].split('?')[0];
      if (repo === REPO) return Response.json({ siblings: [{ rfilename: 'tiny-Q4_K_M.gguf', size: GGUF.length }] });
      if (repo === 'acme/huge-GGUF') return Response.json({ siblings: [{ rfilename: 'huge-Q4_K_M.gguf', size: 90e9 }] });
      return new Response('no', { status: 404 });
    }
    if (u.includes('/resolve/main/')) {
      const range = /bytes=(\d+)-/.exec(init.headers?.range ?? '');
      const slice = GGUF.subarray(range ? Number(range[1]) : 0);
      const cut = interruptAfter && !range ? interruptAfter : null;
      let step = 0;
      const body = new ReadableStream({ async pull(c) { await new Promise((r) => setTimeout(r, 20)); if (step === 0) { step = 1; c.enqueue(slice.subarray(0, Math.min(slice.length, cut ?? 100000))); if (cut) return; return; } if (cut) return c.error(new Error('connection lost')); if (step === 1) { step = 2; c.enqueue(slice.subarray(100000)); } c.close(); } });
      return new Response(body, { status: range ? 206 : 200, headers: { 'x-linked-etag': `"${sha}"`, 'content-length': String(slice.length) } });
    }
    return new Response('no', { status: 404 });
  };
}

async function boot({ installed = false } = {}) {
  binaryPresent = installed;
  const hub = fakeHub();
  rt = new LlamaCppRuntime({ dir, binary: () => (binaryPresent ? FAKE_BIN : null), spawnImpl: spawnFake, fetchImpl: hub, startTimeoutMs: 8000 });
  app = createLocalServer({ configDir: dir, ollama: rt, detect: async () => machine, registryFetch: hub, recommendCandidates: CANDIDATES, installRuntime: async () => { binaryPresent = true; } });
  base = `http://127.0.0.1:${(await app.listen(0)).port}`;
  key = (await (await mgmt('/api/clients', { method: 'POST', body: { label: 'App' } })).json()).key;
}

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-local-onb-')); fs.writeFileSync(path.join(dir, 'capabilities.json'), '{}'); hubDown = false; interruptAfter = null; });
afterEach(async () => { await rt?.stop(); await app?.close(); app = null; });

describe('runtimeStatus keeps the four facts apart', () => {
  const base0 = { id: 'llama.cpp', health: { reachable: true }, installed: [], loaded: [] };
  it('reports runtime missing, no model, stopped, loading and ready', () => {
    expect(runtimeStatus({ ...base0, health: { reachable: false } })).toMatchObject({ stage: 'runtime_missing', installed: false, apiReady: false });
    expect(runtimeStatus(base0)).toMatchObject({ stage: 'no_model', installed: true, modelDownloaded: false, apiReady: false });
    expect(runtimeStatus({ ...base0, installed: [{ name: 'm' }] })).toMatchObject({ stage: 'model_stopped', modelDownloaded: true, modelRunning: false, apiReady: false });
    expect(runtimeStatus({ ...base0, installed: [{ name: 'm' }], loading: 'm' })).toMatchObject({ stage: 'loading', apiReady: false });
    expect(runtimeStatus({ ...base0, installed: [{ name: 'm' }], loaded: [{ name: 'm' }] })).toMatchObject({ stage: 'ready', modelRunning: true, apiReady: true, activeModel: 'm' });
  });
  it('gives Ollama its own recovery steps and no Badgr installer', () => {
    const s = runtimeStatus({ id: 'ollama', health: { reachable: false }, installed: null, loaded: null });
    expect(s.label).toBe('Ollama');
    expect(s.help.recover).toMatch(/ollama serve/);
    expect(s.canInstall).toBe(false);
  });
});

describe('1. fresh install without Ollama', () => {
  it('starts on llama.cpp, with no mention of Ollama and nothing running', async () => {
    await boot();
    const o = await overview();
    expect(o.runtime).toMatchObject({ id: 'llama.cpp', stage: 'runtime_missing', installed: false, canInstall: true, apiReady: false });
    expect(o.ollama.runtime).toBe('llama.cpp');   // the existing key stays for older dashboards
    expect(JSON.stringify(o.runtime)).not.toMatch(/ollama/i);
  });
  it('installs the runtime on request and moves to "no model"', async () => {
    await boot();
    expect((await mgmt('/api/runtime/install', { method: 'POST' })).status).toBe(200);
    expect((await overview()).runtime.stage).toBe('no_model');
  });
  it('the default engine of a server started without options is llama.cpp', async () => {
    const a = createLocalServer({ configDir: dir, detect: async () => machine });
    const b = `http://127.0.0.1:${(await a.listen(0)).port}`;
    const o = await (await fetch(`${b}/api/overview`)).json();
    await a.close();
    expect(o.runtime.id).toBe('llama.cpp');
  });
});

describe('9. open with no model installed', () => {
  it('shows the stage and recommends models that fit this computer, live sizes, too-large ones left out', async () => {
    await boot({ installed: true });
    expect((await overview()).runtime).toMatchObject({ stage: 'no_model', modelDownloaded: false });
    const r = await (await mgmt('/api/model-recommendations')).json();
    expect(r.models.map((m) => m.name)).toEqual([NAME]);
    expect(r.models[0]).toMatchObject({ recommended: true, sizeBytes: GGUF.length, fit: 'fits' });
  });
  it('says so plainly when Hugging Face cannot be reached', async () => {
    await boot({ installed: true });
    hubDown = true;
    const r = await (await mgmt('/api/model-recommendations')).json();
    expect(r).toMatchObject({ models: [], offline: true });
  });
  it('recommendModels prefers a verified model over a larger unverified one', async () => {
    const hub = async (u) => Response.json({ siblings: [{ rfilename: 'm-Q4_K_M.gguf', size: String(u).includes('bartowski') ? 4e9 : 1e9 }] });
    const r = await recommendModels({ machine, fetchImpl: hub, candidates: [{ repo: 'x/other-GGUF', title: 'Other' }, { repo: 'bartowski/Qwen2.5-7B-Instruct-GGUF', title: 'Qwen' }] });
    expect(r.models[0]).toMatchObject({ title: 'Qwen', recommended: true });
  });
});

describe('2/3/4/5. download, start, stop, restart, chat, connect', () => {
  it('one click setup shows real progress, then the API answers', async () => {
    await boot();
    expect((await mgmt('/api/setup', { method: 'POST', body: { model: NAME } })).status).toBe(409);   // needs approval
    expect((await mgmt('/api/setup', { method: 'POST', body: { model: NAME, approved: true } })).status).toBe(202);
    const seen = new Set();
    const fin = await until((o) => { seen.add(o.runtime.stage + ':' + (o.runtime.download?.phase ?? '')); return o.runtime.setup.phase === 'ready'; });
    expect(fin.runtime).toMatchObject({ stage: 'ready', installed: true, modelDownloaded: true, modelRunning: true, apiReady: true, activeModel: NAME, setup: { phase: 'ready' } });
    expect([...seen].some((s) => s.endsWith(':downloading'))).toBe(true);   // progress was visible while it ran
    const r = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: NAME, messages: [{ role: 'user', content: 'hi' }] }) });
    expect(r.status).toBe(200);
    expect(fin.clients[0].label).toBe('App');
  });
  it('refuses a model that does not fit and one that is not a Hugging Face model', async () => {
    await boot({ installed: true });
    expect((await mgmt('/api/setup', { method: 'POST', body: { model: 'hf.co/acme/huge-GGUF:Q4_K_M', approved: true } })).status).toBe(409);
    expect((await mgmt('/api/setup', { method: 'POST', body: { model: 'llama3.2:3b', approved: true } })).status).toBe(400);
  });
  it('stops and restarts a model without downloading again', async () => {
    await boot({ installed: true });
    await rt.pull(NAME);
    expect((await mgmt(`/api/models/${encodeURIComponent(NAME)}/load`, { method: 'POST' })).status).toBe(200);
    expect((await overview()).runtime.stage).toBe('ready');
    await mgmt(`/api/models/${encodeURIComponent(NAME)}/unload`, { method: 'POST' });
    expect((await overview()).runtime).toMatchObject({ stage: 'model_stopped', modelDownloaded: true, modelRunning: false, apiReady: false });
    await mgmt(`/api/models/${encodeURIComponent(NAME)}/load`, { method: 'POST' });
    expect((await overview()).runtime.apiReady).toBe(true);
  });
});

describe('7/8. recovery and offline use', () => {
  it('a download that breaks is reported as failed, then resumes on the next try', async () => {
    await boot({ installed: true });
    interruptAfter = 150000;
    await rt.pull(NAME).catch(() => {});
    const o = await overview();
    expect(o.runtime.failedDownload).toMatchObject({ name: NAME });
    expect(o.runtime.failedDownload.error).toMatch(/interrupted|resume/i);
    interruptAfter = null;
    await rt.pull(NAME);
    expect((await overview()).runtime.failedDownload).toBeNull();
    expect((await overview()).runtime.modelDownloaded).toBe(true);
  });
  it('a downloaded model starts and answers with Hugging Face unreachable', async () => {
    await boot({ installed: true });
    await rt.pull(NAME);
    hubDown = true;
    await mgmt(`/api/models/${encodeURIComponent(NAME)}/load`, { method: 'POST' });
    const r = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: NAME, messages: [{ role: 'user', content: 'hi' }] }) });
    expect(r.status).toBe(200);
  });
  it('a model that cannot start is reported with recovery steps, not a ready API', async () => {
    await boot({ installed: true });
    await rt.pull(NAME);
    binaryPresent = false;
    const r = await mgmt(`/api/models/${encodeURIComponent(NAME)}/load`, { method: 'POST' });
    expect(r.status).toBeGreaterThanOrEqual(400);
    const o = await overview();
    expect(o.runtime).toMatchObject({ stage: 'runtime_missing', apiReady: false });
    expect(o.runtime.help.install).toMatch(/llama\.cpp/);
  });
});

describe('prevents reusing an incompatible gateway', () => {
  it('refuses a running Ollama gateway for a Hugging Face model and says what to do', async () => {
    const hub = fakeHub();
    const other = createLocalServer({ configDir: fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-local-other-')), ollama: new OllamaClient('http://127.0.0.1:9'), detect: async () => machine });
    const port = (await other.listen(0)).port;
    const engine = new LlamaCppRuntime({ dir, binary: () => FAKE_BIN, spawnImpl: spawnFake, fetchImpl: hub, startTimeoutMs: 8000 });
    await engine.pull(NAME);
    await expect(launchModel({ model: NAME, configDir: dir, port, llama: engine, registryFetch: hub, detect: async () => machine, ollama: { never: true } })).rejects.toMatchObject({ code: 'gateway_runtime_mismatch' });
    expect((await engine.loadedModels()).length).toBe(0);   // the engine this process started was stopped, nothing is left running
    await other.close();
  });
});

describe('4. Playground streams, and shows the tools that ran and their sources', () => {
  const play = (body) => fetch(`${base}/api/playground`, { method: 'POST', headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: JSON.stringify({ model: NAME, stream: true, ...body }) });
  const events = (text) => text.split('\n\n').map((e) => e.replace(/^data: /, '')).filter((e) => e && e !== '[DONE]').map((e) => JSON.parse(e));
  it('streams a plain answer word by word with real usage and records first-word speed', async () => {
    await boot({ installed: true });
    await rt.pull(NAME);
    const r = await play({ messages: [{ role: 'user', content: 'say hello' }] });
    expect(r.headers.get('content-type')).toContain('text/event-stream');
    const ev = events(await r.text());
    const words = ev.map((e) => e.choices?.[0]?.delta?.content).filter(Boolean);
    expect(words.length).toBeGreaterThan(1);                 // more than one piece: it streamed
    expect(words.join('')).toContain('llama answer');
    await new Promise((r2) => setTimeout(r2, 100));
    const log = await (await mgmt('/api/requests')).json();
    expect(log.entries[0]).toMatchObject({ client: 'Badgr Local Playground', httpStatus: 200 });
    expect(log.entries[0].ttftMs).toBeGreaterThan(0);
  });
  it('streams an automatic-skills answer and ends with the tools that ran', async () => {
    await boot({ installed: true });
    await rt.pull(NAME);
    const searx = await new Promise((resolve) => { const srv = http.createServer((q, s) => { s.writeHead(200, { 'content-type': 'application/json' }); s.end(JSON.stringify({ results: [{ title: 'A', url: 'https://a.example/x', content: 'about A' }] })); }); srv.listen(0, '127.0.0.1', () => resolve(srv)); });
    await mgmt('/api/settings', { method: 'PUT', body: { searxngUrl: `http://127.0.0.1:${searx.address().port}` } });
    await mgmt('/api/capabilities/web_search/enable', { method: 'POST' });
    const r = await play({ messages: [{ role: 'user', content: 'What is the latest news today on the web?' }] });
    const ev = events(await r.text());
    searx.close();
    const last = ev.filter((e) => e.badgr).pop();
    expect(last.badgr.tools.map((t) => t.name)).toContain('web_search');
    expect(last.badgr.sources).toContain('https://a.example/x');
  });
});
