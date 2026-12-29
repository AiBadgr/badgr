/**
 * badgr comfyui run workflow.json [--gpu RTX_4090] [--max-cost N] [--check-nodes node1,node2]
 * badgr comfyui run workflow.json --target <node> --max-cost N
 * badgr comfyui run workflow.json --models manifest.json --max-cost N
 * badgr comfyui run video-workflow.json --min-vram 48 --max-cost N
 * badgr comfyui run i2i-workflow.json --input-file source.png --max-cost N
 *
 * Launches ComfyUI, health-checks /system_stats, and returns the URL. The
 * workflow file is base64-encoded into COMFYUI_WORKFLOW_B64; Badgr's own
 * backend decodes it and submits it to ComfyUI's real /prompt API once the
 * endpoint is healthy (deployment_service.py's ComfyUI _verify branch,
 * backend/comfyui_runtime_adapter.py's queue_workflow()) — the stock
 * yanwk/comfyui-boot image itself does not read this env var, so nothing
 * about workflow submission depends on that image's own behavior.
 *
 * --models manifest.json provisions models a workflow references but the
 * image doesn't ship with: a JSON object mapping each model's path under
 * ComfyUI's models/ directory to a direct https:// download URL, e.g.
 * {"checkpoints/foo.safetensors": "https://huggingface.co/.../foo.safetensors"}.
 * The manifest is sent to the backend as `comfy_models`; the backend runs the
 * same cache-aware bootstrap the blessed routes use (hit -> reuse from the
 * persistent volume, miss -> atomic partial download then rename).
 *
 * --input-file <path> (repeatable; --input-image is an alias) uploads a file into
 * ComfyUI's input/ directory under its file name before the workflow runs, so
 * the workflow's LoadImage-style node must reference that exact name.
 *
 * A hosted ComfyUI always requires the key this command prints. In a browser, open <url>/?token=<key> once.
 * (--endpoint-key additionally stops the deployment if the server did not apply the key.)
 *
 * --min-vram <GB> declares the GPU memory the workflow needs (e.g. a video
 * model). It only raises the floor; an explicit --gpu pin is never swapped.
 *
 * --target <node> runs on your own connected node (see `badgr node connect`)
 * instead of Badgr-rented cloud capacity — same resolution as `badgr run`/
 * `badgr serve` (node.js's resolveTargetNodeId): a bare `node_…` id is used
 * as-is, otherwise it's resolved by name via `badgr node list`.
 */
import { printDuplicateServe } from '../duplicateServe.js';
import { startupTimeoutError } from '../startupTimeout.js';
import { randomBytes } from 'crypto';
import { readFileSync, existsSync } from 'fs';
import path from 'path';
import { ensureBadgrReady } from '../onboarding.js';
import { requireApiKey } from '../config.js';
import { callApi, listDeployments, isClientTimeout, recoverTimedOutLaunch } from '../api.js';
import { addDeployment, addReceipt, updateReceipt, generateReceiptId } from '../store.js';
import { normalizeTier, callWithFallback } from '../fallback.js';
import { formatCliError } from '../errors.js';
import { BLESSED_COMFY_WORKFLOWS } from '../catalog.js';
import { parseEnvFlag } from '../envFlag.js';
import { pollJobUntilTerminal, renderJobClosingBlock, stage as _stage, stageDone as _stageDone, writeBlock as _writeBlock, clearBlock as _clearBlock, renderLiveBlock as _renderLiveBlock, printFailureClass as _printFailureClass, printCapacityPreview, formatTierLabel } from '../progress.js';
import { resolveTargetNodeId } from './node.js';
import { stopUnkeyedDeployment } from '../unkeyed.js';

const TERMINAL_FAILURE_STATUSES = new Set(['failed', 'stopped', 'teardown_unconfirmed']);

/**
 * A deployment adopted after a client-side timeout comes from the listing, which has no endpoint URL until the
 * route is mapped. Poll its detail (bounded) so the readiness wait has something to use; return whatever is
 * known at the deadline. Never throws: a poll error just retries until the deadline.
 */
async function waitForAdoptedEndpointUrl(config, adopted, { maxMs = 10 * 60 * 1000, intervalMs = 5000 } = {}) {
  let dep = adopted;
  const deadline = Date.now() + maxMs;
  while (!dep.endpoint_url && !dep.openai_base_url && !TERMINAL_FAILURE_STATUSES.has(dep.status) && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, intervalMs));
    try {
      dep = await callApi(`/deployments/${adopted.deployment_id}`, { apiKey: config.apiKey, baseUrl: config.baseUrl, timeoutMs: 10_000 });
    } catch { /* keep polling until the deadline */ }
  }
  return dep;
}

// Digest-pinned (same digest as backend/comfyui_workflows.COMFYUI_IMAGE and the
// blessed ComfyUI routes) so a run never silently picks up a moved floating tag.
const COMFYUI_IMAGE   = process.env.COMFYUI_IMAGE || 'yanwk/comfyui-boot:cu126-megapak@sha256:17408d9c8db3b52d3c4ba224ebea86df6abb1d5c24a3a4e6843ef6ec57e396f8';
const HEALTH_PATH     = '/system_stats';
const WAIT_TIMEOUT_MS = 10 * 60 * 1000; // 10 min — model downloads on first boot
const MAX_WORKFLOW_B  = 1 * 1024 * 1024; // 1 MB workflow limit
const MAX_MODELS_MANIFEST_ENTRIES = 20;
const MAX_INPUT_FILES = 8;
const MAX_INPUT_FILE_BYTES = 10 * 1024 * 1024;
const MAX_INPUT_TOTAL_BYTES = 24 * 1024 * 1024;

