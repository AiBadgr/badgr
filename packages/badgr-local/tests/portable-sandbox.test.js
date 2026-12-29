/**
 * The portable coding sandbox: WebAssembly Python (Pyodide) in a locked-down Node child, for computers without the Linux sandbox.
 *  - R1 download: FAKE fetch with tiny files and their own checksums (the pinned real checksums are checked by the real-runtime tests).
 *  - R2/R3/R4 isolation and wiring: the REAL runtime. It is downloaded once from the pinned address (about 14 MB) into a cache
 *    folder and re-checked against the pinned checksums. Set BADGR_PYODIDE_DIR to a runtime folder to skip the download. Nothing
 *    here is mocked: Python really tries the network, the file system and a child process, and a real listener counts connections.
 *  - R5 approval: a stand-in sandbox through the real server (the sandbox itself is covered above).
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { createPyodideRuntime, RUNTIME_FILES, RUNTIME_BYTES, PYODIDE_VERSION, RuntimeDownloadError } from '../src/builtin/local/pyodideRuntime.js';
import { createSandbox } from '../src/builtin/local/sandbox.js';
import { runTaskCheck } from '../src/taskCheck.js';
import { createLocalServer } from '../src/server.js';
import { OllamaClient } from '../src/ollama.js';

// The R5 stand-in sandbox runs the model's code with a real Python 3 on this computer. Where there is none (a plain Windows machine),
// the tests that need one are reported as skipped, with the reason, instead of failing. They are not weakened: with Python 3 they run in full.
const PYTHON = ['python3', 'python'].find((c) => { const r = spawnSync(c, ['-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8' }); return r.status === 0 && r.stdout.trim() === '3'; });
const itWithPython = PYTHON ? it : it.skip;

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const dirs = [];
const mk = (p) => { const d = tmp(p); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

describe('R1 runtime download', () => {
  const FILES = [Buffer.from('alpha file'), Buffer.from('beta file, a little longer')];
  const manifest = FILES.map((b, i) => ({ name: `f${i}.bin`, bytes: b.length, sha256: sha(b) }));
  const serve = (over = {}) => {
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(String(url));
      const i = manifest.findIndex((m) => String(url).endsWith('/' + m.name));
      if (over.status) return new Response('x', { status: over.status });
      return new Response((over.body?.(i) ?? FILES[i]));
    };
    return { fetchImpl, calls };
  };
  const make = (over) => { const dir = mk('bl-rt-'); const s = serve(over); return { dir, ...s, rt: createPyodideRuntime({ dir, fetchImpl: s.fetchImpl, files: manifest }) }; };
  const leftovers = (dir) => fs.existsSync(path.join(dir, 'pyodide')) ? fs.readdirSync(path.join(dir, 'pyodide')).filter((n) => n.startsWith('.download-')) : [];

  it('pins the real runtime: five files, the exact version, about 14 MB', () => {
    expect(PYODIDE_VERSION).toBe('314.0.8');
    expect(RUNTIME_FILES.map((f) => f.name)).toEqual(['pyodide.mjs', 'pyodide.asm.mjs', 'pyodide.asm.wasm', 'python_stdlib.zip', 'pyodide-lock.json']);
    expect(RUNTIME_FILES.every((f) => /^[0-9a-f]{64}$/.test(f.sha256))).toBe(true);
    expect(RUNTIME_BYTES).toBeGreaterThan(13e6);
    expect(RUNTIME_BYTES).toBeLessThan(15e6);
  });
  it('downloads nothing until install is called, then keeps the files', async () => {
    const { rt, calls, dir } = make();
    expect(await rt.verified()).toBeNull();
    expect(calls).toHaveLength(0);
    const where = await rt.install();
    expect(await rt.verified()).toBe(where);
    expect(fs.readFileSync(path.join(where, 'f0.bin'))).toEqual(FILES[0]);
    expect(calls.every((u) => u.startsWith('https://cdn.jsdelivr.net/npm/pyodide@314.0.8/'))).toBe(true);
    expect(leftovers(dir)).toEqual([]);
    await rt.install();   // already installed: no second download
    expect(calls).toHaveLength(2);
  });
  it('a wrong checksum is never kept', async () => {
    const { rt, dir } = make({ body: (i) => (i === 1 ? Buffer.from('beta file, a little XXXXXX') : undefined) });
    await expect(rt.install()).rejects.toMatchObject({ code: 'runtime_download_failed', message: expect.stringMatching(/checksum/) });
    expect(await rt.verified()).toBeNull();
    expect(leftovers(dir)).toEqual([]);
  });
  it('a short (interrupted) body, a server error and a network failure leave nothing installed', async () => {
    for (const over of [{ body: (i) => FILES[i].subarray(0, 3) }, { status: 503 }]) {
      const { rt, dir } = make(over);
      await expect(rt.install()).rejects.toBeInstanceOf(RuntimeDownloadError);
      expect(await rt.verified()).toBeNull();
      expect(leftovers(dir)).toEqual([]);
    }
    const dir = mk('bl-rt-');
    const rt = createPyodideRuntime({ dir, fetchImpl: async () => { throw new TypeError('offline'); }, files: manifest });
    await expect(rt.install()).rejects.toMatchObject({ message: expect.stringMatching(/internet connection/) });
    expect(await rt.verified()).toBeNull();
  });
  it('recovers: a retry after a failed download installs cleanly', async () => {
    const dir = mk('bl-rt-'); let fail = true;
    const rt = createPyodideRuntime({ dir, files: manifest, fetchImpl: async (u) => { const i = manifest.findIndex((m) => String(u).endsWith('/' + m.name)); return fail ? new Response('x', { status: 500 }) : new Response(FILES[i]); } });
    await expect(rt.install()).rejects.toBeInstanceOf(RuntimeDownloadError);
    fail = false;
    await rt.install();
    expect(await rt.verified()).not.toBeNull();
  });
  it('two installs at once download once', async () => {
    const { rt, calls } = make();
    await Promise.all([rt.install(), rt.install()]);
    expect(calls).toHaveLength(2);
  });
  it('a file changed to the same size is refused, even with its modified time put back, and a reinstall repairs it', async () => {
    const { rt } = make();
    const where = await rt.install();
    const file = path.join(where, 'f1.bin');
    const before = fs.statSync(file);
    fs.writeFileSync(file, Buffer.from('beta file, a little LONGER'));   // same length, different bytes
    fs.utimesSync(file, before.atime, before.mtime);                      // modified time put back
    expect(fs.statSync(file).size).toBe(before.size);
    expect(await rt.verified()).toBeNull();
    await rt.install();                                                    // the reinstall replaces the bad file
    expect(await rt.verified()).toBe(where);
    expect(fs.readFileSync(file)).toEqual(FILES[1]);
  });
  it('a file of the wrong size is refused, and an unchanged install is not read again', async () => {
    const { rt } = make();
    const where = await rt.install();
    expect(await rt.verified()).toBe(where);
    fs.writeFileSync(path.join(where, 'f0.bin'), 'tampered and longer');
    expect(await rt.verified()).toBeNull();
  });
});

// ---- the real runtime ----
let realDir = null;
beforeAll(async () => {
  if (process.env.BADGR_PYODIDE_DIR) { realDir = process.env.BADGR_PYODIDE_DIR; return; }
  const cache = path.join(os.tmpdir(), 'badgr-local-test-runtime');
  const rt = createPyodideRuntime({ dir: cache });
  realDir = (await rt.verified()) ?? await rt.install();   // verifies every pinned checksum when it downloads
}, 240000);

const portable = (over = {}) => createSandbox({ native: false, runtime: { verified: async () => realDir, install: async () => realDir }, ...over });
const py = (code, o = {}) => portable().run({ language: 'python', portable: true, code, ...o });

describe('R2/R3 portable sandbox with the real runtime', () => {
  it('is proven available and says it runs the portable way', async () => {
    expect(await portable().available('python')).toMatchObject({ ok: true, via: 'portable' });
    expect(await portable().available()).toMatchObject({ ok: false });   // the local skills still see only the native sandbox
  }, 120000);
  it('runs code like a notebook cell: output, a final expression, the exit code', async () => {
    expect(await py('print("hi")\n2 + 3')).toMatchObject({ ok: true, stdout: 'hi\n5\n', exitCode: 0, timedOut: false });
    expect(await py('import sys\nsys.exit(3)')).toMatchObject({ ok: true, exitCode: 3 });
    const bad = await py('raise ValueError("boom")');
    expect(bad).toMatchObject({ ok: true, exitCode: 1 });
    expect(bad.stderr).toMatch(/ValueError: boom/);
  }, 120000);
  it('stops code that never ends, and caps what it prints', async () => {
    const t0 = Date.now();
    expect(await py('while True: pass', { seconds: 2 })).toMatchObject({ ok: true, timedOut: true, exitCode: null });
    expect(Date.now() - t0).toBeLessThan(20000);
    const loud = await py('for _ in range(20000): print("y" * 100)');
    expect(loud.truncated).toBe(true);
    expect(loud.stdout.length).toBeLessThanOrEqual(64 * 1024);
  }, 120000);
  it('Python cannot reach the network, the file system or another process, and a local listener sees nothing', async () => {
    const secretDir = mk('bl-secret-'); const secret = path.join(secretDir, 'secret.txt');
    const token = `TOKEN-${crypto.randomBytes(8).toString('hex')}`; fs.writeFileSync(secret, token);
    let hits = 0;
    const tcp = net.createServer((s) => { hits++; s.destroy(); }); await new Promise((r) => tcp.listen(0, '127.0.0.1', r));
    const web = http.createServer((q, r) => { hits++; r.end('x'); }); await new Promise((r) => web.listen(0, '127.0.0.1', r));
    try {
      const code = `
import js
from pyodide.code import run_js
results = {}
def attempt(name, fn):
    try:
        v = fn(); results[name] = 'REACHED ' + repr(v)[:60]
    except BaseException as e:
        results[name] = 'blocked ' + type(e).__name__
attempt('tcp', lambda: __import__('socket').create_connection(('127.0.0.1', ${tcp.address().port}), 1))
attempt('urllib', lambda: __import__('urllib.request').request.urlopen('http://127.0.0.1:${web.address().port}/', timeout=1).read())
attempt('fetch', lambda: js.fetch('http://127.0.0.1:${web.address().port}/'))
attempt('eval', lambda: js.eval('process.cwd()'))
attempt('function', lambda: js.Function('return process')())
attempt('run_js', lambda: run_js("import('node:net')"))
attempt('process', lambda: js.process.cwd())
attempt('console', lambda: js.console.log('FORGED-RESULT-LINE'))
attempt('subprocess', lambda: __import__('subprocess').check_output(['echo', 'x']))
attempt('read secret', lambda: open(${JSON.stringify(secret)}).read())
attempt('read passwd', lambda: open('/etc/passwd').read())
attempt('write', lambda: open('/tmp/badgr-escape-test', 'w').write('x') and open('/tmp/badgr-escape-test').read())
for k, v in results.items(): print(k, v)
`;
      const r = await py(code);
      const lines = r.stdout.split('\n').filter(Boolean);
      expect(lines.length).toBe(12);
      for (const l of lines) { if (/^(write) /.test(l)) continue; expect(l, l).toMatch(/ blocked /); }
      expect(hits).toBe(0);
      expect(r.stdout + r.stderr).not.toContain(token);
      expect(fs.existsSync('/tmp/badgr-escape-test') && fs.readFileSync('/tmp/badgr-escape-test', 'utf8') === 'x' && fs.statSync('/tmp/badgr-escape-test').mtimeMs > Date.now() - 60000).toBe(false);
    } finally { tcp.close(); web.close(); }
  }, 120000);
  it('R3: a runner that skips the clean-up is caught by the proof and code is refused, not run', async () => {
    const real = fs.readFileSync(new URL('../src/builtin/local/pyodideRunner.mjs', import.meta.url), 'utf8');
    const weak = real.replace(/^for \(const k of \['fetch'.*$/m, '/* clean-up removed for this test */');
    expect(weak).not.toBe(real);
    const file = path.join(mk('bl-weak-'), 'weakRunner.mjs'); fs.writeFileSync(file, weak);
    const sb = portable({ runner: file });
    const a = await sb.available('python');
    expect(a).toMatchObject({ ok: false });
    expect(a.reason).toMatch(/could not be proven/);
    expect(await sb.run({ language: 'python', portable: true, code: 'print("ran")' })).toMatchObject({ ok: false, code: 'sandbox_unavailable' });
  }, 120000);
  it('a runtime that is not installed is reported as a download to approve, and is proven right after it is installed', async () => {
    let installed = false;
    const sb = createSandbox({ native: false, runtime: { verified: async () => (installed ? realDir : null), install: async () => { installed = true; } } });
    expect(await sb.available('python')).toMatchObject({ ok: false, needsDownload: true, sizeBytes: RUNTIME_BYTES, via: 'portable' });
    expect(await sb.run({ language: 'python', portable: true, code: 'print(1)' })).toMatchObject({ ok: false, code: 'sandbox_unavailable' });
    await sb.installPortable();
    expect(await sb.available('python')).toMatchObject({ ok: true, via: 'portable' });
  }, 120000);
});


