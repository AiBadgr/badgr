import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// `badgr launch <agent> --eval-command ...` hands off to the agent Job type
// (POST /v1/jobs, type: agent) instead of the plain launch path. These
// tests cover the hand-off itself: the guards that must still run before
// it, the flags that must survive it, and the providers it must reject
// locally.
vi.mock('../src/api.js', () => ({ callApi: vi.fn() }));

vi.mock('../src/config.js', async (importActual) => {
  const actual = await importActual();
  return { ...actual, requireApiKey: vi.fn(() => 'test-api-key') };
});

const credentialStore = {};
vi.mock('../src/credentials.js', async (importActual) => {
  const actual = await importActual();
  return {
    ...actual,
    getCredential: vi.fn(provider => credentialStore[provider] ?? null),
    setCredential: vi.fn((provider, value) => { credentialStore[provider] = value; }),
  };
});

vi.stubGlobal('setTimeout', (fn) => { fn(); return 0; });

const { launchCommand } = await import('../src/commands/launch.js');
const { callApi } = await import('../src/api.js');

const chalk = { red: s => s, dim: s => s, green: s => s, bold: s => s, yellow: s => s, cyan: s => s };
const config = { apiKey: 'test-key', baseUrl: 'https://example.test/v1' };

const stdout = () => console.log.mock.calls.map(c => c.join(' ')).join('\n');
const stderr = () => console.error.mock.calls.map(c => c.join(' ')).join('\n');

