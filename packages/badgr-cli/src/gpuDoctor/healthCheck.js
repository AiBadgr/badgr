// Read-only HTTP health probe. A single GET request — never mutates,
// restarts, or otherwise touches the remote process.

export async function checkHealth(url, { fetchImpl = fetch, timeoutMs = 5000 } = {}) {
  const start = Date.now();
  let res;
  try {
    res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const latencyMs = Date.now() - start;
    if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      return { reachable: false, ready: false, status: null, latencyMs, error: 'timeout', classification: 'timeout' };
    }
    const message = (err && err.message) || String(err);
    if (/ECONNREFUSED/.test(message) || (err && err.cause && err.cause.code === 'ECONNREFUSED')) {
      return { reachable: false, ready: false, status: null, latencyMs, error: 'connection refused', classification: 'connection refused' };
    }
    return { reachable: false, ready: false, status: null, latencyMs, error: message, classification: 'connection error' };
  }

  const latencyMs = Date.now() - start;
  let modelsCount = null;
  let serviceKind = null;
  let detail = null;
  try {
    const body = await res.clone().json();
    if (body && Array.isArray(body.data)) {
      // OpenAI-compatible /v1/models
      modelsCount = body.data.length;
      serviceKind = 'openai';
    } else if (body && Array.isArray(body.devices)) {
      // ComfyUI /system_stats
      serviceKind = 'comfyui';
      detail = `ComfyUI system stats — ${body.devices.length} device(s) reported`;
    } else if (body && typeof body.status === 'string') {
      // llama.cpp /health, and similar {status: "..."} health endpoints
      serviceKind = 'llamacpp';
      detail = `status: ${body.status}`;
    } else if (body && typeof body.healthy === 'boolean') {
      serviceKind = 'generic';
      detail = `healthy: ${body.healthy}`;
    } else if (body && typeof body.ok === 'boolean') {
      serviceKind = 'generic';
      detail = `ok: ${body.ok}`;
    }
  } catch {
    // non-JSON body — check for a bare text status before giving up
    try {
      const text = (await res.clone().text()).trim();
      if (text && /^(ok|healthy|ready|up)$/i.test(text)) {
        serviceKind = 'generic';
        detail = `response: ${text}`;
      }
    } catch {
      // empty or unreadable body — fine, this is a best-effort read
    }
  }

  if (res.ok) {
    return { reachable: true, ready: true, status: res.status, latencyMs, modelsCount, serviceKind, detail, classification: 'endpoint ready' };
  }
  return { reachable: true, ready: false, status: res.status, latencyMs, modelsCount, serviceKind, detail, classification: 'endpoint unhealthy' };
}
