import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { detectGpus } from '../src/gpuDoctor/gpuInfo.js';
import { detectTorch } from '../src/gpuDoctor/torchInfo.js';
import { detectDisk } from '../src/gpuDoctor/diskInfo.js';
import { collectEnvironment } from '../src/gpuDoctor/doctor.js';

function enoent() {
  const err = new Error('spawn ENOENT');
  err.code = 'ENOENT';
  return err;
}

describe('detectGpus', () => {
  it('reports unavailable when neither nvidia-smi nor rocm-smi is found', () => {
    const exec = () => { throw enoent(); };
    const result = detectGpus(exec);
    expect(result.available).toBe(false);
    expect(result.vendor).toBeNull();
    expect(result.error).toBe('nvidia-smi and rocm-smi not found');
    expect(result.gpus).toEqual([]);
  });

  it('reports unavailable with the raw error message on a non-ENOENT failure', () => {
    const exec = () => { throw new Error('permission denied'); };
    const result = detectGpus(exec);
    expect(result.available).toBe(false);
    expect(result.error).toBe('permission denied');
  });

  it('parses driver version, CUDA version, and a single GPU from real nvidia-smi output shapes', () => {
    const plainText = `Wed Jul 16 08:00:00 2026
+-----------------------------------------------------------------------------+
| NVIDIA-SMI 550.54.15    Driver Version: 550.54.15    CUDA Version: 12.4     |
+-------------------------------+----------------------+----------------------+`;
    const csv = '0, NVIDIA GeForce RTX 4090, 24564, 19022, 5542, 45, 120.5';
    const exec = (cmd, args) => {
      if (!args || args.length === 0) return plainText;
      if (args[0].includes('query-gpu')) return csv;
      if (args[0].includes('query-compute-apps')) return '';
      throw new Error('unexpected args');
    };
    const result = detectGpus(exec);
    expect(result.available).toBe(true);
    expect(result.driverVersion).toBe('550.54.15');
    expect(result.cudaVersion).toBe('12.4');
    expect(result.gpus).toHaveLength(1);
    expect(result.gpus[0]).toMatchObject({ index: 0, name: 'NVIDIA GeForce RTX 4090' });
    expect(result.gpus[0].vramTotalGb).toBeCloseTo(24, 0);
    expect(result.gpus[0].vramFreeGb).toBeCloseTo(18.6, 0);
  });

  it('parses multiple GPUs from multi-line CSV output', () => {
    const csv = [
      '0, NVIDIA A100, 40960, 2150, 38810, 60, 200',
      '1, NVIDIA A100, 40960, 39424, 1536, 45, 90',
    ].join('\n');
    const exec = (cmd, args) => {
      if (!args || args.length === 0) return 'Driver Version: 535.104.05    CUDA Version: 12.2';
      if (args[0].includes('query-gpu')) return csv;
      return '';
    };
    const result = detectGpus(exec);
    expect(result.gpus).toHaveLength(2);
    expect(result.gpus.map((g) => g.index)).toEqual([0, 1]);
    expect(result.gpus[1].vramFreeGb).toBeGreaterThan(result.gpus[0].vramFreeGb);
  });

  it('parses compute-apps processes and handles [N/A] temperature/power', () => {
    const gpuCsv = '0, NVIDIA T4, 16384, 16000, 384, [N/A], [N/A]';
    const procCsv = '1234, python, 2048\n5678, vllm-worker, 4096';
    const exec = (cmd, args) => {
      if (!args || args.length === 0) return 'Driver Version: 470.199.02    CUDA Version: 11.4';
      if (args[0].includes('query-gpu')) return gpuCsv;
      if (args[0].includes('query-compute-apps')) return procCsv;
      return '';
    };
    const result = detectGpus(exec);
    expect(result.gpus[0].temperatureC).toBeNull();
    expect(result.gpus[0].powerDrawW).toBeNull();
    expect(result.processes).toHaveLength(2);
    expect(result.processes[0]).toEqual({ pid: 1234, name: 'python', memoryMb: 2048 });
  });

  it('still reports available=true when the CSV query is unsupported but the plain probe succeeded', () => {
    const exec = (cmd, args) => {
      if (!args || args.length === 0) return 'Driver Version: 550.54.15    CUDA Version: 12.4';
      throw new Error('unsupported field');
    };
    const result = detectGpus(exec);
    expect(result.available).toBe(true);
    expect(result.vendor).toBe('nvidia');
    expect(result.driverVersion).toBe('550.54.15');
    expect(result.gpus).toEqual([]);
    expect(result.processes).toEqual([]);
  });

  it('falls back to rocm-smi and parses AMD GPUs when nvidia-smi is not installed', () => {
    const rocmJson = JSON.stringify({
      card0: {
        'Card series': 'Radeon Pro W6800X Duo',
        'VRAM Total Memory (B)': String(32 * 1024 ** 3),
        'VRAM Total Used Memory (B)': String(4 * 1024 ** 3),
        'Temperature (Sensor edge) (C)': '52.0',
        'Average Graphics Package Power (W)': '150.0',
      },
      card1: {
        'Card series': 'Radeon Pro W6800X Duo',
        'VRAM Total Memory (B)': String(32 * 1024 ** 3),
        'VRAM Total Used Memory (B)': String(2 * 1024 ** 3),
        'Temperature (Sensor edge) (C)': '48.0',
        'Average Graphics Package Power (W)': '140.0',
      },
      system: { 'Driver version': '6.1.2' },
    });
    const exec = (cmd) => {
      if (cmd === 'nvidia-smi') throw enoent();
      if (cmd === 'rocm-smi') return rocmJson;
      throw new Error(`unexpected command ${cmd}`);
    };
    const result = detectGpus(exec);
    expect(result.available).toBe(true);
    expect(result.vendor).toBe('amd');
    expect(result.driverVersion).toBe('6.1.2');
    expect(result.cudaVersion).toBeNull();
    expect(result.gpus).toHaveLength(2);
    expect(result.gpus[0]).toMatchObject({ index: 0, name: 'Radeon Pro W6800X Duo', vramTotalGb: 32 });
    expect(result.gpus[0].vramFreeGb).toBeCloseTo(28, 0);
    expect(result.gpus[1].vramFreeGb).toBeCloseTo(30, 0);
  });

  it('reports unavailable with the raw rocm-smi error when nvidia-smi is missing and rocm-smi fails for another reason', () => {
    const exec = (cmd) => {
      if (cmd === 'nvidia-smi') throw enoent();
      if (cmd === 'rocm-smi') throw new Error('permission denied');
      throw new Error(`unexpected command ${cmd}`);
    };
    const result = detectGpus(exec);
    expect(result.available).toBe(false);
    expect(result.vendor).toBe('amd');
    expect(result.error).toBe('permission denied');
  });

  it('reports available=true but no GPU detail when rocm-smi is found but --json is unsupported', () => {
    const exec = (cmd) => {
      if (cmd === 'nvidia-smi') throw enoent();
      if (cmd === 'rocm-smi') return 'not json at all';
      throw new Error(`unexpected command ${cmd}`);
    };
    const result = detectGpus(exec);
    expect(result.available).toBe(true);
    expect(result.vendor).toBe('amd');
    expect(result.gpus).toEqual([]);
  });

  it('parses NVIDIA compute capability as architecture (feeds byo_preflight required_gpu_architecture)', () => {
    const csv = '0, NVIDIA RTX 4090, 24564, 19022, 5542, 45, 120.5, 8.9';
    const exec = (cmd, args) => {
      if (!args || args.length === 0) return 'Driver Version: 550.54.15    CUDA Version: 12.4';
      if (args[0].includes('query-gpu')) return csv;
      return '';
    };
    const result = detectGpus(exec);
    expect(result.gpus[0].architecture).toBe('8.9');
  });

  it('reports architecture=null when nvidia-smi does not support compute_cap (older driver)', () => {
    // Pre-existing 7-field CSV shape (no compute_cap column) -- older
    // drivers, or a driver that rejects the field outright.
    const csv = '0, NVIDIA T4, 16384, 16000, 384, 60, 70';
    const exec = (cmd, args) => {
      if (!args || args.length === 0) return 'Driver Version: 470.199.02    CUDA Version: 11.4';
      if (args[0].includes('query-gpu')) return csv;
      return '';
    };
    const result = detectGpus(exec);
    expect(result.gpus[0].architecture).toBeNull();
  });

  it("parses an AMD gfx architecture string (e.g. Faisal's gfx1030) regardless of the rocm-smi key it lands under", () => {
    const rocmJson = JSON.stringify({
      card0: {
        'Card series': 'Radeon Pro W6800X Duo',
        'VRAM Total Memory (B)': String(32 * 1024 ** 3),
        'VRAM Total Used Memory (B)': String(4 * 1024 ** 3),
        'GPU Target Graphics Version': 'gfx1030',
      },
      system: { 'Driver version': '6.1.2' },
    });
    const exec = (cmd) => {
      if (cmd === 'nvidia-smi') throw enoent();
      if (cmd === 'rocm-smi') return rocmJson;
      throw new Error(`unexpected command ${cmd}`);
    };
    const result = detectGpus(exec);
    expect(result.gpus[0].architecture).toBe('gfx1030');
  });

  it('reports architecture=null for AMD when rocm-smi carries no gfx-shaped value anywhere', () => {
    const rocmJson = JSON.stringify({
      card0: { 'Card series': 'Radeon Pro W6800X Duo', 'VRAM Total Memory (B)': String(32 * 1024 ** 3) },
      system: { 'Driver version': '6.1.2' },
    });
    const exec = (cmd) => {
      if (cmd === 'nvidia-smi') throw enoent();
      if (cmd === 'rocm-smi') return rocmJson;
      throw new Error(`unexpected command ${cmd}`);
    };
    const result = detectGpus(exec);
    expect(result.gpus[0].architecture).toBeNull();
  });
});

