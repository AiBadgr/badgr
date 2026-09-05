import { callApi } from '../api.js';
import { fmtRuntime } from './receipts.js';

function fmtRate(n) {
  return n != null ? `${(n * 100).toFixed(1)}%` : '—';
}

function fmtCost(n) {
  return n != null ? `$${n.toFixed(4)}` : '—';
}

function printWorkload(w, chalk) {
  const s = w.stats;
  console.log(`  ${chalk.cyan(w.workload_id)}  ${chalk.bold(w.name)}  ${chalk.dim(w.job_type)}`);
  if (w.tags) console.log(`    ${chalk.dim('tags:')} ${w.tags}`);
  console.log(`    runs: ${s.run_count}  success: ${fmtRate(s.success_rate)}  avg cost: ${fmtCost(s.avg_cost_usd)}  avg runtime: ${fmtRuntime(s.avg_runtime_seconds)}`);
  if (s.known_good_provider) {
    console.log(`    last good route: ${s.known_good_provider} / ${s.known_good_gpu_type}`);
  }
  console.log();
}

async function apiRequest(config, path, opts = {}) {
  return callApi(path, {
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    ...opts,
  });
}

async function resolveWorkloadId(config, nameOrId) {
  if (nameOrId.startsWith('wl_')) return nameOrId;
  const data = await apiRequest(config, '/workloads?limit=100');
  const match = (data?.workloads ?? []).find(x => x.name === nameOrId);
  return match?.workload_id ?? null;
}

