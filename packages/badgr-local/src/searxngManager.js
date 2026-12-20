/**
 * Badgr Local's own SearXNG: installed under the config folder on first launch, checked on every launch, reinstalled when it is
 * missing or broken, and run on a loopback port that only this computer can reach. The user installs nothing and sets nothing.
 *
 * What is installed is PINNED to one SearXNG commit. git itself verifies that commit's content hash, and the install is refused if
 * the checked-out commit is not the pinned one. SearXNG's Python dependencies come from the version-pinned requirements files in
 * that commit. A computer without git or Python 3.10+ gets a plain "needs X" status and search uses the next tier; nothing unverified
 * is ever fetched or run, and every failure is returned as a value so the rest of Badgr Local never waits on this.
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';

export const PINNED_SEARXNG = Object.freeze({ repo: 'https://github.com/searxng/searxng.git', commit: 'd370bd309721f54f4548c93c13fc2161153c4634' });

/** The private search engine is on unless the user sets BADGR_LOCAL_SEARXNG=off (then search uses built-in search and the Jarvoss backup). */
export const managedSearxngEnabled = (env = process.env) => String(env.BADGR_LOCAL_SEARXNG ?? '').toLowerCase() !== 'off';

const MIN_PYTHON = [3, 10];
const INSTALL_TIMEOUT_MS = 15 * 60 * 1000;
const READY_TIMEOUT_MS = 90 * 1000;

