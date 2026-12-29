import path from 'path';
import { makeContext } from './context.js';
import { detectDevice, withAllGpus, formatBytes } from './hardware.js';
import { findExistingNodes, findSupplier, ensureIdentity, readIdentity } from './device.js';
import * as runtime from './runtime.js';

export const DEVICE_SUBCOMMANDS = ['status', 'logs', 'resume', 'stop', 'uninstall'];

const CONFIG_TEMPLATE = `# Badgr Connect settings. Edit, then run: badgr connect
# Lines starting with # are ignored. Nothing here is uploaded anywhere.
#
# cpu_threshold = 90        # percent of total CPU that counts as overload
# cpu_recover = 70          # CPU must stay below this (with calm memory) before recovery
# cpu_throttle_secs = 30    # overload this long: lower priority of eligible background work
# cpu_suspend_secs = 60     # overload this long: suspend an authorised workload
# min_disk_free_gb = 5      # warn when free disk space drops below this
#
# protect = Final Cut Pro               # never touched, including its child processes
# suspend = ffmpeg                      # may be suspended during sustained CPU overload
# stop = ollama => launchctl kickstart gui/501/com.example.ollama
#                                       # may be gracefully stopped at critical memory pressure,
#                                       # then restarted by the command after 120 calm seconds
`;

const line = (label, value) => `  ${label.padEnd(21)}${value}`;

function deviceLines(hw) {
  const gpu = hw.gpus[0];
  const gpuMem = !gpu ? null
    : gpu.memoryKind === 'unified' ? 'shared with system memory (unified)'
    : gpu.memoryBytes != null ? `${formatBytes(gpu.memoryBytes)} ${gpu.memoryKind}` : 'unavailable';
  const mem = hw.memoryTotalBytes == null ? 'unavailable'
    : `${formatBytes(hw.memoryTotalBytes)}${hw.memoryKind === 'unified' ? ' unified' : ''}`;
  return [
    line('Device', hw.model || 'unavailable'),
    line('Operating system', `${hw.os} ${hw.osVersion}`),
    line('Architecture', hw.appleSilicon === true ? 'Apple Silicon' : hw.appleSilicon === false ? 'Intel' : hw.architecture),
    line('CPU', `${hw.cpuModel || 'unavailable'}${hw.cpuCores ? ` (${hw.cpuCores} cores)` : ''}`),
    line('Memory', mem),
    line('GPU', gpu ? (gpu.name || 'unknown') : 'none detected'),
    ...(gpu ? [line('GPU memory', gpuMem)] : []),
    line('Available disk', formatBytes(hw.diskFreeBytes)),
  ];
}

function writeConfigIfMissing(ctx) {
  const file = runtime.paths(ctx).config;
  if (ctx.fs.existsSync(file)) return;
  ctx.fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  ctx.fs.writeFileSync(file, CONFIG_TEMPLATE, { mode: 0o600 });
}

