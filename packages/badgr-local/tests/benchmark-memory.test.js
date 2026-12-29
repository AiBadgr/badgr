/**
 * `badgr benchmark` when free memory moves during a run. Memory readings, the model server, answers and Hugging Face are
 * fakes; the benchmark loop, the cache and the saved files are real. No model, network or paid service is used.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runBenchmark, rankResults, report } from '../src/benchmark.js';
import { memoryBudget } from '../src/modelVariants.js';
import { SUBSET } from '../src/eval/evals.js';
import { LlamaCppRuntime } from '../src/llamacpp.js';
import { spawnFake } from './helpers/platform.js';
import { fakeHub, entry } from './helpers/fake-hub.js';

const FAKE_BIN = fileURLToPath(new URL('./helpers/fake-llama-server.mjs', import.meta.url));
const GIB = 1024 ** 3;
// 8 GB machine, so 1 GB is reserved: 3.4 GB available leaves 2.4 GB for a model, 2.3 GB leaves 1.3 GB.
const AMPLE = 3.4; const SHORT = 2.3;
const at = (gib) => ({ platform: 'linux', arch: 'x64', cpu: { model: 'cpu', cores: 8 }, memory: { totalBytes: 8 * GIB, freeBytes: gib * GIB, availableBytes: gib * GIB }, gpus: [], accelerator: 'none' });
const BIG = 1.5 * GIB;   // fits 2.4 GB free, not 1.3 GB
const good = { gsm8k: 8, mmlu: 8, ifeval: 8, coding: 2 };

let dir, llama, free, asked;
// The file on disk is tiny (nothing really loads it); the size the benchmark plans with is the one under test.
function install(name, bytes = 1000) {
  const d = path.join(dir, 'models', 'm'); fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, `${name}.gguf`), Buffer.alloc(1000));
  fs.writeFileSync(path.join(d, `${name}.json`), JSON.stringify({ name, file: `${name}.gguf`, quant: 'Q4_K_M', sizeBytes: 1000 }));
  sizes[name] = bytes;
}
let sizes;
const fakes = (models, { onAsk = () => {}, scoring = true } = {}) => ({
  sandbox: { available: async () => ({ ok: true }) },
  runCheck: async ({ model }) => ({ status: 'passed', passed: models[model].coding, total: 3 }),
  askImpl: async ({ model, body }) => {
    const item = SUBSET.items.find((i) => i.request.messages === body.messages);
    if (!item) return { text: 'Hello.', ttftMs: 100, outputTokens: 4, decodeMs: 100 };
    asked.push(`${model}:${item.id}`); onAsk(model, item);
    if (!models[model]) throw new Error('inference failed');
    return { text: Number(item.id.split('-')[1]) < models[model][item.eval] ? `right ${item.id}` : 'wrong', ttftMs: 100, outputTokens: 6, decodeMs: 1000 };
  },
  scorer: scoring ? { available: async () => ({ ok: true }), score: async (a) => Object.fromEntries(Object.entries(a).map(([id, t]) => [id, t === `right ${id}`])) }
    : { available: async () => ({ ok: false, reason: 'No scorer.' }) },
});
const run = (o = {}) => {
  return runBenchmark({ configDir: dir, llama, detect: async () => at(free), download: false, rss: async () => 1000, memoryPollMs: 1, memoryWaitMs: 50, ...o });
};
const saved = () => JSON.parse(fs.readFileSync(path.join(dir, 'benchmark.json'), 'utf8'));
const statuses = (out) => Object.fromEntries(out.results.map((r) => [r.model, r.status]));

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-mem-'));
  llama = new LlamaCppRuntime({ dir, binary: () => FAKE_BIN, spawnImpl: spawnFake, startTimeoutMs: 8000 });
  free = AMPLE; asked = []; sizes = {};
  const real = llama.installedModels.bind(llama);
  llama.installedModels = async () => (await real()).map((m) => ({ ...m, sizeBytes: sizes[m.name] ?? m.sizeBytes }));
});
afterEach(async () => { await llama.stop(); fs.rmSync(dir, { recursive: true, force: true }); });

describe('memory that drops during a run', () => {
  it('uses the budgets the scenarios describe', () => {
    expect(memoryBudget(at(AMPLE)).bytes / GIB).toBeCloseTo(2.4, 1);
    expect(memoryBudget(at(SHORT)).bytes / GIB).toBeCloseTo(1.3, 1);
  });

  it('defers the model that no longer fits, and resumes it when memory returns', async () => {
    install('a'); install('b', BIG);
    const said = [];
    // Memory drops while the first model is tested and returns once the benchmark is waiting for it.
    const out = await run({ ...fakes({ a: good, b: good }, { onAsk: (m) => { if (m === 'a' && free === AMPLE && !said.some((l) => l.includes('Waiting'))) free = SHORT; } }), memoryWaitMs: 5000, say: (l) => { said.push(l); if (l.includes('Waiting')) free = AMPLE; } });
    expect(said.join('\n')).toMatch(/Waiting up to .* for memory/);
    expect(statuses(out)).toEqual({ a: 'complete', b: 'complete' });
  }, 60000);

  it('exits safely after the bounded wait, ranks what completed and names the apps using memory', async () => {
    install('a'); install('b', BIG); install('c');
    const said = []; const closed = [];
    const out = await run({ ...fakes({ a: good, b: good, c: good }, { onAsk: () => { free = SHORT; } }), yes: true, say: (l) => said.push(l), listApps: async () => [{ name: 'node', bytes: GIB, close: () => closed.push('node') }] });
    expect(statuses(out)).toEqual({ a: 'complete', b: 'skipped', c: 'complete' });
    expect(rankResults(out.results).map((r) => r.model).sort()).toEqual(['a', 'c']);
    expect(asked.some((x) => x.startsWith('b:'))).toBe(false);   // --yes approves downloads, never a model that does not fit
    expect(said.join('\n')).toMatch(/1 model did not run.*node \(1\.0 GB\).*Badgr closed none/s);
    expect(closed).toEqual([]);
    expect(report(out)).toMatch(/2 fully tested, 0 screened only, 1 skipped, 0 failed/);
  }, 60000);

  it('treats critical memory pressure as a shortage even when the numbers look enough', async () => {
    install('small');
    const out = await run({ ...fakes({ small: good }), pressure: async () => ({ level: 'critical' }) });
    expect(statuses(out)).toEqual({ small: 'skipped' });
    expect(out.results[0].reason).toMatch(/critical memory pressure/);
    expect(asked).toEqual([]);
  }, 60000);

  it('keeps a screened model as screened when its full evaluation cannot run, and gives its place to the next', async () => {
    install('a'); install('b'); install('c', BIG); install('d');
    const best = { gsm8k: 9, mmlu: 9, ifeval: 9, coding: 3 };
    // Memory drops after every model has been screened.
    const out = await run({ ...fakes({ a: good, b: good, c: best, d: good }, { onAsk: (m) => { if (m === 'd') free = SHORT; } }), max: 4 });
    const c = out.results.find((r) => r.model === 'c');
    expect(c.status).toBe('screened');
    expect(c.reason).toMatch(/full evaluation did not run.*Not enough free memory/);
    expect(rankResults(out.results)).toHaveLength(finalists(4));
  }, 60000);
});
const finalists = (n) => (n <= 3 ? 2 : 3);

describe('loading and unloading', () => {
  it('memory that drops between the check and the load is refused at load, then retried', async () => {
    install('a', BIG);
    // Readings: the start, two checks that see enough, then one short one when the server is about to start.
    let reads = 0; const refused = [];
    const load = llama.load.bind(llama);
    llama.load = (name) => load(name).catch((e) => { refused.push(e.code); throw e; });
    const out = await run({ ...fakes({ a: good }), detect: async () => at((reads += 1) === 5 ? SHORT : AMPLE) });
    expect(refused).toEqual(['too_large']);
    expect(statuses(out)).toEqual({ a: 'complete' });
  }, 60000);

  it('says when memory does not come back after an unload, and carries on', async () => {
    install('a'); install('b');
    const said = [];
    const out = await run({ ...fakes({ a: good, b: good }, { onAsk: () => { free = SHORT; } }), unloadWaitMs: 300, say: (l) => said.push(l) });
    expect(said.join('\n')).toMatch(/Memory has not fully recovered after a;/);
    expect(statuses(out)).toEqual({ a: 'complete', b: 'complete' });
  }, 60000);

  it('looks for a smaller model when nothing fits any more, and only downloads it once approved', async () => {
    install('a', BIG);
    const hub = fakeHub([entry('acme/tiny-1B-GGUF', 1)]);
    const questions = [];
    const out = await run({ ...fakes({ a: good }), download: true, fetchImpl: hub, memoryWaitMs: 5, max: 1,
      // Enough when the run is planned, short from the first check on.
      detect: (() => { let reads = 0; return async () => at((reads += 1) === 1 ? AMPLE : SHORT); })(),
      confirm: async (q) => { questions.push(q); return false; } });
    expect(questions.join('\n')).toMatch(/smaller model/);
    expect(statuses(out).a).toBe('skipped');
    expect(out.results.every((r) => r.status === 'skipped')).toBe(true);
    expect(llama.child).toBeNull();
  }, 60000);
});

describe('earlier results', () => {
  it('a finished model is read from its saved answers, without loading it, while memory is short', async () => {
    install('big', BIG);
    await run(fakes({ big: good }));
    free = SHORT; asked = [];
    const out = await run(fakes({ big: good }));
    expect(statuses(out)).toEqual({ big: 'complete' });
    expect(asked).toEqual([]);
    expect(llama.child).toBeNull();
  }, 60000);

  it('a run that completes fewer models keeps the other earlier rankings', async () => {
    install('small'); install('big', BIG);
    await run(fakes({ small: good, big: good }));
    free = SHORT;
    const out = await run({ ...fakes({ small: good, big: good }), fresh: true });
    expect(statuses(out)).toEqual({ small: 'complete', big: 'skipped' });
    expect(saved().results.map((r) => [r.model, r.status, Boolean(r.earlier)]).sort()).toEqual([['big', 'complete', true], ['small', 'complete', false]]);
    expect(out.files.kept).toBe(1);
  }, 60000);

  it('screening that succeeds with a failed full evaluation keeps the earlier file', async () => {
    install('a');
    await run(fakes({ a: good }));
    const before = saved();
    const out = await run({ ...fakes({ a: good }, { onAsk: (m, i) => { if (i.id === 'gsm8k-3') throw new Error('boom'); } }), fresh: true });
    expect(statuses(out)).toEqual({ a: 'screened' });
    expect(saved()).toEqual(before);
  }, 60000);

  it('all models failing keeps the earlier file', async () => {
    install('a');
    await run(fakes({ a: good }));
    const before = saved();
    const out = await run({ ...fakes({}), fresh: true });
    expect(statuses(out)).toEqual({ a: 'failed' });
    expect(saved()).toEqual(before);
  }, 60000);

  it('a coding-only run does not replace a ranking with measured accuracy', async () => {
    install('a');
    await run(fakes({ a: good }));
    const before = saved();
    const out = await run({ ...fakes({ a: good }, { scoring: false }), fresh: true });
    expect(out.files.keptPrevious).toBe(true);
    expect(saved()).toEqual(before);
  }, 60000);
});