const sh = (file, args, { cwd, timeoutMs = 60000, env } = {}) => new Promise((resolve) => {
  execFile(file, args, { cwd, env: env ?? process.env, timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => resolve({ ok: !error, code: error?.code ?? 0, out: String(stdout ?? ''), err: String(stderr ?? '') }));
});

export const parsePythonVersion = (text) => { const m = /Python (\d+)\.(\d+)\.(\d+)/.exec(String(text)); return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null; };
const atLeast = (v, min) => v && (v[0] > min[0] || (v[0] === min[0] && v[1] >= min[1]));

/** A free loopback port, asked of the operating system. */
export const freeLoopbackPort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

const binDir = (venv, platform) => path.join(venv, platform === 'win32' ? 'Scripts' : 'bin');
const exe = (name, platform) => (platform === 'win32' ? `${name}.exe` : name);

export class ManagedSearxng {
  /**
   * @param dir the Badgr Local config folder. Everything lives in <dir>/searxng.
   * Every collaborator is injectable so tests never touch the network, git, Python or a real port.
   */
  constructor({ dir, pinned = PINNED_SEARXNG, platform = process.platform, run = sh, spawnImpl = spawn, fetchImpl = globalThis.fetch, pickPort = freeLoopbackPort, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), readyTimeoutMs = READY_TIMEOUT_MS, installTimeoutMs = INSTALL_TIMEOUT_MS, onChange = () => {} }) {
    Object.assign(this, { dir: path.join(dir, 'searxng'), pinned, platform, run, spawnImpl, fetchImpl, pickPort, sleep, readyTimeoutMs, installTimeoutMs, onChange });
    this.child = null;
    this.port = null;
    this.running = null;
    this.stopping = false;
    this.closed = false;
    this.state = { phase: 'idle', code: null, message: '' };
  }

  get src() { return path.join(this.dir, 'src'); }

  get venv() { return path.join(this.dir, 'venv'); }

  get marker() { return path.join(this.dir, 'installed.json'); }

  /** The address search should use, or null until the server answered a health check. */
  get url() { return this.state.phase === 'ready' && this.port ? `http://127.0.0.1:${this.port}` : null; }

  /** True while this tier may still become usable (it is being installed or started), so search can say "still setting up". */
  get preparing() { return this.state.phase === 'installing' || this.state.phase === 'starting'; }

  view() { return { phase: this.state.phase, code: this.state.code, message: this.state.message, url: this.url, commit: this.pinned.commit.slice(0, 12) }; }

  #set(phase, message = '', code = null) { this.state = { phase, code, message }; this.onChange(this.view()); }

  /** True when the pinned SearXNG and its Python environment are both on disk. */
  installed() {
    try {
      const m = JSON.parse(fs.readFileSync(this.marker, 'utf8'));
      return m.commit === this.pinned.commit
        && fs.existsSync(path.join(this.src, 'searx', 'webapp.py'))
        && fs.existsSync(path.join(binDir(this.venv, this.platform), exe('granian', this.platform)));
    } catch { return false; }
  }

  /**
   * Makes sure SearXNG is installed and answering. Safe to call on every launch and from several places at once: a second call
   * joins the one in flight. Resolves to the view; it never throws.
   */
  ensure() {
    return (this.running ??= (async () => {
      try {
        if (this.child && this.url && await this.#healthy()) return this.view();
        await this.#stopChild();
        if (!this.installed()) { const r = await this.#install(); if (!r.ok) { this.#set(r.code === 'needs_python' || r.code === 'needs_git' ? 'unavailable' : 'failed', r.message, r.code); return this.view(); } }
        if (this.closed) return this.view();
        const s = await this.#start();
        if (!s.ok) this.#set('failed', s.message, s.code);
        return this.view();
      } catch (e) {
        this.#set('failed', `Search engine setup stopped: ${String(e?.message ?? e).slice(0, 160)}.`, 'setup_error');
        return this.view();
      } finally { this.running = null; }
    })());
  }

  async #python() {
    const candidates = this.platform === 'win32' ? [['py', ['-3']], ['python', []], ['python3', []]] : [['python3', []], ['python', []]];
    for (const [cmd, pre] of candidates) {
      const r = await this.run(cmd, [...pre, '--version'], { timeoutMs: 10000 });
      const v = r.ok ? parsePythonVersion(`${r.out}${r.err}`) : null;
      if (atLeast(v, MIN_PYTHON)) return { cmd, pre };
    }
    return null;
  }

  async #install() {
    this.#set('installing', 'Setting up your private search engine (first launch only, a few minutes).');
    const git = await this.run('git', ['--version'], { timeoutMs: 10000 });
    if (!git.ok) return { ok: false, code: 'needs_git', message: 'Your private search engine needs git. Install git, then start Badgr Local again and it finishes setting up by itself.' };
    const py = await this.#python();
    if (!py) return { ok: false, code: 'needs_python', message: `Your private search engine needs Python ${MIN_PYTHON.join('.')} or newer. Install Python, then start Badgr Local again and it finishes setting up by itself.` };
    fs.rmSync(this.dir, { recursive: true, force: true });       // a half-finished or older install is replaced whole
    fs.mkdirSync(this.src, { recursive: true });
    const fail = (code, message) => { fs.rmSync(this.dir, { recursive: true, force: true }); return { ok: false, code, message }; };
    const T = this.installTimeoutMs;
    for (const args of [['init', '-q'], ['fetch', '-q', '--depth', '1', this.pinned.repo, this.pinned.commit], ['checkout', '-q', '--detach', 'FETCH_HEAD']]) {
      const r = await this.run('git', args, { cwd: this.src, timeoutMs: T });
      if (!r.ok) return fail('download_failed', 'The search engine could not be downloaded. Check the internet connection; Badgr Local tries again next launch.');
    }
    const head = await this.run('git', ['rev-parse', 'HEAD'], { cwd: this.src, timeoutMs: 10000 });
    if (!head.ok || head.out.trim() !== this.pinned.commit) return fail('verify_failed', 'The downloaded search engine did not match the version Badgr Local pins, so it was discarded and nothing was installed.');
    const venv = await this.run(py.cmd, [...py.pre, '-m', 'venv', this.venv], { timeoutMs: T });
    if (!venv.ok) return fail('venv_failed', 'Python could not create an environment for the search engine (on some systems this needs the python3-venv package).');
    const py2 = path.join(binDir(this.venv, this.platform), exe('python', this.platform));
    const pip = await this.run(py2, ['-m', 'pip', 'install', '-q', '--disable-pip-version-check', '-r', path.join(this.src, 'requirements.txt'), '-r', path.join(this.src, 'requirements-server.txt')], { timeoutMs: T });
    if (!pip.ok) return fail('dependencies_failed', 'The search engine\'s Python packages could not be installed. Check the internet connection; Badgr Local tries again next launch.');
    fs.writeFileSync(this.marker, JSON.stringify({ commit: this.pinned.commit, installedAt: new Date().toISOString() }));
    return { ok: true };
  }

  /** The settings SearXNG runs with: this computer only, JSON on (Badgr's search tool reads it), no rate limiter to trip on itself. */
  settingsYml(port) {
    const file = path.join(this.dir, 'secret');
    let secret = '';
    try { secret = fs.readFileSync(file, 'utf8').trim(); } catch { /* first start */ }
    if (!/^[a-f0-9]{64}$/.test(secret)) { secret = crypto.randomBytes(32).toString('hex'); fs.writeFileSync(file, secret, { mode: 0o600 }); }
    return `use_default_settings: true\nserver:\n  bind_address: "127.0.0.1"\n  port: ${port}\n  secret_key: "${secret}"\n  limiter: false\n  public_instance: false\nsearch:\n  formats:\n    - html\n    - json\n`;
  }

  async #start() {
    this.#set('starting', 'Starting your private search engine.');
    this.port = await this.pickPort();
    const settingsPath = path.join(this.dir, 'settings.yml');
    fs.writeFileSync(settingsPath, this.settingsYml(this.port), { mode: 0o600 });
    const log = fs.openSync(path.join(this.dir, 'searxng.log'), 'w');
    let child;
    try {
      child = this.spawnImpl(path.join(binDir(this.venv, this.platform), exe('granian', this.platform)), ['--interface', 'wsgi', '--host', '127.0.0.1', '--port', String(this.port), 'searx.webapp:app'], {
        cwd: this.src, stdio: ['ignore', log, log], windowsHide: true, env: { ...process.env, SEARXNG_SETTINGS_PATH: settingsPath, SEARXNG_DISABLE_ETC_SETTINGS: '1' },
      });
    } catch (e) { return { ok: false, code: 'start_failed', message: `The search engine could not be started (${e?.code ?? 'error'}).` }; } finally { fs.closeSync(log); }
    this.child = child;
    let exited = false;
    child.once('exit', () => { exited = true; if (this.child === child) { this.child = null; if (!this.stopping && this.state.phase === 'ready') this.#set('failed', 'The search engine stopped. Badgr Local starts it again next launch.', 'stopped'); } });
    child.once('error', () => { exited = true; });
    const until = Date.now() + this.readyTimeoutMs;
    while (Date.now() < until && !exited) {
      if (await this.#healthy()) { this.#set('ready', 'Your private search engine is running on this computer.'); return { ok: true }; }
      await this.sleep(500);
    }
    await this.#stopChild();
    return { ok: false, code: 'not_ready', message: 'The search engine started but did not answer. Badgr Local tries again next launch.' };
  }

  async #healthy() {
    try { const r = await this.fetchImpl(`http://127.0.0.1:${this.port}/healthz`, { signal: AbortSignal.timeout(2000) }); return r.ok; } catch { return false; }
  }

  async #stopChild() {
    const child = this.child;
    this.child = null;
    if (!child) return;
    this.stopping = true;
    try {
      await new Promise((resolve) => {
        const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } resolve(); }, 5000);
        child.once('exit', () => { clearTimeout(t); resolve(); });
        try { child.kill('SIGTERM'); } catch { clearTimeout(t); resolve(); }
      });
    } finally { this.stopping = false; }
  }

  /** Stops only the SearXNG this manager started. */
  async stop() {
    this.closed = true;       // an install still in flight must not start a server afterwards
    await this.#stopChild();
    if (this.state.phase === 'ready' || this.state.phase === 'starting') this.#set('idle', '');
  }
}
