/**
 * Capability-aware model compatibility: which models may choose tools on their own. The classification is data from real measurements
 * (scripts/tool-selection-matrix.mjs); these tests prove the policy built on it (what is offered, what is labelled, what stays
 * plain inference), not any model's judgement. Real HTTP against FAKE Ollama and SearXNG services.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import { createLocalServer } from '../src/server.js';
import { OllamaClient } from '../src/ollama.js';
import { toolSupport, automaticToolsAllowed, RECOMMENDED_TOOL_MODEL } from '../src/modelSupport.js';
import { listHfVariants } from '../src/hfModels.js';
import { CONTEXT_TOKENS } from '../src/llamacpp.js';
import { emptyGrantsDir } from './helpers/configDir.js';

describe('toolSupport classification', () => {
  it('verifies the recommended model, only for the measured quantisation', () => {
    expect(toolSupport(RECOMMENDED_TOOL_MODEL).level).toBe('verified');
    expect(toolSupport('hf.co/Bartowski/Qwen2.5-7B-Instruct-GGUF:q4_k_m').level).toBe('verified');   // case does not matter
    expect(toolSupport('hf.co/someone-else/Qwen2.5-7B-Instruct-GGUF:Q4_K_M').level).toBe('unverified');   // another publisher's file is a different artifact
    const other = toolSupport('hf.co/bartowski/Qwen2.5-7B-Instruct-GGUF:Q8_0');
    expect(other.level).toBe('unverified');
    expect(other.detail).toMatch(/Q4_K_M/);
    expect(toolSupport('hf.co/bartowski/Qwen2.5-7B-Instruct-GGUF').level).toBe('unverified');
  });
  it('marks models measured as unreliable, only for the measured file', () => {
    for (const n of ['hf.co/Qwen/Qwen2.5-3B-Instruct-GGUF:Q4_K_M', 'hf.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF:Q4_K_M', 'hf.co/unsloth/Qwen3-4B-Instruct-2507-GGUF:Q4_K_M']) {
      const s = toolSupport(n);
      expect(s.level, n).toBe('not_recommended');
      expect(s.recommended).toBe(RECOMMENDED_TOOL_MODEL);
      expect(s.detail).toMatch(/Measured/);
      expect(automaticToolsAllowed(n)).toBe(false);
    }
  });
  it('does not carry a measured verdict to another quantisation or publisher', () => {
    expect(toolSupport('hf.co/Qwen/Qwen2.5-3B-Instruct-GGUF:Q8_0').level).toBe('unverified');
    expect(toolSupport('hf.co/bartowski/Qwen2.5-3B-Instruct-GGUF:Q4_K_M').level).toBe('unverified');
  });
  it('labels everything else unverified and keeps automatic tools on for it', () => {
    for (const n of ['qwen3:8b', 'mistral:7b', 'hf.co/acme/Some-New-Model-GGUF:Q4_K_M', '']) {
      expect(toolSupport(n).level, n).toBe('unverified');
      expect(automaticToolsAllowed(n)).toBe(true);
    }
  });
  it('lists a repository\'s variants with their tool support through the Hugging Face listing', async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ siblings: [{ rfilename: 'Qwen2.5-7B-Instruct-Q4_K_M.gguf', size: 4.6e9 }] }), { status: 200 });
    const r = await listHfVariants('hf.co/bartowski/Qwen2.5-7B-Instruct-GGUF', { fetchImpl });
    expect(r.recommended).toBe(RECOMMENDED_TOOL_MODEL);
    expect(toolSupport(r.variants[0].name).level).toBe('verified');
  });
});

function listen(handler) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const call = { url: req.url, body: body ? JSON.parse(body) : null };
      calls.push(call);
      const [status, obj] = handler(call);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, calls, url: `http://127.0.0.1:${server.address().port}` })));
}
const reply = (content) => ({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
const machine = { hostname: 'box', platform: 'linux', release: '6', arch: 'x64', cpu: { model: 'cpu', cores: 4 }, memory: { totalBytes: 16e9, freeBytes: 4e9 }, gpus: [], accelerator: 'none' };
const MODELS = [RECOMMENDED_TOOL_MODEL, 'hf.co/Qwen/Qwen2.5-3B-Instruct-GGUF:Q4_K_M', 'fakemodel:3b'];

describe('gateway policy by model support', () => {
  let ollama, searx, app, base, key;
  const mgmt = (p, { method = 'GET', body } = {}) => fetch(base + p, { method, headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const chat = (model, headers = {}) => fetch(base + '/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headers }, body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Write a poem about rain.' }] }) });
  const chatCalls = () => ollama.calls.filter((c) => c.url === '/v1/chat/completions');
  beforeEach(async () => {
    ollama = await listen((c) => (c.url === '/v1/chat/completions' ? [200, reply('a poem')] : c.url === '/api/tags' ? [200, { models: MODELS.map((name) => ({ name, size: 2e9, modified_at: '2026-01-01', details: { parameter_size: '3B', quantization_level: 'Q4_K_M' } })) }] : c.url === '/api/version' ? [200, { version: '0.5.0' }] : c.url === '/api/ps' ? [200, { models: [] }] : c.url === '/v1/models' ? [200, { object: 'list', data: MODELS.map((id) => ({ id, object: 'model' })) }] : [404, {}]));
    searx = await listen(() => [200, { results: [] }]);
    app = createLocalServer({ configDir: emptyGrantsDir('badgr-local-support-'), ollama: new OllamaClient(ollama.url), detect: async () => machine, machineId: null });
    base = `http://127.0.0.1:${(await app.listen(0)).port}`;
    key = (await (await mgmt('/api/clients', { method: 'POST', body: { label: 'App' } })).json()).key;
    await mgmt('/api/settings', { method: 'PUT', body: { searxngUrl: searx.url } });
    await mgmt('/api/capabilities/web_search/enable', { method: 'POST' });
  });
  afterEach(async () => { await app.close(); ollama.server.close(); searx.server.close(); });

  it('offers the tools to a verified model and records that it is verified', async () => {
    const j = await (await chat(RECOMMENDED_TOOL_MODEL)).json();
    expect(chatCalls()[0].body.tools.map((t) => t.function.name)).toContain('web_search');
    expect(j.badgr.capabilities).toMatchObject({ mode: 'automatic', modelSupport: 'verified' });
  });
  it('offers the tools to an unverified model and says it is unverified', async () => {
    const j = await (await chat('fakemodel:3b')).json();
    expect(chatCalls()[0].body.tools.length).toBeGreaterThan(0);
    expect(j.badgr.capabilities.modelSupport).toBe('unverified');
  });
  it('keeps a not-recommended model on plain inference: no tools, no hint, the answer still arrives', async () => {
    const res = await chat('hf.co/Qwen/Qwen2.5-3B-Instruct-GGUF:Q4_K_M');
    expect((await res.json()).choices[0].message.content).toBe('a poem');
    const sent = chatCalls()[0].body;
    expect(sent.tools).toBeUndefined();
    expect(sent.messages).toHaveLength(1);
  });
  it('still lets the caller opt a not-recommended model in explicitly', async () => {
    await chat('hf.co/Qwen/Qwen2.5-3B-Instruct-GGUF:Q4_K_M', { 'x-badgr-capabilities': 'on' });
    expect(chatCalls()[0].body.tools.map((t) => t.function.name)).toContain('web_search');
  });
  it('shows each installed model\'s tool support in the overview', async () => {
    const o = await (await mgmt('/api/overview')).json();
    const by = Object.fromEntries(o.ollama.installed.map((m) => [m.name, m.toolSupport.level]));
    expect(by[RECOMMENDED_TOOL_MODEL]).toBe('verified');
    expect(by['hf.co/Qwen/Qwen2.5-3B-Instruct-GGUF:Q4_K_M']).toBe('not_recommended');
    expect(by['fakemodel:3b']).toBe('unverified');
  });
});

describe('llama-server context', () => {
  it('is bounded so a long-context model cannot reserve tens of GB of memory', () => {
    expect(CONTEXT_TOKENS).toBeGreaterThanOrEqual(8192);
    expect(CONTEXT_TOKENS).toBeLessThanOrEqual(32768);
  });
});

describe('Ollama-named models measured through the /v1 battery', () => {
  it('verifies the 7B tool model and keeps plain inference for the three that misfired', () => {
    expect(toolSupport('qwen2.5:7b').level).toBe('verified');
    expect(automaticToolsAllowed('qwen2.5:7b')).toBe(true);
    for (const n of ['llama3.2:3b', 'qwen2.5:3b', 'phi4-mini', 'Phi4-Mini:latest']) {
      expect(toolSupport(n).level, n).toBe('not_recommended');
      expect(toolSupport(n).detail).toMatch(/Measured/);
      expect(automaticToolsAllowed(n), n).toBe(false);
    }
    expect(toolSupport('qwen2.5:14b').level).toBe('unverified');   // another size is a different file: no verdict is carried over
    expect(toolSupport('qwen2.5:7b-instruct-q8_0').level).toBe('unverified');
  });
});
