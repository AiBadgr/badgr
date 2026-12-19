/**
 * badgr serve --gpu / --gpu-strict — request-body contract test: a named GPU is a preference by default, and only --gpu-strict asks for exactly that GPU.
 *
 * (Harness copied from serve-target-body.test.js.)
 *
 * Original header of the target test follows.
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

describe('serve --gpu / --gpu-strict request body contract', () => {
  async function post(extra) {
    api.callApi
      .mockResolvedValueOnce(makeServeDep())
      .mockResolvedValueOnce({ status: 'running' })
      .mockResolvedValueOnce(readyStatus());
    const p = serveCommand(config, ['meta-llama/Llama-3.1-8B-Instruct', '--gpu', 'RTX_4090', '--max-cost', '5', ...extra], chalk);
    await vi.advanceTimersByTimeAsync(5000);
    await p;
    return api.callApi.mock.calls.find((c) => c[1]?.method === 'POST')[1].body;
  }

  it('sends no gpu_strict for a plain --gpu, so the backend treats it as a preference with compatible fallback', async () => {
    const body = await post([]);
    expect(body.gpu).toBe('RTX_4090');
    expect('gpu_strict' in body).toBe(false);
  });

  it('sends gpu_strict: true only when --gpu-strict is given', async () => {
    const body = await post(['--gpu-strict']);
    expect(body.gpu).toBe('RTX_4090');
    expect(body.gpu_strict).toBe(true);
  });
});
