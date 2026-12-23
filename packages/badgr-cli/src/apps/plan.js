/**
 * Badgr Apps: turn (template, target, options) into a validated plan, or an actionable error, before anything
 * is started or any money is spent. Pure functions: host facts (Docker, GPU, environment) are passed in.
 */
import { statSync } from 'fs';
import { estimateModelFit } from '../gpuDoctor/modelFit.js';
import { redactLine } from '../gpuDoctor/redact.js';
import { classifyLog } from '../gpuDoctor/logClassifier.js';
import { posix } from 'path';
const { isAbsolute, normalize } = posix; // mount specs are POSIX paths on every host OS, so the forbidden-path check can't be sidestepped by Windows separators

export class AppsError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'AppsError';
    this.code = code;
  }
}

const HF_MODEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const OLLAMA_TAG = /^[a-z0-9][a-z0-9._/-]{0,95}(:[A-Za-z0-9._-]{1,64})?$/;
const FORBIDDEN_MOUNT_SOURCES = ['/', '/etc', '/root', '/var/run', '/var/run/docker.sock', '/run', '/proc', '/sys', '/dev', '/boot'];
const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSCODE|CREDENTIAL)/i;

/** Rough VRAM need in GB, from the existing GPU Doctor model-fit estimate. Null when the size is not in the name. */
export function estimateVramGb(modelId) {
  const fit = estimateModelFit(String(modelId || '').split('/').pop() || '');
  return fit.vramMinGb ?? null;
}

export function validateModel(template, model) {
  const kind = template.model?.kind;
  if (kind === 'none' && model) {
    throw new AppsError('MODEL_NOT_SUPPORTED', `${template.name} does not take --model. It runs without a model of its own.`);
  }
  if (kind === 'required' && !model) {
    throw new AppsError('MODEL_REQUIRED', `${template.name} needs an explicit model. Example: badgr apps deploy ${template.id} --target cloud --model ${template.model.example}`);
  }
  if (!model) return null;
  if (typeof model !== 'string') throw new AppsError('MODEL_INVALID', '--model needs a value.');
  if (kind === 'required' && !HF_MODEL.test(model)) {
    throw new AppsError('MODEL_INVALID', `"${model}" is not a Hugging Face model id. Use the form owner/name, for example ${template.model.example}.`);
  }
  if (kind === 'optional' && !OLLAMA_TAG.test(model)) {
    throw new AppsError('MODEL_INVALID', `"${model}" is not an Ollama model tag. Example: ${template.model.example}.`);
  }
  return model;
}

export function validateModelEndpoint(value) {
  let url;
  try { url = new URL(String(value)); } catch { url = null; }
  if (!url || !['http:', 'https:'].includes(url.protocol)) {
    throw new AppsError('ENDPOINT_INVALID', 'Open WebUI needs --model-endpoint with an http(s) URL, for example https://api.example.com/v1.');
  }
  if (url.username || url.password || url.search) {
    throw new AppsError('ENDPOINT_INVALID', '--model-endpoint must not contain credentials or a query string. Put the key in the OPENAI_API_KEY environment variable.');
  }
  const local = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(url.hostname);
  if (url.protocol === 'http:' && !local) {
    throw new AppsError('ENDPOINT_INSECURE', 'A model endpoint outside this computer must use https.');
  }
  // A container cannot reach the host through "localhost", so name the host gateway instead.
  if (local) url.hostname = 'host.docker.internal';
  return { url: url.toString().replace(/\/$/, ''), viaHostGateway: local };
}

/** Optional --min-vram: raise the GPU memory floor for a heavier workload (for example a video workflow). */
export function validateMinVram(value, template) {
  if (value === undefined || value === null) return null;
  if (template.resources.gpu === 'none') throw new AppsError('MIN_VRAM_NOT_SUPPORTED', `${template.name} does not use a GPU, so --min-vram does not apply.`);
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 80) throw new AppsError('MIN_VRAM_INVALID', '--min-vram must be a whole number of GB between 1 and 80.');
  return n;
}

/** Compare dotted driver versions numerically (560.35.03 >= 525.60). */
export function driverAtLeast(actual, minimum) {
  const a = String(actual ?? '').split('.').map((x) => parseInt(x, 10) || 0);
  const m = String(minimum ?? '').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(a.length, m.length); i++) {
    if ((a[i] ?? 0) !== (m[i] ?? 0)) return (a[i] ?? 0) > (m[i] ?? 0);
  }
  return true;
}

export function validatePort(port, fallback) {
  if (port === undefined || port === null) return fallback;
  const n = Number(port);
  if (!Number.isInteger(n) || n < 1024 || n > 65535) {
    throw new AppsError('PORT_INVALID', '--port must be a number between 1024 and 65535.');
  }
  return n;
}

