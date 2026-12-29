/**
 * Cross-vendor detection, GPU runtime selection, upgrade and CPU recovery. Operating system readings, downloads and llama-server
 * are stand-ins (no GPU is needed); the detection, installation and fallback code under test is real.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { detectMachine, describeCompute } from '../src/machine.js';
import { parseWindowsAdapters, parseMacAdapters, isIntegrated } from '../src/gpuDetect.js';
import { memoryBudget } from '../src/modelVariants.js';
import { byoEligibility } from '../src/byo.js';
import { hardwareOf } from '../src/taskCheck.js';
import { LlamaCppRuntime } from '../src/llamacpp.js';
import { parseDevices, runtimeBackend, accelLadder, ensureRuntimeBuild, findLlamaServer, managedBinaryPath, pendingLargeRuntime, ACCEL_BUILDS, PINNED_BUILDS, clearGpuFailed, markGpuFailed } from '../src/llamaBinary.js';
import { NO_SHEBANG_EXEC } from './helpers/platform.js';

const GIB = 1024 ** 3;
let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-local-hw-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const osOf = (platform, arch = 'x64') => ({ platform: () => platform, arch: () => arch, release: () => '6', hostname: () => 'box', cpus: () => Array(16).fill({ model: 'AMD Ryzen 7 5800X' }), totalmem: () => 32 * GIB, freemem: () => 20 * GIB });

/** A stand-in for /sys/class/drm: cards = [{vendor, slot, driver, vram}] */
const sysfs = (cards) => ({
  readdir: async () => cards.map((_, i) => `card${i}`),
  readFile: async (f) => {
    const [, i, file] = /card(\d+)\/device\/(\w+)$/.exec(f) ?? [];
    const c = cards[Number(i)];
    const value = { vendor: c?.vendor, uevent: c && `DRIVER=${c.driver}\nPCI_SLOT_NAME=${c.slot}`, mem_info_vram_total: c?.vram, mem_info_vram_used: c?.vram && 0 }[file];
    if (value === undefined || value === null) throw Object.assign(new Error('none'), { code: 'ENOENT' });
    return String(value);
  },
});
const lspci = (rows) => async (file) => {
  if (file === 'lspci') return rows.map(([slot, vendor, device]) => `${slot} "VGA compatible controller" "${vendor}" "${device}" -r00`).join('\n');
  throw new Error('not installed');
};
const linux = (cards, rows = [], acceleration = null) => detectMachine({ osModule: osOf('linux'), exec: lspci(rows), fsImpl: sysfs(cards), readFile: async () => '', acceleration: acceleration && (async () => acceleration) });
const vulkan = (...devices) => ({ kind: 'gpu', backend: 'Vulkan', devices: devices.map((name, i) => ({ id: `Vulkan${i}`, name, totalMb: 16368, freeMb: 16000 })) });

const AMD_6800 = { vendor: '0x1002', slot: '0000:03:00.0', driver: 'amdgpu', vram: 16 * GIB };
const AMD_6800_ROW = ['0000:03:00.0', 'Advanced Micro Devices, Inc. [AMD/ATI]', 'Navi 21 [Radeon RX 6800/6800 XT / 6900 XT]'];
const INTEL_IGPU = { vendor: '0x8086', slot: '0000:00:02.0', driver: 'i915' };

