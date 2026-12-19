import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RequestLog } from '../src/requestLog.js';
import { ClientStore, SettingsStore } from '../src/config.js';

describe('RequestLog', () => {
  it('records metadata only, even if a caller passes content', () => {
    const log = new RequestLog();
    const h = log.begin({ client: 'app', model: 'llama3.2', prompt: 'SECRET PROMPT', authorization: 'Bearer bl_x' });
    h.finish({ ok: true, httpStatus: 200, inputTokens: 10, outputTokens: 20, response: 'SECRET REPLY', apiKey: 'bl_secret' });
    const dump = JSON.stringify(log.list());
    expect(dump).not.toMatch(/SECRET|bl_/);
    expect(log.list()[0]).toMatchObject({ status: 'ok', client: 'app', model: 'llama3.2', inputTokens: 10, outputTokens: 20, source: 'local-gateway' });
  });

  it('keeps unavailable values as null and computes approximate speed only when it can', () => {
    let t = 1000;
    const log = new RequestLog({ now: () => t });
    const a = log.begin({ client: 'a', model: 'm' });
    t = 3000;
    a.finish({ ok: true, httpStatus: 200, outputTokens: 40 });
    const b = log.begin({ client: 'a', model: 'm' });
    t = 3500;
    b.finish({ ok: true, httpStatus: 200 });
    const [second, first] = log.list();
    expect(first.tokensPerSecond).toBe(20);
    expect(first.latencyMs).toBe(2000);
    expect(second.inputTokens).toBeNull();
    expect(second.tokensPerSecond).toBeNull();
  });

  it('measures first-token time and decode speed only from a real first-token mark', () => {
    let t = 1000;
    const log = new RequestLog({ now: () => t });
    const a = log.begin({ client: 'a', model: 'm' });
    t = 1400; a.mark();
    t = 1500; a.mark(); // a second mark must not move the first
    t = 3400; a.finish({ ok: true, httpStatus: 200, outputTokens: 41 });
    const b = log.begin({ client: 'a', model: 'm' }); // never streamed: nothing to measure
    t = 4400; b.finish({ ok: true, httpStatus: 200, outputTokens: 41 });
    const c = log.begin({ client: 'a', model: 'm' }); // failed after the first token
    t = 4500; c.mark(); t = 4900; c.finish({ ok: false, httpStatus: 502, outputTokens: 10 });
    const [third, second, first] = log.list();
    expect(first.ttftMs).toBe(400);
    expect(first.decodeTokensPerSecond).toBe(20); // 40 tokens after the first, over 2.0 s
    expect(second.ttftMs).toBeNull();
    expect(second.decodeTokensPerSecond).toBeNull();
    expect(third.ttftMs).toBe(100);
    expect(third.decodeTokensPerSecond).toBeNull();
  });

  it('bounds history', () => {
    const log = new RequestLog({ max: 3 });
    for (let i = 0; i < 10; i++) log.begin({ client: 'c', model: 'm' }).finish({ ok: true, httpStatus: 200 });
    expect(log.entries).toHaveLength(3);
    log.configure({ max: 2 });
    expect(log.entries).toHaveLength(2);
  });

  it('records nothing while logging is off, and clears on turning it off', () => {
    const log = new RequestLog();
    log.begin({ client: 'c', model: 'm' }).finish({ ok: true, httpStatus: 200 });
    log.configure({ enabled: false });
    expect(log.entries).toHaveLength(0);
    log.begin({ client: 'c', model: 'm' }).finish({ ok: true, httpStatus: 200 });
    expect(log.entries).toHaveLength(0);
  });

  it('filters and summarizes', () => {
    const log = new RequestLog();
    log.begin({ client: 'a', model: 'x' }).finish({ ok: true, httpStatus: 200, inputTokens: 1, outputTokens: 2 });
    log.begin({ client: 'b', model: 'y' }).finish({ ok: false, httpStatus: 404, errorCategory: 'model_not_found' });
    log.begin({ client: 'a', model: 'x' });
    expect(log.list({ client: 'a' })).toHaveLength(2);
    expect(log.list({ status: 'error' })[0].errorCategory).toBe('model_not_found');
    expect(log.summary()).toMatchObject({ total: 3, ok: 1, errors: 1, active: 1, inputTokens: 1, outputTokens: 2, byModel: { x: 2, y: 1 } });
  });
});

