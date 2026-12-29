import fs from 'fs';
import path from 'path';
import os from 'os';
import { createWriteStream } from 'fs';
import { requireApiKey } from '../config.js';
import { callApi, terminateDeployment, uploadBlob, quoteRun } from '../api.js';
import { addReceipt, updateReceipt, generateReceiptId, selectedComputeFromDeployment } from '../store.js';
import { normalizeTier, callWithFallback, HIGH_RATE_THRESHOLD, SMOKE_MAX_COST_USD, SMOKE_MAX_RUNTIME_MINUTES } from '../fallback.js';
import { computeDefaultMaxCost } from '../costDefaults.js';
import { formatCliError } from '../errors.js';
import { TEMPLATE_MAP, buildTemplateFlags, parseTemplateOverrides } from '../catalog.js';
import { stage as _stage, stageDone as _stageDone, writeBlock as _writeBlock, clearBlock as _clearBlock, renderLiveBlock as _renderLiveBlock, printFailureClass as _printFailureClass, printCapacityPreview, formatTierLabel } from '../progress.js';
import { detectWorkload, workloadTypeLabel } from '../detect.js';
import { detectWorkloadFromGitHub } from '../detectGithub.js';
import { ensureBadgrReady } from '../onboarding.js';
import { VM_CLASSES, parseGbSize } from '../spec.js';
import { parseEnvFlag } from '../envFlag.js';
import { isMetaLogLine, isErrorLogLine, parseProviderStatusLine } from '../deploymentLog.js';
import { resolveTargetNodeId } from './node.js';

function vmClassLine(sizeKey) {
  const vmClass = VM_CLASSES[sizeKey];
  if (!vmClass) return sizeKey;
  return `${sizeKey} (${vmClass.vcpu} vCPU, ${vmClass.ramGb} GB RAM)`;
}

/**
 * Flow 1 — local project (primary):
 *   badgr run . --cmd "python train.py" --max-cost 5 --save my-training-job
 *   badgr run ./my-project --cmd "python train.py" --max-cost 5
 *
 * Flow 2 — public GitHub repo:
 *   badgr run https://github.com/user/repo --cmd "python train.py" --max-cost 5
 *
 * Flow 3 — custom image (advanced):
 *   badgr run . --image mycompany/custom:latest --cmd "python train.py" --max-cost 5
 *
 * Legacy / direct command:
 *   badgr run python train.py --gpu A100
 *   badgr run --image my/image:latest --gpu L40S --detach
 *
 * CPU launches (see commands/launch.js) reuse this same flow via
 * runCommand(config, args, chalk, { isLaunch: true }) — a source plus a
 * `--cmd`/`-- <command>` command, provisioned on a CPU VM instead of a GPU.
 */

export function parseRunArgs(args) {
  const flags = {};
  const positional = [];

  // Split at -- so badgr flags and the user command don't collide.
  // Everything before -- is parsed for flags; everything after becomes commandArgv.
  const sepIdx = args.indexOf('--');
  const flagArgs = sepIdx === -1 ? args : args.slice(0, sepIdx);
  const commandArgv = sepIdx === -1 ? null : args.slice(sepIdx + 1);

  let i = 0;
  while (i < flagArgs.length) {
    if (flagArgs[i] === '--gpu')            { flags.gpu = flagArgs[++i]; i++; continue; }
    if (flagArgs[i] === '--gpu-strict')     { flags.gpuStrict = true; i++; continue; }   // exactly the named GPU; without it --gpu is a preference
    if (flagArgs[i] === '--target' || flagArgs[i].startsWith('--target=')) {
      // A target with no name must fail, never fall back to cloud.
      const inline = flagArgs[i].startsWith('--target=');
      const name = inline ? flagArgs[i].slice(9) : (flagArgs[i + 1]?.startsWith('-') ? '' : flagArgs[i + 1]);
      flags.target = name || '(no name given)'; i += !inline && name ? 2 : 1; continue;
    }
    if (flagArgs[i] === '--image')          { flags.image = flagArgs[++i]; i++; continue; }
    if (flagArgs[i] === '--count')          { flags.count = parseInt(flagArgs[++i], 10); i++; continue; }
    if (flagArgs[i] === '--region')         { flags.region = flagArgs[++i]; i++; continue; }
    if (flagArgs[i] === '--tier')           { flags.tier = flagArgs[++i]; i++; continue; }
    if (flagArgs[i] === '--funding')        { flags.funding = flagArgs[++i]; i++; continue; }
    if (flagArgs[i] === '--smoke')          { flags.smoke = true; i++; continue; }
    if (flagArgs[i] === '--max-price')      { flags.maxPrice = parseFloat(flagArgs[++i]); i++; continue; }
    if (flagArgs[i] === '--name')           { flags.name = flagArgs[++i]; i++; continue; }
    if (flagArgs[i] === '--idempotency-key') { flags.idempotencyKey = flagArgs[++i]; i++; continue; }
    if (flagArgs[i] === '--detach')          { flags.detach = true; i++; continue; }
    if (flagArgs[i] === '--no-detach')       { flags.noDetach = true; i++; continue; }
    if (flagArgs[i] === '--fallback')           { flags.fallback = flagArgs[++i]; i++; continue; }
    if (flagArgs[i] === '--no-fallback')        { flags.noFallback = true; i++; continue; }
    if (flagArgs[i] === '--strict-capacity')    { flags.noFallback = true; i++; continue; }
    if (flagArgs[i] === '--no-expanded-search') { flags.noFallback = true; i++; continue; }
    if (flagArgs[i] === '--max-runtime')     { flags.maxRuntime = parseFloat(flagArgs[++i]); i++; continue; }
    if (flagArgs[i] === '--max-cost')        { flags.maxCost = parseFloat(flagArgs[++i]); i++; continue; }
    if (flagArgs[i] === '--min-vram')        { flags.minVram = parseFloat(flagArgs[++i]); i++; continue; }
    if (flagArgs[i] === '--gpu-memory')      { flags.gpuMemoryRaw = flagArgs[++i]; flags.minVram = parseGbSize(flags.gpuMemoryRaw); i++; continue; }
    if (flagArgs[i] === '--cpu')             { flags.cpuRaw = flagArgs[++i]; flags.cpu = parseInt(flags.cpuRaw, 10); i++; continue; }
    if (flagArgs[i] === '--memory')          { flags.memoryRaw = flagArgs[++i]; flags.memory = parseGbSize(flags.memoryRaw); i++; continue; }
    if (flagArgs[i] === '--min-disk')        { flags.minDiskGb = parseInt(flagArgs[++i], 10); i++; continue; }
    if (flagArgs[i] === '--no-gpu')          { flags.noGpu = true; i++; continue; }
    if (flagArgs[i] === '--dry-run')         { flags.dryRun = true; i++; continue; }
    if (flagArgs[i] === '--save')            { flags.save = flagArgs[++i]; i++; continue; }
    if (flagArgs[i] === '--workspace')       { flags.workspace = flagArgs[++i]; i++; continue; }
    if (flagArgs[i] === '--cmd')             { flags.cmd = flagArgs[++i]; i++; continue; }
    if (flagArgs[i] === '--output')          { flags.output = flagArgs[++i]; i++; continue; }
    if (flagArgs[i] === '--checkpoint')      { flags.checkpoint = flagArgs[++i]; i++; continue; }
    if (flagArgs[i] === '--retry-safe')      { flags.retrySafe = true; i++; continue; }
    if (flagArgs[i] === '--resume-cmd')      { flags.resumeCmd = flagArgs[++i]; i++; continue; }
    if (flagArgs[i] === '--agent-name')      { flags.agentName = flagArgs[++i]; i++; continue; }
    if (flagArgs[i] === '--size')             { flags.size = flagArgs[++i]; i++; continue; }
    if (flagArgs[i] === '--env') {
      const kv = flagArgs[++i]; i++;
      if (!flags.env) flags.env = [];
      flags.env.push(kv);
      continue;
    }
    if (flagArgs[i] === '--artifacts') {
      const p = flagArgs[++i]; i++;
      if (!flags.artifacts) flags.artifacts = [];
      flags.artifacts.push(p);
      continue;
    }
    positional.push(flagArgs[i++]);
  }
  return { flags, positional, commandArgv };
}

// Heuristic for --env keys that look like secrets — used to warn (not
// block) since there is no dashboard --profile injection path yet and
// --env is currently the only way to get a provider key into a launch VM.
const _SECRET_ENV_KEY_RE = /(API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIAL)/i;

