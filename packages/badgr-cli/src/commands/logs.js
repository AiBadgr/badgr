import { findDeployment, listDeployments } from '../store.js';
import { ensureLoggedInReady, withReauthRetry } from '../onboarding.js';
import { getDeploymentLogs, callApi } from '../api.js';
import { isMetaLogLine, isErrorLogLine, expandOutputLine } from '../deploymentLog.js';

const TERMINAL_STATUSES = new Set(['succeeded', 'completed', 'failed', 'stopped', 'terminated']);
const FOLLOW_POLL_MS = 3000;

export async function logsCommand(config, args, chalk) {
  const idOrName = args.find(a => !a.startsWith('--'));
  const follow   = args.includes('--follow') || args.includes('-f');

  config = await ensureLoggedInReady(config, chalk);

  if (!idOrName) {
    const deps = listDeployments();
    if (deps.length === 0) {
      console.log(chalk.dim('\n  No active deployments. Run `badgr status` first.\n'));
      return;
    }
    console.log(chalk.bold('\n📋 Active deployments:\n'));
    deps.forEach(d => console.log(`  ${chalk.cyan(d.name)}  (${d.id})`));
    console.log(chalk.dim('\n  Usage: badgr logs <name|id> [--follow]\n'));
    return;
  }

  // Resolve local name → deployment ID
  const localDep = findDeployment(idOrName);
  const deploymentId = localDep?.id ?? idOrName;

  console.log(chalk.bold(`\n📋 Logs: ${localDep?.name ?? deploymentId}\n`));

  // Fetch and print initial batch of logs.
  const seen = new Set();
  try {
    const { config: refreshed, result: data } = await withReauthRetry(
      config, chalk, cfg => getDeploymentLogs(cfg, deploymentId),
    );
    config = refreshed;
    const lines = data?.logs ?? [];
    if (lines.length === 0 && !follow) {
      console.log(chalk.dim('  No log lines available yet.\n'));
    } else {
      for (const line of lines) {
        seen.add(line);
        if (!isMetaLogLine(line)) for (const l of expandOutputLine(line)) console.log(`  ${chalk.dim(l)}`);
      }
    }
  } catch (err) {
    console.log(chalk.yellow(`  Could not fetch logs: ${err.message}`));
    if (localDep) {
      console.log(chalk.dim(`\n  GPU: ${localDep.gpu}  Type: ${localDep.type}`));
      console.log(chalk.dim(`  Endpoint: ${localDep.endpointUrl}`));
    }
    if (!follow) { console.log(); return; }
  }

  if (!follow) { console.log(); return; }

  // --follow: poll until the deployment reaches a terminal state.
  console.log(chalk.dim('  (following — Ctrl+C to stop)\n'));

  let stopping = false;
  process.once('SIGINT', () => { stopping = true; });

  while (!stopping) {
    await new Promise(r => setTimeout(r, FOLLOW_POLL_MS));
    if (stopping) break;

    let status = null;
    try {
      const { config: refreshed, result: dep } = await withReauthRetry(
        config, chalk,
        cfg => callApi(`/deployments/${deploymentId}`, { apiKey: cfg.apiKey, baseUrl: cfg.baseUrl }),
      );
      config = refreshed;
      status = dep?.status ?? null;
    } catch (err) {
      // withReauthRetry already attempted exactly one bounded reauth for a
      // 401/403 -- if it still failed, don't loop forever pretending to
      // follow: fail visibly instead of looking silently hung.
      if (err.httpStatus === 401 || err.httpStatus === 403) {
        console.error(chalk.red(`\n  ✗ AUTH_FAILED: ${err.message}\n`));
        process.exitCode = 1;
        return;
      }
      // network blip -- keep following
    }

    try {
      const { config: refreshed, result: data } = await withReauthRetry(
        config, chalk, cfg => getDeploymentLogs(cfg, deploymentId),
      );
      config = refreshed;
      for (const line of (data?.logs ?? [])) {
        if (seen.has(line)) continue;
        seen.add(line);
        if (!isMetaLogLine(line)) {
          for (const l of expandOutputLine(line)) console.log(`  ${isErrorLogLine(line) ? chalk.red(l) : chalk.dim(l)}`);
        }
      }
    } catch (err) {
      if (err.httpStatus === 401 || err.httpStatus === 403) {
        console.error(chalk.red(`\n  ✗ AUTH_FAILED: ${err.message}\n`));
        process.exitCode = 1;
        return;
      }
      // logs endpoint temporarily unavailable
    }

    if (status && TERMINAL_STATUSES.has(status)) {
      console.log(chalk.dim(`\n  Job ${status}. No more logs.\n`));
      break;
    }
  }

  console.log();
}
