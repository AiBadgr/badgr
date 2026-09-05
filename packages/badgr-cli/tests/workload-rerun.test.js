import { describe, it, expect, vi, beforeEach } from 'vitest';

// Verify `badgr workload run` (rerun a saved workflow) resolves name→id and
// merges --set / --max-cost / --max-runtime into the POST body the server
// expects, without provisioning a GPU.
const calls = [];
vi.mock('../src/api.js', () => ({
  callApi: vi.fn(async (path, opts = {}) => {
    calls.push({ path, opts });
    if (path.startsWith('/workloads?')) {
      return { workloads: [{ name: 'mini-train', workload_id: 'wl_abc' }], total: 1 };
    }
    if (path === '/workloads/wl_abc/run') {
      return { job_id: 'job_1', status_url: 'https://aibadgr.com/v1/jobs/job_1', estimated_cost_usd: 1.23 };
    }
    return {};
  }),
}));

const { workloadCommand } = await import('../src/commands/workload.js');
const chalk = new Proxy({}, { get: () => (s) => s });
const config = { apiKey: 'k', baseUrl: 'https://aibadgr.com/v1' };

beforeEach(() => {
  calls.length = 0;
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

describe('badgr workload run (rerun saved workflow)', () => {
  it('resolves name→id and merges --set / --max-cost / --max-runtime into the rerun body', async () => {
    await workloadCommand(
      config,
      ['run', 'mini-train', '--set', 'gpu=H100', '--max-cost', '8', '--max-runtime', '30'],
      chalk,
    );

    const resolve = calls.find(c => c.path.startsWith('/workloads?'));
    expect(resolve, 'should look up workload by name').toBeTruthy();
    expect(resolve.path.startsWith('/v1/')).toBe(false);

    const run = calls.find(c => c.path === '/workloads/wl_abc/run');
    expect(run, 'should POST to the rerun endpoint').toBeTruthy();
    expect(run.opts.method).toBe('POST');
    expect(run.opts.body).toEqual({
      config_overrides: { gpu: 'H100' },
      max_cost: 8,
      max_runtime_minutes: 30,
    });
  });

  it('sends only config_overrides when no caps are passed', async () => {
    await workloadCommand(config, ['run', 'mini-train', '--set', 'steps=50'], chalk);
    const run = calls.find(c => c.path === '/workloads/wl_abc/run');
    expect(run.opts.body).toEqual({ config_overrides: { steps: '50' } });
  });
});
