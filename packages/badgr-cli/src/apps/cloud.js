/**
 * Badgr Apps: cloud target. A thin layer over the existing CLI commands, not a second launch engine.
 *
 *  - launch:  the existing `badgr serve` command (serveCommand) does provisioning, readiness, failure teardown,
 *             timeout recovery, the local deployment store and receipts. This file only turns an app into serve
 *             arguments (using the catalog's own ComfyUI template flags), shows the price and asks to confirm.
 *  - payment: login and funding are the existing ensureBadgrReady (done by the caller), the spending limit is the
 *             existing --max-cost contract with the existing computed default, and the server-side duplicate guard
 *             is left on (this file never forwards --yes to serve, where it means "allow a duplicate").
 *  - manage:  stop and down are `badgr down`, start is `badgr restart`, logs are `badgr logs`.
 */
import { buildTemplateFlags, TEMPLATE_MAP } from '../catalog.js';
import { computeDefaultMaxCost } from '../costDefaults.js';
import { AppsError, estimateVramGb } from './plan.js';
import { claimApp, ownerOf, removeApp, updateApp } from './state.js';

export const MIN_COST_LIMIT_USD = 1;
export const MAX_COST_LIMIT_USD = 100;
export const IDLE_TIMEOUT_MINUTES = 30;
const MIN_BILLABLE_MINUTES = 15;

/** (limit) or an AppsError. Rejects missing, non-numeric, NaN, out-of-range values. */
export function validateCostLimit(value) {
  if (typeof value === 'boolean') throw new AppsError('LIMIT_INVALID', 'The spending limit must be a number, for example --max-cost 5.');
  const n = Number(value);
  if (!Number.isFinite(n)) throw new AppsError('LIMIT_INVALID', 'The spending limit must be a number, for example --max-cost 5.');
  if (n < MIN_COST_LIMIT_USD) throw new AppsError('LIMIT_INVALID', `The spending limit must be at least $${MIN_COST_LIMIT_USD.toFixed(2)}.`);
  if (n > MAX_COST_LIMIT_USD) throw new AppsError('LIMIT_INVALID', `The spending limit cannot be more than $${MAX_COST_LIMIT_USD.toFixed(2)}.`);
  return Math.round(n * 100) / 100;
}

/** GPU class to price against, from the template floor and the model estimate. One GPU only. */
export function pickGpuTier(template, plan) {
  const need = Math.max(template.resources.minVramGb ?? 0, plan.minVram ?? 0, plan.model ? estimateVramGb(plan.model) ?? 0 : 0);
  if (need > 80) {
    throw new AppsError('MODEL_TOO_LARGE', `${plan.model} needs about ${need} GB of GPU memory, more than one hosted GPU offers. Choose a smaller or quantized model. Nothing was started and nothing was charged.`);
  }
  const gpu = need <= 24 ? 'RTX_4090' : need <= 48 ? 'L40S' : 'A100';
  return { gpu, minVram: need };
}

/**
 * Arguments for the existing `badgr serve` command. ComfyUI uses the catalog's own template flags, vLLM is a plain
 * model serve, Ollama uses serve's managed runtime. A GPU is named only when the user raised --min-vram, otherwise
 * serve picks it itself exactly as it does for `badgr serve`.
 */
export function buildServeArgs(template, plan, { maxCost, region, gpu }) {
  const startup = Math.min(60, template.runtime.startupTimeoutMinutes);
  const env = Object.fromEntries(plan.hostSecrets.map((s) => [s.env, s.value]));
  const explicitGpu = plan.minVram ? gpu : undefined;
  if (template.id === 'comfyui') {
    return buildTemplateFlags(TEMPLATE_MAP.comfyui, {
      gpu: explicitGpu, region, maxCost, name: template.id, idleTimeout: IDLE_TIMEOUT_MINUTES, startupTimeout: startup,
      minDiskGb: template.resources.diskGb, env,
    });
  }
  const args = [plan.model];
  if (template.id === 'ollama') args.push('--runtime', 'ollama');
  args.push('--max-cost', String(maxCost), '--idle-timeout', String(IDLE_TIMEOUT_MINUTES), '--startup-timeout', String(startup), '--name', template.id);
  if (region) args.push('--region', region);
  if (explicitGpu) args.push('--gpu', explicitGpu);
  if (template.id !== 'ollama') for (const [k, v] of Object.entries(env)) args.push('--env', `${k}=${v}`);
  return args;
}

