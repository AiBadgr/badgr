/**
 * badgr train config.yaml [--gpu A100] [--max-cost N] [--max-runtime N]
 *
 * Runs a LoRA/QLoRA/fine-tuning job on GPU.
 * Detects the training framework from config.yaml and selects the right image.
 * Enforces a max-runtime (default 120 min) and streams logs until completion.
 */
import { readFileSync, existsSync } from 'fs';
import { ensureBadgrReady } from '../onboarding.js';
import { addReceipt, updateReceipt, generateReceiptId } from '../store.js';
import { normalizeTier, callWithFallback } from '../fallback.js';
import { monitorBatchJob, fmtRuntime } from '../batch.js';
import { pollJobUntilTerminal, renderJobClosingBlock, printCapacityPreview, formatTierLabel } from '../progress.js';
import { uploadBlob } from '../api.js';
import { parseEnvFlag } from '../envFlag.js';

const MAX_CONFIG_B = 512 * 1024; // 512 KB config limit

// Training images keyed by framework name.
const TRAINING_IMAGES = {
  axolotl: 'winglian/axolotl:main-latest@sha256:60a076aecc9085d712b4511239b2fd4f3b58575c71880d83384ec7cec1e4d5c7',
  unsloth: 'unslothai/unsloth:latest',
  trl:     'huggingface/trl-source:latest',
  generic: 'nvidia/cuda:12.1.0-cudnn8-devel-ubuntu22.04',
};

// Container command per framework — must match what's actually installed in
// TRAINING_IMAGES[framework]. A framework with no entry here has no known
// working command and is blocked in trainCommand() rather than guessed at,
// since a wrong guess still provisions (and bills) the GPU before failing.
const TRAINING_COMMANDS = {
  axolotl: 'echo "$TRAIN_CONFIG_B64" | base64 -d > /tmp/config.yaml && axolotl train /tmp/config.yaml',
  // huggingface/trl-source ships the `trl` CLI (trl sft|dpo|kto --config <yaml>).
  // We default to `sft` — the common case for a plain base_model+dataset config.
  trl:     'echo "$TRAIN_CONFIG_B64" | base64 -d > /tmp/config.yaml && trl sft --config /tmp/config.yaml',
};

// Preferred GPUs for training: VRAM-heavy workloads.
const TRAINING_GPUS = ['A100', 'H100', 'L40S', 'A6000'];

const DEFAULT_MAX_RUNTIME_MIN = 120;

export function parseTrainArgs(args) {
  const flags = {};
  const positional = [];
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === '--gpu')          { flags.gpu = args[++i]; i++; continue; }
    if (a === '--max-cost')     { flags.maxCost = parseFloat(args[++i]); i++; continue; }
    if (a === '--max-price')    { flags.maxPrice = parseFloat(args[++i]); i++; continue; }
    if (a === '--max-runtime')  { flags.maxRuntime = parseFloat(args[++i]); i++; continue; }
    if (a === '--tier')         { flags.tier = args[++i]; i++; continue; }
    if (a === '--region')       { flags.region = args[++i]; i++; continue; }
    if (a === '--framework')    { flags.framework = args[++i]; i++; continue; }
    if (a === '--detach')       { flags.detach = true; i++; continue; }
    if (a === '--env') {
      const kv = args[++i]; i++;
      if (!flags.env) flags.env = [];
      flags.env.push(kv);
      continue;
    }
    positional.push(args[i++]);
  }
  return { configFile: positional[0] || null, flags };
}

/**
 * Detect training framework from config content.
 * Returns 'axolotl' | 'unsloth' | 'trl' | 'generic'.
 */
export function detectFramework(configContent) {
  const s = configContent.toLowerCase();
  if (/axolotl|base_model.*:\s*\S+/.test(s) && !/unsloth/.test(s)) return 'axolotl';
  if (/unsloth/.test(s)) return 'unsloth';
  if (/\btrl\b|sfttrainer|dpotrainer|ppotrainer/.test(s)) return 'trl';
  return 'generic';
}

