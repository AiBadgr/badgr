/**
 * Regression test for a real command-injection vector: openBrowser used to
 * build a shell command via string interpolation (`execSync(\`open "${url}"\`)`).
 * url is not always a local constant — onboarding.js passes
 * session.login_url, a backend API response — so a response containing
 * shell metacharacters (e.g. a double quote followed by a command) would
 * have executed arbitrary shell commands on the user's machine. Every test
 * that exercises onboarding.js mocks browser.js entirely, so this file
 * itself was never actually run by any existing test.
 *
 * Fixed with execFileSync (argv array, no shell) — this test asserts the
 * fix directly: no shell ever sees url as a string to parse.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockExecFileSync = vi.fn();
vi.mock('child_process', () => ({ execFileSync: (...args) => mockExecFileSync(...args) }));

const { openBrowser } = await import('../src/browser.js');

describe('openBrowser', () => {
  const maliciousUrl = 'https://example.com/"; touch /tmp/pwned; echo "';

  beforeEach(() => {
    mockExecFileSync.mockReset();
  });

  it('darwin: passes the URL as a single argv element, never a shell string', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    openBrowser(maliciousUrl);
    expect(mockExecFileSync).toHaveBeenCalledWith('open', [maliciousUrl]);
  });

  it('linux: passes the URL as a single argv element, never a shell string', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    openBrowser(maliciousUrl);
    expect(mockExecFileSync).toHaveBeenCalledWith('xdg-open', [maliciousUrl]);
  });

  it('win32: passes the URL as a single argv element, never a shell string', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    openBrowser(maliciousUrl);
    expect(mockExecFileSync).toHaveBeenCalledWith('cmd', ['/c', 'start', '', maliciousUrl]);
  });

  it('never throws even if execFileSync fails — caller always has the printed URL as fallback', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    mockExecFileSync.mockImplementation(() => { throw new Error('no such command'); });
    expect(() => openBrowser(maliciousUrl)).not.toThrow();
  });
});
