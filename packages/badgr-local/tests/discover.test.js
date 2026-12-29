/** Which downloads `badgr benchmark` offers: the real selection against a fake Hugging Face. No network. */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverModels, groupModels, impractical, minutesPerModel, modelMinutes } from '../src/discover.js';
import { runtimeSupports } from '../src/llamaBinary.js';
import { fakeHub, entry } from './helpers/fake-hub.js';

const G = 1024 ** 3;
const now = new Date('2026-12-23T00:00:00Z');
const cpu = { platform: 'linux', accelerator: 'none', cpu: { cores: 4 }, gpus: [], memory: { totalBytes: 8 * G, availableBytes: 5 * G } };
const apple = { platform: 'darwin', accelerator: 'apple-silicon', cpu: { cores: 10 }, gpus: [], memory: { totalBytes: 32 * G, availableBytes: 24 * G } };
const gpu = { platform: 'linux', accelerator: 'nvidia', runtimeAcceleration: 'gpu', cpu: { cores: 16 }, gpus: [{ memoryTotalMb: 24576, memoryUsedMb: 400 }], memory: { totalBytes: 64 * G, availableBytes: 48 * G } };
const catalogue = [
  entry('a/big-30B-GGUF', 30, { likes: 900 }), entry('a/mid-9B-GGUF', 9, { likes: 300 }), entry('a/small-3B-GGUF', 3, { likes: 80 }), entry('a/tiny-1B-GGUF', 1, { likes: 60 }),
  entry('b/x-coder-30B-GGUF', 30, { likes: 200 }), entry('b/x-coder-2B-GGUF', 2, { likes: 50 }),
  entry('c/think-28B-GGUF', 28, { likes: 100, tags: ['conversational', 'reasoning'] }), entry('c/think-2B-GGUF', 2, { likes: 40, tags: ['conversational', 'reasoning'] }),
];
const pick = (machine, models = catalogue, o = {}) => discoverModels({ machine, count: 4, fetchImpl: fakeHub(models), now, ...o });

