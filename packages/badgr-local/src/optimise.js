/**
 * Stage 2 of a benchmark: the measured winners, the same downloaded weights, different llama.cpp settings. One setting changes at
 * a time, in this order: context size, KV cache type, GPU/CPU offload. A change is kept only when it measures better, and a
 * longer context only when a prompt that fills most of it is still answered correctly. Nothing is downloaded.
 */
import fs from 'node:fs';
import { dedicatedGpus, usesGpuCard } from './machine.js';
import { estimateLoadBytes, fitFor, memoryBudget } from './modelVariants.js';
import { MIB } from './units.js';

export const CONTEXT_CHOICES = Object.freeze([16384, 32768, 131072]);
/** Quantised KV caches, the gentlest first; the second is tried only when the first was kept. */
export const KV_CHOICES = Object.freeze(['q8_0', 'q4_0']);
/** The runtime's own batch is 512; a larger one can read a long prompt faster. */
export const BATCH_CHOICES = Object.freeze([1024]);
/** Optimisation starts no new setting after this long. */
export const MAX_OPTIMISE_MINUTES = 20;
export const BASE_SETTINGS = Object.freeze({ contextTokens: 4096, kvCache: 'f16', gpuLayers: null, batchSize: null, cpuMoe: false });

/** A mixture-of-experts model says so in its GGUF header (`<architecture>.expert_count`). */
export function isMoe(file, bytes = 1 << 20) {
  let fd;
  try { fd = fs.openSync(file, 'r'); const b = Buffer.alloc(bytes); return b.subarray(0, fs.readSync(fd, b, 0, bytes, 0)).includes('.expert_count'); } catch { return false; } finally { if (fd !== undefined) fs.closeSync(fd); }
}
/** How much of a context the recall prompt fills. */
const FILL = 0.6;
/** The longest one recall prompt may take to read; a context needing longer is left untested, not recommended. */
export const MAX_RECALL_SECONDS = 90;
/** Assumed, not measured: how much faster a prompt is read than an answer is written. Used only until a real reading exists. */
const READ_FACTOR = 6;
/** Speed or memory must improve by this much for a change to be kept. */
const GAIN = 1.1;
const MEMORY_GAIN = 0.9;
/** A longer context is not worth losing more than this share of the writing speed. */
const SPEED_FLOOR = 0.7;
const CODE = '7319';

/** A prompt of about `tokens` tokens with one fact near its start. */
export function recallPrompt(tokens) {
  const lines = [];
  for (let i = 0, chars = 0; chars < tokens * 3.5; i += 1) {
    const line = `Record ${i}: the crate in bay ${(i * 37) % 911} holds ${(i * 53) % 487} parts.`;
    lines.push(line); chars += line.length + 1;
  }
  lines.splice(Math.floor(lines.length / 10), 0, `Important: the access code for the north gate is ${CODE}.`);
  return `${lines.join('\n')}\n\nWhat is the access code for the north gate? Reply with the number only.`;
}

/** The contexts worth trying: above the baseline, within the model's training limit (when known) and comfortably in memory. */
export function contextChoices(machine, sizeBytes, trained = null, shape = null) {
  const budget = memoryBudget(machine);
  return CONTEXT_CHOICES.filter((c) => (!trained || c <= trained) && fitFor(estimateLoadBytes(sizeBytes, c, { shape }), budget) === 'fits');
}

/**
 * Other offloads to compare with llama.cpp's automatic one, only where a GPU cannot hold the whole model comfortably: every
 * layer and, when the file says how many it has, three quarters and half of them.
 */
export function offloadChoices(machine, sizeBytes, contextTokens, shape = null) {
  if (!usesGpuCard(machine)) return [];
  const free = Math.max(0, ...dedicatedGpus(machine).map((g) => ((g.memoryTotalMb ?? 0) - (g.memoryUsedMb ?? 0)) * MIB));
  return estimateLoadBytes(sizeBytes, contextTokens, { shape }) > free * 0.85 ? [999, ...(shape ? [Math.ceil(shape.layers * 0.75), Math.ceil(shape.layers / 2)] : [])] : [];
}

/** Rough minutes for stage 2 over these rows, from the speed stage 1 measured. Every setting answers the same questions. */
export function optimiseMinutes(machine, rows) {
  let seconds = 0;
  for (const row of rows) {
    const speed = row.tokensPerSecond || 5;
    const answers = (12 * 200) / speed + 30;
    const read = (c) => (c * FILL) / (speed * READ_FACTOR);
    const usual = answers + read(BASE_SETTINGS.contextTokens);
    seconds += usual * (1 + KV_CHOICES.length + BATCH_CHOICES.length + offloadChoices(machine, row.sizeBytes, BASE_SETTINGS.contextTokens).length);
    for (const c of contextChoices(machine, row.sizeBytes)) {
      if (read(c) > MAX_RECALL_SECONDS) break;
      seconds += read(c) + answers;
    }
  }
  return Math.max(1, Math.round(seconds / 60));
}

const same = (a, b) => a.contextTokens === b.contextTokens && a.kvCache === b.kvCache && a.gpuLayers === b.gpuLayers && (a.batchSize ?? null) === (b.batchSize ?? null) && Boolean(a.cpuMoe) === Boolean(b.cpuMoe);
export const describeSettings = (s) => `context ${s.contextTokens}, KV cache ${s.kvCache}, ${s.gpuLayers == null ? 'automatic GPU/CPU split' : s.gpuLayers >= 999 ? 'all layers on the GPU' : `${s.gpuLayers} layers on the GPU`}${s.batchSize ? `, batch ${s.batchSize}` : ''}${s.cpuMoe ? ', expert weights on the CPU' : ''}`;

