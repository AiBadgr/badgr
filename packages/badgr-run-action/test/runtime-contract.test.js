import { describe, it, expect, vi } from 'vitest';
import { createRunClient, waitForRun, waitForJob } from '../runtime.js';
import { toCustomRunJob } from '../contract.js';

// Shared by badgr-run-action and badgr-verified-run. Only the HTTP boundary (fetchImpl) is faked.
const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

function client(routes) {
  const calls = [];
  const fetchImpl = vi.fn(async (url, init = {}) => {
    calls.push({ url, init });
    const key = `${init.method || 'GET'} ${url.replace('https://api.test/v1', '')}`;
    if (!(key in routes)) throw new Error(`unexpected ${key}`);
    const r = routes[key];
    return typeof r === 'function' ? r() : r;
  });
  return { api: createRunClient({ apiBase: 'https://api.test/v1/', apiKey: 'k', fetchImpl }), calls };
}

describe('createRunClient', () => {
  it('sends the bearer key and talks to the Jobs paths (status and logs included)', async () => {
    const { api, calls } = client({
      'POST /jobs': reply(200, { deployment_id: 'd1', job_id: 'j1' }),
      'GET /jobs/d1': reply(200, { id: 'd1', native_status: 'running', cost_usd: 0.4 }),
      'GET /jobs/d1/logs': reply(200, { logs: [] }),
      'POST /jobs/d1/cancel': reply(200, {}),
      'GET /jobs/j1': reply(200, { status: 'running' }),
      'GET /jobs/j1/logs': reply(200, { logs: 'x' }),
      'POST /jobs/j1/cancel': reply(200, {}),
    });
    await api.submit({ a: 1 }); await api.status('d1'); await api.logs('d1'); await api.cancel('d1');
    await api.submitJob({ type: 'agent' }); await api.job('j1'); await api.jobLogs('j1'); await api.cancelJob('j1');
    expect(calls).toHaveLength(8);
    expect(calls.every(c => c.init.headers.Authorization === 'Bearer k')).toBe(true);
    expect(JSON.parse(calls[0].init.body)).toEqual({ kind: 'run', input: { a: 1 } });   // Run goes through the Jobs API
    expect(calls[7].url).toBe('https://api.test/v1/jobs/j1/cancel');
  });

  it('maps the shared execution shape back to the status and accrued cost the Action reads', async () => {
    const { api } = client({ 'GET /jobs/d9': reply(200, { id: 'd9', state: 'succeeded', native_status: 'completed', terminal: true, cost_usd: 0.37 }) });
    expect(await api.status('d9')).toMatchObject({ status: 'completed', accrued_cost_usd: 0.37, state: 'succeeded' });
  });

  it('still reads a legacy-shaped status unchanged', async () => {
    const { api } = client({ 'GET /jobs/d8': reply(200, { status: 'running', accrued_cost_usd: 0.1 }) });
    expect(await api.status('d8')).toMatchObject({ status: 'running', accrued_cost_usd: 0.1 });
  });

  it('sends an Idempotency-Key header on a keyed submit and none otherwise', async () => {
    const { api, calls } = client({ 'POST /jobs': reply(200, { deployment_id: 'd1' }) });
    await api.submit({ a: 1 }, { idempotencyKey: 'k-1' });
    await api.submit({ a: 1 });
    expect(calls[0].init.headers['Idempotency-Key']).toBe('k-1');
    expect(calls[1].init.headers['Idempotency-Key']).toBeUndefined();
  });

  it('encodes ids so a job or deployment id cannot change the route', async () => {
    const { api, calls } = client({ 'GET /jobs/..%2Fx': reply(200, {}), 'GET /deployments/..%2Fx/artifacts': reply(200, {}) });
    await api.job('../x');
    await api.artifact('../x');
    expect(calls.map(c => c.url)).toEqual(['https://api.test/v1/jobs/..%2Fx', 'https://api.test/v1/deployments/..%2Fx/artifacts']);
  });

  it('reports server errors with their message and status', async () => {
    const { api } = client({
      'GET /jobs/a': reply(402, { message: 'out of credits' }),
      'GET /jobs/b': reply(400, { detail: 'bad request' }),
      'GET /jobs/c': reply(404, { detail: { message: 'nested message' } }),
      'GET /jobs/d': { ok: false, status: 500, json: async () => { throw new Error('not json'); } },
    });
    await expect(api.status('a')).rejects.toMatchObject({ message: 'out of credits', status: 402 });
    await expect(api.status('b')).rejects.toThrow('bad request');
    await expect(api.status('c')).rejects.toThrow('nested message');
    await expect(api.status('d')).rejects.toThrow('Badgr API returned HTTP 500');
  });

  it('artifact returns the metadata, null when missing or expired, and throws on other errors', async () => {
    const { api } = client({
      'GET /deployments/ok/artifacts': reply(200, { download_url: 'u' }),
      'GET /deployments/none/artifacts': reply(404, { detail: 'no artifact' }),
      'GET /deployments/old/artifacts': reply(410, {}),
      'GET /deployments/bad/artifacts': reply(500, { message: 'boom' }),
    });
    expect(await api.artifact('ok')).toEqual({ download_url: 'u' });
    expect(await api.artifact('none')).toBeNull();
    expect(await api.artifact('old')).toBeNull();
    await expect(api.artifact('bad')).rejects.toThrow('boom');
  });
});