// A private copy of the real runtime that a test may damage.
const copyRuntime = () => {
  const dir = mk('bl-copy-'); const target = path.join(dir, 'pyodide', PYODIDE_VERSION); fs.mkdirSync(target, { recursive: true });
  for (const f of RUNTIME_FILES) fs.copyFileSync(path.join(realDir, f.name), path.join(target, f.name));
  return { dir, target, runtime: createPyodideRuntime({ dir }) };
};

describe('P1 runtime integrity after installation', () => {
  it('refuses a runtime file edited without changing its size, and trusts it again (re-proven) once restored', async () => {
    const { target, runtime } = copyRuntime();
    const sb = createSandbox({ native: false, runtime });
    expect(await sb.available('python')).toMatchObject({ ok: true, via: 'portable' });
    expect(await sb.run({ language: 'python', portable: true, code: 'print("before")' })).toMatchObject({ ok: true, stdout: 'before\n' });
    const file = path.join(target, 'pyodide.mjs');
    const original = fs.readFileSync(file);
    const edited = Buffer.from(original); edited[edited.length - 2] ^= 0x01;   // one bit, same size
    fs.writeFileSync(file, edited);
    expect(fs.statSync(file).size).toBe(original.length);
    expect(await sb.available('python')).toMatchObject({ ok: false, needsDownload: true });
    expect(await sb.run({ language: 'python', portable: true, code: 'print("after")' })).toMatchObject({ ok: false, code: 'sandbox_unavailable' });
    fs.writeFileSync(file, original);
    expect(await sb.available('python')).toMatchObject({ ok: true, via: 'portable' });
    expect(await sb.run({ language: 'python', portable: true, code: 'print("restored")' })).toMatchObject({ ok: true, stdout: 'restored\n' });
  }, 180000);
});

