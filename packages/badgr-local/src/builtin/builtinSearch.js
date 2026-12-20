/**
 * The zero-install search tier: a keyless public HTML search page read through the same guarded `ctx.http` as every other
 * capability. No Docker, no account, no API key. It is a best-effort tier: a free endpoint can change its markup, rate-limit or
 * refuse automated use, and every such case is returned as a structured failure so the chain can move to the next tier.
 */
export const DEFAULT_BUILTIN_SEARCH_URL = 'https://html.duckduckgo.com/html/';

const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'", '#x27': "'", '#x2F': '/' };
const text = (html) => clip(String(html).replace(/<[^>]*>/g, ' ').replace(/&(#?[a-z0-9]+);/gi, (m, e) => ENTITIES[e] ?? ENTITIES[e.toLowerCase()] ?? ' '), 400);

/** The real address behind a result link (the page wraps it in a redirect), or null when it is not a plain web address. */
function target(href) {
  try {
    const u = new URL(String(href).replace(/&amp;/g, '&'), 'https://duckduckgo.com/');
    const real = u.searchParams.get('uddg') ?? u.href;
    const t = new URL(real);
    return t.protocol === 'http:' || t.protocol === 'https:' ? t.href : null;
  } catch { return null; }
}

/** Reads results out of the page's HTML. Returns [] when the markup is not the expected shape. */
export function parseResults(html, limit) {
  const out = [];
  const re = /<a\b[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>([\s\S]*?)(?=<a\b[^>]*class="[^"]*\bresult__a\b|$)/gi;
  let m;
  while ((m = re.exec(html)) && out.length < limit) {
    const url = target(m[1]);
    const title = text(m[2]);
    if (!url || !title) continue;
    const snip = /class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(m[3]);
    out.push({ title: clip(title, 200), url, snippet: snip ? text(snip[1]) : '' });
  }
  return out;
}

/** @returns {{ok:true, results:object[]}|{ok:false, error:{code:string, message:string}}} */
export async function builtinSearch({ query, limit = 5, baseUrl = DEFAULT_BUILTIN_SEARCH_URL, http }) {
  const fail = (code, message) => ({ ok: false, error: { code, message } });
  const url = new URL(baseUrl);
  url.searchParams.set('q', query);
  let r;
  try { r = await http.get(url.href, { accept: 'text/html', maxBytes: 524288 }); } catch (e) { return fail('builtin_unavailable', `Built-in search could not be reached (${e.code ?? 'error'}).`); }
  if (r.status === 202 || r.status === 403 || r.status === 429 || /anomaly|captcha|unusual traffic/i.test(r.text.slice(0, 20000))) return fail('builtin_blocked', 'The built-in search source refused an automated request. Try again later.');
  if (r.status >= 400) return fail('builtin_unavailable', `Built-in search answered with HTTP ${r.status}.`);
  const results = parseResults(r.text, limit);
  if (results.length === 0) return fail('builtin_no_results', 'Built-in search returned no results (its source may have changed).');
  return { ok: true, results };
}
