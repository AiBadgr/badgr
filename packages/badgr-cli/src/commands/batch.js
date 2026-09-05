/**
 * badgr batch — generic containerized batch-job runner.
 *
 *   badgr batch run <workload.yml>
 *   badgr batch status <run_id>
 *   badgr batch logs <run_id>
 *   badgr batch artifacts <run_id>
 *   badgr batch receipt <run_id>
 *   badgr batch compare <run_a> <run_b>
 *
 * This is the generic bridge from `badgr run` into non-vLLM GPU workloads
 * (CV batch, video batch, scientific batch, Monte Carlo, sim, physical-AI
 * eval) — a thin wrapper over the same /v1/run + monitorBatchJob primitives
 * `badgr train`/`transcribe`/`embed` already use, not a new execution path.
 */
import { existsSync, readFileSync, unlinkSync, statSync, readdirSync } from 'fs';
import { join, resolve } from 'path';
import os from 'os';

import { CONFIG_DIR } from '../config.js';
import { ensureBadgrReady, ensureLoggedInReady } from '../onboarding.js';
import { parseWorkloadYaml } from '../workloadSpec.js';
import { addReceipt, updateReceipt, generateReceiptId, loadStore, selectedComputeFromDeployment } from '../store.js';
import { normalizeTier, callWithFallback } from '../fallback.js';
import { monitorBatchJob, fmtRuntime } from '../batch.js';
import { runFanOut, DEFAULT_CONCURRENCY } from '../fanout.js';
import { uploadBlob } from '../api.js';
import { downloadAndExtractArtifact } from '../artifactDownload.js';
import { printCapacityPreview, formatTierLabel } from '../progress.js';
import { logsCommand } from './logs.js';

// Server-side watchdog / batch.js reason strings, mapped to the vocabulary
// the batch spec asks for. The raw reason is always shown too.
const FAILURE_REASON_LABELS = {
  max_runtime:          'runtime_limit_exceeded',
  'max-runtime':         'runtime_limit_exceeded',
  max_cost:             'cost_cap_exceeded',
  'max-cost':            'cost_cap_exceeded',
  provisioning_timeout: 'provisioning_timeout',
  idle_timeout:         'idle_timeout',
  infrastructure:       'infrastructure_failure',
  interrupted:          'interrupted_by_user',
};

export function displayFailureReason(raw) {
  if (!raw) return null;
  return FAILURE_REASON_LABELS[raw] ?? raw;
}

function artifactsDir(runId) {
  return join(CONFIG_DIR, 'batch-artifacts', runId);
}

function findBatchRun(runId) {
  const { receipts } = loadStore();
  return receipts.find(r => r.receiptId === runId || r.deploymentId === runId) ?? null;
}

async function apiRequest(config, path, opts = {}) {
  const { callApi } = await import('../api.js');
  return callApi(path, { apiKey: config.apiKey, baseUrl: config.baseUrl, ...opts });
}

// ---------------------------------------------------------------------------
// inputs archive (tar.gz, member paths = container path minus leading '/')
// ---------------------------------------------------------------------------

let _archiveTmpFileCounter = 0;

// Date.now() alone collides when --fan-out builds multiple archives
// concurrently (millisecond resolution, sub-millisecond call spacing) — a
// monotonic counter makes every call's tmp path unique regardless of
// timing. Exported as a pure function so the uniqueness guarantee is
// directly unit-testable without exercising the real filesystem/archiver.
export function nextArchiveTmpFile() {
  return join(os.tmpdir(), `badgr-batch-inputs-${Date.now()}-${++_archiveTmpFileCounter}.tar.gz`);
}

async function _buildInputsArchive(inputs, chalk) {
  const { default: archiver } = await import('archiver');
  const { createWriteStream } = await import('fs');
  const tmpFile = nextArchiveTmpFile();

  await new Promise((res, rej) => {
    const output = createWriteStream(tmpFile);
    const archive = archiver('tar', { gzip: true, gzipOptions: { level: 6 } });
    output.on('close', res);
    archive.on('error', rej);
    archive.pipe(output);
    for (const { localPath, containerPath } of inputs) {
      if (!existsSync(localPath)) {
        rej(new Error(`Input not found: ${localPath} (declared as ${containerPath})`));
        return;
      }
      const memberName = containerPath.replace(/^\/+/, '');
      const stat = statSync(localPath);
      if (stat.isDirectory()) {
        archive.directory(localPath, memberName);
      } else {
        archive.file(localPath, { name: memberName });
      }
    }
    archive.finalize();
  });

  return tmpFile;
}