/** The measured baseline and the measured result for the chosen settings, for a before-and-after. */
export function beforeAndAfter(tried, settings) {
  const figures = (r) => (r ? { contextTokens: r.contextTokens, tokensPerSecond: r.tokensPerSecond ?? null, promptTokensPerSecond: r.promptTokensPerSecond ?? null, memoryBytes: (r.peakRamBytes ?? 0) + (r.peakVramBytes ?? 0) || null } : null);
  return { before: figures(tried.find((r) => r.status === 'measured' && same(r, BASE_SETTINGS))), after: figures(tried.find((r) => r.status === 'measured' && same(r, settings))) };
}

/**
 * Tries the settings for one winner. `measure(settings, {recallTokens})` loads the model with them, asks the same questions every
 * time and returns {tokensPerSecond, ttftMs, promptTokensPerSecond, peakRamBytes, peakVramBytes, recalled, correct, of}; it throws
 * when the settings cannot be run. A setting is kept only if it answers no worse than the defaults, and only settings that were
 * measured exactly as written are ever returned. Returns every attempt and the settings kept for long work and everyday questions.
 */
export async function optimiseModel({ row, machine, shape = null, trained = () => null, measure, moe = false, stopped = () => false, cancelled = () => false, onTried = () => {} }) {
  const tried = [];
  const attempt = async (settings, recallTokens = Math.floor(settings.contextTokens * FILL)) => {
    let result;
    try {
      const m = await measure(settings, { recallTokens });
      result = { ...settings, status: 'measured', ...m };
    } catch (e) {
      if (cancelled()) throw e;   // a time limit is not a cancel: what was measured still counts
      result = { ...settings, status: 'failed', reason: e?.message ?? 'It could not be run.' };
    }
    tried.push(result); onTried(tried);
    return result;
  };
  const passed = [];   // contexts that answered the long prompt

  const base = await attempt(BASE_SETTINGS);
  if (base.status !== 'measured') return { tried, settings: null };
  if (base.recalled) passed.push(base);
  /** Measured, remembered the long prompt, and got at least as many of the same questions right as the defaults. */
  const acceptable = (r) => r.status === 'measured' && r.recalled && r.of === base.of && r.correct >= base.correct;
  const faster = (r, than) => (r.tokensPerSecond ?? 0) >= (than.tokensPerSecond ?? 0) * GAIN;

  let readSpeed = base.promptTokensPerSecond || (base.tokensPerSecond || 5) * READ_FACTOR;
  for (const contextTokens of contextChoices(machine, row.sizeBytes, trained(), shape)) {
    if (stopped()) break;
    const settings = { ...BASE_SETTINGS, contextTokens };
    if ((contextTokens * FILL) / readSpeed > MAX_RECALL_SECONDS) { tried.push({ ...settings, status: 'skipped', reason: 'Too slow to check on this computer.' }); onTried(tried); break; }
    const r = await attempt(settings);
    if (!acceptable(r) || (r.tokensPerSecond ?? 0) < (base.tokensPerSecond ?? 0) * SPEED_FLOOR) break;
    passed.push(r);
    readSpeed = r.promptTokensPerSecond || readSpeed;
  }
  if (!passed.length) return { tried, settings: null };
  const settingsOf = (r) => ({ contextTokens: r.contextTokens, kvCache: r.kvCache, gpuLayers: r.gpuLayers, batchSize: r.batchSize ?? null, cpuMoe: Boolean(r.cpuMoe) });
  let kept = passed.at(-1);

  const memory = (x) => (x.peakVramBytes ?? 0) + (x.peakRamBytes ?? 0);
  for (const kvCache of KV_CHOICES) {
    if (stopped()) break;
    const r = await attempt({ ...settingsOf(kept), kvCache });
    // A quantised cache changes answers, so without questions to check them it is not adopted.
    if (!(acceptable(r) && r.of > 0 && ((memory(r) > 0 && memory(r) <= memory(kept) * MEMORY_GAIN) || faster(r, kept)))) break;
    kept = r;
  }

  for (const gpuLayers of offloadChoices(machine, row.sizeBytes, kept.contextTokens, shape)) {
    if (stopped()) break;
    const r = await attempt({ ...settingsOf(kept), gpuLayers });
    if (acceptable(r) && faster(r, kept)) kept = r;
  }

  // Expert weights on the CPU: only for a mixture-of-experts model the GPU cannot hold.
  if (moe && !stopped() && offloadChoices(machine, row.sizeBytes, kept.contextTokens, shape).length) {
    const r = await attempt({ ...settingsOf(kept), cpuMoe: true, gpuLayers: 999 });
    if (acceptable(r) && faster(r, kept)) kept = r;
  }

  // Batch size changes how fast a long prompt is read, so that is what it has to improve.
  for (const batchSize of BATCH_CHOICES) {
    if (stopped()) break;
    if ((kept.contextTokens * FILL) / readSpeed > MAX_RECALL_SECONDS) break;
    const r = await attempt({ ...settingsOf(kept), batchSize });
    if (acceptable(r) && kept.promptTokensPerSecond && (r.promptTokensPerSecond ?? 0) >= kept.promptTokensPerSecond * GAIN && (r.tokensPerSecond ?? 0) >= (kept.tokensPerSecond ?? 0) * 0.95) kept = r;
  }

  const long = settingsOf(kept);
  // Everyday questions do not need the longest window: the settings measured at the largest context up to 32K, exactly as measured.
  const short = kept.contextTokens <= 32768 ? kept : [...passed].reverse().find((r) => r.contextTokens <= 32768) ?? kept;
  return { tried, settings: { coding: long, reasoning: settingsOf(short), general: settingsOf(short) } };
}
