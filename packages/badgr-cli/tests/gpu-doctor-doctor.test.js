import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { runGpuDoctor } from '../src/gpuDoctor/doctor.js';

let tmpFiles;

beforeEach(() => { tmpFiles = []; });
afterEach(() => {
  for (const f of tmpFiles) fs.rmSync(f, { recursive: true, force: true });
});

function tmpFile(name, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-doctor-'));
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  tmpFiles.push(dir);
  return file;
}

const noGpuEnv = {
  detectGpus: () => ({ available: false, error: 'nvidia-smi not found', driverVersion: null, cudaVersion: null, gpus: [], processes: [] }),
  detectTorch: () => ({ pythonAvailable: false, torchInstalled: false, cudaAvailable: false, error: 'python not found' }),
  detectDisk: () => ({ cachePath: '/tmp/hf', cacheSource: 'default', cacheExists: false, writable: true, freeGb: 100, totalGb: 500 }),
};

const gpuNoCudaEnv = {
  detectGpus: () => ({
    available: true,
    driverVersion: '535.104.05',
    cudaVersion: '12.2',
    gpus: [{ index: 0, name: 'NVIDIA GeForce RTX 4090', vramTotalGb: 24, vramFreeGb: 23.1, vramUsedGb: 0.9, temperatureC: 40, powerDrawW: 30 }],
    processes: [],
  }),
  detectTorch: () => ({ pythonAvailable: true, pythonBinary: 'python3', torchInstalled: true, cudaAvailable: false, cudaVersion: null, deviceName: null, error: null }),
  detectDisk: () => ({ cachePath: '/tmp/hf', cacheSource: 'default', cacheExists: true, writable: true, freeGb: 100, totalGb: 500 }),
};

const gpu24Env = {
  detectGpus: () => ({
    available: true,
    driverVersion: '550.54.15',
    cudaVersion: '12.4',
    gpus: [{ index: 0, name: 'NVIDIA GeForce RTX 4090', vramTotalGb: 24, vramFreeGb: 18.6, vramUsedGb: 5.4, temperatureC: 45, powerDrawW: 120 }],
    processes: [],
  }),
  detectTorch: () => ({ pythonAvailable: true, pythonBinary: 'python3', torchInstalled: true, cudaAvailable: true, cudaVersion: '12.4', deviceName: 'NVIDIA GeForce RTX 4090', error: null }),
  detectDisk: () => ({ cachePath: '/tmp/hf', cacheSource: 'default', cacheExists: true, writable: true, freeGb: 100, totalGb: 500 }),
};

describe('Scenario 1 — no NVIDIA GPU', () => {
  it('reports no GPU detected without crashing, exit-worthy verdict only (not an error)', async () => {
    const report = await runGpuDoctor({}, noGpuEnv);
    expect(report.verdict).toBe('no NVIDIA GPU detected');
    expect(report.verdictSlug).toBe('no_gpu_detected');
    expect(report.likelyCause).toMatch(/GPU unavailable|not passed into the container/);
    expect(report.suggestedFixes.some((f) => /Docker|NVIDIA Container Toolkit|badgr serve/.test(f))).toBe(true);
  });
});

describe('Scenario 2 — GPU exists but PyTorch cannot use CUDA', () => {
  it('reports CUDA visible to system but not to PyTorch', async () => {
    const report = await runGpuDoctor({}, gpuNoCudaEnv);
    expect(report.verdict).toBe('CUDA visible to system but not to PyTorch');
    expect(report.verdictSlug).toBe('cuda_not_visible_to_pytorch');
    expect(report.likelyCause).toMatch(/CPU-only torch wheel|CUDA runtime|container/);
  });
});

describe('Scenario 3 — vLLM OOM log', () => {
  it('reports likely fail / vram_oom for a vLLM OOM log', async () => {
    const logFile = tmpFile('vllm-oom.log', [
      'torch.cuda.OutOfMemoryError: CUDA out of memory. Tried to allocate 2.00 GiB',
      'ERROR: EngineDeadError: engine core process died',
      'ERROR: worker died',
    ].join('\n'));
    const report = await runGpuDoctor({ logsPath: logFile }, noGpuEnv);
    expect(report.verdict).toBe('likely fail');
    expect(report.category).toBe('vram_oom');
    expect(report.suggestedFixes.length).toBeGreaterThan(0);
  });
});

