/**
 * Regression tests for the dashboard fixes: requests are counted per client id (not display name), macOS memory
 * counts reclaimable pages, the CLI is detected with a command that exists, the Badgr Cloud backup preset is
 * accepted by the existing validation and stays off, and the dashboard carries the simplified layout.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RequestLog } from '../src/requestLog.js';
import { createLocalServer } from '../src/server.js';
import { OllamaClient } from '../src/ollama.js';
import { detectMachine, parseVmStat, parseMeminfoAvailable } from '../src/machine.js';
import { byoEligibility } from '../src/byo.js';
import { emptyGrantsDir } from './helpers/configDir.js';

describe('request counts are per client id', () => {
  it('keeps two clients with the same name apart', () => {
    const log = new RequestLog();
    log.begin({ client: 'container-test', clientId: 'client_aaaa', model: 'm' }).finish({ ok: true, httpStatus: 200 });
    log.begin({ client: 'container-test', clientId: 'client_aaaa', model: 'm' }).finish({ ok: true, httpStatus: 200 });
    log.begin({ client: 'container-test', clientId: 'client_bbbb', model: 'm' }); // still active
    const s = log.summary();
    expect(s.byClientId).toEqual({ client_aaaa: 2, client_bbbb: 1 });
    expect(s.activeByClientId).toEqual({ client_bbbb: 1 });
    expect(log.list({ clientId: 'client_bbbb' })).toHaveLength(1);
  });

  it('ignores a client id that is not shaped like a real one', () => {
    const log = new RequestLog();
    log.begin({ client: 'x', clientId: 'Bearer bl_secret', model: 'm' }).finish({ ok: true, httpStatus: 200 });
    expect(log.list()[0].clientId).toBeNull();
    expect(JSON.stringify(log.list())).not.toContain('bl_secret');
  });
});

describe('server counts same-named clients separately', () => {
  let fake, app, base, dir;
  const machine = { hostname: 'box', platform: 'linux', release: '6', arch: 'x64', cpu: { model: 'cpu', cores: 4 }, memory: { totalBytes: 16e9, freeBytes: 1e9, availableBytes: 9e9 }, gpus: [], accelerator: 'none' };
  const mgmt = (p, { method = 'GET', body } = {}) => fetch(base + p, { method, headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });

  beforeEach(async () => {
    const server = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => {
        const json = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
        if (req.url === '/api/version') return json({ version: '0.5.1' });
        if (req.url === '/api/tags') return json({ models: [{ name: 'm:1b', size: 1e9, details: {} }] });
        if (req.url === '/api/ps') return json({ models: [] });
        if (req.url === '/v1/chat/completions') return json({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
        json({});
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    fake = { server, url: `http://127.0.0.1:${server.address().port}` };
    dir = emptyGrantsDir('badgr-local-dash-');
    app = createLocalServer({ configDir: dir, ollama: new OllamaClient(fake.url), detect: async () => machine });
    base = `http://127.0.0.1:${(await app.listen(0)).port}`;
  });
  afterEach(async () => { await app.close(); await new Promise((r) => fake.server.close(r)); });

  it('gives each key its own request count', async () => {
    const a = await (await mgmt('/api/clients', { method: 'POST', body: { label: 'container-test' } })).json();
    const b = await (await mgmt('/api/clients', { method: 'POST', body: { label: 'container-test' } })).json();
    const send = (key) => fetch(base + '/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm:1b', messages: [{ role: 'user', content: 'hi' }] }) });
    for (let i = 0; i < 3; i++) expect((await send(a.key)).status).toBe(200);
    expect((await send(b.key)).status).toBe(200);
    const o = await (await mgmt('/api/overview')).json();
    const byId = Object.fromEntries(o.clients.map((c) => [c.id, c.requests]));
    expect(byId[a.client.id]).toBe(3);
    expect(byId[b.client.id]).toBe(1);
    const filtered = await (await mgmt(`/api/requests?clientId=${b.client.id}`)).json();
    expect(filtered.entries).toHaveLength(1);
  });

  it('shows the port the gateway is really on, not the saved default', async () => {
    const o = await (await mgmt('/api/overview')).json();
    expect(o.gateway.baseUrl).toBe(`${base}/v1`);
    expect(o.gateway.baseUrl).not.toContain(':11435');
  });

  it('serves the simplified overview, with the key label, endpoint copy, provider sign-up and no GPU checklist on it', async () => {
    const html = await (await fetch(base + '/')).text();
    expect(html).toContain('Connect any application');
    expect(html).toContain('Badgr Local API key');
    expect(html).toContain('Become a compute provider');
    expect(html).toContain('https://aibadgr.com/supply');
    expect(html).toContain('Backup inference');
    expect(html).toContain('id: \'earn-gpu-link\', href: \'https://aibadgr.com/supply\''); // the Overview page links to earning with your GPU
    const overview = html.slice(html.indexOf('function renderOverview'), html.indexOf('function fillByo'));
    expect(overview).not.toContain('/api/byo');
    expect(overview).not.toContain('Connect this machine to Badgr (BYO GPU)');
    expect(overview).not.toContain('badgr launch open-webui'); // app-specific commands live in the docs
  });
});

describe('available memory', () => {
  const vm = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                4294.
Pages active:                             82256.
Pages inactive:                           79552.
Pages speculative:                         2070.
Pages purgeable:                             18.
`;
  it('counts free, inactive, speculative and purgeable pages on macOS', () => {
    expect(parseVmStat(vm)).toBe((4294 + 79552 + 2070 + 18) * 16384);
  });
  it('reads MemAvailable on Linux', () => {
    expect(parseMeminfoAvailable('MemTotal: 8000000 kB\nMemAvailable:    4000000 kB\n')).toBe(4000000 * 1024);
  });
  it('returns null, not zero, for text it cannot read', () => {
    expect(parseVmStat('garbage')).toBeNull();
    expect(parseMeminfoAvailable('nothing')).toBeNull();
  });
  const fakeOs = (o) => ({ hostname: () => 'mac', platform: () => 'darwin', release: () => '24', arch: () => 'arm64', cpus: () => [{ model: 'M2' }], totalmem: () => 8 * 2 ** 30, freemem: () => 100e6, ...o });
  it('reports what a Mac can really use instead of the near-empty "free" figure', async () => {
    const m = await detectMachine({ exec: async (f) => { if (f === 'vm_stat') return vm; throw new Error('ENOENT'); }, osModule: fakeOs() });
    expect(m.memory.freeBytes).toBe(100e6);
    expect(m.memory.availableBytes).toBe((4294 + 79552 + 2070 + 18) * 16384);
  });
  it('never reports more available memory than the machine has', async () => {
    const huge = vm.replace('Pages inactive:                           79552.', 'Pages inactive:                           99999999.');
    const m = await detectMachine({ exec: async (f) => { if (f === 'vm_stat') return huge; throw new Error('x'); }, osModule: fakeOs() });
    expect(m.memory.availableBytes).toBe(8 * 2 ** 30);
  });
  it('falls back to the OS figure when vm_stat cannot be read', async () => {
    const m = await detectMachine({ exec: async () => { throw new Error('ENOENT'); }, osModule: fakeOs() });
    expect(m.memory.availableBytes).toBe(100e6);
  });
});

describe('CLI detection', () => {
  const linuxGpu = { hostname: 'b', platform: 'linux', accelerator: 'nvidia', gpus: [{ name: 'RTX' }] };
  it('asks the CLI for --help, because it has no --version flag', async () => {
    const calls = [];
    const exec = async (file, args) => { calls.push([file, ...args]); if (file === 'badgr' && args[0] === '--version') throw new Error('Unknown command'); return file === 'docker' ? '{"nvidia":{}}' : 'ok'; };
    const r = await byoEligibility(linuxGpu, { exec });
    expect(r.checks.find((c) => c.id === 'cli').ok).toBe(true);
    expect(calls).toContainEqual(['badgr', '--help']);
    expect(calls).not.toContainEqual(['badgr', '--version']);
  });
  it('still reports the CLI as missing when it is not installed', async () => {
    const exec = async (file) => { if (file === 'badgr') throw new Error('ENOENT'); return '{"nvidia":{}}'; };
    const r = await byoEligibility(linuxGpu, { exec });
    expect(r.checks.find((c) => c.id === 'cli').ok).toBe(false);
    expect(r.eligible).toBe(false);
  });
});

describe('Badgr Cloud backup preset', () => {
  let app, base, dir;
  const mgmt = (p, { method = 'GET', body } = {}) => fetch(base + p, { method, headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  beforeEach(async () => {
    dir = emptyGrantsDir('badgr-local-cloud-');
    app = createLocalServer({ configDir: dir, ollama: new OllamaClient('http://127.0.0.1:1'), detect: async () => ({ hostname: 'b', platform: 'linux', release: '6', arch: 'x64', cpu: { model: 'c', cores: 1 }, memory: { totalBytes: 1e9, freeBytes: 1e8, availableBytes: 5e8 }, gpus: [], accelerator: 'none' }) });
    base = `http://127.0.0.1:${(await app.listen(0)).port}`;
    await mgmt('/api/settings', { method: 'PUT', body: { features: { cloudBackup: true } } });
  });
  afterEach(async () => { await app.close(); });

  it('is off by default', async () => {
    const s = await (await mgmt('/api/settings')).json();
    expect(s.fallback.enabled).toBe(false);
    expect(s.fallback.baseUrl).toBe('');
  });

  it('accepts the Badgr Cloud settings but sends nothing until the key, approval and switch are all in place', async () => {
    const put = await mgmt('/api/settings', { method: 'PUT', body: { fallback: { enabled: false, baseUrl: 'https://aibadgr.com/v1', model: 'premium', inputUsdPerMTok: 0.65, outputUsdPerMTok: 1.2, monthlyCapUsd: 1, maxOutputTokens: 1024 } } });
    expect(put.status).toBe(200);
    const o = await (await mgmt('/api/overview')).json();
    expect(o.backup.enabled).toBe(false);
    expect(o.backup.ready).toBe(false);
    // Turning it on still needs the key and an explicit approval of the host.
    await mgmt('/api/settings', { method: 'PUT', body: { fallback: { enabled: true, baseUrl: 'https://aibadgr.com/v1', model: 'premium', inputUsdPerMTok: 0.65, outputUsdPerMTok: 1.2, monthlyCapUsd: 1, maxOutputTokens: 1024 } } });
    const on = await (await mgmt('/api/overview')).json();
    expect(on.backup.ready).toBe(false);
    expect(on.backup.missing.join(' ')).toMatch(/key|approval/);
  });

  it('refuses a plain-http provider address', async () => {
    const r = await mgmt('/api/settings', { method: 'PUT', body: { fallback: { baseUrl: 'http://aibadgr.com/v1' } } });
    expect(r.status).toBe(400);
  });
});
