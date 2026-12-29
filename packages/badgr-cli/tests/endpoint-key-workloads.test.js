/**
 * --endpoint-key on ComfyUI workflow runs and Whisper serving: the key is sent, used by the CLI's own probes,
 * and a server that does not apply it gets the deployment stopped instead of left open.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { comfyuiCommand } from '../src/commands/comfyui.js';
import { serveCommand } from '../src/commands/serve.js';

vi.mock('../src/api.js', () => ({
  callApi:             vi.fn(),
  listDeployments:     vi.fn().mockResolvedValue({ deployments: [] }),
  listNodes:           vi.fn(),
  terminateDeployment: vi.fn().mockResolvedValue({}),
  getCapacityPreview:  vi.fn(),
  isClientTimeout:     vi.fn(() => false),
  recoverTimedOutLaunch: vi.fn(),
}));
vi.mock('../src/onboarding.js', () => ({ ensureBadgrReady: vi.fn(async config => config) }));
vi.mock('../src/config.js', async (original) => ({ ...(await original()), requireApiKey: vi.fn() }));
vi.mock('../src/store.js', () => ({
  addDeployment: vi.fn(), addReceipt: vi.fn(), updateReceipt: vi.fn(),
  generateReceiptId: vi.fn(() => 'rcpt-key-001'), loadConfig: vi.fn(() => ({})),
}));
vi.mock('fs', async (original) => ({
  ...(await original()),
  existsSync:   vi.fn(() => true),
  readFileSync: vi.fn(() => JSON.stringify({ 1: { class_type: 'SaveImage' } })),
}));

import * as api from '../src/api.js';

const config = { apiKey: 'sk-test', baseUrl: 'https://api.test/v1' };
const chalk = new Proxy({}, { get: () => (s => s) });
const dep = { deployment_id: 'dep-key-001', status: 'running', gpu_type: 'A100', gpu_count: 1,
  cost_per_hour: 1, receipt_id: 'rcpt-key-001', endpoint_url: 'https://badgr.test/s/dep-key-001' };
const RUNS = {
  'comfyui run': (extra) => comfyuiCommand(config, ['workflow.json', '--max-cost', '5', '--no-wait', ...extra], chalk),
  'serve --task transcribe': (extra) => serveCommand(config,
    ['openai/whisper-large-v3', '--task', 'transcribe', '--max-cost', '2', '--no-wait', ...extra], chalk),
};
const posted = () => api.callApi.mock.calls.find(([, o]) => o?.method === 'POST')[1].body;

beforeEach(() => {
  process.exitCode = undefined;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.clearAllMocks();
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, headers: { get: () => null }, json: async () => ({}) })));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  process.exitCode = undefined;
});

describe.each(Object.entries(RUNS))('%s --endpoint-key', (_name, run) => {
  it('sends a generated key and prints it', async () => {
    api.callApi.mockImplementation(async (_p, o) => (o?.method === 'POST' ? { ...dep, endpoint_api_key: o.body.endpoint_api_key } : dep));
    await run(['--endpoint-key']);
    expect(posted().endpoint_api_key).toMatch(/^bge_/);
    expect(console.log.mock.calls.flat().join('\n')).toContain(posted().endpoint_api_key);
    expect(api.terminateDeployment).not.toHaveBeenCalled();
  });

  it('stops the deployment when the server does not apply the key', async () => {
    api.callApi.mockImplementation(async () => dep);
    await run(['--endpoint-key']);
    expect(api.terminateDeployment).toHaveBeenCalledWith(config, 'dep-key-001');
    expect(process.exitCode).toBe(1);
  });

  it('does not stop anything without the flag', async () => {
    api.callApi.mockImplementation(async () => dep);
    await run([]);
    expect(api.terminateDeployment).not.toHaveBeenCalled();
  });
});

// Hosted ComfyUI and Ollama start behind an authenticating proxy and are refused without a key, so it is sent by default.
const IMAGE = 'yanwk/comfyui-boot:cu126-megapak';
describe.each(Object.entries({
  'comfyui run': (extra) => RUNS['comfyui run'](extra),
  'serve --runtime ollama': (extra) => serveCommand(config,
    ['qwen2.5:0.5b', '--runtime', 'ollama', '--max-cost', '2', '--no-wait', ...extra], chalk),
  'serve --image comfyui': (extra) => serveCommand(config, ['--image', IMAGE, '--max-cost', '2', '--no-wait', ...extra], chalk),
}))('%s by default', (_name, run) => {
  it('sends and prints a key', async () => {
    api.callApi.mockImplementation(async (_p, o) => (o?.method === 'POST' ? { ...dep, endpoint_api_key: o.body.endpoint_api_key } : dep));
    await run([]);
    expect(posted().endpoint_api_key).toMatch(/^bge_/);
    expect(console.log.mock.calls.flat().join('\n')).toContain(posted().endpoint_api_key);
  });
});

it('a ComfyUI run on your own node is not keyed', async () => {
  api.listNodes.mockResolvedValue([{ node_id: 'node-1', status: 'online' }]);
  api.callApi.mockImplementation(async () => dep);
  await RUNS['comfyui run'](['--target', 'node-1']);
  expect(posted().endpoint_api_key).toBeUndefined();
});

it('serve --image comfyui prints the key once the endpoint is ready', async () => {
  api.callApi.mockImplementation(async (_p, o) => (o?.method === 'POST' ? { ...dep, endpoint_api_key: o.body.endpoint_api_key } : { ...dep, endpoint_ready: true }));
  await serveCommand(config, ['--image', IMAGE, '--max-cost', '2'], chalk);
  const out = console.log.mock.calls.flat().join('\n');
  expect(out).toContain(posted().endpoint_api_key);
  expect(out).toContain('?token=<key>');
});
