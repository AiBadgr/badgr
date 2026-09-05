import { ensureBadgrReady } from '../onboarding.js';
import { callApi, listDeployments } from '../api.js';
import { addDeployment, addReceipt, updateReceipt, generateReceiptId } from '../store.js';
import { normalizeTier, callWithFallback } from '../fallback.js';
import { formatCliError } from '../errors.js';
import { requireApiKey, webBaseUrl } from '../config.js';
import { parseEnvFlag } from '../envFlag.js';
import { TEMPLATE_MAP, buildTemplateFlags, parseTemplateOverrides, BLESSED_VLLM_MODELS, isLikelyGatedModel } from '../catalog.js';
import { stage as _stage, stageDone as _stageDone, writeBlock as _writeBlock, clearBlock as _clearBlock, renderLiveBlock as _renderLiveBlock, printFailureClass as _printFailureClass, printCapacityPreview, formatTierLabel } from '../progress.js';
import { resolveTargetNodeId } from './node.js';

const LLAMA_CPP_IMAGE = 'michaelmanleyx/llama-cpp:server-cuda';

/**
 * badgr serve meta-llama/Llama-3.1-8B-Instruct
 * badgr serve meta-llama/Llama-3.1-8B-Instruct --gpu L40S
 * badgr serve BAAI/bge-large-en-v1.5 --task embed
 * badgr serve --image ghcr.io/my-org/diffusers-api:latest --gpu L40S --env MODEL_ID=flux
 * badgr serve --runtime llama.cpp --hf-repo org/repo --hf-file model.gguf --max-cost 10
 * badgr serve org/Qwen3-27B-NVFP4 --vllm-arg --quantization=nvfp4 --vllm-arg --max-model-len=32768
 * badgr serve org/Qwen3-27B-NVFP4 -- --quantization nvfp4 --max-model-len 32768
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
    if (args[i] === '--target')     { flags.target = args[++i]; i++; continue; }
    if (args[i] === '--image')      { flags.image = args[++i]; i++; continue; }
    if (args[i] === '--task')       { flags.task = args[++i]; i++; continue; }
    if (args[i] === '--count')      { flags.count = parseInt(args[++i], 10); i++; continue; }
    if (args[i] === '--region')     { flags.region = args[++i]; i++; continue; }
    if (args[i] === '--tier')       { flags.tier = args[++i]; i++; continue; }
    if (args[i] === '--max-price')  { flags.maxPrice = parseFloat(args[++i]); i++; continue; }
    if (args[i] === '--name')       { flags.name = args[++i]; i++; continue; }
    if (args[i] === '--no-wait')               { flags.noWait = true; i++; continue; }
    if (args[i] === '--max-cost')              { flags.maxCost = parseFloat(args[++i]); i++; continue; }
    if (args[i] === '--idle-timeout')          { flags.idleTimeout = parseInt(args[++i], 10); i++; continue; }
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
  const { costPerHour = 0, maxCost = null, stageLine = '' } = costCtx;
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
      }));
    } catch {
      // status check failed (transient network/API issue) — retry next tick
    }
    await new Promise(r => setTimeout(r, 8000));
  }

  return { ready: false, timedOut: true, depFailed: false };
}

async function validateComfyNodes(baseUrl, nodeList, chalk) {
  const nodes = nodeList.split(',').map(n => n.trim()).filter(Boolean);
  if (!nodes.length) return;
  const objectInfoUrl = baseUrl.replace(/\/v1\/?$/, '') + '/object_info';
  console.log(chalk.dim(`\n  Checking custom nodes via ${objectInfoUrl}…`));
  try {
    const res = await fetch(objectInfoUrl, { signal: AbortSignal.timeout(15_000) });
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
  '--gpu', '--target', '--image', '--task', '--count', '--region', '--tier', '--max-price',
  '--name', '--no-wait', '--max-cost', '--idle-timeout', '--health-path', '--check-nodes',
  '--no-fallback', '--strict-capacity', '--no-expanded-search', '--env',
  '--persistent', '--yes', '-y', '--runtime', '--hf-repo', '--hf-file', '--dry-run',
]);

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

  const { model, flags } = parseServeArgs(args);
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
    return;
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

  // Endpoints bill continuously — require explicit cost control. In an
  // interactive terminal, ask for it right here instead of forcing a whole
  // re-run of the command — but never invent consent: a non-TTY context
  // (CI, piped input) or a cancelled/empty prompt still hard-fails exactly
  // as before, and provisioning never starts without an explicit answer.
  if (!flags.maxCost && !flags.persistent && !flags.dryRun) {
    const example = model || (customImage ? '--image ...' : '<model>');
    const failHard = () => {
      console.error(chalk.red('\n  ✗ Endpoints bill continuously until stopped. Specify a spending limit:\n'));
      console.error(chalk.dim(`    --max-cost 5           auto-stop when $5 is reached`));
      console.error(chalk.dim(`    --persistent           run until you stop it manually\n`));
      console.error(chalk.dim(`  Example:`));
      console.error(chalk.dim(`    badgr serve ${example} --max-cost 10\n`));
      process.exitCode = 1;
    };

    if (!process.stdin.isTTY) {
      failHard();
      return;
    }

    console.log(chalk.yellow('\n  Endpoints bill continuously until stopped — no spending limit was given.'));
    const { createInterface } = await import('readline');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise(resolve => {
      rl.question(
        chalk.dim('  Enter a max spend in USD to auto-stop, or "persistent" to run until you stop it manually [Ctrl+C to cancel]: $'),
        resolve,
      );
    });
    rl.close();

    const trimmed = answer.trim();
    if (/^p(ersistent)?$/i.test(trimmed)) {
      flags.persistent = true;
      console.log(chalk.dim('  Running persistent — stop billing with `badgr down`.\n'));
    } else {
      const parsed = parseFloat(trimmed);
      if (!trimmed || !Number.isFinite(parsed) || parsed <= 0) {
        console.log(chalk.dim('\n  No valid answer given — not provisioning.\n'));
        failHard();
        return;
      }
      flags.maxCost = parsed;
      console.log(chalk.dim(`  Max spend set to $${parsed.toFixed(2)}.\n`));
    }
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
  console.log(`  ${chalk.bold('Max cost:')}    ${flags.maxCost ? `$${flags.maxCost.toFixed(2)}` : chalk.dim('none')}`);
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

  // ── Duplicate check ────────────────────────────────────────────────────────
  if (config.apiKey) {
    try {
      const existing = await listDeployments(config);
      const ACTIVE = new Set(['running', 'provisioning', 'starting', 'queued']);
      const duplicate = (existing.deployments ?? []).find(d =>
        ACTIVE.has(d.status) &&
        d.workload_type === 'endpoint' &&
        (
          (effectiveModel && d.model === effectiveModel) ||
          (customImage && d.image === customImage) ||
          (isLlamaCpp && d.image === LLAMA_CPP_IMAGE &&
           d.env?.LLAMA_ARG_HF_REPO === flags.hfRepo && d.env?.LLAMA_ARG_HF_FILE === flags.hfFile)
        )
      );
      if (duplicate) {
        console.log(chalk.yellow(`\n  ⚠ This workload is already running:\n`));
        console.log(`    ${chalk.cyan(duplicate.deployment_id)}  ${duplicate.gpu_type || ''}  $${(duplicate.cost_per_hour || 0).toFixed(2)}/hr`);
        if (duplicate.endpoint_url) console.log(`    URL: ${chalk.cyan(duplicate.endpoint_url)}`);
        console.log();
        console.log(chalk.dim(`    Reuse:       Use the URL above`));
        console.log(chalk.dim(`    Stop first:  badgr down ${duplicate.deployment_id}`));
        console.log(chalk.dim(`    Launch new:  add --yes to this command`));
        console.log();
        if (!flags.yes) {
          process.exitCode = 1;
          return;
        }
        console.log(chalk.dim('  Launching another anyway (--yes).\n'));
      }
    } catch {
      // non-fatal — skip duplicate check if API is unreachable
    }
  }

  const effectiveRegion = flags.region ? flags.region.toUpperCase() : undefined;

  // --target <node> — see node.js's resolveTargetNodeId for the shared
  // resolution (also used by run.js). Omitting --target leaves body.target
  // unset — today's cloud-provider search, unchanged.
  const _targetResolved = await resolveTargetNodeId(config, flags.target, chalk);
  if (!_targetResolved.ok) { process.exitCode = 1; return; }
  const targetNodeId = _targetResolved.nodeId;

  function buildBody(gpuOverride, tierOverride) {
    const effectiveEnv = isLlamaCpp
      ? { LLAMA_ARG_HF_REPO: flags.hfRepo, LLAMA_ARG_HF_FILE: flags.hfFile, ...envObj }
      : envObj;
    return {
      ...(effectiveModel ? { model: effectiveModel } : {}),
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
      ...(flags.healthPath ? { health_path: flags.healthPath } : {}),
      ...(flags.vllmArgs?.length ? { extra_args: flags.vllmArgs } : {}),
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
  try {
    dep = await callWithFallback(
      '/serve',
      { apiKey: config.apiKey, baseUrl: config.baseUrl },
      (tierOverride) => buildBody(undefined, tierOverride),
      effectiveTier,
      chalk,
      { thing: 'endpoint', cmd: 'badgr serve' },
      { allowTier2Fallback: !flags.noMarketplaceFallback },
    );
  } catch (err) {
    if (err.isPaymentRequired) {
      console.error(chalk.yellow(err.message));
      const rerun = `badgr serve ${args.join(' ')}`;
      console.error(chalk.dim(`After payment, rerun:\n  ${rerun}\n`));
      process.exitCode = 1;
      return;
    }
    // CapacityError message is pre-formatted with chalk
    console.error(err.message);
    process.exitCode = 1;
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
  if (!endpointUrl) {
    console.error(chalk.red(
      `\n  ✗ Deployment ${dep.deployment_id} has no endpoint URL yet.\n` +
      `  Run: badgr status ${dep.deployment_id}\n`
    ));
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
  function reportDeployFailure(failReason, failureInfo = {}) {
    console.error(formatCliError('HEALTH_CHECK_DEPLOY_FAILED', {
      deploymentId: dep.deployment_id,
      failReason,
    }, chalk));
    _printFailureClass(chalk, { failure_class: failureInfo.failureClass, next_action: failureInfo.nextAction });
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
        reportDeployFailure(latest.error || latest.status, {
          failureClass: latest.failure_class ?? null, nextAction: latest.next_action ?? null,
        });
        return;
      }
    } catch {
      // status check failed — proceed with endpoint poll anyway
    }

    const loadingStageLine = _stage(loadingStageN, STAGE_TOTAL, 'Loading model...');
    const healthResult = await waitForEndpoint(
      dep.deployment_id, config, VLLM_SERVE_WAIT_MS, chalk, resolvedHealthPath,
      { costPerHour: dep.cost_per_hour || 0, maxCost: flags.maxCost || null, stageLine: loadingStageLine },
    );

    if (healthResult.depFailed) {
      reportDeployFailure(healthResult.failReason, {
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
    await validateComfyNodes(endpointUrl, flags.checkNodes, chalk);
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
    console.log(chalk.yellow('\n  ⏳ Endpoint still starting — model download may still be in progress.\n'));
    console.log(`  ${chalk.bold('Stop billing now:')}   ${chalk.dim(`badgr down ${dep.deployment_id}`)}`);
    console.log(`  ${chalk.bold('Continue watching:')}  ${chalk.dim(`badgr logs ${dep.deployment_id}`)}`);
    console.log();
  }

  // dep.service_url is the Badgr-owned https://<id>.serve.aibadgr.com URL
  // once that proxy is actually live (server-side) --
  // until then it's absent/equal to endpointUrl, so this falls back to the
  // raw provider URL exactly as before. Only the customer-facing display
  // and usage examples switch to it; polling/comfy-node validation above
  // still talk to the real internal endpointUrl directly.
  const displayUrl = dep.service_url || endpointUrl;
  console.log(`  ${chalk.bold('Base URL:')}     ${chalk.cyan(displayUrl)}`);
  if (isLlamaCpp) {
    console.log(`  ${chalk.bold('HF Repo:')}      ${flags.hfRepo}`);
    console.log(`  ${chalk.bold('HF File:')}      ${flags.hfFile}`);
  }
  else if (dep.model || effectiveModel) console.log(`  ${chalk.bold('Model:')}        ${dep.model || effectiveModel}`);
  if (customImage)        console.log(`  ${chalk.bold('Image:')}        ${customImage}`);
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

  if (endpointReady && isOllama) {
    console.log(`  ${chalk.bold('Test with curl:')}`);
    console.log(chalk.dim(`    curl ${displayUrl}/api/generate \\`));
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
      console.log(chalk.dim(`    curl ${displayUrl}/chat/completions \\`));
      console.log(chalk.dim(`      -H "Authorization: Bearer ${authKey}" -H "Content-Type: application/json" \\`));
      console.log(chalk.dim(`      -d '{"model":"${sdkModel}","messages":[{"role":"user","content":"Hello"}]}'`));
      if (unconfirmedNote) console.log(unconfirmedNote);
    } else if (showCompletionsExample) {
      console.log(chalk.dim(`    curl ${displayUrl}/completions \\`));
      console.log(chalk.dim(`      -H "Authorization: Bearer ${authKey}" -H "Content-Type: application/json" \\`));
      console.log(chalk.dim(`      -d '{"model":"${sdkModel}","prompt":"Hello","max_tokens":32}'`));
      if (unconfirmedNote) console.log(unconfirmedNote);
    } else if (capabilityUnverified) {
      console.log(chalk.yellow('    Capability not verified yet — check available models first:'));
      console.log(chalk.dim(`    curl ${displayUrl}/models -H "Authorization: Bearer ${authKey}"`));
    }
    console.log(`  ${chalk.bold('Use with OpenAI SDK:')}`);
    console.log(chalk.dim(`    from openai import OpenAI`));
    console.log(chalk.dim(`    client = OpenAI(base_url="${displayUrl}", api_key="${authKey}")`));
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
