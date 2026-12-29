/**
 * Which models `badgr benchmark` offers to download. Nothing here names a model: candidates come from the public Hugging Face
 * GGUF listing (the source Badgr's own model catalogue is synced from; the catalogue publishes no file sizes, architectures or
 * quantisations, so it cannot answer this). Every candidate is filtered by what this computer and its llama.cpp build can run,
 * grouped by the model it quantises, and ordered by WEIGHTS. That order only decides what is worth measuring; the local benchmark
 * decides what is best.
 */
import { dedicatedGpus, usesGpuCard } from './machine.js';
import { listHfVariants, parseHfRef } from './hfModels.js';
import { HUB, paramsOf, fetchListing } from './hfListing.js';
import { memoryBudget, estimateLoadBytes, fitFor } from './modelVariants.js';
import { GIB, MIB } from './units.js';

const EXPAND = ['gguf', 'likes', 'downloads', 'tags', 'createdAt', 'pipeline_tag', 'gated', 'private'].map((f) => `expand[]=${f}`).join('&');
const QUANT_ORDER = ['Q4_K_M', 'Q4_K_S', 'Q4_0', 'Q3_K_M'];
/** Smaller files, tried only when no usual quantisation fits. Ordered by how much quality each one gives up. */
export const LOW_QUANTS = Object.freeze(['Q3_K_S', 'Q3_K_XS', 'IQ4_XS', 'IQ3_M', 'IQ3_XS', 'Q2_K', 'Q2_K_L', 'IQ2_M', 'IQ2_XS']);
/** The shortest context a benchmark runs at: its longest question and answer still fit. */
export const SMALL_CONTEXT = 2048;
/** Extra context cache per token allowed for in a tight fit (SmolLM2 135M needs about this much more than the size suggests). */
const UNSEEN_KV_PER_TOKEN = 12 * 1024;
/** How many models the search for small ones opens: the strongest, and the smallest whatever their popularity. */
const SMALL_TRIES = 32;
const SMALLEST_TRIES = 16;
/** What each further compromise (a smaller file, then a shorter context) costs on the 0 to 100 rating. */
const STEP_COST = 8;
const CHAT_PIPELINES = new Set([undefined, null, 'text-generation', 'image-text-to-text', 'any-to-any']);
/** Behaviour-modified, partial (adapter, speculative draft) and non-chat files: none is a general model to recommend. */
const MODIFIED = /uncensor|abliterat|obliterat|heretic|refusal|unfiltered|for-testing|nsfw|role-?play|persona|\blora\b|adapter|controlvector|embed|rerank|dflash|speculative|\bdraft/i;
const CODING = /(?<!en|de|uni|trans)cod(?:e|er|ing)(?![a-z])/i;
const REASONING = /reason|think|math/i;
/** The longest a full evaluation of one downloaded model should take on a CPU. */
export const MAX_CPU_MINUTES = 22;
/** Smallest memory a parameter takes in the quantisations offered, in bytes. */
const BYTES_PER_PARAM = 0.45;
const CONTEXT = 4096;
const TRIES_PER_CATEGORY = 10;
/** How far behind the strongest (out of 100) a model of a new family may score and still be preferred to another of the same family. */
const VARIETY_MARGIN = 10;
/** How many of one family are offered while enough other candidates exist. */
const PER_FAMILY = 2;
/** Offers below this many lift the family limit rather than leave a computer short. */
const LEAST = 3;
/** Billions of parameters below which a model rarely does real work. Smaller ones are offered only when nothing larger fits. */
export const USEFUL_PARAMS = 1.5;
/** The smallest file a time limit may force: about a 2B model, so a slow computer is offered something that can be used. */
const USEFUL_GIB = 1.3;
/** Disk left free beside downloaded models. */
export const DISK_RESERVE = 2 * GIB;
/** How candidates are ordered, after the compatibility filters. Starting points, not validated against benchmark outcomes. */
export const WEIGHTS = Object.freeze({ benchmarks: 30, hardware: 25, downloads: 20, task: 15, recent: 10 });
/** How many of each category have their original model's published scores looked up. */
const SHORTLIST = 10;
/** What a loaded model holds besides its weights (compute buffers and a small context cache). */
const OVERHEAD = 320 * MIB;

export const CATEGORIES = Object.freeze(['general', 'coding', 'reasoning', 'lightweight']);

