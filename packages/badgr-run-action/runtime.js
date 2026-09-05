export function createRunClient({ apiBase, apiKey, fetchImpl = fetch }) {
  const base = apiBase.replace(/\/$/, '');
  async function request(path, options = {}) {
    const response = await fetchImpl(`${base}${path}`, {
      ...options,
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', ...options.headers },
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.message || body.detail || `Badgr API returned HTTP ${response.status}`);
    return body;
  }
  return {
    submit: body => request('/run', { method: 'POST', body: JSON.stringify(body) }),
    status: id => request(`/deployments/${id}`),
    logs: id => request(`/deployments/${id}/logs`),
    cancel: id => request(`/deployments/${id}`, { method: 'DELETE' }),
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
