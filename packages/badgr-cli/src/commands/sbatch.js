/**
 * badgr sbatch <job.slurm> — run an existing Slurm batch script without
 * asking HPC users to redesign their workflow.
 *
 *   badgr sbatch job.slurm
 *   badgr sbatch job.slurm --dry-run
 *   badgr sbatch job.slurm --image myorg/hpc:latest
 *
 * Translates the common 20% of #SBATCH directives (cpus-per-task, mem,
 * gres=gpu:N / gpus, array, time, export, job-name) into the same /run
 * request shape `badgr batch run` submits — this is another entry point
 * into the existing execution path, not a new one. Job arrays (--array)
 * fan out into one deployment per task index, each with
 * SLURM_ARRAY_TASK_ID set, mirroring how a real Slurm array behaves.
 */
import { resolve } from 'path';
import { requireApiKey } from '../config.js';
import { ensureBadgrReady } from '../onboarding.js';
import { loadSlurmScript, envForArrayTask, SlurmParseError } from '../slurm.js';
import { addReceipt, updateReceipt, generateReceiptId, selectedComputeFromDeployment } from '../store.js';
import { normalizeTier, callWithFallback } from '../fallback.js';
import { normalizeGpuType } from '../spec.js';
import { monitorBatchJob, fmtRuntime } from '../batch.js';
import { runFanOut, DEFAULT_CONCURRENCY } from '../fanout.js';
import { callApi } from '../api.js';
import { printCapacityPreview } from '../progress.js';

const DEFAULT_IMAGE = 'python:3.11-slim@sha256:0dd364ba7e10242f07755449e3a3d0e35f9efd987952737b90def6709ab0c5ce';
const DEFAULT_MAX_RUNTIME_MIN = 60;
const DEFAULT_MAX_COST = 2;

function parseSbatchArgs(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--image')        { flags.image = args[++i]; continue; }
    if (args[i] === '--tier')         { flags.tier = args[++i]; continue; }
    if (args[i] === '--region')       { flags.region = args[++i]; continue; }
    if (args[i] === '--max-cost')     { flags.maxCost = parseFloat(args[++i]); continue; }
    if (args[i] === '--max-runtime')  { flags.maxRuntime = parseFloat(args[++i]); continue; }
    if (args[i] === '--max-concurrency') { flags.maxConcurrency = parseInt(args[++i], 10); continue; }
    if (args[i] === '--dry-run')      { flags.dryRun = true; continue; }
    positional.push(args[i]);
  }
  return { flags, positional };
}

/** Translate a parsed Slurm job (or one array task of it) into a /run body. */
export function buildRunBody(job, { image, tier, region, maxCostUsd, maxRuntimeMinutes, taskId = null, arrayJobId = null }) {
  const env = envForArrayTask(job.env, taskId, arrayJobId);
  return {
    image,
    command: ['bash', '-lc', job.command],
    custom_image: image !== DEFAULT_IMAGE,
    gpu: job.gpuCount > 0 ? (job.gpuType ? normalizeGpuType(job.gpuType) : 'AUTO') : 'NONE',
    gpu_count: job.gpuCount > 0 ? job.gpuCount : 1,
    ...(job.gpuCount > 0 ? {} : { no_gpu: true }),
    ...(job.cpus ? { cpu: job.cpus } : {}),
    ...(job.memGb ? { memory_gb: job.memGb } : {}),
    ...(region ? { region: region.toUpperCase() } : {}),
    tier,
    env,
    name: taskId != null ? `${job.name}-${taskId}` : job.name,
    max_cost_usd: maxCostUsd,
    max_runtime_seconds: maxRuntimeMinutes * 60,
  };
}

