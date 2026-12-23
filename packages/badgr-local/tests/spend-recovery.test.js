/** Regression tests for backup spending after a crash: a request that may already have been charged is never released by time alone. */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { SpendLedger, callBackup, TooEarly, RECONCILE_AFTER_MS } from '../src/fallback.js';
import { fileURLToPath } from 'node:url';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-local-spend-'));
const DEC1 = Date.UTC(2026, 11, 1);
const file = (dir, m = '2026-12') => path.join(dir, `spend-${m}.jsonl`);

describe('submitted requests are never released by time', () => {
  it('a real process killed after the request was sent keeps its reserved cost, hours and days later', async () => {
    const dir = tmp();
    const crashed = await promisify(execFile)(process.execPath, [fileURLToPath(new URL('./helpers/crash-after-submit.mjs', import.meta.url)), dir, '0.9', '1']).catch((e) => e); // killed by SIGKILL, so it rejects
    if (process.platform === 'win32') expect(crashed.code).toBeGreaterThan(0); // Windows reports a killed process as a non-zero exit code, with no signal name
    else expect(crashed.signal).toBe('SIGKILL');
    const stdout = crashed.stdout;
    expect(stdout).not.toBe('refused');
    let t = Date.now();
    const l = new SpendLedger(dir, () => t);
    expect(l.reserve(0.2, 1)).toBeNull();
    t += 3 * 3600 * 1000; // well past the 120 second hold of an unsent reservation
    expect(l.reserve(0.2, 1)).toBeNull();
    expect(l.uncertain().map((u) => u.id)).toEqual([stdout]);
    expect(l.uncertain()[0].reservedUsd).toBe(0.9);
  });

  it('an unsent reservation still expires (nothing was sent, so nothing can have been charged)', () => {
    let t = DEC1;
    const dir = tmp();
    expect(new SpendLedger(dir, () => t).reserve(0.9, 1)).not.toBeNull();
    const b = new SpendLedger(dir, () => t);
    expect(b.reserve(0.2, 1)).toBeNull();
    t += 121000;
    expect(b.reserve(0.2, 1)).not.toBeNull();
  });

  it('a request is not sent if it was not recorded as sent', async () => {
    const dir = tmp();
    // Reservation writes succeed, the "sent" record does not.
    const l = new SpendLedger(dir, () => DEC1, { append: (f, d, o) => { if (d.includes('"t":"u"')) throw new Error('disk full'); fs.appendFileSync(f, d, o); } });
    const calls = [];
    const fb = { baseUrl: 'https://p.example/v1', model: 'm', inputUsdPerMTok: 1, outputUsdPerMTok: 2, monthlyCapUsd: 5, maxOutputTokens: 50 };
    const r = await callBackup({ fb, key: 'k', ledger: l, messages: [{ role: 'user', content: 'hi' }], body: {}, fetchImpl: async () => { calls.push(1); return { ok: true, json: async () => ({}) }; } });
    expect(r.failure.category).toBe('backup_cost_limit');
    expect(calls).toHaveLength(0);
  });

  it('a request is not sent if its reservation expired before it was sent (another process may have used the room)', () => {
    let t = DEC1;
    const dir = tmp();
    const slow = new SpendLedger(dir, () => t);
    const ticket = slow.reserve(0.9, 1);
    t += 200000; // the slow process stalled past the hold
    expect(new SpendLedger(dir, () => t).reserve(0.9, 1)).not.toBeNull(); // someone else legitimately took the room
    expect(slow.submit(ticket)).toBe(false);
    expect(new SpendLedger(dir, () => t).uncertain()).toEqual([]);
  });

  it('a crash while the provider call is in flight keeps the worst case counted for the next process', async () => {
    const dir = tmp();
    const fb = { baseUrl: 'https://p.example/v1', model: 'm', inputUsdPerMTok: 1, outputUsdPerMTok: 2, monthlyCapUsd: 1, maxOutputTokens: 400000 };
    const first = new SpendLedger(dir, () => DEC1);
    void callBackup({ fb, key: 'k', ledger: first, messages: [{ role: 'user', content: 'hi' }], body: {}, fetchImpl: () => new Promise(() => {}) }); // never answers; the process "dies" here
    await new Promise((r) => setTimeout(r, 20));
    const next = new SpendLedger(dir, () => DEC1 + 24 * 3600 * 1000);
    expect(next.uncertain()).toHaveLength(1);
    expect(next.reserve(0.5, 1)).toBeNull(); // worst case 0.8 still counts
  });
});

