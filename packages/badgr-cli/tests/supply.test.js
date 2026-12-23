import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { makeContext } from '../src/connect/context.js';
import { installSupplier } from '../src/connect/supply.js';
import { readIdentity } from '../src/connect/device.js';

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
    await installSupplier(ctx, config, api);
    const identity = readIdentity(ctx);
    await installSupplier(ctx, config, api);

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
