/**
 * Which local models can be trusted to choose tools for themselves.
 *
 * Automatic capabilities hand the model the tool list and let IT decide whether a request needs one (Badgr never guesses from the
 * wording of the request). That only works as well as the model's own judgement, so each model is classified from a real measurement:
 *
 *   verified         measured, for that exact repository and quantisation: answered ordinary requests without a tool and used a tool for live-information requests. Automatic on.
 *   unverified       not measured here. Automatic stays on and is labelled unverified, because many models are fine and some are not.
 *   not_recommended  measured: searched for ordinary requests (poems, code, email) or ignored live-information requests. Ordinary
 *                    inference is untouched; automatic tools are not offered unless the caller asks with `x-badgr-capabilities: on`.
 *
 * Ollama-named models are matched by their exact name and tag (`ollama`), measured with `scripts/tool-selection-matrix.mjs` or the 14-prompt
 * /v1 battery recorded in docs/prs/claude-badgr-local-reliability.md.
 * The measurements come from `scripts/tool-selection-matrix.mjs` (10 ordinary + 10 live-information prompts, temperature 0, real
 * llama.cpp b13000, Linux x64 CPU). Add a row only after running it; the figures are recorded in docs/prs/ for this branch.
 */

export const RECOMMENDED_TOOL_MODEL = 'hf.co/bartowski/Qwen2.5-7B-Instruct-GGUF:Q4_K_M';

const MEASURED = [
  // Ollama names, exact. Battery: 4 ordinary prompts, 2 calculator, a 3-turn follow-up, 2 searches, and an application's own tool, through /v1 with no header, 2 runs each (Linux CPU container).
  { ollama: ['qwen2.5:7b'], level: 'verified', detail: 'Measured on 3 runs of a 14-prompt battery: it answered all 12 ordinary prompts without a tool, called web_search for all 6 live-information prompts and said so when search found nothing, and left an application\'s own tool alone. It used the calculator for 5 of 6 single sums but answered 2 of 9 follow-up sums itself, wrongly. About 5.2 GB loaded, which is tight on an 8 GB computer.' },
  { ollama: ['qwen2.5:3b'], level: 'not_recommended', detail: 'Measured on 2 runs of a 14-prompt battery: 21 of 28 passed. It used the calculator for an ordinary geography question in both runs and got the 4-carpenter follow-up wrong without a tool in both runs.' },
  { ollama: ['llama3.2:3b'], level: 'not_recommended', detail: 'Measured on 2 runs of a 14-prompt battery: 14 of 28 passed. It called speech, search or the calculator for greetings, poems and general knowledge in 7 of 8 ordinary prompts.' },
  { ollama: ['phi4-mini', 'phi4-mini:latest'], level: 'not_recommended', detail: 'Measured on 2 runs of a 14-prompt battery: 18 of 28 passed. It wrote its tool calls as text instead of making them, and did not complete any search.' },
  // the exact Hugging Face repository (owner/repo, lower case), level, the quantisations that were measured, evidence
  { repo: 'bartowski/qwen2.5-7b-instruct-gguf', level: 'verified', quants: ['Q4_K_M'], detail: 'Measured: 1 of 10 ordinary requests used a tool, 10 of 10 live-information requests did, and all 20 were answered.' },
  { repo: 'qwen/qwen2.5-3b-instruct-gguf', level: 'not_recommended', quants: ['Q4_K_M'], detail: 'Measured: it searched for 5 of 10 ordinary requests (a poem, code, an email, study tips), which wastes time and hosted allowance.' },
  { repo: 'qwen/qwen2.5-0.5b-instruct-gguf', level: 'not_recommended', quants: ['Q4_K_M'], detail: 'Measured: it searched for 4 of 10 ordinary requests and used a tool for only 3 of 10 live-information requests.' },
  { repo: 'unsloth/qwen3-4b-instruct-2507-gguf', level: 'not_recommended', quants: ['Q4_K_M'], detail: 'Measured: it never searched for ordinary requests but used a tool for only 4 of 10 live-information requests, answering the rest from memory or saying it cannot check.' },
];

const LABELS = {
  verified: 'Verified for automatic tools',
  unverified: 'Automatic tools unverified',
  not_recommended: 'Automatic tools not recommended',
};

/** "hf.co/owner/Repo-GGUF:Q4_K_M" -> {repo: 'owner/repo-gguf', quant: 'Q4_K_M'}; anything else (an Ollama name) -> {repo: null, quant: null}. */
function parts(name) {
  const text = String(name ?? '').trim();
  const m = /^hf\.co\/([^/:\s]+\/[^/:\s]+)(?::([^:/\s]+))?$/i.exec(text);
  return m ? { repo: m[1].toLowerCase(), quant: m[2]?.toUpperCase() ?? null } : { repo: null, quant: null };
}

/** {level, label, detail, recommended} for one model name as Badgr Local lists it (hf.co/owner/repo:QUANT or an Ollama name). */
export function toolSupport(name) {
  const { repo, quant } = parts(name);
  const tag = String(name ?? '').trim().toLowerCase();
  const named = !repo && tag ? MEASURED.find((m) => m.ollama?.includes(tag)) : null;
  if (named) return { level: named.level, label: LABELS[named.level], detail: named.detail, recommended: RECOMMENDED_TOOL_MODEL };
  const entry = repo ? MEASURED.find((m) => m.repo === repo) : null;
  if (entry && quant !== null && entry.quants.includes(quant)) return { level: entry.level, label: LABELS[entry.level], detail: entry.detail, recommended: RECOMMENDED_TOOL_MODEL };
  return {
    level: 'unverified',
    label: LABELS.unverified,
    detail: entry ? `Only ${entry.quants.join(', ')} of ${entry.repo} was measured, so this file is unverified.` : 'This model has not been measured for choosing tools on its own. Ordinary requests work as usual.',
    recommended: RECOMMENDED_TOOL_MODEL,
  };
}

/** Automatic capabilities are offered unless the model was measured as unreliable at choosing tools. */
export const automaticToolsAllowed = (name) => toolSupport(name).level !== 'not_recommended';
