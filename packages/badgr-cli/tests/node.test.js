/**
 * badgr node — BYO GPU (Phase 1) CLI commands.
 *
 * Regression coverage: `badgr node connect` must always register the
 * hardware it actually detected (never invent a GPU/count), and the
 * `list`/`inspect`/`disable`/`remove` subcommands must call the matching
 * /v1/nodes/* endpoint with the id the user passed, not guess one.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../src/api.js', () => ({
  connectNode: vi.fn(),
  listNodes: vi.fn(),
  inspectNode: vi.fn(),
  disableNode: vi.fn(),
  removeNode: vi.fn(),
}));

vi.mock('../src/onboarding.js', () => ({
  ensureLoggedInReady: vi.fn(async (config) => config),
}));

vi.mock('../src/gpuDoctor/gpuInfo.js', () => ({
  detectGpus: vi.fn(() => ({ available: false, gpus: [], driverVersion: null, cudaVersion: null, processes: [] })),
}));

const mockSpawnedChild = { pid: 4242, unref: vi.fn() };
vi.mock('child_process', () => ({
  execFileSync: vi.fn(), // present (docker/python3) unless a test throws from it
  spawn: vi.fn(() => mockSpawnedChild),
}));

import * as api from '../src/api.js';
import { detectGpus } from '../src/gpuDoctor/gpuInfo.js';
import { execFileSync, spawn } from 'child_process';
import { nodeCommand } from '../src/commands/node.js';

const config = { apiKey: 'test-key', baseUrl: 'https://api.test' };
const chalk = new Proxy({}, { get: () => (s) => s });

describe('nodeCommand connect', () => {
  beforeEach(() => {
    api.connectNode.mockReset();
    api.listNodes.mockReset();
    execFileSync.mockReset();
    spawn.mockClear();
    mockSpawnedChild.unref.mockClear();
    detectGpus.mockReturnValue({ available: false, gpus: [], driverVersion: null, cudaVersion: null, processes: [] });
  });

  it('registers with gpu_count 0 (never inventing a GPU) when nvidia-smi finds nothing, and does not start a worker', async () => {
    api.connectNode.mockResolvedValueOnce({ node_id: 'node_abc', name: 'x', hardware: {}, visibility: 'private', status: 'online', online: true, registered_at: 0, last_heartbeat: 0 });
    await nodeCommand(config, ['connect'], chalk);
    expect(api.connectNode).toHaveBeenCalledTimes(1);
    const [, body] = api.connectNode.mock.calls[0];
    expect(body.hardware.gpu_count).toBe(0);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('starts the worker automatically when a GPU, Docker, and python3 are all present', async () => {
    detectGpus.mockReturnValue({
      available: true, driverVersion: '550.90', cudaVersion: '12.4',
      gpus: [{ index: 0, name: 'NVIDIA GeForce RTX 4090', vramTotalGb: 24 }],
      processes: [],
    });
    execFileSync.mockReturnValue(''); // docker info / python3 --version both succeed
    api.connectNode.mockResolvedValueOnce({ node_id: 'node_abc', name: 'x', hardware: {}, visibility: 'private', status: 'online', online: true, registered_at: 0, last_heartbeat: 0 });
    await nodeCommand(config, ['connect'], chalk);
    expect(spawn).toHaveBeenCalledTimes(1);
    const [bin, spawnArgs, opts] = spawn.mock.calls[0];
    expect(bin).toBe('python3');
    expect(spawnArgs).toContain('--node-id');
    expect(spawnArgs).toContain('node_abc');
    expect(opts.detached).toBe(true);
    expect(mockSpawnedChild.unref).toHaveBeenCalledTimes(1);
  });

  it('does not start the worker when Docker/python3 checks fail even with a GPU present', async () => {
    detectGpus.mockReturnValue({
      available: true, driverVersion: '550.90', cudaVersion: '12.4',
      gpus: [{ index: 0, name: 'NVIDIA GeForce RTX 4090', vramTotalGb: 24 }],
      processes: [],
    });
    execFileSync.mockImplementation(() => { throw new Error('not found'); });
    api.connectNode.mockResolvedValueOnce({ node_id: 'node_abc', name: 'x', hardware: {}, visibility: 'private', status: 'online', online: true, registered_at: 0, last_heartbeat: 0 });
    await nodeCommand(config, ['connect'], chalk);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('passes through detected GPU model/count/vram', async () => {
    detectGpus.mockReturnValue({
      available: true, driverVersion: '550.90', cudaVersion: '12.4',
      gpus: [{ index: 0, name: 'NVIDIA GeForce RTX 4090', vramTotalGb: 24, vramFreeGb: 20, vramUsedGb: 4 }],
      processes: [],
    });
    api.connectNode.mockResolvedValueOnce({ node_id: 'node_abc', name: 'x', hardware: {}, visibility: 'private', status: 'online', online: true, registered_at: 0, last_heartbeat: 0 });
    await nodeCommand(config, ['connect', '--name', 'workstation-1'], chalk);
    const [, body] = api.connectNode.mock.calls[0];
    expect(body.name).toBe('workstation-1');
    expect(body.hardware.gpu_count).toBe(1);
    expect(body.hardware.gpu_model).toBe('NVIDIA GeForce RTX 4090');
    expect(body.hardware.vram_gb).toBe(24);
    expect(body.hardware.driver_version).toBe('550.90');
  });

  it('never sets visibility — that is server-decided and defaults private', async () => {
    api.connectNode.mockResolvedValueOnce({ node_id: 'node_abc', name: 'x', hardware: {}, visibility: 'private', status: 'online', online: true, registered_at: 0, last_heartbeat: 0 });
    await nodeCommand(config, ['connect'], chalk);
    const [, body] = api.connectNode.mock.calls[0];
    expect(body.visibility).toBeUndefined();
  });
});

describe('nodeCommand list/inspect/disable/remove', () => {
  beforeEach(() => {
    api.listNodes.mockReset();
    api.inspectNode.mockReset();
    api.disableNode.mockReset();
    api.removeNode.mockReset();
  });

  it('list calls listNodes with no args and prints connected nodes', async () => {
    api.listNodes.mockResolvedValueOnce([
      { node_id: 'node_1', name: 'box-1', hardware: { gpu_count: 1, gpu_model: 'RTX_4090' }, visibility: 'private', status: 'online', online: true, registered_at: 0, last_heartbeat: 0 },
    ]);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await nodeCommand(config, ['list'], chalk);
    logSpy.mockRestore();
    expect(api.listNodes).toHaveBeenCalledWith(config);
  });

  it('inspect calls inspectNode with the given node id', async () => {
    api.inspectNode.mockResolvedValueOnce({ node_id: 'node_1', name: 'box-1', hardware: {}, visibility: 'private', status: 'online', online: true, registered_at: 0, last_heartbeat: 0 });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await nodeCommand(config, ['inspect', 'node_1'], chalk);
    logSpy.mockRestore();
    expect(api.inspectNode).toHaveBeenCalledWith(config, 'node_1');
  });

  it('disable calls disableNode with the given node id', async () => {
    api.disableNode.mockResolvedValueOnce({});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await nodeCommand(config, ['disable', 'node_1'], chalk);
    logSpy.mockRestore();
    expect(api.disableNode).toHaveBeenCalledWith(config, 'node_1');
  });

  it('remove calls removeNode with the given node id', async () => {
    api.removeNode.mockResolvedValueOnce({ success: true });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await nodeCommand(config, ['remove', 'node_1'], chalk);
    logSpy.mockRestore();
    expect(api.removeNode).toHaveBeenCalledWith(config, 'node_1');
  });
});