describe('detectTorch', () => {
  it('parses a successful python3 probe result', () => {
    const payload = JSON.stringify({
      torchInstalled: true, cudaAvailable: true, cudaVersion: '12.4',
      deviceName: 'NVIDIA GeForce RTX 4090', deviceCount: 1,
      freeVramGb: 18.6, totalVramGb: 24.0, error: null,
    });
    const exec = (bin) => {
      if (bin === 'python3') return payload + '\n';
      throw enoent();
    };
    const result = detectTorch(exec);
    expect(result.pythonAvailable).toBe(true);
    expect(result.pythonBinary).toBe('python3');
    expect(result.cudaAvailable).toBe(true);
    expect(result.deviceName).toBe('NVIDIA GeForce RTX 4090');
  });

  it('falls back to "python" when "python3" is not found', () => {
    const payload = JSON.stringify({ torchInstalled: false, cudaAvailable: false, error: null });
    const exec = (bin) => {
      if (bin === 'python3') throw enoent();
      if (bin === 'python') return payload;
      throw new Error('unexpected binary');
    };
    const result = detectTorch(exec);
    expect(result.pythonAvailable).toBe(true);
    expect(result.pythonBinary).toBe('python');
  });

  it('reports "python not found" when neither binary exists', () => {
    const exec = () => { throw enoent(); };
    const result = detectTorch(exec);
    expect(result.pythonAvailable).toBe(false);
    expect(result.pythonBinary).toBeNull();
    expect(result.error).toBe('python not found');
  });

  it('reports pythonAvailable=true but torchInstalled=false when python exists but the probe output cannot be parsed', () => {
    const exec = () => { throw new Error('SyntaxError: invalid syntax'); };
    const result = detectTorch(exec);
    expect(result.pythonAvailable).toBe(true);
    expect(result.torchInstalled).toBe(false);
    expect(result.error).toBe('could not read torch probe output');
  });

  it('reads the last line of output when extra warning lines precede the JSON', () => {
    const payload = JSON.stringify({ torchInstalled: true, cudaAvailable: false, error: null });
    const exec = () => `FutureWarning: something is deprecated\n${payload}`;
    const result = detectTorch(exec);
    expect(result.torchInstalled).toBe(true);
    expect(result.cudaAvailable).toBe(false);
  });

  it('falls through to the next binary when output is not valid JSON', () => {
    const payload = JSON.stringify({ torchInstalled: true, cudaAvailable: true, error: null });
    const exec = (bin) => {
      if (bin === 'python3') return 'not json at all';
      if (bin === 'python') return payload;
      throw new Error('unexpected');
    };
    const result = detectTorch(exec);
    expect(result.pythonBinary).toBe('python');
    expect(result.cudaAvailable).toBe(true);
  });
});