/**
 * Run an existing command that reports failure through process.exitCode and printed messages. Returns whether it
 * succeeded and leaves the caller's own exit code alone when it did.
 */
async function runExisting(fn) {
  const previous = process.exitCode;
  process.exitCode = undefined;
  try {
    await fn();
    return !process.exitCode;
  } finally {
    if (!process.exitCode) process.exitCode = previous;
  }
}

function assertOwner(config, app) {
  if (app.target !== 'cloud') throw new AppsError('NOT_CLOUD', `${app.id} is a local app. Use the local commands for it.`);
  if (!config?.apiKey) throw new AppsError('LOGIN_REQUIRED', 'This cloud app belongs to a Badgr account. Run: badgr login');
  if (app.owner && app.owner !== ownerOf(config.apiKey)) {
    throw new AppsError('NOT_OWNER', `${app.id} belongs to a different Badgr account. Log in with that account to manage it.`);
  }
}

const depId = (app) => app.deploymentId || app.id;

export async function deployCloud(config, template, plan, opts, deps) {
  const { api, serve, listLocal, chalk, confirm, stateFile, out = () => {}, isInteractive = false, now = Date.now } = deps;
  if (!config?.apiKey) throw new AppsError('LOGIN_REQUIRED', 'Cloud deployments need a Badgr account. Run: badgr login. Nothing was started.');

  const { gpu, minVram } = pickGpuTier(template, plan);
  let maxCost;
  let defaulted = false;
  if (opts.maxCost === undefined || opts.maxCost === null) {
    maxCost = computeDefaultMaxCost({ gpuTier: gpu, maxRuntimeMinutes: 60 });
    defaulted = true;
  } else {
    maxCost = validateCostLimit(opts.maxCost);
  }

  // Price first. If it cannot be verified, nothing is created.
  let rate = null;
  try {
    const preview = await api.getCapacityPreview(config, { gpu, region: opts.region });
    const first = (preview?.routes ?? preview?.matches ?? []).find((r) => Number(r.price_per_hour ?? r.price) > 0);
    rate = first ? Number(first.price_per_hour ?? first.price) : null;
  } catch { rate = null; }
  if (!rate) {
    throw new AppsError('PRICING_UNVERIFIED', `Could not confirm a price or available capacity for ${template.name}. Nothing was started and nothing was charged. Try again later, or check: badgr capacity`);
  }
  if (rate * (MIN_BILLABLE_MINUTES / 60) > maxCost) {
    throw new AppsError('LIMIT_TOO_LOW', `The spending limit $${maxCost.toFixed(2)} is too low for ${template.name} at about $${rate.toFixed(2)}/hour. Raise it with --max-cost. Nothing was started and nothing was charged.`);
  }
  out(`  ${template.name} ${template.version} on Badgr cloud (GPU)`);
  out(`  Estimated rate: about $${rate.toFixed(2)}/hour while it runs`);
  out(`  Spending limit: $${maxCost.toFixed(2)}${defaulted ? ' (default)' : ''}, about ${(maxCost / rate).toFixed(1)} hours. It stops itself when the limit is reached.`);
  out('  Cloud app data is not kept after you stop it.');

  if (!opts.yes) {
    if (!isInteractive || !confirm) {
      throw new AppsError('CONFIRMATION_REQUIRED', 'This will create a paid cloud resource. Run it in a terminal to confirm, or add --yes to confirm in advance. Nothing was started.');
    }
    if (!(await confirm(`Start ${template.name} on Badgr cloud at about $${rate.toFixed(2)}/hour?`))) {
      throw new AppsError('CANCELLED', 'Cancelled. Nothing was started and nothing was charged.');
    }
  }

  // Duplicate protection: a local claim before anything is created, plus the server's own guard inside serve.
  const pendingId = `pending-${now().toString(36)}`;
  claimApp({
    id: pendingId, app: template.id, version: template.version, target: 'cloud', state: 'deploying', model: plan.model ?? null,
    owner: ownerOf(config.apiKey), maxCostUsd: maxCost, ratePerHour: rate, createdAt: new Date(now()).toISOString(),
    billing: 'Badgr cloud, metered',
  }, stateFile);

  // The existing serve command does the rest. Its own --yes means "allow a duplicate", so ours is never forwarded.
  const known = new Set(listLocal().map((d) => d.id));
  const ok = await runExisting(() => serve(config, buildServeArgs(template, plan, { maxCost, region: opts.region, gpu }), chalk));
  const created = listLocal().find((d) => !known.has(d.id));

  if (!ok || !created) {
    if (created) {
      // Something was created but serve did not finish: keep it visible so it can be stopped.
      updateApp(pendingId, { id: created.id, deploymentId: created.id, state: 'unverified', url: created.endpointUrl ?? null }, stateFile);
    } else {
      removeApp(pendingId, stateFile);
    }
    throw new AppsError('SERVE_FAILED', `${template.name} did not finish starting on Badgr cloud. The details are above. Run: badgr status, and stop anything running with: badgr down <deployment-id>. Do not assume nothing is running.`);
  }
  // Browsers only treat https pages as a secure context, and an http endpoint would send the key in clear text.
  if (!created.endpointUrl || !/^https:\/\//i.test(created.endpointUrl)) {
    const stopped = await runExisting(() => deps.down(config, [created.id], chalk));
    if (stopped) removeApp(pendingId, stateFile);
    else updateApp(pendingId, { id: created.id, deploymentId: created.id, state: 'teardown_unconfirmed' }, stateFile);
    throw new AppsError('NOT_HTTPS', `${template.name} did not get an HTTPS address, so it was not exposed. ${stopped ? 'The deployment was stopped.' : `Teardown could not be confirmed. Run: badgr down ${created.id}`}`);
  }
  updateApp(pendingId, { id: created.id, deploymentId: created.id, state: 'running', url: created.endpointUrl }, stateFile);
  return { id: created.id, url: created.endpointUrl, ratePerHour: rate, maxCostUsd: maxCost };
}

