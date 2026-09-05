/**
 * Shared batch job monitor.
 *
 * After a /run job is provisioned, this module handles:
 *   wait for container start → stream logs → enforce spend/runtime caps → teardown
 *
 * Used by: badgr train, badgr transcribe, badgr embed
 */
import { callApi, terminateDeployment } from './api.js';
import { updateReceipt } from './store.js';
import { formatCliError } from './errors.js';

// Log lines that carry telemetry metadata, not user output.
const LOG_META_RE = /^\[dep-[^\]]+\] (status|gpu|region|cost|receipt|provider_status|uptime)=/;

export function fmtRuntime(ms) {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

const STARTUP  = new Set(['queued', 'provisioning', 'starting']);
const TERMINAL = new Set(['stopped', 'failed', 'completed', 'succeeded']);

async function waitForRunning(config, depId, chalk) {
  const POLL_MS    = 3000;
  const TIMEOUT_MS = 5 * 60 * 1000;
  const startMs    = Date.now();

  process.stdout.write(chalk.dim('  Starting container'));
  while (Date.now() - startMs < TIMEOUT_MS) {
    await new Promise(r => setTimeout(r, POLL_MS));
    let dep;
    try {
      dep = await callApi(`/deployments/${depId}`, {
        apiKey: config.apiKey, baseUrl: config.baseUrl, timeoutMs: 10_000,
      });
    } catch { process.stdout.write('.'); continue; }
    if (!STARTUP.has(dep.status)) { process.stdout.write('\n'); return dep; }
    process.stdout.write('.');
  }
  process.stdout.write('\n');
  return callApi(`/deployments/${depId}`, {
    apiKey: config.apiKey, baseUrl: config.baseUrl, timeoutMs: 10_000,
  });
}

/**
 * Monitor a running batch job until completion, cap, or interrupt.
 *
 * Installs a SIGINT handler — callers must not install their own.
 *
 * @param {object} config
 * @param {string} depId
 * @param {string} rcptId
 * @param {{chalk, maxRuntimeMs, maxCost, ratePerHour}} opts
 * @returns {Promise<{ status, exitCode, runtimeMs, reason }>}
 */
export async function monitorBatchJob(config, depId, rcptId, opts) {
  const { chalk, maxRuntimeMs, maxCost, ratePerHour } = opts;
  const POLL_MS = 5000;

  const startDep = await waitForRunning(config, depId, chalk);

  if (startDep.status === 'failed') {
    updateReceipt(rcptId, { status: 'failed', runtimeSeconds: 0, finalCost: 0 });
    console.error(formatCliError('JOB_INFRASTRUCTURE_FAILURE', { receiptId: rcptId }, chalk));
    return { status: 'failed', exitCode: null, runtimeMs: 0, reason: 'infrastructure' };
  }

  console.log(chalk.dim('\n  ── Running (Ctrl+C to stop) ─────────────────────────────────────\n'));

  const seenLines   = new Set();
  const attachStart = Date.now();
  let tearing       = false;
  let shuttingDown  = false;

  function handleSIGINT() { shuttingDown = true; }
  process.once('SIGINT', handleSIGINT);

  async function teardown(reason) {
    if (tearing) return;
    tearing = true;
    const msgs = {
      'max-runtime': chalk.yellow('\n  ⏱ Max runtime reached — stopping...'),
      'max-cost':    chalk.yellow('\n  💰 Spend cap reached — stopping...'),
      'interrupted': chalk.yellow('\n  Stopping...'),
    };
    console.log(msgs[reason] ?? chalk.yellow('\n  Stopping...'));
    // A 200 response only means deletion was requested, not confirmed —
    // teardown_ok reflects whether the provider resource is actually gone.
    let teardownConfirmed = false;
    try {
      const result = await terminateDeployment(config, depId);
      teardownConfirmed = result?.teardown_ok === 'ok';
    } catch {}
    const runtimeMs = Date.now() - attachStart;
    const finalCost = ratePerHour * (runtimeMs / 3_600_000);
    updateReceipt(rcptId, {
      status:         reason,
      teardownStatus: teardownConfirmed ? 'terminated' : 'failed',
      runtimeSeconds: Math.round(runtimeMs / 1000),
      finalCost,
    });
    console.log(chalk.dim(`  Runtime: ${fmtRuntime(runtimeMs)}  •  Est. cost: $${finalCost.toFixed(4)}`));
    if (teardownConfirmed) {
      console.log(chalk.dim('  Stopped. Billing ended.\n'));
    } else {
      console.log(chalk.yellow(`  Stop requested but not confirmed — resource may still be billing, check \`badgr status\` and \`badgr down ${depId}\`\n`));
    }
  }

  while (true) {
    if (shuttingDown || tearing) break;
    await new Promise(r => setTimeout(r, POLL_MS));
    if (shuttingDown || tearing) break;

    const elapsed = Date.now() - attachStart;
    const spent   = ratePerHour * (elapsed / 3_600_000);

    if (maxCost !== null && spent >= maxCost) { await teardown('max-cost');    break; }
    if (elapsed >= maxRuntimeMs)              { await teardown('max-runtime'); break; }

    let dep;
    try {
      dep = await callApi(`/deployments/${depId}`, {
        apiKey: config.apiKey, baseUrl: config.baseUrl, timeoutMs: 10_000,
      });
    } catch { continue; }

    try {
      const logData = await callApi(`/deployments/${depId}/logs`, {
        apiKey: config.apiKey, baseUrl: config.baseUrl, timeoutMs: 10_000,
      });
      for (const line of (logData?.logs ?? [])) {
        if (seenLines.has(line)) continue;
        seenLines.add(line);
        if (LOG_META_RE.test(line)) continue;
        if (/\b(gpu_util|cpu_util|provider_status|uptime)=/.test(line)) continue;
        const isErr = /^error\b/i.test(line) || /Error response from daemon/i.test(line);
        console.log(`  ${isErr ? chalk.red(line) : chalk.dim(line)}`);
      }
    } catch {}

    if (TERMINAL.has(dep.status)) {
      process.removeListener('SIGINT', handleSIGINT);
      const exitCode  = dep.exit_code ?? null;
      const runtimeMs = Date.now() - attachStart;
      const finalCost = ratePerHour * (runtimeMs / 3_600_000);
      // A 200 response only means deletion was requested, not confirmed —
      // teardown_ok reflects whether the provider resource is actually gone.
      let teardownConfirmed = false;
      try {
        const result = await terminateDeployment(config, depId);
        teardownConfirmed = result?.teardown_ok === 'ok';
      } catch {}
      updateReceipt(rcptId, {
        status:         dep.status,
        exitCode,
        teardownStatus: teardownConfirmed ? 'terminated' : 'failed',
        runtimeSeconds: Math.round(runtimeMs / 1000),
        finalCost,
      });
      return { status: dep.status, exitCode, runtimeMs, teardownConfirmed, reason: 'complete' };
    }
  }

  process.removeListener('SIGINT', handleSIGINT);

  if (shuttingDown) {
    await teardown('interrupted');
    return { status: 'interrupted', exitCode: null, runtimeMs: Date.now() - attachStart, reason: 'interrupted' };
  }

  return { status: 'capped', exitCode: null, runtimeMs: Date.now() - attachStart, reason: 'capped' };
}
