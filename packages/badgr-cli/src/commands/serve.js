import { randomBytes } from 'node:crypto';
import { startupTimeoutError } from '../startupTimeout.js';
import { looksLikeGgufRepo, resolveGgufFile } from '../ggufPick.js';
import { ensureBadgrReady } from '../onboarding.js';
import { callApi, listDeployments, checkNodePaths, getNodeJob, getDeploymentLogs, isClientTimeout, recoverTimedOutLaunch } from '../api.js';
import { extractServeAttemptsBlock } from '../deploymentLog.js';
import { addDeployment, addReceipt, updateReceipt, generateReceiptId } from '../store.js';
import { normalizeTier, callWithFallback } from '../fallback.js';
import { computeDefaultMaxCost } from '../costDefaults.js';
import { formatCliError } from '../errors.js';
import { requireApiKey, webBaseUrl } from '../config.js';
import { parseEnvFlag } from '../envFlag.js';
import { printDuplicateServe } from '../duplicateServe.js';
import { TEMPLATE_MAP, buildTemplateFlags, parseTemplateOverrides, BLESSED_VLLM_MODELS, isLikelyGatedModel } from '../catalog.js';
import { stage as _stage, stageDone as _stageDone, writeBlock as _writeBlock, clearBlock as _clearBlock, renderLiveBlock as _renderLiveBlock, launchBudgetNote, printFailureClass as _printFailureClass, printCapacityPreview, formatTierLabel } from '../progress.js';
import { resolveTargetNodeId } from './node.js';
import { stopUnkeyedDeployment } from '../unkeyed.js';
import {
  OPENJEV_IMAGE, OPENJEV_LICENCE_NOTICE, isOpenJevDecisionRepo, applyOpenJevProfile, openJevExampleRequest,
} from '../openjevProfile.js';
import { resolveScriptServePlan, looksLikeScriptPath, checkHostPathsRemotely } from '../serveFromScript.js';

const LLAMA_CPP_IMAGE = 'michaelmanleyx/llama-cpp:server-cuda@sha256:58f61a5dd0d04d997cecb1937c5f3e281715c87ffafa1335be7fc3272baceef0';

/**
 * badgr serve meta-llama/Llama-3.1-8B-Instruct
 * badgr serve meta-llama/Llama-3.1-8B-Instruct --gpu L40S
 * badgr serve BAAI/bge-large-en-v1.5 --task embed
 * badgr serve --image ghcr.io/my-org/diffusers-api:latest --gpu L40S --env MODEL_ID=flux
 * badgr serve --runtime llama.cpp --hf-repo org/repo --hf-file model.gguf --max-cost 10
 * badgr serve org/Qwen3-27B-NVFP4 --vllm-arg --quantization=nvfp4 --vllm-arg --max-model-len=32768
 * badgr serve org/Qwen3-27B-NVFP4 -- --quantization nvfp4 --max-model-len 32768
 *
 * BYO raw-command endpoint mode — hand Badgr your exact launch command
 * (env vars, a patched runtime, custom flags) instead of a --model Badgr
 * builds a vLLM invocation from. Requires --target (your own connected
 * node — see badgr node connect --mount for making host-bound files like a
 * venv or model dir visible inside the container), --image, and --port
 * (Badgr can't infer a port from an opaque command); --model is not
 * allowed (the command already says what to load). --health-path defaults
 * to /v1/models (vLLM's own convention) if not given. Badgr also auto-
 * detects a --served-model-name/`vllm serve <model>` in --cmd and sends a
 * real POST /v1/completions to it once the endpoint reports ready, so this
 * proves actual inference, not just that the port opened — override with
 * --verify-model if detection doesn't apply (a non-vLLM server) or picks
 * the wrong name.
 * badgr serve --target gpu-box-1 --image rocm/vllm:latest \
 *   --cmd "source /venv/bin/activate && vllm serve /models/my-model --port 8000" \
 *   --port 8000
 *
 * GPU defaults to "AUTO" — backend infers from model size.
 *
 * --vllm-arg and the `--` passthrough form both feed the same extra_args
 * list sent to POST /v1/serve, which appends them verbatim to vLLM's launch
 * command after --model/--served-model-name (see
 * the backend's own ServeBody.extra_args and
 * cache_layer.build_vllm_launch). Only meaningful for the vLLM path (a
 * HuggingFace --model, with or without --image) — ignored for --runtime
 * llama.cpp and other managed runtimes, which don't build a vLLM command.
 */
export function parseServeArgs(args) {
  const flags = {};
  const positional = [];
  let i = 0;
  while (i < args.length) {
    if (args[i] === '--') {
      // Everything after a bare `--` is passed through verbatim as vLLM
      // launch args — same destination as repeated --vllm-arg, just
      // without needing to prefix each one.
      if (!flags.vllmArgs) flags.vllmArgs = [];
      flags.vllmArgs.push(...args.slice(i + 1));
      break;
    }
    if (args[i] === '--vllm-arg')   {
      if (!flags.vllmArgs) flags.vllmArgs = [];
      flags.vllmArgs.push(args[++i]); i++; continue;
    }
    if (args[i] === '--gpu')        { flags.gpu = args[++i]; i++; continue; }
    if (args[i] === '--gpu-strict') { flags.gpuStrict = true; i++; continue; }   // exactly the named GPU; without it --gpu is a preference
    if (args[i] === '--target' || args[i].startsWith('--target=')) {
      // A target with no name must fail, never fall back to cloud.
      const inline = args[i].startsWith('--target=');
      const name = inline ? args[i].slice(9) : (args[i + 1]?.startsWith('-') ? '' : args[i + 1]);
      flags.target = name || '(no name given)'; i += !inline && name ? 2 : 1; continue;
    }
    if (args[i] === '--image')      { flags.image = args[++i]; i++; continue; }
    if (args[i] === '--cmd')          { flags.cmd = args[++i]; i++; continue; }
    if (args[i] === '--port')         { flags.port = parseInt(args[++i], 10); i++; continue; }
    if (args[i] === '--verify-model') { flags.verifyModel = args[++i]; i++; continue; }
    if (args[i] === '--task')       { flags.task = args[++i]; i++; continue; }
    if (args[i] === '--count')      { flags.count = parseInt(args[++i], 10); i++; continue; }
    if (args[i] === '--region')     { flags.region = args[++i]; i++; continue; }
    if (args[i] === '--tier')       { flags.tier = args[++i]; i++; continue; }
    if (args[i] === '--max-price')  { flags.maxPrice = parseFloat(args[++i]); i++; continue; }
    if (args[i] === '--name')       { flags.name = args[++i]; i++; continue; }
    if (args[i] === '--no-wait')               { flags.noWait = true; i++; continue; }
    if (args[i] === '--endpoint-key')          { flags.endpointKey = true; i++; continue; }
    // --detach / --async: return as soon as the launch is accepted (implies --no-wait)
    if (args[i] === '--detach' || args[i] === '--async') { flags.detach = true; flags.noWait = true; i++; continue; }
    if (args[i] === '--max-cost')              { flags.maxCost = parseFloat(args[++i]); i++; continue; }
    if (args[i] === '--idle-timeout')          { flags.idleTimeout = parseInt(args[++i], 10); i++; continue; }
    if (args[i] === '--startup-timeout')       { flags.startupTimeout = parseInt(args[++i], 10); i++; continue; }
    if (args[i] === '--funding')               { flags.funding = args[++i]; i++; continue; }
    if (args[i] === '--min-disk')              { flags.minDiskGb = parseInt(args[++i], 10); i++; continue; }
    if (args[i] === '--health-path')           { flags.healthPath = args[++i]; i++; continue; }
    if (args[i] === '--check-nodes')           { flags.checkNodes = args[++i]; i++; continue; }
    // All three aliases map to noMarketplaceFallback
    if (args[i] === '--no-fallback' ||
        args[i] === '--strict-capacity' ||
        args[i] === '--no-expanded-search') { flags.noMarketplaceFallback = true; i++; continue; }
    if (args[i] === '--persistent')          { flags.persistent = true; i++; continue; }
    if (args[i] === '--yes' || args[i] === '-y') { flags.yes = true; i++; continue; }
    if (args[i] === '--runtime')  { flags.runtime = args[++i]; i++; continue; }
    if (args[i] === '--hf-repo') { flags.hfRepo = args[++i]; i++; continue; }
    if (args[i] === '--hf-file') { flags.hfFile = args[++i]; i++; continue; }
    if (args[i] === '--list-aliases') { flags.listAliases = true; i++; continue; }
    if (args[i] === '--dry-run')      { flags.dryRun = true; i++; continue; }
    if (args[i] === '--env') {
      const kv = args[++i]; i++;
      if (!flags.env) flags.env = [];
      flags.env.push(kv);
      continue;
    }
    positional.push(args[i++]);
  }
  const model = positional[0] || null;
  return { model, flags };
}

function envObjHasHfToken(envList) {
  return (envList || []).some(kv => kv.startsWith('HF_TOKEN='));
}

