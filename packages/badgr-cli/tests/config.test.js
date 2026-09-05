import { describe, it, expect, afterEach } from 'vitest';
import { tmpdir } from 'os';
import { join } from 'path';
import { rmSync, existsSync } from 'fs';
import { loadConfig, saveConfig, requireApiKey, normalizeBaseUrl, DEFAULTS } from '../src/config.js';

const tmp = join(tmpdir(), `badgr-cli-test-${process.pid}`);
const testConfigFile = join(tmp, 'config.json');

afterEach(() => {
  if (existsSync(tmp)) rmSync(tmp, { recursive: true, force: true });
});

describe('loadConfig', () => {
  it('returns defaults when file does not exist', () => {
    const config = loadConfig('/nonexistent/path/config.json');
    expect(config.baseUrl).toBe(DEFAULTS.baseUrl);
    expect(config.defaultModel).toBe(DEFAULTS.defaultModel);
    expect(config.apiKey).toBeUndefined();
  });

  it('merges saved values with defaults', () => {
    saveConfig({ apiKey: 'sk-test' }, testConfigFile);
    const config = loadConfig(testConfigFile);
    expect(config.apiKey).toBe('sk-test');
    expect(config.baseUrl).toBe(DEFAULTS.baseUrl);
  });

  it('returns defaults on corrupt file', () => {
    import('fs').then(({ writeFileSync, mkdirSync }) => {
      mkdirSync(tmp, { recursive: true });
      writeFileSync(testConfigFile, '{ invalid json }');
    });
    const config = loadConfig(testConfigFile);
    expect(config.baseUrl).toBe(DEFAULTS.baseUrl);
  });
});

describe('saveConfig', () => {
  it('persists values and returns merged config', () => {
    const saved = saveConfig({ apiKey: 'sk-123' }, testConfigFile);
    expect(saved.apiKey).toBe('sk-123');
    expect(saved.baseUrl).toBe(DEFAULTS.baseUrl);
  });

  it('merges with existing values', () => {
    saveConfig({ apiKey: 'original' }, testConfigFile);
    saveConfig({ baseUrl: 'http://localhost:8000/v1' }, testConfigFile);
    const config = loadConfig(testConfigFile);
    expect(config.apiKey).toBe('original');
    expect(config.baseUrl).toBe('http://localhost:8000/v1');
  });

  it('creates missing directories', () => {
    const deepFile = join(tmp, 'deep', 'nested', 'config.json');
    saveConfig({ apiKey: 'deep' }, deepFile);
    expect(existsSync(deepFile)).toBe(true);
  });
});

describe('normalizeBaseUrl', () => {
  it('rewrites legacy api.badgr.ai to production host', () => {
    expect(normalizeBaseUrl('https://api.badgr.ai/v1')).toBe(DEFAULTS.baseUrl);
    expect(normalizeBaseUrl('https://api.badgr.ai')).toBe(DEFAULTS.baseUrl);
  });

  it('keeps production and localhost URLs', () => {
    expect(normalizeBaseUrl('https://api.aibadgr.com/v1')).toBe(DEFAULTS.baseUrl);
    expect(normalizeBaseUrl('http://localhost:8000/v1')).toBe('http://localhost:8000/v1');
  });
});

describe('loadConfig legacy migration', () => {
  it('migrates saved api.badgr.ai baseUrl on load', () => {
    saveConfig(
      { apiKey: 'sk-test', baseUrl: 'https://api.badgr.ai/v1' },
      testConfigFile,
    );
    const config = loadConfig(testConfigFile);
    expect(config.baseUrl).toBe(DEFAULTS.baseUrl);
  });
});

describe('requireApiKey', () => {
  it('returns the key when present', () => {
    expect(requireApiKey({ apiKey: 'sk-abc' })).toBe('sk-abc');
  });

  it('throws an error mentioning `badgr login` when missing', () => {
    expect(() => requireApiKey({})).toThrow('badgr login');
  });

  it('throws when apiKey is empty string', () => {
    expect(() => requireApiKey({ apiKey: '' })).toThrow();
  });
});