/**
 * Warn if config references local dataset paths that won't be accessible remotely.
 */
export function findLocalDatasetPaths(configContent) {
  const paths = [];
  // Match: path: ./foo or path: /absolute/path (not s3://, gs://, hf://, https://)
  // Handles both bare `path:` and YAML list-item `- path:` prefixes.
  const re = /^\s*(?:-\s+)?path:\s*(?!s3:|gs:|hf:|https?:|huggingface\/)(['"]?)([./][^\s'"#]+)\1/gm;
  let m;
  while ((m = re.exec(configContent)) !== null) {
    paths.push(m[2]);
  }
  return paths;
}

// ---------------------------------------------------------------------------
// badgr train lora — productized LoRA training via POST /v1/jobs
// ---------------------------------------------------------------------------

export function parseTrainLoraArgs(args) {
  const flags = {};
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === '--base-model')   { flags.baseModel = args[++i]; i++; continue; }
    if (a === '--dataset')      { flags.dataset = args[++i]; i++; continue; }
    if (a === '--file-id')      { flags.fileId = args[++i]; i++; continue; }
    if (a === '--preset')       { flags.preset = args[++i]; i++; continue; }
    if (a === '--max-cost')     { flags.maxCost = parseFloat(args[++i]); i++; continue; }
    if (a === '--max-runtime')  { flags.maxRuntime = parseFloat(args[++i]); i++; continue; }
    if (a === '--tier')         { flags.tier = args[++i]; i++; continue; }
    if (a === '--gpu-type')     { flags.gpuType = args[++i]; i++; continue; }
    if (a === '--resume')       { flags.resume = args[++i]; i++; continue; }
    if (a === '--dry-run')      { flags.dryRun = true; i++; continue; }
    i++;
  }
  return flags;
}

// Mirror of the backend's own LORA_PRESETS — display only, server is authoritative.
export const LORA_PRESET_INFO = {
  small:  { gpu_type: 'RTX_4090', rank: 16, epochs: 3, description: 'Fast, low-cost — good default for most datasets' },
  medium: { gpu_type: 'A100',     rank: 32, epochs: 5, description: 'Larger rank/more epochs — bigger datasets or higher quality' },
};

