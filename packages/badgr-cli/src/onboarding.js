import { callApi } from './api.js';
import { saveConfig, requireApiKey } from './config.js';
import { openBrowser } from './browser.js';

/**
 * Just-in-time login + funding — the first meaningful action a new user
 * takes should be `badgr launch ...` (or `badgr comfyui`/`badgr serve`/etc.),
 * not a separate `badgr login`/`badgr billing add` onboarding ritual.
 *
 * `ensureBadgrReady(config, chalk)` is the shared pre-flight check every
 * provisioning command should call before uploading anything or hitting the
 * API: if not logged in, it opens a browser to a one-time login link and
 * polls until the CLI is authorized; if logged in with a $0 balance, it
 * opens the billing checkout and polls until funded. Returns the (possibly
 * updated) config to use for the rest of the command.
 *
 * Non-interactive environments (CI, no TTY) skip straight to the old
 * hard-fail behavior (`requireApiKey`) instead of opening a browser that
 * will never be clicked — there is no useful "wait for a human" story there.
 */

const POLL_INTERVAL_MS = 2000;
const SESSION_POLL_TIMEOUT_MS = 10 * 60 * 1000; // matches the backend session TTL
const BILLING_POLL_TIMEOUT_MS = 10 * 60 * 1000;
const BILLING_URL = 'https://aibadgr.com/dashboard#billing';

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function apiBase(config) {
  return config.baseUrl.replace(/\/v1\/?$/, '').replace(/\/api\/v1\/?$/, '');
}

async function pollCliSession(config, sessionId) {
  const start = Date.now();
  while (Date.now() - start < SESSION_POLL_TIMEOUT_MS) {
    await sleep(POLL_INTERVAL_MS);
    let status;
    try {
      status = await callApi(`/cli/session/${sessionId}`, { apiKey: '', baseUrl: config.baseUrl });
    } catch {
      continue; // transient network hiccup — keep polling until the timeout
    }
    if (status.status === 'complete') return status;
    if (status.status === 'expired') {
      throw new Error('Login link expired before it was completed. Run `badgr launch ...` again, or `badgr login` directly.');
    }
  }
  throw new Error('Timed out waiting for login in the browser. Run `badgr login` directly.');
}

/**
 * Opens the browser-based login link and polls until it completes, saving
 * the returned API key. Exported so `badgr login` (an explicit, standalone
 * invocation) can reuse the exact same flow `ensureBadgrReady` triggers
 * just-in-time from `run`/`launch`/`serve`/`comfyui`, rather than having a
 * second, divergent login implementation.
 */
export async function ensureLoggedIn(config, chalk) {
  console.log(chalk.dim("\n  You're not logged in to Badgr."));
  console.log(chalk.dim('  Badgr uses prepaid credits to pay for the VM and model usage.\n'));

  let session;
  try {
    session = await callApi('/cli/session', { method: 'POST', apiKey: '', baseUrl: config.baseUrl });
  } catch (err) {
    console.error(chalk.red(`\n  ✗ Could not start login: ${err.message}\n`));
    requireApiKey(config); // falls through to the standard "Run: badgr login" error
    return config;
  }

  console.log(chalk.dim(`  Opening ${session.login_url} ...`));
  openBrowser(session.login_url);

  const result = await pollCliSession(config, session.session_id);
  const updated = saveConfig({ apiKey: result.api_key });
  console.log(chalk.green('\n  ✓ CLI connected'));
  console.log(chalk.green(`  ✓ Balance: $${(result.credits ?? 0).toFixed(2)}\n`));
  return updated;
}

async function pollBalance(config) {
  const start = Date.now();
  while (Date.now() - start < BILLING_POLL_TIMEOUT_MS) {
    await sleep(POLL_INTERVAL_MS);
    try {
      const me = await callApi('/api/me', { apiKey: config.apiKey, baseUrl: apiBase(config) });
      if ((me.credits ?? 0) > 0) return;
    } catch {
      continue;
    }
  }
  throw new Error('Timed out waiting for payment. Run `badgr billing add 10` directly.');
}

