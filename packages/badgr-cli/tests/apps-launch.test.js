/**
 * badgr launch <app>: one command over the same deploy path. Mock Docker, mock billable calls.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { appIdForLaunch, launchAppCommand } from '../src/commands/apps.js';
import { loadApps } from '../src/apps/state.js';
import { cloudFakes } from './helpers/apps-cloud-fakes.js';

const chalk = new Proxy({}, { get: () => (s) => s });
let dir; let stateFile; let lines; let errors;

const gpu24 = { available: true, count: 1, maxVramGb: 24, freeVramGb: 24, driverVersion: '560.35' };
function docker({ dockerOk = true, gpu = gpu24 } = {}) {
  const containers = new Map();
  return {
    containers,
    detect: async () => (dockerOk ? { available: true } : { available: false, error: 'the docker command was not found' }),
    detectGpu: async () => gpu, volumeExists: async () => false, volumeInUse: async () => false,
    run: async (args) => { containers.set(args[args.indexOf('--name') + 1], 'running'); return { ok: true }; },
    start: async () => true, stop: async () => true, remove: async () => true, state: async (n) => containers.get(n) ?? 'missing',
    logs: async () => ({ ok: true, text: '' }), exec: async () => ({ ok: true, text: '' }), removeVolume: async () => true,
  };
}
const base = (over = {}) => ({
  docker: docker(), stateFile, dir, out: (l) => lines.push(l), isInteractive: true, env: {},
  probe: async () => ({ status: 200, text: '' }), sleep: async () => {}, now: () => 1,
  ensureReady: vi.fn(async (c) => c), ensureLoggedIn: vi.fn(async (c) => c),
  confirm: vi.fn().mockResolvedValue(true), ask: vi.fn(), ...cloudFakes(),
  ...over,
});
const launch = (args, deps, config = { apiKey: 'sk-test-key-123456' }) => launchAppCommand(config, args, chalk, deps);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'badgr-launch-')); stateFile = join(dir, 'apps.json'); lines = []; errors = [];
  process.exitCode = undefined;
  vi.spyOn(console, 'error').mockImplementation((...a) => errors.push(a.join(' ')));
  vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks(); process.exitCode = undefined; });

describe('routing: only an exact app id goes to apps, everything else stays the existing launch', () => {
  const none = () => false;
  it('app ids and aliases', () => {
    expect(appIdForLaunch(['ollama'], none)).toBe('ollama');
    expect(appIdForLaunch(['vllm', '--model', 'a/b'], none)).toBe('vllm');
    expect(appIdForLaunch(['openwebui', '--model-endpoint', 'https://x.example.com'], none)).toBe('open-webui');
  });
  it('existing launch forms are untouched', () => {
    for (const args of [['cline', 'Fix the bug'], ['claude', 'x'], ['.', '--max-cost', '1', '--', 'npm', 'test'], ['--image', 'x'], [], ['playwright', 'Test it'], ['https://github.com/a/b', '--', 'python', 'x.py']]) {
      expect(appIdForLaunch(args, none)).toBeNull();
    }
  });
  it('free text that starts with an app name stays a task', () => {
    expect(appIdForLaunch(['ollama is slow, fix it'], none)).toBeNull();
    expect(appIdForLaunch(['ollama', 'fix my code'], none)).toBeNull();
  });
  it('a real folder with the same name stays a source', () => {
    expect(appIdForLaunch(['ollama'], (p) => p === 'ollama')).toBeNull();
  });
  it('an app id with an option the launcher rejects still goes to apps, so it shows the apps error', () => {
    expect(appIdForLaunch(['ollama', '--size', 'small'], none)).toBe('ollama');
  });
});

describe('badgr launch ollama', () => {
  it('runs locally with no login and no questions, and finishes with the URL and the stop command', async () => {
    const d = base();
    await launch(['ollama'], d, {});
    const out = lines.join('\n');
    expect(out).toMatch(/Running Ollama on this computer \(free\)/);
    expect(out).toMatch(/Open:\s+http:\/\/127\.0\.0\.1:11434/);
    expect(out).toMatch(/Stop:\s+badgr apps stop app-[0-9a-f]{8}/);
    expect(d.ensureReady).not.toHaveBeenCalled();
    expect(d.ensureLoggedIn).not.toHaveBeenCalled();
    expect(d.confirm).not.toHaveBeenCalled();
    expect(d.ask).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });
});

describe('badgr launch vllm: asks only what is needed', () => {
  it('asks for the model when it is missing, then runs locally on a big enough GPU', async () => {
    const d = base({ ask: vi.fn().mockResolvedValue('Qwen/Qwen2.5-7B-Instruct') });
    await launch(['vllm'], d, {});
    expect(d.ask).toHaveBeenCalledOnce();
    expect(d.ask.mock.calls[0][0]).toMatch(/Which model/);
    expect(loadApps(stateFile)[0]).toMatchObject({ app: 'vllm', target: 'local', model: 'Qwen/Qwen2.5-7B-Instruct' });
  });
  it('does not ask when the model is given', async () => {
    const d = base();
    await launch(['vllm', '--model', 'Qwen/Qwen2.5-7B-Instruct'], d, {});
    expect(d.ask).not.toHaveBeenCalled();
  });
  it('non-interactive without a model fails with the exact command', async () => {
    await launch(['vllm'], base({ isInteractive: false }), {});
    expect(errors.join()).toMatch(/badgr launch vllm --model Qwen\/Qwen2\.5-7B-Instruct/);
    expect(loadApps(stateFile)).toEqual([]);
  });
});

describe('local not possible: offer cloud, price first, login only then', () => {
  const noGpu = { available: false, count: 0, maxVramGb: 0 };
  it('explains why, asks once, then shows the price and confirms before spending', async () => {
    const d = base({ docker: docker({ gpu: noGpu }) });
    await launch(['vllm', '--model', 'Qwen/Qwen2.5-7B-Instruct'], d);
    const out = lines.join('\n');
    expect(out).toMatch(/This computer cannot run vLLM: vLLM needs an NVIDIA GPU/);
    expect(d.confirm.mock.calls[0][0]).toMatch(/Run it on Badgr cloud instead/);
    expect(d.confirm.mock.calls[1][0]).toMatch(/Start vLLM on Badgr cloud at about \$0\.60\/hour/);
    expect(d.ensureReady).toHaveBeenCalledOnce();
    expect(d.serve).toHaveBeenCalledOnce();
    expect(out).toMatch(/Stop:\s+badgr apps stop dep-launch1/);
  });
  it('declining cloud starts nothing and charges nothing', async () => {
    const d = base({ docker: docker({ gpu: noGpu }), confirm: vi.fn().mockResolvedValue(false) });
    await launch(['vllm', '--model', 'Qwen/Qwen2.5-7B-Instruct'], d);
    expect(errors.join()).toMatch(/Nothing was started and nothing was charged/);
    expect(d.serve).not.toHaveBeenCalled();
    expect(d.ensureReady).not.toHaveBeenCalled();
  });
  it('missing Docker also offers cloud when the app supports it', async () => {
    const d = base({ docker: docker({ dockerOk: false }) });
    await launch(['vllm', '--model', 'Qwen/Qwen2.5-7B-Instruct'], d);
    expect(lines.join('\n')).toMatch(/Docker is not available/);
    expect(d.serve).toHaveBeenCalledOnce();
  });
  it('non-interactive never switches to paid cloud on its own', async () => {
    const d = base({ docker: docker({ gpu: noGpu }), isInteractive: false });
    await launch(['vllm', '--model', 'Qwen/Qwen2.5-7B-Instruct'], d);
    expect(errors.join()).toMatch(/badgr launch vllm .*--target cloud --yes/);
    expect(d.serve).not.toHaveBeenCalled();
  });
  it('non-interactive with --yes goes to cloud, still price-checked and capped', async () => {
    const d = base({ docker: docker({ gpu: noGpu }), isInteractive: false });
    await launch(['vllm', '--model', 'Qwen/Qwen2.5-7B-Instruct', '--yes'], d);
    expect(d.serve).toHaveBeenCalledOnce();
    expect(Number(d.serve.mock.calls[0][1][d.serve.mock.calls[0][1].indexOf('--max-cost') + 1])).toBeGreaterThanOrEqual(1);
  });
  it('vLLM that is too large for the local GPU is offered on cloud with the model it was given', async () => {
    const d = base({ docker: docker({ gpu: { ...gpu24, maxVramGb: 12, freeVramGb: 12 } }) });
    await launch(['vllm', '--model', 'Qwen/Qwen2.5-7B-Instruct'], d);
    expect(lines.join('\n')).toMatch(/needs at least 16 GB|needs about/);
    expect(d.serve.mock.calls[0][1][0]).toBe('Qwen/Qwen2.5-7B-Instruct');
  });
  it('ComfyUI and Ollama are never offered on cloud (unauthenticated hosted endpoints): nothing is started or charged', async () => {
    for (const app of ['comfyui', 'ollama']) {
      const d = base({ docker: docker({ dockerOk: false }), ask: vi.fn().mockResolvedValue('qwen3:8b') });
      await launch([app], d);
      expect(d.serve).not.toHaveBeenCalled();
      expect(d.ensureReady).not.toHaveBeenCalled();
    }
  });
});

describe('apps that cannot run anywhere, and the old command', () => {
  it('local-only app on a machine without Docker says why and starts nothing', async () => {
    const d = base({ docker: docker({ dockerOk: false }) });
    await launch(['openclaw'], d);
    expect(errors.join()).toMatch(/cannot run here.*Docker is not available.*not available on Badgr cloud|cannot run here/s);
    expect(d.serve).not.toHaveBeenCalled();
    expect(d.ensureReady).not.toHaveBeenCalled();
  });
  it('a bad option is reported, not silently switched to cloud', async () => {
    const d = base({ docker: docker({ gpu: { ...gpu24 } }) });
    await launch(['vllm', '--model', 'not a model'], d, {});
    expect(errors.join()).toMatch(/not a Hugging Face model id/);
    expect(d.serve).not.toHaveBeenCalled();
  });
  it('Open WebUI asks for its model address', async () => {
    const d = base({ ask: vi.fn().mockResolvedValue('https://api.example.com/v1') });
    await launch(['open-webui'], d, {});
    expect(d.ask.mock.calls[0][0]).toMatch(/model address/);
    expect(loadApps(stateFile)[0]).toMatchObject({ app: 'open-webui', target: 'local' });
  });
  it('--target still forces a target, and apps deploy still works', async () => {
    const d = base();
    await launch(['ollama', '--target', 'local'], d, {});
    expect(loadApps(stateFile)[0].target).toBe('local');
  });
});
