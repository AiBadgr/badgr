/**
 * badgr comfyui run -- a launch the backend accepted but the CLI stopped waiting for.
 *
 * The CLI wait window can expire while the deployment is still starting (cold model download). That is not a
 * failed launch: the CLI adopts the deployment, waits (bounded) for its endpoint URL, and if it is still starting
 * reports "Launch accepted" and exits 0. Only a deployment that really failed exits 1. (Live: an SDXL run that
 * verified 9 minutes later used to exit 1 with "No endpoint URL returned".)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { comfyuiCommand } from '../src/commands/comfyui.js';

vi.mock('../src/api.js', () => ({
  callApi:         vi.fn(),
  listDeployments: vi.fn(),
  listNodes:       vi.fn(),
  isClientTimeout: vi.fn((e) => /aborted due to timeout|TimeoutError|timed out/i.test(`${e?.name || ''} ${e?.message || ''}`)),
  recoverTimedOutLaunch: vi.fn(),
}));
vi.mock('../src/onboarding.js', () => ({ ensureBadgrReady: vi.fn(async config => config) }));
vi.mock('../src/config.js', () => ({ requireApiKey: vi.fn() }));
vi.mock('../src/store.js', () => ({
  addDeployment: vi.fn(), addReceipt: vi.fn(), updateReceipt: vi.fn(),
  generateReceiptId: vi.fn(() => 'rcpt-adopt-001'),
}));
vi.mock('fs', () => ({
  existsSync:   vi.fn(() => true),
  readFileSync: vi.fn(() => JSON.stringify({ 1: { class_type: 'KSampler' }, 2: { class_type: 'SaveImage' } })),
}));

import * as api from '../src/api.js';

const config = { apiKey: 'sk-test', baseUrl: 'https://api.test/v1' };
const chalk = new Proxy({}, { get: () => (s => s) });
const listed = (status) => ({ deployment_id: 'dep-adopt-001', status, gpu_type: 'RTX_4090', gpu_count: 1,
  cost_per_hour: 0.44, image: 'yanwk/comfyui-boot:cu126-megapak', created_at: Date.now() / 1000 });

let out;
beforeEach(() => {
  vi.useFakeTimers();
  process.exitCode = undefined;
  out = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a) => { out.push(a.join(' ')); });
  vi.clearAllMocks();
  api.callApi.mockRejectedValueOnce(new Error('The operation was aborted due to timeout'));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

async function run() {
  const p = comfyuiCommand(config, ['workflow.json', '--max-cost', '5'], chalk);
  await vi.advanceTimersByTimeAsync(11 * 60 * 1000);
  await p;
}

describe('comfyui run after the CLI wait window expires', () => {
  it('still starting: reports the launch as accepted and does not exit 1', async () => {
    api.recoverTimedOutLaunch.mockResolvedValue(listed('starting'));
    api.callApi.mockResolvedValue(listed('starting'));   // detail poll: still no endpoint URL
    await run();
    expect(process.exitCode).toBeUndefined();
    const text = out.join('\n');
    expect(text).toContain('Launch accepted. Deployment: dep-adopt-001');
    expect(text).toContain('badgr down dep-adopt-001');
    expect(text).not.toContain('No endpoint URL');
  });

  it('failed while we waited: exits 1 and names the deployment status', async () => {
    api.recoverTimedOutLaunch.mockResolvedValue(listed('starting'));
    api.callApi.mockResolvedValue(listed('failed'));
    await run();
    expect(process.exitCode).toBe(1);
    expect(out.join('\n')).toContain('dep-adopt-001 failed');
  });
});
