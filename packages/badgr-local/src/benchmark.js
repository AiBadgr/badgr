/**
 * `badgr benchmark` (quick): every candidate that fits is screened on a few items, the best few get the full fixed subsets, and
 * only the winner is compared with another quantisation and a longer context. Accuracy uses established dataset subsets with
 * their official scorers (eval/); coding is the existing sandboxed basic check. Models run one at a time, talking to the local
 * runtimes directly (never the gateway's chat), so no hosted or paid fallback can be used and no tools are added to a prompt.
 * Every answer is cached, so a cancelled or repeated run does not redo work. Nothing downloads without approval.
 */
import { describeCompute, usesGpuCard } from './machine.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { runTaskCheck, ask, hardwareOf, CHECK_VERSION, PASS_AT } from './taskCheck.js';
import { EVALS, EVAL_VERSION, itemsOf } from './eval/evals.js';
import { discoverModels, modelMinutes, minutesPerModel, hasGpu, DISK_RESERVE, SMALL_CONTEXT } from './discover.js';
import { runtimeSupports } from './llamaBinary.js';
import { listHfVariants } from './hfModels.js';
import { optimiseModel, optimiseMinutes, describeSettings, recallPrompt, isMoe, beforeAndAfter, MAX_OPTIMISE_MINUTES } from './optimise.js';
import { memoryBudget, fitFor, estimateLoadBytes, quantFromTag, noFitMessage } from './modelVariants.js';
import { shareSvg, sharePage } from './shareImage.js';
import { modelShape } from './gguf.js';
import { recordRun, readHistory } from './benchmarkHistory.js';
import { gb, MIB } from './units.js';

/** Recorded with each run, so a result can be reproduced. */
export const BADGR_VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

/**
 * llama.cpp configurations are evaluated at this context. One that does not fit at it is evaluated at SMALL_CONTEXT, where
 * every question and answer still fits, and its row says so. Ollama manages its own.
 */
