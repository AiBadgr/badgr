/**
 * `badgr serve openjev/openjev` — the verified vLLM + helper/shim.py decision API as one hosted serve, with no
 * user-written script. Mocked: the API and the local store (no GPU is provisioned).
 *
 * Covers: the profile fills image/command/port/health/verify/key/GPU/disk/startup/cost; caller flags still win;
 * `openjev/openjev-GGUF` and an ordinary model keep their existing paths; --target is refused; `badgr key`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { serveCommand } from '../src/commands/serve.js';
import { keyCommand } from '../src/commands/key.js';
import { OPENJEV_SCRIPT, isOpenJevDecisionRepo } from '../src/openjevProfile.js';

vi.mock('readline', () => ({
  createInterface: vi.fn(() => ({ question: (_p, cb) => cb(''), close: vi.fn() })),
}));

vi.mock('../src/api.js', () => ({
  callApi:             vi.fn(),
  terminateDeployment: vi.fn().mockResolvedValue({}),
  listDeployments:     vi.fn().mockResolvedValue({ deployments: [], count: 0 }),
  getCapacityPreview:  vi.fn().mockResolvedValue({ matches: [], alternatives: [] }),
  isClientTimeout:     (err) => /aborted due to timeout|TimeoutError|timed out/i.test(`${err?.name || ''} ${err?.message || ''}`),
  recoverTimedOutLaunch: vi.fn(),
}));

vi.mock('../src/store.js', () => ({
  addDeployment:        vi.fn(),
  addReceipt:           vi.fn(),
  updateReceipt:        vi.fn(),
  generateReceiptId:    vi.fn(() => 'rcpt-oj-001'),
  generateDeploymentId: vi.fn(() => 'dep-oj-001'),
  listDeployments:      vi.fn(() => []),
  listReceipts:         vi.fn(() => []),
  findDeployment:       vi.fn(() => null),
  updateDeployment:     vi.fn(),
  removeDeployment:     vi.fn(),
}));

import * as api from '../src/api.js';
import * as store from '../src/store.js';

const config = { apiKey: 'sk-test', baseUrl: 'https://api.test/v1' };
const chalk = { bold: s => s, dim: s => s, red: s => s, yellow: s => s, green: s => s, cyan: s => s };

function makeDep(overrides = {}) {
  return {
    deployment_id: 'dep-oj-001', status: 'running', gpu_type: 'H100', gpu_count: 1, cost_per_hour: 3.5,
    provider: 'runpod', receipt_id: 'rcpt-oj-001', endpoint_url: 'https://abc-3000.example', ...overrides,
  };
}

function primeApi() {
  api.callApi.mockReset();
  api.callApi
    .mockResolvedValueOnce(makeDep())
    .mockResolvedValueOnce({ status: 'running' })
    .mockResolvedValueOnce({ status: 'running', endpoint_ready: true, health_path: '/v1/version' });
}

const postBody = () => api.callApi.mock.calls.find(([, o]) => o?.method === 'POST')[1].body;

let logSpy;
beforeEach(() => {
  process.exitCode = undefined;
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); process.exitCode = undefined; });

describe('badgr serve openjev/openjev', () => {
  it('sends the verified deployment with no user-written script or flags', async () => {
    primeApi();
    await serveCommand(config, ['openjev/openjev'], chalk);
    const body = postBody();
    expect(body.image).toBe('vllm/vllm-openai:v0.29.0-cu129');
    expect(body.command).toEqual(['bash', '-c', OPENJEV_SCRIPT]);
    expect(body.port).toBe(3000);
    expect(body.health_path).toBe('/v1/version');
    expect(body.verify_model).toBe('qwen');
    expect(body.gpu).toBe('H100');
    expect(body.min_disk_gb).toBe(150);
    expect(body.startup_timeout_minutes).toBe(45);
    expect(body.max_cost_usd).toBe(3);
    expect(body.model).toBeUndefined();
    expect(body.endpoint_api_key).toMatch(/^bge_[A-Za-z0-9_-]{43}$/);
  });

  it('runs the model-card flags and calibration, keeps vLLM on loopback and exposes only the keyed shim', () => {
    expect(OPENJEV_SCRIPT).toContain('vllm serve ./openjev --host 127.0.0.1');
    for (const flag of ['--quantization fp8', '--max-logprobs 64', '--gdn-prefill-backend triton', '--max-model-len 16384']) {
      expect(OPENJEV_SCRIPT).toContain(flag);
    }
    for (const c of ['READOUT_T=0.85', 'READOUT_NOUL_T=1.829074', 'READOUT_NOUL_BIAS=0', 'READOUT_TARGETED=1', 'READOUT_INSTR_STYLE=pyrepr']) {
      expect(OPENJEV_SCRIPT).toContain(c);
    }
    expect(OPENJEV_SCRIPT).toContain('SHIM_TOKEN="${BADGR_ENDPOINT_API_KEY:?no key}"');
    expect(OPENJEV_SCRIPT).toContain('--host 0.0.0.0 --port 3000');
    expect(OPENJEV_SCRIPT).toContain('sha256sum -c');
  });

  it('lets the caller override GPU, cost and startup window', async () => {
    primeApi();
    await serveCommand(config, ['openjev/openjev', '--gpu', 'H200', '--max-cost', '7', '--startup-timeout', '30'], chalk);
    const body = postBody();
    expect(body.gpu).toBe('H200');
    expect(body.max_cost_usd).toBe(7);
    expect(body.startup_timeout_minutes).toBe(30);
  });

  it('prints the key and a /v1/systemone request once ready, and stores the key locally', async () => {
    primeApi();
    await serveCommand(config, ['openjev/openjev'], chalk);
    const out = logSpy.mock.calls.map(c => c.join(' ')).join('\n');
    expect(out).toMatch(/API key:\s+bge_/);
    expect(out).toContain('/v1/systemone');
    expect(out).toContain('badgr key dep-oj-001');
    expect(out).toContain('CC BY-NC 4.0');
    const saved = store.addDeployment.mock.calls.at(-1)[0];
    expect(saved.endpointKey).toBe(postBody().endpoint_api_key);
  });

  it('shows the Badgr service URL, never the provider endpoint, in Endpoint and the example request', async () => {
    api.callApi.mockReset();
    api.callApi
      .mockResolvedValueOnce(makeDep({ endpoint_url: 'https://abc-3000.proxy.runpod.net', service_url: 'https://aibadgr.com/s/dep-oj-001' }))
      .mockResolvedValueOnce({ status: 'running' })
      .mockResolvedValueOnce({ status: 'running', endpoint_ready: true, health_path: '/v1/version' });
    await serveCommand(config, ['openjev/openjev'], chalk);
    const out = logSpy.mock.calls.map(c => c.join(' ')).join('\n');
    expect(out).toMatch(/Endpoint:\s+https:\/\/aibadgr\.com\/s\/dep-oj-001\n/);
    expect(out).toContain('curl -s https://aibadgr.com/s/dep-oj-001/v1/systemone');
    expect(out).not.toContain('runpod');
  });

  it('refuses --target, which would run the profile on a node that cannot honour it', async () => {
    primeApi();
    await serveCommand(config, ['openjev/openjev', '--target', 'node_abc'], chalk);
    expect(process.exitCode).toBe(1);
    expect(api.callApi.mock.calls.find(([, o]) => o?.method === 'POST')).toBeUndefined();
  });
});

describe('a launch call that outlasts the CLI wait window', () => {
  it('adopts the launch and keeps waiting for ready instead of detaching', async () => {
    api.callApi.mockReset();
    api.callApi
      .mockRejectedValueOnce(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }))
      .mockResolvedValueOnce({ status: 'running' })
      .mockResolvedValueOnce({ status: 'running', endpoint_ready: true, health_path: '/v1/version' });
    api.recoverTimedOutLaunch.mockResolvedValueOnce(makeDep({ status: 'starting' }));
    await serveCommand(config, ['openjev/openjev'], chalk);
    const out = logSpy.mock.calls.map(c => c.join(' ')).join('\n');
    expect(out).toContain('Endpoint ready');
    expect(out).toMatch(/API key:\s+bge_/);
    expect(out).not.toContain('Detached.');
  });
});

describe('launch text is truthful', () => {
  const dryRun = async (argv) => {
    logSpy.mockClear();
    await serveCommand(config, [...argv, '--dry-run'], chalk);
    return logSpy.mock.calls.map(c => c.join(' ')).join('\n');
  };

  it('OpenJev is described as the decision API on a rented GPU, verified with a keyed chat request', async () => {
    const out = await dryRun(['openjev/openjev']);
    expect(out).toContain('OpenJev decision API');
    expect(out).toContain('chat request, sent with the endpoint key');
    expect(out).not.toContain('BYO node');
    expect(out).not.toContain('on your own node');
  });

  it('a hosted raw command is not described as running on your own node', async () => {
    const out = await dryRun(['--image', 'vllm/vllm-openai:v0.29.0-cu129', '--cmd', 'vllm serve m --served-model-name x', '--port', '8000', '--max-cost', '2']);
    expect(out).toContain('rented GPU');
    expect(out).not.toContain('on your own node');
  });

  it('a raw command on --target still says own node', async () => {
    store.findDeployment.mockReturnValue(null);
    const out = await dryRun(['--target', 'node_abc', '--image', 'rocm/vllm:latest', '--cmd', 'vllm serve m --served-model-name x', '--port', '8000', '--max-cost', '2']);
    expect(out).toContain('own node');
  });
});

describe('an adopted launch with no endpoint URL yet', () => {
  it('waits for the URL, then for ready, instead of exiting', async () => {
    api.callApi.mockReset();
    api.callApi
      .mockRejectedValueOnce(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }))
      .mockResolvedValueOnce(makeDep({ endpoint_url: 'https://abc-3000.example' }))   // URL poll
      .mockResolvedValueOnce({ status: 'running' })
      .mockResolvedValueOnce({ status: 'running', endpoint_ready: true, health_path: '/v1/version' });
    api.recoverTimedOutLaunch.mockResolvedValueOnce(makeDep({ status: 'starting', endpoint_url: undefined }));
    await serveCommand(config, ['openjev/openjev'], chalk);
    const out = logSpy.mock.calls.map(c => c.join(' ')).join('\n');
    expect(process.exitCode).toBeUndefined();
    expect(out).toContain('Endpoint ready');
    expect(out).toContain('/v1/systemone');
  });
});

describe('other serves are unchanged', () => {
  it('matches only the exact repo', () => {
    expect(isOpenJevDecisionRepo('openjev/openjev')).toBe(true);
    expect(isOpenJevDecisionRepo('OpenJev/OpenJev')).toBe(true);
    expect(isOpenJevDecisionRepo('openjev/openjev-GGUF')).toBe(false);
    expect(isOpenJevDecisionRepo('Qwen/Qwen3-8B')).toBe(false);
  });

  it('openjev/openjev-GGUF still takes the llama.cpp path', async () => {
    primeApi();
    await serveCommand(config, ['--runtime', 'llama.cpp', '--hf-repo', 'openjev/openjev-GGUF', '--hf-file', 'OpenJev-Q4_K_M.gguf', '--max-cost', '2'], chalk);
    const body = postBody();
    expect(body.command).toBeUndefined();
    expect(body.verify_model).toBeUndefined();
    expect(body.env.LLAMA_ARG_HF_REPO).toBe('openjev/openjev-GGUF');
  });

  it('a standard model serve gets no OpenJev profile', async () => {
    primeApi();
    await serveCommand(config, ['Qwen/Qwen3-8B', '--max-cost', '2'], chalk);
    const body = postBody();
    expect(body.model).toBe('Qwen/Qwen3-8B');
    expect(body.command).toBeUndefined();
    expect(body.port).toBeUndefined();
  });
});

describe('badgr key', () => {
  it('prints only the saved key on stdout', async () => {
    store.findDeployment.mockReturnValueOnce({ id: 'dep-oj-001', endpointKey: 'bge_saved' });
    await keyCommand(config, ['dep-oj-001'], chalk);
    expect(logSpy).toHaveBeenCalledWith('bge_saved');
  });

  it('fails clearly when no key is saved', async () => {
    store.findDeployment.mockReturnValueOnce({ id: 'dep-x' });
    await keyCommand(config, ['dep-x'], chalk);
    expect(process.exitCode).toBe(1);
  });
});
