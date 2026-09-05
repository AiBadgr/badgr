import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockCallApi = vi.fn();
const mockEnsureLoggedIn = vi.fn();
const mockLoadConfig = vi.fn();

vi.mock('../src/api.js', () => ({ callApi: (...args) => mockCallApi(...args) }));
vi.mock('../src/onboarding.js', () => ({ ensureLoggedIn: (...args) => mockEnsureLoggedIn(...args) }));
vi.mock('../src/config.js', async () => {
  const actual = await vi.importActual('../src/config.js');
  return { ...actual, loadConfig: (...args) => mockLoadConfig(...args) };
});

const { loginCommand } = await import('../src/commands/login.js');

const chalk = { red: s => s, dim: s => s, green: s => s, bold: s => s, yellow: s => s, cyan: s => s };

describe('loginCommand', () => {
  let originalStdinTTY;
  let originalStdoutTTY;
  let saveConfigFn;

  beforeEach(() => {
    mockCallApi.mockReset();
    mockEnsureLoggedIn.mockReset();
    mockLoadConfig.mockReset();
    mockLoadConfig.mockReturnValue({ baseUrl: 'https://aibadgr.com/v1' });
    saveConfigFn = vi.fn(updates => ({ baseUrl: 'https://aibadgr.com/v1', ...updates }));
    process.exitCode = undefined;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    originalStdinTTY = process.stdin.isTTY;
    originalStdoutTTY = process.stdout.isTTY;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.stdin.isTTY = originalStdinTTY;
    process.stdout.isTTY = originalStdoutTTY;
    process.exitCode = undefined;
  });

  describe('interactive TTY, no --key', () => {
    beforeEach(() => {
      process.stdin.isTTY = true;
      process.stdout.isTTY = true;
    });

    it('delegates to the shared browser/device-code flow (ensureLoggedIn) when no key is saved', async () => {
      mockEnsureLoggedIn.mockResolvedValueOnce({ apiKey: 'from-browser', baseUrl: 'https://aibadgr.com/v1' });
      const result = await loginCommand(chalk, saveConfigFn, []);
      expect(mockEnsureLoggedIn).toHaveBeenCalledTimes(1);
      expect(saveConfigFn).not.toHaveBeenCalled();
      expect(result.apiKey).toBe('from-browser');
    });

    it('keeps a configured local API origin for browser login', async () => {
      mockLoadConfig.mockReturnValue({ apiKey: 'stale-key', baseUrl: 'http://localhost:8000/v1' });
      const err = new Error('unauthorized');
      err.httpStatus = 401;
      mockCallApi.mockRejectedValueOnce(err);
      mockEnsureLoggedIn.mockResolvedValueOnce({ apiKey: 'from-browser', baseUrl: 'http://localhost:8000/v1' });

      await loginCommand(chalk, saveConfigFn, []);

      expect(mockEnsureLoggedIn).toHaveBeenCalledWith(
        expect.objectContaining({ baseUrl: 'http://localhost:8000/v1' }),
        chalk,
      );
    });

    it('skips the browser flow when a saved key is already valid', async () => {
      mockLoadConfig.mockReturnValue({ apiKey: 'already-valid', baseUrl: 'https://aibadgr.com/v1' });
      mockCallApi.mockResolvedValueOnce({ models: [] });
      const result = await loginCommand(chalk, saveConfigFn, []);
      expect(mockCallApi).toHaveBeenCalledWith('/models', expect.objectContaining({ apiKey: 'already-valid' }));
      expect(mockEnsureLoggedIn).not.toHaveBeenCalled();
      expect(saveConfigFn).not.toHaveBeenCalled();
      expect(result.apiKey).toBe('already-valid');
    });

    it('falls through to the browser flow when the saved key is confirmed invalid', async () => {
      mockLoadConfig.mockReturnValue({ apiKey: 'stale-key', baseUrl: 'https://aibadgr.com/v1' });
      const err = new Error('unauthorized');
      err.httpStatus = 401;
      mockCallApi.mockRejectedValueOnce(err);
      mockEnsureLoggedIn.mockResolvedValueOnce({ apiKey: 'from-browser', baseUrl: 'https://aibadgr.com/v1' });
      const result = await loginCommand(chalk, saveConfigFn, []);
      expect(mockEnsureLoggedIn).toHaveBeenCalledTimes(1);
      expect(result.apiKey).toBe('from-browser');
    });

    it('falls through to the browser flow when the saved key cannot be verified (network error)', async () => {
      mockLoadConfig.mockReturnValue({ apiKey: 'unverifiable-key', baseUrl: 'https://aibadgr.com/v1' });
      mockCallApi.mockRejectedValueOnce(new Error('network down'));
      mockEnsureLoggedIn.mockResolvedValueOnce({ apiKey: 'from-browser', baseUrl: 'https://aibadgr.com/v1' });
      const result = await loginCommand(chalk, saveConfigFn, []);
      expect(mockEnsureLoggedIn).toHaveBeenCalledTimes(1);
      expect(result.apiKey).toBe('from-browser');
    });
  });

  describe('non-interactive (no TTY), no --key', () => {
    beforeEach(() => {
      process.stdin.isTTY = false;
      process.stdout.isTTY = false;
    });

    it('fails fast with guidance instead of hanging on a browser flow', async () => {
      const result = await loginCommand(chalk, saveConfigFn, []);
      expect(result).toBeNull();
      expect(process.exitCode).toBe(1);
      expect(mockEnsureLoggedIn).not.toHaveBeenCalled();
      expect(saveConfigFn).not.toHaveBeenCalled();
    });
  });

  describe('--key <value> (manual paste, works with or without a TTY)', () => {
    it('validates the key against the API and saves it when valid', async () => {
      mockCallApi.mockResolvedValueOnce({ models: [] });
      const result = await loginCommand(chalk, saveConfigFn, ['--key', 'good-key']);
      expect(mockCallApi).toHaveBeenCalledWith('/models', expect.objectContaining({ apiKey: 'good-key' }));
      expect(saveConfigFn).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'good-key' }));
      expect(result.apiKey).toBe('good-key');
      expect(process.exitCode).not.toBe(1);
    });

    it('does NOT save a key the API confirms is invalid (401)', async () => {
      const err = new Error('unauthorized');
      err.httpStatus = 401;
      mockCallApi.mockRejectedValueOnce(err);
      const result = await loginCommand(chalk, saveConfigFn, ['--key', 'bad-key']);
      expect(saveConfigFn).not.toHaveBeenCalled();
      expect(result).toBeNull();
      expect(process.exitCode).toBe(1);
    });

    it('does NOT save a key the API confirms is invalid (403)', async () => {
      const err = new Error('forbidden');
      err.httpStatus = 403;
      mockCallApi.mockRejectedValueOnce(err);
      const result = await loginCommand(chalk, saveConfigFn, ['--key', 'bad-key']);
      expect(saveConfigFn).not.toHaveBeenCalled();
      expect(result).toBeNull();
      expect(process.exitCode).toBe(1);
    });

    it('still saves the key (with a warning) when validation fails for a non-auth reason', async () => {
      mockCallApi.mockRejectedValueOnce(new Error('network down'));
      const result = await loginCommand(chalk, saveConfigFn, ['--key', 'maybe-fine-key']);
      expect(saveConfigFn).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'maybe-fine-key' }));
      expect(result.apiKey).toBe('maybe-fine-key');
    });

    it('rejects a blank --key value', async () => {
      const result = await loginCommand(chalk, saveConfigFn, ['--key', '   ']);
      expect(saveConfigFn).not.toHaveBeenCalled();
      expect(mockCallApi).not.toHaveBeenCalled();
      expect(result).toBeNull();
      expect(process.exitCode).toBe(1);
    });
  });
});