/** Mounts are never added silently: each one must be absolute, outside system paths, and approved by the user. */
export function validateMounts(template, mounts) {
  if (!mounts.length) return [];
  if (!template.allowMounts) {
    throw new AppsError('MOUNT_NOT_SUPPORTED', `${template.name} does not accept host folders. Remove --mount.`);
  }
  return mounts.map((spec) => {
    const [host, container, mode = 'ro', ...extra] = String(spec).split(':');
    if (!host || !container || extra.length || !['ro', 'rw'].includes(mode)) {
      throw new AppsError('MOUNT_INVALID', `Mount "${spec}" must look like /host/path:/container/path or /host/path:/container/path:rw.`);
    }
    const clean = normalize(host).replace(/\/+$/, '') || '/';
    let isFile = false;
    try { isFile = statSync(clean).isFile(); } catch { /* a missing path is reported by Docker */ }
    if (isFile) {
      throw new AppsError('MOUNT_IS_FILE', `${clean} is a file. Mount its folder instead: a single mounted file breaks databases that use write-ahead logging.`);
    }
    if (!isAbsolute(clean) || !isAbsolute(container)) {
      throw new AppsError('MOUNT_INVALID', `Mount "${spec}" must use absolute paths.`);
    }
    if (FORBIDDEN_MOUNT_SOURCES.includes(clean) || clean.includes('docker.sock')) {
      throw new AppsError('MOUNT_FORBIDDEN', `Mounting ${clean} is not allowed. It would give the app access to the host system.`);
    }
    return { host: clean, container, mode };
  });
}

/** Names of setup fields the user approved, validated against the template's approval-gated fields. */
export function validateApprovals(template, approved) {
  const gated = new Set(template.setup.filter((s) => s.approval).map((s) => s.env));
  for (const name of approved) {
    if (!gated.has(name)) {
      throw new AppsError('APPROVAL_INVALID', `${template.name} has no credential named ${name} to approve.`);
    }
  }
  return approved;
}

/**
 * Validate a local deployment against the template and the host. `host` = { docker: {available, error?},
 * gpu: {available, count, maxVramGb}, env }.
 */
export function resolveLocalPlan(template, opts, host) {
  assertEnabled(template);
  if (!template.targets.local.supported) {
    throw new AppsError('LOCAL_UNSUPPORTED', template.targets.local.reason || `${template.name} cannot run locally.`);
  }
  if (!host.docker?.available) {
    throw new AppsError('DOCKER_MISSING', `Docker is not available${host.docker?.error ? ` (${host.docker.error})` : ''}. Install Docker and start it, then run the command again. Nothing was started.`);
  }
  const model = validateModel(template, opts.model);
  const warnings = [];
  const gpuMode = template.resources.gpu;
  let useGpu = false;
  if (gpuMode === 'required') {
    if (!host.gpu?.available) {
      const other = host.gpu?.vendor === 'amd' ? ' An AMD GPU was found, but these images need NVIDIA.' : '';
      throw new AppsError('GPU_MISSING', `${template.name} needs an NVIDIA GPU, and none was found on this computer.${other} Install the NVIDIA driver and container toolkit, or use --target cloud where supported. Nothing was started.`);
    }
    const floor = Math.max(template.resources.minVramGb, validateMinVram(opts.minVram, template) ?? 0);
    if (host.gpu.maxVramGb && host.gpu.maxVramGb < floor) {
      const cloudHint = template.targets.cloud.supported ? ` A larger cloud GPU can run it: badgr apps deploy ${template.id} --target cloud --min-vram ${floor}` : '';
      throw new AppsError('GPU_TOO_SMALL', `${template.name} needs at least ${floor} GB of GPU memory here. The largest GPU has ${host.gpu.maxVramGb} GB.${cloudHint}`);
    }
    // A driver older than the image's CUDA build is the usual reason a GPU is "not detected" after an update.
    const min = template.resources.minDriverVersion;
    if (min && host.gpu.driverVersion && !driverAtLeast(host.gpu.driverVersion, min)) {
      throw new AppsError('DRIVER_TOO_OLD', `The NVIDIA driver here is ${host.gpu.driverVersion}. ${template.name} (${template.version}) needs ${min} or newer. Update the driver, or use --target cloud where supported. Nothing was started.`);
    }
    // Free memory, not total: another process (including another Badgr app) may already be using the card.
    if (Number.isFinite(host.gpu.freeVramGb) && host.gpu.freeVramGb < floor) {
      throw new AppsError('GPU_BUSY', `${template.name} needs ${floor} GB of free GPU memory. Only ${host.gpu.freeVramGb} GB is free because something else is using the GPU. Stop it first (for example: badgr apps list, then badgr apps stop <id>). Nothing was started.`);
    }
    useGpu = true;
  } else if (gpuMode === 'optional') {
    useGpu = Boolean(host.gpu?.available);
    if (useGpu && Number.isFinite(host.gpu.freeVramGb) && host.gpu.freeVramGb < template.resources.minVramGb) {
      useGpu = false;
      warnings.push(`Only ${host.gpu.freeVramGb} GB of GPU memory is free, so ${template.name} will use the CPU. Stop other GPU apps to use the GPU.`);
    }
    if (!useGpu && !warnings.length) warnings.push(`${template.name} will run on the CPU because no NVIDIA GPU was found. Responses will be slow.`);
  }
  validateMinVram(opts.minVram, template);
  if (model && template.model.kind === 'required') {
    const need = estimateVramGb(model);
    if (need === null) {
      warnings.push(`Could not tell how much GPU memory ${model} needs from its name. If it does not start, choose a smaller model.`);
    } else if (host.gpu?.maxVramGb && need > host.gpu.maxVramGb) {
      throw new AppsError('MODEL_TOO_LARGE', `${model} needs about ${need} GB of GPU memory. The largest GPU here has ${host.gpu.maxVramGb} GB. Choose a smaller or quantized model.`);
    }
  }

  const env = { ...template.env };
  const hostSecrets = [];
  const extraHosts = [];
  for (const field of template.setup) {
    if (field.source === 'flag:--model-endpoint') {
      if (!opts.modelEndpoint) {
        throw new AppsError('SETUP_REQUIRED', `${template.name} needs --model-endpoint <url> so it knows which model server to use. Nothing was started.`);
      }
      const ep = validateModelEndpoint(opts.modelEndpoint);
      env[field.env] = ep.url;
      if (ep.viaHostGateway) extraHosts.push('host.docker.internal:host-gateway');
      continue;
    }
    if (field.approval && !opts.approveCredentials.includes(field.env)) continue;
    const value = host.env?.[field.env];
    if (value) hostSecrets.push({ env: field.env, value });
    else if (field.required) {
      throw new AppsError('SETUP_REQUIRED', `${template.name} needs ${field.env}. Export it in your shell first (it is read from the environment, never from the command line).`);
    }
  }
  validateApprovals(template, opts.approveCredentials);

  return {
    target: 'local',
    app: template.id,
    model,
    useGpu,
    hostPort: validatePort(opts.port, template.runtime.port),
    containerPort: template.runtime.port,
    env,
    hostSecrets,
    extraHosts,
    mounts: validateMounts(template, opts.mounts),
    warnings,
  };
}

