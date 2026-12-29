/**
 * Model-file memory estimates, run history, partial GPU offload, and the chosen setup surviving a restart. Local only: no model,
 * network or paid service.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseGguf, shapeFrom, modelShape, kvBytes } from '../src/gguf.js';
import { estimateLoadBytes, planModel } from '../src/modelVariants.js';
import { readHistory, recordRun, MAX_RUNS } from '../src/benchmarkHistory.js';
import { offloadChoices, describeSettings, BASE_SETTINGS } from '../src/optimise.js';
import { createBenchmarkRun } from '../src/benchmarkRun.js';
import { EVAL_VERSION } from '../src/eval/evals.js';
import { CHECK_VERSION } from '../src/taskCheck.js';

const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-int-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

/** A GGUF header holding these values: strings (type 8) and unsigned 32-bit numbers (type 4). */
function gguf(values) {
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
  const str = (s) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);
  const entries = Object.entries(values).map(([k, v]) => Buffer.concat([str(k), typeof v === 'string' ? Buffer.concat([u32(8), str(v)]) : Buffer.concat([u32(4), u32(v)])]));
  return Buffer.concat([Buffer.from('GGUF'), u32(3), u64(0), u64(entries.length), ...entries]);
}
const HEADER = { 'general.architecture': 'qwen2', 'qwen2.block_count': 24, 'qwen2.embedding_length': 896, 'qwen2.attention.head_count': 14, 'qwen2.attention.head_count_kv': 2 };
const G = 1024 ** 3;

describe('memory estimate from the model file', () => {
  it('reads the shape and works out the context cache', () => {
    const shape = shapeFrom(parseGguf(gguf(HEADER)));
    expect(shape).toEqual({ layers: 24, kvHeads: 2, keyDim: 64, valueDim: 64 });
    expect(kvBytes(shape, 4096)).toBe(4096 * 24 * 2 * 128 * 2);
    expect(kvBytes(shape, 4096, 'q8_0')).toBeLessThan(kvBytes(shape, 4096));
    expect(estimateLoadBytes(G, 4096, { shape })).toBe(Math.round(G * 1.1 + kvBytes(shape, 4096) + 256 * 1024 ** 2));
  });
  it('falls back to the file size when the header cannot give it', () => {
    const file = path.join(tmp(), 'broken.gguf'); fs.writeFileSync(file, 'not a model');
    expect(modelShape(file)).toBeNull();
    expect(modelShape(path.join(tmp(), 'missing.gguf'))).toBeNull();
    expect(shapeFrom(parseGguf(gguf({ ...HEADER, 'general.architecture': 'mamba' })))).toBeNull();
    expect(shapeFrom(parseGguf(gguf(HEADER).subarray(0, 60)))).toBeNull();   // cut off
    expect(estimateLoadBytes(G, 4096, { shape: null })).toBe(estimateLoadBytes(G, 4096));
    const machine = { memory: { totalBytes: 16 * G, availableBytes: 8 * G }, accelerator: 'none' };
    expect(planModel(machine, G, null)).toEqual(planModel(machine, G));
  });
});

describe('GPU and CPU allocation', () => {
  const gpu = { accelerator: 'nvidia', runtimeAcceleration: 'gpu', gpus: [{ memoryTotalMb: 8192, memoryUsedMb: 0 }] };
  it('also tries part of the layers when the file says how many there are', () => {
    expect(offloadChoices(gpu, 7 * G, 4096, { layers: 32, kvHeads: 8, keyDim: 128, valueDim: 128 })).toEqual([999, 24, 16]);
    expect(describeSettings({ ...BASE_SETTINGS, gpuLayers: 24 })).toContain('24 layers on the GPU');
    expect(describeSettings({ ...BASE_SETTINGS, gpuLayers: 999 })).toContain('all layers on the GPU');
  });
});

describe('run history', () => {
  const run = (testedAt, extra = {}) => ({ testedAt, evalVersion: EVAL_VERSION, checkVersion: CHECK_VERSION, results: [{ model: 'm', runtime: 'llama.cpp', status: 'complete', tokensPerSecond: 5 }], ...extra });
  it('keeps earlier runs, replaces the one still being written, and is bounded', () => {
    const dir = tmp();
    recordRun(dir, run('a')); recordRun(dir, run('b')); recordRun(dir, run('b', { seconds: 2 }));
    expect(readHistory(dir).map((r) => [r.testedAt, r.seconds])).toEqual([['a', undefined], ['b', 2]]);
    for (let i = 0; i < MAX_RUNS + 3; i += 1) recordRun(dir, run(`r${i}`));
    expect(readHistory(dir)).toHaveLength(MAX_RUNS);
  });
  it('sets an unreadable history aside instead of overwriting it', () => {
    const dir = tmp(); const file = path.join(dir, 'benchmark-history.json');
    fs.writeFileSync(file, 'damaged');
    recordRun(dir, run('a'));
    expect(fs.readFileSync(`${file}.unreadable`, 'utf8')).toBe('damaged');
    expect(readHistory(dir)).toHaveLength(1);
  });
  it('the page gets earlier runs, newest first, and marks another test version', () => {
    const dir = tmp();
    recordRun(dir, run('old', { evalVersion: 'earlier' })); recordRun(dir, run('mid')); recordRun(dir, run('now'));
    fs.writeFileSync(path.join(dir, 'benchmark.json'), JSON.stringify(run('now')));
    const view = createBenchmarkRun({ configDir: dir, port: () => 1 }).view();
    expect(view.history.map((r) => [r.testedAt, r.comparable])).toEqual([['mid', true], ['old', false]]);
  });
});
