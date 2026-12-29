/** Computers with very little memory: smaller files and contexts are searched for before anything gives up. Fake Hugging Face, no network. */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverModels } from '../src/discover.js';
import { reserveBytes, memoryBudget, noFitMessage } from '../src/modelVariants.js';
import { paramsOf } from '../src/hfListing.js';
import { recommendModels } from '../src/recommend.js';
import { listConfigurations, benchPlan, benchContext, runBenchmark, report } from '../src/benchmark.js';
import { fakeHub, entry } from './helpers/fake-hub.js';

const G = 1024 ** 3;
const M = 1024 ** 2;
const now = new Date('2026-12-27T00:00:00Z');

/** A CPU computer with exactly `budget` bytes free for a model (the reserve is on top). */
const free = (budget, extra = {}) => ({ platform: 'linux', accelerator: 'none', cpu: { cores: 4 }, gpus: [], memory: { totalBytes: 8 * G, availableBytes: reserveBytes(8 * G) + budget }, ...extra });
const igpu = free(0.8 * G, { accelerator: 'amd', runtimeAcceleration: 'gpu', gpus: [{ name: 'Radeon Graphics', vendor: 'amd', integrated: true, accelerated: true, memoryTotalMb: null }] });
const card = (vendor) => free(0.3 * G, { accelerator: vendor, runtimeAcceleration: 'gpu', gpus: [{ name: vendor, vendor, integrated: false, accelerated: true, memoryTotalMb: 2048, memoryUsedMb: 100 }] });
const apple = { platform: 'darwin', accelerator: 'apple-silicon', cpu: { cores: 8 }, gpus: [], memory: { totalBytes: 8 * G, availableBytes: 2.3 * G } };

const files = (name, sizes) => sizes.map(([q, mib]) => [`${name}-${q}.gguf`, mib * M]);
const SMOL = entry('a/SmolLM2-135M-Instruct-GGUF', 0.135, { files: files('SmolLM2-135M-Instruct', [['Q4_K_M', 101], ['Q2_K', 84]]) });
const HALF = entry('b/half-0.5B-Instruct-GGUF', 0.49, { files: files('half', [['Q4_K_M', 379], ['Q2_K', 250]]) });
const BIG = entry('c/big-7B-GGUF', 7, { likes: 900 });
const catalogue = [BIG, HALF, SMOL];

const find = (machine, models = catalogue, o = {}) => discoverModels({ machine, count: 3, fetchImpl: fakeHub(models), now, ...o });

describe('memory budget', () => {
  it('integrated graphics share RAM and are not added to it; a card and RAM are never summed', () => {
    expect(memoryBudget(igpu)).toEqual({ bytes: Math.round(0.8 * G), basis: 'ram' });
    for (const vendor of ['nvidia', 'amd']) expect(memoryBudget(card(vendor))).toEqual({ bytes: (2048 - 100) * M - 0.5 * G, basis: 'gpu' });
    expect(memoryBudget(apple)).toEqual({ bytes: Math.round(2.3 * G - reserveBytes(8 * G)), basis: 'unified' });
  });
  it('a model size in millions is read from the name, and a context length is not', () => {
    expect(paramsOf({ id: 'a/SmolLM2-135M-Instruct-GGUF', gguf: { total: 134515008, architecture: 'llama' } })).toBe(0.135);
    expect(paramsOf({ id: 'a/model-1M-context-GGUF' })).toBeNull();
  });
});