async function start(ctx, chalk, out) {
  const nodes = findExistingNodes(ctx);
  const hw = await withAllGpus(ctx, detectDevice(ctx));
  const supplier = findSupplier(ctx, readIdentity(ctx)?.worker_id);
  out(chalk.bold('\nBADGR CONNECT\n'));

  if (ctx.platform !== 'darwin') {
    if (nodes.length) {
      // Existing private node: recognised and left exactly as configured.
      const node = nodes[0];
      out(chalk.green('  ✓ Existing node detected'));
      out(chalk.green('  ✓ Worker identity recognised'));
      out(chalk.green(`  ✓ Hardware detected`));
      out(chalk.green(`  ✓ Existing runtime ${node.running ? 'is running' : 'recognised'}`));
      out(chalk.green('  ✓ Configuration preserved\n'));
      deviceLines(hw).forEach((l) => out(l));
      out(line('Worker', `Existing identity (${node.node_id})`));
      out(line('Compute sharing', 'Existing configuration'));
      if (supplier) out(line('Supplier compute', supplier.worker_id));
      out(line('Control plane', 'Existing registration (not queried)'));
      out(node.running
        ? chalk.dim('\n  Existing runtime is operational. Nothing was changed.\n')
        : chalk.yellow('\n  The node worker is not running. Start it with: badgr node connect\n'));
      return 0;
    }
    deviceLines(hw).forEach((l) => out(l));
    if (supplier) out(line('Supplier compute', supplier.worker_id));
    out(chalk.yellow(`\n  Local resource protection is available on macOS only.`));
    out(chalk.dim('  To contribute a GPU server as private capacity, run: badgr connect private\n'));
    return 0;
  }

  const { identity, changed } = ensureIdentity(ctx, nodes);
  writeConfigIfMissing(ctx);
  let result;
  try {
    result = runtime.install(ctx);
  } catch (err) {
    out(chalk.red(`  ✗ ${err.message}\n`));
    return 1;
  }
  out(chalk.green(`  ✓ Device ${changed ? 'identity created' : 'identity recognised'}`));
  out(chalk.green('  ✓ Hardware detected'));
  out(chalk.green(`  ✓ Native runtime ${result.binaryBuilt ? 'installed' : 'already installed'}`));
  out(chalk.green('  ✓ Resource protection enabled'));
  out(chalk.green(`  ✓ Background service ${result.started.length ? 'started' : 'already running'}\n`));
  deviceLines(hw).forEach((l) => out(l));
  out(line('Device ID', identity.device_id));
  out(line('Runtime', 'Native macOS'));
  out(line('Protection', 'Enabled'));
  out(line('Private compute', identity.node_id ? 'Existing node configuration' : 'Disabled'));
  out(line('Compute sharing', (identity.worker_id || supplier) ? 'Supplier worker linked' : 'Disabled'));
  out(line('Cloud connection', 'Local only'));
  out(chalk.dim('\n  Resource protection is active. You can safely close this terminal.'));
  out(chalk.dim(`  Settings: ${runtime.paths(ctx).config}\n`));
  return 0;
}

function pct(n) { return `${Number(n).toFixed(1)}%`; }

async function deviceStatus(ctx, out, nodes, paused, accountLabel) {
  const identity = readIdentity(ctx);
  const nodeId = identity?.node_id || nodes[0]?.node_id;
  const node = nodes.find(({ node_id }) => node_id === nodeId);
  out(line('Device ID', identity?.device_id || nodeId || 'Not registered'));
  out(line('Private compute', nodeId
    ? `${nodeId} (${node?.running ? paused ? 'Paused by device protection' : 'Running' : 'Worker offline'})`
    : 'Disabled'));
  const supplier = findSupplier(ctx, identity?.worker_id);
  const workerId = identity?.worker_id || supplier?.worker_id;
  const supplierFresh = supplier && ctx.now() / 1000 - supplier.updated < 90;
  const supplierState = supplierFresh
    ? paused ? 'Paused by device protection' : supplier.job_id ? 'Running' : 'Idle'
    : 'Status unavailable';
  out(line('Supplier compute', workerId ? `${workerId} (${supplierState})` : 'Disabled'));
  if (accountLabel) out(line('Account', await accountLabel()));
  const work = [];
  let privateState;
  if (node?.running) {
    try {
      const state = JSON.parse(ctx.fs.readFileSync(path.join(ctx.dir, `work-${nodeId}.json`), 'utf8'));
      if (state.pid === node.pid) privateState = state;
    } catch { /* Workers from previous releases may not report local work. */ }
    if (privateState?.job_id) work.push(privateState.job_id);
  }
  if (supplier?.job_id) work.push(supplierFresh ? supplier.job_id : `${supplier.job_id} (last reported)`);
  const unknown = (node?.running && !privateState) || (workerId && !supplierFresh);
  out(line('Current work', work.join(', ') || (unknown ? 'Unavailable' : 'None')));
}

