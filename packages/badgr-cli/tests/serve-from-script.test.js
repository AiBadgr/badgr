/**
 * `badgr serve <script.sh> --target <node>` — the frictionless BYO serve
 * path. Pure-function tests for src/serveFromScript.js's inference rules
 * (vendor/arch/GPU count/port/served model/host paths/mounts/image), plus
 * a Faisal-style fixture proving the full resolver produces the correct
 * plan end to end from a real, unmodified launch script.
 */
import { describe, it, expect } from 'vitest';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import {
  inferGpuVendor, inferGpuArchitecture, inferGpuCount, inferPort, inferServedModel,
  detectHostPaths, resolveMounts, resolveImage, resolveScriptServePlan, looksLikeScriptPath,
} from '../src/serveFromScript.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAISAL_SCRIPT = path.join(__dirname, 'fixtures', 'faisal-start-vllm.sh');

describe('inferGpuVendor', () => {
  it('detects AMD from a gfx#### token', () => {
    expect(inferGpuVendor('vllm serve x --arch gfx1030', {})).toBe('amd');
  });
  it('detects AMD from VLLM_TARGET_DEVICE=rocm', () => {
    expect(inferGpuVendor('vllm serve x', { VLLM_TARGET_DEVICE: 'rocm' })).toBe('amd');
  });
  it('detects AMD from a ROCm env marker key', () => {
    expect(inferGpuVendor('vllm serve x', { ROCR_VISIBLE_DEVICES: '0,1' })).toBe('amd');
  });
  it('detects NVIDIA from a CUDA env marker key', () => {
    expect(inferGpuVendor('vllm serve x', { CUDA_VISIBLE_DEVICES: '0,1' })).toBe('nvidia');
  });
  it('returns null with no vendor evidence', () => {
    expect(inferGpuVendor('python -m my_server', {})).toBeNull();
  });
});

describe('inferGpuArchitecture', () => {
  it('uses PYTORCH_ROCM_ARCH verbatim', () => {
    expect(inferGpuArchitecture('vllm serve x', { PYTORCH_ROCM_ARCH: 'gfx1030' })).toBe('gfx1030');
  });
  it('converts HSA_OVERRIDE_GFX_VERSION dotted form', () => {
    expect(inferGpuArchitecture('vllm serve x', { HSA_OVERRIDE_GFX_VERSION: '10.3.0' })).toBe('gfx1030');
  });
  it('finds a bare gfx#### token in the script', () => {
    expect(inferGpuArchitecture('vllm serve x --arch gfx1100', {})).toBe('gfx1100');
  });
  it('falls back to TORCH_CUDA_ARCH_LIST first entry', () => {
    expect(inferGpuArchitecture('vllm serve x', { TORCH_CUDA_ARCH_LIST: '8.6 8.9' })).toBe('8.6');
  });
  it('returns null with no architecture evidence', () => {
    expect(inferGpuArchitecture('python -m my_server', {})).toBeNull();
  });
});

describe('inferGpuCount', () => {
  it('reads --tensor-parallel-size', () => {
    expect(inferGpuCount('vllm serve x --tensor-parallel-size 4', {})).toBe(4);
  });
  it('counts a comma-separated visible-devices list', () => {
    expect(inferGpuCount('vllm serve x', { ROCR_VISIBLE_DEVICES: '0,1,2,3' })).toBe(4);
  });
  it('returns null with no count evidence', () => {
    expect(inferGpuCount('vllm serve x', {})).toBeNull();
  });
});

describe('inferPort', () => {
  it('reads --port', () => {
    expect(inferPort('vllm serve x --port 8000', {})).toBe(8000);
  });
  it('reads a PORT= env assignment', () => {
    expect(inferPort('python server.py', { PORT: '9000' })).toBe(9000);
  });
  it('returns null with no port evidence', () => {
    expect(inferPort('python server.py', {})).toBeNull();
  });
});

describe('inferServedModel', () => {
  it('reads --served-model-name', () => {
    expect(inferServedModel('vllm serve /models/base --served-model-name my-alias')).toBe('my-alias');
  });
  it('falls back to the positional model after `vllm serve`', () => {
    expect(inferServedModel('vllm serve /models/base --port 8000')).toBe('/models/base');
  });
  it('returns null for a non-vllm command', () => {
    expect(inferServedModel('python server.py')).toBeNull();
  });
});