/** Validate a --models manifest before it's ever turned into a shell
 * command. Returns a list of human-readable error strings (empty = valid)
 * rather than throwing, so the caller can print every problem at once
 * (same convention as this command's other upfront validation). */
export function validateModelManifest(manifest) {
  const errors = [];
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return ['--models file must contain a JSON object mapping model path -> download URL'];
  }
  const entries = Object.entries(manifest);
  if (entries.length === 0) {
    return ['--models file has no entries'];
  }
  if (entries.length > MAX_MODELS_MANIFEST_ENTRIES) {
    errors.push(`--models file has ${entries.length} entries — max ${MAX_MODELS_MANIFEST_ENTRIES}`);
  }
  for (const [relPath, url] of entries) {
    if (typeof relPath !== 'string' || !relPath.trim()) {
      errors.push(`invalid model path key: ${JSON.stringify(relPath)}`);
      continue;
    }
    if (path.posix.isAbsolute(relPath) || relPath.split('/').includes('..')) {
      errors.push(`model path must be relative with no '..' segments: ${relPath}`);
    }
    if (typeof url !== 'string' || !/^https:\/\//i.test(url)) {
      errors.push(`model URL for ${relPath} must be an https:// URL, got: ${JSON.stringify(url)}`);
    }
  }
  return errors;
}

/** Sum each manifest URL's real download size (HEAD Content-Length) and
 * return a GB disk floor with the same 15% runtime headroom
 * resolve_required_disk_gb() (backend/reliability_engine.py) applies to its
 * own image/model-size estimate -- the image-size-based disk estimate has
 * no way to see files a launch command downloads at runtime, so this is
 * reported as `min_disk_gb` (ServeBody.min_disk_gb) to raise that floor
 * rather than let a large --models manifest silently run the pod out of
 * disk mid-download. A URL whose HEAD request fails or omits
 * Content-Length is skipped (contributes 0 to the estimate) rather than
 * blocking the whole command -- a best-effort floor, never a hard
 * precondition, since a wrong/small estimate only ever means the existing
 * image-based floor is used as before, not a new failure mode. */
export async function estimateModelManifestDiskGb(manifest) {
  const sizes = await Promise.all(
    Object.values(manifest).map(async (url) => {
      try {
        const res = await fetch(url, { method: 'HEAD' });
        const len = res.headers?.get?.('content-length');
        return len ? Number(len) : 0;
      } catch {
        return 0;
      }
    }),
  );
  const totalBytes = sizes.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
  if (totalBytes <= 0) return 0;
  return Math.ceil((totalBytes / 1024 ** 3) * 1.15);
}

// Purely a client-side convenience for the early conflict check below --
// the actual translation of `comfyui_args` into this variable happens
// server-side, in the one place allowed to know about it
// (backend/comfyui_runtime_adapter.py's resolve_launch_env). Naming it
// here does not make it part of the CLI/API contract; --comfyui-args is
// the only supported interface, this is just what --env would collide with.
const RUNTIME_LAUNCH_ARGS_ENV_VAR = 'CLI_ARGS';

/**
 * Shell-compatible tokenization of a --comfyui-args value into a structured
 * argument list -- e.g. '--preview-method "latent2rgb" --port 8188' becomes
 * ['--preview-method', 'latent2rgb', '--port', '8188']. Handles single and
 * double quoted spans (quotes stripped, embedded whitespace preserved as
 * part of that one token); does not interpret backslash escapes or nested
 * quotes -- deliberately narrow, matching the flag values ComfyUI actually
 * takes rather than a general-purpose shell grammar. Never treated as, or
 * passed through as, a shell command string -- this is the one place that
 * string is ever parsed, and the result is a plain array from here on.
 */
export function tokenizeComfyuiArgs(str) {
  const tokens = [];
  const s = str || '';
  let i = 0;
  const n = s.length;
  while (i < n) {
    while (i < n && /\s/.test(s[i])) i++;
    if (i >= n) break;
    let token = '';
    while (i < n && !/\s/.test(s[i])) {
      const ch = s[i];
      if (ch === '"' || ch === "'") {
        const quote = ch;
        i++;
        while (i < n && s[i] !== quote) { token += s[i]; i++; }
        i++; // skip closing quote (or end of string, if unterminated)
      } else {
        token += ch;
        i++;
      }
    }
    tokens.push(token);
  }
  return tokens;
}

export function parseComfyuiArgs(args) {
  const flags = {};
  const positional = [];
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === 'run') { i++; continue; } // optional subcommand
    if (a === '--target')      { flags.target = args[++i]; i++; continue; }
    if (a === '--gpu')         { flags.gpu = args[++i]; i++; continue; }
    if (a === '--gpu-strict')  { flags.gpuStrict = true; i++; continue; }   // exactly the named GPU; without it --gpu is a preference
    if (a === '--max-cost')    { flags.maxCost = parseFloat(args[++i]); i++; continue; }
    if (a === '--max-price')   { flags.maxPrice = parseFloat(args[++i]); i++; continue; }
    if (a === '--tier')        { flags.tier = args[++i]; i++; continue; }
    if (a === '--funding')     { flags.funding = args[++i]; i++; continue; }
    if (a === '--comfyui-args') { flags.comfyuiArgs = tokenizeComfyuiArgs(args[++i]); i++; continue; }
    if (a === '--region')      { flags.region = args[++i]; i++; continue; }
    if (a === '--no-wait')     { flags.noWait = true; i++; continue; }
    if (a === '--check-nodes') { flags.checkNodes = args[++i]; i++; continue; }
    if (a === '--models') { flags.models = args[++i]; i++; continue; }
    if (a === '--endpoint-key') { flags.endpointKey = true; i++; continue; }
    if (a === '--min-vram')    { flags.minVram = parseInt(args[++i], 10); i++; continue; }
    if (a === '--input-file' || a === '--input-image') {
      if (!flags.inputFiles) flags.inputFiles = [];
      flags.inputFiles.push(args[++i]); i++; continue;
    }
    if (a === '--startup-timeout') { flags.startupTimeout = parseInt(args[++i], 10); i++; continue; }
    if (a === '--persistent')  { flags.persistent = true; i++; continue; }
    if (a === '--yes' || a === '-y') { flags.yes = true; i++; continue; }
    if (a === '--dry-run')     { flags.dryRun = true; i++; continue; }
    if (a === '--env') {
      const kv = args[++i]; i++;
      if (!flags.env) flags.env = [];
      flags.env.push(kv);
      continue;
    }
    positional.push(args[i++]);
  }
  return { workflow: positional[0] || null, flags };
}

