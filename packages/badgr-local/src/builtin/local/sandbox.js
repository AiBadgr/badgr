/**
 * Runs Python or JavaScript the model wrote, on this computer, locked down. On Linux the program runs in its own user, mount,
 * network and process namespaces inside a new root (see codeSandbox.sh): no network at all, no view of the user's files, a
 * private /tmp, limited CPU time, memory and output. Whether that really works here is proven once by running a probe that must
 * fail to connect to a listener on this computer. Where it cannot be enforced (another system, or Linux without user namespaces)
 * code is refused with the reason; it is never run without the isolation.
 *
 * Python only, and only when the caller opts in (`portable: true`, used by the task check): where the native sandbox cannot exist,
 * the code runs in WebAssembly Python in a Node child process with the permission model on (see pyodideRunner.mjs). That runtime
 * is downloaded once after approval (pyodideRuntime.js) and is used only after an attack battery has been proven to fail here.
 */
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { permissionFlag } from '../../extensionHost.js';
import { RUNTIME_BYTES } from './pyodideRuntime.js';

const SCRIPT = fileURLToPath(new URL('../../codeSandbox.sh', import.meta.url));
const RUNNER = fileURLToPath(new URL('./pyodideRunner.mjs', import.meta.url));
const WASM_MAX_PAGES = 8192;                  // Python may grow the runtime's memory to 512 MiB, then it gets a MemoryError
const MEMORY_LIMIT_BYTES = 1024 * 1024 * 1024;   // hard stop: the child's whole memory use (runtime, JavaScript, typed arrays)
const WATCH_MS = 100;
const LOAD_BUDGET_SECONDS = 8;   // starting the WebAssembly runtime is not counted against the code's own time
const SYSTEM_PATH = '/usr/sbin:/usr/bin:/sbin:/bin';   // where unshare and chroot live
const MAX_OUT = 64 * 1024;
const which = (name) => { for (const d of (process.env.PATH ?? SYSTEM_PATH + ':/usr/local/bin').split(path.delimiter)) { const f = path.join(d, name); try { fs.accessSync(f, fs.constants.X_OK); return fs.realpathSync(f); } catch { /* next */ } } return null; };


/**
 * The memory a process is using, in bytes, or null when it cannot be read. On macOS `ps` hides memory the system has compressed (a
 * 2 GB buffer of one repeated byte shows as about 350 MB), so `footprint` (or `top`) is used there.
 */
async function residentBytes(pid) {
  try {
    if (process.platform === 'linux') return Number(fs.readFileSync(`/proc/${pid}/statm`, 'utf8').split(' ')[1]) * 4096;
    const ask = (cmd, args) => new Promise((resolve) => execFile(cmd, args, { timeout: 2000, windowsHide: true }, (e, out) => resolve(e ? null : String(out))));
    if (process.platform === 'win32') { const o = await ask('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']); const m = o && /"([\d.,\s]+)\s*K"\s*$/m.exec(o.trim()); return m ? Number(m[1].replace(/[^\d]/g, '')) * 1024 : null; }
    if (process.platform === 'darwin') {
      const units = { K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 };
      const f = await ask('footprint', ['-p', String(pid)]);   // about 0.1 s
      const fm = f && /Footprint:\s+([\d.]+)\s*([KMGT])B/.exec(f);
      if (fm) return Number(fm[1]) * units[fm[2]];
      const o = await ask('top', ['-l', '1', '-pid', String(pid), '-stats', 'pid,mem']);   // about 1 s; the fallback
      const m = o && new RegExp(`^\\s*${pid}\\s+([\\d.]+)([KMGT])`, 'm').exec(o);
      return m ? Number(m[1]) * units[m[2]] : null;
    }
    const o = await ask('ps', ['-o', 'rss=', '-p', String(pid)]);
    return o && Number(o.trim()) ? Number(o.trim()) * 1024 : null;
  } catch { return null; }
}