export async function stopCloud(config, app, deps) {
  assertOwner(config, app);
  if (!(await runExisting(() => deps.down(config, [depId(app)], deps.chalk)))) {
    throw new AppsError('STOP_FAILED', `Stopping ${app.id} did not complete. The details are above. Check with: badgr status`);
  }
  updateApp(app.id, { state: 'stopped' }, deps.stateFile);
}

export async function downCloud(config, app, deps) {
  assertOwner(config, app);
  if (!(await runExisting(() => deps.down(config, [depId(app)], deps.chalk)))) {
    throw new AppsError('DOWN_FAILED', `Removing ${app.id} did not complete. The record was kept so you can retry. Check with: badgr status`);
  }
  removeApp(app.id, deps.stateFile);
}

export async function startCloud(config, app, deps) {
  assertOwner(config, app);
  // Never relaunch something that is already running: that would bill a second copy.
  const current = await deps.api.getDeployment(config, depId(app)).catch(() => null);
  if (current && ['running', 'provisioning', 'starting', 'ready', 'verified'].includes(current.status)) {
    throw new AppsError('ALREADY_RUNNING', `${app.id} is already ${current.status}. Nothing was changed.`);
  }
  const known = new Set(deps.listLocal().map((d) => d.id));
  if (!(await runExisting(() => deps.restart(config, [depId(app)], deps.chalk)))) {
    throw new AppsError('START_FAILED', `Starting ${app.id} did not complete. The details are above. Check with: badgr status`);
  }
  // A restart returns a new deployment id and address.
  const fresh = deps.listLocal().find((d) => !known.has(d.id));
  const next = fresh ? { id: fresh.id, deploymentId: fresh.id, url: fresh.endpointUrl ?? app.url } : { url: app.url };
  updateApp(app.id, { ...next, state: 'running' }, deps.stateFile);
  return { id: next.id ?? app.id, url: next.url };
}

export async function logsCloud(config, app, deps, { follow = false } = {}) {
  assertOwner(config, app);
  await deps.logs(config, [depId(app), ...(follow ? ['--follow'] : [])], deps.chalk);
}

export async function statusCloud(config, app, { api }) {
  assertOwner(config, app);
  return api.getDeployment(config, depId(app));
}
