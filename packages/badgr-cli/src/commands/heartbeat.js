import { ensureLoggedInReady, withReauthRetry } from '../onboarding.js';
import { findDeployment } from '../store.js';
import { heartbeatDeployment } from '../api.js';

/**
 * badgr heartbeat <deployment-id|name>
 *
 * Resets an endpoint's idle-timeout clock. Badgr doesn't proxy inference
 * traffic, so if you set --idle-timeout on `badgr serve`, call this on
 * each real request (or wire it into your own client) — otherwise the
 * endpoint is torn down once idle_timeout_minutes elapses, even if it's
 * still reachable.
 */
export async function heartbeatCommand(config, args, chalk) {
  const idOrName = args.find(a => !a.startsWith('--'));

  if (!idOrName) {
    console.error(chalk.red('Usage: badgr heartbeat <deployment-id|name>'));
    console.error(chalk.dim('       Resets the idle-timeout clock for an endpoint launched with --idle-timeout.'));
    return;
  }

  config = await ensureLoggedInReady(config, chalk);

  const localDep     = findDeployment(idOrName);
  const deploymentId = localDep?.id ?? idOrName;

  try {
    const { result } = await withReauthRetry(config, chalk, cfg => heartbeatDeployment(cfg, deploymentId));
    console.log(chalk.green(`  ✓ Heartbeat recorded for ${deploymentId}`));
    if (result.last_activity_at) {
      console.log(chalk.dim(`    last_activity_at: ${new Date(result.last_activity_at * 1000).toISOString()}`));
    }
  } catch (err) {
    console.error(chalk.red(`  ✗ Could not send heartbeat: ${err.message}`));
    process.exitCode = 1;
  }
}
