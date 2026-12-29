import os from 'os';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { execFileSync, spawn } from 'child_process';
import { ensureLoggedInReady } from '../onboarding.js';
import { connectNode, listNodes, inspectNode, disableNode, removeNode } from '../api.js';
import { makeContext } from '../connect/context.js';
import { ensureIdentity, findExistingNodes } from '../connect/device.js';
import { connectDevice } from '../connect/index.js';
import { detectGpus } from '../gpuDoctor/gpuInfo.js';
import { listAdapters } from '../sharedGpuDetect.js';

/**
 * badgr node connect [--name <name>]
 * badgr node list
 * badgr node inspect <node>
 * badgr node disable <node>
 * badgr node remove <node>
 *
 * BYO GPU (Phase 1). `connect` registers this machine as a private capacity
 * source (server-side) AND
 * starts the badgr-node worker daemon (src/nodeWorker/node_worker.py,
 * shipped inside this npm package) so the promised self-serve flow —
 * `npm install -g badgr-cli && badgr node connect` — actually leaves a
 * running worker, not just a database row. It never becomes
 * marketplace-listed on its own.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT = path.join(__dirname, '..', 'nodeWorker', 'node_worker.py');

/**
 * Shared `--target <node>` resolution for `badgr run`/`badgr serve` — CLI
 * sugar over the explicit customer_node target the API takes. Resolves a node name to its
 * node_id; a bare `node_…` id is used as-is. Returns `{ ok: true, nodeId }`
 * on success (`nodeId` is `undefined` when `target` is falsy — leaves the
 * caller's body.target unset, i.e. today's cloud-provider search,
 * unchanged) or `{ ok: false }` after printing a user-facing error, in
 * which case the caller should set `process.exitCode = 1` and return.
 */
export async function resolveTargetNodeId(config, target, chalk) {
  if (!target) return { ok: true, nodeId: undefined };
  if (target.startsWith('node_')) return { ok: true, nodeId: target };
  let nodes;
  try {
    nodes = await listNodes(config);
  } catch (err) {
    console.error(chalk.red(`\n  ✗ Could not resolve --target ${target}: ${err.message}\n`));
    return { ok: false };
  }
  const match = nodes.find((n) => n.name === target || n.node_id === target);
  if (!match) {
    console.error(chalk.red(`\n  ✗ No connected node named "${target}". Run \`badgr node list\`.\n`));
    return { ok: false };
  }
  return { ok: true, nodeId: match.node_id };
}