export const hasGpu = usesGpuCard;
const cpuRate = (machine) => 12 * Math.sqrt(4 / (machine.cpu?.cores ?? 4));   // minutes per GiB, from a 4-core Quick run (about 13 min for 1.4 GB); scaling by cores is assumed
/** Assumed, not measured: a GPU holding the whole model, and Apple silicon. Replace with measurements when there are some. */
const GPU_RATE = 0.75;
const APPLE_RATE = 1.5;

const freeVramBytes = (machine) => Math.max(0, ...dedicatedGpus(machine).map((g) => ((g.memoryTotalMb ?? 0) - (g.memoryUsedMb ?? 0)) * MIB));

/** Rough minutes to evaluate one model in full here, or null when its size is unknown. Only the CPU rate has been measured. */
export function modelMinutes(machine, sizeBytes) {
  if (!sizeBytes) return null;
  const inVram = hasGpu(machine) && estimateLoadBytes(sizeBytes, CONTEXT) <= freeVramBytes(machine);
  const rate = machine.accelerator === 'apple-silicon' ? APPLE_RATE : inVram ? GPU_RATE : cpuRate(machine);
  return Math.max(1, Math.round(rate * (sizeBytes / GIB)));
}

/**
 * The longest one model may take so that a run of `count` models ends near its target: every model is screened (about a third of
 * a full evaluation) and `finalists` are then evaluated in full. Never below the time for a USEFUL_GIB file, so a slow
 * computer runs past the target instead of being offered models too small to use.
 */
export function minutesPerModel(machine, { budget, count, finalists }) {
  return Math.min(MAX_CPU_MINUTES, Math.max(cpuRate(machine) * USEFUL_GIB, budget / (0.36 * count + 0.64 * Math.min(finalists, count))));
}

/**
 * Why a file of this size is not practical here, or null when it is. With `maxMinutes` the time limit holds on every computer;
 * without it, only work done on the CPU is limited.
 */
export function impractical(machine, sizeBytes, maxMinutes = null, { contextTokens = CONTEXT, allowTight = false } = {}) {
  const estimate = estimateLoadBytes(sizeBytes, contextTokens);
  const budget = memoryBudget(machine);
  let fit = fitFor(estimate, budget);
  // Before download the file's real context cache is unknown, and some small models need more than assumed. A tight fit has
  // to leave room for that, so nothing is downloaded only to be refused when it starts.
  if (fit === 'tight' && estimate + contextTokens * UNSEEN_KV_PER_TOKEN > budget.bytes) fit = 'too_large';
  if (fit !== 'fits' && !(allowTight && fit === 'tight')) return fit === 'unknown' && memoryBudget(machine).bytes === null ? null : 'memory';
  const disk = machine.disk?.freeBytes;
  if (Number.isFinite(disk) && sizeBytes + DISK_RESERVE > disk) return 'disk';
  const inVram = hasGpu(machine) && estimate <= freeVramBytes(machine);
  if (maxMinutes === null && (inVram || machine.accelerator === 'apple-silicon')) return null;
  const rate = machine.accelerator === 'apple-silicon' ? APPLE_RATE : inVram ? GPU_RATE : cpuRate(machine);
  return rate * (sizeBytes / GIB) > (maxMinutes ?? MAX_CPU_MINUTES) ? 'time' : null;
}

/** The largest model (billions of parameters) worth asking Hugging Face for. */
export function maxParams(machine, maxMinutes = null) {
  const free = memoryBudget(machine).bytes;
  let bytes = free === null ? 8 * GIB : free * 0.85 - OVERHEAD;
  if (maxMinutes !== null) {
    const rate = machine.accelerator === 'apple-silicon' ? APPLE_RATE : hasGpu(machine) && freeVramBytes(machine) ? GPU_RATE : cpuRate(machine);
    bytes = Math.min(bytes, (maxMinutes / rate) * GIB);
  } else if (machine.accelerator !== 'apple-silicon') {
    const timed = (MAX_CPU_MINUTES / cpuRate(machine)) * GIB;
    bytes = Math.min(bytes, hasGpu(machine) ? Math.max(timed, freeVramBytes(machine)) : timed);
  }
  return Math.max(0.5, bytes / 1.1 / (BYTES_PER_PARAM * 1e9));
}

/** A model's name however it is re-uploaded: no publisher, container or quantisation suffix. */
const modelName = (id) => id.split('/').pop().toLowerCase().replace(/[-_.](?:i1[-_.])?gguf\b.*$/, '').replace(/[-_.](?:i1|imatrix)$/, '');