function warnAboutSecretEnvFlags(envList, chalk) {
  const secretKeys = (envList || [])
    .map(kv => kv.slice(0, kv.indexOf('=')))
    .filter(key => key && _SECRET_ENV_KEY_RE.test(key));
  if (secretKeys.length === 0) return;
  console.log(chalk.yellow(`\n  ⚠ --env ${secretKeys.join(', ')} looks like a secret passed on the command line.`));
  console.log(chalk.dim('    It may be saved in your shell history and is visible to anyone who can run `ps`/`history` on this machine.'));
  console.log(chalk.dim('    Dashboard-managed secret profiles (--profile <name>) are planned but not built yet — see docs/badgr-cloud-phase1-2-checklist.md.'));
}

// Never print a credential value to the terminal — dry-run banner, live
// banner, and anywhere else --env gets echoed back. Applies to both
// user-typed --env and any credential badgr connect injected automatically.
function redactEnvForDisplay(envList) {
  return (envList || []).map(kv => {
    const idx = kv.indexOf('=');
    if (idx <= 0) return kv;
    const key = kv.slice(0, idx);
    return _SECRET_ENV_KEY_RE.test(key) ? `${key}=<redacted>` : kv;
  }).join(', ');
}

// Mirror of the backend's own workload-profile logic — kept in sync for pre-flight display.
const _PROFILES = {
  smoke_test:       { label: 'smoke test',            vram: '4 GB',    gpus: ['RTX 3080', 'RTX 3090', 'RTX 4090'] },
  lora_finetune:    { label: 'fine-tuning (LoRA)',     vram: '40+ GB',  gpus: ['A6000', 'L40S', 'A100'] },
  image_gen:        { label: 'image generation',       vram: '16+ GB',  gpus: ['RTX 4090', 'A6000', 'L40S'] },
  inference_small:  { label: 'inference (7B–8B model)', vram: '24+ GB', gpus: ['RTX 4090', 'A6000', 'L40S'] },
  general:          { label: 'GPU job',                vram: '16+ GB',  gpus: ['RTX 4090', 'RTX 3090', 'A6000', 'L40S'] },
};

