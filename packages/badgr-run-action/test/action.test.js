import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildRequest, cancelJob, idempotencyKeyFor, maskSecrets, parsePositive, run, runRecover } from '../index.js';
import { runAgentToolkitLoop } from '../agent-toolkit.js';
import { toCustomRunJob, toRecoverRequest } from '../contract.js';

const original = { ...process.env };
afterEach(() => { process.env = { ...original }; vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('Badgr remote execution adapters', () => {
  it('translates the neutral contract into the existing /v1/run shape', () => {
    expect(toCustomRunJob({
      source: 'https://github.com/acme/app', ref: 'abc123',
      command: ['python', 'eval.py'], maxCost: 10, maxRuntimeMinutes: 120,
      resource: 'gpu', env: { RUN_MODE: 'ci' },
    })).toMatchObject({
      github_url: 'https://github.com/acme/app', github_ref: 'abc123',
      command_argv: ['python', 'eval.py'], gpu: 'AUTO',
      max_cost_usd: 10, max_runtime_seconds: 7200,
      env: { RUN_MODE: 'ci' },
    });
  });

  it('proves agent-toolkit daily-triage maps to the same run primitive', async () => {
    const client = {
      submit: vi.fn(async () => ({ deployment_id: 'dep_agent' })),
      status: vi.fn(async () => ({ status: 'succeeded', accrued_cost_usd: 0.12 })),
      logs: vi.fn(async () => ({ logs: ['triage complete'] })),
    };
    const result = await runAgentToolkitLoop(client, {
      repository: 'https://github.com/acme/app', ref: 'abc123', loopName: 'daily-triage',
      maxCost: 2, maxRuntimeMinutes: 30, githubToken: 'gh-secret',
      llmEnv: { ANTHROPIC_API_KEY: 'llm-secret' }, onLogs: vi.fn(),
    });

    expect(client.submit).toHaveBeenCalledWith(expect.objectContaining({
      command_argv: ['agent-toolkit', 'loop', 'run', 'daily-triage'],
      compute: 'cpu', max_cost_usd: 2, max_runtime_seconds: 1800,
    }));
    expect(result).toMatchObject({ id: 'dep_agent', status: 'succeeded' });
  });

  it('translates GitHub context into the same run request', () => {
    Object.assign(process.env, {
      INPUT_COMMAND: 'npx playwright test', INPUT_MAX_COST: '2', INPUT_MAX_RUNTIME: '30',
      GITHUB_REPOSITORY: 'acme/app',
      GITHUB_SHA: 'abc123', GITHUB_RUN_ID: '42', GITHUB_JOB: 'test', BADGR_API_KEY: 'never-forward-me',
    });
    expect(buildRequest()).toMatchObject({
      github_url: 'https://github.com/acme/app', github_ref: 'abc123',
      command_argv: ['bash', '-lc', 'npx playwright test'], compute: 'cpu',
      max_cost_usd: 2, max_runtime_seconds: 1800,
    });
    expect(buildRequest().env).not.toHaveProperty('BADGR_API_KEY');
  });

  it('forwards the GitHub token for private repository checkout', () => {
    Object.assign(process.env, {
      INPUT_COMMAND: 'npm test', INPUT_MAX_COST: '2',
      GITHUB_REPOSITORY: 'acme/private-app', GITHUB_SHA: 'abc123',
      GITHUB_TOKEN: 'ghs_test_token',
    });
    expect(buildRequest().env).toMatchObject({
      GITHUB_TOKEN: 'ghs_test_token', BADGR_GITHUB_TOKEN: 'ghs_test_token',
    });
  });

  it('masks every credential it holds before anything else can be logged', () => {
    const written = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { written.push(String(chunk)); return true; });
    maskSecrets({ BADGR_API_KEY: 'badgr-secret', ANTHROPIC_API_KEY: 'llm-secret', OPENAI_API_KEY: '' });
    expect(written).toEqual(expect.arrayContaining([
      '::add-mask::badgr-secret\n', '::add-mask::llm-secret\n',
    ]));
    expect(written.join('')).not.toContain('OPENAI_API_KEY');
  });

  it('rejects missing caps and unsafe refs', () => {
    expect(() => parsePositive('max-cost', '')).toThrow('max-cost must be a positive number');
    Object.assign(process.env, {
      INPUT_COMMAND: 'echo hello', INPUT_MAX_COST: '1', INPUT_REF: '--upload-pack=bad',
      GITHUB_REPOSITORY: 'acme/app',
    });
    expect(() => buildRequest()).toThrow('ref must be a valid Git commit or ref name');
  });

  it('streams a successful run (submitted through /v1/jobs, kind run) into GitHub outputs', async () => {
    Object.assign(process.env, {
      INPUT_COMMAND: 'echo hello', INPUT_MAX_COST: '1', GITHUB_REPOSITORY: 'acme/app',
      GITHUB_SHA: 'abc123', BADGR_API_KEY: 'key',
    });
    const responses = [
      { deployment_id: 'dep_123', status: 'running' },
      { deployment_id: 'dep_123', status: 'succeeded', accrued_cost_usd: 0.37 },
      { deployment_id: 'dep_123', logs: ['hello'] },
    ];
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => responses.shift() })));
    await run();
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      'https://aibadgr.com/v1/jobs',
      'https://aibadgr.com/v1/jobs/dep_123',
      'https://aibadgr.com/v1/jobs/dep_123/logs',
    ]);
    expect(process.env.BADGR_JOB_ID).toBe('dep_123');
    expect(process.env.BADGR_STATUS).toBe('succeeded');
    expect(process.env.BADGR_COST).toBe('0.37');
  });

  it('maps workload failure and cancellation without retrying', async () => {
    Object.assign(process.env, {
      INPUT_COMMAND: 'exit 1', INPUT_MAX_COST: '1', GITHUB_REPOSITORY: 'acme/app',
      GITHUB_SHA: 'abc123', BADGR_API_KEY: 'key',
    });
    let responses = [
      { deployment_id: 'dep_failed' }, { status: 'failed', accrued_cost_usd: 0.01 }, { logs: ['failed'] },
    ];
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => responses.shift() })));
    await expect(run()).rejects.toThrow('Badgr job failed');
    expect(fetch).toHaveBeenCalledTimes(3);

    vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => ({ status: 'stopped' }) });
    await cancelJob('dep_failed');
    expect(fetch).toHaveBeenLastCalledWith(
      'https://aibadgr.com/v1/jobs/dep_failed/cancel', expect.objectContaining({ method: 'POST' }),
    );
  });
});


