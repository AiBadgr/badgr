// Shared staged-progress rendering used by `badgr serve` and `badgr run` —
// numbered stage lines plus an in-place-redrawing status block, so neither
// command spams repeated identical loading lines.

import { getCapacityPreview } from './api.js';

export function stage(n, total, label) {
  return `  [${n}/${total}] ${label}`;
}

export function stageDone(n, total, label) {
  return `  [${n}/${total}] ${label} done`;
}

// Redraws a fixed-height status block in place instead of appending new
// lines each tick — satisfies "no repeated identical loading lines" while
// still showing live elapsed time. Returns the new line count to pass back
// in as prevLineCount on the next call.
export function writeBlock(prevLineCount, lines) {
  if (prevLineCount > 0) process.stdout.write(`\x1b[${prevLineCount}A`);
  for (const line of lines) process.stdout.write('\x1b[2K' + line + '\n');
  return lines.length;
}

export function clearBlock(lineCount) {
  if (lineCount <= 0) return;
  process.stdout.write(`\x1b[${lineCount}A`);
  for (let i = 0; i < lineCount; i++) process.stdout.write('\x1b[2K\n');
  process.stdout.write(`\x1b[${lineCount}A`);
}

// The live block shown while a stage is in progress — same shape for both
// `badgr serve` (deployment) and `badgr run` (job): elapsed time, a status
// word, an *estimated* spend (never presented as confirmed while billing is
// still live), and the exact commands to inspect logs or stop billing.
/**
 * One line for the live block while a launch may be falling back: which attempt is running and how much of the
 * shared --startup-timeout budget is left. `attempts` is the deployment's attempt_evidence (one entry per offer
 * tried so far); null when there is nothing worth saying (first attempt, no explicit budget).
 */
export function launchBudgetNote({ attempts, budgetSec, elapsedSec }) {
  const tried = Array.isArray(attempts) ? attempts.length : 0;
  const parts = [];
  if (tried > 0) {
    const last = attempts[tried - 1]?.outcome;
    parts.push(`attempt ${tried + 1} (${tried} earlier offer${tried === 1 ? '' : 's'} did not work${last ? `, last: ${last}` : ''})`);
  }
  if (budgetSec && budgetSec > 0) {
    const left = Math.max(0, Math.round(budgetSec - elapsedSec));
    parts.push(`${Math.floor(left / 60)}m ${String(left % 60).padStart(2, '0')}s of the ${Math.round(budgetSec / 60)}m launch budget left`);
  }
  return parts.length ? parts.join(', ') : null;
}

export function renderLiveBlock(chalk, { stageLine, elapsedSec, statusWord, spend, id, maxCost, launchNote }) {
  const spendLine = maxCost
    ? `        Estimated spend: ~$${spend.toFixed(2)} / $${maxCost.toFixed(2)}`
    : `        Estimated spend: ~$${spend.toFixed(2)}`;
  return [
    chalk.dim(`${stageLine} ${elapsedSec}s elapsed`),
    chalk.dim(`        Status: ${statusWord}`),
    ...(launchNote ? [chalk.dim(`        Launch: ${launchNote}`)] : []),
    chalk.dim(spendLine),
    chalk.dim(`        Logs: badgr logs ${id}`),
    chalk.dim(`        Stop billing: badgr down ${id}`),
  ];
}

// ---------------------------------------------------------------------------
// GET /v1/jobs/{id} polling — shared by every command that submits through
// the productized job API (comfy.batch, train.lora, custom.run, model.serve,
// image.generate) instead of the raw /deployments API. Surfaces the shared
// progress contract (stage/health/progress_current/progress_total/...) and
// makes backend failures and poll failures visible instead of swallowing
// them, per the job-reliability spec.
// ---------------------------------------------------------------------------

export const TERMINAL_JOB_STATUSES = new Set(['completed', 'failed', 'canceled']);

// After this many consecutive poll failures, warn the user we've lost contact.
const POLL_FAIL_WARN_THRESHOLD = 3;
// After this many, stop polling and report clearly instead of hanging forever.
const POLL_FAIL_GIVEUP_THRESHOLD = 8;

/**
 * Poll GET /jobs/{id} until it reaches a terminal status (or maxMs elapses).
 * `callApi` is injected (rather than imported) to avoid a circular import
 * with api.js and to keep this module easy to unit test.
 */
