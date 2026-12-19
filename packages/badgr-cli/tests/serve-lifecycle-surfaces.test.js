/**
 * Serve lifecycle surfaces in the CLI: status shows the verified state and the three model identities, restart keeps
 * the locally saved endpoint key, and `badgr key` retrieves/rotates through the backend when nothing is saved locally.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../src/api.js', () => ({
  listDeployments: vi.fn(),
  restartDeployment: vi.fn(),
  getEndpointKey: vi.fn(),
  rotateEndpointKey: vi.fn(),
}));
vi.mock('../src/store.js', () => ({
  listDeployments: vi.fn(() => []),
  findDeployment: vi.fn(() => null),
  removeDeployment: vi.fn(),
  addDeployment: vi.fn(),
  addReceipt: vi.fn(),
  generateReceiptId: vi.fn(() => 'rcpt-1'),
}));
vi.mock('../src/onboarding.js', () => ({
  ensureBadgrReady: vi.fn(async (c) => c),
  withReauthRetry: vi.fn(async (c, _chalk, fn) => ({ config: c, result: await fn(c) })),
}));
vi.mock('../src/config.js', () => ({ requireApiKey: vi.fn() }));

import * as api from '../src/api.js';
import * as store from '../src/store.js';
import { statusCommand } from '../src/commands/status.js';
import { restartCommand } from '../src/commands/restart.js';
import { keyCommand } from '../src/commands/key.js';

const chalk = new Proxy({}, { get: () => (s) => s });
const config = { apiKey: 'sk-test', baseUrl: 'https://api.test/v1' };
let out;

beforeEach(() => {
  vi.clearAllMocks();
  store.findDeployment.mockReset();
  store.findDeployment.mockReturnValue(null);
  process.exitCode = undefined;
  out = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => out.push(a.join(' ')));
  vi.spyOn(console, 'error').mockImplementation((...a) => out.push(a.join(' ')));
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
});
afterEach(() => { vi.restoreAllMocks(); process.exitCode = undefined; });

const endpoint = (serve, extra = {}) => ({
  deployment_id: 'dep-1', name: 'dep-1', workload_type: 'endpoint', gpu_type: 'H100', gpu_count: 1, status: 'running',
  cost_per_hour: 2, endpoint_url: 'http://x:3000', model: 'qwen', serve, ...extra,
});

describe('badgr status', () => {
  it('says verified only for a verified service and ready for one that has not been verified', async () => {
    api.listDeployments.mockResolvedValueOnce({ deployments: [
      endpoint({ state: 'verified', model_identity: {} }),
      endpoint({ state: 'ready', model_identity: {} }, { deployment_id: 'dep-2' }),
    ] });
    await statusCommand(config, [], chalk);
    const text = out.join('\n');
    expect(text).toContain('● verified');
    expect(text).toContain('● ready, not yet verified');
  });

  it('shows source model, served alias and the model that answered verification separately', async () => {
    api.listDeployments.mockResolvedValueOnce({ deployments: [endpoint({
      state: 'verified',
      model_identity: { source_model: 'org/Base', served_model: 'alias', verification_model: 'chat-alias', answered_model: 'alias' },
    })] });
    await statusCommand(config, [], chalk);
    const text = out.join('\n');
    expect(text).toContain('Source model:  org/Base');
    expect(text).toContain('Served as:     alias');
    expect(text).toContain('Verified with: chat-alias (answered as alias)');
  });

  it('never labels a raw-command service with a source model it does not have', async () => {
    api.listDeployments.mockResolvedValueOnce({ deployments: [endpoint({
      state: 'ready', model_identity: { source_model: null, served_model: null, verification_model: null, answered_model: null },
    }, { model: null })] });
    await statusCommand(config, [], chalk);
    expect(out.join('\n')).not.toMatch(/Source model|Llama|Model:/);
  });
});

describe('badgr restart', () => {
  it('keeps the endpoint key saved on this machine for the new deployment', async () => {
    store.findDeployment.mockReturnValue({ id: 'dep-1', endpointKey: 'bge_saved' });
    api.restartDeployment.mockResolvedValue({ deployment_id: 'dep-2', workload_type: 'endpoint', status: 'running', gpu_type: 'H100', gpu_count: 1 });
    await restartCommand(config, ['dep-1'], chalk);
    expect(store.addDeployment).toHaveBeenCalledWith(expect.objectContaining({ id: 'dep-2', endpointKey: 'bge_saved' }));
  });
});

describe('badgr key', () => {
  it('prefers the key saved locally and does not call the backend', async () => {
    store.findDeployment.mockReturnValue({ id: 'dep-1', endpointKey: 'bge_saved' });
    await keyCommand(config, ['dep-1'], chalk);
    expect(out).toEqual(['bge_saved']);
    expect(api.getEndpointKey).not.toHaveBeenCalled();
  });

  it('retrieves the key from the backend when none is saved locally (detached launch, another machine)', async () => {
    api.getEndpointKey.mockResolvedValue({ endpoint_api_key: 'bge_remote' });
    await keyCommand(config, ['dep-9'], chalk);
    expect(api.getEndpointKey).toHaveBeenCalledWith(config, 'dep-9');
    expect(out).toEqual(['bge_remote']);
  });

  it('points at --rotate when the backend has no retrievable key', async () => {
    api.getEndpointKey.mockRejectedValue(new Error('404'));
    await keyCommand(config, ['dep-9'], chalk);
    expect(process.exitCode).toBe(1);
    expect(out.join('\n')).toContain('badgr key dep-9 --rotate');
  });

  it('rotation replaces the local record with the new deployment and key', async () => {
    store.findDeployment.mockReturnValue({ id: 'dep-1', endpointKey: 'bge_old' });
    api.rotateEndpointKey.mockResolvedValue({ deployment_id: 'dep-3', workload_type: 'endpoint', status: 'running', endpoint_api_key: 'bge_new' });
    await keyCommand(config, ['dep-1', '--rotate'], chalk);
    expect(store.removeDeployment).toHaveBeenCalledWith('dep-1');
    expect(store.addDeployment).toHaveBeenCalledWith(expect.objectContaining({ id: 'dep-3', endpointKey: 'bge_new' }));
    expect(out).toContain('bge_new');
  });
});
