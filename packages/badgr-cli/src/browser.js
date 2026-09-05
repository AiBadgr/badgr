import { execFileSync } from 'child_process';

/** Best-effort open a URL in the user's default browser. Never throws —
 * callers should always also print the URL, since headless/CI environments
 * (or an unrecognized platform) may have nothing to open it with.
 *
 * Uses execFileSync (argv array, no shell) rather than execSync (a shell
 * string) — url is not always a local constant (onboarding.js passes
 * session.login_url, a backend API response), so building a shell command
 * via string interpolation would be a real command-injection vector if a
 * response ever contained shell metacharacters. execFileSync passes url as
 * one literal argv element to the opener command directly; no shell parses
 * it at all. */
export function openBrowser(url) {
  const platform = process.platform;
  try {
    if (platform === 'darwin') execFileSync('open', [url]);
    else if (platform === 'win32') execFileSync('cmd', ['/c', 'start', '', url]);
    else execFileSync('xdg-open', [url]);
  } catch {
    // Silently ignore — the caller prints the URL as a fallback.
  }
}