describe('searching before giving up', () => {
  it.each([['CPU only', free(0.6 * G)], ['integrated AMD', igpu], ['dedicated NVIDIA', card('nvidia')], ['dedicated AMD', card('amd')], ['Apple unified memory', apple]])('%s: something that fits is found', async (_, machine) => {
    const { models } = await find(machine);
    expect(models.length).toBeGreaterThan(0);
    for (const m of models) expect(benchPlan(machine, m.sizeBytes, benchContext(machine, { runtime: 'llama.cpp', sizeBytes: m.sizeBytes })).fit).not.toBe('too_large');
  });
  it('a lower quantisation is taken when the usual one cannot fit', async () => {
    const { models } = await find(free(0.72 * G), [BIG, HALF]);   // Q4_K_M needs about 0.72 GB, over 85% of the budget
    expect(models.map((m) => m.quantization)).toEqual(['Q2_K']);
  });
  it('0.4 GB free: a smaller file of the smallest model, at the shorter context, with room for an unseen context cache', async () => {
    const machine = free(0.4 * G);
    const { models } = await find(machine);
    expect(models.map((m) => m.name)).toEqual(['hf.co/a/SmolLM2-135M-Instruct-GGUF:Q2_K']);
    expect(models[0].why).toMatch(/shorter context/);
    expect(benchPlan(machine, models[0].sizeBytes, 2048).fit).toBe('tight');
  });
  it('nothing fits: the smallest one and the shortfall are reported', async () => {
    const machine = free(0.2 * G);
    const out = await find(machine);
    expect(out.models).toEqual([]);
    expect(out.smallest.name).toBe('hf.co/a/SmolLM2-135M-Instruct-GGUF:Q2_K');
    expect(noFitMessage(machine, out.smallest)).toMatch(/SmolLM2.*needs about \d+ MB.*205 MB is free.*about \d+ MB more memory is needed/);
    expect(noFitMessage(free(-0.5 * G), out.smallest)).toMatch(/no memory is free.*after the safety reserve: about \d+ MB more/);
  });
  it('an installed model that is too large does not stop the search, and Local recommends a small one', async () => {
    const llama = { installedModels: async () => [{ name: 'hf.co/c/big-7B-GGUF:Q4_K_M', sizeBytes: 4 * G, quantization: 'Q4_K_M' }], binary: () => null };
    const list = await listConfigurations({ llama, machine: free(0.6 * G), fetchImpl: fakeHub(catalogue), max: 1 });
    expect(list.map((c) => c.installed)).toEqual([false]);
    const rec = await recommendModels({ machine: free(0.6 * G), fetchImpl: fakeHub(catalogue) });
    expect(rec.models[0]).toMatchObject({ recommended: true, installed: false });
    expect(rec.models[0].fit).not.toBe('too_large');
  });
});

describe('benchmark on a small computer', () => {
  let dir;
  const installed = (sizeBytes) => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-small-'));
    const file = path.join(dir, 'm.gguf');
    fs.writeFileSync(file, 'x');
    return {
      binary: () => '/bin/llama', child: null, setPlanner() {}, async stop() {}, async load() {}, async unload() {},
      installedModels: async () => [{ name: 'mine', quantization: 'Q4_K_M', sizeBytes, file }],
    };
  };
  const run = (llama, machine, more = {}) => runBenchmark({
    ...more,
    configDir: dir, llama, detect: async () => machine, download: false, rss: async () => null,
    sandbox: { available: async () => ({ ok: true }) }, scorer: { available: async () => ({ ok: false, reason: 'no scorer' }) },
    runCheck: async () => ({ status: 'done', passed: 3, total: 3 }),
  });
  it('runs at the shorter context when the usual one does not fit, and says so', async () => {
    const out = await run(installed(101 * M), free(0.4 * G));
    expect(out.results[0]).toMatchObject({ status: 'complete', contextTokens: 2048 });
    expect(report(out)).toMatch(/context 2048 \(shortened to fit memory\)/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it('a run that completes nothing keeps the previous results', async () => {
    const llama = installed(101 * M);
    await run(llama, free(0.6 * G));
    const saved = fs.readFileSync(path.join(dir, 'benchmark.json'), 'utf8');
    const out = await run(llama, free(0.2 * G), { fresh: true });   // saved answers would otherwise be read without loading
    expect(out.results[0]).toMatchObject({ status: 'skipped' });
    expect(out.results[0].reason).toMatch(/more memory is needed/);
    expect(fs.readFileSync(path.join(dir, 'benchmark.json'), 'utf8')).toBe(saved);
    expect(report(out)).toMatch(/previous results were kept/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
