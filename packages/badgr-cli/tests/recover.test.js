import { describe, it, expect } from 'vitest';
import { buildRecoverRequest, formatEvidence, parseExclusions, parseRecoverArgs, parseSecrets } from '../src/commands/recover.js';

const req = (args, read) => buildRecoverRequest(parseRecoverArgs(args), read);

describe('badgr recover request building', () => {
  it('without --yes it only asks for a plan: approve is false and there is no idempotency key', () => {
    const r = req(['--image', 'nginx:1.25', '--port', '80']);
    expect(r).toMatchObject({ approve: false, source: { type: 'image', image: 'nginx:1.25', port: 80 } });
    expect(r.idempotency_key).toBeUndefined();
  });

  it('--yes needs --max-cost and then sends approve with an idempotency key', () => {
    expect(() => req(['--image', 'x', '--yes'])).toThrow(/--max-cost/);
    const r = req(['--image', 'x', '--port', '80', '--yes', '--max-cost', '3']);
    expect(r).toMatchObject({ approve: true, max_cost_usd: 3 });
    expect(r.idempotency_key).toMatch(/^cli-/);
    expect(req(['--image', 'x', '--yes', '--max-cost', '3', '--key', 'my-key']).idempotency_key).toBe('my-key');
  });

  it('parses exclusions (marking untrusted) and rejects unsupported kinds', () => {
    expect(parseExclusions(['provider:aws', 'node:node_1!untrusted'])).toEqual([
      { kind: 'provider', id: 'aws', reason: 'unavailable' },
      { kind: 'node', id: 'node_1', reason: 'untrusted' },
    ]);
    expect(() => parseExclusions(['region:eu'])).toThrow(/--exclude/);
  });

  it('secrets are only what was typed; none are read from the local environment', () => {
    process.env.COMPROMISED = 'leak';
    expect(parseSecrets(['TOKEN=a=b'])).toEqual({ TOKEN: 'a=b' });
    expect(JSON.stringify(req(['--image', 'x', '--secret', 'NEW=1']))).not.toContain('leak');
    expect(req(['--image', 'x']).secrets).toBeUndefined();
    expect(() => parseSecrets(['bad'])).toThrow();
  });

  it('builds repo, dockerfile, compose and command sources', () => {
    const read = (p) => `contents of ${p}`;
    expect(req(['--repo', 'https://github.com/a/b', '--ref', 'main'], read).source).toEqual({ type: 'repo', repo_url: 'https://github.com/a/b', ref: 'main', port: undefined });
    expect(req(['--dockerfile', 'Dockerfile', '--repo', 'https://github.com/a/b'], read).source).toMatchObject({ type: 'dockerfile', dockerfile: 'contents of Dockerfile' });
    expect(req(['--compose', 'compose.yml'], read).source).toMatchObject({ type: 'compose', compose: 'contents of compose.yml' });
    expect(req(['--cmd', 'python app.py']).source).toEqual({ type: 'command', command: ['python', 'app.py'], port: undefined });
  });

  it('rejects missing source, bad ports and unknown options before any request', () => {
    expect(() => req([])).toThrow(/Say what to recover/);
    expect(() => req(['--image', 'x', '--port', '99999'])).toThrow(/--port/);
    expect(() => parseRecoverArgs(['--terraform', 'x'])).toThrow(/Unknown option/);
    expect(() => parseRecoverArgs(['--image'])).toThrow(/needs a value/);
  });
});

describe('badgr recover evidence output', () => {
  it('says recovered only when the API says verified, and shows the address, receipt and stop command', () => {
    const out = formatEvidence({ status: 'recovered', verified: true, endpoint: 'https://x/s/dep-1', recover_id: 'dep-1', services: [{ name: 'app', status: 'running', verified: true, deployment_id: 'dep-1', receipt_id: 'r1' }], cost: { accrued_usd: 0.1 } });
    expect(out).toMatch(/^App running again\. The check passed\./);
    expect(out).toContain('Address: https://x/s/dep-1');
    expect(out).toContain('receipt r1');
    expect(out).toContain('badgr down dep-1');
  });

  it('never shows an address or "Recovered" for a failed or pending recovery', () => {
    const failed = formatEvidence({ status: 'failed', verified: false, endpoint: 'https://x', failure: { message: 'No capacity' }, services: [] });
    expect(failed).toMatch(/Not recovered: No capacity/);
    expect(failed).not.toContain('Address:');
    expect(formatEvidence({ status: 'recovering', verified: false, services: [] })).toMatch(/Not recovered until the check passes/);
  });
});

describe('badgr recover scope note', () => {
  it('prints the workload-only note with a verified result, and never for a failed one', () => {
    const note = 'Recover restores your application workload. It does not automatically restore databases or data.';
    const ok = formatEvidence({ status: 'recovered', verified: true, scope_note: note, services: [] });
    expect(ok).toContain(`Note: ${note}`);
    const bad = formatEvidence({ status: 'failed', verified: false, scope_note: note, failure: { message: 'x' }, services: [] });
    expect(bad).not.toContain('Note:');
  });
});
