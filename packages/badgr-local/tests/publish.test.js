/** Publishing a saved run: what is sent, what never is, retries, failures and deletion. The service is faked here. */
import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { buildSubmission, createPublisher } from '../src/publish.js';
import { emptyGrantsDir } from './helpers/configDir.js';

const row = (model, extra = {}) => ({
  model, quantization: 'Q4_K_M', runtime: 'llama.cpp', runtimeVersion: '6000 (abc)', modelHash: 'b'.repeat(64), contextTokens: 4096, status: 'complete', reason: '/home/alice/secret error',
  tokensPerSecond: 32, firstResponseMs: 120, peakRamBytes: 2000, peakVramBytes: null, evals: { gsm8k: { n: 10, of: 10, correct: 8 }, mmlu: { n: 0, of: 10, correct: 0 } }, coding: { passed: 3, total: 3 }, ...extra,
});
const saved = {
  version: 2, badgrVersion: '0.1.0', evalVersion: 'quick-v1', checkVersion: 2, testedAt: '2026-12-24T10:00:00.000Z',
  hardware: { cpu: 'AMD Ryzen AI 9 HX 370 w/ Radeon 890M', gpu: null, gpuMemoryMb: null, ramBytes: 8 * 1024 ** 3, platform: 'linux', arch: 'x64', accelerator: 'none', hostname: 'alice-laptop' },
  results: [row('hf.co/lab/a-GGUF:Q4_K_M'), row('alice/private:latest'), row('half', { status: 'screened' })],
  settings: { 'hf.co/lab/a-gguf:q4_k_m': { coding: { contextTokens: 8192, kvCache: 'q8_0', gpuLayers: 0, after: { tokensPerSecond: 34 } } } },
};

let dir;
beforeEach(() => { dir = emptyGrantsDir('badgr-publish-'); fs.writeFileSync(path.join(dir, 'benchmark.json'), JSON.stringify(saved)); });

/** A service that stores submissions by token, like the real one. */
function service() {
  const s = { sent: [], down: false, deleted: [] };
  s.fetch = async (url, options) => {
    if (s.down) throw new Error('offline');
    if (options.method === 'DELETE') { s.deleted.push({ url, token: options.headers['x-delete-token'] }); return new Response('{"deleted":true}'); }
    s.sent.push({ url, token: options.headers['x-delete-token'], body: JSON.parse(options.body) });
    return new Response(JSON.stringify({ id: 'bm_1', url: 'https://aibadgr.com/research/benchmarks/bm_1' }), { status: 201 });
  };
  return s;
}

describe('publishing a benchmark', () => {
  it('sends only allowlisted facts about fully tested public models', () => {
    const { submission, skipped } = buildSubmission(saved);
    expect(submission.models.map((m) => m.model)).toEqual(['hf.co/lab/a-GGUF:Q4_K_M']);
    expect(submission.models[0]).toMatchObject({ model_hash: 'b'.repeat(64), runtime_version: '6000 (abc)', scores: { gsm8k: { correct: 8, of: 10 }, coding: { correct: 3, of: 3 } }, tuned: { coding: { context_tokens: 8192, kv_cache: 'q8_0', gpu_layers: 0, cpu_moe: false, tokens_per_second: 34 } } });
    expect(submission.models[0].scores.mmlu).toBeUndefined();
    expect(submission.hardware).toEqual({ cpu: 'AMD Ryzen AI 9 HX 370 w Radeon 890M', ram_gb: 8, platform: 'linux', arch: 'x64', accelerator: 'none' });
    expect(skipped).toEqual([{ model: 'alice/private:latest', why: expect.stringContaining('stays on this computer') }]);
    const sent = JSON.stringify(submission);
    for (const secret of ['alice', 'secret', '/home', 'reason']) expect(sent).not.toContain(secret);
  });

  it('a result saved by an older version is not published', () => {
    expect(buildSubmission({ ...saved, badgrVersion: undefined })).toMatchObject({ submission: null, reason: expect.stringContaining('Run the benchmark again') });
    expect(buildSubmission(saved, { exclude: ['hf.co/lab/a-GGUF:Q4_K_M'] }).submission).toBeNull();
  });

  it('sends nothing until asked, and only the exact data that was shown', async () => {
    const s = service(); const p = createPublisher({ configDir: dir, fetchImpl: s.fetch, env: {} });
    const seen = p.preview();
    expect(seen.to).toBe('https://aibadgr.com');
    expect(s.sent).toEqual([]);
    await expect(p.publish({ hash: 'stale' })).rejects.toThrow('results changed');
    expect(s.sent).toEqual([]);
    expect(await p.publish({ hash: seen.hash })).toEqual({ id: 'bm_1', url: 'https://aibadgr.com/research/benchmarks/bm_1' });
    expect(s.sent[0].body).toEqual(seen.submission);
    expect(p.published()).toMatchObject([{ id: 'bm_1' }]);
    expect(JSON.stringify(p.published())).not.toContain(s.sent[0].token);
  });

  it('keeps local results when publishing fails, and a retry reuses the same token', async () => {
    const s = service(); const p = createPublisher({ configDir: dir, fetchImpl: s.fetch, env: {} });
    const { hash } = p.preview();
    s.down = true;
    await expect(p.publish({ hash })).rejects.toThrow('saved on this computer');
    const token = JSON.parse(fs.readFileSync(path.join(dir, 'published.json'), 'utf8')).entries[hash].token;
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'benchmark.json'), 'utf8'))).toEqual(saved);
    expect(p.published()).toEqual([]);
    s.down = false;
    await p.publish({ hash });
    expect(s.sent[0].token).toBe(token);
  });

  it('deletes with the saved token, and refuses a result it did not publish', async () => {
    const s = service(); const p = createPublisher({ configDir: dir, fetchImpl: s.fetch, env: {} });
    await p.publish({ hash: p.preview().hash });
    await expect(p.remove('bm_other')).rejects.toThrow('did not publish');
    await p.remove('bm_1');
    expect(s.deleted).toEqual([{ url: 'https://aibadgr.com/v1/public/benchmarks/bm_1', token: s.sent[0].token }]);
    expect(p.published()).toEqual([]);
  });
});
