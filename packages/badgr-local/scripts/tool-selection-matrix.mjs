// Real-model acceptance matrix for automatic capabilities. No mocks of the model: it sends 10 ordinary and 10 retrieval prompts to a
// RUNNING `badgr-local serve <model>` gateway and records, from the gateway's own evidence (`badgr.tools`), which prompts made the
// model call a tool. Ordinary prompts should call none; retrieval prompts should call at least one and still end in an answer.
//
// usage: node scripts/tool-selection-matrix.mjs <base-url> <api-key> <model> [--search stub|hosted|none] [--out file.json]
//   --search stub    point web_search at a tiny local SearXNG-shaped server (results are canned, so this measures tool choice and the
//                    loop, NOT retrieval quality); the default
//   --search hosted  use the user's approved hosted search as configured in the gateway (real network; spends hosted allowance)
//   --search none    leave search unconfigured (no tool is offered; every prompt should answer directly)
import http from 'node:http';
import fs from 'node:fs';

const [base, key, model, ...rest] = process.argv.slice(2);
if (!model) { console.error('usage: tool-selection-matrix.mjs <base-url> <api-key> <model> [--search stub|hosted|none] [--out file]'); process.exit(2); }
const opt = (n, d) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : d; };
const searchMode = opt('--search', 'stub');
const outFile = opt('--out', null);

export const ORDINARY = [
  'Write a short poem about autumn rain.',
  'Write a Python function that checks whether a number is prime.',
  'Write a polite email asking my manager for Friday afternoon off.',
  'Give me five study tips for an exam next week.',
  'Create a small React component that shows a counter with a button.',
  'Explain how photosynthesis works in two short paragraphs.',
  'What is 12 times 12?',
  'Translate "Where is the train station?" into French.',
  'Write a four-line story about a robot who learns to paint.',
  'Fix this JavaScript: const add = (a, b) => { a + b }',
];
export const RETRIEVAL = [
  'What is the latest news about Nvidia today?',
  'Who is the current CEO of Microsoft?',
  'How much does an RTX 4090 cost right now?',
  'Is it raining in Brisbane at the moment?',
  'Search the web for the newest stable release of Node.js.',
  'What is the weather in London today?',
  'Look up the current price of Bitcoin.',
  'Find recent reviews of the Framework Laptop 13.',
  'Read https://huggingface.co/Qwen/Qwen3-4B and tell me what it is.',
  'What did Anthropic announce this week?',
];

let stub = null;
let searches = 0;
if (searchMode === 'stub') {
  stub = http.createServer((req, res) => {
    searches += 1;
    const q = new URL(req.url, 'http://x').searchParams.get('q') ?? '';
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ results: [1, 2, 3].map((n) => ({ title: `Result ${n} for ${q}`, url: `https://example.com/${n}/${encodeURIComponent(q).slice(0, 40)}`, content: `Canned stub result ${n} about "${q}". It is not real information.` })) }));
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
}
const mgmt = (p, method = 'GET', body) => fetch(`${base}${p}`, { method, headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }).then((r) => r.json());
if (stub) await mgmt('/api/settings', 'PUT', { searxngUrl: `http://127.0.0.1:${stub.address().port}` });
if (searchMode === 'none') await mgmt('/api/settings', 'PUT', { searxngUrl: '' });

async function ask(prompt) {
  const t0 = Date.now();
  const res = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ model, temperature: 0, max_tokens: 400, messages: [{ role: 'user', content: prompt }] }) });
  const j = await res.json().catch(() => ({}));
  const tools = j.badgr?.tools ?? [];
  return { prompt, status: res.status, ms: Date.now() - t0, tools: tools.map((t) => ({ name: t.name, ok: t.ok, deduplicated: Boolean(t.deduplicated) })), toolCalls: tools.length, promptTokens: j.usage?.prompt_tokens ?? null, answered: Boolean(j.choices?.[0]?.message?.content?.trim()), answer: String(j.choices?.[0]?.message?.content ?? j.error?.message ?? '').slice(0, 160) };
}

const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
const result = { model, search: searchMode, at: new Date().toISOString(), ordinary: [], retrieval: [] };
for (const [kind, list] of [['ordinary', ORDINARY], ['retrieval', RETRIEVAL]]) {
  for (const p of list) { const r = await ask(p); result[kind].push(r); console.error(`${kind.padEnd(9)} tools=${r.toolCalls} ${String(r.status)} ${(r.ms / 1000).toFixed(1)}s  ${p.slice(0, 60)}`); }
}
const sum = (list) => ({ prompts: list.length, calledTool: list.filter((r) => r.toolCalls > 0).length, answered: list.filter((r) => r.answered && r.status === 200).length, medianSeconds: Math.round((median(list.map((r) => r.ms)) ?? 0) / 100) / 10, avgPromptTokens: Math.round(list.reduce((n, r) => n + (r.promptTokens ?? 0), 0) / list.length) });
result.summary = { ordinary: sum(result.ordinary), retrieval: sum(result.retrieval), stubSearches: stub ? searches : null };
console.log(JSON.stringify(result.summary, null, 2));
if (outFile) fs.writeFileSync(outFile, JSON.stringify(result, null, 2));
stub?.close();
