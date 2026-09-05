import {
  KNOWN_PROVIDERS,
  getCredential,
  setCredential,
  removeCredential,
  listCredentials,
  CREDENTIALS_FILE,
} from '../credentials.js';

/**
 * badgr connect <provider> [--key <value>] [--remove]
 * badgr connect            (lists what's already connected)
 *
 * One-time credential storage so `badgr launch claude "..."` doesn't need
 * an explicit --env ANTHROPIC_API_KEY=... on every invocation. Stored in
 * ~/.badgr/credentials.json, chmod 600 — a local file, not the real OS
 * keychain (see credentials.js for why).
 */
export async function connectCommand(args, chalk, deps = {}) {
  const provider = args[0];

  if (!provider || provider === 'list' || provider === 'ls') {
    const connected = listCredentials();
    if (connected.length === 0) {
      console.log(chalk.dim('\n  No providers connected yet.'));
      console.log(chalk.dim(`  Run: badgr connect anthropic\n`));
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
      console.error(chalk.dim(`  Example: badgr connect ${provider} --key sk-...\n`));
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
