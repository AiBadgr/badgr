import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Must be hoisted above any imports that resolve the mocked modules.
vi.mock('../src/api.js', () => ({
  callApi: vi.fn(),
}));

vi.mock('../src/config.js', async (importActual) => {
  const actual = await importActual();
  return { ...actual, requireApiKey: vi.fn(() => 'test-api-key') };
});

// Stub setTimeout so polling resolves immediately in tests.
vi.stubGlobal('setTimeout', (fn) => { fn(); return 0; });

import { jobCommand } from '../src/commands/job.js';
import { callApi } from '../src/api.js';
import { requireApiKey } from '../src/config.js';

const chalk = { red: s => s, dim: s => s, green: s => s, bold: s => s, yellow: s => s, cyan: s => s };
const config = { apiKey: 'test-key', baseUrl: 'https://example.test' };

describe('jobCommand', () => {
  beforeEach(() => {
    process.exitCode = undefined;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.clearAllMocks();
    requireApiKey.mockReturnValue('test-api-key');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  // ── Usage errors ────────────────────────────────────────────────────────────

  it('prints usage and exits 1 when no args given', async () => {
    await jobCommand(config, [], chalk);
    expect(process.exitCode).toBe(1);
    const logged = console.error.mock.calls.map(c => c.join(' ')).join('\n');
    expect(logged).toContain('Usage');
  });

  it('exits 1 and prints --check error when check is missing', async () => {
    await jobCommand(config, ['cline', 'Fix the checkout bug'], chalk);
    expect(process.exitCode).toBe(1);
    const logged = console.error.mock.calls.map(c => c.join(' ')).join('\n');
    expect(logged).toContain('--check');
  });

  it('exits 1 when no instruction text is provided after agent', async () => {
    await jobCommand(config, ['cline', '--check', 'npm test'], chalk);
    expect(process.exitCode).toBe(1);
  });

  // ── Dry-run ─────────────────────────────────────────────────────────────────

  it('prints plan and skips API call on --dry-run', async () => {
    await jobCommand(config, [
      'cline', 'Fix the checkout bug', '--check', 'npm test', '--dry-run',
    ], chalk);

    expect(callApi).not.toHaveBeenCalled();
    const logged = console.log.mock.calls.map(c => c.join(' ')).join('\n');
    expect(logged).toContain('Fix the checkout bug');
    expect(logged).toContain('npm test');
    expect(logged).toContain('dry run');
  });

  it('states --max-runtime is in seconds and warns when a minutes-sized value would become a tiny limit', async () => {
    await jobCommand(config, [
      'cline', 'Fix the checkout bug', '--check', 'npm test', '--max-runtime', '15', '--dry-run',
    ], chalk);
    let logged = console.log.mock.calls.map(c => c.join(' ')).join('\n');
    expect(logged).toContain('15s');
    expect(logged).toContain('in seconds here (not minutes)');
    expect(logged).toContain('use 900');

    console.log.mockClear();
    await jobCommand(config, [
      'cline', 'Fix the checkout bug', '--check', 'npm test', '--max-runtime', '900', '--dry-run',
    ], chalk);
    logged = console.log.mock.calls.map(c => c.join(' ')).join('\n');
    expect(logged).toContain('900s (15 min)');
    expect(logged).not.toContain('in seconds here');
  });

  // ── Successful submission ───────────────────────────────────────────────────

  it('calls POST /v1/jobs with type: agent and correct input for cline', async () => {
    callApi
      .mockResolvedValueOnce({ job_id: 'job_abc', status: 'queued' })
      .mockResolvedValueOnce({ job_id: 'job_abc', status: 'completed', output: { exit_code: 0 } });

    await jobCommand(config, [
      'cline', 'Fix the checkout bug', '--check', 'npm test',
    ], chalk);

    expect(callApi).toHaveBeenCalledWith(
      '/v1/jobs',
      expect.objectContaining({
        method: 'POST',
        body: expect.objectContaining({
          type: 'agent',
          input: expect.objectContaining({
            agent: 'cline',
            instruction: 'Fix the checkout bug',
            check: 'npm test',
          }),
        }),
      }),
    );
  });

  it('calls POST /v1/jobs with claude agent and provider', async () => {
    callApi
      .mockResolvedValueOnce({ job_id: 'job_xyz', status: 'queued' })
      .mockResolvedValueOnce({ job_id: 'job_xyz', status: 'completed', output: { exit_code: 0 } });

    await jobCommand(config, [
      'claude', 'Add pagination', '--check', 'pytest tests/', '--provider', 'anthropic',
    ], chalk);

    expect(callApi).toHaveBeenCalledWith(
      '/v1/jobs',
      expect.objectContaining({
        body: expect.objectContaining({
          input: expect.objectContaining({
            agent: 'claude',
            provider: 'anthropic',
            check: 'pytest tests/',
          }),
        }),
      }),
    );
  });

  it('logs job ID on submission', async () => {
    callApi
      .mockResolvedValueOnce({ job_id: 'job_done1', status: 'queued' })
      .mockResolvedValueOnce({ job_id: 'job_done1', status: 'completed', output: { exit_code: 0 } });

    await jobCommand(config, ['cline', 'Fix the bug', '--check', 'npm test'], chalk);

    expect(process.exitCode).toBeUndefined();
    const logged = console.log.mock.calls.map(c => c.join(' ')).join('\n');
    expect(logged).toContain('job_done1');
  });

  it('sets exitCode 1 on failed job', async () => {
    callApi
      .mockResolvedValueOnce({ job_id: 'job_f1', status: 'queued' })
      .mockResolvedValueOnce({ job_id: 'job_f1', status: 'failed', error: { code: 'command_failed', message: 'check exit 1' } });

    await jobCommand(config, ['cline', 'Break something', '--check', 'npm test'], chalk);

    expect(process.exitCode).toBe(1);
  });

  it('passes --max-cost and --max-runtime through to the API', async () => {
    callApi
      .mockResolvedValueOnce({ job_id: 'job_c1', status: 'queued' })
      .mockResolvedValueOnce({ job_id: 'job_c1', status: 'completed' });

    await jobCommand(config, [
      'cline', 'Do work', '--check', 'npm test', '--max-cost', '5', '--max-runtime', '3600',
    ], chalk);

    expect(callApi).toHaveBeenCalledWith(
      '/v1/jobs',
      expect.objectContaining({
        body: expect.objectContaining({ policy: expect.objectContaining({ max_cost: 5, max_runtime_minutes: 60 }) }),
      }),
    );
  });

  it('passes --model through to the API', async () => {
    callApi
      .mockResolvedValueOnce({ job_id: 'job_m1', status: 'queued' })
      .mockResolvedValueOnce({ job_id: 'job_m1', status: 'completed' });

    await jobCommand(config, [
      'claude', 'Do work', '--check', 'npm test', '--model', 'claude-opus-4-5',
    ], chalk);

    expect(callApi).toHaveBeenCalledWith(
      '/v1/jobs',
      expect.objectContaining({
        body: expect.objectContaining({
          input: expect.objectContaining({ model: 'claude-opus-4-5' }),
        }),
      }),
    );
  });

  it('exits 1 and prints error when API returns a detail error', async () => {
    callApi.mockResolvedValueOnce({ detail: 'provider=anthropic requires agent=claude' });

    await jobCommand(config, ['cline', 'Fix it', '--check', 'npm test'], chalk);

    expect(process.exitCode).toBe(1);
    const logged = console.error.mock.calls.map(c => c.join(' ')).join('\n');
    expect(logged).toContain('anthropic');
  });

  // ── Detach mode ─────────────────────────────────────────────────────────────

  it('stops after POST when --detach is passed (no polling)', async () => {
    callApi.mockResolvedValueOnce({ job_id: 'job_d1', status: 'queued' });

    await jobCommand(config, [
      'cline', 'Fix the bug', '--check', 'npm test', '--detach',
    ], chalk);

    // Only 1 callApi call (the POST) — polling GET is skipped.
    expect(callApi).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBeUndefined();
  });

  // ── Agent defaulting ────────────────────────────────────────────────────────

  it('defaults to cline when instruction text comes first without an agent name', async () => {
    callApi.mockResolvedValueOnce({ job_id: 'job_def1', status: 'queued' });

    await jobCommand(config, [
      'Fix the checkout bug', '--check', 'npm test', '--detach',
    ], chalk);

    expect(callApi).toHaveBeenCalledWith(
      '/v1/jobs',
      expect.objectContaining({
        body: expect.objectContaining({
          input: expect.objectContaining({ agent: 'cline' }),
        }),
      }),
    );
  });
});
