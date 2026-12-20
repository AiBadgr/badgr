/** Launch scope: only local AI is on; cloud and compute features are off by default, refused by the API, and come back when enabled. */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createLocalServer } from '../src/server.js';
import { OllamaClient } from '../src/ollama.js';
import { FEATURE_DEFAULTS } from '../src/config.js';
import { emptyGrantsDir } from './helpers/configDir.js';

const machine = { hostname: 'b', platform: 'linux', release: '6', arch: 'x64', cpu: { model: 'c', cores: 4 }, memory: { totalBytes: 16e9, freeBytes: 4e9 }, gpus: [], accelerator: 'none' };
let app, base;
afterEach(async () => { await app?.close(); });
async function boot(saved) {
  const dir = emptyGrantsDir('badgr-local-ff-');
  if (saved) fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(saved));
  app = createLocalServer({ configDir: dir, ollama: new OllamaClient('http://127.0.0.1:1'), detect: async () => machine });
  base = `http://127.0.0.1:${(await app.listen(0)).port}`;
}
const mgmt = (p, { method = 'GET', body } = {}) => fetch(base + p, { method, headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });

describe('1. a fresh install shows only local AI', () => {
  it('turns local features on and cloud and compute features off', async () => {
    await boot();
    const f = (await (await mgmt('/api/overview')).json()).features;
    expect(f).toEqual(FEATURE_DEFAULTS);
    for (const on of ['localInference', 'hfDiscovery', 'playground', 'aiApi', 'skills', 'requestMonitoring', 'hardwareInfo']) expect(f[on]).toBe(true);
    for (const off of ['cloudBackup', 'computeDashboard', 'byoGpu', 'supplierCompute', 'deviceProtection', 'remoteWorkloads', 'cloudBilling']) expect(f[off]).toBe(false);
  });
  it('the page carries one navigation of five local tabs and no Compute tab by default', async () => {
    await boot();
    const html = await (await fetch(base + '/')).text();
    const tabs = [...html.matchAll(/<button role="tab" id="tab-([a-z-]+)"/g)].map((m) => m[1]);
    expect(tabs).toEqual(['overview', 'models', 'skills', 'chat', 'settings', 'compute']);   // compute is built hidden and shown only by its flag
    expect(html).toMatch(/id="tab-compute"[^>]*hidden/);
  });
});

describe('2. disabled features cannot be started through the management API', () => {
  it('refuses backup and BYO GPU requests with a plain reason', async () => {
    await boot();
    for (const [p, method, body] of [['/api/backup-key', 'PUT', { key: 'sk-x' }], ['/api/fallback/approve', 'POST'], ['/api/byo', 'GET'], ['/api/byo/connect', 'POST', {}], ['/api/byo/disconnect', 'POST', {}], ['/api/backup/reconcile', 'POST', {}]]) {
      const r = await mgmt(p, { method, body });
      expect(r.status, p).toBe(403);
      expect((await r.json()).code).toBe('feature_disabled');
    }
    const r = await mgmt('/api/settings', { method: 'PUT', body: { fallback: { enabled: true, baseUrl: 'https://x.example/v1', model: 'm' } } });
    expect(r.status).toBe(403);
  });
  it('an old backup setting never sends anything while the feature is off', async () => {
    await boot({ features: { cloudBackup: false }, fallback: { enabled: true, baseUrl: 'https://x.example/v1', model: 'm', approvedHost: 'x.example' } });
    const s = await (await mgmt('/api/overview')).json();
    expect(s.backup.ready).toBe(false);
    const models = await (await fetch(base + '/v1/models', { headers: { authorization: 'Bearer none' } })).status;
    expect(models).toBe(401);
  });
  it('a feature that is switched off refuses its own endpoints, and local features stay available', async () => {
    await boot();
    await mgmt('/api/settings', { method: 'PUT', body: { features: { playground: false, hfDiscovery: false } } });
    expect((await mgmt('/api/playground', { method: 'POST', body: { model: 'm', messages: [] } })).status).toBe(403);
    expect((await mgmt('/api/model-variants?name=x')).status).toBe(403);
    expect((await mgmt('/api/overview')).status).toBe(200);
    expect((await mgmt('/api/clients')).status).toBe(200);
  });
});

describe('3/4. enabling restores a feature, and existing settings survive', () => {
  it('enabling cloud backup makes its endpoints work again, and unknown features are rejected', async () => {
    await boot();
    expect((await mgmt('/api/settings', { method: 'PUT', body: { features: { nope: true } } })).status).toBe(400);
    expect((await mgmt('/api/settings', { method: 'PUT', body: { features: { cloudBackup: 'yes' } } })).status).toBe(400);
    expect((await mgmt('/api/settings', { method: 'PUT', body: { features: { cloudBackup: true } } })).status).toBe(200);
    expect((await mgmt('/api/backup-key', { method: 'PUT', body: { key: 'sk-test-backup-key' } })).status).toBe(200);
  });
  it('keeps a backup that was already set up, and every other saved setting', async () => {
    await boot({ searxngUrl: 'http://127.0.0.1:8888', port: 11999, fallback: { enabled: true, baseUrl: 'https://x.example/v1', model: 'm', approvedHost: 'x.example', monthlyCapUsd: 3 } });
    const s = await (await mgmt('/api/settings')).json();
    expect(s.features.cloudBackup).toBe(true);          // it was in use, so it stays on
    expect(s.features.computeDashboard).toBe(false);
    expect(s).toMatchObject({ searxngUrl: 'http://127.0.0.1:8888', port: 11999 });
    expect(s.fallback).toMatchObject({ enabled: true, monthlyCapUsd: 3 });
  });
  it('a saved choice always wins over the default', async () => {
    await boot({ features: { computeDashboard: true } });
    const f = (await (await mgmt('/api/overview')).json()).features;
    expect(f.computeDashboard).toBe(true);
    expect(f.playground).toBe(true);
  });
});