function printPlan(job, chalk) {
  console.log(chalk.bold(`\n📜 Slurm job: ${job.name}\n`));
  console.log(`  ${chalk.bold('Command:')}      ${job.command.split('\n')[0]}${job.command.includes('\n') ? ' ...' : ''}`);
  if (job.cpus) console.log(`  ${chalk.bold('CPUs:')}         ${job.cpus}`);
  if (job.memGb) console.log(`  ${chalk.bold('Memory:')}       ${job.memGb.toFixed(1)} GB`);
  console.log(`  ${chalk.bold('GPUs:')}         ${job.gpuCount > 0 ? job.gpuCount + (job.gpuType ? ` × ${job.gpuType}` : '') : 'none'}`);
  if (job.timeMinutes) console.log(`  ${chalk.bold('Time limit:')}   ${job.timeMinutes}min`);
  if (job.arrayIndices.length) console.log(`  ${chalk.bold('Array:')}        ${job.arrayIndices.length} task(s) [${job.arrayIndices[0]}..${job.arrayIndices[job.arrayIndices.length - 1]}]`);
  if (Object.keys(job.env).length) console.log(`  ${chalk.bold('Env:')}          ${Object.keys(job.env).join(', ')}`);
  if (job.ignoredDirectives.length) {
    console.log(chalk.yellow(`  Ignored directives (no Badgr equivalent): ${job.ignoredDirectives.join(', ')}`));
  }
  console.log();
}

async function submitOne(config, job, opts, chalk, { taskId = null, arrayJobId = null } = {}) {
  const body = buildRunBody(job, { ...opts, taskId, arrayJobId });
  const effectiveTier = opts.tier;
  const dep = await callWithFallback(
    '/run',
    { apiKey: config.apiKey, baseUrl: config.baseUrl },
    () => body,
    effectiveTier,
    chalk,
    { thing: 'Slurm job', cmd: 'badgr sbatch' },
  );
  const rcptId = dep.receipt_id || generateReceiptId();
  addReceipt({
    receiptId: rcptId,
    action: 'badgr sbatch',
    deploymentId: dep.deployment_id,
    workloadName: body.name,
    workloadImage: body.image,
    gpu: dep.gpu_type,
    providerRoute: dep.provider ?? null,
    tier: dep.tier ?? null,
    maxCost: opts.maxCostUsd,
    maxRuntime: opts.maxRuntimeMinutes,
    status: dep.status,
    createdAt: new Date().toISOString(),
    slurmArrayTaskId: taskId,
    workloadShape: taskId != null ? 'slurm-array' : 'slurm',
    computeRequested: { cpu: job.cpus ?? null, memoryGb: job.memGb ?? null, gpuCount: job.gpuCount, gpuType: job.gpuType ?? null },
    computeSelected: selectedComputeFromDeployment(dep),
  });
  return { dep, rcptId };
}

