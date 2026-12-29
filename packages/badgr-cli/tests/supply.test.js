import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { makeContext } from '../src/connect/context.js';
import { disclosure, installSupplier, releasedImage, removeSupplier } from '../src/connect/supply.js';
import { connectCommand } from '../src/commands/connect.js';
import { readIdentity } from '../src/connect/device.js';

const IMAGE = `michaelmanleyx/aibadgr-worker@sha256:${'a'.repeat(64)}`;
const chalk = { red: (s) => s, green: (s) => s, dim: (s) => s };

it('claims, starts and links a supplier with separate mounts and stable credentials', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-supply-test-'));
  try {
    const workerId = `connect_${'1'.repeat(40)}`;
    let running = false;
    const ctx = makeContext({
      home, platform: 'linux',
      exec: vi.fn((_, args) => {
        if (args[0] === 'container') {
          if (!running) throw new Error('container missing');
          return 'true';
        }
        if (args[0] === 'run') {
          const dir = path.join(ctx.dir, 'supplier-status');
          fs.writeFileSync(path.join(dir, `supplier-${workerId}.json`), JSON.stringify({
            worker_id: workerId, updated: ctx.now() / 1000,
          }));
          running = true;
        }
        return '';
      }),
    });
    const api = vi.fn().mockResolvedValue({ worker_id: workerId });
    const config = { baseUrl: 'https://aibadgr.com/v1', apiKey: 'account-key' };
    await installSupplier(ctx, config, api, { image: IMAGE });
    const identity = readIdentity(ctx);
    const notes = [];
    await installSupplier(ctx, config, api, { image: IMAGE, notify: (message) => notes.push(message) });
    // An existing container is reported as out of date, never replaced.
    expect(notes.join('\n')).toContain(`docker rm -f badgr-${workerId} && badgr connect supply`);
    expect(ctx.exec.mock.calls.some(([, args]) => args[0] === 'rm')).toBe(false);
    expect(ctx.exec.mock.calls.find(([, args]) => args[0] === 'pull')[1]).toEqual(['pull', IMAGE]);

    expect(identity.worker_id).toBe(workerId);
    expect(api.mock.calls[1]).toEqual(api.mock.calls[0]);
    const token = fs.readFileSync(path.join(ctx.dir, 'supplier.token'), 'utf8');
    expect(api.mock.calls[0][1].body).toEqual({
      consent: true, device_id: identity.device_id,
      token_digest: crypto.createHash('sha256').update(token).digest('hex'),
    });
    const runs = ctx.exec.mock.calls.filter(([, args]) => args[0] === 'run');
    expect(runs).toHaveLength(1);
    expect(runs[0][1]).toEqual(expect.arrayContaining([
      `type=bind,src=${ctx.dir},dst=/badgr-connect,readonly`,
      `type=bind,src=${path.join(ctx.dir, 'supplier-status')},dst=/badgr-status`,
    ]));
    expect(runs[0][1].join(' ')).not.toContain(token);
    expect(runs[0][1].join(' ')).not.toContain(config.apiKey);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

it('only accepts a full digest as a release, never a tag', () => {
  expect(releasedImage({ image: 'a/b', digest: `sha256:${'b'.repeat(64)}` })).toBe(`a/b@sha256:${'b'.repeat(64)}`);
  for (const digest of [null, undefined, 'latest', 'sha256:abc']) expect(releasedImage({ image: 'a/b', digest })).toBeNull();
});

it('discloses GPU use, reboot persistence, paid work, source and removal', () => {
  const nvidia = disclosure({ platform: 'linux', exec: () => 'GPU 0' }, IMAGE);
  expect(nvidia).toContain('all NVIDIA GPUs');
  for (const part of [IMAGE, 'reboot', 'paid Badgr jobs', 'worker', 'badgr connect supply --remove']) expect(nvidia).toContain(part);
  expect(disclosure({ platform: 'win32', exec: () => { throw new Error('none'); } }, IMAGE)).toContain('No GPU is passed');
});

async function supply(args, deps) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-supply-consent-'));
  const ctx = makeContext({ home, platform: 'linux', exec: vi.fn(() => { throw new Error('nothing may run'); }) });
  const api = vi.fn();
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await connectCommand(['supply', ...args], chalk, { device: { ctx }, api, login: async () => ({}), ...deps });
    return { ctx, api, code: process.exitCode, out: [...log.mock.calls, ...error.mock.calls].flat().join('\n'), files: fs.readdirSync(home) };
  } finally {
    process.exitCode = 0;
    vi.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

it('installs nothing without consent', async () => {
  const result = await supply([], { image: IMAGE });
  expect(result.code).toBe(1);
  expect(result.out).toContain('Supplier setup installs software');
  expect(result.api).not.toHaveBeenCalled();
  expect(result.files).toEqual([]);
});

it('installs nothing when there is no verified release, even with the consent flag', async () => {
  const result = await supply(['--accept-supplier-terms'], { image: null });
  expect(result.code).toBe(1);
  expect(result.out).toContain('nothing was installed');
  expect(result.api).not.toHaveBeenCalled();
  expect(result.ctx.exec).not.toHaveBeenCalled();
});

it('is only installable through badgr connect supply', () => {
  const src = new URL('../src/', import.meta.url).pathname;
  const users = fs.readdirSync(src, { recursive: true })
    .filter((file) => file.endsWith('.js') && fs.readFileSync(path.join(src, file), 'utf8').includes('installSupplier'));
  expect(users.sort()).toEqual(['commands/connect.js', 'connect/supply.js']);
  const local = new URL('../../badgr-local/src/', import.meta.url).pathname;
  for (const file of fs.readdirSync(local, { recursive: true }).filter((f) => f.endsWith('.js'))) {
    expect(fs.readFileSync(path.join(local, file), 'utf8')).not.toMatch(/aibadgr-worker|connect['", ]+supply/);
  }
});

it('removes container, registration, token, image, cache and device link, and can be retried', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-supply-remove-'));
  const workerId = `connect_${'3'.repeat(40)}`;
  try {
    const calls = [];
    let present = true;
    const ctx = makeContext({
      home,
      exec: vi.fn((_, args) => {
        calls.push(args.join(' '));
        if (args[0] === 'ps') return present ? `badgr-${workerId}\n` : '';
        if (args[0] === 'rm') present = false;
        if (args[0] === 'images') return 'img1\n';
        if (args[0] === 'container') return 'img1\n';
        if (args[0] === 'volume' && args[1] === 'ls') return 'badgr-supplier-models\n';
        return '';
      }),
    });
    fs.mkdirSync(path.join(ctx.dir, 'supplier-status'), { recursive: true });
    fs.writeFileSync(path.join(ctx.dir, 'supplier.token'), 'secret');
    fs.writeFileSync(path.join(ctx.dir, 'device.json'), JSON.stringify({ device_id: 'dev_1', worker_id: workerId }));
    const api = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ removed: true });

    await expect(removeSupplier(ctx, { apiKey: 'k', baseUrl: 'u' }, api)).rejects.toThrow('offline');
    // Token and link survive a failed revoke, so it can be retried.
    expect(fs.existsSync(path.join(ctx.dir, 'supplier.token'))).toBe(true);
    await removeSupplier(ctx, { apiKey: 'k', baseUrl: 'u' }, api);

    expect(api.mock.calls.at(-1)).toEqual([`/cli/supply/${workerId}`, { method: 'DELETE', apiKey: 'k', baseUrl: 'u' }]);
    expect(calls).toContain(`rm -f badgr-${workerId}`);
    expect(calls).toContain('rmi -f img1');
    expect(calls).toContain('volume rm badgr-supplier-models');
    expect(fs.existsSync(path.join(ctx.dir, 'supplier.token'))).toBe(false);
    expect(fs.existsSync(path.join(ctx.dir, 'supplier-status'))).toBe(false);
    expect(readIdentity(ctx)).toEqual({ device_id: 'dev_1' });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
