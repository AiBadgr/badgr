/**
 * Built-in capability: web search. The local tiers run in order inside this one skill: the user's own SearXNG when an address is
 * set (JSON output must be enabled there), then the zero-install built-in provider. The approved hosted tier sits behind these in
 * the chat runner, so one failed call falls to the next tier everywhere (see searchChain.js for the single ordering).
 */
import { builtinSearch } from './builtinSearch.js';

const ok = (result) => ({ ok: true, result });
const fail = (code, message) => ({ ok: false, error: { code, message } });
/** What the model is told with every result list: a search result is a pointer, not proof. */
export const NO_RESULTS_NOTE = 'The search returned NO results, so nothing was found. Tell the user the search found nothing. Do not answer as if you had searched, and do not give a figure, price or version from memory as a search result.';
export const SNIPPET_NOTE = 'These are search snippets only. No page was opened, so prices and facts are NOT verified. Say so, or open a result with web_read_page before claiming anything is verified.';
const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

export async function searxngSearch(base, query, limit, ctx) {
  const url = new URL(`${String(base).replace(/\/+$/, '')}/search`);
  url.searchParams.set('q', query);
  url.searchParams.set('format', 'json');
  let r;
  try {
    r = await ctx.http.get(url.href, { accept: 'application/json', maxBytes: 1048576 });
  } catch (e) {
    return fail('searxng_unavailable', `SearXNG could not be reached (${e.code ?? 'error'}). Check that it is running and the address in settings is right.`);
  }
  if (r.status === 403) return fail('searxng_json_disabled', 'SearXNG refused JSON output. Add "json" to search.formats in its settings.yml.');
  if (r.status >= 400) return fail('searxng_unavailable', `SearXNG answered with HTTP ${r.status}.`);
  let data;
  try { data = JSON.parse(r.text); } catch { return fail('searxng_invalid_response', 'SearXNG did not return JSON.'); }
  if (!Array.isArray(data?.results)) return fail('searxng_invalid_response', 'SearXNG returned an unexpected response.');
  const results = [];
  for (const x of data.results) {
    if (results.length >= limit) break;
    let u;
    try { u = new URL(x?.url); } catch { continue; }
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || typeof x.title !== 'string') continue;
    results.push({ title: clip(x.title, 200), url: u.href, snippet: clip(x.content, 400) });
  }
  return ok({ results, note: SNIPPET_NOTE });
}

export const webSearch = {
  id: 'web_search',
  description: 'Search the web. Use only for facts you cannot know: current events, weather, prices, products, businesses, a specific site. Never for writing, code, maths, translation or explanations. Returns results with title, url, snippet. Cite urls.',
  inputSchema: { type: 'object', properties: { query: { type: 'string', minLength: 1, maxLength: 300 }, limit: { type: 'integer', minimum: 1, maximum: 10 } }, required: ['query'] },
  permissions: ['network:http'],
  async execute({ query, limit = 5 }, ctx) {
    const { searxngUrl, builtinSearchUrl } = ctx.config;
    let first = null; let empty = null;     // `empty`: a tier that worked but found nothing (its own engines may be blocked); the next tier gets a turn
    if (searxngUrl) {
      first = await searxngSearch(searxngUrl, query, limit, ctx);
      if (first.ok && first.result.results.length) { for (const x of first.result.results) ctx.run.sourceUrls?.add(x.url); return { ...first, result: { provider: 'searxng', ...first.result } }; }
      if (first.ok) empty = 'searxng';
    }
    if (!builtinSearchUrl) return empty ? ok({ provider: empty, results: [], note: NO_RESULTS_NOTE }) : first ?? fail('not_configured', 'No search provider is available.');
    const b = await builtinSearch({ query, limit, baseUrl: builtinSearchUrl, http: ctx.http });
    if (b.ok && b.results.length) { for (const x of b.results) ctx.run.sourceUrls?.add(x.url); return ok({ provider: 'builtin', results: b.results, note: SNIPPET_NOTE }); }
    if (b.ok || empty) return ok({ provider: empty ?? 'builtin', results: [], note: NO_RESULTS_NOTE });
    return first ?? { ok: false, error: b.error };   // the user's own server is the primary tier, so its error is the one to show
  },
};
