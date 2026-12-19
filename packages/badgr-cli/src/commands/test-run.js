import { ensureBadgrReady } from '../onboarding.js';
import { callApi, terminateDeployment } from '../api.js';
import { addReceipt, generateReceiptId } from '../store.js';

// max $0.80/hr × 2 min ≈ $0.027 total spend cap
const TEST_MAX_PRICE  = 0.80;
const TEST_MAX_RUNTIME_MS = 2 * 60 * 1000;
const TEST_COMMAND    = ['python', '-c', "print('hello from badgr')"];
// Use alpine (7MB) instead of slim (50MB) — dramatically faster image pull for smoke tests.
// Falls back gracefully: alpine has python3 and supports the test command identically.
const TEST_IMAGE      = 'python:3.11-alpine@sha256:d9368b3a5ac59afea7b5d4f2e2aea0941dbf9fdee9c369c5bec00b98244bc929';
const EXPECTED_OUTPUT = 'hello from badgr';

// --provider flag resolves to a backend tier value.
// 'tier1' → managed routing (default), 'tier2' → marketplace routing.
const PROVIDER_TO_TIER = { tier1: '1', tier2: '2' };

export function parseTestArgs(args) {
  const flags = {};
  let i = 0;
  while (i < args.length) {
    if (args[i] === '--provider' && args[i + 1]) { flags.provider = args[++i]; i++; continue; }
    if (args[i] === '--no-tier-fallback') { flags.noTierFallback = true; i++; continue; }
    i++;
  }
  return flags;
}

function step(chalk, ok, msg, detail = '') {
  const icon = ok ? chalk.green('✓') : chalk.red('✗');
  const suffix = detail ? chalk.dim(` — ${detail}`) : '';
  console.log(`  ${icon} ${msg}${suffix}`);
}

async function pollStatus(config, depId, targetStatuses, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 3000));
    try {
      const dep = await callApi(`/deployments/${depId}`, {
        apiKey: config.apiKey,
        baseUrl: config.baseUrl,
      });
      if (targetStatuses.has(dep.status)) return dep;
    } catch { /* retry */ }
  }
  return null;
}

async function pollOutputOrDone(config, depId, expected, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 3000));
    try {
      const dep = await callApi(`/deployments/${depId}`, {
        apiKey: config.apiKey,
        baseUrl: config.baseUrl,
      });
      if (dep.status === 'succeeded' || dep.status === 'failed') {
        const data = await callApi(`/deployments/${depId}/logs`, {
          apiKey: config.apiKey,
          baseUrl: config.baseUrl,
        });
        const lines = data?.logs ?? [];
        return {
          done: true,
          ok: dep.status === 'succeeded' && lines.some(l => l.includes(expected)),
          exitCode: dep.exit_code,
        };
      }
      const data = await callApi(`/deployments/${depId}/logs`, {
        apiKey: config.apiKey,
        baseUrl: config.baseUrl,
      });
      const lines = data?.logs ?? [];
      if (lines.some(l => l.includes(expected))) return { done: true, ok: true, exitCode: 0 };
    } catch { /* retry */ }
  }
  return { done: false, ok: false, exitCode: null };
}

