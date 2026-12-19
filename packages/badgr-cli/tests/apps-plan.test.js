import { describe, it, expect } from 'vitest';
import { TEMPLATES } from '../src/apps/templates.js';
import { AppsError, estimateVramGb, redactText, redactEnv, resolveCloudPlan, resolveLocalPlan, validateMounts, validateModelEndpoint } from '../src/apps/plan.js';

const dockerOk = { available: true, version: '29.0.0' };
const gpu24 = { available: true, count: 1, maxVramGb: 24 };
const noGpu = { available: false, count: 0, maxVramGb: 0 };
const base = { mounts: [], approveCredentials: [] };
const local = (id, opts = {}, host = {}) => resolveLocalPlan(TEMPLATES[id], { ...base, ...opts }, { docker: dockerOk, gpu: gpu24, env: {}, ...host });
const code = (fn) => { try { fn(); } catch (e) { expect(e).toBeInstanceOf(AppsError); return e.code; } return null; };

describe('local plan: host checks', () => {
  it('fails clearly when Docker is missing, before starting anything', () => {
    const e = (() => { try { local('ollama', {}, { docker: { available: false, error: 'the docker command was not found' } }); } catch (x) { return x; } })();
    expect(e.code).toBe('DOCKER_MISSING');
    expect(e.message).toMatch(/Nothing was started/);
  });

  it('fails when a GPU-required app has no GPU', () => {
    expect(code(() => local('comfyui', {}, { gpu: noGpu }))).toBe('GPU_MISSING');
    expect(code(() => local('vllm', { model: 'Qwen/Qwen2.5-7B-Instruct' }, { gpu: noGpu }))).toBe('GPU_MISSING');
  });

  it('fails when the GPU is smaller than the template floor', () => {
    expect(code(() => local('comfyui', {}, { gpu: { available: true, count: 1, maxVramGb: 8 } }))).toBe('GPU_TOO_SMALL');
  });

  it('runs Ollama on CPU with a warning when no GPU exists, and on GPU when one does', () => {
    const cpu = local('ollama', {}, { gpu: noGpu });
    expect(cpu.useGpu).toBe(false);
    expect(cpu.warnings.join()).toMatch(/CPU/);
    expect(local('ollama').useGpu).toBe(true);
  });

  it('CPU-only apps do not ask for a GPU', () => {
    expect(local('openclaw', {}, { gpu: noGpu }).useGpu).toBe(false);
  });

  it('refuses a model that cannot fit in the available GPU memory', () => {
    expect(code(() => local('vllm', { model: 'meta-llama/Llama-3.1-70B-Instruct' }))).toBe('MODEL_TOO_LARGE');
    expect(local('vllm', { model: 'Qwen/Qwen2.5-7B-Instruct' }).model).toBe('Qwen/Qwen2.5-7B-Instruct');
  });

  it('warns, but still plans, when the model size cannot be read from its name', () => {
    expect(local('vllm', { model: 'org/mystery-model' }).warnings.join()).toMatch(/Could not tell/);
  });

  it('refuses a disabled template', () => {
    const t = { ...TEMPLATES.ollama, enabled: false, disabledReason: 'not verified' };
    expect(code(() => resolveLocalPlan(t, base, { docker: dockerOk, gpu: gpu24, env: {} }))).toBe('TEMPLATE_DISABLED');
  });

  it('binds the default port and rejects bad ports', () => {
    expect(local('ollama').hostPort).toBe(11434);
    expect(local('ollama', { port: '12000' }).hostPort).toBe(12000);
    expect(code(() => local('ollama', { port: '80' }))).toBe('PORT_INVALID');
    expect(code(() => local('ollama', { port: 'abc' }))).toBe('PORT_INVALID');
  });
});

describe('model and setup validation', () => {
  it('vLLM requires an explicit, well-formed model id', () => {
    expect(code(() => local('vllm'))).toBe('MODEL_REQUIRED');
    expect(code(() => local('vllm', { model: 'not a model' }))).toBe('MODEL_INVALID');
    expect(code(() => local('vllm', { model: '../../etc/passwd' }))).toBe('MODEL_INVALID');
  });
  it('apps without a model reject --model', () => {
    expect(code(() => local('openclaw', { model: 'x/y' }))).toBe('MODEL_NOT_SUPPORTED');
  });
  it('Ollama accepts a tag and rejects junk', () => {
    expect(local('ollama', { model: 'qwen3:8b' }).model).toBe('qwen3:8b');
    expect(code(() => local('ollama', { model: 'bad tag;rm' }))).toBe('MODEL_INVALID');
  });
  it('Open WebUI needs an explicit model endpoint', () => {
    expect(code(() => local('open-webui'))).toBe('SETUP_REQUIRED');
  });
  it('Open WebUI endpoint: https accepted, remote http refused, localhost rewritten for the container', () => {
    expect(validateModelEndpoint('https://api.example.com/v1').url).toBe('https://api.example.com/v1');
    expect(code(() => validateModelEndpoint('http://203.0.113.5:8000/v1'))).toBe('ENDPOINT_INSECURE');
    expect(code(() => validateModelEndpoint('ftp://x'))).toBe('ENDPOINT_INVALID');
    expect(code(() => validateModelEndpoint('https://user:pw@api.example.com'))).toBe('ENDPOINT_INVALID');
    const p = local('open-webui', { modelEndpoint: 'http://localhost:11434/v1' });
    expect(p.env.OPENAI_API_BASE_URL).toBe('http://host.docker.internal:11434/v1');
    expect(p.extraHosts).toEqual(['host.docker.internal:host-gateway']);
  });
  it('reads credentials from the environment, never from flags', () => {
    const p = local('open-webui', { modelEndpoint: 'https://api.example.com/v1' }, { env: { OPENAI_API_KEY: 'sk-secretsecretsecret' } });
    expect(p.hostSecrets).toEqual([{ env: 'OPENAI_API_KEY', value: 'sk-secretsecretsecret' }]);
    expect(JSON.stringify(p.env)).not.toMatch(/sk-secret/);
  });
  it('OpenHands passes a repository credential only when approved', () => {
    const env = { GITHUB_TOKEN: 'ghp_abcdefghijklmnopqrstuvwxyz' };
    expect(local('openhands', {}, { env }).hostSecrets).toEqual([]);
    expect(local('openhands', { approveCredentials: ['GITHUB_TOKEN'] }, { env }).hostSecrets).toHaveLength(1);
    expect(code(() => local('openhands', { approveCredentials: ['AWS_SECRET'] }, { env }))).toBe('APPROVAL_INVALID');
  });
});

