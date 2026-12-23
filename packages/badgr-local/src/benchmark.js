/**
 * `badgr benchmark` (quick): every candidate that fits is screened on a few items, the best few get the full fixed subsets, and
 * only the winner is compared with another quantisation and a longer context. Accuracy uses established dataset subsets with
 * their official scorers (eval/); coding is the existing sandboxed basic check. Models run one at a time, talking to the local
 * runtimes directly (never the gateway's chat), so no hosted or paid fallback can be used and no tools are added to a prompt.
 * Every answer is cached, so a cancelled or repeated run does not redo work. Nothing downloads without approval.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { runTaskCheck, ask, hardwareOf, CHECK_VERSION, PASS_AT } from './taskCheck.js';
import { EVALS, EVAL_VERSION, itemsOf } from './eval/evals.js';
import { discoverModels, modelMinutes, minutesPerModel, hasGpu } from './discover.js';
import { runtimeSupports } from './llamaBinary.js';
import { listHfVariants } from './hfModels.js';
import { memoryBudget, fitFor, estimateLoadBytes, quantFromTag } from './modelVariants.js';
import { shareSvg, sharePage } from './shareImage.js';
import { gb, MIB } from './units.js';

/** Every llama.cpp configuration is evaluated at the same context, so results are comparable. Ollama manages its own. */
export const BENCH_CONTEXT = 4096;
export const LONGER_CONTEXTS = Object.freeze([16384, 8192]);
/** Thinking models otherwise spend the whole answer budget reasoning and answer nothing. llama.cpp can switch it off. */
const NO_THINKING = Object.freeze({ chat_template_kwargs: { enable_thinking: false } });
export const SCREEN_ITEMS = 3;   // per dataset
const LABEL = { gsm8k: 'reasoning (GSM8K)', mmlu: 'knowledge (MMLU)', ifeval: 'instructions (IFEval)', coding: 'coding (basic check)' };
export const TASK_NAMES = Object.freeze({ coding: 'Coding (basic check)', reasoning: 'Reasoning (GSM8K)', general: 'General (MMLU, IFEval)' });
export const DEFAULT_MAX = 3;
export const MAX_LIMIT = 30;
export const SIZES = Object.freeze([{ name: 'Quick', max: 3 }, { name: 'Standard', max: 10 }, { name: 'Deep', max: 20 }]);
/** How many of the screened models get the full evaluation. */
export const finalistsFor = (screened) => (screened <= 3 ? 2 : screened <= 10 ? 3 : 5);
/** How many downloads `--select` offers to choose from. */
const SELECT_OFFER = 15;
const OTHER_QUANTS = ['Q8_0', 'Q5_K_M', 'Q3_K_M', 'Q4_K_S'];
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export const isLoopback = (url) => { try { return LOCAL_HOSTS.has(new URL(url).hostname); } catch { return false; } };
/** Ollama's hosted ("cloud") models run elsewhere and can cost money; embedding models cannot chat. Neither is benchmarked. */
export const benchmarkable = (m) => !/[:-]cloud$/i.test(m.name) && !/embed/i.test(m.name) && !(m.sizeBytes != null && m.sizeBytes < 10 * MIB);

/** Resident memory of one process in bytes, or null where it cannot be read. */
export function processRss(pid, { platform = process.platform } = {}) {
  if (!pid) return Promise.resolve(null);
  if (platform === 'linux') {
    try { const kb = Number(/^VmRSS:\s+(\d+)\s*kB/m.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1]); return Promise.resolve(kb > 0 ? kb * 1024 : null); } catch { return Promise.resolve(null); }
  }
  if (platform === 'darwin') return new Promise((res) => execFile('ps', ['-o', 'rss=', '-p', String(pid)], { timeout: 4000 }, (e, out) => { const kb = Number(String(out).trim()); res(!e && kb > 0 ? kb * 1024 : null); }));
  return Promise.resolve(null);
}

/** Calls `read` repeatedly and keeps the largest value. */
export function peakSampler(read, everyMs = 200) {
  let peak = null; let busy = false;
  const take = async () => { if (busy) return; busy = true; try { const v = await read(); if (Number.isFinite(v) && (peak === null || v > peak)) peak = v; } catch { /* an unreadable sample is skipped */ } finally { busy = false; } };
  const timer = setInterval(take, everyMs);
  take();
  return { async stop() { clearInterval(timer); while (busy) await new Promise((r) => setTimeout(r, 10)); await take(); return peak; } };
}