// Live block while ComfyUI comes up — same generic "Checking health" stage
// line and status block as every other launch path (see serve.js's
// waitForEndpoint), so ComfyUI doesn't read as a different UX than vLLM.
async function waitForComfyUI(endpointUrl, depId, config, chalk, costCtx = {}) {
  const { costPerHour = 0, stageLine = '', headers = {} } = costCtx;
  const startMs  = Date.now();
  const deadline = startMs + WAIT_TIMEOUT_MS;
  let blockLines = 0;

  while (Date.now() < deadline) {
    try {
      const dep = await callApi(`/deployments/${depId}`, {
        apiKey: config.apiKey, baseUrl: config.baseUrl, timeoutMs: 10_000,
      });
      if (['failed', 'terminated', 'error', 'stopped'].includes(dep.status)) {
        if (blockLines > 0) { _clearBlock(blockLines); blockLines = 0; }
        return {
          ready: false, timedOut: false, depFailed: true,
          failReason: dep.error || dep.status,
          failureClass: dep.failure_class ?? null,
          nextAction: dep.next_action ?? null,
        };
      }
    } catch {}

    try {
      const res = await fetch(`${endpointUrl}${HEALTH_PATH}`, { headers, signal: AbortSignal.timeout(8000) });
      if (res.ok) {
        if (blockLines > 0) { _clearBlock(blockLines); blockLines = 0; }
        return { ready: true, timedOut: false, depFailed: false };
      }
    } catch {}

    const elapsedSec = Math.round((Date.now() - startMs) / 1000);
    const spend = costPerHour * (elapsedSec / 3600);
    blockLines = _writeBlock(blockLines, _renderLiveBlock(chalk, {
      stageLine, elapsedSec, statusWord: 'starting', spend, id: depId,
    }));
    await new Promise(r => setTimeout(r, 8000));
  }

  return { ready: false, timedOut: true, depFailed: false };
}

async function validateComfyNodes(endpointUrl, nodeList, chalk, headers = {}) {
  const nodes = nodeList.split(',').map(n => n.trim()).filter(Boolean);
  if (!nodes.length) return;
  const objectInfoUrl = endpointUrl.replace(/\/v1\/?$/, '') + '/object_info';
  console.log(chalk.dim(`\n  Checking custom nodes via ${objectInfoUrl}…`));
  try {
    const res = await fetch(objectInfoUrl, { headers, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) { console.log(chalk.yellow(`  ⚠ Could not verify nodes (HTTP ${res.status})`)); return; }
    const available = await res.json();
    const found   = nodes.filter(n => Object.prototype.hasOwnProperty.call(available, n));
    const missing = nodes.filter(n => !Object.prototype.hasOwnProperty.call(available, n));
    if (found.length)   console.log(chalk.green(`  ✓ Nodes confirmed: ${found.join(', ')}`));
    if (missing.length) {
      console.log(chalk.yellow(`  ⚠ Nodes not found: ${missing.join(', ')}`));
      console.log(chalk.dim('    These may not be installed in this image.'));
    }
  } catch (err) {
    console.log(chalk.yellow(`  ⚠ Node check failed: ${err.message}`));
  }
}

// ---------------------------------------------------------------------------
// badgr comfyui batch — productized batch via POST /v1/jobs comfy.batch
// ---------------------------------------------------------------------------

export function parseComfyBatchArgs(args) {
  const flags = {};
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === '--workflow')    { flags.workflow = args[++i]; i++; continue; }
    if (a === '--prompts')     { flags.prompts = args[++i]; i++; continue; }
    if (a === '--input-image') { flags.inputImage = args[++i]; i++; continue; }
    if (a === '--prompt')      { if (!flags.inlinePrompts) flags.inlinePrompts = []; flags.inlinePrompts.push(args[++i]); i++; continue; }
    if (a === '--max-cost')    { flags.maxCost = parseFloat(args[++i]); i++; continue; }
    if (a === '--max-runtime') { flags.maxRuntime = parseFloat(args[++i]); i++; continue; }
    if (a === '--tier')        { flags.tier = args[++i]; i++; continue; }
    if (a === '--gpu-type')    { flags.gpuType = args[++i]; i++; continue; }
    if (a === '--dry-run')     { flags.dryRun = true; i++; continue; }
    i++;
  }
  return flags;
}