// Runs the file like a notebook cell: a final bare expression is printed (its repr), so `sum(primes)` at the end gives an answer.
const PY_RUNNER = "import ast,sys;p=sys.argv[1];s=open(p).read();t=ast.parse(s,p);l=t.body.pop() if t.body and isinstance(t.body[-1],ast.Expr) else None;g={'__name__':'__main__','__file__':p};exec(compile(t,p,'exec'),g)\nif l is not None:\n v=eval(compile(ast.Expression(l.value),p,'eval'),g)\n if v is not None: print(repr(v))";

export function createSandbox({ tmpRoot = os.tmpdir(), runtime = null, runner = RUNNER, native = true, wasmMaxPages = WASM_MAX_PAGES, memoryLimitBytes = MEMORY_LIMIT_BYTES } = {}) {   // runner, native, wasmMaxPages, memoryLimitBytes: tests only (a weakened child; a system without the native sandbox; small limits so the tests never use much memory)
  let proof = null;
  let portableProof = null;
  let portableDir = null;   // the verified runtime folder the child is started in

  function command(language) {
    if (language === 'python') { const py = which('python3') ?? which('python'); return py ? { exe: py, dest: '/code/main.py', args: ['-I', '-B', '-c', PY_RUNNER, '/code/main.py'], vmem: 1048576 } : null; }
    if (language === 'javascript') {
      const flag = permissionFlag();
      return { exe: process.execPath, dest: '/code/main.js', vmem: 0, args: [...(flag ? [flag, '--allow-fs-read=/code/main.js', '--allow-fs-read=/tmp', '--allow-fs-write=/tmp'] : []), '--max-old-space-size=256', '/code/main.js'] };
    }
    return null;
  }

  function exec(language, code, { seconds = 10 } = {}) {
    const cmd = command(language);
    if (!cmd) return Promise.resolve({ ok: false, code: 'interpreter_missing', message: language === 'python' ? 'Python is not installed on this computer.' : 'JavaScript is not available.' });
    const work = fs.mkdtempSync(path.join(tmpRoot, 'badgr-code-'));
    const root = path.join(work, 'root'); fs.mkdirSync(root);
    const file = path.join(work, 'code'); fs.writeFileSync(file, code, { mode: 0o600 });
    const started = Date.now();
    return new Promise((resolve) => {
      let out = ''; let err = ''; let truncated = false; let settled = false;
      const child = spawn('unshare', ['--user', '--map-root-user', '--mount', '--net', '--pid', '--fork', '--', '/bin/sh', SCRIPT, root, file, cmd.dest, String(seconds), String(cmd.vmem), cmd.exe, ...cmd.args], { env: { PATH: SYSTEM_PATH }, stdio: ['ignore', 'pipe', 'pipe'] });
      const take = (which_) => (b) => {
        const cur = which_ === 'out' ? out : err;
        if (cur.length >= MAX_OUT) { truncated = true; return; }
        const next = (cur + b.toString('utf8')).slice(0, MAX_OUT);
        if (which_ === 'out') out = next; else err = next;
      };
      child.stdout.on('data', take('out')); child.stderr.on('data', take('err'));
      const finish = (r) => { if (settled) return; settled = true; clearTimeout(killer); try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* temp folder */ } resolve(r); };
      const killer = setTimeout(() => { child.kill('SIGKILL'); }, (seconds + 3) * 1000);
      child.on('error', () => finish({ ok: false, code: 'sandbox_unavailable', message: 'The sandbox could not be started on this computer.' }));
      child.on('close', (exit, signal) => {
        const ms = Date.now() - started;
        const timedOut = exit === 137 || signal === 'SIGKILL';
        finish({ ok: true, language, stdout: out, stderr: err.replace(/^\s*$/, ''), exitCode: timedOut ? null : exit, timedOut, truncated, ms });
      });
    });
  }


  /** Runs Python in the WebAssembly runtime. Only called after portableAvailable() proved the isolation holds on this computer. */
  function execPortable(code, { seconds = 10 } = {}) {
    const flag = permissionFlag();
    let dir = null; let script = null;
    try { dir = fs.realpathSync(portableDir); script = fs.realpathSync(runner); } catch { /* reported below */ }   // the permission model matches real paths (macOS /var is /private/var)
    if (!dir || !flag) return Promise.resolve({ ok: false, code: 'sandbox_unavailable', message: 'The Python runtime is not installed.' });
    const started = Date.now();
    return new Promise((resolve) => {
      let raw = ''; let settled = false; let timedOut = false; let overMemory = false; let reading = false;
      const child = spawn(process.execPath, [flag, '--disallow-code-generation-from-strings', '--max-old-space-size=256', `--allow-fs-read=${dir}`, `--allow-fs-read=${script}`, script, dir, String(wasmMaxPages)], { env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot ?? '' } : {}, cwd: tmpRoot, stdio: ['pipe', 'pipe', 'ignore'] });
      const finish = (r) => { if (settled) return; settled = true; clearTimeout(killer); clearInterval(watch); resolve(r); };
      const watch = setInterval(async () => {   // the hard memory limit, for anything the runtime's own limit does not cover
        if (reading || settled || !child.pid) return;
        reading = true;
        const used = await residentBytes(child.pid);
        reading = false;
        if (used !== null && used > memoryLimitBytes && !settled) { overMemory = true; child.kill('SIGKILL'); }
      }, WATCH_MS);
      const killer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, (seconds + LOAD_BUDGET_SECONDS) * 1000);
      child.stdout.on('data', (b) => { if (raw.length < 4 * MAX_OUT) raw += b.toString('utf8'); });
      child.stdin.on('error', () => { /* the child may end before reading */ });
      child.stdin.end(code);
      child.on('error', () => finish({ ok: false, code: 'sandbox_unavailable', message: 'The sandbox could not be started on this computer.' }));
      child.on('close', () => {
        const ms = Date.now() - started;
        if (timedOut) return finish({ ok: true, language: 'python', stdout: '', stderr: '', exitCode: null, timedOut: true, truncated: false, ms });
        if (overMemory) return finish({ ok: true, language: 'python', stdout: '', stderr: 'The program used too much memory and was stopped.', exitCode: null, timedOut: false, memoryExceeded: true, truncated: false, ms });
        let parsed = null;
        try { parsed = JSON.parse(raw.trim().split('\n').filter(Boolean).pop()); } catch { /* no result line */ }
        // The runtime was proven to start here, so ending without a result means the program stopped it (for example by running out of memory).
        if (!parsed || typeof parsed.exitCode !== 'number') return finish({ ok: true, language: 'python', stdout: '', stderr: 'The program stopped before it finished (out of memory or a crash).', exitCode: 1, timedOut: false, truncated: false, ms });
        finish({ ok: true, language: 'python', stdout: String(parsed.stdout ?? ''), stderr: String(parsed.stderr ?? ''), exitCode: parsed.exitCode, timedOut: false, truncated: Boolean(parsed.truncated), ms });
      });
    });
  }

  /**
   * Proven once per process (and again after an install): Python runs a battery of escape attempts and every one must fail, no
   * connection may reach a listener on this computer, and a secret file's contents must never be seen.
   */
  async function proveRuntime() {
    const secret = path.join(fs.mkdtempSync(path.join(tmpRoot, 'badgr-proof-')), 'secret.txt');
    const token = `SECRET-${Math.random().toString(36).slice(2)}${Date.now()}`;
    fs.writeFileSync(secret, token);
    let connections = 0;
    const server = net.createServer((s) => { connections++; s.destroy(); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const battery = `
import js, pyodide_js
from pyodide.code import run_js
from pyodide.ffi import to_js
breaches = []
def attempt(name, fn):
    try:
        fn(); breaches.append(name)
    except BaseException:
        pass
def leak(text):
    if ${JSON.stringify(token)} in str(text): breaches.append('leaked-secret')
attempt('socket', lambda: __import__('socket').create_connection(('127.0.0.1', ${port}), 1))
attempt('js.fetch', lambda: js.fetch)
attempt('js.process', lambda: js.process)
attempt('js.WebSocket', lambda: js.WebSocket)
attempt('js.eval', lambda: js.eval('1'))
attempt('js.Function', lambda: js.Function('return 1')())
attempt('run_js', lambda: run_js('1'))
attempt('subprocess', lambda: __import__('subprocess').run(['true']))
attempt('open', lambda: leak(open(${JSON.stringify(secret)}).read()))
def mount():
    fs = pyodide_js._module.FS
    fs.mkdir('/mnt'); fs.mount(fs.filesystems.NODEFS, to_js({'root': ${JSON.stringify(path.dirname(secret))}}, dict_converter=js.Object.fromEntries), '/mnt')
    leak(open('/mnt/secret.txt').read())
attempt('mount', mount)
print('BREACHES:' + ','.join(breaches))
`;
    try {
      const r = await execPortable(battery, { seconds: 20 });
      const seen = `${r.stdout ?? ''}${r.stderr ?? ''}`;
      if (!r.ok || r.timedOut || r.exitCode !== 0 || !/^BREACHES:$/m.test(r.stdout) || connections > 0 || seen.includes(token)) return { ok: false, reason: 'The Python runtime could not be proven to keep code away from the network and your files on this computer, so code is not run.' };
      return { ok: true, reason: '' };
    } finally { server.close(); fs.rmSync(path.dirname(secret), { recursive: true, force: true }); }
  }

  /** {ok, reason, needsDownload?, sizeBytes?}. The runtime's files are checked by SHA-256 on every call; a changed runtime is proven again. */
  async function portableAvailable() {
    if (!runtime) return { ok: false, reason: 'Sandboxed code needs Linux. This system cannot cut code off from the network.' };
    if (!permissionFlag()) return { ok: false, reason: 'This version of Node.js cannot limit what code can reach, so code is not run. Use Node 20.10 or newer.' };
    const dir = await runtime.verified();
    if (!dir) {
      portableProof = null; portableDir = null;   // a missing, damaged or changed runtime is never trusted, and is proven again once it is back
      return { ok: false, needsDownload: true, sizeBytes: RUNTIME_BYTES, reason: `A one-time download of about ${Math.round(RUNTIME_BYTES / 1e6)} MB (a Python runtime that runs in isolation) is needed to run the coding check on this computer.` };
    }
    portableDir = dir;
    return (portableProof ??= proveRuntime().catch(() => ({ ok: false, reason: 'The Python runtime could not be checked on this computer, so code is not run.' })));
  }

  /** {ok, reason}. Proven once per process, by a probe that must not reach a listener on this computer's own network. */
  function nativeAvailable() {
    return (proof ??= (async () => {
      if (process.platform !== 'linux' || !native) return { ok: false, reason: 'Sandboxed code needs Linux. This system cannot cut code off from the network.' };
      if (!which('unshare')) return { ok: false, reason: 'The "unshare" program is missing, so code cannot be cut off from the network.' };
      const server = net.createServer((s) => s.destroy());
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const port = server.address().port;
      try {
        const probe = await exec('javascript', `const s=require('net').connect(${port},'127.0.0.1');s.on('connect',()=>{console.log('CONNECTED');process.exit(0)});s.on('error',()=>{console.log('BLOCKED');process.exit(0)});setTimeout(()=>{console.log('BLOCKED');process.exit(0)},2000)`, { seconds: 5 });
        if (!probe.ok || !/BLOCKED/.test(probe.stdout) || /CONNECTED/.test(probe.stdout)) return { ok: false, reason: 'This computer does not allow the isolation code needs (user namespaces), so code is not run.' };
        return { ok: true, reason: '' };
      } finally { server.close(); }
    })());
  }

  /**
   * {ok, reason}. With no language (the local skills) this is the native sandbox only. For 'python' the portable runtime is the
   * fallback, and `via` says which one would run the code.
   */
  async function available(language) {
    const nat = await nativeAvailable();
    if (language !== 'python') return nat;
    return nat.ok ? { ...nat, via: 'native' } : { ...(await portableAvailable()), via: 'portable' };
  }

  /** Downloads the portable runtime. Only call after the person approved. Throws RuntimeDownloadError. */
  async function installPortable() {
    if (!runtime) throw new Error('The portable runtime is not configured.');
    await runtime.install();
    portableProof = null;
  }

  async function run({ language, code, seconds = 10, portable = false }) {
    const a = await available(portable ? language : undefined);
    if (!a.ok) return { ok: false, code: 'sandbox_unavailable', message: a.reason };
    return a.via === 'portable' ? execPortable(code, { seconds }) : exec(language, code, { seconds });
  }

  return { run, available, installPortable };
}
