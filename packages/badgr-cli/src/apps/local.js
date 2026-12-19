/**
 * Badgr Apps: local target. Runs a pinned template on the customer's own Docker engine.
 *
 * No Badgr account, no upload, no new always-on agent. Ports bind to 127.0.0.1, data lives in named Docker
 * volumes that outlive the container, and generated credentials go to an owner-only file that is handed to
 * Docker with --env-file, so they never appear in a command line, a log line or the metadata file.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { randomBytes } from 'crypto';
import { AppsError, diagnoseLogs, redactText } from './plan.js';
import { checkHealth } from '../gpuDoctor/healthCheck.js';
import { APPS_DIR, claimApp, findApp, newLocalId, removeApp, updateApp } from './state.js';

// Memory limit = the template's stated need times this. Generous on purpose: it stops runaway growth, not normal use.
export const MEMORY_HEADROOM = 2;
export const containerName = (id) => `badgr-${id}`;
export const volumeName = (app, name) => `badgr-apps-${app}-${name}`;
const secretsPath = (id, dir = APPS_DIR) => join(dir, id, 'secrets.env');

export async function httpProbe(url, { method = 'GET', headers = {}, body, timeoutMs = 5000 } = {}) {
  try {
    const res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
    return { status: res.status, text: await res.text().catch(() => '') };
  } catch {
    return { status: 0, text: '' };
  }
}

function envFileText(entries) {
  return `${entries.map(([k, v]) => `${k}=${v}`).join('\n')}\n`;
}

function readSecretValues(id, dir) {
  const file = secretsPath(id, dir);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').map((l) => l.slice(l.indexOf('=') + 1)).filter(Boolean);
}

/** Build the `docker run` argument list. Pure, so tests can assert the exact security posture. */
export function buildRunArgs(template, plan, { id, envFile }) {
  const args = [
    '--name', containerName(id),
    '--label', 'badgr.apps=1', '--label', `badgr.app=${template.id}`, '--label', `badgr.app-id=${id}`,
    '--security-opt', 'no-new-privileges',
    // Limits keep one runaway app or agent from starving the machine or other apps. --init reaps leftover child
    // processes, which is how hung agents leave stray processes behind.
    ...(template.init === false ? [] : ['--init']), '--pids-limit', '4096',
    '--cpus', String(template.resources.cpu),
    '--memory', `${Math.ceil(template.resources.memoryGb * MEMORY_HEADROOM)}g`,
    '-p', `127.0.0.1:${plan.hostPort}:${plan.containerPort}`,
    '--env-file', envFile,
  ];
  for (const [k, v] of Object.entries(plan.env)) args.push('-e', `${k}=${v}`);
  for (const p of template.persistence) args.push('-v', `${volumeName(template.id, p.name)}:${p.path}`);
  for (const m of plan.mounts) args.push('-v', `${m.host}:${m.container}:${m.mode}`);
  for (const h of plan.extraHosts) args.push('--add-host', h);
  if (plan.useGpu) args.push('--gpus', 'all');
  args.push(template.image);
  if (template.runtime.command) {
    args.push(...template.runtime.command.map((part) => part.replace('{model}', plan.model ?? '')));
  }
  return args;
}

