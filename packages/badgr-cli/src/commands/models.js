import { listModels, callApi } from '../api.js';
import { listAll } from '../router.js';

export async function modelsCommand(config, chalk) {
  console.log(chalk.bold('\n📦 GPU Options (cheapest first)\n'));

  let gpus = null;
  if (config.apiKey) {
    try {
      const data = await callApi('/gpus', { apiKey: config.apiKey, baseUrl: config.baseUrl });
      if (data?.gpus?.length) {
        gpus = data.gpus.map(g => ({
          id:          g.id,
          name:        g.name,
          vramGb:      g.vram_gb,
          ratePerHour: g.rate_per_hour,
        })).sort((a, b) => a.ratePerHour - b.ratePerHour);
      }
    } catch {
      // fallback to local catalog on error
    }
  }

  if (!gpus) gpus = listAll();

  console.log(
    `  ${'ID'.padEnd(14)}  ${'Name'.padEnd(24)}  ${'VRAM'.padEnd(8)}  Rate/hr (indicative)`
  );
  console.log(`  ${'─'.repeat(68)}`);
  gpus.forEach(g => {
    console.log(
      `  ${chalk.cyan(g.id.padEnd(14))}  ${g.name.padEnd(24)}  ${`${g.vramGb}GB`.padEnd(8)}  ~$${g.ratePerHour.toFixed(2)}`
    );
  });
  console.log(chalk.dim('  Actual billing is set at job start — use `badgr run` to see live rates.'));

  console.log(chalk.bold('\n🤖 LLM Models\n'));
  if (!config.apiKey) {
    console.log(chalk.dim('  Run `gpu login` to see available models.\n'));
    return;
  }

  try {
    const data = await listModels(config);
    const models = data.data ?? data.models ?? [];
    if (models.length === 0) {
      console.log(chalk.dim('  No models returned.\n'));
      return;
    }
    models.forEach(m => {
      const id = typeof m === 'string' ? m : m.id;
      console.log(`  ${chalk.cyan(id)}`);
    });
    console.log();
  } catch (err) {
    console.log(chalk.yellow(`  Could not fetch models: ${err.message}\n`));
  }
}