describe('client credentials and settings', () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-local-'));

  it('stores only a hash, verifies the key, and revokes it', () => {
    const dir = tmp();
    const store = new ClientStore(dir);
    const { client, key } = store.create('OpenClaw');
    expect(key).toMatch(/^bl_/);
    expect(fs.readFileSync(path.join(dir, 'clients.json'), 'utf8')).not.toContain(key);
    expect(store.verify(key)?.id).toBe(client.id);
    expect(store.verify(key + 'x')).toBeNull();
    expect(store.verify('')).toBeNull();
    expect(store.revoke(client.id)).toBe(true);
    expect(store.verify(key)).toBeNull();
    if (process.platform !== 'win32') expect(fs.statSync(path.join(dir, 'clients.json')).mode & 0o777).toBe(0o600);
  });

  it('survives a restart', () => {
    const dir = tmp();
    const { key } = new ClientStore(dir).create('app');
    expect(new ClientStore(dir).verify(key)).not.toBeNull();
  });

  it('defaults to private and rejects unknown or invalid settings', () => {
    const s = new SettingsStore(tmp());
    expect(s.get()).toMatchObject({ remoteAccess: false, logRequests: true });
    expect(() => s.update({ remoteAcess: true })).toThrow(/Unknown/);
    expect(() => s.update({ remoteAccess: 'yes' })).toThrow();
    expect(() => s.update({ maxLogEntries: 5 })).toThrow();
    expect(s.update({ maxLogEntries: 50 }).maxLogEntries).toBe(50);
  });
});

describe('performance by model', () => {
  const finish = (log, model, r) => { const h = log.begin({ client: 'a', model }); if (r.firstTokenAfterMs !== undefined) { clock.t += r.firstTokenAfterMs; h.mark(); } clock.t += r.restMs; h.finish({ ok: true, outputTokens: r.out, inputTokens: 10, route: r.route }); };
  const clock = { t: 1000 };
  const mk = () => new RequestLog({ now: () => clock.t });

  it('takes medians of finished local requests per model and never fills a gap with an estimate', () => {
    const log = mk();
    finish(log, 'qwen2.5:3b', { firstTokenAfterMs: 100, restMs: 1000, out: 41 }); // streamed: decode 40 tok/s
    finish(log, 'qwen2.5:3b', { firstTokenAfterMs: 300, restMs: 1000, out: 21 }); // streamed: decode 20 tok/s
    finish(log, 'qwen2.5:3b', { restMs: 500, out: 10 });                           // not streamed: no first token, no decode speed
    finish(log, 'llama3.2:3b', { restMs: 800, out: 20 });                          // never streamed
    const rows = log.performance();
    const q = rows.find((r) => r.model === 'qwen2.5:3b');
    expect(q).toMatchObject({ requests: 3, streamedRequests: 2, medianTtftMs: 200, medianDecodeTokensPerSecond: 30 });
    expect(q.medianLatencyMs).toBe(1100);
    const l = rows.find((r) => r.model === 'llama3.2:3b');
    expect(l).toMatchObject({ requests: 1, streamedRequests: 0, medianTtftMs: null, medianDecodeTokensPerSecond: null });
    expect(l.medianLatencyMs).toBe(800);
  });

  it('leaves backup answers and failures out, so cloud speed never passes for local speed', () => {
    const log = mk();
    finish(log, 'premium', { restMs: 400, out: 30, route: 'backup' });
    const bad = log.begin({ client: 'a', model: 'qwen2.5:3b' }); clock.t += 50; bad.finish({ ok: false, errorCategory: 'ollama_unreachable' });
    expect(log.performance()).toEqual([]);
  });
});
