/**
 * Hardware-aware model choice. Sizes come from Ollama's own public registry (tag list and manifests), memory from
 * Badgr Local's machine detection. Nothing is guessed: when either side cannot be read the answer is "unknown".
 * Downloading is Ollama's own pull; Badgr Local never quantises, converts or trains anything.
 */
import { estimateMemoryBytes } from './ollama.js';
import { kvBytes } from './gguf.js';
import { GIB, MIB, gb } from './units.js';
import { dedicatedGpus, usesGpuCard } from './machine.js';

const REGISTRY = 'https://registry.ollama.ai';
const FAMILY = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const TAG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const MAX_TAGS = 40;
const MANIFEST = 'application/vnd.docker.distribution.manifest.v2+json';



/**
 * Memory kept for the operating system and the user's other apps: 10% of the machine, from 1 GB to 6 GB. It stays above the
 * memory guard's low-memory floor, so filling the budget does not by itself set off the warning.
 */
export const reserveBytes = (totalBytes) => Math.max(GIB, Math.min(0.1 * (totalBytes ?? 0), 6 * GIB));

/**
 * {bytes, basis}: the memory a model may use right now. It is what is AVAILABLE (free plus reclaimable), not what is installed,
 * minus a reserve for the OS and other apps. basis is 'gpu' (free VRAM of the best graphics card), 'unified' (Apple silicon, at most
 * 75% of the machine), 'ram' (CPU only) or null when memory cannot be read. A graphics card counts only when the installed llama-server
 * can use it (`machine.runtimeAcceleration === 'gpu'`); then the budget is the larger of free VRAM and available RAM (layers that do not
 * fit the card run on the CPU). With a CPU-only runtime the model runs in RAM, so RAM is the budget.
 */
export function memoryBudget(machine) {
  const total = machine?.memory?.totalBytes ?? null;
  const avail = machine?.memory?.availableBytes ?? machine?.memory?.freeBytes ?? total;
  const ram = total === null || avail === null ? null : Math.max(0, Math.min(avail, total) - reserveBytes(total));
  // A GPU only counts when the runtime can use it. Unknown counts as CPU: the cautious answer. Built-in graphics share RAM.
  if (usesGpuCard(machine)) {
    const freeVram = Math.max(0, ...dedicatedGpus(machine).map((g) => (Number.isFinite(g.memoryTotalMb) ? Math.max(0, g.memoryTotalMb - (g.memoryUsedMb ?? 0)) : 0)));
    const vram = freeVram > 0 ? Math.max(0, freeVram * MIB - 0.5 * GIB) : null;
    if (vram === null && ram === null) return { bytes: null, basis: null };
    return (vram ?? 0) >= (ram ?? 0) ? { bytes: Math.round(vram), basis: 'gpu' } : { bytes: Math.round(ram), basis: 'ram' };
  }
  if (ram === null) return { bytes: null, basis: null };
  return machine?.accelerator === 'apple-silicon' ? { bytes: Math.max(0, Math.round(Math.min(ram, total * 0.75 - reserveBytes(total)))), basis: 'unified' } : { bytes: Math.round(ram), basis: 'ram' };
}

/** Context sizes tried from the largest. 16384 leaves room for tool schemas, search results and an answer; 2048 is the floor. */
export const CONTEXT_STEPS = Object.freeze([16384, 8192, 4096, 2048]);

/** Estimated KV cache for `contextTokens`: about 16 KiB per token per GB of weights (never below 12 KiB), a deliberately cautious figure. */
export const kvCacheBytes = (sizeBytes, contextTokens) => Math.round(contextTokens * Math.max(12 * 1024, 16 * 1024 * ((sizeBytes ?? 0) / GIB)));

/** Everything a running model holds: weights with their own overhead, the context cache and llama.cpp's compute buffers. */
export const estimateLoadBytes = (sizeBytes, contextTokens, { shape = null, kvCache = 'f16' } = {}) => (sizeBytes ? Math.round(sizeBytes * 1.1 + (kvBytes(shape, contextTokens, kvCache) ?? kvCacheBytes(sizeBytes, contextTokens)) + 256 * MIB) : null);

/** "350 MB" or "1.4 GB": small amounts would otherwise all read as "0.3 GB". */
export const memoryText = (bytes) => (bytes < GIB ? `${Math.ceil(bytes / MIB)} MB` : gb(bytes));

/**
 * Why nothing can run here and how much more memory it would take. `smallest` is the least demanding model that was found
 * ({name, estimatedBytes}). When less than the reserve is available, the shortfall includes what is missing from the reserve.
 */
export function noFitMessage(machine, smallest, { searched = true } = {}) {
  const budget = memoryBudget(machine);
  const total = machine?.memory?.totalBytes ?? 0;
  const available = machine?.memory?.availableBytes ?? machine?.memory?.freeBytes ?? total;
  const free = budget.bytes ?? 0;
  const short = smallest.estimatedBytes - free + (free > 0 ? 0 : Math.max(0, reserveBytes(total) - available));
  const head = `${searched ? `No model fits this computer safely. The smallest one found, ${smallest.name},` : smallest.name} needs about ${memoryText(smallest.estimatedBytes)}, and ${free > 0 ? `${memoryText(free)} is free for a model` : 'no memory is free for a model after the safety reserve'}`;
  return short > 0 ? `${head}: about ${memoryText(short)} more memory is needed.` : `${head}. It was left out for another reason, such as free disk space or run time.`;
}

