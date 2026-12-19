/**
 * Hugging Face GGUF models for Badgr Local. Ollama already pulls `hf.co/<owner>/<repo>:<quant>` itself, so this file only
 * does what Ollama cannot show up front: list a repository's quantisations with real download sizes, say which are
 * unsupported and why, and compare each with this computer's memory. Downloading stays Ollama's own pull; Badgr Local
 * never converts, quantises or stores a model. Public repositories need no account.
 *
 * The GGUF file-picking rules live here once: badgr-cli's `badgr serve org/repo-GGUF` re-uses `pickGgufFile`.
 */
import { estimateMemoryBytes } from './ollama.js';
import { fitFor, quantFromTag } from './modelVariants.js';
import { GIB } from './units.js';

const HUB = 'https://huggingface.co/api/models';
const PART = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const QUANT = /^[A-Za-z0-9][A-Za-z0-9_]{0,31}$/;
const SHARD = /-\d{5}-of-\d{5}\.gguf$/i;
export const HF_PREFIX = 'hf.co/';
/** Downloads at or above this size need the user's approval first (Hugging Face models only). */
export const LARGE_DOWNLOAD_BYTES = 2 * GIB;

// Preferred default: a mid-size 4-bit quant, then the next best that is still small.
const PREFERENCE = ['Q4_K_M', 'Q4_K_S', 'Q4_K_XL', 'Q4_0', 'Q5_K_M', 'Q5_K_S', 'Q6_K', 'Q8_0'];

/** Picks one GGUF file from a repo's file list. Skips vision projectors and split shards. Null when none is loadable. */
export function pickGgufFile(filenames) {
  const files = (filenames || []).filter((f) => /\.gguf$/i.test(f) && !/mmproj/i.test(f) && !SHARD.test(f));
  if (files.length === 0) return null;
  for (const quant of PREFERENCE) {
    const hit = files.find((f) => f.toUpperCase().includes(quant));
    if (hit) return hit;
  }
  return files[0];
}

export function looksLikeGgufRepo(model) {
  return typeof model === 'string' && /^[^/\s]+\/[^/\s]*gguf[^/\s]*$/i.test(model);
}

export class HfError extends Error {
  /** kind: 'unreachable' | 'not_found' | 'gated' | 'unsupported' | 'invalid' */
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}

export const isHfModel = (name) => typeof name === 'string' && name.toLowerCase().startsWith(HF_PREFIX);

/**
 * "hf.co/owner/repo[:quant]", "huggingface.co/owner/repo" or a pasted https link to either, to {repo, quant}.
 * Throws HfError('invalid') when it is not a repository reference. Case is kept: Hugging Face names are case-sensitive.
 */
export function parseHfRef(input) {
  const text = String(input ?? '').trim().replace(/^https?:\/\//i, '').replace(/^(?:www\.)?huggingface\.co\//i, HF_PREFIX);
  if (!isHfModel(text)) throw new HfError('invalid', 'Enter a Hugging Face model such as hf.co/owner/repo.');
  const [path, quant, ...extra] = text.slice(HF_PREFIX.length).split(':');
  const [owner, repo, ...more] = path.replace(/\/(?:tree|blob|resolve)\/.*$/, '').replace(/\/+$/, '').split('/');
  if (extra.length || more.length || !owner || !repo || !PART.test(owner) || !PART.test(repo) || (quant !== undefined && !QUANT.test(quant))) {
    throw new HfError('invalid', 'Enter a Hugging Face model such as hf.co/owner/repo.');
  }
  return { repo: `${owner}/${repo}`, quant: quant ?? null };
}

async function readRepo(repo, fetchImpl) {
  let res;
  try { res = await fetchImpl(`${HUB}/${repo}?blobs=true`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10000) }); } catch { throw new HfError('unreachable', 'Hugging Face could not be reached.'); }
  if (res.status === 404) throw new HfError('not_found', 'No such model on Hugging Face.');
  if (res.status === 401 || res.status === 403) throw new HfError('gated', 'This model is private or needs you to accept its licence on Hugging Face, which Badgr Local does not do. Choose a public model.');
  if (!res.ok) throw new HfError('unreachable', `Hugging Face answered with HTTP ${res.status}.`);
  const data = await res.json().catch(() => null);
  if (!data || !Array.isArray(data.siblings)) throw new HfError('unreachable', 'Hugging Face returned an unexpected response.');
  return data.siblings.filter((s) => typeof s?.rfilename === 'string').map((s) => ({ file: s.rfilename, sizeBytes: Number.isFinite(s.size) && s.size > 0 ? s.size : null }));
}

