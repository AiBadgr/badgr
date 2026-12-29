/**
 * Zero-configuration onboarding, scenario by scenario. Mocked: Hugging Face (listing and download) and the llama-server binary
 * (a real child process that speaks llama-server's HTTP API). NOT mocked: the gateway, the setup job, the memory planner, the
 * recommender, the download/resume/verify code, process start and stop, settings and the dashboard routes. These prove Badgr's
 * decisions and recovery; they do not prove real llama.cpp or real models (see the PR record for the real run).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { createLocalServer } from '../src/server.js';
import { LlamaCppRuntime } from '../src/llamacpp.js';
import { launchModel } from '../src/launch.js';
import { recommendModels } from '../src/recommend.js';
import { planModel, preferredParams } from '../src/modelVariants.js';
import { detectDiskFree } from '../src/machine.js';
import { parseListDevices, detectAcceleration } from '../src/llamaBinary.js';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { NO_SHEBANG_EXEC, spawnFake } from './helpers/platform.js';

const FAKE_BIN = fileURLToPath(new URL('./helpers/fake-llama-server.mjs', import.meta.url));
const BIN_ENTRY = fileURLToPath(new URL('../bin/badgr-local.js', import.meta.url));
const GiB = 1024 ** 3;
const mk = (over = {}) => ({ hostname: 'box', platform: 'linux', release: '6', arch: 'x64', cpu: { model: 'cpu', cores: 8 }, memory: { totalBytes: 16 * GiB, freeBytes: 12 * GiB, availableBytes: 12 * GiB }, disk: { freeBytes: 200 * GiB }, gpus: [], accelerator: 'none', ...over });

const TINY = { repo: 'acme/tiny-GGUF', file: 'tiny-Q4_K_M.gguf', buf: Buffer.alloc(400000, 1), params: 0.5 };
const BIG = { repo: 'acme/big-GGUF', file: 'big-Q4_K_M.gguf', buf: Buffer.alloc(600000, 2), params: 3 };
const nameOf = (m) => `hf.co/${m.repo}:Q4_K_M`;
const CANDIDATES = [{ repo: BIG.repo, title: 'Big', params: BIG.params }, { repo: TINY.repo, title: 'Tiny', params: TINY.params }];
const shaOf = (b) => crypto.createHash('sha256').update(b).digest('hex');

let dir, rt, app, base, hubDown, interruptAfter, hubCalls, resumed, spawns, machine, binaryPresent, failWhen;
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const mgmt = (p, { method = 'GET', body } = {}) => fetch(base + p, { method, headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
const overview = async () => (await mgmt('/api/overview')).json();
const until = async (pred, ms = 15000) => { const t = Date.now(); for (;;) { const o = await overview(); if (pred(o)) return o; if (Date.now() - t > ms) throw new Error(`timed out; ${JSON.stringify(o.runtime.setup)}`); await new Promise((r) => setTimeout(r, 25)); } };
const settled = (o) => ['ready', 'failed'].includes(o.runtime.setup.phase);

/** A fake Hugging Face that serves the given models; sizes in the listing are the real file sizes unless `listed` overrides them. */
function fakeHub(models, listed = {}) {
  return async (url, init = {}) => {
    hubCalls.push(String(url));
    if (hubDown) throw new Error('offline');
    const u = String(url);
    if (u.includes('/api/models/')) {
      const repo = decodeURIComponent(u.split('/api/models/')[1].split('?')[0]);
      const m = models.find((x) => x.repo === repo);
      if (listed[repo]) return Response.json({ siblings: [{ rfilename: listed[repo].file, size: listed[repo].size }] });
      return m ? Response.json({ siblings: [{ rfilename: m.file, size: m.buf.length }] }) : new Response('no', { status: 404 });
    }
    if (u.includes('/resolve/main/')) {
      const m = models.find((x) => u.includes(`/${x.repo}/resolve/`));
      if (!m) return new Response('no', { status: 404 });
      const range = /bytes=(\d+)-/.exec(init.headers?.range ?? '');
      if (range) resumed += 1;
      const slice = m.buf.subarray(range ? Number(range[1]) : 0);
      const cut = interruptAfter && !range ? interruptAfter : null;
      let step = 0;
      const body = new ReadableStream({ async pull(c) { await new Promise((r) => setTimeout(r, 10)); if (step === 0) { step = 1; c.enqueue(slice.subarray(0, Math.min(slice.length, cut ?? 100000))); if (cut) return; return; } if (cut) return c.error(new Error('connection lost')); if (step === 1) { step = 2; c.enqueue(slice.subarray(100000)); } c.close(); } });
      return new Response(body, { status: range ? 206 : 200, headers: { 'x-linked-etag': `"${shaOf(m.buf)}"`, 'content-length': String(slice.length) } });
    }
    return new Response('no', { status: 404 });
  };
}