async function status(ctx, chalk, out, accountLabel) {
  const { status: s, stale, loaded } = runtime.readStatus(ctx);
  const nodes = findExistingNodes(ctx);
  if (!s) {
    out(chalk.bold(`\n● BADGR CONNECT: ${chalk.red('NOT RUNNING')}\n`));
    if (stale) out(chalk.yellow('  The last status report is out of date.'));
    out(line('Service', loaded.daemon ? 'loaded but not reporting' : 'not installed'));
    deviceLines(await withAllGpus(ctx, detectDevice(ctx))).forEach((l) => out(l));
    await deviceStatus(ctx, out, nodes, false, accountLabel);
    if (ctx.platform === 'darwin') out(chalk.dim('\n  Start protection with: badgr connect\n'));
    return 0;
  }
  const self = runtime.measureSelf(ctx);
  out(chalk.bold(`\n● BADGR CONNECT: ${chalk.green('ACTIVE')}\n`));
  out(line('Memory', `${formatBytes(s.ram_used)} / ${formatBytes(s.ram_total)}`));
  out(line('CPU', pct(s.cpu_pct)));
  out(line('Swap', `${formatBytes(s.swap_used)}${s.swap_growth_per_min > 1024 ** 2 ? ` (growing ${formatBytes(s.swap_growth_per_min)}/min)` : ''}`));
  out(line('Available disk', formatBytes(s.disk_free)));
  out(line('Memory pressure', s.memory_pressure));
  out(line('Protection state', s.state));
  out(line('Connect RAM', self ? formatBytes(self.rssBytes) : formatBytes(s.self_rss)));
  out(line('Connect CPU', self ? pct(self.cpuPct) : pct(s.self_cpu_pct)));
  out(line('Suspended processes', String(s.suspended_count)));
  for (const p of s.suspended || []) out(chalk.dim(`    ${p.name} (pid ${p.pid})`));
  out(line('New optional work', s.admission_blocked ? 'Blocked (memory pressure)' : 'Allowed'));
  await deviceStatus(ctx, out, nodes, s.admission_blocked, accountLabel);
  out(chalk.green('\n  ✓ Resource protection enabled'));
  out(`\n  Last intervention: ${s.last_intervention || 'None'}\n`);
  return 0;
}

function logs(ctx, chalk, out, args) {
  const nIdx = args.indexOf('-n');
  const n = nIdx >= 0 ? Math.min(Math.max(Number.parseInt(args[nIdx + 1], 10) || 50, 1), 500) : 50;
  const lines = runtime.readLogs(ctx, n);
  if (!lines.length) { out(chalk.dim('\n  No interventions recorded.\n')); return 0; }
  out('');
  lines.forEach((l) => out(`  ${l}`));
  out('');
  return 0;
}

function macOnly(ctx, chalk, out) {
  if (ctx.platform === 'darwin') return false;
  out(chalk.yellow('\n  Local resource protection runs on macOS only. Nothing to change on this machine.\n'));
  return true;
}

export async function connectDevice(args, chalk, deps = {}) {
  const ctx = deps.ctx || makeContext();
  const out = deps.out || ((l) => console.log(l));
  const sub = args[0];

  if (!sub) {
    const code = await start(ctx, chalk, out);
    process.exitCode = code || undefined;
    return code;
  }
  if (sub === 'status') { await status(ctx, chalk, out, deps.accountLabel); return; }
  if (sub === 'logs') { logs(ctx, chalk, out, args.slice(1)); return; }
  if (macOnly(ctx, chalk, out)) return;

  if (sub === 'resume') {
    const r = runtime.resume(ctx);
    out(r.ok ? chalk.green(`\n  ✓ ${r.output}`) : chalk.red(`\n  ✗ ${r.output || 'release failed'}`));
    out(r.remaining ? chalk.yellow(`  ${r.remaining} workload record(s) still pending. Run again or check: badgr connect logs\n`)
      : chalk.dim('  No managed workloads remain suspended. No new interventions for 10 minutes.\n'));
    if (!r.ok) process.exitCode = 1;
    return;
  }
  if (sub === 'stop') {
    const r = runtime.stop(ctx);
    out(chalk.green('\n  ✓ Local protection stopped. It will not restart until you run: badgr connect'));
    out(r.remaining ? chalk.yellow(`  ${r.remaining} managed workload record(s) could not be confirmed restored. See: badgr connect logs\n`)
      : chalk.dim('  All managed processes were released.\n'));
    if (!r.ok || r.remaining) process.exitCode = 1;
    return;
  }
  if (sub === 'uninstall') {
    const r = runtime.uninstall(ctx);
    out(chalk.green('\n  ✓ Background service removed'));
    out(r.binaryRemoved ? chalk.dim('  Native runtime removed. Settings, logs and device identity were kept.\n')
      : chalk.yellow('  Native runtime kept because some managed workloads could not be confirmed restored.\n'));
    if (!r.ok || r.remaining) process.exitCode = 1;
  }
}
