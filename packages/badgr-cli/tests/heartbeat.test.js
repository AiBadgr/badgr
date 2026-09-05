/**
 * badgr heartbeat — resets an endpoint's idle-timeout clock
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { heartbeatCommand } from '../src/commands/heartbeat.js';

vi.mock('../src/api.js', () => ({
  heartbeatDeployment: vi.fn(),
}));

vi.mock('../src/store.js', () => ({
  findDeployment: vi.fn(() => null),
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
  vi.resetAllMocks();
  store.findDeployment.mockReturnValue(null);
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

it('requires a deployment id', async () => {
  await heartbeatCommand(config, [], chalk);
  expect(api.heartbeatDeployment).not.toHaveBeenCalled();
});

it('calls heartbeatDeployment and prints confirmation', async () => {
  api.heartbeatDeployment.mockResolvedValue({ deployment_id: 'dep-abc123', last_activity_at: 1700000000 });

  const lines = [];
  console.log.mockImplementation((...args) => lines.push(args.join(' ')));

  await heartbeatCommand(config, ['dep-abc123'], chalk);

  expect(api.heartbeatDeployment).toHaveBeenCalledWith(config, 'dep-abc123');
  expect(lines.some(l => l.includes('Heartbeat recorded for dep-abc123'))).toBe(true);
  expect(process.exitCode).toBeFalsy();
});

it('reports an error and sets exitCode on failure', async () => {
  api.heartbeatDeployment.mockRejectedValue(new Error('deployment not found'));

  await heartbeatCommand(config, ['dep-missing'], chalk);

  expect(process.exitCode).toBe(1);
});
