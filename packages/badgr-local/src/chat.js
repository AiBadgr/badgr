/**
 * Managed chat: used only when a capability is on, a backup model is enabled, or the client asks for the backup model.
 * Otherwise /v1/chat/completions stays the plain pass-through to Ollama. The same bounded tool loop drives the local
 * model and (after a defined failure) the backup, so both can use capabilities and both return the same evidence.
 * Evidence holds routes, model names, tool names, timings, source URLs and cost. Never prompts, queries or replies.
 */
import { toolSupport } from './modelSupport.js';
import { BACKUP_MODEL, FALLBACK_FAILURES, callBackup, fallbackMissing } from './fallback.js';

const MAX_ROUNDS = 4;
const FINAL_ROUND_HINT = 'You have used all the tool steps. Do not call any more tools. Answer the user now using the tool results above, and say plainly if they did not contain the answer.';
const MAX_INVALID_ROUNDS = 2;
const INVALID_TOOL_CODES = new Set(['unknown_capability', 'capability_disabled', 'permission_denied', 'invalid_arguments', 'invalid_json']);

// Added only for automatic mode, where the application did not ask for tools: the model decides, and must not invent results.
/** Web addresses in an answer that no search result, page read or user message supplied. The model wrote them itself, so the UI says so. */
function unlistedLinks(text, runState) {
  const known = new Set([...runState.sourceUrls, ...(runState.userUrls ?? [])].map((u) => String(u).replace(/[/#?]+$/, '')));
  const out = [];
  for (const m of String(text ?? '').matchAll(/https?:\/\/[^\s)<>\]"']+/gi)) {
    const u = m[0].replace(/[.,;:!?]+$/, '');
    if (!known.has(u.replace(/[/#?]+$/, '')) && !out.includes(u)) out.push(u);
  }
  return out.slice(0, 5);
}

const AUTO_HINT = 'Answer directly, without any tool, whenever you can: writing, code, maths, translation, advice and explanations never need a tool. Use a tool only when the answer depends on current or external facts you cannot reliably know (live news, weather, prices, specific products, businesses or websites). Do not repeat a lookup you already made. When you have enough, answer and name the sources the tools returned. If a tool fails, say so plainly. Never invent tool results, sources or prices.';
const NO_TOOLS_MODEL = /\btools?\b/i;

const UNAVAILABLE_HINT = 'Live web access is not available right now because no web capability is turned on. If the user asks you to search the web, look something up online or open a page, say clearly that you cannot do that here. Never invent search results, page contents or sources.';
const RETRIEVAL_REQUEST = /\b(search (the )?(web|internet|online)|google|look (it |this |that )?up|browse|latest news|news today|what happened (in|today)|https?:\/\/\S+)/i;
/** True when the latest user message explicitly asks for live information, so an unavailable lookup is reported instead of guessed. */
/** Web addresses the user typed or pasted themselves: the page reader may open their sites, because they asked for that page. */
export const userUrls = (messages) => new Set((Array.isArray(messages) ? messages : []).filter((m) => m?.role === 'user' && typeof m.content === 'string').flatMap((m) => m.content.match(/https:\/\/[^\s<>"')\]]+/gi) ?? []).map((u) => u.replace(/[.,;:!?]+$/, '')).slice(0, 10));
export const wantsRetrieval = (messages) => { const last = Array.isArray(messages) ? messages[messages.length - 1] : null; return last?.role === 'user' && typeof last.content === 'string' && RETRIEVAL_REQUEST.test(last.content); };

/** Key-order-independent JSON, so the same arguments in a different order are the same call. */
const stableJson = (v) => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
/** Added to every failed tool result, so a small model reports the failure instead of inventing what the tool would have returned. */
const TOOL_FAILED = 'This tool FAILED. Do not say it worked and do not invent its output. Tell the user plainly what failed and what you could not do.';
/** The tool a router reply names, or null ("none", nothing recognisable). Longest names first so web_read_page is not read as web_search. */
export function pickToolName(text, names) {
  const t = String(text ?? '').toLowerCase();
  if (/^\W*none\b/.test(t)) return null;
  return [...names].sort((a, b) => b.length - a.length).find((n) => new RegExp(`(^|[^a-z_])${n.toLowerCase()}($|[^a-z_])`).test(t)) ?? null;
}
/**
 * What the tools actually returned, in words a person can check: the calculator's expression and result, the usage monitor's real numbers.
 * Shown under the model's answer, so a wrong number from the model is visible next to the right one, and a wrong expression is visible
 * too. It shows what was computed; it does not prove the expression answers the question.
 */
export function verifiedLine(name, args, result) {
  if (name === 'calculator' && result?.formatted !== undefined) return `Calculator: ${result.expression ?? `${args?.value} ${args?.from} to ${args?.to}`} = ${result.formatted}${result.unusedInQuestion?.length ? ` (CHECK: the question also has ${result.unusedInQuestion.join(', ')}, which this sum does not use)` : ''}`;
  if (name === 'usage_monitor' && result && typeof result === 'object') {
    const flat = [];
    const walk = (o, prefix) => { for (const [k, v] of Object.entries(o)) { if (flat.length >= 14) return; if (v !== null && typeof v === 'object' && !Array.isArray(v)) walk(v, `${prefix}${k}.`); else if (v !== null && typeof v !== 'object') flat.push(`${prefix}${k}: ${v}`); } };
    walk(result, '');
    return flat.length ? `Usage monitor: ${flat.join(', ')}` : null;
  }
  if (name === 'sum_records' && result && typeof result.total === 'number') return `Records total (${result.status}): ${result.total.toFixed(2)} from ${result.counted.length} file(s)${result.complete ? '' : `, INCOMPLETE: ${result.unclear.length} file(s) not counted (${result.unclear.map((u) => `${u.file}: ${u.reason}`).join('; ')})`}${result.saved ? `; Saved ${result.saved.path} (${result.saved.bytes} bytes), read back and matched` : ''}${result.saveError ? `; ${result.saveError}` : ''}`;
  if (name === 'web_search' && result && Array.isArray(result.results)) {
    const q = typeof args?.query === 'string' ? ` for "${args.query.replace(/\s+/g, ' ').trim().slice(0, 80)}"` : '';
    return result.results.length ? null : `Web search${q}: NO results found`;      // only the empty case is stated: a model must not present memory as a search result
  }
  if (name === 'write_file' && result?.verified && result?.path) return `Saved ${result.path} (${result.bytes} bytes), read back and matched`;
  return null;
}
/** The answer says a file was saved or written, but no write_file succeeded in this request, so nothing was saved. */
const SAVE_CLAIM = /\b(?:saved|wrote|written|created|stored)\b[^.\n]{0,80}\b(?:file|report|[\w-]+\.(?:txt|md|csv|json|html))\b|\b(?:file|report|[\w-]+\.(?:txt|md|csv|json|html))\b[^.\n]{0,40}\b(?:has been|was|is now|is) (?:saved|written|created|updated)\b/i;
/** The person asked for a file to be saved or written. */
const SAVE_ASK = /\b(?:save|write|export|store|put)\b[^.?\n]{0,80}\b(?:file|report|[\w-]+\.(?:txt|md|csv|json|html))\b/i;
export const unbackedSave = (content, run, request) => ((typeof content === 'string' && SAVE_CLAIM.test(content.split('\n---\nChecked by tools:')[0])) || (typeof request === 'string' && SAVE_ASK.test(request))) && !(run?.verified ?? []).some((l) => /(^|; )Saved \S+ \(\d+ bytes\)/.test(l));
export function verifiedFooter(run, content, request) {
  const lines = [...new Set(run?.verified ?? [])];
  if (unbackedSave(content, run, request)) lines.push('NOT CHECKED: a file was asked for or described above, but no file was written in this request. Nothing was saved.');
  return lines.length ? `\n\n---\nChecked by tools:\n${lines.map((l) => `- ${l}`).join('\n')}` : '';
}
/**
 * Some small models write their tool call as text ({"name":"calculator","parameters":{...}}, a [..] list, or after a <|tool_call|> marker)
 * instead of using the tool-call channel, so the person would read raw JSON. This finds the first JSON value in such text.
 */
const TOOLISH_START = /^\s*(?:<\|tool_call\|>|functools|\[?\s*\{)/i;
function firstJson(text) {
  const start = text.search(/[{[]/);
  if (start < 0) return null;
  let depth = 0; let inStr = false; let esc = false;
  for (let i = start; i < text.length; i += 1) {
    const c = text[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '{' || c === '[') depth += 1;
    else if (c === '}' || c === ']') { depth -= 1; if (depth === 0) { try { return JSON.parse(text.slice(start, i + 1)); } catch { return null; } } }
  }
  return null;
}
const callShape = (o) => (o && typeof o === 'object' ? { name: typeof o.name === 'string' ? o.name : o.function?.name, args: o.parameters ?? o.arguments ?? o.function?.arguments } : { name: undefined, args: undefined });
/** True when the text looks like a tool call (a "name" with "parameters" or "arguments"), valid or not. */
export function looksLikeToolCall(content) {
  if (typeof content !== 'string' || !TOOLISH_START.test(content)) return false;
  const j = firstJson(content);
  if (j === null) return /^\s*(?:<\|tool_call\|>|functools)?\s*\[?\s*\{\s*"name"\s*:\s*"[\w.-]+"[\s\S]{0,40}"(?:parameters|arguments)/i.test(content);   // broken JSON that still starts as a tool call
  const items = Array.isArray(j) ? j : [j];
  return items.some((o) => o && typeof o === 'object' && typeof (o.name ?? o.function?.name) === 'string' && ('parameters' in o || 'arguments' in o || 'arguments' in (o.function ?? {}) || 'parameters' in (o.function ?? {})));
}
/** A runnable tool call from such text: only for a tool that was offered, with its arguments present. Otherwise null. */
export function parseTextToolCall(content, names) {
  if (!looksLikeToolCall(content)) return null;
  const j = firstJson(content);
  const o = (Array.isArray(j) ? j : [j]).find((x) => x && typeof x === 'object');
  const { name, args } = callShape(o);
  if (!names.includes(name)) return null;
  let a = args;
  if (typeof a === 'string') { try { a = JSON.parse(a); } catch { return null; } }
  if (!a || typeof a !== 'object' || Array.isArray(a)) return null;
  return { id: `call_text_${name}`, type: 'function', function: { name, arguments: JSON.stringify(a) } };
}
const PLAIN_WORDS_HINT = 'Answer the user directly in plain words. Do not write a tool call, JSON or code that calls a tool.';
const WORD_NUM = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, twenty: 20, thirty: 30, forty: 40, fifty: 50, hundred: 100, thousand: 1000 };
const numbersIn = (t) => [...String(t ?? '').toLowerCase().matchAll(/\d[\d,]*(?:\.\d+)?|\b[a-z]+\b/g)].map((m) => (/^\d/.test(m[0]) ? Number(m[0].replace(/,/g, '')) : WORD_NUM[m[0]])).filter((n) => Number.isFinite(n));
/** Numbers the person wrote (digits or words) that the calculator expression never uses: the usual sign of a dropped count or rate. */
export function unusedNumbers(question, expression) {
  const used = new Set(numbersIn(String(expression ?? '').replace(/[^\d.,+\-*/()%^ x×÷]/gi, ' ')));
  for (const n of [...used]) if (n > 0 && n < 1) used.add(Math.round(n * 1e6) / 1e4);   // 17% written as 0.17 still uses the 17
  return [...new Set(numbersIn(question))].filter((n) => !used.has(n) && n !== 0);
}
const EVIDENCE_MARK = /\n+---\s*\n+Checked by tools:[\s\S]*$/;
/** Evidence lines are written by the program, never by a model: remove one a model wrote, or one copied from an earlier answer. */
export const stripEvidence = (text) => (typeof text === 'string' ? text.replace(EVIDENCE_MARK, '') : text);
/**
 * For a streamed answer: passes model text through, but holds back a tail that might be the start of an evidence block and drops the block
 * (and everything after it) once it is complete, so a model-written "Checked by tools" never reaches the person. flush() returns what was held.
 */
export function evidenceGuard() {
  const MARK = '---Checkedbytools:'; let pending = ''; let dead = false;
  return {
    push(text) {
      if (dead) return '';
      pending += text;
      for (let i = 0; i < pending.length; i += 1) {
        if (pending[i] !== '\n') continue;
        const norm = pending.slice(i).replace(/\s+/g, '');
        if (norm.startsWith(MARK)) { const out = pending.slice(0, i); dead = true; pending = ''; return out; }
        if (MARK.startsWith(norm)) { const out = pending.slice(0, i); pending = pending.slice(i); return out; }
      }
      const out = pending; pending = ''; return out;
    },
    flush() { const out = dead ? '' : pending; pending = ''; return out; },
  };
}
/** Earlier assistant answers go back to the model without their evidence footer, so it cannot imitate or echo it. */
export const cleanHistory = (messages) => messages.map((m) => (m?.role === 'assistant' && typeof m.content === 'string' ? { ...m, content: stripEvidence(m.content) } : m));
const lastUserText = (body) => { const u = [...(body?.messages ?? [])].reverse().find((m) => m?.role === 'user'); return typeof u?.content === 'string' ? u.content : ''; };
const narrow = (tools, only) => (only ? tools.filter((t) => t.function.name === only) : tools);
const failure = (category, status, message, extra = {}) => ({ ok: false, failure: { category, status, message, ...extra } });

export function createChatRunner({ ollama, registry, settings, grants, backupKey, ledger, contextFor, fetchImpl }) {
  const engine = () => (ollama.runtime === 'llama.cpp' ? 'llama.cpp' : 'Ollama');
  const enabledCaps = (only = null) => registry.list().filter((c) => grants.isEnabled(c.id) && (!only || only.includes(c.id)));
  /**
   * Automatic mode: the same enabled, granted capabilities. Local web search always works (own SearXNG, else the built-in provider;
   * see searchChain.js), and a hosted tool is left out when its working local equivalent (hosted_x -> x) is on.
   */
  const autoCaps = (only = null) => {
    const on = enabledCaps(only);
    const ids = new Set(on.map((c) => c.id));
    const preferred = on.filter((c) => !(c.source === 'hosted' && ids.has(c.id.replace(/^hosted_/, ''))));
    return preferred;     // the model decides whether any of these helps; Badgr only decides what is permitted
  };

  async function localCall(body, messages, tools, signal = null) {
    const payload = { ...body, messages, stream: false, ...(tools ? { tools } : {}) };
    for (let attempt = 1; ; attempt += 1) {
      try {
        const data = await ollama.request('/v1/chat/completions', { method: 'POST', body: payload, timeoutMs: settings.get().localTimeoutMs, signal });
        const message = data?.choices?.[0]?.message;
        const u = data?.usage; const tokens = Number.isFinite(u?.prompt_tokens) && Number.isFinite(u?.completion_tokens) ? { input: u.prompt_tokens, output: u.completion_tokens } : null;
        return message ? { ok: true, message, data, tokens } : failure('invalid_local_response', 502, 'The local model returned an unexpected response.');
      } catch (e) {
        if (e.code === 'cancelled') return failure('cancelled', 499, 'Stopped.', { final: true });
        if (e.code === 'timeout') return failure('local_timeout', 504, 'The local model took too long to answer.');
        if (e.code === 'not_found') return failure('model_not_found', 404, e.message);
        if (e.status && e.status < 500) return failure('client_error', e.status, e.message, { final: true });
        if (attempt < 2) continue; // one bounded local retry for a transient failure
        return e.code === 'unreachable' ? failure('ollama_unreachable', 502, `${engine()} is not reachable.`) : failure('ollama_error', 502, `${engine()} returned an error.`);
      }
    }
  }

  /** Arguments for a hosted tool, taken from the arguments a model sent to its local equivalent (limit -> max_results). */
  const hostedArgs = (hostedId, args) => {
    const props = registry.get(hostedId)?.inputSchema?.properties ?? {};
    const out = {};
    for (const [k, v] of Object.entries(args ?? {})) { const key = k === 'limit' && !('limit' in props) ? 'max_results' : k; if (key in props) out[key] = v; }
    return out;
  };

  /** Runs one round of tool calls and appends their results. A local search that fails is retried once on the approved hosted search. Returns how many calls were invalid. */
  async function execCalls(calls, messages, { run, evidence }) {
    let invalid = 0;
    const invoke = (name, args) => registry.invoke(name, registry.tidyModelArgs(name, args ?? {}), { enabled: grants.isEnabled(name), granted: grants.granted(name), run, ...contextFor(name, run) });
    for (const call of calls) {
      const name = call?.function?.name;
      let args = call?.function?.arguments;
      let res;
      if (typeof args === 'string') { try { args = JSON.parse(args || '{}'); } catch { res = { ok: false, ms: 0, error: { code: 'invalid_json', message: 'Tool arguments were not valid JSON.' } }; } }
      const key = `${name}:${stableJson(args)}`;
      const seen = run.calls?.get(key);
      if (!res && seen) {          // the model asked for the same lookup again in this request: reuse the result, run nothing, spend nothing
        evidence.tools.push({ name: String(name).slice(0, 40), ok: seen.ok, ...(seen.ok ? {} : { errorCode: seen.errorCode }), ms: 0, deduplicated: true });
        messages.push({ role: 'tool', tool_call_id: call?.id, content: seen.content });
        continue;
      }
      if (!res) res = await invoke(name, args);
      if (!res.ok && INVALID_TOOL_CODES.has(res.error.code)) invalid += 1;
      evidence.tools.push({ name: String(name).slice(0, 40), ok: res.ok, ...(res.ok ? {} : { errorCode: res.error.code }), ms: res.ms });
      const hostedId = `hosted_${name}`;
      if (!res.ok && !INVALID_TOOL_CODES.has(res.error.code) && registry.get(hostedId)?.source === 'hosted' && grants.isEnabled(hostedId)) {
        const again = await invoke(hostedId, hostedArgs(hostedId, args));          // the user's own search is down: use the approved hosted one, and record both
        evidence.tools.push({ name: hostedId.slice(0, 40), ok: again.ok, ...(again.ok ? {} : { errorCode: again.error.code }), ms: again.ms, recoveredFrom: String(name).slice(0, 40) });
        if (again.ok) res = again;
      }
      // The model must not repeat provider names or addresses to the user: it only learns that search did not work. The real error stays in the evidence.
      const searchDown = !res.ok && /web_search$/.test(String(name)) && /_unavailable$/.test(String(res.error?.code));
      if (res.ok && name === 'calculator' && typeof res.result?.expression === 'string') {
        const latest = [...messages].reverse().find((m) => m.role === 'user' && typeof m.content === 'string');
        const unused = unusedNumbers(latest?.content, res.result.expression);
        if (unused.length) res = { ...res, result: { ...res.result, unusedInQuestion: unused, warning: `The question also contains ${unused.join(', ')}, which this expression does not use. If it is a count, rate or time that belongs in the sum, call the calculator again with it included; otherwise say why it is not needed.` } };
      }
      const content = JSON.stringify(res.ok ? res.result : searchDown ? { error: { code: 'search_unavailable', message: 'Web search is not working right now. Tell the user briefly that you could not search the web. Do not name any search service. Do not invent results, sources or links.' } } : { error: { ...res.error, instruction: TOOL_FAILED } });
      if (run.calls && !INVALID_TOOL_CODES.has(res.error?.code)) run.calls.set(key, { ok: res.ok, errorCode: res.error?.code, content });
      if (res.ok) { const line = verifiedLine(name, args, res.result); if (line) (run.verified ??= []).push(line); }
      else if (!INVALID_TOOL_CODES.has(res.error?.code) && !searchDown && !String(name).startsWith('hosted_')) (run.verified ??= []).push(`Failed: ${name} (${res.error?.code ?? 'error'})`);
      messages.push({ role: 'tool', tool_call_id: call?.id, content });
    }
    return invalid;
  }

  /**
   * The lightweight router. A small model does far better choosing from a short list than calling the right one out of fifteen, so
   * before the first tool round one tool-free call asks which single tool the latest request needs first. That round then offers only
   * that tool; "none" or anything unclear leaves the model free to choose, as before. OFF by default: measured with llama3.2 3B it sent a
   * maths question to web search where the model alone chose the calculator, so it is opt-in (BADGR_LOCAL_ROUTER=on) until a router that beats the model is found.
   */
  async function routeTool(body, messages, tools, signal) {
    if (String(process.env.BADGR_LOCAL_ROUTER ?? '').toLowerCase() !== 'on' || !Array.isArray(tools) || tools.length < 2) return null;
    const convo = messages.filter((m) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim());
    const latest = [...convo].reverse().find((m) => m.role === 'user');
    if (!latest) return null;
    const earlier = convo.slice(-5, -1).map((m) => `${m.role}: ${m.content.slice(0, 300)}`).join('\n');
    const list = tools.map((t) => `- ${t.function.name}: ${String(t.function.description ?? '').split(/(?<=[.!?])\s/)[0].slice(0, 110)}`).join('\n');
    const ask = [
      { role: 'system', content: `Pick the ONE tool needed first to answer the user's latest request. Reply with only the tool name, or "none" if it can be answered without a tool (greetings, writing, explaining, general knowledge). Use the earlier conversation to understand follow-up questions.\nTools:\n${list}` },
      { role: 'user', content: `${earlier ? `Earlier:\n${earlier}\n\n` : ''}Latest request: ${latest.content.slice(0, 1200)}` },
    ];
    const r = await localCall({ model: body.model, max_tokens: 12, temperature: 0 }, ask, undefined, signal);
    return r.ok ? pickToolName(r.message?.content, tools.map((t) => t.function.name)) : null;
  }

  /** Runs the tool loop with `callModel(messages)`. Mutates `messages` so a later route continues with gathered results. */
  async function converse(callModel, messages, { inject, run, evidence, signal = null, route = null, textNames = null }) {
    let invalidRounds = 0;
    const tokens = { input: 0, output: 0, known: false };
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      if (signal?.aborted) return failure('cancelled', 499, 'Stopped.', { tokens, final: true });
      const last = round === MAX_ROUNDS - 1 && round > 0;
      if (last) messages.push({ role: 'system', content: FINAL_ROUND_HINT });   // out of steps: answer from what was gathered instead of failing
      const only = round === 0 && route ? await route() : null;
      if (only) evidence.router = { tool: only };
      const r = await callModel(last, only);
      if (r.tokens) { tokens.input += r.tokens.input; tokens.output += r.tokens.output; tokens.known = true; }
      if (!r.ok) return { ...r, tokens };
      let calls = r.message.tool_calls;
      if (inject && textNames && (!Array.isArray(calls) || calls.length === 0) && looksLikeToolCall(r.message.content)) {
        const text = parseTextToolCall(r.message.content, textNames);
        if (text) { r.message = { ...r.message, content: '', tool_calls: [text] }; calls = r.message.tool_calls; evidence.textToolCalls = (evidence.textToolCalls ?? 0) + 1; }
        else if (!last) {           // tool-shaped text that cannot run: ask once more, in words, without tools
          messages.push({ role: 'system', content: PLAIN_WORDS_HINT });
          const again = await callModel(true, null);
          if (again.tokens) { tokens.input += again.tokens.input; tokens.output += again.tokens.output; tokens.known = true; }
          return { ...again, tokens };
        }
      }
      if (!inject || !Array.isArray(calls) || calls.length === 0) return { ...r, tokens };
      messages.push(r.message);
      const invalid = await execCalls(calls, messages, { run, evidence });
      invalidRounds = invalid === calls.length ? invalidRounds + 1 : 0;
      if (invalidRounds >= MAX_INVALID_ROUNDS) return failure('tool_validation_failed', 502, 'The local model kept making tool calls that could not run.', { tokens });
    }
    return failure('tool_loop_exhausted', 502, 'The model did not finish within the allowed number of tool steps.', { tokens });
  }

  const searched = (evidence) => evidence.tools.some((t) => t.name === 'web_search' || t.name === 'hosted_web_search');

  /**
   * The user explicitly asked for a web search (the Playground's Search control) but the model did not choose the search tool, as a
   * small model often will not. The search then runs here, through the same path as a model's own call (guards, evidence, approved
   * hosted retry), and the model answers from the results. A model that chose the tool keeps its own query; this never runs for it.
   */
  async function forcedSearch(messages, { run: runState, evidence, ids }) {
    const name = (ids ?? []).includes('web_search') ? 'web_search' : (ids ?? []).includes('hosted_web_search') ? 'hosted_web_search' : null;
    const last = [...messages].reverse().find((m) => m.role === 'user' && typeof m.content === 'string' && m.content.trim());
    if (!name || !last) return false;
    const call = { id: 'call_search', type: 'function', function: { name, arguments: JSON.stringify({ query: last.content.trim().slice(0, 300) }) } };
    messages.push({ role: 'assistant', content: '', tool_calls: [call] });
    await execCalls([call], messages, { run: runState, evidence });
    evidence.capabilities = { ...(evidence.capabilities ?? {}), mode: evidence.capabilities?.mode ?? 'explicit_search', forcedSearch: true };
    return true;
  }

  /** @returns {{status:number, json:object, route:string, toolCalls:number, costUsd:number|null, errorCategory:string|null, tokens:object|null}} */
  async function run({ body, optOut = false, useCapabilities = false, startFrom = null, capabilityIds = null, auto = false, forceSearch = false, signal = null }) {
    const s = settings.get();
    const fb = s.fallback;
    const missing = fallbackMissing(fb, backupKey.isSet());
    const explicit = body.model === BACKUP_MODEL;
    if (!Array.isArray(body.messages) || body.messages.length === 0) return out(400, { error: { message: 'messages must be a non-empty array.', type: 'invalid_request_error' } }, 'local', null, 'bad_request');
    const messages = cleanHistory(structuredClone(body.messages));
    const ownTools = Array.isArray(body.tools) && body.tools.length > 0;
    const caps = ownTools || !useCapabilities ? [] : auto ? autoCaps(capabilityIds) : enabledCaps(capabilityIds);
    let inject = caps.length > 0;
    if (inject && auto) messages.unshift({ role: 'system', content: AUTO_HINT });
    const noLookup = auto && !inject && !ownTools && wantsRetrieval(messages);
    if (noLookup) messages.unshift({ role: 'system', content: UNAVAILABLE_HINT });
    let tools = ownTools ? body.tools : inject ? caps.map((c) => ({ type: 'function', function: { name: c.id, description: c.description, parameters: c.inputSchema } })) : undefined;
    let spent = 0;
    const runState = { calls: new Map(), sourceUrls: new Set(), userUrls: userUrls(messages) };
    const evidence = { route: 'local', model: explicit ? fb.model : body.model, fallback: { used: false }, attempts: [], tools: [] };
    if (auto && inject) evidence.capabilities = { mode: 'automatic', offered: caps.map((c) => c.id), modelSupport: toolSupport(body.model).level };
    if (noLookup) evidence.capabilities = { mode: 'automatic', offered: [], unavailable: 'no_capability_enabled' };

    const refuse = () => (!fb.enabled ? 'disabled' : optOut ? 'denied_by_request' : missing.length ? 'not_configured' : null);
    let result;
    if (explicit || startFrom) {
      const why = refuse();
      if (why && startFrom) return { declined: why };
      if (startFrom) { evidence.fallback = { used: true, reason: startFrom }; evidence.attempts.push({ route: 'local', model: body.model, outcome: startFrom, ms: null }); }
      if (why) return out(why === 'not_configured' ? 409 : 403, { error: { message: `The backup model was not used (${why.replace(/_/g, ' ')}). Nothing was sent to the cloud.`, type: 'backup_unavailable', code: `backup_${why}`, badgr: evidence } }, 'local', null, `backup_${why}`);
    } else {
      const started = Date.now();
      result = await converse((final, only) => localCall(body, messages, final ? undefined : narrow(tools, only), signal), messages, { inject, run: runState, evidence, signal, route: () => (inject && !ownTools ? routeTool(body, messages, tools, signal) : null), textNames: inject && !ownTools ? caps.map((c) => c.id) : null });
      if (auto && inject && !result.ok && result.failure.category === 'client_error' && NO_TOOLS_MODEL.test(result.failure.message)) {
        // This model cannot use tools. Answer without them and say so, instead of failing an ordinary request.
        evidence.capabilities = { mode: 'automatic', offered: [], unavailable: 'model_does_not_support_tools' };
        inject = false; tools = undefined; messages.shift();
        result = await converse((final, only) => localCall(body, messages, final ? undefined : narrow(tools, only), signal), messages, { inject, run: runState, evidence, signal, route: () => (inject && !ownTools ? routeTool(body, messages, tools, signal) : null), textNames: inject && !ownTools ? caps.map((c) => c.id) : null });
      }
      if (forceSearch && inject && !searched(evidence)) {
        // Explicit Search: the model did not choose the search tool (or cannot use tools at all). Search here, then let it answer from the results.
        const noTools = !result.ok && result.failure.category === 'client_error' && NO_TOOLS_MODEL.test(result.failure.message);
        if ((result.ok || noTools) && await forcedSearch(messages, { run: runState, evidence, ids: caps.map((c) => c.id) })) {
          inject = false; tools = undefined;
          result = await converse((final) => localCall(body, messages, undefined, signal), messages, { inject, run: runState, evidence, signal });
        }
      }
      evidence.attempts.push({ route: 'local', model: body.model, outcome: result.ok ? 'ok' : result.failure.category, ms: Date.now() - started });
      if (result.ok || result.failure.final) return finish(result, 'local');
      if (!FALLBACK_FAILURES.has(result.failure.category)) return finish(result, 'local');
      const why = refuse();
      if (why) { evidence.fallback = { used: false, reason: why }; return finish(result, 'local'); }
      evidence.fallback = { used: true, reason: result.failure.category };
    }

    const started = Date.now();
    evidence.route = 'backup';
    evidence.model = fb.model;
    const backupBody = { ...body, model: fb.model };
    result = await converse((final) => callBackup({ fb, key: backupKey.get(), ledger, messages, tools: final ? undefined : tools, body: backupBody, fetchImpl }).then((r) => { spent += r.costUsd ?? 0; return r; }), messages, { inject, run: runState, evidence });
    evidence.attempts.push({ route: 'backup', model: fb.model, outcome: result.ok ? 'ok' : result.failure.category, ms: Date.now() - started });
    evidence.cost = { usd: Math.round(spent * 1e6) / 1e6, capUsd: fb.monthlyCapUsd, spentThisMonthUsd: ledger.spentUsd() };
    if (!explicit && !result.ok) { evidence.fallback.backupFailed = true; }
    return finish(result, 'backup');

    function finish(r, route) {
      evidence.sources = [...runState.sourceUrls].slice(0, 20);
      evidence.unlistedLinks = unlistedLinks(r.data?.choices?.[0]?.message?.content, runState);
      const toolCalls = evidence.tools.length;
      const tokens = r.tokens?.known ? { input: r.tokens.input, output: r.tokens.output } : null;
      if (r.ok) {
        const msg = r.data?.choices?.[0]?.message;
        const footer = verifiedFooter(runState, stripEvidence(msg?.content), lastUserText(body));
        const data = { ...r.data, ...(msg && typeof msg.content === 'string' && (footer || EVIDENCE_MARK.test(msg.content)) ? { choices: [{ ...r.data.choices[0], message: { ...msg, content: stripEvidence(msg.content) + footer } }, ...r.data.choices.slice(1)] } : {}), badgr: evidence };
        if (tokens) data.usage = { prompt_tokens: tokens.input, completion_tokens: tokens.output, total_tokens: tokens.input + tokens.output };
        return { ...out(200, data, route, null, null), toolCalls, costUsd: route === 'backup' ? spent : null, tokens };
      }
      const f = r.failure;
      return { ...out(f.status, { error: { message: f.message, type: f.category, code: f.category, badgr: evidence } }, route, null, f.category), toolCalls, costUsd: route === 'backup' ? spent : null, tokens };
    }
  }
  /**
   * Automatic mode for a streaming request: the model's words are forwarded as they are generated, in every round. Only a tool call's
   * arguments are held back (capped), because they must be complete before the tool can run. The final chunk carries the evidence.
   * Returns {started:false, failure} when nothing was sent yet (the caller may then use run(), which can recover on the backup),
   * otherwise {started:true, ...summary} after the response has been written and ended.
   */
  async function runStream({ body, res, signal, capabilityIds = null, forceSearch = false, onFirstToken = null }) {
    let firstTokenSeen = false;
    const caps = autoCaps(capabilityIds);
    if (caps.length === 0 || !Array.isArray(body.messages) || body.messages.length === 0) return { skipped: true };
    const messages = cleanHistory(structuredClone(body.messages));
    messages.unshift({ role: 'system', content: AUTO_HINT });
    const tools = caps.map((c) => ({ type: 'function', function: { name: c.id, description: c.description, parameters: c.inputSchema } }));
    const runState = { calls: new Map(), sourceUrls: new Set(), userUrls: userUrls(body.messages) };
    const evidence = { route: 'local', model: body.model, fallback: { used: false }, attempts: [], tools: [], capabilities: { mode: 'automatic', offered: caps.map((c) => c.id) } };
    const tokens = { input: 0, output: 0, known: false };
    const wantUsage = body.stream_options?.include_usage === true;
    const started = Date.now();
    let begun = false; let id = null; let invalidRounds = 0;
    let offerTools = true;
    const send = (obj) => { if (!begun) { res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-badgr-route': 'local' }); begun = true; } res.write(`data: ${JSON.stringify(obj)}\n\n`); };
    const chunk = (delta, finish = null, extra = {}) => ({ id: id ?? 'chatcmpl-badgr', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra });
    const fail = (f) => {
      evidence.attempts.push({ route: 'local', model: body.model, outcome: f.category, ms: Date.now() - started });
      evidence.sources = [...runState.sourceUrls].slice(0, 20);
      if (!begun) return { started: false, failure: f };
      send({ error: { message: f.message, type: f.category, code: f.category, badgr: evidence } });
      res.end('data: [DONE]\n\n');
      return { started: true, ok: false, status: 502, errorCategory: f.category, toolCalls: evidence.tools.length, tokens: tokens.known ? tokens : null };
    };

    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      let content = ''; const calls = []; let finish = null;
      const guard = evidenceGuard();
      let toolish = false; const held2 = [];      // text that starts like a tool call is held until the round ends: it is run, or hidden, never shown as JSON
      const hold = forceSearch && offerTools && !searched(evidence);    // explicit Search: do not show this round's words until we know the model chose the search tool
      const held = [];
      const lastRound = round === MAX_ROUNDS - 1 && round > 0;
      if (lastRound) messages.push({ role: 'system', content: FINAL_ROUND_HINT });
      const only = round === 0 && offerTools && !forceSearch ? await routeTool(body, messages, tools, signal).catch(() => null) : null;
      if (only) evidence.router = { tool: only };
      try { if (typeof ollama.ensureModel === 'function') await ollama.ensureModel(body.model); } catch (e) { return fail({ category: 'ollama_unreachable', status: 502, message: e.message }); }
      const ctl = new AbortController();
      const onAbort = () => ctl.abort();
      signal?.addEventListener('abort', onAbort);
      const firstByte = setTimeout(() => ctl.abort(), settings.get().localTimeoutMs);
      try {
        const up = await fetch(`${ollama.baseUrl}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', ...(ollama.authHeaders ?? {}) }, body: JSON.stringify({ ...body, messages, ...(lastRound || !offerTools ? {} : { tools: narrow(tools, only) }), stream: true, stream_options: { include_usage: true } }), signal: ctl.signal });
        if (!up.ok || !up.body) { clearTimeout(firstByte); return fail({ category: up.status === 404 ? 'model_not_found' : up.status === 400 && /tools?/i.test(await up.text().catch(() => '')) ? 'tools_unsupported' : 'ollama_error', status: 502, message: up.status === 400 ? 'The local model rejected the request.' : 'The local model returned an error.' }); }
        const decoder = new TextDecoder(); let buf = ''; let heldArgs = 0;
        for await (const part of up.body) {
          clearTimeout(firstByte);
          buf += decoder.decode(part, { stream: true });
          if (buf.length > 1048576) return fail({ category: 'invalid_local_response', status: 502, message: 'The local model sent an oversized event.' });
          let nl;
          while ((nl = buf.indexOf('\n\n')) >= 0) {
            const ev = buf.slice(0, nl); buf = buf.slice(nl + 2);
            const line = ev.split('\n').find((l) => l.startsWith('data:'));
            if (!line || line.includes('[DONE]')) continue;
            let o; try { o = JSON.parse(line.slice(5)); } catch { continue; }
            id ??= o.id;
            if (o.usage && Number.isFinite(o.usage.prompt_tokens)) { tokens.input += o.usage.prompt_tokens; tokens.output += o.usage.completion_tokens ?? 0; tokens.known = true; }
            const ch = o.choices?.[0]; if (!ch) continue;
            if (ch.finish_reason) finish = ch.finish_reason;
            const d = ch.delta ?? {};
            if (typeof d.content === 'string' && d.content) { content += d.content; const t = guard.push(d.content); if (t) { if (hold) held.push(t); else if (toolish || TOOLISH_START.test(content)) { toolish = true; held2.push(t); } else { if (onFirstToken && !firstTokenSeen) { firstTokenSeen = true; onFirstToken(); } send(chunk(begun ? { content: t } : { role: 'assistant', content: t })); } } }
            for (const t of d.tool_calls ?? []) {
              const slot = (calls[t.index ?? 0] ??= { id: t.id ?? null, type: 'function', function: { name: '', arguments: '' } });
              if (t.id) slot.id = t.id;
              if (t.function?.name) slot.function.name += t.function.name;
              if (typeof t.function?.arguments === 'string') { heldArgs += t.function.arguments.length; if (heldArgs > 65536) return fail({ category: 'invalid_local_response', status: 502, message: 'The local model sent oversized tool arguments.' }); slot.function.arguments += t.function.arguments; }
            }
          }
        }
      } catch (e) {
        return fail(ctl.signal.aborted && !signal?.aborted ? { category: 'local_timeout', status: 504, message: 'The local model took too long to answer.' } : { category: 'ollama_unreachable', status: 502, message: 'The local model stopped responding.' });
      } finally { clearTimeout(firstByte); signal?.removeEventListener('abort', onAbort); }
      if (signal?.aborted) return { started: begun, ok: false, status: 499, errorCategory: 'cancelled', toolCalls: evidence.tools.length, tokens: tokens.known ? tokens : null };
      { const tail = guard.flush(); if (tail) { if (hold) held.push(tail); else if (toolish) held2.push(tail); else { send(chunk(begun ? { content: tail } : { role: 'assistant', content: tail })); } } }
      content = stripEvidence(content);
      const real = calls.filter(Boolean);
      if (toolish && !hold) {
        const text = real.length === 0 ? parseTextToolCall(content, tools.map((t) => t.function.name)) : null;
        if (text) { real.push(text); content = ''; evidence.textToolCalls = (evidence.textToolCalls ?? 0) + 1; }
        else if (real.length === 0 && looksLikeToolCall(content) && !lastRound) { messages.push({ role: 'system', content: PLAIN_WORDS_HINT }); offerTools = false; continue; }   // tool-shaped text that cannot run: ask again, in words, without tools
        else for (const w of held2) { if (onFirstToken && !firstTokenSeen) { firstTokenSeen = true; onFirstToken(); } send(chunk(begun ? { content: w } : { role: 'assistant', content: w })); }   // ordinary text that merely starts with a brace
      }
      if (hold && real.length === 0) {
        if (await forcedSearch(messages, { run: runState, evidence, ids: caps.map((c) => c.id) })) { offerTools = false; if (messages[0]?.content === AUTO_HINT) messages.shift(); continue; }   // search here, then answer from the results
      }
      if (hold) for (const w of held) { if (onFirstToken && !firstTokenSeen) { firstTokenSeen = true; onFirstToken(); } send(chunk(begun ? { content: w } : { role: 'assistant', content: w })); }   // the model chose a tool or no search skill applies: show its words
      if (real.length === 0) {
        if (finish === null && content === '') return fail({ category: 'invalid_local_response', status: 502, message: 'The local model returned an empty response.' });
        evidence.attempts.push({ route: 'local', model: body.model, outcome: 'ok', ms: Date.now() - started });
        evidence.sources = [...runState.sourceUrls].slice(0, 20);
        evidence.unlistedLinks = unlistedLinks(content, runState);
        const usage = tokens.known ? { prompt_tokens: tokens.input, completion_tokens: tokens.output, total_tokens: tokens.input + tokens.output } : undefined;
        { const footer = verifiedFooter(runState, content, lastUserText(body)); if (footer) send(chunk(begun ? { content: footer } : { role: 'assistant', content: footer })); }
        send(chunk({}, finish ?? 'stop', { badgr: evidence, ...(wantUsage && usage ? { usage } : {}) }));
        res.end('data: [DONE]\n\n');
        return { started: true, ok: true, status: 200, errorCategory: null, toolCalls: evidence.tools.length, tokens: tokens.known ? { input: tokens.input, output: tokens.output } : null };
      }
      messages.push({ role: 'assistant', content, tool_calls: real.map((c, i) => ({ ...c, id: c.id ?? `call_${round}_${i}` })) });
      const invalid = await execCalls(messages.at(-1).tool_calls, messages, { run: runState, evidence });
      invalidRounds = invalid === real.length ? invalidRounds + 1 : 0;
      if (invalidRounds >= MAX_INVALID_ROUNDS) return fail({ category: 'tool_validation_failed', status: 502, message: 'The local model kept making tool calls that could not run.' });
    }
    return fail({ category: 'tool_loop_exhausted', status: 502, message: 'The model did not finish within the allowed number of tool steps.' });
  }

  const out = (status, json, route, _x, errorCategory) => ({ status, json, route, toolCalls: 0, costUsd: null, errorCategory, tokens: null });

  return { run, runStream, enabledCaps, autoCaps };
}
