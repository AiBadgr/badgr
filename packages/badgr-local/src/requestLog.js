/**
 * Bounded, metadata-only history of requests that passed through Badgr Local's own gateway. It never holds a prompt,
 * a response or a key: entries are built from an allow-list of fields, so a caller cannot add content by accident.
 * Requests sent straight to Ollama never reach this log and are not claimed.
 */
let seq = 0;

const STATUSES = new Set(['active', 'ok', 'error']);

function cleanInt(v) {
  return Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
}

function sanitize(e) {
  return {
    id: e.id,
    timestamp: e.timestamp,
    client: typeof e.client === 'string' ? e.client.slice(0, 80) : null,
    clientId: typeof e.clientId === 'string' && /^client_[a-f0-9]+$/.test(e.clientId) ? e.clientId : null,
    model: typeof e.model === 'string' ? e.model.slice(0, 128) : null,
    status: STATUSES.has(e.status) ? e.status : 'error',
    httpStatus: cleanInt(e.httpStatus),
    latencyMs: cleanInt(e.latencyMs),
    inputTokens: cleanInt(e.inputTokens),
    outputTokens: cleanInt(e.outputTokens),
    tokensPerSecond: Number.isFinite(e.tokensPerSecond) ? Math.round(e.tokensPerSecond * 10) / 10 : null,
    // Measured at this gateway on a streamed reply only. Null when it could not be measured; never estimated.
    ttftMs: cleanInt(e.ttftMs),
    decodeTokensPerSecond: Number.isFinite(e.decodeTokensPerSecond) ? Math.round(e.decodeTokensPerSecond * 10) / 10 : null,
    errorCategory: typeof e.errorCategory === 'string' ? e.errorCategory : null,
    route: e.route === 'backup' ? 'backup' : 'local',
    toolCalls: cleanInt(e.toolCalls) ?? 0,
    costUsd: Number.isFinite(e.costUsd) && e.costUsd >= 0 ? Math.round(e.costUsd * 1e6) / 1e6 : null,
    source: 'local-gateway',
  };
}

export class RequestLog {
  constructor({ max = 1000, now = () => Date.now(), enabled = true } = {}) {
    this.max = max;
    this.now = now;
    this.enabled = enabled;
    this.entries = [];
  }

  configure({ max, enabled }) {
    if (Number.isInteger(max) && max > 0) this.max = max;
    if (typeof enabled === 'boolean') this.enabled = enabled;
    this.trim();
    if (!this.enabled) this.entries = [];
  }

  trim() {
    if (this.entries.length > this.max) this.entries.splice(0, this.entries.length - this.max);
  }

  /** Start tracking a request. Returns {mark(), finish(result)}; when logging is off it is a no-op handle. */
  begin({ client, clientId, model }) {
    if (!this.enabled) return { mark() {}, finish() {} };
    const startedMs = this.now();
    const entry = sanitize({ id: `req_${++seq}`, timestamp: new Date(startedMs).toISOString(), client, clientId, model, status: 'active' });
    this.entries.push(entry);
    this.trim();
    let firstTokenMs = null;
    return {
      /** Call when the first generated token reaches the caller. Only the first call counts. */
      mark: () => { if (firstTokenMs === null) firstTokenMs = this.now(); },
      finish: (r = {}) => {
        const endMs = this.now();
        const latencyMs = endMs - startedMs;
        const outputTokens = cleanInt(r.outputTokens);
        // Decode speed counts the tokens after the first one over the time after the first one arrived.
        const decodeMs = firstTokenMs === null ? 0 : endMs - firstTokenMs;
        const decodeRate = r.ok && outputTokens !== null && outputTokens > 1 && decodeMs > 0 ? (outputTokens - 1) / (decodeMs / 1000) : null;
        const done = sanitize({
          ...entry,
          model: r.model ?? entry.model,
          status: r.ok ? 'ok' : 'error',
          httpStatus: r.httpStatus,
          latencyMs,
          inputTokens: r.inputTokens,
          outputTokens,
          ttftMs: firstTokenMs === null ? null : firstTokenMs - startedMs,
          decodeTokensPerSecond: decodeRate,
          tokensPerSecond: outputTokens !== null && latencyMs > 0 ? outputTokens / (latencyMs / 1000) : null,
          errorCategory: r.ok ? null : r.errorCategory ?? 'unknown',
          route: r.route,
          toolCalls: r.toolCalls,
          costUsd: r.costUsd,
        });
        const i = this.entries.findIndex((x) => x.id === entry.id);
        if (i >= 0) this.entries[i] = done;
      },
    };
  }

  list({ client, clientId, model, status, limit = 200 } = {}) {
    return this.entries
      .filter((e) => (!client || e.client === client) && (!clientId || e.clientId === clientId) && (!model || e.model === model) && (!status || e.status === status))
      .slice(-limit)
      .reverse();
  }

  /**
   * Speed per model, from requests that passed through this gateway and were answered by the local model. Medians,
   * because one slow first request would skew an average. A figure is null when no request could measure it: decode
   * speed and time to first token only exist for streamed replies, and nothing is estimated to fill the gap.
   */
  performance() {
    const median = (xs) => {
      if (xs.length === 0) return null;
      const s = [...xs].sort((a, b) => a - b);
      const mid = s.length >> 1;
      return Math.round((s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2) * 10) / 10;
    };
    const groups = new Map();
    for (const e of this.entries) {
      if (e.status !== 'ok' || e.route !== 'local' || !e.model) continue;
      const g = groups.get(e.model) ?? { model: e.model, requests: 0, latency: [], ttft: [], decode: [], overall: [] };
      g.requests += 1;
      if (e.latencyMs !== null) g.latency.push(e.latencyMs);
      if (e.ttftMs !== null) g.ttft.push(e.ttftMs);
      if (e.decodeTokensPerSecond !== null) g.decode.push(e.decodeTokensPerSecond);
      if (e.tokensPerSecond !== null) g.overall.push(e.tokensPerSecond);
      groups.set(e.model, g);
    }
    return [...groups.values()].map((g) => ({
      model: g.model, requests: g.requests, streamedRequests: g.decode.length,
      medianLatencyMs: median(g.latency), medianTtftMs: median(g.ttft), medianDecodeTokensPerSecond: median(g.decode), medianOverallTokensPerSecond: median(g.overall),
    }));
  }

  summary() {
    const s = { total: this.entries.length, active: 0, ok: 0, errors: 0, inputTokens: 0, outputTokens: 0, byModel: {}, byClient: {}, byClientId: {}, activeByClientId: {} };
    for (const e of this.entries) {
      if (e.status === 'active') s.active += 1;
      else if (e.status === 'ok') s.ok += 1;
      else s.errors += 1;
      s.inputTokens += e.inputTokens ?? 0;
      s.outputTokens += e.outputTokens ?? 0;
      if (e.model) s.byModel[e.model] = (s.byModel[e.model] ?? 0) + 1;
      if (e.client) s.byClient[e.client] = (s.byClient[e.client] ?? 0) + 1;
      if (e.clientId) {
        s.byClientId[e.clientId] = (s.byClientId[e.clientId] ?? 0) + 1;
        if (e.status === 'active') s.activeByClientId[e.clientId] = (s.activeByClientId[e.clientId] ?? 0) + 1;
      }
    }
    return s;
  }
}