export async function sbatchCommand(config, args, chalk) {
  const { flags, positional } = parseSbatchArgs(args);
  const scriptPath = positional[0];
  if (!scriptPath) {
    console.error(chalk.red('\n  Usage: badgr sbatch <job.slurm> [--image <image>] [--dry-run]\n'));
    process.exitCode = 1;
    return;
  }

  let job;
  try {
    job = loadSlurmScript(resolve(scriptPath));
  } catch (err) {
    if (err instanceof SlurmParseError) {
      console.error(chalk.red(`\n  ✗ ${err.message}\n`));
      process.exitCode = 1;
      return;
    }
    throw err;
  }

  if (flags.maxConcurrency != null && (!Number.isInteger(flags.maxConcurrency) || flags.maxConcurrency < 1)) {
    console.error(chalk.red(`\n  ✗ --max-concurrency must be a positive integer, got: ${flags.maxConcurrency}\n`));
    process.exitCode = 1;
    return;
  }

  printPlan(job, chalk);

  const opts = {
    image: flags.image || DEFAULT_IMAGE,
    tier: normalizeTier(flags.tier),
    region: flags.region,
    maxCostUsd: flags.maxCost ?? DEFAULT_MAX_COST,
    maxRuntimeMinutes: flags.maxRuntime ?? job.timeMinutes ?? DEFAULT_MAX_RUNTIME_MIN,
  };

  const isArray = job.arrayIndices.length > 0;
  const taskIds = isArray ? job.arrayIndices : [null];
  const concurrency = flags.maxConcurrency ?? DEFAULT_CONCURRENCY;

  const resolvedGpu = job.gpuCount > 0 ? (job.gpuType ? normalizeGpuType(job.gpuType) : 'AUTO') : 'NONE';

  if (flags.dryRun) {
    requireApiKey(config);
    console.log(chalk.dim(`  Dry run — no GPU provisioned. Would submit ${taskIds.length} job(s) (max ${Math.min(concurrency, taskIds.length)} concurrent) with:`));
    console.log(chalk.dim(`  image=${opts.image} gpu=${resolvedGpu} tier=${opts.tier} max_cost=$${opts.maxCostUsd} max_runtime=${opts.maxRuntimeMinutes}min\n`));
    if (resolvedGpu !== 'NONE') await printCapacityPreview(chalk, config, { gpu: resolvedGpu, region: opts.region?.toUpperCase(), maxPrice: undefined });
    return;
  }

  config = await ensureBadgrReady(config, chalk);

  const arrayJobId = isArray ? generateReceiptId() : null;

  if (isArray) {
    console.log(chalk.dim(`  Submitting ${taskIds.length} array task(s), up to ${Math.min(concurrency, taskIds.length)} at a time...\n`));
  }

  const { results, allSucceeded, submittedCount, failedSubmitCount } = await runFanOut({
    tasks: taskIds,
    concurrency,
    onSubmitError: (taskId, err) => {
      if (err.isPaymentRequired) console.error(chalk.yellow(err.message));
      else console.error(chalk.red(`  ✗ Task ${taskId ?? ''} failed to submit: ${err.message}`));
    },
    submitTask: async (taskId) => {
      process.stdout.write(chalk.dim(taskId != null ? `  Submitting array task ${taskId}...\n` : '  Submitting job...\n'));
      const { dep, rcptId } = await submitOne(config, job, opts, chalk, { taskId, arrayJobId });
      console.log(`  ${chalk.bold('Run ID:')} ${chalk.cyan(dep.deployment_id)}${taskId != null ? chalk.dim(` (task ${taskId})`) : ''}`);
      return { deploymentId: dep.deployment_id, receiptId: rcptId, ratePerHour: dep.cost_per_hour || 0 };
    },
    monitorTask: async ({ deploymentId, receiptId, ratePerHour }) => {
      const result = await monitorBatchJob(config, deploymentId, receiptId, {
        chalk,
        maxRuntimeMs: opts.maxRuntimeMinutes * 60 * 1000,
        maxCost: opts.maxCostUsd,
        ratePerHour,
      });
      let dep2 = null;
      try {
        dep2 = await callApi(`/deployments/${deploymentId}`, { apiKey: config.apiKey, baseUrl: config.baseUrl });
      } catch { /* best-effort */ }
      updateReceipt(receiptId, {
        status: dep2?.status ?? result.status,
        failureReason: dep2?.failure_reason ?? null,
        teardownOk: dep2?.teardown_ok ?? null,
        runtimeSeconds: dep2?.runtime_seconds ?? Math.round(result.runtimeMs / 1000),
        finalCost: dep2?.accrued_cost_usd ?? (ratePerHour * (result.runtimeMs / 3_600_000)),
      });
      const status = dep2?.status ?? result.status;
      return { status, succeeded: ['succeeded', 'completed'].includes(status), runtimeMs: result.runtimeMs };
    },
  });

  if (submittedCount === 0) {
    console.error(chalk.red('\n  ✗ No tasks were submitted\n'));
    process.exitCode = 1;
    return;
  }

  console.log(chalk.bold(`\n📜 Slurm job summary: ${job.name}\n`));
  for (const r of results) {
    const label = r.task != null ? `task ${r.task}` : 'job';
    if (r.error) {
      console.log(`  ${chalk.red('✗')} ${label}  ${chalk.dim('never submitted')}`);
      continue;
    }
    const icon = r.succeeded ? chalk.green('✓') : chalk.red('✗');
    console.log(`  ${icon} ${label}  ${r.deploymentId}  ${r.status}  ${fmtRuntime(r.runtimeMs)}`);
  }
  if (failedSubmitCount) console.log(chalk.red(`  ${failedSubmitCount} task(s) never submitted`));

  console.log();
  if (allSucceeded) {
    console.log(chalk.green(`  ✓ Slurm job complete (${taskIds.length}/${taskIds.length} task(s) succeeded)\n`));
  } else {
    const okCount = results.filter(r => r.succeeded).length;
    console.error(chalk.red(`  ✗ Slurm job incomplete (${okCount}/${taskIds.length} task(s) succeeded)\n`));
    process.exitCode = 1;
  }
}
