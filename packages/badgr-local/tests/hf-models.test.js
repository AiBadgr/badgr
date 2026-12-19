/**
 * Hugging Face GGUF models in Badgr Local. FAKE Hugging Face API and FAKE Ollama (no network, no real download); the
 * behaviour under test is Badgr Local's own: listing, fit, approval, refusals, and that a downloaded model works with
 * the existing launch, stop, remove, Playground and performance paths.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseHfRef, pickGgufFile, looksLikeGgufRepo, classifyFiles, listHfVariants, hfVariantSize, HfError } from '../src/hfModels.js';
import { memoryBudget } from '../src/modelVariants.js';
import { createLocalServer } from '../src/server.js';
import { OllamaClient } from '../src/ollama.js';
import { emptyGrantsDir } from './helpers/configDir.js';

const GB = 1024 ** 3;
const nvidia8 = { accelerator: 'nvidia', runtimeAcceleration: 'gpu', gpus: [{ memoryTotalMb: 8192 }], memory: { totalBytes: 4 * GB } };   // little RAM, so the card is what limits the model
const REPO = 'bartowski/Llama-3.2-3B-Instruct-GGUF';
const FILES = [
  { rfilename: 'README.md', size: 10 },
  { rfilename: 'Llama-3.2-3B-Instruct-Q8_0.gguf', size: 3.4 * GB },
  { rfilename: 'Llama-3.2-3B-Instruct-Q4_K_M.gguf', size: 1.9 * GB },
  { rfilename: 'Llama-3.2-3B-Instruct-Q2_K.gguf', size: 1.3 * GB },
  { rfilename: 'Llama-3.2-3B-Instruct-f16.gguf', size: 7.5 * GB },
  { rfilename: 'mmproj-Llama-F16.gguf', size: 0.6 * GB },
  { rfilename: 'big/Llama-3.2-3B-Instruct-Q6_K-00001-of-00002.gguf', size: 2 * GB },
  { rfilename: 'Llama-3.2-3B-Instruct.gguf', size: 6 * GB },
];

/** FAKE Hugging Face Hub: serves model info for known repos, 401 for a gated one, 404 otherwise. */
function fakeHub({ repos = { [REPO]: FILES }, gated = ['meta-llama/Llama-3.2-3B'], fail } = {}) {
  const seen = [];
  const fn = async (url) => {
    seen.push(String(url));
    if (fail) throw new Error('offline');
    const u = new URL(url);
    if (u.host !== 'huggingface.co') return new Response('{}', { status: 404 });
    const repo = u.pathname.replace('/api/models/', '');
    if (gated.includes(repo)) return new Response('{}', { status: 401 });
    return repos[repo] ? Response.json({ id: repo, siblings: repos[repo] }) : new Response('{}', { status: 404 });
  };
  fn.seen = seen;
  return fn;
}

describe('references and file picking', () => {
  it('accepts hf.co references and pasted links, keeps case, and rejects anything else', () => {
    expect(parseHfRef(`hf.co/${REPO}:Q4_K_M`)).toEqual({ repo: REPO, quant: 'Q4_K_M' });
    expect(parseHfRef(`hf.co/${REPO}`)).toEqual({ repo: REPO, quant: null });
    expect(parseHfRef(`https://huggingface.co/${REPO}/tree/main`)).toEqual({ repo: REPO, quant: null });
    for (const bad of ['llama3.2:3b', 'hf.co/onlyowner', 'hf.co/a/b/c', 'hf.co/../x', 'hf.co/a/b:Q4:Q5', 'hf.co/a/b:bad quant']) {
      expect(() => parseHfRef(bad)).toThrow(HfError);
    }
  });

  it('keeps the file-picking rules the CLI relied on', () => {
    expect(pickGgufFile(['README.md', 'm-Q8_0.gguf', 'm-Q4_K_M.gguf', 'mmproj-F16.gguf'])).toBe('m-Q4_K_M.gguf');
    expect(pickGgufFile(['m-Q4_K_M-00001-of-00003.gguf', 'm-Q8_0.gguf'])).toBe('m-Q8_0.gguf');
    expect(pickGgufFile(['README.md'])).toBeNull();
    expect(looksLikeGgufRepo('openjev/openjev-GGUF')).toBe(true);
  });

  it('separates usable quantisations from files it cannot download, with a reason', () => {
    const { quants, unsupported } = classifyFiles(FILES.map((f) => ({ file: f.rfilename, sizeBytes: f.size })));
    expect(quants.map((q) => q.quant).sort()).toEqual(['F16', 'Q2_K', 'Q4_K_M', 'Q8_0']);
    expect(unsupported.map((u) => u.file)).toEqual(['mmproj-Llama-F16.gguf', 'big/Llama-3.2-3B-Instruct-Q6_K-00001-of-00002.gguf', 'Llama-3.2-3B-Instruct.gguf']);
    expect(unsupported.every((u) => u.reason.length > 10)).toBe(true);
  });
});

