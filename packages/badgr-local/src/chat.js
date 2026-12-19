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
const failure = (category, status, message, extra = {}) => ({ ok: false, failure: { category, status, message, ...extra } });

export function createChatRunner({ ollama, registry, settings, grants, backupKey, ledger, contextFor, fetchImpl }) {
  const engine = () => (ollama.runtime === 'llama.cpp' ? 'llama.cpp' : 'Ollama');
  const enabledCaps = (only = null) => registry.list().filter((c) => grants.isEnabled(c.id) && (!only || only.includes(c.id)));
  /**
   * Automatic mode: the same enabled, granted capabilities, with search from the user's own SearXNG when one is set, otherwise the
   * approved hosted search. A local skill that cannot work yet (web search with no SearXNG address) is not offered, and a hosted
   * tool is left out when its working local equivalent (hosted_x -> x) is on.
   */
  const autoCaps = (only = null) => {
    const hasSearxng = Boolean(settings.get().searxngUrl);
    const on = enabledCaps(only).filter((c) => c.id !== 'web_search' || hasSearxng);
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
      const content = JSON.stringify(res.ok ? res.result : { error: res.error });
      if (run.calls && !INVALID_TOOL_CODES.has(res.error?.code)) run.calls.set(key, { ok: res.ok, errorCode: res.error?.code, content });
      messages.push({ role: 'tool', tool_call_id: call?.id, content });
    }
    return invalid;
  }

  /** Runs the tool loop with `callModel(messages)`. Mutates `messages` so a later route continues with gathered results. */
  async function converse(callModel, messages, { inject, run, evidence, signal = null }) {
    let invalidRounds = 0;
    const tokens = { input: 0, output: 0, known: false };
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      if (signal?.aborted) return failure('cancelled', 499, 'Stopped.', { tokens, final: true });
      const last = round === MAX_ROUNDS - 1 && round > 0;
      if (last) messages.push({ role: 'system', content: FINAL_ROUND_HINT });   // out of steps: answer from what was gathered instead of failing
      const r = await callModel(last);
      if (r.tokens) { tokens.input += r.tokens.input; tokens.output += r.tokens.output; tokens.known = true; }
      if (!r.ok) return { ...r, tokens };
      const calls = r.message.tool_calls;
      if (!inject || !Array.isArray(calls) || calls.length === 0) return { ...r, tokens };
      messages.push(r.message);
      const invalid = await execCalls(calls, messages, { run, evidence });
      invalidRounds = invalid === calls.length ? invalidRounds + 1 : 0;
      if (invalidRounds >= MAX_INVALID_ROUNDS) return failure('tool_validation_failed', 502, 'The local model kept making tool calls that could not run.', { tokens });
    }
    return failure('tool_loop_exhausted', 502, 'The model did not finish within the allowed number of tool steps.', { tokens });
  }

  /** @returns {{status:number, json:object, route:string, toolCalls:number, costUsd:number|null, errorCategory:string|null, tokens:object|null}} */
  async function run({ body, optOut = false, useCapabilities = false, startFrom = null, capabilityIds = null, auto = false, signal = null }) {
    const s = settings.get();
    const fb = s.fallback;
    const missing = fallbackMissing(fb, backupKey.isSet());
    const explicit = body.model === BACKUP_MODEL;
    if (!Array.isArray(body.messages) || body.messages.length === 0) return out(400, { error: { message: 'messages must be a non-empty array.', type: 'invalid_request_error' } }, 'local', null, 'bad_request');
    const messages = structuredClone(body.messages);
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
      result = await converse((final) => localCall(body, messages, final ? undefined : tools, signal), messages, { inject, run: runState, evidence, signal });
      if (auto && inject && !result.ok && result.failure.category === 'client_error' && NO_TOOLS_MODEL.test(result.failure.message)) {
        // This model cannot use tools. Answer without them and say so, instead of failing an ordinary request.
        evidence.capabilities = { mode: 'automatic', offered: [], unavailable: 'model_does_not_support_tools' };
        inject = false; tools = undefined; messages.shift();
        result = await converse((final) => localCall(body, messages, final ? undefined : tools, signal), messages, { inject, run: runState, evidence, signal });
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
      const toolCalls = evidence.tools.length;
      const tokens = r.tokens?.known ? { input: r.tokens.input, output: r.tokens.output } : null;
      if (r.ok) {
        const data = { ...r.data, badgr: evidence };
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
  async function runStream({ body, res, signal, capabilityIds = null, onFirstToken = null }) {
    let firstTokenSeen = false;
    const caps = autoCaps(capabilityIds);
    if (caps.length === 0 || !Array.isArray(body.messages) || body.messages.length === 0) return { skipped: true };
    const messages = structuredClone(body.messages);
    messages.unshift({ role: 'system', content: AUTO_HINT });
    const tools = caps.map((c) => ({ type: 'function', function: { name: c.id, description: c.description, parameters: c.inputSchema } }));
    const runState = { calls: new Map(), sourceUrls: new Set(), userUrls: userUrls(body.messages) };
    const evidence = { route: 'local', model: body.model, fallback: { used: false }, attempts: [], tools: [], capabilities: { mode: 'automatic', offered: caps.map((c) => c.id) } };
    const tokens = { input: 0, output: 0, known: false };
    const wantUsage = body.stream_options?.include_usage === true;
    const started = Date.now();
    let begun = false; let id = null; let invalidRounds = 0;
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
      const lastRound = round === MAX_ROUNDS - 1 && round > 0;
      if (lastRound) messages.push({ role: 'system', content: FINAL_ROUND_HINT });
      try { if (typeof ollama.ensureModel === 'function') await ollama.ensureModel(body.model); } catch (e) { return fail({ category: 'ollama_unreachable', status: 502, message: e.message }); }
      const ctl = new AbortController();
      const onAbort = () => ctl.abort();
      signal?.addEventListener('abort', onAbort);
      const firstByte = setTimeout(() => ctl.abort(), settings.get().localTimeoutMs);
      try {
        const up = await fetch(`${ollama.baseUrl}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', ...(ollama.authHeaders ?? {}) }, body: JSON.stringify({ ...body, messages, ...(lastRound ? {} : { tools }), stream: true, stream_options: { include_usage: true } }), signal: ctl.signal });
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
            if (typeof d.content === 'string' && d.content) { content += d.content; if (onFirstToken && !firstTokenSeen) { firstTokenSeen = true; onFirstToken(); } send(chunk(begun ? { content: d.content } : { role: 'assistant', content: d.content })); }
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
      const real = calls.filter(Boolean);
      if (real.length === 0) {
        if (finish === null && content === '') return fail({ category: 'invalid_local_response', status: 502, message: 'The local model returned an empty response.' });
        evidence.attempts.push({ route: 'local', model: body.model, outcome: 'ok', ms: Date.now() - started });
        evidence.sources = [...runState.sourceUrls].slice(0, 20);
        const usage = tokens.known ? { prompt_tokens: tokens.input, completion_tokens: tokens.output, total_tokens: tokens.input + tokens.output } : undefined;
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