describe('detectHostPaths', () => {
  it('finds source/activate (widened to the venv root) and env assignment paths', () => {
    const script = 'source /home/x/venv/bin/activate && MODEL=/data/model python run.py';
    const paths = detectHostPaths(script);
    // bin/activate alone can't run a venv -- lib/site-packages etc. also
    // live under the venv root, so this widens one well-known level up.
    expect(paths).toContain('/home/x/venv');
    expect(paths).toContain('/data/model');
  });

  it('collapses a flag path under an already-detected parent directory', () => {
    const script = 'MODEL=/data/model python run.py --chat-template /data/model/chat.jinja';
    const paths = detectHostPaths(script);
    // /data/model is a parent of /data/model/chat.jinja -- collapsed away
    expect(paths).toEqual(['/data/model']);
  });

  it('never includes sensitive system paths', () => {
    const script = 'ls /etc/passwd; cat /proc/cpuinfo; mount /dev/kfd; rm -rf / ; cat ~/.ssh/id_rsa';
    const paths = detectHostPaths(script);
    expect(paths.some(p => p.startsWith('/etc'))).toBe(false);
    expect(paths.some(p => p.startsWith('/proc'))).toBe(false);
    expect(paths.some(p => p.startsWith('/dev'))).toBe(false);
    expect(paths).not.toContain('/');
    expect(paths.some(p => p.includes('.ssh'))).toBe(false);
  });

  it('collapses a child path under an already-detected parent', () => {
    const script = 'PYTHONPATH=/home/x/src FOO=/home/x/src/sub/file.py';
    const paths = detectHostPaths(script);
    expect(paths).toEqual(['/home/x/src']);
  });
});

describe('resolveMounts', () => {
  it('mounts a plain path read-only by default', () => {
    expect(resolveMounts('vllm serve /models/x', ['/models/x'])).toEqual(['/models/x:/models/x:ro']);
  });

  it('mounts a cache/filename-evidenced directory read-write', () => {
    const script = 'TORCHINDUCTOR_CACHE_DIR=/home/x/.cache/torchinductor';
    const mounts = resolveMounts(script, ['/home/x/.cache/torchinductor']);
    expect(mounts).toEqual(['/home/x/.cache/torchinductor:/home/x/.cache/torchinductor']);
  });
});

describe('resolveImage', () => {
  it('an explicit image always wins', () => {
    expect(resolveImage('amd', 'my/custom:latest')).toEqual({ image: 'my/custom:latest', inferred: false });
  });
  it('resolves a ROCm default for amd vendor', () => {
    const r = resolveImage('amd', null);
    expect(r.image).toMatch(/rocm/i);
    expect(r.inferred).toBe(true);
  });
  it('resolves a CUDA default for nvidia vendor', () => {
    const r = resolveImage('nvidia', null);
    expect(r.image).toMatch(/cuda/i);
    expect(r.inferred).toBe(true);
  });
  it('returns no image (NEEDS INFO territory) when vendor is unknown', () => {
    expect(resolveImage(null, null)).toEqual({ image: null, inferred: false });
  });
});

describe('looksLikeScriptPath', () => {
  it('true for an existing file', () => {
    expect(looksLikeScriptPath(FAISAL_SCRIPT)).toBe(true);
  });
  it('false for a flag-like token', () => {
    expect(looksLikeScriptPath('--target')).toBe(false);
  });
  it('false for a Hugging Face model id (no such local file)', () => {
    expect(looksLikeScriptPath('meta-llama/Llama-3.1-8B-Instruct')).toBe(false);
  });
  it('false for null/undefined', () => {
    expect(looksLikeScriptPath(null)).toBe(false);
    expect(looksLikeScriptPath(undefined)).toBe(false);
  });
});

// ── Faisal fixture — the PR's own acceptance test ──────────────────────────

