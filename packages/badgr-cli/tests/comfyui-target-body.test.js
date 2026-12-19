/**
 * badgr comfyui run --target <node> — request-body contract test.
 *
 * Mirrors serve-target-body.test.js: `--target` should resolve via
 * node.js's shared resolveTargetNodeId (a `node_…` id used as-is, a name
 * resolved via listNodes) and thread `target: { type: "customer_node",
 * node_id }` into the POST /serve body, leaving `target` unset entirely
 * when `--target` is omitted so existing cloud-provider routing is
 * byte-for-byte unchanged.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { comfyuiCommand } from '../src/commands/comfyui.js';

vi.mock('../src/api.js', () => ({
  callApi:         vi.fn(),
  listDeployments: vi.fn().mockResolvedValue({ deployments: [] }),
  listNodes:       vi.fn(),
}));

vi.mock('../src/onboarding.js', () => ({
  ensureBadgrReady: vi.fn(async config => config),
}));

vi.mock('../src/config.js', () => ({
  requireApiKey: vi.fn(),
}));

vi.mock('../src/store.js', () => ({
  addDeployment:     vi.fn(),
  addReceipt:        vi.fn(),
  updateReceipt:     vi.fn(),
  generateReceiptId: vi.fn(() => 'rcpt-comfy-target-001'),
}));

vi.mock('fs', () => ({
  existsSync:   vi.fn(() => true),
  readFileSync: vi.fn(() => JSON.stringify({ 1: { class_type: 'KSampler' } })),
}));

import * as api from '../src/api.js';

const config = { apiKey: 'sk-test', baseUrl: 'https://api.test/v1' };
const chalk = new Proxy({}, { get: () => (s => s) });

function makeDep(overrides = {}) {
  return {
    deployment_id: 'dep-comfy-target-001', status: 'running', gpu_type: 'RTX_4090', gpu_count: 1,
    cost_per_hour: 0.5, provider: 'customer_node', receipt_id: 'rcpt-comfy-target-001',
    endpoint_url: 'http://127.0.0.1:8188', ...overrides,
  };
}

beforeEach(() => {
  process.exitCode = undefined;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe('comfyui run --target request body contract', () => {
  it('builds target: {type: "customer_node", node_id} when --target names an already-resolved node id', async () => {
    api.callApi.mockResolvedValueOnce(makeDep());

    await comfyuiCommand(config, [
      'workflow.json', '--target', 'node_abc123', '--max-cost', '5', '--no-wait',
    ], chalk);

    expect(api.listNodes).not.toHaveBeenCalled(); // "node_"-prefixed id skips the name lookup
    const [, opts] = api.callApi.mock.calls.find(([, o]) => o?.method === 'POST');
    expect(opts.body.target).toEqual({ type: 'customer_node', node_id: 'node_abc123' });
    expect(process.exitCode).toBeFalsy();
  });

  it('resolves a --target name via listNodes and threads the matched node_id into the body', async () => {
    api.listNodes.mockResolvedValueOnce([{ node_id: 'node_xyz789', name: 'harin-gpu' }]);
    api.callApi.mockResolvedValueOnce(makeDep());

    await comfyuiCommand(config, [
      'workflow.json', '--target', 'harin-gpu', '--max-cost', '5', '--no-wait',
    ], chalk);

    expect(api.listNodes).toHaveBeenCalledWith(config);
    const [, opts] = api.callApi.mock.calls.find(([, o]) => o?.method === 'POST');
    expect(opts.body.target).toEqual({ type: 'customer_node', node_id: 'node_xyz789' });
  });

  it('leaves target unset in the body when --target is omitted (byte-for-byte unchanged routing)', async () => {
    api.callApi.mockResolvedValueOnce(makeDep());

    await comfyuiCommand(config, ['workflow.json', '--max-cost', '5', '--no-wait'], chalk);

    expect(api.listNodes).not.toHaveBeenCalled();
    const [, opts] = api.callApi.mock.calls.find(([, o]) => o?.method === 'POST');
    expect(opts.body).not.toHaveProperty('target');
  });

  it('fails clearly and makes no API call when --target names an unknown node', async () => {
    api.listNodes.mockResolvedValueOnce([{ node_id: 'node_other', name: 'someone-elses-box' }]);

    await comfyuiCommand(config, [
      'workflow.json', '--target', 'harin-gpu', '--max-cost', '5', '--no-wait',
    ], chalk);

    expect(process.exitCode).toBe(1);
    expect(api.callApi).not.toHaveBeenCalled();
  });
});
