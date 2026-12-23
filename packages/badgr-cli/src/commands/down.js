import { ensureLoggedInReady, withReauthRetry } from '../onboarding.js';
import { findDeployment, removeDeployment, addReceipt, generateReceiptId } from '../store.js';
import { callApi, terminateDeployment, listDeployments } from '../api.js';
import { notebookStopLines } from './notebook.js';

function formatRuntime(minutes) {
  if (minutes < 60) return `${minutes}m`;
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  if (days > 0) return `${days}d ${hours}h ${mins}m`;
  return `${hours}h ${mins}m`;
}

// A stop that is still finishing on the server (a slow teardown, or a retried request that lost the race to the first one)
// answers before the provider has confirmed. Read it again for a while; only 'ok' is ever reported as stopped.
export async function waitForTeardown(config, deploymentId, dep, {
  read = (cfg, id) => callApi(`/deployments/${id}`, { method: 'GET', apiKey: cfg.apiKey, baseUrl: cfg.baseUrl, timeoutMs: 20_000 }),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), attempts = 20,
} = {}) {
  let current = dep;
  for (let i = 0; i < attempts && current.teardown_ok !== 'ok' && current.teardown_ok !== 'failed'; i++) {
    await sleep(3000);
    try { current = await read(config, deploymentId); } catch { /* try again */ }
  }
  return current;
}

