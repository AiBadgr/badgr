import { describe, it, expect, vi, beforeEach } from 'vitest';

// Capture every path passed to callApi so we can assert the CLI never builds a
// doubled `/v1/v1/...` URL. baseUrl already ends in `/v1`, so command paths must
// be unprefixed (e.g. `/workspaces`, not `/v1/workspaces`).
const calls = [];
vi.mock('../src/api.js', () => ({
  callApi: vi.fn(async (path) => {
    calls.push(path);
    if (path.startsWith('/workspaces')) return { workspaces: [], total: 0 };
    if (path.startsWith('/workloads')) return { workloads: [], total: 0 };
    return {};
  }),
}));

const { workspaceCommand } = await import('../src/commands/workspace.js');
const { workloadCommand } = await import('../src/commands/workload.js');

// chalk stub: any style method returns its first argument unchanged.
const chalk = new Proxy({}, { get: () => (s) => s });
const config = { apiKey: 'test-key', baseUrl: 'https://aibadgr.com/v1' };

function assertNoDoubleV1() {
  expect(calls.length).toBeGreaterThan(0);
  for (const path of calls) {
    expect(path.startsWith('/v1/')).toBe(false);
    expect(`${config.baseUrl}${path}`).not.toContain('/v1/v1/');
  }
}

beforeEach(() => {
  calls.length = 0;
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

describe('CLI workload/workspace request paths', () => {
  it('workspace list targets /workspaces (no doubled /v1)', async () => {
    await workspaceCommand(config, ['list'], chalk);
    assertNoDoubleV1();
  });

  it('workload list targets /workloads (no doubled /v1)', async () => {
    await workloadCommand(config, ['list'], chalk);
    assertNoDoubleV1();
  });
});