export async function testCommand(config, args, chalk) {
  config = await ensureBadgrReady(config, chalk);

  const flags = parseTestArgs(Array.isArray(args) ? args : []);
  const providerKey = flags.provider ? flags.provider.toLowerCase() : 'tier1';

  if (providerKey === 'secondary') {
    // Secondary dispatch provider uses a webhook model, not direct GPU rental.
    // Verify the backend reports it as configured.
    console.log(chalk.bold('\n⚡ Testing secondary dispatch provider\n'));
    let routes;
    try {
      routes = await callApi('/compute/routes', { apiKey: config.apiKey, baseUrl: config.baseUrl });
    } catch {
      routes = null;
    }
    const secondaryRoute = Array.isArray(routes) ? routes.find(r => r.tier === '2') : null;
    if (secondaryRoute?.available) {
      step(chalk, true, 'Secondary provider configured');
      console.log(chalk.green('\n  ✓ Secondary dispatch provider is ready\n'));
    } else {
      step(chalk, false, 'Secondary provider configured', 'contact support to enable secondary dispatch');
      console.log(chalk.red('\n  ✗ Secondary dispatch provider is not configured\n'));
      process.exit(1);
    }
    return;
  }

  const tier = PROVIDER_TO_TIER[providerKey] ?? '1';
  const tierLabel = tier === '1' ? 'tier 1 (managed routing)' : 'tier 2 (marketplace routing)';

  console.log(chalk.bold('\n⚡ Running end-to-end test\n'));
  console.log(chalk.dim(`  Command:  ${TEST_COMMAND.join(' ')}`));
  console.log(chalk.dim(`  Routing:  ${tier === '1' ? 'tier 1 — managed provider routing' : 'tier 2 — marketplace routing'}`));
  const maxSpend = TEST_MAX_PRICE * (TEST_MAX_RUNTIME_MS / 3_600_000);
  console.log(chalk.dim(`  Budget:   max $${TEST_MAX_PRICE.toFixed(2)}/hr · 2 minute cap (~$${maxSpend.toFixed(2)} max)`));
  console.log();

  const rcptId = generateReceiptId();
  let depId;

  // ── 1. Provision ─────────────────────────────────────────────────────────
  process.stdout.write(chalk.dim(`  Provisioning GPU (${tierLabel})...\n`));
  let dep;
  const baseBody = {
    command: TEST_COMMAND,
    image:   TEST_IMAGE,
    gpu:     'auto',
    max_price_per_hour: TEST_MAX_PRICE,
  };
  try {
    dep = await callApi('/run', {
      method: 'POST',
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      body: { ...baseBody, tier },
    });
  } catch (err) {
    if (err.errorData?.code === 'NO_CAPACITY_MATCH' && tier === '1' && !flags.noTierFallback) {
      process.stdout.write('\n');
      process.stdout.write(chalk.dim('  No tier 1 capacity — trying tier 2 marketplace routing...'));
      try {
        dep = await callApi('/run', {
          method: 'POST',
          apiKey: config.apiKey,
          baseUrl: config.baseUrl,
          body: { ...baseBody, tier: '2' },
        });
      } catch (err2) {
        process.stdout.write('\n');
        step(chalk, false, 'Provisioned', err2.message);
        console.log();
        console.error(chalk.red('  Test failed — no GPU capacity available on any provider.\n'));
        process.exit(1);
      }
    } else if (err.errorData?.code === 'NO_CAPACITY_MATCH' && flags.noTierFallback) {
      process.stdout.write('\n');
      step(chalk, false, 'Provisioned', 'no tier 1 capacity');
      console.log();
      console.error(chalk.red('  Test failed — no tier 1 capacity (strict mode, no tier 2 fallback).\n'));
      process.exit(1);
    } else {
      process.stdout.write('\n');
      step(chalk, false, 'Provisioned', err.message);
      console.log();
      console.error(chalk.red('  Test failed — could not provision GPU.\n'));
      process.exit(1);
    }
  }
  depId = dep.deployment_id;
  process.stdout.write('\n');
  step(chalk, true, 'Provisioned', `${dep.deployment_id} on ${dep.gpu_type}`);

  // ── 2. Container started ─────────────────────────────────────────────────
  process.stdout.write(chalk.dim('  Waiting for container to start...'));
  const started = await pollStatus(
    config, depId,
    // Modal serverless jobs may skip straight to succeeded when the callback fires.
    new Set(['running', 'starting', 'succeeded', 'failed', 'stopped', 'completed']),
    TEST_MAX_RUNTIME_MS,
  );
  process.stdout.write('\n');

  if (!started || started.status === 'failed') {
    step(chalk, false, 'Container started', started?.status ?? 'timeout');
    console.log();
    console.error(chalk.red('  Test failed — container did not start.\n'));
    try { await terminateDeployment(config, depId); } catch { /* best-effort */ }
    process.exit(1);
  }
  step(chalk, true, 'Container started');

  // ── 3. Command output ────────────────────────────────────────────────────
  process.stdout.write(chalk.dim('  Checking command output...'));
  const outputResult = await pollOutputOrDone(config, depId, EXPECTED_OUTPUT, 90_000);
  process.stdout.write('\n');
  const gotOutput = outputResult.ok;
  if (gotOutput) {
    step(chalk, true, 'Command printed output');
  } else if (outputResult.done && outputResult.exitCode !== 0) {
    step(chalk, false, 'Command printed output', `exit ${outputResult.exitCode}`);
  } else {
    step(chalk, false, 'Command printed output', 'not found in logs (logs may be buffered)');
  }

  // ── 4. Stop billing ──────────────────────────────────────────────────────
  process.stdout.write(chalk.dim('  Stopping deployment...'));
  let stopped = false;
  try {
    // A 200 response only means deletion was requested, not confirmed —
    // teardown_ok reflects whether the provider resource is actually gone.
    const result = await terminateDeployment(config, depId);
    stopped = result?.teardown_ok === 'ok';
  } catch { /* best-effort */ }
  process.stdout.write('\n');
  step(chalk, stopped, 'Billing stopped');

  // ── 5. Receipt ───────────────────────────────────────────────────────────
  addReceipt({
    receiptId:    rcptId,
    action:       'badgr test',
    deploymentId: depId,
    gpu:          dep.gpu_type,
    status:       gotOutput ? 'test_passed' : 'test_failed',
    createdAt:    new Date().toISOString(),
  });
  step(chalk, true, 'Receipt created', rcptId);

  // ── Summary ──────────────────────────────────────────────────────────────
  console.log();
  const passed = stopped && gotOutput;
  if (passed) {
    console.log(chalk.green(chalk.bold('  ✓ Test passed\n')));
  } else {
    if (!gotOutput) {
      console.error(chalk.red('  Test failed — expected output not found in logs\n'));
    } else {
      console.error(chalk.red('  Test failed — could not stop billing\n'));
    }
    process.exit(1);
  }
}
