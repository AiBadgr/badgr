/**
 * badgr serve --target <node> — request-body contract test.
 *
 * Regression coverage for the routing bug where `--target <node>` was
 * silently dropped somewhere between the CLI and the POST /serve body,
 * letting the backend redirect the request to its own cloud-provider pool
 * instead of the customer's own connected node. This is a snapshot/contract
 * test on the exact request body serveCommand sends: resolveTargetNodeId
 * (src/commands/node.js) must thread `target: { type: "customer_node",
 * node_id }` into that body for a `--target <name>` invocation, and leave
 * `target` completely unset (not `target: undefined` as an enumerable key,
 * not `target: null`) when `--target` is omitted, so routing for every
 * existing non-BYO caller stays byte-for-byte unchanged.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { serveCommand } from '../src/commands/serve.js';

vi.mock('readline', () => ({
  createInterface: vi.fn(() => ({
    question: (_prompt, cb) => cb(''),
    close: vi.fn(),
  })),
}));

vi.mock('../src/api.js', () => ({
  callApi:             vi.fn(),
  listNodes:           vi.fn(),
  terminateDeployment: vi.fn().mockResolvedValue({}),
  listDeployments:     vi.fn().mockResolvedValue({ deployments: [], count: 0 }),
  getCapacityPreview:  vi.fn().mockResolvedValue({ matches: [], alternatives: [] }),
}));

vi.mock('../src/store.js', () => ({
  addDeployment:        vi.fn(),
  addReceipt:           vi.fn(),
  updateReceipt:        vi.fn(),
  generateReceiptId:    vi.fn(() => 'rcpt-target-001'),
  generateDeploymentId: vi.fn(() => 'dep-target-001'),
  listDeployments:      vi.fn(() => []),
  listReceipts:         vi.fn(() => []),
  findDeployment:       vi.fn(() => null),
  updateDeployment:     vi.fn(),
  removeDeployment:     vi.fn(),
}));

import * as api   from '../src/api.js';
import * as store from '../src/store.js';

const config = { apiKey: 'sk-test', baseUrl: 'https://api.test/v1' };
const chalk = new Proxy({}, { get: () => (s) => s });

function makeServeDep(overrides = {}) {
  return {
    deployment_id: 'dep-target-001',
    status:        'running',
    gpu_type:      'RTX_4090',
    gpu_count:     1,
    cost_per_hour: 0,
    provider:      'customer_node',
    receipt_id:    'rcpt-target-001',
    endpoint_url:  'https://dep-target-001.aibadgr.com/v1',
    model:         'meta-llama/Llama-3.1-8B-Instruct',
    ...overrides,
  };
}

function readyStatus(overrides = {}) {
  return { status: 'running', endpoint_ready: true, health_path: '/v1/models', ...overrides };
}

beforeEach(() => {
  vi.useFakeTimers();
  process.exitCode = undefined;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.clearAllMocks();
  store.generateReceiptId.mockReturnValue('rcpt-target-001');
  api.terminateDeployment.mockResolvedValue({});
  global.fetch = vi.fn().mockRejectedValue(new Error('serve.js must not call fetch() directly'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe('serve --target request body contract', () => {
  it('builds target: {type: "customer_node", node_id} when --target names an already-resolved node id', async () => {
    api.callApi
      .mockResolvedValueOnce(makeServeDep())
      .mockResolvedValueOnce({ status: 'running' })
      .mockResolvedValueOnce(readyStatus());

    const p = serveCommand(
      config,
      ['meta-llama/Llama-3.1-8B-Instruct', '--target', 'node_abc123', '--max-cost', '5'],
      chalk,
    );
    await vi.advanceTimersByTimeAsync(5000);
    await p;

    expect(api.listNodes).not.toHaveBeenCalled(); // "node_"-prefixed id skips the name lookup
    const postCall = api.callApi.mock.calls.find((c) => c[1]?.method === 'POST');
    expect(postCall).toBeTruthy();
    const body = postCall[1].body;
    expect(body.target).toEqual({ type: 'customer_node', node_id: 'node_abc123' });
    expect(process.exitCode).toBeFalsy();
  });

  it('resolves a --target name via listNodes and threads the matched node_id into the body', async () => {
    api.listNodes.mockResolvedValueOnce([
      { node_id: 'node_xyz789', name: 'gpu-box-1' },
    ]);
    api.callApi
      .mockResolvedValueOnce(makeServeDep())
      .mockResolvedValueOnce({ status: 'running' })
      .mockResolvedValueOnce(readyStatus());

    const p = serveCommand(
      config,
      ['meta-llama/Llama-3.1-8B-Instruct', '--target', 'gpu-box-1', '--max-cost', '5'],
      chalk,
    );
    await vi.advanceTimersByTimeAsync(5000);
    await p;

    expect(api.listNodes).toHaveBeenCalledWith(config);
    const postCall = api.callApi.mock.calls.find((c) => c[1]?.method === 'POST');
    const body = postCall[1].body;
    expect(body.target).toEqual({ type: 'customer_node', node_id: 'node_xyz789' });
  });

  it('leaves target unset in the body when --target is omitted (byte-for-byte unchanged routing)', async () => {
    api.callApi
      .mockResolvedValueOnce(makeServeDep({ provider: 'runpod', cost_per_hour: 1.8 }))
      .mockResolvedValueOnce({ status: 'running' })
      .mockResolvedValueOnce(readyStatus());

    const p = serveCommand(
      config,
      ['meta-llama/Llama-3.1-8B-Instruct', '--gpu', 'L40S', '--max-cost', '5'],
      chalk,
    );
    await vi.advanceTimersByTimeAsync(5000);
    await p;

    expect(api.listNodes).not.toHaveBeenCalled();
    const postCall = api.callApi.mock.calls.find((c) => c[1]?.method === 'POST');
    const body = postCall[1].body;
    expect(Object.prototype.hasOwnProperty.call(body, 'target')).toBe(false);
  });
});
