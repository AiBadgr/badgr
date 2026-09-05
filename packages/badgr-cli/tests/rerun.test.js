/**
 * badgr rerun — replays a past job or endpoint with its exact original spec
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { rerunCommand } from '../src/commands/rerun.js';

vi.mock('../src/api.js', () => ({
  rerunDeployment: vi.fn(),
}));

vi.mock('../src/store.js', () => ({
  findDeployment:    vi.fn(() => null),
  addDeployment:     vi.fn(),
  addReceipt:        vi.fn(),
  generateReceiptId: vi.fn(() => 'rcpt-rerun-001'),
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
  store.generateReceiptId.mockReturnValue('rcpt-rerun-001');
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

it('requires a deployment id', async () => {
  await rerunCommand(config, [], chalk);
  expect(api.rerunDeployment).not.toHaveBeenCalled();
});

it('calls rerunDeployment and prints the new deployment id, never removing the source', async () => {
  api.rerunDeployment.mockResolvedValue({
    deployment_id: 'dep-new-002',
    workload_type: 'job',
    gpu_type: 'A100',
    gpu_count: 1,
    status: 'provisioning',
    rerun_of: 'dep-old-001',
    cost_per_hour: 1.9,
  });

  const lines = [];
  console.log.mockImplementation((...args) => lines.push(args.join(' ')));

  await rerunCommand(config, ['dep-old-001'], chalk);

  expect(api.rerunDeployment).toHaveBeenCalledWith(config, 'dep-old-001');
  expect(store.addDeployment).toHaveBeenCalledWith(expect.objectContaining({ id: 'dep-new-002' }));
  expect(store.addReceipt).toHaveBeenCalledWith(expect.objectContaining({ rerunOf: 'dep-old-001' }));
  expect(lines.some(l => l.includes('dep-new-002'))).toBe(true);
  expect(process.exitCode).toBeFalsy();
});

it('resolves a local name/alias to its deployment id before calling the API', async () => {
  store.findDeployment.mockReturnValue({ id: 'dep-resolved-999' });
  api.rerunDeployment.mockResolvedValue({ deployment_id: 'dep-new-003', workload_type: 'job', status: 'provisioning' });

  await rerunCommand(config, ['my-job-alias'], chalk);

  expect(api.rerunDeployment).toHaveBeenCalledWith(config, 'dep-resolved-999');
});

it('reports an error and sets exitCode on failure', async () => {
  api.rerunDeployment.mockRejectedValue(new Error('deployment not found'));

  await rerunCommand(config, ['dep-missing'], chalk);

  expect(process.exitCode).toBe(1);
});
