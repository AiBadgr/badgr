import {
  KNOWN_PROVIDERS,
  getCredential,
  setCredential,
  removeCredential,
  listCredentials,
  CREDENTIALS_FILE,
} from '../credentials.js';
import { connectDevice, DEVICE_SUBCOMMANDS } from '../connect/index.js';
import { loadConfig } from '../config.js';
import { callApi } from '../api.js';
import { ensureLoggedInReady } from '../onboarding.js';
import { makeContext } from '../connect/context.js';
import { ensureIdentity, findExistingNodes, findSupplier, readIdentity } from '../connect/device.js';
import { disclosure, installSupplier, releasedImage, removeSupplier, NO_RELEASE } from '../connect/supply.js';
import { nodeCommand } from './node.js';

async function accountLabel() {
  const { apiKey, baseUrl } = loadConfig();
  if (!apiKey) return 'Signed out';
  try {
    const account = await callApi('/cli/account', { apiKey, baseUrl, timeoutMs: 2500 });
    return account.email || 'Signed in';
  } catch (err) {
    return err.httpStatus === 401 ? 'Sign-in expired' : 'Account unavailable';
  }
}

async function connectSupply(args, chalk, deps) {
  const config = await (deps.login || ensureLoggedInReady)(loadConfig(), chalk);
  const ctx = deps.device?.ctx || makeContext();
  if (args.includes('--remove')) {
    try {
      await removeSupplier(ctx, config, deps.api || callApi, { notify: (message) => console.log(chalk.dim(`  ${message}`)) });
      console.log(chalk.green('  ✓ Supplier setup removed. Earnings history stays on your account.'));
    } catch (err) {
      console.error(chalk.red(`  Removal did not finish: ${err.message}`));
      console.error(chalk.red('  Run badgr connect supply --remove again.'));
      process.exitCode = 1;
    }
    return;
  }
  const existing = readIdentity(ctx);
  const supplier = findSupplier(ctx, existing?.worker_id);
  if (!supplier || supplier.worker_id.startsWith("connect_")) {
    const image = deps.image === undefined ? releasedImage() : deps.image;
    // An existing install can still be linked without a release; a new one cannot.
    if (!image && !supplier) {
      console.error(chalk.red(`  ${NO_RELEASE}`));
      process.exitCode = 1;
      return;
    }
    if (image) console.log(`\n${disclosure(ctx, image)}\n`);
    let consent = args.includes('--accept-supplier-terms');
    if (!consent && process.stdin.isTTY && process.stdout.isTTY) {
      const { confirm } = deps.prompts || await import('@inquirer/prompts');
      consent = await confirm({
        message: 'Install this and allow this device to run paid Badgr jobs under the supplier terms at https://aibadgr.com/earn?',
        default: false,
      });
    }
    if (!consent) {
      console.error(chalk.red('  Supplier setup requires consent. Review https://aibadgr.com/earn and use --accept-supplier-terms to opt in.'));
      process.exitCode = 1;
      return;
    }
    if (ctx.platform === 'darwin' && await connectDevice([], chalk, { ...deps.device, ctx })) return;
    const identity = await installSupplier(ctx, config, deps.api || callApi, { image, notify: (message) => console.log(chalk.dim(`  ${message}`)) });
    console.log(chalk.green(`  ✓ Linked supplier worker ${identity.worker_id} to device ${identity.device_id}`));
    return;
  }
  const query = new URLSearchParams({ worker_id: supplier.worker_id });
  const account = await (deps.api || callApi)(`/cli/account?${query}`, { apiKey: config.apiKey, baseUrl: config.baseUrl });
  if (!account.owns_worker) {
    console.error(chalk.red('  The signed-in account does not own this supplier worker.'));
    process.exitCode = 1;
    return;
  }
  if (ctx.platform === 'darwin' && await connectDevice([], chalk, { ...deps.device, ctx })) return;
  const { identity } = ensureIdentity(ctx, findExistingNodes(ctx), { worker_id: supplier.worker_id });
  console.log(chalk.green(`  ✓ Linked supplier worker ${identity.worker_id} to device ${identity.device_id}`));
}

