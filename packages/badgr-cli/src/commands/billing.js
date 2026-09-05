import { ensureLoggedInReady } from '../onboarding.js';
import { callApi } from '../api.js';
import { openBrowser } from '../browser.js';

const BILLING_HELP = `
badgr billing — manage your AI Badgr balance

COMMANDS
  badgr billing status         Show current balance
  badgr billing add <amount>   Open checkout to add balance (minimum $5)

EXAMPLES
  badgr billing status
  badgr billing add 10
  badgr billing add 20
  badgr billing add 50
`;

async function billingStatus(config, chalk) {
  config = await ensureLoggedInReady(config, chalk);
  try {
    const apiUrl = config.baseUrl.replace('/v1', '').replace('/api/v1', '');
    const data = await callApi('/api/me', {
      apiKey: config.apiKey,
      baseUrl: apiUrl,
    });
    const credits = data.credits ?? 0;
    const balanceUsd = (credits / 10000).toFixed(2);
    console.log();
    console.log(chalk.bold('  Balance'));
    console.log(`  ${chalk.bold(chalk.blue(`$${balanceUsd}`))}`);
    console.log();
    if (credits === 0) {
      console.log(chalk.yellow('  Balance is $0.00. Add balance before making API calls or running GPU jobs.'));
      console.log(chalk.dim('  Add balance: badgr billing add 10'));
      console.log(chalk.dim('  Or visit:    https://aibadgr.com/billing/top-up'));
    }
    console.log();
  } catch (err) {
    if (err.isPaymentRequired) {
      console.error(err.message);
      process.exit(1);
    }
    console.error(chalk.red('  Could not fetch balance: ' + err.message));
    process.exit(1);
  }
}

async function billingAdd(config, amount, chalk) {
  config = await ensureLoggedInReady(config, chalk);
  const amountInt = parseInt(amount, 10);
  if (!amountInt || amountInt < 5) {
    console.error(chalk.red('  Minimum top-up is $5. Example: badgr billing add 5'));
    process.exit(1);
  }

  const url = `https://aibadgr.com/dashboard#billing`;
  console.log();
  console.log(chalk.bold(`  Opening dashboard billing to add $${amountInt}...`));
  console.log();
  console.log(`  ${chalk.dim(url)}`);
  console.log();
  openBrowser(url);
  console.log(chalk.dim('  Complete payment in your browser, then rerun your command.'));
  console.log();
}

export async function billingCommand(config, args, chalk) {
  const [sub, ...rest] = args;

  if (!sub || sub === '--help' || sub === '-h') {
    console.log(BILLING_HELP);
    return;
  }

  if (sub === 'status') return billingStatus(config, chalk);
  if (sub === 'add') return billingAdd(config, rest[0], chalk);

  console.error(chalk.red(`  Unknown billing command: ${sub}`));
  console.log(chalk.dim('  Run: badgr billing --help'));
  process.exit(1);
}