describe('diverse candidates for the hardware', () => {
  it.each([['low-memory CPU', cpu, 3.5], ['Apple silicon', apple, 30], ['24 GB GPU', gpu, 30]])('%s', async (_, machine, largest) => {
    const { models, offline } = await pick(machine);
    expect(offline).toBe(false);
    expect(models.map((m) => m.category)).toEqual(['general', 'coding', 'reasoning', 'lightweight']);
    expect(new Set(models.map((m) => m.name)).size).toBe(4);
    for (const m of models) {
      expect(m.sizeBytes).toBeLessThanOrEqual(largest * 0.57 * G);
      expect(impractical(machine, m.sizeBytes)).toBeNull();
      expect(m.why).toMatch(/fits this computer.*likes.*not measured yet/);
      expect(m.why).not.toMatch(/best/i);
    }
  });
  it('a 24 GB GPU is offered files above the old 10 GB ceiling; a CPU is held to the time limit', async () => {
    expect((await pick(gpu)).models[0]).toMatchObject({ name: 'hf.co/a/big-30B-GGUF:Q4_K_M' });
    expect((await pick(gpu)).models[0].sizeBytes).toBeGreaterThan(10 * G);
    expect(impractical({ ...cpu, memory: { totalBytes: 64 * G, availableBytes: 60 * G } }, 5 * G)).toBe('time');
    expect(impractical(cpu, 20 * G)).toBe('memory');
    expect(impractical({ ...apple, disk: { freeBytes: 5 * G } }, 4 * G)).toBe('disk');
  });
  it.each([['CPU', { ...cpu, memory: { totalBytes: 32 * G, availableBytes: 28 * G } }], ['Apple silicon', apple], ['24 GB GPU', gpu]])('a run length limits each model on %s, and a longer run allows as much or more', async (_, machine) => {
    const limit = (budget, count, finalists) => minutesPerModel(machine, { budget, count, finalists });
    const quick = limit(10, 3, 2);
    const sizes = ['0.4', '0.7', '1', '3', '9', '30'].map((b) => entry(`s/m${b}-GGUF`, Number(b), { likes: 100 * Number(b) }));
    const { models } = await pick(machine, sizes, { count: 3, maxMinutes: quick });
    expect(models.length).toBeGreaterThan(0);
    for (const m of models) expect(impractical(machine, m.sizeBytes, quick)).toBeNull();
    expect(models.reduce((s, m) => s + modelMinutes(machine, m.sizeBytes), 0)).toBeLessThanOrEqual(3 * Math.ceil(quick));
    expect(limit(25, 10, 3)).toBeGreaterThanOrEqual(quick);
  });
  it('a newly released model is chosen without any code change', async () => {
    const released = entry('new-lab/fresh-31B-GGUF', 31, { likes: 800, createdAt: '2026-12-20T00:00:00Z' });
    expect((await pick(gpu, [...catalogue, released])).models[0].name).toBe('hf.co/new-lab/fresh-31B-GGUF:Q4_K_M');
  });
  it('several publishers of one model count as one candidate, offered from its own publisher', async () => {
    const q = (id) => entry(id, 9, { likes: 100, tags: ['conversational', 'base_model:quantized:lab/shared-9B'] });
    const groups = groupModels([q('p1/shared-9B-GGUF'), q('lab/shared-9B-GGUF'), q('p3/shared-9B-GGUF'), entry('solo/hyped-9B-GGUF', 9, { likes: 400 })], { now });
    expect(groups.map((g) => [g.base, g.publishers])).toEqual([['lab/shared-9B', 3], ['solo/hyped-9B', 1]]);
    expect(groups[0].repos[0]).toBe('lab/shared-9B-GGUF');
  });
  const first = async (models) => (await discoverModels({ machine: gpu, count: 1, fetchImpl: fakeHub(models), now })).models[0];
  const score = (value) => ({ evalResults: [{ data: { dataset: { id: 'bench/one', task_id: 't' }, value } }] });
  it('published scores on a shared test outrank popularity', async () => {
    const popular = entry('a/popular-30B-GGUF', 30, { likes: 500, downloads: 100000, cards: { 'a/popular-30B': score(20) } });
    const strong = entry('b/strong-30B-GGUF', 30, { likes: 100, downloads: 5000, cards: { 'b/strong-30B': score(90) } });
    expect((await first([popular, strong])).name).toBe('hf.co/b/strong-30B-GGUF:Q4_K_M');
    expect((await first([popular, strong])).why).toMatch(/published scores compared on 1 shared test/);
  });
  it('downloads count, but a new release with fewer of them is still offered', async () => {
    const old = entry('a/old-30B-GGUF', 30, { likes: 100, downloads: 2000000, createdAt: '2024-01-01T00:00:00Z' });
    const fresh = entry('b/fresh-30B-GGUF', 30, { likes: 100, downloads: 20000, createdAt: '2026-12-20T00:00:00Z' });
    const older = entry('c/quiet-30B-GGUF', 30, { likes: 100, downloads: 10, createdAt: '2024-01-01T00:00:00Z' });
    const { models } = await discoverModels({ machine: gpu, count: 2, fetchImpl: fakeHub([old, fresh, older]), now });
    expect(models.map((m) => m.name).sort()).toEqual(['hf.co/a/old-30B-GGUF:Q4_K_M', 'hf.co/b/fresh-30B-GGUF:Q4_K_M']);
    expect(models[0].why).toMatch(/no comparable published score/);
  });
});

it('what a model is for comes from its name and tags, not its publisher or a word containing "code"', () => {
  const groups = groupModels([entry('thinkingmachines/plain-9B-GGUF', 9), entry('a/encoder-decoder-9B-GGUF', 9), entry('a/real-Coder-9B-GGUF', 9), entry('a/think-9B-GGUF', 9)], { now });
  expect(Object.fromEntries(groups.map((g) => [g.base.split('/')[1].toLowerCase(), [g.coding, g.reasoning]]))).toEqual({
    'plain-9b': [false, false], 'encoder-decoder-9b': [false, false], 'real-coder-9b': [true, false], 'think-9b': [false, true],
  });
});

