/**
 * badgr embed <model> <input-url-or-file> [--max-cost N]
 *
 * Generates text embeddings on GPU using vLLM's embed task.
 * Accepts a public URL, S3/GCS URI, or a local text file under 10 MB.
 * Embeddings are written to stdout by the container and appear in logs.
 *
 * Examples:
 *   badgr embed BAAI/bge-large-en-v1.5 documents.txt --max-cost 2
 *   badgr embed BAAI/bge-large-en-v1.5 s3://bucket/corpus.jsonl
 */
import { readFileSync, existsSync, statSync } from 'fs';
import { ensureBadgrReady } from '../onboarding.js';
import { addReceipt, generateReceiptId } from '../store.js';
import { normalizeTier, callWithFallback } from '../fallback.js';
import { monitorBatchJob, fmtRuntime } from '../batch.js';
import { parseEnvFlag } from '../envFlag.js';
import { printCapacityPreview, formatTierLabel } from '../progress.js';

const EMBED_IMAGE          = 'vllm/vllm-openai:latest';
const DEFAULT_EMBED_MODEL  = 'BAAI/bge-large-en-v1.5';
const DEFAULT_MAX_RUNTIME_MIN = 30;
const MAX_INLINE_B = 10 * 1024 * 1024; // 10 MB inline limit

export function parseEmbedArgs(args) {
  const flags = {};
  const positional = [];
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === '--model')       { flags.model = args[++i]; i++; continue; }
    if (a === '--gpu')         { flags.gpu = args[++i]; i++; continue; }
    if (a === '--max-cost')    { flags.maxCost = parseFloat(args[++i]); i++; continue; }
    if (a === '--max-price')   { flags.maxPrice = parseFloat(args[++i]); i++; continue; }
    if (a === '--max-runtime') { flags.maxRuntime = parseFloat(args[++i]); i++; continue; }
    if (a === '--tier')        { flags.tier = args[++i]; i++; continue; }
    if (a === '--region')      { flags.region = args[++i]; i++; continue; }
    if (a === '--batch-size')  { flags.batchSize = parseInt(args[++i], 10); i++; continue; }
    if (a === '--detach')      { flags.detach = true; i++; continue; }
    if (a === '--dry-run')     { flags.dryRun = true; i++; continue; }
    if (a === '--env') {
      const kv = args[++i]; i++;
      if (!flags.env) flags.env = [];
      flags.env.push(kv);
      continue;
    }
    positional.push(args[i++]);
  }
  // positional: [model, input] or [input] (model falls back to default or --model flag)
  const model = positional.length >= 2 ? positional[0] : (flags.model || DEFAULT_EMBED_MODEL);
  const input = positional.length >= 2 ? positional[1] : positional[0] || null;
  return { model, input, flags };
}

function isUrl(s) {
  return /^(https?|s3|gs|hf):\/\//i.test(s);
}

/**
 * Resolve input to { inputUrl, inputB64, inputLabel }.
 */
export function resolveEmbedInput(input) {
  if (isUrl(input)) {
    return { inputUrl: input, inputB64: null, inputLabel: input };
  }
  if (!existsSync(input)) {
    return { error: `File not found: ${input}` };
  }
  const size = statSync(input).size;
  if (size > MAX_INLINE_B) {
    return {
      error: `File too large for inline transfer (${(size / 1024 / 1024).toFixed(1)} MB > 10 MB limit).\n` +
             '  Upload to S3 or a public URL and pass the URL instead.',
    };
  }
  const inputB64 = readFileSync(input).toString('base64');
  return { inputUrl: null, inputB64, inputLabel: input };
}