describe('Scenario 4 — model too large for GPU', () => {
  it('reports likely fail and recommends an 80GB+ class GPU on a 24GB card', async () => {
    const report = await runGpuDoctor({ model: 'meta-llama/Llama-3.1-70B-Instruct', serve: true }, gpu24Env);
    expect(report.verdict).toBe('likely fail');
    expect(report.category).toBe('model_too_large');
    expect(report.suggestedFixes.some((f) => /80GB\+|multi-GPU/.test(f))).toBe(true);
  });
});

describe('Scenario 5 — small model likely fits', () => {
  it('reports likely okay with conservative settings on a 24GB card', async () => {
    const report = await runGpuDoctor({ model: 'Qwen/Qwen2.5-7B-Instruct', serve: true }, gpu24Env);
    expect(report.verdict).toBe('likely okay with conservative settings');
    expect(report.suggestedFixes.some((f) => /max model length/i.test(f))).toBe(true);
  });
});

describe('Scenario 6 — Comfy workflow with missing model names', () => {
  it('detects SDXL, referenced models, and custom nodes', async () => {
    const workflowFile = tmpFile('sdxl-workflow.json', JSON.stringify({
      1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'sd_xl_base_1.0.safetensors' } },
      2: { class_type: 'KSampler', inputs: {} },
      3: { class_type: 'ImpactWildcardEncode', inputs: {} },
    }));
    const report = await runGpuDoctor({ workflowPath: workflowFile }, noGpuEnv);
    expect(report.category).toBe('comfy_workflow');
    expect(report.evidence.some((e) => /likely SDXL/.test(e))).toBe(true);
    expect(report.evidence.some((e) => /sd_xl_base_1\.0\.safetensors/.test(e))).toBe(true);
    expect(report.evidence.some((e) => /ImpactWildcardEncode/.test(e))).toBe(true);
  });
});

describe('Scenario 7 — endpoint health check fails', () => {
  it('reports endpoint not reachable on connection refused', async () => {
    const err = new Error('fetch failed');
    err.cause = { code: 'ECONNREFUSED' };
    const fetchImpl = async () => { throw err; };
    const report = await runGpuDoctor({ url: 'http://localhost:8000/v1/models' }, { ...noGpuEnv, fetchImpl });
    expect(report.verdict).toBe('endpoint not reachable');
    expect(report.category).toBe('endpoint_health');
    expect(report.likelyCause).toMatch(/not started|port|health check/);
  });
});

describe('Scenario 8 — JSON-shape report fields', () => {
  it('includes verdict, category, evidence, suggested fixes, and badgr command', async () => {
    const logFile = tmpFile('vllm-oom.log', 'CUDA out of memory');
    const report = await runGpuDoctor({ logsPath: logFile }, noGpuEnv);
    expect(report).toMatchObject({
      verdictSlug: 'likely_fail',
      category: 'vram_oom',
    });
    expect(Array.isArray(report.evidence)).toBe(true);
    expect(Array.isArray(report.suggestedFixes)).toBe(true);
    expect('badgrCommand' in report).toBe(true);
  });
});

describe('tool errors — missing files', () => {
  it('throws (does not silently succeed) when --logs points at a missing file', async () => {
    await expect(runGpuDoctor({ logsPath: '/nonexistent/path.log' }, noGpuEnv)).rejects.toThrow();
  });

  it('throws when --workflow points at a missing file', async () => {
    await expect(runGpuDoctor({ workflowPath: '/nonexistent/workflow.json' }, noGpuEnv)).rejects.toThrow();
  });

  it('throws on invalid workflow JSON', async () => {
    const badFile = tmpFile('bad.json', 'not valid json');
    await expect(runGpuDoctor({ workflowPath: badFile }, noGpuEnv)).rejects.toThrow();
  });
});

describe('no GPU exists — still gives useful output', () => {
  it('never throws for the default no-GPU baseline invocation', async () => {
    await expect(runGpuDoctor({}, noGpuEnv)).resolves.toBeTruthy();
  });
});

