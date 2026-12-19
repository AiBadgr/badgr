import path from 'path';
import crypto from 'crypto';
import { tryExec } from './context.js';

export const LABEL = 'com.aibadgr.connect';
export const WATCHDOG_LABEL = 'com.aibadgr.connect.watchdog';
const LABELS = [LABEL, WATCHDOG_LABEL];

const SOURCES = ['connect.h', 'engine.c', 'config.c', 'platform.h', 'platform_macos.c', 'main.c'];

export function paths(ctx) {
  const agents = path.join(ctx.home, 'Library', 'LaunchAgents');
  return {
    dir: ctx.dir,
    bin: path.join(ctx.dir, 'bin', 'badgrd'),
    stamp: path.join(ctx.dir, 'bin', 'badgrd.stamp'),
    status: path.join(ctx.dir, 'status.json'),
    events: path.join(ctx.dir, 'events.log'),
    ledger: path.join(ctx.dir, 'ledger.tsv'),
    config: path.join(ctx.dir, 'config'),
    plist: (label) => path.join(agents, `${label}.plist`),
    agents,
  };
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * `env` is passed to the daemon through launchd. The daemon reads its folder from BADGR_CONNECT_DIR (native/macos/src/main.c), and launchd does not hand it the
 * caller's environment: without this a service installed with BADGR_CONNECT_DIR set kept its state in ~/.badgr/connect while the CLI looked in the folder it was
 * pointed at, so `badgr connect status` said "loaded but not reporting" for a daemon that was running.
 */
export function plistFor(label, binPath, mode, env = {}) {
  const entries = Object.entries(env);
  const environment = entries.length
    ? `\n  <key>EnvironmentVariables</key>\n  <dict>${entries.map(([k, v]) => `<key>${esc(k)}</key><string>${esc(v)}</string>`).join('')}</dict>`
    : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${esc(label)}</string>
  <key>ProgramArguments</key>
  <array><string>${esc(binPath)}</string><string>${esc(mode)}</string></array>${environment}
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ExitTimeOut</key><integer>25</integer>
  <key>ProcessType</key><string>Background</string>
  <key>LowPriorityIO</key><true/>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key><string>/dev/null</string>
</dict>
</plist>
`;
}

function sourceHash(ctx) {
  const h = crypto.createHash('sha256');
  for (const f of SOURCES) h.update(ctx.fs.readFileSync(path.join(ctx.nativeDir, 'src', f)));
  return h.digest('hex');
}

const domain = (ctx) => `gui/${ctx.uid}`;
const launchctl = (ctx, args) => tryExec(ctx, '/bin/launchctl', args);

export function isLoaded(ctx, label) {
  return tryExec(ctx, '/bin/launchctl', ['print', `${domain(ctx)}/${label}`]) !== null;
}

/**
 * Compile badgrd when missing or when the shipped source changed. Universal
 * (arm64 + x86_64) when the toolchain allows it, host architecture otherwise.
 * Returns { built, updated } or throws with an actionable message.
 */
export function ensureBinary(ctx) {
  const p = paths(ctx);
  const hash = sourceHash(ctx);
  let current = null;
  try { current = ctx.fs.readFileSync(p.stamp, 'utf8').trim(); } catch { /* not built yet */ }
  if (current === hash && ctx.fs.existsSync(p.bin)) return { built: false, updated: false };

  const srcs = ['main.c', 'engine.c', 'config.c', 'platform_macos.c'].map((f) => path.join(ctx.nativeDir, 'src', f));
  const tmp = `${p.bin}.new`;
  ctx.fs.mkdirSync(path.dirname(p.bin), { recursive: true, mode: 0o700 });
  const common = ['-O2', '-o', tmp, ...srcs];
  const tried = [['-arch', 'arm64', '-arch', 'x86_64'], []];
  let ok = false;
  let lastErr = '';
  for (const arch of tried) {
    try {
      ctx.exec('/usr/bin/clang', [...arch, ...common], { timeout: 120000 });
      ok = true;
      break;
    } catch (err) {
      lastErr = String(err.stderr || err.message || err).split('\n').slice(0, 3).join(' ');
    }
  }
  if (!ok) {
    throw new Error(`Could not build the native runtime (${lastErr.trim() || 'clang not found'}). Install the Xcode Command Line Tools with: xcode-select --install`);
  }
  ctx.fs.chmodSync(tmp, 0o755);
  ctx.fs.renameSync(tmp, p.bin);
  ctx.fs.writeFileSync(p.stamp, hash + '\n');
  return { built: true, updated: current !== null };
}

function writeIfChanged(ctx, file, content) {
  try { if (ctx.fs.readFileSync(file, 'utf8') === content) return false; } catch { /* new file */ }
  ctx.fs.mkdirSync(path.dirname(file), { recursive: true });
  ctx.fs.writeFileSync(file, content, { mode: 0o644 });
  return true;
}

/**
 * Idempotent: running it twice leaves one daemon and one watchdog. Existing
 * plists are rewritten only when their content changed, and loaded agents are
 * never loaded a second time.
 */
export function install(ctx) {
  const p = paths(ctx);
  const bin = ensureBinary(ctx);
  const result = { binaryBuilt: bin.built, started: [], alreadyRunning: [] };
  // Only a folder other than the default needs saying: the default plist stays byte for byte what it was, so an existing install is not rewritten or restarted.
  const env = ctx.dir === path.join(ctx.home, '.badgr', 'connect') ? {} : { BADGR_CONNECT_DIR: ctx.dir };
  for (const [label, mode] of [[LABEL, 'run'], [WATCHDOG_LABEL, 'watchdog']]) {
    const changed = writeIfChanged(ctx, p.plist(label), plistFor(label, p.bin, mode, env));
    launchctl(ctx, ['enable', `${domain(ctx)}/${label}`]);
    if (!isLoaded(ctx, label)) {
      if (launchctl(ctx, ['bootstrap', domain(ctx), p.plist(label)]) === null) {
        throw new Error(`launchctl could not start ${label}. Check ${p.plist(label)}.`);
      }
      result.started.push(label);
    } else if (bin.updated || changed) {
      launchctl(ctx, ['kickstart', '-k', `${domain(ctx)}/${label}`]); // pick up the new binary or settings
      result.started.push(label);
    } else {
      result.alreadyRunning.push(label);
    }
  }
  return result;
}

function release(ctx) {
  const p = paths(ctx);
  if (!ctx.fs.existsSync(p.bin)) return { ok: true, output: 'nothing to release' };
  try {
    return { ok: true, output: ctx.exec(p.bin, ['release'], { timeout: 30000 }).trim() };
  } catch (err) {
    return { ok: false, output: String(err.stdout || err.message).trim() };
  }
}

export function ledgerCount(ctx) {
  try { return ctx.fs.readFileSync(paths(ctx).ledger, 'utf8').split('\n').filter(Boolean).length; } catch { return 0; }
}

/** Ask Connect to release everything it suspended, and say what happened. */
export function resume(ctx) {
  const r = release(ctx);
  return { ...r, remaining: ledgerCount(ctx) };
}

/** Restore managed processes, then remove the agents so nothing restarts at login until `badgr connect` runs again. */
export function stop(ctx) {
  const first = release(ctx);
  for (const label of [WATCHDOG_LABEL, LABEL]) { // watchdog first so it cannot race the clean shutdown
    launchctl(ctx, ['bootout', `${domain(ctx)}/${label}`]);
    launchctl(ctx, ['disable', `${domain(ctx)}/${label}`]);
  }
  const second = release(ctx); // covers the case where the daemon had already died
  return { ok: first.ok && second.ok, output: second.output || first.output, remaining: ledgerCount(ctx) };
}

export function uninstall(ctx) {
  const stopped = stop(ctx);
  const p = paths(ctx);
  for (const label of LABELS) {
    try { ctx.fs.rmSync(p.plist(label), { force: true }); } catch { /* already gone */ }
  }
  // Keep the binary if something is still managed, so it can be released later.
  if (stopped.remaining === 0) {
    try { ctx.fs.rmSync(path.dirname(p.bin), { recursive: true, force: true }); } catch { /* already gone */ }
  }
  return { ...stopped, binaryRemoved: stopped.remaining === 0 };
}

export function readStatus(ctx) {
  const p = paths(ctx);
  let status = null;
  try { status = JSON.parse(ctx.fs.readFileSync(p.status, 'utf8')); } catch { /* not running yet */ }
  const loaded = { daemon: isLoaded(ctx, LABEL), watchdog: isLoaded(ctx, WATCHDOG_LABEL) };
  // A report is only "live" while the daemon that wrote it is still loaded: `badgr connect stop` unloads the daemon, and its last report stays on disk and looks fresh for
  // another 30 seconds, which made status say ACTIVE right after the user turned protection off.
  const fresh = Boolean(status) && loaded.daemon && ctx.now() / 1000 - status.updated < 30;
  return { status: fresh ? status : null, stale: Boolean(status) && !fresh, loaded };
}

/** Measured resident memory and CPU of every badgrd process (daemon and watchdog), via ps. */
export function measureSelf(ctx) {
  const out = tryExec(ctx, '/bin/ps', ['-axo', 'rss=,pcpu=,command=']);
  if (out === null) return null;
  let rssKb = 0;
  let cpu = 0;
  let procs = 0;
  for (const line of out.split('\n')) {
    if (!line.includes(`${path.sep}badgrd `) && !line.trimEnd().endsWith(`${path.sep}badgrd`)) continue;
    const m = line.trim().match(/^(\d+)\s+([\d.]+)\s+/);
    if (!m) continue;
    rssKb += Number(m[1]);
    cpu += Number(m[2]);
    procs++;
  }
  return { rssBytes: rssKb * 1024, cpuPct: cpu, processes: procs };
}

export function readLogs(ctx, count = 50) {
  try {
    const lines = ctx.fs.readFileSync(paths(ctx).events, 'utf8').split('\n').filter(Boolean);
    return lines.slice(-count);
  } catch {
    return [];
  }
}
