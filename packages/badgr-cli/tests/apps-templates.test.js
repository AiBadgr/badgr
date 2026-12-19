import { describe, it, expect } from 'vitest';
import { APP_IDS, DIGEST_PINNED, TEMPLATES, getTemplate, listTemplates, validateTemplate } from '../src/apps/templates.js';

describe('badgr apps templates', () => {
  it('defines exactly the seven locked apps', () => {
    expect([...APP_IDS].sort()).toEqual(['comfyui', 'hermes', 'ollama', 'open-webui', 'openclaw', 'openhands', 'vllm']);
    expect(listTemplates()).toHaveLength(7);
  });

  it.each(APP_IDS)('%s passes validation', (id) => {
    expect(validateTemplate(TEMPLATES[id])).toEqual([]);
  });

  it.each(APP_IDS)('%s image is pinned by digest and names its source and licence', (id) => {
    const t = TEMPLATES[id];
    expect(t.image).toMatch(DIGEST_PINNED);
    expect(t.source.repo).toMatch(/\//);
    expect(t.source.license).toBeTruthy();
  });

  it('only advertises cloud where hosted GPU Serve can run the app and the licence allows hosting', () => {
    const cloud = listTemplates().filter((t) => t.targets.cloud.supported).map((t) => t.id).sort();
    expect(cloud).toEqual(['vllm']);   // ComfyUI and Ollama have no endpoint authentication, so they are not hosted
    for (const t of listTemplates().filter((x) => x.targets.cloud.supported)) {
      expect(t.targets.cloud.compute).toBe('gpu');
      expect(t.source.commercialHosting).toBe('allowed');
    }
  });

  it('explains every unsupported cloud target', () => {
    for (const t of listTemplates().filter((x) => !x.targets.cloud.supported)) {
      expect(t.targets.cloud.reason.length).toBeGreaterThan(20);
    }
  });

  it('Hermes uses its own supervisor, a gated dashboard and a persistent data directory', () => {
    const h = TEMPLATES.hermes;
    expect(h.enabled).toBe(true);
    expect(h.init).toBe(false);
    expect(h.runtime.port).toBe(9119);
    expect(h.env.HERMES_DASHBOARD).toBe('1');
    expect(h.secrets.map((s) => s.env)).toContain('HERMES_DASHBOARD_BASIC_AUTH_PASSWORD');
    expect(h.persistence.map((p) => p.path)).toEqual(['/opt/data']);
    expect(h.targets.cloud.supported).toBe(false);
  });
  it('a template that cannot be verified is disabled, not launched', () => {
    const t = structuredClone(TEMPLATES.vllm);
    t.enabled = false; t.disabledReason = 'not verified'; t.targets.local.supported = false; t.targets.cloud.supported = false;
    t.targets.local.reason = 'x'; t.targets.cloud.reason = 'x';
    expect(validateTemplate(t)).toEqual([]);
  });

  it('vLLM needs an explicit model, GPU and a generated endpoint key', () => {
    const v = TEMPLATES.vllm;
    expect(v.model.kind).toBe('required');
    expect(v.resources.gpu).toBe('required');
    expect(v.secrets.map((s) => s.env)).toContain('VLLM_API_KEY');
    expect(JSON.stringify(v.runtime.command)).not.toMatch(/api-key/);
  });

  it('OpenHands never gets the Docker socket or privileged mode, and credentials need approval', () => {
    const o = TEMPLATES.openhands;
    const { description, ...config } = o;
    expect(description).toMatch(/No Docker socket/);
    expect(JSON.stringify(config)).not.toMatch(/docker\.sock|privileged/i);
    expect(o.env.RUNTIME).toBe('local');
    expect(o.setup.find((s) => s.env === 'GITHUB_TOKEN').approval).toBe(true);
  });

  it('Open WebUI requires auth, a model endpoint, and keeps users and chats', () => {
    const w = TEMPLATES['open-webui'];
    expect(w.env.WEBUI_AUTH).toBe('True');
    expect(w.setup.find((s) => s.env === 'OPENAI_API_BASE_URL').required).toBe(true);
    expect(w.persistence.map((p) => p.path)).toContain('/app/backend/data');
  });

  it('resolves aliases and rejects unknown apps', () => {
    expect(getTemplate('openwebui').id).toBe('open-webui');
    expect(getTemplate('Hermes-Agent').id).toBe('hermes');
    expect(getTemplate('someone/else-repo')).toBeNull();
    expect(getTemplate('__proto__')).toBeNull();
  });

  it('keeps customer-facing copy free of em dashes, provider names and phase labels', () => {
    const text = JSON.stringify(TEMPLATES);
    expect(text).not.toMatch(/—/);
    expect(text).not.toMatch(/runpod|vast\.ai|tensordock|salad|hetzner/i);
    expect(text).not.toMatch(/phase \d/i);
  });

  describe('validateTemplate rejects insecure or unverifiable definitions', () => {
    const base = () => structuredClone(TEMPLATES.vllm);
    it('unpinned image', () => {
      const t = base(); t.image = 'vllm/vllm-openai:latest';
      expect(validateTemplate(t).join()).toMatch(/pinned by sha256/);
    });
    it('cloud with a licence that needs review', () => {
      const t = base(); t.source.commercialHosting = 'review';
      expect(validateTemplate(t).join()).toMatch(/allows commercial hosting/);
    });
    it('cloud on CPU capacity', () => {
      const t = base(); t.targets.cloud.compute = 'cpu';
      expect(validateTemplate(t).join()).toMatch(/only offered on GPU/);
    });
    it('hardcoded credential', () => {
      const t = base(); t.env = { TOKEN: 'sk-abcdefghijklmnop' };
      expect(validateTemplate(t).join()).toMatch(/no credentials/);
    });
    it('hardcoded secret value instead of a generated one', () => {
      const t = base(); t.secrets = [{ env: 'X', generate: false }];
      expect(validateTemplate(t).join()).toMatch(/generated/);
    });
    it('disabled template that still advertises a target', () => {
      const t = base(); t.enabled = false; t.disabledReason = 'x';
      expect(validateTemplate(t).join()).toMatch(/must not advertise/);
    });
    it('app without stated persistence', () => {
      const t = base(); t.persistence = [];
      expect(validateTemplate(t).join()).toMatch(/persistent storage/);
    });
  });
});
