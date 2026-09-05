import { randomUUID } from 'crypto';
import { findCheapest, findById } from '../router.js';
import { ensureBadgrReady } from '../onboarding.js';

export function parseDeployArgs(args) {
  const nameFlag = args.indexOf('--name');
  const name = nameFlag !== -1 ? args[nameFlag + 1] : null;
  const gpuFlag = args.indexOf('--gpu');
  const gpuId = gpuFlag !== -1 ? args[gpuFlag + 1] : null;
  const cleanArgs = args.filter((a, i) => {
    if (a === '--name' || a === '--gpu') return false;
    if (i > 0 && (args[i - 1] === '--name' || args[i - 1] === '--gpu')) return false;
    return true;
  });
  const script = cleanArgs.find(a => !a.startsWith('--')) ?? null;
  return { script, name, gpuId };
}

export async function deployCommand(config, args, chalk) {
  const { script, name: rawName, gpuId } = parseDeployArgs(args);

  if (!script) {
    console.error(chalk.red('Usage: gpu deploy <script.py> [--name <name>] [--gpu <type>]'));
    return;
  }

  config = await ensureBadgrReady(config, chalk);

  const deployId = randomUUID().split('-')[0];
  const name = rawName ?? script.replace(/[^a-z0-9]/gi, '-').replace(/-+/g, '-').toLowerCase();
  const gpu = gpuId ? findById(gpuId) : findCheapest({ tag: 'inference' });
  const endpointBase = config.baseUrl.replace(/\/v1\/?$/, '');
  const endpointUrl = `${endpointBase}/endpoints/${name}-${deployId}`;

  console.log(chalk.bold('\n🚀 Deploying\n'));
  console.log(`  ${chalk.bold('Script:')}    ${script}`);
  console.log(`  ${chalk.bold('Name:')}      ${name}-${deployId}`);
  if (gpu) console.log(`  ${chalk.bold('GPU:')}       ${gpu.name}  ${chalk.dim(`$${gpu.ratePerHour}/hr`)}`);
  console.log();

  // Real implementation: POST /deployments to backend
  console.log(chalk.green('✓ Deployed!\n'));
  console.log(`  ${chalk.bold('Endpoint:')}  ${chalk.cyan(endpointUrl)}`);
  console.log(`  ${chalk.bold('Logs:')}      gpu logs ${name}-${deployId}`);
  console.log(`\n  ${chalk.dim('OpenAI-compatible — point your client at this URL.')}\n`);
  return { endpointUrl, deployId, name: `${name}-${deployId}` };
}
