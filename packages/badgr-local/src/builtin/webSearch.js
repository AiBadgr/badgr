/** Built-in capability: web search through the user's own SearXNG instance (JSON output must be enabled there). */
const ok = (result) => ({ ok: true, result });
const fail = (code, message) => ({ ok: false, error: { code, message } });
const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

export const webSearch = {
  id: 'web_search',
  description: 'Search the web. Use only for facts you cannot know: current events, weather, prices, products, businesses, a specific site. Never for writing, code, maths, translation or explanations. Returns results with title, url, snippet. Cite urls.',
  inputSchema: { type: 'object', properties: { query: { type: 'string', minLength: 1, maxLength: 300 }, limit: { type: 'integer', minimum: 1, maximum: 10 } }, required: ['query'] },
  permissions: ['network:http'],
  async execute({ query, limit = 5 }, ctx) {
    const base = ctx.config.searxngUrl;
    if (!base) return fail('not_configured', 'The SearXNG address is not set. Add it in Badgr Local settings.');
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
    for (const x of results) ctx.run.sourceUrls?.add(x.url);
    return ok({ results });
  },
};