/** One entry per model quantised, however many repositories publish it. */
export function groupModels(repos, { now = new Date(), supports = () => true, limit = Infinity } = {}) {
  const groups = new Map();
  for (const m of repos) {
    const tags = Array.isArray(m.tags) ? m.tags : [];
    const params = paramsOf(m);
    if (!m.id?.includes('/') || m.private || m.gated || !params || params > limit) continue;
    if (!CHAT_PIPELINES.has(m.pipeline_tag) || !(tags.includes('conversational') || m.gguf?.chat_template)) continue;
    if ([m.id, m.gguf?.architecture ?? '', ...tags].some((t) => MODIFIED.test(t))) continue;
    if (m.gguf?.architecture && supports(m.gguf.architecture) === false) continue;
    const tagged = tags.map((t) => /^base_model:quantized:(.+)$/.exec(t)?.[1]).find(Boolean);
    const own = m.id.replace(/[-_.](?:i1[-_.])?gguf\b.*$/i, '').replace(/[-_.](?:i1|imatrix)$/i, '');
    // A fine-tune's uploader often tags the model it was tuned from, not itself: the name decides which model this file is.
    // (A quantiser may prefix the original publisher, as in "Publisher_Model".)
    const name = modelName(m.id);
    const named = tagged && (name === modelName(tagged) || name.endsWith(`_${modelName(tagged)}`));
    const base = named || !tagged ? tagged ?? own : own;
    const key = modelName(base);
    if (!groups.has(key)) groups.set(key, { base, repos: new Map(), likes: 0, params, tags: new Set(), created: null });
    const g = groups.get(key);
    if (named) g.base = tagged;
    g.repos.set(m.id, m);
    g.likes = Math.max(g.likes, m.likes ?? 0);
    for (const t of tags) g.tags.add(t.toLowerCase());
    const created = Date.parse(m.createdAt);
    if (created && (!g.created || created < g.created)) g.created = created;
  }
  return [...groups.values()].map((g) => {
    const owner = (id) => id.split('/')[0].toLowerCase();
    const publishers = new Set([...g.repos.keys()].map(owner)).size;
    // The model's own publisher first (their quantisation), then the most endorsed repository.
    const repos = [...g.repos.values()].sort((a, b) => Number(owner(b.id) === owner(g.base)) - Number(owner(a.id) === owner(g.base)) || (b.likes ?? 0) - (a.likes ?? 0)).map((m) => m.id);
    const derived = [...g.tags].some((t) => /^base_model:(finetune|merge):/.test(t));
    // What the model is for comes from itself and the repository offered, not from any one of its many re-uploads.
    const own = (g.repos.get(repos[0]).tags ?? []).filter((t) => !t.startsWith('base_model:') && !t.startsWith('dataset:'));
    const name = (id) => id.split('/').pop();   // never the publisher's name
    const names = `${name(g.base)} ${name(repos[0])}`;
    const text = `${names} ${own.join(' ')}`;
    return {
      base: g.base, repos, lineage: familyOf(g.repos.get(repos[0]).gguf?.architecture, g.base), architecture: g.repos.get(repos[0]).gguf?.architecture ?? '', params: g.params, likes: g.likes, publishers, created: g.created, derived,
      downloads: [...g.repos.values()].reduce((s, m) => s + (m.downloads ?? 0), 0), official: repos.some((id) => owner(id) === owner(g.base)),
      coding: CODING.test(text), reasoning: REASONING.test(text), codingByName: CODING.test(names), reasoningByName: REASONING.test(names),
      benchmarks: null, sharedTests: 0, now: now.getTime(),
    };
  }).sort((a, b) => a.base.localeCompare(b.base));
}

/** 0 to 100. `cap` is the largest size the category can use; `most` holds the largest download and like counts seen. */
export function rate(g, category, cap, most) {
  const share = (n, top) => (top > 0 ? Math.log1p(n) / Math.log1p(top) : 0);
  const age = g.created ? (g.now - g.created) / (365 * 86400000) : 1;
  const special = category === 'coding' ? g.codingByName : category === 'reasoning' ? g.reasoningByName : g.official;
  const parts = {
    benchmarks: g.benchmarks ?? 0.5,   // nothing comparable published neither helps nor hurts
    hardware: Math.min(1, share(g.params, cap)),
    downloads: share(g.downloads, most.downloads),
    task: (special ? 1 : 0.7) * (g.derived ? 0.5 : 1),
    recent: (Math.min(1, Math.max(0, 1 - age)) + share(g.likes, most.likes)) / 2,
  };
  return Object.entries(WEIGHTS).reduce((sum, [k, w]) => sum + w * parts[k], 0);
}

