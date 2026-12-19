import fs from 'fs';
import path from 'path';

/**
 * `badgr serve <script.sh> --target <node>` — resolves a BYO raw-command
 * serve plan (vendor/arch/GPU count/port/health/served-model/host-mounts/
 * image) from an existing launch script, so a BYO customer whose script
 * already works doesn't have to hand-assemble --mount/--cmd/--port/
 * --health-path/--verify-model themselves (see run_serve_routes.py's
 * ServeBody.command/mounts/verify_model for the primitives this resolves
 * down to).
 *
 * Mirrors backend/byo_preflight.py's infer_gpu_vendor_requirement/
 * infer_gpu_architecture_requirement evidence rules (same env-var markers,
 * same gfx#### regex) — kept in sync deliberately, since a drift here
 * would mean this preview claims something the real server-side BYO
 * Preflight gate (still the authoritative check) wouldn't agree with.
 * This resolver's own guesses are advisory only: every field it infers is
 * sent as the same explicit values the advanced flags already take
 * (--cmd/--port/--health-path/--verify-model/--mount), so a wrong guess is
 * exactly as overridable as if the caller had typed it by hand, and the
 * real POST /v1/serve still runs the real BYO Preflight against the real
 * connected node before anything launches.
 *
 * The script's own contents are never reformatted, re-indented, or
 * otherwise rewritten — read verbatim, sent verbatim as the raw command.
 */

// Same marker sets as backend/byo_preflight.py's _ROCM_ENV_MARKERS/_CUDA_ENV_MARKERS.
const ROCM_ENV_MARKERS = new Set([
  'pytorch_rocm_arch', 'hsa_override_gfx_version', 'rocr_visible_devices',
  'hip_visible_devices', 'hip_force_dev_kernarg',
]);
const CUDA_ENV_MARKERS = new Set([
  'cuda_home', 'cuda_visible_devices', 'nvidia_visible_devices', 'torch_cuda_arch_list',
]);
const GFX_ARCH_RE = /\bgfx\d{3,4}\b/i;
const HSA_GFX_VERSION_RE = /^\s*(\d+)\.(\d+)\.(\d+)\s*$/;

// KEY=VALUE tokens as they appear in a shell script (export FOO=bar, or a
// bare FOO=bar prefix to a command) — conservative (uppercase/underscore
// keys only, the actual shell convention every one of these launchers
// uses) so this never mistakes an arbitrary "word=word" substring for env.
const ENV_ASSIGNMENT_RE = /\b([A-Z][A-Z0-9_]*)=(\S+)/g;

