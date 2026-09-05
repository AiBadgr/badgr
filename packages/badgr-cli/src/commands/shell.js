import { findCheapest, findById } from '../router.js';
import { ensureBadgrReady } from '../onboarding.js';

export async function shellCommand(config, args, chalk) {
  const gpuFlag = args.indexOf('--gpu');
  const gpuId = gpuFlag !== -1 ? args[gpuFlag + 1] : null;

  config = await ensureBadgrReady(config, chalk);

  const gpu = gpuId ? findById(gpuId) : findCheapest({ tag: 'dev' });

  console.log(chalk.bold('\n💻 GPU Shell\n'));
  if (gpu) {
    console.log(`  ${chalk.bold('GPU:')}  ${gpu.name}  ${chalk.dim(`$${gpu.ratePerHour}/hr`)}\n`);
  }

  // Real implementation: provision an instance, then SSH/exec into it
  console.log(chalk.dim('  Provisioning instance...'));
  console.log(chalk.yellow('\n  GPU shell requires a running deployment.'));
  console.log(chalk.dim('  First deploy with `gpu deploy <script.py>`, then connect with `gpu shell`.\n'));
}
