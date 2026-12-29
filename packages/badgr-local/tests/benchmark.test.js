/**
 * `badgr benchmark`: the real loop and the real LlamaCppRuntime with a fake llama-server process and a fake Hugging Face.
 * No model, network or paid service is used; real-model evidence is recorded separately in the PR.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runBenchmark, rankResults, recommendations, taskScore, report, listConfigurations, freePreviousModels, correctPerMinute, describe as describeRow, benchPlan, modelMinutes, targetMinutes, finalistsFor, estimateMinutes, BENCH_CONTEXT } from '../src/benchmark.js';
import { fakeHub, entry } from './helpers/fake-hub.js';
import { SUBSET, EVALS, itemsOf, createScorer } from '../src/eval/evals.js';
import { createPyodideRuntime } from '../src/builtin/local/pyodideRuntime.js';
import { parseArgs, parseChoice, chooser, confirmer } from '../src/benchmarkCli.js';
import { LlamaCppRuntime } from '../src/llamacpp.js';
import { fileURLToPath } from 'node:url';
import { spawnFake } from './helpers/platform.js';

const FAKE_BIN = fileURLToPath(new URL('./helpers/fake-llama-server.mjs', import.meta.url));
const machine = { platform: 'linux', arch: 'x64', cpu: { model: 'cpu', cores: 16 }, memory: { totalBytes: 32e9, freeBytes: 20e9, availableBytes: 20e9 }, gpus: [], accelerator: 'none' };
const noPython = { available: async () => ({ ok: false, reason: 'No sandbox here.' }) };
const havePython = { available: async () => ({ ok: true }) };
// Per model: how many of each dataset's first items are right, coding checks passed, and tokens per second.
const fakes = (models, { asked = [], onAsk = () => {} } = {}) => ({
  sandbox: havePython,
  runCheck: async ({ model }) => {
    if (!models[model]) throw new Error('inference failed');
    return { status: 'passed', passed: models[model].coding, total: 3 };
  },
  askImpl: async ({ model, body }) => {
    const item = SUBSET.items.find((i) => i.request.messages === body.messages);
    if (!item) return { text: 'Hello.', ttftMs: 100, outputTokens: 4, decodeMs: 100 };
    asked.push(`${model}:${item.id}`); onAsk(model, item);
    if (!models[model]) throw new Error('inference failed');
    expect(body).toMatchObject({ cache_prompt: false, temperature: 0, seed: 1234 });
    const n = Number(item.id.split('-')[1]);
    return { text: n < models[model][item.eval] ? `right ${item.id}` : 'wrong', ttftMs: 100, outputTokens: models[model].tps + 1, decodeMs: 1000 };
  },
  scorer: { available: async () => ({ ok: true }), score: async (answers) => Object.fromEntries(Object.entries(answers).map(([id, t]) => [id, t === `right ${id}`])) },
});
let dir, llama;
function install(name, bytes = 1000) {
  const d = path.join(dir, 'models', 'm'); fs.mkdirSync(d, { recursive: true });
  const file = `${name}.gguf`;
  fs.writeFileSync(path.join(d, file), Buffer.alloc(bytes));
  fs.writeFileSync(path.join(d, `${name}.json`), JSON.stringify({ name, file, quant: 'Q4_K_M', sizeBytes: bytes }));
}
const run = (o = {}) => runBenchmark({ configDir: dir, llama, detect: async () => machine, sandbox: noPython, download: false, rss: async () => 123456, ...o });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-bench-'));
  llama = new LlamaCppRuntime({ dir, binary: () => FAKE_BIN, spawnImpl: spawnFake, startTimeoutMs: 8000 });
});
afterEach(async () => { await llama.stop(); fs.rmSync(dir, { recursive: true, force: true }); });

describe('success', () => {
  it('screens all, fully tests the best two, ranks only completed ones, recommends per task and writes the card', async () => {
    install('coder'); install('thinker'); install('weak');
    const asked = [];
    const out = await run(fakes({ coder: { gsm8k: 3, mmlu: 6, ifeval: 6, coding: 3, tps: 5 }, thinker: { gsm8k: 10, mmlu: 9, ifeval: 9, coding: 1, tps: 9 }, weak: { gsm8k: 0, mmlu: 0, ifeval: 0, coding: 0, tps: 99 } }, { asked }));
    expect(Object.fromEntries(out.results.map((r) => [r.model, r.status]))).toEqual({ coder: 'complete', thinker: 'complete', weak: 'screened' });
    expect(asked.filter((x) => x.startsWith('weak:'))).toHaveLength(9);    // eliminated after screening
    expect(asked.filter((x) => x.startsWith('coder:'))).toHaveLength(30);  // screening answers are reused, not repeated
    expect(rankResults(out.results).map((r) => r.model)).toEqual(['thinker', 'coder']);
    expect(out.recommendations.coding).toMatchObject({ correct: 3, of: 3 });
    expect(out.recommendations.coding.row.model).toBe('coder');
    expect(out.recommendations.reasoning).toMatchObject({ correct: 10, of: 10, close: false });
    expect(out.recommendations.general).toMatchObject({ correct: 18, of: 20 });
    expect(out.results.find((r) => r.model === 'thinker')).toMatchObject({ tokensPerSecond: 9, firstResponseMs: 100, peakRamBytes: 123456, peakVramBytes: null, contextTokens: BENCH_CONTEXT, suggestedContext: 16384 });
    expect(llama.child).toBeNull();
    const card = fs.readFileSync(out.files.card, 'utf8');
    for (const t of ['LOCAL LLM SHOWDOWN', '🏆 CODING', '🏆 REASONING', '🏆 GENERAL', '🏆 FASTEST', '10/10', '18/20', 'Peak memory', 'context 4096 (16384 also loads)', 'QUICK-1', '3 models tested · 2 fully', 'SCREENED ONLY', '>weak<', 'CAN YOUR SETUP BEAT MINE?', 'npm install -g badgr-cli &amp;&amp; badgr bench', 'Earn with Badgr', 'aibadgr.com/earn']) expect(card).toContain(t);
    expect(fs.readFileSync(out.files.page, 'utf8')).toContain('Save as PNG');
    expect(report(out)).toMatch(/Not ranked \(incomplete\):[\s\S]*weak[\s\S]*Coding \(basic check\): coder[\s\S]*benchmark subsets with official scoring methods/);
  }, 60000);
  it('without the isolated Python runtime, accuracy is not measured and nothing is scored or invented', async () => {
    install('real');
    const out = await run({ scorer: { available: async () => ({ ok: false, needsDownload: true, sizeBytes: 14e6, reason: 'Needs a download.' }) } });
    expect(out.accuracy).toBe(false);
    expect(out.results[0]).toMatchObject({ status: 'skipped' });
    expect(out.recommendations).toEqual({});
    expect(out.files.card).toBeUndefined();
    expect(taskScore({ evals: { gsm8k: { n: 3, of: 10, correct: 3 } } }, 'reasoning')).toBeNull();
  }, 30000);
});

describe('share card hardware and memory', () => {
  const apple = { ...machine, platform: 'darwin', arch: 'arm64', cpu: { model: 'Apple M2', cores: 8 }, memory: { totalBytes: 8 * 1024 ** 3, freeBytes: 6e9, availableBytes: 6e9 }, accelerator: 'apple-silicon' };
  const models = { m: { gsm8k: 5, mmlu: 5, ifeval: 5, coding: 2, tps: 5 } };
  const ollama = (vramShare) => {
    let loaded = null;
    return { installedModels: async () => [{ name: 'm', sizeBytes: 4e8, digest: 'd' }], loadedModels: async () => (loaded ? [{ name: loaded, sizeBytes: 2 * 1024 ** 3, sizeVramBytes: vramShare * 1024 ** 3 }] : []), load: async (n) => { loaded = n; }, unload: async () => { loaded = null; } };
  };
  it('Apple silicon is not "No GPU", and a model wholly in unified memory is not 0.0 GB', async () => {
    const out = await run({ ...fakes(models), llama: null, ollama: ollama(2), detect: async () => apple });
    expect(out.results[0].peakRamBytes).toBe(2 * 1024 ** 3);
    const card = fs.readFileSync(out.files.card, 'utf8');
    for (const t of ['Apple M2 GPU', 'Shared with RAM', '2.0 GB unified']) expect(card).toContain(t);
    expect(card).not.toMatch(/No GPU|0\.0 GB/);
  }, 30000);
  it('unknown readings say Unavailable, never zero', async () => {
    const out = await run({ ...fakes(models), llama: null, ollama: ollama(2) });
    expect(out.results[0].peakRamBytes).toBeNull();
    const card = fs.readFileSync(out.files.card, 'utf8');
    expect(card).toContain('Peak memory Unavailable');
    expect(card).toMatch(/>GPU<\/text>\s*<text[^>]*>Unavailable</);
    expect(card).not.toContain('0.0 GB');
  }, 30000);
});

describe('failure', () => {
  const models = { good: { gsm8k: 5, mmlu: 5, ifeval: 5, coding: 2, tps: 5 } };
  const scorer = { available: async () => ({ ok: true }), score: async () => { throw new Error('The answers could not be scored: boom'); } };
  it('a failed inference and a model too big for memory are reported, and the others still run', async () => {
    install('good'); install('broken');
    const out = await run(fakes(models));
    expect(Object.fromEntries(out.results.map((r) => [r.model, r.status]))).toEqual({ good: 'complete', broken: 'failed' });
    expect(out.results.find((r) => r.model === 'broken').reason).toBe('inference failed');
    expect(benchPlan(machine, 40e9).fit).toBe('too_large');
    const tight = await run({ ...fakes(models), detect: async () => ({ ...machine, memory: { totalBytes: 2e9, availableBytes: 1e8 } }) });
    expect(tight.results.every((r) => r.status === 'skipped' && /Not enough free memory/.test(r.reason))).toBe(true);
    expect(tight.recommendations).toEqual({});
  }, 60000);
  it('a scoring failure is a failure, never a zero or a pass', async () => {
    install('good');
    const out = await run({ ...fakes(models), scorer });
    expect(out.results[0]).toMatchObject({ status: 'failed', reason: 'The answers could not be scored: boom' });
    expect(out.recommendations).toEqual({});
  }, 30000);
  it('asks before downloading; declined or unanswerable means skipped, never downloaded', async () => {
    const hub = fakeHub([entry('acme/tiny-1B-GGUF', 1)]);
    const fetchImpl = async (u) => { if (!String(u).includes('/api/models')) throw new Error('a download was attempted'); return hub(u); };
    for (const confirm of [null, async () => false]) {
      const out = await run({ ...fakes({}), download: true, fetchImpl, confirm });
      expect(out.results).toEqual([expect.objectContaining({ status: 'skipped', reason: 'Download not approved.' })]);
    }
  });
  it('a failed download is recorded and nothing is fabricated', async () => {
    const fetchImpl = fakeHub([entry('acme/tiny-1B-GGUF', 1)]);
    llama.fetch = fetchImpl;
    const out = await run({ ...fakes({}), download: true, yes: true, fetchImpl });
    expect(out.results[0]).toMatchObject({ status: 'failed' });
    expect(out.results[0].tokensPerSecond).toBeUndefined();
    expect(out.results[0].reason).toMatch(/Download failed/);
  });
});

describe('recovery', () => {
  it('cancelling keeps finished results, stops the server, restores the previous model and resumes from saved answers', async () => {
    install('a'); install('b');
    const abort = new AbortController();
    const calls = []; const asked = [];
    const localFetch = async (u, init = {}) => {
      calls.push(`${init.method ?? 'GET'} ${new URL(u).pathname}`);
      return u.endsWith('/api/overview') ? Response.json({ ollama: { runtime: 'llama.cpp', loaded: [{ name: 'mine' }] } }) : Response.json({ ok: true });
    };
    const models = { a: { gsm8k: 9, mmlu: 9, ifeval: 9, coding: 3, tps: 5 }, b: { gsm8k: 2, mmlu: 2, ifeval: 2, coding: 2, tps: 5 } };
    // Stop while the second finalist is being fully evaluated.
    const stopping = fakes(models, { asked, onAsk: (m, i) => { if (m === 'b' && i.id === 'gsm8k-5') abort.abort(); } });
    const out = await run({ ...stopping, signal: abort.signal, gatewayBase: 'http://127.0.0.1:9', localFetch });
    expect(out.cancelled).toBe(true);
    expect(out.results.map((r) => [r.model, r.status])).toEqual([['a', 'complete'], ['b', 'cancelled']]);
    expect(out.recommendations.reasoning.row.model).toBe('a');
    expect(JSON.parse(fs.readFileSync(out.files.results, 'utf8')).results[0].status).toBe('complete');
    expect(llama.child).toBeNull();
    expect(calls).toEqual(['GET /api/overview', 'POST /api/models/mine/unload', 'POST /api/models/mine/load']);

    const again = [];
    const done = await run(fakes(models, { asked: again }));
    expect(done.results.map((r) => r.status)).toEqual(['complete', 'complete']);
    expect(again.some((x) => x.startsWith('a:'))).toBe(false);            // already measured
    expect(again).not.toContain('b:gsm8k-0'); expect(again).toContain('b:gsm8k-5');
    const fresh = [];
    await run({ ...fakes(models, { asked: fresh }), fresh: true });
    expect(fresh).toContain('a:gsm8k-0');
  }, 60000);
  it('unloads and reloads models Ollama was holding', async () => {
    const log = []; let held = true;
    const ollama = { loadedModels: async () => (held ? [{ name: 'held' }] : []), unload: async (n) => { held = false; log.push(`unload ${n}`); }, load: async (n) => log.push(`load ${n}`) };
    const restore = await freePreviousModels({ ollama, say: () => {} });
    await restore();
    expect(log).toEqual(['unload held', 'load held']);
  });
});

describe('a model that cannot be unloaded', () => {
  const models = { a: { gsm8k: 5, mmlu: 5, ifeval: 5, coding: 2, tps: 5 }, b: { gsm8k: 5, mmlu: 5, ifeval: 5, coding: 2, tps: 5 } };
  it('held by Badgr Local or Ollama beforehand: nothing is loaded, and what was paused is restored', async () => {
    install('a');
    const calls = [];
    const localFetch = async (u, init = {}) => {
      calls.push(`${init.method ?? 'GET'} ${new URL(u).pathname}`);
      return u.endsWith('/api/overview') ? Response.json({ ollama: { runtime: 'llama.cpp', loaded: [{ name: 'one' }, { name: 'two' }] } }) : new Response('{}', { status: u.endsWith('/two/unload') ? 500 : 200 });
    };
    const asked = [];
    const out = await run({ ...fakes(models, { asked }), gatewayBase: 'http://127.0.0.1:9', localFetch });
    expect(out.halted).toMatch(/Could not unload two/);
    expect(asked).toEqual([]);
    expect(out.results[0].status).toBe('skipped');
    expect(calls).toContain('POST /api/models/one/load');
    const stuck = { loadedModels: async () => [{ name: 'held' }], unload: async () => {}, load: async () => {} };
    await expect(freePreviousModels({ ollama: stuck, say: () => {}, unloadWaitMs: 300 })).rejects.toMatchObject({ code: 'unload_failed' });
  });
  it('loaded by the benchmark itself: the run stops before the next model', async () => {
    let loaded = null;
    const ollama = {
      installedModels: async () => [{ name: 'a', sizeBytes: 4e8, digest: 'd1' }, { name: 'b', sizeBytes: 4e8, digest: 'd2' }],
      loadedModels: async () => (loaded ? [{ name: loaded }] : []), load: async (n) => { loaded = n; }, unload: async () => { throw new Error('refused'); },
    };
    const asked = [];
    const out = await run({ ...fakes(models, { asked }), llama: null, ollama, unloadWaitMs: 300 });
    expect(out.halted).toMatch(/a could not be unloaded/);
    expect(asked.some((x) => x.startsWith('b:'))).toBe(false);
    expect(report(out)).toContain('could not be unloaded');
  }, 30000);
});

describe('correct answers per minute', () => {
  it('counts right answers over the time every scored answer took', async () => {
    install('thinker');
    const out = await run({ ...fakes({ thinker: { gsm8k: 10, mmlu: 9, ifeval: 9, coding: 1, tps: 9 } }), runtimeVersion: async () => 'b1234' });
    // 28 right out of 30 answers of 1.1 s each
    expect(out.results[0]).toMatchObject({ status: 'complete', correctPerMinute: 50.9, runtimeVersion: 'b1234', modelDigest: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(describeRow(out.results[0])).toContain('50.9 correct answers/min');
    expect(JSON.parse(fs.readFileSync(out.files.results, 'utf8')).results[0]).toMatchObject({ correctPerMinute: 50.9, runtimeVersion: 'b1234' });
  }, 30000);
  it('uses the whole request time, and is unknown when any answer has none', () => {
    const scores = { a: true, b: false };
    expect(correctPerMinute({ scores, answers: { a: { totalMs: 20000, ttftMs: 1, decodeMs: 1 }, b: { totalMs: 10000 } } })).toBe(2);
    expect(correctPerMinute({ scores, answers: { a: { totalMs: 20000 }, b: { ttftMs: null, decodeMs: 0 } } })).toBeNull();
    expect(correctPerMinute({ scores: {}, answers: {} })).toBeNull();
    expect(describeRow({ status: 'screened', correctPerMinute: 9, evals: {} })).not.toContain('correct answers/min');
  });
});

describe('cache identity', () => {
  const models = { m: { gsm8k: 5, mmlu: 5, ifeval: 5, coding: 2, tps: 5 } };
  const again = async (o = {}) => { const asked = []; await run({ ...fakes(models, { asked }), ...o }); return asked.length; };
  it('a replaced model file of the same name and size is measured again', async () => {
    install('m');
    expect(await again()).toBe(30);
    expect(await again()).toBe(0);
    const file = path.join(dir, 'models', 'm', 'm.gguf');
    const before = fs.statSync(file);
    fs.writeFileSync(file, Buffer.alloc(1000, 7));
    fs.utimesSync(file, before.atime, before.mtime);
    expect(await again()).toBe(30);
  }, 30000);
  it('an Ollama model is identified by its digest', async () => {
    let digest = 'one';
    const ollama = { installedModels: async () => [{ name: 'm', sizeBytes: 4e8, digest }], loadedModels: async () => [], load: async () => {}, unload: async () => {} };
    expect(await again({ llama: null, ollama })).toBe(30);
    expect(await again({ llama: null, ollama })).toBe(0);
    digest = 'two';
    expect(await again({ llama: null, ollama })).toBe(30);
  }, 30000);
});

describe('suggested downloads', () => {
  const GB = 1024 ** 3;
  it('estimates time on every kind of hardware, and only for a known size', () => {
    expect(modelMinutes(machine, 4 * GB)).toBeGreaterThan(modelMinutes({ ...machine, accelerator: 'apple-silicon' }, 4 * GB));
    expect(modelMinutes(machine, null)).toBeNull();
    expect([3, 10, 20].map(targetMinutes)).toEqual([10, 25, 45]);
  });
  it('an empty installation is offered discovered models, each saying why', async () => {
    const list = await listConfigurations({ llama, machine, fetchImpl: fakeHub([entry('acme/small-1B-GGUF', 1), entry('acme/x-coder-1B-GGUF', 1), entry('acme/big-30B-GGUF', 30)]) });
    expect(list.map((c) => [c.category, c.installed])).toEqual([['general', false], ['coding', false]]);
    expect(list.every((c) => /not measured yet/.test(c.why))).toBe(true);
  });
  it('with the listing unreachable, installed models are still tested', async () => {
    install('mine');
    const said = [];
    const list = await listConfigurations({ llama, machine, fetchImpl: async () => { throw new Error('down'); }, say: (l) => said.push(l) });
    expect(list.map((c) => c.model)).toEqual(['mine']);
    expect(said.join()).toMatch(/could not be reached/);
  });
});

describe('thinking models', () => {
  const models = { m: { gsm8k: 5, mmlu: 5, ifeval: 5, coding: 2, tps: 5 } };
  it('are asked with thinking switched off, the coding check included', async () => {
    install('m');
    const base = fakes(models);
    const sent = [];
    await run({ ...base, askImpl: async (o) => { sent.push(o.body.chat_template_kwargs); return base.askImpl(o); }, runCheck: async (o) => { sent.push(o.extra.chat_template_kwargs); return base.runCheck(o); } });
    expect(sent.length).toBeGreaterThan(30);
    expect(sent.every((k) => k?.enable_thinking === false)).toBe(true);
  }, 30000);
  it('one that never answers is a failure, not a score of zero', async () => {
    install('m');
    const out = await run({ ...fakes(models), askImpl: async () => ({ text: '', ttftMs: null, outputTokens: null, decodeMs: null }) });
    expect(out.results[0]).toMatchObject({ status: 'failed', reason: expect.stringMatching(/gave no answer/) });
    expect(out.recommendations).toEqual({});
  }, 30000);
});

describe('comparison size', () => {
  const GB = 1024 ** 3;
  const many = Array.from({ length: 12 }, (_, i) => entry(`lab${i}/m${String.fromCharCode(97 + i)}-1B-GGUF`, 1));
  it('screens 3 by default, as many as asked otherwise, and fully tests 2, 3 or 5', async () => {
    expect((await listConfigurations({ llama, machine, fetchImpl: fakeHub(many) })).length).toBe(3);
    expect((await listConfigurations({ llama, machine, fetchImpl: fakeHub(many), max: 10 })).length).toBe(10);
    expect([1, 3, 4, 10, 11, 20, 30].map(finalistsFor)).toEqual([2, 2, 3, 3, 5, 5, 5]);
  });
  it('installed models fill the run first, and the rest are mentioned', async () => {
    for (const n of ['a', 'b', 'c', 'd']) install(n);
    const said = [];
    const list = await listConfigurations({ llama, machine, fetchImpl: async () => { throw new Error('not needed'); }, say: (l) => said.push(l) });
    expect(list.map((c) => c.installed)).toEqual([true, true, true]);
    expect(said.join()).toMatch(/1 more installed model is not in this run.*--max 4/);
  });
  it('--select gives a chosen list', async () => {
    const answers = (...a) => async () => a.shift() ?? null;
    const configs = [{ model: 'a', installed: true }, { model: 'b', installed: false, sizeBytes: GB }, { model: 'c', installed: true }];
    expect((await chooser(answers('9', '3, 1'), () => {})(configs)).map((c) => c.model)).toEqual(['c', 'a']);
    expect(await chooser(async () => null, () => {})(configs)).toEqual([]);
    expect(parseChoice('2 2', 3)).toEqual([1]);
    expect(parseChoice('0', 3)).toBeNull();
  });
  it('Enter continues the plan; no answer is always a no', async () => {
    const ask = (a) => confirmer(async () => a);
    expect(await ask('')('Continue?', { defaultYes: true })).toBe(true);
    expect(await ask('n')('Continue?', { defaultYes: true })).toBe(false);
    expect(await ask(null)('Continue?', { defaultYes: true })).toBe(false);
    expect(await ask('')('Download the runtime?')).toBe(false);
  });
  it('shows the benchmark plan before asking; declining downloads nothing', async () => {
    install('mine');
    const said = [];
    const out = await run({ ...fakes({}), download: true, fetchImpl: fakeHub(many), say: (l) => said.push(l), confirm: async (q) => { said.push(q); return false; } });
    expect(said.join('\n')).toMatch(/Benchmark plan\n {2}Models to test +3\n {2}Fully tested +the best 2.*\n {2}Already installed +1\n {2}New downloads +2\n {2}Total download .*\n {2}Disk needed .*\n {2}Estimated duration +\d+ min[\s\S]*Continue\?/);
    expect(out.results.filter((r) => r.reason === 'Download not approved.')).toHaveLength(2);
    expect(report(out)).toContain('badgr bench --max 5');
    expect(estimateMinutes(machine, [{ sizeBytes: null }])).toBeNull();
    expect(fs.readdirSync(path.join(dir, 'models', 'm'))).toHaveLength(2);
  });
  it('only takes downloads that fit on the disk together, and never asks for a choice that does not', async () => {
    const tight = { ...machine, disk: { freeBytes: 2 * GB + 1.5 * 0.57 * GB } };
    const said = [];
    expect(await listConfigurations({ llama, machine: tight, fetchImpl: fakeHub(many), say: (l) => said.push(l) })).toHaveLength(1);
    expect(said.join()).toMatch(/2 models were left out: not enough disk space/);
    let asked = 0;
    const out = await run({ ...fakes({}), detect: async () => tight, download: true, fetchImpl: fakeHub(many), say: (l) => said.push(l), choose: async (c) => c.slice(0, 3), confirm: async () => { asked += 1; return true; } });
    expect(said.join('\n')).toMatch(/Not enough disk space, so nothing will be downloaded/);
    expect(asked).toBe(0);
    expect(out.results.every((r) => r.status === 'skipped')).toBe(true);
  });
});

describe('configurations', () => {
  it('lists installed models first and leaves out hosted and embedding Ollama models', async () => {
    install('mine');
    const ollama = { installedModels: async () => [{ name: 'qwen:7b-q4_K_M', sizeBytes: 4e9 }, { name: 'big:120b-cloud', sizeBytes: 400 }, { name: 'nomic-embed-text:latest', sizeBytes: 3e8 }] };
    const list = await listConfigurations({ llama, ollama, machine, download: false });
    expect(list.map((c) => [c.runtime, c.model, c.quantization])).toEqual([['llama.cpp', 'mine', 'Q4_K_M'], ['Ollama', 'qwen:7b-q4_K_M', 'Q4_K_M']]);
  });
  it('rejects bad arguments', () => {
    expect(parseArgs(['--max', '0']).error).toBeTruthy();
    expect(parseArgs(['--what']).error).toBeTruthy();
    expect(parseArgs(['--yes', '--max', '2'])).toMatchObject({ yes: true, max: 2, download: true });
    expect(parseArgs([])).toMatchObject({ max: null, select: false });
    expect(parseArgs(['--max', '30']).max).toBe(30);
    expect(parseArgs(['--max', '31']).error).toBeTruthy();
    expect(parseArgs(['--select', '--max', '3']).error).toBeTruthy();
    expect(recommendations([])).toEqual({});
  });
});

// The real official scorers in the real WebAssembly Python. `expected` came from LM Evaluation Harness 0.4.13 itself.
describe('scoring parity with the official harness', () => {
  it('has the fixed, versioned subsets', () => {
    expect(SUBSET.version).toBe('quick-1');
    expect(EVALS.map((e) => itemsOf(e).length)).toEqual([10, 10, 10]);
    for (const d of Object.values(SUBSET.datasets)) expect(d.revision).toMatch(/^[0-9a-f]{40}$/);
  });
  it('scores the recorded answers exactly as the harness did', async () => {
    const cache = process.env.BADGR_PYODIDE_DIR;
    const rtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-eval-rt-'));
    const runtime = cache ? { verified: async () => cache, install: async () => cache } : createPyodideRuntime({ dir: rtDir });
    try {
      await runtime.install();
      const cases = JSON.parse(fs.readFileSync(new URL('./fixtures/eval-parity.json', import.meta.url), 'utf8'));
      const scorer = createScorer({ runtime });
      const seen = new Map();   // a fixture id can appear twice (a right and a wrong answer), so score in passes
      for (const c of cases) { const n = seen.get(c.id) ?? 0; seen.set(c.id, n + 1); c.pass = n; }
      for (let p = 0; p <= Math.max(...cases.map((c) => c.pass)); p += 1) {
        const batch = cases.filter((c) => c.pass === p);
        const got = await scorer.score(Object.fromEntries(batch.map((c) => [c.id, c.text])));
        expect(got).toEqual(Object.fromEntries(batch.map((c) => [c.id, c.expected])));
      }
    } finally { fs.rmSync(rtDir, { recursive: true, force: true }); }
  }, 180000);
});

describe('comparing another quantisation', () => {
  const name = 'hf.co/acme/m-GGUF:Q4_K_M';
  it('is offered in an ordinary run of one model, and nothing is downloaded when refused', async () => {
    const d = path.join(dir, 'models', 'm'); fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'q4.gguf'), Buffer.alloc(1000));
    fs.writeFileSync(path.join(d, 'q4.json'), JSON.stringify({ name, file: 'q4.gguf', quant: 'Q4_K_M', sizeBytes: 1000 }));
    const asked = [];
    const hub = fakeHub([{ ...entry('acme/m-GGUF', 1), files: [['m-Q4_K_M.gguf', 1000], ['m-Q8_0.gguf', 2000]] }]);
    const out = await run({ ...fakes({ [name]: { gsm8k: 9, mmlu: 9, ifeval: 9, coding: 3, tps: 5 } }), max: 1, download: true, fetchImpl: hub, confirm: async (q) => { asked.push(q); return false; } });
    expect(asked.some((q) => /Also compare hf\.co\/acme\/m-GGUF:Q8_0/.test(q))).toBe(true);
    expect(out.results.map((r) => r.model)).toEqual([name]);
  }, 30000);
});
