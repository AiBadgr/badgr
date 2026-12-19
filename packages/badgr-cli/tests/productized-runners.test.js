/**
 * Productized runner tests
 *
 * Covers:
 *   - Blessed vLLM aliases expand to full model ID + correct GPU
 *   - serveCommand sends full model ID to API when alias is given
 *   - BLESSED_VLLM_MODELS has required fields
 *   - BLESSED_COMFY_WORKFLOWS has required fields
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { parseServeArgs, serveCommand } from '../src/commands/serve.js';
import { BLESSED_VLLM_MODELS, BLESSED_COMFY_WORKFLOWS } from '../src/catalog.js';

// ── Module mocks ──────────────────────────────────────────────────────────────

vi.mock('../src/api.js', () => ({
  callApi:             vi.fn(),
  terminateDeployment: vi.fn().mockResolvedValue({}),
  listDeployments:     vi.fn().mockResolvedValue({ deployments: [], count: 0 }),
}));

vi.mock('../src/store.js', () => ({
  addDeployment:        vi.fn(),
  addReceipt:           vi.fn(),
  updateReceipt:        vi.fn(),
  generateReceiptId:    vi.fn(() => 'rcpt-prod-001'),
  generateDeploymentId: vi.fn(() => 'dep-prod-001'),
  listDeployments:      vi.fn(() => []),
  listReceipts:         vi.fn(() => []),
  findDeployment:       vi.fn(() => null),
  updateDeployment:     vi.fn(),
  removeDeployment:     vi.fn(),
}));

vi.mock('../src/fallback.js', () => ({
  normalizeTier:         vi.fn(t => t || null),
  callWithFallback:      vi.fn(),
  HIGH_RATE_THRESHOLD:   2.0,
}));

vi.mock('../src/config.js', () => ({
  requireApiKey: vi.fn(),
  webBaseUrl: vi.fn(() => 'https://aibadgr.com'),
}));

vi.mock('../src/errors.js', () => ({
  formatCliError: vi.fn((code, ctx) => `Error: ${code}`),
}));

import * as fallback from '../src/fallback.js';

// ── Helpers ───────────────────────────────────────────────────────────────────

const config = { apiKey: 'sk-test', baseUrl: 'https://api.test/v1' };

const chalk = {
  bold:   s => s,
  dim:    s => s,
  red:    s => s,
  yellow: s => s,
  green:  s => s,
  cyan:   s => s,
};

function makeServeDep(overrides = {}) {
  return {
    deployment_id: 'dep-prod-001',
    status:        'running',
    gpu_type:      'RTX_4090',
    gpu_count:     1,
    cost_per_hour: 1.20,
    provider:      'runpod',
    receipt_id:    'rcpt-prod-001',
    tier:          '1',
    endpoint_url:  'https://dep-prod-001.aibadgr.com/v1',
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  process.exitCode = undefined;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(process.stdout, 'write').mockImplementation(() => {});
});

// ── Catalog shape tests ───────────────────────────────────────────────────────

describe('BLESSED_VLLM_MODELS catalog', () => {
  it('has qwen-7b, llama-8b, qwen-coder-7b', () => {
    expect(Object.keys(BLESSED_VLLM_MODELS)).toEqual(
      expect.arrayContaining(['qwen-7b', 'llama-8b', 'qwen-coder-7b'])
    );
  });

  it('each entry has model_id, gpu_type, image, health_path', () => {
    for (const [alias, spec] of Object.entries(BLESSED_VLLM_MODELS)) {
      expect(spec.model_id, `${alias}.model_id`).toBeTruthy();
      expect(spec.gpu_type, `${alias}.gpu_type`).toBeTruthy();
      expect(spec.image,    `${alias}.image`).toBeTruthy();
      expect(spec.health_path, `${alias}.health_path`).toBeTruthy();
    }
  });

  it('qwen-7b resolves to Qwen2.5-7B-Instruct on RTX_4090', () => {
    const spec = BLESSED_VLLM_MODELS['qwen-7b'];
    expect(spec.model_id).toBe('Qwen/Qwen2.5-7B-Instruct');
    expect(spec.gpu_type).toBe('RTX_4090');
  });

  it('llama-8b resolves to Llama-3.1-8B-Instruct on RTX_4090', () => {
    const spec = BLESSED_VLLM_MODELS['llama-8b'];
    expect(spec.model_id).toBe('meta-llama/Llama-3.1-8B-Instruct');
    expect(spec.gpu_type).toBe('RTX_4090');
  });

  it('qwen-coder-7b resolves to Qwen2.5-Coder-7B-Instruct on RTX_4090', () => {
    const spec = BLESSED_VLLM_MODELS['qwen-coder-7b'];
    expect(spec.model_id).toBe('Qwen/Qwen2.5-Coder-7B-Instruct');
    expect(spec.gpu_type).toBe('RTX_4090');
  });
});

describe('BLESSED_COMFY_WORKFLOWS catalog', () => {
  it('has sdxl-basic', () => {
    expect(BLESSED_COMFY_WORKFLOWS['sdxl-basic']).toBeDefined();
  });

  it('sdxl-basic has gpu_type and output_type', () => {
    const wf = BLESSED_COMFY_WORKFLOWS['sdxl-basic'];
    expect(wf.gpu_type).toBe('RTX_4090');
    expect(wf.output_type).toBe('images');
  });

  it('has flux-basic with gpu_type and output_type', () => {
    const wf = BLESSED_COMFY_WORKFLOWS['flux-basic'];
    expect(wf).toBeDefined();
    expect(wf.gpu_type).toBe('RTX_4090');
    expect(wf.output_type).toBe('images');
  });
});

// ── parseServeArgs alias recognition ─────────────────────────────────────────

describe('parseServeArgs — alias handling', () => {
  it('passes alias through as positional model', () => {
    const { model } = parseServeArgs(['qwen-7b', '--max-cost', '10']);
    expect(model).toBe('qwen-7b');
  });

  it('alias is distinct from full model ID in parseServeArgs', () => {
    const { model: alias } = parseServeArgs(['qwen-7b']);
    const { model: full }  = parseServeArgs(['Qwen/Qwen2.5-7B-Instruct']);
    expect(alias).toBe('qwen-7b');
    expect(full).toBe('Qwen/Qwen2.5-7B-Instruct');
  });
});

// ── serveCommand alias expansion ──────────────────────────────────────────────

describe('serveCommand — alias expansion', () => {
  it('sends full model_id to API when alias qwen-7b is used', async () => {
    fallback.callWithFallback.mockResolvedValue(makeServeDep({
      model: 'Qwen/Qwen2.5-7B-Instruct',
    }));
    // Mock fetch for health check (immediate pass)
    global.fetch = vi.fn().mockResolvedValue({ ok: true });

    await serveCommand(config, ['qwen-7b', '--max-cost', '10', '--no-wait'], chalk);

    expect(fallback.callWithFallback).toHaveBeenCalled();
    const bodyFn = fallback.callWithFallback.mock.calls[0][2];
    const body = bodyFn(null);
    expect(body.model).toBe('Qwen/Qwen2.5-7B-Instruct');
    expect(body.gpu).toBe('RTX_4090');
  });

  it('sends full model_id to API when alias llama-8b is used', async () => {
    fallback.callWithFallback.mockResolvedValue(makeServeDep({
      model: 'meta-llama/Llama-3.1-8B-Instruct',
    }));
    global.fetch = vi.fn().mockResolvedValue({ ok: true });

    await serveCommand(config, ['llama-8b', '--max-cost', '10', '--no-wait'], chalk);

    const bodyFn = fallback.callWithFallback.mock.calls[0][2];
    const body = bodyFn(null);
    expect(body.model).toBe('meta-llama/Llama-3.1-8B-Instruct');
    expect(body.gpu).toBe('RTX_4090');
  });

  it('sends full model_id to API when alias qwen-coder-7b is used', async () => {
    fallback.callWithFallback.mockResolvedValue(makeServeDep({
      model: 'Qwen/Qwen2.5-Coder-7B-Instruct',
    }));
    global.fetch = vi.fn().mockResolvedValue({ ok: true });

    await serveCommand(config, ['qwen-coder-7b', '--max-cost', '5', '--no-wait'], chalk);

    const bodyFn = fallback.callWithFallback.mock.calls[0][2];
    const body = bodyFn(null);
    expect(body.model).toBe('Qwen/Qwen2.5-Coder-7B-Instruct');
    expect(body.gpu).toBe('RTX_4090');
  });

  it('passes full model ID unchanged (no alias lookup)', async () => {
    fallback.callWithFallback.mockResolvedValue(makeServeDep({
      model: 'meta-llama/Llama-3.1-70B-Instruct',
      gpu_type: 'H100',
    }));
    global.fetch = vi.fn().mockResolvedValue({ ok: true });

    await serveCommand(config, ['meta-llama/Llama-3.1-70B-Instruct', '--max-cost', '20', '--gpu', 'H100', '--no-wait'], chalk);

    const bodyFn = fallback.callWithFallback.mock.calls[0][2];
    const body = bodyFn(null);
    expect(body.model).toBe('meta-llama/Llama-3.1-70B-Instruct');
    expect(body.gpu).toBe('H100');
  });

  it('computes a default --max-cost for an alias with no flags (same as non-alias)', async () => {
    fallback.callWithFallback.mockResolvedValue(makeServeDep());
    global.fetch = vi.fn().mockResolvedValue({ ok: true });

    await serveCommand(config, ['qwen-7b', '--no-wait'], chalk);

    expect(fallback.callWithFallback).toHaveBeenCalled();
    const bodyFn = fallback.callWithFallback.mock.calls[0][2];
    const body = bodyFn(null);
    expect(body.max_cost_usd).toBeGreaterThan(0);
  });

  it('alias auto-sets RTX_4090 but --gpu flag overrides it', async () => {
    fallback.callWithFallback.mockResolvedValue(makeServeDep({ gpu_type: 'L40S' }));
    global.fetch = vi.fn().mockResolvedValue({ ok: true });

    await serveCommand(config, ['qwen-7b', '--max-cost', '10', '--gpu', 'L40S', '--no-wait'], chalk);

    const bodyFn = fallback.callWithFallback.mock.calls[0][2];
    const body = bodyFn(null);
    expect(body.gpu).toBe('L40S');
  });
});
