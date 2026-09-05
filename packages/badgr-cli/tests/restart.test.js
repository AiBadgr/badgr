/**
 * badgr restart — relaunches an endpoint with the same config and API key
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { restartCommand } from '../src/commands/restart.js';

vi.mock('../src/api.js', () => ({
  restartDeployment: vi.fn(),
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
