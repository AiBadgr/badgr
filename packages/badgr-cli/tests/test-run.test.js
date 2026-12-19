/**
 * badgr test — end-to-end smoke test (provision -> run -> teardown).
 *
 * Regression coverage for the displayed "Budget: ... (~$X.XX max)" line,
 * which was hardcoded to "$0.05" and drifted from the real cap math
 * (TEST_MAX_PRICE $/hr x TEST_MAX_RUNTIME_MS) -- the real cap is ~$0.03,
 * matching the file's own top-of-file comment. Caught by actually running
 * `badgr test` live, not by reading the source. Now computed from the same
 * constants the request itself uses, so it can't drift again.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { testCommand } from '../src/commands/test-run.js';

vi.mock('../src/onboarding.js', () => ({
  ensureBadgrReady: vi.fn(async config => config),
}));

vi.mock('../src/api.js', () => ({
  callApi: vi.fn(),
  terminateDeployment: vi.fn().mockResolvedValue({}),
}));

vi.mock('../src/store.js', () => ({
  addReceipt: vi.fn(),
  generateReceiptId: vi.fn(() => 'rcpt-test-001'),
}));

import * as api from '../src/api.js';

const config = { apiKey: 'sk-test', baseUrl: 'https://api.test/v1' };
const chalk = new Proxy({}, { get: () => (s) => s });

beforeEach(() => {
  process.exitCode = undefined;
  vi.resetAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  // A real process.exit() halts the process immediately -- the mock must
  // do the same (by throwing) or execution falls through into code that
  // assumes the provisioning call succeeded.
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`process.exit(${code})`);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe('badgr test — Budget line', () => {
  it('shows a max spend that matches the real $/hr x runtime cap, not a stale hardcoded value', async () => {
    // Fail fast right after the Budget line is printed — this test only cares
    // what gets printed before provisioning, not the rest of the lifecycle.
    api.callApi.mockRejectedValue(new Error('stop after budget line'));

    const lines = [];
    console.log.mockImplementation((...args) => lines.push(args.join(' ')));

    // testCommand calls process.exit(1) on a provisioning failure (mocked
    // above to throw so execution actually halts there) -- expected here,
    // since this test only cares what was printed before that point.
    await expect(testCommand(config, [], chalk)).rejects.toThrow('process.exit(1)');

    const budgetLine = lines.find(l => l.includes('Budget:'));
    expect(budgetLine).toBeTruthy();
    // $0.80/hr cap x 2 min runtime = $0.0267 -> displayed as $0.03, never $0.05.
    expect(budgetLine).toContain('$0.03 max');
    expect(budgetLine).not.toContain('$0.05');
  });
});
