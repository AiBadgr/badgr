/**
 * badgr logs --follow — auth-failure handling during the follow loop
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { logsCommand } from '../src/commands/logs.js';

vi.mock('../src/api.js', () => ({
  getDeploymentLogs: vi.fn(),
  callApi:           vi.fn(),
}));

vi.mock('../src/store.js', () => ({
  findDeployment:   vi.fn(() => null),
  listDeployments:  vi.fn(() => []),
}));

vi.mock('../src/deploymentLog.js', () => ({
  isMetaLogLine:  vi.fn(() => false),
  isErrorLogLine: vi.fn(() => false),
  expandOutputLine: vi.fn(line => [line]),
}));

vi.mock('../src/onboarding.js', () => ({
  ensureLoggedInReady: vi.fn(cfg => Promise.resolve(cfg)),
  withReauthRetry: vi.fn(async (config, chalk, fn) => ({ config, result: await fn(config) })),
}));

import * as api from '../src/api.js';

const config = { apiKey: 'sk-test', baseUrl: 'https://api.test/v1' };

const chalk = {
  bold:   s => s,
  dim:    s => s,
  red:    s => s,
  yellow: s => s,
  green:  s => s,
  cyan:   s => s,
};

const originalExitCode = process.exitCode;

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.useFakeTimers();
  process.exitCode = undefined;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  process.exitCode = originalExitCode;
});

describe('logs --follow auth failure', () => {
  it('exits non-zero with a visible AUTH_FAILED message instead of looping forever', async () => {
    api.getDeploymentLogs.mockResolvedValue({ logs: [] });

    const authErr = new Error('HTTP 401: Unauthorized');
    authErr.httpStatus = 401;
    api.callApi.mockRejectedValue(authErr);

    const errLines = [];
    console.error.mockImplementation(msg => errLines.push(msg));

    const run = logsCommand(config, ['dep-test-001', '--follow'], chalk);
    // advance past the poll interval exactly once
    await vi.advanceTimersByTimeAsync(3000);
    await run;

    expect(process.exitCode).toBe(1);
    expect(errLines.join('\n')).toMatch(/AUTH_FAILED/);
    // must not have kept polling indefinitely -- one status call is enough
    expect(api.callApi).toHaveBeenCalledTimes(1);
  });
});
