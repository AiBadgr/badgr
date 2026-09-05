import { callApi } from '../api.js';
import { fmtRuntime } from './receipts.js';

function fmtCost(n) {
  return n != null ? `$${n.toFixed(4)}` : '—';
}

async function apiRequest(config, path, opts = {}) {
  return callApi(path, { apiKey: config.apiKey, baseUrl: config.baseUrl, ...opts });
}

async function resolveWorkspaceId(config, nameOrId) {
  if (nameOrId.startsWith('ws_')) return nameOrId;
  const data = await apiRequest(config, '/workspaces?limit=100');
  const match = (data?.workspaces ?? []).find(x => x.name === nameOrId);
  return match?.workspace_id ?? null;
}

export async function workspaceCommand(config, args, chalk) {
  if (!config.apiKey) {
    console.error(chalk.red('Not logged in. Run: badgr login'));
    process.exit(1);
  }

  const sub = args[0];
  const rest = args.slice(1);

  // badgr workspace  /  badgr workspace list
  if (!sub || sub === 'list') {
    const limit = parseInt(rest[0] ?? '20', 10);
    let data;
    try {
      data = await apiRequest(config, `/workspaces?limit=${limit}`);
    } catch (err) {
      console.error(chalk.red(`Could not fetch workspaces: ${err.message}`));
      process.exit(1);
    }
    const workspaces = data?.workspaces ?? [];
    if (workspaces.length === 0) {
      console.log(chalk.dim('\nNo workspace trackers yet. Run: badgr workspace create <name>\n'));
      return;
    }
    console.log(chalk.bold(`\nWorkspace Tracking  (${data.total} total)\n`));
    workspaces.forEach(ws => {
      console.log(`  ${chalk.cyan(ws.workspace_id)}  ${chalk.bold(ws.name)}`);
      if (ws.storage_path) console.log(`    ${chalk.dim('storage:')} ${ws.storage_path}`);
      console.log(`    jobs: ${ws.total_jobs}  total cost: ${fmtCost(ws.total_cost_usd)}`);
      console.log();
    });
    return;
  }

  // badgr workspace create <name> [--storage <path>] [--desc <text>]
  if (sub === 'create') {
    const name = rest[0];
    if (!name) {
      console.error(chalk.red('Usage: badgr workspace create <name> [--storage <s3-path>] [--desc <text>]'));
      process.exit(1);
    }
    const flags = {};
    for (let i = 1; i < rest.length; i++) {
      if (rest[i] === '--storage') { flags.storage_path = rest[++i]; continue; }
      if (rest[i] === '--desc')    { flags.description  = rest[++i]; continue; }
    }
    let ws;
    try {
      ws = await apiRequest(config, '/workspaces', { method: 'POST', body: { name, ...flags } });
    } catch (err) {
      console.error(chalk.red(`Create failed: ${err.message}`));
      process.exit(1);
    }
    console.log(chalk.green(`\nWorkspace tracker created: ${ws.name} (${ws.workspace_id})`));
    if (ws.storage_path) console.log(`  Storage path: ${ws.storage_path}`);
    console.log(`  Link jobs to this workspace: badgr run --workspace ${ws.workspace_id} <command>\n`);
    return;
  }

  // badgr workspace info <name-or-id>
  if (sub === 'info') {
    const name = rest[0];
    if (!name) {
      console.error(chalk.red('Usage: badgr workspace info <name-or-id>'));
      process.exit(1);
    }
    const id = await resolveWorkspaceId(config, name);
    if (!id) { console.error(chalk.red(`Workspace not found: ${name}`)); process.exit(1); }
    let ws;
    try {
      ws = await apiRequest(config, `/workspaces/${id}`);
    } catch {
      console.error(chalk.red(`Workspace not found: ${name}`)); process.exit(1);
    }
    console.log(chalk.bold(`\nWorkspace: ${ws.name}\n`));
    console.log(`  ID:      ${chalk.cyan(ws.workspace_id)}`);
    if (ws.description)  console.log(`  Desc:    ${ws.description}`);
    if (ws.storage_path) console.log(`  Storage: ${ws.storage_path}`);
    console.log(`  Jobs:    ${ws.total_jobs}  Total cost: ${fmtCost(ws.total_cost_usd)}`);
    if (ws.files?.length) {
      console.log(chalk.bold('\n  Files'));
      ws.files.forEach(f => console.log(`    ${f.name}  ${f.size_bytes ? `(${(f.size_bytes / 1024).toFixed(1)} KB)` : ''}`));
    }
    if (ws.recent_jobs?.length) {
      console.log(chalk.bold('\n  Recent Jobs'));
      ws.recent_jobs.forEach(j => {
        const cost = j.charged_usd != null ? ` ${fmtCost(j.charged_usd)}` : '';
        const rt   = j.runtime_seconds != null ? ` ${fmtRuntime(j.runtime_seconds)}` : '';
        const col  = j.status === 'completed' ? chalk.green : j.status === 'failed' ? chalk.red : chalk.yellow;
        console.log(`    ${chalk.dim(j.job_id)}  ${col(j.status)}${cost}${rt}`);
      });
    }
    console.log();
    return;
  }

  // badgr workspace delete <name-or-id>
  if (sub === 'delete') {
    const name = rest[0];
    if (!name) {
      console.error(chalk.red('Usage: badgr workspace delete <name-or-id>'));
      process.exit(1);
    }
    const id = await resolveWorkspaceId(config, name);
    if (!id) { console.error(chalk.red(`Workspace not found: ${name}`)); process.exit(1); }
    try {
      await apiRequest(config, `/workspaces/${id}`, { method: 'DELETE' });
    } catch (err) {
      console.error(chalk.red(`Delete failed: ${err.message}`)); process.exit(1);
    }
    console.log(chalk.green(`\nWorkspace archived: ${id}\n`));
    return;
  }

  console.error(chalk.red(`Unknown workspace subcommand: ${sub}`));
  console.log('\nUsage:\n  badgr workspace list\n  badgr workspace create <name>\n  badgr workspace info <name>\n  badgr workspace delete <name>\n');
  process.exit(1);
}