/** Validate a cloud deployment. Everything here runs before any request that could create billable resources. */
export function resolveCloudPlan(template, opts) {
  assertEnabled(template);
  const cloud = template.targets.cloud;
  if (!cloud.supported) {
    throw new AppsError('CLOUD_UNSUPPORTED', `${template.name} is not available on Badgr cloud. ${cloud.reason} Nothing was started and nothing was charged.`);
  }
  if (cloud.compute !== 'gpu') {
    throw new AppsError('CLOUD_UNSUPPORTED', `${template.name} needs cloud capacity that is not offered. Nothing was started and nothing was charged.`);
  }
  if (opts.mounts.length) throw new AppsError('MOUNT_NOT_SUPPORTED', 'Host folders are only available with --target local.');
  if (opts.modelEndpoint) throw new AppsError('ENDPOINT_NOT_SUPPORTED', `${template.name} does not take --model-endpoint.`);
  const model = validateModel(template, opts.model);
  if (template.id === 'ollama' && !model) {
    throw new AppsError('MODEL_REQUIRED', 'Ollama on Badgr cloud needs --model <tag>, for example: badgr apps deploy ollama --target cloud --model qwen3:8b');
  }
  const hostSecrets = [];
  for (const field of template.setup) {
    const value = opts.env?.[field.env];
    if (value && !field.approval) hostSecrets.push({ env: field.env, value });
  }
  return { target: 'cloud', app: template.id, model, hostSecrets, minVram: validateMinVram(opts.minVram, template), estimatedVramGb: model ? estimateVramGb(model) : null };
}

function assertEnabled(template) {
  if (!template.enabled) throw new AppsError('TEMPLATE_DISABLED', template.disabledReason || `${template.name} is disabled.`);
}

/**
 * Hide credentials in text before it is shown. The shared GPU Doctor redactor covers tokens, bearer headers,
 * key=value pairs, URL credentials and home paths. This adds Badgr endpoint keys and the exact secret values of
 * this app.
 */
export function redactText(text, secrets = []) {
  let out = String(text ?? '');
  for (const s of secrets) {
    if (typeof s === 'string' && s.length >= 6) out = out.split(s).join('***');
  }
  out = out.replace(/\bbge_[A-Za-z0-9_-]{8,}\b/g, '***');
  return out.split('\n').map(redactLine).join('\n');
}

/** A short, actionable "likely cause" for failed-start logs, from the shared GPU Doctor classifier. */
export function diagnoseLogs(text) {
  const c = classifyLog(String(text ?? ''));
  if (!c.matched) return '';
  return `Likely cause: ${c.label}. Try: ${c.fixes.slice(0, 3).join('; ')}.`;
}

/** Env map for display/logging with every secret-named value hidden. */
export function redactEnv(env) {
  return Object.fromEntries(Object.entries(env ?? {}).map(([k, v]) => [k, SECRET_NAME.test(k) ? '***' : v]));
}

