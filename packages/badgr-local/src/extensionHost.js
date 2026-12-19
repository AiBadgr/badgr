/**
 * Runs community extensions outside the Badgr Local process. The extension file is never imported here: each call
 * starts a fresh child under Node's permission model (no file access beyond the extension file, no child processes, no
 * workers or addons), with an empty environment and a memory limit, and kills it on timeout. Web access is proxied
 * through the parent's guarded client, so the host list and private-address rules still apply.
 *
 * Network isolation is enforced by the operating system, because Node 22 cannot deny a process network access. On Linux
 * the child runs in its own user, mount and network namespaces (`unshare`, see extensionSandbox.sh): it has no network
 * interface at all and sees no file-system sockets. Whether that really works on this machine is checked once, by
 * running a probe extension through the same path and requiring both its TCP and its unix-socket connection to fail.
 * Where it cannot be enforced (other systems, or Linux without user namespaces), extensions are refused, never run
 * without the isolation. Built-in capabilities are not affected.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CHILD = fileURLToPath(new URL('./extensionChild.mjs', import.meta.url));
const SANDBOX = fileURLToPath(new URL('./extensionSandbox.sh', import.meta.url));
const START_TIMEOUT_MS = 5000;
const HTTP_OPTS = ['accept', 'maxBytes'];
const SYSTEM_PATH = '/usr/sbin:/usr/bin:/sbin:/bin';

export const permissionFlag = () => ['--permission', '--experimental-permission'].find((f) => process.allowedNodeEnvironmentFlags.has(f)) ?? null;

export class IsolationUnavailable extends Error {
  constructor(reason) { super(`Extensions are not available: ${reason}`); this.code = 'isolation_unavailable'; }
}

function start(file) {
  const flag = permissionFlag();
  if (!flag) throw new Error('This version of Node.js cannot restrict extensions. Use Node 22 or newer.');
  if (process.platform !== 'linux') throw new IsolationUnavailable('this system cannot cut an extension off from the network.');
  const root = path.join(os.tmpdir(), `badgr-local-sandbox-${process.getuid?.() ?? 'user'}`);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const nodeArgs = [flag, `--allow-fs-read=${CHILD}`, `--allow-fs-read=${file}`, '--max-old-space-size=64', CHILD, file];
  return spawn('unshare', ['--user', '--map-root-user', '--mount', '--net', '--', '/bin/sh', SANDBOX, root, process.execPath, ...nodeArgs], { env: { PATH: SYSTEM_PATH }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'json' });
}

/** Resolves with the child's `want` message; rejects on an error message, exit or timeout. Always leaves the child to the caller. */
function waitFor(child, want, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => done(reject, new Error('The extension did not respond in time.')), ms);
    const onMsg = (m) => { if (m.type === want) done(resolve, m); else if (m.type === 'error') done(reject, new Error(m.message)); };
    const onExit = () => done(reject, new Error('The extension stopped unexpectedly.'));
    const done = (fn, v) => { clearTimeout(timer); child.off('message', onMsg); child.off('exit', onExit); fn(v); };
    child.on('message', onMsg);
    child.on('exit', onExit);
  });
}

/** Reads an extension's manifest in a restricted child and returns a capability whose execute() runs in a fresh one. */
export async function loadIsolated(file, { timeoutMs = 10000, isolation = extensionIsolation } = {}) {
  const iso = await isolation();
  if (!iso.ok) throw new IsolationUnavailable(iso.reason);
  return loadUnchecked(file, timeoutMs);
}

