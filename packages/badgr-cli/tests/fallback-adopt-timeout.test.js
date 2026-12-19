/**
 * PROVISIONING_TIMEOUT only means the server stopped waiting for this request: the provisioning attempt
 * keeps running and can still start (and bill) the resource. `badgr run` adopts the named deployment and
 * keeps following it, so the CLI never exits and leaves it behind. No second /run is ever submitted.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockCallApi = vi.fn();
vi.mock('../src/api.js', () => ({ callApi: (...args) => mockCallApi(...args) }));

const { callWithFallback } = await import('../src/fallback.js');

const chalk = { red: s => s, dim: s => s, yellow: s => s, bold: s => s, cyan: s => s };
const timeoutErr = (extra = {}) => Object.assign(new Error('503'), {
  httpStatus: 503,
  errorData: { code: 'PROVISIONING_TIMEOUT', message: 'GPU provisioning is continuing.', deployment_id: 'dep-late', ...extra },
});
const call = (options) => callWithFallback('/run', { apiKey: 'k', baseUrl: 'https://api.test/v1' }, () => ({}), '1', chalk, { thing: 'job', cmd: 'badgr run' }, options);

describe('PROVISIONING_TIMEOUT with a deployment id', () => {
  beforeEach(() => { mockCallApi.mockReset(); vi.spyOn(console, 'log').mockImplementation(() => {}); });

  it('adopts the still-provisioning deployment instead of failing', async () => {
    mockCallApi.mockRejectedValueOnce(timeoutErr()).mockResolvedValueOnce({ deployment_id: 'dep-late', status: 'provisioning' });
    const dep = await call({ adoptOnTimeout: true });
    expect(dep).toMatchObject({ deployment_id: 'dep-late', status: 'provisioning' });
    expect(mockCallApi.mock.calls.filter(([path]) => path === '/run')).toHaveLength(1);
    expect(mockCallApi.mock.calls[1][0]).toBe('/deployments/dep-late');
  });

  it('without adoption the error names the deployment and says it may still be billing', async () => {
    mockCallApi.mockRejectedValueOnce(timeoutErr());
    const err = await call({}).catch((e) => e);
    expect(err.deploymentId).toBe('dep-late');
    expect(err.message).toContain('dep-late');
    expect(err.message).toMatch(/still be starting and billing/);
    expect(err.message).toContain('badgr down dep-late');
  });
});
