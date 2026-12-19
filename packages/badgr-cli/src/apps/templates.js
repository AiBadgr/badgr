/**
 * Badgr Apps: the seven version-pinned application templates.
 *
 * A template is data, never code: one record per supported open-source application, shared by the local Docker
 * target and the cloud (existing Serve) target. Adding an app is a new record here, not a new deployment path.
 *
 * Rules enforced by `validateTemplate` (and by tests/apps-templates.test.js for all seven records):
 *  - the image is pinned by sha256 digest, so a moved tag cannot change what runs;
 *  - a target advertised as supported must have a stated, checkable requirement;
 *  - cloud is advertised only where the existing hosted Serve path can really run the app (GPU, no customer
 *    persistent volume), and only when the licence allows commercial hosting;
 *  - an app whose launch contract is not verified is `enabled: false` and refuses to deploy.
 *
 * Image digests were resolved from the public registries (manifest list digest) when this file was written.
 */

// Same shape the backend accepts for pinned app images (backend/video_studio.py, _DIGEST_PINNED).
import { TEMPLATE_MAP } from '../catalog.js';

// ComfyUI is already defined once for `badgr serve template comfyui`: its image, port, health path and memory floor
// are read from there, not copied. (An unpinned COMFYUI_IMAGE override makes this template fail validation, so it
// never runs: see validateTemplate and the check in `badgr apps deploy`.)
const CATALOG_COMFYUI = TEMPLATE_MAP.comfyui;