export async function embedCommand(config, args, chalk) {
  const { model, input, flags } = parseEmbedArgs(args);

  if (!input) {
    console.error(chalk.red('\n  Usage: badgr embed <model> <input-url-or-file>\n'));
    console.error(chalk.dim('  Examples:'));
    console.error(chalk.dim('    badgr embed BAAI/bge-large-en-v1.5 documents.txt --max-cost 2'));
    console.error(chalk.dim('    badgr embed BAAI/bge-large-en-v1.5 s3://bucket/corpus.jsonl'));
    console.error(chalk.dim('    badgr embed documents.txt  (uses default model)\n'));
    process.exitCode = 1;
    return;
  }

  config = await ensureBadgrReady(config, chalk);

  const resolved = resolveEmbedInput(input);
  if (resolved.error) {
    console.error(chalk.red(`\n  ✗ ${resolved.error}\n`));
    process.exitCode = 1;
    return;
  }

  const gpu           = flags.gpu ? flags.gpu.toUpperCase().replace('-', '_') : 'AUTO';
  const effectiveTier = normalizeTier(flags.tier);
  const maxRuntimeMin = flags.maxRuntime ?? DEFAULT_MAX_RUNTIME_MIN;
  const maxRuntimeMs  = maxRuntimeMin * 60 * 1000;
  const maxCost       = flags.maxCost ?? null;

  const envObj = {
    ...parseEnvFlag(flags.env),
    EMBED_MODEL:   model,
    VLLM_TASK:     'embed',
    ...(resolved.inputUrl  ? { EMBED_INPUT_URL: resolved.inputUrl } : {}),
    ...(resolved.inputB64  ? { EMBED_INPUT_B64: resolved.inputB64 } : {}),
    ...(flags.batchSize    ? { EMBED_BATCH_SIZE: String(flags.batchSize) } : {}),
  };

  console.log(chalk.bold(flags.dryRun ? '\n📐 Dry run — no GPU will be provisioned — Embeddings\n' : '\n📐 Embeddings\n'));
  console.log(`  ${chalk.bold('Input:')}       ${resolved.inputLabel}`);
  console.log(`  ${chalk.bold('Model:')}       ${model}`);
  console.log(`  ${chalk.bold('Image:')}       ${EMBED_IMAGE}`);
  console.log(`  ${chalk.bold('GPU:')}         ${gpu === 'AUTO' ? chalk.dim('auto (8+ GB VRAM)') : gpu}`);
  if (flags.dryRun) console.log(`  ${chalk.bold('Tier:')}        ${formatTierLabel(effectiveTier)}`);
  console.log(`  ${chalk.bold('Max runtime:')} ${maxRuntimeMin}min`);
  if (maxCost) console.log(`  ${chalk.bold('Max cost:')}    $${maxCost.toFixed(2)}`);
  if (flags.env?.length) console.log(`  ${chalk.bold('Env:')}         ${flags.env.join(', ')}`);
  console.log();

  if (flags.dryRun) {
    await printCapacityPreview(chalk, config, { gpu, region: flags.region?.toUpperCase(), maxPrice: flags.maxPrice });
    console.log(chalk.dim('  Remove --dry-run to submit.\n'));
    return;
  }

  process.stdout.write(chalk.dim('  Finding suitable capacity...\n'));

  function buildBody(tierOverride) {
    return {
      image: EMBED_IMAGE,
      command: ['sh', '-c', [
        resolved.inputB64
          ? 'echo "$EMBED_INPUT_B64" | base64 -d > /tmp/embed_input.txt && export INPUT_PATH=/tmp/embed_input.txt'
          : 'export INPUT_PATH="$EMBED_INPUT_URL"',
        'python3 -c "' +
          'import json, sys; ' +
          'from vllm import LLM; ' +
          'llm = LLM(model=\\\"$EMBED_MODEL\\\", task=\\\"embed\\\"); ' +
          'lines = open(\\\"$INPUT_PATH\\\").read().splitlines(); ' +
          'outputs = llm.embed(lines); ' +
          '[print(json.dumps({\\\"text\\\": l, \\\"embedding\\\": o.outputs.embedding})) for l, o in zip(lines, outputs)]' +
          '"',
      ].join(' && ')],
      gpu,
      gpu_count:           1,
      ...(flags.region ? { region: flags.region.toUpperCase() } : {}),
      max_price_per_hour:  flags.maxPrice,
      tier:                tierOverride || effectiveTier,
      env:                 envObj,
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
      { thing: 'embeddings job', cmd: 'badgr embed' },
    );
  } catch (err) {
    if (err.isPaymentRequired) { console.error(chalk.yellow(err.message)); process.exitCode = 1; return; }
    console.error(err.message);
    process.exitCode = 1;
    return;
  }

  const rcptId = dep.receipt_id || generateReceiptId();
  addReceipt({
    receiptId:     rcptId,
    action:        'badgr embed',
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
  console.log(chalk.bold(`  Job ID:    ${chalk.cyan(dep.deployment_id)}`));
  console.log(`  ${chalk.bold('GPU:')}      ${dep.gpu_type} × ${dep.gpu_count}`);
  if (rate > 0) console.log(`  ${chalk.bold('Rate:')}     $${rate.toFixed(2)}/hr`);
  console.log(`  ${chalk.bold('Receipt:')}  ${chalk.dim(rcptId)}`);

  if (flags.detach) {
    console.log(`\n  ${chalk.bold('Logs:')}  ${chalk.dim(`badgr logs ${dep.deployment_id}`)}`);
    console.log(chalk.dim(`\n  Detached. View embeddings: badgr logs ${dep.deployment_id}\n`));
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
  console.log(`  ${chalk.bold('Receipt:')}  ${chalk.dim(rcptId)}`);

  if (result.reason === 'complete' &&
      (result.status === 'completed' || result.status === 'succeeded') &&
      (result.exitCode === 0 || result.exitCode === null)) {
    console.log(chalk.green('\n  ✓ Embeddings complete\n'));
    console.log(chalk.dim('  Embeddings (JSONL) appear above in the log output.'));
    console.log(chalk.dim(`  Full logs: badgr logs ${dep.deployment_id}\n`));
  } else if (result.reason !== 'interrupted' &&
             (result.status === 'failed' || (result.exitCode !== null && result.exitCode !== 0))) {
    console.error(chalk.red('\n  ✗ Embeddings job failed\n'));
    console.error(chalk.dim(`  Logs: badgr logs ${dep.deployment_id}\n`));
    process.exitCode = result.exitCode ?? 1;
  }
}
