/**
 * badgr sbatch — /run body translation from #SBATCH directives, dry-run
 * behavior, and job-array fan-out (one deployment per task index).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

vi.mock('../src/store.js', () => ({
  selectedComputeFromDeployment: (dep) => ({
    gpu: dep.gpu_type ?? null,
    gpuCount: dep.gpu_count ?? null,
    vcpus: dep.selected_vcpus ?? null,
    ramGb: dep.selected_ram_gb ?? null,
    vramGb: dep.selected_vram_gb ?? null,
  }),
  addReceipt: vi.fn(),
  updateReceipt: vi.fn(),
  generateReceiptId: vi.fn(() => 'rcpt-sbatch-001'),
  loadStore: vi.fn(() => ({ receipts: [], deployments: [] })),
}));

vi.mock('../src/api.js', () => ({
  callApi: vi.fn(),
  getCapacityPreview: vi.fn().mockResolvedValue({ matches: [], alternatives: [] }),
}));

vi.mock('../src/fallback.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, callWithFallback: vi.fn() };
});

vi.mock('../src/batch.js', () => ({
  monitorBatchJob: vi.fn(() => Promise.resolve({ status: 'succeeded', exitCode: 0, runtimeMs: 5000, reason: 'complete' })),
  fmtRuntime: (ms) => `${Math.round(ms / 1000)}s`,
}));

import { sbatchCommand, buildRunBody } from '../src/commands/sbatch.js';
import * as store from '../src/store.js';
import * as api from '../src/api.js';
import * as fallback from '../src/fallback.js';

const chalk = {
  bold: s => s, dim: s => s, red: s => s, yellow: s => s, green: s => s, cyan: s => s,
};

const config = { apiKey: 'sk-test', baseUrl: 'https://api.test/v1' };

let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'badgr-sbatch-cmd-test-'));
  process.exitCode = undefined;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.clearAllMocks();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('buildRunBody', () => {
  it('translates a GPU job into the /run body shape', () => {
    const job = {
      name: 'train', command: 'python train.py', cpus: 32, memGb: 128,
      gpuCount: 2, gpuType: 'a100', env: { FOO: 'bar' },
    };
    const body = buildRunBody(job, {
      image: 'python:3.11-slim', tier: '1', region: null,
      maxCostUsd: 5, maxRuntimeMinutes: 60,
    });
    expect(body.command).toEqual(['bash', '-lc', 'python train.py']);
    expect(body.gpu).toBe('A100');
    expect(body.gpu_count).toBe(2);
    expect(body.cpu).toBe(32);
    expect(body.memory_gb).toBe(128);
    expect(body.env).toEqual({ FOO: 'bar' });
    expect(body.max_cost_usd).toBe(5);
    expect(body.max_runtime_seconds).toBe(3600);
    expect(body.name).toBe('train');
  });

  it('requests no GPU when the script has no gres/gpus directive', () => {
    const job = { name: 'cpu-job', command: 'echo hi', cpus: null, memGb: null, gpuCount: 0, gpuType: null, env: {} };
    const body = buildRunBody(job, { image: 'python:3.11-slim', tier: '1', region: null, maxCostUsd: 1, maxRuntimeMinutes: 10 });
    expect(body.gpu).toBe('NONE');
    // Backend's RunBody requires gpu_count >= 1; CPU-only routing goes through
    // the separate no_gpu flag instead of gpu_count: 0 (which the real
    // Pydantic-validated backend rejects with a 422 before provisioning).
    expect(body.gpu_count).toBe(1);
    expect(body.no_gpu).toBe(true);
  });

  it('suffixes the name and injects SLURM_ARRAY_TASK_ID for array tasks', () => {
    const job = { name: 'screen', command: 'python screen.py', cpus: null, memGb: null, gpuCount: 1, gpuType: null, env: {} };
    const body = buildRunBody(job, { image: 'python:3.11-slim', tier: '1', region: null, maxCostUsd: 1, maxRuntimeMinutes: 10, taskId: 7, arrayJobId: 'rcpt-x' });
    expect(body.name).toBe('screen-7');
    expect(body.env.SLURM_ARRAY_TASK_ID).toBe('7');
    expect(body.env.SLURM_ARRAY_JOB_ID).toBe('rcpt-x');
  });
});

describe('sbatchCommand', () => {
  function writeScript(name, contents) {
    const p = join(dir, name);
    writeFileSync(p, contents);
    return p;
  }

  it('dry-run parses and prints the plan without calling the network', async () => {
    const scriptPath = writeScript('job.slurm', `#!/bin/bash\n#SBATCH --job-name=t\n#SBATCH --gres=gpu:1\npython run.py\n`);
    await sbatchCommand(config, [scriptPath, '--dry-run'], chalk);
    expect(fallback.callWithFallback).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  it('submits a single job and reports success', async () => {
    const scriptPath = writeScript('job.slurm', `#!/bin/bash\n#SBATCH --job-name=t\n#SBATCH --gres=gpu:1\npython run.py\n`);

    fallback.callWithFallback.mockResolvedValue({
      deployment_id: 'dep-1', receipt_id: 'rcpt-1', gpu_type: 'RTX_4090',
      gpu_count: 1, cost_per_hour: 0.5, provider: 'runpod', tier: '1', status: 'running',
    });
    api.callApi.mockResolvedValue({
      status: 'succeeded', failure_reason: null, teardown_ok: 'ok',
      runtime_seconds: 5, accrued_cost_usd: 0.01, provider: 'runpod',
    });

    await sbatchCommand(config, [scriptPath], chalk);

    expect(fallback.callWithFallback).toHaveBeenCalledTimes(1);
    expect(store.addReceipt).toHaveBeenCalledTimes(1);
    expect(store.addReceipt).toHaveBeenCalledWith(expect.objectContaining({
      workloadShape: 'slurm',
      computeSelected: expect.objectContaining({ gpu: 'RTX_4090', gpuCount: 1 }),
    }));
    expect(process.exitCode).toBeUndefined();
  });

  it('fans out array jobs into one deployment per task', async () => {
    const scriptPath = writeScript('array.slurm', `#!/bin/bash\n#SBATCH --job-name=screen\n#SBATCH --array=1-3\n#SBATCH --gpus=1\npython screen.py\n`);

    let callCount = 0;
    fallback.callWithFallback.mockImplementation(() => {
      callCount += 1;
      return Promise.resolve({
        deployment_id: `dep-${callCount}`, receipt_id: `rcpt-${callCount}`, gpu_type: 'RTX_4090',
        gpu_count: 1, cost_per_hour: 0.5, provider: 'runpod', tier: '1', status: 'running',
      });
    });
    api.callApi.mockResolvedValue({
      status: 'succeeded', failure_reason: null, teardown_ok: 'ok',
      runtime_seconds: 5, accrued_cost_usd: 0.01, provider: 'runpod',
    });

    await sbatchCommand(config, [scriptPath], chalk);

    expect(fallback.callWithFallback).toHaveBeenCalledTimes(3);
    expect(store.addReceipt).toHaveBeenCalledTimes(3);
    expect(store.addReceipt).toHaveBeenCalledWith(expect.objectContaining({ workloadShape: 'slurm-array' }));
    expect(process.exitCode).toBeUndefined();
  });

  it('reports failure exit code when a task does not succeed', async () => {
    const scriptPath = writeScript('job.slurm', `#!/bin/bash\n#SBATCH --gres=gpu:1\npython run.py\n`);
    const { monitorBatchJob } = await import('../src/batch.js');
    monitorBatchJob.mockResolvedValueOnce({ status: 'failed', exitCode: 1, runtimeMs: 1000, reason: 'infrastructure' });

    fallback.callWithFallback.mockResolvedValue({
      deployment_id: 'dep-1', receipt_id: 'rcpt-1', gpu_type: 'RTX_4090',
      gpu_count: 1, cost_per_hour: 0.5, provider: 'runpod', tier: '1', status: 'running',
    });
    api.callApi.mockResolvedValue({
      status: 'failed', failure_reason: 'infrastructure', teardown_ok: 'ok',
      runtime_seconds: 1, accrued_cost_usd: 0.01, provider: 'runpod',
    });

    await sbatchCommand(config, [scriptPath], chalk);
    expect(process.exitCode).toBe(1);
  });

  it('errors before touching the network when the script has no command', async () => {
    const scriptPath = writeScript('empty.slurm', `#!/bin/bash\n#SBATCH --job-name=empty\n`);
    await sbatchCommand(config, [scriptPath], chalk);
    expect(process.exitCode).toBe(1);
    expect(fallback.callWithFallback).not.toHaveBeenCalled();
  });
});
