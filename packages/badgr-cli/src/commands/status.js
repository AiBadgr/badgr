import { listDeployments as localDeployments } from '../store.js';
import { listDeployments as apiDeployments } from '../api.js';

export async function statusCommand(config, args, chalk) {
  const isAdmin = args.includes('--admin');
  let deployments = [];

  if (isAdmin) {
    // Admin-only: every user's active deployments, not just the caller's
    // own. Gated server-side by an internal admin allowlist -- a
    // non-admin account gets a plain 403 here, same as any other
    // access-denied call. See ../admin.js for why this is a separate,
    // never-publicly-exported module.
    if (!config.apiKey) {
      console.log(chalk.red('\n  Sign in required: badgr login\n'));
      return;
    }
    let listAllActiveDeploymentsAdmin;
    try {
      ({ listAllActiveDeploymentsAdmin } = await import('../admin.js')); // oss-safe: guarded by try/catch, no-ops when admin.js is absent from a public export
    } catch {
      console.log(chalk.red('\n  Admin mode is not available in this build.\n'));
      return;
    }
    try {
      const data = await listAllActiveDeploymentsAdmin(config);
      deployments = data?.deployments ?? [];
    } catch (err) {
      console.log(chalk.red(`\n  Could not fetch admin status: ${err.message}\n`));
      return;
    }
    // Already active/non-terminal on arrival (the backend route only
    // returns those) -- no client-side terminal-status filter needed here
    // the way the plain (own-account) listing below has to apply.
    return _printDeploymentList(deployments, chalk, { admin: true });
  }

  if (config.apiKey) {
    try {
      const data = await apiDeployments(config);
      deployments = data?.deployments ?? [];
    } catch (err) {
      console.log(chalk.yellow(`\n  Could not reach API: ${err.message}. Showing local state.\n`));
      deployments = localDeployments().map(d => ({
        deployment_id: d.id,
        name: d.name,
        workload_type: d.type,
        gpu_type: d.gpu,
        gpu_count: d.count,
        status: d.status,
        cost_per_hour: d.costPerHour,
        endpoint_url: d.endpointUrl,
        model: d.model,
      }));
    }
  } else {
    deployments = localDeployments().map(d => ({
      deployment_id: d.id,
      name: d.name,
      workload_type: d.type,
      gpu_type: d.gpu,
      gpu_count: d.count,
      status: d.status,
      cost_per_hour: d.costPerHour,
      endpoint_url: d.endpointUrl,
      model: d.model,
    }));
  }

  // Filter OUT known-terminal statuses rather than filtering IN a fixed
  // active list — the backend has more active states than just "running"/
  // "provisioning" (also "starting", "queued"), and a status this command
  // doesn't recognize yet must still show as active rather than being
  // silently hidden (a live run found deployments stuck in "starting" that
  // this filter used to drop entirely, reporting "Nothing running" while
  // real billable resources kept running).
  const TERMINAL_STATUSES = new Set(['completed', 'succeeded', 'success', 'failed', 'stopped']);
  const running = deployments.filter(d => !TERMINAL_STATUSES.has(d.status));

  _printDeploymentList(running, chalk, { admin: false });
}