export async function downCommand(config, args, chalk) {
  const hasAll   = args.includes('--all');
  const hasYes   = args.includes('--yes') || args.includes('-y');
  const isAdmin  = args.includes('--admin');

  if (hasAll) {
    return _downAll(config, chalk, hasYes);
  }

  const idOrName = args.find(a => !a.startsWith('--'));

  if (!idOrName) {
    console.error(chalk.red('Usage: badgr down <deployment-id|name>'));
    console.error(chalk.dim('       badgr down --all              stop everything in your own account'));
    console.error(chalk.dim('       badgr down --all --yes        stop everything without confirmation'));
    console.error(chalk.dim('       badgr down <id> --admin       admin-only: stop any account\'s deployment'));
    return;
  }

  config = await ensureLoggedInReady(config, chalk);

  // --admin bypasses per-user ownership (gated server-side by an internal
  // admin allowlist) so a deployment found via `badgr status --admin`
  // (owned by a different account) can actually be stopped. Local name
  // lookup only applies to the caller's own deployments, so it's skipped
  // here -- an admin shutdown always targets a real deployment_id from
  // `badgr status --admin`. See ../admin.js for why this is a separate,
  // never-publicly-exported module.
  if (isAdmin) {
    let adminTerminateDeployment;
    try {
      ({ adminTerminateDeployment } = await import('../admin.js')); // oss-safe: guarded by try/catch, no-ops when admin.js is absent from a public export
    } catch {
      console.error(chalk.red('\n  Admin mode is not available in this build.\n'));
      process.exitCode = 1;
      return;
    }
    process.stdout.write(chalk.dim(`  [admin] Stopping ${idOrName}...`));
    try {
      const refreshed = await withReauthRetry(config, chalk, cfg => adminTerminateDeployment(cfg, idOrName));
      config = refreshed.config;
      const dep = refreshed.result;
      process.stdout.write('\n');
      const teardownConfirmed = dep.teardown_ok === 'ok';
      if (teardownConfirmed) {
        console.log(chalk.green('\n✓ Stopped'));
        console.log(chalk.green(`  Billing ended for ${dep.user_email || dep.user_id || 'owner'}\n`));
      } else {
        console.log(chalk.yellow('\n⚠ Stop requested but not confirmed'));
        console.log(chalk.yellow(`  Resource may still be billing — retry \`badgr down ${idOrName} --admin\`\n`));
        process.exitCode = 1;
      }
    } catch (err) {
      process.stdout.write('\n');
      console.error(chalk.red(`\n  ✗ Could not stop deployment: ${err.message}\n`));
      process.exitCode = 1;
    }
    return;
  }

  // An agent job id (job_*) stops through the Jobs API, which tears the job's compute down and settles credits.
  // Deployment ids keep the deployment route below: its response carries the billing summary printed after it.
  if (/^job_/.test(idOrName)) {
    process.stdout.write(chalk.dim(`  Cancelling ${idOrName}...`));
    try {
      const refreshed = await withReauthRetry(config, chalk, cfg => callApi(`/jobs/${idOrName}/cancel`, { method: 'POST', apiKey: cfg.apiKey, baseUrl: cfg.baseUrl, timeoutMs: 120_000 }));
      process.stdout.write('\n');
      const status = refreshed.result?.status;
      console.log(chalk.green(`\n✓ ${status === 'canceled' ? 'Cancelled' : `Cancel requested (${status || 'ok'})`}\n`));
    } catch (err) {
      process.stdout.write('\n');
      console.error(chalk.red(`\n  ✗ Could not cancel job: ${err.message}\n`));
      process.exitCode = 1;
    }
    return;
  }

  const localDep     = findDeployment(idOrName);
  const deploymentId = localDep?.id ?? idOrName;

  process.stdout.write(chalk.dim(`  Stopping ${deploymentId}...`));

  let dep;
  try {
    const refreshed = await withReauthRetry(config, chalk, cfg => terminateDeployment(cfg, deploymentId));
    config = refreshed.config;
    dep = refreshed.result;
    dep = await waitForTeardown(config, deploymentId, dep);
  } catch (err) {
    process.stdout.write('\n');
    console.error(chalk.red(`\n  ✗ Could not stop deployment: ${err.message}\n`));
    process.exitCode = 1;
    return;
  }

  process.stdout.write('\n');

  // The backend owns billing truth. Its accrued value includes billable
  // provisioning/startup and failed fallback attempts, while started_at
  // alone cannot reconstruct those intervals.
  const stoppedAt   = dep.stopped_at  ?? (Date.now() / 1000);
  const startedAt   = dep.started_at  ?? stoppedAt;
  const runtimeMin  = Math.round((stoppedAt - startedAt) / 60);
  const runtimeHr   = (stoppedAt - startedAt) / 3600;
  const timestampCost = (dep.cost_per_hour || 0) * runtimeHr;
  const finalCost   = dep.accrued_cost_usd == null
    ? timestampCost
    : Number(dep.accrued_cost_usd);

  // dep.teardown_ok reflects whether the provider resource was actually
  // confirmed gone (not just that the DELETE call didn't throw) — a 200
  // response here can still carry teardown_ok: "failed" if the underlying
  // instance is locked/protected or deletion couldn't be confirmed.
  const teardownConfirmed = dep.teardown_ok === 'ok';

  const rcptId = generateReceiptId();
  addReceipt({
    receiptId:      rcptId,
    action:         'badgr down',
    deploymentId:   dep.deployment_id,
    gpu:            dep.gpu_type,
    runtimeSeconds: Math.round(stoppedAt - startedAt),
    finalCost,
    status:         teardownConfirmed ? 'terminated' : 'teardown_unconfirmed',
    createdAt:      new Date().toISOString(),
  });

  removeDeployment(idOrName);

  if (teardownConfirmed) {
    console.log(chalk.green('\n✓ Stopped'));
    console.log(chalk.green('  Billing ended\n'));
  } else {
    console.log(chalk.yellow('\n⚠ Stop requested but not confirmed'));
    console.log(chalk.yellow(`  Resource may still be billing — check \`badgr status\` and retry \`badgr down ${deploymentId}\`\n`));
    process.exitCode = 1;
  }
  for (const line of notebookStopLines(localDep, teardownConfirmed)) console.log(teardownConfirmed ? chalk.green(line) : chalk.yellow(line));
  console.log(`  ${chalk.bold('Runtime:')}    ${formatRuntime(runtimeMin)}`);
  if (finalCost > 0) console.log(`  ${chalk.bold('Final cost:')} $${finalCost.toFixed(4)}`);
  console.log(`  ${chalk.bold('Receipt:')}    ${chalk.dim(rcptId)}\n`);
}