it('different families are preferred over a second model of the same one', async () => {
  const models = [entry('a/alpha3-30B-GGUF', 30, { likes: 900 }), entry('a/alpha2-28B-GGUF', 28, { likes: 800 }), entry('a/beta-9B-GGUF', 9, { likes: 100 })];
  const { models: found } = await discoverModels({ machine: gpu, count: 2, fetchImpl: fakeHub(models), now });
  expect(found.map((m) => m.name)).toEqual(['hf.co/a/alpha3-30B-GGUF:Q4_K_M', 'hf.co/a/beta-9B-GGUF:Q4_K_M']);
  // A much weaker model is not picked just for being different.
  const weak = [...models.slice(0, 2), entry('a/hobby-8B-GGUF', 8, { likes: 1 })];
  expect((await discoverModels({ machine: gpu, count: 2, fetchImpl: fakeHub(weak), now })).models[1].name).toBe('hf.co/a/alpha2-28B-GGUF:Q4_K_M');
});

it('a very small computer still gets the asked number of tiny models, past larger popular ones', async () => {
  const small = { ...cpu, memory: { totalBytes: 4 * G, availableBytes: 2 * G } };
  const big = Array.from({ length: 30 }, (_, i) => entry(`big/g${i}-1.6B-GGUF`, 1.6, { likes: 900 }));
  const tiny = ['alpha', 'beta', 'gamma'].map((n) => entry(`t/${n}-0.5B-GGUF`, 0.5, { likes: 1 }));
  const { models } = await discoverModels({ machine: small, count: 3, fetchImpl: fakeHub([...big, ...tiny]), now });
  expect(models.map((m) => m.name.split(':')[0]).sort()).toEqual(tiny.map((t) => `hf.co/${t.id}`).sort());
});

describe('what is never offered', () => {
  const rejected = [
    entry('x/thing-9B-Uncensored-GGUF', 9), entry('x/gated-9B-GGUF', 9, { gated: 'auto' }), entry('x/voice-2B-GGUF', 2, { pipeline_tag: 'text-to-speech' }),
    entry('x/base-9B-GGUF', 9, { tags: ['gguf'] }), entry('x/new-arch-9B-GGUF', 9, { gguf: { total: 9e9, architecture: 'unknown-arch' } }),
    entry('x/huge-700B-GGUF', 700), entry('x/split-9B-GGUF', 9, { files: [['split-Q4_K_M-00001-of-00002.gguf', 3 * G]] }),
    entry('x/draft-9B-GGUF', 9, { files: [['draft-Q4_K_M.gguf', 1e8]] }),
    entry('x/fast-9B-GGUF', 9, { gguf: { total: 9e9, architecture: 'dflash' } }),
  ];
  it('modified, gated, non-chat, unsupported, oversized, split and draft-only repositories', async () => {
    const { models } = await pick(gpu, rejected, { supports: (a) => a === 'llama' });
    expect(models).toEqual([]);
  });
  it('a model already installed is not offered again', async () => {
    const { models } = await pick(gpu, catalogue, { exclude: ['hf.co/a/big-30B-GGUF:Q4_K_M'] });
    expect(models.map((m) => m.name)).not.toContain('hf.co/a/big-30B-GGUF:Q4_K_M');
  });
  it('an unreachable listing is offline, not an error', async () => {
    expect(await discoverModels({ machine: gpu, count: 4, fetchImpl: async () => { throw new Error('down'); } })).toEqual({ models: [], offline: true });
    expect(await discoverModels({ machine: gpu, count: 4, fetchImpl: async () => new Response('busy', { status: 429 }) })).toEqual({ models: [], offline: true });
  });
});

