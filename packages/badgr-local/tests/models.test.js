/** Hardware-aware model choice: budget and fit maths, registry variants (FAKE registry), and pull through a FAKE Ollama. */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { lowFloorBytes } from '../src/memoryGuard.js';
import { planModel, memoryBudget, fitFor, quantFromTag, listVariants, RegistryError, reserveBytes } from '../src/modelVariants.js';
import { createLocalServer } from '../src/server.js';
import { OllamaClient } from '../src/ollama.js';
import { emptyGrantsDir } from './helpers/configDir.js';

const GB = 1024 ** 3;
const nvidia = { accelerator: 'nvidia', runtimeAcceleration: 'gpu', gpus: [{ memoryTotalMb: 8192 }], memory: { totalBytes: 4 * GB } };   // little RAM, so the card is what limits the model
const cpuOnly = { accelerator: 'none', gpus: [], memory: { totalBytes: 16 * GB } };

describe('memory budget and fit', () => {
  it('uses free GPU memory, unified memory or available RAM (less a reserve), and says unknown when nothing is readable', () => {
    expect(memoryBudget(nvidia)).toEqual({ bytes: 7.5 * GB, basis: 'gpu' });   // 8 GB card minus 0.5 GB headroom
    expect(memoryBudget({ ...nvidia, memory: { totalBytes: 2 * GB }, gpus: [{ memoryTotalMb: 8192, memoryUsedMb: 6144 }] }).bytes).toBe(1.5 * GB);   // another app already holds 6 GB of the card
    const mac = { accelerator: 'apple-silicon', gpus: [], memory: { totalBytes: 16 * GB, availableBytes: 14 * GB } };
    expect(memoryBudget(mac)).toEqual({ bytes: Math.round(12 * GB - reserveBytes(16 * GB)), basis: 'unified' });   // never more than 75% of the machine
    expect(memoryBudget({ ...mac, memory: { totalBytes: 8 * GB, availableBytes: 3 * GB } }).bytes).toBe(Math.round(3 * GB - reserveBytes(8 * GB)));   // a busy 8 GB Mac: what is free, not what is installed
    expect(memoryBudget(cpuOnly)).toEqual({ bytes: Math.round(16 * GB - reserveBytes(16 * GB)), basis: 'ram' });
    expect(memoryBudget({ ...cpuOnly, memory: { totalBytes: 16 * GB, availableBytes: 2 * GB } }).bytes).toBe(Math.round(2 * GB - reserveBytes(16 * GB)));
    expect(memoryBudget({ accelerator: 'nvidia', gpus: [{ memoryTotalMb: null }], memory: {} })).toEqual({ bytes: null, basis: null });
    expect(memoryBudget({ accelerator: 'none', gpus: [], memory: { totalBytes: null } }).bytes).toBeNull();
  });
  it('an NVIDIA card counts only when the installed runtime can use it', () => {
    const cpuRuntime = { ...nvidia, runtimeAcceleration: 'cpu', memory: { totalBytes: 16 * GB, availableBytes: 12 * GB } };
    expect(memoryBudget(cpuRuntime)).toEqual({ bytes: Math.round(12 * GB - reserveBytes(16 * GB)), basis: 'ram' });   // the 8 GB card is ignored
    expect(memoryBudget({ ...cpuRuntime, runtimeAcceleration: undefined }).basis).toBe('ram');                       // unknown is treated as CPU
    expect(memoryBudget({ ...cpuRuntime, runtimeAcceleration: 'gpu' }).basis).toBe('ram');                           // larger of 7.5 GB VRAM and 10.4 GB RAM
    expect(memoryBudget({ ...cpuRuntime, runtimeAcceleration: 'gpu', memory: { totalBytes: 4 * GB } }).basis).toBe('gpu');
  });
  it('allows a 229 MB model on a busy 8 GB computer, and still refuses one that does not fit', () => {
    const busy = { memory: { totalBytes: 8 * GB, availableBytes: 1.6 * GB } };
    expect(planModel(busy, 229312224).fit).not.toBe('too_large');   // LFM2.5-350M Q4_K_M
    expect(planModel(busy, 500e6).fit).toBe('too_large');
    expect(planModel({ memory: { totalBytes: 8 * GB, availableBytes: GB } }, 229312224).fit).toBe('too_large');
  });

  it('keeps room for the operating system: 10% of the machine, from 1 GB to 6 GB', () => {
    expect(reserveBytes(8 * GB)).toBe(GB);
    expect(reserveBytes(12 * GB)).toBeCloseTo(1.2 * GB, -3);
    expect(reserveBytes(16 * GB)).toBeCloseTo(1.6 * GB, -3);   // 15 GB and up: unchanged
    for (const total of [2, 4, 8, 12, 16, 32, 64, 256]) expect(reserveBytes(total * GB)).toBeGreaterThan(lowFloorBytes(total * GB));
    expect(reserveBytes(32 * GB)).toBeCloseTo(3.2 * GB, -3);
    expect(reserveBytes(256 * GB)).toBe(6 * GB);
  });

  it('classifies fit and never guesses without both numbers', () => {
    const b = { bytes: 10 * GB, basis: 'gpu' };
    expect(fitFor(8 * GB, b)).toBe('fits');
    expect(fitFor(9.5 * GB, b)).toBe('tight');
    expect(fitFor(11 * GB, b)).toBe('too_large');
    expect(fitFor(null, b)).toBe('unknown');
    expect(fitFor(GB, { bytes: null })).toBe('unknown');
  });

  it('reads the quantisation from a tag only when it names one', () => {
    expect(quantFromTag('3b-instruct-q4_K_M')).toBe('Q4_K_M');
    expect(quantFromTag('8b-instruct-fp16')).toBe('FP16');
    expect(quantFromTag('latest')).toBeNull();
    expect(quantFromTag('3b')).toBeNull();
  });
});