async function waitReady({ template, plan, secrets, probe, sleep, now }) {
  const url = `http://127.0.0.1:${plan.hostPort}`;
  const readiness = template.runtime.readiness;
  const deadline = now() + template.runtime.startupTimeoutMinutes * 60_000;
  const key = secrets.VLLM_API_KEY;
  for (;;) {
    const r = await probe(`${url}${readiness.path}`, key ? { headers: { Authorization: `Bearer ${key}` } } : {});
    const up = readiness.acceptAnyStatus ? r.status > 0 && r.status < 500 : r.status >= 200 && r.status < 300;
    if (up) {
      if (readiness.kind !== 'vllm-inference') return { ok: true };
      // A healthy server is not yet a working model: ask it for one token, with the endpoint key.
      const inf = await probe(`${url}/v1/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: plan.model, prompt: 'ping', max_tokens: 1 }),
        timeoutMs: 60_000,
      });
      if (inf.status === 200) return { ok: true };
    }
    if (now() >= deadline) return { ok: false, reason: `did not become ready within ${template.runtime.startupTimeoutMinutes} minutes` };
    await sleep(2000);
  }
}

async function failCleanup({ docker, id, template, removeData, stateFile, dir }) {
  await docker.remove(containerName(id));
  if (removeData) for (const p of template.persistence) await docker.removeVolume(volumeName(template.id, p.name));
  rmSync(join(dir, id), { recursive: true, force: true });
  removeApp(id, stateFile);
}

export async function deployLocal(template, plan, deps) {
  const { docker, probe = httpProbe, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, dir = APPS_DIR, stateFile } = deps;
  const id = newLocalId();
  const record = {
    id, app: template.id, version: template.version, target: 'local', state: 'deploying', model: plan.model ?? null,
    container: containerName(id), port: plan.hostPort, url: `http://127.0.0.1:${plan.hostPort}`,
    createdAt: new Date(now()).toISOString(), billing: 'none (your own computer)',
  };
  // One local instance per app: its data volume is per app, and two containers on one state directory fight over
  // locks. Checked against Badgr's records first, then against Docker for containers started by other means.
  claimApp(record, stateFile, { ignoreModel: true }); // throws DUPLICATE before anything is started
  for (const p of template.persistence) {
    if (await docker.volumeInUse(volumeName(template.id, p.name))) {
      removeApp(id, stateFile);
      throw new AppsError('VOLUME_IN_USE', `Another container is already using the saved data for ${template.name} (${volumeName(template.id, p.name)}). Stop or remove it first so two copies never share one state directory.`);
    }
  }

  // A first deployment creates the volumes, so a failed first start removes them again. Volumes that already
  // held data from an earlier deployment are never removed by a failure.
  let hadData = false;
  for (const p of template.persistence) hadData ||= await docker.volumeExists(volumeName(template.id, p.name));
  const secrets = {};
  const entries = [];
  for (const s of template.secrets) {
    secrets[s.env] = randomBytes(24).toString('hex');
    entries.push([s.env, secrets[s.env]]);
  }
  for (const s of plan.hostSecrets) entries.push([s.env, s.value]);
  const file = secretsPath(id, dir);
  mkdirSync(join(dir, id), { recursive: true, mode: 0o700 });
  writeFileSync(file, envFileText(entries), { mode: 0o600 });
  chmodSync(file, 0o600);

  const started = await docker.run(buildRunArgs(template, plan, { id, envFile: file }));
  if (!started.ok) {
    await failCleanup({ docker, id, template, removeData: !hadData, stateFile, dir });
    throw new AppsError('START_FAILED', `Docker could not start ${template.name}: ${redactText(started.error, entries.map((e) => e[1]))}`);
  }

  const ready = await waitReady({ template, plan, secrets, probe, sleep, now });
  if (ready.ok && template.model.kind === 'optional' && plan.model) {
    const pulled = await docker.exec(containerName(id), ['ollama', 'pull', plan.model]);
    if (!pulled.ok) ready.ok = false, ready.reason = `could not download model ${plan.model}`;
  }
  if (!ready.ok) {
    const logs = await docker.logs(containerName(id), 40);
    await failCleanup({ docker, id, template, removeData: !hadData, stateFile, dir });
    const shown = redactText(logs.text, entries.map((e) => e[1]));
    const cause = diagnoseLogs(shown);
    throw new AppsError('NOT_READY', `${template.name} ${ready.reason}. The container was removed.${cause ? `\n${cause}` : ''}\nLast log lines:\n${shown}`);
  }
  updateApp(id, { state: 'running' }, stateFile);
  return { id, url: record.url, credentialsFile: entries.length ? file : null, credentialNames: entries.map((e) => e[0]), warnings: plan.warnings, loginUser: template.loginUser ?? null };
}

export async function stopLocal(app, { docker, stateFile }) {
  const ok = await docker.stop(app.container);
  if (!ok) throw new AppsError('STOP_FAILED', `Docker could not stop ${app.container}. Check it with: docker ps -a`);
  updateApp(app.id, { state: 'stopped' }, stateFile);
}

export async function startLocal(template, app, deps) {
  const { docker, probe = httpProbe, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, dir = APPS_DIR, stateFile } = deps;
  const st = await docker.state(app.container);
  if (st === 'missing') {
    throw new AppsError('CONTAINER_MISSING', `The container for ${app.id} no longer exists. Your data volumes are kept. Remove the record with: badgr apps down ${app.id}, then deploy again.`);
  }
  if (st !== 'running' && !(await docker.start(app.container))) {
    throw new AppsError('START_FAILED', `Docker could not start ${app.container}.`);
  }
  const secrets = Object.fromEntries(readSecretValues(app.id, dir).map((v, i) => [template.secrets[i]?.env, v]));
  const plan = { hostPort: app.port, model: app.model };
  const ready = await waitReady({ template, plan, secrets, probe, sleep, now });
  if (!ready.ok) throw new AppsError('NOT_READY', `${template.name} ${ready.reason}. See: badgr apps logs ${app.id}`);
  updateApp(app.id, { state: 'running' }, stateFile);
}

/**
 * Remove the container. Data volumes are kept unless the caller already obtained the separate, explicit
 * confirmation and passes deleteData: true.
 */
export async function downLocal(template, app, { docker, dir = APPS_DIR, stateFile, deleteData = false }) {
  if (!(await docker.remove(app.container))) {
    throw new AppsError('DOWN_FAILED', `Docker could not remove ${app.container}. Nothing was changed in your records.`);
  }
  rmSync(join(dir, app.id), { recursive: true, force: true });
  if (deleteData) for (const p of template.persistence) await docker.removeVolume(volumeName(template.id, p.name));
  removeApp(app.id, stateFile);
  return { dataDeleted: deleteData, volumes: template.persistence.map((p) => volumeName(template.id, p.name)) };
}

export async function logsLocal(app, { docker, dir = APPS_DIR, tail = 200 }) {
  const r = await docker.logs(app.container, tail);
  if (!r.ok) throw new AppsError('LOGS_FAILED', `Could not read logs for ${app.container}: ${r.error}`);
  return redactText(r.text, readSecretValues(app.id, dir));
}

/** Live check that a running app really answers, using the shared health probe (gpuDoctor/healthCheck.js). */
export async function healthLocal(template, app, { health = checkHealth } = {}) {
  const readiness = template.runtime.readiness;
  const res = await health(`http://127.0.0.1:${app.port}${readiness.path}`, { timeoutMs: 4000 });
  const answered = res.reachable && (readiness.acceptAnyStatus ? res.status < 500 : res.ready);
  return answered ? { healthy: true, detail: `answered in ${res.latencyMs} ms` } : { healthy: false, detail: res.error || `HTTP ${res.status}` };
}

export { findApp };