// Extract a parameter-count-in-billions hint from a model/file name, e.g.
// "Qwen2.5-0.5B-Instruct" → 0.5, "Llama-3.1-8B-Instruct" → 8, "Mixtral-8x7B" → 56,
// "facebook/opt-125m" → 0.125 (an "M" suffix means millions, not billions --
// omitting this previously meant every sub-1B-parameter model name came back
// with no size hint at all, silently falling through to the generic 7B-8B
// default below).
// Splits into delimiter-bounded segments first so a version number like "2.5"
// in "Qwen2.5-0.5B" is never mistaken for the param count — only a segment that
// IS entirely "<digits>b"/"<digits>m" or "<digits>x<digits>b" counts as a size
// hint. Mirrors the backend's own parameter-extraction logic --
// keep the two in sync; a drift between them means this CLI preview and the
// backend's real GPU selection could show a different workload class for
// the same model.
export function _extractParamsB(name) {
  const s = name.toLowerCase();
  const segments = s.split(/[^a-z0-9.]+/).filter(Boolean);
  for (const seg of segments) {
    const moe = seg.match(/^(\d+)x(\d+)b$/);
    if (moe) return parseInt(moe[1], 10) * parseInt(moe[2], 10);
  }
  for (const seg of segments) {
    const m = seg.match(/^(\d+(?:\.\d+)?)b$/);
    if (m) return parseFloat(m[1]);
  }
  for (const seg of segments) {
    const m = seg.match(/^(\d+(?:\.\d+)?)m$/);
    if (m) return parseFloat(m[1]) / 1000;
  }
  return null;
}

// Mirror of the backend's own model-profile inference — for pre-flight display.
// Sizing is only asserted when a param-count hint is found in the name; unknown
// sizing falls back to the 7B–8B/24GB+ default rather than guessing small or large.
// GPU lists match the backend's own preferred_gpus for each profile
// (not just a cosmetic display choice) -- "L4" previously appeared in the
// ≤3B bucket here but is not an actual GPU type this codebase ever routes to
// (see the backend's own GPU catalog), so it never matched anything
// real; the cheapest-available-first list below is the one the backend's
// own "inference_tiny" profile actually searches.
export function _inferServeProfile(modelName) {
  const paramsB = _extractParamsB(modelName);
  if (paramsB === null) return { label: 'inference (7B–8B model)', vram: '24+ GB', gpus: ['RTX 4090', 'A6000', 'L40S'] };
  if (paramsB <= 3)    return { label: 'inference (≤3B model)',    vram: '8+ GB',  gpus: ['RTX 3080', 'RTX 3090', 'RTX 4090'] };
  if (paramsB <= 9)    return { label: 'inference (7B–8B model)', vram: '24+ GB', gpus: ['RTX 4090', 'A6000', 'L40S'] };
  if (paramsB <= 35)   return { label: 'inference (30B–34B model)', vram: '40+ GB', gpus: ['A6000', 'L40S', 'A100'] };
  return                      { label: 'inference (70B+ model)',    vram: '80+ GB', gpus: ['H100', 'A100'] };
}

// Mirror of the backend's own GGUF-profile inference.
// Accepts the --hf-file filename; looks for param-count hints like "35B" or "8x7B".
function _inferGgufProfile(ggufPath) {
  const paramsB = _extractParamsB(ggufPath);
  if (paramsB === null || paramsB <= 9) return { label: 'GGUF inference (≤9B, llama.cpp)',      vram: '8+ GB',  gpus: ['RTX 4090', 'RTX 3090', 'A6000'] };
  if (paramsB <= 35)                   return { label: 'GGUF inference (10B–35B, llama.cpp)',   vram: '24+ GB', gpus: ['RTX 4090', 'A6000', 'L40S'] };
  return                                      { label: 'GGUF inference (36B+, llama.cpp)',      vram: '48+ GB', gpus: ['A6000', 'L40S', 'A100'] };
}

// If the readiness reason hasn't changed for this long, the status word
// flips from "starting" to "stuck" so a silent stall never looks identical
// to normal progress.
const SERVE_STUCK_THRESHOLD_MS = 90_000;

function _detectHealthPath(image) {
  if (!image) return null;
  if (image.toLowerCase().includes('comfyui')) return '/system_stats';
  if (image.toLowerCase().includes('llama.cpp')) return '/health';
  return null;
}

// Priority: explicit --health-path > llama.cpp → /health > task-specific >
// vLLM → /models > auto-detect custom image > null. Pure (no `dep` needed),
// so both the dry-run preview and the real post-launch health check use the
// exact same resolution and can never show a different path than they poll.
function _resolveHealthPath({ healthPath, isLlamaCpp, customImage, task }) {
  if (healthPath) return healthPath;
  if (isLlamaCpp) return '/health';
  if (!customImage) return (task === 'transcribe' || task === 'image') ? '/health' : '/models';
  return _detectHealthPath(customImage); // '/system_stats' for comfyui, null otherwise
}

/**
 * Wait for the deployment's app-level endpoint to become ready by polling Badgr's
 * own deployment status (GET /deployments/{id}) — never the RunPod proxy/pod
 * directly. The backend does the real health_path probing (see
 * DeploymentService.check_endpoint_readiness); a pod reporting RUNNING only
 * means infrastructure is up, not that the app inside is serving.
 * Returns { ready: boolean, timedOut: boolean, depFailed: boolean, failReason?: string,
 *           dep? }. `dep` (only present when ready) is the last polled
 * /deployments/{id} response — carries supports_completions/
 * supports_chat_completions, probed server-side once the endpoint first
 * reports ready, so the caller's final usage example can match what the
 * model actually serves instead of guessing.
 */
// vLLM cold start (model download + load) often exceeds 5 min on first boot.
const VLLM_SERVE_WAIT_MS = 15 * 60 * 1000;

async function waitForEndpoint(deploymentId, config, timeoutMs = VLLM_SERVE_WAIT_MS, chalk, healthPath = '/models', costCtx = {}) {
  const { costPerHour = 0, maxCost = null, stageLine = '', startupBudgetSec = null } = costCtx;
  const startMs  = Date.now();
  const deadline = startMs + timeoutMs;

  let lastReason     = null;
  let reasonSinceMs  = startMs;
  let blockLines     = 0;

  while (Date.now() < deadline) {
    try {
      const dep = await callApi(`/deployments/${deploymentId}`, {
        apiKey: config.apiKey,
        baseUrl: config.baseUrl,
        timeoutMs: 10_000,
      });
      if (['failed', 'terminated', 'error', 'stopped'].includes(dep.status)) {
        if (blockLines > 0) { _clearBlock(blockLines); blockLines = 0; }
        return {
          ready: false, timedOut: false, depFailed: true,
          failReason: dep.fix_hint || dep.error || dep.status,
          failureClass: dep.failure_class ?? null,
          nextAction: dep.next_action ?? null,
        };
      }
      if (dep.endpoint_ready) {
        if (blockLines > 0) { _clearBlock(blockLines); blockLines = 0; }
        return { ready: true, timedOut: false, depFailed: false, dep };
      }

      const now     = Date.now();
      const elapsed = Math.round((now - startMs) / 1000);
      const reason  = dep.readiness_reason || 'starting';
      if (reason !== lastReason) { lastReason = reason; reasonSinceMs = now; }
      const statusWord = (now - reasonSinceMs) >= SERVE_STUCK_THRESHOLD_MS ? 'stuck' : 'still starting';
      const spend   = costPerHour * (elapsed / 3600);

      blockLines = _writeBlock(blockLines, _renderLiveBlock(chalk, {
        stageLine, elapsedSec: elapsed, statusWord, spend, id: deploymentId, maxCost,
        launchNote: launchBudgetNote({ attempts: dep.attempt_evidence, budgetSec: startupBudgetSec, elapsedSec: elapsed }),
      }));
    } catch {
      // status check failed (transient network/API issue) — retry next tick
    }
    await new Promise(r => setTimeout(r, 8000));
  }

  return { ready: false, timedOut: true, depFailed: false };
}

async function validateComfyNodes(baseUrl, nodeList, chalk, apiKey) {
  const nodes = nodeList.split(',').map(n => n.trim()).filter(Boolean);
  if (!nodes.length) return;
  const objectInfoUrl = baseUrl.replace(/\/v1\/?$/, '') + '/object_info';
  console.log(chalk.dim(`\n  Checking custom nodes via ${objectInfoUrl}…`));
  try {
    const res = await fetch(objectInfoUrl, {
      signal: AbortSignal.timeout(15_000), ...(apiKey ? { headers: { Authorization: `Bearer ${apiKey}` } } : {}),
    });
    if (!res.ok) {
      console.log(chalk.yellow(`  ⚠ Could not verify nodes (HTTP ${res.status})`));
      return;
    }
    const available = await res.json();
    const found = nodes.filter(n => Object.prototype.hasOwnProperty.call(available, n));
    const missing = nodes.filter(n => !Object.prototype.hasOwnProperty.call(available, n));
    if (found.length) console.log(chalk.green(`  ✓ Nodes confirmed: ${found.join(', ')}`));
    if (missing.length) {
      console.log(chalk.yellow(`  ⚠ Nodes not found: ${missing.join(', ')}`));
      console.log(chalk.dim('    These may not be installed in this image.'));
    }
  } catch (err) {
    console.log(chalk.yellow(`  ⚠ Node check failed: ${err.message}`));
  }
}

// Known badgr serve flags — used to detect broken shell line continuation.
const _KNOWN_SERVE_FLAGS = new Set([
  '--gpu', '--gpu-strict', '--target', '--image', '--task', '--count', '--region', '--tier', '--max-price',
  '--name', '--no-wait', '--detach', '--async', '--max-cost', '--idle-timeout', '--startup-timeout', '--funding', '--min-disk', '--health-path', '--check-nodes',
  '--no-fallback', '--strict-capacity', '--no-expanded-search', '--env',
  '--persistent', '--yes', '-y', '--runtime', '--hf-repo', '--hf-file', '--dry-run',
  '--cmd', '--port', '--verify-model', '--endpoint-key',
]);