describe('mount validation', () => {
  const oh = TEMPLATES.openhands;
  it('accepts an absolute project folder, read only by default', () => {
    expect(validateMounts(oh, ['/home/me/project:/workspace'])).toEqual([{ host: '/home/me/project', container: '/workspace', mode: 'ro' }]);
    expect(validateMounts(oh, ['/home/me/project:/workspace:rw'])[0].mode).toBe('rw');
  });
  it.each(['/:/x', '/etc:/x', '/var/run/docker.sock:/var/run/docker.sock', '/root:/r', '/home/me/../../etc:/x'])('refuses system path %s', (m) => {
    expect(['MOUNT_FORBIDDEN', 'MOUNT_INVALID']).toContain(code(() => validateMounts(oh, [m])));
  });
  it('refuses relative and malformed specs', () => {
    expect(code(() => validateMounts(oh, ['relative:/x']))).toBe('MOUNT_INVALID');
    expect(code(() => validateMounts(oh, ['/a']))).toBe('MOUNT_INVALID');
    expect(code(() => validateMounts(oh, ['/a:/b:wx']))).toBe('MOUNT_INVALID');
  });
  it('apps that do not accept folders refuse --mount', () => {
    expect(code(() => validateMounts(TEMPLATES.ollama, ['/a:/b']))).toBe('MOUNT_NOT_SUPPORTED');
  });
});

describe('cloud plan: capability gating before any spend', () => {
  const cloud = (id, opts = {}) => resolveCloudPlan(TEMPLATES[id], { ...base, ...opts });
  it('accepts vLLM, the only hosted app with endpoint authentication', () => {
    expect(cloud('vllm', { model: 'Qwen/Qwen2.5-7B-Instruct' }).model).toBe('Qwen/Qwen2.5-7B-Instruct');
  });
  it.each(['comfyui', 'ollama', 'openclaw', 'hermes', 'openhands', 'open-webui'])('%s on cloud fails with an actionable error and no charge', (id) => {
    let err; try { cloud(id); } catch (e) { err = e; }
    expect(err.code).toBe('CLOUD_UNSUPPORTED');
    expect(err.message).toMatch(/Nothing was started and nothing was charged/);
    expect(err.message).toMatch(/--target local|badgr launch/);
  });
  it('disabled template fails on cloud', () => {
    const t = { ...TEMPLATES.vllm, enabled: false, disabledReason: 'not verified' };
    expect(code(() => resolveCloudPlan(t, { ...base, model: 'Qwen/Qwen2.5-7B-Instruct' }))).toBe('TEMPLATE_DISABLED');
  });
  it('vLLM needs a model on cloud', () => {
    expect(code(() => cloud('vllm'))).toBe('MODEL_REQUIRED');
  });
  it('refuses host folders and model endpoints on cloud', () => {
    const v = { model: 'Qwen/Qwen2.5-7B-Instruct' };
    expect(code(() => cloud('vllm', { ...v, mounts: ['/a:/b'] }))).toBe('MOUNT_NOT_SUPPORTED');
    expect(code(() => cloud('vllm', { ...v, modelEndpoint: 'https://x.example.com' }))).toBe('ENDPOINT_NOT_SUPPORTED');
  });
});

describe('model memory estimate and redaction', () => {
  it('estimates from parameter count and quantization', () => {
    expect(estimateVramGb('Qwen/Qwen2.5-7B-Instruct')).toBe(17);
    expect(estimateVramGb('org/Llama-70B-AWQ')).toBe(49);
    expect(estimateVramGb('org/mystery')).toBeNull();
  });
  it('redacts key shapes, bearer headers, key=value pairs and known secret values', () => {
    const FAKE_SK = 'sk-' + 'abcdefghijklmnopqrst'; // built at runtime so the OSS secret scan does not flag this fixture
    const text = 'Authorization: Bearer abc123def456 api_key=zzzzzzzz token: qqqqqqqq key bge_abcdefghijklmnop ' + FAKE_SK + ' hf_abcdefghijklmnopqrstuv mine-secret-value';
    const out = redactText(text, ['mine-secret-value']);
    for (const leak of ['abc123def456', 'zzzzzzzz', 'qqqqqqqq', 'bge_abcdefghijklmnop', FAKE_SK, 'hf_abcdefghijklmnopqrstuv', 'mine-secret-value']) {
      expect(out).not.toContain(leak);
    }
  });
  it('redacts secret-named env values', () => {
    expect(redactEnv({ HF_TOKEN: 'x', PORT: '1', WEBUI_SECRET_KEY: 'y' })).toEqual({ HF_TOKEN: '***', PORT: '1', WEBUI_SECRET_KEY: '***' });
  });
});
