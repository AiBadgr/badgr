import { ensureBadgrReady, withReauthRetry } from '../onboarding.js';
import { findDeployment, addDeployment, addReceipt, generateReceiptId } from '../store.js';
import { rerunDeployment } from '../api.js';

/**
 * badgr rerun <deployment-id|name>
 *
 * Replays a previous job or endpoint with its exact original spec — same
 * image, command, env vars, GPU, and cost/runtime caps. Works for one-off
 * jobs (unlike `badgr restart`, which is endpoint-only) and never tears
 * down the source deployment. Always creates a new deployment_id.
 */
export async function rerunCommand(config, args, chalk) {
  const idOrName = args.find(a => !a.startsWith('--'));

  if (!idOrName) {
    console.error(chalk.red('Usage: badgr rerun <deployment-id|name>'));
    return;
  }

  config = await ensureBadgrReady(config, chalk);

  const localDep     = findDeployment(idOrName);
  const deploymentId = localDep?.id ?? idOrName;

  process.stdout.write(chalk.dim(`  Replaying ${deploymentId}...`));

  let dep;
  try {
    const refreshed = await withReauthRetry(config, chalk, cfg => rerunDeployment(cfg, deploymentId));
    config = refreshed.config;
    dep = refreshed.result;
  } catch (err) {
    process.stdout.write('\n');
    console.error(chalk.red(`\n  ✗ Could not rerun deployment: ${err.message}\n`));
    process.exitCode = 1;
    return;
  }

  process.stdout.write('\n');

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
    action:       'badgr rerun',
    deploymentId: dep.deployment_id,
    gpu:          dep.gpu_type,
    status:       dep.status,
    rerunOf:      deploymentId,
    createdAt:    new Date().toISOString(),
  });

  const endpointUrl = dep.endpoint_url || dep.openai_base_url;
  console.log(chalk.green('\n  ✓ Rerun submitted\n'));
  console.log(`  ${chalk.bold('Replayed from:')}  ${chalk.dim(deploymentId)}`);
  console.log(`  ${chalk.bold('New deployment:')} ${chalk.cyan(dep.deployment_id)}`);
  if (endpointUrl) console.log(`  ${chalk.bold('Base URL:')}        ${chalk.cyan(endpointUrl)}`);
  console.log(`  ${chalk.bold('Status:')}          badgr status ${dep.deployment_id}`);
  console.log(`  ${chalk.bold('Logs:')}            badgr logs ${dep.deployment_id}`);
  console.log();
}