async function ensureFunded(config, chalk) {
  let me;
  try {
    me = await callApi('/api/me', { apiKey: config.apiKey, baseUrl: apiBase(config) });
  } catch {
    // Best-effort UX nicety, not the spend-cap enforcement point — the
    // per-request insufficient_balance error path still protects spend if
    // this check itself can't reach the API.
    return;
  }
  if ((me.credits ?? 0) > 0) return;

  console.log(chalk.yellow('\n  Your Badgr balance is $0.00.'));
  console.log(chalk.dim('  Credits pay for: the disposable VM, Badgr model usage, artifact storage and transfer.\n'));
  console.log(chalk.dim(`  Opening ${BILLING_URL} ...`));
  openBrowser(BILLING_URL);

  await pollBalance(config);
  console.log(chalk.green('\n  ✓ Payment confirmed\n'));
}

/**
 * Just-in-time login only, no funding gate — for commands that manage or
 * inspect an *existing* resource (stop it, read its logs, download its
 * artifacts, reset its idle timer) rather than provisioning new spend.
 * Critically, `badgr down` must never be blocked behind "add funds first" —
 * a $0-balance user with a still-running deployment needs to be able to
 * stop it without a funding detour. Same browser-login-and-resume flow as
 * ensureBadgrReady, just without the ensureFunded step.
 */
export async function ensureLoggedInReady(config, chalk) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    // No human to click a browser link — fail fast with the existing message.
    requireApiKey(config);
    return config;
  }
  if (!config.apiKey) {
    return ensureLoggedIn(config, chalk);
  }
  return config;
}

/**
 * Login + funding gate — for commands that provision new spend (run,
 * serve, comfyui, launch/job, batch run, train, transcribe, embed, deploy,
 * shell, sbatch, up). Reuses ensureLoggedInReady for the login half so
 * there is exactly one login flow, not two.
 */
export async function ensureBadgrReady(config, chalk) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    // No human to click a browser link — fail fast with the existing
    // message, same as ensureLoggedInReady, and skip ensureFunded too:
    // there's no one to click the billing checkout link either.
    requireApiKey(config);
    return config;
  }
  const cfg = await ensureLoggedInReady(config, chalk);
  await ensureFunded(cfg, chalk);
  return cfg;
}

/**
 * Both ensureLoggedInReady and ensureBadgrReady only ever check whether a
 * key is *configured* -- neither can tell a stored key is stale/expired/
 * revoked without actually calling the API, so a command with a bad saved
 * key sailed straight past both checks and only found out from the real
 * request's own 401, which every command before this helper just printed
 * ("Invalid API key ... run: badgr login") and exited. That's a dead end
 * for the exact case ensureLoggedInReady/ensureBadgrReady exist to avoid:
 * the person is sitting right there at an interactive terminal.
 *
 * withReauthRetry(config, chalk, fn) calls fn(config) once; on a 401/403
 * in an interactive TTY, it opens the same browser login link
 * ensureLoggedIn always has, waits for it, then retries fn exactly once
 * with the fresh key. Any other error (including a repeat 401/403 after a
 * successful re-login, or non-interactive/CI) is re-thrown unchanged for
 * the caller's own existing error handling.
 *
 * Returns { config, result } -- callers should keep using the returned
 * config (not their original variable) for anything they do afterward, so
 * a refreshed key from a mid-command reauth is actually used for the rest
 * of that same run instead of only being picked up by the next command.
 */
export async function withReauthRetry(config, chalk, fn) {
  try {
    return { config, result: await fn(config) };
  } catch (err) {
    if (err.httpStatus !== 401 && err.httpStatus !== 403) throw err;
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw err;
    console.log(chalk.yellow('\n  Your saved API key was rejected. Signing in again...'));
    const freshConfig = await ensureLoggedIn(config, chalk);
    return { config: freshConfig, result: await fn(freshConfig) };
  }
}