function extractInlineEnv(scriptText) {
  const env = {};
  let m;
  ENV_ASSIGNMENT_RE.lastIndex = 0;
  while ((m = ENV_ASSIGNMENT_RE.exec(scriptText))) {
    env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
  return env;
}

/** Mirrors infer_gpu_vendor_requirement(command, env). */
export function inferGpuVendor(scriptText, env) {
  const envKeysLower = new Set(Object.keys(env).map(k => k.toLowerCase()));
  const targetDevice = (env.VLLM_TARGET_DEVICE || env.vllm_target_device || '').trim().toLowerCase();
  if (targetDevice === 'rocm' || [...envKeysLower].some(k => ROCM_ENV_MARKERS.has(k))) return 'amd';
  if (targetDevice === 'cuda' || [...envKeysLower].some(k => CUDA_ENV_MARKERS.has(k))) return 'nvidia';
  if (GFX_ARCH_RE.test(scriptText) || /\brocm\b/i.test(scriptText)) return 'amd';
  return null;
}

function envGetCI(env, key) {
  const found = Object.keys(env).find(k => k.toLowerCase() === key.toLowerCase());
  return found ? env[found] : null;
}

/** Mirrors infer_gpu_architecture_requirement(command, env). */
export function inferGpuArchitecture(scriptText, env) {
  const rocmArch = envGetCI(env, 'PYTORCH_ROCM_ARCH');
  if (rocmArch) return rocmArch.trim().toLowerCase();
  const hsaVersion = envGetCI(env, 'HSA_OVERRIDE_GFX_VERSION');
  if (hsaVersion) {
    const m = HSA_GFX_VERSION_RE.exec(hsaVersion);
    if (m) return `gfx${m[1]}${m[2]}${m[3]}`;
  }
  const gfxMatch = GFX_ARCH_RE.exec(scriptText);
  if (gfxMatch) return gfxMatch[0].toLowerCase();
  const cudaArchList = envGetCI(env, 'TORCH_CUDA_ARCH_LIST');
  if (cudaArchList) {
    const first = cudaArchList.trim().split(/[\s;]+/)[0];
    if (first) return first;
  }
  return null;
}

/** --tensor-parallel-size N, or a comma-separated *_VISIBLE_DEVICES list. */
export function inferGpuCount(scriptText, env) {
  const tpMatch = scriptText.match(/--tensor-parallel-size[= ]+(\d+)/);
  if (tpMatch) return parseInt(tpMatch[1], 10);
  for (const key of ['ROCR_VISIBLE_DEVICES', 'HIP_VISIBLE_DEVICES', 'CUDA_VISIBLE_DEVICES']) {
    const v = envGetCI(env, key);
    if (v) {
      const count = v.split(',').map(s => s.trim()).filter(Boolean).length;
      if (count > 0) return count;
    }
  }
  return null;
}

/** --port N, or a PORT= env assignment. */
export function inferPort(scriptText, env) {
  const flagMatch = scriptText.match(/--port[= ]+(\d+)/);
  if (flagMatch) return parseInt(flagMatch[1], 10);
  const portEnv = envGetCI(env, 'PORT');
  if (portEnv && /^\d+$/.test(portEnv)) return parseInt(portEnv, 10);
  return null;
}

// Mirrors run_serve_routes.py's _infer_served_model_name.
const SERVED_MODEL_NAME_RE = /--served-model-name[= ]+(\S+)/;
const VLLM_SERVE_MODEL_RE = /\bvllm\s+serve\s+(\S+)/;

export function inferServedModel(scriptText) {
  const byFlag = scriptText.match(SERVED_MODEL_NAME_RE);
  if (byFlag) return byFlag[1].replace(/^['"]|['"]$/g, '');
  const byServe = scriptText.match(VLLM_SERVE_MODEL_RE);
  if (byServe) return byServe[1].replace(/^['"]|['"]$/g, '');
  return null;
}

// Never auto-mount these, however they show up in a script — real system/
// credential paths, not workload data. A script that genuinely needs one
// of these mounted requires an explicit --mount from the caller.
const SENSITIVE_PATH_PREFIXES = [
  '/etc', '/proc', '/sys', '/dev', '/root', '/boot', '/var/run/docker.sock',
  '/run/docker.sock',
];
function isSensitivePath(p) {
  if (p === '/') return true;
  const home = process.env.HOME;
  if (home && (p === `${home}/.ssh` || p.startsWith(`${home}/.ssh/`))) return true;
  if (/\.ssh(\/|$)/.test(p) || /credentials|\.aws(\/|$)|\.pem$|\.key$/i.test(p)) return true;
  return SENSITIVE_PATH_PREFIXES.some(prefix => p === prefix || p.startsWith(`${prefix}/`));
}

// Absolute paths appearing in the shell constructs the checklist names:
// `source /path`, a bare `/path/to/executable` token, `KEY=/path` env
// assignments (PYTHONPATH=, MODEL=, *_CACHE_DIR=, *_FILENAME=, etc.), and
// `--flag /path` (--model, --chat-template, ...). Deliberately narrow —
// only tokens that are themselves a plausible absolute path (start with
// "/", no whitespace, no shell metacharacters), never an arbitrary string
// that happens to contain a slash (a URL, a comment, a regex).
const PATH_TOKEN_RE = /(?:^|[\s=])(\/[A-Za-z0-9_\-./%]+)/g;

/** Absolute host paths a script references, filtered/deduped/collapsed. */
export function detectHostPaths(scriptText) {
  const found = new Set();
  let m;
  PATH_TOKEN_RE.lastIndex = 0;
  while ((m = PATH_TOKEN_RE.exec(scriptText))) {
    let p = m[1].replace(/[),;'"]+$/, ''); // trailing punctuation from the surrounding shell syntax
    if (p.length < 2 || isSensitivePath(p)) continue;
    // `source <venv>/bin/activate` is a specific, well-known convention
    // (not a guess) that the whole venv two directories up is needed --
    // mounting only bin/activate itself would leave lib/site-packages
    // etc. missing and the venv non-functional. Widened here, before the
    // sibling-file (bin/vllm, bin/python, ...) is even reached, so the
    // dedup pass below collapses it into this root automatically.
    if (p.endsWith('/bin/activate')) p = p.slice(0, -'/bin/activate'.length);
    // A path containing a printf-style save pattern (PyTorch TunableOp's
    // results%d.csv, etc.) is a per-shard save template, not one concrete
    // file -- mounting the literal "%d"-containing path would mount a
    // path that can never exist. The containing directory is the real
    // requirement.
    if (/%[a-zA-Z]/.test(p)) p = path.dirname(p);
    found.add(p);
  }
  // Collapse a child path when a parent of it is also present — mounting
  // the parent already covers the child, and two overlapping -v flags for
  // the same subtree is noise at best, a docker error at worst.
  const sorted = [...found].sort((a, b) => a.length - b.length);
  const kept = [];
  for (const p of sorted) {
    if (kept.some(parent => p === parent || p.startsWith(`${parent}/`))) continue;
    kept.push(p);
  }
  // A narrower, explicitly-bounded second collapse: two or more kept paths
  // that diverge only below a directory literally named ".cache" (a well-
  // known, conventional cache root — TORCHINDUCTOR_CACHE_DIR/TRITON_CACHE_DIR/
  // pip/HuggingFace caches all nest under one) get merged into that ".cache"
  // directory itself, rather than staying as separate deep subpaths. This
  // never invents a mount root that isn't a real, present path component —
  // it only widens to an ancestor actually named ".cache" that 2+ detected
  // paths already share, never to something broader like $HOME or "/".
  const cacheGroups = new Map();
  for (const p of kept) {
    const parts = p.split('/');
    const idx = parts.indexOf('.cache');
    if (idx > 0) {
      const root = parts.slice(0, idx + 1).join('/');
      if (!cacheGroups.has(root)) cacheGroups.set(root, []);
      cacheGroups.get(root).push(p);
    }
  }
  let collapsed = kept;
  for (const [root, members] of cacheGroups) {
    if (members.length < 2) continue;
    collapsed = collapsed.filter(p => !members.includes(p));
    collapsed.push(root);
  }
  return collapsed.sort();
}

// A detected path is treated as a writable working directory (read-write
// mount) only when the script gives positive evidence it writes there —
// today, that's a *_FILENAME=/path/... or *_CACHE_DIR=/path assignment
// pointing at it (matches Faisal's PYTORCH_TUNABLEOP_FILENAME/
// TORCHINDUCTOR_CACHE_DIR/TRITON_CACHE_DIR). Everything else defaults to
// read-only — a script needing to write somewhere else can always add an
// explicit --mount.
function isWriteEvidencedPath(p, scriptText) {
  const escaped = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`[A-Z0-9_]*(?:CACHE_DIR|FILENAME|OUTPUT_DIR)=['"]?${escaped}`, 'i');
  return re.test(scriptText);
}

/** HOST:CONTAINER[:ro] mount specs (identical host/container paths). */
export function resolveMounts(scriptText, hostPaths) {
  return hostPaths.map((p) => {
    const dir = isWriteEvidencedPath(p, scriptText) ? path.dirname(p) : p;
    const ro = dir === p && !isWriteEvidencedPath(p, scriptText);
    return `${p}:${p}${ro ? ':ro' : ''}`;
  });
}

// Best-effort default base images — not a compatibility guarantee. A
// customer's own venv still needs a matching glibc/kernel-module/library
// baseline; if the resolved image can't actually execute the mounted
// venv, that surfaces as a real launch failure (see serve.js's error
// reporting), not a silent wrong guess retried indefinitely.
const DEFAULT_ROCM_IMAGE = 'rocm/dev-ubuntu-22.04:6.1-complete';
const DEFAULT_CUDA_IMAGE = 'nvidia/cuda:12.4.1-runtime-ubuntu22.04';

export function resolveImage(vendor, explicitImage) {
  if (explicitImage) return { image: explicitImage, inferred: false };
  if (vendor === 'amd') return { image: DEFAULT_ROCM_IMAGE, inferred: true };
  if (vendor === 'nvidia') return { image: DEFAULT_CUDA_IMAGE, inferred: true };
  return { image: null, inferred: false };
}

const VLLM_SERVE_RE = /\bvllm\s+serve\b/;

/**
 * Reads and resolves a launch script into a full BYO serve plan. Returns
 * { ok: true, plan } or { ok: false, needsInfo: "<message>" } — a
 * NEEDS INFO result names exactly the one unresolved field, never a
 * generic failure.
 */
export function resolveScriptServePlan(scriptPath, overrides = {}, fsImpl = fs) {
  let scriptText;
  try {
    scriptText = fsImpl.readFileSync(scriptPath, 'utf8');
  } catch (err) {
    return { ok: false, needsInfo: `Could not read script "${scriptPath}": ${err.message}` };
  }

  // Detection-only view: a backslash-newline shell line continuation (very
  // common in a hand-formatted launch script, one flag per line) would
  // otherwise split e.g. "vllm \\\nserve" across what a \s+-based regex
  // expects to be one run of plain whitespace. scriptText itself — what
  // actually gets sent as the command — is never touched by this.
  const detectionText = scriptText.replace(/\\\r?\n/g, ' ');

  const env = extractInlineEnv(detectionText);
  const vendor = inferGpuVendor(detectionText, env);
  const architecture = inferGpuArchitecture(detectionText, env);
  const gpuCount = inferGpuCount(detectionText, env);
  const port = overrides.port || inferPort(detectionText, env);
  const servedModel = overrides.verifyModel || inferServedModel(detectionText);
  const isVllm = VLLM_SERVE_RE.test(detectionText);
  const healthPath = overrides.healthPath || (isVllm ? '/v1/models' : null);

  const hostPaths = detectHostPaths(detectionText);
  const mounts = overrides.mounts?.length ? overrides.mounts : resolveMounts(detectionText, hostPaths);

  const missingPaths = hostPaths.filter((p) => {
    try { return !fsImpl.existsSync(p); } catch { return true; }
  });

  if (!port) {
    return { ok: false, needsInfo: 'Could not determine the port this script serves on. Provide --port.' };
  }

  const { image, inferred: imageInferred } = resolveImage(vendor, overrides.image);
  if (!image) {
    return { ok: false, needsInfo: 'Could not determine the container image for this workload (no ROCm/CUDA evidence found). Provide --image.' };
  }

  return {
    ok: true,
    plan: {
      scriptText, vendor, architecture, gpuCount, port, healthPath,
      servedModel, hostPaths, mounts, missingPaths, image, imageInferred, isVllm,
    },
  };
}

/**
 * Validates detected host paths against the actual connected node's own
 * filesystem (via node_routes.py's POST .../check-paths, answered by the
 * node's own worker daemon — see node_worker.py's check_paths branch),
 * not this CLI process's local one, which is only the same machine as the
 * node in the common case, never guaranteed. `checkNodePaths`/`getNodeJob`
 * are injected (see src/api.js) so this stays testable without mocking
 * network calls. Returns a { path: exists } map. Throws on any failure
 * (node offline, timeout, request error) — callers should fall back to a
 * local check and say so, never silently skip validation.
 */
export async function checkHostPathsRemotely(
  config, nodeId, paths, { checkNodePaths, getNodeJob, pollMs = 500, timeoutMs = 15_000 },
) {
  if (!paths.length) return {};
  const { job_id: jobId } = await checkNodePaths(config, nodeId, paths);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = await getNodeJob(config, nodeId, jobId);
    if (job.status === 'exited' && job.log_tail) return JSON.parse(job.log_tail);
    if (job.status === 'error') throw new Error(job.error || 'the node reported an error checking paths');
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  throw new Error('timed out waiting for the node to check host paths (is its worker running?)');
}

/** True when `arg` looks like a local script file, not a model id/alias. */
export function looksLikeScriptPath(arg) {
  if (!arg || arg.startsWith('-')) return false;
  let resolved;
  try {
    resolved = path.resolve(arg);
    return fs.existsSync(resolved) && fs.statSync(resolved).isFile();
  } catch {
    return false;
  }
}
