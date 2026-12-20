/**
 * Runs Python or JavaScript the model wrote, on this computer, locked down. On Linux the program runs in its own user, mount,
 * network and process namespaces inside a new root (see codeSandbox.sh): no network at all, no view of the user's files, a
 * private /tmp, limited CPU time, memory and output. Whether that really works here is proven once by running a probe that must
 * fail to connect to a listener on this computer. Where it cannot be enforced (another system, or Linux without user namespaces)
 * code is refused with the reason; it is never run without the isolation.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { permissionFlag } from '../../extensionHost.js';

const SCRIPT = fileURLToPath(new URL('../../codeSandbox.sh', import.meta.url));
const SYSTEM_PATH = '/usr/sbin:/usr/bin:/sbin:/bin';   // where unshare and chroot live
const MAX_OUT = 64 * 1024;
const which = (name) => { for (const d of (process.env.PATH ?? SYSTEM_PATH + ':/usr/local/bin').split(path.delimiter)) { const f = path.join(d, name); try { fs.accessSync(f, fs.constants.X_OK); return fs.realpathSync(f); } catch { /* next */ } } return null; };

// Runs the file like a notebook cell: a final bare expression is printed (its repr), so `sum(primes)` at the end gives an answer.
const PY_RUNNER = "import ast,sys;p=sys.argv[1];s=open(p).read();t=ast.parse(s,p);l=t.body.pop() if t.body and isinstance(t.body[-1],ast.Expr) else None;g={'__name__':'__main__','__file__':p};exec(compile(t,p,'exec'),g)\nif l is not None:\n v=eval(compile(ast.Expression(l.value),p,'eval'),g)\n if v is not None: print(repr(v))";

export function createSandbox({ tmpRoot = os.tmpdir() } = {}) {
  let proof = null;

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

  /** {ok, reason}. Proven once per process, by a probe that must not reach a listener on this computer's own network. */
  function available() {
    return (proof ??= (async () => {
      if (process.platform !== 'linux') return { ok: false, reason: 'Sandboxed code needs Linux. This system cannot cut code off from the network.' };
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

  async function run({ language, code, seconds = 10 }) {
    const a = await available();
    if (!a.ok) return { ok: false, code: 'sandbox_unavailable', message: a.reason };
    return exec(language, code, { seconds });
  }

  return { run, available };
}
