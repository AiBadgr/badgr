import { ensureBadgrReady, withReauthRetry } from '../onboarding.js';
import { findDeployment, removeDeployment, addDeployment, addReceipt, generateReceiptId } from '../store.js';
import { restartDeployment } from '../api.js';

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

  let dep;
  try {
    const refreshed = await withReauthRetry(config, chalk, cfg => restartDeployment(cfg, deploymentId));
    config = refreshed.config;
    dep = refreshed.result;
  } catch (err) {
    process.stdout.write('\n');
    console.error(chalk.red(`\n  ✗ Could not restart deployment: ${err.message}\n`));
    process.exitCode = 1;
    return;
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
  console.log(chalk.green('\n  ✓ Restarted\n'));
  console.log(`  ${chalk.bold('New deployment:')} ${chalk.cyan(dep.deployment_id)}`);
  if (endpointUrl) console.log(`  ${chalk.bold('New base URL:')}   ${chalk.cyan(endpointUrl)}`);
  console.log(chalk.dim('  Old endpoint URL is gone — update any client pointed at it.'));
  console.log(chalk.dim('  Your endpoint API key is unchanged — no need to re-issue it.'));
  console.log(`  ${chalk.bold('Status:')}         badgr status ${dep.deployment_id}`);
  console.log();
}
