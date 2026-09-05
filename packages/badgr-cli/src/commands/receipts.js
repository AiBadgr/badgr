import { listReceipts as localReceipts, findReceipt } from '../store.js';
import { listReceipts as apiReceipts, getReceipt as apiGetReceipt, getJobStatus } from '../api.js';

function fmtMs(ms) {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
}

export function fmtRuntime(s) {
  if (s == null) return '—';
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

function printReceipt(r, chalk) {
  const id     = r.receiptId ?? r.request_id ?? r.id ?? '—';
  const ts     = r.createdAt ?? r.created_at ?? '—';
  const action = r.action ?? r.endpoint ?? '—';
  const lat    = r.latencyMs ?? r.latency_ms;

  console.log(`  ${chalk.cyan(id)}`);
  console.log(`    ${chalk.bold('action:')}   ${action}`);

  // GPU job fields (from badgr run / badgr down)
  if (r.gpu)            console.log(`    ${chalk.bold('gpu:')}      ${r.gpu}`);
  if (r.runtimeSeconds) console.log(`    ${chalk.bold('runtime:')}  ${fmtRuntime(r.runtimeSeconds)}`);
  if (r.finalCost)      console.log(`    ${chalk.bold('cost:')}     $${r.finalCost.toFixed(4)}`);
  else if (r.cost_usd)  console.log(`    ${chalk.bold('cost:')}     $${r.cost_usd.toFixed(4)}`);
  if (r.exitCode !== undefined && r.exitCode !== null) {
    console.log(`    ${chalk.bold('exit:')}     ${r.exitCode !== 0 ? chalk.red(r.exitCode) : chalk.green(r.exitCode)}`);
  }

  // API inference receipt fields
  if (lat !== undefined) console.log(`    ${chalk.bold('latency:')}  ${fmtMs(lat)}`);
  if (r.retries !== undefined) console.log(`    ${chalk.bold('retries:')}  ${r.retries}`);
  if (r.route?.ratePerHour) console.log(`    ${chalk.bold('rate:')}     $${r.route.ratePerHour.toFixed(4)}/hr`);

  if (r.failureCategory ?? r.failure_category ?? r.failure_reason) {
    const cat = r.failureCategory ?? r.failure_category ?? r.failure_reason;
    console.log(`    ${chalk.bold('failure:')}  ${chalk.red(cat)}`);
  }
  if (r.status) console.log(`    ${chalk.bold('status:')}   ${r.status}`);
  console.log(`    ${chalk.dim(ts)}`);
  console.log();
}

export async function receiptsCommand(config, args, chalk) {
  // If first arg looks like a receipt/deployment ID, fetch that single receipt
  const firstArg = args[0];
  const isSingleLookup = firstArg && !/^\d+$/.test(firstArg);

  if (isSingleLookup) {
    console.log(chalk.bold(`\n🧾 Receipt: ${firstArg}\n`));
    if (!config.apiKey) {
      console.log(chalk.dim('  Run `badgr login` to look up receipts from the API.\n'));
      return;
    }

    // Job-family receipts (badgr comfyui batch / train lora / run / serve)
    // mint a *local* receipt id that points at a job_id — the backend's
    // /v1/receipts endpoint has never heard of it (that's the separate LLM
    // inference receipt ledger), so look it up via the job's own status
    // instead of 404ing against the wrong system.
    const local = findReceipt(firstArg);
    if (local?.job_id) {
      try {
        const job = await getJobStatus(config, local.job_id);
        if (job.status === 'queued' || job.status === 'provisioning' || job.status === 'running' || job.status === 'tearing_down') {
          console.log(chalk.yellow('  Receipt is still finalizing. Try again shortly.\n'));
          console.log(`    ${chalk.bold('Job ID:')} ${local.job_id}  (status: ${job.status})\n`);
          return;
        }
        printReceipt({
          receiptId: firstArg,
          action: local.type,
          status: job.status,
          created_at: new Date(local.started_at || Date.now()).toISOString(),
          runtimeSeconds: job.elapsed_seconds,
          finalCost: job.charged_usd ?? undefined,
          failure_reason: job.failure_class,
        }, chalk);
        console.log(`    ${chalk.bold('Teardown:')} ${job.teardown_status === 'ok' ? 'succeeded' : job.teardown_status === 'failed' ? 'failed' : 'n/a'}`);
        console.log(`    ${chalk.bold('Billing:')}  ${job.billing_status === 'stopped' ? 'stopped' : 'running'}\n`);
      } catch (err) {
        // The job finished (we have a local record of a terminal receipt),
        // but the backend can't confirm it right now — don't silently show
        // nothing, since billing may or may not actually be settled.
        console.log(chalk.yellow('  Billing stopped, but receipt finalization failed.\n'));
        console.log(`    ${chalk.bold('Job ID:')} ${local.job_id}`);
        console.log(chalk.dim('    Contact support with this ID.\n'));
      }
      return;
    }

    try {
      const r = await apiGetReceipt(config, firstArg);
      printReceipt(r, chalk);
    } catch (err) {
      console.log(chalk.yellow(`  Receipt not found: ${err.message}\n`));
    }
    return;
  }

  const limit = parseInt(firstArg ?? '10', 10);

  console.log(chalk.bold('\n🧾 Receipts\n'));

  // ── Local CLI action receipts (badgr run / badgr down) ─────────────────
  const local = localReceipts(limit);
  if (local.length > 0) {
    console.log(chalk.bold('  CLI Actions\n'));
    local.forEach(r => printReceipt(r, chalk));
  }

  // ── Backend receipts (GET /v1/receipts) ────────────────────────────────
  if (!config.apiKey) {
    console.log(chalk.dim('  Run `badgr login` to see inference receipts from the API.\n'));
    return;
  }

  console.log(chalk.bold('  API Receipts\n'));
  try {
    const data = await apiReceipts(config, { limit });
    const rows = data?.data ?? data?.receipts ?? [];

    if (rows.length === 0) {
      console.log(chalk.dim('  No receipts found.\n'));
      return;
    }

    rows.forEach(r => printReceipt(r, chalk));

    if (data?.has_more) {
      console.log(chalk.dim(`  … more available. badgr receipts ${limit * 2}\n`));
    }
  } catch (err) {
    console.log(chalk.yellow(`  Could not fetch API receipts: ${err.message}\n`));
  }
}
