import { ensureBadgrReady, withReauthRetry } from '../onboarding.js';
import { findDeployment, removeDeployment, addDeployment, addReceipt, generateReceiptId } from '../store.js';
import { callApi, restartDeployment, isClientTimeout, recoverTimedOutLaunch } from '../api.js';

/**
 * Whether a deployment name is the restarted service's. A user-chosen name is kept across a restart, but the
 * generated default is `<gpu>-<last 6 of the id>` and so changes with the new id: match on its prefix instead.
 */
export function restartedNameMatcher(oldName, oldId) {
  if (!oldName) return () => true;
  const suffix = String(oldId).replace(/^dep-/, '').slice(-6);
  if (oldName.endsWith(`-${suffix}`)) {
    const prefix = oldName.slice(0, -suffix.length - 1);
    return (name) => typeof name === 'string' && name.startsWith(`${prefix}-`) && /-[0-9a-f]{6}$/.test(name);
  }
  return (name) => name === oldName;
}

/**
 * badgr restart <deployment-id|name>
 *
 * Tears down the current pod and relaunches an endpoint with the same
 * config (GPU, model, price/cost/runtime caps, endpoint API key). Returns
 * a *new* deployment_id and endpoint_url — the old pod's IP is gone.
 */
export async function restartCommand(config, args, chalk) {
  const idOrName = args.find(a => !a.startsWith('--'));

  if (!idOrName) {
    console.error(chalk.red('Usage: badgr restart <deployment-id|name>'));
    return;
  }

  config = await ensureBadgrReady(config, chalk);

  const localDep     = findDeployment(idOrName);
  const deploymentId = localDep?.id ?? idOrName;

  process.stdout.write(chalk.dim(`  Restarting ${deploymentId}...`));

  // The relaunch is one synchronous call that can outlast the CLI's wait while the backend carries on, and the new
  // deployment keeps the old one's name: note the name first so a timed-out call can be matched to it afterwards.
  let oldName = localDep?.name ?? null;
  if (!oldName) {
    try {
      oldName = (await callApi(`/deployments/${deploymentId}`, { apiKey: config.apiKey, baseUrl: config.baseUrl, timeoutMs: 10_000 }))?.name ?? null;
    } catch { /* matched by launch time alone below */ }
  }
  const startedMs = Date.now();

  let dep;
  let adopted = false;
  try {
    const refreshed = await withReauthRetry(config, chalk, cfg => restartDeployment(cfg, deploymentId));
    config = refreshed.config;
    dep = refreshed.result;
  } catch (err) {
    if (isClientTimeout(err)) {
      const sameService = restartedNameMatcher(oldName, deploymentId);
      let recovered = null;
      // The backend may not have recorded the new deployment yet when the CLI gives up, so look a few times.
      for (let attempt = 0; attempt < 5 && !recovered; attempt++) {
        if (attempt > 0) await new Promise(r => setTimeout(r, 2000));
        recovered = await recoverTimedOutLaunch(
          config, startedMs, d => d.deployment_id !== deploymentId && sameService(d.name),
        );
      }
      if (recovered) {
        dep = recovered;
        adopted = true;
      }
    }
    if (!dep) {
      process.stdout.write('\n');
      console.error(chalk.red(`\n  ✗ Could not restart deployment: ${err.message}\n`));
      process.exitCode = 1;
      return;
    }
  }

  process.stdout.write('\n');

  removeDeployment(idOrName);
  addDeployment({
    id:          dep.deployment_id,
    name:        dep.name,
    type:        dep.workload_type,
    model:       dep.model,
    gpu:         dep.gpu_type,
    count:       dep.gpu_count,
    status:      dep.status,
    endpointUrl: dep.endpoint_url || dep.openai_base_url,
    receiptId:   dep.receipt_id,
    createdAt:   new Date().toISOString(),
    costPerHour: dep.cost_per_hour || 0,
    providerRoute: dep.provider ?? null,
    tier:          dep.tier ?? null,
    // The key is unchanged by a restart, so the copy kept on this machine still applies to the new deployment.
    ...(localDep?.endpointKey ? { endpointKey: localDep.endpointKey } : {}),
  });

  const rcptId = dep.receipt_id || generateReceiptId();
  addReceipt({
    receiptId:    rcptId,
    action:       'badgr restart',
    deploymentId: dep.deployment_id,
    gpu:          dep.gpu_type,
    status:       dep.status,
    createdAt:    new Date().toISOString(),
  });

  const endpointUrl = dep.endpoint_url || dep.openai_base_url;
  console.log(chalk.green(adopted
    ? '\n  ✓ Restarted. It is still starting on the server; check progress with badgr status.\n'
    : '\n  ✓ Restarted\n'));
  console.log(`  ${chalk.bold('New deployment:')} ${chalk.cyan(dep.deployment_id)}`);
  if (endpointUrl) console.log(`  ${chalk.bold('New base URL:')}   ${chalk.cyan(endpointUrl)}`);
  console.log(chalk.dim('  Old endpoint URL is gone — update any client pointed at it.'));
  console.log(chalk.dim('  Your endpoint API key is unchanged — no need to re-issue it.'));
  console.log(`  ${chalk.bold('Status:')}         badgr status ${dep.deployment_id}`);
  console.log();
}
