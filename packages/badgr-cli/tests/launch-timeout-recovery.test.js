/**
 * A client-side timeout on POST /v1/serve is NOT a failed launch.
 *
 * Live-diagnosed: the backend holds the request open for the whole provisioning
 * window, the CLI gives up at ~220s, and the launch keeps going (and billing)
 * server-side -- the CLI reported "Could not start endpoint ... timeout" for a
 * deployment that was actually provisioning. These helpers let the commands adopt
 * the deployment the backend created instead.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { isClientTimeout, recoverTimedOutLaunch } from '../src/api.js';

const config = { apiKey: 'sk-test', baseUrl: 'https://api.test/v1' };

function stubDeployments(deployments) {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
    ok: true, status: 200, json: async () => ({ deployments }), text: async () => '',
  }));
}

afterEach(() => vi.unstubAllGlobals());

describe('isClientTimeout', () => {
  it('recognizes the abort-on-timeout error the API client throws', () => {
    expect(isClientTimeout(new Error('Cannot reach http://x/v1/serve (The operation was aborted due to timeout)'))).toBe(true);
  });
  it('recognizes a TimeoutError by name', () => {
    const e = new Error('x'); e.name = 'TimeoutError';
    expect(isClientTimeout(e)).toBe(true);
  });
  it('does not treat a refused connection or a server rejection as a timeout', () => {
    expect(isClientTimeout(new Error('Cannot reach http://x (fetch failed)\n  Hint: Connection refused'))).toBe(false);
    expect(isClientTimeout(new Error('POST /serve → HTTP 422: unknown_failure'))).toBe(false);
  });
});

describe('recoverTimedOutLaunch', () => {
  const t0 = Date.now();
  const nowS = t0 / 1000;

  it('adopts the one matching deployment created since the launch began, ignoring older ones', async () => {
    stubDeployments([
      { deployment_id: 'dep-old', created_at: nowS - 3600, model: 'm' },
      { deployment_id: 'dep-a', created_at: nowS + 1, model: 'm' },
    ]);
    const found = await recoverTimedOutLaunch(config, t0, d => d.model === 'm');
    expect(found.deployment_id).toBe('dep-a');
  });

  it('does not guess between several matches (concurrent launches of the same model)', async () => {
    stubDeployments([
      { deployment_id: 'dep-a', created_at: nowS + 1, model: 'm' },
      { deployment_id: 'dep-b', created_at: nowS + 2, model: 'm' },
    ]);
    expect(await recoverTimedOutLaunch(config, t0, d => d.model === 'm')).toBeNull();
  });

  it('ignores deployments that do not match the request', async () => {
    stubDeployments([{ deployment_id: 'dep-other', created_at: nowS + 1, model: 'other' }]);
    expect(await recoverTimedOutLaunch(config, t0, d => d.model === 'm')).toBeNull();
  });

  it('ignores deployments that predate the launch (a stale row must not be adopted)', async () => {
    stubDeployments([{ deployment_id: 'dep-stale', created_at: nowS - 7200, model: 'm' }]);
    expect(await recoverTimedOutLaunch(config, t0, d => d.model === 'm')).toBeNull();
  });

  it('returns null, never throws, when the lookup itself fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('fetch failed')));
    expect(await recoverTimedOutLaunch(config, t0, () => true)).toBeNull();
  });
});