export async function connectCommand(args, chalk, deps = {}) {
  const [sub, ...rest] = args;
  if (!sub || DEVICE_SUBCOMMANDS.includes(sub)) {
    return connectDevice(args, chalk, { ...deps.device, accountLabel: deps.accountLabel || accountLabel });
  }
  if (sub === 'private') {
    return (deps.node || nodeCommand)(loadConfig(), ['connect', ...rest], chalk);
  }
  if (sub === 'supply') return connectSupply(rest, chalk, deps);
  return manageCredential(args, chalk, deps);
}

export async function providerCommand(args, chalk, deps = {}) {
  const [action, provider, ...options] = args;
  if (action === 'list' && args.length === 1) return manageCredential(['list'], chalk, deps);
  if ((action === 'add' || action === 'remove') && KNOWN_PROVIDERS.includes(provider)) {
    return manageCredential(action === 'remove' ? [provider, '--remove'] : [provider, ...options], chalk, deps);
  }
  console.error(chalk.red('Usage: badgr provider add <provider> [--key <value>], list, or remove <provider>'));
  console.error(chalk.dim(`  Supported: ${KNOWN_PROVIDERS.join(', ')}`));
  process.exitCode = 1;
}

async function manageCredential(args, chalk, deps) {
  const provider = args[0];
  if (provider === 'list' || provider === 'ls') {
    const connected = listCredentials();
    if (connected.length === 0) {
      console.log(chalk.dim('\n  No providers connected yet.'));
      console.log(chalk.dim(`  Run: badgr provider add anthropic\n`));
    } else {
      console.log(chalk.bold('\nConnected providers:'));
      for (const p of connected) console.log(`  ✓ ${p}`);
      console.log();
    }
    return;
  }

  if (!KNOWN_PROVIDERS.includes(provider)) {
    console.error(chalk.red(`\n  ✗ Unknown provider: ${provider}`));
    console.error(chalk.dim(`  Supported: ${KNOWN_PROVIDERS.join(', ')}\n`));
    process.exitCode = 1;
    return;
  }

  const flags = {};
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--key') { flags.key = args[++i]; continue; }
    if (args[i] === '--remove') { flags.remove = true; continue; }
  }

  if (flags.remove) {
    const removed = removeCredential(provider);
    console.log(removed
      ? chalk.green(`\n  ✓ Removed stored credential for ${provider}\n`)
      : chalk.dim(`\n  No credential stored for ${provider}\n`));
    return;
  }

  let key = flags.key;
  if (!key) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      console.error(chalk.red(`\n  ✗ --key <value> is required in non-interactive mode.\n`));
      console.error(chalk.dim(`  Example: badgr provider add ${provider} --key sk-...\n`));
      process.exitCode = 1;
      return;
    }
    const { password } = deps.prompts || await import('@inquirer/prompts');
    key = await password({
      message: `Enter your ${provider} API key:`,
      validate: v => v.trim() ? true : 'API key is required',
    });
  }

  key = key.trim();
  if (!key) {
    console.error(chalk.red('\n  ✗ API key is required.\n'));
    process.exitCode = 1;
    return;
  }

  const alreadyConnected = Boolean(getCredential(provider));
  setCredential(provider, key);
  console.log(chalk.green(`\n  ✓ ${alreadyConnected ? 'Updated' : 'Connected'} ${provider}`));
  console.log(chalk.dim(`  Stored in ${CREDENTIALS_FILE} (owner-only file permissions)`));
  const usageHint = provider === 'anthropic' ? 'badgr launch claude "<task>"'
    : provider === 'openai' ? 'badgr launch codex/opencode "<task>"'
    : provider === 'commandcode' ? 'badgr launch commandcode "<task>"'
    : `badgr launch cline/claude/codex/opencode --provider ${provider} --model <model-id> "<task>"`;
  console.log(chalk.dim(`  Used automatically by: ${usageHint}\n`));
}