describe('detection', () => {
  it('finds an AMD Radeon RX 6800 XT with its VRAM on Linux and says whether the runtime uses it', async () => {
    const m = await linux([AMD_6800], [AMD_6800_ROW], vulkan('AMD Radeon RX 6800 XT (RADV NAVI21)'));
    expect(m.accelerator).toBe('amd');
    expect(m.gpus).toEqual([expect.objectContaining({ vendor: 'amd', integrated: false, accelerated: true, memoryTotalMb: 16384, driver: 'amdgpu' })]);
    expect(memoryBudget(m).basis).toBe('ram');   // 20 GB of free RAM exceeds 16 GB of VRAM: the larger pool wins
    expect(memoryBudget({ ...m, memory: { totalBytes: 16 * GIB, availableBytes: 8 * GIB } }).basis).toBe('gpu');
    expect(describeCompute(m)).toMatch(/^Runs on: Vulkan with AMD .*16 GB VRAM/);
    expect(hardwareOf(m).gpuMemoryMb).toBe(16384);
  });

  it('keeps a detected GPU the runtime cannot use separate: CPU budget, still named', async () => {
    const m = await linux([AMD_6800], [AMD_6800_ROW], { kind: 'cpu', backend: 'CPU', devices: [] });
    expect(m.gpus[0]).toMatchObject({ vendor: 'amd', accelerated: false });
    expect(memoryBudget(m).basis).toBe('ram');
    expect(describeCompute(m)).toMatch(/^Runs on: CPU\. Detected but not used: AMD/);
    expect(hardwareOf(m).gpu).toBeNull();   // a benchmark is not credited to a card it did not run on
  });

  it('treats Intel built-in graphics as shared memory, and Arc as a card', async () => {
    const igpu = await linux([INTEL_IGPU], [], vulkan('Intel(R) UHD Graphics 770 (ADL-S GT1)'));
    expect(igpu.accelerator).toBe('none');
    expect(igpu.gpus[0]).toMatchObject({ vendor: 'intel', integrated: true, accelerated: true, memoryTotalMb: null, name: 'Intel(R) UHD Graphics 770 (ADL-S GT1)' });
    expect(memoryBudget(igpu).basis).toBe('ram');
    const arc = await linux([{ vendor: '0x8086', slot: '0000:03:00.0', driver: 'xe' }], [], vulkan('Intel(R) Arc(tm) A770 Graphics (DG2)'));
    expect(arc.accelerator).toBe('intel');
    expect(arc.gpus[0]).toMatchObject({ integrated: false, accelerated: true, memoryTotalMb: 16368 });
    expect(isIntegrated({ vendor: 'intel', name: 'Intel(R) Arc(TM) Graphics' })).toBe(true);
  });

  it('lists every GPU of a mixed system, the usable card first', async () => {
    const m = await linux([INTEL_IGPU, AMD_6800], [AMD_6800_ROW], vulkan('AMD Radeon RX 6800 XT (RADV NAVI21)'));
    expect(m.gpus.map((g) => [g.vendor, g.accelerated])).toEqual([['amd', true], ['intel', false]]);
  });

  it('reports a CPU-only computer, and an NVIDIA card whose driver is not working', async () => {
    const cpuOnly = await linux([], []);
    expect(cpuOnly).toMatchObject({ gpus: [], accelerator: 'none', cpu: { cores: 16 }, arch: 'x64' });
    const noDriver = await linux([{ vendor: '0x10de', slot: '0000:01:00.0', driver: 'nouveau' }]);
    expect(noDriver.accelerator).toBe('none');
    expect(noDriver.gpus[0]).toMatchObject({ vendor: 'nvidia' });
    const byo = await byoEligibility(noDriver, { exec: async () => { throw new Error('no'); } });
    expect(byo.checks.find((c) => c.id === 'gpu')).toMatchObject({ ok: false, detail: expect.stringMatching(/detected, but its NVIDIA driver is not working/) });
  });

  it('reads Windows adapters with 64 bit memory sizes and skips virtual ones', () => {
    const list = parseWindowsAdapters(JSON.stringify({
      controllers: [
        { Name: 'AMD Radeon RX 6800 XT', PNPDeviceID: 'PCI\\VEN_1002&DEV_73BF', DriverVersion: '31.0' },
        { Name: 'Intel(R) UHD Graphics 770', PNPDeviceID: 'PCI\\VEN_8086&DEV_4680' },
        { Name: 'Microsoft Basic Display Adapter', PNPDeviceID: 'ROOT\\BASIC' },
      ],
      memory: { name: 'AMD Radeon RX 6800 XT', bytes: 16 * GIB },
    }));
    expect(list.map((g) => [g.vendor, g.integrated, g.memoryTotalMb])).toEqual([['amd', false, 16384], ['intel', true, null]]);
  });

  it('reads Apple silicon as unified memory', async () => {
    const profile = JSON.stringify({ SPDisplaysDataType: [{ sppci_model: 'Apple M3 Pro', spdisplays_vendor: 'sppci_vendor_Apple' }] });
    expect(parseMacAdapters(profile)[0]).toMatchObject({ vendor: 'apple', integrated: true, memoryTotalMb: null });
    const m = await detectMachine({ osModule: osOf('darwin', 'arm64'), exec: async (f) => (f.endsWith('system_profiler') ? profile : ''), acceleration: async () => ({ kind: 'gpu', backend: 'Metal', devices: [{ id: 'MTL0', name: 'Apple M3 Pro' }] }) });
    expect(m).toMatchObject({ accelerator: 'apple-silicon', backend: 'Metal', memory: { unified: true }, gpus: [{ accelerated: true }] });
    expect(memoryBudget(m).basis).toBe('unified');
  });
});