async function _downAll(config, chalk, skipConfirm) {
  config = await ensureLoggedInReady(config, chalk);

  let result;
  try {
    const refreshed = await withReauthRetry(config, chalk, cfg => listDeployments(cfg));
    config = refreshed.config;
    result = refreshed.result;
  } catch (err) {
    console.error(chalk.red(`\n  ✗ Could not fetch deployments: ${err.message}\n`));
    process.exitCode = 1;
    return;
  }

  const ACTIVE = new Set(['running', 'provisioning', 'starting', 'queued']);
  const active = (result.deployments ?? []).filter(d => ACTIVE.has(d.status));

  if (active.length === 0) {
    console.log(chalk.dim('\n  Nothing running. Billing is $0/hr.\n'));
    return;
  }

  const totalRate = active.reduce((s, d) => s + (d.cost_per_hour || 0), 0);
  console.log(chalk.bold(`\n  ${active.length} deployment(s) running — $${totalRate.toFixed(2)}/hr\n`));
  for (const d of active) {
    const rate = (d.cost_per_hour || 0).toFixed(2);
    const label = d.model || d.image || d.workload_type || '';
    console.log(`    ${chalk.cyan(d.deployment_id)}  ${d.gpu_type || ''}  $${rate}/hr  ${chalk.dim(label)}`);
  }
  console.log();

  if (!skipConfirm) {
    const { createInterface } = await import('readline');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise(resolve => {
      rl.question(chalk.yellow(`  Stop all ${active.length} deployment(s)? [y/N] `), resolve);
    });
    rl.close();
    if (!answer.trim().match(/^y$/i)) {
      console.log(chalk.dim('\n  Aborted.\n'));
      return;
    }
    console.log();
  }

  let stoppedCount = 0;
  let unconfirmedCount = 0;
  let errorCount = 0;
  let totalCost = 0;

  for (const dep of active) {
    process.stdout.write(chalk.dim(`  Stopping ${dep.deployment_id}...`));
    try {
      const refreshed = await withReauthRetry(config, chalk, cfg => terminateDeployment(cfg, dep.deployment_id));
      config = refreshed.config;
      const stopped = refreshed.result;
      const stoppedAt = stopped.stopped_at ?? (Date.now() / 1000);
      const startedAt = stopped.started_at ?? stoppedAt;
      const cost      = (stopped.cost_per_hour || 0) * (stoppedAt - startedAt) / 3600;
      totalCost += cost;
      // See the single-deployment path above — a 200 response only means
      // deletion was requested, not confirmed.
      const teardownConfirmed = stopped.teardown_ok === 'ok';
      if (teardownConfirmed) {
        process.stdout.write(chalk.green(' done\n'));
        stoppedCount++;
      } else {
        process.stdout.write(chalk.yellow(' not confirmed — may still be billing\n'));
        unconfirmedCount++;
      }
      removeDeployment(dep.deployment_id);
      const rcptId = generateReceiptId();
      addReceipt({
        receiptId:      rcptId,
        action:         'badgr down --all',
        deploymentId:   dep.deployment_id,
        gpu:            dep.gpu_type,
        runtimeSeconds: Math.round(stoppedAt - startedAt),
        finalCost:      cost,
        status:         teardownConfirmed ? 'terminated' : 'teardown_unconfirmed',
        createdAt:      new Date().toISOString(),
      });
    } catch (err) {
      process.stdout.write(chalk.red(` ✗ ${err.message}\n`));
      errorCount++;
    }
  }

  console.log(chalk.green(`\n✓ Stopped ${stoppedCount}/${active.length} deployment(s)`));
  if (unconfirmedCount > 0) {
    console.log(chalk.yellow(`  ${unconfirmedCount} deployment(s) not confirmed stopped — may still be billing, check \`badgr status\`\n`));
  }
  if (errorCount > 0) {
    console.log(chalk.red(`  ${errorCount} deployment(s) failed to stop — check \`badgr status\` and retry\n`));
  }
  if (totalCost > 0) console.log(`  Estimated total: $${totalCost.toFixed(4)}`);
  if (unconfirmedCount > 0 || errorCount > 0) {
    process.exitCode = 1;
  } else {
    console.log(chalk.green('  Billing ended\n'));
  }
}
