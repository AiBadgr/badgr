/**
 * badgr comfyui run -- request-body contract for image/video workloads.
 *
 *   - the image is digest-pinned (never a floating tag)
 *   - --models sends the manifest as structured `comfy_models`; no generated
 *     shell `command`/`port` override (the backend owns the cache-aware
 *     bootstrap)
 *   - --min-vram threads `min_vram`, and --gpu stays an exact pin
 *   - without these flags none of those fields appear (unchanged request)
 *
 * Same mocking convention as comfyui-target-body.test.js.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { comfyuiCommand } from '../src/commands/comfyui.js';
import { TEMPLATES } from '../src/catalog.js';

const MANIFEST = {
  'checkpoints/model-a.safetensors': 'https://example.com/model-a.safetensors',
};

vi.mock('../src/api.js', () => ({
  callApi:         vi.fn(),
  listDeployments: vi.fn().mockResolvedValue({ deployments: [] }),
  listNodes:       vi.fn(),
}));
vi.mock('../src/onboarding.js', () => ({ ensureBadgrReady: vi.fn(async config => config) }));
vi.mock('../src/config.js', () => ({ requireApiKey: vi.fn() }));
vi.mock('../src/store.js', () => ({
  addDeployment: vi.fn(), addReceipt: vi.fn(), updateReceipt: vi.fn(),
  generateReceiptId: vi.fn(() => 'rcpt-comfy-body-001'),
}));
vi.mock('fs', () => ({
  existsSync:   vi.fn((p) => !String(p).includes('missing')),
  readFileSync: vi.fn((p) => {
    const f = String(p);
    if (f.endsWith('.png') || f.endsWith('.mp4')) return Buffer.from(f.includes('huge') ? 'x'.repeat(11 * 1024 * 1024) : `bytes-of-${f}`);
    if (f.includes('models')) return JSON.stringify({ 'checkpoints/model-a.safetensors': 'https://example.com/model-a.safetensors' });
    return JSON.stringify({ 1: { class_type: 'KSampler' }, 2: { class_type: 'SaveImage' } });
  }),
}));

import * as api from '../src/api.js';

const config = { apiKey: 'sk-test', baseUrl: 'https://api.test/v1' };
const chalk = new Proxy({}, { get: () => (s => s) });
const dep = { deployment_id: 'dep-comfy-body-001', status: 'running', gpu_type: 'A100', gpu_count: 1,
  cost_per_hour: 1, provider: 'p', receipt_id: 'rcpt-comfy-body-001', endpoint_url: 'http://127.0.0.1:8188' };

beforeEach(() => {
  process.exitCode = undefined;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.clearAllMocks();
  vi.stubGlobal('fetch', vi.fn(async () => ({ headers: { get: () => null } })));
  api.callApi.mockResolvedValueOnce(dep);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  process.exitCode = undefined;
});

function postedBody() {
  const [, opts] = api.callApi.mock.calls.find(([, o]) => o?.method === 'POST');
  return opts.body;
}

describe('comfyui run request body', () => {
  it('uses a digest-pinned image, never a floating tag', async () => {
    await comfyuiCommand(config, ['workflow.json', '--max-cost', '5', '--no-wait'], chalk);
    expect(postedBody().image).toMatch(/@sha256:[0-9a-f]{64}$/);
  });

  it('sends --models as structured comfy_models with no generated command or port', async () => {
    await comfyuiCommand(config, ['workflow.json', '--models', 'models.json', '--max-cost', '5', '--no-wait'], chalk);
    const body = postedBody();
    expect(body.comfy_models).toEqual(MANIFEST);
    expect(body).not.toHaveProperty('command');
    expect(body).not.toHaveProperty('port');
  });

  it('threads --min-vram and keeps --gpu auto by default', async () => {
    await comfyuiCommand(config, ['video.json', '--min-vram', '48', '--max-cost', '5', '--no-wait'], chalk);
    const body = postedBody();
    expect(body.min_vram).toBe(48);
    expect(body.gpu).toBe('AUTO');
  });

  it('keeps an explicit --gpu pin exact alongside --min-vram', async () => {
    await comfyuiCommand(config, ['video.json', '--gpu', 'A100', '--min-vram', '40', '--max-cost', '5', '--no-wait'], chalk);
    const body = postedBody();
    expect(body.gpu).toBe('A100');
    expect(body.min_vram).toBe(40);
  });

  it('omits comfy_models and min_vram when the flags are not given (unchanged request)', async () => {
    await comfyuiCommand(config, ['workflow.json', '--max-cost', '5', '--no-wait'], chalk);
    const body = postedBody();
    expect(body).not.toHaveProperty('comfy_models');
    expect(body).not.toHaveProperty('min_vram');
  });
});

describe('comfyui run input files', () => {
  it('sends --input-file contents base64-encoded under the file name', async () => {
    await comfyuiCommand(config, ['wf.json', '--input-file', '/tmp/in/source.png', '--max-cost', '5', '--no-wait'], chalk);
    expect(postedBody().input_files).toEqual({
      'source.png': Buffer.from('bytes-of-/tmp/in/source.png').toString('base64'),
    });
  });

  it('accepts --input-image as an alias and several files (image and video)', async () => {
    await comfyuiCommand(config, ['wf.json', '--input-image', 'a.png', '--input-file', 'b.mp4', '--max-cost', '5', '--no-wait'], chalk);
    expect(Object.keys(postedBody().input_files)).toEqual(['a.png', 'b.mp4']);
  });

  it('omits input_files when none are given', async () => {
    await comfyuiCommand(config, ['wf.json', '--max-cost', '5', '--no-wait'], chalk);
    expect(postedBody()).not.toHaveProperty('input_files');
  });

  it.each([
    ['a missing file', ['--input-file', 'missing.png']],
    ['an oversized file', ['--input-file', 'huge.png']],
    ['two files with the same name', ['--input-file', '/a/x.png', '--input-file', '/b/x.png']],
  ])('fails before any API call for %s', async (_label, extra) => {
    api.callApi.mockReset();
    await comfyuiCommand(config, ['wf.json', ...extra, '--max-cost', '5', '--no-wait'], chalk);
    expect(process.exitCode).toBe(1);
    expect(api.callApi).not.toHaveBeenCalled();
  });
});

describe('comfyui template image', () => {
  it('is digest-pinned', () => {
    const t = TEMPLATES.find(x => x.name === 'comfyui');
    expect(t.image).toMatch(/@sha256:[0-9a-f]{64}$/);
  });
});
