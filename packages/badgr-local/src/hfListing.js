/** The public Hugging Face model listing, read the same way by ordinary and --uncensored model discovery. */
export const HUB = 'https://huggingface.co/api/models';

/** Billions of parameters, from Hugging Face's reading of the file, else from the name. Null when neither says.
 * `fromFile` adjusts only the figure read from the file.
 * Repositories with a projector or draft file report that file's size, so the name is used then. */
export function paramsOf(m, fromFile = (n) => n) {
  const total = (m.gguf?.total ?? 0) / 1e9;
  if (total >= 0.2 && m.gguf?.architecture !== 'clip') return fromFile(total);
  const billions = Number(/(?:^|[-_/ ])E?(\d+(?:\.\d+)?)B(?![a-z0-9])/i.exec(m.id)?.[1]);
  // The smallest models are named in millions ("135M"). Two or three digits only, so "1M" (a context length) is not read as a size.
  return billions || Number(/(?:^|[-_/ ])(\d{2,3})M(?![a-z0-9])/i.exec(m.id)?.[1]) / 1000 || null;
}

/** One page of the listing. Throws when it cannot be read. */
export async function fetchListing(query, fetchImpl) {
  const res = await fetchImpl(`${HUB}?${query}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  if (!Array.isArray(data)) throw new Error('unexpected response');
  return data;
}