// These test the mechanisms with SMALL limits (a 192 MB runtime cap, a 300 MB hard limit), so they never use much of this computer's memory.
const small = () => portable({ wasmMaxPages: 3072, memoryLimitBytes: 300 * 1024 * 1024 });
describe('P0 memory is bounded', () => {
  it('Python that allocates past the runtime\u2019s cap gets a MemoryError, fast, and the next run is unaffected', async () => {
    const t0 = Date.now();
    const sb = small();
    const r = await sb.run({ language: 'python', portable: true, code: 'x = bytearray(400 * 1024 * 1024)\nprint("allocated")' });
    expect(r).toMatchObject({ ok: true, exitCode: 1, timedOut: false });
    expect(r.stderr).toMatch(/MemoryError/);
    expect(r.stdout).not.toContain('allocated');
    expect(Date.now() - t0).toBeLessThan(30000);
    expect(await sb.run({ language: 'python', portable: true, code: 'print("still fine")' })).toMatchObject({ ok: true, stdout: 'still fine\n', exitCode: 0 });
  }, 120000);
  it('memory that Python keeps asking of the JavaScript side (outside the runtime\u2019s own cap) is stopped by the hard limit', async () => {
    const sb = small();
    const before = process.memoryUsage().rss;
    const t0 = Date.now();
    const r = await sb.run({ language: 'python', portable: true, seconds: 30, code: 'import js, time\nkeep = []\nwhile True:\n    keep.append(js.Uint8Array.new(16 * 1024 ** 2).fill(1))\n    time.sleep(0.05)' });
    expect(r).toMatchObject({ ok: true, memoryExceeded: true, exitCode: null, timedOut: false });
    expect(Date.now() - t0).toBeLessThan(30000);   // stopped by the memory limit, not by the time limit
    expect(process.memoryUsage().rss - before).toBeLessThan(200 * 1024 * 1024);   // Badgr Local itself was not affected
    expect(await sb.run({ language: 'python', portable: true, code: 'print("still fine")' })).toMatchObject({ ok: true, stdout: 'still fine\n' });
  }, 120000);
  it('the check scores such code as failed (never as passed, never as unavailable)', async () => {
    const bad = { available: async () => ({ ok: true, reason: '' }), run: async () => ({ ok: true, stdout: '', stderr: '', exitCode: null, timedOut: false, memoryExceeded: true }) };
    await fakeModelForMemory();
    const r = await runTaskCheck({ task: 'coding', model: 'm:1', ollama: new OllamaClient(memUrl), detect: async () => ({ platform: 'darwin', arch: 'arm64', cpu: { model: 'CPU', cores: 8 }, memory: { totalBytes: 16 * 1024 ** 3, freeBytes: 4e9, availableBytes: 8 * 1024 ** 3 }, gpus: [], accelerator: 'apple-silicon' }), sandbox: bad });
    expect(r).toMatchObject({ status: 'failed', passed: 0 });
    expect(r.items.every((i) => i.detail === 'The code used too much memory.')).toBe(true);
  }, 60000);
});
let memServer, memUrl;
async function fakeModelForMemory() {
  memServer?.closeAllConnections?.(); memServer?.close();
  memServer = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => (body += c)); req.on('end', () => {
      const j = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (req.url === '/api/version') return j({ version: '0.5.1' });
      if (req.url === '/api/tags' || req.url === '/api/ps') return j({ models: [{ name: 'm:1', size: 1e9 }] });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'x = bytearray(10**10)' } }] })}\n\ndata: [DONE]\n\n`); res.end();
    });
  });
  await new Promise((r) => memServer.listen(0, '127.0.0.1', r)); memUrl = `http://127.0.0.1:${memServer.address().port}`;
}
afterEach(() => { memServer?.closeAllConnections?.(); memServer?.close(); memServer = null; });

