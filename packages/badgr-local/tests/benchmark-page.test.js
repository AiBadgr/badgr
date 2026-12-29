/**
 * The Benchmark tab: the real server and the real benchmark engine with a fake llama-server process and a fake Hugging Face.
 * No model, network or paid service is used.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnFake } from './helpers/platform.js';
import { createLocalServer } from '../src/server.js';
import { LlamaCppRuntime } from '../src/llamacpp.js';
import { SUBSET } from '../src/eval/evals.js';
import { fakeHub, entry } from './helpers/fake-hub.js';
import { emptyGrantsDir } from './helpers/configDir.js';
import { benchmarkInApp } from '../src/benchmarkApp.js';
import { trackProgress } from '../src/benchmarkRun.js';

const FAKE_BIN = fileURLToPath(new URL('./helpers/fake-llama-server.mjs', import.meta.url));
const machine = { platform: 'linux', arch: 'x64', cpu: { model: 'cpu', cores: 16 }, memory: { totalBytes: 32e9, freeBytes: 20e9, availableBytes: 20e9 }, gpus: [], accelerator: 'none' };
let dir, app, base, right, hold;

function install(name) {
  const d = path.join(dir, 'models', 'm'); fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, `${name}.gguf`), Buffer.alloc(1000));
  fs.writeFileSync(path.join(d, `${name}.json`), JSON.stringify({ name, file: `${name}.gguf`, quant: 'Q4_K_M', sizeBytes: 1000 }));
}
/** The fake runtimes: `right` is how many of each dataset's first items the model answers correctly. */
const deps = async ({ configDir, signal, port }) => ({
  configDir, ollama: null, signal,
  llama: new LlamaCppRuntime({ dir: configDir, binary: () => FAKE_BIN, spawnImpl: spawnFake, startTimeoutMs: 8000 }),
  detect: async () => machine,
  gatewayBase: `http://127.0.0.1:${port}`,
  fetchImpl: fakeHub([entry('lab/a-2B-GGUF', 2), entry('other/b-3B-GGUF', 3)]),
  sandbox: { available: async () => ({ ok: true }) },
  runCheck: async () => ({ status: 'passed', passed: right >= 5 ? 3 : 0, total: 3 }),
  scorer: { available: async () => ({ ok: true }), score: async (answers) => Object.fromEntries(Object.entries(answers).map(([id, t]) => [id, t === 'right'])) },
  askImpl: async ({ body }) => {
    await hold;
    const item = SUBSET.items.find((i) => i.request.messages === body.messages);
    if (!item && body.messages[0].content.includes('access code')) return { text: '7319', ttftMs: 100, outputTokens: 4, decodeMs: 100 };
    return { text: item && Number(item.id.split('-')[1]) < right ? 'right' : 'wrong', ttftMs: 100, outputTokens: 11, decodeMs: 1000 };
  },
});

const start = () => createLocalServer({ configDir: dir, benchmarkRunDeps: deps, detect: async () => machine, ollama: new LlamaCppRuntime({ dir, binary: () => FAKE_BIN, spawnImpl: spawnFake, startTimeoutMs: 8000 }) });

beforeEach(async () => {
  dir = emptyGrantsDir('badgr-bench-page-'); right = 8; hold = null;
  app = start();
  base = `http://127.0.0.1:${(await app.listen(0)).port}`;
});
afterEach(async () => { await app.close(); });

