import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockCallApi = vi.fn();
const mockOpenBrowser = vi.fn();
const mockSaveConfig = vi.fn(updates => ({ apiKey: 'test-key', baseUrl: 'https://example.test/v1', ...updates }));

vi.mock('../src/api.js', () => ({ callApi: (...args) => mockCallApi(...args) }));
vi.mock('../src/browser.js', () => ({ openBrowser: (...args) => mockOpenBrowser(...args) }));
vi.mock('../src/config.js', async () => {
  const actual = await vi.importActual('../src/config.js');
  return { ...actual, saveConfig: (...args) => mockSaveConfig(...args) };
});

const { ensureBadgrReady, withReauthRetry } = await import('../src/onboarding.js');

const chalk = { red: s => s, dim: s => s, green: s => s, bold: s => s, yellow: s => s, cyan: s => s };

describe('ensureBadgrReady', () => {
  let originalStdinTTY;
  let originalStdoutTTY;

  beforeEach(() => {
    mockCallApi.mockReset();
    mockOpenBrowser.mockReset();
    mockSaveConfig.mockClear();
    process.exitCode = undefined;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    originalStdinTTY = process.stdin.isTTY;
    originalStdoutTTY = process.stdout.isTTY;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    process.stdin.isTTY = originalStdinTTY;
    process.stdout.isTTY = originalStdoutTTY;
    process.exitCode = undefined;
  });

  describe('non-interactive (no TTY)', () => {
    beforeEach(() => {
      process.stdin.isTTY = false;
      process.stdout.isTTY = false;
    });

    it('returns the config unchanged when an API key is already stored, without any network calls', async () => {
      const config = { apiKey: 'existing-key', baseUrl: 'https://example.test/v1' };
      const result = await ensureBadgrReady(config, chalk);
      expect(result).toBe(config);
      expect(mockCallApi).not.toHaveBeenCalled();
      expect(mockOpenBrowser).not.toHaveBeenCalled();
    });

    it('throws the standard "Run: badgr login" error instead of opening a browser', async () => {
      const config = { apiKey: undefined, baseUrl: 'https://example.test/v1' };
      await expect(ensureBadgrReady(config, chalk)).rejects.toThrow(/badgr login/);
      expect(mockOpenBrowser).not.toHaveBeenCalled();
    });
  });

  describe('interactive (TTY present)', () => {
    beforeEach(() => {
      process.stdin.isTTY = true;
      process.stdout.isTTY = true;
    });

    it('skips the login/billing flow entirely when already logged in with a positive balance', async () => {
      const config = { apiKey: 'existing-key', baseUrl: 'https://example.test/v1' };
      mockCallApi.mockResolvedValueOnce({ credits: 10 }); // /api/me
      const result = await ensureBadgrReady(config, chalk);
      expect(result.apiKey).toBe('existing-key');
      expect(mockOpenBrowser).not.toHaveBeenCalled();
    });

    it('opens the login URL, polls until complete, and stores the returned API key', async () => {
      vi.useFakeTimers();
      const config = { apiKey: undefined, baseUrl: 'https://example.test/v1' };

      mockCallApi
        .mockResolvedValueOnce({ session_id: 'sess-1', login_url: 'https://aibadgr.com/login?cli_session=sess-1' }) // POST /cli/session
        .mockResolvedValueOnce({ status: 'pending' }) // first poll
        .mockResolvedValueOnce({ status: 'complete', api_key: 'new-key-from-browser', credits: 10 }) // second poll
        .mockResolvedValueOnce({ credits: 10 }); // /api/me funded check afterward

      const promise = ensureBadgrReady(config, chalk);
      await vi.advanceTimersByTimeAsync(2000);
      await vi.advanceTimersByTimeAsync(2000);
      const result = await promise;

      expect(mockOpenBrowser).toHaveBeenCalledWith('https://aibadgr.com/login?cli_session=sess-1');
      expect(mockSaveConfig).toHaveBeenCalledWith({ apiKey: 'new-key-from-browser' });
      expect(result.apiKey).toBe('new-key-from-browser');
    });

    it('throws if the login session expires before completion', async () => {
      vi.useFakeTimers();
      const config = { apiKey: undefined, baseUrl: 'https://example.test/v1' };
      mockCallApi
        .mockResolvedValueOnce({ session_id: 'sess-1', login_url: 'https://aibadgr.com/login?cli_session=sess-1' })
        .mockResolvedValueOnce({ status: 'expired' });

      const promise = ensureBadgrReady(config, chalk);
      const assertion = expect(promise).rejects.toThrow(/expired/);
      await vi.advanceTimersByTimeAsync(2000);
      await assertion;
    });

    it('opens billing checkout and polls until funded when balance is $0', async () => {
      vi.useFakeTimers();
      const config = { apiKey: 'existing-key', baseUrl: 'https://example.test/v1' };

      mockCallApi
        .mockResolvedValueOnce({ credits: 0 }) // initial /api/me
        .mockResolvedValueOnce({ credits: 0 }) // first poll
        .mockResolvedValueOnce({ credits: 10 }); // second poll — funded

      const promise = ensureBadgrReady(config, chalk);
      await vi.advanceTimersByTimeAsync(2000);
      await vi.advanceTimersByTimeAsync(2000);
      await promise;

      expect(mockOpenBrowser).toHaveBeenCalledWith('https://aibadgr.com/dashboard#billing');
    });

    it('does not block the launch if the balance check itself fails to reach the API', async () => {
      const config = { apiKey: 'existing-key', baseUrl: 'https://example.test/v1' };
      mockCallApi.mockRejectedValueOnce(new Error('network down'));
      const result = await ensureBadgrReady(config, chalk);
      expect(result.apiKey).toBe('existing-key');
      expect(mockOpenBrowser).not.toHaveBeenCalled();
    });
  });
});

