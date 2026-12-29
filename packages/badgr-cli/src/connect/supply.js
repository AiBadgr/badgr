import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { tryExec } from './context.js';
import { ensureIdentity, findExistingNodes, findSupplier, forgetSupplier, readIdentity } from './device.js';

const RELEASE_FILE = new URL('./worker-image.json', import.meta.url);
export const SOURCE_URL = 'https://github.com/AiBadgr/badgr/tree/main/worker';

/** The image reference recorded by the release pipeline, or null. Only a full digest counts: never a tag. */
export function releasedImage(release = JSON.parse(fs.readFileSync(RELEASE_FILE, 'utf8'))) {
  return /^sha256:[a-f0-9]{64}$/.test(release?.digest) ? `${release.image}@${release.digest}` : null;
}

const hasNvidia = (ctx) => ctx.platform === 'linux' && Boolean(tryExec(ctx, 'nvidia-smi', ['-L']));

/** Printed before consent is asked, and before installing when consent came from the flag. */
export function disclosure(ctx, image) {
  const gpu = hasNvidia(ctx)
    ? 'The container gets access to all NVIDIA GPUs on this device.'
    : 'No GPU is passed to the container on this device. Today only Linux with an NVIDIA GPU can earn.';
  return [
    'Supplier setup installs software on this device:',
    `  Image    ${image}`,
    '  Runs     in the background. Docker restarts it after a crash or reboot until you stop or remove it.',
    `  GPU      ${gpu}`,
    '  Work     it runs paid Badgr jobs sent to this device, and downloads models to run them.',
    '  Access   it has network access, reads ~/.badgr/connect and a device token, and keeps a model cache.',
    `  Source   ${SOURCE_URL}`,
    '  Remove   badgr connect supply --remove',
  ].join('\n');
}

export const NO_RELEASE = 'No verified worker release is available yet, so nothing was installed.';

const releaseRepository = () => JSON.parse(fs.readFileSync(RELEASE_FILE, 'utf8')).image;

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

export async function installSupplier(ctx, config, api, { wait = sleep, image = releasedImage(), notify = () => {} } = {}) {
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
  if (state !== undefined) {
    // Never replaced automatically: an upgrade is the user's decision.
    const installed = tryExec(ctx, 'docker', ['container', 'inspect', '--format', '{{.Config.Image}}', name])?.trim();
    if (image && installed !== image) {
      notify(`This device runs ${installed}, not the current release ${image}.\nTo upgrade: docker rm -f ${name} && badgr connect supply`);
    }
  }
  if (state === 'false') ctx.exec('docker', ['start', name]);
  if (state === undefined) {
    if (!image) throw new Error(NO_RELEASE);
    const url = new URL(config.baseUrl);
    const apiBase = url.origin === 'https://aibadgr.com' ? `${url.origin}/api` : config.baseUrl.replace(/\/v1$/, '');
    const gpu = hasNvidia(ctx) ? ['--gpus', 'all'] : [];
    notify('Downloading the worker image. This is several GB and can take a while.');
    ctx.exec('docker', ['pull', image], { timeout: 30 * 60_000 });
    ctx.exec('docker', ['run', '-d', '--name', name, '--restart', 'unless-stopped', ...gpu,
      '-e', `WORKER_ID=${workerId}`, '-e', `API_BASE_URL=${apiBase}`,
      '-e', 'BADGR_CONNECT_DIR=/badgr-connect', '-e', 'BADGR_WORKER_TOKEN_FILE=/badgr-token',
      '-e', 'BADGR_WORKER_STATUS_DIR=/badgr-status',
      '--mount', `type=bind,src=${ctx.dir},dst=/badgr-connect,readonly`,
      '--mount', `type=bind,src=${tokenFile},dst=/badgr-token,readonly`,
      '--mount', `type=bind,src=${statusDir},dst=/badgr-status`,
      '--mount', 'type=volume,src=badgr-supplier-models,dst=/root/.cache/huggingface',
      '--entrypoint', 'python', image, '/app/agent.py'], { timeout: 60_000 });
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

/**
 * Removes everything supplier setup added: container, registration and token, image, model cache and status files.
 * The registration is revoked before the token is deleted: a deleted token with a live registration would stop this
 * device from ever registering again. Running it again finishes whatever an earlier run could not.
 */
export async function removeSupplier(ctx, config, api, { notify = () => {} } = {}) {
  ctx.exec('docker', ['info']);
  const lines = (args) => ctx.exec('docker', args).split('\n').map((line) => line.trim()).filter(Boolean);
  const names = lines(['ps', '-a', '--filter', 'name=badgr-connect_', '--format', '{{.Names}}']);
  const images = new Set(lines(['images', '-q', '--no-trunc', releaseRepository()]));
  for (const name of names) images.add(ctx.exec('docker', ['container', 'inspect', '--format', '{{.Image}}', name]).trim());
  if (names.length) ctx.exec('docker', ['rm', '-f', ...names], { timeout: 60_000 });
  notify(`Removed ${names.length} container(s).`);

  const workers = new Set(names.map((name) => name.slice('badgr-'.length)));
  const linked = readIdentity(ctx)?.worker_id;
  if (linked?.startsWith('connect_')) workers.add(linked);
  for (const workerId of workers) {
    await api(`/cli/supply/${workerId}`, { method: 'DELETE', apiKey: config.apiKey, baseUrl: config.baseUrl });
    notify(`Removed the registration ${workerId}.`);
  }

  if (images.size) ctx.exec('docker', ['rmi', '-f', ...images], { timeout: 60_000 });
  if (lines(['volume', 'ls', '-q', '--filter', 'name=badgr-supplier-models']).length) {
    ctx.exec('docker', ['volume', 'rm', 'badgr-supplier-models']);
  }
  ctx.fs.rmSync(path.join(ctx.dir, 'supplier.token'), { force: true });
  ctx.fs.rmSync(path.join(ctx.dir, 'supplier-status'), { recursive: true, force: true });
  forgetSupplier(ctx);
  notify('Removed the image, model cache, supplier token and status files.');
}