describe('failed submit evidence', () => {
  const base = { INPUT_COMMAND: 'exit 1', INPUT_MAX_COST: '1', GITHUB_REPOSITORY: 'acme/app', GITHUB_SHA: 'abc123', BADGR_API_KEY: 'key' };

  it('returns the existing job id and evidence url when the failed submit created a job record', async () => {
    Object.assign(process.env, base);
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false, status: 503,
      json: async () => ({ code: 'PROVISIONING_FAILED', message: 'GPU capacity was found but provisioning failed.', deployment_id: 'dep_failed1' }),
    })));
    await expect(run()).rejects.toThrow('Badgr job failed (dep_failed1): GPU capacity was found but provisioning failed.');
    expect(process.env.BADGR_JOB_ID).toBe('dep_failed1');
    expect(process.env.BADGR_RUN_URL).toContain('dep_failed1');
    expect(process.env.BADGR_STATUS).toBe('failed');
  });

  it('says why when no job was created (status and code), without inventing an id', async () => {
    Object.assign(process.env, base);
    delete process.env.BADGR_JOB_ID;
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false, status: 402, json: async () => ({ detail: { code: 'insufficient_balance', message: 'Add credits before starting a hosted Run or Serve.' } }),
    })));
    await expect(run()).rejects.toThrow('Badgr did not create a job (HTTP 402 insufficient_balance): Add credits');
    expect(process.env.BADGR_STATUS).toBe('not_created');
    expect(process.env.BADGR_JOB_ID).toBeUndefined();
  });
});

