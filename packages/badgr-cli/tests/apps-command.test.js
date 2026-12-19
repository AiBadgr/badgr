import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { appsCommand, parseAppsArgs } from '../src/commands/apps.js';
import { loadApps, claimApp, ownerOf } from '../src/apps/state.js';
import { cloudFakes } from './helpers/apps-cloud-fakes.js';

const chalk = new Proxy({}, { get: () => (s) => s });
let dir; let stateFile; let lines; let errors;

function docker(over = {}) {
  const containers = new Map(); const volumes = new Set();
  return {
    containers, volumes,
    detect: async () => ({ available: true }), detectGpu: async () => ({ available: true, count: 1, maxVramGb: 24 }),
    volumeExists: async (v) => volumes.has(v), volumeInUse: async () => false,
    run: async (args) => { containers.set(args[args.indexOf('--name') + 1], 'running'); args.forEach((a, i) => { if (a === '-v') volumes.add(args[i + 1].split(':')[0]); }); return { ok: true }; },
    start: async () => true, stop: async (n) => { containers.set(n, 'exited'); return true; },
    remove: async (n) => { containers.delete(n); return true; }, state: async (n) => containers.get(n) ?? 'missing',
    logs: async () => ({ ok: true, text: 'log line\n' }), exec: async () => ({ ok: true, text: '' }), removeVolume: async (v) => { volumes.delete(v); return true; },
    ...over,
  };
}
const base = (over = {}) => ({
  docker: docker(), stateFile, dir, out: (l) => lines.push(l), isInteractive: false, env: {},
  probe: async () => ({ status: 200, text: '' }), sleep: async () => {}, now: () => 1,
  ensureReady: async (c) => c, ensureLoggedIn: async (c) => c,
  confirm: vi.fn().mockResolvedValue(true), ask: vi.fn(),
  ...over,
});
const run = (args, deps, config = {}) => appsCommand(config, args, chalk, deps);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'badgr-apps-cmd-')); stateFile = join(dir, 'apps.json'); lines = []; errors = [];
  process.exitCode = undefined;
  vi.spyOn(console, 'error').mockImplementation((...a) => errors.push(a.join(' ')));
  vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks(); process.exitCode = undefined; });

describe('argument parsing', () => {
  it('parses flags, repeatable flags and = syntax', () => {
    const { positional, opts } = parseAppsArgs(['vllm', '--target=cloud', '--model', 'a/b', '--mount', '/a:/b', '--mount', '/c:/d', '-y', '--delete-data']);
    expect(positional).toEqual(['vllm']);
    expect(opts).toMatchObject({ target: 'cloud', model: 'a/b', yes: true, deleteData: true, mounts: ['/a:/b', '/c:/d'] });
  });
  it('refuses arbitrary images, repos, version overrides and privileged mode', () => {
    for (const f of ['--image', '--repo', '--version', '--privileged']) expect(() => parseAppsArgs(['x', f, 'y'])).toThrow(/not supported/);
  });
  it('rejects unknown options and missing values instead of ignoring typos', () => {
    expect(() => parseAppsArgs(['x', '--max-cosst', '5'])).toThrow(/Unknown option/);
    expect(() => parseAppsArgs(['x', '--model'])).toThrow(/needs a value/);
  });
});

describe('discovery', () => {
  it('list --available shows runtime targets for all seven apps', async () => {
    await run(['list', '--available'], base());
    const out = lines.join('\n');
    for (const id of ['comfyui', 'openclaw', 'hermes', 'vllm', 'ollama', 'openhands', 'open-webui']) expect(out).toContain(id);
    expect(out).toMatch(/hermes\s+digest-pinned\s+local\s+-/);
    expect(out).not.toMatch(/disabled/);
  });
  it('info shows version, resources, setup fields and why a target is unavailable', async () => {
    await run(['info', 'open-webui'], base());
    const out = lines.join('\n');
    expect(out).toMatch(/v0\.6\.18/);
    expect(out).toMatch(/OPENAI_API_BASE_URL \(required\)/);
    expect(out).toMatch(/Cloud\s+not available/);
  });
  it('unknown app and unknown subcommand give actionable errors and a failing exit code', async () => {
    await run(['info', 'someone/repo'], base());
    expect(errors.join()).toMatch(/Unknown app/);
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    await run(['frobnicate'], base());
    expect(errors.join()).toMatch(/Unknown command/);
  });
});