// Shared renderer for both the plain (own-account) and `--admin` (every
// account) listings -- the two only ever differed in: whether an owner
// line is shown, whether the printed `badgr down` command needs `--admin`
// appended, the header/empty-state wording, and the badge falling back to
// the raw status word instead of a fixed "starting" (the admin route can
// return any non-terminal status, not just "running"/"starting"). Factored
// into one function so those four differences are the only things that can
// diverge, instead of the whole render (badge/GPU/rate/URL/model/billing
// total/stop-commands) being copy-pasted per mode.
function _printDeploymentList(deployments, chalk, { admin }) {
  if (deployments.length === 0) {
    console.log(admin ? chalk.dim('\n  Nothing running for any account.\n') : chalk.dim('\n  Nothing running.\n'));
    if (!admin) {
      console.log(chalk.dim('  badgr run python train.py'));
      console.log(chalk.dim('  badgr serve meta-llama/Llama-3.1-8B-Instruct\n'));
    }
    return;
  }

  console.log(chalk.bold(admin ? `\nRunning now (all accounts) — ${deployments.length} deployment(s):\n` : '\nRunning now:\n'));
  for (const d of deployments) {
    const id   = d.deployment_id || d.name;
    const type = d.workload_type === 'endpoint' ? 'endpoint' : 'job';
    const gpu  = d.gpu_type || '—';
    const rate = d.cost_per_hour > 0 ? chalk.yellow(`$${d.cost_per_hour.toFixed(2)}/hr`) : '';
    const state = d.serve?.state;
    const badge = state === 'verified'
      ? chalk.green('● verified')
      : state === 'ready'
        ? chalk.yellow('● ready, not yet verified')
        : state && state !== 'provisioning' && state !== 'starting'
          ? chalk.yellow(`● ${state.replace(/_/g, ' ')}`)
          : d.status === 'running'
            ? chalk.green('● running')
            : chalk.yellow(admin ? `● ${d.status}` : '● starting');

    console.log(`  ${badge}  ${chalk.bold(id)}  ${type}  ${gpu}  ${rate}`);
    if (admin) {
      const owner = d.username || d.user_email || d.user_id || 'unknown user';
      console.log(`    ${chalk.dim('User:')}   ${chalk.cyan(owner)}`);
    }
    if (d.stage) {
      const secs = d.stage_since ? Math.max(0, Math.round(Date.now() / 1000 - d.stage_since)) : null;
      const spent = secs === null ? '' : secs >= 3600 ? ` (for ${Math.floor(secs / 3600)}h ${Math.floor((secs % 3600) / 60)}m)` : secs >= 60 ? ` (for ${Math.floor(secs / 60)}m ${secs % 60}s)` : ` (for ${secs}s)`;
      console.log(`    ${chalk.dim('Stage:')}  ${d.stage}${spent}`);
    }
    if (d.workload_type === 'endpoint' && d.endpoint_url) {
      console.log(`    ${chalk.dim('URL:')}    ${d.service_url || d.endpoint_url}`);
    }
    const identity = d.serve?.model_identity;
    if (identity) {
      // Source, served alias and verification model are different facts; none is filled in for another.
      if (identity.source_model) console.log(`    ${chalk.dim('Source model:')}  ${identity.source_model}`);
      if (identity.served_model) console.log(`    ${chalk.dim('Served as:')}     ${identity.served_model}`);
      if (identity.answered_model) console.log(`    ${chalk.dim('Verified with:')} ${identity.verification_model || identity.answered_model} (answered as ${identity.answered_model})`);
      else if (identity.verification_model) console.log(`    ${chalk.dim('Verify model:')}  ${identity.verification_model} (not yet verified)`);
    } else if (d.model) {
      console.log(`    ${chalk.dim('Model:')}  ${d.model}`);
    }
    console.log();
  }

  const billable = deployments.filter(d => (d.cost_per_hour || 0) > 0);
  if (billable.length > 0) {
    const totalPerHr = billable.reduce((s, d) => s + (d.cost_per_hour || 0), 0);
    const label = admin ? 'Total billing (all accounts):' : 'Total billing:';
    console.log(`  ${chalk.bold(label)} ${chalk.yellow(`$${totalPerHr.toFixed(2)}/hr`)}\n`);
  }

  console.log(chalk.bold('Stop billing:\n'));
  for (const d of deployments) {
    const id = d.deployment_id || d.name;
    const cmd = admin ? `badgr down ${id} --admin` : `badgr down ${id}`;
    const ownerSuffix = admin ? `  ${chalk.dim(`(${d.username || d.user_email || d.user_id})`)}` : '';
    console.log(`  ${chalk.cyan(cmd)}${ownerSuffix}`);
  }
  console.log();
}
