import { describe, it, expect, vi } from 'vitest';
import { parseNvidiaSmi, detectMachine } from '../src/machine.js';
import { byoEligibility, connectNode, disconnectNode } from '../src/byo.js';

const fakeOs = (o = {}) => ({ hostname: () => 'box', platform: () => 'linux', release: () => '6.1', arch: () => 'x64', cpus: () => [{ model: ' Test CPU ' }, { model: 'Test CPU' }], totalmem: () => 32e9, freemem: () => 8e9, ...o });
const smi = '"NVIDIA GeForce RTX 4090", 24564, 1200, 7, 41, 550.54'.replaceAll('"', '');

describe('machine detection', () => {
  it('parses nvidia-smi and turns N/A into null, not zero', () => {
    const [g] = parseNvidiaSmi('NVIDIA L4, 23034, [N/A], [Not Supported], 38, 550.1\n');
    expect(g).toEqual({ name: 'NVIDIA L4', memoryTotalMb: 23034, memoryUsedMb: null, utilizationPercent: null, temperatureC: 38, driverVersion: '550.1', powerW: null, powerLimitW: null });
  });

  it('reads board power in watts, and shows it as unavailable when the GPU does not report it', () => {
    const [a, b] = parseNvidiaSmi('NVIDIA RTX 4090, 24564, 1200, 7, 41, 550.54, 63.42, 450.00\nNVIDIA T4, 15360, 100, 3, 35, 550.54, [N/A], [N/A]\n');
    expect(a).toMatchObject({ powerW: 63.42, powerLimitW: 450 });
    expect(b).toMatchObject({ powerW: null, powerLimitW: null });
  });

  it('reports an NVIDIA machine', async () => {
    const m = await detectMachine({ exec: async () => smi, osModule: fakeOs() });
    expect(m.accelerator).toBe('nvidia');
    expect(m.gpus[0].memoryTotalMb).toBe(24564);
    expect(m.cpu).toEqual({ model: 'Test CPU', cores: 2 });
  });

  it('reports no GPU when nvidia-smi is missing, never a fake one', async () => {
    const m = await detectMachine({ exec: async () => { throw new Error('ENOENT'); }, osModule: fakeOs() });
    expect(m.gpus).toEqual([]);
    expect(m.accelerator).toBe('none');
  });

  it('identifies Apple silicon without calling it an NVIDIA GPU', async () => {
    const m = await detectMachine({ exec: async () => { throw new Error('ENOENT'); }, osModule: fakeOs({ platform: () => 'darwin', arch: () => 'arm64' }) });
    expect(m.accelerator).toBe('apple-silicon');
    expect(m.gpus).toEqual([]);
  });
});

const nvidiaMachine = { hostname: 'My Box!', platform: 'linux', accelerator: 'nvidia', gpus: [{ name: 'RTX 4090' }] };
const execOk = async (file, args) => (file === 'docker' ? '{"nvidia":{},"runc":{}}' : 'badgr 1.0');

describe('BYO eligibility', () => {
  it('is eligible only with Linux, NVIDIA GPU, Docker, NVIDIA runtime and the CLI', async () => {
    const r = await byoEligibility(nvidiaMachine, { exec: execOk });
    expect(r.eligible).toBe(true);
    expect(r.checks.every((c) => c.ok)).toBe(true);
  });

  it('never treats a Mac without an NVIDIA GPU as eligible', async () => {
    const r = await byoEligibility({ hostname: 'mac', platform: 'darwin', accelerator: 'apple-silicon', gpus: [] }, { exec: execOk });
    expect(r.eligible).toBe(false);
    expect(r.hardwareEligible).toBe(false);
    expect(r.checks.find((c) => c.id === 'gpu').ok).toBe(false);
    expect(r.checks.find((c) => c.id === 'os').ok).toBe(false);
  });

  it('is not eligible without an NVIDIA runtime in Docker', async () => {
    const r = await byoEligibility(nvidiaMachine, { exec: async (f) => (f === 'docker' ? '{"runc":{}}' : 'ok') });
    expect(r.eligible).toBe(false);
    expect(r.checks.find((c) => c.id === 'nvidia-runtime').ok).toBe(false);
  });

  it('hardware can be fine while the CLI is missing', async () => {
    const r = await byoEligibility(nvidiaMachine, { exec: async (f) => { if (f === 'badgr') throw new Error('nope'); return '{"nvidia":{}}'; } });
    expect(r.hardwareEligible).toBe(true);
    expect(r.eligible).toBe(false);
  });

  it('reports registration as unavailable locally instead of guessing', async () => {
    const r = await byoEligibility(nvidiaMachine, { exec: execOk });
    expect(r.registration.available).toBe(false);
  });
});

describe('BYO connect and disconnect', () => {
  const fakeSpawn = (code = 0, out = 'connected') => vi.fn(() => {
    const handlers = {};
    const stream = { on: (e, f) => { if (e === 'data') setTimeout(() => f(out), 0); } };
    const child = { stdout: stream, stderr: { on() {} }, kill() {}, on: (e, f) => { handlers[e] = f; if (e === 'close') setTimeout(() => f(code), 5); } };
    return child;
  });

  it('refuses to run the CLI on an ineligible machine', async () => {
    const spawnImpl = fakeSpawn();
    const r = await connectNode({ hostname: 'mac', platform: 'darwin', accelerator: 'apple-silicon', gpus: [] }, { exec: execOk, spawnImpl });
    expect(r.refused).toBe(true);
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it('runs the existing node connect command with a safe name', async () => {
    const spawnImpl = fakeSpawn();
    const r = await connectNode(nvidiaMachine, { exec: execOk, spawnImpl });
    expect(r.ok).toBe(true);
    expect(spawnImpl).toHaveBeenCalledWith('badgr', ['node', 'connect', '--name', 'My-Box-'], expect.any(Object));
  });

  it('rejects a node id that is not a node id', async () => {
    const spawnImpl = fakeSpawn();
    for (const bad of ['', 'rm -rf /', 'node_ok; ls', '../x', undefined]) {
      expect((await disconnectNode(bad, { spawnImpl })).refused).toBe(true);
    }
    expect(spawnImpl).not.toHaveBeenCalled();
    expect((await disconnectNode('node_abc123', { spawnImpl })).ok).toBe(true);
    expect(spawnImpl).toHaveBeenCalledWith('badgr', ['node', 'disconnect', 'node_abc123'], expect.any(Object));
  });
});
