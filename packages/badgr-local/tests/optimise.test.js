/** Stage 2: which settings are tried and kept, then the whole stage through the real engine with a fake llama-server. */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnFake } from './helpers/platform.js';
import path from 'node:path';
import { optimiseModel, contextChoices, offloadChoices, recallPrompt, BASE_SETTINGS, beforeAndAfter, isMoe } from '../src/optimise.js';
import { runBenchmark, report } from '../src/benchmark.js';
import { LlamaCppRuntime } from '../src/llamacpp.js';
import { SUBSET } from '../src/eval/evals.js';

const G = 1024 ** 3;
const cpu = { platform: 'linux', arch: 'x64', cpu: { model: 'cpu', cores: 16 }, memory: { totalBytes: 32e9, freeBytes: 20e9, availableBytes: 20e9 }, gpus: [], accelerator: 'none' };
const gpu = { ...cpu, accelerator: 'nvidia', runtimeAcceleration: 'gpu', gpus: [{ memoryTotalMb: 8192, memoryUsedMb: 0 }] };
const row = { model: 'm', sizeBytes: 2 * G, tokensPerSecond: 50 };
/** A model with these readings per setting; `over` changes them for one attempt. */
const measure = (over = () => ({}), seen = []) => async (s) => {
  seen.push(s);
  return { tokensPerSecond: 50, ttftMs: 100, promptTokensPerSecond: 1000, peakRamBytes: 4 * G, peakVramBytes: null, recalled: true, correct: 8, of: 12, ...over(s) };
};