describe('settlement survives restarts and repeats', () => {
  it('a settlement that could not be written and was lost in a restart leaves the reserved cost counted', () => {
    const dir = tmp();
    const failing = new SpendLedger(dir, () => DEC1, { append: (f, d, o) => { if (d.includes('"t":"s"')) throw new Error('disk full'); fs.appendFileSync(f, d, o); } });
    const t = failing.reserve(0.8, 1);
    expect(failing.submit(t)).toBe(true);
    failing.settle(t, 0.05);
    expect(failing.pending).toHaveLength(1); // only in memory; the process now exits
    const restarted = new SpendLedger(dir, () => DEC1 + 7 * 24 * 3600 * 1000);
    expect(restarted.spentUsd()).toBe(0);
    expect(restarted.reserve(0.5, 1)).toBeNull(); // 0.8 is still held, not forgotten
  });

  it('settling twice counts once, and a late duplicate cannot change a reconciled amount', () => {
    const dir = tmp();
    const l = new SpendLedger(dir, () => DEC1);
    const t = l.reserve(0.5, 1);
    l.submit(t);
    l.settle(t, 0.1);
    l.settle(t, 0.1);
    l.settle(t, 0.4);
    expect(l.spentUsd()).toBe(0.1);
    expect(new SpendLedger(dir, () => DEC1).spentUsd()).toBe(0.1);
    expect(l.reconcile(t.id, 0.3)).toBe(false); // already settled
  });

  it('reconcile turns an uncertain reservation into the amount the provider charged, once', () => {
    const dir = tmp();
    const a = new SpendLedger(dir, () => DEC1);
    const t = a.reserve(0.9, 1);
    a.submit(t); // then it "crashes"
    const later = DEC1 + RECONCILE_AFTER_MS + 1000;
    const b = new SpendLedger(dir, () => later);
    expect(b.reserve(0.5, 1)).toBeNull();
    expect(b.reconcile(t.id, -1)).toBe(false);
    expect(b.reconcile('no-such-id', 0.1)).toBe(false);
    expect(b.reconcile(t.id, 0.25)).toBe(true);
    expect(b.reconcile(t.id, 0.9)).toBe(false);
    expect(b.uncertain()).toEqual([]);
    expect(b.spentUsd()).toBe(0.25);
    expect(b.reserve(0.7, 1)).not.toBeNull();
  });

  it('a settlement after midnight is counted in the month the request was reserved in', () => {
    const dir = tmp();
    let t = Date.UTC(2026, 11, 31, 23, 59, 50);
    const l = new SpendLedger(dir, () => t);
    const ticket = l.reserve(0.5, 1);
    l.submit(ticket);
    t = Date.UTC(2027, 0, 1, 0, 0, 5);
    l.settle(ticket, 0.4);
    expect(fs.readFileSync(file(dir, '2026-12'), 'utf8')).toContain('"t":"s"');
    expect(fs.existsSync(file(dir, '2027-01'))).toBe(false);
    expect(l.spentUsd()).toBe(0); // January starts at zero
    expect(l.uncertain()).toEqual([]); // and December's hold is closed, not stuck
    t = Date.UTC(2026, 11, 31, 23, 59, 59);
    expect(l.spentUsd()).toBe(0.4);
  });

  it('an uncertain request from last month does not block this month, but is still listed', () => {
    const dir = tmp();
    let t = Date.UTC(2026, 11, 31, 23, 59, 0);
    const l = new SpendLedger(dir, () => t);
    l.submit(l.reserve(0.9, 1));
    t = Date.UTC(2027, 0, 2);
    expect(l.reserve(0.9, 1)).not.toBeNull();
    expect(l.uncertain().map((u) => u.month)).toEqual(['2026-12']);
  });
});

describe('an unreadable ledger fails closed', () => {
  it('a spending file that cannot be read means no reservation and an unknown total', () => {
    const dir = tmp();
    fs.mkdirSync(file(dir)); // a directory where the file should be: reading it fails with EISDIR
    const l = new SpendLedger(dir, () => DEC1);
    expect(l.reserve(0.01, 5)).toBeNull();
    expect(l.spentUsd()).toBeNull();
  });

  it('a non-empty file with no readable entry is treated as damaged, not as an empty month', () => {
    const dir = tmp();
    fs.writeFileSync(file(dir), 'garbage\n\u0000\u0000\n');
    const l = new SpendLedger(dir, () => DEC1);
    expect(l.reserve(0.01, 5)).toBeNull();
    expect(l.spentUsd()).toBeNull();
  });

  it('a missing file is simply a month with no spending', () => {
    const l = new SpendLedger(tmp(), () => DEC1);
    expect(l.spentUsd()).toBe(0);
    expect(l.reserve(0.01, 5)).not.toBeNull();
  });
});

