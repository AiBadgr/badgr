/** The memory guard with injected readings, then against the real llama.cpp runtime managing a fake llama-server process. */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMemoryGuard, readMemory, criticalFloorBytes } from '../src/memoryGuard.js';
import { LlamaCppRuntime } from '../src/llamacpp.js';
import { spawnFake } from './helpers/platform.js';

const GIB = 1024 ** 3;
const FAKE_BIN = fileURLToPath(new URL('./helpers/fake-llama-server.mjs', import.meta.url));
const osOf = (platform, free = 8 * GIB) => ({ platform: () => platform, totalmem: () => 16 * GIB, freemem: () => free });
const meminfo = (kb) => async () => `MemTotal: 16000000 kB\nMemAvailable: ${kb} kB\n`;

describe('reading memory', () => {
  it('keeps the floor between 400 MB and 1.5 GB', () => {
    expect(criticalFloorBytes(4 * GIB)).toBe(400 * 1024 ** 2);
    expect(criticalFloorBytes(128 * GIB)).toBe(1.5 * GIB);
  });
  it('tells low from critical on Linux, macOS and Windows', async () => {
    const linux = async (kb) => (await readMemory({ osModule: osOf('linux'), readFile: meminfo(kb) }))?.level ?? null;
    expect([await linux(100000), await linux(900000), await linux(8000000)]).toEqual(['critical', 'low', null]);
    const mac = async (n) => (await readMemory({ osModule: osOf('darwin'), exec: async () => `${n}\n` }))?.level ?? null;
    expect([await mac(4), await mac(2), await mac(1)]).toEqual(['critical', 'low', null]);
    expect((await readMemory({ osModule: osOf('win32', 100 * 1024 ** 2) })).level).toBe('critical');
  });
  it('treats a failed reading as fine', async () => {
    expect(await readMemory({ osModule: osOf('linux'), readFile: async () => { throw new Error('no'); } })).toBeNull();
  });
});

const CRITICAL = { level: 'critical', why: 'only 0.1 GB of memory is left' };
const LOW = { level: 'low', why: 'only 0.9 GB of memory is left' };

describe('guard', () => {
  const runtimeOf = () => ({ current: { name: 'm' }, stopped: [], async stopForMemory(msg) { this.stopped.push(msg); this.current = null; } });
  it('stops the model only after consecutive critical readings', async () => {
    const readings = [CRITICAL, CRITICAL, null, CRITICAL, CRITICAL, CRITICAL];
    const runtime = runtimeOf();
    const guard = createMemoryGuard({ runtime, read: async () => readings.shift() });
    for (let i = 0; i < 5; i += 1) await guard.tick();
    expect(runtime.stopped).toHaveLength(0);
    await guard.tick();
    expect(runtime.stopped[0]).toMatch(/stopped m to protect this computer/);
  });
  it('warns once when memory is low, leaves the model running, and clears when memory recovers', async () => {
    let reading = LOW;
    const alerts = [];
    const runtime = runtimeOf();
    const guard = createMemoryGuard({ runtime, read: async () => reading, alert: (w) => alerts.push(w) });
    for (let i = 0; i < 8; i += 1) await guard.tick();
    expect(guard.status()).toMatchObject({ active: true, why: LOW.why });
    expect(alerts).toHaveLength(1);
    expect(runtime.stopped).toHaveLength(0);
    reading = null;
    for (let i = 0; i < 3; i += 1) await guard.tick();
    expect(guard.status().active).toBe(false);
  });
  it('confirms an alert only while a fresh reading is still low', async () => {
    let reading = LOW;
    const guard = createMemoryGuard({ read: async () => reading, samples: 1 });
    expect(await guard.confirm()).toBe(false);
    await guard.tick();
    expect(await guard.confirm()).toBe(true);
    reading = null;
    expect(await guard.confirm()).toBe(false);
  });
  it('warns when no Badgr model is running at all', async () => {
    const guard = createMemoryGuard({ read: async () => CRITICAL, samples: 1 });
    await guard.tick();
    expect(guard.status().active).toBe(true);
  });
});

describe('with the llama.cpp runtime', () => {
  let rt;
  afterEach(async () => { await rt?.stop(); });
  const install = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-guard-'));
    fs.mkdirSync(path.join(dir, 'models', 'm'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'models', 'm', 'm.gguf'), 'weights');
    fs.writeFileSync(path.join(dir, 'models', 'm', 'm.json'), JSON.stringify({ name: 'm', file: 'm.gguf', sizeBytes: 7 }));
    return new LlamaCppRuntime({ dir, binary: () => FAKE_BIN, spawnImpl: spawnFake, backend: async () => ({ kind: 'cpu', backend: 'CPU', args: [] }), startTimeoutMs: 8000 });
  };

  it('ends the llama-server process, says why, and refuses an immediate restart', async () => {
    rt = install();
    await rt.load('m');
    const child = rt.child;
    const guard = createMemoryGuard({ runtime: rt, read: async () => CRITICAL, samples: 1 });
    await guard.tick();
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    expect(await rt.loadedModels()).toEqual([]);
    expect((await rt.health()).error).toMatch(/to protect this computer/);
    await expect(rt.ensureModel('m')).rejects.toMatchObject({ code: 'too_large' });
    await rt.load('m', { force: true });
    expect(await rt.loadedModels()).toHaveLength(1);
  });

  it('allows a restart once the hold is over', async () => {
    rt = install();
    await rt.load('m');
    await createMemoryGuard({ runtime: rt, read: async () => CRITICAL, samples: 1, cooldownMs: 0 }).tick();
    await rt.load('m');
    expect(await rt.loadedModels()).toHaveLength(1);
  });

  it('cancels a model that is still loading, with the memory reason', async () => {
    rt = install();
    const loading = rt.load('m').catch((e) => e);
    while (!rt.child) await new Promise((r) => setImmediate(r));
    await createMemoryGuard({ runtime: rt, read: async () => CRITICAL, samples: 1 }).tick();
    const e = await loading;
    expect(e.message).toMatch(/to protect this computer/);
    expect(rt.child).toBeNull();
  });
});