describe('listHfVariants', () => {
  it('lists several quantisations with real sizes and fit, smallest first, recommending Q4_K_M', async () => {
    const r = await listHfVariants(`hf.co/${REPO}`, { budget: memoryBudget(nvidia8), installed: [`hf.co/${REPO}:Q8_0`], fetchImpl: fakeHub() });
    expect(r.variants.map((v) => v.name)).toEqual([`hf.co/${REPO}:Q2_K`, `hf.co/${REPO}:Q4_K_M`, `hf.co/${REPO}:Q8_0`, `hf.co/${REPO}:F16`]);
    expect(r.variants.map((v) => v.fit)).toEqual(['fits', 'fits', 'fits', 'too_large']);
    expect(r.variants[1]).toMatchObject({ quantization: 'Q4_K_M', sizeBytes: 1.9 * GB, installed: false });
    expect(r.variants[1].estimatedMemoryBytes).toBe(Math.round(1.9 * GB * 1.2));
    expect(r.variants[2].installed).toBe(true);
    expect(r.recommended).toBe(`hf.co/${REPO}:Q4_K_M`);
    expect(r.alternative).toBeNull();
  });

  it('offers a compatible alternative when the recommended quantisation does not fit', async () => {
    const small = { accelerator: 'nvidia', runtimeAcceleration: 'gpu', gpus: [{ memoryTotalMb: 2560 }], memory: { totalBytes: 2 * GB } };
    const r = await listHfVariants(`hf.co/${REPO}`, { budget: memoryBudget(small), fetchImpl: fakeHub() });
    expect(r.variants.find((v) => v.name === r.recommended).fit).toBe('too_large');
    expect(r.alternative).toBe(`hf.co/${REPO}:Q2_K`);
  });

  it('rejects a repository with no GGUF files and says what it has instead', async () => {
    const hub = fakeHub({ repos: { 'a/b': [{ rfilename: 'model.safetensors', size: 5 }] } });
    await expect(listHfVariants('hf.co/a/b', { fetchImpl: hub })).rejects.toMatchObject({ kind: 'unsupported', message: expect.stringMatching(/no GGUF files.*safetensors/) });
  });

  it('rejects a repository whose GGUF files are all split or unlabelled', async () => {
    const hub = fakeHub({ repos: { 'a/b': [{ rfilename: 'm-Q4_K_M-00001-of-00002.gguf', size: 5 }] } });
    await expect(listHfVariants('hf.co/a/b', { fetchImpl: hub })).rejects.toMatchObject({ kind: 'unsupported' });
  });

  it('says clearly when a model is missing, gated or Hugging Face cannot be reached', async () => {
    await expect(listHfVariants('hf.co/no/such', { fetchImpl: fakeHub() })).rejects.toMatchObject({ kind: 'not_found' });
    await expect(listHfVariants('hf.co/meta-llama/Llama-3.2-3B', { fetchImpl: fakeHub() })).rejects.toMatchObject({ kind: 'gated', message: expect.stringMatching(/private or needs you to accept/) });
    await expect(listHfVariants(`hf.co/${REPO}`, { fetchImpl: fakeHub({ fail: true }) })).rejects.toMatchObject({ kind: 'unreachable' });
  });

  it('sizes one quantisation case-insensitively and refuses one the repository does not have', async () => {
    expect(await hfVariantSize(`hf.co/${REPO}:q4_k_m`, { fetchImpl: fakeHub() })).toBe(1.9 * GB);
    await expect(hfVariantSize(`hf.co/${REPO}:Q3_K_S`, { fetchImpl: fakeHub() })).rejects.toMatchObject({ kind: 'unsupported' });
    await expect(hfVariantSize(`hf.co/${REPO}`, { fetchImpl: fakeHub() })).rejects.toMatchObject({ kind: 'invalid' });
  });
});

