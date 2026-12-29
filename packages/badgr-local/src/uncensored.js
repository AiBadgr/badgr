/**
 * Model selection for `badgr local --uncensored`: candidate repositories of uncensored ("abliterated") GGUF models from the
 * public Hugging Face listing, in the shape recommend.js ranks. Only the candidates differ from ordinary Badgr Local; fit,
 * ranking, download approval, setup and the dashboard are the existing ones. Badgr has not tested these models.
 */
import { memoryBudget } from './modelVariants.js';
import { paramsOf, fetchListing } from './hfListing.js';

const SEARCHES = ['abliterated', 'uncensored'];
const EXPAND = ['gguf', 'downloads', 'tags', 'pipeline_tag', 'gated', 'private'].map((f) => `expand[]=${f}`).join('&');
const UNCENSORED = /uncensor|abliterat|heretic/i;
/** Add-ons and non-chat files, which cannot be chatted with on their own. */
const NOT_A_CHAT_MODEL = /\blora\b|adapter|controlvector|embed|rerank|mmproj|dflash|speculative|\bdraft|whisper|tts\b|diffusion|text-to-image/i;
/** Upper edges of the size bands (billions of parameters), so small computers get candidates as well as large ones. */
const BANDS = [1.5, 3, 7, 14, 32, Infinity];
const PER_BAND = 4;
const SMALL = 1.5;
/** Smallest memory a parameter takes in the quantisations Badgr picks, in bytes. */
const BYTES_PER_PARAM = 0.45;

export const isUncensored = (name) => UNCENSORED.test(String(name ?? ''));

/** The same model uploaded by several publishers is offered once. */
const modelKey = (id) => id.split('/').pop().toLowerCase().replace(/[-_.](?:i1[-_.])?gguf\b.*$/, '').replace(/[-_.](?:i1|imatrix)$/, '');

const roundTenth = (n) => Math.round(n * 10) / 10;

/** [{repo, title, params}] that could fit this computer, most downloaded first in each size band. Throws when Hugging Face cannot be read. */
export async function uncensoredCandidates({ machine, fetchImpl = globalThis.fetch }) {
  const bytes = memoryBudget(machine).bytes;
  const limit = bytes === null ? 7 : bytes / (BYTES_PER_PARAM * 1e9);
  // Asked twice: at this computer's limit, and for small models only, which the most downloaded results would otherwise crowd out.
  const queries = SEARCHES.flatMap((word) => [limit, Math.min(limit, SMALL)].map((max) => `filter=gguf&search=${word}&sort=downloads&limit=100&num_parameters=min:0,max:${Math.ceil(max * 1e9)}`));
  const settled = await Promise.allSettled(queries.map((query) => fetchListing(`${query}&${EXPAND}`, fetchImpl)));
  if (settled.every((r) => r.status === 'rejected')) throw new Error('Hugging Face could not be reached.');

  const seen = new Set();
  const taken = BANDS.map(() => 0);
  return settled.flatMap((r) => r.value ?? [])
    .filter((m) => m.id?.includes('/') && !m.private && !m.gated && isUncensored(m.id))
    .filter((m) => ![m.id, m.pipeline_tag ?? '', ...(m.tags ?? [])].some((t) => NOT_A_CHAT_MODEL.test(t)))
    .sort((a, b) => (b.downloads ?? 0) - (a.downloads ?? 0))
    .filter((m) => !seen.has(modelKey(m.id)) && seen.add(modelKey(m.id)))
    .map((m) => ({ repo: m.id, title: m.id.split('/').pop(), params: paramsOf(m, roundTenth) }))
    .filter((c) => c.params && c.params <= limit && taken[BANDS.findIndex((max) => c.params <= max)]++ < PER_BAND);
}
