import { listDeployments as listLocalDeployments } from './store.js';
import { SERVE_CONTRACT_HEADER, SERVE_CONTRACT_VERSION, unsupportedServeFields } from './serveContract.js';

const DEBUG = process.env.BADGR_DEBUG === '1' || process.env.BADGR_DEBUG === 'true';

function dbg(...args) {
  if (DEBUG) console.error('[badgr:debug]', ...args);
}

// Redact secrets so they never appear in debug output: env values, the endpoint key, and secret-looking command args.
const SECRET_FLAG_RE = /^--(?:api[_-]?key|apikey|token|secret|password|authorization)$/i;
const SECRET_INLINE_RE = /(--(?:api[_-]?key|token|secret|password)[=\s]+)\S+/gi;
export function redactBody(body) {
  if (!body || typeof body !== 'object') return body;
  const out = { ...body };
  if (out.env && typeof out.env === 'object') {
    out.env = Object.fromEntries(Object.keys(out.env).map(k => [k, '***']));
  }
  if (out.endpoint_api_key) out.endpoint_api_key = '***';
  if (Array.isArray(out.command)) {
    let hide = false;
    out.command = out.command.map((part) => {
      const text = String(part);
      if (hide) { hide = false; return '***'; }
      if (SECRET_FLAG_RE.test(text)) { hide = true; return text; }
      return text.replace(SECRET_INLINE_RE, '$1***');
    });
  }
  return out;
}

/**
 * Turn an API error payload into readable text. FastAPI returns validation failures (HTTP 422) as an
 * array of { loc, msg } objects, which a template string prints as "[object Object]".
 */
export function formatErrorDetail(detail) {
  if (detail == null) return '';
  if (typeof detail === 'string') return detail;
  if (Array.isArray(detail)) {
    return detail.map(formatErrorDetail).filter(Boolean).join('; ');
  }
  if (typeof detail === 'object') {
    if (typeof detail.msg === 'string') {
      const loc = Array.isArray(detail.loc) ? detail.loc.filter((p) => p !== 'body' && p !== 'query').join('.') : '';
      return loc ? `${loc}: ${detail.msg}` : detail.msg;
    }
    if (typeof detail.message === 'string') return detail.message;
    try { return JSON.stringify(detail); } catch { return String(detail); }
  }
  return String(detail);
}

// Run and Serve launches go through the canonical Jobs API: POST /run and POST /serve are sent as
// POST /jobs {kind: 'run' | 'serve', input: <the same body>}. The response carries the same fields those
// endpoints returned, so callers are unchanged. /run/quote and every other path are untouched.
const TYPED_LAUNCH_KIND = { '/run': 'run', '/serve': 'serve' };