/**
 * How to start one model on this computer right now: the largest context that fits comfortably, else the smallest if the model
 * only just fits. {fit: 'fits'|'tight'|'too_large'|'unknown', contextTokens, estimatedBytes, budget}. Unknown memory or size
 * gives fit 'unknown' with the default context, so a computer that cannot be measured is never blocked.
 */
export function planModel(machine, sizeBytes, shape = null) {
  const estimate = (contextTokens) => estimateLoadBytes(sizeBytes, contextTokens, { shape });
  const budget = memoryBudget(machine);
  if (sizeBytes && budget.bytes !== null && budget.bytes <= 0) return { fit: 'too_large', contextTokens: CONTEXT_STEPS[CONTEXT_STEPS.length - 1], estimatedBytes: estimate(CONTEXT_STEPS[CONTEXT_STEPS.length - 1]), budget };   // nothing is free: nothing fits
  if (!sizeBytes || !Number.isFinite(budget.bytes)) return { fit: 'unknown', contextTokens: CONTEXT_STEPS[0], estimatedBytes: estimate(CONTEXT_STEPS[0]), budget };
  for (const contextTokens of CONTEXT_STEPS) {
    const estimatedBytes = estimate(contextTokens);
    if (fitFor(estimatedBytes, budget) === 'fits') return { fit: 'fits', contextTokens, estimatedBytes, budget };
  }
  const floor = CONTEXT_STEPS[CONTEXT_STEPS.length - 1];
  const estimatedBytes = estimate(floor);
  return { fit: fitFor(estimatedBytes, budget), contextTokens: floor, estimatedBytes, budget };
}

/** Indicative model size (billions of parameters) for a computer's TOTAL memory. A starting preference, never a promise it fits. */
export function preferredParams(totalBytes) {
  const gb = (totalBytes ?? 0) / GIB;
  if (gb >= 120) return { min: 32, max: 70 };
  if (gb >= 60) return { min: 14, max: 32 };
  if (gb >= 30) return { min: 7, max: 14 };
  if (gb >= 15) return { min: 3, max: 7 };
  if (gb >= 7) return { min: 1, max: 3 };
  return { min: 0.5, max: 1 };
}

/** 'fits' (under 85% of the budget), 'tight' (under 100%), 'too_large', or 'unknown'. */
export function fitFor(estimatedBytes, budget) {
  if (!Number.isFinite(estimatedBytes) || !Number.isFinite(budget?.bytes) || budget.bytes <= 0) return 'unknown';
  return estimatedBytes <= budget.bytes * 0.85 ? 'fits' : estimatedBytes <= budget.bytes ? 'tight' : 'too_large';
}

export function quantFromTag(tag) {
  return /(?:^|[-_])((?:i?q\d(?:_[0-9a-z]+)*)|fp16|f16|bf16|fp8|int\d)(?:$|[-_])/i.exec(tag)?.[1]?.toUpperCase() ?? null;
}

export class RegistryError extends Error {}

async function getJson(fetchImpl, url, accept) {
  let res;
  try { res = await fetchImpl(url, { headers: { accept }, signal: AbortSignal.timeout(8000) }); } catch { throw new RegistryError('The Ollama model list could not be reached.'); }
  if (res.status === 404) throw new RegistryError('No such model in the Ollama library.');
  if (!res.ok) throw new RegistryError(`The Ollama model list answered with HTTP ${res.status}.`);
  return res.json().catch(() => { throw new RegistryError('The Ollama model list returned an unexpected response.'); });
}

const pathFor = (family) => (family.includes('/') ? family : `library/${family}`);

export async function tagSize(family, tag, fetchImpl = globalThis.fetch) {
  const m = await getJson(fetchImpl, `${REGISTRY}/v2/${pathFor(family)}/manifests/${tag}`, MANIFEST);
  const layers = [m.config, ...(Array.isArray(m.layers) ? m.layers : [])];
  const total = layers.reduce((n, l) => n + (Number.isFinite(l?.size) ? l.size : 0), 0);
  return total > 0 ? total : null;
}

/** Variants of one model family with real download sizes. Throws RegistryError when the list cannot be read. */
export async function listVariants(family, { budget, installed = [], fetchImpl = globalThis.fetch } = {}) {
  if (!FAMILY.test(family.replace(/^[^/]+\//, ''))) throw new RegistryError('Enter a model name such as llama3.2.');
  const tags = (await getJson(fetchImpl, `${REGISTRY}/v2/${pathFor(family)}/tags/list`, 'application/json')).tags;
  if (!Array.isArray(tags)) throw new RegistryError('The Ollama model list returned an unexpected response.');
  const picked = tags.filter((t) => typeof t === 'string' && TAG.test(t)).slice(0, MAX_TAGS);
  const rows = [];
  for (let i = 0; i < picked.length; i += 8) {
    rows.push(...(await Promise.all(picked.slice(i, i + 8).map(async (tag) => {
      const sizeBytes = await tagSize(family, tag, fetchImpl).catch(() => null);
      const estimatedMemoryBytes = estimateMemoryBytes(sizeBytes);
      return { name: `${family}:${tag}`, tag, quantization: quantFromTag(tag), sizeBytes, estimatedMemoryBytes, fit: fitFor(estimatedMemoryBytes, budget), installed: installed.includes(`${family}:${tag}`) };
    }))));
  }
  return rows.sort((a, b) => (a.sizeBytes ?? Infinity) - (b.sizeBytes ?? Infinity));
}
