// Child process for the portable Python sandbox (see sandbox.js). Started by the parent with the Node permission model on: no file
// access beyond the runtime folder and this file, no child process, worker, addon or WASI. Reads the model's code from stdin, runs it
// in WebAssembly Python and prints ONE JSON line: { stdout, stderr, exitCode, truncated }. Before the code runs, everything that
// could reach the network or the computer is removed from the JavaScript side that Python can see (`import js`), and string code
// generation is off (the parent passes --disallow-code-generation-from-strings), so `js.eval`, `js.Function` and `run_js` fail.
import fs from 'node:fs';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

const MAX_OUT = 64 * 1024;
const proc = process;   // kept: the global is removed before the model's code runs
const dir = proc.argv[2];
const MAX_PAGES = Number(proc.argv[3]);   // the most WebAssembly memory Python may grow to (64 KiB pages)
const writeOut = proc.stdout.write.bind(proc.stdout);
const nodeFs = fs.constants; const nodeOs = os.constants;

const code = await new Promise((resolve) => { const chunks = []; proc.stdin.on('data', (c) => chunks.push(c)); proc.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8'))); });

// The runtime's own memory is defined inside its binary, so it cannot be capped when it is created. Growth is refused past the cap
// instead: Python then gets a MemoryError. (The parent also kills this process if its total memory use goes past a hard limit.)
const growMemory = WebAssembly.Memory.prototype.grow;
WebAssembly.Memory.prototype.grow = function (pages) { if (this.buffer.byteLength / 65536 + pages > MAX_PAGES) throw new RangeError('memory limit'); return growMemory.call(this, pages); };

// Pyodide asks Node for two constant tables while it starts; the permission model blocks process.binding, so answer from public modules.
proc.binding = (n) => { if (n === 'constants') return { fs: nodeFs, os: nodeOs, crypto: {}, zlib: {}, trace: {} }; throw new Error('blocked'); };
let out = ''; let err = ''; let truncated = false;
const take = (kind) => (s) => {
  const cur = kind === 'out' ? out : err;
  if (cur.length >= MAX_OUT) { truncated = true; return; }
  const next = (cur + s + '\n').slice(0, MAX_OUT);
  if (kind === 'out') out = next; else err = next;
};
const { loadPyodide } = await import(pathToFileURL(`${dir}/pyodide.mjs`).href);
const py = await loadPyodide({ indexURL: `${dir}/`, fullStdLib: false, stdout: take('out'), stderr: take('err') });

for (const k of ['fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest', 'Request', 'Response', 'Headers', 'FormData', 'Worker', 'MessageChannel', 'BroadcastChannel', 'navigator', 'console', 'process', 'require', 'WebAssembly']) { try { delete globalThis[k]; } catch { /* not present */ } }

py.FS.mkdirTree('/code');
py.FS.writeFile('/code/main.py', code);
// Runs the file like a notebook cell: a final bare expression is printed (its repr). Same behaviour as the native runner.
const RUN = `
import ast, sys, traceback
def _badgr_run(p):
    try:
        s = open(p).read(); t = ast.parse(s, p)
        last = t.body.pop() if t.body and isinstance(t.body[-1], ast.Expr) else None
        g = {'__name__': '__main__', '__file__': p}
        exec(compile(t, p, 'exec'), g)
        if last is not None:
            v = eval(compile(ast.Expression(last.value), p, 'eval'), g)
            if v is not None: print(repr(v))
        return 0
    except SystemExit as e:
        c = e.code
        if c is None: return 0
        if isinstance(c, int): return c
        print(c, file=sys.stderr); return 1
    except BaseException:
        traceback.print_exc(); return 1
_badgr_run('/code/main.py')
`;
let exitCode = 1;
try { exitCode = py.runPython(RUN); } catch (e) { take('err')(String(e?.message ?? e).slice(0, 2000)); }
writeOut(JSON.stringify({ stdout: out, stderr: err, exitCode: typeof exitCode === 'number' ? exitCode : 1, truncated }) + '\n', () => proc.exit(0));