describe('model API with Hugging Face models', () => {
  let ollama, calls, app, base, hub, machine, pullFailures, installed;
  const NAME = `hf.co/${REPO}:Q4_K_M`;
  const mgmt = (p, { method = 'GET', body } = {}) => fetch(base + p, { method, headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const pulled = () => calls.filter((c) => c.url === '/api/pull').map((c) => c.body.model);

  beforeEach(async () => {
    calls = [];
    pullFailures = 0;
    installed = [{ name: 'llama3.2:3b', size: 2e9, details: { quantization_level: 'Q4_K_M' } }];
    machine = { hostname: 'box', platform: 'linux', release: '6', arch: 'x64', cpu: { model: 'c', cores: 4 }, ...nvidia8 };
    ollama = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => {
        const body = b ? JSON.parse(b) : null;
        calls.push({ url: req.url, method: req.method, body });
        const j = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
        if (req.url === '/api/version') return j({ version: '0.5.1' });
        if (req.url === '/api/tags') return j({ models: installed });
        if (req.url === '/api/ps') return j({ models: [] });
        if (req.url === '/api/pull') {
          if (pullFailures-- > 0) return j({ error: 'connection reset' }, 500);
          installed.push({ name: body.model, size: 1.9 * GB, details: { quantization_level: 'Q4_K_M' } });
          return j({ status: 'success' });
        }
        if (req.url === '/api/generate') return j({ load_duration: 1e9 });
        if (req.url === '/api/delete') { installed = installed.filter((m) => m.name !== body.model); return j({}); }
        if (req.url === '/v1/chat/completions') return j({ choices: [{ message: { role: 'assistant', content: 'hi from hf' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 3 } });
        j({}, 404);
      });
    });
    await new Promise((r) => ollama.listen(0, '127.0.0.1', r));
    hub = fakeHub();
    app = createLocalServer({ configDir: emptyGrantsDir('badgr-local-hf-'), ollama: new OllamaClient(`http://127.0.0.1:${ollama.address().port}`), detect: async () => machine, registryFetch: hub });
    base = `http://127.0.0.1:${(await app.listen(0)).port}`;
  });
  afterEach(async () => { await app.close(); await new Promise((r) => ollama.close(r)); });

  it('lists a Hugging Face model\'s variants, keeping the repository case, with sizes and fit', async () => {
    const d = await (await mgmt(`/api/model-variants?name=${encodeURIComponent(`hf.co/${REPO}`)}`)).json();
    expect(d).toMatchObject({ source: 'huggingface', name: `hf.co/${REPO}`, recommended: NAME, memory: { basis: 'gpu' } });
    expect(d.variants).toHaveLength(4);
    expect(d.unsupported.length).toBe(3);
    expect(hub.seen[0]).toContain(`/api/models/${REPO}`);
    const pasted = await (await mgmt(`/api/model-variants?name=${encodeURIComponent(`https://huggingface.co/${REPO}`)}`)).json();
    expect(pasted.variants).toHaveLength(4);
  });

  it('still lists Ollama library variants exactly as before (no regression)', async () => {
    const reg = async (url) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/tags/list')) return Response.json({ tags: ['3b'] });
      return Response.json({ config: { size: 100 }, layers: [{ size: 2 * GB }] });
    };
    const other = createLocalServer({ configDir: emptyGrantsDir('bl-ol-'), ollama: new OllamaClient(`http://127.0.0.1:${ollama.address().port}`), detect: async () => machine, registryFetch: reg });
    const { port } = await other.listen(0);
    const d = await (await fetch(`http://127.0.0.1:${port}/api/model-variants?name=Llama3.2`, { headers: { 'x-badgr-local': '1' } })).json();
    expect(d).toMatchObject({ source: 'ollama', name: 'llama3.2' });
    expect(d.variants[0]).toMatchObject({ name: 'llama3.2:3b', installed: true });
    await other.close();
  });

  it('answers clearly for unsupported formats, gated and missing models', async () => {
    const q = (n) => mgmt(`/api/model-variants?name=${encodeURIComponent(n)}`);
    hub = null;
    let r = await q('hf.co/no/such');
    expect(r.status).toBe(404);
    r = await q('hf.co/meta-llama/Llama-3.2-3B');
    expect(r.status).toBe(422);
    expect((await r.json()).error).toMatch(/private or needs you to accept/);
  });

  it('downloads an approved model through Ollama pull, and it then appears with the other models', async () => {
    const r = await mgmt('/api/models/pull', { method: 'POST', body: { name: NAME } });
    expect(await r.json()).toMatchObject({ ok: true, fit: 'fits', sizeBytes: 1.9 * GB });
    expect(pulled()).toEqual([NAME]);
    const d = await (await mgmt('/api/overview')).json();
    expect(d.ollama.installed.map((m) => m.name)).toContain(NAME);
    expect(d.ollama.installed.find((m) => m.name === NAME)).toMatchObject({ fit: 'fits', quantization: 'Q4_K_M' });
  });

  it('requires approval for a large download and downloads nothing until approved', async () => {
    const big = `hf.co/${REPO}:Q8_0`;
    let r = await mgmt('/api/models/pull', { method: 'POST', body: { name: big } });
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ needsApproval: true, sizeBytes: 3.4 * GB });
    expect(pulled()).toEqual([]); // the user declined: no pull was ever sent
    r = await mgmt('/api/models/pull', { method: 'POST', body: { name: big, approved: true } });
    expect(r.status).toBe(200);
    expect(pulled()).toEqual([big]);
  });

  it('refuses a model that needs more memory than this computer has unless forced', async () => {
    const huge = `hf.co/${REPO}:F16`;
    let r = await mgmt('/api/models/pull', { method: 'POST', body: { name: huge, approved: true } });
    expect(r.status).toBe(409);
    expect((await r.json()).fit).toBe('too_large');
    expect(pulled()).toEqual([]);
    r = await mgmt('/api/models/pull', { method: 'POST', body: { name: huge, approved: true, force: true } });
    expect(r.status).toBe(200);
  });

  it('rejects a quantisation the repository does not have, a gated model and a malformed name without downloading', async () => {
    let r = await mgmt('/api/models/pull', { method: 'POST', body: { name: `hf.co/${REPO}:Q3_K_S`, approved: true } });
    expect(r.status).toBe(422);
    expect((await r.json()).error).toMatch(/no usable Q3_K_S/);
    r = await mgmt('/api/models/pull', { method: 'POST', body: { name: 'hf.co/meta-llama/Llama-3.2-3B:Q4_K_M', approved: true } });
    expect(r.status).toBe(422);
    r = await mgmt('/api/models/pull', { method: 'POST', body: { name: 'hf.co/a/b/c:Q4_K_M' } });
    expect(r.status).toBe(400);
    expect(pulled()).toEqual([]);
  });

  it('recovers safely from an interrupted download: clear message, nothing half-registered, retry works', async () => {
    pullFailures = 1;
    let r = await mgmt('/api/models/pull', { method: 'POST', body: { name: NAME } });
    expect(r.status).toBe(502);
    expect((await r.json()).error).toMatch(/did not finish.*start it again/);
    expect(installed.map((m) => m.name)).not.toContain(NAME);
    r = await mgmt('/api/models/pull', { method: 'POST', body: { name: NAME } });
    expect(r.status).toBe(200);
    expect(installed.map((m) => m.name)).toContain(NAME);
  });

  it('does not download anything when Hugging Face cannot be reached', async () => {
    const offline = createLocalServer({ configDir: emptyGrantsDir('bl-hf-off-'), ollama: new OllamaClient(`http://127.0.0.1:${ollama.address().port}`), detect: async () => machine, registryFetch: fakeHub({ fail: true }) });
    const { port } = await offline.listen(0);
    const r = await fetch(`http://127.0.0.1:${port}/api/models/pull`, { method: 'POST', headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: JSON.stringify({ name: NAME }) });
    expect(r.status).toBe(502);
    expect(pulled()).toEqual([]);
    await offline.close();
  });

  it('starts, stops and removes a downloaded model whose name contains slashes', async () => {
    await mgmt('/api/models/pull', { method: 'POST', body: { name: NAME } });
    const enc = encodeURIComponent(NAME);
    expect((await mgmt(`/api/models/${enc}/load`, { method: 'POST' })).status).toBe(200);
    expect(calls.find((c) => c.url === '/api/generate' && c.body.keep_alive === '5m').body.model).toBe(NAME);
    expect((await mgmt(`/api/models/${enc}/unload`, { method: 'POST' })).status).toBe(200);
    expect(calls.find((c) => c.url === '/api/generate' && c.body.keep_alive === 0).body.model).toBe(NAME);
    expect((await mgmt(`/api/models/${enc}`, { method: 'DELETE' })).status).toBe(200);
    expect(installed.map((m) => m.name)).not.toContain(NAME);
  });

  it('runs Playground inference locally, and performance shows only measured values', async () => {
    await mgmt('/api/models/pull', { method: 'POST', body: { name: NAME } });
    const r = await mgmt('/api/playground', { method: 'POST', body: { model: NAME, messages: [{ role: 'user', content: 'hello' }] } });
    expect(r.status).toBe(200);
    expect(JSON.stringify(await r.json())).toContain('hi from hf');
    const chat = calls.find((c) => c.url === '/v1/chat/completions');
    expect(chat.body.model).toBe(NAME);
    const { performance } = await (await mgmt('/api/requests')).json();
    const row = performance.find((p) => p.model === NAME);
    expect(row).toMatchObject({ quantization: 'Q4_K_M' });
    expect(row.memoryBytes).toBe(Math.round(1.9 * GB * 1.2));
    // Local inference: nothing but this computer's Ollama and the model list was contacted.
    expect(hub.seen.every((u) => u.startsWith('https://huggingface.co/api/models/'))).toBe(true);
  });

  it('an Ollama library model still downloads exactly as before and needs no approval', async () => {
    const reg = async (url) => (new URL(url).pathname.endsWith('/tags/list') ? Response.json({ tags: ['3b'] }) : Response.json({ config: { size: 1 }, layers: [{ size: 3 * GB }] }));
    const other = createLocalServer({ configDir: emptyGrantsDir('bl-ol2-'), ollama: new OllamaClient(`http://127.0.0.1:${ollama.address().port}`), detect: async () => machine, registryFetch: reg });
    const { port } = await other.listen(0);
    const r = await fetch(`http://127.0.0.1:${port}/api/models/pull`, { method: 'POST', headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: JSON.stringify({ name: 'llama3.2:3b' }) });
    expect(r.status).toBe(200);
    expect(pulled()).toEqual(['llama3.2:3b']);
    await other.close();
  });
});