function dockerAvailable() {
  try {
    execFileSync('docker', ['info'], { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

function python3Available() {
  try {
    execFileSync('python3', ['--version'], { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

function startWorker(ctx, config, node, mounts) {
  const logDir = path.join(ctx.home, '.badgr', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const logPath = path.join(logDir, `node-${node.node_id}.log`);
  const workerArgs = [
    WORKER_SCRIPT, '--node-id', node.node_id, '--api-key', config.apiKey, '--base-url', config.baseUrl,
  ];
  for (const mount of mounts) {
    workerArgs.push('--mount', mount);
  }
  // Header line makes it obvious in the log file which `connect` invocation
  // spawned this worker run (helpful when a node is connected more than
  // once, or the worker is restarted) without needing to inspect argv.
  fs.appendFileSync(
    logPath,
    `\n=== ${new Date().toISOString()} badgr node connect: spawning worker for ${node.node_id} (base_url=${config.baseUrl}) ===\n`,
  );
  const out = fs.openSync(logPath, 'a');
  try {
    const child = spawn('python3', workerArgs, {
      detached: true,
      stdio: ['ignore', out, out],
      env: { ...process.env, BADGR_CONNECT_DIR: ctx.dir },
    });
    child.unref();
    return { pid: child.pid, logPath };
  } finally {
    fs.closeSync(out);
  }
}

function detectHardware() {
  const gpuProbe = detectGpus();
  const primary = gpuProbe.gpus[0];
  return {
    gpu_vendor: gpuProbe.vendor,
    gpu_model: primary ? primary.name : null,
    gpu_count: gpuProbe.gpus.length,
    vram_gb: primary ? primary.vramTotalGb : null,
    // Feeds byo_preflight.run_preflight()'s required_gpu_architecture check
    // (backend/byo_preflight.py) -- AMD reports a gfx#### string (e.g.
    // "gfx1030"), NVIDIA reports its compute capability (e.g. "8.9"), both
    // read straight off this machine's own GPU(s), never guessed.
    gpu_architecture: primary ? primary.architecture : null,
    driver_version: gpuProbe.driverVersion,
    cuda_version: gpuProbe.cudaVersion,
    cpu_count: os.cpus().length,
    memory_gb: Math.round(os.totalmem() / (1024 ** 3)),
    platform: os.platform(),
    docker: dockerAvailable(),
  };
}

function parseFlags(args) {
  const flags = { mounts: [] };
  let i = 0;
  while (i < args.length) {
    if (args[i] === '--name') { flags.name = args[++i]; i++; continue; }
    if (args[i] === '--mount') { flags.mounts.push(args[++i]); i++; continue; }
    i++;
  }
  return flags;
}

const MOUNT_RE = /^(\/[^:]+):(\/[^:]+)(:ro)?$/;

function validateMounts(mounts, chalk) {
  for (const spec of mounts) {
    if (!MOUNT_RE.test(spec)) {
      console.error(chalk.red(
        `\n  ✗ Invalid --mount "${spec}": expected HOST:CONTAINER or HOST:CONTAINER:ro with absolute paths on both sides.\n`,
      ));
      return false;
    }
  }
  return true;
}

function resolveNodeIdArg(config, args) {
  return args.find((a) => !a.startsWith('--'));
}

export async function nodeCommand(config, args, chalk, ctx = makeContext()) {
  const sub = args[0];
  const rest = args.slice(1);
  config = await ensureLoggedInReady(config, chalk);

  if (sub === 'connect') {
    const flags = parseFlags(rest);
    if (!validateMounts(flags.mounts, chalk)) {
      process.exitCode = 1;
      return;
    }
    const existingNodes = findExistingNodes(ctx);
    const { identity } = ensureIdentity(ctx, existingNodes);
    if (ctx.platform === 'darwin') {
      const result = await connectDevice([], chalk, { ctx });
      if (result) return;
    }
    const hardware = detectHardware();
    console.log(chalk.dim(
      `  Detected: vendor=${hardware.gpu_vendor || 'none'} gpu_count=${hardware.gpu_count} gpu_model=${hardware.gpu_model || 'none'} `
      + `arch=${hardware.gpu_architecture || 'none'} driver=${hardware.driver_version || 'none'} `
      + `docker=${hardware.docker} platform=${hardware.platform}`,
    ));
    if (!hardware.gpu_count) {
      const found = await (ctx.listAdapters || listAdapters)(ctx.platform);
      console.log(chalk.yellow(found.length
        ? `\n  GPU detected: ${found.map((g) => g.name).join(', ')}. The GPU worker cannot use it: nvidia-smi and rocm-smi both not found or returned nothing.`
        : '\n  No GPU detected (nvidia-smi and rocm-smi both not found or returned nothing).'));
      console.log(chalk.dim('  BYO GPU currently supports Linux + NVIDIA or AMD/ROCm.\n'));
    }
    if (!hardware.docker) {
      console.log(chalk.yellow('  Docker was not detected — badgr-node needs Docker to run workloads.\n'));
    }
    let node;
    try {
      if (identity.node_id && !flags.name && flags.mounts.length === 0) {
        try {
          node = await inspectNode(config, identity.node_id);
        } catch (err) {
          if (err.httpStatus !== 404) throw err;
        }
      }
      node ||= await connectNode(config, { name: flags.name, hardware });
    } catch (err) {
      console.error(chalk.red(`\n  ✗ Failed to connect node: ${err.message}\n`));
      process.exit(1);
    }
    ensureIdentity(ctx, [], { node_id: node.node_id });
    console.log(chalk.green(`\n  ✓ Connected ${chalk.bold(node.name)} (${node.node_id})`));
    console.log(chalk.dim(`    ${hardware.gpu_count} × ${hardware.gpu_model || 'unknown GPU'} — private, not listed on the marketplace\n`));

    const hasPython3 = python3Available();
    if (!hardware.gpu_count || !hardware.docker || !hasPython3) {
      const missing = [
        !hardware.gpu_count && 'GPU (nvidia-smi/rocm-smi)',
        !hardware.docker && 'Docker',
        !hasPython3 && 'python3',
      ].filter(Boolean).join(', ');
      console.log(chalk.yellow(`  Not starting the worker automatically — missing: ${missing}.`));
      console.log(`  Once fixed, start it with:`);
      const mountArgs = flags.mounts.map((m) => `--mount ${m}`).join(' ');
      console.log(chalk.cyan(`    python3 "${WORKER_SCRIPT}" --node-id ${node.node_id} --api-key <your-api-key>${mountArgs ? ` ${mountArgs}` : ''}\n`));
      return;
    }

    if (existingNodes.some((item) => item.node_id === node.node_id && item.running)) {
      console.log('  Worker is already running.');
      return;
    }
    const { pid, logPath } = startWorker(ctx, config, node, flags.mounts);
    console.log(`  Worker started (pid ${pid}) — this node is now receiving jobs.`);
    if (flags.mounts.length) {
      console.log(chalk.dim(`    Host mounts: ${flags.mounts.join(', ')}`));
    }
    console.log(chalk.dim(`    Logs: ${logPath}\n`));
    return;
  }

  if (sub === 'list') {
    let nodes;
    try {
      nodes = await listNodes(config);
    } catch (err) {
      console.error(chalk.red(`\n  ✗ Failed to list nodes: ${err.message}\n`));
      process.exit(1);
    }
    if (rest.includes('--json')) {
      // Read by Badgr Local's "Connected devices": names and state only.
      console.log(JSON.stringify({ nodes: nodes.map((n) => ({ nodeId: n.node_id, name: n.name, gpu: n.hardware?.gpu_model ?? null, gpuCount: n.hardware?.gpu_count ?? 0, online: Boolean(n.online), visibility: n.visibility ?? null })) }));
      return;
    }
    if (!nodes.length) {
      console.log(chalk.dim('\n  No connected nodes. Run `badgr node connect` on a machine with an NVIDIA or AMD/ROCm GPU.\n'));
      return;
    }
    console.log(chalk.bold('\nMy GPUs\n'));
    for (const n of nodes) {
      const status = n.online ? chalk.green('online') : chalk.dim('offline');
      const hw = n.hardware || {};
      console.log(`  ${chalk.bold(n.name)}  ${chalk.dim(n.node_id)}`);
      console.log(`    ${hw.gpu_count || 0} × ${hw.gpu_model || 'unknown'}   ${status}   ${n.visibility}`);
    }
    console.log();
    return;
  }

  if (sub === 'inspect' || sub === 'status') {
    const nodeId = resolveNodeIdArg(config, rest);
    if (!nodeId) { console.error(chalk.red(`\n  Usage: badgr node ${sub} <node-id>\n`)); process.exit(1); }
    let node;
    try {
      node = await inspectNode(config, nodeId);
    } catch (err) {
      console.error(chalk.red(`\n  ✗ ${err.message}\n`));
      process.exit(1);
    }
    console.log(chalk.bold(`\n${node.name}  ${chalk.dim(node.node_id)}\n`));
    console.log(JSON.stringify(node, null, 2));
    console.log();
    return;
  }

  if (sub === 'disable') {
    const nodeId = resolveNodeIdArg(config, rest);
    if (!nodeId) { console.error(chalk.red('\n  Usage: badgr node disable <node-id>\n')); process.exit(1); }
    try {
      await disableNode(config, nodeId);
    } catch (err) {
      console.error(chalk.red(`\n  ✗ ${err.message}\n`));
      process.exit(1);
    }
    console.log(chalk.green(`\n  ✓ Disabled ${nodeId} — it will no longer receive new jobs.\n`));
    return;
  }

  if (sub === 'remove' || sub === 'disconnect') {
    const nodeId = resolveNodeIdArg(config, rest);
    if (!nodeId) { console.error(chalk.red(`\n  Usage: badgr node ${sub} <node-id>\n`)); process.exit(1); }
    try {
      await removeNode(config, nodeId);
    } catch (err) {
      console.error(chalk.red(`\n  ✗ ${err.message}\n`));
      process.exit(1);
    }
    console.log(chalk.green(`\n  ✓ Disconnected ${nodeId}\n`));
    return;
  }

  console.log(chalk.bold('\nbadgr node — manage your own connected GPUs\n'));
  console.log('  badgr node connect [--name <name>] [--mount HOST:CONTAINER[:ro] ...]');
  console.log('                                        Connect this machine\'s GPU (private)');
  console.log('  badgr node list                      List your connected nodes');
  console.log('  badgr node status <node-id>           Show one node\'s status/details (alias: inspect)');
  console.log('  badgr node disable <node-id>          Stop a node from receiving new jobs');
  console.log('  badgr node disconnect <node-id>        Disconnect and forget a node (alias: remove)\n');
}
