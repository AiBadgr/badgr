/**
 * The Skills tab and "Test your skills": skills are no longer buried in Settings, the test runs the real managed flow
 * (a model asks for web_search, a SearXNG answers, the model replies), reports which skill ran, and can never use the
 * paid backup.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocalServer } from '../src/server.js';
import { OllamaClient } from '../src/ollama.js';
import { emptyGrantsDir } from './helpers/configDir.js';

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

const msg = (content, tool_calls) => ({ choices: [{ message: { role: 'assistant', content, ...(tool_calls ? { tool_calls } : {}) }, finish_reason: tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 8 } });
const searchCall = [{ id: 'call_1', type: 'function', function: { name: 'web_search', arguments: JSON.stringify({ query: 'RTX 4090 rental prices' }) } }];
const machine = { hostname: 'box', platform: 'darwin', release: '24', arch: 'arm64', cpu: { model: 'cpu', cores: 4 }, memory: { totalBytes: 8e9, freeBytes: 1e8, availableBytes: 2e9 }, gpus: [], accelerator: 'apple-silicon' };

let ollama, searx, backup, app, base, script;
const mgmt = (p, { method = 'GET', body } = {}) => fetch(base + p, { method, headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
const test = (body) => mgmt('/api/skills/test', { method: 'POST', body });

beforeEach(async () => {
  let n = 0;
  script = (i) => (i === 0 ? [200, msg('', searchCall)] : [200, msg('Prices start near $0.40 per hour, per https://a.example/x.')]);
  ollama = await listen((c) => {
    if (c.url === '/v1/chat/completions') return script(n++, c.body);
    if (c.url === '/api/version') return [200, { version: '0.5.1' }];
    if (c.url === '/api/tags') return [200, { models: [{ name: 'qwen2.5:3b', size: 2e9, details: {} }] }];
    if (c.url === '/api/ps') return [200, { models: [] }];
    return [404, {}];
  });
  searx = await listen(() => [200, { results: [{ title: 'GPU prices', url: 'https://a.example/x', content: 'RTX 4090 from $0.40/hr' }] }]);
  backup = await listen(() => [200, { choices: [{ message: { role: 'assistant', content: 'PAID BACKUP' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }]);
  const dir = emptyGrantsDir('badgr-local-skills-');
  app = createLocalServer({ configDir: dir, ollama: new OllamaClient(ollama.url), detect: async () => machine });
  base = `http://127.0.0.1:${(await app.listen(0)).port}`;
});
afterEach(async () => {
  await app.close();
  for (const s of [ollama, searx, backup]) await new Promise((r) => s.server.close(r));
});

describe('Tools tab', () => {
  it('has its own section on AI API, with the tools and the test box, and they are not in Settings', async () => {
    const html = await (await fetch(base + '/')).text();
    expect(html).toContain("{ id: 'tools', title: 'Tools', feature: 'skills'");
    expect(html).toContain("'Tools'");
    const skills = html.slice(html.indexOf('var SKILL_NAMES'), html.indexOf('function refresh'));
    for (const text of ['Web search', 'Web page reader', 'Community extensions', 'Test your tools', 'Run test', 'SearXNG']) expect(skills).toContain(text);
    const settings = html.slice(html.indexOf('function renderSettings'), html.indexOf('var SKILL_NAMES'));
    expect(settings).not.toContain('Web access and capabilities');
    expect(settings).not.toContain('SearXNG address');
  });

  it('does not refresh itself while a test is being typed or run', async () => {
    const html = await (await fetch(base + '/')).text();
    // Only the status sections refresh on a timer; Tools, Chat and Settings never do.
    const sections = html.slice(html.indexOf('var SECTIONS'), html.indexOf('var SETTINGS'));
    expect([...sections.matchAll(/id: '([a-z]+)'[^\n]*every: \d+/g)].map((m) => m[1])).toEqual(['models', 'usage', 'bench', 'computer', 'performance', 'hardware']);
  });
});

describe('POST /api/skills/test', () => {
  it('needs an installed model, a task and at least one tool turned on', async () => {
    expect((await test({ model: '../bad', prompt: 'hi' })).status).toBe(400);
    expect((await test({ model: 'qwen2.5:3b', prompt: '   ' })).status).toBe(400);
    const r = await test({ model: 'qwen2.5:3b', prompt: 'hi' });
    expect(r.status).toBe(409);
    expect((await r.json()).error).toMatch(/turn on/i);
    expect(ollama.calls.filter((c) => c.url === '/v1/chat/completions')).toHaveLength(0);
  });

  it('runs a real search task and says which tool was used', async () => {
    await mgmt('/api/settings', { method: 'PUT', body: { searxngUrl: searx.url } });
    await mgmt('/api/capabilities/web_search/enable', { method: 'POST' });
    const r = await test({ model: 'qwen2.5:3b', prompt: 'Search the web for RTX 4090 rental prices.' });
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j.reply).toContain('$0.40');
    expect(j.skills).toEqual([expect.objectContaining({ name: 'web_search', ok: true })]);
    expect(j.toolCalls).toBe(1);
    expect(searx.calls).toHaveLength(1);
  });

  it('says plainly when the tool fails, instead of inventing an answer', async () => {
    await mgmt('/api/settings', { method: 'PUT', body: { searxngUrl: 'http://127.0.0.1:1' } });
    await mgmt('/api/capabilities/web_search/enable', { method: 'POST' });
    script = (i) => (i === 0 ? [200, msg('', searchCall)] : [200, msg('Search is not available right now.')]);
    const j = await (await test({ model: 'qwen2.5:3b', prompt: 'Search for prices.' })).json();
    expect(j.skills[0]).toMatchObject({ name: 'web_search', ok: false });
    expect(j.skills[0].errorCode).toBeTruthy();
  });

  it('works when the model fills the optional limit badly, as small real models do', async () => {
    await mgmt('/api/settings', { method: 'PUT', body: { searxngUrl: searx.url } });
    await mgmt('/api/capabilities/web_search/enable', { method: 'POST' });
    for (const limit of [{ maximum: 10, minimum: 1 }, '1']) {
      const calls = [{ id: 'c', type: 'function', function: { name: 'web_search', arguments: JSON.stringify({ query: 'RTX 4090 rental prices', limit }) } }];
      const before = ollama.calls.filter((c) => c.url === '/v1/chat/completions').length;
      script = (i) => (i === before ? [200, msg('', calls)] : [200, msg('From the results: about $0.34 per hour.')]);
      const j = await (await test({ model: 'qwen2.5:3b', prompt: 'Search the web for RTX 4090 rental prices.' })).json();
      expect(j.skills).toEqual([expect.objectContaining({ name: 'web_search', ok: true })]);
      expect(j.reply).toContain('$0.34');
    }
  });

  it('still fails clearly when a required argument is missing', async () => {
    await mgmt('/api/settings', { method: 'PUT', body: { searxngUrl: searx.url } });
    await mgmt('/api/capabilities/web_search/enable', { method: 'POST' });
    const calls = [{ id: 'c', type: 'function', function: { name: 'web_search', arguments: JSON.stringify({ limit: 3 }) } }];
    script = (i) => (i < 4 ? [200, msg('', calls)] : [200, msg('I could not search.')]);
    const r = await test({ model: 'qwen2.5:3b', prompt: 'Search.' });
    expect(searx.calls).toHaveLength(0);
    const j = await r.json();
    expect(j.error ?? j.skills[0].errorCode).toBeTruthy();
  });

  it('is logged as a Badgr Local test and counts its tool use', async () => {
    await mgmt('/api/settings', { method: 'PUT', body: { searxngUrl: searx.url } });
    await mgmt('/api/capabilities/web_search/enable', { method: 'POST' });
    await test({ model: 'qwen2.5:3b', prompt: 'Search for prices.' });
    const { entries } = await (await mgmt('/api/requests')).json();
    expect(entries[0]).toMatchObject({ client: 'Badgr Local tools test', status: 'ok', toolCalls: 1, route: 'local' });
  });

  it('never uses the paid backup, even when it is fully set up and the local model fails', async () => {
    await mgmt('/api/settings', { method: 'PUT', body: { searxngUrl: searx.url, fallback: { enabled: true, baseUrl: `${backup.url}/v1`, model: 'big', inputUsdPerMTok: 1, outputUsdPerMTok: 2, monthlyCapUsd: 5, maxOutputTokens: 100 } } });
    await mgmt('/api/backup-key', { method: 'PUT', body: { key: 'sk-test-backup-key' } });
    await mgmt('/api/fallback/approve', { method: 'POST' });
    await mgmt('/api/capabilities/web_search/enable', { method: 'POST' });
    script = () => [500, { error: { message: 'model crashed' } }];
    const r = await test({ model: 'qwen2.5:3b', prompt: 'Search for prices.' });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(backup.calls).toHaveLength(0);
  });

  it('refuses the backup model name', async () => {
    await mgmt('/api/capabilities/web_search/enable', { method: 'POST' });
    expect((await test({ model: 'badgr-backup', prompt: 'hi' })).status).toBe(400);
    expect(backup.calls).toHaveLength(0);
  });

  it('is a protected route: it needs the management header', async () => {
    const r = await fetch(base + '/api/skills/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'qwen2.5:3b', prompt: 'hi' }) });
    expect(r.status).toBe(403);
  });
});
