import { DEFAULTS, loadConfig } from '../config.js';
import { callApi } from '../api.js';
import { ensureLoggedIn } from '../onboarding.js';

const API_KEYS_URL = 'https://aibadgr.com/dashboard/api-keys';

function parseArgs(args) {
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--key') flags.key = args[++i];
  }
  return flags;
}

/**
 * badgr login             — interactive TTY: if a saved key is already
 *                            valid, reports that and stops (no browser
 *                            round-trip). Otherwise opens a browser login
 *                            link and polls until it completes (same flow
 *                            `badgr run`/`launch`/`serve`/`comfyui` trigger
 *                            just-in-time — see onboarding.js's
 *                            ensureLoggedIn).
 * badgr login --key <key> — non-interactive: paste an existing key directly
 *                            (CI, scripts, or anyone who already has one).
 *
 * The pasted-key path validates against a live API call before saving —
 * a confirmed-invalid key (401/403) is never written to
 * ~/.badgr/config.json. A network failure during validation still saves
 * the key (with a warning), since that failure says nothing about whether
 * the key itself is valid.
 */
export async function loginCommand(chalk, saveConfigFn, args = []) {
  console.log(chalk.bold('\nBadgr Login\n'));

  const flags = parseArgs(args);

  if (!flags.key) {
    if (process.stdin.isTTY && process.stdout.isTTY) {
      const existing = loadConfig();
      if (existing.apiKey) {
        try {
          await callApi(existing.apiKey.startsWith('bdgr_supplier_') ? '/cli/account' : '/models', { apiKey: existing.apiKey, baseUrl: existing.baseUrl });
          console.log(chalk.green('✓ Already logged in'));
          console.log(chalk.dim(`  Run ${chalk.cyan('badgr login --key <value>')} to switch accounts.\n`));
          return existing;
        } catch (err) {
          if (err.httpStatus !== 401 && err.httpStatus !== 403) {
            console.log(chalk.yellow('  ⚠ Could not reach the API to confirm the saved key — logging in again.'));
          }
          // Confirmed-invalid or unverifiable — fall through to re-auth below.
        }
      }

      // Keep the configured API origin. Local development needs the browser
      // to complete the session on localhost, not against the production
      // backend's unrelated CLI-session store.
      const config = await ensureLoggedIn({ ...DEFAULTS, baseUrl: existing.baseUrl }, chalk);
      console.log(chalk.dim(`  Run ${chalk.cyan('badgr run python train.py')} to launch your first job.\n`));
      return config;
    }

    console.error(chalk.red('\n  ✗ --key <value> is required in non-interactive mode.\n'));
    console.error(chalk.dim(`  Get an API key: ${API_KEYS_URL}`));
    console.error(chalk.dim('  Example: badgr login --key bdgr_...\n'));
    process.exitCode = 1;
    return null;
  }

  const apiKey = flags.key.trim();
  if (!apiKey) {
    console.error(chalk.red('\n  ✗ API key is required.\n'));
    process.exitCode = 1;
    return null;
  }

  try {
    await callApi(apiKey.startsWith('bdgr_supplier_') ? '/cli/account' : '/models', { apiKey, baseUrl: DEFAULTS.baseUrl });
  } catch (err) {
    if (err.httpStatus === 401 || err.httpStatus === 403) {
      console.error(chalk.red('\n  ✗ That API key was rejected — not saved.'));
      console.error(chalk.dim(`  Get a valid key: ${API_KEYS_URL}\n`));
      process.exitCode = 1;
      return null;
    }
    console.log(chalk.yellow('\n  ⚠ Could not reach the API to verify the key right now — saving anyway.'));
  }

  const config = saveConfigFn({ apiKey, baseUrl: DEFAULTS.baseUrl });

  console.log(chalk.green('\n✓ Logged in'));
  console.log(chalk.dim(`  Config saved to ~/.badgr/config.json`));
  console.log(chalk.dim(`  Run ${chalk.cyan('badgr run python train.py')} to launch your first job.\n`));
  return config;
}