/**
 * Scores each group against the others on published results they share (same dataset and task, higher taken as better).
 * These are self-reported and unverified on Hugging Face, so a model with few shared tests stays close to the middle.
 */
export function compareBenchmarks(entries) {
  const tables = new Map();
  for (const { group, results } of entries) {
    for (const r of Array.isArray(results) ? results : []) {
      const { dataset, value } = r?.data ?? {};
      if (!dataset?.id || !Number.isFinite(value)) continue;
      const key = `${dataset.id}|${dataset.task_id ?? ''}`.toLowerCase();
      if (!tables.has(key)) tables.set(key, new Map());
      tables.get(key).set(group, Math.max(value, tables.get(key).get(group) ?? -Infinity));
    }
  }
  const beaten = new Map();
  for (const table of tables.values()) {
    if (table.size < 2) continue;
    for (const [group, value] of table) {
      const others = [...table].filter(([g]) => g !== group);
      const share = others.reduce((s, [, v]) => s + (value > v ? 1 : value === v ? 0.5 : 0), 0) / others.length;
      beaten.set(group, [...(beaten.get(group) ?? []), share]);
    }
  }
  for (const [group, shares] of beaten) {
    group.benchmarks = (shares.reduce((a, b) => a + b, 0) + 0.5) / (shares.length + 1);
    group.sharedTests = shares.length;
  }
}

/** A model family, from the start of its name ("Qwen2.5-Coder" and "Qwen3" are one family). */
const family = (name) => /^[a-z]+/.exec(name.split('/').pop().toLowerCase())?.[0] ?? name;
/**
 * The family a model was built from: its file's architecture, which a renamed fine-tune keeps. "llama" is shared by many
 * unrelated models, so there the name decides.
 */
function familyOf(architecture, base) {
  const arch = family(architecture ?? '');
  return arch && arch !== 'llama' ? arch : family(base);
}

/** The groups that compete for one category. */
function inCategory(groups, category, lightCap) {
  if (category === 'coding') return groups.filter((g) => g.coding);
  if (category === 'reasoning') return groups.filter((g) => g.reasoning && !g.coding);
  if (category === 'lightweight') return groups.filter((g) => !g.coding && g.params <= lightCap);
  return groups.filter((g) => !g.coding);
}

function explain(category, g, v) {
  const published = g.sharedTests ? `published scores compared on ${g.sharedTests} shared test${g.sharedTests === 1 ? '' : 's'}` : 'no comparable published score';
  const age = g.created ? `, released ${new Date(g.created).toISOString().slice(0, 7)}` : '';
  return `${category} candidate: ${g.base}, ${Math.round(g.params * 10) / 10}B parameters, ${v.quantization}, fits this computer, ${g.downloads} downloads, ${g.likes} likes, quantised by ${g.publishers} publisher${g.publishers === 1 ? '' : 's'}${age}, ${published}. Chosen from this metadata; not measured yet.`;
}

/**
 * Run only when the usual choice offers nothing: a wider listing of small chat models (and everything already listed), each
 * tried with its usual quantisations, then smaller ones, then a shorter context. The last step accepts a tight fit, which is
 * what starting a model already allows. {models, smallest}; `smallest` is the least demanding file seen, for the explanation.
 */
