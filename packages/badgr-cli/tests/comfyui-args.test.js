/**
 * badgr comfyui run's --comfyui-args -- the stable Badgr-level contract for
 * extra ComfyUI launch flags (e.g. --disable-dynamic-vram), needed for a
 * real DynamicVRAM/VBAR-allocation A/B repro. See comfyui_runtime_adapter.
 * resolve_launch_env() on the backend for where this structured list gets
 * translated into whatever the resolved image's launch mechanism actually
 * needs (today: a CLI_ARGS env var) -- the CLI never knows or names that
 * variable as part of its own contract.
 *
 * Covers:
 *   - tokenizeComfyuiArgs: shell-compatible string -> structured list
 *     (single flag, multiple flags, flag+value, quoted value)
 *   - parseComfyuiArgs: omitted --comfyui-args leaves it undefined; present
 *     alongside other flags doesn't interfere with them
 *   - --comfyui-args + --env CLI_ARGS=... is rejected before any API call
 *   - unrelated --env values coexist with --comfyui-args normally
 *   - the full CLI -> POST /serve request body chain: comfyui_args reaches
 *     the request body as a plain array, under its own field name, never
 *     folded into env
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseComfyuiArgs, tokenizeComfyuiArgs, comfyuiCommand } from '../src/commands/comfyui.js';

vi.mock('../src/api.js', () => ({
  callApi:             vi.fn(),
  listDeployments:      vi.fn().mockResolvedValue({ deployments: [] }),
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
  generateReceiptId: vi.fn(() => 'rcpt-comfy-001'),
}));

vi.mock('fs', () => ({
  existsSync:   vi.fn(() => true),
  readFileSync: vi.fn(() => JSON.stringify({ 1: { class_type: 'KSampler' } })),
}));

import * as api from '../src/api.js';

const config = { apiKey: 'sk-test', baseUrl: 'https://api.test/v1' };
const chalk = new Proxy({}, { get: () => (s => s) });

describe('tokenizeComfyuiArgs', () => {
  it('parses a single flag', () => {
    expect(tokenizeComfyuiArgs('--disable-dynamic-vram')).toEqual(['--disable-dynamic-vram']);
  });

  it('parses multiple flags', () => {
    expect(tokenizeComfyuiArgs('--disable-cuda-graphs --lowvram')).toEqual(['--disable-cuda-graphs', '--lowvram']);
  });

  it('parses a flag with a value as two tokens', () => {
    expect(tokenizeComfyuiArgs('--port 8188')).toEqual(['--port', '8188']);
  });

  it('preserves a quoted value as one token, stripping the quotes', () => {
    expect(tokenizeComfyuiArgs('--preview-method "latent2rgb" --port 8188'))
      .toEqual(['--preview-method', 'latent2rgb', '--port', '8188']);
  });

  it('handles single-quoted values the same way', () => {
    expect(tokenizeComfyuiArgs("--preview-method 'latent2rgb'")).toEqual(['--preview-method', 'latent2rgb']);
  });

  it('returns an empty array for an empty/missing string', () => {
    expect(tokenizeComfyuiArgs('')).toEqual([]);
    expect(tokenizeComfyuiArgs(undefined)).toEqual([]);
  });
});

describe('parseComfyuiArgs --comfyui-args', () => {
  it('is undefined when omitted', () => {
    const { flags } = parseComfyuiArgs(['workflow.json', '--max-cost', '10']);
    expect(flags.comfyuiArgs).toBeUndefined();
  });

  it('parses into a structured list, alongside other flags unaffected', () => {
    const { workflow, flags } = parseComfyuiArgs([
      'workflow.json', '--gpu', 'RTX_4090', '--comfyui-args', '--disable-dynamic-vram',
      '--max-cost', '5',
    ]);
    expect(workflow).toBe('workflow.json');
    expect(flags.gpu).toBe('RTX_4090');
    expect(flags.comfyuiArgs).toEqual(['--disable-dynamic-vram']);
    expect(flags.maxCost).toBe(5);
  });

  it('unrelated --env values parse normally alongside --comfyui-args', () => {
    const { flags } = parseComfyuiArgs([
      'workflow.json', '--env', 'FOO=bar', '--comfyui-args', '--disable-dynamic-vram',
    ]);
    expect(flags.env).toEqual(['FOO=bar']);
    expect(flags.comfyuiArgs).toEqual(['--disable-dynamic-vram']);
  });
});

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

function makeDep(overrides = {}) {
  return {
    deployment_id: 'dep-comfy-001', status: 'running', gpu_type: 'RTX_4090', gpu_count: 1,
    cost_per_hour: 0.5, provider: 'runpod', receipt_id: 'rcpt-comfy-001',
    endpoint_url: 'http://127.0.0.1:8188', ...overrides,
  };
}

describe('--comfyui-args + --env CLI_ARGS conflict', () => {
  it('rejects before any API call', async () => {
    await comfyuiCommand(config, [
      'workflow.json', '--max-cost', '5',
      '--comfyui-args', '--disable-dynamic-vram',
      '--env', 'CLI_ARGS=--lowvram',
    ], chalk);

    expect(process.exitCode).toBe(1);
    expect(api.callApi).not.toHaveBeenCalled();
  });

  it('does not reject when --env carries an unrelated key', async () => {
    api.callApi.mockResolvedValueOnce(makeDep());

    await comfyuiCommand(config, [
      'workflow.json', '--max-cost', '5',
      '--comfyui-args', '--disable-dynamic-vram',
      '--env', 'FOO=bar',
      '--no-wait',
    ], chalk);

    expect(process.exitCode).toBeUndefined();
    expect(api.callApi).toHaveBeenCalled();
  });
});

describe('--comfyui-args wired through POST /serve', () => {
  it('reaches the request body as a plain array under comfyui_args, not folded into env', async () => {
    api.callApi.mockResolvedValueOnce(makeDep());

    await comfyuiCommand(config, [
      'workflow.json', '--max-cost', '5',
      '--comfyui-args', '--disable-dynamic-vram',
      '--no-wait',
    ], chalk);

    const postCall = api.callApi.mock.calls.find(([, opts]) => opts?.method === 'POST');
    expect(postCall).toBeTruthy();
    const [, opts] = postCall;
    expect(opts.body.comfyui_args).toEqual(['--disable-dynamic-vram']);
    expect(opts.body.env).not.toHaveProperty('CLI_ARGS');
    expect(opts.body.env).not.toHaveProperty('COMFYUI_EXTRA_ARGS');
  });

  it('multi-flag value reaches the request body as multiple array entries', async () => {
    api.callApi.mockResolvedValueOnce(makeDep());

    await comfyuiCommand(config, [
      'workflow.json', '--max-cost', '5',
      '--comfyui-args', '--disable-cuda-graphs --lowvram',
      '--no-wait',
    ], chalk);

    const [, opts] = api.callApi.mock.calls.find(([, o]) => o?.method === 'POST');
    expect(opts.body.comfyui_args).toEqual(['--disable-cuda-graphs', '--lowvram']);
  });

  it('omitted --comfyui-args means no comfyui_args key in the request body at all', async () => {
    api.callApi.mockResolvedValueOnce(makeDep());

    await comfyuiCommand(config, ['workflow.json', '--max-cost', '5', '--no-wait'], chalk);

    const [, opts] = api.callApi.mock.calls.find(([, o]) => o?.method === 'POST');
    expect(opts.body).not.toHaveProperty('comfyui_args');
  });

  it('unrelated --env values still reach the request body normally alongside --comfyui-args', async () => {
    api.callApi.mockResolvedValueOnce(makeDep());

    await comfyuiCommand(config, [
      'workflow.json', '--max-cost', '5',
      '--env', 'FOO=bar',
      '--comfyui-args', '--disable-dynamic-vram',
      '--no-wait',
    ], chalk);

    const [, opts] = api.callApi.mock.calls.find(([, o]) => o?.method === 'POST');
    expect(opts.body.env.FOO).toBe('bar');
    expect(opts.body.comfyui_args).toEqual(['--disable-dynamic-vram']);
  });
});
