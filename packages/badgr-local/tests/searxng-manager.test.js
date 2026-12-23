/**
 * The managed SearXNG: install once, check on every launch, reinstall when missing, run on loopback only. git, Python, the child
 * process and the health endpoint are FAKES here (they are the external boundary); the file layout, verification, state machine and
 * generated settings are the real code under test. A real install is run once by hand and recorded in the PR record.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { ManagedSearxng, PINNED_SEARXNG, parsePythonVersion, managedSearxngEnabled } from '../src/searxngManager.js';

let dir; let calls; let behaviour; let spawned; let healthy;
const COMMIT = PINNED_SEARXNG.commit;

/** Pretends to be git, python and pip: records each call and creates the files a real install would leave. */
const fakeRun = async (file, args, { cwd } = {}) => {
  calls.push([file, ...args]);
  const b = behaviour;
  if (file === 'git' && args[0] === '--version') return b.git === false ? { ok: false, out: '', err: 'nope' } : { ok: true, out: 'git version 2.40.0', err: '' };
  if (/^py(thon3?)?$/.test(file) && args.at(-1) === '--version') { const v = b.python?.[file]; return v ? { ok: true, out: `Python ${v}`, err: '' } : { ok: false, out: '', err: '' }; }
  if (file === 'git' && args[0] === 'fetch') return b.fetchFails ? { ok: false, out: '', err: 'network' } : { ok: true, out: '', err: '' };
  if (file === 'git' && args[0] === 'checkout') { fs.mkdirSync(path.join(cwd, 'searx'), { recursive: true }); fs.writeFileSync(path.join(cwd, 'searx', 'webapp.py'), ''); fs.writeFileSync(path.join(cwd, 'requirements.txt'), ''); fs.writeFileSync(path.join(cwd, 'requirements-server.txt'), ''); return { ok: true, out: '', err: '' }; }
  if (file === 'git' && args[0] === 'rev-parse') return { ok: true, out: `${b.head ?? COMMIT}\n`, err: '' };
  if (args.includes('venv')) { if (b.venvFails) return { ok: false, out: '', err: '' }; const bin = path.join(args.at(-1), 'bin'); fs.mkdirSync(bin, { recursive: true }); fs.writeFileSync(path.join(bin, 'python'), ''); return { ok: true, out: '', err: '' }; }
  if (args.includes('pip')) { if (b.pipFails) return { ok: false, out: '', err: '' }; fs.writeFileSync(path.join(path.dirname(file), 'granian'), ''); return { ok: true, out: '', err: '' }; }
  return { ok: true, out: '', err: '' };
};

const fakeSpawn = (file, args, opts) => {
  const child = new EventEmitter();
  child.killed = false;
  child.kill = () => { child.killed = true; setImmediate(() => child.emit('exit', 0)); return true; };
  spawned.push({ file, args, opts, child });
  return child;
};

const make = (extra = {}) => new ManagedSearxng({
  dir, platform: 'linux', run: fakeRun, spawnImpl: fakeSpawn, pickPort: async () => 45678, sleep: async () => {},
  fetchImpl: async (url) => ({ ok: healthy && String(url).endsWith('/healthz') }), readyTimeoutMs: 200, ...extra,
});
const installs = () => calls.filter((c) => c[0] === 'git' && c[1] === 'fetch').length;

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-local-sx-')); calls = []; spawned = []; healthy = true; behaviour = { python: { python3: '3.12.1' } }; });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('first launch installs the pinned SearXNG, then runs it on this computer only', () => {
  it('fetches exactly the pinned commit, verifies it, builds a venv, installs requirements and starts it', async () => {
    const m = make();
    const v = await m.ensure();
    expect(v).toMatchObject({ phase: 'ready', url: 'http://127.0.0.1:45678' });
    const fetch = calls.find((c) => c[1] === 'fetch');
    expect(fetch).toEqual(['git', 'fetch', '-q', '--depth', '1', PINNED_SEARXNG.repo, COMMIT]);
    expect(calls.some((c) => c[1] === 'checkout' && c.includes('FETCH_HEAD'))).toBe(true);
    const pip = calls.find((c) => c.includes('pip'));
    expect(pip.join(' ')).toMatch(/-r .*requirements\.txt -r .*requirements-server\.txt/);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'searxng', 'installed.json'), 'utf8')).commit).toBe(COMMIT);
    expect(spawned).toHaveLength(1);
    expect(spawned[0].args).toEqual(['--interface', 'wsgi', '--host', '127.0.0.1', '--port', '45678', 'searx.webapp:app']);
    expect(spawned[0].opts.env.SEARXNG_SETTINGS_PATH).toBe(path.join(dir, 'searxng', 'settings.yml'));
  });

  it('writes settings that bind loopback only, turn JSON on for Badgr search, and keep a private secret', async () => {
    const m = make();
    await m.ensure();
    const y = fs.readFileSync(path.join(dir, 'searxng', 'settings.yml'), 'utf8');
    expect(y).toMatch(/bind_address: "127\.0\.0\.1"/);
    expect(y).toMatch(/port: 45678/);
    expect(y).toMatch(/- json/);
    expect(y).toMatch(/public_instance: false/);
    const secret = fs.readFileSync(path.join(dir, 'searxng', 'secret'), 'utf8');
    expect(secret).toMatch(/^[a-f0-9]{64}$/);
    expect(y).toContain(secret);
    if (process.platform !== 'win32') expect(fs.statSync(path.join(dir, 'searxng', 'secret')).mode & 0o077).toBe(0); // Windows has no mode bits
    expect(y).not.toMatch(/ultrasecretkey/);
  });

  it('reports its state as it goes: installing, then starting, then ready', async () => {
    const seen = [];
    const m = make({ onChange: (v) => seen.push(v.phase) });
    await m.ensure();
    expect(seen).toEqual(['installing', 'starting', 'ready']);
  });
});