export async function trainLoraCommand(config, args, chalk) {
  const { callApi } = await import('../api.js');
  const { addReceipt, generateReceiptId } = await import('../store.js');
  const flags = parseTrainLoraArgs(args);

  if (!flags.baseModel) {
    console.error(chalk.red('\n  Usage: badgr train lora --base-model <model> --dataset <file-or-url> --preset small --max-cost 20\n'));
    console.error(chalk.dim('  Dataset sources:'));
    console.error(chalk.dim('    --dataset ./train.jsonl        local file (uploaded first)'));
    console.error(chalk.dim('    --dataset https://...          direct URL'));
    console.error(chalk.dim('    --file-id up_abc123            Badgr upload ID'));
    console.error(chalk.dim('  --resume <checkpoint-url>        continue training from a prior job\'s checkpoint\n'));
    process.exitCode = 1;
    return;
  }

  if (!flags.maxCost && !flags.dryRun) {
    console.error(chalk.red('\n  ✗ --max-cost is required to cap GPU spend.\n'));
    process.exitCode = 1;
    return;
  }

  if (flags.dryRun) {
    const preset = flags.preset || 'small';
    const presetInfo = LORA_PRESET_INFO[preset];
    const resolvedGpu = flags.gpuType || presetInfo?.gpu_type;
    console.log(chalk.bold('\n⚡ Dry run — no GPU will be provisioned\n'));
    console.log(`  ${chalk.bold('Base model:')}   ${flags.baseModel}`);
    console.log(`  ${chalk.bold('Dataset:')}      ${flags.fileId || flags.dataset || chalk.dim('(none given)')}`);
    console.log(`  ${chalk.bold('Preset:')}       ${preset}${presetInfo ? '' : chalk.yellow(' (unknown — server will reject this)')}`);
    if (presetInfo) {
      console.log(`  ${chalk.bold('GPU:')}          ${resolvedGpu}`);
      console.log(`  ${chalk.bold('LoRA rank:')}    ${presetInfo.rank}`);
      console.log(`  ${chalk.bold('Epochs:')}       ${presetInfo.epochs}`);
      console.log(`  ${chalk.dim(presetInfo.description)}`);
    }
    console.log(`  ${chalk.bold('Tier:')}         ${formatTierLabel(normalizeTier(flags.tier))}`);
    if (flags.maxCost)    console.log(`  ${chalk.bold('Max cost:')}     $${flags.maxCost}`);
    console.log(`  ${chalk.bold('Max runtime:')}  ${flags.maxRuntime ?? 240}min`);
    if (flags.resume)    console.log(`  ${chalk.bold('Resume from:')}  ${flags.resume}`);
    console.log();
    if (resolvedGpu) await printCapacityPreview(chalk, config, { gpu: resolvedGpu });
    console.log(chalk.dim('  Remove --dry-run to submit (local file datasets are uploaded first).\n'));
    return;
  }

  config = await ensureBadgrReady(config, chalk);

  // Build dataset input field
  const input = { base_model: flags.baseModel, config_preset: flags.preset || 'small' };
  if (flags.fileId) {
    input.dataset_file_id = flags.fileId;
  } else if (flags.dataset && (flags.dataset.startsWith('http://') || flags.dataset.startsWith('https://') || flags.dataset.startsWith('s3://'))) {
    input.dataset_url = flags.dataset;
  } else if (flags.dataset) {
    // Local file — upload first (skipping re-upload if content is unchanged
    // from a prior run, per the local upload cache).
    if (!existsSync(flags.dataset)) {
      console.error(chalk.red(`\n  ✗ Dataset file not found: ${flags.dataset}\n`));
      process.exitCode = 1;
      return;
    }
    const { createHash } = await import('crypto');
    const { readFileSync: readDs } = await import('fs');
    const { getCachedUploadId, setCachedUploadId } = await import('../store.js');
    const fileData = readDs(flags.dataset);

    // .jsonl datasets are the common case — catch a malformed file before
    // spending an upload + a GPU on it rather than failing mid-training.
    if (flags.dataset.endsWith('.jsonl')) {
      const lines = fileData.toString('utf8').split('\n').filter(l => l.trim());
      const badLine = lines.findIndex(l => { try { JSON.parse(l); return false; } catch { return true; } });
      if (badLine !== -1) {
        console.error(chalk.red(`\n  ✗ Dataset is not valid JSONL — line ${badLine + 1} is not valid JSON.\n`));
        process.exitCode = 1;
        return;
      }
      if (lines.length === 0) {
        console.error(chalk.red(`\n  ✗ Dataset file ${flags.dataset} is empty.\n`));
        process.exitCode = 1;
        return;
      }
    }

    const contentHash = createHash('sha256').update(fileData).digest('hex');
    const cachedUploadId = getCachedUploadId(contentHash);
    if (cachedUploadId) {
      input.dataset_file_id = cachedUploadId;
      console.log(chalk.dim(`\n  Dataset unchanged since last run — reusing upload ${cachedUploadId} (no re-upload)`));
    } else {
      console.log(chalk.dim(`\n  Uploading dataset ${flags.dataset}…`));
      let uploadResp;
      try {
        uploadResp = await uploadBlob(config, { data: fileData, filename: flags.dataset.split('/').pop() || 'dataset.jsonl' });
      } catch (err) {
        console.error(chalk.red(`\n  ✗ Dataset upload failed: ${err.message}\n`));
        process.exitCode = 1;
        return;
      }
      input.dataset_file_id = uploadResp.upload_id;
      setCachedUploadId(contentHash, uploadResp.upload_id, { file: flags.dataset });
      console.log(chalk.dim(`  Uploaded: ${uploadResp.upload_id}`));
    }
  }

  if (flags.gpuType) input.gpu_type = flags.gpuType;
  if (flags.resume) input.resume_from_checkpoint_url = flags.resume;

  const rcptId = generateReceiptId();
  const maxRuntime = flags.maxRuntime ?? 240;

  console.log(chalk.bold('\n⚡ Starting LoRA training\n'));
  console.log(`  ${chalk.bold('Base model:')} ${flags.baseModel}`);
  console.log(`  ${chalk.bold('Preset:')}     ${input.config_preset}`);
  console.log(`  ${chalk.bold('Max cost:')}   $${flags.maxCost}`);
  console.log(`  ${chalk.bold('Max runtime:')} ${maxRuntime} min`);
  if (flags.resume) console.log(`  ${chalk.bold('Resuming from:')} ${flags.resume}`);
  console.log();

  let job;
  try {
    job = await callApi('/jobs', {
      method: 'POST',
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      body: {
        type: 'train.lora',
        input,
        policy: { max_cost: flags.maxCost, max_runtime_minutes: maxRuntime, tier: flags.tier },
      },
    });
  } catch (err) {
    console.error(chalk.red(`\n  ✗ Failed to submit job: ${err.message}\n`));
    process.exitCode = 1;
    return;
  }

  addReceipt({ id: rcptId, type: 'train.lora', job_id: job.job_id, started_at: Date.now() });
  console.log(`  ${chalk.bold('Job ID:')}  ${job.job_id}`);
  console.log(`  ${chalk.bold('Receipt:')} ${chalk.dim(rcptId)}`);
  console.log(chalk.dim('\n  Polling for completion — Ctrl+C to detach (GPU keeps running)\n'));

  const maxMs = maxRuntime * 60 * 1000;
  const { outcome, detail } = await pollJobUntilTerminal(callApi, config, job.job_id, { chalk, maxMs });

  if (outcome === 'polling_failed') {
    console.error(chalk.red(`\n\n  ✗ Lost contact with Badgr — could not confirm job status.\n`));
    console.error(chalk.dim(`    badgr status\n    badgr logs ${job.job_id}\n`));
    process.exitCode = 1;
    return;
  }
  if (outcome === 'timed_out') {
    console.error(chalk.yellow('\n\n  Training still running — detached. Check status:\n'));
    console.error(chalk.dim(`    badgr status\n`));
    return;
  }

  if (outcome === 'completed') {
    const out = detail.output || {};
    if (out.adapter_url) console.log(`\n  ${chalk.bold('Adapter:')} ${out.adapter_url}`);
    if (out.checkpoint_url) console.log(`  ${chalk.bold('Checkpoint:')} ${out.checkpoint_url}`);
    if (out.warning) console.log(chalk.yellow(`  ${out.warning}`));
  }
  console.log(renderJobClosingBlock(chalk, detail, rcptId));
  if (outcome === 'failed') process.exitCode = 1;
}