export async function comfyBatchCommand(config, args, chalk) {
  const { readFileSync, existsSync } = await import('fs');
  const { callApi } = await import('../api.js');
  const { addReceipt, generateReceiptId } = await import('../store.js');
  const flags = parseComfyBatchArgs(args);

  if (!flags.workflow) {
    console.error(chalk.red('\n  Usage: badgr comfyui batch --workflow sdxl-basic --prompts prompts.txt --max-cost 10\n'));
    console.error(chalk.dim('  Runs a batch of prompts through a blessed ComfyUI workflow and returns image URLs.\n'));
    console.error(chalk.dim('  An image-editing workflow (e.g. qwen-image-edit) also needs --input-image <path>.\n'));
    console.error(chalk.dim(`  Blessed workflows: ${Object.keys(BLESSED_COMFY_WORKFLOWS).join(', ')}\n`));
    process.exitCode = 1;
    return;
  }

  if (!flags.maxCost && !flags.dryRun) {
    console.error(chalk.red('\n  ✗ --max-cost is required.\n'));
    process.exitCode = 1;
    return;
  }

  const workflowRequiresImage = BLESSED_COMFY_WORKFLOWS[flags.workflow]?.requires_image;
  if (workflowRequiresImage && !flags.inputImage && !flags.dryRun) {
    console.error(chalk.red(`\n  ✗ Workflow ${flags.workflow} requires --input-image <path>.\n`));
    process.exitCode = 1;
    return;
  }
  if (flags.inputImage && !existsSync(flags.inputImage)) {
    console.error(chalk.red(`\n  ✗ --input-image file not found: ${flags.inputImage}\n`));
    process.exitCode = 1;
    return;
  }

  // Collect prompts from file or --prompt flags
  let prompts = flags.inlinePrompts || [];
  if (flags.prompts) {
    if (!existsSync(flags.prompts)) {
      console.error(chalk.red(`\n  ✗ Prompts file not found: ${flags.prompts}\n`));
      process.exitCode = 1;
      return;
    }
    const lines = readFileSync(flags.prompts, 'utf8')
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean);
    prompts = prompts.concat(lines);
  }

  if (flags.dryRun) {
    const workflowSpec = BLESSED_COMFY_WORKFLOWS[flags.workflow];
    const resolvedGpu = flags.gpuType || workflowSpec?.gpu_type;
    console.log(chalk.bold('\n⚡ Dry run — no GPU will be provisioned\n'));
    console.log(`  ${chalk.bold('Workflow:')}     ${flags.workflow}${workflowSpec ? '' : chalk.yellow(' (unknown — server will reject this)')}`);
    if (workflowSpec) {
      console.log(`  ${chalk.bold('GPU:')}          ${resolvedGpu}`);
      console.log(`  ${chalk.dim(workflowSpec.description)}`);
      if (workflowSpec.requires_image) {
        console.log(`  ${chalk.bold('Input image:')}  ${flags.inputImage || chalk.yellow('none given — server will reject this')}`);
      }
    }
    console.log(`  ${chalk.bold('Prompts:')}      ${prompts.length}${prompts.length > 20 ? chalk.yellow(' (exceeds the 20-prompt limit — server will reject this)') : ''}`);
    console.log(`  ${chalk.bold('Tier:')}         ${formatTierLabel(normalizeTier(flags.tier))}`);
    if (flags.maxCost)    console.log(`  ${chalk.bold('Max cost:')}     $${flags.maxCost}`);
    console.log(`  ${chalk.bold('Max runtime:')}  ${flags.maxRuntime ?? 60}min`);
    console.log();
    if (resolvedGpu) await printCapacityPreview(chalk, config, { gpu: resolvedGpu });
    console.log(chalk.dim('  Remove --dry-run to submit.\n'));
    return;
  }

  config = await ensureBadgrReady(config, chalk);

  if (prompts.length === 0) {
    console.error(chalk.red('\n  ✗ No prompts provided. Use --prompts file.txt or --prompt "text"\n'));
    process.exitCode = 1;
    return;
  }

  if (prompts.length > 20) {
    console.error(chalk.red(`\n  ✗ Max 20 prompts per batch (got ${prompts.length})\n`));
    process.exitCode = 1;
    return;
  }

  const input = { workflow_id: flags.workflow, prompts };
  if (flags.gpuType) input.gpu_type = flags.gpuType;
  if (flags.inputImage) {
    const MAX_INPUT_IMAGE_BYTES = 10 * 1024 * 1024;
    const imageBytes = readFileSync(flags.inputImage);
    if (imageBytes.length > MAX_INPUT_IMAGE_BYTES) {
      console.error(chalk.red(`\n  ✗ --input-image is ${(imageBytes.length / 1024 / 1024).toFixed(1)}MB — max 10MB.\n`));
      process.exitCode = 1;
      return;
    }
    input.input_image_b64 = imageBytes.toString('base64');
  }

  const rcptId = generateReceiptId();
  const maxRuntime = flags.maxRuntime ?? 60;

  console.log(chalk.bold('\n⚡ Starting ComfyUI batch\n'));
  console.log(`  ${chalk.bold('Workflow:')}   ${flags.workflow}`);
  console.log(`  ${chalk.bold('Prompts:')}    ${prompts.length}`);
  console.log(`  ${chalk.bold('Max cost:')}   $${flags.maxCost}`);
  console.log(`  ${chalk.bold('Max runtime:')} ${maxRuntime} min\n`);

  let job;
  try {
    job = await callApi('/jobs', {
      method: 'POST',
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      body: {
        type: 'comfy.batch',
        input,
        policy: { max_cost: flags.maxCost, max_runtime_minutes: maxRuntime, tier: flags.tier },
      },
    });
  } catch (err) {
    console.error(chalk.red(`\n  ✗ Failed to submit job: ${err.message}\n`));
    process.exitCode = 1;
    return;
  }

  addReceipt({ id: rcptId, type: 'comfy.batch', job_id: job.job_id, started_at: Date.now() });
  console.log(`  ${chalk.bold('Job ID:')}  ${job.job_id}`);
  console.log(`  ${chalk.bold('Receipt:')} ${chalk.dim(rcptId)}`);
  console.log(chalk.dim('\n  Polling for completion…\n'));

  const maxMs = maxRuntime * 60 * 1000;
  const { outcome, detail } = await pollJobUntilTerminal(callApi, config, job.job_id, { chalk, maxMs });

  if (outcome === 'polling_failed') {
    console.error(chalk.red(`\n\n  ✗ Lost contact with Badgr — could not confirm job status.\n`));
    console.error(chalk.dim(`    badgr status\n    badgr logs ${job.job_id}\n`));
    process.exitCode = 1;
    return;
  }
  if (outcome === 'timed_out') {
    console.error(chalk.yellow('\n\n  Batch still running — detached. Check status:\n'));
    console.error(chalk.dim(`    badgr status\n`));
    return;
  }

  if (outcome === 'completed') {
    const out = detail.output || {};
    if (out.image_urls && out.image_urls.length > 0) {
      console.log(`\n  ${chalk.bold(`Images (${out.image_urls.length}):`)}`);
      out.image_urls.forEach((url, i) => console.log(`    ${i + 1}. ${url}`));
    }
  }
  console.log(renderJobClosingBlock(chalk, detail, rcptId));
  if (outcome === 'failed') process.exitCode = 1;
}

