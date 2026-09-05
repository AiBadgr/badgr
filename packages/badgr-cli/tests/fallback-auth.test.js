/**
 * Regression test for a live-diagnosed auth bug: the CLI already checks
 * whether a key exists before routing, but never validates it, so a
 * stale/expired/revoked key reaches /serve or /run. callWithFallback then
 * treated that 401/403 like capacity trouble — retrying against another
 * provider, then "expanding search" to tier-2 — before finally surfacing a
 * confusing capacity-flavored error instead of a clean auth prompt.
 *
 * Fix: short-circuit on 401/403 before any provider/tier fallback, with no
 * capacity-flavored messaging, preserving the `badgr login` hint.
 */
import { describe, it, expect, vi } from 'vitest';

function authError(status) {
  const err = new Error(`POST /run → HTTP ${status}: unauthorized`);
  err.httpStatus = status;
  err.errorData = null;
  return err;
}

const chalk = { red: s => s, dim: s => s, yellow: s => s, bold: s => s, cyan: s => s };

describe('callWithFallback auth short-circuit', () => {
  it('401 stops immediately: no provider retry, no tier-2 expansion', async () => {
    const mockCallApi = vi.fn().mockRejectedValue(authError(401));
    vi.resetModules();
    vi.doMock('../src/api.js', () => ({ callApi: (...args) => mockCallApi(...args) }));
    const { callWithFallback } = await import('../src/fallback.js');

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await expect(
        callWithFallback(
          '/run',
          { apiKey: 'sk-stale', baseUrl: 'https://api.test/v1' },
          () => ({ image: 'busybox', command: ['echo', 'hi'] }),
          '1',
          chalk,
          { thing: 'job', cmd: 'badgr run' },
        ),
      ).rejects.toThrow(/API key/i);

      // Exactly one attempt — no provider retry, no tier-2 expansion.
      expect(mockCallApi).toHaveBeenCalledTimes(1);

      const logged = logSpy.mock.calls.map(c => c.join(' ')).join('\n');
      expect(logged).not.toMatch(/expanding search/i);
      expect(logged).not.toMatch(/alternative provider/i);
    } finally {
      logSpy.mockRestore();
    }
  });

  it('403 stops immediately the same way as 401', async () => {
    const mockCallApi = vi.fn().mockRejectedValue(authError(403));
    vi.resetModules();
    vi.doMock('../src/api.js', () => ({ callApi: (...args) => mockCallApi(...args) }));
    const { callWithFallback } = await import('../src/fallback.js');

    await expect(
      callWithFallback(
        '/serve',
        { apiKey: 'sk-revoked', baseUrl: 'https://api.test/v1' },
        () => ({ image: 'busybox' }),
        '1',
        chalk,
        { thing: 'endpoint', cmd: 'badgr serve' },
      ),
    ).rejects.toThrow(/API key/i);

    expect(mockCallApi).toHaveBeenCalledTimes(1);
  });

  it('preserves the badgr login hint in the surfaced message', async () => {
    const mockCallApi = vi.fn().mockRejectedValue(authError(401));
    vi.resetModules();
    vi.doMock('../src/api.js', () => ({ callApi: (...args) => mockCallApi(...args) }));
    const { callWithFallback } = await import('../src/fallback.js');

    let caught;
    try {
      await callWithFallback(
        '/run',
        { apiKey: 'sk-stale', baseUrl: 'https://api.test/v1' },
        () => ({ image: 'busybox', command: ['echo', 'hi'] }),
        '1',
        chalk,
        { thing: 'job', cmd: 'badgr run' },
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeDefined();
    expect(caught.message).toMatch(/badgr login/i);
    expect(caught.isCapacityError).toBe(true); // reuses the existing pre-formatted-error path
  });

  it('in an interactive terminal, signs in again and retries once with the fresh key', async () => {
    let originalStdinTTY = process.stdin.isTTY;
    let originalStdoutTTY = process.stdout.isTTY;
    process.stdin.isTTY = true;
    process.stdout.isTTY = true;
    try {
      const mockEnsureLoggedIn = vi.fn().mockResolvedValue({ apiKey: 'sk-fresh', baseUrl: 'https://api.test/v1' });
      const calls = [];
      const mockCallApi = vi.fn(async (path, opts) => {
        calls.push({ path, apiKey: opts?.apiKey });
        if (path === '/run' && opts.apiKey === 'sk-stale') throw authError(401);
        if (path === '/run' && opts.apiKey === 'sk-fresh') return { deployment_id: 'dep-reauth-1' };
        throw new Error(`unexpected call: ${path}`);
      });
      vi.resetModules();
      vi.doMock('../src/api.js', () => ({ callApi: (...args) => mockCallApi(...args) }));
      vi.doMock('../src/onboarding.js', () => ({ ensureLoggedIn: (...args) => mockEnsureLoggedIn(...args) }));
      const { callWithFallback } = await import('../src/fallback.js');

      const dep = await callWithFallback(
        '/run',
        { apiKey: 'sk-stale', baseUrl: 'https://api.test/v1' },
        () => ({ image: 'busybox', command: ['echo', 'hi'] }),
        '1',
        chalk,
        { thing: 'job', cmd: 'badgr run' },
      );

      expect(dep.deployment_id).toBe('dep-reauth-1');
      expect(mockEnsureLoggedIn).toHaveBeenCalledTimes(1);
      expect(calls.filter(c => c.path === '/run').map(c => c.apiKey)).toEqual(['sk-stale', 'sk-fresh']);
    } finally {
      process.stdin.isTTY = originalStdinTTY;
      process.stdout.isTTY = originalStdoutTTY;
    }
  });

  it('in an interactive terminal, a repeat 401 after a successful re-login still surfaces AUTH_FAILED (no infinite retry)', async () => {
    let originalStdinTTY = process.stdin.isTTY;
    let originalStdoutTTY = process.stdout.isTTY;
    process.stdin.isTTY = true;
    process.stdout.isTTY = true;
    try {
      const mockEnsureLoggedIn = vi.fn().mockResolvedValue({ apiKey: 'sk-fresh', baseUrl: 'https://api.test/v1' });
      let runCallCount = 0;
      const mockCallApi = vi.fn(async (path) => {
        if (path === '/run') { runCallCount++; throw authError(401); }
        throw new Error(`unexpected call: ${path}`);
      });
      vi.resetModules();
      vi.doMock('../src/api.js', () => ({ callApi: (...args) => mockCallApi(...args) }));
      vi.doMock('../src/onboarding.js', () => ({ ensureLoggedIn: (...args) => mockEnsureLoggedIn(...args) }));
      const { callWithFallback } = await import('../src/fallback.js');

      await expect(
        callWithFallback(
          '/run',
          { apiKey: 'sk-stale', baseUrl: 'https://api.test/v1' },
          () => ({ image: 'busybox', command: ['echo', 'hi'] }),
          '1',
          chalk,
          { thing: 'job', cmd: 'badgr run' },
        ),
      ).rejects.toThrow(/API key/i);
      expect(mockEnsureLoggedIn).toHaveBeenCalledTimes(1);
      expect(runCallCount).toBe(2); // original attempt + exactly one retry, never more
    } finally {
      process.stdin.isTTY = originalStdinTTY;
      process.stdout.isTTY = originalStdoutTTY;
    }
  });

  it('in a non-interactive session, never attempts login and surfaces AUTH_FAILED immediately', async () => {
    let originalStdinTTY = process.stdin.isTTY;
    process.stdin.isTTY = false;
    try {
      const mockEnsureLoggedIn = vi.fn();
      const mockCallApi = vi.fn().mockRejectedValue(authError(401));
      vi.resetModules();
      vi.doMock('../src/api.js', () => ({ callApi: (...args) => mockCallApi(...args) }));
      vi.doMock('../src/onboarding.js', () => ({ ensureLoggedIn: (...args) => mockEnsureLoggedIn(...args) }));
      const { callWithFallback } = await import('../src/fallback.js');

      await expect(
        callWithFallback(
          '/run',
          { apiKey: 'sk-stale', baseUrl: 'https://api.test/v1' },
          () => ({ image: 'busybox', command: ['echo', 'hi'] }),
          '1',
          chalk,
          { thing: 'job', cmd: 'badgr run' },
        ),
      ).rejects.toThrow(/API key/i);
      expect(mockEnsureLoggedIn).not.toHaveBeenCalled();
      expect(mockCallApi).toHaveBeenCalledTimes(1);
    } finally {
      process.stdin.isTTY = originalStdinTTY;
    }
  });

  it('a genuine capacity error (not auth) surfaces as CapacityError with no CLI-side retry', async () => {
    // Backend owns fallback/tier expansion entirely (locked spec item 1):
    // the CLI submits once and never resubmits after a capacity-flavored
    // failure, so a NO_CAPACITY_MATCH must throw immediately rather than
    // retrying against another tier itself.
    const capacityErr = new Error('no capacity');
    capacityErr.httpStatus = 502;
    capacityErr.errorData = { code: 'NO_CAPACITY_MATCH' };
    const mockCallApi = vi.fn().mockRejectedValueOnce(capacityErr);
    vi.resetModules();
    vi.doMock('../src/api.js', () => ({ callApi: (...args) => mockCallApi(...args) }));
    const { callWithFallback, CapacityError } = await import('../src/fallback.js');

    await expect(
      callWithFallback(
        '/run',
        { apiKey: 'sk-valid', baseUrl: 'https://api.test/v1' },
        () => ({ image: 'busybox', command: ['echo', 'hi'] }),
        '1',
        chalk,
        { thing: 'job', cmd: 'badgr run' },
      ),
    ).rejects.toThrow(CapacityError);
    expect(mockCallApi).toHaveBeenCalledTimes(1);
  });
});
