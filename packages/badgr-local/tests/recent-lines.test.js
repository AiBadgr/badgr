/**
 * Paths of the benchmark MVP that the feature tests do not reach: a busy port, choosing models in the terminal, cancelling,
 * approving the first download, the time estimate's limit and the desktop-terminal handoff. No models, network or downloads.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const handoff = vi.hoisted(() => ({ calls: [] }));
vi.mock('node:readline/promises', () => ({ createInterface: () => ({ on: () => {}, question: async () => 'typed', close: () => {} }) }));

import { benchmarkInApp } from '../src/benchmarkApp.js';
import { announceReady } from '../src/firstRun.js';
import { createBenchmarkRun } from '../src/benchmarkRun.js';
import { optimiseMinutes, contextChoices } from '../src/optimise.js';

const dirs = [];
const mk = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-lines-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const fakeApp = (over = {}) => ({
  listen: async () => ({ port: 4321 }), close: async () => {}, settings: { get: () => ({ port: 1 }) },
  benchmark: { setDefaults: () => {}, finished: () => Promise.resolve(), cancel: () => {}, answer: () => {}, view: () => ({ question: null }), result: () => ({ out: { recommendations: {} }, status: 'done', error: null }) },
  ...over,
});
const inApp = (app, extra = {}) => {
  const said = []; const abort = new AbortController();
  return { said, abort, run: () => benchmarkInApp({ report: () => 'REPORT', ...extra.o }, { configDir: mk(), say: (l) => { said.push(l); if (l.includes('Press Ctrl+C')) abort.abort(); }, signal: abort.signal, open: extra.open ?? (() => {}), createServer: () => app, hasOllama: async () => false }) };
};
const busy = () => Object.assign(new Error('in use'), { code: 'EADDRINUSE' });

describe('a busy port', () => {
  it('points at the Badgr Local that is already running', async () => {
    const server = http.createServer((q, r) => r.end(JSON.stringify({ app: 'badgr-local' })));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port; const opened = [];
    const t = inApp(fakeApp({ listen: async () => { throw busy(); }, settings: { get: () => ({ port }) } }), { open: (u) => opened.push(u), o: { max: 5 } });
    expect(await t.run()).toBe(0);
    expect(opened).toEqual([`http://127.0.0.1:${port}/#benchmark`]);
    expect(t.said.join('\n')).toContain('already running');
    expect(t.said.join('\n')).toContain('options were not passed');
    server.close();
  });
  it('uses another port when something else holds it', async () => {
    const app = fakeApp({ listen: async (port) => { if (port === undefined) throw busy(); return { port: 5555 }; } });
    const t = inApp(app);
    await t.run();
    expect(t.said.join('\n')).toContain('http://127.0.0.1:5555/#benchmark');
  });
});

describe('the rest', () => {
  it('cancel stops the run that is going and waits for it', async () => {
    const run = createBenchmarkRun({ configDir: mk(), port: () => 1, deps: ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('stopped')))) });
    expect(run.start()).toBe(true);
    await run.cancel();
    expect(run.result().status).toBe('cancelled');
    expect(run.running()).toBe(false);
  });
  it('a yes in the terminal starts the download once', async () => {
    const posted = []; let asked = 0;
    const fetchImpl = async (url, init) => { if (init?.method === 'POST') posted.push(url); return { json: async () => ({ runtime: { setup: asked && posted.length ? { phase: 'failed', error: 'disk' } : { phase: 'approval', model: 'm' } }, ollama: {} }) }; };
    const r = await announceReady({ base: 'http://x', configDir: mk(), say: () => {}, confirm: async () => { asked += 1; return true; }, fetchImpl, sleep: async () => {} });
    expect(posted.filter((u) => u.includes('/api/setup/auto'))).toHaveLength(1);
    expect([asked, r.error]).toEqual([1, 'disk']);
  });
  it('the time estimate leaves out contexts too slow to check', () => {
    const G = 2 ** 30;
    const roomy = { memory: { totalBytes: 512 * G, availableBytes: 512 * G, freeBytes: 512 * G }, disk: { freeBytes: 512 * G }, accelerator: 'none', gpus: [], cpu: { cores: 8 } };
    const rows = [{ tokensPerSecond: 1, sizeBytes: G }];
    expect(contextChoices(roomy, G).length).toBeGreaterThan(0);
    // At 1 token/s even the shortest longer context is over the reading limit: only the baseline, two KV caches and one batch remain.
    const oneSetting = (12 * 200) / 1 + 30 + (4096 * 0.6) / 6;
    expect(optimiseMinutes(roomy, rows)).toBe(Math.round((oneSetting * 4) / 60));
    // At 100 tokens/s the longer contexts that fit are quick enough to check, and each is added to the estimate.
    const fast = (12 * 200) / 100 + 30 + (4096 * 0.6) / 600;
    const longer = contextChoices(roomy, G).filter((c) => (c * 0.6) / 600 <= 90).reduce((sum, c) => sum + (c * 0.6) / 600 + (12 * 200) / 100 + 30, 0);
    expect(longer).toBeGreaterThan(0);
    expect(optimiseMinutes(roomy, [{ tokensPerSecond: 100, sizeBytes: G }])).toBe(Math.max(1, Math.round((fast * 4 + longer) / 60)));
  });
  it('badgr-local bench is the benchmark command', () => {
    const bin = fileURLToPath(new URL('../bin/badgr-local.js', import.meta.url));
    const r = spawnSync(process.execPath, [bin, 'bench', '--help'], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Usage: badgr benchmark');
  });
  it('a desktop terminal hands over to the screen, with the options', async () => {
    vi.resetModules();
    const handoff = [];
    vi.doMock('../src/benchmarkApp.js', () => ({ benchmarkInApp: async (o) => { handoff.push([o.max, o.open]); return 0; } }));
    const { benchmarkCli } = await import('../src/benchmarkCli.js');
    const before = [process.stdin.isTTY, process.stdout.isTTY];
    const listeners = ['SIGINT', 'SIGTERM'].map((s) => [s, process.listeners(s)]);
    process.stdin.isTTY = process.stdout.isTTY = true;
    try {
      expect(await benchmarkCli(['--max', '5'], { say: () => {}, configDir: mk(), env: { DISPLAY: ':0' } })).toBe(0);
    } finally {
      [process.stdin.isTTY, process.stdout.isTTY] = before;
      for (const [signal, kept] of listeners) for (const l of process.listeners(signal)) if (!kept.includes(l)) process.off(signal, l);
      vi.doUnmock('../src/benchmarkApp.js');
    }
    expect(handoff).toEqual([[5, true]]);
  });
});
