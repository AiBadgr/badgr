/** The MVP launch bar's new behaviour: no unapproved first download, the monitor, restore on a failed switch, and `badgr benchmark` in the app. */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSetup } from '../src/setup.js';
import { bottleneck, createCpuMeter } from '../src/monitor.js';
import { benchmarkInApp } from '../src/benchmarkApp.js';
import { announceReady } from '../src/firstRun.js';
import { parseArgs } from '../src/benchmarkCli.js';

const G = 1024 ** 3;
const machine = { memory: { totalBytes: 16 * G, availableBytes: 12 * G, freeBytes: 12 * G }, disk: { freeBytes: 100 * G }, accelerator: 'none', gpus: [], cpu: { cores: 8 } };

describe('first launch', () => {
  const make = (calls) => createSetup({
    runtime: { health: async () => ({ reachable: false }), loadedModels: async () => [], installedModels: async () => [], pull: async () => calls.push('pull'), load: async () => calls.push('load'), request: async () => ({ choices: [1] }) },
    installRuntime: async () => calls.push('runtime'), detect: async () => machine,
    recommend: async () => ({ models: [{ name: 'hf.co/a/b-GGUF:Q4_K_M', sizeBytes: 2 * G, fit: 'fits', installed: false }] }),
  });
  it('proposes a model and downloads nothing, the runtime included', async () => {
    const calls = []; const setup = make(calls);
    await setup.auto({ download: false, propose: true });
    expect(setup.state()).toMatchObject({ phase: 'approval', model: 'hf.co/a/b-GGUF:Q4_K_M', sizeBytes: 2 * G });
    expect(calls).toEqual([]);
  });
  it('an installed model that is too large leads to a proposal for a smaller one, still downloading nothing', async () => {
    const calls = [];
    const setup = createSetup({
      runtime: { health: async () => ({ reachable: true }), loadedModels: async () => [], installedModels: async () => [{ name: 'hf.co/a/big-GGUF:Q4_K_M', sizeBytes: 40 * G }], pull: async () => calls.push('pull'), load: async () => calls.push('load') },
      detect: async () => machine,
      recommend: async () => ({ models: [{ name: 'hf.co/a/small-GGUF:Q2_K', sizeBytes: G, fit: 'tight', installed: false }] }),
    });
    await setup.auto({ download: false, propose: true, last: 'hf.co/a/big-GGUF:Q4_K_M' });
    expect(setup.state()).toMatchObject({ phase: 'approval', model: 'hf.co/a/small-GGUF:Q2_K' });
    expect(calls).toEqual([]);
  });
  it('the terminal says what to press and never starts the download itself', async () => {
    const posted = []; const said = [];
    const fetchImpl = async (url, init) => { if (init?.method === 'POST') posted.push(url); return { json: async () => ({ runtime: { setup: { phase: 'approval', model: 'm', sizeBytes: 2 * G } }, ollama: {} }) }; };
    const r = await announceReady({ base: 'http://x', configDir: '/nowhere', say: (l) => said.push(l), fetchImpl, sleep: async () => {} });
    expect(r).toEqual({ ok: false, error: 'approval' });
    expect(posted).toEqual([]);
    expect(said.join('\n')).toContain('Nothing has been downloaded');
  });
});

describe('the monitor', () => {
  const m = { model: 'm', gpu: 'g', contextLength: 4096, contextUsed: 100, ramUsedBytes: 4 * G, ramTotalBytes: 16 * G, vramUsedBytes: 2 * G, vramTotalBytes: 8 * G, cpuPercent: 10, gpuPercent: 90 };
  it('names one bottleneck from the readings', () => {
    expect(bottleneck({ ...m, model: null })).toBeNull();
    expect(bottleneck(m)).toBe('No bottleneck seen in these readings.');
    expect(bottleneck({ ...m, contextUsed: 3600 })).toMatch(/context is nearly full/);
    expect(bottleneck({ ...m, ramUsedBytes: 15.5 * G })).toMatch(/Memory is nearly full/);
    expect(bottleneck({ ...m, gpu: null })).toMatch(/CPU/);
    expect(bottleneck({ ...m, vramUsedBytes: 7.9 * G })).toMatch(/GPU memory is full/);
  });
  it('measures CPU use between two readings, and nothing from one', () => {
    let n = 0;
    const cpu = createCpuMeter(() => [{ idle: 0, total: 0 }, { idle: 25, total: 100 }][n++]);
    expect(cpu()).toBeNull();
    expect(cpu()).toBe(75);
  });
});

describe('badgr benchmark in the app', () => {
  let dir;
  afterEach(() => dir && fs.rmSync(dir, { recursive: true, force: true }));
  it('opens the Benchmark screen without starting a run, and closes on Ctrl+C', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-app-'));
    const opened = []; const said = []; const calls = []; const abort = new AbortController();
    const app = {
      listen: async () => ({ port: 4321 }), close: async () => { calls.push('close'); }, settings: { get: () => ({ port: 4321 }) },
      benchmark: { start: () => calls.push('start'), setDefaults: (o) => calls.push(['defaults', o.max, o.select, o.download, o.fresh]), cancel: async () => {}, result: () => ({ out: null }) },
    };
    const code = await benchmarkInApp({ max: 7, select: false, download: true, fresh: false, report: () => 'REPORT' }, { configDir: dir, say: (l) => { said.push(l); if (l.includes('Press Ctrl+C')) abort.abort(); }, signal: abort.signal, open: (u) => opened.push(u), createServer: () => app, hasOllama: async () => false });
    expect(code).toBe(0);
    expect(opened).toEqual(['http://127.0.0.1:4321/#benchmark']);
    expect(calls).toEqual([['defaults', 7, false, true, false], 'close']);
    expect(said.join('\n')).toContain('Press "Run benchmark" there');
  });
  it('--no-open keeps it in the terminal', () => {
    expect(parseArgs(['--no-open']).open).toBe(false);
    expect(parseArgs([]).open).toBe(true);
  });
});