describe('which settings are tried', () => {
  it('only contexts the model was trained for and that fit comfortably', () => {
    expect(contextChoices(cpu, 2 * G, 32768)).toEqual([16384, 32768]);
    expect(contextChoices({ ...cpu, memory: { totalBytes: 8 * G, availableBytes: 4 * G, freeBytes: 4 * G } }, 2 * G)).not.toContain(131072);
  });
  it('another GPU split only where the GPU cannot hold the model', () => {
    expect(offloadChoices(cpu, 20 * G, 4096)).toEqual([]);
    expect(offloadChoices(gpu, 2 * G, 4096)).toEqual([]);
    expect(offloadChoices(gpu, 7 * G, 4096)).toEqual([999]);
  });
  it('one setting at a time, a quantised KV cache kept only when it saves memory without losing answers', async () => {
    const seen = [];
    const out = await optimiseModel({ row, machine: cpu, trained: () => 32768, measure: measure((s) => (s.kvCache === 'q8_0' ? { peakRamBytes: 3 * G } : s.kvCache === 'q4_0' ? { peakRamBytes: 2 * G, correct: 5 } : {}), seen) });
    expect(seen.map((s) => `${s.contextTokens} ${s.kvCache} ${s.batchSize ?? '-'}`)).toEqual(['4096 f16 -', '16384 f16 -', '32768 f16 -', '32768 q8_0 -', '32768 q4_0 -', '32768 q8_0 1024']);
    expect(out.settings).toMatchObject({ coding: { contextTokens: 32768, kvCache: 'q8_0', batchSize: null }, reasoning: { kvCache: 'q8_0' }, general: { kvCache: 'q8_0' } });
  });
  it('stops at a context that forgets the prompt or fails to load, and keeps the last good one', async () => {
    const forgets = await optimiseModel({ row, machine: cpu, measure: measure((s) => ({ recalled: s.contextTokens < 32768 })) });
    expect(forgets.settings.coding.contextTokens).toBe(16384);
    const dies = await optimiseModel({ row, machine: cpu, measure: measure((s) => { if (s.contextTokens > 16384) throw new Error('out of memory'); return {}; }) });
    expect(dies.tried.find((t) => t.contextTokens === 32768)).toMatchObject({ status: 'failed', reason: 'out of memory' });
    expect(dies.settings.coding.contextTokens).toBe(16384);
  });
  it('a context too slow to check is skipped, not recommended', async () => {
    const out = await optimiseModel({ row: { ...row, tokensPerSecond: 2 }, machine: cpu, measure: measure(() => ({ promptTokensPerSecond: 20 })) });
    expect(out.tried.find((t) => t.status === 'skipped')).toMatchObject({ contextTokens: 16384 });
    expect(out.settings.coding.contextTokens).toBe(BASE_SETTINGS.contextTokens);
  });
  it('a larger batch is kept only when it reads a long prompt faster', async () => {
    const out = await optimiseModel({ row, machine: cpu, trained: () => 4096, measure: measure((s) => (s.batchSize ? { promptTokensPerSecond: 1500 } : {})) });
    expect(out.settings.coding.batchSize).toBe(1024);
    expect(beforeAndAfter(out.tried, out.settings.coding)).toMatchObject({ before: { promptTokensPerSecond: 1000 }, after: { promptTokensPerSecond: 1500 } });
  });
  it('expert weights go to the CPU only for a mixture-of-experts model the GPU cannot hold, and an unsupported setting is skipped', async () => {
    const big = { ...row, sizeBytes: 7 * G }; const seen = [];
    await optimiseModel({ row: big, machine: gpu, trained: () => 4096, measure: measure(() => ({}), seen) });
    expect(seen.some((s) => s.cpuMoe)).toBe(false);
    const out = await optimiseModel({ row: big, machine: gpu, trained: () => 4096, moe: true, measure: measure((s) => { if (s.cpuMoe) throw new Error('unknown argument'); return {}; }) });
    expect(out.tried.find((t) => t.cpuMoe)).toMatchObject({ status: 'failed', reason: 'unknown argument' });
    expect(out.settings.coding.cpuMoe).toBe(false);
    const file = path.join(os.tmpdir(), `moe-${process.pid}.gguf`);
    fs.writeFileSync(file, 'GGUF....qwen3moe.expert_count....'); expect(isMoe(file)).toBe(true);
    fs.writeFileSync(file, 'GGUF....llama.block_count....'); expect(isMoe(file)).toBe(false);
    fs.rmSync(file);
  });
  it('only ever returns settings that were measured exactly, the everyday ones included', async () => {
    const out = await optimiseModel({ row, machine: cpu, measure: measure((s) => (s.kvCache === 'q8_0' ? { peakRamBytes: 3 * G } : {})) });
    expect(out.settings.coding).toMatchObject({ contextTokens: 131072, kvCache: 'q8_0' });
    for (const s of Object.values(out.settings)) expect(out.tried.some((t) => t.status === 'measured' && t.contextTokens === s.contextTokens && t.kvCache === s.kvCache && (t.batchSize ?? null) === s.batchSize)).toBe(true);
    expect(out.settings.general).toMatchObject({ contextTokens: 32768, kvCache: 'f16' });
  });
  it('every setting is asked the same questions, and one that answers worse is rejected', async () => {
    const asked = [];
    const out = await optimiseModel({ row: { ...row, sizeBytes: 7 * G }, machine: gpu, trained: () => 32768, measure: async (s, o) => { asked.push(o.recallTokens); return measure((x) => ({ tokensPerSecond: x.gpuLayers ? 90 : 50, correct: x.gpuLayers || x.contextTokens > 16384 ? 7 : 8 }))(s); } });
    expect(asked.every((n) => n > 0)).toBe(true);
    expect(out.settings.coding).toMatchObject({ contextTokens: 16384, gpuLayers: null });   // faster and longer, but less accurate
  });
  it('a setting that fails after the time limit does not throw away what was already measured', async () => {
    let late = false;
    const out = await optimiseModel({ row, machine: cpu, trained: () => 16384, stopped: () => late, measure: measure((s) => { if (s.kvCache !== 'f16') { late = true; throw new Error('did not finish in time'); } return {}; }) });
    expect(out.settings.coding).toMatchObject({ contextTokens: 16384, kvCache: 'f16' });
    expect(out.tried.at(-1)).toMatchObject({ status: 'failed' });
  });
  it('the long prompt holds one fact and is about the size asked for', () => {
    const p = recallPrompt(1000);
    expect(p).toContain('7319');
    expect(p.length).toBeGreaterThan(3000);
    expect(p.length).toBeLessThan(5000);
  });
});