export const BENCH_CONTEXT = 4096;
export const LONGER_CONTEXTS = Object.freeze([16384, 8192]);
/** Thinking models otherwise spend the whole answer budget reasoning and answer nothing. llama.cpp can switch it off. */
const NO_THINKING = Object.freeze({ chat_template_kwargs: { enable_thinking: false } });
export const SCREEN_ITEMS = 3;   // per dataset
const LABEL = { gsm8k: 'reasoning (GSM8K)', mmlu: 'knowledge (MMLU)', ifeval: 'instructions (IFEval)', coding: 'coding (basic check)' };
export const TASK_NAMES = Object.freeze({ coding: 'Coding (basic check)', reasoning: 'Reasoning (GSM8K)', general: 'General (MMLU, IFEval)' });
export const DEFAULT_MAX = 3;
/** How long a whole run waits, at most, for memory that was there earlier to come back, and how often it looks. */
export const MEMORY_WAIT_MS = 3 * 60000;
export const MEMORY_POLL_MS = 5000;
export const MAX_LIMIT = 30;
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

  key(parts) { return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24); }

  /** What is already saved for these parts, or null. Never creates or clears anything. */
  peek(parts) {
    const key = this.key(parts);
    return this.fresh && !this.seen.has(key) ? null : this.data.entries[key] ?? null;
  }

  entry(parts) {
    const key = this.key(parts);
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

/**
 * Correct accuracy answers per minute spent answering: every scored GSM8K, MMLU and IFEval item, from request to last token.
 * Model loading and the coding check are not timed. Null when any answer's time is unknown.
 */
export function correctPerMinute(entry) {
  let ms = 0; let correct = 0;
  for (const [id, ok] of Object.entries(entry.scores)) {
    const a = entry.answers[id];
    const took = a?.totalMs ?? (a?.ttftMs != null ? a.ttftMs + a.decodeMs : null);   // answers saved before totalMs was kept
    if (!(took > 0)) return null;
    ms += took; if (ok) correct += 1;
  }
  return ms > 0 ? Math.round((correct / (ms / 60000)) * 10) / 10 : null;
}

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
    evals, coding: entry.coding, correctPerMinute: correctPerMinute(entry),
    tokensPerSecond: ms > 0 ? Math.round((timed.reduce((s, a) => s + a.outputTokens - 1, 0) / (ms / 1000)) * 10) / 10 : null,
    promptTokensPerSecond: (() => { const v = median(answers.map((a) => a.promptTokensPerSecond).filter((x) => x > 0)); return v === null ? null : Math.round(v); })(),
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

/** The fewest correct answers that count as doing a task: the coding check's pass mark, and half of the other items. */
export const adequate = (task, of) => (task === 'coding' ? PASS_AT : Math.ceil(of / 2));

/** The best completed configuration for each task that does it adequately. A gap of two items or fewer is inside this sample's noise, and says so. */
export function recommendations(results) {
  const out = {};
  for (const task of Object.keys(TASK_NAMES)) {
    const ranked = results.filter((r) => r.status === 'complete' && taskScore(r, task))
      .sort((a, b) => fraction(taskScore(b, task)) - fraction(taskScore(a, task)) || bySpeed(a, b));
    const best = ranked[0];
    const score = best && taskScore(best, task);
    if (!best || score.correct < adequate(task, score.of)) continue;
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
  // Models that cannot run here never crowd out a search for ones that can.
  const tooLarge = (c) => benchPlan(machine, c.sizeBytes, benchContext(machine, c)).fit === 'too_large';
  const usable = installed.filter((c) => !tooLarge(c));
  const unfit = installed.filter(tooLarge);
  const out = choose ? [...usable, ...unfit] : usable.slice(0, max);
  const count = choose ? SELECT_OFFER : max - out.length;
  if (download && llama && count > 0) {
    say('Looking on Hugging Face for models that suit this computer...');
    // Sized for the run asked for. When the person chooses models themselves, nothing is left out for being slow.
    const maxMinutes = choose ? null : minutesPerModel(machine, { budget: targetMinutes(max), count: max, finalists: finalistsFor(max) });
    const found = await discoverModels({ machine, count, maxMinutes, exclude: installed.map((c) => c.model), supports: runtimeSupports(llama.binary?.()), fetchImpl });
    if (found.offline) say('Hugging Face could not be reached, so only installed models are tested.');
    else if (!found.models.length && found.smallest) say(noFitMessage(machine, found.smallest));
    else if (!found.models.length) say('No downloadable model that suits this computer was found, so only installed models are tested.');
    // A chosen list is checked for disk space when it is approved; an automatic one only takes what fits together.
    let disk = machine.disk?.freeBytes; let tooBig = 0;
    for (const m of found.models) {
      if (!choose && Number.isFinite(disk)) {
        if (m.sizeBytes + DISK_RESERVE > disk) { tooBig += 1; continue; }
        disk -= m.sizeBytes;
      }
      addTo(out, { runtime: 'llama.cpp', model: m.name, quantization: m.quantization, sizeBytes: m.sizeBytes, installed: false, category: m.category, why: m.why });
    }
    if (tooBig) say(`${tooBig} model${tooBig === 1 ? ' was' : 's were'} left out: not enough disk space for all of them.`);
  }
  // Any room left lists the installed models that do not fit, so each one says why it was not run.
  if (!choose) out.push(...unfit.slice(0, Math.max(0, max - out.length)));
  const left = installed.filter((c) => !out.includes(c)).length;
  if (!choose && left) say(`${left} more installed model${left === 1 ? ' is' : 's are'} not in this run. Use --max ${Math.min(MAX_LIMIT, installed.length)} or --select to include them.`);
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
export function benchPlan(machine, sizeBytes, contextTokens = BENCH_CONTEXT, { shape = null, kvCache = 'f16' } = {}) {
  const budget = memoryBudget(machine);
  const estimatedBytes = estimateLoadBytes(sizeBytes, contextTokens, { shape, kvCache });
  const fit = estimatedBytes && budget.bytes !== null && budget.bytes <= 0 ? 'too_large' : fitFor(estimatedBytes, budget);
  return { fit, contextTokens, estimatedBytes, budget };
}

/** The context a configuration is evaluated at on this computer right now: the usual one, else the shorter one. */
export function benchContext(machine, config, options) {
  if (config.runtime !== 'llama.cpp') return BENCH_CONTEXT;   // Ollama picks its own, so a shorter estimate would not be real
  return benchPlan(machine, config.sizeBytes, BENCH_CONTEXT, options).fit === 'too_large' ? SMALL_CONTEXT : BENCH_CONTEXT;
}

const untilAbort = (promise, signal) => (!signal ? promise : new Promise((resolve, reject) => {
  const stop = () => reject(Object.assign(new Error('Cancelled.'), { code: 'cancelled' }));
  if (signal.aborted) { promise.catch(() => {}); return stop(); }
  signal.addEventListener('abort', stop, { once: true });
  promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
}));

const stopIf = (signal) => { if (signal?.aborted) throw Object.assign(new Error('Cancelled.'), { code: 'cancelled' }); };

const sameModel = (a, b) => a.runtime === b.runtime && a.model.toLowerCase() === b.model.toLowerCase();
/** Whether a model needing `bytes` is over what is free for a model on this computer. Unknown memory or size never says so. */
const lacks = (machine, bytes) => { const free = memoryBudget(machine).bytes; return Boolean(bytes) && free !== null && bytes > free; };
/** A load that failed for lack of memory, whether Badgr refused it or the runtime ran out. */
const outOfMemory = (e) => e?.code === 'too_large' || /out of memory|cannot allocate|failed to allocate|ENOMEM/i.test(e?.message ?? '');

/** Records a memory shortage, so the model is tried again later in the run. */
function shortOfMemory(config, row, ctx, reason, estimatedBytes) {
  ctx.short.set(config, estimatedBytes);
  return Object.assign(row, { status: 'skipped', reason });
}

/** The row for a model that may not start now, or null when it may. */
async function refuse(config, row, ctx, machine, estimatedBytes) {
  if (lacks(machine, estimatedBytes)) return shortOfMemory(config, row, ctx, `Not enough free memory. ${noFitMessage(machine, { name: config.model, estimatedBytes }, { searched: false })}`, estimatedBytes);
  if (await ctx.critical()) return shortOfMemory(config, row, ctx, 'The system reports critical memory pressure, so it was not started.', estimatedBytes);
  return null;
}

/**
 * Waits for a deferred model to fit again. Only memory this run has already seen free is waited for, so a model that is
 * simply too big for this computer costs no time. All waits of a run share one limit.
 */
async function waitForMemory(config, ctx) {
  const bytes = ctx.short.get(config);
  const fits = async () => !lacks(await ctx.look(), bytes) && !(await ctx.critical());
  if (await fits()) return true;
  if (bytes > ctx.roomiest || ctx.waitLeftMs <= 0) return false;
  ctx.say(`\nWaiting up to ${Math.ceil(ctx.waitLeftMs / 1000)} s for memory to free up for ${config.model} (${gb(bytes)} needed)...`);
  while (ctx.waitLeftMs > 0 && !ctx.signal?.aborted) {
    await new Promise((r) => setTimeout(r, ctx.pollMs));
    ctx.waitLeftMs -= ctx.pollMs;
    if (await fits()) return true;
  }
  return false;
}

/** After an unload: waits, briefly, for available memory to come back to about what it was before the load. */
async function memoryRecovered(before, ctx) {
  if (!before) return true;
  const floor = before - Math.max(256 * MIB, before * 0.1);
  const until = Date.now() + ctx.unloadWaitMs;
  for (;;) {
    const now = (await ctx.detect()).memory?.availableBytes;
    if (!(now < floor)) return true;
    if (Date.now() >= until || ctx.signal?.aborted) return false;
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** Loads a model, runs `work`, and records peak memory (RAM of the model process, VRAM of the GPU) while it ran. */
async function withModel(config, ctx, entry, work) {
  const { llama, ollama, detect, signal, rss } = ctx;
  const engine = config.runtime === 'llama.cpp' ? llama : ollama;
  const samplers = [];
  let child = null;
  let before = null;
  try {
    const machine = await detect();
    before = machine.memory?.availableBytes ?? null;
    const onGpu = config.runtime === 'Ollama' ? machine.accelerator === 'nvidia' : usesGpuCard(machine);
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
    else if (!(await memoryRecovered(before, ctx))) ctx.say(`  Memory has not fully recovered after ${config.model}; the next model is checked against what is free.`);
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
    ctx.short.delete(config);
    const machine = await ctx.look();
    // Answers already saved for this computer need no memory: nothing is loaded to read them.
    const saved = config.installed ? await ctx.saved(config, items, machine) : null;
    if (!saved) {
      const refused = await refuse(config, row, ctx, machine, benchPlan(machine, config.sizeBytes, benchContext(machine, config)).estimatedBytes);
      if (refused) return refused;
    }
    if (!config.installed) {
      say(`  Downloading ${gb(config.sizeBytes)}...`);
      try { await llama.pull(config.model); } catch (e) { stopIf(signal); return Object.assign(row, { status: 'failed', reason: `Download failed: ${e.message}` }); }
      config.installed = true;
      say('  Download complete. Testing...');
    }
    Object.assign(row, await ctx.identity(config));
    // Worked out from the file, before loading: an estimate, shown beside what was measured.
    const shape = config.runtime === 'llama.cpp' ? await ctx.shapeOf(config) : null;
    const now = await ctx.look();
    const contextTokens = saved?.contextTokens ?? benchContext(now, config, { shape });
    // The downloaded file can need more than its size suggested. Say by how much rather than try to start it.
    if (!saved) {
      const refused = await refuse(config, row, ctx, now, benchPlan(now, config.sizeBytes, contextTokens, { shape }).estimatedBytes);
      if (refused) return refused;
    }
    const entry = cache.entry(await ctx.cacheKey(config, contextTokens));
    if (config.runtime === 'llama.cpp') { ctx.context.tokens = contextTokens; row.contextTokens = contextTokens; }
    Object.assign(row, { estimatedBytes: estimateLoadBytes(config.sizeBytes, contextTokens, { shape }), estimateFrom: shape ? 'model file' : 'file size' });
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
          entry.answers[item.id] = { text: r.text, ttftMs: r.ttftMs, outputTokens: r.outputTokens, decodeMs: r.decodeMs, totalMs: r.totalMs, promptTokensPerSecond: r.promptTokensPerSecond };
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
    if (outOfMemory(e)) return shortOfMemory(config, row, ctx, `Not enough free memory. ${e.message}`, row.estimatedBytes);
    return Object.assign(row, { status: 'failed', reason: e?.message ?? 'It could not be run.' });
  } finally { ctx.context.tokens = BENCH_CONTEXT; }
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

/** The context the model was trained for, when the runtime says. */
async function trainedContext(llama) {
  const meta = await fetch(`${llama.baseUrl}/v1/models`, { headers: llama.authHeaders, signal: AbortSignal.timeout(5000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  return meta?.data?.[0]?.meta?.n_ctx_train ?? null;
}

/** Loads one winner with these settings and measures it. Every answer is cached under the settings used. */
async function measureSettings(config, ctx, settings, { recallTokens }, info) {
  const entry = ctx.cache.entry(await ctx.cacheKey(config, settings.contextTokens, settings));
  const key = `${recallTokens}`;
  if (!entry.measured?.[key]) {
    Object.assign(ctx.context, { tokens: settings.contextTokens, settings });
    try {
      await withModel(config, ctx, entry, async (engine) => {
        info.trained ??= await trainedContext(ctx.llama);
        const answers = []; const m = { correct: null, of: null, recalled: null, ttftMs: null, promptTokensPerSecond: null };
        const chat = async (body, timeoutMs = 300000) => { const r = await ctx.askImpl({ ollama: engine, model: config.model, timeoutMs, signal: ctx.signal, body: { ...body, cache_prompt: false, ...NO_THINKING } }); stopIf(ctx.signal); return r; };
        {
          const scored = {};
          if (ctx.accuracy) {
            for (const item of EVALS.flatMap((e) => itemsOf(e).slice(0, SCREEN_ITEMS))) { const r = await chat(item.request); answers.push(r); scored[item.id] = r.text; }
          }
          const marks = ctx.accuracy ? await ctx.scorer.score(scored) : {};
          m.correct = Object.values(marks).filter(Boolean).length; m.of = Object.keys(marks).length;
          m.correctPerMinute = correctPerMinute({ scores: marks, answers: Object.fromEntries(Object.keys(scored).map((id, i) => [id, answers[i]])) });
          if (ctx.coding) {
            const r = await ctx.runCheck({ task: 'coding', model: config.model, ollama: engine, detect: ctx.detect, sandbox: ctx.sandbox, signal: ctx.signal, extra: NO_THINKING });
            stopIf(ctx.signal);
            if (r.status !== 'not_run') { m.correct += r.passed; m.of += r.total; }
          }
        }
        const same = answers.slice();   // the same questions under every setting, so speed is compared on equal work
        {
          const t0 = Date.now();
          const r = await chat({ temperature: 0, seed: 1234, max_tokens: 24, messages: [{ role: 'user', content: recallPrompt(recallTokens) }] }, 600000);
          m.recalled = /7319/.test(r.text ?? '');
          m.ttftMs = r.ttftMs ?? Date.now() - t0;
          m.promptTokensPerSecond = r.ttftMs > 0 ? Math.round(recallTokens / (r.ttftMs / 1000)) : null;
          answers.push(r);
        }
        const timed = (same.length ? same : answers).filter((a) => a.outputTokens > 1 && a.decodeMs > 0);
        const ms = timed.reduce((s, a) => s + a.decodeMs, 0);
        m.tokensPerSecond = ms > 0 ? Math.round((timed.reduce((s, a) => s + a.outputTokens - 1, 0) / (ms / 1000)) * 10) / 10 : null;
        (entry.measured ??= {})[key] = m;
      });
    } finally { Object.assign(ctx.context, { tokens: BENCH_CONTEXT, settings: null }); }
    const measured = entry.measured?.[key];
    if (measured) Object.assign(measured, { peakRamBytes: entry.peakRamBytes || null, peakVramBytes: entry.peakVramBytes || null, trained: info.trained ?? null });
    ctx.cache.save();
  } else ctx.say('  Already measured; reusing the saved result.');
  info.trained ??= entry.measured[key].trained ?? null;
  return entry.measured[key];
}

/** Stage 2 for every measured winner. Results are written to its row as each setting finishes. */
async function optimiseWinners(winners, ctx, { configs, rowFor, persist }) {
  const best = {};
  const deadline = Date.now() + (ctx.optimiseMs ?? MAX_OPTIMISE_MINUTES * 60000);
  const late = () => Date.now() >= deadline;
  const cancelled = () => Boolean(ctx.signal?.aborted || ctx.halted);
  let lastMs = 0;   // a setting is not started when one as long as the last would run past the limit
  for (const [i, row] of winners.entries()) {
    if (ctx.signal?.aborted || ctx.halted || late()) break;
    const config = configs.find((c) => rowFor(c) === row);
    ctx.say(`\nOptimising ${i + 1}/${winners.length}: ${row.model}`);
    const info = { trained: null };
    const machine = await ctx.detect();
    try {
      const out = await optimiseModel({
        row, machine, shape: await ctx.shapeOf(config),
        trained: () => info.trained,
        measure: async (settings, options) => { ctx.say(`  Trying ${describeSettings(settings)}`); const from = Date.now(); try { return await measureSettings(config, ctx, settings, options, info); } finally { lastMs = Date.now() - from; } },
        stopped: () => cancelled() || Date.now() + lastMs >= deadline,
        cancelled,
        moe: isMoe((await ctx.llama.installedModels()).find((m) => m.name === config.model)?.file),
        onTried: (tried) => { row.configurations = [...tried]; persist(); },
      });
      if (out.settings) best[row.model] = Object.fromEntries(Object.entries(out.settings).map(([task, s]) => [task, { ...s, ...beforeAndAfter(out.tried, s) }]));
    } catch (e) { if (!ctx.signal?.aborted) ctx.say(`  Optimisation stopped: ${e.message}`); }
    persist();
  }
  if (late()) ctx.say(`Optimisation reached its ${MAX_OPTIMISE_MINUTES}-minute limit; what was measured is kept.`);
  return best;
}

/** "speed 30 -> 33 tok/s, memory 1.8 -> 1.7 GB" for what was measured both ways; empty when nothing changed. */
export function changes({ before, after } = {}) {
  if (!before || !after) return '';
  const parts = [['speed', 'tokensPerSecond', (v) => `${v} tok/s`], ['prompt reading', 'promptTokensPerSecond', (v) => `${v} tok/s`], ['memory', 'memoryBytes', (v) => gb(v)], ['context', 'contextTokens', (v) => String(v)]]
    .filter(([, k, f]) => before[k] != null && after[k] != null && f(before[k]) !== f(after[k])).map(([label, k, f]) => `${label} ${f(before[k])} -> ${f(after[k])}`);
  return parts.length ? `\n     Against the default settings: ${parts.join(', ')}` : '';
}

/** The tested settings of each task's winner. */
const taskSettings = (results, best) => Object.fromEntries(Object.entries(recommendations(results)).filter(([, r]) => best[r.row.model]).map(([task, r]) => [task, { model: r.row.model, ...best[r.row.model][task] }]));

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
 * `confirm(question, {defaultYes})` is null when nobody can be asked; then only `yes` approves a download.
 */
export async function runBenchmark({
  configDir, llama = null, ollama = null, detect, sandbox, scorer, say = () => {}, confirm = null, yes = false, download = true, fresh = false, max = DEFAULT_MAX, signal = null, choose = null, onPlan = null, onUpdate = null,
  installRuntime = null, accelerateRuntime = null, gatewayBase = null, fetchImpl = globalThis.fetch, localFetch = globalThis.fetch, rss = processRss, runCheck = runTaskCheck, askImpl = ask,
  runtimeVersion = async () => null, now = () => new Date(), unloadWaitMs = 10000, optimiseMs = null,
  pressure = null, listApps = null, memoryWaitMs = MEMORY_WAIT_MS, memoryPollMs = MEMORY_POLL_MS,
}) {
  const started = Date.now();
  const approve = async (question, options) => (yes ? true : confirm && !signal?.aborted ? confirm(question, options) : false);
  let engine = llama;
  const approveLarge = (e) => approve(`Also download the ${e.backend.toUpperCase()} runtime for your ${e.vendor.toUpperCase()} GPU (about ${gb(e.bytes)})?`);
  if (engine && !engine.binary()) {
    if (installRuntime && await approve('The llama.cpp runtime is not installed. Download the verified build now?')) {
      const r = await installRuntime({ approveLarge });
      if (!r.ok) say(r.message);
    }
    if (!engine.binary()) { say(`llama.cpp is not available, so only Ollama models can be tested.${confirm || yes ? '' : ' Run again with --yes to approve its download.'}`); engine = null; }
  }
  // A CPU-only install gets the GPU build this computer can use; without network access it is measured as it is.
  if (engine && download) await accelerateRuntime?.({ approveLarge }).catch(() => {});
  const machine = await detect();
  const hardware = hardwareOf(machine);
  say(`Computer: ${hardware.cpu ?? hardware.arch}, ${gb(hardware.ramBytes)} RAM${machine.accelerator === 'apple-silicon' ? ' (unified memory)' : ''}. ${describeCompute(machine)} ${gb(memoryBudget(machine).bytes)} free for a model.`);
  say(`Runtimes: ${[engine && 'llama.cpp', ollama && 'Ollama'].filter(Boolean).join(', ') || 'none'}.`);

  const configs = await listConfigurations({ llama: engine, ollama, machine, fetchImpl, max, download, choose, say });
  const missing = configs.filter((c) => !c.installed);
  const total = missing.reduce((s, c) => s + (c.sizeBytes ?? 0), 0);
  const free = missing.length ? (await detect()).disk?.freeBytes : null;
  const need = total + DISK_RESERVE;
  if (configs.length) {
    const minutes = estimateMinutes(machine, configs);
    const rough = hasGpu(machine) || machine.accelerator === 'apple-silicon' ? 'a rough figure, not yet measured on this kind of hardware' : 'on this CPU';
    const rows = [
      ['Models to test', configs.length], ['Fully tested', `the best ${Math.min(finalistsFor(configs.length), configs.length)}, after a short screen of all`],
      ['Already installed', configs.length - missing.length], ['New downloads', missing.length],
      ...(missing.length ? [['Total download', gb(total)], ['Disk needed', `${gb(need)} (${gb(DISK_RESERVE)} kept spare); ${Number.isFinite(free) ? `${gb(free)} free` : 'free space unknown'}`]] : []),
      ['Estimated duration', minutes ? `${minutes} min (${rough}), plus downloads; it can take longer` : 'cannot be estimated'],
    ];
    onPlan?.({
      // Fit and memory are estimates from the file size, made before anything is downloaded or measured.
      models: configs.map((c) => { const { fit, estimatedBytes } = benchPlan(machine, c.sizeBytes, benchContext(machine, c)); return { model: c.model, runtime: c.runtime, quantization: c.quantization ?? null, sizeBytes: c.sizeBytes ?? null, installed: c.installed, why: c.why ?? null, fit, estimatedBytes }; }),
      fullyTested: Math.min(finalistsFor(configs.length), configs.length), installed: configs.length - missing.length, downloads: missing.length,
      downloadBytes: total, neededBytes: missing.length ? need : 0, freeBytes: Number.isFinite(free) ? free : null, minutes,
    });
    say(`\nBenchmark plan\n${rows.map(([k, v]) => `  ${k.padEnd(20)}${v}`).join('\n')}`);
  }
  if (missing.length) {
    say(`\nTo download:\n${missing.map((c) => `  ${c.model} (${gb(c.sizeBytes)})${c.why ? `\n    ${c.why}` : ''}`).join('\n')}`);
    if (Number.isFinite(free) && need > free) say('Not enough disk space, so nothing will be downloaded. Free some space or choose fewer models.');
    // Enter continues: the plan above has said what that downloads. No answer at all is still a no.
    else if (await approve('Continue?', { defaultYes: true })) for (const c of missing) c.approved = true;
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
  const context = { tokens: BENCH_CONTEXT, settings: null };
  let best = {};   // model -> tested settings per task
  // Settings tested by earlier runs stay until the same model is optimised again.
  let earlier = {};
  let finishedBefore = false;   // a saved run with a completed model is only replaced by another that has one
  let last = null;
  try {
    last = JSON.parse(fs.readFileSync(path.join(configDir, 'benchmark.json'), 'utf8'));
    earlier = last.settings ?? {};
    finishedBefore = Boolean(last.results?.some((r) => r.status === 'complete'));
    if (!readHistory(configDir).length && last.testedAt) recordRun(configDir, last);   // a run saved before history was kept
  } catch { /* no earlier run */ }
  const versions = new Map();
  const ctx = {
    llama: engine, ollama, detect, sandbox, scorer, signal, say, rss, runCheck, askImpl, cache, accuracy, coding, context, unloadWaitMs, halted: null,
    reused: false, progress: createProgress({ say }), optimiseMs,
    // Memory, read again at every decision. `roomiest` is the most that has been free for a model during this run.
    short: new Map(), waitLeftMs: memoryWaitMs, pollMs: memoryPollMs, roomiest: memoryBudget(machine).bytes ?? 0,
    async look() { const seen = await detect(); ctx.roomiest = Math.max(ctx.roomiest, memoryBudget(seen).bytes ?? 0); return seen; },
    async critical() { return pressure ? (await pressure().catch(() => null))?.level === 'critical' : false; },
    /** The context whose saved answers already cover these items, or null. */
    async saved(c, items, seen) {
      const contexts = [BENCH_CONTEXT, ...(benchContext(seen, c) === SMALL_CONTEXT ? [SMALL_CONTEXT] : [])];
      for (const contextTokens of contexts) {
        const entry = cache.peek(await ctx.cacheKey(c, contextTokens));
        if (entry && (!coding || entry.coding) && (!accuracy || EVALS.every((e) => itemsOf(e).slice(0, items).every((i) => i.id in entry.answers)))) return { contextTokens };
      }
      return null;
    },
    async shapeOf(c) {
      const file = (await engine.installedModels()).find((m) => m.name.toLowerCase() === c.model.toLowerCase())?.file;
      return file ? modelShape(file) : null;
    },
    /** What exactly was tested, so the run can be repeated and published: the file's hash (Ollama: its digest) and the runtime build. Null where unreadable. */
    async identity(c) {
      if (!versions.has(c.runtime)) versions.set(c.runtime, await runtimeVersion(c.runtime));
      const print = String(await fingerprint(c));
      const hash = print.startsWith('unverified:') ? null : print;
      return { runtimeVersion: versions.get(c.runtime) ?? null, modelHash: hash, modelDigest: hash };
    },
    async cacheKey(c, contextTokens, settings = null) {
      if (!versions.has(c.runtime)) versions.set(c.runtime, await runtimeVersion(c.runtime));
      // Answers given while thinking was on are not reused.
      return [hardwareKey(hardware), ...(c.runtime === 'llama.cpp' && machine.runtimeAcceleration === 'gpu' && machine.backend ? [machine.backend] : []), c.runtime, versions.get(c.runtime), c.model.toLowerCase(), await fingerprint(c), contextTokens, EVAL_VERSION, CHECK_VERSION, ...(c.runtime === 'llama.cpp' ? ['no-thinking'] : []), ...(settings ? [`kv=${settings.kvCache}`, `gpu-layers=${settings.gpuLayers ?? 'auto'}`, `batch=${settings.batchSize ?? 'default'}`, `cpu-moe=${settings.cpuMoe ? 1 : 0}`, 'optimise-2'] : [])];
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
  // A measurement with accuracy scores is not replaced by one without them.
  const scored = (r) => r.status === 'complete' && EVALS.every((e) => r.evals?.[e]?.n > 0);
  const comparable = last?.evalVersion === EVAL_VERSION && last?.checkVersion === CHECK_VERSION && JSON.stringify(hardwareKey(last?.hardware ?? {})) === JSON.stringify(hardwareKey(hardware));
  const before = comparable ? (last.results ?? []).filter((r) => r.status === 'complete') : [];
  const keepsPrevious = () => finishedBefore && (!rankResults(results()).length || (before.some(scored) && !results().some(scored)));
  /**
   * Earlier completed measurements of models this run could not finish: ones it tried, and ones left out because they do not fit
   * now. A changed file under the same name is not the same model.
   */
  const carried = () => before.filter((p) => {
    const row = results().find((r) => sameModel(r, p));
    if (row?.status === 'complete') return false;
    if (row) return row.sizeBytes === p.sizeBytes && (!row.modelHash || row.modelHash === p.modelHash);
    return benchPlan(machine, p.sizeBytes, SMALL_CONTEXT).fit === 'too_large';
  }).map((p) => ({ ...p, earlier: p.earlier ?? last.testedAt }));
  let kept = 0;
  const persist = () => {
    onUpdate?.(results());
    const earlierRows = carried(); kept = earlierRows.length;
    const rows_ = [...results().filter((r) => !earlierRows.some((p) => sameModel(p, r))), ...earlierRows];
    const data = { version: 2, badgrVersion: BADGR_VERSION, mode: 'quick', checkVersion: CHECK_VERSION, evalVersion: EVAL_VERSION, testedAt: at, hardware, results: rows_, optimised: taskSettings(rows_, best), settings: { ...earlier, ...Object.fromEntries(Object.entries(best).map(([m, s]) => [m.toLowerCase(), s])) }, seconds: elapsed(), recommended: Object.fromEntries(Object.entries(recommendations(rows_)).map(([k, v]) => [k, v.row.model])) };
    // History holds what this run measured itself.
    if (results().some((r) => r.evals || r.coding)) recordRun(configDir, { ...data, results: results(), optimised: taskSettings(results(), best), recommended: Object.fromEntries(Object.entries(recommendations(results())).map(([k, v]) => [k, v.row.model])) });
    return keepsPrevious() ? path.join(configDir, 'benchmark.json') : saveResults(configDir, data);
  };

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
    engine?.setPlanner?.(async (m) => ({ ...benchPlan(await detect(), m.sizeBytes, context.tokens, { shape: m.file ? modelShape(m.file) : null, kvCache: context.settings?.kvCache ?? 'f16' }), kvCache: context.settings?.kvCache, gpuLayers: context.settings?.gpuLayers, batchSize: context.settings?.batchSize, cpuMoe: context.settings?.cpuMoe }));

    if ((accuracy || coding) && !ctx.halted) {
      const stopped = () => Boolean(signal?.aborted || ctx.halted);
      /** Every model in turn, then once more those that were short of memory, after it has had a chance to free up. */
      const inTurn = async (list, run) => {
        for (const [i, c] of list.entries()) { if (stopped()) return; await run(c, i); }
        for (const [i, c] of list.entries()) {
          if (stopped()) return;
          if (ctx.short.has(c) && await waitForMemory(c, ctx)) await run(c, i);
        }
      };
      // 1. Screen every candidate on a few items.
      const screen = (list) => inTurn(list, async (c) => {
        say(`\nScreening ${toRun.indexOf(c) + 1}/${toRun.length}: ${c.model} (${c.runtime})`);
        await evaluate(c, rowFor(c), SCREEN_ITEMS, ctx);
        if (rowFor(c).status !== 'screened') say(`  ${describe(rowFor(c))}`);
        persist();
      });
      await screen([...toRun]);
      // Nothing could be tested for lack of memory: look again for smaller models that fit what is free now.
      if (download && engine && ctx.short.size && !toRun.some((c) => rowFor(c).status === 'screened') && !stopped()) {
        const found = await listConfigurations({ llama: engine, ollama, machine: await ctx.look(), fetchImpl, max, download, say });
        const smaller = found.filter((c) => !c.installed && !configs.some((x) => sameModel(x, c)));
        if (smaller.length && await approve(`Download ${smaller.length === 1 ? 'a smaller model' : `${smaller.length} smaller models`} that fit${smaller.length === 1 ? 's' : ''} the memory free now (${gb(smaller.reduce((n, c) => n + (c.sizeBytes ?? 0), 0))})?`, { defaultYes: true })) {
          for (const c of smaller) { c.approved = true; configs.push(c); toRun.push(c); rowFor(c); }
          expectRun(smaller.length, Math.min(finalistCount, smaller.length));
          await screen(smaller);
        }
      }
      // 2. The full subsets for the best few only. The others keep their screening result and are never ranked against these.
      const passedScreen = toRun.filter((c) => rowFor(c).status === 'screened');
      const screenScore = (r) => (Object.values(r.evals ?? {}).reduce((s, e) => s + e.correct, 0) + (r.coding?.passed ?? 0));
      const order = [...passedScreen].sort((a, b) => screenScore(rowFor(b)) - screenScore(rowFor(a)) || bySpeed(rowFor(a), rowFor(b)));
      const finalists = order.slice(0, finalistCount);
      const tried = new Set();
      const finish = async (c, label) => {
        say(`\n${label}: ${c.model} (${c.runtime})`);
        tried.add(c);
        const screened = rowFor(c).status === 'screened';
        const row = await evaluate(c, rowFor(c), full, ctx);
        if (row.status === 'screened' && isComplete(row, ctx)) row.status = 'complete';
        // A screening result stays a screening result when the full evaluation cannot run.
        if (screened && (row.status === 'skipped' || row.status === 'failed')) Object.assign(row, { status: 'screened', reason: `Screened only, the full evaluation did not run: ${row.reason}` });
        say(`  ${describe(row)}`);
        persist();
      };
      await inTurn(finalists, (c, i) => finish(c, `Full evaluation ${i + 1}/${finalists.length}`));
      // A finalist that could not be finished gives its place to the next best screened model.
      for (const c of order.slice(finalists.length)) {
        if (stopped() || passedScreen.filter((x) => rowFor(x).status === 'complete').length >= finalists.length) break;
        await finish(c, `Full evaluation ${finalists.length}/${finalists.length}`);
      }
      for (const c of passedScreen.filter((x) => !tried.has(x))) Object.assign(rowFor(c), { reason: `Screened only: not among the best ${finalistCount}.` });

      // 3. Only the winner: another quantisation, then a longer context.
      const winner = rankResults(results())[0];
      // Another download and full evaluation, so it is asked for; --yes only takes it when the run has room for one more.
      if (winner && accuracy && download && engine && (configs.length < max || (confirm && !yes)) && !signal?.aborted && !ctx.halted) {
        const other = await otherQuantisation({ row: winner, tested: configs, machine: await detect(), fetchImpl });
        if (other && await approve(`Also compare ${other.model} (${gb(other.sizeBytes)} download)?`)) {
          configs.push(other);
          expectRun(1, 1);
          await finish(other, 'Another quantisation');
        }
      }
      const chosen = new Set([rankResults(results())[0], ...Object.values(recommendations(results())).map((r) => r.row)].filter(Boolean));
      // Stage 2: the same weights, other settings. Asked first, with the time it is expected to take.
      // A model that only fits the shorter context has no room for the settings optimisation tries.
      const tunable = [...chosen].filter((r) => r.runtime === 'llama.cpp' && r.contextTokens === BENCH_CONTEXT && Object.values(recommendations(results())).some((x) => x.row === r));
      if (tunable.length && !signal?.aborted && !ctx.halted && await approve(`Optimise ${tunable.length === 1 ? 'the winner' : `the ${tunable.length} winners`} (context, KV cache, GPU/CPU split)? About ${optimiseMinutes(await detect(), tunable)} min, a rough figure; no new setting is started after ${MAX_OPTIMISE_MINUTES} min, and nothing is downloaded.`, { defaultYes: true })) {
        best = await optimiseWinners(tunable, ctx, { configs, rowFor, persist });
      } else {
        for (const row of chosen) {
          if (signal?.aborted || ctx.halted) break;
          await probeContext(row, configs.find((c) => rowFor(c) === row), ctx);
        }
      }
      if ([...chosen].some((r) => r.runtime === 'Ollama')) say('Settings are only optimised for llama.cpp models.');
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    await llama?.stop?.();
    await restore();
  }

  const all = results();
  const files = { results: persist(), keptPrevious: keepsPrevious() };
  files.kept = files.keptPrevious ? 0 : kept;
  // Models still short of memory: say so, and who is using it. Nothing is ever closed here.
  const waiting = configs.filter((c) => ctx.short.has(c));
  if (waiting.length && !signal?.aborted) {
    const apps = (await listApps?.().catch(() => [])) ?? [];
    say(`\n${waiting.length} model${waiting.length === 1 ? '' : 's'} did not run${waiting.length === 1 ? ' in full' : ''} because memory stayed short.${apps.length ? ` Using the most memory now: ${apps.slice(0, 3).map((a) => `${a.name} (${gb(a.bytes)})`).join(', ')}. Badgr closed none of them.` : ''} Close what you do not need and run "badgr benchmark" again; finished answers are reused.`);
  }
  if (rankResults(all).length) {
    const svg = shareSvg(cardProfile(all, { hardware: { ...hardware, accelerator: machine.accelerator }, at, seconds: elapsed(), reused: ctx.reused }));
    files.card = path.join(configDir, 'benchmark-card.svg');
    files.page = path.join(configDir, 'benchmark-card.html');
    fs.writeFileSync(files.card, svg, { mode: 0o600 });
    fs.writeFileSync(files.page, sharePage(svg), { mode: 0o600 });
  }
  return { results: all, optimised: taskSettings(all, best), recommendations: recommendations(all), cancelled: Boolean(signal?.aborted), halted: ctx.halted, accuracy, coding, files, seconds: Math.round((Date.now() - started) / 1000) };
}

export function describe(r) {
  if (r.status === 'skipped' || r.status === 'failed' || r.status === 'cancelled') return `${r.status.toUpperCase()}: ${r.reason}`;
  const acc = Object.keys(LABEL).map((k) => {
    if (k === 'coding') return r.coding ? `${LABEL[k]} ${r.coding.passed}/${r.coding.total}` : `${LABEL[k]} not run`;
    const e = r.evals?.[k];
    return e?.n ? `${LABEL[k]} ${e.correct}/${e.n}` : `${LABEL[k]} not run`;
  }).join(' · ');
  const speed = `${r.tokensPerSecond != null ? `${r.tokensPerSecond} tok/s` : 'speed unavailable'}${r.promptTokensPerSecond != null ? `, ${r.promptTokensPerSecond} tok/s prompt reading` : ''}`;
  const first = r.firstResponseMs != null ? `${(r.firstResponseMs / 1000).toFixed(2)} s first response` : 'latency unavailable';
  const mem = `${r.estimatedBytes != null ? `memory estimated ${gb(r.estimatedBytes)}, measured ` : ''}RAM ${r.peakRamBytes != null ? gb(r.peakRamBytes) : 'unavailable'}, VRAM ${r.peakVramBytes != null ? gb(r.peakVramBytes) : 'unavailable'}`;
  // Only a full evaluation: a screened model answered fewer items, so its rate is not comparable.
  const rate = r.status === 'complete' && r.correctPerMinute != null ? `${r.correctPerMinute} correct answers/min, ` : '';
  const short = r.contextTokens < BENCH_CONTEXT ? `, context ${r.contextTokens} (shortened to fit memory)` : '';
  return `${r.status === 'complete' ? 'COMPLETE' : 'SCREENED ONLY'}: ${acc}\n     ${rate}${speed}, ${first}, ${mem}${short}`;
}

/** The closing report: completed results ranked, then everything else unranked, then the recommendation per task. */
export function report({ results, optimised = {}, recommendations: recs, cancelled, halted, files, seconds }) {
  const ranked = rankResults(results);
  const lines = [halted ? `\n${halted}` : cancelled ? '\nStopped early. Finished results are kept.' : '\nQuick Benchmark results'];
  ranked.forEach((r, i) => lines.push(`  ${i + 1}. ${r.model} (${r.runtime}${r.quantization ? `, ${r.quantization}` : ''})\n     ${describe(r)}`));
  const rest = results.filter((x) => !ranked.includes(x));
  if (rest.length) lines.push('  Not ranked (incomplete):');
  for (const r of rest) lines.push(`  -  ${r.model} (${r.runtime})\n     ${describe(r)}${r.status === 'screened' && r.reason ? `\n     ${r.reason}` : ''}`);
  if (!results.length) lines.push('  No model to test. Download one with "badgr launch <model>", or run again and approve a download.');
  const count = (status) => results.filter((r) => r.status === status).length;
  if (results.length) lines.push(`  ${count('complete')} fully tested, ${count('screened')} screened only, ${count('skipped')} skipped, ${count('failed')} failed${count('cancelled') ? `, ${count('cancelled')} cancelled` : ''}.`);
  lines.push('', 'Recommended on this computer:');
  for (const [task, label] of Object.entries(TASK_NAMES)) {
    const r = recs?.[task];
    if (!r) { lines.push(`  ${label}: none (no completed result good enough)`); continue; }
    const context = r.row.suggestedContext ? `, context ${r.row.suggestedContext} (loads; accuracy measured at ${r.row.contextTokens})` : r.row.contextTokens ? `, context ${r.row.contextTokens}` : '';
    const tuned = optimised[task] ? `\n     Best tested settings: ${describeSettings(optimised[task])}${changes(optimised[task])}` : '';
    lines.push(`  ${label}: ${r.row.model} (${r.row.runtime}${tuned ? '' : context}), ${r.correct}/${r.of}${r.close ? ', too close to separate on this sample' : ''}${tuned}`);
  }
  if (Object.keys(TASK_NAMES).some((t) => !recs?.[t]) && ranked.length) lines.push('No tested model did those tasks well enough. Larger, slower models may: run "badgr bench --select".');
  lines.push(`Evaluated using GSM8K, MMLU and IFEval benchmark subsets with official scoring methods, plus Badgr's sandboxed coding checks (${EVAL_VERSION}: 10 items per dataset, 3 coding checks). Optimised for fast local model comparisons; a gap of one or two items is noise.`);
  if (seconds != null) lines.push(`Took ${seconds < 90 ? `${seconds} s` : `${Math.round(seconds / 60)} min`}.`);
  if (files.keptPrevious) lines.push(`No model was fully measured this time, so your previous results were kept: ${files.results}`);
  else if (files.results) lines.push(`Saved: ${files.results}${files.kept ? ` (includes ${files.kept} earlier result${files.kept === 1 ? '' : 's'} for models that could not be tested this time)` : ''}`);
  if (files.page) lines.push(`Share card: open ${files.page} in a browser and save the image, then post it yourself. Nothing is uploaded.`);
  const next = [5, 10, 20, MAX_LIMIT].find((n) => n > results.length);
  if (next) lines.push(`Want to compare more models? Run "badgr bench --max ${next}".`);
  return lines.join('\n');
}