async function discoverSmall({ machine, count, maxMinutes, exclude, supports, fetchImpl, now, listed, limit, size }) {
  const cap = Math.max(limit, 0.75);   // a borderline model is judged by its real file size, not by its parameter count
  const settled = await Promise.allSettled(['downloads', 'likes', 'trendingScore'].map((sort) => fetchListing(`${size(cap)}&filter=conversational&sort=${sort}&limit=100&${EXPAND}`, fetchImpl)));
  // Text models only: at these sizes the vision listing is mostly document readers.
  const text = [...listed, ...settled.flatMap((r) => r.value ?? [])].filter((m) => !m.pipeline_tag || m.pipeline_tag === 'text-generation');
  const groups = groupModels(text, { now, supports, limit: cap * 1.1 });
  const most = { downloads: Math.max(0, ...groups.map((g) => g.downloads)) };
  // Real use and size decide here. The usual rating's weight on recent releases would put hobby experiments first.
  const share = (n, top) => (top > 0 ? Math.log1p(n) / Math.log1p(top) : 0);
  const score = new Map(groups.map((g) => [g, 60 * share(g.downloads, most.downloads) + 40 * Math.min(1, share(g.params, cap))]));
  const strongest = [...groups].sort((a, b) => score.get(b) - score.get(a) || a.base.localeCompare(b.base));
  const tiniest = [...groups].sort((a, b) => a.params - b.params || score.get(b) - score.get(a)).slice(0, SMALLEST_TRIES);
  const order = [...new Set([...strongest.slice(0, SMALL_TRIES), ...tiniest])];
  const installed = new Set(exclude.map((n) => n.toLowerCase()));
  const all = [...QUANT_ORDER, ...LOW_QUANTS];
  const steps = [
    { quants: QUANT_ORDER, contextTokens: CONTEXT, allowTight: false },
    { quants: all, contextTokens: CONTEXT, allowTight: false },
    { quants: all, contextTokens: SMALL_CONTEXT, allowTight: true },
  ];
  const found = [];
  let smallest = null;
  for (let i = 0; i < order.length; i += 8) {
    const batch = order.slice(i, i + 8);
    const listings = await Promise.all(batch.map((g) => listHfVariants(`hf.co/${g.repos[0]}`, { budget: memoryBudget(machine), fetchImpl }).catch(() => null)));
    batch.forEach((g, n) => {
      const variants = (listings[n]?.variants ?? []).filter((v) => v.sizeBytes && v.sizeBytes >= g.params * 1e9 * 0.25 && all.includes(v.quantization.toUpperCase()));
      for (const v of variants) {
        const estimatedBytes = estimateLoadBytes(v.sizeBytes, SMALL_CONTEXT);
        if (!smallest || estimatedBytes < smallest.estimatedBytes) smallest = { name: v.name, sizeBytes: v.sizeBytes, estimatedBytes };
      }
      for (const [step, s] of steps.entries()) {
        const v = s.quants.map((q) => variants.find((x) => x.quantization.toUpperCase() === q))
          .find((x) => x && !installed.has(x.name.toLowerCase()) && !impractical(machine, x.sizeBytes, maxMinutes, s));
        if (v) { found.push({ g, v, step, rank: score.get(g) - step * STEP_COST }); break; }
      }
    });
  }
  // A stronger model with a smaller file or shorter context beats a much weaker one that fits with room to spare.
  found.sort((a, b) => b.rank - a.rank || a.step - b.step);
  const families = new Set();
  const distinct = found.filter((f) => !families.has(f.g.lineage) && families.add(f.g.lineage));
  const models = [...distinct, ...found.filter((f) => !distinct.includes(f))].slice(0, count)
    .map(({ g, v, step }) => ({ name: v.name, quantization: v.quantization, sizeBytes: v.sizeBytes, category: 'lightweight', why: `${explain('small-memory', g, v)}${step === 2 ? ' It needs a shorter context to fit.' : ''}` }));
  return { models, smallest };
}

/**
 * Up to `count` downloadable configurations, one category at a time so they differ. {models, offline}; offline means the
 * listing could not be read at all. When nothing in the usual choice fits, smaller models are searched for before giving up,
 * and `smallest` says what the least demanding one found would need.
 */
