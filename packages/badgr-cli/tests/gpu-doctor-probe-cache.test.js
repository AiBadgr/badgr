import { describe, it, expect } from 'vitest';
import { readProbeCache, writeProbeCache } from '../src/gpuDoctor/probeCache.js';
import { collectEnvironment } from '../src/gpuDoctor/doctor.js';

function memoryFs() {
  let contents;
  return {
    readFileSync: () => {
      if (contents === undefined) {
        const err = new Error('ENOENT');
        err.code = 'ENOENT';
        throw err;
      }
      return contents;
    },
    writeFileSync: (_path, data) => { contents = data; },
  };
}

describe('probeCache', () => {
  it('is a miss when nothing has been written yet', () => {
    const fsImpl = memoryFs();
    expect(readProbeCache('gpu', { fsImpl })).toBeUndefined();
  });

  it('returns a written value within the TTL window', () => {
    const fsImpl = memoryFs();
    writeProbeCache('gpu', { available: true }, { fsImpl });
    expect(readProbeCache('gpu', { fsImpl, ttlMs: 10_000 })).toEqual({ available: true });
  });

  it('expires a value once the TTL has elapsed', () => {
    const fsImpl = memoryFs();
    writeProbeCache('gpu', { available: true }, { fsImpl });
    expect(readProbeCache('gpu', { fsImpl, ttlMs: -1 })).toBeUndefined();
  });

  it('keeps separate entries per key in the same store', () => {
    const fsImpl = memoryFs();
    writeProbeCache('gpu', { a: 1 }, { fsImpl });
    writeProbeCache('torch', { b: 2 }, { fsImpl });
    expect(readProbeCache('gpu', { fsImpl })).toEqual({ a: 1 });
    expect(readProbeCache('torch', { fsImpl })).toEqual({ b: 2 });
  });

  it('degrades to a miss instead of throwing when the store is corrupt', () => {
    const fsImpl = { readFileSync: () => 'not json', writeFileSync: () => {} };
    expect(() => readProbeCache('gpu', { fsImpl })).not.toThrow();
    expect(readProbeCache('gpu', { fsImpl })).toBeUndefined();
  });

  it('never throws even when the filesystem write fails', () => {
    const fsImpl = {
      readFileSync: () => { throw new Error('ENOENT'); },
      writeFileSync: () => { throw new Error('EACCES'); },
    };
    expect(() => writeProbeCache('gpu', { available: true }, { fsImpl })).not.toThrow();
  });
});

describe('collectEnvironment — probe caching', () => {
  it('bypasses the cache entirely when deps.detectGpus/detectTorch are injected', () => {
    const fsImpl = memoryFs();
    // Pre-populate the cache with a decoy value the injected fakes must not return.
    writeProbeCache('gpu', { available: false, decoy: true }, { fsImpl });
    const realGpu = { available: true, gpus: [{ index: 0, name: 'stub', vramTotalGb: 24, vramFreeGb: 20 }] };
    const env = collectEnvironment({
      detectGpus: () => realGpu,
      detectTorch: () => ({ torchInstalled: true }),
      detectDisk: () => ({ cachePath: '/x', cacheSource: 'x', cacheExists: true, writable: true }),
      cacheFsImpl: fsImpl,
    });
    expect(env.gpu).toBe(realGpu);
  });

  it('reuses a cached result for the real (non-injected) probe path instead of running the probe again', () => {
    const fsImpl = memoryFs();
    const cachedGpu = { available: true, gpus: [{ index: 0, name: 'cached-gpu' }] };
    const cachedTorch = { torchInstalled: true, cudaAvailable: true };
    writeProbeCache('gpu', cachedGpu, { fsImpl });
    writeProbeCache('torch', cachedTorch, { fsImpl });

    // No deps.detectGpus/detectTorch here — this exercises the real-probe
    // branch, which must consult the cache before shelling out.
    const env = collectEnvironment({
      cacheFsImpl: fsImpl,
      cacheTtlMs: 60_000,
      detectDisk: () => ({ cachePath: '/x', cacheSource: 'x', cacheExists: true, writable: true }),
    });

    expect(env.gpu).toEqual(cachedGpu);
    expect(env.torch).toEqual(cachedTorch);
  });

  it('forces fresh probes when deps.noCache is set, even with a warm cache', () => {
    const fsImpl = memoryFs();
    writeProbeCache('gpu', { available: false, decoy: true }, { fsImpl });
    let probeCalls = 0;
    const freshGpu = { available: true, calls: 0 };
    const env = collectEnvironment({
      noCache: true,
      cacheFsImpl: fsImpl,
      detectGpus: () => { probeCalls += 1; return freshGpu; },
      detectTorch: () => ({ torchInstalled: true }),
      detectDisk: () => ({ cachePath: '/x', cacheSource: 'x', cacheExists: true, writable: true }),
    });
    expect(env.gpu).toBe(freshGpu);
    expect(probeCalls).toBe(1);
  });
});