describe('badgr launch --eval-command → agent Job routing', () => {
  beforeEach(() => {
    process.exitCode = undefined;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.clearAllMocks();
    for (const k of Object.keys(credentialStore)) delete credentialStore[k];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it('submits to POST /v1/jobs with the parsed flags', async () => {
    callApi
      .mockResolvedValueOnce({ job_id: 'job_1', status: 'queued' })
      .mockResolvedValueOnce({ job_id: 'job_1', status: 'completed', output: { exit_code: 0 } });

    await launchCommand(config, [
      'cline', '--eval-command', 'npm test', '--max-cost', '5', '--max-runtime', '3600',
      'Fix the checkout bug',
    ], chalk);

    expect(callApi).toHaveBeenCalledWith('/v1/jobs', expect.objectContaining({
      method: 'POST',
      body: expect.objectContaining({
        type: 'agent',
        input: expect.objectContaining({
          agent: 'cline',
          instruction: 'Fix the checkout bug',
          check: 'npm test',
        }),
        policy: expect.objectContaining({ max_cost: 5, max_runtime_minutes: 60 }),
      }),
    }));
    expect(process.exitCode).toBeUndefined();
  });

  // Regression: the hand-off used to run before this guard, so
  // `--gpu` was silently accepted whenever --eval-command was present.
  it('still rejects --gpu before handing off', async () => {
    await launchCommand(config, [
      'cline', '--gpu', 'A100', '--eval-command', 'npm test', 'Fix it',
    ], chalk);

    expect(process.exitCode).toBe(1);
    expect(stderr()).toContain('does not accept --gpu');
    expect(callApi).not.toHaveBeenCalled();
  });

  it('still rejects an empty task before handing off', async () => {
    await launchCommand(config, ['cline', '--eval-command', 'npm test'], chalk);

    expect(process.exitCode).toBe(1);
    expect(stderr()).toContain('needs a task');
    expect(callApi).not.toHaveBeenCalled();
  });

  // Regression: BYOK providers were forwarded verbatim and the Jobs API
  // answered 400 (`provider must be one of: anthropic, badgr, openai`).
  it('rejects a BYOK model provider locally instead of 400-ing server-side', async () => {
    await launchCommand(config, [
      'cline', '--provider', 'deepseek', '--model', 'deepseek-chat',
      '--eval-command', 'npm test', 'Fix it',
    ], chalk);

    expect(process.exitCode).toBe(1);
    expect(stderr()).toContain('does not accept --provider deepseek');
    expect(callApi).not.toHaveBeenCalled();
  });

  it('accepts --check as an alias for --eval-command and forwards --repo as the job repository', async () => {
    callApi
      .mockResolvedValueOnce({ job_id: 'job_repo', status: 'queued' })
      .mockResolvedValueOnce({ job_id: 'job_repo', status: 'completed', output: { exit_code: 0 } });

    await launchCommand(config, [
      'claude', '--check', 'npm test', '--repo', 'https://github.com/org/repo',
      'Fix the checkout bug',
    ], chalk);

    expect(callApi).toHaveBeenCalledWith('/v1/jobs', expect.objectContaining({
      body: expect.objectContaining({
        input: expect.objectContaining({
          repository: 'https://github.com/org/repo',
          check: 'npm test',
        }),
      }),
    }));
    expect(process.exitCode).toBeUndefined();
  });

  it('rejects --repo without --check/--eval-command instead of silently dropping it', async () => {
    await launchCommand(config, [
      'claude', '--repo', 'https://github.com/org/repo', 'Fix the checkout bug',
    ], chalk);

    expect(process.exitCode).toBe(1);
    expect(stderr()).toContain('--repo/--repository requires --check');
    expect(callApi).not.toHaveBeenCalled();
  });

  // Regression coverage for the docs/compute-api page: it used to show
  // --check/--repo AFTER the task string, which parseWorkloadShorthandArgs
  // silently swallows into the task text (flags stop being recognized at
  // the first non-flag token). Fixed to flags-then-task. These are the
  // exact two example commands from frontend/app/docs/compute-api/page.tsx,
  // tokenized the same way a shell would split them, run through the real
  // launchCommand -- not a paraphrase of the fix.
  describe('docs/compute-api page examples (flags-before-task ordering)', () => {
    it('badgr launch cline --check "npm test" "Fix the checkout bug"', async () => {
      callApi
        .mockResolvedValueOnce({ job_id: 'job_docs1', status: 'queued' })
        .mockResolvedValueOnce({ job_id: 'job_docs1', status: 'completed', output: { exit_code: 0 } });

      await launchCommand(config, ['cline', '--check', 'npm test', 'Fix the checkout bug'], chalk);

      expect(callApi).toHaveBeenCalledWith('/v1/jobs', expect.objectContaining({
        body: expect.objectContaining({
          input: expect.objectContaining({
            check: 'npm test',
            instruction: 'Fix the checkout bug',
          }),
        }),
      }));
      expect(process.exitCode).toBeUndefined();
    });

    it('badgr launch codex --check "pytest tests/" --repo <url> "Refactor auth"', async () => {
      callApi
        .mockResolvedValueOnce({ job_id: 'job_docs2', status: 'queued' })
        .mockResolvedValueOnce({ job_id: 'job_docs2', status: 'completed', output: { exit_code: 0 } });

      await launchCommand(config, [
        'codex', '--check', 'pytest tests/', '--repo', 'https://github.com/org/repo', 'Refactor auth',
      ], chalk);

      expect(callApi).toHaveBeenCalledWith('/v1/jobs', expect.objectContaining({
        body: expect.objectContaining({
          input: expect.objectContaining({
            check: 'pytest tests/',
            repository: 'https://github.com/org/repo',
            instruction: 'Refactor auth',
          }),
        }),
      }));
      expect(process.exitCode).toBeUndefined();
    });
  });

  it('accepts a Jobs API provider', async () => {
    callApi
      .mockResolvedValueOnce({ job_id: 'job_2', status: 'queued' })
      .mockResolvedValueOnce({ job_id: 'job_2', status: 'completed', output: { exit_code: 0 } });

    await launchCommand(config, [
      'claude', '--provider', 'anthropic', '--eval-command', 'pytest tests/', 'Add pagination',
    ], chalk);

    expect(callApi).toHaveBeenCalledWith('/v1/jobs', expect.objectContaining({
      body: expect.objectContaining({ input: expect.objectContaining({ agent: 'claude', provider: 'anthropic' }) }),
    }));
  });

  // Regression: --base-url (and the other VM-shaping flags) were dropped
  // without a word by the old argv re-serializer.
  it('warns about flags the Jobs API cannot honour instead of dropping them silently', async () => {
    callApi.mockResolvedValueOnce({ job_id: 'job_3', status: 'queued' });

    await launchCommand(config, [
      'cline', '--base-url', 'https://gateway.example.com/v1', '--env', 'FOO=bar',
      '--eval-command', 'npm test', '--detach', 'Fix it',
    ], chalk);

    const warned = stderr();
    expect(warned).toContain('--base-url');
    expect(warned).toContain('--env');
    expect(warned).toContain('not supported with --eval-command');
  });

  it('honours --dry-run without submitting', async () => {
    await launchCommand(config, [
      'cline', '--eval-command', 'npm test', '--dry-run', 'Fix it',
    ], chalk);

    expect(callApi).not.toHaveBeenCalled();
    expect(stdout()).toContain('dry run');
  });
});
