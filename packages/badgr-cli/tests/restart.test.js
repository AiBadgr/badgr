/**
 * badgr restart — relaunches an endpoint with the same config and API key
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { restartCommand, restartedNameMatcher } from '../src/commands/restart.js';

vi.mock('../src/api.js', () => ({
  restartDeployment: vi.fn(),
  callApi: vi.fn(),
  isClientTimeout: vi.fn(),
  recoverTimedOutLaunch: vi.fn(),
}));

vi.mock('../src/store.js', () => ({
  findDeployment:    vi.fn(() => null),
  removeDeployment:  vi.fn(),
  addDeployment:     vi.fn(),
  addReceipt:        vi.fn(),
  generateReceiptId: vi.fn(() => 'rcpt-restart-001'),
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

beforeEach(() => {
  process.exitCode = undefined;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.resetAllMocks();
  store.findDeployment.mockReturnValue(null);
  store.generateReceiptId.mockReturnValue('rcpt-restart-001');
  api.callApi.mockResolvedValue({ name: 'h100-abc' });
  api.isClientTimeout.mockImplementation((e) => /aborted due to timeout|TimeoutError|timed out/i.test(`${e?.name || ''} ${e?.message || ''}`));
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

it('requires a deployment id', async () => {
  await restartCommand(config, [], chalk);
  expect(api.restartDeployment).not.toHaveBeenCalled();
});

it('calls restartDeployment and prints the new deployment id and URL', async () => {
  api.restartDeployment.mockResolvedValue({
    deployment_id: 'dep-new-002',
    workload_type: 'endpoint',
    model: 'Qwen/Qwen2.5-7B-Instruct',
    gpu_type: 'L40S',
    gpu_count: 1,
    status: 'provisioning',
    endpoint_url: 'https://dep-new-002.aibadgr.com/v1',
    cost_per_hour: 1.2,
  });

  const lines = [];
  console.log.mockImplementation((...args) => lines.push(args.join(' ')));

  await restartCommand(config, ['dep-old-001'], chalk);

  expect(api.restartDeployment).toHaveBeenCalledWith(config, 'dep-old-001');
  expect(store.removeDeployment).toHaveBeenCalledWith('dep-old-001');
  expect(store.addDeployment).toHaveBeenCalledWith(expect.objectContaining({ id: 'dep-new-002' }));
  expect(lines.some(l => l.includes('dep-new-002'))).toBe(true);
  expect(lines.some(l => l.includes('https://dep-new-002.aibadgr.com/v1'))).toBe(true);
  expect(process.exitCode).toBeFalsy();
});

it('reports an error and sets exitCode on failure', async () => {
  api.restartDeployment.mockRejectedValue(new Error('deployment not found'));

  await restartCommand(config, ['dep-missing'], chalk);

  expect(process.exitCode).toBe(1);
});

it('adopts the new deployment when the relaunch call outlasts the CLI wait', async () => {
  api.restartDeployment.mockRejectedValue(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }));
  api.recoverTimedOutLaunch.mockResolvedValue({
    deployment_id: 'dep-new-003', name: 'h100-abc', workload_type: 'endpoint', model: 'qwen', gpu_type: 'H100',
    gpu_count: 1, status: 'starting', cost_per_hour: 3.5,
  });
  const lines = [];
  console.log.mockImplementation((...args) => lines.push(args.join(' ')));

  await restartCommand(config, ['dep-old-001'], chalk);

  expect(process.exitCode).toBeFalsy();
  expect(store.addDeployment).toHaveBeenCalledWith(expect.objectContaining({ id: 'dep-new-003' }));
  expect(lines.some(l => l.includes('dep-new-003'))).toBe(true);
  expect(lines.some(l => l.includes('still starting'))).toBe(true);
  // matched to the old deployment's name, and never to the old deployment itself
  const matcher = api.recoverTimedOutLaunch.mock.calls[0][2];
  expect(matcher({ deployment_id: 'dep-new-003', name: 'h100-abc' })).toBe(true);
  expect(matcher({ deployment_id: 'dep-old-001', name: 'h100-abc' })).toBe(false);
  expect(matcher({ deployment_id: 'dep-other', name: 'someone-else' })).toBe(false);
});

it('still reports a timeout when no new deployment can be found', async () => {
  vi.useFakeTimers();
  try {
    api.restartDeployment.mockRejectedValue(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }));
    api.recoverTimedOutLaunch.mockResolvedValue(null);
    const p = restartCommand(config, ['dep-old-001'], chalk);
    await vi.advanceTimersByTimeAsync(20_000);
    await p;
    expect(api.recoverTimedOutLaunch).toHaveBeenCalledTimes(5);
    expect(process.exitCode).toBe(1);
    expect(store.addDeployment).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

// Live: `badgr restart dep-d24e681fcc` timed out and reported failure although dep-4431d16548 had started. The
// generated default name ends in the id, so the restarted deployment's name is not equal to the old one's.
it('matches a restarted deployment whose generated default name changed with its id', () => {
  const match = restartedNameMatcher('rtx-3090-681fcc', 'dep-d24e681fcc');
  expect(match('rtx-3090-d16548')).toBe(true);
  expect(match('rtx-4090-d16548')).toBe(false);   // different service
  expect(match('my-service')).toBe(false);
});

it('keeps matching a user-chosen name exactly', () => {
  const match = restartedNameMatcher('my-service', 'dep-d24e681fcc');
  expect(match('my-service')).toBe(true);
  expect(match('rtx-3090-d16548')).toBe(false);
});