describe('non-NVIDIA system — nvidia-smi errors that are not ENOENT', () => {
  it('reports no GPU detected without crashing on a generic exec failure', async () => {
    const env = {
      detectGpus: () => ({ available: false, error: 'permission denied', driverVersion: null, cudaVersion: null, gpus: [], processes: [] }),
      detectTorch: () => ({ pythonAvailable: true, pythonBinary: 'python3', torchInstalled: false, cudaAvailable: false, error: null }),
      detectDisk: () => ({ cachePath: '/tmp/hf', cacheSource: 'default', cacheExists: true, writable: true, freeGb: 100, totalGb: 500 }),
    };
    const report = await runGpuDoctor({}, env);
    expect(report.verdict).toBe('no NVIDIA GPU detected');
  });
});

describe('missing Python — torch probe unavailable', () => {
  it('still reports a GPU-visible baseline without crashing when python is not found', async () => {
    const env = {
      detectGpus: () => gpu24Env.detectGpus(),
      detectTorch: () => ({ pythonAvailable: false, pythonBinary: null, torchInstalled: false, cudaAvailable: false, error: 'python not found' }),
      detectDisk: () => ({ cachePath: '/tmp/hf', cacheSource: 'default', cacheExists: true, writable: true, freeGb: 100, totalGb: 500 }),
    };
    const report = await runGpuDoctor({}, env);
    expect(report.verdict).toBe('GPU visible but PyTorch not installed');
    expect(report.evidence.some((e) => /PyTorch: not installed/.test(e))).toBe(true);
  });
});

describe('multiple GPUs', () => {
  it('picks the GPU with the most free VRAM when sizing a model', async () => {
    const env = {
      detectGpus: () => ({
        available: true,
        driverVersion: '550.54.15',
        cudaVersion: '12.4',
        gpus: [
          { index: 0, name: 'NVIDIA A100', vramTotalGb: 40, vramFreeGb: 2.1, vramUsedGb: 37.9, temperatureC: 60, powerDrawW: 200 },
          { index: 1, name: 'NVIDIA A100', vramTotalGb: 40, vramFreeGb: 38.5, vramUsedGb: 1.5, temperatureC: 45, powerDrawW: 90 },
        ],
        processes: [],
      }),
      detectTorch: () => ({ pythonAvailable: true, pythonBinary: 'python3', torchInstalled: true, cudaAvailable: true, cudaVersion: '12.4', deviceName: 'NVIDIA A100', error: null }),
      detectDisk: () => ({ cachePath: '/tmp/hf', cacheSource: 'default', cacheExists: true, writable: true, freeGb: 100, totalGb: 500 }),
    };
    const report = await runGpuDoctor({ model: 'meta-llama/Llama-3.1-8B-Instruct', serve: true }, env);
    expect(report.evidence.some((e) => /GPU 0:/.test(e))).toBe(true);
    expect(report.evidence.some((e) => /GPU 1:/.test(e))).toBe(true);
    expect(report.evidence.some((e) => /Available VRAM: 38.5GB/.test(e))).toBe(true);
  });
});

describe('unrecognized --gpu name degrades to insufficient data', () => {
  it('does not fabricate a confident verdict for an unknown GPU with no local GPU present', async () => {
    const report = await runGpuDoctor({ model: 'Qwen/Qwen2.5-7B-Instruct', gpu: 'NotARealGpu9000' }, noGpuEnv);
    expect(report.verdictSlug).toBe('insufficient_data');
    expect(report.evidence.some((e) => /not recognized/.test(e))).toBe(true);
  });
});

describe('source-priority note', () => {
  it('records which input was selected and which were ignored when multiple are given', async () => {
    const logFile = tmpFile('vllm-oom.log', 'CUDA out of memory');
    const report = await runGpuDoctor({ logsPath: logFile, model: 'Qwen/Qwen2.5-7B-Instruct', url: 'http://localhost:8000' }, noGpuEnv);
    expect(report.evidence[0]).toMatch(/^Diagnosing from: --logs/);
    expect(report.evidence.some((e) => /^Ignored/.test(e) && /--url/.test(e) && /--model/.test(e))).toBe(true);
  });

  it('notes baseline diagnosis when no source flags are given', async () => {
    const report = await runGpuDoctor({}, noGpuEnv);
    expect(report.evidence[0]).toMatch(/^Diagnosing from: baseline/);
  });
});

