/**
 * badgr status — must show every non-terminal deployment, not just
 * "running"/"provisioning". A live run found deployments stuck in
 * "starting" that used to be silently dropped, reporting "Nothing
 * running" while real billable resources kept running.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('../src/api.js', () => ({
  listDeployments: vi.fn(),
}));

vi.mock('../src/store.js', () => ({
  listDeployments: vi.fn(() => []),
}));

import { statusCommand } from '../src/commands/status.js';
import { listDeployments as apiDeployments } from '../src/api.js';

const chalk = new Proxy({}, { get: () => (s) => s });

function makeDep(overrides) {
  return {
    deployment_id: 'dep-001',
    name: 'dep-001',
    workload_type: 'job',
    gpu_type: 'A100',
    gpu_count: 1,
    cost_per_hour: 0.5,
    ...overrides,
  };
}

async function runStatus(deployments) {
  apiDeployments.mockResolvedValueOnce({ deployments });
  const logs = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...args) => logs.push(args.join(' ')));
  await statusCommand({ apiKey: 'test-key' }, [], chalk);
  spy.mockRestore();
  return logs.join('\n');
}

describe('statusCommand', () => {
  for (const status of ['running', 'provisioning', 'starting', 'queued']) {
    it(`shows a deployment in "${status}" status as active, not hidden`, async () => {
      const out = await runStatus([makeDep({ status })]);
      expect(out).not.toContain('Nothing running');
      expect(out).toContain('dep-001');
    });
  }

  for (const status of ['completed', 'succeeded', 'success', 'failed', 'stopped']) {
    it(`excludes a deployment in terminal status "${status}"`, async () => {
      const out = await runStatus([makeDep({ status })]);
      expect(out).toContain('Nothing running');
      expect(out).not.toContain('dep-001');
    });
  }

  it('reports "Nothing running" when there are no deployments at all', async () => {
    const out = await runStatus([]);
    expect(out).toContain('Nothing running');
  });

  it('shows the running badge for status "running" and a starting-style badge otherwise', async () => {
    const out = await runStatus([
      makeDep({ deployment_id: 'dep-run', status: 'running' }),
      makeDep({ deployment_id: 'dep-start', status: 'starting' }),
    ]);
    expect(out).toContain('running');
    expect(out).toContain('starting');
  });
});

// `statusCommand --admin` coverage lives in statusAdmin.test.js (imports
// ../src/admin.js, kept out of the public export — see
// docs/OPEN_SOURCE_SPLIT.md).
