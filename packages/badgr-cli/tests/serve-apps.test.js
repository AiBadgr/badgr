/**
 * `badgr serve openwebui` — a chat UI that connects to a model endpoint.
 *
 * Reuses a running vLLM endpoint for the requested model if one exists, or
 * launches one first, then wires OPENAI_API_BASE_URL/OPENAI_API_KEY to it —
 * via the same serveCommand/template machinery `badgr serve template <name>`
 * already uses. No new provisioning path.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { serveCommand } from '../src/commands/serve.js';

vi.mock('../src/api.js', () => ({
  callApi:             vi.fn(),
  terminateDeployment: vi.fn().mockResolvedValue({}),
  listDeployments:     vi.fn().mockResolvedValue({ deployments: [], count: 0 }),
}));

vi.mock('../src/store.js', () => ({
  addDeployment:        vi.fn(),
  addReceipt:           vi.fn(),
  updateReceipt:        vi.fn(),
  generateReceiptId:    vi.fn(() => 'rcpt-app-001'),
  generateDeploymentId: vi.fn(() => 'dep-app-001'),
  listDeployments:      vi.fn(() => []),
  listReceipts:         vi.fn(() => []),
  findDeployment:       vi.fn(() => null),
  updateDeployment:     vi.fn(),
  removeDeployment:     vi.fn(),
}));

import * as api   from '../src/api.js';
import * as store from '../src/store.js';

const config = { apiKey: 'sk-test', baseUrl: 'https://api.test/v1' };
const chalk = {
  bold: s => s, dim: s => s, red: s => s, yellow: s => s, green: s => s, cyan: s => s,
};

function makeServeDep(overrides = {}) {
  return {
    deployment_id: 'dep-app-001',
    status:        'running',
    gpu_type:      'RTX_4090',
    gpu_count:     1,
    cost_per_hour: 0.50,
    provider:      'runpod',
    receipt_id:    'rcpt-app-001',
    tier:          '1',
    endpoint_url:  'https://dep-app-001.aibadgr.com/v1',
    ...overrides,
  };
}

// Queues one POST /serve → status → ready cycle onto api.callApi.
function queueServeCycle(depOverrides = {}) {
  api.callApi
    .mockResolvedValueOnce(makeServeDep(depOverrides))
    .mockResolvedValueOnce({ status: 'running' })
    .mockResolvedValueOnce({ status: 'running', endpoint_ready: true });
}

beforeEach(() => {
  vi.useFakeTimers();
  process.exitCode = undefined;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.clearAllMocks();
  store.generateReceiptId.mockReturnValue('rcpt-app-001');
  api.terminateDeployment.mockResolvedValue({});
  api.listDeployments.mockResolvedValue({ deployments: [], count: 0 });
});

describe('badgr serve openwebui — reuses a running vLLM endpoint', () => {
  it('connects to an existing endpoint instead of launching a second one', async () => {
    api.listDeployments.mockResolvedValueOnce({
      deployments: [{
        status: 'running',
        workload_type: 'endpoint',
        model: 'Qwen/Qwen2.5-7B-Instruct',
        endpoint_url: 'https://dep-existing.aibadgr.com/v1',
      }],
      count: 1,
    });
    queueServeCycle(); // only one cycle — openwebui itself

    const p = serveCommand(config, ['openwebui', '--model', 'qwen-7b', '--max-cost', '5'], chalk);
    await vi.advanceTimersByTimeAsync(5000);
    await p;

    expect(api.callApi.mock.calls.length).toBe(3); // no second /serve for vLLM
    const [, opts] = api.callApi.mock.calls[0];
    expect(opts.body.image).toBe('ghcr.io/open-webui/open-webui:main');
    expect(opts.body.env.OPENAI_API_BASE_URL).toBe('https://dep-existing.aibadgr.com/v1');
    expect(process.exitCode).toBeFalsy();
  });
});

describe('badgr serve openwebui — launches vLLM first when none is running', () => {
  it('serves vLLM (warning about the separate budget), then Open WebUI wired to the new endpoint', async () => {
    // listDeployments is called 4 times: pre-launch discovery (none) →
    // vLLM's own duplicate check (none) → post-launch discovery (found) →
    // Open WebUI's own duplicate check (none — no image field to match).
    api.listDeployments
      .mockResolvedValueOnce({ deployments: [], count: 0 })
      .mockResolvedValueOnce({ deployments: [], count: 0 })
      .mockResolvedValueOnce({
        deployments: [{
          deployment_id: 'dep-vllm-new',
          status: 'running',
          workload_type: 'endpoint',
          model: 'Qwen/Qwen2.5-7B-Instruct',
          endpoint_url: 'https://dep-new.aibadgr.com/v1',
        }],
        count: 1,
      });
    queueServeCycle({ model: 'Qwen/Qwen2.5-7B-Instruct' }); // vLLM launch
    queueServeCycle();                                       // Open WebUI launch

    const p = serveCommand(config, ['openwebui', '--model', 'qwen-7b', '--max-cost', '5'], chalk);
    await vi.advanceTimersByTimeAsync(10_000);
    await p;

    expect(api.callApi.mock.calls.length).toBe(6);
    const [, vllmOpts] = api.callApi.mock.calls[0];
    expect(vllmOpts.body.model).toBe('Qwen/Qwen2.5-7B-Instruct');
    const [, webuiOpts] = api.callApi.mock.calls[3];
    expect(webuiOpts.body.image).toBe('ghcr.io/open-webui/open-webui:main');
    expect(webuiOpts.body.env.OPENAI_API_BASE_URL).toBe('https://dep-new.aibadgr.com/v1');
    expect(process.exitCode).toBeFalsy();

    // --max-cost applies to both the auto-launched vLLM and Open WebUI
    // separately — the CLI must say so rather than double-spend silently.
    const logged = console.log.mock.calls.flat().join('\n');
    expect(logged).toContain('own --max-cost $5 cap');
    expect(logged).toContain('Total possible spend across both deployments: ~$10.00');
  });

  it('prints a badgr down hint for the auto-launched vLLM deployment if Open WebUI then fails', async () => {
    api.listDeployments
      .mockResolvedValueOnce({ deployments: [], count: 0 })  // pre-launch discovery
      .mockResolvedValueOnce({ deployments: [], count: 0 })  // vLLM's own dup-check
      .mockResolvedValueOnce({                                // post-launch discovery — vLLM is up
        deployments: [{
          deployment_id: 'dep-vllm-999',
          status: 'running',
          workload_type: 'endpoint',
          model: 'Qwen/Qwen2.5-7B-Instruct',
          endpoint_url: 'https://dep-vllm-999.aibadgr.com/v1',
        }],
        count: 1,
      })
      .mockResolvedValueOnce({ deployments: [], count: 0 }); // Open WebUI's own dup-check

    queueServeCycle({ model: 'Qwen/Qwen2.5-7B-Instruct' }); // vLLM launch succeeds
    // Open WebUI's own POST /serve "succeeds" but hands back no endpoint URL —
    // serveCommand's own no-endpoint-url guard fires and sets exitCode = 1.
    api.callApi.mockResolvedValueOnce(makeServeDep({ endpoint_url: undefined }));

    const p = serveCommand(config, ['openwebui', '--model', 'qwen-7b', '--max-cost', '5'], chalk);
    await vi.advanceTimersByTimeAsync(10_000);
    await p;

    expect(process.exitCode).toBe(1);
    const logged = console.error.mock.calls.flat().join('\n');
    expect(logged).toContain('badgr down dep-vllm-999');
  });
});

describe('badgr serve openwebui --connect', () => {
  it('skips vLLM discovery/launch entirely and wires the given URL', async () => {
    queueServeCycle();
    const p = serveCommand(
      config,
      ['openwebui', '--connect', 'https://my-server.example.com/v1', '--max-cost', '5'],
      chalk,
    );
    await vi.advanceTimersByTimeAsync(5000);
    await p;

    // Only the one serve cycle ran (Open WebUI itself) — no vLLM discovery/launch.
    expect(api.callApi.mock.calls.length).toBe(3);
    const [, opts] = api.callApi.mock.calls[0];
    expect(opts.body.env.OPENAI_API_BASE_URL).toBe('https://my-server.example.com/v1');

    const logged = console.log.mock.calls.flat().join('\n');
    expect(logged).not.toContain('needs a model endpoint behind it');
  });
});
