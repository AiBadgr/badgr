import { terminateDeployment } from './api.js';

/** An endpoint key was asked for and the server did not apply it: stop the deployment rather than leave it open. */
export async function stopUnkeyedDeployment(config, deploymentId, chalk) {
  process.exitCode = 1;
  console.error(chalk.red('\n  ✗ The server did not apply the endpoint key, so anyone with the address could use this endpoint. Stopping it.'));
  try {
    await terminateDeployment(config, deploymentId);
    console.error(chalk.dim(`  Stopped ${deploymentId}.\n`));
  } catch (err) {
    console.error(chalk.yellow(`  Could not stop it (${err.message}). Run now: badgr down ${deploymentId}\n`));
  }
}