/** The start of a computer that has never run Badgr: no runtime, no model. `autoStart` is the one-command launch. */
async function boot({ models = [TINY, BIG], listed, installed = false, autoStart = true, candidates = CANDIDATES, settingsPatch = null, uncensored = false, search = null } = {}) {
  binaryPresent = installed;
  const files = fakeHub(models, listed);
  // FAKE Hugging Face search, used only by uncensored mode. `search` of 'down' fails it; the model files stay reachable.
  const hub = async (url, init) => {
    if (!String(url).includes('/api/models?')) return files(url, init);
    if (search === 'down') throw new Error('offline');
    return Response.json(search ?? []);
  };
  const spawnImpl = (bin, args, opts) => {
    spawns.push(args);
    if (failWhen && failWhen(args)) return spawn(process.execPath, ['-e', 'process.stderr.write("out of memory"); process.exit(9)'], opts);
    return spawnFake(bin, args, opts);
  };
  rt = new LlamaCppRuntime({ dir, binary: () => (binaryPresent ? FAKE_BIN : null), fetchImpl: hub, spawnImpl, startTimeoutMs: 8000 });
  if (settingsPatch) fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settingsPatch));
  app = createLocalServer({ configDir: dir, ollama: rt, detect: async () => machine, registryFetch: hub, recommendCandidates: candidates, uncensored, installRuntime: async () => { binaryPresent = true; }, autoStart, hostedFetch: async () => { throw new Error('offline'); } });
  base = `http://127.0.0.1:${(await app.listen(0)).port}`;
  if (autoStart) await pressDownload();
}
/** A first launch only proposes; this is the person pressing "Download and start". Anything already on disk starts by itself. */
async function pressDownload() {
  const o = await until((x) => settled(x) || x.runtime.setup.phase === 'approval');
  if (o.runtime.setup.phase !== 'approval') return;
  expect(hubCalls.filter((u) => u.includes('/resolve/'))).toHaveLength(0);
  await mgmt('/api/setup/auto', { method: 'POST' });
}
const stopApp = async () => { await rt?.stop(); await app?.close(); app = null; };
const key = async () => (await (await mgmt('/api/clients', { method: 'POST', body: { label: 'App' } })).json()).key;
const chat = (k, model) => fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' }, body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }) });
const modelsDir = () => path.join(dir, 'models');

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-local-zc-')); fs.writeFileSync(path.join(dir, 'capabilities.json'), '{}'); hubDown = false; interruptAfter = null; hubCalls = []; resumed = 0; spawns = []; machine = mk(); failWhen = null; });
afterEach(async () => { await stopApp(); fs.rmSync(dir, { recursive: true, force: true }); });   // the folder holds model files, so it must not be left behind