it('architecture support is read from the llama.cpp library beside the binary, and unknown without one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-arch-'));
  const bin = path.join(dir, 'llama-server');
  fs.writeFileSync(bin, '');
  expect(runtimeSupports(bin, { platform: 'linux' })('llama')).toBeNull();
  fs.writeFileSync(path.join(dir, 'libllama.so'), Buffer.from('\0llama\0qwen9\0'));
  const supports = runtimeSupports(bin, { platform: 'linux' });
  expect([supports('qwen9'), supports('other')]).toEqual([true, false]);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('duplicates and families', () => {
  it('one entry however a model is re-uploaded, and a fine-tune tagged with its parent stays its own model', () => {
    const tag = (base) => ({ tags: ['gguf', 'conversational', `base_model:quantized:${base}`] });
    const groups = groupModels([
      entry('tune/Qwen9-7B-Distilled-GGUF', 7, tag('Qwen/Qwen9-7B')),
      entry('quant/Qwen9-7B-Distilled-i1-GGUF', 7, tag('tune/Qwen9-7B-Distilled')),
      entry('quant/Qwen_Qwen9-7B-GGUF', 7, tag('Qwen/Qwen9-7B')),
      entry('unsloth/Qwen9-7B-GGUF', 7, tag('Qwen/Qwen9-7B')),
    ]);
    expect(groups.map((g) => [g.base, g.repos.length])).toEqual([['Qwen/Qwen9-7B', 2], ['tune/Qwen9-7B-Distilled', 2]]);
  });
  it('offers at most two of one architecture family while others exist, whatever the names', async () => {
    const tune = (id, architecture, likes) => entry(id, 1, { likes, gguf: { total: 1e9, architecture } });   // different architectures, so none is a copy of another
    const hub = fakeHub([
      tune('a/Alpha-1B-GGUF', 'qwen3', 900), tune('b/Bravo-1B-GGUF', 'qwen35', 800), tune('c/Charlie-1B-GGUF', 'qwen2', 700),
      tune('d/Delta-1B-GGUF', 'qwen3moe', 600), tune('e/Echo-1B-GGUF', 'gemma3', 5), tune('f/Foxtrot-1B-GGUF', 'granite', 4),
    ]);
    const { models } = await discoverModels({ machine: cpu, count: 4, fetchImpl: hub });
    expect(models.map((m) => m.name).filter((n) => /Echo|Foxtrot/.test(n))).toHaveLength(2);
    expect(models).toHaveLength(4);
  });
  it('still offers three when only one family exists', async () => {
    const hub = fakeHub(['a', 'b', 'c', 'd'].map((x) => entry(`${x}/${x}-1B-GGUF`, 1, { gguf: { total: 1e9, architecture: 'qwen3' } })));
    expect((await discoverModels({ machine: cpu, count: 3, fetchImpl: hub })).models).toHaveLength(3);
  });
  it('measures one of several same-sized retrains of one network, and prefers models big enough to be useful', async () => {
    const q = (id, billions) => entry(id, billions, { gguf: { total: billions * 1e9, architecture: 'qwen3' } });
    const hub = fakeHub([q('a/one-2B-GGUF', 2), q('b/renamed-2B-GGUF', 2), q('c/other-2B-GGUF', 2), entry('d/toy-0.4B-GGUF', 0.4), entry('e/gem-3B-GGUF', 3, { gguf: { total: 3e9, architecture: 'gemma3' } }), entry('f/rock-2B-GGUF', 2, { gguf: { total: 2e9, architecture: 'granite' } })]);
    const names = (await discoverModels({ machine: cpu, count: 3, fetchImpl: hub })).models.map((m) => m.name);
    expect(names.filter((n) => /one|renamed|other/.test(n))).toHaveLength(1);
    expect(names.join()).not.toMatch(/toy/);
    expect(names).toHaveLength(3);
  });
});