describe('runtime selection', () => {
  const list = (...lines) => async () => `Available devices:\n${lines.map((l) => `  ${l}`).join('\n')}\n`;

  it('reads the devices llama-server lists, ignoring CPU, BLAS and software renderers', () => {
    expect(parseDevices('Available devices:\n  CUDA0: NVIDIA GeForce RTX 4090 (24564 MiB, 23000 MiB free)\n')).toEqual([{ id: 'CUDA0', backend: 'CUDA', name: 'NVIDIA GeForce RTX 4090', totalMb: 24564, freeMb: 23000 }]);
    expect(parseDevices('Available devices:\n  BLAS: Accelerate\n  Vulkan0: llvmpipe (LLVM 20.1.2, 256 bits) (16087 MiB, 15461 MiB free)\n')).toEqual([]);
    expect(parseDevices('Available devices:\n  (none)\n')).toEqual([]);
  });

  it('uses the card, not the built-in graphics, when both are listed', async () => {
    const r = await runtimeBackend('mixed-bin', { exec: list('Vulkan0: Intel(R) UHD Graphics 770 (ADL-S GT1) (15000 MiB, 14000 MiB free)', 'Vulkan1: AMD Radeon RX 6800 XT (RADV NAVI21) (16368 MiB, 16000 MiB free)') });
    expect(r).toMatchObject({ kind: 'gpu', backend: 'Vulkan', args: ['--device', 'Vulkan1'] });
  });

  it('offers CUDA only for Windows NVIDIA with a new enough driver, Vulkan for any GPU, nothing without one', () => {
    const ladder = (platform, ...gpus) => accelLadder({ platform, arch: 'x64', gpus }).map((e) => e.backend);
    expect(ladder('win32', { vendor: 'nvidia', driverVersion: '560.94' })).toEqual(['cuda', 'vulkan']);
    expect(ladder('win32', { vendor: 'nvidia', driverVersion: '528.02' })).toEqual(['vulkan']);
    expect(ladder('win32', { vendor: 'amd' })).toEqual(['vulkan']);
    expect(ladder('linux', { vendor: 'nvidia', driverVersion: '560.35' })).toEqual(['vulkan']);
    expect(ladder('linux', { vendor: 'intel' })).toEqual(['vulkan']);
    expect(ladder('linux')).toEqual([]);
    expect(ladder('darwin', { vendor: 'apple' })).toEqual([]);   // the base macOS build already has Metal
    for (const b of [...Object.values(PINNED_BUILDS), ...Object.values(ACCEL_BUILDS).flat().flatMap((e) => [e, ...(e.extra ?? [])])]) expect(b.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe.skipIf(NO_SHEBANG_EXEC)('installing and upgrading the managed runtime', () => {
  /** A real .tar.gz holding a llama-server script that lists the given devices. */
  const archive = (name, devices) => {
    const src = fs.mkdtempSync(path.join(dir, 'src-'));
    fs.writeFileSync(path.join(src, 'llama-server'), `#!/bin/sh\necho "Available devices:"\n${devices.map((d) => `echo "  ${d}"`).join('\n')}\n`, { mode: 0o755 });
    spawnSync('tar', ['-czf', path.join(dir, name), '-C', src, 'llama-server']);
    const bytes = fs.readFileSync(path.join(dir, name));
    return { name, url: `https://example.test/${name}`, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  };
  const serve = async (url) => new Response(fs.readFileSync(path.join(dir, url.split('/').pop())), { status: 200 });
  const gpus = [{ vendor: 'amd', name: 'AMD Radeon RX 6800 XT' }];
  const run = (over) => ensureRuntimeBuild({ dir, gpus, env: { PATH: '' }, platform: 'linux', arch: 'x64', fetchImpl: serve, ...over });
  const cpuBuild = () => ({ 'linux-x64': archive('cpu.tar.gz', ['(none)']) });
  const vk = (devices) => ({ 'linux-x64': [{ backend: 'vulkan', bytes: 1, ...archive('vk.tar.gz', devices) }] });
  const installCpuOnly = () => run({ gpus: [], builds: cpuBuild(), accelBuilds: {} });

  it('adds a GPU build to an existing CPU-only install and keeps the CPU build', async () => {
    await installCpuOnly();
    expect(findLlamaServer({ dir, env: { PATH: '' }, platform: 'linux' })).toBe(managedBinaryPath(dir, 'linux'));
    const r = await run({ accelBuilds: vk(['Vulkan0: AMD Radeon RX 6800 XT (16368 MiB, 16000 MiB free)']) });
    expect(r).toMatchObject({ ok: true, backend: 'Vulkan', path: managedBinaryPath(dir, 'linux', 'vulkan') });
    expect(findLlamaServer({ dir, env: { PATH: '' }, platform: 'linux' })).toBe(r.path);
    expect(fs.existsSync(managedBinaryPath(dir, 'linux'))).toBe(true);
    markGpuFailed(r.path, 'test');   // a GPU build that fails to start is passed over for the CPU build
    expect(findLlamaServer({ dir, env: { PATH: '' }, platform: 'linux' })).toBe(managedBinaryPath(dir, 'linux'));
    clearGpuFailed(r.path);
  });

  it('stays on the CPU build when the driver is missing, and says so', async () => {
    await installCpuOnly();
    const r = await run({ accelBuilds: vk(['(none)']), retryDelayMs: 0 });
    expect(r.note).toMatch(/no usable GPU.*driver/);
    expect(r.path).toBe(managedBinaryPath(dir, 'linux'));
  });

  it('asks again once when the first launch of a new GPU build lists nothing, and uses the GPU if the second works', async () => {
    await installCpuOnly();
    const good = 'Available devices:\n  Vulkan0: AMD Radeon RX 6800 XT (16368 MiB, 16000 MiB free)\n';
    let asked = 0;
    const exec = async () => { asked += 1; if (asked === 1) throw new Error('first launch blocked'); return good; };
    const r = await run({ accelBuilds: vk(['(none)']), exec, retryDelayMs: 0 });
    expect(asked).toBe(2);
    expect(r).toMatchObject({ ok: true, backend: 'Vulkan', note: null });
    expect(JSON.parse(fs.readFileSync(path.join(path.dirname(r.path), 'badgr-gpu.json'), 'utf8')).usable).toBe(true);
  });

  it('keeps the working install when a GPU download does not match its pin', async () => {
    await installCpuOnly();
    const bad = vk(['(none)']);
    bad['linux-x64'][0].sha256 = '0'.repeat(64);
    const r = await run({ accelBuilds: bad });
    expect(r).toMatchObject({ ok: true, path: managedBinaryPath(dir, 'linux') });
    expect(r.note).toMatch(/pinned checksum/);
    expect(fs.existsSync(managedBinaryPath(dir, 'linux', 'vulkan'))).toBe(false);
  });

  it('downloads a large build only with approval, and leaves a user-provided llama-server alone', async () => {
    await installCpuOnly();
    const large = { 'linux-x64': [{ backend: 'cuda', large: true, vendor: 'amd', bytes: 7, ...archive('big.tar.gz', ['CUDA0: x']) }] };
    expect(pendingLargeRuntime({ dir, gpus, platform: 'linux', arch: 'x64', accelBuilds: large })).toBe(7);
    expect((await run({ accelBuilds: large })).path).toBe(managedBinaryPath(dir, 'linux'));
    expect((await run({ accelBuilds: large, approveLarge: async () => true })).backend).toBe('CUDA');
    const own = path.join(dir, 'own-llama');
    fs.writeFileSync(own, '');
    expect(await run({ env: { BADGR_LLAMA_SERVER: own }, fetchImpl: async () => { throw new Error('must not download'); } })).toMatchObject({ path: own });
  });
});

describe.skipIf(NO_SHEBANG_EXEC)('a GPU that cannot start the model', () => {
  const FAKE = new URL('./helpers/fake-llama-server.mjs', import.meta.url).pathname;
  const runtimeWith = (script, planned) => {
    const modelDir = path.join(dir, 'models', 'm');
    fs.mkdirSync(modelDir, { recursive: true });
    fs.writeFileSync(path.join(modelDir, 'a.gguf'), 'x');
    fs.writeFileSync(path.join(modelDir, 'a.json'), JSON.stringify({ name: 'a', file: 'a.gguf', sizeBytes: 1 }));
    const bin = path.join(dir, 'llama-server');
    fs.writeFileSync(bin, `#!/bin/sh\ncase "$*" in *"--list-devices"*) echo "Available devices:"; echo "  Vulkan0: AMD Radeon RX 6800 XT (16368 MiB, 16000 MiB free)"; exit 0;; esac\n${script}\nexec "${process.execPath}" "${FAKE}" "$@"\n`, { mode: 0o755 });
    const rt = new LlamaCppRuntime({ dir, binary: () => bin, startTimeoutMs: 8000 });
    rt.setPlanner(async () => { planned.push((await runtimeBackend(bin)).kind); return { fit: 'fits', contextTokens: 2048, gpuLayers: 99 }; });
    return { rt, bin };
  };

  it('recovers on the CPU, plans memory again for it and reports the backend in use', async () => {
    const planned = [];
    const { rt, bin } = runtimeWith('case "$*" in *"--device none"*) ;; *) echo "vk device lost" >&2; exit 1;; esac', planned);
    await rt.load('a');
    expect(planned).toEqual(['gpu', 'cpu']);
    expect((await rt.loadedModels())[0].backend).toBe('CPU');
    expect((await runtimeBackend(bin)).note).toMatch(/GPU acceleration failed to start.*Vulkan/);
    await rt.stop();
    clearGpuFailed(bin);
  });

  it('does not blame the GPU when the model also fails on the CPU', async () => {
    const { rt, bin } = runtimeWith('echo "bad model file" >&2; exit 1', []);
    await expect(rt.load('a')).rejects.toThrow(/bad model file/);
    expect((await runtimeBackend(bin)).kind).toBe('gpu');
  });
});