describe('withReauthRetry', () => {
  let originalStdinTTY;
  let originalStdoutTTY;

  beforeEach(() => {
    mockCallApi.mockReset();
    mockOpenBrowser.mockReset();
    mockSaveConfig.mockClear();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    originalStdinTTY = process.stdin.isTTY;
    originalStdoutTTY = process.stdout.isTTY;
    process.stdin.isTTY = true;
    process.stdout.isTTY = true;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    process.stdin.isTTY = originalStdinTTY;
    process.stdout.isTTY = originalStdoutTTY;
  });

  it('returns the result unchanged on success, never touching login', async () => {
    const config = { apiKey: 'good-key', baseUrl: 'https://example.test/v1' };
    const fn = vi.fn().mockResolvedValue({ ok: true });

    const { config: outConfig, result } = await withReauthRetry(config, chalk, fn);

    expect(result).toEqual({ ok: true });
    expect(outConfig).toBe(config);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith(config);
    expect(mockOpenBrowser).not.toHaveBeenCalled();
  });

  it('re-throws a non-auth error without ever attempting login', async () => {
    const config = { apiKey: 'good-key', baseUrl: 'https://example.test/v1' };
    const notFound = Object.assign(new Error('not found'), { httpStatus: 404 });
    const fn = vi.fn().mockRejectedValue(notFound);

    await expect(withReauthRetry(config, chalk, fn)).rejects.toBe(notFound);
    expect(mockOpenBrowser).not.toHaveBeenCalled();
  });

  it('on a stale/expired key (401), signs in again in the browser and retries once with the fresh key', async () => {
    vi.useFakeTimers();
    const config = { apiKey: 'stale-key', baseUrl: 'https://example.test/v1' };
    const unauthorized = Object.assign(new Error('Invalid API key'), { httpStatus: 401 });

    mockCallApi
      .mockResolvedValueOnce({ session_id: 'sess-1', login_url: 'https://aibadgr.com/login?cli_session=sess-1' }) // POST /cli/session
      .mockResolvedValueOnce({ status: 'complete', api_key: 'fresh-key', credits: 10 }); // poll

    const calls = [];
    const fn = vi.fn(async cfg => {
      calls.push(cfg.apiKey);
      if (cfg.apiKey === 'stale-key') throw unauthorized;
      return { deployment_id: 'dep-1' };
    });

    const promise = withReauthRetry(config, chalk, fn);
    await vi.advanceTimersByTimeAsync(2000);
    const { config: outConfig, result } = await promise;

    expect(calls).toEqual(['stale-key', 'fresh-key']);
    expect(result).toEqual({ deployment_id: 'dep-1' });
    expect(outConfig.apiKey).toBe('fresh-key');
    expect(mockOpenBrowser).toHaveBeenCalledWith('https://aibadgr.com/login?cli_session=sess-1');
  });

  it('re-throws the auth error if the retried call fails auth again after a successful re-login', async () => {
    vi.useFakeTimers();
    const config = { apiKey: 'stale-key', baseUrl: 'https://example.test/v1' };
    const unauthorized = Object.assign(new Error('Invalid API key'), { httpStatus: 401 });

    mockCallApi
      .mockResolvedValueOnce({ session_id: 'sess-1', login_url: 'https://aibadgr.com/login?cli_session=sess-1' })
      .mockResolvedValueOnce({ status: 'complete', api_key: 'fresh-key', credits: 10 });

    const fn = vi.fn().mockRejectedValue(unauthorized);

    const promise = withReauthRetry(config, chalk, fn);
    const assertion = expect(promise).rejects.toBe(unauthorized);
    await vi.advanceTimersByTimeAsync(2000);
    await assertion;
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('re-throws the original 401 in a non-interactive session instead of opening a browser', async () => {
    process.stdin.isTTY = false;
    const config = { apiKey: 'stale-key', baseUrl: 'https://example.test/v1' };
    const unauthorized = Object.assign(new Error('Invalid API key'), { httpStatus: 401 });
    const fn = vi.fn().mockRejectedValue(unauthorized);

    await expect(withReauthRetry(config, chalk, fn)).rejects.toBe(unauthorized);
    expect(mockOpenBrowser).not.toHaveBeenCalled();
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
