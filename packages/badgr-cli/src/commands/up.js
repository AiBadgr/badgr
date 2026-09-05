import { parseSpec, validateSpec, specLines } from '../spec.js';
import { requireApiKey } from '../config.js';
import { ensureBadgrReady } from '../onboarding.js';
import { generateDeploymentId, generateReceiptId, addDeployment, addReceipt } from '../store.js';
import { createDeployment, callApi } from '../api.js';

function printLivePlan(suggestions, gpu, chalk) {
  const { matches = [], alternatives = [] } = suggestions;

  console.log(chalk.bold('  Live availability'));
  console.log(`  ${'─'.repeat(40)}`);
  if (matches.length === 0) {
    console.log(chalk.yellow(`  No ${gpu} capacity found right now`));
  } else {
    const cheapest = matches[0];
    console.log(`  ${chalk.cyan(gpu)} available — from ${chalk.green('$' + cheapest.price.toFixed(2) + '/hr')}`);
    console.log(chalk.dim(`  ${matches.length} offer(s) found`));
  }
  console.log();

  if (alternatives.length > 0) {
    console.log(chalk.bold('  Alternatives if unavailable'));
    console.log(`  ${'─'.repeat(40)}`);
    alternatives.slice(0, 3).forEach((a, i) => {
      const diff = a.diff_desc ? chalk.dim(` — ${a.diff_desc}`) : '';
      console.log(`  ${i + 1}. ${chalk.cyan(a.gpu)} in ${a.region}  $${a.price.toFixed(2)}/hr${diff}`);
    });
    console.log();
  }
  console.log(chalk.dim('  Remove --dry-run to provision.'));
  console.log();
}

export async function upCommand(config, args, chalk) {
  const spec = parseSpec(args);
  const errors = validateSpec(spec);

  if (errors.length > 0) {
    errors.forEach(e => console.error(chalk.red(`  ✗ ${e}`)));
    return;
  }

  // ── Dry-run: show live route plan from backend ───────────────────────────
  if (spec.dryRun) {
    console.log(chalk.bold('\n🔍 Dry Run — Route Plan\n'));
    console.log(chalk.bold('  Spec'));
    console.log(`  ${'─'.repeat(40)}`);
    specLines(spec).forEach(l => console.log(`  ${l}`));
    console.log();

    requireApiKey(config);
    try {
      const params = new URLSearchParams({ gpu: spec.gpu, max_price: String(spec.maxPrice ?? 10) });
      if (spec.region) params.set('region', spec.region);
      const suggestions = await callApi(`/capacity/suggestions?${params}`, {
        apiKey: config.apiKey,
        baseUrl: config.baseUrl,
      });
      printLivePlan(suggestions, spec.gpu, chalk);
    } catch (err) {
      console.log(chalk.yellow(`  Could not fetch live availability: ${err.message}`));
      console.log(chalk.dim('  Tip: check `badgr capacity` for live data.\n'));
    }
    return;
  }

  // ── Provision via backend API ─────────────────────────────────────────────
  config = await ensureBadgrReady(config, chalk);

  console.log(chalk.bold('\n🚀 Provisioning\n'));
  console.log(chalk.bold('  Spec'));
  console.log(`  ${'─'.repeat(40)}`);
  specLines(spec).forEach(l => console.log(`  ${l}`));
  console.log();
  console.log(chalk.dim('  Finding best available GPU capacity...'));

  let dep;
  try {
    dep = await createDeployment(config, {
      workload_type: spec.type,
      model:         spec.model,
      image:         spec.image,
      gpu_type:      spec.gpu,
      gpu_count:     spec.count,
      region:        spec.region,
      max_price_per_hour: spec.maxPrice ?? undefined,
      name:          spec.name ?? undefined,
    });
  } catch (err) {
    console.error(chalk.red(`\n  ✗ Provisioning failed: ${err.message}\n`));
    return;
  }

  // Mirror to local store so gpu status/logs/receipts work offline
  const localDep = {
    id:           dep.deployment_id,
    name:         dep.name,
    type:         dep.workload_type,
    model:        dep.model,
    image:        dep.image,
    gpu:          dep.gpu_type,
    count:        dep.gpu_count,
    region:       dep.region,
    status:       dep.status,
    provider:     dep.provider,
    endpointUrl:  dep.endpoint_url || config.baseUrl,
    receiptId:    dep.receipt_id,
    createdAt:    new Date(dep.created_at * 1000).toISOString(),
    costPerHour:  dep.cost_per_hour || 0,
  };
  addDeployment(localDep);
  addReceipt({
    receiptId:    dep.receipt_id,
    action:       'badgr up',
    deploymentId: dep.deployment_id,
    spec:         { type: dep.workload_type, model: dep.model, gpu: dep.gpu_type, count: dep.gpu_count },
    route:        { lane: 2, provider: dep.provider, ratePerHour: dep.cost_per_hour },
    retries:      0,
    status:       dep.status,
    createdAt:    new Date().toISOString(),
  });

  console.log(chalk.green('\n✓ Provisioned\n'));
  console.log(`  ${chalk.bold('Deployment:')}  ${chalk.cyan(dep.deployment_id)}`);
  console.log(`  ${chalk.bold('Name:')}        ${dep.name}`);
  console.log(`  ${chalk.bold('Type:')}        ${dep.workload_type}`);
  if (dep.model) console.log(`  ${chalk.bold('Model:')}       ${dep.model}`);
  console.log(`  ${chalk.bold('GPU:')}         ${dep.gpu_type} × ${dep.gpu_count}`);
  console.log(`  ${chalk.bold('Endpoint:')}    ${chalk.cyan(dep.endpoint_url || config.baseUrl)}`);
  if (dep.cost_per_hour > 0) console.log(`  ${chalk.bold('Rate:')}        $${dep.cost_per_hour.toFixed(2)}/hr`);
  console.log(`\n  ${chalk.bold('Receipt ID:')}  ${chalk.dim(dep.receipt_id)}`);

  if (dep.workload_type === 'endpoint') {
    console.log(`\n  ${chalk.bold('Use with OpenAI client:')}`);
    const url = dep.endpoint_url || config.baseUrl;
    console.log(chalk.dim(`    client = OpenAI(api_key="sk-...", base_url="${url}")`));
    console.log(chalk.dim(`    # model: "${dep.model || 'meta-llama/Llama-3.1-8B-Instruct'}"`));
  }
  console.log();
}