async function _uploadInputsArchive(config, inputs, chalk) {
  process.stdout.write(chalk.dim('  Packing inputs...'));
  const tmpFile = await _buildInputsArchive(inputs, chalk);
  const sizeMb = (statSync(tmpFile).size / 1024 / 1024).toFixed(1);
  process.stdout.write(chalk.dim(` ${sizeMb} MB\n`));

  process.stdout.write(chalk.dim('  Uploading inputs...'));
  const fileData = readFileSync(tmpFile);
  let uploadResp;
  try {
    uploadResp = await uploadBlob(config, { data: fileData, filename: 'inputs.tar.gz', contentType: 'application/gzip' });
  } catch (err) {
    throw new Error(
      `Inputs upload failed: ${err.message}\n` +
      `  No GPU has been provisioned yet — nothing was billed. Fix the upload (check network/API key) and re-run.`,
    );
  } finally {
    unlinkSync(tmpFile);
  }
  process.stdout.write(chalk.dim(' done\n'));
  return uploadResp.code_uri;
}

// ---------------------------------------------------------------------------
// output artifacts: fetch metadata → download tar.gz → extract
// ---------------------------------------------------------------------------

async function _fetchArtifactMetadata(config, runId) {
  try {
    return await apiRequest(config, `/deployments/${runId}/artifacts`);
  } catch (err) {
    if (err.httpStatus === 404) {
      throw new Error(
        `No artifact was ever uploaded for run ${runId}. This means either: the workload had no ` +
        `\`outputs:\` declared, the command failed before producing any of them, or the runner ` +
        `could not reach Badgr to upload (check \`badgr batch logs ${runId}\` for an upload error).`,
      );
    }
    if (err.httpStatus === 410) {
      throw new Error(`Artifact for run ${runId} has expired (48h retention) and can no longer be downloaded.`);
    }
    throw err;
  }
}

async function downloadAndExtractArtifacts(config, runId) {
  await _fetchArtifactMetadata(config, runId); // 404/410 raise their own clear messages before we even try downloading
  const destDir = artifactsDir(runId);
  try {
    await downloadAndExtractArtifact(config, runId, destDir);
  } catch (err) {
    throw new Error(
      `Artifact download failed for run ${runId}: ${err.httpStatus ?? ''} ${err.statusText ?? err.message}. ` +
      `The upload succeeded (metadata exists) but the file itself couldn't be fetched — retry, ` +
      `or check backend storage (BADGR_STORAGE_DIR) if this persists.`,
    );
  }
  return destDir;
}

export function missingOutputPaths(destDir, declaredOutputs) {
  return declaredOutputs.filter(p => !existsSync(join(destDir, p)));
}

