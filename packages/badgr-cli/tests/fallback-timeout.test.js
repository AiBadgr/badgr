/**
 * Regression test for a real production incident: the client-side /run
 * timeout (previously 130s) fired before the server's own routing/
 * provisioning deadline could, so the CLI reported "failed to submit" for
 * jobs that had actually been created and were already billing —
 * Future.result(timeout=...) on the backend never cancels the in-flight
 * work, so aborting client-side doesn't stop the server from finishing.
 *
 * The invariant that matters: this client timeout must stay comfortably
 * above backend/run_serve_routes.py's _PROVISION_TIMEOUT_SEC (200s default,
 * itself kept above deployment_service.py's 180s routing-search deadline —
 * see the comments at each of those three call sites, which all reference
 * this same chain). This test pins the client-side half of that chain so a
 * future edit can't silently drop it back below the server's deadline.
 */
import { describe, it, expect, vi } from 'vitest';

const mockCallApi = vi.fn().mockResolvedValue({ deployment_id: 'dep-1', cost_per_hour: 0.1 });
vi.mock('../src/api.js', () => ({ callApi: (...args) => mockCallApi(...args) }));

const { callWithFallback } = await import('../src/fallback.js');

const chalk = { red: s => s, dim: s => s, yellow: s => s, bold: s => s, cyan: s => s };

describe('callWithFallback /run timeout', () => {
  it('uses a timeout comfortably above the backend\'s 200s provision deadline', async () => {
    await callWithFallback(
      '/run',
      { apiKey: 'sk-test', baseUrl: 'https://api.test/v1' },
      () => ({ image: 'busybox', command: ['echo', 'hi'] }),
      '1',
      chalk,
      { thing: 'job', cmd: 'badgr run' },
    );

    expect(mockCallApi).toHaveBeenCalledTimes(1);
    const [, opts] = mockCallApi.mock.calls[0];
    const BACKEND_PROVISION_TIMEOUT_SEC = 200; // backend/run_serve_routes.py's _PROVISION_TIMEOUT_SEC default
    expect(opts.timeoutMs).toBeGreaterThan(BACKEND_PROVISION_TIMEOUT_SEC * 1000);
  });
});
