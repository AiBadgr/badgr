/**
 * Local target: deterministic tests against an in-memory Docker. No real Docker engine is used.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { TEMPLATES } from '../src/apps/templates.js';
import { AppsError, resolveLocalPlan } from '../src/apps/plan.js';
import { buildRunArgs, deployLocal, downLocal, logsLocal, startLocal, stopLocal, volumeName } from '../src/apps/local.js';
import { findApp, loadApps } from '../src/apps/state.js';

function fakeDocker({ runFails = null, logText = 'booting\n' } = {}) {
  const containers = new Map();
  const volumes = new Set();
  const calls = [];
  const external = new Set();
  return {
    containers, volumes, calls, external,
    async volumeInUse(v) { return external.has(v); },
    async detect() { return { available: true, version: '29' }; },
    async detectGpu() { return { available: true, count: 1, maxVramGb: 24 }; },
    async volumeExists(v) { return volumes.has(v); },
    async run(args) {
      calls.push(['run', args]);
      if (runFails) return { ok: false, error: runFails };
      const name = args[args.indexOf('--name') + 1];
      args.forEach((a, i) => { if (a === '-v' && !args[i + 1].startsWith('/')) volumes.add(args[i + 1].split(':')[0]); });
      containers.set(name, 'running');
      return { ok: true, containerId: 'c1' };
    },
    async start(n) { if (!containers.has(n)) return false; containers.set(n, 'running'); return true; },
    async stop(n) { containers.set(n, 'exited'); return true; },
    async remove(n) { containers.delete(n); return true; },
    async state(n) { return containers.get(n) ?? 'missing'; },
    async logs() { return { ok: true, text: logText, error: null }; },
    async exec(n, args) { calls.push(['exec', args]); return { ok: true, text: '' }; },
    async removeVolume(v) { volumes.delete(v); return true; },
  };
}

let dir; let stateFile; let clock;
const deps = (docker, extra = {}) => ({
  docker, dir, stateFile,
  probe: async () => ({ status: 200, text: '' }),
  sleep: async (ms) => { clock += ms; },
  now: () => clock,
  ...extra,
});
const plan = (id, opts = {}, env = {}) => resolveLocalPlan(TEMPLATES[id], { mounts: [], approveCredentials: [], ...opts }, {
  docker: { available: true }, gpu: { available: true, count: 1, maxVramGb: 24 }, env,
});

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'badgr-apps-')); stateFile = join(dir, 'apps.json'); clock = 1_000_000; });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('local deploy', () => {
  it('starts the pinned image on localhost with persistent volumes and returns id and URL', async () => {
    const docker = fakeDocker();
    const res = await deployLocal(TEMPLATES.ollama, plan('ollama'), deps(docker));
    expect(res.id).toMatch(/^app-[0-9a-f]{8}$/);
    expect(res.url).toBe('http://127.0.0.1:11434');
    const args = docker.calls[0][1];
    expect(args).toContain(TEMPLATES.ollama.image);
    expect(args).toContain('127.0.0.1:11434:11434');
    expect(args).toContain(`${volumeName('ollama', 'models')}:/root/.ollama`);
    expect(args).toContain('--gpus');
    const rec = findApp(res.id, stateFile);
    expect(rec).toMatchObject({ app: 'ollama', target: 'local', state: 'running', billing: expect.stringMatching(/none/) });
  });

  it('never publishes beyond localhost, never privileged, never the Docker socket', async () => {
    for (const id of ['comfyui', 'openclaw', 'openhands', 'ollama']) {
      const args = buildRunArgs(TEMPLATES[id], plan(id), { id: 'app-1', envFile: '/x' });
      const ports = args.filter((a, i) => args[i - 1] === '-p');
      expect(ports.every((p) => p.startsWith('127.0.0.1:'))).toBe(true);
      expect(args).not.toContain('--privileged');
      expect(args.join(' ')).not.toMatch(/docker\.sock|--net(work)?[ =]host|--pid[= ]host|--cap-add/);
      expect(args).toContain('no-new-privileges');
    }
  });

  it('keeps generated credentials out of the command line, metadata and receipts', async () => {
    const docker = fakeDocker();
    const res = await deployLocal(TEMPLATES.openclaw, plan('openclaw'), deps(docker));
    const file = res.credentialsFile;
    const text = readFileSync(file, 'utf8');
    const token = text.match(/OPENCLAW_GATEWAY_TOKEN=(\w+)/)[1];
    expect(token).toHaveLength(48);
    if (process.platform !== 'win32') expect((statSync(file).mode & 0o777).toString(8)).toBe('600');   // Windows has ACLs, not mode bits
    expect(docker.calls[0][1].join(' ')).not.toContain(token);
    expect(JSON.stringify(res)).not.toContain(token);
    expect(readFileSync(stateFile, 'utf8')).not.toContain(token);
    expect(docker.calls[0][1]).toContain('--env-file');
  });

  it('passes host credentials only through the owner-only file', async () => {
    const docker = fakeDocker();
    const p = plan('openhands', { approveCredentials: ['GITHUB_TOKEN'] }, { GITHUB_TOKEN: 'ghp_abcdefghijklmnopqrstuvwxyz1234' });
    const res = await deployLocal(TEMPLATES.openhands, p, deps(docker));
    expect(readFileSync(res.credentialsFile, 'utf8')).toContain('GITHUB_TOKEN=ghp_abcdef');
    expect(docker.calls[0][1].join(' ')).not.toContain('ghp_abcdef');
  });

  it('vLLM readiness is a real inference call carrying the endpoint key', async () => {
    const docker = fakeDocker();
    const seen = [];
    const probe = async (url, opts = {}) => { seen.push({ url, ...opts }); return { status: 200, text: '' }; };
    await deployLocal(TEMPLATES.vllm, plan('vllm', { model: 'Qwen/Qwen2.5-7B-Instruct' }), deps(docker, { probe }));
    expect(docker.calls[0][1]).toContain('Qwen/Qwen2.5-7B-Instruct');
    const inference = seen.find((s) => s.url.endsWith('/v1/completions'));
    expect(inference.method).toBe('POST');
    expect(JSON.parse(inference.body)).toMatchObject({ model: 'Qwen/Qwen2.5-7B-Instruct', max_tokens: 1 });
    expect(inference.headers.Authorization).toMatch(/^Bearer [0-9a-f]{48}$/);
  });

  it('a healthy vLLM server whose inference never answers is not ready, and is removed', async () => {
    const docker = fakeDocker();
    const probe = async (url) => (url.endsWith('/health') ? { status: 200, text: '' } : { status: 503, text: '' });
    await expect(deployLocal(TEMPLATES.vllm, plan('vllm', { model: 'Qwen/Qwen2.5-7B-Instruct' }), deps(docker, { probe }))).rejects.toMatchObject({ code: 'NOT_READY' });
    expect(docker.containers.size).toBe(0);
  });

  it('pulls the requested Ollama model after the server is ready', async () => {
    const docker = fakeDocker();
    await deployLocal(TEMPLATES.ollama, plan('ollama', { model: 'qwen3:8b' }), deps(docker));
    expect(docker.calls.find((c) => c[0] === 'exec')[1]).toEqual(['ollama', 'pull', 'qwen3:8b']);
  });

  it('removes everything it created when Docker cannot start the container', async () => {
    const docker = fakeDocker({ runFails: 'port is already allocated' });
    await expect(deployLocal(TEMPLATES.ollama, plan('ollama'), deps(docker))).rejects.toMatchObject({ code: 'START_FAILED', message: expect.stringMatching(/port is already allocated/) });
    expect(loadApps(stateFile)).toEqual([]);
    expect(docker.volumes.size).toBe(0);
    expect(existsSync(join(dir, 'app-x'))).toBe(false);
  });

  it('a timeout leaves no container, removes new data volumes, redacts logs in the error', async () => {
    const docker = fakeDocker({ logText: 'error token=supersecretvalue1\n' });
    const probe = async () => ({ status: 0, text: '' });
    const err = await deployLocal(TEMPLATES.ollama, plan('ollama'), deps(docker, { probe })).catch((e) => e);
    expect(err.code).toBe('NOT_READY');
    expect(err.message).not.toContain('supersecretvalue1');
    expect(docker.containers.size).toBe(0);
    expect(docker.volumes.size).toBe(0);
    expect(loadApps(stateFile)).toEqual([]);
  });

  it('a failed redeploy never deletes data that already existed', async () => {
    const docker = fakeDocker();
    docker.volumes.add(volumeName('ollama', 'models'));
    const probe = async () => ({ status: 0, text: '' });
    await deployLocal(TEMPLATES.ollama, plan('ollama'), deps(docker, { probe })).catch(() => {});
    expect(docker.volumes.has(volumeName('ollama', 'models'))).toBe(true);
  });

  it('refuses a duplicate deployment of the same app before starting anything', async () => {
    const docker = fakeDocker();
    await deployLocal(TEMPLATES.ollama, plan('ollama'), deps(docker));
    await expect(deployLocal(TEMPLATES.ollama, plan('ollama'), deps(docker))).rejects.toMatchObject({ code: 'DUPLICATE' });
    expect(docker.calls.filter((c) => c[0] === 'run')).toHaveLength(1);
  });

  it('works with no Badgr account or network: only Docker and localhost are used', async () => {
    const docker = fakeDocker();
    const probe = async (url) => { expect(url.startsWith('http://127.0.0.1:')).toBe(true); return { status: 200, text: '' }; };
    await deployLocal(TEMPLATES.comfyui, plan('comfyui'), deps(docker, { probe }));
  });
});

describe('local stop, start, down and persistence', () => {
  it('stop keeps data and the container; start reuses it', async () => {
    const docker = fakeDocker();
    const res = await deployLocal(TEMPLATES.openclaw, plan('openclaw'), deps(docker));
    const app = findApp(res.id, stateFile);
    await stopLocal(app, deps(docker));
    expect(findApp(res.id, stateFile).state).toBe('stopped');
    expect(docker.volumes.has(volumeName('openclaw', 'config'))).toBe(true);
    await startLocal(TEMPLATES.openclaw, findApp(res.id, stateFile), deps(docker));
    expect(findApp(res.id, stateFile).state).toBe('running');
    expect(docker.calls.filter((c) => c[0] === 'run')).toHaveLength(1);
    expect(existsSync(res.credentialsFile)).toBe(true);
  });

  it('start explains how to recover when the container was removed outside Badgr', async () => {
    const docker = fakeDocker();
    const res = await deployLocal(TEMPLATES.ollama, plan('ollama'), deps(docker));
    docker.containers.clear();
    await expect(startLocal(TEMPLATES.ollama, findApp(res.id, stateFile), deps(docker))).rejects.toMatchObject({ code: 'CONTAINER_MISSING', message: expect.stringMatching(/data volumes are kept/) });
  });

  it('start fails when the app does not become ready again', async () => {
    const docker = fakeDocker();
    const res = await deployLocal(TEMPLATES.ollama, plan('ollama'), deps(docker));
    await stopLocal(findApp(res.id, stateFile), deps(docker));
    await expect(startLocal(TEMPLATES.ollama, findApp(res.id, stateFile), deps(docker, { probe: async () => ({ status: 0, text: '' }) }))).rejects.toMatchObject({ code: 'NOT_READY' });
  });

  it('down removes the container and credentials but keeps data; a new deploy reuses it', async () => {
    const docker = fakeDocker();
    const first = await deployLocal(TEMPLATES.openclaw, plan('openclaw'), deps(docker));
    const out = await downLocal(TEMPLATES.openclaw, findApp(first.id, stateFile), deps(docker));
    expect(out.dataDeleted).toBe(false);
    expect(docker.containers.size).toBe(0);
    expect(existsSync(first.credentialsFile)).toBe(false);
    expect(loadApps(stateFile)).toEqual([]);
    expect(docker.volumes.has(volumeName('openclaw', 'config'))).toBe(true);
    const second = await deployLocal(TEMPLATES.openclaw, plan('openclaw'), deps(docker));
    expect(docker.calls.filter((c) => c[0] === 'run')[1][1]).toContain(`${volumeName('openclaw', 'config')}:/home/node/.openclaw`);
    expect(second.id).not.toBe(first.id);
  });

  it('data is deleted only when deleteData is passed', async () => {
    const docker = fakeDocker();
    const res = await deployLocal(TEMPLATES.openclaw, plan('openclaw'), deps(docker));
    const out = await downLocal(TEMPLATES.openclaw, findApp(res.id, stateFile), { ...deps(docker), deleteData: true });
    expect(out.dataDeleted).toBe(true);
    expect(docker.volumes.size).toBe(0);
  });

  it('logs are redacted using the app credentials', async () => {
    const docker = fakeDocker();
    const res = await deployLocal(TEMPLATES.openclaw, plan('openclaw'), deps(docker));
    const token = readFileSync(res.credentialsFile, 'utf8').match(/=(\w+)/)[1];
    const d2 = fakeDocker({ logText: `gateway token ${token} ready\n` });
    const text = await logsLocal(findApp(res.id, stateFile), { docker: d2, dir });
    expect(text).not.toContain(token);
    expect(text).toContain('ready');
  });
});

describe('error type', () => {
  it('local failures are AppsError so the CLI prints them without a stack', async () => {
    const docker = fakeDocker({ runFails: 'boom' });
    const err = await deployLocal(TEMPLATES.ollama, plan('ollama'), deps(docker)).catch((e) => e);
    expect(err).toBeInstanceOf(AppsError);
  });
});

describe('shared execution layer: the same guarantees hold for every enabled local app', () => {
  const cases = [
    ['comfyui', {}, {}],
    ['openclaw', {}, {}],
    ['vllm', { model: 'Qwen/Qwen2.5-7B-Instruct' }, {}],
    ['ollama', {}, {}],
    ['openhands', {}, {}],
    ['open-webui', { modelEndpoint: 'https://api.example.com/v1' }, {}],
  ];
  it.each(cases)('%s: localhost bind, persistent volume, stop/start/down cycle, data kept', async (id, opts, env) => {
    const docker = fakeDocker();
    const t = TEMPLATES[id];
    const res = await deployLocal(t, plan(id, opts, env), deps(docker));
    const args = docker.calls[0][1];
    expect(args.filter((a, i) => args[i - 1] === '-p').every((p) => p.startsWith('127.0.0.1:'))).toBe(true);
    for (const p of t.persistence) expect(docker.volumes.has(volumeName(id, p.name))).toBe(true);
    await stopLocal(findApp(res.id, stateFile), deps(docker));
    await startLocal(t, findApp(res.id, stateFile), deps(docker));
    await downLocal(t, findApp(res.id, stateFile), deps(docker));
    for (const p of t.persistence) expect(docker.volumes.has(volumeName(id, p.name))).toBe(true);
    expect(docker.containers.size).toBe(0);
  });
});
