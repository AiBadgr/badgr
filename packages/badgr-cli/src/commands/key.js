import { ensureBadgrReady, withReauthRetry } from '../onboarding.js';
import { findDeployment, removeDeployment, addDeployment } from '../store.js';
import { getEndpointKey, rotateEndpointKey } from '../api.js';

/**
 * badgr key <deployment-id|name> [--rotate]
 *
 * Prints the endpoint key of a serve. Only the key goes to stdout, so `KEY=$(badgr key <id>)` works; it is never
 * written to logs or receipts. The key saved on this machine at launch is used when there is one; otherwise the
 * backend returns the owner's key from its encrypted copy (the retrieval is audited), so a detached launch or
 * another machine can still get it. `--rotate` issues a new key: the service is relaunched with it under a new
 * deployment id and the old service, and so the old key, is torn down.
 */
export async function keyCommand(config, args, chalk) {
  const idOrName = args.find(a => !a.startsWith('--'));
  if (!idOrName) {
    console.error(chalk.red('Usage: badgr key <deployment-id|name> [--rotate]'));
    process.exitCode = 1;
    return;
  }
  const rotate = args.includes('--rotate');
  const dep = findDeployment(idOrName);
  if (!rotate && dep?.endpointKey) {
    console.log(dep.endpointKey);
    return;
  }
  if (!config?.apiKey) {
    console.error(chalk.red(`  No endpoint key is saved for ${idOrName} on this machine, and you are not logged in.`));
    process.exitCode = 1;
    return;
  }
  config = await ensureBadgrReady(config, chalk);
  const deploymentId = dep?.id ?? idOrName;
  try {
    if (rotate) {
      const { result: next } = await withReauthRetry(config, chalk, cfg => rotateEndpointKey(cfg, deploymentId));
      removeDeployment(idOrName);
      addDeployment({
        id: next.deployment_id, name: next.name, type: next.workload_type, model: next.model, gpu: next.gpu_type,
        count: next.gpu_count, status: next.status, endpointUrl: next.endpoint_url || next.openai_base_url,
        receiptId: next.receipt_id, createdAt: new Date().toISOString(), costPerHour: next.cost_per_hour || 0,
        endpointKey: next.endpoint_api_key,
      });
      console.error(chalk.dim(`  New deployment ${next.deployment_id}. The old key no longer works.`));
      console.log(next.endpoint_api_key);
      return;
    }
    const { result } = await withReauthRetry(config, chalk, cfg => getEndpointKey(cfg, deploymentId));
    console.log(result.endpoint_api_key);
  } catch (err) {
    console.error(chalk.red(`  ${rotate ? 'Could not rotate' : 'No retrievable endpoint key for'} ${idOrName}: ${err.message}`));
    if (!rotate) console.error(chalk.dim(`  Issue a new one with: badgr key ${idOrName} --rotate`));
    process.exitCode = 1;
  }
}