export async function discoverModels({ machine, count, maxMinutes = null, exclude = [], supports, fetchImpl = globalThis.fetch, now = new Date() }) {
  const limit = maxParams(machine, maxMinutes);
  const lightCap = Math.max(2, Math.min(limit / 4, 6));   // small stays small on a big computer
  const size = (max) => `filter=gguf&num_parameters=min:0,max:${Math.ceil(max * 1e9)}`;
  const queries = [
    `${size(limit)}&sort=trendingScore`, `${size(limit)}&sort=likes`,
    `${size(limit)}&sort=likes&filter=code`, `${size(limit)}&sort=likes&search=coder`, `${size(limit)}&sort=likes&filter=reasoning`,
    `${size(lightCap)}&sort=trendingScore`, `${size(lightCap)}&sort=likes`,
  ];
  const settled = await Promise.allSettled(queries.map((q) => fetchListing(`${q}&limit=100&${EXPAND}`, fetchImpl)));
  if (settled.every((r) => r.status === 'rejected')) return { models: [], offline: true };
  const listed = settled.flatMap((r) => r.value ?? []);
  const groups = groupModels(listed, { now, supports, limit: limit * 1.1 });

  const most = { downloads: Math.max(0, ...groups.map((g) => g.downloads)), likes: Math.max(0, ...groups.map((g) => g.likes)) };
  const ranked = (category) => {
    const cap = category === 'lightweight' ? lightCap : limit;
    const score = new Map(inCategory(groups, category, lightCap).map((g) => [g, rate(g, category, cap, most)]));
    return [...score].sort((a, b) => b[1] - a[1] || a[0].base.localeCompare(b[0].base));
  };
  // Popularity, fit and age shortlist; only the shortlist's original models are asked for published scores.
  const shortlist = [...new Set(CATEGORIES.flatMap((c) => ranked(c).slice(0, SHORTLIST).map(([g]) => g)))];
  const details = await Promise.all(shortlist.map(async (group) => {
    try {
      const res = await fetchImpl(`${HUB}/${group.base}?expand[]=evalResults&expand[]=downloads`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
      const data = res.ok ? await res.json() : null;
      group.downloads += data?.downloads ?? 0;
      return { group, results: data?.evalResults };
    } catch { return { group, results: null }; }
  }));
  compareBenchmarks(details);
  most.downloads = Math.max(0, ...groups.map((g) => g.downloads));

  const taken = new Set(exclude.map((name) => { try { return parseHfRef(name).repo.toLowerCase(); } catch { return name.toLowerCase(); } }));
  const usedGroups = new Set(groups.filter((g) => g.repos.some((id) => taken.has(id.toLowerCase()))));
  const families = new Map();   // family -> how many are installed or offered
  const count_ = (f) => families.set(f, (families.get(f) ?? 0) + 1);
  for (const name of exclude) count_(groups.find((g) => usedGroups.has(g) && g.repos.some((id) => name.toLowerCase().includes(id.toLowerCase())))?.lineage ?? family(name.replace(/:[^:/]*$/, '')));
  let perFamily = PER_FAMILY;
  // Same architecture and same size is the same network retrained or renamed: one of them is enough to measure.
  const shape = (g) => `${g.architecture}|${g.lineage}|${Math.round(g.params * 100)}`;
  let distinctShapes = true;
  const shapes = new Set([...usedGroups].map(shape));
  const budget = memoryBudget(machine);
  const models = [];

  async function pick(category) {
    let tries = 0;
    // A family not yet represented comes first, so the comparison is between different models, but only if it is comparably strong.
    const open = ranked(category).filter(([g]) => !usedGroups.has(g) && !(distinctShapes && shapes.has(shape(g))) && (families.get(g.lineage) ?? 0) < perFamily);
    const useful = open.filter(([g]) => g.params >= USEFUL_PARAMS);
    const scored = useful.length ? useful : open;
    const list = scored.map(([g]) => g);
    const fresh = scored.filter(([g, score]) => !families.has(g.lineage) && score >= scored[0][1] - VARIETY_MARGIN).map(([g]) => g);
    for (const g of [...fresh, ...list.filter((x) => !fresh.includes(x))]) {
      if (tries >= TRIES_PER_CATEGORY) return false;
      tries += 1;
      const listed = await listHfVariants(`hf.co/${g.repos[0]}`, { budget, fetchImpl }).catch(() => null);
      const v = QUANT_ORDER.map((q) => listed?.variants.find((x) => x.quantization.toUpperCase() === q))
        // A file far too small for the model is a draft or add-on, not the model.
        .find((x) => x?.sizeBytes && x.sizeBytes >= g.params * 1e9 * 0.25 && !impractical(machine, x.sizeBytes, maxMinutes));
      if (!v) continue;
      usedGroups.add(g);
      shapes.add(shape(g));
      count_(g.lineage);
      models.push({ name: v.name, quantization: v.quantization, sizeBytes: v.sizeBytes, category, why: explain(category, g, v) });
      return true;
    }
    return false;
  }

  async function fill(target) {
    for (let found = true; found && models.length < target;) {
      found = false;
      for (const category of CATEGORIES) if (models.length < target) found = (await pick(category)) || found;
    }
  }
  await fill(count);
  perFamily = Infinity;
  distinctShapes = false;
  await fill(Math.min(LEAST, count));
  // Nothing, or almost nothing, usual fits: add small ones before giving up.
  const missing = Math.min(LEAST, count) - models.length;
  if (missing <= 0) return { models, offline: false };
  const offered = models.map((m) => m.name);
  const more = await discoverSmall({ machine, count: missing, maxMinutes, exclude: [...exclude, ...offered], supports, fetchImpl, now, listed, limit, size });
  const repo = (name) => name.replace(/:[^:/]*$/, '').toLowerCase();
  const have = new Set(offered.map(repo));
  return { models: [...models, ...more.models.filter((m) => !have.has(repo(m.name)))], offline: false, smallest: more.smallest };
}