export async function pollJobUntilTerminal(callApi, config, jobId, { chalk, maxMs, pollMs = 15000 } = {}) {
  const startMs = Date.now();
  let consecutiveFailures = 0;
  let lastDetail = null;
  let warned = false;
  let announcedRetry = false;

  while (Date.now() - startMs < maxMs) {
    await new Promise(r => setTimeout(r, pollMs));

    let detail;
    try {
      detail = await callApi(`/jobs/${jobId}`, { apiKey: config.apiKey, baseUrl: config.baseUrl });
    } catch (err) {
      consecutiveFailures++;
      if (consecutiveFailures >= POLL_FAIL_WARN_THRESHOLD && !warned) {
        const lostSec = Math.round((consecutiveFailures * pollMs) / 1000);
        process.stdout.write(
          `\n${chalk.yellow(`  ⚠ Lost contact with Badgr for ~${lostSec}s (${err.message}). ` +
            `Last known status: ${lastDetail?.status || 'unknown'}`)}\n`
        );
        warned = true;
      }
      if (consecutiveFailures >= POLL_FAIL_GIVEUP_THRESHOLD) {
        return { outcome: 'polling_failed', detail: lastDetail, jobId };
      }
      continue;
    }
    consecutiveFailures = 0;
    warned = false;
    lastDetail = detail;

    // One-time announcement of the automatic retry-on-a-different-route —
    // printed once per retry (not every poll tick) so it reads as an event,
    // not a repeated status line. See the backend's own retrying_different_route
    // stage — this is what "one safe retry" looks like from the CLI.
    if (detail.stage === 'retrying_different_route' && !announcedRetry) {
      announcedRetry = true;
      const teardown = detail.teardown_status === 'ok' ? 'succeeded'
        : detail.teardown_status === 'failed' ? 'failed — run `badgr status` to check'
        : 'pending';
      process.stdout.write(
        `\n${chalk.yellow(`      ${detail.progress_message || 'Retrying on a different route...'}`)}\n` +
        `      ${chalk.dim(`Previous attempt teardown: ${teardown}`)}\n` +
        `      ${chalk.dim('Billing: stopped')}\n`
      );
    } else if (detail.stage !== 'retrying_different_route') {
      announcedRetry = false;
    }

    const elapsedSec = detail.elapsed_seconds ?? Math.floor((Date.now() - startMs) / 1000);
    const label = detail.stage_label || detail.status;
    const counter = (detail.progress_current != null && detail.progress_total != null)
      ? `  ${detail.progress_current}/${detail.progress_total}${detail.progress_unit ? ' ' + detail.progress_unit : ''}`
      : '';
    const healthWord = detail.health || detail.status;
    const latest = detail.progress_message ? `  Latest: ${detail.progress_message}` : '';
    process.stdout.write(
      `\r\x1b[2K  [${label}]${counter}  ${elapsedSec}s elapsed  Status: ${healthWord}${latest}`
    );

    if (TERMINAL_JOB_STATUSES.has(detail.status)) {
      process.stdout.write('\n');
      return { outcome: detail.status, detail, jobId };
    }
  }

  return { outcome: 'timed_out', detail: lastDetail, jobId };
}

