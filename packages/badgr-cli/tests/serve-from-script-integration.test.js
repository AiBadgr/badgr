/**
 * `badgr serve <script.sh> --target <node>` wired end to end through
 * serveCommand — the actual customer-facing entry point, not just the
 * resolver's pure functions (see serve-from-script.test.js for those).
 *
 * Uses real temp files/dirs (not mocks) for the "host paths exist" case,
 * so this proves the real fs.existsSync path-validation guard, the real
 * resolver, and the real POST /serve body wiring all agree — and the
 * Faisal fixture (whose /home/faisal/... paths genuinely don't exist in
 * this sandbox) to prove the NEEDS INFO guard fires for real through the
 * full CLI command, not just in the resolver's own unit tests.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { serveCommand } from '../src/commands/serve.js';

vi.mock('readline', () => ({
  createInterface: vi.fn(() => ({ question: (_p, cb) => cb(''), close: vi.fn() })),
}));

vi.mock('../src/api.js', () => ({
  callApi:             vi.fn(),
  terminateDeployment: vi.fn().mockResolvedValue({}),
  listDeployments:     vi.fn().mockResolvedValue({ deployments: [], count: 0 }),
  getCapacityPreview:  vi.fn().mockResolvedValue({ matches: [], alternatives: [] }),
  checkNodePaths:      vi.fn(),
  getNodeJob:          vi.fn(),
}));

vi.mock('../src/store.js', () => ({
  addDeployment:        vi.fn(),
  addReceipt:           vi.fn(),
  updateReceipt:        vi.fn(),
  generateReceiptId:    vi.fn(() => 'rcpt-script-001'),
  generateDeploymentId: vi.fn(() => 'dep-script-001'),
  listDeployments:      vi.fn(() => []),
  listReceipts:         vi.fn(() => []),
  findDeployment:       vi.fn(() => null),
  updateDeployment:     vi.fn(),
  removeDeployment:     vi.fn(),
}));

import * as api from '../src/api.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAISAL_SCRIPT = path.join(__dirname, 'fixtures', 'faisal-start-vllm.sh');

const config = { apiKey: 'sk-test', baseUrl: 'https://api.test/v1' };
const chalk = { bold: s => s, dim: s => s, red: s => s, yellow: s => s, green: s => s, cyan: s => s };

function makeDep(overrides = {}) {
  return {
    deployment_id: 'dep-script-001', status: 'running', gpu_type: 'AMD', gpu_count: 4,
    cost_per_hour: 0, provider: 'customer_node', receipt_id: 'rcpt-script-001',
    endpoint_url: 'http://127.0.0.1:8000', ...overrides,
  };
}

beforeEach(() => {
  process.exitCode = undefined;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.clearAllMocks();
  global.fetch = vi.fn().mockRejectedValue(new Error('serve.js must not call fetch() directly'));
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

// The launch script embeds this machine's temp folder as a POSIX path for a Linux node, which a Windows temp path is not; Linux CI covers it.
describe.skipIf(process.platform === 'win32')('badgr serve <script.sh> --target <node> — real host paths present', () => {
  let tmpDir, scriptPath, venvDir, modelDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-serve-script-'));
    venvDir = path.join(tmpDir, 'venv');
    modelDir = path.join(tmpDir, 'model');
    fs.mkdirSync(path.join(venvDir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(venvDir, 'bin', 'activate'), '#!/bin/sh\n');
    fs.mkdirSync(modelDir, { recursive: true });
    scriptPath = path.join(tmpDir, 'start-vllm.sh');
    fs.writeFileSync(scriptPath, [
      `source ${venvDir}/bin/activate && \\`,
      `PYTORCH_ROCM_ARCH=gfx1030 \\`,
      `vllm serve ${modelDir} --served-model-name my-model --port 8000 --tensor-parallel-size 2`,
    ].join('\n'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('resolves the full plan and sends the correct POST /serve body, preserving the script verbatim, validating paths against the connected node', async () => {
    api.callApi
      .mockResolvedValueOnce(makeDep())
      .mockResolvedValueOnce({ status: 'running' })
      .mockResolvedValueOnce({ status: 'running', endpoint_ready: true, health_path: '/v1/models' });
    api.checkNodePaths.mockResolvedValueOnce({ job_id: 'byojob_1' });
    api.getNodeJob.mockResolvedValueOnce({
      status: 'exited', log_tail: JSON.stringify({ [venvDir]: true, [modelDir]: true }),
    });

    await serveCommand(config, [scriptPath, '--target', 'node_abc', '--max-cost', '5'], chalk);

    expect(process.exitCode).toBeUndefined();
    expect(api.checkNodePaths).toHaveBeenCalledWith(config, 'node_abc', expect.arrayContaining([venvDir, modelDir]));
    expect(api.getNodeJob).toHaveBeenCalledWith(config, 'node_abc', 'byojob_1');

    const postCall = api.callApi.mock.calls.find(([, opts]) => opts?.method === 'POST');
    expect(postCall).toBeTruthy();
    const [, opts] = postCall;

    expect(opts.body.command).toEqual(['bash', '-c', fs.readFileSync(scriptPath, 'utf8')]);
    expect(opts.body.port).toBe(8000);
    expect(opts.body.health_path).toBe('/v1/models');
    expect(opts.body.verify_model).toBe('my-model');
    expect(opts.body.image).toMatch(/rocm/i);
    expect(opts.body.target).toEqual({ type: 'customer_node', node_id: 'node_abc' });
    expect(opts.body.model).toBeUndefined();

    const mountHosts = opts.body.mounts.map(m => m.split(':')[0]);
    expect(mountHosts).toEqual(expect.arrayContaining([venvDir, modelDir]));

    const logged = console.log.mock.calls.flat().join('\n');
    expect(logged).toContain('Preflight');
    expect(logged).toContain('AMD workload');
    expect(logged).toContain('gfx1030');
  });

  it('NEEDS INFO when the connected node reports a detected path missing (not just checked locally)', async () => {
    api.checkNodePaths.mockResolvedValueOnce({ job_id: 'byojob_2' });
    api.getNodeJob.mockResolvedValueOnce({
      status: 'exited', log_tail: JSON.stringify({ [venvDir]: false, [modelDir]: true }),
    });

    await serveCommand(config, [scriptPath, '--target', 'node_abc', '--max-cost', '5'], chalk);

    expect(process.exitCode).toBe(1);
    expect(api.callApi).not.toHaveBeenCalled();
    const logged = console.error.mock.calls.flat().join('\n');
    expect(logged).toContain('NEEDS INFO');
    expect(logged).toContain('on the connected node');
    expect(logged).toContain(venvDir);
  });

  it('falls back to a local check (with a warning) when the connected node cannot be reached, and still succeeds since the paths really do exist here', async () => {
    api.callApi
      .mockResolvedValueOnce(makeDep())
      .mockResolvedValueOnce({ status: 'running' })
      .mockResolvedValueOnce({ status: 'running', endpoint_ready: true, health_path: '/v1/models' });
    api.checkNodePaths.mockRejectedValueOnce(new Error('node offline'));

    await serveCommand(config, [scriptPath, '--target', 'node_abc', '--max-cost', '5'], chalk);

    expect(process.exitCode).toBeUndefined();
    const logged = console.log.mock.calls.flat().join('\n');
    expect(logged).toContain('Could not confirm host paths against the connected node');
    expect(logged).toContain('node offline');
    const postCall = api.callApi.mock.calls.find(([, opts]) => opts?.method === 'POST');
    expect(postCall).toBeTruthy();
  });

  it('an explicit --image overrides the inferred one', async () => {
    api.callApi
      .mockResolvedValueOnce(makeDep())
      .mockResolvedValueOnce({ status: 'running' })
      .mockResolvedValueOnce({ status: 'running', endpoint_ready: true, health_path: '/v1/models' });

    await serveCommand(config, [
      scriptPath, '--target', 'node_abc', '--image', 'my/pinned:tag', '--max-cost', '5',
    ], chalk);

    const [, opts] = api.callApi.mock.calls.find(([, o]) => o?.method === 'POST');
    expect(opts.body.image).toBe('my/pinned:tag');
  });

  it('requires --target', async () => {
    await serveCommand(config, [scriptPath, '--max-cost', '5'], chalk);
    expect(process.exitCode).toBe(1);
    expect(api.callApi).not.toHaveBeenCalled();
  });
});

describe('badgr serve <script.sh> — NEEDS INFO paths', () => {
  it('reports NEEDS INFO when the script references host paths that do not exist on this machine', async () => {
    await serveCommand(config, [FAISAL_SCRIPT, '--target', 'node_abc', '--max-cost', '5'], chalk);
    expect(process.exitCode).toBe(1);
    expect(api.callApi).not.toHaveBeenCalled();
    const logged = console.error.mock.calls.flat().join('\n');
    expect(logged).toContain('NEEDS INFO');
  });

  it('reports NEEDS INFO when no image can be resolved (no vendor evidence) and none was given', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-serve-script-'));
    const scriptPath = path.join(tmpDir, 'server.sh');
    fs.writeFileSync(scriptPath, 'python -m my_custom_server --port 8000\n');
    try {
      await serveCommand(config, [scriptPath, '--target', 'node_abc', '--max-cost', '5'], chalk);
      expect(process.exitCode).toBe(1);
      expect(api.callApi).not.toHaveBeenCalled();
      const logged = console.error.mock.calls.flat().join('\n');
      expect(logged).toContain('NEEDS INFO');
      expect(logged).toMatch(/image/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