describe('deploy and manage a local app end to end (mock Docker)', () => {
  it('deploy needs an explicit target', async () => {
    await run(['deploy', 'ollama'], base());
    expect(errors.join()).toMatch(/--target local/);
  });
  it('local deploy works with no Badgr account and prints distinct ids', async () => {
    await run(['deploy', 'ollama', '--target', 'local'], base(), {});
    const out = lines.join('\n');
    expect(out).toMatch(/App id:\s+app-[0-9a-f]{8}\s+\(local Docker container, not a Badgr deployment\)/);
    expect(out).toMatch(/http:\/\/127\.0\.0\.1:11434/);
    expect(out).toMatch(/Billing:\s+none/);
    expect(process.exitCode).toBeUndefined();
  });
  it('reports missing Docker without starting anything', async () => {
    await run(['deploy', 'ollama', '--target', 'local'], base({ docker: docker({ detect: async () => ({ available: false, error: 'the docker command was not found' }) }) }));
    expect(errors.join()).toMatch(/Docker is not available/);
    expect(loadApps(stateFile)).toEqual([]);
  });
  it('reports a missing GPU for a GPU app', async () => {
    await run(['deploy', 'comfyui', '--target', 'local'], base({ docker: docker({ detectGpu: async () => ({ available: false, count: 0, maxVramGb: 0 }) }) }));
    expect(errors.join()).toMatch(/needs an NVIDIA GPU/);
  });
  it('unsupported cloud app fails before login or any API call', async () => {
    const ensureReady = vi.fn();
    await run(['deploy', 'open-webui', '--target', 'cloud'], base({ ensureReady }));
    expect(errors.join()).toMatch(/not available on Badgr cloud/);
    expect(ensureReady).not.toHaveBeenCalled();
  });
  it('mounts need approval: refused non-interactively, accepted with --yes', async () => {
    await run(['deploy', 'openhands', '--target', 'local', '--mount', '/home/me/proj:/workspace'], base());
    expect(errors.join()).toMatch(/Folder access must be approved/);
    errors.length = 0; process.exitCode = undefined;
    await run(['deploy', 'openhands', '--target', 'local', '--mount', '/home/me/proj:/workspace', '--yes'], base());
    expect(process.exitCode).toBeUndefined();
  });

  it('list, status, logs, stop, start, down; data deletion needs a separate confirmation', async () => {
    const d = base();
    await run(['deploy', 'openclaw', '--target', 'local'], d);
    const id = loadApps(stateFile)[0].id;
    lines.length = 0;
    await run(['list'], d);
    expect(lines.join('\n')).toMatch(new RegExp(`${id}\\s+openclaw\\s+local\\s+running\\s+docker badgr-${id}`));
    lines.length = 0;
    await run(['status', id], d);
    expect(lines.join('\n')).toMatch(/local Docker container/);
    await run(['logs', id], d);
    expect(lines.join('\n')).toMatch(/log line/);
    await run(['stop', id], d);
    expect(loadApps(stateFile)[0].state).toBe('stopped');
    await run(['start', id], d);
    expect(loadApps(stateFile)[0].state).toBe('running');

    // --delete-data without the matching confirmation changes nothing
    await run(['down', id, '--delete-data'], d);
    expect(errors.join()).toMatch(/Data was not deleted/);
    expect(loadApps(stateFile)).toHaveLength(1);
    await run(['down', id, '--delete-data', '--confirm-delete-data', 'wrong-id'], d);
    expect(loadApps(stateFile)).toHaveLength(1);
    expect(d.docker.volumes.size).toBe(1);

    // plain down keeps data
    await run(['down', id], d);
    expect(loadApps(stateFile)).toEqual([]);
    expect(d.docker.volumes.size).toBe(1);

    // a later deploy plus the explicit confirmation deletes it
    await run(['deploy', 'openclaw', '--target', 'local'], d);
    const id2 = loadApps(stateFile)[0].id;
    await run(['down', id2, '--delete-data', '--confirm-delete-data', id2], d);
    expect(d.docker.volumes.size).toBe(0);
  });

  it('local commands never ask for a Badgr login', async () => {
    const ensureLoggedIn = vi.fn();
    const d = base({ ensureLoggedIn });
    await run(['deploy', 'ollama', '--target', 'local'], d);
    const id = loadApps(stateFile)[0].id;
    for (const sub of ['status', 'logs', 'stop', 'start', 'down']) await run([sub, id], d);
    expect(ensureLoggedIn).not.toHaveBeenCalled();
  });

  it('unknown id is explained', async () => {
    await run(['stop', 'app-00000000'], base());
    expect(errors.join()).toMatch(/No app with id/);
  });
});