function fakeRegistry({ tags = ['3b', '3b-instruct-q8_0', '70b'], sizes = { '3b': 2 * GB, '3b-instruct-q8_0': 3.4 * GB, '70b': 40 * GB }, fail } = {}) {
  const seen = [];
  const fn = async (url) => {
    seen.push(String(url));
    if (fail) throw new Error('offline');
    const u = new URL(url);
    if (u.pathname.endsWith('/tags/list')) return Response.json({ tags });
    const tag = u.pathname.split('/').pop();
    return tag in sizes ? Response.json({ config: { size: 100 }, layers: [{ size: sizes[tag] }] }) : new Response('{}', { status: 404 });
  };
  fn.seen = seen;
  return fn;
}

describe('listVariants', () => {
  it('returns real sizes, quantisation and fit sorted smallest first, and flags installed ones', async () => {
    const rows = await listVariants('llama3.2', { budget: memoryBudget(nvidia), installed: ['llama3.2:3b'], fetchImpl: fakeRegistry() });
    expect(rows.map((r) => r.tag)).toEqual(['3b', '3b-instruct-q8_0', '70b']);
    expect(rows[0]).toMatchObject({ name: 'llama3.2:3b', installed: true, fit: 'fits', quantization: null });
    expect(rows[1]).toMatchObject({ quantization: 'Q8_0', fit: 'fits' });
    expect(rows[2].fit).toBe('too_large');
    expect(rows[0].estimatedMemoryBytes).toBe(Math.round((2 * GB + 100) * 1.2));
  });

  it('marks a size it cannot read as unknown instead of inventing one, and reports an unreachable list', async () => {
    const rows = await listVariants('x', { budget: memoryBudget(nvidia), fetchImpl: fakeRegistry({ tags: ['a', 'b'], sizes: { a: GB } }) });
    expect(rows.find((r) => r.tag === 'b')).toMatchObject({ sizeBytes: null, fit: 'unknown' });
    await expect(listVariants('x', { fetchImpl: fakeRegistry({ fail: true }) })).rejects.toBeInstanceOf(RegistryError);
    await expect(listVariants('Bad Name!', { fetchImpl: fakeRegistry() })).rejects.toBeInstanceOf(RegistryError);
  });
});