const get = async (p) => (await fetch(base + p)).json();
const post = (p, body = {}) => fetch(base + p, { method: 'POST', headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: JSON.stringify(body) });
async function until(check) {
  for (let i = 0; i < 400; i += 1) { const v = await get('/api/benchmark'); if (check(v)) return v; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error('timed out');
}
const answer = (view, value) => post('/api/benchmark/answer', { id: view.question.id, value });

describe('the Benchmark tab', () => {
  it('shows the plan, waits for approval, tests, and the winner can be used for chat', async () => {
    install('mine');
    expect((await post('/api/benchmark', { max: 1 })).status).toBe(202);
    expect((await post('/api/benchmark', {})).status).toBe(409);
    let v = await until((x) => x.question);
    expect(v.question.text).toMatch(/^Optimise the winner .*About \d+ min/);
    await answer(v, true);
    v = await until((x) => x.status === 'done');
    expect(v.optimised.coding).toMatchObject({ model: 'mine', contextTokens: 131072 });
    expect(v.results[0].configurations.length).toBeGreaterThan(3);
    expect(v.plan).toMatchObject({ installed: 1, downloads: 0, fullyTested: 1, models: [{ quantization: 'Q4_K_M', fit: 'fits', estimatedBytes: expect.any(Number) }] });
    expect(v.winners.coding).toMatchObject({ model: 'mine', correct: 3 });
    expect(v.winners.general).toMatchObject({ correct: expect.any(Number) });
    expect(v.card).toBe(true);
    expect((await fetch(base + '/api/benchmark/card')).headers.get('content-type')).toMatch(/svg/);
    // Used for coding it starts with the tested long context; for general questions with the shorter one.
    const loaded = async () => (await get('/api/overview')).ollama.loaded[0]?.contextLength;
    expect((await post('/api/models/mine/load', { task: 'coding' })).status).toBe(200);
    expect(await loaded()).toBe(131072);
    expect((await post('/api/models/mine/load', { task: 'general' })).status).toBe(200);
    expect(await loaded()).toBe(32768);
    const monitor = await get('/api/monitor');
    expect(monitor).toMatchObject({ model: 'mine', contextLength: expect.any(Number) });
    expect(monitor.bottleneck).toBeTruthy();
    const failed = await post('/api/models/nothing-here/load', { task: 'coding' });
    expect(failed.status).not.toBe(200);
    expect((await get('/api/overview')).ollama.loaded[0]?.name).toBe('mine');
    expect(await loaded()).toBe(32768);
  }, 60000);

  it('publishes only after a preview and approval, and verifies a winner before using it', async () => {
    install('mine');
    await post('/api/benchmark', { max: 1 });
    await answer(await until((x) => x.question), false);
    const v = await until((x) => x.status === 'done');
    expect(v.published).toEqual([]);
    expect(v.results[0]).toMatchObject({ modelHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const seen = await (await post('/api/benchmark/publish/preview')).json();
    expect(seen.submission.models[0].model).toBe('mine');
    expect((await post('/api/benchmark/publish', { hash: seen.hash })).status).toBe(409);
    expect((await fetch(`${base}/api/benchmark/publish`, { method: 'POST', body: '{}' })).status).toBe(403);
    expect((await post('/api/models/mine/load', { task: 'coding', verify: true })).status).toBe(200);
    expect((await get('/api/overview')).ollama.loaded[0]).toMatchObject({ name: 'mine', contextLength: v.results[0].suggestedContext ?? 4096 });
  }, 60000);

  it('a model that loads but does not answer is not put to use, and the previous one comes back', async () => {
    install('mine'); install('mute');
    expect((await post('/api/models/mine/load', { task: 'coding', verify: true })).status).toBe(200);
    const failed = await post('/api/models/mute/load', { task: 'coding', verify: true });
    expect(failed.status).toBe(502);
    expect(await failed.json()).toMatchObject({ restored: 'mine', error: expect.stringContaining('did not answer') });
    expect((await get('/api/overview')).ollama.loaded[0]?.name).toBe('mine');
  }, 60000);

  it('a declined download downloads nothing, and a stale answer is refused', async () => {
    await post('/api/benchmark', { max: 3 });
    const v = await until((x) => x.question);
    expect(v.question.text).toBe('Continue?');
    expect(v.plan.downloads).toBeGreaterThan(0);
    expect((await post('/api/benchmark/answer', { id: 999, value: true })).status).toBe(409);
    await answer(v, false);
    const done = await until((x) => x.status === 'done');
    expect(done.results.every((r) => r.reason === 'Download not approved.')).toBe(true);
    expect(fs.existsSync(path.join(dir, 'models'))).toBe(false);
  }, 30000);

  it('a model that does a task badly is not recommended for it', async () => {
    install('mine'); right = 2;   // nothing is adequate, so nothing is optimised either
    await post('/api/benchmark', { max: 1 });
    const v = await until((x) => x.status === 'done');
    expect(v.results[0].status).toBe('complete');
    expect(v.winners).toEqual({});
  }, 60000);

  it('cancelling stops the run; chat is refused while it runs', async () => {
    install('mine');
    let release; hold = new Promise((r) => { release = r; });
    await post('/api/benchmark', { max: 1 });
    await until((x) => x.log.some((l) => /Screening 1\/1/.test(l)));
    expect((await post('/api/playground', { model: 'mine', messages: [{ role: 'user', content: 'hi' }] })).status).toBe(503);
    const cancelled = post('/api/benchmark/cancel');
    release();
    expect((await cancelled).status).toBe(200);
    expect((await get('/api/benchmark')).status).toBe('cancelled');
  }, 30000);

  it('lets the person choose models, and keeps the last run for a later session', async () => {
    install('mine');
    await post('/api/benchmark', { select: true });
    const v = await until((x) => x.question?.kind === 'choose');
    await answer(v, [v.question.models.findIndex((m) => m.installed)]);
    await answer(await until((x) => x.question?.kind === 'confirm'), false);
    await until((x) => x.status === 'done');
    await app.close();
    app = start();
    base = `http://127.0.0.1:${(await app.listen(0)).port}`;
    const later = await get('/api/benchmark');
    expect(later).toMatchObject({ status: 'done' });
    expect(later.results.map((r) => r.model)).toEqual(['mine']);
  }, 60000);

  it('badgr bench only opens the screen: nothing runs until Run benchmark, which then uses the option given', async () => {
    install('mine');
    const abort = new AbortController(); let seen;
    const own = createLocalServer({ configDir: dir, benchmarkRunDeps: deps, detect: async () => machine });
    const listen = own.listen; let at;
    own.listen = async () => { const r = await listen(0); at = `http://127.0.0.1:${r.port}`; return r; };
    const done = benchmarkInApp({ max: 1, download: true, report: () => 'REPORT' }, { configDir: dir, say: () => {}, signal: abort.signal, open: () => {}, createServer: () => own, hasOllama: async () => false });
    await new Promise((r) => setTimeout(r, 200));
    seen = await (await fetch(`${at}/api/benchmark`)).json();
    expect(seen).toMatchObject({ status: 'idle', plan: null, results: [], defaults: { max: 1, select: false } });
    expect(fs.existsSync(path.join(dir, 'benchmark.json'))).toBe(false);
    abort.abort();
    expect(await done).toBe(0);
  });

  it('reports progress while it runs, and Optimise settings reuses the same models without losing results or downloading', async () => {
    install('mine'); install('second');
    await post('/api/benchmark', { max: 2 });
    let v = await until((x) => x.question?.text.startsWith('Optimise'));
    expect(v.progress).toMatchObject({ screens: 2, percent: expect.any(Number) });
    expect(v.progress.percent).toBeGreaterThan(40);
    await answer(v, false);
    v = await until((x) => x.status === 'done');
    expect(v.optimised).toEqual({});
    const before = v.results.map((r) => r.model).sort();
    expect((await post('/api/benchmark', { optimise: true })).status).toBe(202);
    v = await until((x) => x.question?.text.startsWith('Optimise'));
    expect(v.plan.downloads).toBe(0);
    await answer(v, true);
    v = await until((x) => x.status === 'done');
    expect(v.results.map((r) => r.model).sort()).toEqual(before);
    expect(v.optimised.coding).toBeTruthy();
  }, 60000);

  it('there is nothing to optimise before any run', async () => {
    expect((await post('/api/benchmark', { optimise: true })).status).toBe(409);
  });

  it('reads the model, activity, percent and time left from the engine lines', () => {
    const plan = { fullyTested: 2 };
    let p = { current: null, percent: 0, screens: 0, at: 0, downloaded: 0, eta: null };
    const read = (line) => (p = trackProgress(p, line, plan));
    read('Screening 2/3: hf.co/lab/a:Q4_K_M (llama.cpp)');
    expect(p).toMatchObject({ current: { model: 'hf.co/lab/a:Q4_K_M', runtime: 'llama.cpp', doing: 'Short test' }, percent: 18 });
    read('  Downloading 1.4 GB...'); expect(p.current.doing).toBe('Downloading');
    read('  Download complete. Testing...'); expect([p.current.doing, p.downloaded]).toEqual(['Testing', 1]);
    read('  reasoning (GSM8K) 5/10 · about 6 min left'); expect([p.current.doing, p.eta]).toEqual(['Testing reasoning', '6 min']);
    read('Full evaluation 1/2: mine (Ollama)'); expect(p).toMatchObject({ current: { runtime: 'Ollama', doing: 'Full test' }, percent: 54, eta: null });
    read('Optimising 2/2: mine'); expect([p.current.doing, p.percent]).toEqual(['Optimising', 95]);
  });
});