function inferProfileFromCommand(cmdStr) {
  const s = cmdStr.toLowerCase();
  if (/print\s*\(|['"]hello/.test(s) && s.length < 100) return 'smoke_test';
  if (/lora|qlora|finetune|fine[_-]tun|peft/.test(s))    return 'lora_finetune';
  if (/diffusion|stable.?diff|sdxl|sd.?xl|comfyui|a1111|invoke|kohya/.test(s)) return 'image_gen';
  if (/vllm|tgi|text.generation.inference/.test(s))       return 'inference_small';
  if (/\btrain\.py\b/.test(s))                            return 'lora_finetune';
  return 'general';
}

function fmtRuntime(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${s % 60}s`;
}

const HEARTBEAT_WARN_POLLS  = 3;
const HEARTBEAT_KILL_POLLS  = 15;
const STARTUP_STATES = new Set(['queued', 'provisioning', 'starting']);

// Shared closing block for every terminal path (success, failure, cap, heartbeat loss) —
// always states exit code (when known), whether teardown/billing succeeded, and how to
// pull the receipt, so the user is never left guessing what happened.
function _printFinalInfo(chalk, { exitCode = undefined, teardownOk, jobId, rcptId, logsAvailable = true }) {
  if (exitCode !== null && exitCode !== undefined) {
    console.log(`  ${chalk.bold('Exit code:')} ${exitCode !== 0 ? chalk.red(exitCode) : chalk.green(exitCode)}`);
  }
  console.log(`  ${chalk.bold('Teardown:')}  ${teardownOk ? chalk.green('succeeded') : chalk.red(`failed — run: badgr down ${jobId}`)}`);
  console.log(`  ${chalk.bold('Billing:')}   ${teardownOk ? 'stopped' : 'unconfirmed — check receipt'}`);
  if (logsAvailable) console.log(`  ${chalk.bold('Logs:')}      badgr logs ${jobId}`);
  console.log(`  ${chalk.bold('Job ID:')}    ${jobId}`);
  console.log(`  ${chalk.bold('Receipt:')}   badgr receipts ${rcptId}`);
}

export function classifyFailure(finalStatus, exitCode) {
  if (finalStatus === 'failed' && (exitCode === null || exitCode === undefined)) return 'infrastructure';
  if (exitCode !== null && exitCode !== undefined && exitCode !== 0) return 'customer_code';
  return null;
}

// Wait for status to leave 'starting'/'queued'/'provisioning'.
// Returns the dep once it leaves startup states (or the last known state on timeout).
async function waitForRunning(config, depId, chalk) {
  const POLL_MS     = 3000;
  // Keep waiting while the deployment is still in a startup state: a first pull of a large image
  // legitimately takes longer than 5 minutes, and the backend enforces its own startup deadline.
  const TIMEOUT_MS  = 20 * 60 * 1000;
  const startMs     = Date.now();
  const PHASES = [
    { afterMs:     0, label: '  Starting container'    },
    { afterMs: 15000, label: '  Pulling image'         },
    { afterMs: 60000, label: '  Starting container'    },
    { afterMs: 180000, label: '  Running command'      },
  ];

  let lastPhaseIdx = -1;

  const ticker = setInterval(() => {
    const elapsed = Date.now() - startMs;
    let phaseIdx = 0;
    for (let i = 0; i < PHASES.length; i++) {
      if (elapsed >= PHASES[i].afterMs) phaseIdx = i;
    }
    if (phaseIdx !== lastPhaseIdx) {
      process.stdout.write('\r\x1b[2K');
      process.stdout.write(chalk.dim(PHASES[phaseIdx].label));
      lastPhaseIdx = phaseIdx;
    }
    process.stdout.write('.');
  }, 1000);

  try {
    while (Date.now() - startMs < TIMEOUT_MS) {
      await new Promise(r => setTimeout(r, POLL_MS));
      const dep = await callApi(`/deployments/${depId}`, {
        apiKey: config.apiKey,
        baseUrl: config.baseUrl,
        timeoutMs: 10_000,
      });
      if (!STARTUP_STATES.has(dep.status)) {
        process.stdout.write('\n');
        return dep;
      }
    }
  } finally {
    clearInterval(ticker);
    process.stdout.write('\n');
  }

  return await callApi(`/deployments/${depId}`, {
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    timeoutMs: 10_000,
  });
}

async function attachToJob(config, depId, { chalk, maxRuntimeMs = null, maxCost = null, ratePerHour = 0, onTeardown, isShuttingDown, stageLine }) {
  const TERMINAL = new Set(['stopped', 'failed', 'completed', 'succeeded']);
  const POLL_MS  = 4000;
  let seenContent     = new Set();
  let lastStatus      = '';
  let consecutiveErrs = 0;
  let gpuUtil         = null;
  let cpuUtil         = null;
  let sshShown        = false;
  let statusWord      = 'running';
  let blockLines      = 0;
  const startMs       = Date.now();

  // tearing: guards against double-teardown for cap/heartbeat paths within this function.
  let tearing = false;

  let tickerInterval = null;
  const startTicker = () => {
    if (tickerInterval) return;
    tickerInterval = setInterval(() => {
      const elapsedSec = Math.round((Date.now() - startMs) / 1000);
      const spend = ratePerHour * (elapsedSec / 3600);
      blockLines = _writeBlock(blockLines, _renderLiveBlock(chalk, {
        stageLine, elapsedSec, statusWord, spend, id: depId,
      }));
    }, 1000);
  };
  const stopTicker = () => {
    if (tickerInterval) { clearInterval(tickerInterval); tickerInterval = null; }
    if (blockLines > 0) { _clearBlock(blockLines); blockLines = 0; }
  };

  try {
    while (true) {
      // Exit loop if SIGINT handler has started shutdown externally.
      if (isShuttingDown()) break;
      if (tearing) break;

      await new Promise(r => setTimeout(r, POLL_MS));

      if (isShuttingDown()) break;
      if (tearing) break;

      const elapsedMs  = Date.now() - startMs;
      const spentSoFar = ratePerHour * (elapsedMs / 3_600_000);

      if (maxCost !== null && spentSoFar >= maxCost) {
        tearing = true;
        stopTicker();
        await onTeardown('max-cost');
        return { status: 'capped', reason: 'max-cost', exitCode: null, runtimeMs: elapsedMs, failureType: null };
      }

      if (maxRuntimeMs !== null && elapsedMs >= maxRuntimeMs) {
        tearing = true;
        stopTicker();
        await onTeardown('max-runtime');
        return { status: 'capped', reason: 'max-runtime', exitCode: null, runtimeMs: elapsedMs, failureType: null };
      }

      let dep;
      try {
        dep = await callApi(`/deployments/${depId}`, {
          apiKey: config.apiKey,
          baseUrl: config.baseUrl,
          timeoutMs: 10_000,
        });
        consecutiveErrs = 0;
      } catch {
        consecutiveErrs++;
        if (lastStatus === 'running') {
          const lostSec = Math.round((consecutiveErrs * POLL_MS) / 1000);
          if (consecutiveErrs >= HEARTBEAT_WARN_POLLS) statusWord = 'stuck';
          if (consecutiveErrs === HEARTBEAT_WARN_POLLS) {
            stopTicker();
            console.log(chalk.yellow(`\n  ⚠ No heartbeat for ${lostSec}s — cloud machine may be unresponsive`));
            startTicker();
          } else if (consecutiveErrs >= HEARTBEAT_KILL_POLLS) {
            // The CLI lost its own connection to the API -- this proves
            // nothing about the server-side deployment, which may still be
            // running (and billing) fine. Stop watching, but never tear it
            // down or report it as failed based purely on a client-side
            // connectivity gap: that decision belongs to the user, via
            // `badgr down`, once they've checked real status/logs.
            tearing = true;
            stopTicker();
            return { status: 'unknown', reason: 'heartbeat-lost', exitCode: null, runtimeMs: elapsedMs, failureType: null };
          }
        }
        continue;
      }

      const status = dep.status;
      if (status !== lastStatus) {
        if (status === 'running' && lastStatus === 'provisioning') {
          stopTicker();
          console.log(chalk.dim('  [running]'));
        }
        lastStatus = status;
      }
      if (status === 'running') statusWord = seenContent.size === 0 ? 'no logs yet' : 'running';

      try {
        const logData = await callApi(`/deployments/${depId}/logs`, {
          apiKey: config.apiKey,
          baseUrl: config.baseUrl,
          timeoutMs: 10_000,
        });
        const lines = logData?.logs ?? [];

        for (const line of lines) {
          const parsed = parseProviderStatusLine(line);
          if (parsed.gpuUtil  !== null) gpuUtil = parsed.gpuUtil;
          if (parsed.cpuUtil  !== null) cpuUtil = parsed.cpuUtil;

          if (parsed.ssh && !sshShown) {
            stopTicker();
            console.log(`  ${chalk.bold('SSH:')}      ${chalk.cyan(parsed.ssh)}`);
            sshShown = true;
            startTicker();
          }

          if (seenContent.has(line)) continue;
          seenContent.add(line);
          if (isMetaLogLine(line)) continue;

          stopTicker();
          console.log(`  ${isErrorLogLine(line) ? chalk.red(line) : chalk.dim(line)}`);
          startTicker();
        }
      } catch {
        // logs not ready yet
      }

      if (status === 'running') startTicker();

      if (TERMINAL.has(status)) {
        stopTicker();
        const exitCode = dep.exit_code ?? null;
        return {
          status,
          reason: null,
          exitCode,
          runtimeMs: Date.now() - startMs,
          failureType: classifyFailure(status, exitCode),
          failureClass: dep.failure_class ?? null,
          nextAction: dep.next_action ?? null,
          // Reflects whatever the backend's own teardown attempt (the job
          // runner's /complete webhook, which fires on any exit code) has
          // already confirmed — not a guess made by this CLI.
          teardownOk: dep.teardown_ok === 'ok',
        };
      }
    }
  } finally {
    stopTicker();
  }

  // Reached when SIGINT (isShuttingDown) or duplicate tearing flag breaks the loop.
  // The SIGINT handleShutdown() is managing teardown + exit.
  return { status: 'interrupted', reason: 'signal', exitCode: null, runtimeMs: Date.now() - startMs, failureType: null };
}

// Known badgr run flags — used to detect broken shell line continuation.
const _KNOWN_RUN_FLAGS = new Set([
  '--gpu', '--gpu-strict', '--target', '--image', '--count', '--region', '--tier', '--funding', '--smoke', '--max-price', '--name', '--idempotency-key',
  '--detach', '--no-detach', '--fallback', '--no-fallback', '--strict-capacity',
  '--no-expanded-search', '--max-runtime', '--max-cost', '--min-vram', '--gpu-memory',
  '--cpu', '--memory', '--min-disk', '--no-gpu', '--env',
  '--dry-run', '--cmd', '--save', '--workspace',
  '--output', '--checkpoint', '--retry-safe', '--resume-cmd', '--artifacts',
]);

// Directories and files always excluded from project zip uploads.
const _ZIP_EXCLUDES = new Set([
  '.git', 'node_modules', '__pycache__', '.venv', 'venv', '.env',
  'dist', 'build', '.next', '.nuxt', 'coverage', '.pytest_cache',
  '.mypy_cache', '.ruff_cache', '.DS_Store',
]);

function _shouldExclude(name) {
  return _ZIP_EXCLUDES.has(name) || name.startsWith('.') && name !== '.gitignore';
}

export function _isLocalPath(arg) {
  // '.' or './' or relative/absolute paths that exist on disk
  if (arg === '.') return true;
  if (arg.startsWith('./') || arg.startsWith('../') || arg.startsWith('/')) return true;
  return false;
}

export function _isGitHubUrl(arg) {
  return /^https?:\/\/(www\.)?github\.com\//.test(arg);
}

/**
 * Zip a local directory into a temp file, returning the temp file path.
 * Uses the `archiver` package so the CLI never depends on a system `zip`
 * binary being present (Windows, minimal containers, etc).
 */
async function _zipDirectory(dirPath, chalk) {
  const absDir = path.resolve(dirPath);
  if (!fs.existsSync(absDir)) {
    throw new Error(`Directory not found: ${absDir}`);
  }

  // Random suffix (not just Date.now()) avoids two concurrent zips
  // (e.g. a real upload racing a --dry-run size estimate) colliding on the
  // same filename within the same millisecond.
  const tmpFile = path.join(os.tmpdir(), `badgr-upload-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.zip`);

  const { default: archiver } = await import('archiver');
  await new Promise((resolve, reject) => {
    const output = createWriteStream(tmpFile);
    const archive = archiver('zip', { zlib: { level: 6 } });
    output.on('close', resolve);
    archive.on('error', reject);
    archive.pipe(output);
    archive.glob('**/*', {
      cwd: absDir,
      dot: false,
      ignore: [..._ZIP_EXCLUDES].map(e => `**/${e}/**`).concat([..._ZIP_EXCLUDES].map(e => e)),
    });
    archive.finalize();
  });

  return tmpFile;
}

// Local-only size estimate for a dry run: zips the project exactly like a
// real upload would, measures it, then deletes the temp file — no network
// call, no uploadBlob, so `--dry-run` never actually uploads the project.
async function _estimateUploadSizeMb(dirPath) {
  const tmpFile = await _zipDirectory(dirPath);
  try {
    return (fs.statSync(tmpFile).size / 1024 / 1024).toFixed(1);
  } finally {
    fs.unlinkSync(tmpFile);
  }
}

export async function _uploadCodeZip(config, dirPath, chalk) {
  process.stdout.write(chalk.dim('  Packing project...'));
  const tmpFile = await _zipDirectory(dirPath, chalk);
  const stat = fs.statSync(tmpFile);
  const sizeMb = (stat.size / 1024 / 1024).toFixed(1);
  process.stdout.write(chalk.dim(` ${sizeMb} MB\n`));

  process.stdout.write(chalk.dim('  Uploading project...'));
  const fileData = fs.readFileSync(tmpFile);
  let uploadResp;
  try {
    uploadResp = await uploadBlob(config, { data: fileData, filename: 'project.zip', contentType: 'application/zip' });
  } finally {
    fs.unlinkSync(tmpFile);
  }

  process.stdout.write(chalk.dim(' done\n'));
  return uploadResp.code_uri;
}

export async function runCommand(config, args, chalk, opts = {}) {
  const isLaunch = Boolean(opts.isLaunch);
  const cmdLabel = isLaunch ? 'launch' : 'run';
  // `--help`/`-h` isn't a flag this parser's while-loop recognizes (see
  // parseRunArgs below), so without this guard it falls into `positional`
  // and gets treated as the literal command to execute -- silently
  // provisioning a real, billing GPU job instead of showing usage. Checked
  // before any parsing/provisioning, mirroring serveCommand's existing guard.
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`Usage: badgr ${cmdLabel} <path-or-github-url> --cmd "<command>" --max-cost <usd>`);
    console.log(`       badgr ${cmdLabel} --image <image> --cmd "<command>" --max-cost <usd>`);
    console.log(`       badgr ${cmdLabel} <command> [args...] --gpu <type> --max-cost <usd>`);
    return;
  }
  let maxCostIsDefault = Boolean(opts.maxCostIsDefault);
  // Real argv array for a code-source job's command — set only by internal
  // callers (badgr launch's agent workloads), never parsed from a shell
  // string. Passed to the backend as command_argv, which the worker always
  // prefers over the legacy cmd string + shlex.split() path (see
  // the worker image's own entrypoint). flags.cmd stays the
  // human-readable display string only.
  const cmdArgv = Array.isArray(opts.cmdArgv) ? opts.cmdArgv : undefined;
  const cmdName = isLaunch ? 'badgr launch' : 'badgr run';

  // `badgr run template <name> [flags]` — expand template defaults then re-dispatch
  if (!isLaunch && args[0] === 'template') {
    const name = args[1];
    const t = name && TEMPLATE_MAP[name];
    if (!t) {
      console.error(chalk.red(`\n  Unknown template: ${name || '(none)'}\n`));
      console.error(chalk.dim('  Run `badgr template list` to see available templates.'));
      process.exitCode = 1;
      return;
    }
    if (t.type !== 'job') {
      console.error(chalk.red(`\n  "${name}" is an endpoint template — use: badgr serve template ${name}\n`));
      process.exitCode = 1;
      return;
    }
    const overrides = parseTemplateOverrides(args.slice(2));
    const expandedArgs = buildTemplateFlags(t, overrides);
    if (overrides.maxRuntime != null) expandedArgs.push('--max-runtime', String(overrides.maxRuntime));
    console.log(chalk.dim(`  Template: ${t.title}  →  badgr run ${expandedArgs.join(' ')}\n`));
    return runCommand(config, expandedArgs, chalk);
  }

  const { flags, positional, commandArgv } = parseRunArgs(args);

  // Detect flags that ended up in the command because of broken shell line continuation
  // (e.g. `\ ` with trailing space instead of `\<newline>`).
  const misplaced = positional.filter(a => _KNOWN_RUN_FLAGS.has(a));
  if (misplaced.length > 0) {
    console.error(chalk.red(`\n  ✗ These look like badgr flags but were treated as command arguments:`));
    console.error(chalk.red(`    ${misplaced.join(', ')}`));
    console.error(chalk.dim(''));
    console.error(chalk.dim('  This usually means a line continuation has a trailing space.'));
    console.error(chalk.dim('  Use a single line, or end each continued line with \\ and no space after:'));
    console.error(chalk.dim(''));
    console.error(chalk.dim(`    ${cmdName} python script.py \\`));
    console.error(chalk.dim('      --gpu RTX_4090 --max-cost 10 --max-runtime 60'));
    console.error(chalk.dim(''));
    process.exitCode = 1;
    return;
  }

  // ── Detect source type ─────────────────────────────────────────────────────
  // positional[0] may be:  '.'  |  './dir'  |  'https://github.com/...'  |  'python'  |  nothing
  const firstArg = positional[0] ?? null;
  const isLocalPath  = firstArg && _isLocalPath(firstArg);
  const isGitHubUrl  = firstArg && _isGitHubUrl(firstArg);
  const isCodeSource = isLocalPath || isGitHubUrl;

  if (isLaunch) flags.detach = flags.noDetach ? false : (flags.detach ?? true);

  // Local paths can be inspected on disk, so a missing --cmd doesn't have to be
  // an error — try to infer it (and output/checkpoint conventions) the same way
  // `badgr detect .` would, before ever provisioning anything. A GitHub URL gets
  // the same inference from its top-level file listing (detectGithub.js) — no
  // clone, just the repo's directory listing plus the entrypoint/Dockerfile
  // text, mirroring the local-path heuristics as closely as a remote repo allows.
  let detectionReport = null;

  if (isLocalPath && !flags.cmd) {
    detectionReport = detectWorkload(firstArg);
    if (detectionReport.command && detectionReport.confidence !== 'low') {
      flags.cmd = detectionReport.command;
      console.log(chalk.dim(`\n  Detected command (${detectionReport.confidence} confidence): ${detectionReport.command}`));
      console.log(chalk.dim(`  Workload: ${workloadTypeLabel(detectionReport.workloadType)}  •  badgr detect . for the full report  •  --cmd to override`));
    }
    if (!flags.output && detectionReport.outputs?.length) flags.output = detectionReport.outputs[0];
    if (!flags.checkpoint && detectionReport.checkpoints?.length) flags.checkpoint = detectionReport.checkpoints[0];
  }

  if (isGitHubUrl && !flags.cmd) {
    try {
      detectionReport = await detectWorkloadFromGitHub(firstArg);
    } catch {
      detectionReport = null;
    }
    if (detectionReport?.command && detectionReport.confidence !== 'low') {
      flags.cmd = detectionReport.command;
      console.log(chalk.dim(`\n  Detected command (${detectionReport.confidence} confidence): ${detectionReport.command}`));
      console.log(chalk.dim(`  Workload: ${workloadTypeLabel(detectionReport.workloadType)}  •  --cmd to override`));
    }
  }

  // Detection couldn't confidently name a command — ask for just that one
  // missing essential (interactively, if we have a terminal to ask on).
  if (isCodeSource && !flags.cmd && process.stdin.isTTY && process.stdout.isTTY) {
    console.log(chalk.dim(`\n  Badgr couldn't confidently detect a command to run in ${isLocalPath ? path.resolve(firstArg) : firstArg}.`));
    try {
      const { input } = await import('@inquirer/prompts');
      const answer = await input({
        message: 'Which command should run?',
        default: detectionReport?.command || undefined,
        validate: v => v.trim() ? true : 'A command is required',
      });
      flags.cmd = answer.trim();
    } catch {
      // Ctrl+C or a non-interactive stdin that lied about isTTY — fall through to the hard error below.
    }
  }

  if (isCodeSource && !flags.cmd) {
    const example = isLaunch ? '-- claude -p "Fix the checkout bug"' : '--cmd "python train.py" --max-cost 5';
    console.error(chalk.red(`\n  ✗ ${isLaunch ? 'A command (`-- <command>` or --cmd) is' : '--cmd is'} required when running from a ${isLocalPath ? 'local path' : 'GitHub URL'}.\n`));
    if (isLocalPath) {
      console.error(chalk.dim(`  Example: ${cmdName} . ${example}\n`));
      if (!isLaunch) console.error(chalk.dim('  Or check what Badgr detects first: badgr detect .\n'));
    } else {
      console.error(chalk.dim(`  Example: ${cmdName} https://github.com/user/repo ${example}\n`));
    }
    process.exitCode = 1;
    return;
  }

  if (isLaunch && !isCodeSource) {
    console.error(chalk.red(`\n  ✗ ${cmdName} requires a source: a local path ('.') or a GitHub URL.\n`));
    console.error(chalk.dim('  Example: badgr launch . --max-cost 1 -- claude -p "Fix the checkout bug"\n'));
    process.exitCode = 1;
    return;
  }

  // Legacy direct-command mode: positional args form the command
  const isDirectCommand = !isLaunch && !isCodeSource && (positional.length > 0 || commandArgv !== null || flags.image);

  if (!isCodeSource && positional.length === 0 && commandArgv === null && !flags.image) {
    console.error(chalk.red('\nUsage:'));
    console.error(chalk.dim('  badgr run . --cmd "python train.py" --max-cost 5'));
    console.error(chalk.dim('  badgr run https://github.com/user/repo --cmd "python train.py" --max-cost 5'));
    console.error(chalk.dim('  badgr run python train.py --max-cost 5'));
    console.error(chalk.dim('  badgr run --image my/image:latest --max-cost 5'));
    console.error('');
    return;
  }
  if (commandArgv !== null && commandArgv.length === 0 && !flags.image && !isCodeSource) {
    console.error(chalk.red('  ✗ No command after --. Provide a command or --image.'));
    console.error(chalk.dim('  Example: badgr run --gpu RTX_4090 --max-cost 1 -- node script.js'));
    process.exitCode = 1;
    return;
  }
  // Just-in-time login + funding — the first meaningful action should be
  // `badgr run`/`badgr launch`, not a separate `badgr login` step. A dry run
  // previews the plan only and never provisions or spends anything, so it
  // still needs a stored key (to keep its existing fail-fast behavior in
  // non-interactive contexts like tests/CI) but doesn't trigger the
  // interactive browser flow.
  if (flags.dryRun) {
    requireApiKey(config);
  } else {
    config = await ensureBadgrReady(config, chalk);
  }

  // ── Validate flags early ───────────────────────────────────────────────────
  if (flags.count !== undefined && (!Number.isFinite(flags.count) || flags.count < 1)) {
    console.error(chalk.red('  ✗ --count must be an integer greater than 0'));
    process.exitCode = 1;
    return;
  }
  if (flags.maxCost !== undefined && (!Number.isFinite(flags.maxCost) || flags.maxCost <= 0)) {
    console.error(chalk.red('  ✗ --max-cost must be a number greater than 0'));
    process.exitCode = 1;
    return;
  }
  if (flags.maxPrice !== undefined && (!Number.isFinite(flags.maxPrice) || flags.maxPrice <= 0)) {
    console.error(chalk.red('  ✗ --max-price must be a number greater than 0'));
    process.exitCode = 1;
    return;
  }
  if (flags.region !== undefined && !['US', 'EU', 'AU'].includes(flags.region.toUpperCase())) {
    console.error(chalk.red('  ✗ --region must be US, EU, or AU'));
    process.exitCode = 1;
    return;
  }
  if (flags.funding !== undefined && !['paid', 'subsidized'].includes(flags.funding.toLowerCase())) {
    console.error(chalk.red('  ✗ --funding must be "paid" or "subsidized"'));
    process.exitCode = 1;
    return;
  }
  if (flags.cpuRaw !== undefined && (!Number.isFinite(flags.cpu) || flags.cpu < 1 || !Number.isInteger(flags.cpu))) {
    console.error(chalk.red(`  ✗ --cpu must be a positive whole number of cores, got: ${flags.cpuRaw}`));
    process.exitCode = 1;
    return;
  }
  if (flags.memoryRaw !== undefined && (flags.memory == null || !Number.isFinite(flags.memory) || flags.memory <= 0)) {
    console.error(chalk.red(`  ✗ --memory could not be parsed as a size, got: ${flags.memoryRaw} (try "64GB" or "65536MB")`));
    process.exitCode = 1;
    return;
  }
  if (flags.gpuMemoryRaw !== undefined && (flags.minVram == null || !Number.isFinite(flags.minVram) || flags.minVram <= 0)) {
    console.error(chalk.red(`  ✗ --gpu-memory could not be parsed as a size, got: ${flags.gpuMemoryRaw} (try "24GB" or "24576MB")`));
    process.exitCode = 1;
    return;
  }
  if (flags.noGpu && (flags.gpu || flags.minVram)) {
    console.error(chalk.red('  ✗ --no-gpu conflicts with --gpu/--gpu-memory/--min-vram — pick one'));
    process.exitCode = 1;
    return;
  }

  // ── Smoke mode: cheapest compatible provider for local/dev test runs ──────
  // --smoke, or BADGR_DEV_CHEAPEST=1 in the environment for a local default so
  // it doesn't have to be typed every time. An explicit --tier always wins —
  // the user asked for a specific tier, so smoke's routing/caps don't apply.
  const devCheapestEnv = process.env.BADGR_DEV_CHEAPEST === '1' || process.env.BADGR_DEV_CHEAPEST === 'true';
  const smokeMode = !flags.tier && (flags.smoke || devCheapestEnv);

  if (smokeMode) {
    if (flags.detach) {
      console.error(chalk.red('  ✗ --smoke requires teardown to run in the foreground — remove --detach.'));
      process.exitCode = 1;
      return;
    }
    if (flags.workspace) {
      console.error(chalk.red('  ✗ --smoke does not support --workspace (no persistent storage for smoke runs).'));
      process.exitCode = 1;
      return;
    }
    if (flags.maxCost === undefined) flags.maxCost = SMOKE_MAX_COST_USD;
    if (flags.maxRuntime === undefined) flags.maxRuntime = SMOKE_MAX_RUNTIME_MINUTES;
  }

  // Default max-runtime of 60 minutes — always applied unless overridden.
  // Defined here (ahead of its other use below) because the --max-cost
  // default computed next needs an effective runtime to size against.
  const DEFAULT_JOB_RUNTIME_MIN = 60;

  // --max-cost is optional: when omitted (and not a dry run), compute a
  // conservative safe-ceiling default from the requested GPU tier and
  // max-runtime rather than blocking on a prompt or a hard error — an
  // explicit --max-cost always overrides this.
  if (!flags.maxCost && !flags.dryRun) {
    flags.maxCost = computeDefaultMaxCost({
      gpuTier: flags.gpu,
      maxRuntimeMinutes: flags.maxRuntime ?? DEFAULT_JOB_RUNTIME_MIN,
      noGpu: flags.noGpu,
    });
    maxCostIsDefault = true;
  }

  // commandArgv is set when -- separator was used; fall back to positional for legacy syntax.
  // For code-source flows (local path / GitHub), the "command" field is empty — the runner
  // receives it via BADGR_CMD env var instead.
  const command = isCodeSource
    ? undefined
    : (commandArgv !== null
        ? (commandArgv.length > 0 ? commandArgv : undefined)
        : (positional.length > 0 ? positional : undefined));
  const cmdStr = isCodeSource ? (flags.cmd || '') : (command ? command.join(' ') : '');
  const isSmoke = !isCodeSource && cmdStr.length < 80 && /print\s*\(|['"]hello/i.test(cmdStr);
  const inferredImage = isSmoke ? 'python:3.11-alpine@sha256:d9368b3a5ac59afea7b5d4f2e2aea0941dbf9fdee9c369c5bec00b98244bc929' : undefined; // code-source flows use runner image
  const image = flags.image || (command && !isCodeSource ? (isSmoke ? 'python:3.11-alpine@sha256:d9368b3a5ac59afea7b5d4f2e2aea0941dbf9fdee9c369c5bec00b98244bc929' : undefined) : undefined);
  const detach       = flags.detach || false;

  // Flow 3 (raw command in a caller-given image): `badgr run --image X
  // --cmd Y` with no local/GitHub source and no positional/`--` command.
  // Previously flags.cmd was silently never used here at all outside a
  // code-source flow -- the request reached the backend with no command,
  // which (with an explicit image but no command) ran badgr-job-runner
  // with nothing to execute (live-diagnosed regression: `badgr run --image
  // ollama/ollama:0.32.1 --cmd "..."` never ran the given command). Wrap
  // the same way badgr serve's own raw --cmd path does (serve.js:
  // ['bash', '-lc', flags.cmd]) and flag it explicitly via raw_command so
  // the backend runs `image` directly instead of substituting the runner
  // image (see RunBody.raw_command's own docstring for why this is an
  // explicit opt-in, not the new default for every image+command caller).
  const isRawImageCommand = !isCodeSource && !command && Boolean(flags.image) && Boolean(flags.cmd);
  const rawCommand = isRawImageCommand ? ['bash', '-lc', flags.cmd] : undefined;

  const isDefaultRuntime = flags.maxRuntime === undefined;
  const effectiveMaxRuntime = flags.maxRuntime ?? DEFAULT_JOB_RUNTIME_MIN;
  const maxRuntimeMs = effectiveMaxRuntime * 60 * 1000;

  const maxCost      = flags.maxCost ?? null;
  // BADGR_OUTPUT_DIR / BADGR_CHECKPOINT_DIR / BADGR_RETRY_SAFE are a
  // convention for custom.run containers to write recoverable state outside
  // the pod — Badgr doesn't enforce what the container does with them, it
  // just wires the directories through and surfaces --resume-cmd on failure.
  // Explicit --env always wins if the user passes the same key directly.
  const conventionEnv = {};
  if (flags.output)     conventionEnv.BADGR_OUTPUT_DIR = flags.output;
  if (flags.checkpoint) conventionEnv.BADGR_CHECKPOINT_DIR = flags.checkpoint;
  if (flags.retrySafe)  conventionEnv.BADGR_RETRY_SAFE = '1';
  const envObj       = { ...conventionEnv, ...parseEnvFlag(flags.env) };
  if (isLaunch) warnAboutSecretEnvFlags(flags.env, chalk);
  const effectiveTier = normalizeTier(flags.tier);

  const gpu = isLaunch ? 'CPU' : (flags.gpu ? flags.gpu.toUpperCase().replace('-', '_') : undefined);

  // Detect VM → show price → launch VM: for CPU launches, ask the backend
  // what this would cost *before* calling /run, so the customer sees the
  // rate before anything is provisioned or billed — not just after. This is
  // a best-effort preview (short timeout, never fatal): if the quote call
  // fails for any reason, the launch still proceeds and the rate falls back
  // to being shown once the deployment is actually created (see below).
  let quotedRate = null;
  if (isLaunch) {
    try {
      const quote = await quoteRun(config, {
        compute: 'cpu',
        ...(flags.agentName ? { agent: flags.agentName } : {}),
        ...(flags.size ? { size: flags.size } : {}),
        ...(flags.region ? { region: flags.region.toUpperCase() } : {}),
      });
      if (quote && typeof quote.rate_per_hour === 'number') quotedRate = quote.rate_per_hour;
    } catch {
      // Non-fatal — the launch itself still shows the confirmed rate once
      // the deployment is created.
    }
  }

  if (flags.dryRun) {
    console.log(chalk.bold(`\n⚡ Dry run — no ${isLaunch ? 'VM' : 'GPU'} will be provisioned\n`));
    if (isLocalPath)      console.log(`  ${chalk.bold('Source:')}       ${path.resolve(firstArg)} (local project)`);
    if (isGitHubUrl)      console.log(`  ${chalk.bold('Source:')}       ${firstArg} (GitHub)`);
    if (flags.agentName)  console.log(`  ${chalk.bold('Workload:')}     ${flags.agentName}`);
    if (flags.cmd)        console.log(`  ${chalk.bold('Command:')}      ${flags.cmd}`);
    if (command)          console.log(`  ${chalk.bold('Command:')}      ${command.join(' ')}`);
    if (image)            console.log(`  ${chalk.bold('Image:')}        ${image}`);
    console.log(`  ${chalk.bold(isLaunch || flags.noGpu ? 'Compute:' : 'GPU:')}      ${isLaunch || flags.noGpu ? 'CPU VM (no GPU)' : (gpu || chalk.dim('auto'))}`);
    if (isLaunch && flags.size) console.log(`  ${chalk.bold('VM class:')}     ${vmClassLine(flags.size)}`);
    if (isLaunch && quotedRate != null) console.log(`  ${chalk.bold('Badgr rate:')}   $${quotedRate.toFixed(2)}/hour`);
    if (isLaunch && flags.authRequired?.provider) {
      const authLine = flags.authRequired.status === 'connected'
        ? chalk.green(`${flags.authRequired.provider} connected`)
        : chalk.yellow(`${flags.authRequired.provider} not connected — will prompt (or run: badgr connect ${flags.authRequired.provider})`);
      console.log(`  ${chalk.bold('Auth:')}         ${authLine}`);
    }
    if (flags.minVram)    console.log(`  ${chalk.bold('Min VRAM:')}     ${flags.minVram} GB`);
    if (flags.cpu)        console.log(`  ${chalk.bold('CPU:')}          ${flags.cpu} cores`);
    if (flags.memory)     console.log(`  ${chalk.bold('Memory:')}       ${flags.memory} GB`);
    console.log(`  ${chalk.bold('Max runtime:')}  ${effectiveMaxRuntime}min`);
    if (maxCost)          console.log(`  ${chalk.bold('Max cost:')}     $${maxCost}${maxCostIsDefault ? chalk.dim(' (default — use --max-cost N to override)') : ''}`);
    if (flags.maxPrice)   console.log(`  ${chalk.bold('Max price:')}    $${flags.maxPrice}/hr`);
    if (flags.env?.length) console.log(`  ${chalk.bold('Env:')}         ${redactEnvForDisplay(flags.env)}`);
    if (flags.output)     console.log(`  ${chalk.bold('Output:')}       ${flags.output}`);
    if (flags.checkpoint) console.log(`  ${chalk.bold('Checkpoint:')}   ${flags.checkpoint}`);
    if (flags.retrySafe)  console.log(`  ${chalk.bold('Retry-safe:')}   enabled`);
    if (flags.resumeCmd)  console.log(`  ${chalk.bold('Resume cmd:')}   ${flags.resumeCmd}`);
    if (flags.artifacts?.length) console.log(`  ${chalk.bold('Artifacts:')}    ${flags.artifacts.join(', ')}`);
    if (!isLaunch) console.log(`  ${chalk.bold('Tier:')}         ${formatTierLabel(effectiveTier)}`);
    if (flags.funding) console.log(`  ${chalk.bold('Funding:')}      ${flags.funding.toLowerCase()}`);
    if (smokeMode)  console.log(`  ${chalk.bold('Routing:')}      cheapest compatible (smoke mode)`);

    // Upload-size estimate is GPU-job-specific (spec: "badgr run ... upload
    // size") and does a real local zip pass — skip it for CPU launches
    // (badgr launch always sources from '.'), where it would add a real,
    // possibly-slow filesystem operation to every dry-run preview for no
    // requested benefit.
    if (isLocalPath && !isLaunch) {
      try {
        const sizeMb = await _estimateUploadSizeMb(path.resolve(firstArg));
        console.log(`  ${chalk.bold('Upload size:')}  ~${sizeMb} MB (not uploaded)`);
      } catch (err) {
        console.log(chalk.dim(`  Upload size: could not estimate (${err.message})`));
      }
    }

    console.log();
    if (!isLaunch && !flags.noGpu) {
      await printCapacityPreview(chalk, config, { gpu, region: flags.region?.toUpperCase(), maxPrice: flags.maxPrice });
    }
    console.log(chalk.dim('  Remove --dry-run to provision.\n'));
    return;
  }

  console.log(chalk.bold(`\n⚡ ${isLaunch ? 'Launching command on CPU VM' : 'Running GPU job'}\n`));
  if (isLocalPath)  console.log(`  ${chalk.bold('Source:')}   ${path.resolve(firstArg)}`);
  if (isGitHubUrl)  console.log(`  ${chalk.bold('Source:')}   ${firstArg}`);
  if (flags.agentName) console.log(`  ${chalk.bold('Workload:')} ${flags.agentName}`);
  if (flags.cmd)    console.log(`  ${chalk.bold('Command:')}  ${flags.cmd}`);
  if (command)      console.log(`  ${chalk.bold('Command:')}  ${command.join(' ')}`);
  if (image)        console.log(`  ${chalk.bold('Image:')}    ${image}`);
  if (isLaunch)          console.log(`  ${chalk.bold('Compute:')}  CPU VM`);
  else if (flags.noGpu)  console.log(`  ${chalk.bold('Compute:')}  CPU VM (no GPU)`);
  else if (flags.gpu)    console.log(`  ${chalk.bold('GPU:')}      ${gpu}`);
  if (isLaunch && flags.size) console.log(`  ${chalk.bold('VM class:')} ${vmClassLine(flags.size)}`);
  if (isLaunch && quotedRate != null) console.log(`  ${chalk.bold('Badgr rate:')} $${quotedRate.toFixed(2)}/hour`);
  if (flags.minVram)  console.log(`  ${chalk.bold('Min VRAM:')}   ${flags.minVram} GB`);
  if (flags.cpu)      console.log(`  ${chalk.bold('CPU:')}        ${flags.cpu} cores`);
  if (flags.memory)   console.log(`  ${chalk.bold('Memory:')}     ${flags.memory} GB`);
  const runtimeLabel = isDefaultRuntime
    ? `${effectiveMaxRuntime} min ${chalk.dim('(default — use --max-runtime N to override)')}`
    : `${effectiveMaxRuntime} min`;
  const maxCostLabel = maxCost
    ? `$${maxCost.toFixed(2)}${maxCostIsDefault ? chalk.dim(' (default — use --max-cost N to override)') : ''}`
    : chalk.dim('none');
  console.log(`  ${chalk.bold('Max cost:')}    ${maxCostLabel}`);
  console.log(`  ${chalk.bold('Max runtime:')} ${runtimeLabel}`);
  console.log(`  ${chalk.bold('Auto-stop:')}   ${maxCost ? 'enabled' : chalk.yellow('disabled — stop manually with badgr down')}`);
  if (smokeMode) console.log(`  ${chalk.bold('Routing:')}     cheapest compatible (smoke mode)`);
  if (flags.maxPrice) console.log(`  ${chalk.bold('Max price:')}   $${flags.maxPrice.toFixed(2)}/hr`);
  if (detach)         console.log(`  ${chalk.dim('(detached — returns immediately)')}`);
  if (flags.env?.length) console.log(`  ${chalk.bold('Env:')}      ${redactEnvForDisplay(flags.env)}`);
  if (flags.output)     console.log(`  ${chalk.bold('Output:')}     ${flags.output}`);
  if (flags.checkpoint) console.log(`  ${chalk.bold('Checkpoint:')} ${flags.checkpoint}`);
  if (flags.retrySafe)  console.log(`  ${chalk.bold('Retry-safe:')} enabled`);
  if (flags.artifacts?.length) console.log(`  ${chalk.bold('Artifacts:')}  ${flags.artifacts.join(', ')}`);
  console.log();

  // Resolve --workspace name → ws_… ID before submitting
  let resolvedWorkspaceId = flags.workspace ?? null;
  if (resolvedWorkspaceId && !resolvedWorkspaceId.startsWith('ws_')) {
    try {
      const wsData = await callApi(`/workspaces?limit=100`, { apiKey: config.apiKey, baseUrl: config.baseUrl });
      const match = (wsData?.workspaces ?? []).find(w => w.name === resolvedWorkspaceId);
      if (!match) {
        console.error(chalk.red(`Workspace not found: ${resolvedWorkspaceId}`));
        process.exitCode = 1; return;
      }
      resolvedWorkspaceId = match.workspace_id;
    } catch (err) {
      console.error(chalk.red(`Could not resolve workspace: ${err.message}`));
      process.exitCode = 1; return;
    }
  }

  // Total stages: local-path runs get a "Preparing upload" stage the others don't.
  const STAGE_TOTAL = isLocalPath ? 5 : 4;
  let stageN = 1;

  // ── Upload local project zip (Flow 1) ─────────────────────────────────────
  let codeUri = null;
  if (isLocalPath) {
    try {
      codeUri = await _uploadCodeZip(config, firstArg, chalk);
    } catch (err) {
      console.error(chalk.red(`\n  ✗ Failed to upload project: ${err.message}\n`));
      process.exitCode = 1;
      return;
    }
    console.log(chalk.dim(_stageDone(stageN, STAGE_TOTAL, 'Preparing upload...')));
    stageN++;
  }

  if (process.env.BADGR_DEBUG === '1' || process.env.BADGR_DEBUG === 'true') {
    console.log(chalk.dim(`  API: ${config.baseUrl}`));
  }

  // --target <node> — see node.js's resolveTargetNodeId for the shared
  // resolution (also used by serve.js). Omitting --target leaves
  // body.target unset — today's cloud-provider search, unchanged.
  const _targetResolved = await resolveTargetNodeId(config, flags.target, chalk);
  if (!_targetResolved.ok) { process.exitCode = 1; return; }
  const targetNodeId = _targetResolved.nodeId;

  function buildBody(gpuOverride, tierOverride) {
    const effectiveRegion = flags.region ? flags.region.toUpperCase() : undefined;
    return {
      ...(rawCommand ? { command: rawCommand, raw_command: true } : (command ? { command } : {})),
      ...(image ? { image } : {}),
      gpu: gpuOverride || gpu || 'auto',
      ...(isLaunch ? { compute: 'cpu' } : {}),
      ...(flags.noGpu ? { no_gpu: true } : {}),
      ...(flags.minVram ? { min_vram: flags.minVram } : {}),
      ...(flags.cpu ? { cpu: flags.cpu } : {}),
      ...(flags.memory ? { memory_gb: flags.memory } : {}),
      ...(flags.minDiskGb ? { min_disk_gb: flags.minDiskGb } : {}),
      gpu_count: flags.count || 1,
      ...(effectiveRegion ? { region: effectiveRegion } : {}),
      max_price_per_hour: flags.maxPrice,
      name: flags.name,
      ...(flags.idempotencyKey ? { idempotency_key: flags.idempotencyKey } : {}),
      tier: tierOverride || effectiveTier,
      // 'paid' forces the normal paid-provider pool even for an admin
      // account (overriding that account's server-side subsidized
      // default); 'subsidized' requests the AWS-credits-only path
      // directly — the server enforces admin-only for that value (see
      // _resolve_admin_execution_defaults in run_serve_routes.py). Omit
      // to get today's behavior: normal paid routing for everyone, or
      // the admin default for an admin account with nothing else set.
      ...(flags.funding ? { funding_tier: flags.funding.toLowerCase() } : {}),
      ...(flags.gpuStrict ? { gpu_strict: true } : {}),
      ...(smokeMode ? { routing: 'cheapest' } : {}),
      ...(Object.keys(envObj).length > 0 ? { env: envObj } : {}),
      max_runtime_seconds: effectiveMaxRuntime * 60,
      ...(maxCost ? { max_cost_usd: maxCost } : {}),
      ...(resolvedWorkspaceId ? { workspace_id: resolvedWorkspaceId } : {}),
      // Code-source fields
      ...(codeUri ? { code_uri: codeUri } : {}),
      ...(isGitHubUrl ? { github_url: firstArg } : {}),
      ...(flags.cmd ? { cmd: flags.cmd } : {}),
      ...(cmdArgv ? { command_argv: cmdArgv } : {}),
      ...(flags.artifacts?.length ? { output_paths: flags.artifacts } : {}),
      ...(flags.agentName ? { agent: flags.agentName } : {}),
      ...(flags.size ? { size: flags.size } : {}),
      ...(targetNodeId ? { target: { type: 'customer_node', node_id: targetNodeId } } : {}),
    };
  }

  let dep;
  try {
    dep = await callWithFallback(
      '/run',
      { apiKey: config.apiKey, baseUrl: config.baseUrl },
      (tierOverride) => buildBody(undefined, tierOverride),
      effectiveTier,
      chalk,
      { thing: 'job', cmd: cmdName },
      { allowTier2Fallback: !flags.noFallback, singleAttempt: smokeMode, adoptOnTimeout: true },
    );
  } catch (err) {
    if (err.isPaymentRequired) {
      console.error(chalk.yellow(err.message));
      const rerun = [cmdName, ...args].join(' ');
      console.error(chalk.dim(`After payment, rerun:\n  ${rerun}\n`));
      process.exitCode = 1;
      return;
    }
    // CapacityError message is pre-formatted with chalk
    console.error(err.message);
    process.exitCode = 1;
    return;
  }

  // Minimum product-learning data: what shape of workload this was, what
  // was requested vs. what was actually provisioned. No analytics system,
  // no dashboard — just enough on each receipt that repeat-usage and
  // resource-fit questions are answerable later from stored receipts.
  const workloadShape = isLaunch ? `agent:${flags.agentName || 'custom'}`
    : isLocalPath ? 'project'
    : isGitHubUrl ? 'git-repo'
    : image ? 'container'
    : 'command';

  const rcptId = dep.receipt_id || generateReceiptId();
  addReceipt({
    receiptId:     rcptId,
    action:        cmdName,
    deploymentId:  dep.deployment_id,
    gpu:           dep.gpu_type,
    providerRoute: dep.provider ?? null,
    tier:          dep.tier ?? null,
    maxCost:       maxCost ?? null,
    maxRuntime:    flags.maxRuntime ?? null,
    status:        dep.status,
    createdAt:     new Date().toISOString(),
    workloadShape,
    computeRequested: {
      gpu: flags.gpu ?? null,
      gpuCount: flags.count ?? null,
      minVram: flags.minVram ?? null,
      cpu: flags.cpu ?? null,
      memoryGb: flags.memory ?? null,
      noGpu: flags.noGpu ?? false,
    },
    computeSelected: selectedComputeFromDeployment(dep),
  });

  const rate = dep.cost_per_hour || 0;

  // Show what was actually provisioned, not just what was requested — only
  // when the caller asked for a resource floor and the provider reported
  // enough to say something concrete (best-effort; not every provider
  // exposes vcpu/ram/vram per-offer, see the backend's own
  // chosen_instance.extra enrichment).
  if (flags.cpu || flags.memory || flags.minVram) {
    const parts = [];
    if (dep.gpu_type && dep.gpu_type !== 'CPU') parts.push(`${dep.gpu_count || 1}× ${dep.gpu_type}`);
    if (dep.selected_vram_gb != null) parts.push(`${dep.selected_vram_gb}GB VRAM`);
    if (dep.selected_vcpus != null) parts.push(`${dep.selected_vcpus} vCPU`);
    if (dep.selected_ram_gb != null) parts.push(`${dep.selected_ram_gb}GB RAM`);
    if (parts.length) console.log(`  ${chalk.bold('Provisioned:')} ${parts.join(', ')}`);
  }

  console.log(chalk.dim(_stageDone(stageN, STAGE_TOTAL, 'Finding a working route...')));
  stageN++;
  console.log(chalk.dim(_stageDone(stageN, STAGE_TOTAL, 'Starting runtime...')));
  stageN++;

  // The rate was already shown pre-provisioning via the quote call above,
  // in the normal case — this is only a fallback for when that quote call
  // failed (network hiccup, older backend without the endpoint, etc.), so
  // the customer still sees the rate somewhere rather than never at all.
  if (isLaunch && quotedRate == null && rate > 0) {
    console.log(chalk.dim(`\n  Badgr rate: $${rate.toFixed(2)}/hour`));
  }

  if (rate > HIGH_RATE_THRESHOLD && !maxCost) {
    console.log(chalk.yellow(`\n  Selected capacity rate: $${rate.toFixed(2)}/hr`));
    console.log(chalk.dim('  Tip: use --max-cost to enforce a hard ceiling.'));
  }

  if (detach) {
    console.log(`\n  ${chalk.bold('Logs:')}     ${dep.logs_url || `badgr logs ${dep.deployment_id}`}`);
    console.log(chalk.dim(`\n  Detached. Watch it from your terminal: badgr logs ${dep.deployment_id} --follow\n`));
    return;
  }

  // ── Teardown helper ────────────────────────────────────────────────────────
  // Does NOT call process.exit() — only terminates the deployment and updates receipt.
  const ratePerHour = dep.cost_per_hour || 0;
  let teardownCalled = false;
  let attachStart = Date.now();

  async function teardown(reason) {
    if (teardownCalled) return;
    teardownCalled = true;

    const stageLabels = {
      'max-runtime':    'Stopped — runtime cap reached',
      'max-cost':       'Stopped — spend cap reached',
      'interrupted':    'Stopped',
    };

    let teardownOk = false;
    try {
      // A 200 response only means deletion was requested, not confirmed —
      // see the identical note on the success-path teardown below.
      const result = await terminateDeployment(config, dep.deployment_id);
      teardownOk = result?.teardown_ok === 'ok';
    } catch {
      // terminateDeployment retries 3×; best-effort if all fail
      teardownOk = false;
    }

    const runtimeMs = Date.now() - attachStart;
    const finalCost = ratePerHour * (runtimeMs / 3_600_000);
    updateReceipt(rcptId, {
      status: reason,
      teardownStatus: teardownOk ? 'terminated' : 'failed',
      runtimeSeconds: Math.round(runtimeMs / 1000),
      finalCost,
    });
    console.log();
    console.log(chalk.dim(_stage(STAGE_TOTAL, STAGE_TOTAL, stageLabels[reason] ?? 'Stopped')));
    console.log(chalk.dim(`  Runtime: ${fmtRuntime(runtimeMs)}  •  Estimated cost: ~$${finalCost.toFixed(2)}`));
    _printFinalInfo(chalk, { exitCode: null, teardownOk, jobId: dep.deployment_id, rcptId });
    if (flags.resumeCmd) console.log(`  ${chalk.bold('Resume:')}    ${flags.resumeCmd}`);
    console.log();
  }

  // ── SIGINT handler — installed immediately after we have a deployment ID ───
  // Covers: queued, provisioning, starting, running phases.
  // Does NOT call process.exit() inside teardown; exits here after await.
  let shuttingDown = false;

  async function handleShutdown(reason) {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await teardown(reason);
    } catch {
      console.error(formatCliError('TEARDOWN_FAILED', { deploymentId: dep.deployment_id, receiptId: rcptId }, chalk));
    }
    process.exit(reason === 'interrupted' ? 0 : 1);
  }

  process.once('SIGINT', () => { void handleShutdown('interrupted'); });

  // ── Wait through startup phases ────────────────────────────────────────────
  if (STARTUP_STATES.has(dep.status)) {
    console.log();
    dep = await waitForRunning(config, dep.deployment_id, chalk);
  }

  if (dep.status === 'failed') {
    process.removeListener('SIGINT', handleShutdown);
    console.error(formatCliError('JOB_INFRASTRUCTURE_FAILURE', { receiptId: rcptId }, chalk));
    _printFailureClass(chalk, dep);
    process.exitCode = 1;
    return;
  }

  const runStageLine = _stage(stageN, STAGE_TOTAL, 'Running command...');
  console.log(chalk.dim(`\n  [${stageN}/${STAGE_TOTAL}] Running command (Ctrl+C to stop)`));

  attachStart = Date.now();
  const { status: finalStatus, exitCode, runtimeMs, failureType, failureClass, nextAction, teardownOk: confirmedTeardownOk } = await attachToJob(config, dep.deployment_id, {
    chalk,
    maxRuntimeMs,
    maxCost,
    ratePerHour,
    onTeardown: teardown,
    isShuttingDown: () => shuttingDown,
    stageLine: runStageLine,
  });

  // Remove SIGINT handler — job is done (or SIGINT was handled)
  process.removeListener('SIGINT', handleShutdown);

  // 'interrupted' = SIGINT handler is managing teardown + exit — don't duplicate
  if (finalStatus === 'interrupted') return;

  // 'capped' = max-runtime or max-cost path; teardown() already printed the full summary
  if (finalStatus === 'capped') {
    process.exitCode = 1;
    return;
  }

  // 'unknown' = the CLI lost its own connection to the API (heartbeat-lost)
  // -- the deployment was never torn down and may still be running
  // server-side, so this must not be presented as a failure.
  if (finalStatus === 'unknown') {
    updateReceipt(rcptId, { status: 'unknown' });
    console.log();
    console.log(chalk.yellow('  Lost connection to Badgr while watching this run.'));
    console.log(chalk.dim('  The deployment may still be running server-side.'));
    console.log();
    console.log(`  ${chalk.bold('Deployment:')} ${dep.deployment_id}`);
    console.log(`  ${chalk.bold('Check:')}`);
    console.log(chalk.dim(`    badgr status ${dep.deployment_id}`));
    console.log(chalk.dim(`    badgr logs ${dep.deployment_id}`));
    console.log(`  ${chalk.bold('Stop:')}`);
    console.log(chalk.dim(`    badgr down ${dep.deployment_id}`));
    console.log();
    process.exitCode = 1;
    return;
  }

  const finalCost = ratePerHour * (runtimeMs / 3_600_000);
  updateReceipt(rcptId, {
    status:        finalStatus,
    exitCode,
    runtimeSeconds: Math.round(runtimeMs / 1000),
    finalCost,
    failureType,
    teardownStatus: confirmedTeardownOk ? 'terminated' : 'failed',
  });

  console.log();

  if (finalStatus === 'failed' || (exitCode !== null && exitCode !== 0)) {
    if (failureType === 'infrastructure') {
      console.error(formatCliError('JOB_INFRASTRUCTURE_FAILURE', { receiptId: rcptId }, chalk));
    } else {
      console.error(formatCliError('JOB_FAILED', { exitCode, deploymentId: dep.deployment_id }, chalk));
    }
    _printFailureClass(chalk, { failure_class: failureClass, next_action: nextAction });
    console.log(chalk.dim(_stage(STAGE_TOTAL, STAGE_TOTAL, 'Failed')));
    console.log(chalk.dim(`  Runtime: ${fmtRuntime(runtimeMs)}  •  Estimated cost: ~$${finalCost.toFixed(2)}`));
    // The backend's own /complete webhook already attempted teardown (on any
    // exit code) by the time we observe this — no extra teardown call from
    // here is needed. But whether it was *confirmed* is a real result from
    // that attempt, not something to assume — see attachToJob's teardownOk.
    _printFinalInfo(chalk, { exitCode, teardownOk: confirmedTeardownOk, jobId: dep.deployment_id, rcptId });
    if (flags.resumeCmd) console.log(`  ${chalk.bold('Resume:')}    ${flags.resumeCmd}`);
    process.exitCode = exitCode ?? 1;
    return;
  }

  if ((finalStatus === 'completed' || finalStatus === 'succeeded') && (exitCode === 0 || exitCode === null)) {
    // A 200 response only means the backend requested deletion, not that it
    // confirmed the underlying resource is gone — /v1/deployments/{id} never
    // raises just because teardown failed, it returns 200 with
    // teardown_ok: "failed" in the body. Checking only for a thrown
    // exception here would report "Teardown: succeeded" while the resource
    // may still exist and still be billing.
    let teardownOk = false;
    try {
      const result = await terminateDeployment(config, dep.deployment_id);
      teardownOk = result?.teardown_ok === 'ok';
    } catch { teardownOk = false; /* already stopped, or best-effort */ }
    console.log(chalk.green(_stage(STAGE_TOTAL, STAGE_TOTAL, 'Complete')));
    console.log(chalk.dim(`  Runtime: ${fmtRuntime(runtimeMs)}  •  Estimated cost: ~$${finalCost.toFixed(2)}`));
    _printFinalInfo(chalk, { exitCode, teardownOk, jobId: dep.deployment_id, rcptId });

    if (flags.save && config.apiKey) {
      try {
        const saved = await callApi('/workloads', {
          method: 'POST',
          apiKey: config.apiKey,
          baseUrl: config.baseUrl,
          body: {
            name: flags.save,
            job_type: 'custom.run',
            config: {
              ...(command ? { command } : {}),
              ...(image ? { image } : {}),
              ...(flags.cmd ? { cmd: flags.cmd } : {}),
              ...(cmdArgv ? { command_argv: cmdArgv } : {}),
              // For local-path workloads, code_uri is a snapshot — user can re-upload on next run.
              // GitHub URL is stable and stored directly.
              ...(isGitHubUrl ? { github_url: firstArg } : {}),
              gpu: gpu || 'auto',
              ...(flags.minVram ? { min_vram: flags.minVram } : {}),
              ...(flags.cpu ? { cpu: flags.cpu } : {}),
              ...(flags.memory ? { memory_gb: flags.memory } : {}),
              gpu_count: flags.count || 1,
              ...(flags.maxPrice ? { max_price_per_hour: flags.maxPrice } : {}),
              ...(Object.keys(envObj).length > 0 ? { env: envObj } : {}),
            },
            default_max_cost: maxCost || 10.0,
            default_max_runtime_minutes: effectiveMaxRuntime,
          },
        });
        console.log(chalk.cyan(`  Saved as workload: ${saved.name} (${saved.workload_id})`));
      } catch (err) {
        console.log(chalk.yellow(`  Could not save workload: ${err.message}`));
      }
    }
    console.log();
  }
}