describe('model API', () => {
  let ollama, app, base, dir, registry, pulls, machine;
  const mgmt = (p, { method = 'GET', body } = {}) => fetch(base + p, { method, headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });

  beforeEach(async () => {
    pulls = [];
    machine = { hostname: 'box', platform: 'linux', release: '6', arch: 'x64', cpu: { model: 'c', cores: 4 }, ...nvidia };
    ollama = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => {
        const j = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
        if (req.url === '/api/version') return j({ version: '0.5.1' });
        if (req.url === '/api/tags') return j({ models: [{ name: 'llama3.2:3b', size: 2e9, details: { parameter_size: '3B', quantization_level: 'Q4_K_M' } }, { name: 'big:70b', size: 40e9, details: {} }] });
        if (req.url === '/api/ps') return j({ models: [] });
        if (req.url === '/api/pull') { const m = JSON.parse(b).model; pulls.push(m); return m.startsWith('ghost') ? j({ error: 'pull model manifest: file does not exist' }, 404) : j({ status: 'success' }); }
        j({}, 404);
      });
    });
    await new Promise((r) => ollama.listen(0, '127.0.0.1', r));
    registry = fakeRegistry();
    dir = emptyGrantsDir('badgr-local-models-');
    app = createLocalServer({ configDir: dir, ollama: new OllamaClient(`http://127.0.0.1:${ollama.address().port}`), detect: async () => machine, registryFetch: registry });
    base = `http://127.0.0.1:${(await app.listen(0)).port}`;
  });
  afterEach(async () => { await app.close(); await new Promise((r) => ollama.close(r)); });

  it('6. the overview shows memory fit for installed models, and unknown when hardware is unreadable', async () => {
    let d = await (await mgmt('/api/overview')).json();
    expect(d.modelMemory).toEqual({ bytes: 7.5 * GB, basis: 'gpu' });
    expect(d.ollama.installed.map((m) => [m.name, m.fit])).toEqual([['llama3.2:3b', 'fits'], ['big:70b', 'too_large']]);
    machine = { ...machine, accelerator: 'none', gpus: [], memory: { totalBytes: null, freeBytes: null } };
    d = await (await mgmt('/api/overview')).json();
    expect(d.ollama.installed.every((m) => m.fit === 'unknown')).toBe(true);
  });

  it('7. lists downloadable variants with fit for this machine', async () => {
    const d = await (await mgmt('/api/model-variants?name=llama3.2')).json();
    expect(d.memory.basis).toBe('gpu');
    expect(d.variants.map((v) => v.name)).toEqual(['llama3.2:3b', 'llama3.2:3b-instruct-q8_0', 'llama3.2:70b']);
    expect(d.variants[0].installed).toBe(true);
  });

  it('says the list is unavailable instead of inventing one', async () => {
    const offline = createLocalServer({ configDir: emptyGrantsDir('bl-off-'), ollama: new OllamaClient(`http://127.0.0.1:${ollama.address().port}`), detect: async () => machine, registryFetch: fakeRegistry({ fail: true }) });
    const { port } = await offline.listen(0);
    const r = await fetch(`http://127.0.0.1:${port}/api/model-variants?name=llama3.2`, { headers: { 'x-badgr-local': '1' } });
    expect(r.status).toBe(502);
    expect((await r.json()).error).toMatch(/could not be reached/);
    await offline.close();
  });

  it('7. downloads a compatible variant through Ollama', async () => {
    const r = await mgmt('/api/models/pull', { method: 'POST', body: { name: 'llama3.2:3b' } });
    expect(await r.json()).toMatchObject({ ok: true, fit: 'fits' });
    expect(pulls).toEqual(['llama3.2:3b']);
  });

  it('8. refuses an incompatible variant unless forced, and a missing or malformed one gracefully', async () => {
    let r = await mgmt('/api/models/pull', { method: 'POST', body: { name: 'llama3.2:70b' } });
    expect(r.status).toBe(409);
    expect((await r.json()).fit).toBe('too_large');
    expect(pulls).toEqual([]);
    expect((await mgmt('/api/models/pull', { method: 'POST', body: { name: 'llama3.2:70b', force: true } })).status).toBe(200);
    r = await mgmt('/api/models/pull', { method: 'POST', body: { name: 'ghost:1b' } });
    expect(r.status).toBe(404);
    expect((await mgmt('/api/models/pull', { method: 'POST', body: { name: 'no-tag' } })).status).toBe(400);
    expect((await mgmt('/api/models/pull', { method: 'POST', body: { name: '../etc:x' } })).status).toBe(400);
    expect((await mgmt('/api/models/missing%3Amodel/load', { method: 'POST' })).status).toBe(404);
  });

  it('19. model management stays loopback-only and needs the Badgr Local header', async () => {
    expect((await fetch(`${base}/api/models/pull`, { method: 'POST', body: '{}' })).status).toBe(403);
  });
});