export async function comfyuiCommand(config, args, chalk) {
  // Route subcommands
  const sub = args[0];
  if (sub === 'batch') return comfyBatchCommand(config, args.slice(1), chalk);

  const { workflow, flags } = parseComfyuiArgs(args);

  const startupTimeoutProblem = startupTimeoutError(flags.startupTimeout);
  if (startupTimeoutProblem) {
    console.error(chalk.red(`\n  ✗ ${startupTimeoutProblem}\n`));
    process.exitCode = 1;
    return;
  }

  if (!workflow) {
    console.error(chalk.red('\n  Usage: badgr comfyui run workflow.json\n'));
    console.error(chalk.dim('  Batch mode: badgr comfyui batch --workflow sdxl-basic --prompts prompts.txt --max-cost 10\n'));
    console.error(chalk.dim('  Launches ComfyUI, queues your workflow, and returns the URL.\n'));
    process.exitCode = 1;
    return;
  }

  // A dry run previews the plan only and never provisions or spends anything,
  // so it doesn't need the interactive browser login — just a stored key.
  if (flags.dryRun) {
    requireApiKey(config);
  } else {
    config = await ensureBadgrReady(config, chalk);
  }

  if (!flags.maxCost && !flags.persistent && !flags.dryRun) {
    console.error(chalk.red('\n  ✗ ComfyUI endpoints bill continuously. Specify a spending limit:\n'));
    console.error(chalk.dim('    --max-cost 5           auto-stop when $5 is reached'));
    console.error(chalk.dim('    --persistent           run until you stop it manually\n'));
    console.error(chalk.dim('  Example:'));
    console.error(chalk.dim(`    badgr comfyui run ${workflow} --max-cost 10\n`));
    process.exitCode = 1;
    return;
  }

  if (!existsSync(workflow)) {
    console.error(chalk.red(`\n  ✗ Workflow file not found: ${workflow}\n`));
    process.exitCode = 1;
    return;
  }

  let workflowRaw;
  let workflowJson;
  try {
    workflowRaw  = readFileSync(workflow, 'utf8');
    workflowJson = JSON.parse(workflowRaw);
  } catch (err) {
    console.error(chalk.red(`\n  ✗ Could not read ${workflow}: ${err.message}\n`));
    process.exitCode = 1;
    return;
  }

  if (Buffer.byteLength(workflowRaw) > MAX_WORKFLOW_B) {
    console.error(chalk.red(`\n  ✗ Workflow file exceeds 1 MB (${(Buffer.byteLength(workflowRaw) / 1024).toFixed(0)} KB).\n`));
    console.error(chalk.dim('  Split your workflow into smaller segments.\n'));
    process.exitCode = 1;
    return;
  }

  if (flags.funding !== undefined && !['paid', 'subsidized'].includes(flags.funding.toLowerCase())) {
    console.error(chalk.red('  ✗ --funding must be "paid" or "subsidized"'));
    process.exitCode = 1;
    return;
  }

  // --models: models a workflow references that the image doesn't ship
  // with. Read + validated fully upfront (before anything is provisioned),
  // same convention as the workflow file above. Sent to the backend as
  // `comfy_models` (see this file's module docstring).
  let modelsManifest = null;
  let modelsCount = 0;
  let modelsDiskGb = 0;
  if (flags.models) {
    if (!existsSync(flags.models)) {
      console.error(chalk.red(`\n  ✗ Models manifest not found: ${flags.models}\n`));
      process.exitCode = 1;
      return;
    }
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(flags.models, 'utf8'));
    } catch (err) {
      console.error(chalk.red(`\n  ✗ Could not parse ${flags.models}: ${err.message}\n`));
      process.exitCode = 1;
      return;
    }
    const manifestErrors = validateModelManifest(manifest);
    if (manifestErrors.length) {
      console.error(chalk.red(`\n  ✗ Invalid --models manifest (${flags.models}):\n`));
      for (const e of manifestErrors) console.error(chalk.dim(`    - ${e}`));
      console.error();
      process.exitCode = 1;
      return;
    }
    modelsManifest = manifest;
    modelsCount = Object.keys(manifest).length;
    modelsDiskGb = await estimateModelManifestDiskGb(manifest);
  }

  // --input-file / --input-image: files the workflow reads (image-to-image,
  // image-to-video). Uploaded into ComfyUI's input/ directory under their
  // file names, so the workflow must reference those exact names. Read and
  // size-checked upfront; the backend validates content before provisioning.
  let inputFiles = null;
  if (flags.inputFiles?.length) {
    inputFiles = {};
    let totalBytes = 0;
    for (const file of flags.inputFiles) {
      if (!file || !existsSync(file)) {
        console.error(chalk.red(`\n  ✗ Input file not found: ${file}\n`));
        process.exitCode = 1;
        return;
      }
      const name = path.basename(file);
      if (name in inputFiles) {
        console.error(chalk.red(`\n  ✗ Two input files are both named ${name}. File names must be unique.\n`));
        process.exitCode = 1;
        return;
      }
      const bytes = readFileSync(file);
      if (bytes.length > MAX_INPUT_FILE_BYTES) {
        console.error(chalk.red(`\n  ✗ ${name} is ${(bytes.length / 1024 / 1024).toFixed(1)}MB — max ${MAX_INPUT_FILE_BYTES / 1024 / 1024}MB per input file.\n`));
        process.exitCode = 1;
        return;
      }
      totalBytes += bytes.length;
      inputFiles[name] = bytes.toString('base64');
    }
    if (Object.keys(inputFiles).length > MAX_INPUT_FILES || totalBytes > MAX_INPUT_TOTAL_BYTES) {
      console.error(chalk.red(`\n  ✗ At most ${MAX_INPUT_FILES} input files and ${MAX_INPUT_TOTAL_BYTES / 1024 / 1024}MB in total.\n`));
      process.exitCode = 1;
      return;
    }
  }

  // Badgr's supported interface for extra ComfyUI launch flags is
  // --comfyui-args; --env <RUNTIME_LAUNCH_ARGS_ENV_VAR>=... is an advanced
  // escape hatch for the current image only. Sending both is ambiguous
  // (which one wins?) so it's rejected before anything is provisioned,
  // never silently merged or silently preferring one — same rule the
  // backend enforces independently (defense in depth against a caller
  // hitting the API directly).
  if (flags.comfyuiArgs?.length && flags.env?.some(kv => kv.split('=')[0] === RUNTIME_LAUNCH_ARGS_ENV_VAR)) {
    console.error(chalk.red(`\n  ✗ Conflicting ComfyUI launch arguments: use --comfyui-args or --env ${RUNTIME_LAUNCH_ARGS_ENV_VAR}=..., not both.\n`));
    process.exitCode = 1;
    return;
  }

  const nodeCount   = Object.keys(workflowJson).length;
  const workflowB64 = Buffer.from(workflowRaw).toString('base64');

  const gpu           = flags.gpu ? flags.gpu.toUpperCase().replace('-', '_') : 'AUTO';
  const effectiveTier = normalizeTier(flags.tier);
  const envObj        = { ...parseEnvFlag(flags.env), COMFYUI_WORKFLOW_B64: workflowB64 };

  const STAGE_TOTAL = 4;
  let stageN = 1;

  console.log(chalk.bold(flags.dryRun
    ? '\n⚡ Dry run — no GPU will be provisioned — ComfyUI\n'
    : '\n⚡ Running ComfyUI\n'));
  console.log(`  ${chalk.bold('Workflow:')} ${workflow} (${nodeCount} nodes)`);
  console.log(`  ${chalk.bold('Image:')}    ${COMFYUI_IMAGE}`);
  console.log(`  ${chalk.bold('GPU:')}      ${gpu === 'AUTO' ? chalk.dim('auto (16+ GB VRAM)') : gpu}`);
  if (inputFiles) console.log(`  ${chalk.bold('Inputs:')}   ${Object.keys(inputFiles).join(', ')}`);
  if (modelsManifest) console.log(`  ${chalk.bold('Models:')}   ${modelsCount} to provision from ${flags.models}${modelsDiskGb ? ` (~${modelsDiskGb}GB, disk floor raised)` : ''}`);
  if (flags.startupTimeout) console.log(`  ${chalk.bold('Startup:')}  up to ${flags.startupTimeout}m (widened stall allowance)`);
  if (flags.env?.length) console.log(`  ${chalk.bold('Env:')}      ${flags.env.join(', ')}`);
  if (flags.comfyuiArgs?.length) console.log(`  ${chalk.bold('ComfyUI args:')} ${flags.comfyuiArgs.join(' ')}`);
  if (flags.funding)     console.log(`  ${chalk.bold('Funding:')}  ${flags.funding.toLowerCase()}`);
  if (flags.dryRun) console.log(`  ${chalk.bold('Tier:')}     ${formatTierLabel(effectiveTier)}`);
  if (flags.maxCost) {
    console.log(`  ${chalk.bold('Max cost:')} $${flags.maxCost.toFixed(2)} (auto-stop)`);
  } else if (flags.dryRun) {
    console.log(`  ${chalk.bold('Max cost:')} ${chalk.dim('none')}`);
  } else {
    console.log(chalk.yellow('  ⚠  Persistent — billing until: badgr down <id>'));
  }
  console.log();

  if (flags.dryRun) {
    await printCapacityPreview(chalk, config, { gpu, region: flags.region?.toUpperCase(), maxPrice: flags.maxPrice });
    console.log(chalk.dim('  Remove --dry-run to provision.\n'));
    return;
  }

  // --target <node> — see node.js's resolveTargetNodeId (shared with
  // serve.js/run.js). Omitting --target leaves body.target unset — today's
  // cloud-provider search, unchanged.
  const _targetResolved = await resolveTargetNodeId(config, flags.target, chalk);
  if (!_targetResolved.ok) { process.exitCode = 1; return; }
  const targetNodeId = _targetResolved.nodeId;

  // A hosted ComfyUI only answers calls carrying this key. Generated here so a launch that outlasts this command
  // still has a key to print. Your own node (--target) is not keyed.
  const clientEndpointKey = !targetNodeId ? `bge_${randomBytes(32).toString('base64url')}` : null;
  const keyHeaders = clientEndpointKey ? { Authorization: `Bearer ${clientEndpointKey}` } : {};
  if (flags.endpointKey && targetNodeId) {
    console.error(chalk.red('\n  ✗ --endpoint-key is not available with --target. Nothing was started.\n'));
    process.exitCode = 1;
    return;
  }

  function buildBody(tierOverride) {
    return {
      ...(clientEndpointKey ? { endpoint_api_key: clientEndpointKey } : {}),
      image:              COMFYUI_IMAGE,
      gpu,
      gpu_count:          1,
      ...(flags.region ? { region: flags.region.toUpperCase() } : {}),
      max_price_per_hour: flags.maxPrice,
      tier:               tierOverride || effectiveTier,
      env:                envObj,
      ...(flags.maxCost ? { max_cost_usd: flags.maxCost } : {}),
      // See run.js's identical flag for the full explanation — 'subsidized'
      // is server-enforced admin-only (run_serve_routes._resolve_admin_
      // execution_defaults); omit to get normal paid routing, or the admin
      // default for an admin account with nothing else set.
      ...(flags.funding ? { funding_tier: flags.funding.toLowerCase() } : {}),
      ...(flags.gpuStrict ? { gpu_strict: true } : {}),
      // Structured list, never a shell string and never the runtime-specific
      // variable name (today, CLI_ARGS) -- see ServeBody.comfyui_args and
      // comfyui_runtime_adapter.resolve_launch_env() on the backend, the
      // one place that translation happens.
      ...(flags.comfyuiArgs?.length ? { comfyui_args: flags.comfyuiArgs } : {}),
      ...(targetNodeId ? { target: { type: 'customer_node', node_id: targetNodeId } } : {}),
      // --models: the manifest is sent as structured data; the backend builds
      // the shared cache-aware bootstrap (atomic partial download then rename,
      // reused from a persistent volume when one is attached) -- see
      // ServeBody.comfy_models. No per-run shell script is generated here.
      ...(modelsManifest ? { comfy_models: modelsManifest } : {}),
      // Declared GPU memory requirement (e.g. a video workflow); with
      // --gpu auto, smaller GPUs are never considered, and an explicit
      // --gpu pin that cannot fit is rejected rather than swapped.
      ...(flags.minVram ? { min_vram: flags.minVram } : {}),
      // Server-side duplicate guard (same launch spec already live); --yes launches another anyway.
      ...(flags.yes ? { allow_duplicate: true } : {}),
      ...(inputFiles ? { input_files: inputFiles } : {}),
      ...(modelsDiskGb ? { min_disk_gb: modelsDiskGb } : {}),
      // Widen the startup allowance (both the absolute ceiling and the
      // no-progress stall timeout — see ServeBody.startup_timeout_minutes)
      // for a known-slow cold start. Most useful alongside --models: a
      // model-download step is exactly the kind of legitimately quiet,
      // slow startup phase that this codebase's default 120s stall
      // timeout was never sized for (live-diagnosed: the same class of
      // gap `badgr serve --startup-timeout` fixes for a raw --cmd launch).
      ...(flags.startupTimeout ? { startup_timeout_minutes: flags.startupTimeout } : {}),
    };
  }

  let dep;
  let adopted = false;
  const launchStartedMs = Date.now();
  try {
    dep = await callWithFallback(
      '/serve',
      { apiKey: config.apiKey, baseUrl: config.baseUrl },
      (tierOverride) => buildBody(tierOverride),
      effectiveTier,
      chalk,
      { thing: 'ComfyUI endpoint', cmd: 'badgr comfyui run' },
    );
  } catch (err) {
    if (err.isDuplicate) { printDuplicateServe(err, chalk); process.exitCode = 1; return; }
    if (err.isPaymentRequired) { console.error(chalk.yellow(err.message)); process.exitCode = 1; return; }
    // Client-side timeout != failed launch (see serve.js): adopt what the backend created.
    if (isClientTimeout(err)) {
      const recovered = await recoverTimedOutLaunch(config, launchStartedMs, d => /comfyui/i.test(d.image || ''), { onAmbiguous: (c) => console.log(chalk.yellow(`\n  ⏳ The launch continues server-side, but ${c.length} deployments match it, so Badgr will not guess which is yours: ${c.map(x => x.deployment_id).join(', ')}.\n  Run \`badgr status\` to identify yours, and \`badgr down <id>\` for any you do not want billing.\n`)) });
      if (recovered) {
        console.log(chalk.yellow(`\n  ⏳ Still provisioning after the CLI wait window — launch continues server-side as ${recovered.deployment_id}.\n`));
        dep = await waitForAdoptedEndpointUrl(config, recovered);
        adopted = true;
      }
    }
    if (!dep) {
      console.error(err.message);
      process.exitCode = 1;
      return;
    }
  }

  // A server that does not apply the key leaves this ComfyUI open to anyone with its address.
  const keyApplied = Boolean(clientEndpointKey) && (adopted || Boolean(dep.endpoint_api_key));
  if (clientEndpointKey && !keyApplied) {
    if (flags.endpointKey) {
      await stopUnkeyedDeployment(config, dep.deployment_id, chalk);
      return;
    }
    console.log(chalk.yellow('  This server did not apply an endpoint key: anyone with the address can use this ComfyUI.'));
  }
  if (keyApplied) {
    console.log(`  ${chalk.bold('API key:')}      ${chalk.yellow(clientEndpointKey)}`);
    console.log(chalk.dim('    Shown once. Send it as Authorization: Bearer <key>. In a browser, open <url>/?token=<key> once.'));
  }

  addDeployment({
    ...(keyApplied ? { endpointKey: clientEndpointKey } : {}),
    id:            dep.deployment_id,
    type:          'endpoint',
    gpu:           dep.gpu_type,
    count:         dep.gpu_count,
    status:        dep.status,
    endpointUrl:   dep.endpoint_url || dep.openai_base_url,
    receiptId:     dep.receipt_id,
    createdAt:     new Date().toISOString(),
    costPerHour:   dep.cost_per_hour || 0,
    providerRoute: dep.provider ?? null,
    tier:          dep.tier ?? null,
  });

  const rcptId = dep.receipt_id || generateReceiptId();
  addReceipt({
    receiptId:     rcptId,
    action:        'badgr comfyui run',
    deploymentId:  dep.deployment_id,
    gpu:           dep.gpu_type,
    providerRoute: dep.provider ?? null,
    tier:          dep.tier ?? null,
    status:        dep.status,
    createdAt:     new Date().toISOString(),
  });

  console.log(chalk.dim(_stageDone(stageN, STAGE_TOTAL, 'Finding a working route...')));
  stageN++;
  console.log(chalk.dim(_stageDone(stageN, STAGE_TOTAL, 'Starting runtime...')));
  stageN++;

  const endpointUrl = dep.endpoint_url || dep.openai_base_url;
  if (!endpointUrl && (!TERMINAL_FAILURE_STATUSES.has(dep.status))) {
    // Accepted and still starting (how a launch adopted after a client timeout looks): not a failure, so exit 0
    // and say how to follow it. A deployment that already failed falls through to the error below.
    updateReceipt(rcptId, { status: dep.status ?? 'provisioning' });
    console.log(chalk.green(`\n  Launch accepted. Deployment: ${dep.deployment_id}\n`));
    console.log(`  ${chalk.bold('Status:')}       ${chalk.cyan(`badgr status ${dep.deployment_id}`)}`);
    console.log(`  ${chalk.bold('Watch logs:')}   ${chalk.cyan(`badgr logs ${dep.deployment_id} --follow`)}`);
    console.log(`  ${chalk.bold('Stop billing:')} ${chalk.cyan(`badgr down ${dep.deployment_id}`)}`);
    console.log(chalk.dim('\n  The endpoint is still starting and billing continues until you stop it.\n'));
    return;
  }
  if (!endpointUrl) {
    console.error(chalk.red(`\n  ✗ Deployment ${dep.deployment_id} ${dep.status}. Run: badgr status ${dep.deployment_id}\n`));
    updateReceipt(rcptId, { status: 'no_endpoint_url' });
    process.exitCode = 1;
    return;
  }

  const healthStageN = stageN;
  const readyStageN  = stageN + 1;

  let endpointReady = false;
  if (flags.noWait) {
    console.log(chalk.dim(_stage(healthStageN, STAGE_TOTAL, 'Checking health...')) + chalk.yellow('  (skipped — --no-wait)'));
  } else {
    const stageLine = _stage(healthStageN, STAGE_TOTAL, 'Checking health...');
    const result = await waitForComfyUI(endpointUrl, dep.deployment_id, config, chalk, {
      costPerHour: dep.cost_per_hour || 0, stageLine, headers: keyHeaders,
    });

    if (result.depFailed) {
      console.error(formatCliError('HEALTH_CHECK_DEPLOY_FAILED', {
        deploymentId: dep.deployment_id,
        failReason:   result.failReason,
      }, chalk));
      _printFailureClass(chalk, { failure_class: result.failureClass, next_action: result.nextAction });
      updateReceipt(rcptId, { status: 'failed', failReason: result.failReason });
      process.exitCode = 1;
      return;
    }

    endpointReady = result.ready;
    if (endpointReady) {
      console.log(chalk.dim(_stage(healthStageN, STAGE_TOTAL, 'Checking health...')));
      console.log(chalk.green(_stage(readyStageN, STAGE_TOTAL, 'Ready')));
    } else {
      updateReceipt(rcptId, { status: 'health_check_timeout' });
    }
  }

  if (flags.checkNodes && endpointReady) {
    await validateComfyNodes(endpointUrl, flags.checkNodes, chalk, keyHeaders);
  }

  updateReceipt(rcptId, {
    status:    endpointReady ? 'ready' : 'starting',
    endpointUrl,
    updatedAt: new Date().toISOString(),
  });

  if (endpointReady) {
    console.log(chalk.green('\n  ✓ ComfyUI ready\n'));
  } else {
    console.log(chalk.yellow('\n  ⏳ ComfyUI still starting.\n'));
    console.log(`  ${chalk.bold('Continue watching:')}  ${chalk.dim(`badgr logs ${dep.deployment_id}`)}`);
    console.log(`  ${chalk.bold('Stop billing now:')}   ${chalk.dim(`badgr down ${dep.deployment_id}`)}`);
    console.log();
  }

  console.log(`  ${chalk.bold('URL:')}          ${chalk.cyan(endpointUrl)}`);
  if (flags.maxCost)  console.log(`  ${chalk.bold('Max cost:')}     $${flags.maxCost.toFixed(2)}`);
  console.log(`  ${chalk.bold('Receipt:')}      ${chalk.dim(rcptId)}`);
  console.log(`  ${chalk.bold('Logs:')}         ${chalk.dim(`badgr logs ${dep.deployment_id}`)}`);
  console.log(`  ${chalk.bold('Stop billing:')} ${chalk.cyan(`badgr down ${dep.deployment_id}`)}`);
  console.log();
  console.log(chalk.dim('  Billing continues until you run: ') + chalk.cyan(`badgr down ${dep.deployment_id}`));
}