/** One file of everything measured, keyed by hardware, model, runtime, context and evaluation versions. */
export class ResultCache {
  constructor(dir, { fresh = false } = {}) {
    this.file = path.join(dir, 'benchmark-cache.json');
    let data = null;
    try { data = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { /* none yet, or unreadable: measure again */ }
    this.data = data?.version === 1 && data.entries ? data : { version: 1, entries: {} };
    this.fresh = fresh; this.seen = new Set();
    this.data.files ??= {};
  }

  /** SHA-256 of a model file. Reused only while the file's size, times and inode are all unchanged. */
  async fileHash(file) {
    const s = fs.statSync(file);
    const stamp = [s.size, s.mtimeMs, s.ctimeMs, s.ino].join(':');
    if (this.data.files[file]?.stamp !== stamp) {
      const hash = crypto.createHash('sha256');
      for await (const chunk of fs.createReadStream(file, { highWaterMark: 4 * MIB })) hash.update(chunk);
      this.data.files[file] = { stamp, sha256: hash.digest('hex') };
    }
    return this.data.files[file].sha256;
  }

  entry(parts) {
    const key = crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);
    if (this.fresh && !this.seen.has(key)) delete this.data.entries[key];
    this.seen.add(key);
    return (this.data.entries[key] ??= { answers: {}, scores: {}, coding: null, peakRamBytes: null, peakVramBytes: null, context: null });
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}

/** The hardware facts a cached measurement depends on. */
export const hardwareKey = (h) => [h.platform, h.arch, h.cpu, h.gpu, h.gpuMemoryMb, h.ramBytes == null ? null : Math.round(h.ramBytes / (1024 * MIB))];

const median = (xs) => { if (!xs.length) return null; const v = [...xs].sort((a, b) => a - b); const m = v.length >> 1; return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2; };
const larger = (a, b) => (Number.isFinite(b) && (!Number.isFinite(a) || b > a) ? b : a);

/** A result row's figures, rebuilt from what has been measured. */
export function summarise(row, entry) {
  const evals = {};
  for (const e of EVALS) {
    const done = itemsOf(e).filter((i) => i.id in entry.scores);
    evals[e] = { n: done.length, of: itemsOf(e).length, correct: done.filter((i) => entry.scores[i.id]).length };
  }
  const answers = Object.values(entry.answers);
  const timed = answers.filter((a) => a.outputTokens > 1 && a.decodeMs > 0);
  const ms = timed.reduce((s, a) => s + a.decodeMs, 0);
  return Object.assign(row, {
    evals, coding: entry.coding,
    tokensPerSecond: ms > 0 ? Math.round((timed.reduce((s, a) => s + a.outputTokens - 1, 0) / (ms / 1000)) * 10) / 10 : null,
    firstResponseMs: median(answers.map((a) => a.ttftMs).filter((v) => v !== null && v !== undefined)),
    peakRamBytes: entry.peakRamBytes || null, peakVramBytes: entry.peakVramBytes || null,
  });
}

/** Score of one task as {correct, of}, or null when it was not measured completely. */
export function taskScore(row, task) {
  if (task === 'coding') return row.coding ? { correct: row.coding.passed, of: row.coding.total } : null;
  const parts = (task === 'reasoning' ? ['gsm8k'] : ['mmlu', 'ifeval']).map((e) => row.evals?.[e]);
  if (parts.some((p) => !p || p.n < p.of)) return null;
  return { correct: parts.reduce((s, p) => s + p.correct, 0), of: parts.reduce((s, p) => s + p.of, 0) };
}

const fraction = (s) => (s && s.of ? s.correct / s.of : null);
export const overall = (row) => { const xs = Object.keys(TASK_NAMES).map((t) => fraction(taskScore(row, t))).filter((v) => v !== null); return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0; };
const bySpeed = (a, b) => (b.tokensPerSecond ?? -1) - (a.tokensPerSecond ?? -1) || (a.peakRamBytes ?? Infinity) - (b.peakRamBytes ?? Infinity);

/** Only completed evaluations are ever ranked against each other. */
export const rankResults = (results) => results.filter((r) => r.status === 'complete').sort((a, b) => overall(b) - overall(a) || bySpeed(a, b));

/** The best completed configuration for each task. A gap of two items or fewer is inside this sample's noise, and says so. */
export function recommendations(results) {
  const out = {};
  for (const task of Object.keys(TASK_NAMES)) {
    const ranked = results.filter((r) => r.status === 'complete' && taskScore(r, task))
      .sort((a, b) => fraction(taskScore(b, task)) - fraction(taskScore(a, task)) || bySpeed(a, b));
    const best = ranked[0];
    const score = best && taskScore(best, task);
    if (!best || score.correct < (task === 'coding' ? PASS_AT : 1)) continue;
    const next = ranked[1] && taskScore(ranked[1], task);
    out[task] = { row: best, ...score, close: Boolean(next && score.correct - next.correct <= (task === 'coding' ? 0 : 2)) };
  }
  return out;
}

/** Written after every configuration, so an interrupted run keeps what it finished. */
export function saveResults(dir, data) {
  const file = path.join(dir, 'benchmark.json');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  return file;
}

/** The result card's content: every configuration, completed ones first in rank order, and the winner of each category. */
export function cardProfile(results, { hardware, at, seconds = null, reused = false }) {
  const ranked = rankResults(results);
  const short = (m) => m.replace(/^hf\.co\//, '').replace(/^.*\//, '').replace(/-GGUF(?=:|$)/i, '');
  const unified = hardware?.accelerator === 'apple-silicon';
  const winners = Object.fromEntries(Object.entries(recommendations(results)).map(([task, r]) => [task, { name: short(r.row.model), value: `${r.correct}/${r.of}`, close: r.close }]));
  const fast = ranked.filter((r) => r.tokensPerSecond != null).sort(bySpeed);
  if (fast[0]) winners.speed = { name: short(fast[0].model), value: `${fast[0].tokensPerSecond} tok/s · of fully tested`, close: Boolean(fast[1] && fast[0].tokensPerSecond <= fast[1].tokensPerSecond * 1.05) };
  return {
    task: 'benchmark', hardware, checkVersion: CHECK_VERSION, evalVersion: EVAL_VERSION, testedAt: at, seconds, reused, winners,
    models: [...ranked, ...results.filter((r) => !ranked.includes(r))].map((r) => ({
      name: short(r.model).replace(new RegExp(`:${r.quantization}$`, 'i'), ''), quantization: r.quantization, runtime: r.runtime, status: r.status, contextTokens: r.contextTokens, longerContext: r.suggestedContext ?? null,
      scores: Object.fromEntries(Object.keys(TASK_NAMES).map((t) => [t, screenedScore(r, t)])),
      tokensPerSecond: r.tokensPerSecond ?? null, firstResponseMs: r.firstResponseMs ?? null, ramBytes: r.peakRamBytes ?? null, vramBytes: r.peakVramBytes ?? null, unified,
    })),
  };
}

/** A task's score over whatever items were answered, for showing (never for ranking), or null when none were. */
function screenedScore(row, task) {
  if (task === 'coding') return taskScore(row, task);
  const parts = (task === 'reasoning' ? ['gsm8k'] : ['mmlu', 'ifeval']).map((e) => row.evals?.[e]);
  if (parts.some((p) => !p?.n)) return null;
  return { correct: parts.reduce((s, p) => s + p.correct, 0), of: parts.reduce((s, p) => s + p.n, 0) };
}

/**
 * The Badgr Local gateway that may be running, and the models Ollama holds: unloaded before the run so every configuration
 * gets the same free memory, and loaded again afterwards. Returns a restore function.
 */
const unloadFailed = (message) => Object.assign(new Error(message), { code: 'unload_failed' });

/** True once Ollama no longer reports the model as loaded. An unreadable answer counts as still loaded. */
async function ollamaReleased(ollama, name, waitMs) {
  const until = Date.now() + waitMs;
  for (;;) {
    const loaded = await ollama.loadedModels().catch(() => null);
    if (loaded && !loaded.some((m) => m.name === name)) return true;
    if (Date.now() >= until) return false;
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** True once the llama-server process has exited (stop() sends SIGKILL after 5 s without waiting for the exit). */
async function exited(child, waitMs) {
  if (!child) return true;
  const gone = () => child.exitCode !== null || child.signalCode !== null;
  const until = Date.now() + waitMs;
  while (!gone() && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
  return gone();
}

export async function freePreviousModels({ gatewayBase, ollama, fetchImpl = globalThis.fetch, say, unloadWaitMs = 10000 }) {
  const restore = [];
  const headers = { 'x-badgr-local': '1', 'content-type': 'application/json' };
  const overview = gatewayBase ? await fetchImpl(`${gatewayBase}/api/overview`, { headers, signal: AbortSignal.timeout(3000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null) : null;
  if (overview?.ollama?.runtime === 'llama.cpp') {
    for (const m of overview.ollama.loaded ?? []) {
      const at = `${gatewayBase}/api/models/${encodeURIComponent(m.name)}`;
      const ok = await fetchImpl(`${at}/unload`, { method: 'POST', headers, signal: AbortSignal.timeout(15000) }).then((r) => r.ok).catch(() => false);
      if (!ok) { await restoreAll(); throw unloadFailed(`Could not unload ${m.name} from the running Badgr Local, so the benchmark did not run. Stop that model and try again.`); }
      say(`Paused ${m.name} in the running Badgr Local. It is restarted afterwards.`);
      restore.push({ name: m.name, run: () => fetchImpl(`${at}/load`, { method: 'POST', headers, signal: AbortSignal.timeout(180000) }).then((r) => r.ok) });
    }
  }
  if (ollama) {
    const loaded = await ollama.loadedModels().catch(() => null);
    if (!loaded) { await restoreAll(); throw unloadFailed('Could not ask Ollama which models are loaded, so the benchmark did not run. Restart Ollama and try again.'); }
    for (const m of loaded) {
      await ollama.unload(m.name).catch(() => {});
      if (!(await ollamaReleased(ollama, m.name, unloadWaitMs))) { await restoreAll(); throw unloadFailed(`Ollama did not unload ${m.name}, so the benchmark did not run. Stop it with "ollama stop ${m.name}" and try again.`); }
      restore.push({ name: m.name, run: () => ollama.load(m.name).then(() => true) });
    }
  }
  return restoreAll;
  async function restoreAll() {
    for (const r of restore) {
      const ok = await r.run().catch(() => false);
      say(ok ? `Restored ${r.name}.` : `Could not restart ${r.name}. Load it again from Badgr Local or Ollama.`);
    }
  }
}

export { modelMinutes };

/** What a run of this many models aims to take, in minutes, downloads not counted. A target, not a guarantee. */
export const targetMinutes = (count) => (count <= 3 ? 10 : count <= 10 ? 25 : 45);

/**
 * The configurations to consider, at most `max`: installed models first (those that fit memory before those that do not), then
 * discovered downloads (not yet approved). With `choose`, the person picks from all installed models and a longer offer.
 */
export async function listConfigurations({ llama, ollama, machine, fetchImpl, max = DEFAULT_MAX, download = true, choose = null, say = () => {} }) {
  const installed = [];
  const addTo = (list, c) => { if (!list.some((x) => x.runtime === c.runtime && x.model.toLowerCase() === c.model.toLowerCase())) list.push(c); };
  const local = llama ? await llama.installedModels().catch(() => []) : [];
  for (const m of local) addTo(installed, { runtime: 'llama.cpp', model: m.name, quantization: m.quantization, sizeBytes: m.sizeBytes, installed: true });
  for (const m of ollama ? await ollama.installedModels().catch(() => []) : []) {
    if (benchmarkable(m)) addTo(installed, { runtime: 'Ollama', model: m.name, quantization: m.quantization ?? quantFromTag(m.name.split(':')[1] ?? ''), sizeBytes: m.sizeBytes, installed: true, digest: m.digest ?? null });
  }
  const tooLarge = (c) => Number(benchPlan(machine, c.sizeBytes).fit === 'too_large');
  installed.sort((a, b) => tooLarge(a) - tooLarge(b));
  const out = choose ? [...installed] : installed.slice(0, max);
  if (installed.length > out.length) say(`${installed.length - out.length} more installed model${installed.length - out.length === 1 ? ' is' : 's are'} not in this run. Use --max ${Math.min(MAX_LIMIT, installed.length)} or --select to include them.`);
  const count = choose ? SELECT_OFFER : max - out.length;
  if (download && llama && count > 0) {
    say('Looking on Hugging Face for models that suit this computer...');
    // Sized for the run asked for. When the person chooses models themselves, nothing is left out for being slow.
    const maxMinutes = choose ? null : minutesPerModel(machine, { budget: targetMinutes(max), count: max, finalists: finalistsFor(max) });
    const found = await discoverModels({ machine, count, maxMinutes, exclude: local.map((m) => m.name), supports: runtimeSupports(llama.binary?.()), fetchImpl });
    if (found.offline) say('Hugging Face could not be reached, so only installed models are tested.');
    else if (!found.models.length) say('No downloadable model that suits this computer was found, so only installed models are tested.');
    for (const m of found.models) addTo(out, { runtime: 'llama.cpp', model: m.name, quantization: m.quantization, sizeBytes: m.sizeBytes, installed: false, category: m.category, why: m.why });
  }
  return choose && out.length ? choose(out) : out;
}

/** Rough minutes for the whole run (downloads not counted), or null when a model's size is unknown. */
export function estimateMinutes(machine, configs) {
  const each = configs.map((c) => modelMinutes(machine, c.sizeBytes));
  if (!each.length || each.some((m) => m === null)) return null;
  const total = each.reduce((s, m) => s + m, 0);
  const screen = (SCREEN_ITEMS * EVALS.length + 3) / (EVALS.reduce((s, e) => s + itemsOf(e).length, 0) + 3);
  return Math.max(1, Math.round(screen * total + (1 - screen) * (total / each.length) * Math.min(finalistsFor(each.length), each.length)));
}

/** Another quantisation of one llama.cpp model that fits comfortably, or null. */
export async function otherQuantisation({ row, tested, machine, fetchImpl }) {
  if (row.runtime !== 'llama.cpp' || !row.model.startsWith('hf.co/')) return null;
  const repo = row.model.slice(0, row.model.lastIndexOf(':'));
  if (tested.some((c) => c.model !== row.model && c.model.startsWith(`${repo}:`))) return null;   // already compared
  const listing = await listHfVariants(repo, { budget: memoryBudget(machine), installed: tested.map((c) => c.model), fetchImpl }).catch(() => null);
  const v = OTHER_QUANTS.map((q) => listing?.variants.find((x) => x.quantization.toUpperCase() === q)).find((x) => x && !x.installed && benchPlan(machine, x.sizeBytes).fit === 'fits');
  return v ? { runtime: 'llama.cpp', model: v.name, quantization: v.quantization, sizeBytes: v.sizeBytes, installed: false } : null;
}

/** Memory check against what is free right now. */
export function benchPlan(machine, sizeBytes, contextTokens = BENCH_CONTEXT) {
  const budget = memoryBudget(machine);
  const estimatedBytes = estimateLoadBytes(sizeBytes, contextTokens);
  const fit = estimatedBytes && budget.bytes !== null && budget.bytes <= 0 ? 'too_large' : fitFor(estimatedBytes, budget);
  return { fit, contextTokens, estimatedBytes, budget };
}

const untilAbort = (promise, signal) => (!signal ? promise : new Promise((resolve, reject) => {
  const stop = () => reject(Object.assign(new Error('Cancelled.'), { code: 'cancelled' }));
  if (signal.aborted) { promise.catch(() => {}); return stop(); }
  signal.addEventListener('abort', stop, { once: true });
  promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
}));

const stopIf = (signal) => { if (signal?.aborted) throw Object.assign(new Error('Cancelled.'), { code: 'cancelled' }); };

/** Loads a model, runs `work`, and records peak memory (RAM of the model process, VRAM of the GPU) while it ran. */
async function withModel(config, ctx, entry, work) {
  const { llama, ollama, detect, signal, rss } = ctx;
  const engine = config.runtime === 'llama.cpp' ? llama : ollama;
  const samplers = [];
  let child = null;
  try {
    const machine = await detect();
    const onGpu = machine.accelerator === 'nvidia' && (config.runtime === 'Ollama' || machine.runtimeAcceleration === 'gpu');
    if (config.runtime === 'llama.cpp') samplers.push(['peakRamBytes', peakSampler(() => rss(llama.child?.pid))]);
    else samplers.push(['peakRamBytes', peakSampler(async () => { const m = (await ollama.loadedModels()).find((x) => x.name === config.model); if (m?.sizeBytes == null) return null;
      // Apple silicon shares one memory between CPU and GPU: what Ollama calls VRAM is RAM here, so the whole model counts.
      return machine.accelerator === 'apple-silicon' ? m.sizeBytes : (m.sizeBytes - (m.sizeVramBytes ?? 0)) || null; }, 500)]);
    if (onGpu) samplers.push(['peakVramBytes', peakSampler(async () => { const g = (await detect())?.gpus?.[0]; return g?.memoryUsedMb != null ? g.memoryUsedMb * MIB : null; }, 500)]);
    await untilAbort(engine.load(config.model), signal);   // a slow model load must not delay a cancel
    child = config.runtime === 'llama.cpp' ? llama.child : null;
    stopIf(signal);
    return await work(engine);
  } finally {
    for (const [key, s] of samplers) entry[key] = larger(entry[key], await s.stop().catch(() => null));
    child ??= config.runtime === 'llama.cpp' ? llama.child : null;
    await (config.runtime === 'llama.cpp' ? llama.unload() : ollama.unload(config.model)).catch(() => {});
    const released = config.runtime === 'llama.cpp' ? await exited(child, ctx.unloadWaitMs) : await ollamaReleased(ollama, config.model, ctx.unloadWaitMs);
    // Nothing else is loaded on top of a model that is still in memory. This result stands; the run ends here.
    if (!released) ctx.halted = `${config.model} could not be unloaded, so the benchmark stopped. Free it (restart ${config.runtime}) and run again; finished answers are kept.`;
  }
}

/**
 * Measures what is still missing for one configuration: the first `items` of each dataset and the coding check.
 * Never throws; the row says what happened. Answers are cached as they arrive and scored after the model is unloaded.
 */
async function evaluate(config, row, items, ctx) {
  const { llama, cache, sandbox, scorer, detect, signal, say, runCheck, askImpl, progress } = ctx;
  try {
    stopIf(signal);
    if (ctx.halted) return Object.assign(row, { status: 'skipped', reason: 'Not started: an earlier model could not be unloaded.' });
    if (benchPlan(await detect(), config.sizeBytes).fit === 'too_large') return Object.assign(row, { status: 'skipped', reason: `Not enough free memory (needs about ${gb(estimateLoadBytes(config.sizeBytes, BENCH_CONTEXT))}).` });
    if (!config.installed) {
      say(`  Downloading ${gb(config.sizeBytes)}...`);
      try { await llama.pull(config.model); } catch (e) { stopIf(signal); return Object.assign(row, { status: 'failed', reason: `Download failed: ${e.message}` }); }
      config.installed = true;
    }
    const entry = cache.entry(await ctx.cacheKey(config, BENCH_CONTEXT));
    const extra = config.runtime === 'llama.cpp' ? NO_THINKING : null;
    const wanted = ctx.accuracy ? EVALS.flatMap((e) => itemsOf(e).slice(0, items).filter((i) => !(i.id in entry.answers))) : [];
    const needCoding = ctx.coding && !entry.coding;
    if (Object.keys(entry.answers).length) ctx.reused = true;
    if (wanted.length || needCoding) {
      await withModel(config, ctx, entry, async (engine) => {
        if (needCoding) {
          const t0 = Date.now();
          const r = await runCheck({ task: 'coding', model: config.model, ollama: engine, detect, sandbox, signal, extra });
          stopIf(signal);
          if (r.status !== 'not_run') entry.coding = { passed: r.passed, total: r.total };
          cache.save(); progress.done('coding', 3, Date.now() - t0, { at: 3, of: 3 });
        }
        for (const [n, item] of wanted.entries()) {
          const t0 = Date.now();
          const r = await askImpl({ ollama: engine, model: config.model, timeoutMs: 300000, signal, body: { ...item.request, cache_prompt: false, ...extra } });
          stopIf(signal);
          entry.answers[item.id] = { text: r.text, ttftMs: r.ttftMs, outputTokens: r.outputTokens, decodeMs: r.decodeMs };
          cache.save();
          const same = wanted.filter((i) => i.eval === item.eval);
          progress.done(item.eval, 1, Date.now() - t0, { at: same.indexOf(item) + 1, of: same.length });
        }
      });
    } else say('  Already measured on this computer; reusing the saved answers.');
    const given = Object.values(entry.answers);
    if (given.length && given.every((a) => !a.text?.trim())) { cache.save(); return Object.assign(row, { status: 'failed', reason: 'The model gave no answer to any question, so it was not scored.' }); }
    const unscored = Object.fromEntries(Object.entries(entry.answers).filter(([id]) => !(id in entry.scores)).map(([id, a]) => [id, a.text]));
    if (Object.keys(unscored).length) Object.assign(entry.scores, await scorer.score(unscored));
    cache.save();
    summarise(row, entry);
    return Object.assign(row, { status: 'screened', reason: null });
  } catch (e) {
    cache.save();
    if (signal?.aborted || e?.code === 'cancelled') return Object.assign(row, { status: 'cancelled', reason: 'Cancelled before it finished. Its answers are saved and reused next time.' });
    return Object.assign(row, { status: 'failed', reason: e?.message ?? 'It could not be run.' });
  }
}

/** Whether everything that can be measured on this computer has been, for one row. */
const isComplete = (row, ctx) => (!ctx.accuracy || EVALS.every((e) => row.evals?.[e]?.n === itemsOf(e).length)) && (!ctx.coding || Boolean(row.coding)) && (ctx.accuracy || ctx.coding);

/** The largest longer context that fits comfortably and really loads, with its memory. Accuracy is not re-measured. */
async function probeContext(row, config, ctx) {
  if (row.runtime !== 'llama.cpp') return;
  for (const contextTokens of LONGER_CONTEXTS) {
    if (ctx.signal?.aborted || ctx.halted) return;
    if (benchPlan(await ctx.detect(), config.sizeBytes, contextTokens).fit !== 'fits') continue;
    const entry = ctx.cache.entry(await ctx.cacheKey(config, contextTokens));
    if (!entry.context) {
      ctx.context.tokens = contextTokens;
      try {
        await withModel(config, ctx, entry, async (engine) => {
          await ctx.askImpl({ ollama: engine, model: config.model, timeoutMs: 120000, signal: ctx.signal, body: { temperature: 0, max_tokens: 16, cache_prompt: false, messages: [{ role: 'user', content: 'Say hello.' }], ...NO_THINKING } });
        });
        entry.context = { loaded: true };
        ctx.cache.save();
      } catch { continue; } finally { ctx.context.tokens = BENCH_CONTEXT; }
    }
    Object.assign(row, { suggestedContext: contextTokens, suggestedContextRamBytes: entry.peakRamBytes || null, suggestedContextVramBytes: entry.peakVramBytes || null });
    return;
  }
}

/**
 * Time left, from how long each part has taken so far. A dataset item costs very different amounts, so each part has its own
 * rate, and no time is shown until every part still to run has been timed once.
 */
export function createProgress({ say }) {
  const left = {}; const spent = {}; const done = {};
  return {
    expect(counts) { for (const [part, n] of Object.entries(counts)) left[part] = (left[part] ?? 0) + n; },
    done(part, n, ms, { at, of }) {
      spent[part] = (spent[part] ?? 0) + ms; done[part] = (done[part] ?? 0) + n; left[part] = Math.max(0, (left[part] ?? 0) - n);
      if (at !== of && at % 5) return;
      const pending = Object.keys(left).filter((p) => left[p] > 0);
      const s = pending.every((p) => done[p]) ? pending.reduce((sum, p) => sum + (left[p] * spent[p]) / done[p], 0) / 1000 : null;
      const eta = !s ? '' : ` · about ${s < 90 ? `${Math.max(5, Math.round(s / 5) * 5)} s` : `${Math.round(s / 60)} min`} left`;
      say(`  ${LABEL[part]} ${at}/${of}${eta} (Ctrl+C stops and keeps results)`);
    },
  };
}

/**
 * @returns {Promise<{results, recommendations, cancelled, files, accuracy, coding}>}
 * `confirm(question)` is null when nobody can be asked; then only `yes` approves a download.
 */
export async function runBenchmark({
  configDir, llama = null, ollama = null, detect, sandbox, scorer, say = () => {}, confirm = null, yes = false, download = true, fresh = false, max = DEFAULT_MAX, signal = null, chooseSize = null, choose = null,
  installRuntime = null, gatewayBase = null, fetchImpl = globalThis.fetch, localFetch = globalThis.fetch, rss = processRss, runCheck = runTaskCheck, askImpl = ask,
  runtimeVersion = async () => null, now = () => new Date(), unloadWaitMs = 10000,
}) {
  const started = Date.now();
  const approve = async (question) => (yes ? true : confirm && !signal?.aborted ? confirm(question) : false);
  const machine = await detect();
  const hardware = hardwareOf(machine);
  say(`Computer: ${hardware.cpu ?? hardware.arch}, ${gb(hardware.ramBytes)} RAM, ${hardware.gpu ? `${hardware.gpu} (${gb((hardware.gpuMemoryMb ?? 0) * MIB)} VRAM)` : machine.accelerator === 'apple-silicon' ? 'Apple silicon' : 'no GPU detected'}. ${gb(memoryBudget(machine).bytes)} free for a model.`);

  let engine = llama;
  if (engine && !engine.binary()) {
    if (installRuntime && await approve('The llama.cpp runtime is not installed. Download the verified build now?')) {
      const r = await installRuntime();
      if (!r.ok) say(r.message);
    }
    if (!engine.binary()) { say(`llama.cpp is not available, so only Ollama models can be tested.${confirm || yes ? '' : ' Run again with --yes to approve its download.'}`); engine = null; }
  }
  say(`Runtimes: ${[engine && 'llama.cpp', ollama && 'Ollama'].filter(Boolean).join(', ') || 'none'}.`);

  // Asked after the hardware is known: {max} for a preset size, or {choose} to pick the models.
  const size = chooseSize ? await chooseSize() : { max, choose };
  const configs = await listConfigurations({ llama: engine, ollama, machine, fetchImpl, max: size.max ?? max, download, choose: size.choose ?? null, say });
  if (configs.length) {
    const minutes = estimateMinutes(machine, configs);
    say(`${configs.length} model${configs.length === 1 ? '' : 's'} to screen, the best ${Math.min(finalistsFor(configs.length), configs.length)} to be fully tested. ${minutes ? `Estimated ${minutes} min ${hasGpu(machine) || machine.accelerator === 'apple-silicon' ? '(a rough figure, not yet measured on this kind of hardware)' : 'on this CPU'}, plus downloads; it can take longer.` : 'The time cannot be estimated.'}`);
  }
  const missing = configs.filter((c) => !c.installed);
  if (missing.length) {
    const took = (c) => (modelMinutes(machine, c.sizeBytes) ? `, roughly ${modelMinutes(machine, c.sizeBytes)} min to test in full` : '');
    say(`Not yet downloaded:\n${missing.map((c) => `  ${c.model} (${gb(c.sizeBytes)}${took(c)})${c.why ? `\n    ${c.why}` : ''}`).join('\n')}`);
    if (await approve(`Download ${missing.length === 1 ? 'it' : `these ${missing.length}`} from Hugging Face (${gb(missing.reduce((s, c) => s + (c.sizeBytes ?? 0), 0))} in total)?`)) for (const c of missing) c.approved = true;
    else say('Nothing will be downloaded.');
  }

  let accuracy = false; let coding = false;
  if (configs.length) {
    let ready = await scorer.available();
    if (!ready.ok && ready.needsDownload && await approve(`Scoring accuracy needs an isolated Python runtime (${gb(ready.sizeBytes)}, downloaded once; no Python install). Download it?`)) {
      try { await scorer.install(); } catch (e) { say(`The runtime could not be downloaded: ${e.message}`); }
      ready = await scorer.available();
    }
    accuracy = ready.ok;
    if (!accuracy) say(`Accuracy will not be measured: ${ready.reason}`);
    const py = await sandbox.available('python');
    coding = py.ok;
    if (!coding) say(`The coding check will not run: ${py.reason}`);
  }

  const cache = new ResultCache(configDir, { fresh });
  const at = now().toISOString();
  const context = { tokens: BENCH_CONTEXT };
  const versions = new Map();
  const ctx = {
    llama: engine, ollama, detect, sandbox, scorer, signal, say, rss, runCheck, askImpl, cache, accuracy, coding, context, unloadWaitMs, halted: null,
    reused: false, progress: createProgress({ say }),
    async cacheKey(c, contextTokens) {
      if (!versions.has(c.runtime)) versions.set(c.runtime, await runtimeVersion(c.runtime));
      // Answers given while thinking was on are not reused.
      return [hardwareKey(hardware), c.runtime, versions.get(c.runtime), c.model.toLowerCase(), await fingerprint(c), contextTokens, EVAL_VERSION, CHECK_VERSION, ...(c.runtime === 'llama.cpp' ? ['no-thinking'] : [])];
    },
  };

  // What the model actually contains. Where that cannot be read, nothing saved is reused.
  const fingerprint = async (c) => {
    if (c.runtime === 'Ollama') return c.digest ?? `unverified:${at}`;
    const file = (await engine.installedModels()).find((m) => m.name.toLowerCase() === c.model.toLowerCase())?.file;
    return file ? cache.fileHash(file) : `unverified:${at}`;
  };

  const rows = new Map();
  const rowFor = (c) => {
    if (!rows.has(c)) rows.set(c, { model: c.model, quantization: c.quantization ?? null, runtime: c.runtime, sizeBytes: c.sizeBytes ?? null, contextTokens: c.runtime === 'llama.cpp' ? BENCH_CONTEXT : null, status: 'skipped', reason: null, ...(c.why ? { category: c.category, why: c.why } : {}) });
    return rows.get(c);
  };
  const results = () => [...rows.values()];
  const elapsed = () => Math.round((Date.now() - started) / 1000);
  const persist = () => saveResults(configDir, { version: 2, mode: 'quick', checkVersion: CHECK_VERSION, evalVersion: EVAL_VERSION, testedAt: at, hardware, results: results(), seconds: elapsed(), recommended: Object.fromEntries(Object.entries(recommendations(results())).map(([k, v]) => [k, v.row.model])) });

  const toRun = configs.filter((c) => c.installed || c.approved);
  for (const c of configs) Object.assign(rowFor(c), { reason: toRun.includes(c) ? 'Cancelled before it started.' : 'Download not approved.' });
  const full = Math.max(...EVALS.map((e) => itemsOf(e).length));
  const parts = (models, items) => Object.fromEntries(EVALS.map((e) => [e, accuracy ? models * items : 0]));
  const expectRun = (screened, finalists) => {
    ctx.progress.expect({ coding: coding ? screened * 3 : 0, ...parts(screened, SCREEN_ITEMS) });
    ctx.progress.expect(parts(finalists, full - SCREEN_ITEMS));
  };
  const finalistCount = finalistsFor(toRun.length);
  expectRun(toRun.length, Math.min(finalistCount, toRun.length));

  let restore = async () => {};
  const onAbort = () => { llama?.stop?.()?.catch?.(() => {}); };
  signal?.addEventListener('abort', onAbort);
  try {
    if (toRun.length && (accuracy || coding) && !signal?.aborted) {
      try { restore = await freePreviousModels({ gatewayBase, ollama, fetchImpl: localFetch, say, unloadWaitMs }); } catch (e) {
        if (e.code !== 'unload_failed') throw e;
        ctx.halted = e.message;
        for (const c of toRun) rowFor(c).reason = 'Not started: a loaded model could not be unloaded.';
      }
    }
    engine?.setPlanner?.(async (m) => benchPlan(await detect(), m.sizeBytes, context.tokens));

    if ((accuracy || coding) && !ctx.halted) {
      // 1. Screen every candidate on a few items.
      for (const [i, c] of toRun.entries()) {
        if (signal?.aborted || ctx.halted) break;
        say(`\nScreening ${i + 1}/${toRun.length}: ${c.model} (${c.runtime})`);
        await evaluate(c, rowFor(c), SCREEN_ITEMS, ctx);
        if (rowFor(c).status !== 'screened') say(`  ${describe(rowFor(c))}`);
        persist();
      }
      // 2. The full subsets for the best few only. The others keep their screening result and are never ranked against these.
      const passedScreen = toRun.filter((c) => rowFor(c).status === 'screened');
      const screenScore = (r) => (Object.values(r.evals ?? {}).reduce((s, e) => s + e.correct, 0) + (r.coding?.passed ?? 0));
      const finalists = [...passedScreen].sort((a, b) => screenScore(rowFor(b)) - screenScore(rowFor(a)) || bySpeed(rowFor(a), rowFor(b))).slice(0, finalistCount);
      for (const c of passedScreen.filter((x) => !finalists.includes(x))) Object.assign(rowFor(c), { reason: `Screened only: not among the best ${finalistCount}.` });
      const finish = async (c, label) => {
        say(`\n${label}: ${c.model} (${c.runtime})`);
        const row = await evaluate(c, rowFor(c), full, ctx);
        if (row.status === 'screened' && isComplete(row, ctx)) row.status = 'complete';
        say(`  ${describe(row)}`);
        persist();
      };
      for (const [i, c] of finalists.entries()) { if (signal?.aborted || ctx.halted) break; await finish(c, `Full evaluation ${i + 1}/${finalists.length}`); }

      // 3. Only the winner: another quantisation, then a longer context.
      const winner = rankResults(results())[0];
      // Not in a quick run: it is another download and full evaluation.
      if (winner && toRun.length > DEFAULT_MAX && accuracy && download && engine && !signal?.aborted && !ctx.halted) {
        const other = await otherQuantisation({ row: winner, tested: configs, machine: await detect(), fetchImpl });
        if (other && await approve(`Also compare ${other.model} (${gb(other.sizeBytes)} download)?`)) {
          configs.push(other);
          expectRun(1, 1);
          await finish(other, 'Another quantisation');
        }
      }
      const chosen = new Set([rankResults(results())[0], ...Object.values(recommendations(results())).map((r) => r.row)].filter(Boolean));
      for (const row of chosen) {
        if (signal?.aborted || ctx.halted) break;
        await probeContext(row, configs.find((c) => rowFor(c) === row), ctx);
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    await llama?.stop?.();
    await restore();
  }

  const all = results();
  const files = { results: persist() };
  if (rankResults(all).length) {
    const svg = shareSvg(cardProfile(all, { hardware: { ...hardware, accelerator: machine.accelerator }, at, seconds: elapsed(), reused: ctx.reused }));
    files.card = path.join(configDir, 'benchmark-card.svg');
    files.page = path.join(configDir, 'benchmark-card.html');
    fs.writeFileSync(files.card, svg, { mode: 0o600 });
    fs.writeFileSync(files.page, sharePage(svg), { mode: 0o600 });
  }
  return { results: all, recommendations: recommendations(all), cancelled: Boolean(signal?.aborted), halted: ctx.halted, accuracy, coding, files, seconds: Math.round((Date.now() - started) / 1000) };
}

export function describe(r) {
  if (r.status === 'skipped' || r.status === 'failed' || r.status === 'cancelled') return `${r.status.toUpperCase()}: ${r.reason}`;
  const acc = Object.keys(LABEL).map((k) => {
    if (k === 'coding') return r.coding ? `${LABEL[k]} ${r.coding.passed}/${r.coding.total}` : `${LABEL[k]} not run`;
    const e = r.evals?.[k];
    return e?.n ? `${LABEL[k]} ${e.correct}/${e.n}` : `${LABEL[k]} not run`;
  }).join(' · ');
  const speed = r.tokensPerSecond != null ? `${r.tokensPerSecond} tok/s` : 'speed unavailable';
  const first = r.firstResponseMs != null ? `${(r.firstResponseMs / 1000).toFixed(2)} s first response` : 'latency unavailable';
  const mem = `RAM ${r.peakRamBytes != null ? gb(r.peakRamBytes) : 'unavailable'}, VRAM ${r.peakVramBytes != null ? gb(r.peakVramBytes) : 'unavailable'}`;
  return `${r.status === 'complete' ? 'COMPLETE' : 'SCREENED ONLY'}: ${acc}\n     ${speed}, ${first}, ${mem}`;
}

/** The closing report: completed results ranked, then everything else unranked, then the recommendation per task. */
export function report({ results, recommendations: recs, cancelled, halted, files, seconds }) {
  const ranked = rankResults(results);
  const lines = [halted ? `\n${halted}` : cancelled ? '\nStopped early. Finished results are kept.' : '\nQuick Benchmark results'];
  ranked.forEach((r, i) => lines.push(`  ${i + 1}. ${r.model} (${r.runtime}${r.quantization ? `, ${r.quantization}` : ''})\n     ${describe(r)}`));
  const rest = results.filter((x) => !ranked.includes(x));
  if (rest.length) lines.push('  Not ranked (incomplete):');
  for (const r of rest) lines.push(`  -  ${r.model} (${r.runtime})\n     ${describe(r)}${r.status === 'screened' && r.reason ? `\n     ${r.reason}` : ''}`);
  if (!results.length) lines.push('  No model to test. Download one with "badgr launch <model>", or run again and approve a download.');
  lines.push('', 'Recommended on this computer:');
  for (const [task, label] of Object.entries(TASK_NAMES)) {
    const r = recs?.[task];
    if (!r) { lines.push(`  ${label}: none (no completed result good enough)`); continue; }
    const context = r.row.suggestedContext ? `, context ${r.row.suggestedContext} (loads; accuracy measured at ${r.row.contextTokens})` : r.row.contextTokens ? `, context ${r.row.contextTokens}` : '';
    lines.push(`  ${label}: ${r.row.model} (${r.row.runtime}${context}), ${r.correct}/${r.of}${r.close ? ', too close to separate on this sample' : ''}`);
  }
  lines.push(`Evaluated using GSM8K, MMLU and IFEval benchmark subsets with official scoring methods, plus Badgr's sandboxed coding checks (${EVAL_VERSION}: 10 items per dataset, 3 coding checks). Optimised for fast local model comparisons; a gap of one or two items is noise.`);
  if (seconds != null) lines.push(`Took ${seconds < 90 ? `${seconds} s` : `${Math.round(seconds / 60)} min`}.`);
  if (files.results) lines.push(`Saved: ${files.results}`);
  if (files.page) lines.push(`Share card: open ${files.page} in a browser and save the image, then post it yourself. Nothing is uploaded.`);
  const next = [...SIZES.map((s) => s.max), MAX_LIMIT].find((n) => n >= 20 && n > results.length);
  if (next) lines.push(`Want to compare more models? Run "badgr bench --max ${next}".`);
  return lines.join('\n');
}