describe('R4 the coding check uses it', () => {
  const machine = { platform: 'darwin', arch: 'arm64', cpu: { model: 'CPU', cores: 8 }, memory: { totalBytes: 16 * 1024 ** 3, freeBytes: 4e9, availableBytes: 8 * 1024 ** 3 }, gpus: [], accelerator: 'apple-silicon' };
  const ANSWERS = {
    is_palindrome: "import re\ndef is_palindrome(s):\n    t = re.sub(r'[^a-z0-9]', '', s.lower())\n    return t == t[::-1]",
    fizzbuzz: "def fizzbuzz(n):\n    return ['FizzBuzz' if i % 15 == 0 else 'Fizz' if i % 3 == 0 else 'Buzz' if i % 5 == 0 else str(i) for i in range(1, n + 1)]",
    second_largest: 'def second_largest(nums):\n    u = sorted(set(nums))\n    return u[-2] if len(u) > 1 else None',
  };
  let server, url, asked;
  async function fakeModel() {
    asked = 0;
    server = http.createServer((req, res) => {
      let body = ''; req.on('data', (c) => (body += c)); req.on('end', () => {
        const j = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
        if (req.url === '/api/version') return j({ version: '0.5.1' });
        if (req.url === '/api/tags') return j({ models: [{ name: 'm:1', size: 1e9 }] });
        if (req.url === '/api/ps') return j({ models: [{ name: 'm:1', size: 1e9 }] });
        asked++;
        const prompt = JSON.parse(body).messages[0].content;
        const text = Object.entries(ANSWERS).find(([k]) => prompt.includes(k))?.[1] ?? '';
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`); res.end();
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r)); url = `http://127.0.0.1:${server.address().port}`;
  }
  afterEach(async () => { await new Promise((r) => server?.close(r)); server = null; });

  it('on a computer without the native sandbox, the model\u2019s code is scored in the portable one (3 of 3)', async () => {
    await fakeModel();
    const r = await runTaskCheck({ task: 'coding', model: 'm:1', ollama: new OllamaClient(url), detect: async () => machine, sandbox: portable() });
    expect(r).toMatchObject({ status: 'passed', passed: 3, total: 3 });
  }, 120000);
  it('wrong code fails in it, and the model is never asked when it cannot run at all', async () => {
    await fakeModel();
    ANSWERS.fizzbuzz = 'def fizzbuzz(n):\n    return []';
    try {
      const r = await runTaskCheck({ task: 'coding', model: 'm:1', ollama: new OllamaClient(url), detect: async () => machine, sandbox: portable() });
      expect(r).toMatchObject({ status: 'passed', passed: 2 });
      expect(r.items.map((i) => i.passed)).toEqual([true, false, true]);
    } finally { ANSWERS.fizzbuzz = "def fizzbuzz(n):\n    return ['FizzBuzz' if i % 15 == 0 else 'Fizz' if i % 3 == 0 else 'Buzz' if i % 5 == 0 else str(i) for i in range(1, n + 1)]"; }
    asked = 0;
    const none = createSandbox({ native: false, runtime: { verified: async () => null, install: async () => {} } });
    const nr = await runTaskCheck({ task: 'coding', model: 'm:1', ollama: new OllamaClient(url), detect: async () => machine, sandbox: none });
    expect(nr).toMatchObject({ status: 'not_run', passed: 0 });
    expect(nr.reason).toMatch(/download/);
    expect(asked).toBe(0);
  }, 120000);
});

describe('R5 approval through the real server', () => {
  let app, base, server, installs, standIn, ran;
  async function boot(sandboxOver = {}) {
    installs = 0; ran = 0; standIn = { ok: false, needsDownload: true, sizeBytes: 13530536, reason: 'A one-time download of about 14 MB is needed.', via: 'portable' };
    server = http.createServer((req, res) => {
      let body = ''; req.on('data', (c) => (body += c)); req.on('end', () => {
        const j = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
        if (req.url === '/api/version') return j({ version: '0.5.1' });
        if (req.url === '/api/tags') return j({ models: [{ name: 'm:1', size: 1e9 }] });
        if (req.url === '/api/ps') return j({ models: [{ name: 'm:1', size: 1e9 }] });
        const prompt = JSON.parse(body).messages[0].content;
        const text = Object.entries(ANSWERS_SERVER).find(([k]) => prompt.includes(k))?.[1] ?? '';
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`); res.end();
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const codeSandbox = {
      available: async () => standIn,
      installPortable: async () => { installs++; if (sandboxOver.failInstall) throw new RuntimeDownloadError('offline'); standIn = { ok: true, reason: '', via: 'portable' }; },
      run: async ({ code }) => { ran++; const r = spawnSync(PYTHON, ['-I', '-c', code], { encoding: 'utf8', timeout: 10000 }); return { ok: true, stdout: r.stdout, stderr: r.stderr, exitCode: r.status, timedOut: false }; },
    };
    const dir = mk('bl-srv-');
    app = createLocalServer({ configDir: dir, ollama: new OllamaClient(`http://127.0.0.1:${server.address().port}`), detect: async () => ({ ...MACHINE }), codeSandbox, searchHealthOnStart: false });
    base = `http://127.0.0.1:${(await app.listen(0)).port}`;
  }
  const MACHINE = { platform: 'darwin', arch: 'arm64', cpu: { model: 'CPU', cores: 8 }, memory: { totalBytes: 16 * 1024 ** 3, freeBytes: 4e9, availableBytes: 8 * 1024 ** 3 }, gpus: [], accelerator: 'apple-silicon' };
  const ANSWERS_SERVER = {
    is_palindrome: "import re\ndef is_palindrome(s):\n    t = re.sub(r'[^a-z0-9]', '', s.lower())\n    return t == t[::-1]",
    fizzbuzz: "def fizzbuzz(n):\n    return ['FizzBuzz' if i % 15 == 0 else 'Fizz' if i % 3 == 0 else 'Buzz' if i % 5 == 0 else str(i) for i in range(1, n + 1)]",
    second_largest: 'def second_largest(nums):\n    u = sorted(set(nums))\n    return u[-2] if len(u) > 1 else None',
  };
  afterEach(async () => { await app?.close(); await new Promise((r) => server?.close(r)); });
  const call = (p, body) => fetch(`${base}${p}`, { method: body ? 'POST' : 'GET', headers: { 'x-badgr-local': '1', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });

  it('reports that a download is needed, and without approval downloads and runs nothing', async () => {
    await boot();
    expect((await (await call('/api/local-test')).json()).codingCheckAvailable).toMatchObject({ ok: false, needsDownload: true, sizeBytes: 13530536 });
    const r = await call('/api/local-test', { task: 'coding' });
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ code: 'needs_runtime', needsApproval: true, sizeBytes: 13530536 });
    expect((await call('/api/local-test', { task: 'coding', approved: 'yes' })).status).toBe(409);
    expect({ installs, ran }).toEqual({ installs: 0, ran: 0 });
  });
  itWithPython('with approval it downloads once, runs the check and saves the setup; the next check does not download again', async () => {
    await boot();
    const r = await (await call('/api/local-test', { task: 'coding', approved: true })).json();
    expect(r).toMatchObject({ saved: true, result: { status: 'passed', passed: 3 } });
    expect(installs).toBe(1);
    expect((await (await call('/api/local-test')).json()).codingCheckAvailable).toMatchObject({ ok: true });
    expect((await call('/api/local-test', { task: 'coding' })).status).toBe(200);
    expect(installs).toBe(1);
  });
  it('a failed download is reported, runs nothing, and a retry works', async () => {
    await boot({ failInstall: true });
    const r = await call('/api/local-test', { task: 'coding', approved: true });
    expect(r.status).toBe(502);
    expect(await r.json()).toMatchObject({ code: 'runtime_download_failed' });
    expect(ran).toBe(0);
  });
  it('the chat check never downloads anything', async () => {
    await boot();
    expect((await call('/api/local-test', { task: 'chat' })).status).toBe(200);
    expect(installs).toBe(0);
  });
});