describe('resolveScriptServePlan — Faisal fixture', () => {
  // Real fs, real file, real content -- the paths inside it (/home/faisal/...)
  // don't exist on this machine, which is itself the correct, honest
  // behavior (see the "reports missing paths on the real filesystem" test
  // below). For the full-plan acceptance test we inject a fake existsSync
  // that reports every detected path present, simulating running this
  // command on Faisal's own machine.
  const alwaysExistsFs = { readFileSync: (...a) => fs.readFileSync(...a), existsSync: () => true };

  it('resolves vendor, architecture, GPU count, port, health path, served model, mounts, and image, with the script preserved verbatim', () => {
    const result = resolveScriptServePlan(FAISAL_SCRIPT, {}, alwaysExistsFs);
    expect(result.ok).toBe(true);
    const { plan } = result;

    expect(plan.vendor).toBe('amd');
    expect(plan.architecture).toBe('gfx1030');
    expect(plan.gpuCount).toBe(4);
    expect(plan.port).toBe(8000);
    expect(plan.healthPath).toBe('/v1/models');
    expect(plan.servedModel).toBe('linuxai-01/Qwen3.8-27B');
    expect(plan.isVllm).toBe(true);
    expect(plan.missingPaths).toEqual([]);

    // Required host paths, least-privilege scoped: the venv root (widened
    // from bin/activate, a real functional requirement), the patched vLLM
    // source tree, the tuning results directory (widened from its %d save
    // pattern), the model's own specific directory (intentionally NOT
    // widened further to the whole /sync/Models library -- least
    // privilege, not the checklist's illustrative "around" root), and the
    // shared .cache root (collapsed from its two sibling subdirs).
    const mountHosts = plan.mounts.map(m => m.split(':')[0]);
    expect(mountHosts).toEqual(expect.arrayContaining([
      '/home/faisal/venvs/vllm-rocm-0.28.0',
      '/home/faisal/vllm-0.28.0-Qwen3.8-27B-20260910',
      '/home/faisal/vllm_splitkv_real_64k_20260907_113722/tuning',
      '/sync/Models/hf/Qwen3.8/Qwen3.8-27B',
      '/home/faisal/.cache',
    ]));

    // No sensitive paths and no accidental over-broad root mount
    expect(mountHosts).not.toContain('/');
    expect(mountHosts.some(p => p.startsWith('/etc'))).toBe(false);

    // The command sent is the script's own bytes, unmodified
    expect(plan.scriptText).toBe(fs.readFileSync(FAISAL_SCRIPT, 'utf8'));

    expect(plan.image).toMatch(/rocm/i);
    expect(plan.imageInferred).toBe(true);
  });

  it('reports missing paths on a real filesystem where they genuinely do not exist (this sandbox)', () => {
    const result = resolveScriptServePlan(FAISAL_SCRIPT); // default fs, no override
    expect(result.ok).toBe(true);
    expect(result.plan.missingPaths).toEqual(expect.arrayContaining(['/home/faisal/.cache']));
  });

  it('an explicit --image overrides the inferred ROCm default', () => {
    const result = resolveScriptServePlan(FAISAL_SCRIPT, { image: 'my/custom-rocm:pinned' }, alwaysExistsFs);
    expect(result.plan.image).toBe('my/custom-rocm:pinned');
    expect(result.plan.imageInferred).toBe(false);
  });

  it('an explicit --port overrides the detected port', () => {
    const result = resolveScriptServePlan(FAISAL_SCRIPT, { port: 9999 }, alwaysExistsFs);
    expect(result.plan.port).toBe(9999);
  });

  it('NEEDS INFO when the script cannot be read', () => {
    const result = resolveScriptServePlan('/no/such/script.sh');
    expect(result.ok).toBe(false);
    expect(result.needsInfo).toMatch(/could not read script/i);
  });

  it('NEEDS INFO when no image can be resolved and none was given (no vendor evidence)', () => {
    const fsImpl = {
      readFileSync: () => 'python -m my_custom_server --port 8000',
      existsSync: () => true,
    };
    const result = resolveScriptServePlan('/fake/script.sh', {}, fsImpl);
    expect(result.ok).toBe(false);
    expect(result.needsInfo).toMatch(/image/i);
  });

  it('NEEDS INFO when no port can be determined', () => {
    const fsImpl = {
      readFileSync: () => 'vllm serve /models/x --tensor-parallel-size 2',
      existsSync: () => true,
    };
    const result = resolveScriptServePlan('/fake/script.sh', {}, fsImpl);
    expect(result.ok).toBe(false);
    expect(result.needsInfo).toMatch(/port/i);
  });
});