describe('cloud management through the command', () => {
  const cfg = { apiKey: 'sk-owner-key-123456' };
  const seed = (extra = {}) => claimApp({ id: 'dep-abc123', app: 'vllm', target: 'cloud', state: 'running', owner: ownerOf(cfg.apiKey), deploymentId: 'dep-abc123', billing: 'Badgr cloud, metered', ...extra }, stateFile);

  it('ownership is enforced through the command', async () => {
    seed();
    const f = cloudFakes();
    await run(['down', 'dep-abc123'], base({ ...f }), { apiKey: 'sk-other-account-1' });
    expect(errors.join()).toMatch(/belongs to a different Badgr account/);
    expect(f.down).not.toHaveBeenCalled();
    expect(loadApps(stateFile)).toHaveLength(1);
  });
  it('cloud down runs the existing down command; --delete-data is refused because cloud keeps no data', async () => {
    seed();
    const f = cloudFakes();
    await run(['down', 'dep-abc123', '--delete-data'], base({ ...f }), cfg);
    expect(errors.join()).toMatch(/nothing to delete/);
    expect(f.down).not.toHaveBeenCalled();
    await run(['down', 'dep-abc123'], base({ ...f }), cfg);
    expect(f.down).toHaveBeenCalledWith(cfg, ['dep-abc123'], expect.anything());
    expect(loadApps(stateFile)).toEqual([]);
  });
  it('list labels cloud apps as Badgr deployments and refreshes live state', async () => {
    seed();
    const api = { listDeployments: vi.fn().mockResolvedValue({ deployments: [{ deployment_id: 'dep-abc123', status: 'stopped' }] }) };
    await run(['list'], base({ api }), cfg);
    expect(lines.join('\n')).toMatch(/dep-abc123\s+vllm\s+cloud\s+stopped\s+Badgr deployment dep-abc123/);
  });
  it('a cloud deploy runs the full flow through the existing serve command', async () => {
    const f = cloudFakes({ url: 'https://dep-new001.example.com/v1', depId: 'dep-new001' });
    await run(['deploy', 'vllm', '--target', 'cloud', '--model', 'Qwen/Qwen2.5-7B-Instruct', '--max-cost', '5', '--yes'], base({ ...f }), cfg);
    const out = lines.join('\n');
    expect(out).toMatch(/dep-new001\s+\(Badgr deployment id\)/);
    expect(out).toMatch(/https:\/\/dep-new001\.example\.com\/v1/);
    expect(out).toMatch(/Stop:\s+badgr apps stop dep-new001/);
    expect(f.serve).toHaveBeenCalledOnce();
    expect(f.serve.mock.calls[0][1]).not.toContain('--yes');
  });
});

describe('copy rules', () => {
  it('command output contains no em dashes or provider names', async () => {
    await run(['list', '--available'], base()); await run(['info', 'vllm'], base()); await run(['info', 'hermes'], base());
    expect(lines.join('\n')).not.toMatch(/—|runpod|vast\.ai|tensordock|salad/i);
  });
});
