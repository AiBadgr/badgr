/**
 * Recommends Hugging Face GGUF models that fit THIS computer. The candidate repositories are a short list of well known
 * instruct models; their file sizes come live from Hugging Face and fit comes from the detected hardware (memory available
 * right now, the context cache and runtime overhead included), so nothing here is a stored result. Tool-use confidence is the
 * measured level from modelSupport.js.
 *
 * Ranking starts from an indicative size for the computer's total memory (4 GB: 0.5-1B, 8 GB: 1-3B, 16 GB: 3-7B, 32 GB: 7-14B,
 * 64 GB: 14-32B, 128 GB+: 32-70B). That is a preference, never a promise: a model is only offered when it fits what is free now.
 */
import { listHfVariants } from './hfModels.js';
import { discoverModels } from './discover.js';
import { memoryBudget, planModel, preferredParams } from './modelVariants.js';
import { toolSupport } from './modelSupport.js';
import { dedicatedGpus } from './machine.js';

export const CANDIDATE_REPOS = Object.freeze([
  { repo: 'bartowski/Llama-3.3-70B-Instruct-GGUF', title: 'Llama 3.3 70B Instruct', params: 70 },
  { repo: 'bartowski/Qwen2.5-32B-Instruct-GGUF', title: 'Qwen2.5 32B Instruct', params: 32 },
  { repo: 'bartowski/Qwen2.5-14B-Instruct-GGUF', title: 'Qwen2.5 14B Instruct', params: 14 },
  { repo: 'bartowski/Qwen2.5-7B-Instruct-GGUF', title: 'Qwen2.5 7B Instruct', params: 7 },
  { repo: 'Qwen/Qwen2.5-3B-Instruct-GGUF', title: 'Qwen2.5 3B Instruct', params: 3 },
  { repo: 'Qwen/Qwen2.5-1.5B-Instruct-GGUF', title: 'Qwen2.5 1.5B Instruct', params: 1.5 },
  { repo: 'Qwen/Qwen2.5-0.5B-Instruct-GGUF', title: 'Qwen2.5 0.5B Instruct', params: 0.5 },
]);
/** Coding: the same sizes of Qwen2.5-Coder. Used when the person says they want to write code. */
export const CODING_CANDIDATE_REPOS = Object.freeze([
  { repo: 'bartowski/Qwen2.5-Coder-32B-Instruct-GGUF', title: 'Qwen2.5 Coder 32B Instruct', params: 32 },
  { repo: 'bartowski/Qwen2.5-Coder-14B-Instruct-GGUF', title: 'Qwen2.5 Coder 14B Instruct', params: 14 },
  { repo: 'bartowski/Qwen2.5-Coder-7B-Instruct-GGUF', title: 'Qwen2.5 Coder 7B Instruct', params: 7 },
  { repo: 'Qwen/Qwen2.5-Coder-3B-Instruct-GGUF', title: 'Qwen2.5 Coder 3B Instruct', params: 3 },
  { repo: 'Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF', title: 'Qwen2.5 Coder 1.5B Instruct', params: 1.5 },
  { repo: 'Qwen/Qwen2.5-Coder-0.5B-Instruct-GGUF', title: 'Qwen2.5 Coder 0.5B Instruct', params: 0.5 },
]);
// The quantisation is chosen per computer: the usual 4-bit file, and a slightly smaller one only if that is what makes the model fit.
const QUANT_ORDER = ['Q4_K_M', 'Q4_K_S', 'Q3_K_M'];
const SMALL_OFFERS = 3;
const RANK = { verified: 0, unverified: 1, not_recommended: 2 };

export async function recommendModels({ machine, installed = [], fetchImpl = globalThis.fetch, candidates = CANDIDATE_REPOS, preferInstalled = false, supports }) {
  const budget = memoryBudget(machine);
  const settled = await Promise.allSettled(candidates.map((c) => listHfVariants(`hf.co/${c.repo}`, { budget, installed: installed.map((m) => m.name), fetchImpl })));
  const out = [];
  settled.forEach((r, i) => {
    if (r.status !== 'fulfilled') return;
    const options = QUANT_ORDER.map((q) => r.value.variants.find((x) => x.quantization.toUpperCase() === q)).filter(Boolean).map((v) => ({ v, plan: planModel(machine, v.sizeBytes) }));
    const pick = options.find((o) => o.plan.fit === 'fits') ?? options.find((o) => o.plan.fit !== 'too_large') ?? options[0] ?? (() => { const v = r.value.variants.find((x) => x.name === r.value.recommended); return v ? { v, plan: planModel(machine, v.sizeBytes) } : null; })();
    if (!pick || pick.plan.fit === 'too_large') return;
    const { v, plan } = pick;
    out.push({ title: candidates[i].title, params: candidates[i].params ?? null, name: v.name, quantization: v.quantization, sizeBytes: v.sizeBytes, estimatedMemoryBytes: plan.estimatedBytes, contextTokens: plan.contextTokens, fit: plan.fit, installed: v.installed, toolSupport: toolSupport(v.name) });
  });
  // Best first: a comfortable fit before a tight one, then models inside the preferred size band for this computer (the larger the better), then smaller ones, then larger
  // ones. Within a size, models verified for tools come first.
  // The preferred band follows the memory a model can really use: the larger of system memory and the GPU's own memory.
  const vram = Math.max(0, ...dedicatedGpus(machine).map((g) => (g.memoryTotalMb ?? 0) * 1024 ** 2));
  const band = preferredParams(Math.max(machine?.memory?.totalBytes ?? 0, vram));
  const zone = (m) => (m.params === null || (m.params >= band.min && m.params <= band.max) ? 0 : m.params < band.min ? 1 : 2);
  out.sort((a, b) => (a.fit === 'tight') - (b.fit === 'tight') || (preferInstalled ? Number(b.installed) - Number(a.installed) : 0) || zone(a) - zone(b) || (zone(a) === 2 ? (a.params ?? 0) - (b.params ?? 0) : (b.params ?? 0) - (a.params ?? 0)) || RANK[a.toolSupport.level] - RANK[b.toolSupport.level] || (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0));
  let reachable = settled.some((r) => r.status === 'fulfilled');
  // None of the usual models fits: search for smaller ones before giving up. Only for the usual lists, so a restricted
  // choice (uncensored mode) is never widened.
  let smallest = null;
  if (!out.length && (candidates === CANDIDATE_REPOS || candidates === CODING_CANDIDATE_REPOS)) {
    const found = await discoverModels({ machine, count: SMALL_OFFERS, exclude: installed.map((m) => m.name), fetchImpl, supports });
    smallest = found.smallest ?? null;
    reachable ||= !found.offline;
    for (const m of found.models) {
      const plan = planModel(machine, m.sizeBytes);
      if (plan.fit !== 'too_large') out.push({ title: m.name.replace(/^hf\.co\/[^/]+\//, '').replace(/-GGUF(?=:)/i, ''), params: null, name: m.name, quantization: m.quantization, sizeBytes: m.sizeBytes, estimatedMemoryBytes: plan.estimatedBytes, contextTokens: plan.contextTokens, fit: plan.fit, installed: false, toolSupport: toolSupport(m.name) });
    }
  }
  return { budget, models: out.map((m, i) => ({ ...m, recommended: i === 0 })), offline: !reachable, ...(smallest && !out.length ? { smallest } : {}) };
}
