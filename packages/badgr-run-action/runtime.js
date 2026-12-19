// The Jobs API reports a deployment id in the shared execution shape (native_status, cost_usd); the Action, Verified
// Run and the agent toolkit read the original `status` and `accrued_cost_usd`, so they are mapped back in one place.
const toRunStatus = e => ({ ...e, status: e.native_status ?? e.status, accrued_cost_usd: e.cost_usd ?? e.accrued_cost_usd });

export function createRunClient({ apiBase, apiKey, fetchImpl = fetch }) {
  const base = apiBase.replace(/\/$/, '');
  async function request(path, options = {}) {
    const response = await fetchImpl(`${base}${path}`, {
      ...options,
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', ...options.headers },
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const detail = typeof body.detail === 'string' ? body.detail : body.detail?.message;
      const error = new Error(body.message || detail || `Badgr API returned HTTP ${response.status}`);
      error.status = response.status;
      error.body = body;
      // A failed Run/Serve submit still names the Job record that was created (when one was) so evidence stays reachable.
      error.deploymentId = body.deployment_id || (typeof body.detail === 'object' ? body.detail?.deployment_id : undefined);
      error.code = body.code || (typeof body.detail === 'object' ? body.detail?.code : undefined);
      throw error;
    }
    return body;
  }
  return {
    // Run is submitted through the canonical Jobs API (kind: run); the response carries the same fields /run returned.
    // The optional idempotency key makes a retried submit of the same workflow attempt create one execution.
    submit: (body, { idempotencyKey } = {}) => request('/jobs', {
      method: 'POST',
      headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {},
      body: JSON.stringify({ kind: 'run', input: body }),
    }),
    // Recover on Badgr: the same backend the CLI, SDKs and MCP call. It deploys through the normal Serve/Run path.
    recover: (body, { idempotencyKey } = {}) => request('/recover', { method: 'POST', body: JSON.stringify({ ...body, idempotency_key: idempotencyKey || body.idempotency_key }) }),
    recovery: id => request(`/recover/${encodeURIComponent(id)}`),
    status: id => request(`/jobs/${encodeURIComponent(id)}`).then(toRunStatus),
    logs: id => request(`/jobs/${encodeURIComponent(id)}/logs`),
    // Stops a deployment id through the Jobs API (it delegates to the existing deployment teardown).
    cancel: id => request(`/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: '{}' }),
    // Used by badgr-verified-run (shares this file): agent jobs and artifacts.
    submitJob: body => request('/jobs', { method: 'POST', body: JSON.stringify(body) }),
    job: id => request(`/jobs/${encodeURIComponent(id)}`),
    jobLogs: id => request(`/jobs/${encodeURIComponent(id)}/logs`),
    cancelJob: id => request(`/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: '{}' }),
    // 404 and 410 mean the run produced no artifact (or it expired), which is not an error.
    artifact: id => request(`/deployments/${encodeURIComponent(id)}/artifacts`).catch(error => {
      if (error.status === 404 || error.status === 410) return null;
      throw error;
    }),
  };
}

export async function waitForRun(client, id, { onLogs = () => {}, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  let seen = 0;
  while (true) {
    const [status, logs] = await Promise.all([client.status(id), client.logs(id)]);
    const text = Array.isArray(logs.logs) ? logs.logs.join('\n') : (logs.logs || '');
    if (text.length > seen) onLogs(text.slice(seen));
    seen = text.length;
    if (['completed', 'succeeded', 'failed', 'stopped', 'canceled'].includes(status.status)) return status;
    await sleep(3000);
  }
}

const JOB_TERMINAL = ['completed', 'succeeded', 'failed', 'stopped', 'canceled', 'cancelled', 'error'];

/** Poll an agent job (/v1/jobs) until it is terminal, streaming new log text. Returns the job. */
export async function waitForJob(client, id, { onLogs = () => {}, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  let seen = 0;
  while (true) {
    const job = await client.job(id);
    const logs = await client.jobLogs(id).catch(() => ({ logs: '' }));
    const text = Array.isArray(logs.logs) ? logs.logs.join('\n') : (logs.logs || '');
    if (text.length > seen) onLogs(text.slice(seen));
    seen = text.length;
    if (JOB_TERMINAL.includes(job.status)) return job;
    await sleep(5000);
  }
}
