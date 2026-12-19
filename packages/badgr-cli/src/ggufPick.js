// Picks one GGUF file from a Hugging Face repo's file list for `badgr serve org/repo-GGUF`.
// The picking rules (prefer a mid-size 4-bit quant; skip vision projectors and split shards, so a split-only repo is
// reported as needing an explicit --hf-file) live once, in badgr-local/src/hfModels.js, which Badgr Local also uses.
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The badgr-local bundled with this CLI, or this repository's packages folder when run from a checkout.
function hfModelsFile() {
  try { return createRequire(import.meta.url).resolve('badgr-local/src/hfModels.js'); } catch { /* not bundled: running from a checkout */ }
  const repoCopy = fileURLToPath(new URL('../../badgr-local/src/hfModels.js', import.meta.url));
  return existsSync(repoCopy) ? repoCopy : null;
}

const owner = await import(pathToFileURL(hfModelsFile()).href);
export const pickGgufFile = owner.pickGgufFile;
export const looksLikeGgufRepo = owner.looksLikeGgufRepo;

export async function resolveGgufFile(repo, fetchImpl = fetch) {
  const res = await fetchImpl(`https://huggingface.co/api/models/${repo}`, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) return null;
  const data = await res.json();
  return pickGgufFile((data.siblings || []).map(s => s.rfilename));
}
