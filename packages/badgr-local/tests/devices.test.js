/** Connected devices come from the account's registry through the existing CLI, and only when asked. */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { listDevices } from '../src/byo.js';
import { createLocalServer } from '../src/server.js';

function cli(output, code = 0, calls = []) {
  return (bin, args) => {
    calls.push([bin, ...args]);
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => {};
    queueMicrotask(() => { child.stdout.emit('data', output); child.emit('close', code); });
    return child;
  };
}
const nodes = Array.from({ length: 40 }, (_, i) => ({ nodeId: `node_${i}`, name: `gpu-${i}`, gpu: 'RTX 4090', gpuCount: 1, online: true, visibility: 'private' }));

describe('connected devices', () => {
  it('reads the list from `badgr node list --json`, long lists included', async () => {
    const calls = [];
    const r = await listDevices({ spawnImpl: cli('Signed in\n' + JSON.stringify({ nodes }) + '\n', 0, calls) });
    expect(calls).toEqual([['badgr', 'node', 'list', '--json']]);
    expect(r).toEqual({ ok: true, devices: nodes });
  });
  it('says what to do when it cannot list them, and never shows raw command output', async () => {
    expect((await listDevices({ spawnImpl: cli('secret detail', 1) })).reason).toContain('badgr login');
    expect((await listDevices({ spawnImpl: cli('My GPUs\n  gpu-1') })).reason).toContain('too old');
  });
  it('is asked for only through /api/devices, which only answers the Badgr Local page', async () => {
    let asked = 0;
    const app = createLocalServer({ configDir: fs.mkdtempSync(path.join(os.tmpdir(), 'bl-dev-')), devices: async () => { asked += 1; return { ok: true, devices: [] }; } });
    const base = `http://127.0.0.1:${(await app.listen(0)).port}`;
    await fetch(`${base}/api/overview`, { headers: { 'x-badgr-local': '1' } });
    expect(asked).toBe(0);
    expect((await fetch(`${base}/api/devices`)).status).toBe(404);
    expect((await fetch(`${base}/api/devices`, { method: 'POST' })).status).toBe(403);
    expect((await fetch(`${base}/api/devices`, { method: 'POST', headers: { 'x-badgr-local': '1', origin: 'https://example.com' } })).status).toBe(403);
    expect(await (await fetch(`${base}/api/devices`, { method: 'POST', headers: { 'x-badgr-local': '1' } })).json()).toEqual({ ok: true, devices: [] });
    expect(asked).toBe(1);
    await app.close();
  });
});
