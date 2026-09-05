import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import { homedir } from 'os';
import { join, dirname } from 'path';

export const CONFIG_DIR = join(homedir(), '.badgr');
export const CONFIG_FILE = join(CONFIG_DIR, 'config.json');

export const DEFAULTS = {
  baseUrl: 'https://aibadgr.com/v1',
  defaultModel: 'meta-llama/Llama-3.1-8B-Instruct',
};

/** URLs that do not resolve or are superseded by aibadgr.com/v1 (nginx) */
const LEGACY_BASE_URLS = new Set([
  'https://api.badgr.ai/v1',
  'https://api.badgr.ai',
  'http://api.badgr.ai/v1',
  'http://api.badgr.ai',
  'https://api.aibadgr.com/v1',
  'https://api.aibadgr.com',
  'http://api.aibadgr.com/v1',
  'http://api.aibadgr.com',
]);

export function normalizeBaseUrl(url) {
  if (!url?.trim()) return DEFAULTS.baseUrl;
  const trimmed = url.trim().replace(/\/+$/, '');
  if (LEGACY_BASE_URLS.has(trimmed)) return DEFAULTS.baseUrl;
  return trimmed.endsWith('/v1') ? trimmed : `${trimmed}/v1`;
}

function applyEnvOverrides(config) {
  const envBase = process.env.BADGR_API_URL?.trim();
  if (envBase) config.baseUrl = normalizeBaseUrl(envBase);
  const envKey = process.env.BADGR_API_KEY?.trim();
  if (envKey) config.apiKey = envKey;
  return config;
}

export function loadConfig(configFile = CONFIG_FILE) {
  if (!existsSync(configFile)) {
    return applyEnvOverrides({ ...DEFAULTS });
  }
  try {
    const parsed = JSON.parse(readFileSync(configFile, 'utf8'));
    const previousBase = parsed.baseUrl;
    const config = applyEnvOverrides({
      ...DEFAULTS,
      ...parsed,
      baseUrl: normalizeBaseUrl(parsed.baseUrl ?? DEFAULTS.baseUrl),
    });
    if (
      configFile === CONFIG_FILE &&
      previousBase &&
      normalizeBaseUrl(previousBase) !== previousBase
    ) {
      const merged = { ...parsed, baseUrl: config.baseUrl };
      mkdirSync(dirname(configFile), { recursive: true });
      writeFileSync(configFile, JSON.stringify(merged, null, 2));
    }
    return config;
  } catch {
    return applyEnvOverrides({ ...DEFAULTS });
  }
}

export function saveConfig(updates, configFile = CONFIG_FILE) {
  const existing = loadConfig(configFile);
  const merged = { ...existing, ...updates };
  mkdirSync(dirname(configFile), { recursive: true });
  writeFileSync(configFile, JSON.stringify(merged, null, 2));
  return merged;
}

/**
 * The Badgr dashboard's web origin. A localhost API base (local dev
 * backend) maps to the local frontend dev server; every other API base
 * (including a self-hosted/custom one) still points at the production
 * dashboard, since that's the only place the dashboard is hosted today.
 */
export function webBaseUrl(config) {
  const base = normalizeBaseUrl(config?.baseUrl);
  if (/^https?:\/\/localhost(?::\d+)?\//.test(base)) return 'http://localhost:3000';
  return DEFAULTS.baseUrl.replace(/\/v1$/, '');
}

export function requireApiKey(config) {
  if (!config.apiKey) throw new Error('No API key configured. Run: badgr login');
  return config.apiKey;
}