describe('a damaged record fails closed, whatever the damage', () => {
  const entries = {
    reserve: (id, usd = 0.1) => JSON.stringify({ t: 'r', id, usd, cap: 1, ts: DEC1, until: DEC1 + 120000 }),
    sent: (id) => JSON.stringify({ t: 'u', id, ts: DEC1 + 1 }),
    settle: (id, actual) => JSON.stringify({ t: 's', id, actual, ts: DEC1 + 2 }),
  };
  const withLine = (extra) => {
    const dir = tmp();
    fs.writeFileSync(file(dir), [entries.reserve('a'), entries.sent('a'), extra, ''].join('\n'));
    return new SpendLedger(dir, () => DEC1 + 10);
  };
  const cases = {
    'a truncated line': '{"t":"s","id":"a","actu',
    'text that is not JSON': 'not json',
    'a settlement for a request that was never reserved': entries.settle('ghost', 5),
    'a sent record for a request that was never reserved': entries.sent('ghost'),
    'a reservation that repeats an id': entries.reserve('a'),
    'an entry of unknown type': JSON.stringify({ t: 'x', id: 'a', ts: DEC1 }),
    'a settlement with a negative amount': entries.settle('a', -1),
    'a settlement with no amount': JSON.stringify({ t: 's', id: 'a', ts: DEC1 }),
    'an entry with no time': JSON.stringify({ t: 's', id: 'a', actual: 0.1 }),
  };
  for (const [name, line] of Object.entries(cases)) {
    it(`${name}: no reservation, no sending, no guessed total`, () => {
      const l = withLine(line);
      expect(l.reserve(0.01, 5)).toBeNull();
      expect(l.spentUsd()).toBeNull();
      expect(() => l.uncertain()).toThrow(/damaged/);
    });
  }

  it('a damaged line does not hide a reserved cost: nothing is released, and nothing is guessed to be zero', () => {
    const l = withLine('garbage');
    expect(l.spentUsd()).toBeNull(); // unknown, never 0
    expect(l.reserve(0.0001, 100)).toBeNull(); // even a tiny request under a huge limit
  });

  it('blank lines are harmless, and a reservation that was refused leaves the log valid', () => {
    const dir = tmp();
    const l = new SpendLedger(dir, () => DEC1);
    expect(l.reserve(0.9, 1)).not.toBeNull();
    expect(l.reserve(0.9, 1)).toBeNull(); // written, then refused by the replay
    fs.appendFileSync(file(dir), '\n\n');
    expect(l.spentUsd()).toBe(0);
    expect(l.reserve(0.05, 1)).not.toBeNull();
  });

  it('never writes an amount it could not read back (NaN, negative, infinite)', () => {
    const dir = tmp();
    const l = new SpendLedger(dir, () => DEC1);
    expect(l.reserve(NaN, 1)).toBeNull();
    expect(l.reserve(-1, 1)).toBeNull();
    expect(l.reserve(0.1, Infinity)).toBeNull();
    expect(l.reserve(0.1, 1)).not.toBeNull();
    expect(l.spentUsd()).toBe(0);
  });

  it('a settlement with an unknown amount is recorded as the reserved worst case, not as zero', () => {
    const dir = tmp();
    const l = new SpendLedger(dir, () => DEC1);
    const t = l.reserve(0.4, 1);
    l.submit(t);
    l.settle(t, NaN);
    expect(l.spentUsd()).toBe(0.4);
  });
});

describe('reconciliation is refused while the request could still be running', () => {
  it('not before the call timeout and settling margin have passed', () => {
    const dir = tmp();
    let t = DEC1;
    const a = new SpendLedger(dir, () => t);
    const ticket = a.reserve(0.9, 1);
    a.submit(ticket);
    const other = new SpendLedger(dir, () => t); // a different process, or a restart
    expect(other.uncertain()[0].canReconcile).toBe(false);
    expect(() => other.reconcile(ticket.id, 0.1)).toThrow(TooEarly);
    t += RECONCILE_AFTER_MS - 1;
    expect(() => other.reconcile(ticket.id, 0.1)).toThrow(TooEarly);
    expect(other.reserve(0.2, 1)).toBeNull(); // and its reserved cost still counts
    t += 2;
    expect(other.uncertain()[0].canReconcile).toBe(true);
    expect(other.reconcile(ticket.id, 0.1)).toBe(true);
  });

  it('never for a request this process is still waiting on, however old', () => {
    let t = DEC1;
    const l = new SpendLedger(tmp(), () => t);
    const ticket = l.reserve(0.9, 1);
    l.submit(ticket); // in flight in this process
    t += 24 * 3600 * 1000;
    expect(l.uncertain()[0].canReconcile).toBe(false);
    expect(() => l.reconcile(ticket.id, 0.1)).toThrow(TooEarly);
    l.settle(ticket, 0.3); // the real answer arrives
    expect(l.spentUsd()).toBe(0.3);
    expect(l.uncertain()).toEqual([]);
  });

  it('a reconciliation cannot be undone by a late settlement from the original process', () => {
    const dir = tmp();
    let t = DEC1;
    const a = new SpendLedger(dir, () => t);
    const ticket = a.reserve(0.9, 1);
    a.submit(ticket);
    t += RECONCILE_AFTER_MS + 1000;
    const b = new SpendLedger(dir, () => t);
    expect(b.reconcile(ticket.id, 0.2)).toBe(true);
    a.settle(ticket, 0.9); // first settlement wins
    expect(b.spentUsd()).toBe(0.2);
  });
});
