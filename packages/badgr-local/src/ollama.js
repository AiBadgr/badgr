/** Thin client for an existing Ollama install. Badgr Local never installs, upgrades or reconfigures Ollama. */

const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

/** Rough planning figure (weights plus runtime overhead). One definition, used for installed and downloadable models. */
export const estimateMemoryBytes = (sizeBytes) => (sizeBytes ? Math.round(sizeBytes * 1.2) : null);

export function isValidModelName(name) {
  return typeof name === 'string' && MODEL_NAME.test(name);
}

/** OLLAMA_HOST may be "host", "host:port", "http://host:port" or "0.0.0.0:11434". Returns a base URL without a trailing slash. */
export function resolveOllamaBase(env = process.env) {
  let raw = (env.OLLAMA_HOST || '').trim();
  if (!raw) return 'http://127.0.0.1:11434';
  if (!/^https?:\/\//i.test(raw)) raw = `http://${raw}`;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return 'http://127.0.0.1:11434';
  }
  if (url.hostname === '0.0.0.0' || url.hostname === '::' || url.hostname === '[::]') url.hostname = '127.0.0.1';
  if (!url.port) url.port = '11434';
  return `${url.protocol}//${url.hostname}:${url.port}`;
}

export class OllamaError extends Error {
  constructor(code, message, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export class OllamaClient {
  constructor(baseUrl, fetchImpl = globalThis.fetch) {
    this.baseUrl = baseUrl;
    this.fetch = fetchImpl;
  }

  async request(path, { method = 'GET', body, timeoutMs = 10000, signal = null } = {}) {
    let res;
    try {
      res = await this.fetch(`${this.baseUrl}${path}`, {
        method,
        headers: body ? { 'content-type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
        signal: signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      if (signal?.aborted) throw new OllamaError('cancelled', 'Stopped.');
      if (e?.name === 'TimeoutError') throw new OllamaError('timeout', 'Ollama did not answer in time.');
      throw new OllamaError('unreachable', 'Ollama is not reachable at ' + this.baseUrl);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new OllamaError(res.status === 404 ? 'not_found' : 'ollama_error', text.slice(0, 300) || `Ollama returned HTTP ${res.status}`, res.status);
    }
    return res.json().catch(() => ({}));
  }

  /** {reachable, version}. Never throws. */
  async health() {
    try {
      const v = await this.request('/api/version', { timeoutMs: 3000 });
      return { reachable: true, version: v.version ?? null };
    } catch {
      return { reachable: false, version: null };
    }
  }

  async installedModels() {
    const data = await this.request('/api/tags');
    return (data.models ?? []).map((m) => ({
      name: m.name,
      sizeBytes: m.size ?? null,
      modifiedAt: m.modified_at ?? null,
      digest: m.digest ?? null,
      parameterSize: m.details?.parameter_size ?? null,
      quantization: m.details?.quantization_level ?? null,
      // A rough planning figure (weights plus runtime overhead), labelled as an estimate in the UI.
      estimatedMemoryBytes: estimateMemoryBytes(m.size),
    }));
  }

  async loadedModels() {
    const data = await this.request('/api/ps');
    // contextLength is the context window Ollama loaded the model with; older Ollama versions do not report it (null).
    return (data.models ?? []).map((m) => ({ name: m.name, sizeBytes: m.size ?? null, sizeVramBytes: m.size_vram ?? null, expiresAt: m.expires_at ?? null, contextLength: Number.isFinite(m.context_length) && m.context_length > 0 ? m.context_length : null }));
  }

  load(model) {
    return this.request('/api/generate', { method: 'POST', body: { model, keep_alive: '5m' }, timeoutMs: 120000 });
  }

  unload(model) {
    return this.request('/api/generate', { method: 'POST', body: { model, keep_alive: 0 } });
  }

  /** Downloads through Ollama's own pull. Blocks until finished, so the timeout is long. */
  pull(model) {
    return this.request('/api/pull', { method: 'POST', body: { model, stream: false }, timeoutMs: 30 * 60 * 1000 });
  }

  remove(model) {
    return this.request('/api/delete', { method: 'DELETE', body: { model } });
  }
}
