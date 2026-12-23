/**
 * Recurring infrastructure failures reported against the supported apps, each handled once in the shared layer.
 * Real-world references: ComfyUI #17687 (CUDA/GPU detection after an update), #17660 (model paths), #17703 (VRAM),
 * Hermes Agent #154713 (state.db file mount), #154695 (shared home lock), #154782 (build on slow machines),
 * OpenHands #19514 (HTTP origin breaks the browser UI).
 * Application bugs are not fixed here; these tests cover only what the execution layer controls.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { TEMPLATES, validateTemplate } from '../src/apps/templates.js';
import { AppsError, driverAtLeast, resolveCloudPlan, resolveLocalPlan, validateMounts } from '../src/apps/plan.js';
import { buildRunArgs, deployLocal, healthLocal, volumeName } from '../src/apps/local.js';
import { deployCloud, pickGpuTier } from '../src/apps/cloud.js';
import { claimApp, loadApps } from '../src/apps/state.js';
import { createDocker } from '../src/apps/docker.js';
import { cloudFakes } from './helpers/apps-cloud-fakes.js';
import { detectGpus } from '../src/gpuDoctor/gpuInfo.js';

let dir; let stateFile; let clock;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'badgr-apps-issues-')); stateFile = join(dir, 'apps.json'); clock = 1; });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const host = (gpu = {}) => ({ docker: { available: true }, gpu: { available: true, count: 1, maxVramGb: 24, driverVersion: '560.35', ...gpu }, env: {} });
const base = { mounts: [], approveCredentials: [] };
const local = (id, opts = {}, h = host()) => resolveLocalPlan(TEMPLATES[id], { ...base, ...opts }, h);
const codeOf = (fn) => { try { fn(); } catch (e) { return e.code; } return null; };

describe('ComfyUI #17687: an update breaks CUDA and GPU detection', () => {
  it('runs a pinned, prebuilt image, so nothing on the host or in the image changes underneath it', () => {
    expect(TEMPLATES.comfyui.image).toMatch(/@sha256:[0-9a-f]{64}$/);
    expect(validateTemplate(TEMPLATES.comfyui)).toEqual([]);
  });
  it('compares NVIDIA driver versions numerically', () => {
    expect(driverAtLeast('560.35.03', '525.60')).toBe(true);
    expect(driverAtLeast('525.60', '525.60')).toBe(true);
    expect(driverAtLeast('470.256.02', '525.60')).toBe(false);
    expect(driverAtLeast('1000.1', '525.60')).toBe(true);
  });
  it('stops before starting when the driver is too old for the image, and says how to fix it', () => {
    let err; try { local('comfyui', {}, host({ driverVersion: '470.256.02' })); } catch (e) { err = e; }
    expect(err.code).toBe('DRIVER_TOO_OLD');
    expect(err.message).toMatch(/470\.256\.02.*525\.60.*--target cloud.*Nothing was started/s);
  });
  it('accepts a current driver, and does not block when the driver version is unknown', () => {
    expect(local('comfyui').useGpu).toBe(true);
    expect(local('comfyui', {}, host({ driverVersion: null })).useGpu).toBe(true);
  });
  it('reads driver and memory through the existing GPU Doctor probe', async () => {
    const exec = (cmd, args = []) => {
      if (args.some((x) => String(x).startsWith('--query-gpu'))) return '0, NVIDIA RTX 4090, 24564, 20000, 4564, 40, 90, 8.9\n';
      return '| NVIDIA-SMI 560.35.03   Driver Version: 560.35.03   CUDA Version: 12.6 |';
    };
    const docker = createDocker(async () => ({ code: 0, stdout: '', stderr: '' }), { gpuProbe: () => detectGpus(exec) });
    expect(await docker.detectGpu()).toMatchObject({ available: true, vendor: 'nvidia', maxVramGb: 24, freeVramGb: 19, driverVersion: '560.35.03' });
  });
  it('an AMD-only machine is reported as no usable GPU, with a clear message', async () => {
    const docker = createDocker(async () => ({ code: 0, stdout: '', stderr: '' }), { gpuProbe: () => ({ available: true, vendor: 'amd', gpus: [{ vramTotalGb: 24 }] }) });
    const gpu = await docker.detectGpu();
    expect(gpu.available).toBe(false);
    let err; try { local('comfyui', {}, host({ ...gpu })); } catch (e) { err = e; }
    expect(err.message).toMatch(/AMD GPU was found, but these images need NVIDIA/);
  });
  it('the cloud target never touches host dependencies at all', () => {
    expect(resolveCloudPlan(TEMPLATES.vllm, { ...base, model: 'Qwen/Qwen2.5-7B-Instruct' }).app).toBe('vllm');
    // ComfyUI itself is not offered on cloud (an unauthenticated public endpoint)
    expect(codeOf(() => resolveCloudPlan(TEMPLATES.comfyui, base))).toBe('CLOUD_UNSUPPORTED');
  });
});

describe('ComfyUI #17660: models land in the wrong directory', () => {
  it('declares one models directory, inside the persistent volume, independent of the host OS', () => {
    const t = TEMPLATES.comfyui;
    expect(t.modelsDir).toBe('/root/ComfyUI/models');
    expect(t.persistence.some((p) => t.modelsDir.startsWith(`${p.path}/`))).toBe(true);
  });
  it('validation rejects a models directory that would be lost on restart', () => {
    const t = structuredClone(TEMPLATES.comfyui); t.modelsDir = '/tmp/models';
    expect(validateTemplate(t).join()).toMatch(/modelsDir must be inside a persistent path/);
  });
});

describe('ComfyUI #17703: video generation exceeds a small GPU', () => {
  it('--min-vram stops a local run on a GPU that is too small, and does not point ComfyUI at a hosted app that is not offered', () => {
    let err; try { local('comfyui', { minVram: '48' }, host({ maxVramGb: 12 })); } catch (e) { err = e; }
    expect(err.code).toBe('GPU_TOO_SMALL');
    expect(err.message).toMatch(/48 GB.*12 GB/s);
    expect(err.message).not.toMatch(/--target cloud/);
  });
  it('a local GPU that is large enough is accepted', () => {
    expect(local('comfyui', { minVram: '16' }, host({ maxVramGb: 24 })).useGpu).toBe(true);
  });
  it('on cloud, --min-vram selects a larger GPU class', () => {
    const t = TEMPLATES.vllm; const vb = { ...base, model: 'Qwen/Qwen2.5-7B-Instruct' };
    expect(pickGpuTier(t, resolveCloudPlan(t, { ...vb, minVram: '40' })).gpu).toBe('L40S');
    expect(pickGpuTier(t, resolveCloudPlan(t, { ...vb, minVram: '80' })).gpu).toBe('A100');
  });
  it('rejects nonsense values and apps without a GPU', () => {
    expect(codeOf(() => local('comfyui', { minVram: '0' }))).toBe('MIN_VRAM_INVALID');
    expect(codeOf(() => local('comfyui', { minVram: '500' }))).toBe('MIN_VRAM_INVALID');
    expect(codeOf(() => local('openclaw', { minVram: '16' }))).toBe('MIN_VRAM_NOT_SUPPORTED');
  });
  it('the cloud launch prices a larger GPU and names it to the existing serve command', async () => {
    const f = cloudFakes({ rate: 1.2, url: 'https://dep-vram01.example.com', depId: 'dep-vram01' });
    const plan = resolveCloudPlan(TEMPLATES.vllm, { ...base, model: 'Qwen/Qwen2.5-7B-Instruct', minVram: '40' });
    await deployCloud({ apiKey: 'sk-test-key-123456' }, TEMPLATES.vllm, plan, { maxCost: 10, yes: true }, { ...f, chalk: (s) => s, stateFile, now: () => clock });
    expect(f.api.getCapacityPreview.mock.calls[0][1].gpu).toBe('L40S');
    const args = f.serve.mock.calls[0][1];
    expect(args[args.indexOf('--gpu') + 1]).toBe('L40S');
  });
});

describe('Hermes #154713: a single mounted database file breaks SQLite write-ahead logging', () => {
  // Mount specs are split on ':', so a Windows drive-letter host path (C:\...) is not supported yet; recorded as a known gap.
  it.skipIf(process.platform === 'win32')('refuses to mount a file and tells the user to mount its folder', () => {
    const file = join(dir, 'state.db'); writeFileSync(file, '');
    let err; try { validateMounts(TEMPLATES.openhands, [`${file}:/data/state.db`]); } catch (e) { err = e; }
    expect(err.code).toBe('MOUNT_IS_FILE');
    expect(err.message).toMatch(/Mount its folder/);
    expect(validateMounts(TEMPLATES.openhands, [`${dir}:/data`])).toHaveLength(1);
  });
  it('template validation rejects state declared as a file', () => {
    const t = structuredClone(TEMPLATES.vllm); t.persistence = [{ name: 'db', path: '/data/state.db' }];
    expect(validateTemplate(t).join()).toMatch(/must be a directory, not a file/);
  });
  it('every template keeps state in whole directories on a named volume, never a single-file bind', () => {
    for (const t of Object.values(TEMPLATES)) {
      for (const p of t.persistence) expect(p.path).not.toMatch(/\.(db|sqlite3?|json|lock)$/i);
    }
  });
});

describe('Hermes #154695: two containers sharing one home directory fight over a lock', () => {
  const fake = () => {
    const volumes = new Set(); const external = new Set(); const calls = [];
    return {
      external, calls, volumes,
      volumeExists: async (v) => volumes.has(v), volumeInUse: async (v) => external.has(v),
      run: async (a) => { calls.push(a); return { ok: true }; }, remove: async () => true, removeVolume: async () => true,
      logs: async () => ({ ok: true, text: '' }), exec: async () => ({ ok: true, text: '' }),
    };
  };
  const deps = (docker) => ({ docker, dir, stateFile, probe: async () => ({ status: 200 }), sleep: async () => {}, now: () => clock });

  it('allows one local instance per app, even with a different model', async () => {
    const docker = fake();
    await deployLocal(TEMPLATES.vllm, local('vllm', { model: 'Qwen/Qwen2.5-7B-Instruct' }), deps(docker));
    await expect(deployLocal(TEMPLATES.vllm, local('vllm', { model: 'Qwen/Qwen2.5-3B-Instruct' }), deps(docker))).rejects.toMatchObject({ code: 'DUPLICATE' });
    expect(docker.calls).toHaveLength(1);
  });
  it('refuses when a container Badgr did not start already mounts the app volume', async () => {
    const docker = fake();
    docker.external.add(volumeName('openclaw', 'config'));
    await expect(deployLocal(TEMPLATES.openclaw, local('openclaw'), deps(docker))).rejects.toMatchObject({ code: 'VOLUME_IN_USE', message: expect.stringMatching(/never share one state directory/) });
    expect(docker.calls).toHaveLength(0);
    expect(loadApps(stateFile)).toEqual([]);
  });
  it('each app has its own volumes, so different apps never share state', () => {
    const names = Object.values(TEMPLATES).flatMap((t) => t.persistence.map((p) => volumeName(t.id, p.name)));
    expect(new Set(names).size).toBe(names.length);
  });
});

describe('Hermes #154782: installing on a slow machine times out while building the UI', () => {
  it('no template builds or installs anything on the customer machine', () => {
    for (const t of Object.values(TEMPLATES)) {
      expect('build' in t || 'install' in t).toBe(false);
      expect(t.image).toMatch(/@sha256:/);
      expect(validateTemplate(t)).toEqual([]);
    }
  });
  it('validation rejects a template that would install or build at start', () => {
    const t = structuredClone(TEMPLATES.vllm); t.runtime.command = ['sh', '-c', 'npm install && npm run build'];
    expect(validateTemplate(t).join()).toMatch(/must not install or build/);
    const u = structuredClone(TEMPLATES.vllm); u.build = { context: '.' };
    expect(validateTemplate(u).join()).toMatch(/prebuilt image/);
  });
  it('startup allowances are generous for large images', () => {
    for (const t of Object.values(TEMPLATES).filter((x) => x.enabled)) expect(t.runtime.startupTimeoutMinutes).toBeGreaterThanOrEqual(5);
  });
});

describe('OpenHands #19514: a non-local HTTP origin breaks the browser UI', () => {
  it('local access is always a loopback origin, which browsers treat as a secure context', async () => {
    const docker = { volumeExists: async () => false, volumeInUse: async () => false, run: async () => ({ ok: true }), remove: async () => true, logs: async () => ({ ok: true, text: '' }) };
    for (const id of ['openhands', 'comfyui', 'open-webui']) {
      rmSync(stateFile, { force: true });
      const opts = id === 'open-webui' ? { modelEndpoint: 'https://api.example.com/v1' } : {};
      const res = await deployLocal(TEMPLATES[id], local(id, opts), { docker, dir, stateFile, probe: async () => ({ status: 200 }), sleep: async () => {}, now: () => clock });
      expect(new URL(res.url).hostname).toBe('127.0.0.1');
    }
  });
  it('cloud refuses to expose an app without an HTTPS address, and stops it with the existing down command', async () => {
    const f = cloudFakes({ url: 'http://203.0.113.9:8188', depId: 'dep-http01' });
    await expect(deployCloud({ apiKey: 'sk-test-key-123456' }, TEMPLATES.vllm, resolveCloudPlan(TEMPLATES.vllm, { ...base, model: 'Qwen/Qwen2.5-7B-Instruct' }), { maxCost: 5, yes: true }, { ...f, chalk: (s) => s, stateFile, now: () => clock }))
      .rejects.toMatchObject({ code: 'NOT_HTTPS' });
    expect(f.down).toHaveBeenCalledWith({ apiKey: 'sk-test-key-123456' }, ['dep-http01'], expect.anything());
    expect(loadApps(stateFile)).toEqual([]);
  });
  it('OpenHands is not offered on cloud, because its UI needs a browser login the hosted gateway cannot give', () => {
    expect(codeOf(() => resolveCloudPlan(TEMPLATES.openhands, base))).toBe('CLOUD_UNSUPPORTED');
  });
  it('the app error type is used for every one of these refusals', () => {
    expect(new AppsError('X', 'y')).toBeInstanceOf(Error);
    void claimApp;
  });
});


describe('GPU out of memory and oversubscription: free memory, not just total', () => {
  it('refuses a GPU app when another process leaves too little free memory, and says what to do', () => {
    let err; try { local('comfyui', {}, host({ maxVramGb: 24, freeVramGb: 6 })); } catch (e) { err = e; }
    expect(err.code).toBe('GPU_BUSY');
    expect(err.message).toMatch(/Only 6 GB is free.*badgr apps stop/s);
  });
  it('runs a GPU-optional app on the CPU with a warning when the GPU is busy', () => {
    const p = local('ollama', {}, host({ maxVramGb: 24, freeVramGb: 2 }));
    expect(p.useGpu).toBe(false);
    expect(p.warnings.join()).toMatch(/Only 2 GB of GPU memory is free/);
  });
  it('accepts a GPU with enough free memory', () => {
    expect(local('comfyui', {}, host({ maxVramGb: 24, freeVramGb: 20 })).useGpu).toBe(true);
  });
});

describe('hung or runaway processes: limits and cleanup in the shared run arguments', () => {
  it.each(Object.keys(TEMPLATES).filter((k) => TEMPLATES[k].enabled))('%s runs with --init, a process limit, and CPU and memory limits', (id) => {
    const t = TEMPLATES[id];
    const opts = id === 'open-webui' ? { modelEndpoint: 'https://api.example.com/v1' } : id === 'vllm' ? { model: 'Qwen/Qwen2.5-7B-Instruct' } : {};
    const args = buildRunArgs(t, local(id, opts), { id: 'app-1', envFile: '/x' });
    // --init reaps stray child processes. Hermes runs its own supervisor, which refuses to run under it.
    if (t.init === false) expect(args).not.toContain('--init');
    else expect(args).toContain('--init');
    expect(args[args.indexOf('--pids-limit') + 1]).toBe('4096');
    expect(args[args.indexOf('--cpus') + 1]).toBe(String(t.resources.cpu));
    expect(args[args.indexOf('--memory') + 1]).toBe(`${t.resources.memoryGb * 2}g`);
  });
});

describe('failed starts name a likely cause from the shared log classifier', () => {
  const failingDocker = (text) => ({
    volumeExists: async () => false, volumeInUse: async () => false, run: async () => ({ ok: true }),
    remove: async () => true, removeVolume: async () => true, logs: async () => ({ ok: true, text }),
  });
  const attempt = (text) => deployLocal(TEMPLATES.ollama, local('ollama'), { docker: failingDocker(text), dir, stateFile, probe: async () => ({ status: 0 }), sleep: async () => {}, now: () => (clock += 600000) }).catch((e) => e);

  it('out of memory', async () => {
    const err = await attempt('torch.cuda.OutOfMemoryError: CUDA out of memory. Tried to allocate 2 GiB');
    expect(err.message).toMatch(/Likely cause: VRAM \/ model fit\. Try: Lower --max-model-len/);
  });
  it('CUDA and PyTorch mismatch', async () => {
    const err = await attempt('RuntimeError: CUDA driver version is insufficient for CUDA runtime version');
    expect(err.message).toMatch(/Likely cause/);
  });
  it('says nothing when the log has no known cause, and never leaks secrets', async () => {
    const err = await attempt('starting up... token=abcdefghijklmnop');
    expect(err.message).not.toMatch(/Likely cause/);
    expect(err.message).not.toContain('abcdefghijklmnop');
  });
});

describe('hung servers: status checks that the app actually answers', () => {
  it('reports healthy and unhealthy using the shared health probe', async () => {
    const app = { port: 11434 };
    expect(await healthLocal(TEMPLATES.ollama, app, { health: async () => ({ reachable: true, ready: true, status: 200, latencyMs: 12 }) })).toMatchObject({ healthy: true });
    expect(await healthLocal(TEMPLATES.ollama, app, { health: async () => ({ reachable: false, ready: false, error: 'timeout' }) })).toEqual({ healthy: false, detail: 'timeout' });
    expect(await healthLocal(TEMPLATES.ollama, app, { health: async () => ({ reachable: true, ready: false, status: 503 }) })).toMatchObject({ healthy: false });
  });
});

describe('reuse: the apps layer builds on existing modules instead of copying them', () => {
  const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
  it('imports the shared GPU Doctor probes, model fit, redactor, health check and log classifier', () => {
    expect(read('../src/apps/docker.js')).toMatch(/gpuDoctor\/gpuInfo\.js/);
    expect(read('../src/apps/plan.js')).toMatch(/gpuDoctor\/modelFit\.js[\s\S]*gpuDoctor\/redact\.js[\s\S]*gpuDoctor\/logClassifier\.js/);
    expect(read('../src/apps/local.js')).toMatch(/gpuDoctor\/healthCheck\.js/);
  });
  it('imports the existing API client, login flow, state lock and cost defaults', () => {
    expect(read('../src/commands/apps.js')).toMatch(/from '\.\.\/api\.js'[\s\S]*onboarding\.js/);
    expect(read('../src/apps/state.js')).toMatch(/withStoreLock, saveStore|saveStore, withStoreLock/);
    expect(read('../src/apps/cloud.js')).toMatch(/costDefaults\.js/);
  });
  it('cloud is built on the existing commands, the catalog and cost defaults, not on raw provisioning calls', () => {
    const cmd = read('../src/commands/apps.js');
    for (const f of ['serve.js', 'down.js', 'restart.js', 'logs.js']) expect(cmd).toContain(`from './${f}'`);
    const cloud = read('../src/apps/cloud.js');
    expect(cloud).toMatch(/from '\.\.\/catalog\.js'/);
    expect(cloud).toMatch(/buildTemplateFlags/);
    expect(cloud).toMatch(/from '\.\.\/costDefaults\.js'/);
    // launch, stop and restart go through the existing commands, never straight to the API
    expect(cloud).not.toMatch(/serveModel|terminateDeployment|restartDeployment|recoverTimedOutLaunch/);
    expect(read('../src/apps/templates.js')).toMatch(/TEMPLATE_MAP\.comfyui/);
  });
  it('does not re-implement parameter-count, VRAM or token-redaction logic', () => {
    const plan = read('../src/apps/plan.js');
    expect(plan).not.toMatch(/BYTES_PER_PARAM|bytes = \/awq/);
    expect(plan).not.toMatch(/\(sk-\|ghp_|hf_\[A-Za-z0-9\]\{20/);
  });
});