describe('the whole stage', () => {
  const FAKE_BIN = fileURLToPath(new URL('./helpers/fake-llama-server.mjs', import.meta.url));
  let dir; let llama; let launched;
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-opt-')); launched = [];
    const d = path.join(dir, 'models', 'm'); fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'mine.gguf'), Buffer.alloc(1000));
    fs.writeFileSync(path.join(d, 'mine.json'), JSON.stringify({ name: 'mine', file: 'mine.gguf', quant: 'Q4_K_M', sizeBytes: 1000 }));
    const { spawn } = await import('node:child_process');
    llama = new LlamaCppRuntime({ dir, binary: () => FAKE_BIN, startTimeoutMs: 8000, spawnImpl: (bin, args, o) => { launched.push(args.join(' ')); return spawnFake(bin, args, o); } });
  });
  afterEach(async () => { await llama.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const run = (o = {}) => runBenchmark({
    configDir: dir, llama, detect: async () => cpu, download: false, rss: async () => 123456,
    sandbox: { available: async () => ({ ok: true }) },
    runCheck: async () => ({ status: 'passed', passed: 3, total: 3 }),
    scorer: { available: async () => ({ ok: true }), score: async (a) => Object.fromEntries(Object.entries(a).map(([id, t]) => [id, t === 'right'])) },
    askImpl: async ({ body }) => ({ text: body.messages[0].content.includes('access code') ? '7319' : SUBSET.items.some((i) => i.request.messages === body.messages) ? 'right' : 'Hello.', ttftMs: 100, outputTokens: 11, decodeMs: 1000 }),
    ...o,
  });

  it('asks with a time estimate, measures the winner under other settings, saves them, and reuses them next time', async () => {
    const asked = [];
    const out = await run({ confirm: async (q) => { asked.push(q); return true; } });
    expect(asked.at(-1)).toMatch(/Optimise the winner .*About \d+ min.*nothing is downloaded/);
    expect(launched.some((a) => /-c 32768/.test(a))).toBe(true);
    expect(launched.some((a) => /-fa on -ctk q8_0 -ctv q8_0/.test(a))).toBe(true);
    expect(out.results[0].configurations.length).toBeGreaterThan(3);
    expect(out.optimised.coding).toMatchObject({ model: 'mine', contextTokens: 131072, kvCache: 'f16' });
    expect(out.optimised.general.contextTokens).toBe(32768);
    expect(report(out)).toContain('Best tested settings: context 131072');
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'benchmark.json'), 'utf8')).optimised.coding.contextTokens).toBe(131072);
    const launches = launched.length;
    const again = await run({ yes: true });
    expect(launched.length).toBe(launches);
    expect(again.optimised).toEqual(out.optimised);
  }, 60000);

  it('through the real measurement, a faster GPU split is measured on the same questions and kept', async () => {
    fs.writeFileSync(path.join(dir, 'models', 'm', 'mine.json'), JSON.stringify({ name: 'mine', file: 'mine.gguf', quant: 'Q4_K_M', sizeBytes: 7 * G }));
    fs.truncateSync(path.join(dir, 'models', 'm', 'mine.gguf'), 7 * G);   // sparse: a model too big for the GPU without the disk
    const small = { ...gpu, runtimeAcceleration: 'gpu' };
    const out = await run({ yes: true, detect: async () => small, askImpl: async ({ body }) => ({
      text: body.messages[0].content.includes('access code') ? '7319' : SUBSET.items.some((i) => i.request.messages === body.messages) ? 'right' : 'Hello.',
      ttftMs: 100, outputTokens: 11, decodeMs: / -ngl 999/.test(launched.at(-1)) ? 500 : 1000 }) });
    const onGpu = out.results[0].configurations.find((c) => c.gpuLayers === 999);
    expect(onGpu).toMatchObject({ status: 'measured', tokensPerSecond: 20 });
    expect(out.optimised.coding.gpuLayers).toBe(999);
  }, 60000);

  it('declined, nothing extra is tried', async () => {
    const out = await run({ confirm: async () => false });
    expect(out.optimised).toEqual({});
    expect(launched.some((a) => /-ctk/.test(a))).toBe(false);
  }, 60000);

  it('starts no new setting once the time limit has passed', async () => {
    const out = await run({ yes: true, optimiseMs: 0 });
    expect(out.optimised).toEqual({});
    expect(launched.some((a) => /-ctk/.test(a))).toBe(false);
  }, 60000);

  it('cancelled part way, what was measured is kept', async () => {
    const abort = new AbortController();
    const out = await run({ yes: true, signal: abort.signal, say: (l) => { if (/Trying context 32768/.test(l)) abort.abort(); } });
    expect(out.cancelled).toBe(true);
    expect(out.results[0].status).toBe('complete');
    expect(out.results[0].configurations.map((c) => c.contextTokens)).toEqual([4096, 16384]);
    await new Promise((r) => setTimeout(r, 500));
    expect(llama.child).toBeNull();   // nothing starts after the cancel
  }, 60000);
});