// Mirrors backend/run_serve_routes.py's _infer_served_model_name -- purely
// for the CLI's own pre-flight display honesty (which model, if any, will
// get a real POST /v1/completions check, vs. readiness/port-health only).
// The backend re-derives this itself from the command it actually receives
// and is the one that acts on it; this copy never gates what gets sent.
const _SERVED_MODEL_NAME_RE = /--served-model-name[= ]+(\S+)/;
const _VLLM_SERVE_MODEL_RE = /\bvllm\s+serve\s+(\S+)/;

function _inferServedModelName(cmd) {
  if (!cmd) return null;
  const byFlag = cmd.match(_SERVED_MODEL_NAME_RE);
  if (byFlag) return byFlag[1].replace(/^['"]|['"]$/g, '');
  const byServe = cmd.match(_VLLM_SERVE_MODEL_RE);
  if (byServe) return byServe[1].replace(/^['"]|['"]$/g, '');
  return null;
}

function extractFlag(args, flagName) {
  const rest = [];
  let value = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flagName) { value = args[++i]; continue; }
    rest.push(args[i]);
  }
  return { value, rest };
}

// Returns { id, endpointUrl } for a running vLLM endpoint matching modelId, or
// null. The id is needed so a caller that auto-launches a new one can print a
// precise `badgr down <id>` hint if something later fails.
async function findRunningVllmEndpoint(config, modelId) {
  try {
    const existing = await listDeployments(config);
    const ACTIVE = new Set(['running', 'provisioning', 'starting', 'queued']);
    const match = (existing.deployments ?? []).find(d =>
      ACTIVE.has(d.status) && d.workload_type === 'endpoint' && d.model === modelId
    );
    if (!match) return null;
    const endpointUrl = match.endpoint_url || match.openai_base_url || null;
    return endpointUrl ? { id: match.deployment_id, endpointUrl } : null;
  } catch {
    return null;
  }
}

/**
 * `badgr serve openwebui [--model <alias-or-id>] [--connect <url>] [flags]`
 *
 * Open WebUI serves a chat UI that connects to a model endpoint — usually
 * vLLM. It is a separate served app from the model itself: this reuses a
 * running vLLM endpoint for the model if one exists, or launches one via
 * `serveCommand` first, then launches Open WebUI wired to it via
 * OPENAI_API_BASE_URL/OPENAI_API_KEY. `--connect` skips vLLM discovery/launch
 * entirely and points Open WebUI at any existing OpenAI-compatible endpoint —
 * no model is ever touched in that mode.
 */
async function serveOpenWebUICommand(config, args, chalk) {
  config = await ensureBadgrReady(config, chalk);
  const { value: connect, rest: afterConnect } = extractFlag(args, '--connect');
  const { value: model, rest } = extractFlag(afterConnect, '--model');

  let endpointUrl = connect || null;
  let launchedVllmDepId = null; // set only if we launched a new vLLM (for cleanup hints)

  if (!endpointUrl) {
    const alias = model || 'qwen-7b';
    const vllmAlias = BLESSED_VLLM_MODELS[alias];
    const modelId = vllmAlias ? vllmAlias.model_id : alias;

    const existing = await findRunningVllmEndpoint(config, modelId);
    if (existing) {
      endpointUrl = existing.endpointUrl;
      console.log(chalk.dim(`  Reusing running vLLM endpoint for ${modelId}: ${endpointUrl}\n`));
    } else {
      // Auto-launching vLLM reuses rest's --max-cost/--persistent, which also
      // apply to Open WebUI below — that's two separately billed deployments,
      // not a shared budget, so say so instead of a silent double spend.
      const { value: webuiMaxCost } = extractFlag(rest, '--max-cost');
      console.log(chalk.bold(`\n  Open WebUI needs a model endpoint behind it — no running vLLM endpoint for ${modelId} found.\n`));
      if (webuiMaxCost) {
        console.log(chalk.yellow(`  Launching vLLM first with its own --max-cost $${webuiMaxCost} cap (separate from Open WebUI's).`));
        console.log(chalk.yellow(`  Total possible spend across both deployments: ~$${(parseFloat(webuiMaxCost) * 2).toFixed(2)}.\n`));
      }
      await serveCommand(config, [alias, ...rest], chalk);
      const launched = await findRunningVllmEndpoint(config, modelId);
      if (!launched) {
        console.error(chalk.red(`\n  ✗ vLLM endpoint for ${modelId} did not come up — see output above.\n`));
        console.error(chalk.dim(`  Once it's ready, run: badgr serve openwebui --connect <endpoint-url>\n`));
        process.exitCode = 1;
        return;
      }
      endpointUrl = launched.endpointUrl;
      launchedVllmDepId = launched.id;
    }
  }

  const overrides = parseTemplateOverrides(rest);
  // User-supplied --env intentionally wins over the auto-wired connection env.
  overrides.env = {
    OPENAI_API_BASE_URL: endpointUrl,
    OPENAI_API_KEY:      config.apiKey || 'sk-local',
    ...overrides.env,
  };
  const flags = buildTemplateFlags(TEMPLATE_MAP.openwebui, overrides);
  await serveCommand(config, flags, chalk);

  if (process.exitCode && launchedVllmDepId) {
    console.error(chalk.yellow(`\n  Open WebUI failed to start. The vLLM endpoint it was connecting to is still running and billing separately.`));
    console.error(chalk.dim(`  Stop it with: badgr down ${launchedVllmDepId}\n`));
  }
}

export async function serveCommand(config, args, chalk) {
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: badgr serve <model> --max-cost <usd>');
    console.log('       badgr serve <model> --target <node> --max-cost <usd>');
    console.log('       badgr serve --target <node> --image <image> --cmd "<command>" --port <port> --max-cost <usd>');
    return;
  }
  // `badgr serve template <name> [flags]` — expand template defaults then re-dispatch
  if (args[0] === 'template') {
    const name = args[1];
    const t = name && TEMPLATE_MAP[name];
    if (!t) {
      console.error(chalk.red(`\n  Unknown template: ${name || '(none)'}\n`));
      console.error(chalk.dim('  Run `badgr template list` to see available templates.'));
      process.exitCode = 1;
      return;
    }
    if (t.type !== 'endpoint') {
      console.error(chalk.red(`\n  "${name}" is a job template — use: badgr run template ${name}\n`));
      process.exitCode = 1;
      return;
    }
    const overrides = parseTemplateOverrides(args.slice(2));
    const expandedArgs = buildTemplateFlags(t, overrides);
    console.log(chalk.dim(`  Template: ${t.title}  →  badgr serve ${expandedArgs.join(' ')}\n`));
    return serveCommand(config, expandedArgs, chalk);
  }

  // `badgr serve openwebui|open-webui [flags]` — a chat UI that connects to a
  // model endpoint (usually vLLM). See serveOpenWebUICommand.
  if (args[0] && ['openwebui', 'open-webui'].includes(args[0].toLowerCase())) {
    return serveOpenWebUICommand(config, args.slice(1), chalk);
  }

  if (args.includes('--list-aliases')) {
    console.log(chalk.bold('\nTested model routes:\n'));
    for (const alias of Object.keys(BLESSED_VLLM_MODELS)) {
      console.log(`  - ${chalk.cyan(alias)}`);
    }
    console.log();
    console.log(chalk.dim('You can also try a Hugging Face model ID:'));
    console.log(chalk.dim('  badgr serve Qwen/Qwen2.5-7B-Instruct --max-cost 10'));
    console.log();
    return;
  }

  let { model, flags } = parseServeArgs(args);

  // `badgr serve <script.sh> --target <node>` — the frictionless BYO path:
  // resolve vendor/architecture/GPU count/port/health path/served model/
  // host mounts/image from the script itself instead of requiring the
  // caller to assemble --cmd/--mount/--port/--health-path/--verify-model
  // by hand. Every resolved value still flows through those exact same
  // fields below (an explicit flag always overrides what was detected),
  // and the real POST /v1/serve still runs the real BYO Preflight against
  // the real connected node — this is a friendlier way to fill in the
  // advanced flags, not a separate execution path.
  if (looksLikeScriptPath(model)) {
    if (!flags.target) {
      console.error(chalk.red('\n  ✗ badgr serve <script> requires --target <node> — this only runs on your own connected node.\n'));
      process.exitCode = 1;
      return;
    }
    const resolved = resolveScriptServePlan(model, {
      port: flags.port, healthPath: flags.healthPath, verifyModel: flags.verifyModel,
      mounts: flags.mounts, image: flags.image,
    });
    if (!resolved.ok) {
      console.error(chalk.red(`\n  NEEDS INFO\n  ${resolved.needsInfo}\n`));
      process.exitCode = 1;
      return;
    }
    const plan = resolved.plan;

    // Validate against the actual connected node's own filesystem when
    // possible — this CLI process is only the same machine as the node in
    // the common case, never guaranteed. Falls back to the local check
    // above (already computed into plan.missingPaths) if the node can't
    // be reached, and says so rather than silently trusting either answer
    // over the other.
    let missingPaths = plan.missingPaths;
    let pathCheckSource = 'local';
    if (plan.hostPaths.length) {
      const _targetForCheck = await resolveTargetNodeId(config, flags.target, chalk);
      if (_targetForCheck.ok && _targetForCheck.nodeId) {
        try {
          const results = await checkHostPathsRemotely(config, _targetForCheck.nodeId, plan.hostPaths, { checkNodePaths, getNodeJob });
          missingPaths = plan.hostPaths.filter((p) => !results[p]);
          pathCheckSource = 'node';
        } catch (err) {
          console.log(chalk.yellow(`  ⚠ Could not confirm host paths against the connected node (${err.message}) — falling back to a local-only check.\n`));
        }
      }
    }
    if (missingPaths.length) {
      console.error(chalk.red('\n  NEEDS INFO'));
      console.error(chalk.red(`  Detected host path(s) not found ${pathCheckSource === 'node' ? 'on the connected node' : 'on this machine'}: ${missingPaths.join(', ')}`));
      if (pathCheckSource === 'local') {
        console.error(chalk.dim('  This was checked locally, not against the connected node — if this CLI isn\'t running on the same machine as the node, rerun there, or pass --mount to skip detection for that path.\n'));
      } else {
        console.error(chalk.dim('  Pass --mount to skip detection for a path Badgr can\'t confirm this way.\n'));
      }
      process.exitCode = 1;
      return;
    }

    console.log(chalk.bold('\nPreflight\n'));
    console.log(`  ${plan.vendor ? chalk.green('✓') : chalk.yellow('•')} ${plan.vendor ? `${plan.vendor.toUpperCase()} workload` : 'GPU vendor: not detected (no ROCm/CUDA evidence in script)'}`);
    if (plan.architecture) console.log(`  ${chalk.green('✓')} ${plan.architecture}`);
    console.log(`  ${plan.gpuCount ? chalk.green('✓') : chalk.dim('•')} ${plan.gpuCount ? `${plan.gpuCount} GPU(s) required` : 'GPU count: not detected (defaulting to 1)'}`);
    console.log(`  ${chalk.green('✓')} Port ${plan.port}`);
    console.log(`  ${plan.healthPath ? chalk.green('✓') : chalk.yellow('•')} Health: ${plan.healthPath || 'not detected — readiness will not be polled unless --health-path is given'}`);
    console.log(`  ${plan.servedModel ? chalk.green('✓') : chalk.yellow('•')} ${plan.servedModel ? `Model: ${plan.servedModel}` : 'Model: not detected — pass --verify-model to verify real inference'}`);
    console.log(`  ${chalk.green('✓')} ${plan.hostPaths.length ? `${plan.hostPaths.length} host path(s) found: ${plan.hostPaths.join(', ')}` : 'No host paths detected'}`);
    console.log(`  ${chalk.green('✓')} Runtime image: ${plan.image}${plan.imageInferred ? chalk.dim(' (inferred — not a compatibility guarantee for your own venv/build)') : ''}`);
    console.log();

    flags.cmd = plan.scriptText;
    flags.port = plan.port;
    if (plan.healthPath) flags.healthPath = plan.healthPath;
    if (plan.servedModel) flags.verifyModel = plan.servedModel;
    flags.mounts = plan.mounts;
    flags.image = plan.image;
    model = null;
  }

  // --hf-repo/--hf-file only ever mean "serve this GGUF via llama.cpp" — a
  // user who passes them without also knowing to add --runtime llama.cpp
  // previously fell through to the generic "Usage: badgr serve <model>"
  // error instead of the llama.cpp-specific guidance below.
  if (!flags.runtime && (flags.hfRepo || flags.hfFile)) flags.runtime = 'llama.cpp';

  // `badgr serve openjev/openjev`: the verified vLLM + helper/shim.py decision API as one hosted serve. Only this
  // exact repo; `openjev/openjev-GGUF` is a different repo and keeps the llama.cpp path below.
  if (!flags.runtime && !flags.image && !flags.cmd && !flags.hfRepo && model && isOpenJevDecisionRepo(model)) {
    if (flags.target) {
      console.error(chalk.red('\n  ✗ openjev/openjev runs on a rented GPU; --target (your own node) is not supported for it.\n'));
      process.exitCode = 1;
      return;
    }
    applyOpenJevProfile(flags);
    console.log(chalk.dim(`  OpenJev decision API: vLLM ${OPENJEV_IMAGE.split(':')[1]} + helper/shim.py on ${flags.gpu}, behind an endpoint key.`));
    console.log(chalk.yellow(`  Licence: ${OPENJEV_LICENCE_NOTICE}`));
    model = null;
  }

  // `badgr serve org/model-GGUF`: a GGUF repo is only served through llama.cpp and needs one file named, so pick the
  // runtime and a sensible quant (Q4_K_M first) instead of refusing the one-liner.
  if (!flags.runtime && !flags.image && !flags.cmd && model && looksLikeGgufRepo(model)) {
    let picked = null;
    try { picked = await resolveGgufFile(model); } catch { picked = null; }
    if (!picked) {
      console.error(chalk.red(`\n  ✗ ${model} is a GGUF repo, but Badgr could not choose a file from it.\n`));
      console.error(chalk.dim(`  Name the file: badgr serve --runtime llama.cpp --hf-repo ${model} --hf-file <file>.gguf\n`));
      process.exitCode = 1;
      return;
    }
    console.log(chalk.dim(`  GGUF repo: serving ${picked} with llama.cpp (pass --hf-file to choose another file)`));
    flags.runtime = 'llama.cpp';
    flags.hfRepo = model;
    flags.hfFile = picked;
    model = null;
  }

  const startupTimeoutProblem = startupTimeoutError(flags.startupTimeout);
  if (startupTimeoutProblem) {
    console.error(chalk.red(`\n  ✗ ${startupTimeoutProblem}\n`));
    process.exitCode = 1;
    return;
  }

  const customImage = flags.image || null;
  const isLlamaCpp = flags.runtime === 'llama.cpp';
  const isOllama = flags.runtime === 'ollama';

  // Expand blessed alias (qwen-7b, llama-8b, qwen-coder-7b) to full model ID + GPU.
  const vllmAlias = model && !customImage && !isLlamaCpp && !isOllama ? BLESSED_VLLM_MODELS[model] : null;
  const effectiveModel = vllmAlias ? vllmAlias.model_id : model;

  // Detect flags that ended up as positional args due to broken shell line continuation
  // (e.g. `\ ` with a trailing space instead of `\<newline>`).
  // After parseServeArgs, only the model name should be in positional. Any extra token
  // that matches a known badgr flag name was not parsed — likely a syntax mistake.
  const servePositional = args.filter(a => !a.startsWith('-'));
  const misplaced = servePositional.slice(1).filter(a => _KNOWN_SERVE_FLAGS.has(a));
  if (misplaced.length > 0) {
    console.error(chalk.red(`\n  ✗ These look like badgr flags but were treated as arguments:`));
    console.error(chalk.red(`    ${misplaced.join(', ')}`));
    console.error(chalk.dim(''));
    console.error(chalk.dim('  This usually means a line continuation has a trailing space.'));
    console.error(chalk.dim('  Use a single line, or end each continued line with \\ and no space after:'));
    console.error(chalk.dim(''));
    console.error(chalk.dim('    badgr serve meta-llama/Llama-3.1-8B-Instruct \\'));
    console.error(chalk.dim('      --gpu L40S --max-cost 10'));
    console.error(chalk.dim(''));
    process.exitCode = 1;
    return;
  }

  if (isLlamaCpp && (!flags.hfRepo || !flags.hfFile)) {
    console.error(chalk.red('\n  ✗ --runtime llama.cpp requires --hf-repo and --hf-file\n'));
    console.error(chalk.dim('  Example:'));
    console.error(chalk.dim('    badgr serve --runtime llama.cpp \\'));
    console.error(chalk.dim('      --hf-repo org/model-repo \\'));
    console.error(chalk.dim('      --hf-file model.gguf \\'));
    console.error(chalk.dim('      --max-cost 10\n'));
    process.exitCode = 1;
    return;
  }

  if (!model && !customImage && !isLlamaCpp) {
    console.error(chalk.red('Usage: badgr serve <model>'));
    console.error(chalk.red('       badgr serve meta-llama/Llama-3.1-8B-Instruct'));
    console.error(chalk.red('       badgr serve --image ghcr.io/my-org/api:latest --gpu L40S'));
    console.error(chalk.red('       badgr serve --runtime llama.cpp --hf-repo org/repo --hf-file model.gguf'));
    console.error(chalk.red('       badgr serve --target gpu-box-1 --image ... --cmd "..." --port 8000'));
    return;
  }

  // BYO raw-command endpoint mode: --cmd hands Badgr an exact launch
  // command (env vars, custom flags, whatever the workload already needs)
  // instead of Badgr building a vLLM invocation from --model. With
  // --target <node> it runs on your own connected node; without it, it
  // runs as a hosted service on Badgr-rented cloud capacity, subject to
  // the server-side destructive/privileged/exfiltrating-pattern check --
  // see run_serve_routes.py's ServeBody.command docstring.
  if (flags.cmd) {
    if (!customImage) {
      console.error(chalk.red('\n  ✗ --cmd requires --image.\n'));
      process.exitCode = 1;
      return;
    }
    if (model) {
      console.error(chalk.red('\n  ✗ --cmd and a model are mutually exclusive — the raw command already IS the full launch, including which model it loads.\n'));
      process.exitCode = 1;
      return;
    }
    if (!flags.port || !Number.isFinite(flags.port) || flags.port < 1 || flags.port > 65535) {
      console.error(chalk.red('\n  ✗ --cmd requires --port <port> — Badgr cannot infer a port from an opaque command.\n'));
      process.exitCode = 1;
      return;
    }
    // The worker's own readiness poll (node_worker.py) defaults to
    // /v1/models when no health_path is given — matches vLLM's own
    // convention, the common case for this mode. An explicit
    // --health-path overrides it either way (e.g. a non-vLLM server).
    if (!flags.healthPath) flags.healthPath = '/v1/models';
  }

  // A dry run previews the plan only and never provisions or spends anything,
  // so it doesn't need the interactive browser login — just a stored key, to
  // keep its existing fail-fast behavior in non-interactive contexts (tests/CI).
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
  if (flags.funding !== undefined && !['paid', 'subsidized'].includes(String(flags.funding).toLowerCase())) {
    console.error(chalk.red('  ✗ --funding must be "paid" or "subsidized"'));
    process.exit(1);
  }
  if (flags.maxCost !== undefined && (!Number.isFinite(flags.maxCost) || flags.maxCost <= 0)) {
    console.error(chalk.red('  ✗ --max-cost must be a number greater than 0'));
    process.exitCode = 1;
    return;
  }
  if (flags.region !== undefined && !['US', 'EU', 'AU'].includes(flags.region.toUpperCase())) {
    console.error(chalk.red('  ✗ --region must be US, EU, or AU'));
    process.exitCode = 1;
    return;
  }

  // --max-cost is optional: when omitted (and not --persistent/--dry-run),
  // compute a conservative safe-ceiling default sized off the GPU tier this
  // deployment will likely land on, rather than blocking on a prompt or a
  // hard error. An explicit --max-cost or --persistent always overrides this.
  let maxCostIsDefault = false;
  if (!flags.maxCost && !flags.persistent && !flags.dryRun) {
    const gpuTierGuess = flags.gpu
      ? flags.gpu
      : (vllmAlias ? vllmAlias.gpu_type
        : (customImage ? 'L40S'
          : (isLlamaCpp ? _inferGgufProfile(flags.hfFile).gpus[0] : _inferServeProfile(effectiveModel).gpus[0])));
    flags.maxCost = computeDefaultMaxCost({ gpuTier: gpuTierGuess, maxRuntimeMinutes: 60 });
    maxCostIsDefault = true;
  }

  const envObj = parseEnvFlag(flags.env);

  const gpu = flags.gpu
    ? flags.gpu.toUpperCase().replace('-', '_')
    : (vllmAlias ? vllmAlias.gpu_type : (customImage ? 'L40S' : 'AUTO'));
  const gpuLabel = gpu === 'AUTO' ? 'auto' : gpu;

  const effectiveTier = normalizeTier(flags.tier);

  // Header fields + trailing note (shown after Max cost) per serve mode.
  // Built as [label, value] pairs so every mode renders through one aligned
  // printer instead of four hand-spaced copies.
  let title;
  const headerLines = [];
  let trailingNote = null;
  let sizeProfile = null; // { label, vram } — only shown when GPU sizing was inferred, not chosen

  if (isLlamaCpp) {
    title = flags.hfRepo;
    headerLines.push(['Route', 'best-effort Hugging Face model']);
    headerLines.push(['Mode', 'OpenAI-compatible endpoint (llama.cpp)']);
    headerLines.push(['File', flags.hfFile]);
    trailingNote = 'Badgr will try a compatible route.';
    if (gpu === 'AUTO') sizeProfile = _inferGgufProfile(flags.hfFile);
  } else if (flags.cmd) {
    // Hosted (no --target) runs on a rented GPU; only --target runs on the caller's own node.
    const _onOwnNode = Boolean(flags.target);
    title = flags.openjev ? 'OpenJev decision API' : (_onOwnNode ? 'raw command (own node)' : 'raw command (rented GPU)');
    headerLines.push(['Mode', flags.openjev
      ? 'vLLM + helper/shim.py decision API, behind an endpoint key'
      : (_onOwnNode ? 'raw command, your exact launch on your own node' : 'raw command, your exact launch on a rented GPU')]);
    headerLines.push(['Port', String(flags.port)]);
    const _detectedVerifyModel = flags.verifyModel || _inferServedModelName(flags.cmd);
    if (_detectedVerifyModel) {
      // A keyed serve is verified with a chat request sent with the endpoint key; an unkeyed one with a completion.
      const _verifyKind = flags.endpointKey ? 'chat request, sent with the endpoint key,' : 'completion request';
      headerLines.push(['Verify', `real ${_verifyKind} to "${_detectedVerifyModel}" once ready`
        + (flags.verifyModel ? '' : ' (detected from --cmd)')]);
    } else {
      headerLines.push(['Verify', chalk.yellow('readiness/port-health only — no model detected in --cmd to test a real completion request against')]);
    }
    trailingNote = (flags.openjev
      ? 'Badgr rents the GPU, runs the verified OpenJev configuration, and reports ready only after a real request is answered.\n  Spend is capped by --max-cost, and `badgr down <id>` stops billing.'
      : 'Badgr provisions, tracks, health-checks, and gives you logs/restart/receipts for this exact command.\n  It never rebuilds or reinterprets it.')
      + (_detectedVerifyModel ? '' : '\n  Pass --verify-model <name> to verify real inference, not just that the port is open.');
  } else if (customImage) {
    title = 'custom container';
    headerLines.push(['Mode', 'custom server']);
    trailingNote = 'Badgr manages runtime, logs, caps, teardown, and receipts.\n  Your container owns the app behavior.';
  } else if (vllmAlias) {
    title = model;
    headerLines.push(['Route', 'tested']);
    headerLines.push(['Mode', 'OpenAI-compatible endpoint']);
  } else {
    title = effectiveModel;
    headerLines.push(['Route', 'best-effort Hugging Face model']);
    headerLines.push(['Mode', 'OpenAI-compatible endpoint']);
    trailingNote = 'Badgr will try a compatible route.';
    if (gpu === 'AUTO') sizeProfile = _inferServeProfile(effectiveModel);
  }
  if (flags.gpu) headerLines.push(['GPU', gpuLabel]);
  if (flags.task) headerLines.push(['Task', flags.task]);
  if (flags.env?.length) headerLines.push(['Env', flags.env.join(', ')]);
  if (flags.vllmArgs?.length) headerLines.push(['vLLM args', flags.vllmArgs.join(' ')]);
  if (flags.dryRun) {
    headerLines.push(['Tier', formatTierLabel(effectiveTier)]);
    const previewHealthPath = _resolveHealthPath({ healthPath: flags.healthPath, isLlamaCpp, customImage, task: flags.task });
    headerLines.push(['Health path', previewHealthPath || chalk.dim('none (custom image, unset)')]);
  }

  console.log(chalk.bold(flags.dryRun
    ? `\n⚡ Dry run — no GPU will be provisioned — ${title}\n`
    : `\n⚡ Serving ${title}\n`));
  const labelWidth = Math.max(...headerLines.map(([label]) => label.length)) + 1;
  for (const [label, value] of headerLines) {
    console.log(`  ${chalk.bold(`${label}:`.padEnd(labelWidth + 1))}${value}`);
  }
  if (sizeProfile) {
    console.log();
    console.log(`  ${chalk.bold('Estimated workload:')}      ${sizeProfile.label}`);
    console.log(`  ${chalk.bold('Estimated minimum VRAM:')}  ${sizeProfile.vram}`);
  }
  console.log(`  ${chalk.bold('Max cost:')}    ${flags.maxCost ? `$${flags.maxCost.toFixed(2)}${maxCostIsDefault ? chalk.dim(' (default — use --max-cost N to override)') : ''}` : chalk.dim('none')}`);
  console.log(`  ${chalk.bold('Auto-stop:')}   ${flags.maxCost ? 'enabled' : chalk.yellow('disabled — stop manually with badgr down')}`);
  if (trailingNote) {
    console.log();
    console.log(chalk.dim(`  ${trailingNote}`));
  }
  console.log();

  if (flags.dryRun) {
    await printCapacityPreview(chalk, config, {
      gpu,
      region: flags.region ? flags.region.toUpperCase() : undefined,
      maxPrice: flags.maxPrice,
    });
    console.log(chalk.dim('  Remove --dry-run to provision.\n'));
    return;
  }

  const STAGE_TOTAL = 5;
  let stageN = 1;

  const effectiveRegion = flags.region ? flags.region.toUpperCase() : undefined;

  // --target <node> — see node.js's resolveTargetNodeId for the shared
  // resolution (also used by run.js). Omitting --target leaves body.target
  // unset — today's cloud-provider search, unchanged.
  const _targetResolved = await resolveTargetNodeId(config, flags.target, chalk);
  if (!_targetResolved.ok) { process.exitCode = 1; return; }
  const targetNodeId = _targetResolved.nodeId;

  // A vLLM model endpoint gets a per-endpoint key. Generated here, not by the server, so a launch that detaches
  // or times out (the server response never reaches us) still has the key to print.
  // --endpoint-key opts a --cmd serve in too: the key reaches the container as BADGR_ENDPOINT_API_KEY, which the
  // command can hand to its own service (e.g. SHIM_TOKEN="$BADGR_ENDPOINT_API_KEY"), and Badgr's checks send it.
  // Hosted Ollama and ComfyUI are refused without one: they start behind an authenticating proxy that needs it.
  const hostedComfy = Boolean(customImage && /comfyui/i.test(customImage) && !flags.cmd);
  const clientEndpointKey = ((((effectiveModel && !isLlamaCpp && !customImage) || hostedComfy) && !flags.cmd && !targetNodeId)
    || (flags.cmd && flags.endpointKey && !targetNodeId))
    ? `bge_${randomBytes(32).toString('base64url')}`
    : null;

  function buildBody(gpuOverride, tierOverride) {
    const effectiveEnv = isLlamaCpp
      ? { LLAMA_ARG_HF_REPO: flags.hfRepo, LLAMA_ARG_HF_FILE: flags.hfFile, ...envObj }
      : envObj;
    return {
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(clientEndpointKey ? { endpoint_api_key: clientEndpointKey } : {}),
      ...(isLlamaCpp ? { image: LLAMA_CPP_IMAGE } : customImage ? { image: customImage } : {}),
      ...(isOllama ? { runtime: 'ollama' } : {}),
      ...(flags.task ? { task: flags.task } : {}),
      gpu: gpuOverride || gpu,
      gpu_count: flags.count || 1,
      ...(effectiveRegion ? { region: effectiveRegion } : {}),
      max_price_per_hour: flags.maxPrice,
      name: flags.name,
      tier: tierOverride || effectiveTier,
      ...(Object.keys(effectiveEnv).length > 0 ? { env: effectiveEnv } : {}),
      ...(flags.maxCost ? { max_cost_usd: flags.maxCost } : {}),
      ...(flags.idleTimeout ? { idle_timeout_minutes: flags.idleTimeout } : {}),
      ...(flags.startupTimeout ? { startup_timeout_minutes: flags.startupTimeout } : {}),
      ...(flags.funding ? { funding_tier: flags.funding.toLowerCase() } : {}),
      ...(flags.gpuStrict ? { gpu_strict: true } : {}),
      ...(flags.minDiskGb ? { min_disk_gb: flags.minDiskGb } : {}),
      ...(flags.healthPath ? { health_path: flags.healthPath } : {}),
      // Server-side duplicate guard (same launch spec already live); --yes launches another anyway.
      ...(flags.yes ? { allow_duplicate: true } : {}),
      ...(flags.vllmArgs?.length ? { extra_args: flags.vllmArgs } : {}),
      // Non-login shell: `bash -l` sources /etc/profile, which resets PATH and can shadow
      // a custom image's own Python/venv with the system one.
      ...(flags.cmd ? { command: ['bash', '-c', flags.cmd] } : {}),
      ...(flags.cmd ? { port: flags.port } : {}),
      ...(flags.cmd && flags.verifyModel ? { verify_model: flags.verifyModel } : {}),
      ...(flags.cmd && flags.mounts?.length ? { mounts: flags.mounts } : {}),
      ...(flags.profile ? { profile: flags.profile.name, profile_version: flags.profile.version } : {}),
      ...(targetNodeId ? { target: { type: 'customer_node', node_id: targetNodeId } } : {}),
    };
  }

  // `/serve` is a single synchronous call that blocks until routing,
  // provisioning, and runtime startup have all either succeeded or failed
  // server-side -- there is no live per-provider stage feed to poll during
  // it (that would need an async two-phase API this endpoint doesn't have
  // yet), so this is a plain pending indicator, not a progress bar.
  console.log(chalk.dim(`  Maximum spend: ${flags.maxCost ? `$${flags.maxCost.toFixed(2)}` : 'none (persistent)'}`));
  console.log(chalk.dim('  Routing and provisioning...'));

  let dep;
  let adopted = false;
  const launchStartedMs = Date.now();
  try {
    dep = await callWithFallback(
      '/serve',
      { apiKey: config.apiKey, baseUrl: config.baseUrl },
      (tierOverride) => buildBody(undefined, tierOverride),
      effectiveTier,
      chalk,
      { thing: 'endpoint', cmd: 'badgr serve' },
      // adoptOnTimeout: a 503 PROVISIONING_TIMEOUT that names the deployment means it is still being created on the server;
      // follow it instead of failing (and never submit a second, billable /serve).
      { allowTier2Fallback: !flags.noMarketplaceFallback, adoptOnTimeout: true },
    );
  } catch (err) {
    if (err.isDuplicate) {
      printDuplicateServe(err, chalk);
      process.exitCode = 1;
      return;
    }
    if (err.isPaymentRequired) {
      console.error(chalk.yellow(err.message));
      const rerun = `badgr serve ${args.join(' ')}`;
      console.error(chalk.dim(`After payment, rerun:\n  ${rerun}\n`));
      process.exitCode = 1;
      return;
    }
    // A client-side timeout is not a failed launch: the backend keeps
    // provisioning (and billing) after we stop waiting. Adopt the deployment it
    // created and continue as a detached launch instead of reporting failure.
    if (isClientTimeout(err)) {
      const wanted = buildBody();
      const recovered = await recoverTimedOutLaunch(config, launchStartedMs, d =>
        wanted.model ? d.model === wanted.model : wanted.image ? d.image === wanted.image : true, { onAmbiguous: (c) => console.log(chalk.yellow(`\n  ⏳ The launch continues server-side, but ${c.length} deployments match it, so Badgr will not guess which is yours: ${c.map(x => x.deployment_id).join(', ')}.\n  Run \`badgr status\` to identify yours, and \`badgr down <id>\` for any you do not want billing.\n`)) });
      if (recovered) {
        console.log(chalk.yellow(`\n  ⏳ Still provisioning after the CLI wait window — launch continues server-side as ${recovered.deployment_id}.\n`));
        dep = recovered;
        adopted = true;
        // OpenJev is a one-command serve: keep waiting for it to be ready (and print the key and request) rather
        // than detaching, since its model load alone can outlast the launch call.
        if (!flags.openjev) {
          flags.detach = true;
          flags.noWait = true;
        } else {
          // The listing entry has no endpoint URL until the route is mapped; wait for it (bounded) so the readiness
          // wait below has something to poll. The first poll is immediate.
          const urlDeadline = Date.now() + 10 * 60 * 1000;
          for (let first = true; !dep.endpoint_url && Date.now() < urlDeadline; first = false) {
            if (!first) await new Promise(r => setTimeout(r, 3000));
            try {
              dep = await callApi(`/deployments/${dep.deployment_id}`, { apiKey: config.apiKey, baseUrl: config.baseUrl, timeoutMs: 10_000 });
            } catch { /* keep polling until the deadline */ }
          }
        }
      }
    }
    if (!dep) {
      // CapacityError message is pre-formatted with chalk
      console.error(err.message);
      process.exitCode = 1;
      return;
    }
  }

  // --endpoint-key on a transcription server: a server that does not apply the key would leave it open, so stop it.
  if (flags.task === 'transcribe' && flags.endpointKey && clientEndpointKey && !adopted && !dep.endpoint_api_key) {
    await stopUnkeyedDeployment(config, dep.deployment_id, chalk);
    return;
  }

  addDeployment({
    id:          dep.deployment_id,
    name:        dep.name,
    type:        'endpoint',
    model:       dep.model || effectiveModel,
    gpu:         dep.gpu_type,
    count:       dep.gpu_count,
    status:      dep.status,
    endpointUrl: dep.endpoint_url || dep.openai_base_url,
    receiptId:   dep.receipt_id,
    createdAt:   new Date().toISOString(),
    costPerHour: dep.cost_per_hour || 0,
    providerRoute: dep.provider ?? null,
    tier:          dep.tier ?? null,
    // Kept locally so `badgr key <id>` can show it again; a hosted --cmd serve is the only kind that stores one.
    ...(((flags.cmd || flags.task === 'transcribe') && flags.endpointKey || hostedComfy) && clientEndpointKey ? { endpointKey: clientEndpointKey } : {}),
  });

  const rcptId = dep.receipt_id || generateReceiptId();
  addReceipt({
    receiptId:    rcptId,
    action:       'badgr serve',
    deploymentId: dep.deployment_id,
    gpu:          dep.gpu_type,
    providerRoute: dep.provider ?? null,
    tier:          dep.tier ?? null,
    status:       dep.status,
    createdAt:    new Date().toISOString(),
  });

  console.log(chalk.dim(_stageDone(stageN, STAGE_TOTAL, 'Finding a working route...')));
  stageN++;
  console.log(chalk.dim(_stageDone(stageN, STAGE_TOTAL, 'Starting runtime...')));
  stageN++;

  // ── Fix 7: never fall back to config.baseUrl for endpoint health check ─────
  const endpointUrl = dep.endpoint_url || dep.openai_base_url;
  if (!endpointUrl && flags.detach) {
    // A detached launch is accepted before it has an endpoint (that is the point of --detach, and also
    // how a launch adopted after a client timeout looks). It is not a failure and must not exit 1.
    updateReceipt(rcptId, { status: dep.status ?? 'provisioning' });
    console.log(chalk.green(`\n  Launch accepted. Deployment: ${dep.deployment_id}\n`));
    console.log(`  ${chalk.bold('Status:')}       ${chalk.cyan(`badgr status ${dep.deployment_id}`)}`);
    console.log(`  ${chalk.bold('Watch logs:')}   ${chalk.cyan(`badgr logs ${dep.deployment_id} --follow`)}`);
    console.log(`  ${chalk.bold('Stop billing:')} ${chalk.cyan(`badgr down ${dep.deployment_id}`)}`);
    if (clientEndpointKey) {
      console.log(`  ${chalk.bold('API key:')}      ${chalk.yellow(clientEndpointKey)}`);
      console.log(chalk.dim('    Shown once — copy it now. It works as soon as the endpoint is ready; scoped to this endpoint only.'));
    }
    console.log(chalk.dim('\n  Detached. The endpoint is still starting and billing continues until you stop it.\n'));
    return;
  }
  if (!endpointUrl) {
    console.error(chalk.red(
      `\n  ✗ Deployment ${dep.deployment_id} has no endpoint URL yet.\n` +
      `  Run: badgr status ${dep.deployment_id}\n`
    ));
    // The deployment is still running on the server and billing continues, and the endpoint key was generated
    // here: without printing it now, a startup that outlasts this command leaves a live endpoint nobody can call
    // (the server keeps only the key's hash). Same wording as the --detach path.
    if (clientEndpointKey) {
      console.log(`  ${chalk.bold('API key:')}      ${chalk.yellow(clientEndpointKey)}`);
      console.log(chalk.dim('    Shown once — copy it now. It works as soon as the endpoint is ready; scoped to this endpoint only.'));
    }
    console.log(chalk.dim(`  The endpoint may still be starting and billing continues until you stop it: badgr down ${dep.deployment_id}\n`));
    updateReceipt(rcptId, { status: 'no_endpoint_url' });
    process.exitCode = 1;
    return;
  }

  // ── Determine health check path ───────────────────────────────────────────
  const resolvedHealthPath = isOllama
    ? (flags.healthPath || '/api/tags')
    : _resolveHealthPath({ healthPath: flags.healthPath, isLlamaCpp, customImage, task: flags.task });

  // Gated-model guidance is only shown when it's actually needed — on failure —
  // not up front, so common launches stay short and uncluttered.
  const gatedModelId = isLlamaCpp ? flags.hfRepo : effectiveModel;
  const gatedHintNeeded = isLikelyGatedModel(gatedModelId) && !envObjHasHfToken(flags.env);

  // Shared reporting for "deployment failed to start" — hit from both the
  // pre-poll status check and the waitForEndpoint poll loop below.
  async function reportDeployFailure(failReason, failureInfo = {}) {
    console.error(formatCliError('HEALTH_CHECK_DEPLOY_FAILED', {
      deploymentId: dep.deployment_id,
      failReason,
    }, chalk));
    _printFailureClass(chalk, { failure_class: failureInfo.failureClass, next_action: failureInfo.nextAction });
    // Customer-safe per-attempt/aggregate-result evidence (see backend's
    // customer_presenter.serve_attempt_summary) -- reuses the exact same
    // /logs endpoint `badgr logs` calls rather than a second failure API,
    // best-effort since a launch that never reached the reliability engine
    // has no such block to show.
    try {
      const { logs } = await getDeploymentLogs(config, dep.deployment_id);
      const block = extractServeAttemptsBlock(logs ?? []);
      if (block && block.length) {
        console.error();
        for (const line of block) console.error(chalk.dim(`  ${line}`));
      }
    } catch {
      // Best-effort only — the failure_class/next_action above already ran.
    }
    if (gatedHintNeeded) {
      const rerun = args.join(' ');
      const retryCmd = rerun.includes('HF_TOKEN=') ? rerun : `${rerun} --env HF_TOKEN=$HF_TOKEN`;
      console.error();
      console.error(chalk.yellow('  This model may require Hugging Face access.'));
      console.error(chalk.dim('  Retry:'));
      console.error(chalk.dim(`    badgr serve ${retryCmd}`));
    }
    updateReceipt(rcptId, { status: 'failed', failReason });
    process.exitCode = 1;
  }

  // ── Health check ──────────────────────────────────────────────────────────
  const loadingStageN = stageN;      // "Loading model..."
  const healthStageN  = stageN + 1;  // "Checking endpoint health..."
  const readyStageN   = stageN + 2;  // "Ready"

  let endpointReady = false;
  if (flags.noWait) {
    console.log(chalk.dim(_stage(loadingStageN, STAGE_TOTAL, 'Loading model...')) + chalk.yellow('  (skipped — --no-wait)'));
    console.log(chalk.dim(_stage(healthStageN, STAGE_TOTAL, 'Checking endpoint health...')) + chalk.yellow('  (skipped — --no-wait)'));
    console.log(chalk.yellow(_stage(readyStageN, STAGE_TOTAL, 'Not confirmed ready — check badgr logs') + `\n`));
  } else if (resolvedHealthPath === null) {
    console.log(chalk.dim(_stage(loadingStageN, STAGE_TOTAL, 'Loading model...')));
    console.log(chalk.yellow(
      _stage(healthStageN, STAGE_TOTAL, 'Checking endpoint health...') +
      '  (skipped — custom image; add --health-path /your-readiness-path to enable)\n'
    ));
  } else {
    // Check deployment status once before starting the 5-min wait
    try {
      const latest = await callApi(`/deployments/${dep.deployment_id}`, {
        apiKey: config.apiKey,
        baseUrl: config.baseUrl,
        timeoutMs: 10_000,
      });
      if (['failed', 'terminated', 'error'].includes(latest.status)) {
        await reportDeployFailure(latest.error || latest.status, {
          failureClass: latest.failure_class ?? null, nextAction: latest.next_action ?? null,
        });
        return;
      }
    } catch {
      // status check failed — proceed with endpoint poll anyway
    }

    const loadingStageLine = _stage(loadingStageN, STAGE_TOTAL, 'Loading model...');
    const healthResult = await waitForEndpoint(
      dep.deployment_id, config,
      flags.openjev && flags.startupTimeout ? flags.startupTimeout * 60 * 1000 : VLLM_SERVE_WAIT_MS,
      chalk, resolvedHealthPath,
      { costPerHour: dep.cost_per_hour || 0, maxCost: flags.maxCost || null, stageLine: loadingStageLine,
        startupBudgetSec: flags.startupTimeout ? flags.startupTimeout * 60 : null },
    );

    if (healthResult.depFailed) {
      await reportDeployFailure(healthResult.failReason, {
        failureClass: healthResult.failureClass, nextAction: healthResult.nextAction,
      });
      return;
    }

    endpointReady = healthResult.ready;
    if (endpointReady) {
      console.log(chalk.dim(_stage(healthStageN, STAGE_TOTAL, 'Checking endpoint health...')));
      console.log(chalk.green(_stage(readyStageN, STAGE_TOTAL, 'Ready')));
      if (healthResult.dep) {
        dep.supports_completions = healthResult.dep.supports_completions;
        dep.supports_chat_completions = healthResult.dep.supports_chat_completions;
        dep.capability_source = healthResult.dep.capability_source;
      }
    } else {
      updateReceipt(rcptId, { status: 'health_check_timeout' });
    }
  }

  // ── Custom-node validation (ComfyUI) ─────────────────────────────────────
  if (flags.checkNodes && endpointReady) {
    await validateComfyNodes(endpointUrl, flags.checkNodes, chalk, clientEndpointKey);
  }

  // ── Update receipt with final state ───────────────────────────────────────
  updateReceipt(rcptId, {
    status:      endpointReady ? 'ready' : 'starting',
    endpointUrl,
    updatedAt:   new Date().toISOString(),
  });

  // ── Result ────────────────────────────────────────────────────────────────
  if (endpointReady) {
    console.log(chalk.green('\n  ✓ Endpoint ready\n'));
  } else {
    if (flags.detach) {
      console.log(chalk.green(`\n  Launch accepted. Deployment: ${dep.deployment_id}\n`));
      console.log(`  ${chalk.bold('Status:')}       ${chalk.cyan(`badgr status`)}`);
      console.log(`  ${chalk.bold('Watch logs:')}   ${chalk.cyan(`badgr logs ${dep.deployment_id} --follow`)}`);
      console.log(`  ${chalk.bold('Stop billing:')} ${chalk.cyan(`badgr down ${dep.deployment_id}`)}`);
      console.log(chalk.dim('\n  Detached. The endpoint is still starting and billing continues until you stop it.\n'));
    } else {
      console.log(chalk.yellow('\n  ⏳ Endpoint still starting — model download may still be in progress.\n'));
      console.log(`  ${chalk.bold('Stop billing now:')}   ${chalk.dim(`badgr down ${dep.deployment_id}`)}`);
      console.log(`  ${chalk.bold('Continue watching:')}  ${chalk.dim(`badgr logs ${dep.deployment_id}`)}`);
    }
    // Printed whether or not the server echoed it: this is the only place a not-yet-ready launch shows it.
    if (clientEndpointKey) {
      console.log(`  ${chalk.bold('API key:')}      ${chalk.yellow(clientEndpointKey)}`);
      console.log(chalk.dim('    Shown once — copy it now. It works as soon as the endpoint is ready; scoped to this endpoint only.'));
    }
    console.log();
  }

  // dep.service_url is the Badgr-owned https://aibadgr.com/s/<id> URL
  // once that proxy is actually live (server-side) --
  // until then it's absent/equal to endpointUrl, so this falls back to the
  // raw provider URL exactly as before. Only the customer-facing display
  // and usage examples switch to it; polling/comfy-node validation above
  // still talk to the real internal endpointUrl directly.
  const displayUrl = dep.service_url || endpointUrl;
  console.log(`  ${chalk.bold('Base URL:')}     ${chalk.cyan(displayUrl)}`);
  // vLLM's OpenAI-compatible server nests every route under /v1 (e.g.
  // /v1/completions, /v1/chat/completions, /v1/models) -- displayUrl itself
  // is just the bare host/proxy path with no /v1, so every example below
  // that hits one of those routes needs it appended, or it 404s against the
  // real server. Ollama's native API (the other branch below) has no /v1
  // prefix and is unaffected.
  const v1Url = `${displayUrl}/v1`;
  if (isLlamaCpp) {
    console.log(`  ${chalk.bold('HF Repo:')}      ${flags.hfRepo}`);
    console.log(`  ${chalk.bold('HF File:')}      ${flags.hfFile}`);
  }
  else if (flags.cmd) {
    // A custom command serves whatever it launches; the deployment's default model id is not that model.
    const servedModel = flags.openjev ? 'openjev/openjev' : (flags.verifyModel || _inferServedModelName(flags.cmd));
    if (servedModel) console.log(`  ${chalk.bold('Model:')}        ${servedModel}`);
  }
  else if (dep.model || effectiveModel) console.log(`  ${chalk.bold('Model:')}        ${dep.model || effectiveModel}`);
  if (customImage)        console.log(`  ${chalk.bold('Image:')}        ${customImage}`);
  // BYO automatic recovery can swap the image mid-launch (RUNTIME_INCOMPATIBLE
  // retry — see run_serve_routes.py's _byo_attempt_serve) when the shallow
  // vendor-default guess above didn't actually work. Surface that instead
  // of silently showing the original guess as if it were what ran — the
  // corrected image is also what gets remembered for a repeat run of this
  // same script on this node (byo_preflight.py's KnownGoodExecutionProfile).
  if (flags.cmd && dep.image && customImage && dep.image !== customImage) {
    console.log(chalk.yellow(`  ${chalk.bold('Image (corrected):')} ${dep.image} — the inferred default above didn't run; this one did, and is now remembered for this script on this node.`));
  }
  if (flags.maxCost) console.log(`  ${chalk.bold('Max cost:')}     $${flags.maxCost.toFixed(2)}`);
  if (flags.idleTimeout) console.log(`  ${chalk.bold('Idle timeout:')} ${flags.idleTimeout}m (auto-stops if idle — see Heartbeat below)`);
  // A `serve` endpoint keeps running (and billing) after this command
  // returns, unlike a finite `badgr run` job -- so this is the one place a
  // management link matters: the customer needs a way back to it later
  // that isn't re-running this exact command from shell history.
  console.log(`  ${chalk.bold('Manage:')}       ${chalk.cyan(`${webBaseUrl(config)}/dashboard/jobs/${dep.deployment_id}`)}`);
  console.log(`  ${chalk.bold('Logs:')}         badgr logs ${dep.deployment_id}`);
  console.log(`  ${chalk.bold('Restart:')}      badgr restart ${dep.deployment_id}`);
  console.log(`  ${chalk.bold('Stop billing:')} ${chalk.cyan(`badgr down ${dep.deployment_id}`)}`);
  console.log(`  ${chalk.bold('Receipt:')}      badgr receipts ${rcptId}`);
  console.log();
  console.log(chalk.dim('  Billing continues until you run: ') + chalk.cyan(`badgr down ${dep.deployment_id}`));

  // A keyed hosted --cmd serve (OpenJev included): the key is only printed on the not-ready path above, so show it
  // here once the endpoint is ready, with a request that works against it.
  if (endpointReady && hostedComfy && clientEndpointKey) {
    console.log(`  ${chalk.bold('API key:')}      ${chalk.yellow(clientEndpointKey)}`);
    console.log(chalk.dim(`    Shown once. In a browser, open ${displayUrl}/?token=<key> once.`));
    console.log();
  }

  if (endpointReady && flags.cmd && clientEndpointKey) {
    console.log(`  ${chalk.bold('Endpoint:')}     ${chalk.cyan(displayUrl || '')}`);
    console.log(`  ${chalk.bold('API key:')}      ${chalk.yellow(clientEndpointKey)}`);
    console.log(chalk.dim(`    Shown now; run badgr key ${dep.deployment_id} to see it again. Scoped to this endpoint only.`));
    if (flags.openjev) {
      console.log(`  ${chalk.bold('Decision request:')}`);
      console.log(chalk.dim(openJevExampleRequest(displayUrl, clientEndpointKey).split('\n').map(l => `    ${l}`).join('\n')));
    }
    console.log();
  }

  if (endpointReady && isOllama) {
    // Ollama has no auth of its own; Badgr's gateway enforces this per-endpoint key (shown exactly once).
    if (dep.endpoint_api_key) {
      console.log(`  ${chalk.bold('API key:')}      ${chalk.yellow(dep.endpoint_api_key)}`);
      console.log(chalk.dim('    Shown once — copy it now. This key is scoped to this endpoint only.'));
    }
    console.log(`  ${chalk.bold('Test with curl:')}`);
    console.log(chalk.dim(`    curl ${displayUrl}/api/generate \\`));
    if (dep.endpoint_api_key) console.log(chalk.dim(`      -H "Authorization: Bearer <your endpoint key>" \\`));
    console.log(chalk.dim(`      -H "Content-Type: application/json" \\`));
    console.log(chalk.dim(`      -d '{"model":"${dep.model || effectiveModel}","prompt":"Hello","stream":false}'`));
    console.log();
  } else if (endpointReady && !customImage) {
    // dep.endpoint_api_key is a per-endpoint key generated for this deployment
    // (vLLM model serves only) — shown exactly once, here. Falls back to the
    // account-wide key (truncated) for serves that don't get one yet
    // (custom images, managed transcribe/image tasks).
    const hasEndpointKey = Boolean(dep.endpoint_api_key);
    const authKey = hasEndpointKey ? dep.endpoint_api_key : `${config.apiKey?.slice(0, 4) || 'sk-...'}...`;
    const sdkModel = isLlamaCpp ? 'default' : (dep.model || effectiveModel);

    if (hasEndpointKey) {
      console.log(`  ${chalk.bold('API key:')}      ${chalk.yellow(dep.endpoint_api_key)}`);
      console.log(chalk.dim('    Shown once — copy it now. This key is scoped to this endpoint only.'));
    }
    // dep.supports_chat_completions is probed server-side (see backend
    // the backend's own model-capabilities lookup): a live call against this exact endpoint is
    // authoritative when it's reachable (dep.capability_source ===
    // "runtime"); otherwise it falls back to a best-effort hint from the
    // model's public HF chat-template config (capability_source ===
    // "hf_hint"). `true`/`false` here always mean one of those two actually
    // produced a real signal -- a model without a chat template (e.g.
    // facebook/opt-125m) answers /v1/completions but 400s on
    // /v1/chat/completions, so a generic chat example would be wrong.
    // `undefined`/`null` means NEITHER produced a signal (auth-protected
    // endpoint + HF lookup failed, or a non-vLLM/task image) -- unlike this
    // command's old behavior, that must never silently default to showing
    // a chat example that might not work; show neither example instead.
    const noTask = !flags.task;
    const chatKnown = dep.supports_chat_completions === true || dep.supports_chat_completions === false;
    const showChatExample = noTask && chatKnown && dep.supports_chat_completions === true;
    const showCompletionsExample = noTask && chatKnown && dep.supports_chat_completions === false;
    const capabilityUnverified = noTask && !chatKnown;
    const unconfirmedNote = dep.capability_source === 'hf_hint'
      ? chalk.dim('    (based on the model\'s public Hugging Face config — not confirmed against this live endpoint)')
      : null;
    console.log(`  ${chalk.bold('Test with curl:')}`);
    if (showChatExample) {
      console.log(chalk.dim(`    curl ${v1Url}/chat/completions \\`));
      console.log(chalk.dim(`      -H "Authorization: Bearer ${authKey}" -H "Content-Type: application/json" \\`));
      console.log(chalk.dim(`      -d '{"model":"${sdkModel}","messages":[{"role":"user","content":"Hello"}]}'`));
      if (unconfirmedNote) console.log(unconfirmedNote);
    } else if (showCompletionsExample) {
      console.log(chalk.dim(`    curl ${v1Url}/completions \\`));
      console.log(chalk.dim(`      -H "Authorization: Bearer ${authKey}" -H "Content-Type: application/json" \\`));
      console.log(chalk.dim(`      -d '{"model":"${sdkModel}","prompt":"Hello","max_tokens":32}'`));
      if (unconfirmedNote) console.log(unconfirmedNote);
    } else if (capabilityUnverified) {
      console.log(chalk.yellow('    Capability not verified yet — check available models first:'));
      console.log(chalk.dim(`    curl ${v1Url}/models -H "Authorization: Bearer ${authKey}"`));
    }
    console.log(`  ${chalk.bold('Use with OpenAI SDK:')}`);
    console.log(chalk.dim(`    from openai import OpenAI`));
    console.log(chalk.dim(`    client = OpenAI(base_url="${v1Url}", api_key="${authKey}")`));
    if (flags.task === 'transcribe') {
      console.log(chalk.dim(`    with open("audio.mp3", "rb") as f:`));
      console.log(chalk.dim(`        t = client.audio.transcriptions.create(model="${sdkModel}", file=f, response_format="text")`));
    } else if (flags.task === 'image') {
      console.log(chalk.dim(`    resp = client.images.generate(model="${sdkModel}", prompt="...", n=1, size="1024x1024")`));
      console.log(chalk.dim(`    # resp.data[0].b64_json contains the base64-encoded PNG`));
    } else if (flags.task === 'embed') {
      console.log(chalk.dim(`    resp = client.embeddings.create(model="${sdkModel}", input=["hello world"])`));
    } else if (showChatExample) {
      console.log(chalk.dim(`    resp = client.chat.completions.create(model="${sdkModel}", messages=[{"role": "user", "content": "Hello"}])`));
    } else if (showCompletionsExample) {
      console.log(chalk.dim(`    resp = client.completions.create(model="${sdkModel}", prompt="Hello", max_tokens=32)`));
      console.log(chalk.dim(`    # this model has no chat template — /v1/chat/completions returns 400 for it`));
    } else {
      console.log(chalk.dim(`    resp = client.models.list()  # check capability_unverified — chat vs completions support isn't confirmed yet`));
    }
    console.log();
    if (flags.idleTimeout) {
      console.log(`  ${chalk.bold('Heartbeat (required for --idle-timeout):')}`);
      console.log(chalk.dim(`    badgr heartbeat ${dep.deployment_id}`));
      console.log(chalk.dim('    Badgr does not proxy your inference traffic, so call this on each real'));
      console.log(chalk.dim(`    request (or wire it into your client) — otherwise this endpoint auto-stops`));
      console.log(chalk.dim(`    after ${flags.idleTimeout}m even if it's still reachable.`));
      console.log();
    }
  }
}
