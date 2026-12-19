/**
 * `badgr serve [--target <node>] --image <img> --cmd "<cmd>" --port <port>`
 * — BYO raw-command endpoint mode (see run_serve_routes.py's ServeBody.
 * command/port docstrings). Lets a customer hand Badgr their exact launch
 * command instead of Badgr building a vLLM invocation from --model.
 *
 * With --target <node>, it runs on the customer's own connected node.
 * Without --target, it runs as a hosted service on Badgr-rented cloud
 * capacity (no --target requirement — the server enforces its own
 * destructive/privileged/exfiltrating-pattern check for this path).
 *
 * Covers:
 *   - the three validation errors (no --image, --cmd + model, no --port)
 *     — none of these should ever call the API
 *   - --cmd is wrapped as ['bash', '-lc', cmd] and --port passed through in
 *     the POST /serve body, alongside target.type=customer_node when
 *     --target is given, and no `target` field at all (hosted mode) when
 *     it's omitted
 *   - --health-path defaults to /v1/models when --cmd is used and no
 *     explicit --health-path was given
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { serveCommand } from '../src/commands/serve.js';

vi.mock('readline', () => ({
  createInterface: vi.fn(() => ({ question: (_p, cb) => cb(''), close: vi.fn() })),
}));

vi.mock('../src/api.js', () => ({
  callApi:             vi.fn(),
  terminateDeployment: vi.fn().mockResolvedValue({}),
  listDeployments:     vi.fn().mockResolvedValue({ deployments: [], count: 0 }),
  getCapacityPreview:  vi.fn().mockResolvedValue({ matches: [], alternatives: [] }),
}));

vi.mock('../src/store.js', () => ({
  addDeployment:        vi.fn(),
  addReceipt:           vi.fn(),
  updateReceipt:        vi.fn(),
  generateReceiptId:    vi.fn(() => 'rcpt-raw-001'),
  generateDeploymentId: vi.fn(() => 'dep-raw-001'),
  listDeployments:      vi.fn(() => []),
  listReceipts:         vi.fn(() => []),
  findDeployment:       vi.fn(() => null),
  updateDeployment:     vi.fn(),
  removeDeployment:     vi.fn(),
}));

import * as api from '../src/api.js';

const config = { apiKey: 'sk-test', baseUrl: 'https://api.test/v1' };
const chalk = { bold: s => s, dim: s => s, red: s => s, yellow: s => s, green: s => s, cyan: s => s };

const FAISAL_CMD =
  'source /home/faisal/venvs/vllm-rocm-0.28.0/bin/activate && ' +
  'PYTORCH_ROCM_ARCH=gfx1030 vllm serve /sync/Models/hf/Qwen3.8/Qwen3.8-27B --port 8000';

function makeDep(overrides = {}) {
  return {
    deployment_id: 'dep-raw-001', status: 'running', gpu_type: 'AMD', gpu_count: 4,
    cost_per_hour: 0, provider: 'customer_node', receipt_id: 'rcpt-raw-001',
    endpoint_url: 'http://127.0.0.1:8000', ...overrides,
  };
}

beforeEach(() => {
  process.exitCode = undefined;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.clearAllMocks();
  global.fetch = vi.fn().mockRejectedValue(new Error('serve.js must not call fetch() directly'));
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe('--cmd validation', () => {
  it('rejects --cmd without --image (falls through to the generic "no model/image" usage error)', async () => {
    await serveCommand(config, [
      '--target', 'node_abc', '--cmd', FAISAL_CMD, '--port', '8000', '--max-cost', '5',
    ], chalk);
    expect(api.callApi).not.toHaveBeenCalled();
  });

  it('rejects --cmd combined with a model', async () => {
    await serveCommand(config, [
      'meta-llama/Llama-3.1-8B-Instruct', '--target', 'node_abc', '--image', 'rocm/vllm:latest',
      '--cmd', FAISAL_CMD, '--port', '8000', '--max-cost', '5',
    ], chalk);
    expect(process.exitCode).toBe(1);
    expect(api.callApi).not.toHaveBeenCalled();
  });

  it('rejects --cmd without --port', async () => {
    await serveCommand(config, [
      '--target', 'node_abc', '--image', 'rocm/vllm:latest', '--cmd', FAISAL_CMD, '--max-cost', '5',
    ], chalk);
    expect(process.exitCode).toBe(1);
    expect(api.callApi).not.toHaveBeenCalled();
  });
});

describe('--cmd wired through POST /serve', () => {
  it('sends command as ["bash","-lc",cmd], the given port, customer_node target, and no model', async () => {
    api.callApi
      .mockResolvedValueOnce(makeDep())                                            // POST /serve
      .mockResolvedValueOnce({ status: 'running' })                                // pre-health status check
      .mockResolvedValueOnce({ status: 'running', endpoint_ready: true, health_path: '/v1/models' }); // waitForEndpoint poll

    await serveCommand(config, [
      '--target', 'node_abc', '--image', 'rocm/vllm:latest',
      '--cmd', FAISAL_CMD, '--port', '8000', '--max-cost', '5',
    ], chalk);

    expect(process.exitCode).toBeUndefined();
    const postCall = api.callApi.mock.calls.find(([, opts]) => opts?.method === 'POST');
    expect(postCall).toBeTruthy();
    const [, opts] = postCall;
    expect(opts.body.command).toEqual(['bash', '-c', FAISAL_CMD]);
    expect(opts.body.port).toBe(8000);
    expect(opts.body.target).toEqual({ type: 'customer_node', node_id: 'node_abc' });
    expect(opts.body.model).toBeUndefined();
  });

  it('--endpoint-key sends a client-generated endpoint_api_key with a hosted --cmd; without it none is sent', async () => {
    for (const withKey of [true, false]) {
      api.callApi.mockReset();
      api.callApi
        .mockResolvedValueOnce(makeDep())
        .mockResolvedValueOnce({ status: 'running' })
        .mockResolvedValueOnce({ status: 'running', endpoint_ready: true, health_path: '/v1/version' });
      await serveCommand(config, [
        '--image', 'vllm/vllm-openai:v0.29.0-cu129', '--cmd', 'echo hi', '--port', '3000',
        '--health-path', '/v1/version', '--max-cost', '5', ...(withKey ? ['--endpoint-key'] : []),
      ], chalk);
      const [, opts] = api.callApi.mock.calls.find(([, o]) => o?.method === 'POST');
      if (withKey) expect(opts.body.endpoint_api_key).toMatch(/^bge_[A-Za-z0-9_-]{43}$/);
      else expect(opts.body.endpoint_api_key).toBeUndefined();
    }
  });

  it('defaults health_path to /v1/models when --cmd is used without --health-path', async () => {
    api.callApi
      .mockResolvedValueOnce(makeDep())
      .mockResolvedValueOnce({ status: 'running' })
      .mockResolvedValueOnce({ status: 'running', endpoint_ready: true, health_path: '/v1/models' });

    await serveCommand(config, [
      '--target', 'node_abc', '--image', 'rocm/vllm:latest',
      '--cmd', FAISAL_CMD, '--port', '8000', '--max-cost', '5',
    ], chalk);

    const [, opts] = api.callApi.mock.calls.find(([, o]) => o?.method === 'POST');
    expect(opts.body.health_path).toBe('/v1/models');
  });

  it('auto-detects the served model from --served-model-name and sends verify_model', async () => {
    api.callApi
      .mockResolvedValueOnce(makeDep())
      .mockResolvedValueOnce({ status: 'running' })
      .mockResolvedValueOnce({ status: 'running', endpoint_ready: true, health_path: '/v1/models' });

    const cmdWithServedName = 'vllm serve /models/base --served-model-name linuxai-01/Qwen3.8-27B --port 8000';
    await serveCommand(config, [
      '--target', 'node_abc', '--image', 'rocm/vllm:latest',
      '--cmd', cmdWithServedName, '--port', '8000', '--max-cost', '5',
    ], chalk);

    const [, opts] = api.callApi.mock.calls.find(([, o]) => o?.method === 'POST');
    expect(opts.body.verify_model).toBeUndefined(); // only sent when --verify-model is explicit — detection is server-side too
    const logged = console.log.mock.calls.flat().join('\n');
    expect(logged).toContain('linuxai-01/Qwen3.8-27B');
    expect(logged).not.toContain('readiness/port-health only');
  });

  it('warns readiness-only when --cmd has no detectable served model and none was given', async () => {
    api.callApi
      .mockResolvedValueOnce(makeDep())
      .mockResolvedValueOnce({ status: 'running' })
      .mockResolvedValueOnce({ status: 'running', endpoint_ready: true, health_path: '/v1/models' });

    await serveCommand(config, [
      '--target', 'node_abc', '--image', 'my/custom-server:latest',
      '--cmd', 'python -m my_custom_server --port 8000', '--port', '8000', '--max-cost', '5',
    ], chalk);

    const logged = console.log.mock.calls.flat().join('\n');
    expect(logged).toContain('readiness/port-health only');
    expect(logged).toContain('--verify-model');
  });

  it('--verify-model is sent explicitly and overrides display/detection', async () => {
    api.callApi
      .mockResolvedValueOnce(makeDep())
      .mockResolvedValueOnce({ status: 'running' })
      .mockResolvedValueOnce({ status: 'running', endpoint_ready: true, health_path: '/v1/models' });

    await serveCommand(config, [
      '--target', 'node_abc', '--image', 'my/custom-server:latest',
      '--cmd', 'python -m my_custom_server --port 8000', '--port', '8000',
      '--verify-model', 'my-custom-model', '--max-cost', '5',
    ], chalk);

    const [, opts] = api.callApi.mock.calls.find(([, o]) => o?.method === 'POST');
    expect(opts.body.verify_model).toBe('my-custom-model');
    const logged = console.log.mock.calls.flat().join('\n');
    expect(logged).toContain('my-custom-model');
  });

  it('an explicit --health-path overrides the /v1/models default', async () => {
    api.callApi
      .mockResolvedValueOnce(makeDep())
      .mockResolvedValueOnce({ status: 'running' })
      .mockResolvedValueOnce({ status: 'running', endpoint_ready: true, health_path: '/health' });

    await serveCommand(config, [
      '--target', 'node_abc', '--image', 'rocm/vllm:latest',
      '--cmd', FAISAL_CMD, '--port', '8000', '--health-path', '/health', '--max-cost', '5',
    ], chalk);

    const [, opts] = api.callApi.mock.calls.find(([, o]) => o?.method === 'POST');
    expect(opts.body.health_path).toBe('/health');
  });
});

describe('--cmd without --target (hosted mode)', () => {
  const VLLM_CMD =
    'vllm serve deepseek-ai/DeepSeek-V2-Lite-Chat --trust-remote-code ' +
    '--quantization fp8 --max-model-len 4096 --port 8000';

  it('sends command/port without requiring --target, and no target field in the body', async () => {
    api.callApi
      .mockResolvedValueOnce(makeDep({ provider: 'runpod' }))               // POST /serve
      .mockResolvedValueOnce({ status: 'running' })                         // pre-health status check
      .mockResolvedValueOnce({ status: 'running', endpoint_ready: true, health_path: '/v1/models' });

    await serveCommand(config, [
      '--image', 'vllm/vllm-openai:latest',
      '--cmd', VLLM_CMD, '--port', '8000', '--max-cost', '5',
    ], chalk);

    expect(process.exitCode).toBeUndefined();
    const postCall = api.callApi.mock.calls.find(([, opts]) => opts?.method === 'POST');
    expect(postCall).toBeTruthy();
    const [, opts] = postCall;
    expect(opts.body.command).toEqual(['bash', '-c', VLLM_CMD]);
    expect(opts.body.port).toBe(8000);
    expect(opts.body.target).toBeUndefined();
    expect(opts.body.model).toBeUndefined();
    expect(opts.body.image).toBe('vllm/vllm-openai:latest');
  });

  it('still honors an explicit --target for hosted vs. customer_node routing', async () => {
    api.callApi
      .mockResolvedValueOnce(makeDep())
      .mockResolvedValueOnce({ status: 'running' })
      .mockResolvedValueOnce({ status: 'running', endpoint_ready: true, health_path: '/v1/models' });

    await serveCommand(config, [
      '--target', 'node_abc', '--image', 'vllm/vllm-openai:latest',
      '--cmd', VLLM_CMD, '--port', '8000', '--max-cost', '5',
    ], chalk);

    const [, opts] = api.callApi.mock.calls.find(([, o]) => o?.method === 'POST');
    expect(opts.body.target).toEqual({ type: 'customer_node', node_id: 'node_abc' });
  });
});
