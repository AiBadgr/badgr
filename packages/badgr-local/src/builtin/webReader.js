/** Built-in capability: read one web page as plain text. Only sites in the user's list or returned by a search this request. */
const fail = (code, message) => ({ ok: false, error: { code, message } });
const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' };

export function htmlToText(html) {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '';
  const body = html.replace(/<(script|style|noscript|svg|head)[\s\S]*?<\/\1>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ').replace(/<\/?(p|div|br|li|h[1-6]|tr|section|article)[^>]*>/gi, '\n').replace(/<[^>]+>/g, ' ');
  const dec = (s) => s.replace(/&(amp|lt|gt|quot|nbsp|#39);/g, (m) => ENTITIES[m]);
  return { title: dec(title).replace(/\s+/g, ' ').trim().slice(0, 200), text: dec(body).replace(/[ \t\f\v]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim() };
}

export const webReader = {
  id: 'web_read_page',
  description: 'Read the text of one web page, only when the user gave a url or a web_search result needs a closer look.',
  inputSchema: { type: 'object', properties: { url: { type: 'string', minLength: 8, maxLength: 2000 }, maxChars: { type: 'integer', minimum: 500, maximum: 20000 } }, required: ['url'] },
  permissions: ['network:http'],
  async execute({ url, maxChars = 8000 }, ctx) {
    const r = await ctx.http.get(url, { accept: 'text/html,text/plain;q=0.9' });
    if (r.status >= 400) return fail('page_unavailable', `The page answered with HTTP ${r.status}.`);
    if (!/^(text\/(html|plain)|application\/xhtml)/i.test(r.contentType)) return fail('unsupported_content', 'Only web pages and plain text can be read.');
    const { title, text } = /html/i.test(r.contentType) ? htmlToText(r.text) : { title: '', text: r.text.trim() };
    ctx.run?.sourceUrls?.add(url);   // the page that was read is a real source
    return { ok: true, result: { url, title, text: text.slice(0, maxChars), truncated: r.truncated || text.length > maxChars } };
  },
};
