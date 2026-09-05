import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync } from 'fs';
import { join } from 'path';
import { CONFIG_DIR } from './config.js';

export const CREDENTIALS_FILE = join(CONFIG_DIR, 'credentials.json');

// Env var each provider's credential is exposed under inside the launch VM.
export const PROVIDER_ENV_KEYS = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  // Command Code is a single hosted account (bundled model catalog), not an
  // OpenAI-compatible swap target — verified live: `COMMAND_CODE_API_KEY`
  // read directly from env, no login step (see
  // images/badgr-agent-commandcode/badgr-commandcode-run). Fixed credential
  // like anthropic/openai, not part of the BYOK lane below.
  commandcode: 'COMMAND_CODE_API_KEY',
  // OpenAI-compatible BYOK lanes for `badgr launch cline --provider <name>`
  // (see MODEL_PROVIDERS below) — the cline agent image only ever reads
  // OPENAI_API_KEY/OPENAI_BASE_URL/MODEL (images/badgr-agent-cline/
  // badgr-cline-run), regardless of which upstream provider the key
  // actually belongs to.
  openrouter: 'OPENAI_API_KEY',
  deepseek: 'OPENAI_API_KEY',
  glm: 'OPENAI_API_KEY',
  custom: 'OPENAI_API_KEY',
};

export const KNOWN_PROVIDERS = Object.keys(PROVIDER_ENV_KEYS);

// `badgr launch cline --provider <name> --model <id> [--base-url <url>]` —
// BYOK / OpenAI-compatible model selection. `custom` has no default base
// URL: it must always be supplied explicitly, since there is nothing sane
// to default it to. Every other entry's defaultBaseUrl is overridable with
// an explicit --base-url too (e.g. a company-hosted DeepSeek-compatible
// gateway).
export const MODEL_PROVIDERS = {
  openrouter: { label: 'OpenRouter', defaultBaseUrl: 'https://openrouter.ai/api/v1' },
  deepseek: { label: 'DeepSeek', defaultBaseUrl: 'https://api.deepseek.com/v1' },
  glm: { label: 'GLM (Zhipu)', defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4' },
  custom: { label: 'Custom (OpenAI-compatible)', defaultBaseUrl: null },
};

export const KNOWN_MODEL_PROVIDERS = Object.keys(MODEL_PROVIDERS);

// Which env vars each API kind expects inside the agent container.
// `claude` uses the Anthropic SDK (ANTHROPIC_*); `cline` and `codex` use the
// OpenAI SDK (OPENAI_*). `model` is always 'MODEL' — every agent wrapper
// reads that env var and maps it to its own --model flag.
export const ENV_KEYS_FOR_API_KIND = {
  openai:    { apiKey: 'OPENAI_API_KEY',    baseUrl: 'OPENAI_BASE_URL',    model: 'MODEL' },
  anthropic: { apiKey: 'ANTHROPIC_API_KEY', baseUrl: 'ANTHROPIC_BASE_URL', model: 'MODEL' },
};

/**
 * Credential storage for `badgr connect <provider>`. This is a local file
 * under ~/.badgr with owner-only permissions (chmod 600) — not the
 * platform's real OS keychain (macOS Keychain / libsecret / Windows
 * Credential Manager), since that needs a native module this CLI doesn't
 * depend on yet. Documented as such; do not claim OS-keychain storage.
 */
function readStore() {
  if (!existsSync(CREDENTIALS_FILE)) return {};
  try {
    return JSON.parse(readFileSync(CREDENTIALS_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function writeStore(store) {
  mkdirSync(CONFIG_DIR, { recursive: true });
  // mode: 0o600 on writeFileSync itself sets permissions atomically at
  // creation — passing it here (not just the chmodSync below) closes a
  // brief window where a freshly-created file would otherwise sit at the
  // default (world-readable) mode until the chmod call caught up.
  writeFileSync(CREDENTIALS_FILE, JSON.stringify(store, null, 2), { mode: 0o600 });
  try {
    chmodSync(CREDENTIALS_FILE, 0o600);
  } catch {
    // best-effort — not all filesystems support chmod (e.g. some Windows setups)
  }
}

export function getCredential(provider) {
  return readStore()[provider] ?? null;
}

export function setCredential(provider, value) {
  const store = readStore();
  store[provider] = value;
  writeStore(store);
}

export function removeCredential(provider) {
  const store = readStore();
  if (!(provider in store)) return false;
  delete store[provider];
  writeStore(store);
  return true;
}

export function listCredentials() {
  return Object.keys(readStore());
}