export function readMetricFile(destDir, metricFilePath) {
  const full = join(destDir, metricFilePath);
  if (!existsSync(full)) return null;
  try {
    return JSON.parse(readFileSync(full, 'utf8'));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// badgr batch run <workload.yml>
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// badgr batch run <workload.yml> --fan-out <dir>
//
// "Run one program across many inputs" — the single non-trivial pattern
// that covers batch inference, rendering frames, Monte Carlo sweeps, robotics
// scenarios, and dozens of other superficially different verticals. One
// deployment per file in <dir>, run in parallel, rolled up into one summary.
// Shares its submit/monitor/summarize loop with `badgr sbatch --array` via
// ../fanout.js — same "N independent tasks" shape, two entry points.
// ---------------------------------------------------------------------------

function listFanOutFiles(dir) {
  return readdirSync(dir, { withFileTypes: true })
    .filter(e => e.isFile())
    .map(e => e.name)
    .sort();
}

async function runFanOutSubcommand(config, spec, flags, chalk, yamlPath) {
  if (spec.inputs.length !== 1) {
    console.error(chalk.red(
      `\n  ✗ --fan-out requires workload.yml to declare exactly one inputs: entry ` +
      `(the file that varies per task) — found ${spec.inputs.length}.\n`,
    ));
    process.exitCode = 1;
    return;
  }
  const fanOutDir = resolve(flags.fanOut);
  if (!existsSync(fanOutDir) || !statSync(fanOutDir).isDirectory()) {
    console.error(chalk.red(`\n  ✗ --fan-out path is not a directory: ${fanOutDir}\n`));
    process.exitCode = 1;
    return;
  }
  if (flags.maxConcurrency != null && (!Number.isInteger(flags.maxConcurrency) || flags.maxConcurrency < 1)) {
    console.error(chalk.red(`\n  ✗ --max-concurrency must be a positive integer, got: ${flags.maxConcurrency}\n`));
    process.exitCode = 1;
    return;
  }
  let files = listFanOutFiles(fanOutDir);
  if (files.length === 0) {
    console.error(chalk.red(`\n  ✗ --fan-out directory has no files: ${fanOutDir}\n`));
    process.exitCode = 1;
    return;
  }
  if (flags.only?.length) {
    const onlySet = new Set(flags.only);
    const missing = flags.only.filter(f => !files.includes(f));
    if (missing.length) {
      console.error(chalk.red(`\n  ✗ --only names file(s) not found in ${fanOutDir}: ${missing.join(', ')}\n`));
      process.exitCode = 1;
      return;
    }
    files = files.filter(f => onlySet.has(f));
  }

  const [{ containerPath }] = spec.inputs;
  const effectiveTier = normalizeTier(flags.tier);
  const concurrency = flags.maxConcurrency ?? DEFAULT_CONCURRENCY;
  const resolvedGpu = flags.gpu ? flags.gpu.toUpperCase().replace(/-/g, '_') : 'AUTO';

  console.log(chalk.bold(`\n📦 Batch fan-out: ${spec.name}\n`));
  console.log(`  ${chalk.bold('Image:')}        ${spec.image}`);
  console.log(`  ${chalk.bold('Command:')}      ${spec.command.join(' ')}`);
  console.log(`  ${chalk.bold('Inputs dir:')}   ${fanOutDir} (${files.length} task(s), max ${Math.min(concurrency, files.length)} concurrent)`);
  console.log(`  ${chalk.bold('GPU:')}          ${resolvedGpu}`);
  console.log(`  ${chalk.bold('Tier:')}         ${formatTierLabel(effectiveTier)}`);
  console.log(`  ${chalk.bold('Max cost:')}     $${spec.maxCost.toFixed(2)} per task`);
  console.log(`  ${chalk.bold('Max runtime:')}  ${spec.maxRuntimeMinutes}min per task`);
  console.log();

  if (flags.dryRun) {
    console.log(chalk.bold(`⚡ Dry run — no GPU will be provisioned (${files.length} task(s) would be submitted)\n`));
    await printCapacityPreview(chalk, config, { gpu: resolvedGpu, region: flags.region?.toUpperCase() });
    return;
  }

  const { results, allSucceeded, submittedCount, failedSubmitCount } = await runFanOut({
    tasks: files,
    concurrency,
    onSubmitError: (file, err) => {
      if (err.isPaymentRequired) console.error(chalk.yellow(err.message));
      else console.error(chalk.red(`  ✗ ${file} failed to submit: ${err.message}`));
    },
    submitTask: async (file) => {
      process.stdout.write(chalk.dim(`  Submitting ${file}...\n`));
      const localPath = join(fanOutDir, file);
      const inputsArchiveUrl = await _uploadInputsArchive(config, [{ localPath, containerPath }], chalk);

      const envObj = { ...spec.env, BADGR_INPUTS_ARCHIVE_URL: inputsArchiveUrl, BADGR_FANOUT_INPUT: file };
      if (spec.outputs.length > 0) envObj.BADGR_OUTPUT_PATHS_JSON = JSON.stringify(spec.outputs);

      const body = {
        image: spec.image,
        command: spec.command,
        custom_image: true,
        gpu: flags.gpu ? flags.gpu.toUpperCase().replace(/-/g, '_') : 'AUTO',
        gpu_count: 1,
        ...(flags.region ? { region: flags.region.toUpperCase() } : {}),
        tier: effectiveTier,
        env: envObj,
        name: `${spec.name}-${file.replace(/[^\w.-]/g, '_')}`,
        max_cost_usd: spec.maxCost,
        max_runtime_seconds: spec.maxRuntimeMinutes * 60,
      };
      const dep = await callWithFallback(
        '/run',
        { apiKey: config.apiKey, baseUrl: config.baseUrl },
        () => body,
        effectiveTier,
        chalk,
        { thing: `fan-out task (${file})`, cmd: 'badgr batch run --fan-out' },
      );
      const rcptId = dep.receipt_id || generateReceiptId();
      addReceipt({
        receiptId: rcptId,
        action: 'badgr batch run --fan-out',
        deploymentId: dep.deployment_id,
        workloadName: body.name,
        workloadImage: spec.image,
        outputsDeclared: spec.outputs,
        gpu: dep.gpu_type,
        providerRoute: dep.provider ?? null,
        tier: dep.tier ?? null,
        maxCost: spec.maxCost,
        maxRuntime: spec.maxRuntimeMinutes,
        status: dep.status,
        createdAt: new Date().toISOString(),
        fanOutInput: file,
        workloadShape: 'fan-out',
        computeSelected: selectedComputeFromDeployment(dep),
      });
      console.log(`  ${chalk.bold('Run ID:')} ${chalk.cyan(dep.deployment_id)}  ${chalk.dim(file)}`);
      return { deploymentId: dep.deployment_id, receiptId: rcptId, ratePerHour: dep.cost_per_hour || 0 };
    },
    monitorTask: async ({ deploymentId, receiptId, ratePerHour }) => {
      const result = await monitorBatchJob(config, deploymentId, receiptId, {
        chalk,
        maxRuntimeMs: spec.maxRuntimeMinutes * 60 * 1000,
        maxCost: spec.maxCost,
        ratePerHour,
      });
      let dep2 = null;
      try {
        dep2 = await apiRequest(config, `/deployments/${deploymentId}`);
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
    console.error(chalk.red('\n  ✗ No fan-out tasks were submitted\n'));
    process.exitCode = 1;
    return;
  }

  console.log(chalk.bold(`\n📦 Fan-out summary: ${spec.name}\n`));
  for (const r of results) {
    if (r.error) {
      console.log(`  ${chalk.red('✗')} ${r.task}  ${chalk.dim('never submitted')}`);
      continue;
    }
    const icon = r.succeeded ? chalk.green('✓') : chalk.red('✗');
    console.log(`  ${icon} ${r.task}  ${r.deploymentId}  ${r.status}  ${fmtRuntime(r.runtimeMs)}`);
  }
  if (failedSubmitCount) console.log(chalk.red(`  ${failedSubmitCount} task(s) never submitted`));

  console.log();
  if (allSucceeded) {
    console.log(chalk.green(`  ✓ Fan-out complete (${files.length}/${files.length} task(s) succeeded)\n`));
  } else {
    const okCount = results.filter(r => r.succeeded).length;
    const failedFiles = results.filter(r => r.error || !r.succeeded).map(r => r.task);
    console.error(chalk.red(`  ✗ Fan-out incomplete (${okCount}/${files.length} task(s) succeeded)\n`));
    if (failedFiles.length) {
      console.log(chalk.dim('  Rerun only the failed task(s):'));
      console.log(chalk.cyan(`    badgr batch run ${yamlPath} --fan-out ${fanOutDir} --only ${failedFiles.join(',')}\n`));
    }
    process.exitCode = 1;
  }
}

async function runSubcommand(config, args, chalk) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--tier')   { flags.tier = args[++i]; continue; }
    if (args[i] === '--region') { flags.region = args[++i]; continue; }
    if (args[i] === '--gpu')    { flags.gpu = args[++i]; continue; }
    if (args[i] === '--fan-out') { flags.fanOut = args[++i]; continue; }
    if (args[i] === '--max-concurrency') { flags.maxConcurrency = parseInt(args[++i], 10); continue; }
    if (args[i] === '--only') { flags.only = args[++i].split(',').map(s => s.trim()).filter(Boolean); continue; }
    if (args[i] === '--dry-run') { flags.dryRun = true; continue; }
    positional.push(args[i]);
  }
  const yamlPath = positional[0];
  if (!yamlPath) {
    console.error(chalk.red('\n  Usage: badgr batch run <workload.yml>\n'));
    process.exitCode = 1;
    return;
  }

  config = await ensureBadgrReady(config, chalk);

  let spec;
  try {
    spec = parseWorkloadYaml(resolve(yamlPath));
  } catch (err) {
    console.error(chalk.red(`\n  ✗ ${err.message}\n`));
    process.exitCode = 1;
    return;
  }

  if (flags.fanOut) {
    return runFanOutSubcommand(config, spec, flags, chalk, yamlPath);
  }

  const resolvedGpu = flags.gpu ? flags.gpu.toUpperCase().replace(/-/g, '_') : 'AUTO';
  const previewTier = normalizeTier(flags.tier);

  console.log(chalk.bold(`\n📦 Batch: ${spec.name}\n`));
  console.log(`  ${chalk.bold('Image:')}        ${spec.image}`);
  console.log(`  ${chalk.bold('Command:')}      ${spec.command.join(' ')}`);
  console.log(`  ${chalk.bold('GPU:')}          ${resolvedGpu}`);
  console.log(`  ${chalk.bold('Tier:')}         ${formatTierLabel(previewTier)}`);
  console.log(`  ${chalk.bold('Max cost:')}     $${spec.maxCost.toFixed(2)}`);
  console.log(`  ${chalk.bold('Max runtime:')}  ${spec.maxRuntimeMinutes}min`);
  if (spec.inputs.length)  console.log(`  ${chalk.bold('Inputs:')}       ${spec.inputs.length} path(s)`);
  if (spec.outputs.length) console.log(`  ${chalk.bold('Outputs:')}      ${spec.outputs.join(', ')}`);
  console.log();

  if (flags.dryRun) {
    console.log(chalk.bold('⚡ Dry run — no GPU will be provisioned\n'));
    await printCapacityPreview(chalk, config, { gpu: resolvedGpu, region: flags.region?.toUpperCase() });
    return;
  }

  let inputsArchiveUrl = null;
  if (spec.inputs.length > 0) {
    try {
      inputsArchiveUrl = await _uploadInputsArchive(config, spec.inputs, chalk);
    } catch (err) {
      console.error(chalk.red(`\n  ✗ ${err.message}\n`));
      process.exitCode = 1;
      return;
    }
  }

  const effectiveTier = normalizeTier(flags.tier);
  const envObj = { ...spec.env };
  if (inputsArchiveUrl) envObj.BADGR_INPUTS_ARCHIVE_URL = inputsArchiveUrl;
  if (spec.outputs.length > 0) envObj.BADGR_OUTPUT_PATHS_JSON = JSON.stringify(spec.outputs);

  function buildBody(tierOverride) {
    return {
      image: spec.image,
      command: spec.command,
      custom_image: true, // run spec.image directly — it must embed the badgr-runner entrypoint contract
      gpu: flags.gpu ? flags.gpu.toUpperCase().replace(/-/g, '_') : 'AUTO',
      gpu_count: 1,
      ...(flags.region ? { region: flags.region.toUpperCase() } : {}),
      tier: tierOverride || effectiveTier,
      env: envObj,
      name: spec.name,
      max_cost_usd: spec.maxCost,
      max_runtime_seconds: spec.maxRuntimeMinutes * 60,
    };
  }

  process.stdout.write(chalk.dim('  Finding suitable capacity...\n'));

  let dep;
  try {
    dep = await callWithFallback(
      '/run',
      { apiKey: config.apiKey, baseUrl: config.baseUrl },
      buildBody,
      effectiveTier,
      chalk,
      { thing: 'batch workload', cmd: 'badgr batch run' },
    );
  } catch (err) {
    if (err.isPaymentRequired) {
      console.error(chalk.yellow(err.message));
      process.exitCode = 1;
      return;
    }
    console.error(err.message);
    process.exitCode = 1;
    return;
  }

  const rcptId = dep.receipt_id || generateReceiptId();
  addReceipt({
    receiptId: rcptId,
    action: 'badgr batch run',
    deploymentId: dep.deployment_id,
    workloadName: spec.name,
    workloadImage: spec.image,
    outputsDeclared: spec.outputs,
    successMetric: spec.successMetric,
    gpu: dep.gpu_type,
    providerRoute: dep.provider ?? null,
    tier: dep.tier ?? null,
    maxCost: spec.maxCost,
    maxRuntime: spec.maxRuntimeMinutes,
    status: dep.status,
    createdAt: new Date().toISOString(),
    workloadShape: 'container-batch',
    computeSelected: selectedComputeFromDeployment(dep),
  });

  const rate = dep.cost_per_hour || 0;
  console.log(chalk.dim('  Capacity found.\n'));
  console.log(chalk.bold(`  Run ID:  ${chalk.cyan(dep.deployment_id)}`));
  console.log(`  ${chalk.bold('GPU:')}      ${dep.gpu_type} × ${dep.gpu_count}`);
  if (rate > 0) console.log(`  ${chalk.bold('Rate:')}     $${rate.toFixed(2)}/hr`);
  console.log(`  ${chalk.bold('Receipt:')}  ${chalk.dim(rcptId)}`);

  const result = await monitorBatchJob(config, dep.deployment_id, rcptId, {
    chalk,
    maxRuntimeMs: spec.maxRuntimeMinutes * 60 * 1000,
    maxCost: spec.maxCost,
    ratePerHour: rate,
  });

  console.log();
  const finalCost = rate * (result.runtimeMs / 3_600_000);
  console.log(`  ${chalk.bold('Runtime:')}  ${fmtRuntime(result.runtimeMs)}`);
  if (rate > 0) console.log(`  ${chalk.bold('Cost:')}     $${finalCost.toFixed(4)}`);

  let dep2;
  try {
    dep2 = await apiRequest(config, `/deployments/${dep.deployment_id}`);
  } catch {
    dep2 = null;
  }
  const failureReason = displayFailureReason(dep2?.failure_reason);
  if (failureReason) console.log(`  ${chalk.bold('Failure reason:')} ${chalk.red(failureReason)}`);
  console.log(`  ${chalk.bold('Teardown:')} ${dep2?.teardown_ok === 'ok' ? chalk.green('ok') : dep2?.teardown_ok === 'failed' ? chalk.red('failed') : chalk.dim('n/a')}`);
  console.log(`  ${chalk.bold('Receipt:')}  ${chalk.dim(rcptId)}`);

  // Artifacts — best-effort; a job that never produced output paths (or
  // that failed before the runner could upload) simply has none.
  let missing = [];
  if (spec.outputs.length > 0) {
    try {
      const destDir = await downloadAndExtractArtifacts(config, dep.deployment_id);
      missing = missingOutputPaths(destDir, spec.outputs);
      console.log(`  ${chalk.bold('Artifacts:')} ${destDir}`);
      if (missing.length > 0) {
        console.log(chalk.yellow(`    Missing declared output paths: ${missing.join(', ')}`));
      }
      if (spec.successMetric) {
        const metrics = readMetricFile(destDir, spec.successMetric.file);
        if (metrics && spec.successMetric.key in metrics) {
          const value = metrics[spec.successMetric.key];
          console.log(`  ${chalk.bold(spec.successMetric.key + ':')} ${value}`);
          if (Array.isArray(metrics.scenarios)) {
            const failed = metrics.scenarios.filter(s => s.passed === false).map(s => s.id);
            if (failed.length > 0) console.log(`  ${chalk.bold('Failed scenarios:')} ${failed.join(', ')}`);
          }
        }
      }
    } catch (err) {
      console.log(chalk.dim(`  Artifacts not available: ${err.message}`));
    }
  }

  updateReceipt(rcptId, {
    status: dep2?.status ?? result.status,
    failureReason: dep2?.failure_reason ?? null,
    teardownOk: dep2?.teardown_ok ?? null,
    runtimeSeconds: dep2?.runtime_seconds ?? Math.round(result.runtimeMs / 1000),
    finalCost: dep2?.accrued_cost_usd ?? finalCost,
    provider: dep2?.provider ?? null,
    missingOutputs: missing,
  });

  const incomplete = spec.outputs.length > 0 && missing.length > 0;
  const succeeded = ['succeeded', 'completed'].includes(dep2?.status ?? result.status) && !incomplete;
  if (succeeded) {
    console.log(chalk.green('\n  ✓ Batch run complete\n'));
  } else if (incomplete) {
    console.error(chalk.red(`\n  ✗ Batch run incomplete — missing declared outputs\n`));
    process.exitCode = 1;
  } else {
    console.error(chalk.red('\n  ✗ Batch run failed\n'));
    process.exitCode = 1;
  }
}

// ---------------------------------------------------------------------------
// badgr batch status <run_id>
// ---------------------------------------------------------------------------

async function statusSubcommand(config, args, chalk) {
  const runId = args[0];
  if (!runId) {
    console.error(chalk.red('\n  Usage: badgr batch status <run_id>\n'));
    process.exitCode = 1;
    return;
  }
  config = await ensureLoggedInReady(config, chalk);

  let dep;
  try {
    dep = await apiRequest(config, `/deployments/${runId}`);
  } catch (err) {
    console.error(chalk.red(`\n  ✗ Could not fetch status: ${err.message}\n`));
    process.exitCode = 1;
    return;
  }

  const local = findBatchRun(runId);
  console.log(chalk.bold(`\n📦 Batch run: ${runId}\n`));
  if (local?.workloadName) console.log(`  ${chalk.bold('Workload:')} ${local.workloadName}`);
  console.log(`  ${chalk.bold('Status:')}   ${dep.status}`);
  if (dep.provider) console.log(`  ${chalk.bold('Provider:')} ${dep.provider}`);
  if (dep.runtime_seconds != null) console.log(`  ${chalk.bold('Runtime:')}  ${fmtRuntime(dep.runtime_seconds * 1000)}`);
  if (dep.accrued_cost_usd != null) console.log(`  ${chalk.bold('Cost:')}     $${dep.accrued_cost_usd.toFixed(4)}`);
  const failureReason = displayFailureReason(dep.failure_reason);
  if (failureReason) console.log(`  ${chalk.bold('Failure:')}  ${chalk.red(failureReason)}`);
  console.log(`  ${chalk.bold('Teardown:')} ${dep.teardown_ok === 'ok' ? 'ok' : dep.teardown_ok === 'failed' ? 'failed' : 'n/a'}`);
  console.log();
}

// ---------------------------------------------------------------------------
// badgr batch artifacts <run_id>
// ---------------------------------------------------------------------------

async function artifactsSubcommand(config, args, chalk) {
  const runId = args[0];
  if (!runId) {
    console.error(chalk.red('\n  Usage: badgr batch artifacts <run_id>\n'));
    process.exitCode = 1;
    return;
  }
  config = await ensureLoggedInReady(config, chalk);

  let destDir;
  try {
    destDir = await downloadAndExtractArtifacts(config, runId);
  } catch (err) {
    console.error(chalk.red(`\n  ✗ Could not fetch artifacts: ${err.message}\n`));
    process.exitCode = 1;
    return;
  }

  const local = findBatchRun(runId);
  console.log(chalk.bold(`\n📦 Artifacts: ${runId}\n`));
  console.log(`  ${chalk.bold('Extracted to:')} ${destDir}\n`);

  function walk(dir, prefix = '') {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const rel = prefix ? `${prefix}/${entry}` : entry;
      if (statSync(full).isDirectory()) {
        walk(full, rel);
      } else {
        console.log(`  ${chalk.dim(rel)}`);
      }
    }
  }
  walk(destDir);

  if (local?.outputsDeclared?.length) {
    const missing = missingOutputPaths(destDir, local.outputsDeclared);
    if (missing.length > 0) {
      console.log(chalk.yellow(`\n  Missing declared output paths: ${missing.join(', ')}`));
    }
  }
  console.log();
}

// ---------------------------------------------------------------------------
// badgr batch receipt <run_id>
// ---------------------------------------------------------------------------

async function receiptSubcommand(config, args, chalk) {
  const runId = args[0];
  if (!runId) {
    console.error(chalk.red('\n  Usage: badgr batch receipt <run_id>\n'));
    process.exitCode = 1;
    return;
  }
  config = await ensureLoggedInReady(config, chalk);

  const local = findBatchRun(runId);
  let dep = null;
  try {
    dep = await apiRequest(config, `/deployments/${runId}`);
  } catch {
    dep = null;
  }

  if (!local && !dep) {
    console.error(chalk.red(`\n  Receipt not found: ${runId}\n`));
    process.exitCode = 1;
    return;
  }

  console.log(chalk.bold(`\n🧾 Batch receipt: ${runId}\n`));
  console.log(`  ${chalk.bold('Workload:')}  ${local?.workloadName ?? '—'}`);
  console.log(`  ${chalk.bold('Image:')}     ${local?.workloadImage ?? '—'}`);
  console.log(`  ${chalk.bold('Status:')}    ${dep?.status ?? local?.status ?? '—'}`);
  console.log(`  ${chalk.bold('Provider:')}  ${dep?.provider ?? local?.provider ?? '—'}`);
  const runtimeS = dep?.runtime_seconds ?? local?.runtimeSeconds;
  if (runtimeS != null) console.log(`  ${chalk.bold('Runtime:')}   ${fmtRuntime(runtimeS * 1000)}`);
  const cost = dep?.accrued_cost_usd ?? local?.finalCost;
  if (cost != null) console.log(`  ${chalk.bold('Cost:')}      $${cost.toFixed(4)}`);
  const failureReason = displayFailureReason(dep?.failure_reason ?? local?.failureReason);
  if (failureReason) console.log(`  ${chalk.bold('Failure:')}   ${chalk.red(failureReason)}`);
  const teardownOk = dep?.teardown_ok ?? local?.teardownOk;
  console.log(`  ${chalk.bold('Teardown:')}  ${teardownOk === 'ok' ? 'ok' : teardownOk === 'failed' ? 'failed' : 'n/a'}`);
  console.log(`  ${chalk.bold('Artifacts:')} ${existsSync(artifactsDir(runId)) ? artifactsDir(runId) : chalk.dim('not fetched — run `badgr batch artifacts ' + runId + '`')}`);
  if (local?.missingOutputs?.length) {
    console.log(chalk.yellow(`  Missing outputs: ${local.missingOutputs.join(', ')}`));
  }
  console.log();
}

// ---------------------------------------------------------------------------
// badgr batch compare <run_a> <run_b>
// ---------------------------------------------------------------------------

export async function resolveMetric(config, ref, flags, chalk) {
  // Direct path to a metrics.json file — for easy testing without a live run.
  if (ref.endsWith('.json') && existsSync(resolve(ref))) {
    const metrics = JSON.parse(readFileSync(resolve(ref), 'utf8'));
    const key = flags.key ?? 'pass_rate';
    const higherIsBetter = flags.higherIsBetter ?? true;
    return { ref, key, higherIsBetter, value: metrics[key] };
  }

  // Run ID — use the declared success_metric from the local receipt.
  const local = findBatchRun(ref);
  if (!local?.successMetric) {
    throw new Error(`No success_metric known for run ${ref} (run \`badgr batch run\` with success_metric set, or pass a metrics.json path directly)`);
  }
  const destDir = existsSync(artifactsDir(ref)) ? artifactsDir(ref) : await downloadAndExtractArtifacts(config, ref);
  const metrics = readMetricFile(destDir, local.successMetric.file);
  if (!metrics) throw new Error(`Could not read ${local.successMetric.file} for run ${ref}`);
  return {
    ref,
    key: local.successMetric.key,
    higherIsBetter: local.successMetric.higherIsBetter,
    value: metrics[local.successMetric.key],
  };
}

async function compareSubcommand(config, args, chalk) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--key') { flags.key = args[++i]; continue; }
    if (args[i] === '--higher-is-better') { flags.higherIsBetter = args[++i] !== 'false'; continue; }
    positional.push(args[i]);
  }
  const [runA, runB] = positional;
  if (!runA || !runB) {
    console.error(chalk.red('\n  Usage: badgr batch compare <run_a> <run_b>\n'));
    process.exitCode = 1;
    return;
  }

  let a, b;
  try {
    a = await resolveMetric(config, runA, flags, chalk);
    b = await resolveMetric(config, runB, flags, chalk);
  } catch (err) {
    console.error(chalk.red(`\n  ✗ ${err.message}\n`));
    process.exitCode = 1;
    return;
  }

  if (typeof a.value !== 'number' || typeof b.value !== 'number') {
    console.error(chalk.red(`\n  ✗ Metric "${a.key}" is not numeric on one or both runs\n`));
    process.exitCode = 1;
    return;
  }

  const delta = b.value - a.value;
  const higherIsBetter = a.higherIsBetter;
  const improved = higherIsBetter ? delta > 0 : delta < 0;
  const regressed = higherIsBetter ? delta < 0 : delta > 0;

  console.log(chalk.bold(`\n📊 Compare: ${runA} vs ${runB}\n`));
  console.log(`  ${chalk.bold('Metric:')}  ${a.key}`);
  console.log(`  ${chalk.bold(runA + ':')}  ${a.value}`);
  console.log(`  ${chalk.bold(runB + ':')}  ${b.value}`);
  console.log(`  ${chalk.bold('Delta:')}   ${delta >= 0 ? '+' : ''}${delta}`);

  if (regressed) {
    console.log(chalk.red(`\n  ✗ Regression — ${runB} is worse than ${runA} on ${a.key}\n`));
    process.exitCode = 1;
  } else if (improved) {
    console.log(chalk.green(`\n  ✓ Improvement — ${runB} is better than ${runA} on ${a.key}\n`));
  } else {
    console.log(chalk.dim(`\n  No change on ${a.key}\n`));
  }
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export async function batchCommand(config, args, chalk) {
  const sub = args[0];
  const rest = args.slice(1);

  switch (sub) {
    case 'run':       return runSubcommand(config, rest, chalk);
    case 'status':     return statusSubcommand(config, rest, chalk);
    case 'logs':       return logsCommand(config, rest, chalk);
    case 'artifacts':  return artifactsSubcommand(config, rest, chalk);
    case 'receipt':    return receiptSubcommand(config, rest, chalk);
    case 'compare':    return compareSubcommand(config, rest, chalk);
    default:
      console.error(chalk.red(`Unknown batch subcommand: ${sub || '(none)'}\n`));
      console.log([
        'Usage:',
        '  badgr batch run <workload.yml>',
        '  badgr batch status <run_id>',
        '  badgr batch logs <run_id>',
        '  badgr batch artifacts <run_id>',
        '  badgr batch receipt <run_id>',
        '  badgr batch compare <run_a> <run_b>',
      ].join('\n'));
      process.exitCode = 1;
  }
}