describe('detectDisk', () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    delete process.env.HF_HOME;
    delete process.env.HUGGINGFACE_HUB_CACHE;
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it('uses HF_HOME when set, and reports it as the source', () => {
    process.env.HF_HOME = '/custom/hf-cache';
    const fsImpl = {
      existsSync: (p) => p === '/custom/hf-cache',
      statfsSync: () => ({ bavail: 1000, bsize: 4096, blocks: 5000 }),
      accessSync: () => {},
    };
    const result = detectDisk(fsImpl);
    expect(result.cachePath).toBe('/custom/hf-cache');
    expect(result.cacheSource).toBe('HF_HOME');
    expect(result.cacheExists).toBe(true);
  });

  it('falls back to HUGGINGFACE_HUB_CACHE when HF_HOME is unset', () => {
    process.env.HUGGINGFACE_HUB_CACHE = '/other/cache';
    const fsImpl = { existsSync: () => false, statfsSync: () => { throw new Error('no'); }, accessSync: () => {} };
    const result = detectDisk(fsImpl);
    expect(result.cachePath).toBe('/other/cache');
    expect(result.cacheSource).toBe('HUGGINGFACE_HUB_CACHE');
  });

  it('computes freeGb/totalGb from statfsSync fields', () => {
    const fsImpl = {
      existsSync: () => true,
      statfsSync: () => ({ bavail: 2_000_000, bsize: 4096, blocks: 10_000_000 }),
      accessSync: () => {},
    };
    const result = detectDisk(fsImpl);
    expect(result.freeGb).toBeCloseTo((2_000_000 * 4096) / 1e9, 1);
    expect(result.totalGb).toBeCloseTo((10_000_000 * 4096) / 1e9, 1);
  });

  it('leaves freeGb/totalGb null when statfsSync is unsupported, without throwing', () => {
    const fsImpl = { existsSync: () => true, statfsSync: () => { throw new Error('ENOSYS'); }, accessSync: () => {} };
    const result = detectDisk(fsImpl);
    expect(result.freeGb).toBeNull();
    expect(result.totalGb).toBeNull();
  });

  it('reports writable=false when accessSync throws (read-only path)', () => {
    const fsImpl = {
      existsSync: () => true,
      statfsSync: () => ({ bavail: 1, bsize: 4096, blocks: 1 }),
      accessSync: () => { throw new Error('EACCES'); },
    };
    const result = detectDisk(fsImpl);
    expect(result.writable).toBe(false);
  });

  it('reports writable=true when accessSync succeeds', () => {
    const fsImpl = {
      existsSync: () => true,
      statfsSync: () => ({ bavail: 1, bsize: 4096, blocks: 1 }),
      accessSync: () => {},
    };
    const result = detectDisk(fsImpl);
    expect(result.writable).toBe(true);
  });
});

