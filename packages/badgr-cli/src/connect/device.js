import path from 'path';
import crypto from 'crypto';
import { tryExec } from './context.js';

const NODE_LOG_RE = /^node-(node_[A-Za-z0-9_-]+)\.log$/;

/**
 * Existing private node(s) on this machine, recognised from the log files
 * `badgr node connect` already writes. Read only: no registration, no
 * request to the control plane.
 */
export function findExistingNodes(ctx) {
  const logDir = path.join(ctx.home, '.badgr', 'logs');
  let names = [];
  try { names = ctx.fs.readdirSync(logDir); } catch { return []; }
  const running = (tryExec(ctx, '/usr/bin/pgrep', [ctx.platform === 'linux' ? '-af' : '-fl', 'node_worker[.]py']) || '');
  return names
    .map((f) => NODE_LOG_RE.exec(f))
    .filter(Boolean)
    .map((m) => {
      const process = running.split('\n').find((line) => line.trim().split(/\s+/).includes(m[1]));
      const pid = Number(process?.trim().split(/\s+/)[0]) || null;
      return { node_id: m[1], running: Boolean(pid), pid, logPath: path.join(logDir, m[0]) };
    });
}

export function findSupplier(ctx, linkedId) {
  const workers = new Map();
  for (const dir of [ctx.dir, path.join(ctx.dir, 'supplier-status')]) {
    let names;
    try { names = ctx.fs.readdirSync(dir); } catch { continue; }
    for (const filename of names) {
      const match = /^supplier-([A-Za-z0-9_-]+)\.json$/.exec(filename);
      if (!match || (linkedId && match[1] !== linkedId)) continue;
      try {
        const worker = JSON.parse(ctx.fs.readFileSync(path.join(dir, filename), 'utf8'));
        if (worker.worker_id === match[1]) workers.set(match[1], worker);
      } catch { /* Ignore unreadable status reports. */ }
    }
  }
  return workers.size === 1 ? workers.values().next().value : null;
}

function identityPath(ctx) {
  return path.join(ctx.dir, 'device.json');
}

export function readIdentity(ctx) {
  try { return JSON.parse(ctx.fs.readFileSync(identityPath(ctx), 'utf8')); } catch { return null; }
}

/** Keep older device IDs, including those first created from a node ID. */
export function ensureIdentity(ctx, nodes = [], links = {}) {
  const existing = readIdentity(ctx);
  const nodeId = links.node_id || existing?.node_id || nodes[0]?.node_id || null;
  const identity = {
    schema: 1,
    created_at: new Date(ctx.now()).toISOString(),
    ...existing,
    ...links,
    device_id: existing?.device_id || nodeId || `dev_${crypto.randomUUID().replace(/-/g, '')}`,
    node_id: nodeId,
  };
  if (existing?.device_id && Object.keys(identity).every((key) => identity[key] === existing[key])) {
    return { identity: existing, changed: false };
  }
  const file = identityPath(ctx);
  const pending = `${file}.${crypto.randomUUID()}.tmp`;
  ctx.fs.mkdirSync(ctx.dir, { recursive: true, mode: 0o700 });
  try {
    ctx.fs.writeFileSync(pending, JSON.stringify(identity, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    if (existing?.device_id) {
      ctx.fs.renameSync(pending, file);
    } else {
      try {
        ctx.fs.linkSync(pending, file);
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        if (readIdentity(ctx)?.device_id) return ensureIdentity(ctx, nodes, links);
        ctx.fs.renameSync(pending, file);
      }
    }
  } finally {
    ctx.fs.rmSync(pending, { force: true });
  }
  return { identity, changed: true };
}

/** Drops the supplier link and keeps the device identity, which private compute also uses. */
export function forgetSupplier(ctx) {
  const identity = readIdentity(ctx);
  if (!identity?.worker_id?.startsWith('connect_')) return;
  const { worker_id: _removed, ...rest } = identity;
  ctx.fs.writeFileSync(identityPath(ctx), JSON.stringify(rest, null, 2) + '\n', { mode: 0o600 });
}