async function loadUnchecked(file, timeoutMs) {
  const child = start(file);
  let manifest;
  try {
    await waitFor(child, 'ready', START_TIMEOUT_MS);
    child.send({ type: 'manifest' });
    manifest = (await waitFor(child, 'manifest', START_TIMEOUT_MS)).cap;
  } finally { child.kill('SIGKILL'); }

  return {
    ...manifest,
    async execute(args, ctx) {
      const c = start(file);
      const timer = setTimeout(() => c.kill('SIGKILL'), timeoutMs);
      c.on('message', async (m) => {
        if (m.type !== 'http') return;
        const reply = (body) => { if (c.connected) c.send({ type: 'http-result', id: m.id, ...body }); };
        if (!ctx.http) return reply({ ok: false, error: { code: 'permission_denied', message: 'This capability was not granted web access.' } });
        try {
          const opts = Object.fromEntries(Object.entries(m.opts ?? {}).filter(([k]) => HTTP_OPTS.includes(k)));
          reply({ ok: true, res: await ctx.http.get(String(m.url), opts) });
        } catch (e) { reply({ ok: false, error: { code: typeof e.code === 'string' ? e.code : 'unreachable', message: String(e.message).slice(0, 200) } }); }
      });
      try {
        await waitFor(c, 'ready', START_TIMEOUT_MS);
        c.send({ type: 'exec', args, config: ctx.config });
        return (await waitFor(c, 'result', timeoutMs)).value;
      } finally { clearTimeout(timer); c.kill('SIGKILL'); }
    },
  };
}

const PROBE = (tcpPort, sock) => `
import net from 'node:net';
const attempt = (opts) => new Promise((resolve) => {
  const c = net.connect(opts);
  const t = setTimeout(() => { c.destroy(); resolve('TIMEOUT'); }, 2500);
  c.on('connect', () => { clearTimeout(t); c.destroy(); resolve('CONNECTED'); });
  c.on('error', (e) => { clearTimeout(t); resolve(e.code ?? 'ERR'); });
});
export default { id: 'isolation_probe', description: 'x', inputSchema: { type: 'object', properties: {} }, permissions: [],
  async execute() { return { ok: true, result: { tcp: await attempt({ host: '127.0.0.1', port: ${tcpPort} }), unix: await attempt({ path: ${JSON.stringify(sock)} }) } }; } };`;

/**
 * Checks, once, that extensions really cannot reach the network on this machine: starts a TCP server on localhost and a
 * unix socket server, runs a probe extension through the real sandbox and requires both connections to fail while the
 * probe itself runs. Resolves {ok, reason}. Cached; pass `fresh` to run it again.
 */
let probed;
export function extensionIsolation({ fresh = false } = {}) {
  if (!probed || fresh) probed = runProbe().catch((e) => ({ ok: false, reason: String(e?.message ?? e).slice(0, 200) }));
  return probed;
}

async function runProbe() {
  if (!permissionFlag()) return { ok: false, reason: 'this version of Node.js cannot restrict extensions. Use Node 22 or newer.' };
  if (process.platform !== 'linux') return { ok: false, reason: 'this system cannot cut an extension off from the network (only Linux is supported).' };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-local-probe-'));
  const sock = path.join(dir, 's.sock');
  const tcp = net.createServer((c) => c.destroy());
  const uds = net.createServer((c) => c.destroy());
  try {
    await new Promise((r) => tcp.listen(0, '127.0.0.1', r));
    await new Promise((r) => uds.listen(sock, r));
    const file = path.join(dir, 'probe.mjs');
    fs.writeFileSync(file, PROBE(tcp.address().port, sock));
    let cap;
    try { cap = await loadUnchecked(file, 10000); } catch (e) { return { ok: false, reason: `the network sandbox could not start (${String(e?.message ?? e).slice(0, 120)}). Linux needs unprivileged user namespaces and the unshare program.` }; }
    let out;
    try { out = (await cap.execute({}, { config: {} })).result; } catch (e) { return { ok: false, reason: `the network sandbox did not run (${String(e?.message ?? e).slice(0, 120)}).` }; }
    if (out?.tcp === 'CONNECTED' || out?.unix === 'CONNECTED' || out?.tcp === 'TIMEOUT' || out?.unix === 'TIMEOUT') return { ok: false, reason: 'the sandbox did not cut an extension off from the network on this machine.' };
    return { ok: true };
  } finally {
    tcp.close();
    uds.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