export const DIGEST_PINNED = /^[a-z0-9][a-z0-9.:/_-]*(:[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$/;

export const TARGETS = Object.freeze(['local', 'cloud']);
export const APP_IDS = Object.freeze(['comfyui', 'openclaw', 'hermes', 'vllm', 'ollama', 'openhands', 'open-webui']);

const COMMERCIAL_HOSTING = Object.freeze(['allowed', 'review']);

export const TEMPLATES = Object.freeze({
  comfyui: {
    id: 'comfyui',
    name: 'ComfyUI',
    description: 'Node-based image generation. The original ComfyUI web interface.',
    source: { repo: 'Comfy-Org/ComfyUI', url: 'https://github.com/Comfy-Org/ComfyUI', license: 'GPL-3.0', commercialHosting: 'allowed' },
    version: 'cu126-megapak',
    image: CATALOG_COMFYUI.image,
    resources: { cpu: 4, memoryGb: 16, gpu: 'required', minVramGb: CATALOG_COMFYUI.min_vram_gb, minDriverVersion: '525.60', diskGb: 60 },
    runtime: { port: CATALOG_COMFYUI.port, command: null, readiness: { kind: 'http', path: CATALOG_COMFYUI.health_path }, startupTimeoutMinutes: 20 },
    auth: { local: 'localhost-only', cloud: 'badgr-endpoint-key' },
    persistence: [{ name: 'data', path: '/root' }],
    // Model downloads land here, inside the persistent volume, so they survive restarts and never depend on the host's OS paths.
    modelsDir: '/root/ComfyUI/models',
    env: {},
    setup: [],
    secrets: [],
    targets: {
      local: { supported: true, gpu: 'required' },
      cloud: { supported: false, reason: 'A hosted ComfyUI app would be a persistent public endpoint with no authentication (ComfyUI has none and the endpoint carries no key). Run it locally with: badgr apps deploy comfyui --target local. Finite workflow runs still work on Badgr cloud: badgr comfyui run <workflow.json>' },
    },
    model: { kind: 'none' },
    customNodes: 'bundled-only',
    lifecycle: { stop: 'docker stop; data volume kept', start: 'docker start; reuses the data volume', teardown: 'container removed; data volume kept unless --delete-data is confirmed' },
    enabled: true,
  },

  openclaw: {
    id: 'openclaw',
    name: 'OpenClaw',
    description: 'Private persistent agent gateway with token authentication.',
    source: { repo: 'openclaw/openclaw', url: 'https://github.com/openclaw/openclaw', license: 'MIT', commercialHosting: 'allowed' },
    version: 'digest-pinned',
    image: 'ghcr.io/openclaw/openclaw@sha256:e73f689d663567f0fe3c5a85c54beb3e102dc21f0814bf375e9039ee2d2df51b',
    resources: { cpu: 2, memoryGb: 4, gpu: 'none', diskGb: 10 },
    runtime: {
      port: 18789,
      command: ['node', 'dist/index.js', 'gateway', '--bind', 'lan', '--port', '18789'],
      readiness: { kind: 'http', path: '/', acceptAnyStatus: true },
      startupTimeoutMinutes: 5,
    },
    auth: { local: 'gateway-token', cloud: null },
    persistence: [{ name: 'config', path: '/home/node/.openclaw' }],
    env: { HOME: '/home/node' },
    setup: [],
    secrets: [{ env: 'OPENCLAW_GATEWAY_TOKEN', generate: true, description: 'Gateway access token' }],
    targets: {
      local: { supported: true, gpu: 'none' },
      cloud: { supported: false, reason: 'Hosted apps have no customer persistent storage, and OpenClaw must keep its sessions, configuration and workspace. Run it locally with: badgr apps deploy openclaw --target local' },
    },
    model: { kind: 'none' },
    lifecycle: { stop: 'docker stop; sessions and workspace kept', start: 'docker start; reuses the config volume', teardown: 'container removed; data volume kept unless --delete-data is confirmed' },
    enabled: true,
  },

  hermes: {
    id: 'hermes',
    name: 'Hermes Agent',
    description: 'Persistent agent runtime with memory and workspace, and its web dashboard behind a sign-in.',
    source: { repo: 'NousResearch/hermes-agent', url: 'https://github.com/NousResearch/hermes-agent', license: 'MIT', commercialHosting: 'allowed' },
    version: 'digest-pinned',
    image: 'nousresearch/hermes-agent@sha256:276d44685c65c0cb2a25f190b63c65c8906f9dc76486fb1c05ae71b5826bda08',
    resources: { cpu: 2, memoryGb: 4, gpu: 'none', diskGb: 15 },
    // Contract read from the real image: s6-supervised, the dashboard service is switched on by HERMES_DASHBOARD and
    // listens on 9119, its sign-in gate fails closed without a username and password, state lives in HERMES_HOME
    // (/opt/data, a declared volume), and the main program must stay alive for the supervisor to keep running.
    runtime: {
      port: 9119,
      command: ['sleep', 'infinity'],
      readiness: { kind: 'http', path: '/login' },
      startupTimeoutMinutes: 5,
    },
    // The image runs its own process supervisor and refuses to supervise under `docker run --init`.
    init: false,
    auth: { local: 'dashboard-sign-in', cloud: null },
    loginUser: 'admin',
    persistence: [{ name: 'data', path: '/opt/data' }],
    env: { HERMES_DASHBOARD: '1', HERMES_DASHBOARD_PORT: '9119', HERMES_DASHBOARD_BASIC_AUTH_USERNAME: 'admin' },
    setup: [],
    secrets: [{ env: 'HERMES_DASHBOARD_BASIC_AUTH_PASSWORD', generate: true, description: 'Dashboard sign-in password' }],
    targets: {
      local: { supported: true, gpu: 'none' },
      cloud: { supported: false, reason: 'Hosted apps have no customer persistent storage, and Hermes Agent must keep its memory, configuration and workspace. Run it locally with: badgr launch hermes' },
    },
    model: { kind: 'none' },
    lifecycle: { stop: 'docker stop; memory and workspace kept', start: 'docker start; reuses the data volume', teardown: 'container removed; data volume kept unless --delete-data is confirmed' },
    enabled: true,
  },

  vllm: {
    id: 'vllm',
    name: 'vLLM',
    description: 'OpenAI-compatible model server. Requires an explicit model id and an NVIDIA GPU.',
    source: { repo: 'vllm-project/vllm', url: 'https://github.com/vllm-project/vllm', license: 'Apache-2.0', commercialHosting: 'allowed' },
    version: 'v0.9.2',
    image: 'vllm/vllm-openai:v0.9.2@sha256:37cd5bd18d220a0f4c70401ce1d4a0cc588fbfe03cc210579428f2c47e6eac33',
    resources: { cpu: 4, memoryGb: 16, gpu: 'required', minVramGb: 16, minDriverVersion: '525.60', diskGb: 50 },
    runtime: {
      port: 8000,
      // The image entrypoint is the OpenAI API server; these are its arguments. `{model}` is filled in. The bearer
      // key is read by vLLM from the VLLM_API_KEY environment variable, so it never appears in a command line.
      command: ['--model', '{model}', '--host', '0.0.0.0', '--port', '8000'],
      readiness: { kind: 'vllm-inference', path: '/health' },
      startupTimeoutMinutes: 30,
    },
    auth: { local: 'api-key', cloud: 'badgr-endpoint-key' },
    persistence: [{ name: 'hf-cache', path: '/root/.cache/huggingface' }],
    env: {},
    setup: [{ env: 'HF_TOKEN', required: false, secret: true, source: 'host-env', description: 'Hugging Face token, only for gated models' }],
    secrets: [{ env: 'VLLM_API_KEY', generate: true, description: 'Bearer key for the OpenAI-compatible endpoint' }],
    targets: {
      local: { supported: true, gpu: 'required' },
      cloud: { supported: true, compute: 'gpu' },
    },
    model: { kind: 'required', format: 'huggingface', example: 'Qwen/Qwen2.5-7B-Instruct' },
    lifecycle: { stop: 'docker stop; model cache kept', start: 'docker start; reuses the cache volume', teardown: 'container removed; cache volume kept unless --delete-data is confirmed' },
    enabled: true,
  },

  ollama: {
    id: 'ollama',
    name: 'Ollama',
    description: 'Local model runner with a simple API. Uses an NVIDIA GPU when present, otherwise the CPU.',
    source: { repo: 'ollama/ollama', url: 'https://github.com/ollama/ollama', license: 'MIT', commercialHosting: 'allowed' },
    version: '0.9.6',
    image: 'ollama/ollama:0.9.6@sha256:f478761c18fea69b1624e095bce0f8aab06825d09ccabcd0f88828db0df185ce',
    resources: { cpu: 4, memoryGb: 8, gpu: 'optional', minVramGb: 8, diskGb: 40 },
    runtime: { port: 11434, command: null, readiness: { kind: 'http', path: '/api/version' }, startupTimeoutMinutes: 10 },
    auth: { local: 'localhost-only', cloud: 'badgr-endpoint-key' },
    persistence: [{ name: 'models', path: '/root/.ollama' }],
    env: { OLLAMA_HOST: '0.0.0.0:11434' },
    setup: [],
    secrets: [],
    targets: {
      local: { supported: true, gpu: 'optional' },
      cloud: { supported: false, reason: 'Hosted Ollama is unavailable: Ollama has no authentication and its provider URL would be reachable without a key. Run it locally with: badgr apps deploy ollama --target local' },
    },
    model: { kind: 'optional', format: 'ollama-tag', example: 'qwen3:8b' },
    lifecycle: { stop: 'docker stop; downloaded models kept', start: 'docker start; reuses the models volume', teardown: 'container removed; models volume kept unless --delete-data is confirmed' },
    enabled: true,
  },

  openhands: {
    id: 'openhands',
    name: 'OpenHands',
    description: 'Coding agent in an isolated container. No Docker socket, no privileged mode.',
    source: { repo: 'OpenHands/OpenHands', url: 'https://github.com/OpenHands/OpenHands', license: 'MIT', commercialHosting: 'allowed' },
    version: '0.48',
    image: 'ghcr.io/all-hands-ai/openhands:0.48@sha256:9231c92861c68ae10f704ee6cae18880844632df82921fcf3b28b810a1be2697',
    resources: { cpu: 4, memoryGb: 8, gpu: 'none', diskGb: 20 },
    runtime: { port: 3000, command: null, readiness: { kind: 'http', path: '/', acceptAnyStatus: true }, startupTimeoutMinutes: 10 },
    auth: { local: 'localhost-only', cloud: null },
    persistence: [{ name: 'state', path: '/.openhands-state' }],
    // The app container is the sandbox: agent commands run inside it. The Docker socket is never mounted, so no
    // nested or host-level containers are possible.
    env: { RUNTIME: 'local', FILE_STORE: 'local', FILE_STORE_PATH: '/.openhands-state' },
    setup: [
      { env: 'GITHUB_TOKEN', required: false, secret: true, source: 'host-env', approval: true, description: 'Repository credential. Passed only after you approve it with --approve-credential GITHUB_TOKEN' },
    ],
    secrets: [],
    allowMounts: true,
    targets: {
      local: { supported: true, gpu: 'none' },
      cloud: { supported: false, reason: 'Hosted apps have no customer persistent storage, and OpenHands needs an authenticated browser session that hosted services do not provide. Run it locally with: badgr apps deploy openhands --target local' },
    },
    model: { kind: 'none' },
    lifecycle: { stop: 'docker stop; state kept', start: 'docker start; reuses the state volume', teardown: 'container removed; state volume kept unless --delete-data is confirmed' },
    enabled: true,
  },

  'open-webui': {
    id: 'open-webui',
    name: 'Open WebUI',
    description: 'Chat interface with accounts and history. Connects to a model endpoint you name.',
    source: { repo: 'open-webui/open-webui', url: 'https://github.com/open-webui/open-webui', license: 'BSD-3-Clause with branding clause', commercialHosting: 'review' },
    version: 'v0.6.18',
    image: 'ghcr.io/open-webui/open-webui:v0.6.18@sha256:ff87dd7605720f33411d87ed5550357b665cec4880378176f2f95bfe751f5e32',
    resources: { cpu: 2, memoryGb: 4, gpu: 'none', diskGb: 15 },
    runtime: { port: 8080, command: null, readiness: { kind: 'http', path: '/health' }, startupTimeoutMinutes: 10 },
    auth: { local: 'app-accounts', cloud: null },
    persistence: [{ name: 'data', path: '/app/backend/data' }],
    env: { WEBUI_AUTH: 'True', ENABLE_OLLAMA_API: 'False' },
    setup: [
      { env: 'OPENAI_API_BASE_URL', required: true, secret: false, source: 'flag:--model-endpoint', description: 'OpenAI-compatible model endpoint URL' },
      { env: 'OPENAI_API_KEY', required: false, secret: true, source: 'host-env', description: 'Key for the model endpoint' },
    ],
    secrets: [{ env: 'WEBUI_SECRET_KEY', generate: true, description: 'Session signing key' }],
    targets: {
      local: { supported: true, gpu: 'none' },
      cloud: { supported: false, reason: 'Hosted apps have no customer persistent storage, and Open WebUI must keep users, settings and chat history. Its licence also has a branding clause that needs review before commercial hosting. Run it locally with: badgr apps deploy open-webui --target local --model-endpoint <url>' },
    },
    model: { kind: 'endpoint' },
    lifecycle: { stop: 'docker stop; users and chats kept', start: 'docker start; reuses the data volume', teardown: 'container removed; data volume kept unless --delete-data is confirmed' },
    enabled: true,
  },
});

export function getTemplate(id) {
  const key = typeof id === 'string' ? id.trim().toLowerCase() : '';
  const alias = { openwebui: 'open-webui', 'hermes-agent': 'hermes' }[key] ?? key;
  return Object.prototype.hasOwnProperty.call(TEMPLATES, alias) ? TEMPLATES[alias] : null;
}

export function listTemplates() {
  return APP_IDS.map((id) => TEMPLATES[id]);
}

/** Returns a list of problems. Empty means the template is internally consistent and safe to offer. */
export function validateTemplate(t) {
  const problems = [];
  const need = (cond, msg) => { if (!cond) problems.push(msg); };
  need(t && typeof t === 'object', 'template must be an object');
  if (!t || typeof t !== 'object') return problems;
  const where = t.id || '(no id)';
  need(APP_IDS.includes(t.id), `${where}: unknown app id`);
  need(t.source?.repo && t.source?.url && t.source?.license, `${where}: source repository and licence are required`);
  need(COMMERCIAL_HOSTING.includes(t.source?.commercialHosting), `${where}: commercialHosting must be one of ${COMMERCIAL_HOSTING.join(', ')}`);
  need(typeof t.version === 'string' && t.version.length > 0, `${where}: pinned version is required`);
  need(typeof t.image === 'string' && DIGEST_PINNED.test(t.image), `${where}: image must be pinned by sha256 digest`);
  const r = t.resources;
  need(r && Number.isFinite(r.cpu) && Number.isFinite(r.memoryGb) && ['none', 'optional', 'required'].includes(r.gpu), `${where}: resources need cpu, memoryGb and gpu (none|optional|required)`);
  if (r && r.gpu === 'required') need(/^\d+(\.\d+)*$/.test(r.minDriverVersion ?? ''), `${where}: required-GPU apps must state minDriverVersion`);
  if (r && r.gpu !== 'none') need(Number.isFinite(r.minVramGb), `${where}: GPU apps must state minVramGb`);
  // State must be a directory. A single mounted file (for example a SQLite database) breaks write-ahead logging.
  for (const p of t.persistence ?? []) {
    need(typeof p.path === 'string' && p.path.startsWith('/') && !/\.(db|sqlite3?|sqlite-wal|json|lock)$/i.test(p.path), `${where}: persistent path ${p.path} must be a directory, not a file`);
  }
  if (t.modelsDir) need((t.persistence ?? []).some((p) => t.modelsDir === p.path || t.modelsDir.startsWith(`${p.path}/`)), `${where}: modelsDir must be inside a persistent path`);
  // Prebuilt only: nothing is compiled or installed on the customer's machine at start.
  need(!('build' in t) && !('install' in t), `${where}: templates must use a prebuilt image, not a build or install step`);
  need(t.init === undefined || typeof t.init === 'boolean', `${where}: init must be true or false`);
  need(!(t.runtime?.command ?? []).some((c) => /\b(npm|pnpm|yarn|pip3?|apt(-get)?|make|cargo)\b/.test(c)), `${where}: the startup command must not install or build anything`);
  need(t.targets && t.targets.local && t.targets.cloud, `${where}: both targets must be described`);
  need(Array.isArray(t.persistence) && Array.isArray(t.setup) && Array.isArray(t.secrets), `${where}: persistence, setup and secrets must be lists`);
  need(t.lifecycle?.stop && t.lifecycle?.start && t.lifecycle?.teardown, `${where}: stop, start and teardown behaviour must be stated`);

  const anyTarget = t.targets?.local?.supported || t.targets?.cloud?.supported;
  if (t.enabled) {
    need(Number.isInteger(t.runtime?.port), `${where}: an enabled app needs a port`);
    need(t.runtime?.readiness?.path, `${where}: an enabled app needs a readiness check`);
    need(anyTarget, `${where}: an enabled app must support at least one target`);
    need(t.persistence.length > 0, `${where}: an enabled app must declare persistent storage paths`);
    need(t.auth?.local, `${where}: an enabled app must declare how local access is protected`);
  } else {
    need(t.disabledReason, `${where}: a disabled app must say why`);
    need(!anyTarget, `${where}: a disabled app must not advertise a supported target`);
  }

  const cloud = t.targets?.cloud;
  if (cloud?.supported) {
    need(cloud.compute === 'gpu', `${where}: cloud is only offered on GPU capacity`);
    need(t.auth?.cloud, `${where}: cloud needs an authentication mode`);
    need(t.source?.commercialHosting === 'allowed', `${where}: cloud needs a licence that allows commercial hosting`);
    need(r?.gpu !== 'none', `${where}: cloud hosting is only offered for GPU apps`);
  } else if (cloud) {
    need(cloud.reason, `${where}: an unsupported cloud target must explain why`);
  }
  if (t.targets?.local && !t.targets.local.supported) need(t.targets.local.reason, `${where}: an unsupported local target must explain why`);
  for (const s of t.secrets) need(s.env && s.generate === true, `${where}: secrets must be generated, never hardcoded`);
  for (const s of t.setup) need(s.env && typeof s.required === 'boolean', `${where}: setup field ${s.env || '?'} needs an env name and required flag`);
  need(!JSON.stringify(t.env ?? {}).match(/(sk-|bge_|ghp_|hf_[A-Za-z0-9]{10})/), `${where}: no credentials may appear in a template`);
  return problems;
}
