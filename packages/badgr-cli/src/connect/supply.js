import crypto from 'node:crypto';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { tryExec } from './context.js';
import { ensureIdentity, findExistingNodes, findSupplier } from './device.js';

const IMAGE = 'michaelmanleyx/aibadgr-worker:latest';

function deviceToken(ctx, file) {
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    ctx.fs.writeFileSync(temporary, crypto.randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
    try {
      ctx.fs.linkSync(temporary, file);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    return ctx.fs.readFileSync(file, 'utf8');
  } finally {
    ctx.fs.rmSync(temporary, { force: true });
  }
}

export async function installSupplier(ctx, config, api, wait = sleep) {
  ctx.exec('docker', ['info']);
  const { identity } = ensureIdentity(ctx, findExistingNodes(ctx));
  const tokenFile = path.join(ctx.dir, 'supplier.token');
  const statusDir = path.join(ctx.dir, 'supplier-status');
  ctx.fs.mkdirSync(statusDir, { recursive: true, mode: 0o700 });
  const token = deviceToken(ctx, tokenFile);
  const { worker_id: workerId } = await api('/cli/supply', {
    method: 'POST',
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    body: { device_id: identity.device_id, token_digest: crypto.createHash('sha256').update(token).digest('hex'), consent: true },
  });
  if (!/^connect_[a-f0-9]{40}$/.test(workerId)) throw new Error('Invalid supplier worker ID');
  const name = `badgr-${workerId}`;
  const state = tryExec(ctx, 'docker', ['container', 'inspect', '--format', '{{.State.Running}}', name])?.trim();
  if (state === 'false') ctx.exec('docker', ['start', name]);
  if (state === undefined) {
    const url = new URL(config.baseUrl);
    const apiBase = url.origin === 'https://aibadgr.com' ? `${url.origin}/api` : config.baseUrl.replace(/\/v1$/, '');
    const gpu = ctx.platform === 'linux' && tryExec(ctx, 'nvidia-smi', ['-L']) ? ['--gpus', 'all'] : [];
    ctx.exec('docker', ['pull', IMAGE], { timeout: 10 * 60_000 });
    ctx.exec('docker', ['run', '-d', '--name', name, '--restart', 'unless-stopped', ...gpu,
      '-e', `WORKER_ID=${workerId}`, '-e', `API_BASE_URL=${apiBase}`,
      '-e', 'BADGR_CONNECT_DIR=/badgr-connect', '-e', 'BADGR_WORKER_TOKEN_FILE=/badgr-token',
      '-e', 'BADGR_WORKER_STATUS_DIR=/badgr-status',
      '--mount', `type=bind,src=${ctx.dir},dst=/badgr-connect,readonly`,
      '--mount', `type=bind,src=${tokenFile},dst=/badgr-token,readonly`,
      '--mount', `type=bind,src=${statusDir},dst=/badgr-status`,
      '--mount', 'type=volume,src=badgr-supplier-models,dst=/root/.cache/huggingface',
      '--entrypoint', 'python', IMAGE, '/app/agent.py'], { timeout: 60_000 });
  }

  for (let attempt = 0; attempt < 30; attempt++) {
    const report = findSupplier(ctx, workerId);
    if (report && Math.abs(ctx.now() / 1000 - report.updated) < 60) {
      return ensureIdentity(ctx, [], { worker_id: workerId }).identity;
    }
    await wait(2000);
  }
  throw new Error(`Supplier worker has yet to report ready. Check docker logs ${name} and rerun badgr connect supply.`);
}