describe('idempotencyKeyFor', () => {
  const env = { GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '1', GITHUB_REPOSITORY: 'acme/app', GITHUB_JOB: 'test' };
  it('is stable for one run attempt and command, and differs for another attempt or command', () => {
    const a = idempotencyKeyFor({ command: 'x' }, env);
    expect(a).toBe(idempotencyKeyFor({ command: 'x' }, env));
    expect(a).not.toBe(idempotencyKeyFor({ command: 'x' }, { ...env, GITHUB_RUN_ATTEMPT: '2' }));
    expect(a).not.toBe(idempotencyKeyFor({ command: 'y' }, env));
  });
  it('only uses characters the Badgr idempotency key pattern accepts (owner/repo and job names with spaces)', () => {
    const key = idempotencyKeyFor({ command: 'x' }, { ...env, GITHUB_JOB: 'build and test' });
    expect(key).toMatch(/^[A-Za-z0-9._:-]+$/);
    expect(key).toContain('acme_app');
  });
  it('is absent outside GitHub Actions', () => {
    expect(idempotencyKeyFor({ command: 'x' }, {})).toBeUndefined();
  });
});

describe('recovery mode uses the same recover backend', () => {
  const recovered = { status: 'recovered', verified: true, recover_id: 'dep-1', endpoint: 'https://x/s/dep-1', cost: { accrued_usd: 0.1 } };

  it('translates CI inputs into the existing recover request, always attributed to the GitHub Actions page', () => {
    expect(toRecoverRequest({ image: 'nginx:1.25', port: '80', exclude: ['provider:aws', 'node:n1!untrusted'], maxCost: 2, fromPage: 'github-actions-outage' })).toEqual({
      source: { type: 'image', image: 'nginx:1.25', port: 80 },
      exclude: [{ kind: 'provider', id: 'aws', reason: 'unavailable' }, { kind: 'node', id: 'n1', reason: 'untrusted' }],
      max_cost_usd: 2, max_runtime_minutes: 60, approve: true, from_page: 'github-actions-outage',
    });
    expect(() => toRecoverRequest({ image: 'nginx', maxCost: 0 })).toThrow(/max-cost/);
    expect(() => toRecoverRequest({ image: 'nginx', maxCost: 1, exclude: ['region:eu'] })).toThrow(/provider:<name>/);
  });

  it('succeeds only when the check passed, with a per-run idempotency key', async () => {
    Object.assign(process.env, { INPUT_RECOVER_IMAGE: 'nginx:1.25', INPUT_MAX_COST: '2', GITHUB_RUN_ID: '9', GITHUB_JOB: 'build' });
    const client = { recover: vi.fn(async () => ({ status: 'recovering', recover_id: 'dep-1' })), recovery: vi.fn(async () => recovered) };
    const ev = await runRecover(client, async () => {});
    expect(ev.verified).toBe(true);
    expect(client.recover.mock.calls[0][1].idempotencyKey).toBe('badgr-gha-recover:9:1:build');
    expect(client.recovery).toHaveBeenCalledWith('dep-1');
  });

  it('fails the step when the app is not recovered', async () => {
    Object.assign(process.env, { INPUT_RECOVER_IMAGE: 'nginx:1.25', INPUT_MAX_COST: '2' });
    const client = { recover: vi.fn(async () => ({ status: 'failed', verified: false, failure: { message: 'No capacity' } })) };
    await expect(runRecover(client, async () => {})).rejects.toThrow(/did not recover the app: No capacity/);
  });
});