describe('multi-GPU model fit (--gpu-count)', () => {
  const twoA100Env = {
    detectGpus: () => ({
      available: true,
      driverVersion: '550.54.15',
      cudaVersion: '12.4',
      gpus: [
        { index: 0, name: 'NVIDIA A100', vramTotalGb: 80, vramFreeGb: 78, vramUsedGb: 2, temperatureC: 45, powerDrawW: 90 },
        { index: 1, name: 'NVIDIA A100', vramTotalGb: 80, vramFreeGb: 40, vramUsedGb: 40, temperatureC: 50, powerDrawW: 110 },
      ],
      processes: [],
    }),
    detectTorch: () => ({ pythonAvailable: true, pythonBinary: 'python3', torchInstalled: true, cudaAvailable: true, cudaVersion: '12.4', deviceName: 'NVIDIA A100', error: null }),
    detectDisk: () => ({ cachePath: '/tmp/hf', cacheSource: 'default', cacheExists: true, writable: true, freeGb: 100, totalGb: 500 }),
  };

  it('a 70B-AWQ model that fails on one 24GB GPU fits once split across 2 GPUs', async () => {
    const single = await runGpuDoctor({ model: 'meta-llama/Llama-3.1-70B-Instruct-AWQ', serve: true }, gpu24Env);
    expect(single.verdict).toBe('likely fail');

    const dual = await runGpuDoctor({ model: 'meta-llama/Llama-3.1-70B-Instruct-AWQ', serve: true, gpuCount: 2 }, twoA100Env);
    expect(dual.category).not.toBe('model_too_large');
    expect(dual.evidence.some((e) => /GPU count: 2 \(tensor-parallel\)/.test(e))).toBe(true);
    expect(dual.evidence.some((e) => /per GPU/.test(e))).toBe(true);
  });

  it('sizes against the weaker of the requested GPUs, not the strongest', async () => {
    const dual = await runGpuDoctor({ model: 'meta-llama/Llama-3.1-70B-Instruct-AWQ', serve: true, gpuCount: 2 }, twoA100Env);
    expect(dual.evidence.some((e) => /Available VRAM: 40GB per GPU/.test(e))).toBe(true);
  });

  it('flags when fewer physical GPUs are detected than requested', async () => {
    const report = await runGpuDoctor({ model: 'meta-llama/Llama-3.1-8B-Instruct', serve: true, gpuCount: 4 }, gpu24Env);
    expect(report.evidence.some((e) => /Only 1 local GPU\(s\) detected — fewer than the 4 requested/.test(e))).toBe(true);
  });

  it('defaults to a single-GPU estimate when --gpu-count is omitted', async () => {
    const report = await runGpuDoctor({ model: 'Qwen/Qwen2.5-7B-Instruct', serve: true }, gpu24Env);
    expect(report.evidence.some((e) => /per GPU/.test(e))).toBe(false);
    expect(report.evidence.some((e) => /GPU count:/.test(e))).toBe(false);
  });
});

describe('endpoint health — non-OpenAI formats', () => {
  it('recognizes a ComfyUI /system_stats response', async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ system: {}, devices: [{ name: 'cuda:0' }] }), { status: 200 });
    const report = await runGpuDoctor({ url: 'http://localhost:8188/system_stats' }, { ...noGpuEnv, fetchImpl });
    expect(report.verdict).toBe('endpoint ready');
    expect(report.evidence.some((e) => /ComfyUI system stats — 1 device\(s\) reported/.test(e))).toBe(true);
  });

  it('recognizes a llama.cpp-style {status: "..."} health response', async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
    const report = await runGpuDoctor({ url: 'http://localhost:8080/health' }, { ...noGpuEnv, fetchImpl });
    expect(report.verdict).toBe('endpoint ready');
    expect(report.evidence.some((e) => /status: ok/.test(e))).toBe(true);
  });

  it('recognizes a bare-text "OK" health response', async () => {
    const fetchImpl = async () => new Response('OK', { status: 200 });
    const report = await runGpuDoctor({ url: 'http://localhost:9000/healthz' }, { ...noGpuEnv, fetchImpl });
    expect(report.verdict).toBe('endpoint ready');
    expect(report.evidence.some((e) => /response: OK/.test(e))).toBe(true);
  });

  it('still reports the OpenAI-style model count for /v1/models', async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ data: [{ id: 'a' }, { id: 'b' }] }), { status: 200 });
    const report = await runGpuDoctor({ url: 'http://localhost:8000/v1/models' }, { ...noGpuEnv, fetchImpl });
    expect(report.evidence.some((e) => /\/v1\/models reports 2 model\(s\)/.test(e))).toBe(true);
  });
});