function _formatElapsed(seconds) {
  if (seconds == null) return 'unknown';
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}m ${s}s`;
}

/**
 * Prints the `Class:`/`Next:` lines for a failed GpuDeployment (the raw
 * /deployments/{id} path used by `badgr run`/`badgr serve`/`badgr comfyui run`)
 * using the exact same failure_class/next_action fields — computed by the
 * same backend classify_failure()/next_step_for() functions —
 * that renderJobClosingBlock below already prints for the productized
 * /v1/jobs path (comfy.batch, train.lora, custom.run, model.serve). One
 * failure-class vocabulary shown the same way regardless of which API path
 * a command happens to use.
 */
export function printFailureClass(chalk, dep) {
  if (!dep?.failure_class) return;
  console.error(chalk.dim(`  Class: ${dep.failure_class}`));
  if (dep.next_action) console.error(chalk.dim(`  Next: ${dep.next_action}`));
}

/**
 * The standard closing block shown by every job-family CLI command
 * (comfy.batch, train.lora, custom.run, model.serve) once GET /jobs/{id}
 * reaches a terminal status — same shape regardless of job type, so a user
 * always sees runtime/teardown/billing/logs/receipt in the same place.
 */
export function renderJobClosingBlock(chalk, detail, rcptId) {
  const elapsed = _formatElapsed(detail.elapsed_seconds);
  const teardown = detail.teardown_status === 'ok' ? 'succeeded'
    : detail.teardown_status === 'failed' ? 'failed — run `badgr status` to check'
    : detail.status === 'completed' || detail.status === 'failed' || detail.status === 'canceled' ? 'not required'
    : 'pending';
  const billing = detail.billing_status === 'stopped' ? 'stopped' : 'running';

  const lines = [];
  if (detail.status === 'completed') {
    lines.push(chalk.green('\n  Complete\n'));
    lines.push(`  Runtime: ${elapsed}`);
    if (detail.charged_usd != null) lines.push(`  Estimated cost: ~$${detail.charged_usd.toFixed(2)}`);
  } else if (detail.status === 'failed') {
    const capped = detail.failure_class === 'runtime_cap_reached' || detail.failure_class === 'spend_cap_reached';
    const headline = detail.error?.message || detail.progress_message || 'Job failed';
    lines.push(chalk[capped ? 'yellow' : 'red'](`\n  ${capped ? 'Stopped — limit reached' : 'Failed'} — ${headline}\n`));
    if (detail.failure_class) lines.push(`  Class: ${detail.failure_class}`);
    if (detail.stage) lines.push(`  Stage: ${detail.stage}`);
    lines.push(`  Runtime: ${elapsed}`);
    if (detail.progress_current != null && detail.progress_total != null) {
      lines.push(`  Progress: ${detail.progress_current}/${detail.progress_total}${detail.progress_unit ? ' ' + detail.progress_unit : ''}`);
    }
  } else if (detail.status === 'canceled') {
    lines.push(chalk.yellow('\n  Cancelled by user\n'));
    lines.push(`  Runtime: ${elapsed}`);
  } else {
    lines.push(chalk.yellow(`\n  Still running — detached (status: ${detail.status})\n`));
  }

  lines.push(`  Teardown: ${teardown}`);
  lines.push(`  Billing: ${billing}`);
  lines.push(`  Logs: badgr logs ${detail.job_id}`);
  lines.push(`  Job ID: ${detail.job_id}`);
  if (rcptId) lines.push(`  Receipt: badgr receipts ${rcptId}`);
  if (detail.status === 'failed' && detail.next_action) lines.push(`  Next: ${detail.next_action}`);

  return lines.join('\n') + '\n';
}

// Shared across every dry-run preview that shows routing tier — normalizeTier()
// already collapses anything else to 1, so this only ever distinguishes 1 vs 2.
export function formatTierLabel(tier) {
  return tier === 2 ? '2 (marketplace)' : '1 (managed)';
}

/**
 * Shared "live capacity preview" block for GPU-provisioning dry runs
 * (badgr serve/run/comfyui/train/batch/sbatch --dry-run). Calls the
 * no-provisioning GET /v1/capacity/suggestions route (api.js's
 * getCapacityPreview) and prints an observed rate/alternatives — same shape
 * `badgr up --dry-run` already showed, now reused everywhere else instead of
 * every dry-run only echoing back the flags the user typed. Best-effort:
 * a failed or empty lookup prints a one-line fallback, never blocks or
 * throws, since a dry run must always finish even if live pricing can't be
 * reached (offline, GPU not currently listed, transient API error, etc).
 */
export async function printCapacityPreview(chalk, config, { gpu, region, maxPrice }) {
  if (!gpu || gpu === 'AUTO' || gpu === 'NONE') {
    console.log(chalk.dim(`  GPU is auto-selected — resolved to a specific type and priced at provision time.`));
    console.log();
    return;
  }
  try {
    const suggestions = await getCapacityPreview(config, { gpu, region, maxPrice });
    const matches = suggestions?.matches ?? suggestions?.routes ?? [];
    const alternatives = suggestions?.alternatives ?? [];
    console.log(chalk.bold('  Live capacity'));
    if (matches.length === 0) {
      console.log(chalk.yellow(`  No ${gpu} capacity found right now`));
    } else {
      const cheapest = matches[0];
      console.log(`  ${chalk.cyan(gpu)} available — from ${chalk.green('$' + cheapest.price.toFixed(2) + '/hr')} (${matches.length} offer(s), tier ${cheapest.tier})`);
    }
    if (alternatives.length > 0) {
      alternatives.slice(0, 2).forEach(a => {
        console.log(chalk.dim(`    alt: ${a.gpu} in ${a.region}  $${a.price.toFixed(2)}/hr${a.diff_desc ? ` — ${a.diff_desc}` : ''}`));
      });
    }
    console.log();
  } catch (err) {
    console.log(chalk.dim(`  Live capacity: could not fetch (${err.message})`));
    console.log();
  }
}