describe('collectEnvironment', () => {
  it('wires deps.detectGpus/detectTorch/detectDisk overrides through to the returned env', () => {
    const gpu = { available: true, gpus: [{ index: 0, name: 'stub-gpu', vramTotalGb: 24, vramFreeGb: 20 }], processes: [], driverVersion: '1.0', cudaVersion: '12.0', error: null };
    const torch = { pythonAvailable: true, pythonBinary: 'python3', torchInstalled: true, cudaAvailable: true, error: null };
    const disk = { cachePath: '/stub', cacheSource: 'stub', cacheExists: true, writable: true, freeGb: 10, totalGb: 20 };
    const env = collectEnvironment({
      detectGpus: () => gpu,
      detectTorch: () => torch,
      detectDisk: () => disk,
    });
    expect(env.gpu).toBe(gpu);
    expect(env.torch).toBe(torch);
    expect(env.disk).toBe(disk);
  });

  // This is the one test in the file that intentionally does NOT inject a
  // fake exec/fs — it proves the real default wiring (execFileSync/fs)
  // works end to end. That means it really does spawn nvidia-smi/rocm-smi/
  // python3/python on whatever machine runs the suite (detectTorch alone
  // tries two binaries at up to 15s each — see torchInfo.js) — real process
  // startup can exceed vitest's 5s default on a slower or first-run
  // machine, so this test needs real headroom, not a shorter deadline.
  it('falls back to the real probe modules when no deps are given, without throwing', async () => {
    let env;
    expect(() => {
      env = collectEnvironment();
    }).not.toThrow();
    expect(env).toHaveProperty('gpu');
    expect(env).toHaveProperty('torch');
    expect(env).toHaveProperty('disk');
  }, 35000);
});