describe('every later launch checks that it is there', () => {
  it('reuses a good install without downloading anything again', async () => {
    await make().ensure();
    calls = []; spawned = [];
    const again = make();
    expect(again.installed()).toBe(true);
    expect((await again.ensure()).phase).toBe('ready');
    expect(installs()).toBe(0);
    expect(spawned).toHaveLength(1);
  });

  it('installs again when the folder was deleted or is incomplete', async () => {
    await make().ensure();
    fs.rmSync(path.join(dir, 'searxng', 'venv'), { recursive: true, force: true });
    calls = [];
    const m = make();
    expect(m.installed()).toBe(false);
    expect((await m.ensure()).phase).toBe('ready');
    expect(installs()).toBe(1);
  });

  it('installs the new pinned version when the pin moved', async () => {
    await make().ensure();
    calls = [];
    const newer = make({ pinned: { ...PINNED_SEARXNG, commit: 'a'.repeat(40) } });
    behaviour.head = 'a'.repeat(40);
    expect((await newer.ensure()).phase).toBe('ready');
    expect(installs()).toBe(1);
  });

  it('a second ensure while one is running joins it instead of installing twice', async () => {
    const m = make();
    const [a, b] = await Promise.all([m.ensure(), m.ensure()]);
    expect(a.phase).toBe('ready'); expect(b.phase).toBe('ready');
    expect(installs()).toBe(1);
    expect(spawned).toHaveLength(1);
  });

  it('a server that is running and healthy is left alone', async () => {
    const m = make();
    await m.ensure();
    await m.ensure();
    expect(spawned).toHaveLength(1);
  });
});

describe('failures are plain, never thrown, and never leave something unverified', () => {
  it('a download that is not the pinned commit is discarded and nothing is started', async () => {
    behaviour.head = 'b'.repeat(40);
    const m = make();
    const v = await m.ensure();
    expect(v).toMatchObject({ phase: 'failed', code: 'verify_failed' });
    expect(fs.existsSync(path.join(dir, 'searxng'))).toBe(false);
    expect(spawned).toHaveLength(0);
  });

  it('no git: says so, installs nothing, and a later launch tries again', async () => {
    behaviour.git = false;
    const m = make();
    expect(await m.ensure()).toMatchObject({ phase: 'unavailable', code: 'needs_git' });
    expect(spawned).toHaveLength(0);
    behaviour.git = true;
    expect((await make().ensure()).phase).toBe('ready');
  });

  it('Python older than 3.10 or missing: says so', async () => {
    behaviour.python = { python3: '3.8.10', python: '2.7.18' };
    const v = await make().ensure();
    expect(v).toMatchObject({ phase: 'unavailable', code: 'needs_python' });
    expect(v.message).toMatch(/Python 3\.10/);
  });

  it('falls back to "python" when python3 is not there', async () => {
    behaviour.python = { python: '3.11.4' };
    expect((await make().ensure()).phase).toBe('ready');
  });

  for (const [what, flag, code] of [['the download', 'fetchFails', 'download_failed'], ['the Python environment', 'venvFails', 'venv_failed'], ['the dependencies', 'pipFails', 'dependencies_failed']]) {
    it(`${what} failing leaves nothing half-installed`, async () => {
      behaviour[flag] = true;
      const v = await make().ensure();
      expect(v).toMatchObject({ phase: 'failed', code });
      expect(fs.existsSync(path.join(dir, 'searxng'))).toBe(false);
      expect(make().installed()).toBe(false);
    });
  }

  it('a server that never answers is stopped and reported', async () => {
    healthy = false;
    const m = make();
    const v = await m.ensure();
    expect(v).toMatchObject({ phase: 'failed', code: 'not_ready', url: null });
    expect(spawned[0].child.killed).toBe(true);
  });

  it('a server that exits while starting is reported at once', async () => {
    healthy = false;
    const m = make({ spawnImpl: (f, a, o) => { const c = fakeSpawn(f, a, o); setImmediate(() => c.emit('exit', 1)); return c; } });
    expect((await m.ensure()).phase).toBe('failed');
  });

  it('a server that dies later is reported, with no address to search', async () => {
    const m = make();
    await m.ensure();
    spawned[0].child.emit('exit', 1);
    expect(m.view()).toMatchObject({ phase: 'failed', code: 'stopped', url: null });
  });
});

describe('shutdown and helpers', () => {
  it('stop ends only the server it started, and an install still running never starts one afterwards', async () => {
    const m = make();
    await m.ensure();
    await m.stop();
    expect(spawned[0].child.killed).toBe(true);
    expect(m.url).toBeNull();
    const late = make();
    const p = late.ensure();
    await late.stop();
    await p;
    expect(spawned.filter((s) => s.child !== spawned[0].child)).toHaveLength(0);
  });

  it('parses Python versions, and can be turned off with BADGR_LOCAL_SEARXNG=off', () => {
    expect(parsePythonVersion('Python 3.12.1')).toEqual([3, 12, 1]);
    expect(parsePythonVersion('nope')).toBeNull();
    expect(managedSearxngEnabled({})).toBe(true);
    expect(managedSearxngEnabled({ BADGR_LOCAL_SEARXNG: 'off' })).toBe(false);
  });
});
