import { ensureLoggedInReady } from '../onboarding.js';
import { callApi } from '../api.js';

/**
 * badgr capacity              # show what's available right now (auto)
 * badgr capacity --gpu A100   # check a specific GPU type
 */
function parseCapacityArgs(args) {
  const flags = {};
  let i = 0;
  while (i < args.length) {
    if (args[i] === '--gpu')       { flags.gpu = args[++i]; i++; continue; }
    if (args[i] === '--region')    { flags.region = args[++i]; i++; continue; }
    if (args[i] === '--max-price') { flags.maxPrice = parseFloat(args[++i]); i++; continue; }
    if (args[i] === '--count')     { flags.count = parseInt(args[++i], 10); i++; continue; }
    if (args[i] === '--min-ram')   { flags.minRam = parseFloat(args[++i]); i++; continue; }
    if (args[i] === '--min-vram')  { flags.minVram = parseFloat(args[++i]); i++; continue; }
    i++;
  }
  return flags;
}

// Renders the machine-spec line for one match, e.g.:
//   8x GPU  256GB VRAM/GPU  same host  128 cores  2048GB RAM  25Gbps net
// Only fields the provider actually reported are shown — no fabricated data.
function formatSpecLine(m, chalk) {
  const parts = [];
  if (m.gpu_count && m.gpu_count > 1) parts.push(`${m.gpu_count}x GPU`);
  if (m.gpu_vram_gb) parts.push(`${m.gpu_vram_gb}GB VRAM/GPU`);
  if (m.same_host && m.gpu_count > 1) parts.push('same host');
  if (m.nvlink) parts.push('NVLink');
  if (m.cpu_cores) parts.push(`${m.cpu_cores} vCPU`);
  if (m.system_ram_gb) parts.push(`${m.system_ram_gb}GB RAM`);
  if (m.local_storage_gb) parts.push(`${m.local_storage_gb}GB storage`);
  if (m.network_up_gbps || m.network_gbps) parts.push(`${m.network_up_gbps ?? m.network_gbps}Gbps net`);
  if (m.rdma) parts.push('RDMA');
  if (m.cuda_version) parts.push(`CUDA ${m.cuda_version}`);
  if (parts.length === 0) return null;
  return `      ${chalk.dim(parts.join('  ·  '))}`;
}

// Client-side filters over fields the API doesn't filter on itself (only
// applied to a field when the match actually reports it — an offer with
// unknown RAM is never dropped just because we don't know its RAM).
function matchesSpecFilters(m, flags) {
  if (flags.minRam !== undefined && m.system_ram_gb !== undefined && m.system_ram_gb < flags.minRam) return false;
  if (flags.minVram !== undefined && m.gpu_vram_gb !== undefined && m.gpu_vram_gb < flags.minVram) return false;
  return true;
}

export async function capacityCommand(config, args, chalk) {
  const flags = parseCapacityArgs(args);
  config = await ensureLoggedInReady(config, chalk);

  // No --max-price: no cap. Availability browsing shouldn't silently hide
  // real capacity behind an unrequested price ceiling.
  const maxPrice = flags.maxPrice;

  // No --gpu: show cheapest runnable GPU across all types
  if (!flags.gpu) {
    console.log(chalk.bold('\nAvailable GPU capacity\n'));
    process.stdout.write(chalk.dim('  Checking availability...\n'));

    let data;
    try {
      const params = new URLSearchParams();
      if (maxPrice !== undefined) params.set('max_price', String(maxPrice));
      if (flags.region) params.set('region', flags.region.toUpperCase());
      if (flags.count) params.set('count', String(flags.count));
      data = await callApi(`/capacity/auto?${params}`, {
        apiKey: config.apiKey,
        baseUrl: config.baseUrl,
      });
    } catch (err) {
      if (err.errorData?.code === 'NO_CAPACITY_MATCH') {
        console.log(chalk.dim('\n  No GPU capacity available right now.\n'));
        console.log(chalk.dim('  Try again in a few minutes, or check a specific GPU with --gpu <type>.\n'));
        return;
      }
      console.error(chalk.red(`\n  ✗ Capacity check failed: ${err.message}\n`));
      process.exit(1);
    }

    console.log();
    console.log(`  ${chalk.bold('Cheapest available:')} ${chalk.cyan(data.gpu)} in ${data.region}   ${chalk.green('$' + data.price.toFixed(2) + '/hr')}`);
    const bestSpecLine = formatSpecLine(data, chalk);
    if (bestSpecLine) console.log(bestSpecLine);
    console.log();
    console.log(`  ${chalk.bold('Run now:')}`);
    console.log(chalk.cyan(`    badgr run python train.py`));
    console.log(chalk.cyan(`    badgr serve meta-llama/Llama-3.1-8B-Instruct`));
    console.log();
    console.log(chalk.dim(`  Use badgr capacity --gpu A100 to check a specific GPU type.`));
    console.log();
    return;
  }

  // --gpu specified: show availability for that type
  const gpu = flags.gpu.toUpperCase().replace('-', '_');
  const params = new URLSearchParams({ gpu });
  if (maxPrice !== undefined) params.set('max_price', String(maxPrice));
  if (flags.region) params.set('region', flags.region.toUpperCase());
  if (flags.count) params.set('count', String(flags.count));

  console.log(chalk.bold(`\nCapacity: ${gpu}\n`));
  process.stdout.write(chalk.dim('  Checking...\n'));

  let data;
  try {
    data = await callApi(`/capacity/suggestions?${params}`, {
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
    });
  } catch (err) {
    console.error(chalk.red(`\n  ✗ Capacity check failed: ${err.message}\n`));
    process.exit(1);
  }

  const matches = (data.matches ?? []).filter((m) => matchesSpecFilters(m, flags));
  if (matches.length > 0) {
    console.log(chalk.bold('\n  Available now:\n'));
    for (const m of matches) {
      console.log(`    ${chalk.green('●')} ${m.gpu} in ${m.region}   ${chalk.green('$' + m.price.toFixed(2) + '/hr')}`);
      const specLine = formatSpecLine(m, chalk);
      if (specLine) console.log(specLine);
    }
    console.log();
    const regionFlag = flags.region ? ` --region ${flags.region.toUpperCase()}` : '';
    console.log(`  ${chalk.bold('Run:')}`);
    console.log(chalk.cyan(`    badgr run python train.py --gpu ${gpu}${regionFlag}`));
    console.log();
  } else {
    const regionLabel = flags.region ? ` in ${flags.region.toUpperCase()}` : '';
    const priceLabel = maxPrice !== undefined ? ` under $${maxPrice.toFixed(2)}/hr` : '';
    console.log(chalk.dim(`\n  No ${gpu} available right now${priceLabel}${regionLabel}.\n`));

    const alternatives = data.alternatives ?? [];
    if (alternatives.length > 0) {
      console.log(chalk.bold('  Available alternatives:\n'));
      for (const a of alternatives) {
        console.log(`    ${chalk.dim('●')} ${a.gpu} in ${a.region}   $${a.price.toFixed(2)}/hr`);
      }
      console.log();
      console.log(`  ${chalk.bold('Try:')}`);
      for (const a of alternatives.slice(0, 3)) {
        console.log(chalk.cyan(`    badgr run python train.py --gpu ${a.gpu}`));
      }
      console.log();
    } else {
      console.log(chalk.dim('  No alternatives found. Try `badgr capacity` to see global availability.\n'));
    }
  }
}