export async function callApi(path, { method = 'GET', apiKey, baseUrl, body, timeoutMs = 15_000 } = {}) {
  const launchKind = method === 'POST' ? TYPED_LAUNCH_KIND[path] : undefined;
  const isServe = launchKind === 'serve';
  if (isServe) {
    const unsupported = unsupportedServeFields(body);
    if (unsupported.length) {
      throw new Error(`This CLI built a Serve request with field(s) outside its Serve contract: ${unsupported.join(', ')}. Nothing was launched.`);
    }
  }
  const sentBody = launchKind ? { kind: launchKind, input: body } : body;
  // The configured base URL already ends in /v1 (default https://aibadgr.com/v1): a caller passing a full
  // '/v1/...' path (the agent Job path does) must not double it into /v1/v1/....
  const apiPath = baseUrl.endsWith('/v1') && path.startsWith('/v1/') ? path.slice(3) : path;
  const url = `${baseUrl}${launchKind ? '/jobs' : apiPath}`;
  const keyPreview = apiKey ? `${apiKey.slice(0, 4)}…` : '(not set)';

  dbg(`${method} ${url}`);
  dbg(`API key: ${keyPreview}`);
  if (body !== undefined) dbg('Request body:', JSON.stringify(redactBody(body)));

  let res;
  const startMs = Date.now();
  try {
    res = await fetch(url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
        ...(isServe ? { [SERVE_CONTRACT_HEADER]: String(SERVE_CONTRACT_VERSION) } : {}),
      },
      body: sentBody !== undefined ? JSON.stringify(sentBody) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (cause) {
    const elapsed = Date.now() - startMs;
    dbg(`Fetch threw after ${elapsed}ms:`, cause);
    const msg = cause?.message ?? String(cause);
    const code = cause?.cause?.code ?? cause?.code ?? '';
    const hint =
      (code === 'ECONNREFUSED' || msg.includes('ECONNREFUSED'))
        ? `\n  Hint: Connection refused — is the server running at ${baseUrl}?` :
      (code === 'ENOTFOUND' || msg.includes('ENOTFOUND'))
        ? `\n  Hint: DNS lookup failed for ${baseUrl}\n  Check your internet or set BADGR_API_URL to the correct host` :
      (code === 'ETIMEDOUT' || msg.includes('ETIMEDOUT') || cause?.name === 'TimeoutError')
        ? `\n  Hint: Request timed out — server may be overloaded` :
      (msg.includes('fetch failed') || msg === 'fetch failed')
        ? `\n  Hint: Network error reaching ${url}\n  • Check internet connection\n  • Run: badgr config  (verify baseUrl)\n  • Try: BADGR_DEBUG=1 badgr run … for full details\n  • Test: curl -v ${baseUrl}/models` :
        `\n  Hint: Check your network and that BADGR_API_URL is correct (${baseUrl})`;
    throw new Error(`Cannot reach ${url} (${msg})${hint}`);
  }

  const elapsed = Date.now() - startMs;
  dbg(`Response: HTTP ${res.status} in ${elapsed}ms`);

  if (!res.ok) {
    let detail = '';
    let rawBody = '';
    let errorData = null;
    try {
      rawBody = await res.text();
      dbg('Error response body:', rawBody);
      const json = JSON.parse(rawBody);
      errorData = json;
      detail = formatErrorDetail(json?.detail ?? json?.message ?? json?.error ?? rawBody);
    } catch {
      detail = rawBody || res.statusText || '';
    }
    const isCapacityError = errorData?.code === 'NO_CAPACITY_MATCH';
    if (res.status === 402) {
      const d = errorData?.detail ?? errorData ?? {};
      const detailObj = typeof d === 'object' ? d : {};
      const balanceUsd = typeof detailObj.balance_usd === 'number' ? detailObj.balance_usd : null;
      const requiredUsd = typeof detailObj.required_usd === 'number' ? detailObj.required_usd : null;
      const topupUrl = detailObj.topup_url || 'https://aibadgr.com/dashboard#billing';

      let msg = '\nPayment required.\n';
      if (balanceUsd !== null) msg += `Your balance is $${balanceUsd.toFixed(2)}.`;
      if (requiredUsd !== null) msg += ` This job needs a $${requiredUsd.toFixed(2)} reserve.`;
      msg += '\n\nAdd balance:\n  ' + topupUrl + '\n';
      const err = new Error(msg);
      err.errorData = errorData;
      err.httpStatus = 402;
      err.isPaymentRequired = true;
      throw err;
    }
    const hint =
      res.status === 401 ? '\n  Hint: Invalid or missing API key — run: badgr login' :
      res.status === 403 ? '\n  Hint: Access denied — check your API key permissions' :
      res.status === 404 ? `\n  Hint: Endpoint not found — check BADGR_API_URL (currently: ${baseUrl})` :
      (res.status === 502 || res.status === 503) && !isCapacityError
        ? '\n  Hint: Server error — no GPU capacity available or backend is down' :
      '';
    const err = new Error(`${method} ${path} → HTTP ${res.status}: ${detail}${hint}`);
    err.errorData = errorData;
    err.httpStatus = res.status;
    err.isDuplicate = res.status === 409 && errorData?.code === 'DUPLICATE_SERVE';
    throw err;
  }
  return res.json();
}

// ---- Uploads (POST /v1/uploads — generic blob store) ------------------------

/**
 * Upload a blob (project zip, dataset, input archive, ...) to the generic
 * /v1/uploads store. Returns the parsed JSON response ({ upload_id,
 * code_uri, expires_in }) — callers pick whichever field they need.
 *
 * Uses Node's built-in FormData/Blob/fetch (Node >=18) rather than a
 * multipart HTTP library — no extra dependency, and fetch derives the
 * multipart boundary/Content-Type from the FormData body automatically
 * (setting Content-Type manually breaks the boundary).
 */
export async function uploadBlob(config, { data, filename, contentType }) {
  const form = new FormData();
  const blob = contentType ? new Blob([data], { type: contentType }) : new Blob([data]);
  form.append('file', blob, filename);

  const baseUrl = config.baseUrl.replace(/\/v1\/?$/, '');
  const res = await fetch(`${baseUrl}/v1/uploads`, {
    method: 'POST',
    body: form,
    headers: { Authorization: `Bearer ${config.apiKey}` },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Upload failed: ${res.status} ${res.statusText}${text ? ` — ${text}` : ''}`);
  }
  return res.json();
}

// ---- Core: run & serve (POST /v1/run, POST /v1/serve) ----------------------

export function runJob(config, body) {
  return callApi('/run', {
    method: 'POST',
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    body,
    timeoutMs: 220_000, // must stay above backend's ~200s provision deadline — see fallback.js's callWithFallback
  });
}

// Preview the VM class + Badgr rate for a CPU launch before provisioning
// anything (see the backend's own POST /v1/run/quote). Callers
// should treat a failure here as non-fatal — this is a best-effort preview,
// never a precondition for launching.
export function quoteRun(config, body) {
  return callApi('/run/quote', {
    method: 'POST',
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    body,
    timeoutMs: 5_000,
  });
}

// Live, no-provisioning price/capacity check for a GPU dry-run preview (see
// the backend's own GET /v1/capacity/suggestions). Used by every
// GPU-provisioning command's --dry-run to show a real observed rate instead
// of just the requested config — callers must treat a failure here as
// non-fatal (best-effort) and never let it block or delay the dry-run.
export function getCapacityPreview(config, { gpu, region, maxPrice } = {}) {
  const params = new URLSearchParams({ gpu: gpu || 'RTX_4090' });
  if (region) params.set('region', region);
  if (maxPrice != null) params.set('max_price', String(maxPrice));
  return callApi(`/capacity/suggestions?${params}`, {
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    timeoutMs: 8_000,
  });
}

/**
 * True when a launch call failed because the CLIENT stopped waiting, not because
 * the backend refused it. POST /v1/serve is held open for the whole provisioning
 * window; the client waits ~220s, but a cold multi-GB image pull or a slow GPU
 * can take longer. The backend keeps provisioning (and billing) after the client
 * gives up, so a client timeout must never be reported as "could not start".
 */
export function isClientTimeout(err) {
  return /aborted due to timeout|TimeoutError|timed out/i.test(`${err?.name || ''} ${err?.message || ''}`);
}

/**
 * After a client-side timeout, find the deployment the backend actually created: the deployments
 * created since the launch began that satisfy `matchFn` and are not already recorded locally by another
 * `badgr` process. Several concurrent launches of the same image match each other, so this adopts a
 * deployment only when exactly one candidate remains. With more than one it does NOT guess (the old
 * "newest one" rule handed a detached run another run's id); it reports the candidates through
 * `onAmbiguous` so the caller can show them. Returns null when there is no single match.
 */
export async function recoverTimedOutLaunch(config, launchedAtMs, matchFn, { onAmbiguous } = {}) {
  try {
    const res = await listDeployments(config);
    const since = launchedAtMs / 1000 - 5;
    const claimed = new Set(listLocalDeployments().map(d => d.id));
    const candidates = (res.deployments ?? [])
      .filter(d => (d.created_at ?? 0) >= since && matchFn(d) && !claimed.has(d.deployment_id))
      .sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0));
    if (candidates.length === 1) return candidates[0];
    if (candidates.length > 1 && onAmbiguous) onAmbiguous(candidates);
    return null;
  } catch {
    return null;
  }
}

export function serveModel(config, body) {
  return callApi('/serve', {
    method: 'POST',
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    body,
    timeoutMs: 220_000, // must stay above backend's ~200s provision deadline — see fallback.js's callWithFallback
  });
}

// ---- BYO GPU nodes (POST/GET/DELETE /v1/nodes/*) ----------------------------
// Server-side handling. A connected node is always private until its
// owner explicitly changes that (out of scope for this CLI today).

export function connectNode(config, { name, hardware } = {}) {
  return callApi('/nodes/connect', {
    method: 'POST', apiKey: config.apiKey, baseUrl: config.baseUrl,
    body: { name, hardware },
  });
}

export function listNodes(config) {
  return callApi('/nodes', { apiKey: config.apiKey, baseUrl: config.baseUrl });
}

export function inspectNode(config, nodeId) {
  return callApi(`/nodes/${encodeURIComponent(nodeId)}`, { apiKey: config.apiKey, baseUrl: config.baseUrl });
}

export function disableNode(config, nodeId) {
  return callApi(`/nodes/${encodeURIComponent(nodeId)}/disable`, {
    method: 'POST', apiKey: config.apiKey, baseUrl: config.baseUrl,
  });
}

export function removeNode(config, nodeId) {
  return callApi(`/nodes/${encodeURIComponent(nodeId)}`, {
    method: 'DELETE', apiKey: config.apiKey, baseUrl: config.baseUrl,
  });
}

// `badgr serve <script>`'s remote host-path validation (see
// serveFromScript.js) — checks paths against the connected node's own
// filesystem via its worker, not this CLI process's local one.
export function checkNodePaths(config, nodeId, paths) {
  return callApi(`/nodes/${encodeURIComponent(nodeId)}/check-paths`, {
    method: 'POST', apiKey: config.apiKey, baseUrl: config.baseUrl,
    body: { paths },
  });
}

export function getNodeJob(config, nodeId, jobId) {
  return callApi(`/nodes/${encodeURIComponent(nodeId)}/jobs/${encodeURIComponent(jobId)}`, {
    apiKey: config.apiKey, baseUrl: config.baseUrl,
  });
}

// ---- Deployments (POST/GET/DELETE /v1/deployments) --------------------------

export function createDeployment(config, spec) {
  return callApi('/deployments', {
    method: 'POST',
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    body: spec,
    timeoutMs: 30_000,
  });
}

export function listDeployments(config) {
  return callApi('/deployments', { apiKey: config.apiKey, baseUrl: config.baseUrl, timeoutMs: 10_000 });
}

export function getDeployment(config, deploymentId) {
  return callApi(`/deployments/${deploymentId}`, {
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    timeoutMs: 10_000,
  });
}

/**
 * Terminate a deployment with up to 3 retries on transient failures.
 * Throws on final failure so callers can decide whether to continue.
 */
export async function terminateDeployment(config, deploymentId) {
  const MAX_ATTEMPTS = 3;
  let lastErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      return await callApi(`/deployments/${deploymentId}`, {
        method: 'DELETE',
        apiKey: config.apiKey,
        baseUrl: config.baseUrl,
        timeoutMs: 20_000,
      });
    } catch (err) {
      lastErr = err;
      if (attempt < MAX_ATTEMPTS) {
        await new Promise(r => setTimeout(r, attempt * 1000));
      }
    }
  }
  throw lastErr;
}

// Admin-only operations (badgr status --admin / badgr down --admin) live in
// ./admin.js, not here -- see that file's header comment for why.

export function getEndpointKey(config, deploymentId) {
  return callApi(`/deployments/${deploymentId}/endpoint-key`, { apiKey: config.apiKey, baseUrl: config.baseUrl });
}

export function rotateEndpointKey(config, deploymentId) {
  return callApi(`/deployments/${deploymentId}/endpoint-key/rotate`, {
    method: 'POST', apiKey: config.apiKey, baseUrl: config.baseUrl, timeoutMs: 600_000,
  });
}

export function restartDeployment(config, deploymentId) {
  return callApi(`/deployments/${deploymentId}/restart`, {
    method: 'POST',
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    timeoutMs: 30_000,
  });
}

export function rerunDeployment(config, deploymentId) {
  return callApi(`/deployments/${deploymentId}/rerun`, {
    method: 'POST',
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    timeoutMs: 30_000,
  });
}

export function heartbeatDeployment(config, deploymentId) {
  return callApi(`/deployments/${deploymentId}/heartbeat`, {
    method: 'POST',
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    timeoutMs: 10_000,
  });
}

export function getDeploymentLogs(config, deploymentId) {
  return callApi(`/deployments/${deploymentId}/logs`, {
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    timeoutMs: 10_000,
  });
}

// ---- Receipts ---------------------------------------------------------------

export function listReceipts(config, { limit = 20, status, fromTs, toTs } = {}) {
  const params = new URLSearchParams();
  if (limit)  params.set('limit', String(limit));
  if (status) params.set('status', status);
  if (fromTs) params.set('from_timestamp', String(fromTs));
  if (toTs)   params.set('to_timestamp', String(toTs));
  const qs = params.toString();
  return callApi(`/receipts${qs ? `?${qs}` : ''}`, {
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    timeoutMs: 10_000,
  });
}

export function getReceipt(config, receiptId) {
  return callApi(`/receipts/${receiptId}`, {
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    timeoutMs: 10_000,
  });
}

// ---- Inference --------------------------------------------------------------

export function listModels(config) {
  return callApi('/models', { apiKey: config.apiKey, baseUrl: config.baseUrl, timeoutMs: 10_000 });
}

export function chatCompletion(config, messages, options = {}) {
  const { model, stream = false } = options;
  return callApi('/chat/completions', {
    method: 'POST',
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    body: { model: model ?? config.defaultModel, messages, stream },
    timeoutMs: 30_000,
  });
}

// ---- Legacy job routes (kept for backward compat) ---------------------------

export function submitJob(config, job) {
  return callApi('/jobs', {
    method: 'POST',
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    body: job,
    timeoutMs: 30_000,
  });
}

export function getJobStatus(config, jobId) {
  return callApi(`/jobs/${jobId}`, {
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    timeoutMs: 10_000,
  });
}