/** Splits a repo's files into usable quantisations and files Ollama cannot run from a single pull, each with a reason. */
export function classifyFiles(files) {
  const quants = new Map();
  const unsupported = [];
  for (const f of files) {
    if (!/\.gguf$/i.test(f.file)) continue;
    const base = f.file.split('/').pop();
    if (/mmproj/i.test(base)) { unsupported.push({ file: f.file, reason: 'This is a vision add-on file, not a model.' }); continue; }
    if (SHARD.test(base)) { unsupported.push({ file: f.file, reason: 'The model is split into several files, which Badgr Local does not download.' }); continue; }
    const quant = quantFromTag(base.replace(/\.gguf$/i, '').replace(/\./g, '-'));
    if (!quant) { unsupported.push({ file: f.file, reason: 'The file name does not say which quantisation it is.' }); continue; }
    if (!quants.has(quant)) quants.set(quant, { quant, file: f.file, sizeBytes: f.sizeBytes });
  }
  return { quants: [...quants.values()], unsupported };
}

function describeNoGguf(files) {
  const kinds = new Set(files.map((f) => /\.(safetensors|bin|pt|pth|onnx|h5|msgpack)$/i.exec(f.file)?.[1]?.toLowerCase()).filter(Boolean));
  return kinds.size
    ? `This repository has no GGUF files (it has ${[...kinds].join(', ')}). Badgr Local runs GGUF models only. Look for a "-GGUF" version of this model.`
    : 'This repository has no GGUF files. Badgr Local runs GGUF models only.';
}

/**
 * Quantisations of one Hugging Face repository with real sizes and fit, smallest first.
 * Returns {repo, source, variants, unsupported, recommended, alternative}. Throws HfError when the repository cannot be used.
 * `alternative` is the largest variant that fits, set only when the recommended one does not.
 */
export async function listHfVariants(input, { budget, installed = [], fetchImpl = globalThis.fetch } = {}) {
  const { repo } = parseHfRef(input);
  const files = await readRepo(repo, fetchImpl);
  const { quants, unsupported } = classifyFiles(files);
  if (quants.length === 0) {
    throw new HfError('unsupported', files.some((f) => /\.gguf$/i.test(f.file)) ? 'This repository only has GGUF files Badgr Local cannot download (split or unlabelled files).' : describeNoGguf(files));
  }
  const variants = quants.map((q) => {
    const estimatedMemoryBytes = estimateMemoryBytes(q.sizeBytes);
    const name = `${HF_PREFIX}${repo}:${q.quant}`;
    return { name, tag: q.quant, quantization: q.quant, file: q.file, sizeBytes: q.sizeBytes, estimatedMemoryBytes, fit: fitFor(estimatedMemoryBytes, budget), installed: installed.some((n) => n.toLowerCase() === name.toLowerCase()) };
  }).sort((a, b) => (a.sizeBytes ?? Infinity) - (b.sizeBytes ?? Infinity));
  const pickedFile = pickGgufFile(quants.map((q) => q.file));
  const recommended = variants.find((v) => v.file === pickedFile)?.name ?? variants[0].name;
  const rec = variants.find((v) => v.name === recommended);
  const alternative = rec && (rec.fit === 'too_large' || rec.fit === 'tight')
    ? ([...variants].reverse().find((v) => v.fit === 'fits')?.name ?? null)
    : null;
  return { repo, source: 'huggingface', variants, unsupported, recommended, alternative };
}

/** Size of one quantisation, or throws HfError (unsupported when the repository has no such file). */
export async function hfVariantSize(input, { fetchImpl = globalThis.fetch } = {}) {
  const { repo, quant } = parseHfRef(input);
  if (!quant) throw new HfError('invalid', 'Choose a quantisation, for example hf.co/owner/repo:Q4_K_M.');
  const { quants } = classifyFiles(await readRepo(repo, fetchImpl));
  const hit = quants.find((q) => q.quant.toLowerCase() === quant.toLowerCase());
  if (!hit) throw new HfError('unsupported', `This repository has no usable ${quant} file. Show its variants to see what it offers.`);
  return hit.sizeBytes;
}