export async function trainCommand(config, args, chalk) {
  // Route subcommands
  const sub = args[0];
  if (sub === 'lora') return trainLoraCommand(config, args.slice(1), chalk);

  const { configFile, flags } = parseTrainArgs(args);

  if (!configFile) {
    console.error(chalk.red('\n  Usage: badgr train config.yaml\n'));
    console.error(chalk.dim('  Productized LoRA: badgr train lora --base-model MODEL --dataset FILE --max-cost N\n'));
    console.error(chalk.dim('  Runs LoRA / fine-tuning on GPU and streams logs.\n'));
    process.exitCode = 1;
    return;
  }

  config = await ensureBadgrReady(config, chalk);

  if (!existsSync(configFile)) {
    console.error(chalk.red(`\n  ✗ Config file not found: ${configFile}\n`));
    process.exitCode = 1;
    return;
  }

  let configRaw;
  try {
    configRaw = readFileSync(configFile, 'utf8');
  } catch (err) {
    console.error(chalk.red(`\n  ✗ Could not read ${configFile}: ${err.message}\n`));
    process.exitCode = 1;
    return;
  }

  if (Buffer.byteLength(configRaw) > MAX_CONFIG_B) {
    console.error(chalk.red(`\n  ✗ Config exceeds 512 KB (${(Buffer.byteLength(configRaw) / 1024).toFixed(0)} KB).\n`));
    process.exitCode = 1;
    return;
  }

  const framework  = flags.framework || detectFramework(configRaw);
  const image      = TRAINING_IMAGES[framework] || TRAINING_IMAGES.generic;
  const configB64  = Buffer.from(configRaw).toString('base64');
  const gpu        = flags.gpu ? flags.gpu.toUpperCase().replace('-', '_') : 'AUTO';
  const effectiveTier = normalizeTier(flags.tier);

  const isDefaultRuntime = flags.maxRuntime === undefined;
  const maxRuntimeMin    = flags.maxRuntime ?? DEFAULT_MAX_RUNTIME_MIN;
  const maxRuntimeMs     = maxRuntimeMin * 60 * 1000;
  const maxCost          = flags.maxCost ?? null;

  const envObj = {
    ...parseEnvFlag(flags.env),
    TRAIN_CONFIG_B64: configB64,
    TRAIN_FRAMEWORK:  framework,
  };

  // Warn about local dataset paths that won't be accessible from the cloud.
  const localPaths = findLocalDatasetPaths(configRaw);
  if (localPaths.length > 0) {
    console.log(chalk.yellow('\n  ⚠ Config references local paths — these won\'t be accessible from the cloud:\n'));
    for (const p of localPaths) {
      console.log(chalk.yellow(`    ${p}`));
    }
    console.log(chalk.dim('\n  Upload your dataset to Hugging Face or S3 and update the path in your config.\n'));
  }

  console.log(chalk.bold('\n🏋️  Training\n'));
  console.log(`  ${chalk.bold('Config:')}      ${configFile}`);
  console.log(`  ${chalk.bold('Framework:')}   ${framework}`);
  console.log(`  ${chalk.bold('Image:')}       ${image}`);
  console.log(`  ${chalk.bold('GPU:')}         ${gpu === 'AUTO' ? chalk.dim('auto (40+ GB VRAM preferred)') : gpu}`);
  const runtimeLabel = isDefaultRuntime
    ? `${maxRuntimeMin}min ${chalk.dim('(default — use --max-runtime N to override)')}`
    : `${maxRuntimeMin}min`;
  console.log(`  ${chalk.bold('Max runtime:')} ${runtimeLabel}`);
  if (maxCost) console.log(`  ${chalk.bold('Max cost:')}    $${maxCost.toFixed(2)}`);
  console.log();

  // Block before provisioning: TRAINING_IMAGES[framework] and the container
  // command must be a matched pair, or the job burns GPU time and then fails
  // (e.g. an axolotl `train` binary that doesn't exist in the unsloth image).
  const trainCmd = TRAINING_COMMANDS[framework];
  if (!trainCmd) {
    console.error(chalk.red(`  ✗ No runnable command for framework '${framework}' — refusing to provision a GPU that will fail.\n`));
    console.error(chalk.dim(`    '${image}' does not have a known working entrypoint for this config yet.`));
    console.error(chalk.dim(`    Options:`));
    console.error(chalk.dim(`      --framework axolotl   force Axolotl (it has native Unsloth-optimization support via config keys)`));
    console.error(chalk.dim(`      badgr train lora ...  use the productized LoRA path instead\n`));
    process.exitCode = 1;
    return;
  }

  process.stdout.write(chalk.dim('  Finding suitable capacity...\n'));

  function buildBody(tierOverride) {
    return {
      image,
      command: ['sh', '-c', trainCmd],
      gpu,
      gpu_count:          1,
      ...(flags.region ? { region: flags.region.toUpperCase() } : {}),
      max_price_per_hour: flags.maxPrice,
      tier:               tierOverride || effectiveTier,
      env:                envObj,
      max_runtime_seconds: maxRuntimeMin * 60,
      ...(maxCost ? { max_cost_usd: maxCost } : {}),
    };
  }

  let dep;
  try {
    dep = await callWithFallback(
      '/run',
      { apiKey: config.apiKey, baseUrl: config.baseUrl },
      (tierOverride) => buildBody(tierOverride),
      effectiveTier,
      chalk,
      { thing: 'training job', cmd: 'badgr train' },
    );
  } catch (err) {
    if (err.isPaymentRequired) {
      console.error(chalk.yellow(err.message));
      console.error(chalk.dim(`After payment, rerun:\n  badgr train ${args.join(' ')}\n`));
      process.exitCode = 1;
      return;
    }
    console.error(err.message);
    process.exitCode = 1;
    return;
  }

  const rcptId = dep.receipt_id || generateReceiptId();
  addReceipt({
    receiptId:     rcptId,
    action:        'badgr train',
    deploymentId:  dep.deployment_id,
    gpu:           dep.gpu_type,
    providerRoute: dep.provider ?? null,
    tier:          dep.tier ?? null,
    maxCost,
    maxRuntime:    maxRuntimeMin,
    status:        dep.status,
    createdAt:     new Date().toISOString(),
  });

  const rate = dep.cost_per_hour || 0;
  console.log(chalk.dim('  Capacity found.\n'));
  console.log(chalk.bold(`  Job ID:       ${chalk.cyan(dep.deployment_id)}`));
  console.log(`  ${chalk.bold('GPU:')}         ${dep.gpu_type} × ${dep.gpu_count}`);
  if (rate > 0) console.log(`  ${chalk.bold('Rate:')}        $${rate.toFixed(2)}/hr`);
  if (maxCost)  console.log(`  ${chalk.bold('Max cost:')}    $${maxCost.toFixed(2)}`);
  console.log(`  ${chalk.bold('Receipt:')}     ${chalk.dim(rcptId)}`);

  if (flags.detach) {
    console.log(`\n  ${chalk.bold('Logs:')}  ${chalk.dim(`badgr logs ${dep.deployment_id}`)}`);
    console.log(chalk.dim(`\n  Detached. Monitor: badgr logs ${dep.deployment_id}\n`));
    return;
  }

  const result = await monitorBatchJob(config, dep.deployment_id, rcptId, {
    chalk,
    maxRuntimeMs,
    maxCost,
    ratePerHour: rate,
  });

  console.log();
  const finalCost = rate * (result.runtimeMs / 3_600_000);
  console.log(`  ${chalk.bold('Runtime:')}  ${fmtRuntime(result.runtimeMs)}`);
  if (rate > 0) console.log(`  ${chalk.bold('Cost:')}     $${finalCost.toFixed(4)}`);
  if (result.exitCode !== null && result.exitCode !== undefined) {
    console.log(`  ${chalk.bold('Exit code:')} ${result.exitCode !== 0 ? chalk.red(result.exitCode) : chalk.green(result.exitCode)}`);
  }
  console.log(`  ${chalk.bold('Receipt:')}  ${chalk.dim(rcptId)}`);

  if (result.reason === 'complete' &&
      (result.status === 'completed' || result.status === 'succeeded') &&
      (result.exitCode === 0 || result.exitCode === null)) {
    console.log(chalk.green('\n  ✓ Training complete\n'));
  } else if (result.reason === 'interrupted') {
    process.exitCode = 0;
  } else if (result.status === 'failed' || (result.exitCode !== null && result.exitCode !== 0)) {
    console.error(chalk.red('\n  ✗ Training failed\n'));
    console.error(chalk.dim(`  Logs: badgr logs ${dep.deployment_id}\n`));
    process.exitCode = result.exitCode ?? 1;
  }
}