describe('waitForRun', () => {
  it('streams only new log text and returns the terminal status', async () => {
    const statuses = [{ status: 'running' }, { status: 'running' }, { status: 'completed', accrued_cost_usd: 0.1 }];
    const logs = [{ logs: ['a'] }, { logs: ['a', 'b'] }, { logs: ['a', 'b', 'c'] }];
    let i = 0;
    const api = { status: async () => statuses[i], logs: async () => logs[i++] };
    const seen = []; const sleep = vi.fn(async () => {});
    const result = await waitForRun(api, 'd', { onLogs: t => seen.push(t), sleep });
    expect(result).toEqual({ status: 'completed', accrued_cost_usd: 0.1 });
    expect(seen.join('')).toBe('a\nb\nc');
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it.each(['failed', 'stopped', 'canceled'])('stops on %s', async (status) => {
    const api = { status: async () => ({ status }), logs: async () => ({ logs: 'x' }) };
    expect((await waitForRun(api, 'd', { sleep: async () => {} })).status).toBe(status);
  });
});

describe('waitForJob', () => {
  it('polls until the job is terminal and returns it', async () => {
    const states = ['queued', 'running', 'succeeded'];
    let i = 0;
    const api = { job: async () => ({ status: states[i++], job_id: 'j' }), jobLogs: async () => ({ logs: 'line' }) };
    const seen = []; const sleep = vi.fn(async () => {});
    const job = await waitForJob(api, 'j', { onLogs: t => seen.push(t), sleep });
    expect(job.status).toBe('succeeded');
    expect(seen).toEqual(['line']);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('keeps going when the log call fails', async () => {
    const api = { job: async () => ({ status: 'failed' }), jobLogs: async () => { throw new Error('logs down'); } };
    expect((await waitForJob(api, 'j', { sleep: async () => {} })).status).toBe('failed');
  });

  it.each(['cancelled', 'error', 'completed'])('treats %s as terminal', async (status) => {
    const api = { job: async () => ({ status }), jobLogs: async () => ({ logs: [] }) };
    expect((await waitForJob(api, 'j', { sleep: async () => {} })).status).toBe(status);
  });
});

describe('toCustomRunJob validation', () => {
  const ok = { source: 'https://github.com/acme/app', ref: 'main', command: ['echo'], maxCost: 1, maxRuntimeMinutes: 5 };

  it('builds a CPU job by default and a GPU job on request', () => {
    expect(toCustomRunJob(ok)).toMatchObject({ compute: 'cpu', no_gpu: true, max_runtime_seconds: 300 });
    expect(toCustomRunJob({ ...ok, resource: 'gpu' })).toMatchObject({ gpu: 'AUTO' });
    expect(toCustomRunJob({ ...ok, name: 'n' }).name).toBe('n');
  });

  it.each([
    [{ source: '' }, 'GitHub repository'],
    [{ source: 'https://gitlab.com/a/b' }, 'GitHub repository'],
    [{ ref: '' }, 'ref is required'],
    [{ ref: 'a..b' }, 'valid Git'],
    [{ ref: 'a@{1}' }, 'valid Git'],
    [{ ref: '-rf' }, 'valid Git'],
    [{ command: [] }, 'argv array'],
    [{ command: 'echo hi' }, 'argv array'],
    [{ command: ['ok', 5] }, 'argv array'],
    [{ maxCost: 0 }, 'max-cost'],
    [{ maxCost: NaN }, 'max-cost'],
    [{ maxRuntimeMinutes: -1 }, 'max-runtime'],
  ])('rejects %j', (patch, message) => {
    expect(() => toCustomRunJob({ ...ok, ...patch })).toThrow(message);
  });
});
