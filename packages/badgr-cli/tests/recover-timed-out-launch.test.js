import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../src/store.js', () => ({ listDeployments: () => localStore }));
let localStore = [];

const { recoverTimedOutLaunch } = await import('../src/api.js');

describe('recoverTimedOutLaunch', () => {
  const now = Date.now();
  const dep = (id, extra = {}) => ({ deployment_id: id, image: 'sglang:x', created_at: now / 1000, ...extra });
  beforeEach(() => { localStore = []; vi.restoreAllMocks(); });

  function stubList(deployments) {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ deployments }), text: async () => '' }));
  }
  const cfg = { apiKey: 'k', baseUrl: 'https://api.test/v1' };

  it('adopts the single matching deployment', async () => {
    stubList([dep('dep-1')]);
    expect((await recoverTimedOutLaunch(cfg, now, d => d.image === 'sglang:x'))?.deployment_id).toBe('dep-1');
  });

  it('does not hand back another concurrent run\'s deployment: two matches is ambiguous, not "newest"', async () => {
    stubList([dep('dep-mine', { created_at: now / 1000 }), dep('dep-theirs', { created_at: now / 1000 + 1 })]);
    const seen = [];
    const got = await recoverTimedOutLaunch(cfg, now, d => d.image === 'sglang:x', { onAmbiguous: (c) => seen.push(...c.map(x => x.deployment_id)) });
    expect(got).toBeNull();
    expect(seen.sort()).toEqual(['dep-mine', 'dep-theirs']);
  });

  it('skips deployments another local process already recorded', async () => {
    localStore = [{ id: 'dep-theirs' }];
    stubList([dep('dep-mine'), dep('dep-theirs', { created_at: now / 1000 + 1 })]);
    expect((await recoverTimedOutLaunch(cfg, now, d => d.image === 'sglang:x'))?.deployment_id).toBe('dep-mine');
  });
});
