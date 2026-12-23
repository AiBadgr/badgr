/**
 * badgr down — receipt display and runtime formatting tests
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { downCommand, waitForTeardown } from '../src/commands/down.js';

vi.mock('../src/api.js', () => ({
  callApi:                  vi.fn(),
  terminateDeployment:      vi.fn(),
  listDeployments:          vi.fn(),
}));

vi.mock('../src/store.js', () => ({
  findDeployment:    vi.fn(() => null),
  removeDeployment:  vi.fn(),
  addReceipt:        vi.fn(),
  generateReceiptId: vi.fn(() => 'rcpt-test-001'),
}));

vi.mock('../src/config.js', () => ({
  requireApiKey: vi.fn(),
}));

import * as api   from '../src/api.js';
import * as store from '../src/store.js';

const config = { apiKey: 'sk-test', baseUrl: 'https://api.test/v1' };

const chalk = {
  bold:   s => s,
  dim:    s => s,
  red:    s => s,
  yellow: s => s,
  green:  s => s,
  cyan:   s => s,
};

function makeStoppedDep(runtimeSeconds, costPerHour = 1.00, overrides = {}) {
  const now = Date.now() / 1000;
  return {
    deployment_id: 'dep-test-001',
    gpu_type:      'L40S',
    cost_per_hour: costPerHour,
    stopped_at:    now,
    started_at:    now - runtimeSeconds,
    teardown_ok:   'ok',
    ...overrides,
  };
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.resetAllMocks();
  store.findDeployment.mockReturnValue(null);
  store.generateReceiptId.mockReturnValue('rcpt-test-001');
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('runtime display formatting', () => {
  it('shows minutes only for short runs (< 1h)', async () => {
    api.terminateDeployment.mockResolvedValue(makeStoppedDep(27 * 60, 0.34));
    const lines = [];
    console.log.mockImplementation((...args) => lines.push(args.join(' ')));

    await downCommand(config, ['dep-test-001'], chalk);

    const runtimeLine = lines.find(l => l.includes('Runtime:'));
    expect(runtimeLine).toMatch(/27m/);
    expect(runtimeLine).not.toMatch(/\dh/);
  });

  it('shows hours and minutes for runs >= 1h', async () => {
    api.terminateDeployment.mockResolvedValue(makeStoppedDep(4091 * 60, 1.00));
    const lines = [];
    console.log.mockImplementation((...args) => lines.push(args.join(' ')));

    await downCommand(config, ['dep-test-001'], chalk);

    const runtimeLine = lines.find(l => l.includes('Runtime:'));
    expect(runtimeLine).toMatch(/2d 20h 11m/);
    expect(runtimeLine).not.toMatch(/4091m/);
  });

  it('shows days, hours, minutes for multi-day runs', async () => {
    api.terminateDeployment.mockResolvedValue(makeStoppedDep(5722 * 60, 0.46));
    const lines = [];
    console.log.mockImplementation((...args) => lines.push(args.join(' ')));

    await downCommand(config, ['dep-test-001'], chalk);

    const runtimeLine = lines.find(l => l.includes('Runtime:'));
    expect(runtimeLine).toMatch(/3d 23h 22m/);
    expect(runtimeLine).not.toMatch(/5722m/);
  });
});

describe('receipt is recorded', () => {
  it('adds a receipt with correct fields on stop', async () => {
    api.terminateDeployment.mockResolvedValue(makeStoppedDep(27 * 60, 0.34));

    await downCommand(config, ['dep-test-001'], chalk);

    expect(store.addReceipt).toHaveBeenCalledWith(expect.objectContaining({
      receiptId:    'rcpt-test-001',
      deploymentId: 'dep-test-001',
      gpu:          'L40S',
      status:       'terminated',
    }));
    const call = store.addReceipt.mock.calls[0][0];
    expect(call.runtimeSeconds).toBeCloseTo(27 * 60, -1);
    expect(call.finalCost).toBeGreaterThan(0);
  });

  it('uses backend accrued spend instead of undercounting from runtime timestamps', async () => {
    api.terminateDeployment.mockResolvedValue(makeStoppedDep(30, 0.06, {
      accrued_cost_usd: 0.0042,
    }));
    const lines = [];
    console.log.mockImplementation((...args) => lines.push(args.join(' ')));

    await downCommand(config, ['dep-test-001'], chalk);

    expect(store.addReceipt.mock.calls[0][0].finalCost).toBe(0.0042);
    expect(lines.join('\n')).toContain('Final cost: $0.0042');
  });
});

describe('teardown not confirmed', () => {
  it('reports unconfirmed status and never claims "Stopped" when the backend did not confirm teardown', async () => {
    // A 200 response with teardown_ok: 'failed' — the DELETE was accepted
    // but the backend could not confirm the provider resource is gone.
    api.terminateDeployment.mockResolvedValue(makeStoppedDep(27 * 60, 0.34, { teardown_ok: 'failed' }));
    const logLines = [];
    vi.spyOn(console, 'log').mockImplementation(msg => logLines.push(msg ?? ''));

    await downCommand(config, ['dep-test-001'], chalk);

    const out = logLines.join('\n');
    expect(out).not.toContain('✓ Stopped');
    expect(out).toContain('not confirmed');
    expect(store.addReceipt).toHaveBeenCalledWith(expect.objectContaining({
      status: 'teardown_unconfirmed',
    }));
    console.log.mockRestore();
  });
});

describe('error handling', () => {
  it('prints error and returns when terminateDeployment throws', async () => {
    api.terminateDeployment.mockRejectedValue(new Error('network error'));
    const errLines = [];
    console.error.mockImplementation(msg => errLines.push(msg));

    await downCommand(config, ['dep-test-001'], chalk);

    expect(errLines.join('\n')).toMatch(/network error|Could not stop/i);
    expect(store.addReceipt).not.toHaveBeenCalled();
  });
});

describe('exit code truthfulness', () => {
  const originalExitCode = process.exitCode;

  beforeEach(() => {
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.exitCode = originalExitCode;
  });

  it('sets a non-zero exit code when terminateDeployment throws', async () => {
    api.terminateDeployment.mockRejectedValue(new Error('network error'));

    await downCommand(config, ['dep-test-001'], chalk);

    expect(process.exitCode).toBe(1);
  });

  it('sets a non-zero exit code when teardown is not confirmed', async () => {
    api.terminateDeployment.mockResolvedValue(makeStoppedDep(27 * 60, 0.34, { teardown_ok: 'failed' }));

    await downCommand(config, ['dep-test-001'], chalk);

    expect(process.exitCode).toBe(1);
  });

  it('leaves exit code untouched on confirmed teardown', async () => {
    api.terminateDeployment.mockResolvedValue(makeStoppedDep(27 * 60, 0.34));

    await downCommand(config, ['dep-test-001'], chalk);

    expect(process.exitCode).toBeUndefined();
  });
});

// `downCommand --admin` coverage lives in downAdmin.test.js (imports
// ../src/admin.js, kept out of the public export — see
// docs/OPEN_SOURCE_SPLIT.md).


describe('badgr down <job id>', () => {
  beforeEach(() => { vi.clearAllMocks(); process.exitCode = 0; });

  it('cancels an agent job through the Jobs API and does not touch the deployment route', async () => {
    api.callApi.mockResolvedValue({ job_id: 'job_abc', status: 'canceled' });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await downCommand(config, ['job_abc'], chalk);
    expect(api.callApi).toHaveBeenCalledWith('/jobs/job_abc/cancel', expect.objectContaining({ method: 'POST' }));
    expect(api.terminateDeployment).not.toHaveBeenCalled();
    expect(log.mock.calls.flat().join(' ')).toContain('Cancelled');
    log.mockRestore();
  });

  it('reports a failed cancel and sets a failing exit code', async () => {
    api.callApi.mockRejectedValue(new Error('POST /jobs/job_x/cancel → HTTP 404: Job not found'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await downCommand(config, ['job_x'], chalk);
    expect(process.exitCode).toBe(1);
    err.mockRestore();
  });
});

describe('a stop still finishing on the server', () => {
  const pending = { deployment_id: 'dep-1', status: 'completing', teardown_ok: null };
  const sleep = async () => {};

  it('is read again until the provider confirms', async () => {
    const answers = [pending, { ...pending, status: 'terminated', teardown_ok: 'ok' }];
    const read = vi.fn(async () => answers.shift());
    const result = await waitForTeardown(config, 'dep-1', pending, { read, sleep });
    expect(result.teardown_ok).toBe('ok');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('stays unconfirmed when it never confirms or cannot be read, and a failed teardown is not polled', async () => {
    const read = vi.fn(async () => { throw new Error('offline'); });
    expect((await waitForTeardown(config, 'dep-1', pending, { read, sleep, attempts: 3 })).teardown_ok).toBeNull();
    expect(read).toHaveBeenCalledTimes(3);
    await waitForTeardown(config, 'dep-1', { ...pending, teardown_ok: 'failed' }, { read, sleep });
    expect(read).toHaveBeenCalledTimes(3);
  });
});
