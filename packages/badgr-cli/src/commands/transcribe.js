/**
 * badgr transcribe <audio-url-or-file> [--model large-v3] [--max-cost N]
 *
 * Runs Whisper transcription on GPU.
 * Accepts a public URL, S3/GCS URI, or a local file under 50 MB (base64-encoded inline).
 * Transcript appears in streaming logs and is written to stdout by the container.
 */
import { readFileSync, existsSync, statSync } from 'fs';
import { ensureBadgrReady } from '../onboarding.js';
import { addReceipt, generateReceiptId } from '../store.js';
import { normalizeTier, callWithFallback } from '../fallback.js';
import { monitorBatchJob, fmtRuntime } from '../batch.js';
import { parseEnvFlag } from '../envFlag.js';
import { printCapacityPreview, formatTierLabel } from '../progress.js';

const WHISPER_IMAGE        = 'fedirz/faster-whisper-server:latest-cuda@sha256:0b64050ad0b9244745746b652473ee42a8d5454d501877a252c3e65f631ffc99';
const DEFAULT_WHISPER_MODEL = 'large-v3';
const DEFAULT_MAX_RUNTIME_MIN = 30;
const MAX_INLINE_B = 50 * 1024 * 1024; // 50 MB inline limit

export function parseTranscribeArgs(args) {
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
    if (a === '--language')    { flags.language = args[++i]; i++; continue; }
    if (a === '--output')      { flags.output = args[++i]; i++; continue; }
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
  return { input: positional[0] || null, flags };
}

function isUrl(s) {
  return /^(https?|s3|gs|hf):\/\//i.test(s);
}

/**
 * Resolve input to { audioUrl, audioB64, inputLabel }.
 * Returns null and sets an error message if the input is invalid.
 */
export function resolveAudioInput(input) {
  if (isUrl(input)) {
    return { audioUrl: input, audioB64: null, inputLabel: input };
  }
  if (!existsSync(input)) {
    return { error: `File not found: ${input}` };
  }
  const size = statSync(input).size;
  if (size > MAX_INLINE_B) {
    return {
      error: `File too large for inline transfer (${(size / 1024 / 1024).toFixed(1)} MB > 50 MB limit).\n` +
             '  Upload to S3 or a public URL and pass the URL instead.',
    };
  }
  const audioB64 = readFileSync(input).toString('base64');
  return { audioUrl: null, audioB64, inputLabel: input };
}

export async function transcribeCommand(config, args, chalk) {
  const { input, flags } = parseTranscribeArgs(args);

  if (!input) {
    console.error(chalk.red('\n  Usage: badgr transcribe <audio-url-or-file>\n'));
    console.error(chalk.dim('  Examples:'));
    console.error(chalk.dim('    badgr transcribe s3://my-bucket/meeting.mp3'));
    console.error(chalk.dim('    badgr transcribe https://example.com/lecture.mp4'));
    console.error(chalk.dim('    badgr transcribe recording.mp3 --max-cost 2\n'));
    process.exitCode = 1;
    return;
  }

  config = await ensureBadgrReady(config, chalk);

  const resolved = resolveAudioInput(input);
  if (resolved.error) {
    console.error(chalk.red(`\n  ✗ ${resolved.error}\n`));
    process.exitCode = 1;
    return;
  }

  const whisperModel  = flags.model || DEFAULT_WHISPER_MODEL;
  const gpu           = flags.gpu ? flags.gpu.toUpperCase().replace('-', '_') : 'AUTO';
  const effectiveTier = normalizeTier(flags.tier);
  const maxRuntimeMin = flags.maxRuntime ?? DEFAULT_MAX_RUNTIME_MIN;
  const maxRuntimeMs  = maxRuntimeMin * 60 * 1000;
  const maxCost       = flags.maxCost ?? null;

  const envObj = {
    ...parseEnvFlag(flags.env),
    WHISPER_MODEL: whisperModel,
    ...(resolved.audioUrl  ? { AUDIO_URL: resolved.audioUrl }   : {}),
    ...(resolved.audioB64  ? { AUDIO_B64: resolved.audioB64 }   : {}),
    ...(flags.language     ? { WHISPER_LANGUAGE: flags.language } : {}),
    ...(flags.output       ? { WHISPER_OUTPUT_FORMAT: flags.output } : {}),
  };

  console.log(chalk.bold(flags.dryRun ? '\n🎙 Dry run — no GPU will be provisioned — Transcription\n' : '\n🎙 Transcription\n'));
  console.log(`  ${chalk.bold('Input:')}       ${resolved.inputLabel}`);
  console.log(`  ${chalk.bold('Model:')}       ${whisperModel}`);
  console.log(`  ${chalk.bold('Image:')}       ${WHISPER_IMAGE}`);
  console.log(`  ${chalk.bold('GPU:')}         ${gpu === 'AUTO' ? chalk.dim('auto (8+ GB VRAM)') : gpu}`);
  if (flags.dryRun) console.log(`  ${chalk.bold('Tier:')}        ${formatTierLabel(effectiveTier)}`);
  console.log(`  ${chalk.bold('Max runtime:')} ${maxRuntimeMin}min`);
  if (maxCost) console.log(`  ${chalk.bold('Max cost:')}    $${maxCost.toFixed(2)}`);
  if (flags.language) console.log(`  ${chalk.bold('Language:')}    ${flags.language}`);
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
      image: WHISPER_IMAGE,
      command: ['sh', '-c', [
        resolved.audioB64
          ? 'echo "$AUDIO_B64" | base64 -d > /tmp/audio_input && export AUDIO_PATH=/tmp/audio_input'
          : 'export AUDIO_PATH="$AUDIO_URL"',
        'whisper "$AUDIO_PATH" --model "$WHISPER_MODEL"' +
          (flags.language ? ' --language "$WHISPER_LANGUAGE"' : '') +
          (flags.output   ? ' --output_format "$WHISPER_OUTPUT_FORMAT"' : ''),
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
      { thing: 'transcription job', cmd: 'badgr transcribe' },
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
    action:        'badgr transcribe',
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
    console.log(chalk.dim(`\n  Detached. View transcript: badgr logs ${dep.deployment_id}\n`));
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
    console.log(chalk.green('\n  ✓ Transcription complete\n'));
    console.log(chalk.dim('  Transcript appears above in the log output.'));
    console.log(chalk.dim(`  Full logs: badgr logs ${dep.deployment_id}\n`));
  } else if (result.reason !== 'interrupted' &&
             (result.status === 'failed' || (result.exitCode !== null && result.exitCode !== 0))) {
    console.error(chalk.red('\n  ✗ Transcription failed\n'));
    console.error(chalk.dim(`  Logs: badgr logs ${dep.deployment_id}\n`));
    process.exitCode = result.exitCode ?? 1;
  }
}