describe('1. clean machine, no runtime, no model, no Ollama: opening Badgr sets everything up', () => {
  it('detects the computer, installs the runtime, downloads the model, starts and verifies it, then the API answers', async () => {
    await boot();
    const fin = await until(settled);
    expect(fin.runtime.setup.phase).toBe('ready');
    expect(fin.runtime).toMatchObject({ stage: 'ready', apiReady: true, installed: true, modelRunning: true });
    expect(fin.runtime.setup.hardware).toMatchObject({ ramBytes: 16 * GiB });
    expect(fin.runtime.setup.model).toBe(nameOf(BIG));                                  // 16 GB prefers the 3-7B band
    expect(JSON.stringify(fin.runtime)).not.toMatch(/ollama/i);
    const r = await chat(await key(), nameOf(BIG));
    expect(r.status).toBe(200);
    expect((await mgmt('/api/settings')).status).toBe(200);
  });
  it('remembers the model that worked and never turns on paid cloud by itself (only the free hosted search fallback is on)', async () => {
    await boot();
    await until(settled);
    const body = await (await mgmt('/api/settings')).json();
    const s = body.settings ?? body;
    expect(s.lastWorkingModel).toBe(nameOf(BIG));
    expect(s.fallback.enabled).toBe(false);
    expect(s.features.cloudBackup).toBe(false);
    expect(s.hosted.enabled).toBe(true);   // the free web search/read fallback, on by default with no approval step
    expect(hubCalls.every((u) => /^https:\/\/huggingface\.co\//.test(u))).toBe(true);   // the only host it contacted
  });
  it('starts llama-server with a context sized to the computer and a single slot', async () => {
    // 8 GB with 1.4 GB free: after the OS reserve about 0.4 GB is usable, so neither 16384 nor 8192 fits comfortably but 4096 does.
    machine = mk({ memory: { totalBytes: 8 * GiB, freeBytes: 1.4 * GiB, availableBytes: 1.4 * GiB } });
    await boot({ models: [TINY], candidates: [CANDIDATES[1]] });
    await until(settled);
    const args = spawns[0];
    expect(args[args.indexOf('-c') + 1]).toBe('4096');
    expect(args[args.indexOf('-np') + 1]).toBe('1');
    expect(args).not.toContain('--tools');
  });
});

describe('2/3/4. the model follows what is free right now (selection)', () => {
  const sized = (params, gb) => ({ repo: `x/m${params}-GGUF`, params, gb });
  const LADDER = [sized(70, 42.5), sized(32, 19.9), sized(14, 9), sized(7, 4.7), sized(3, 2.1), sized(1.5, 1.1), sized(0.5, 0.5)];
  const hub = (ladder) => async (u) => { const m = ladder.find((x) => String(u).includes(`/${x.repo}?`)); return m ? Response.json({ siblings: [{ rfilename: 'm-Q4_K_M.gguf', size: Math.round(m.gb * 1e9) }] }) : new Response('no', { status: 404 }); };
  const pick = async (m, ladder = LADDER) => (await recommendModels({ machine: m, fetchImpl: hub(ladder), candidates: ladder.map((x) => ({ repo: x.repo, title: `${x.params}B`, params: x.params })) })).models;

  it('the size table: 4, 8, 16, 32, 64 and 128 GB prefer 0.5-1B, 1-3B, 3-7B, 7-14B, 14-32B and 32-70B', () => {
    expect([4, 8, 16, 32, 64, 128].map((g) => preferredParams(g * GiB))).toEqual([{ min: 0.5, max: 1 }, { min: 1, max: 3 }, { min: 3, max: 7 }, { min: 7, max: 14 }, { min: 14, max: 32 }, { min: 32, max: 70 }]);
  });
  it('a busy 8 GB Mac gets the lightweight model, never a 7B it cannot run', async () => {
    const busyMac = mk({ platform: 'darwin', arch: 'arm64', accelerator: 'apple-silicon', memory: { totalBytes: 8 * GiB, freeBytes: 0.2 * GiB, availableBytes: 3 * GiB } });
    const models = await pick(busyMac);
    expect(models[0].params).toBeLessThanOrEqual(1.5);
    expect(models.some((m) => m.params >= 7)).toBe(false);
    const idleMac = { ...busyMac, memory: { totalBytes: 8 * GiB, freeBytes: 6 * GiB, availableBytes: 6 * GiB } };
    expect((await pick(idleMac))[0].params).toBe(3);                                  // the same Mac, idle: the 1-3B band, its largest
  });
  it('2. Windows with little RAM available is treated by what is free, not what is installed', async () => {
    const win = mk({ platform: 'win32', memory: { totalBytes: 16 * GiB, freeBytes: 2.4 * GiB, availableBytes: 2.4 * GiB } });
    const models = await pick(win);
    expect(models.every((m) => m.params <= 1.5)).toBe(true);
    expect(planModel(win, 4.7e9).fit).toBe('too_large');
  });
  it('3. an NVIDIA card another app is using: free VRAM, not total VRAM', async () => {
    const free = mk({ accelerator: 'nvidia', runtimeAcceleration: 'gpu', gpus: [{ name: 'RTX', memoryTotalMb: 12288, memoryUsedMb: 0 }], memory: { totalBytes: 6 * GiB, freeBytes: 2 * GiB, availableBytes: 2 * GiB } });
    const used = { ...free, gpus: [{ name: 'RTX', memoryTotalMb: 12288, memoryUsedMb: 10240 }] };
    expect((await pick(free))[0].params).toBeGreaterThanOrEqual(3);
    expect((await pick(used)).every((m) => m.params <= 1.5)).toBe(true);
  });
  it('4. a 128 GB workstation reaches the 32-70B band; the default download allowance is what holds it back, and says so', async () => {
    const big = mk({ memory: { totalBytes: 128 * GiB, freeBytes: 100 * GiB, availableBytes: 100 * GiB } });
    expect((await pick(big))[0].params).toBe(70);
    machine = big;
    const chosen = [{ repo: 'x/m70-GGUF', file: 'm-Q4_K_M.gguf', buf: Buffer.alloc(300000, 5), params: 70 }, { repo: 'x/m14-GGUF', file: 'm-Q4_K_M.gguf', buf: Buffer.alloc(200000, 6), params: 14 }];
    await boot({ models: chosen, candidates: chosen.map((m) => ({ repo: m.repo, title: `${m.params}B`, params: m.params })), listed: { 'x/m70-GGUF': { file: 'm-Q4_K_M.gguf', size: 42.5e9 }, 'x/m14-GGUF': { file: 'm-Q4_K_M.gguf', size: 200000 } } });
    const fin = await until(settled);
    expect(fin.runtime.setup.model).toBe('hf.co/x/m14-GGUF:Q4_K_M');                  // 42 GB is over the 10 GB allowance, so the 14B is used
    expect(fin.runtime.setup.allowanceBytes).toBe(10 * GiB);
  });
  it('the download allowance can be raised in settings', async () => {
    machine = mk({ memory: { totalBytes: 128 * GiB, freeBytes: 100 * GiB, availableBytes: 100 * GiB } });
    const m70 = { repo: 'x/m70-GGUF', file: 'm-Q4_K_M.gguf', buf: Buffer.alloc(300000, 5), params: 70 };
    await boot({ models: [m70], candidates: [{ repo: m70.repo, title: '70B', params: 70 }], listed: { 'x/m70-GGUF': { file: 'm-Q4_K_M.gguf', size: 300000 } }, settingsPatch: { autoDownloadLimitGb: 50 } });
    expect((await until(settled)).runtime.setup.model).toBe('hf.co/x/m70-GGUF:Q4_K_M');
  });
  it('no model fits: it says why instead of forcing one', async () => {
    machine = mk({ memory: { totalBytes: 8 * GiB, freeBytes: 0.1 * GiB, availableBytes: 0.1 * GiB } });
    await boot({ models: [TINY], candidates: [CANDIDATES[1]], listed: { 'acme/tiny-GGUF': { file: TINY.file, size: 2 * GiB } } });
    const fin = await until(settled);
    expect(fin.runtime.setup).toMatchObject({ phase: 'failed' });
    expect(fin.runtime.setup.error).toMatch(/close some apps/i);
    expect(hubCalls.filter((u) => u.includes('/resolve/'))).toHaveLength(0);
  });
});

describe('5. a model downloaded earlier that is too large for now', () => {
  /** A sparse 20 GB file: it reports its real size to the runtime without using the disk. */
  const plantOversized = () => {
    const d = path.join(modelsDir(), 'acme_huge-GGUF'); fs.mkdirSync(d, { recursive: true });
    const f = path.join(d, 'huge-Q4_K_M.gguf'); fs.closeSync(fs.openSync(f, 'w'));
    // Linux and macOS make a longer empty file sparse by themselves; on Windows it must be marked sparse first, or the 20 GB is really written.
    if (process.platform === 'win32') execFileSync('fsutil', ['sparse', 'setflag', f]);
    fs.truncateSync(f, 20e9);
    fs.writeFileSync(path.join(d, 'huge-Q4_K_M.json'), JSON.stringify({ name: 'hf.co/acme/huge-GGUF:Q4_K_M', repo: 'acme/huge-GGUF', quant: 'Q4_K_M', file: 'huge-Q4_K_M.gguf', sizeBytes: 20e9, downloadedAt: new Date().toISOString() }));
    return 'hf.co/acme/huge-GGUF:Q4_K_M';
  };
  it('is not started, in the gateway or by launch, and a smaller model is set up instead', async () => {
    const huge = plantOversized();
    await boot({ installed: true, autoStart: false });
    const r = await mgmt(`/api/models/${encodeURIComponent(huge)}/load`, { method: 'POST' });
    expect(r.status).toBe(409);
    expect((await r.json()).error).toMatch(/free right now|smaller/i);
    expect(spawns).toHaveLength(0);                                                    // nothing was started
    await expect(launchModel({ model: huge, configDir: dir, port: await freePort(), llama: rt, registryFetch: fakeHub([]), detect: async () => machine, ollama: { never: true } })).rejects.toMatchObject({ code: 'model_too_large' });
    expect(spawns).toHaveLength(0);
    expect((await mgmt('/api/setup/auto', { method: 'POST' })).status).toBe(202);
    const fin = await until(settled);
    expect(fin.runtime.setup.phase).toBe('ready');
    expect(fin.runtime.activeModel).not.toBe(huge);
  });
  it('an advanced user can still start it on purpose', async () => {
    const huge = plantOversized();
    await boot({ installed: true, autoStart: false });
    const r = await mgmt(`/api/models/${encodeURIComponent(huge)}/load`, { method: 'POST', body: { force: true } });
    expect(r.status).toBe(200);
    expect(spawns).toHaveLength(1);
  });
});

describe('6. restart with a compatible model on disk and no internet', () => {
  it('restores the last working model without a single network request', async () => {
    await boot();
    await until(settled);
    const first = (await overview()).runtime.activeModel;
    await stopApp();
    hubDown = true; hubCalls = []; spawns = [];
    await boot({ installed: true });
    const fin = await until(settled);
    expect(fin.runtime).toMatchObject({ stage: 'ready', apiReady: true, activeModel: first });
    expect(hubCalls).toHaveLength(0);                                                   // not one request went out
    expect(spawns).toHaveLength(1);
    expect(fin.runtime.setup.step).toBeNull();
  });
  it('a restart never downloads: with the model deleted it asks the user instead of fetching again', async () => {
    await boot();
    await until(settled);
    const name = (await overview()).runtime.activeModel;
    await stopApp();
    fs.rmSync(modelsDir(), { recursive: true, force: true });
    hubCalls = [];
    await boot({ installed: true });
    const fin = await until(settled);
    expect(fin.runtime.setup.phase).toBe('failed');
    expect(hubCalls.filter((u) => u.includes('/resolve/'))).toHaveLength(0);
    expect(name).toBeTruthy();
  });
});

describe('7. an interrupted download', () => {
  it('resumes from the bytes already on disk and finishes by itself', async () => {
    interruptAfter = 150000;
    await boot({ models: [TINY], candidates: [CANDIDATES[1]] });
    const fin = await until(settled);
    expect(fin.runtime.setup.phase).toBe('ready');
    expect(resumed).toBeGreaterThanOrEqual(1);                                          // a ranged request continued the file
    expect(fin.runtime.failedDownload).toBeNull();
    expect((await chat(await key(), nameOf(TINY))).status).toBe(200);
  });
  it('a connection that never comes back stops after a bounded number of tries and keeps the partial file', async () => {
    const hub = fakeHub([TINY]);
    let fetches = 0;
    const flaky = async (u, init) => { if (String(u).includes('/resolve/')) { fetches += 1; throw new Error('down'); } return hub(u, init); };
    binaryPresent = true;
    rt = new LlamaCppRuntime({ dir, binary: () => FAKE_BIN, spawnImpl: spawnFake, fetchImpl: flaky, startTimeoutMs: 8000 });
    app = createLocalServer({ configDir: dir, ollama: rt, detect: async () => machine, registryFetch: flaky, recommendCandidates: [CANDIDATES[1]], autoStart: true });
    base = `http://127.0.0.1:${(await app.listen(0)).port}`;
    await pressDownload();
    const fin = await until(settled, 20000);
    expect(fin.runtime.setup.phase).toBe('failed');
    expect(fin.runtime.setup.error).toMatch(/interrupted|connection/i);
    expect(fetches).toBe(3);                                                            // first try plus two resumes, never more
  });
});

describe('8. a model that will not start', () => {
  it('falls back to the next smaller model, removes the file it cannot run, and never tries more than three', async () => {
    failWhen = (args) => args.join(' ').includes('big-Q4_K_M');
    await boot();
    const fin = await until(settled);
    expect(fin.runtime.setup).toMatchObject({ phase: 'ready', model: nameOf(TINY), switchedToSmaller: true });
    expect(fin.runtime.activeModel).toBe(nameOf(TINY));
    expect(spawns.length).toBeLessThanOrEqual(3);
    expect((await rt.installedModels()).map((m) => m.name)).toEqual([nameOf(TINY)]);    // the big file was not kept
    expect(hubCalls.filter((u) => u.includes('/resolve/'))).toHaveLength(2);            // one download of each, never a repeat
  });
  it('gives up with a plain message when nothing starts', async () => {
    failWhen = () => true;
    await boot();
    const fin = await until(settled);
    expect(fin.runtime.setup.phase).toBe('failed');
    expect(fin.runtime.setup.error).toMatch(/No model could be started/);
    expect(spawns.length).toBeLessThanOrEqual(3);
  });
});

describe('9. not enough disk space', () => {
  it('is checked before anything is downloaded', async () => {
    machine = mk({ disk: { freeBytes: 100 * 1024 * 1024 } });
    await boot();
    const fin = await until(settled);
    expect(fin.runtime.setup.phase).toBe('failed');
    expect(fin.runtime.setup.error).toMatch(/free disk space/i);
    expect(hubCalls.filter((u) => u.includes('/resolve/'))).toHaveLength(0);
  });
  it('reads the free space of the disk that holds the models, or says it cannot', async () => {
    expect(await detectDiskFree(dir)).toBeGreaterThan(0);
    expect(await detectDiskFree(path.join(dir, 'not', 'there', 'yet'))).toBeGreaterThan(0);
    expect(await detectDiskFree(dir, { statfs: async () => { throw Object.assign(new Error('x'), { code: 'EIO' }); } })).toBeNull();
  });
  it('a disk that fills up during the download fails that download cleanly instead of crashing', async () => {
    binaryPresent = true;
    const hub = fakeHub([TINY]);
    const realCreate = fs.createWriteStream;
    fs.createWriteStream = (...a) => { const s = realCreate(...a); const w = s.write.bind(s); s.write = () => { setImmediate(() => s.emit('error', Object.assign(new Error('full'), { code: 'ENOSPC' }))); return w(Buffer.alloc(0)); }; return s; };
    try {
      rt = new LlamaCppRuntime({ dir, binary: () => FAKE_BIN, spawnImpl: spawnFake, fetchImpl: hub });
      await expect(rt.pull(nameOf(TINY))).rejects.toMatchObject({ code: 'disk_full' });
    } finally { fs.createWriteStream = realCreate; }
  });
});

describe('10. repeated launches never duplicate the model process', () => {
  it('many setup requests share one job and one llama-server', async () => {
    await boot({ models: [TINY], candidates: [CANDIDATES[1]] });
    await Promise.all([app.autoSetup(), app.autoSetup(), mgmt('/api/setup/auto', { method: 'POST' }), mgmt('/api/setup/auto', { method: 'POST' })]);
    await until(settled);
    await Promise.all([app.autoSetup(), mgmt('/api/setup/auto', { method: 'POST' })]);   // again, once it is already running
    await new Promise((r) => setTimeout(r, 100));
    expect(spawns).toHaveLength(1);
    expect(hubCalls.filter((u) => u.includes('/resolve/'))).toHaveLength(1);
  });
  it.skipIf(NO_SHEBANG_EXEC)('launching the program twice reuses the first one: one gateway, one llama-server', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-local-bin-'));
    fs.writeFileSync(path.join(home, 'capabilities.json'), '{}');
    const d = path.join(home, 'models', 'acme_tiny-GGUF'); fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, TINY.file), TINY.buf);
    fs.writeFileSync(path.join(d, 'tiny-Q4_K_M.json'), JSON.stringify({ name: nameOf(TINY), repo: TINY.repo, quant: 'Q4_K_M', file: TINY.file, sizeBytes: TINY.buf.length, downloadedAt: new Date().toISOString() }));
    const port = await freePort();
    const env = { ...process.env, BADGR_LOCAL_HOME: home, BADGR_LLAMA_SERVER: FAKE_BIN };
    const first = spawn(process.execPath, [BIN_ENTRY, '--port', String(port)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      const url = `http://127.0.0.1:${port}`;
      for (let i = 0; i < 200; i += 1) { const o = await fetch(`${url}/api/overview`, { headers: { 'x-badgr-local': '1' } }).then((r) => r.json()).catch(() => null); if (o?.runtime?.apiReady) break; await new Promise((r) => setTimeout(r, 50)); }
      const o = await (await fetch(`${url}/api/overview`, { headers: { 'x-badgr-local': '1' } })).json();
      expect(o.runtime).toMatchObject({ stage: 'ready', apiReady: true, activeModel: nameOf(TINY) });
      const out = [];
      for (let i = 0; i < 2; i += 1) {
        const again = spawn(process.execPath, [BIN_ENTRY, '--port', String(port)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
        let text = ''; again.stdout.on('data', (c) => { text += c; });
        const code = await new Promise((r) => again.on('exit', r));
        out.push({ code, text });
      }
      for (const r of out) { expect(r.code).toBe(0); expect(r.text).toMatch(/already running/); }
      const count = Number(execFileSync('pgrep', ['-fc', `fake-llama-server.mjs.*-m ${home}/models`]).toString().trim());   // only the processes serving THIS test's model folder
      expect(count).toBe(1);
    } finally { first.kill('SIGTERM'); await new Promise((r) => first.on('exit', r)); }
  });
});

describe('11. real Playground and external API requests on the model it chose', () => {
  it('both answer', async () => {
    await boot({ models: [TINY], candidates: [CANDIDATES[1]] });
    await until(settled);
    const play = await mgmt('/api/playground', { method: 'POST', body: { model: nameOf(TINY), messages: [{ role: 'user', content: 'say hello' }] } });
    expect(play.status).toBe(200);
    expect(JSON.stringify(await play.json())).toContain('llama answer');
    const api = await chat(await key(), nameOf(TINY));
    expect(api.status).toBe(200);
    expect((await api.json()).choices[0].message.content).toContain('llama answer');
    expect((await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(401);   // still needs a key
  });
});

describe('readiness is real: the API is not "ready" while llama-server is still starting', () => {
  it('reports no running model, and stage "loading", until the health check passes', async () => {
    // llama-server that takes 700 ms to open its port, as a large model does.
    const slow = (bin, args, opts) => spawn(process.execPath, ['-e', `setTimeout(() => import(${JSON.stringify(pathToFileURL(FAKE_BIN).href)}), 700)`, '--', ...args], opts);
    binaryPresent = true;
    const hub = fakeHub([TINY]);
    rt = new LlamaCppRuntime({ dir, binary: () => FAKE_BIN, fetchImpl: hub, spawnImpl: slow, startTimeoutMs: 8000 });
    app = createLocalServer({ configDir: dir, ollama: rt, detect: async () => machine, registryFetch: hub, recommendCandidates: [CANDIDATES[1]], autoStart: false });
    base = `http://127.0.0.1:${(await app.listen(0)).port}`;
    await rt.pull(nameOf(TINY));
    const loading = rt.load(nameOf(TINY));
    await new Promise((r) => setTimeout(r, 250));
    expect(await rt.loadedModels()).toEqual([]);                                       // the process exists, nothing answers yet
    const mid = (await overview()).runtime;
    expect(mid).toMatchObject({ stage: 'loading', apiReady: false, modelRunning: false });
    await loading;
    expect((await rt.loadedModels()).map((m) => m.name)).toEqual([nameOf(TINY)]);
    expect((await overview()).runtime).toMatchObject({ stage: 'ready', apiReady: true });
  });
});


describe('R3/R7 the budget follows what the installed runtime can use', () => {
  it('reads the runtime\'s own device list: none or CPU means CPU, CUDA or Metal means GPU', async () => {
    expect(parseListDevices('Available devices:\n  (none)\n')).toBe('cpu');
    expect(parseListDevices('Available devices:\n  CUDA0: NVIDIA GeForce RTX 4090 (24564 MiB, 23000 MiB free)\n')).toBe('gpu');
    expect(parseListDevices('Available devices:\n  MTL0: Apple M2 (5461 MiB, 5461 MiB free)\n')).toBe('gpu');
    expect(parseListDevices('garbage')).toBe('cpu');
    expect(await detectAcceleration('/x/cpu-bin', { exec: async () => 'Available devices:\n  (none)' })).toBe('cpu');
    expect(await detectAcceleration('/x/broken-bin', { exec: async () => { throw new Error('unknown option'); } })).toBe('cpu');
    expect(await detectAcceleration(null)).toBe('cpu');
  });
  it('an NVIDIA computer with a CPU-only runtime is not given a model sized for its card', async () => {
    const ladder = [{ repo: 'x/m14-GGUF', params: 14, gb: 9 }, { repo: 'x/m3-GGUF', params: 3, gb: 2.1 }];
    const hub = async (u) => { const m = ladder.find((x) => String(u).includes(`/${x.repo}?`)); return Response.json({ siblings: [{ rfilename: 'm-Q4_K_M.gguf', size: Math.round(m.gb * 1e9) }] }); };
    const rec = (m) => recommendModels({ machine: m, fetchImpl: hub, candidates: ladder.map((x) => ({ repo: x.repo, title: x.repo, params: x.params })) });
    const card = { accelerator: 'nvidia', gpus: [{ name: 'RTX', memoryTotalMb: 24576, memoryUsedMb: 0 }], memory: { totalBytes: 8 * GiB, availableBytes: 6 * GiB } };
    expect((await rec({ ...card, runtimeAcceleration: 'gpu' })).models.map((m) => m.params)).toContain(14);   // a CUDA build can use the 24 GB card
    expect((await rec({ ...card, runtimeAcceleration: 'cpu' })).models.map((m) => m.params)).toEqual([3]);   // the pinned CPU build runs in 4.5 GB of RAM
  });
});

describe('R5/R11 ready means verified, and setup stays on screen until then', () => {
  it('the API is not ready while the verification completion has not succeeded, even though llama-server is healthy', async () => {
    binaryPresent = true;
    const hub = fakeHub([TINY]);
    rt = new LlamaCppRuntime({ dir, binary: () => FAKE_BIN, spawnImpl: spawnFake, fetchImpl: hub, startTimeoutMs: 8000 });
    const realRequest = rt.request.bind(rt);
    let release; const gate = new Promise((r) => { release = r; });
    rt.request = async (...a) => { if (a[0] === '/v1/chat/completions') await gate; return realRequest(...a); };   // the verification request is held
    app = createLocalServer({ configDir: dir, ollama: rt, detect: async () => machine, registryFetch: hub, recommendCandidates: [CANDIDATES[1]], autoStart: true, installRuntime: async () => {} });
    base = `http://127.0.0.1:${(await app.listen(0)).port}`;
    await pressDownload();
    const mid = await until((o) => o.runtime.setup.phase === 'verifying');
    expect((await rt.loadedModels()).length).toBe(1);                                  // llama-server is up and healthy
    expect(mid.runtime).toMatchObject({ stage: 'loading', apiReady: false });          // but not proven
    release();
    expect((await until(settled)).runtime).toMatchObject({ stage: 'ready', apiReady: true });
  });
  it('a failed verification is a failure, never a ready API', async () => {
    binaryPresent = true;
    const hub = fakeHub([TINY]);
    rt = new LlamaCppRuntime({ dir, binary: () => FAKE_BIN, spawnImpl: spawnFake, fetchImpl: hub, startTimeoutMs: 8000 });
    rt.request = async () => ({ choices: [] });
    app = createLocalServer({ configDir: dir, ollama: rt, detect: async () => machine, registryFetch: hub, recommendCandidates: [CANDIDATES[1]], autoStart: true });
    base = `http://127.0.0.1:${(await app.listen(0)).port}`;
    await pressDownload();
    const fin = await until(settled);
    expect(fin.runtime.setup.phase).toBe('failed');
    expect(fin.runtime.apiReady).toBe(false);
    const s = await (await mgmt('/api/settings')).json();
    expect((s.settings ?? s).lastWorkingModel).toBe('');                               // an unverified model is never remembered as working
  });
  it('the dashboard keeps the setup card for the whole job, including when the model file is already on disk', () => {
    const ui = fs.readFileSync(new URL('../src/ui.html', import.meta.url), 'utf8');
    expect(ui).toContain("if (setupActive(r.overview) || (!r.overview.runtime.apiReady");     // Playground
    expect(ui).toContain("if (setupActive(o) || (!o.runtime.apiReady");                         // AI API without Chat
    expect(ui).not.toMatch(/installed\.length === 0 && \(setupActive/);
  });
});

describe('R4/R9 the download allowance is one total for the whole automatic setup', () => {
  const a = { repo: 'x/a-GGUF', file: 'a-Q4_K_M.gguf', buf: Buffer.alloc(300000, 1), params: 3 };
  const b = { repo: 'x/b-GGUF', file: 'b-Q4_K_M.gguf', buf: Buffer.alloc(200000, 2), params: 1 };
  const cands = [a, b].map((m) => ({ repo: m.repo, title: m.repo, params: m.params }));
  it('a fallback download that would push the total over the allowance is not started', async () => {
    // Allowance 1 GB. The first model is listed at 0.7 GB and will not start; the smaller one, listed at 0.5 GB, would make 1.2 GB in total.
    // (Listed sizes differ from the tiny real files, so the download itself is refused by the size check; the point is it is never attempted.)
    failWhen = (args) => args.join(' ').includes('a-Q4_K_M');
    await boot({ models: [{ ...a, buf: Buffer.alloc(700000, 1) }, b], candidates: cands, listed: { 'x/a-GGUF': { file: a.file, size: 7e8 }, 'x/b-GGUF': { file: b.file, size: 5e8 } }, settingsPatch: { autoDownloadLimitGb: 1 } });
    const fin = await until(settled);
    expect(fin.runtime.setup.phase).toBe('failed');
    expect(fin.runtime.setup.error).toMatch(/used up|No model could be started/);
    expect(hubCalls.filter((u) => u.includes('/resolve/') && u.includes('/x/b-GGUF/'))).toHaveLength(0);   // the second download never began
  });
  it('a fallback that fits the remaining allowance still runs', async () => {
    failWhen = (args) => args.join(' ').includes('a-Q4_K_M');
    await boot({ models: [a, b], candidates: cands, listed: { 'x/a-GGUF': { file: a.file, size: a.buf.length }, 'x/b-GGUF': { file: b.file, size: b.buf.length } }, settingsPatch: { autoDownloadLimitGb: 1 } });
    const fin = await until(settled);
    expect(fin.runtime.setup).toMatchObject({ phase: 'ready', model: 'hf.co/x/b-GGUF:Q4_K_M', switchedToSmaller: true });
    expect(fin.runtime.setup.downloadedBytes).toBeGreaterThan(0);
  });
});

describe('the Badgr logo', () => {
  it('is served by the gateway and used for the header mark and the tab icon', async () => {
    await boot({ autoStart: false });
    const r = await fetch(`${base}/logo.png`);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('image/png');
    const served = Buffer.from(await r.arrayBuffer());
    expect(served.equals(fs.readFileSync(new URL('../src/logo.png', import.meta.url)))).toBe(true);
    // In the private monorepo it must also be the very same mark as the home page; the public export has no frontend/.
    const homeUrl = new URL('../../../frontend/public/favicon.png', import.meta.url);
    if (fs.existsSync(homeUrl)) expect(served.equals(fs.readFileSync(homeUrl))).toBe(true);
    const ui = fs.readFileSync(new URL('../src/ui.html', import.meta.url), 'utf8');
    expect(ui).toContain('url(/logo.png)');
    expect(ui).toContain('rel="icon"');
  });
});

describe('the dashboard first-launch screen', () => {
  it('has the plain progress steps, a retry, and no technical vocabulary on that screen', async () => {
    const ui = fs.readFileSync(new URL('../src/ui.html', import.meta.url), 'utf8');
    const card = ui.slice(ui.indexOf('function setupCard'), ui.indexOf('function onboardingCard'));
    for (const text of ['Getting your local AI ready', 'Hardware detected', 'Runtime configured', 'Compatible model selected', 'Downloading your AI model', 'Badgr will start automatically when the download finishes', 'Try again', 'Choose a model yourself']) expect(card).toContain(text);
    expect(card).not.toMatch(/llama|gguf|quantis|context|ollama|token/i);
  });
});

describe('badgr local --uncensored: the same onboarding, with uncensored candidates', () => {
  const FREE = { repo: 'acme/free-uncensored-GGUF', file: 'free-Q4_K_M.gguf', buf: Buffer.alloc(500000, 3), params: 1 };
  const SEARCH = [{ id: FREE.repo, downloads: 5, gguf: { total: 1e9 } }, { id: TINY.repo, downloads: 99, gguf: { total: 5e8 } }, { id: 'acme/huge-abliterated-GGUF', downloads: 50, gguf: { total: 400e9 } }];
  const uncensoredBoot = (over = {}) => boot({ models: [TINY, BIG, FREE], candidates: undefined, uncensored: true, search: SEARCH, ...over });

  it('asks before downloading, then starts the uncensored pick and remembers it apart from the standard model', async () => {
    await uncensoredBoot();
    const o = await until(settled);
    expect(o.runtime.setup).toMatchObject({ phase: 'ready', model: nameOf(FREE) });
    expect(app.settings.get()).toMatchObject({ lastUncensoredModel: nameOf(FREE), lastWorkingModel: '' });
    const recs = await (await mgmt('/api/model-recommendations')).json();
    expect(recs.models.map((m) => m.name)).toEqual([nameOf(FREE)]);
  });

  it('never restores a standard model already on the computer', async () => {
    await boot({ models: [TINY], candidates: [CANDIDATES[1]] });
    await until(settled);
    await app.close();
    await uncensoredBoot({ autoStart: false });
    await app.autoSetup({ download: false, propose: true });
    expect((await overview()).runtime.setup).toMatchObject({ phase: 'approval', model: nameOf(FREE) });
    expect(app.settings.get().lastWorkingModel).toBe(nameOf(TINY));
  });

  it('reports a failed search and substitutes nothing', async () => {
    await uncensoredBoot({ search: 'down', autoStart: false });
    await app.autoSetup({ download: true });
    const { setup } = (await overview()).runtime;
    expect(setup.phase).toBe('failed');
    expect(setup.error).toMatch(/internet connection/);
    expect(hubCalls.filter((u) => u.includes('/resolve/'))).toHaveLength(0);
  });
});
