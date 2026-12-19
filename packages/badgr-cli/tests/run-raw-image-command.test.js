/**
 * badgr run --image X --cmd Y (no local/GitHub source) -- "Flow 3: custom
 * image (advanced)" without a code source to clone.
 *
 * Live-diagnosed regression: `badgr run --image ollama/ollama:0.32.1 --cmd
 * "..."` silently ran badgr-job-runner and never executed the given
 * command at all -- flags.cmd was only ever consumed for a code-source
 * flow (local path / GitHub URL); a bare --image + --cmd with neither
 * built no `command` array at all, so the request reached the backend
 * with an image but nothing to run in it.
 *
 * Fix: --image + --cmd (or --image + -- <argv>) with no code source wraps
 * the command the same way `badgr serve --image X --cmd Y --port Z`
 * already does (['bash', '-lc', cmd]) and sends `raw_command: true` so the
 * backend runs the given image directly instead of substituting the
 * generic runner image (see backend's RunBody.raw_command docstring for
 * why this is an explicit opt-in, not the new default for every
 * image+command caller -- other internal callers like /run-issue's
 * smoke-test execution still rely on the runner-image substitution).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { runCommand } from '../src/commands/run.js';

vi.mock('../src/api.js', () => ({
  callApi:             vi.fn(),
  terminateDeployment: vi.fn().mockResolvedValue({ teardown_ok: 'ok' }),
  uploadBlob:          vi.fn(),
  quoteRun:            vi.fn(),
  getCapacityPreview:  vi.fn().mockResolvedValue({ matches: [], alternatives: [] }),
}));

vi.mock('../src/store.js', () => ({
  selectedComputeFromDeployment: () => ({}),
  addDeployment:        vi.fn(),
  addReceipt:           vi.fn(),
  updateReceipt:        vi.fn(),
  generateReceiptId:    vi.fn(() => 'rcpt-test-001'),
  generateDeploymentId: vi.fn(() => 'dep-test-001'),
  listDeployments:      vi.fn(() => []),
  listReceipts:         vi.fn(() => []),
  findDeployment:       vi.fn(() => null),
  updateDeployment:     vi.fn(),
  removeDeployment:     vi.fn(),
}));

import * as api from '../src/api.js';

const config = { apiKey: 'sk-test', baseUrl: 'https://api.test/v1' };
const chalk = new Proxy({}, { get: () => (s) => s });

function makeDep(overrides = {}) {
  return {
    deployment_id: 'dep-test-001',
    status:        'running',
    gpu_type:      'RTX_4090',
    gpu_count:     1,
    cost_per_hour: 0.74,
    provider:      'runpod',
    receipt_id:    'rcpt-test-001',
    tier:          '1',
    ...overrides,
  };
}

function setupSuccessfulRun(depOverrides = {}, exitCode = 0) {
  api.callApi
    .mockResolvedValueOnce(makeDep(depOverrides))
    .mockResolvedValueOnce({ status: 'completed', exit_code: exitCode })
    .mockResolvedValueOnce({ logs: [] });
}

process.setMaxListeners(50);

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'Date', 'performance', 'setImmediate', 'clearImmediate'],
  });
  process.exitCode = undefined;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.resetAllMocks();
  api.terminateDeployment.mockResolvedValue({ teardown_ok: 'ok' });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe('badgr run --image X --cmd Y (raw command, no code source)', () => {
  it('reaches the backend with the requested image and the command wrapped as bash -lc, flagged raw_command', async () => {
    setupSuccessfulRun();
    const p = runCommand(
      config,
      ['--image', 'ollama/ollama:0.32.1', '--cmd', 'ollama serve', '--max-cost', '3'],
      chalk,
    );
    await vi.advanceTimersByTimeAsync(5000);
    await p;

    expect(api.callApi).toHaveBeenCalledWith('/run', expect.objectContaining({
      method: 'POST',
      body: expect.objectContaining({
        image: 'ollama/ollama:0.32.1',
        command: ['bash', '-lc', 'ollama serve'],
        raw_command: true,
      }),
    }));
    expect(process.exitCode).toBeFalsy();
  });

  it('reaches the backend the same way via -- <argv> instead of --cmd', async () => {
    setupSuccessfulRun();
    const p = runCommand(
      config,
      ['--image', 'ollama/ollama:0.32.1', '--max-cost', '3', '--', 'bash', '-c', 'ollama serve'],
      chalk,
    );
    await vi.advanceTimersByTimeAsync(5000);
    await p;

    // -- <argv> builds `command` directly (no --cmd string involved), so
    // this is the *existing* commandArgv path -- image must still reach
    // the backend correctly, and NOT be forced to raw_command (that flag
    // is specifically for the --cmd-string-with-no-positional-command
    // shape; commandArgv already worked correctly for image resolution
    // client-side, the bug was backend-side ignoring body.image for any
    // command -- covered by the backend's own test_run_raw_command.py).
    expect(api.callApi).toHaveBeenCalledWith('/run', expect.objectContaining({
      body: expect.objectContaining({
        image: 'ollama/ollama:0.32.1',
        command: ['bash', '-c', 'ollama serve'],
      }),
    }));
  });

  it('does not set raw_command when no --image is given (bare command, unchanged default behavior)', async () => {
    setupSuccessfulRun();
    const p = runCommand(config, ['echo', 'hi', '--max-cost', '3'], chalk);
    await vi.advanceTimersByTimeAsync(5000);
    await p;

    const [, callOpts] = api.callApi.mock.calls.find(c => c[0] === '/run');
    expect(callOpts.body.raw_command).toBeUndefined();
    expect(callOpts.body.command).toEqual(['echo', 'hi']);
  });

  it('does not set raw_command for a GitHub-source run even with --cmd', async () => {
    // isCodeSource flows (local path / GitHub URL) use the existing
    // BADGR_CMD/cmd-string channel, not the raw_command passthrough --
    // they need badgr-job-runner to clone the repo first. --cmd being set
    // skips this command's own GitHub workload-detection call, so no
    // extra mocking is needed here beyond the module mocks already above.
    setupSuccessfulRun();
    const p = runCommand(
      config,
      ['https://github.com/example/repo', '--cmd', 'python train.py', '--max-cost', '3'],
      chalk,
    );
    await vi.advanceTimersByTimeAsync(5000);
    await p;

    const [, callOpts] = api.callApi.mock.calls.find(c => c[0] === '/run');
    expect(callOpts.body.raw_command).toBeUndefined();
  });
});