export async function workloadCommand(config, args, chalk) {
  if (!config.apiKey) {
    console.error(chalk.red('Not logged in. Run: badgr login'));
    process.exit(1);
  }

  const sub = args[0];
  const rest = args.slice(1);

  if (!sub || sub === 'list') {
    const limit = parseInt(rest[0] ?? '20', 10);
    let data;
    try {
      data = await apiRequest(config, `/workloads?limit=${limit}`);
    } catch (err) {
      console.error(chalk.red(`Could not fetch workloads: ${err.message}`));
      process.exit(1);
    }
    const workloads = data?.workloads ?? [];
    if (workloads.length === 0) {
      console.log(chalk.dim('\nNo saved workloads. Use `badgr run --save <name>` to create one.\n'));
      return;
    }
    console.log(chalk.bold(`\nSaved Workloads  (${data.total} total)\n`));
    workloads.forEach(w => printWorkload(w, chalk));
    if (data.total > workloads.length) {
      console.log(chalk.dim(`  … ${data.total - workloads.length} more. badgr workload list ${limit * 2}\n`));
    }
    return;
  }

  if (sub === 'info') {
    const name = rest[0];
    if (!name) {
      console.error(chalk.red('Usage: badgr workload info <workload-id-or-name>'));
      process.exit(1);
    }
    const id = await resolveWorkloadId(config, name);
    if (!id) {
      console.error(chalk.red(`Workload not found: ${name}`));
      process.exit(1);
    }
    let w;
    try {
      w = await apiRequest(config, `/workloads/${id}`);
    } catch {
      console.error(chalk.red(`Workload not found: ${name}`));
      process.exit(1);
    }
    console.log(chalk.bold(`\nWorkload: ${w.name}\n`));
    console.log(`  ID:       ${chalk.cyan(w.workload_id)}`);
    console.log(`  Type:     ${w.job_type}`);
    console.log(`  Tags:     ${w.tags || '—'}`);
    console.log(`  Default max cost:    $${w.default_max_cost}`);
    console.log(`  Default max runtime: ${w.default_max_runtime_minutes}m`);
    const s = w.stats;
    console.log(chalk.bold('\n  Stats'));
    console.log(`    Runs:          ${s.run_count}`);
    console.log(`    Success rate:  ${fmtRate(s.success_rate)}`);
    console.log(`    Avg cost:      ${fmtCost(s.avg_cost_usd)}`);
    console.log(`    Avg runtime:   ${fmtRuntime(s.avg_runtime_seconds)}`);
    console.log(`    Total cost:    ${fmtCost(s.total_cost_usd)}`);
    if (s.recommended_route?.provider) {
      console.log(`    Recommended:   ${s.recommended_route.provider} / ${s.recommended_route.gpu_type}`);
      if (s.recommended_route.reason) console.log(`                   ${chalk.dim(s.recommended_route.reason)}`);
    } else if (s.known_good_provider) {
      console.log(`    Good route:    ${s.known_good_provider} / ${s.known_good_gpu_type}`);
    }
    if (s.bad_routes?.length) {
      console.log(`    Bad routes:    ${s.bad_routes.map(r => `${r.provider}/${r.gpu_type}`).join(', ')}`);
    }
    if (s.last_failure_code) {
      console.log(chalk.dim(`    Last failure:  ${s.last_failure_code}${s.last_failure_message ? ` — ${s.last_failure_message}` : ''}`));
    }
    if (w.recent_jobs?.length) {
      console.log(chalk.bold('\n  Recent Jobs'));
      w.recent_jobs.forEach(j => {
        const cost = j.charged_usd != null ? ` $${j.charged_usd.toFixed(4)}` : '';
        const rt = j.runtime_seconds != null ? ` ${fmtRuntime(j.runtime_seconds)}` : '';
        const statusColor = j.status === 'completed' ? chalk.green : j.status === 'failed' ? chalk.red : chalk.yellow;
        console.log(`    ${chalk.dim(j.job_id)}  ${statusColor(j.status)}${cost}${rt}`);
      });
    }
    console.log();
    return;
  }

  if (sub === 'run') {
    const name = rest[0];
    if (!name) {
      console.error(chalk.red('Usage: badgr workload run <workload-id-or-name> [--max-cost N] [--max-runtime N]'));
      process.exit(1);
    }
    // Parse overrides
    const flags = {};
    const overrides = {};
    let i = 1;
    while (i < rest.length) {
      if (rest[i] === '--max-cost')     { flags.maxCost = parseFloat(rest[++i]); i++; continue; }
      if (rest[i] === '--max-runtime')  { flags.maxRuntime = parseInt(rest[++i], 10); i++; continue; }
      if (rest[i] === '--set') {
        const kv = rest[++i]; i++;
        const eq = kv.indexOf('=');
        if (eq > 0) overrides[kv.slice(0, eq)] = kv.slice(eq + 1);
        continue;
      }
      i++;
    }

    const workloadId = await resolveWorkloadId(config, name);
    if (!workloadId) {
      console.error(chalk.red(`Workload not found: ${name}`));
      process.exit(1);
    }

    const body = { config_overrides: overrides };
    if (flags.maxCost != null) body.max_cost = flags.maxCost;
    if (flags.maxRuntime != null) body.max_runtime_minutes = flags.maxRuntime;

    let result;
    try {
      result = await apiRequest(config, `/workloads/${workloadId}/run`, {
        method: 'POST',
        body,
      });
    } catch (err) {
      console.error(chalk.red(`Run failed: ${err.message}`));
      process.exit(1);
    }
    console.log(chalk.green(`\nJob submitted: ${result.job_id}`));
    console.log(`  Status URL: ${result.status_url}`);
    console.log(`  Estimated: $${result.estimated_cost_usd}\n`);
    return;
  }

  if (sub === 'delete') {
    const name = rest[0];
    if (!name) {
      console.error(chalk.red('Usage: badgr workload delete <workload-id-or-name>'));
      process.exit(1);
    }
    const workloadId = await resolveWorkloadId(config, name);
    if (!workloadId) {
      console.error(chalk.red(`Workload not found: ${name}`));
      process.exit(1);
    }
    try {
      await apiRequest(config, `/workloads/${workloadId}`, { method: 'DELETE' });
    } catch (err) {
      console.error(chalk.red(`Delete failed: ${err.message}`));
      process.exit(1);
    }
    console.log(chalk.green(`\nWorkload deleted: ${workloadId}\n`));
    return;
  }

  console.error(chalk.red(`Unknown workload subcommand: ${sub}`));
  console.log(`\nUsage:\n  badgr workload list\n  badgr workload info <name>\n  badgr workload run <name>\n  badgr workload delete <name>\n`);
  process.exit(1);
}
