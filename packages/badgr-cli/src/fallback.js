import readline from 'readline';
import { CATALOG, formatCliError } from './errors.js';

// ── Shared routing helpers ────────────────────────────────────────────────────

/** Rates above this threshold trigger a visible warning when no --max-cost is set. */
export const HIGH_RATE_THRESHOLD = 3.00;

// ── badgr run --smoke defaults ────────────────────────────────────────────────
// Hardcoded default smoke caps, not a config system — --max-cost/--max-runtime
// still override them when passed explicitly (see run.js). The goal is to stop
// expensive local smoke tests by default, not build another configuration system.
export const SMOKE_MAX_COST_USD = 0.25;
export const SMOKE_MAX_RUNTIME_MINUTES = 10;

/** Normalise --tier flag variants to '1' or '2'. */
export function normalizeTier(tier) {
  return (tier === '2' || tier === 'tier2' || tier === 'tier-2') ? '2' : (tier || '1');
}

/**
 * Sentinel error thrown when callWithFallback cannot provision capacity.
 * The message is already formatted for display; callers should print it and exit.
 */
export class CapacityError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CapacityError';
    this.isCapacityError = true;
  }
}

/**
 * A PROVISIONING_TIMEOUT response only means the server stopped waiting for this request; the
 * provisioning attempt keeps running and may still start (and bill) the resource. When the response
 * names the deployment, the CLI can adopt it instead of exiting and leaving it behind.
 * Returns the deployment record, or null when it cannot be read yet.
 */
async function adoptTimedOutDeployment(callApi, callOpts, deploymentId, { attempts = 5, delayMs = 2000 } = {}) {
  for (let i = 0; i < attempts; i++) {
    try {
      const dep = await callApi(`/deployments/${deploymentId}`, { apiKey: callOpts.apiKey, baseUrl: callOpts.baseUrl, timeoutMs: 10_000 });
      if (dep && typeof dep === 'object') return { ...dep, deployment_id: dep.deployment_id || deploymentId };
    } catch { /* record may not be readable for a moment; retry */ }
    await new Promise(r => setTimeout(r, delayMs));
  }
  return null;
}

/**
 * Submit one deployment. Provider and tier fallback are backend-owned.
 * Returns the deployment object on success.
 * Throws CapacityError (pre-formatted for display) on unrecoverable failure.
 * Re-throws payment errors (err.isPaymentRequired) for callers to handle.
 *
 * @param {string}   endpoint          - '/run' or '/serve'
 * @param {object}   callOpts          - { apiKey, baseUrl }
 * @param {function} buildBody         - (tierOverride?) => body object
 * @param {string}   effectiveTier
 * @param {object}   chalk
 * @param {object}   labels            - { thing: 'job'|'endpoint', cmd: 'badgr run'|'badgr serve' }
 */
export async function callWithFallback(endpoint, callOpts, buildBody, effectiveTier, chalk, labels, options = {}) {
  const { callApi } = await import('./api.js');
  const thing = labels?.thing ?? 'job';
  const cmd   = labels?.cmd   ?? 'badgr run';

  // 220s: comfortably above backend's BADGR_PROVISION_TIMEOUT_SECONDS (default
  // 200s, itself set above the backend's own 180s routing-search
  // deadline). Found live: the previous 130s value fired before the server's
  // own (then-120s) deadline could, so the CLI reported "failed to submit"
  // for jobs that had actually been created and were already billing —
  // aborting client-side never cancels the server's in-flight work.
  async function attempt(body) {
    return callApi(endpoint, { method: 'POST', ...callOpts, body, timeoutMs: 220_000 });
  }

  // Map server error codes → catalog keys and extract context for templates.
  function buildCapacityError(err, isFallback) {
    const d    = err.errorData ?? {};
    const code = d.code ?? '';

    // Internal fields: shown only with BADGR_DEBUG=1
    const internal = {
      ...(d.debug_error ? { detail: d.debug_error } : {}),
      ...(d.filters     ? { filters: JSON.stringify(d.filters) } : {}),
    };

    // Map server codes → catalog keys + context
    const serverToKey = {
      NO_CAPACITY:           'NO_CAPACITY',
      NO_CAPACITY_MATCH:     'NO_CAPACITY',
      PROVISIONING_TIMEOUT:  'PROVISIONING_TIMEOUT',
      PROVISIONING_FAILED:   'PROVISIONING_FAILED',
      PROVIDER_ADAPTER_ERROR:'PROVISIONING_FAILED',
      INVALID_GPU:           'INVALID_GPU',
      INVALID_MODEL:         'INVALID_MODEL',
      INSUFFICIENT_VRAM:     'INSUFFICIENT_VRAM',
      MAX_COST_TOO_LOW:      'MAX_COST_TOO_LOW',
    };

    const key = serverToKey[code];
    if (key) {
      const ctx = {
        gpu:              d.filters?.gpu ?? d.gpu,
        // Server uses the literal string "any" as a filters.region placeholder
        // when no region was requested — don't surface that as if the user
        // had actually asked for a region named "any" (e.g. "in any right now").
        region:           d.filters?.region && d.filters.region !== 'any' ? d.filters.region : undefined,
        failure_category: d.failure_category,
        low_cost_failed:  d.low_cost_provider_failed,
        server_message:   d.message,
        alternatives:     d.alternatives,
        deployment_id:    d.deployment_id,
      };
      const capErr = new CapacityError(formatCliError(key, ctx, chalk, internal));
      if (d.deployment_id) capErr.deploymentId = d.deployment_id;
      return capErr;
    }

    // Unknown / generic error — safe fallback with no internal details exposed
    const fallbackMsg =
      chalk.red(`\n  ✗ Could not start ${thing}: ${err.message}\n`) +
      chalk.dim(`  Run BADGR_DEBUG=1 ${cmd} … for a full trace.`) +
      (!isFallback ? '\n' + chalk.dim('  Check config: badgr config\n') : '');
    return new CapacityError(fallbackMsg);
  }

  // First attempt
  let firstErr;
  try {
    return await attempt(buildBody());
  } catch (err) {
    if (err.isPaymentRequired || err.isDuplicate) throw err;
    firstErr = err;
  }

  // A stale/expired/revoked API key is not capacity trouble — the request
  // never got past auth, so retrying against another provider or expanding
  // to tier-2 can't help and just prints misleading "expanding search"
  // language over a problem those retries cannot fix. Short-circuit before
  // any fallback attempt — but in an interactive terminal, "short-circuit"
  // means offering the same browser login-and-resume flow every other
  // auth failure gets, not just printing a hint and exiting: the person is
  // sitting right there. Retry exactly once with the fresh key; a repeat
  // 401/403 (or non-interactive/CI) falls through to the plain AUTH_FAILED
  // message, same as before this existed.
  if (firstErr.httpStatus === 401 || firstErr.httpStatus === 403) {
    if (process.stdin.isTTY && process.stdout.isTTY) {
      try {
        const { ensureLoggedIn } = await import('./onboarding.js');
        console.log(chalk.yellow('\n  Your saved API key was rejected. Signing in again...'));
        const fresh = await ensureLoggedIn({ apiKey: callOpts.apiKey, baseUrl: callOpts.baseUrl }, chalk);
        callOpts.apiKey = fresh.apiKey;
        return await attempt(buildBody());
      } catch (retryErr) {
        if (retryErr.isPaymentRequired || retryErr.isDuplicate) throw retryErr;
        // Falls through to the same AUTH_FAILED message below, whether the
        // re-login itself failed or the retried request 401/403'd again.
      }
    }
    throw new CapacityError(formatCliError('AUTH_FAILED', {}, chalk));
  }

  const d = firstErr.errorData;

  if (options.adoptOnTimeout && d?.code === 'PROVISIONING_TIMEOUT' && d.deployment_id) {
    console.log(chalk.yellow(`\n  Provisioning is taking longer than the first wait (${d.deployment_id}). It is still running on the server, so Badgr is following it.`));
    const adopted = await adoptTimedOutDeployment(callApi, callOpts, d.deployment_id);
    if (adopted) return adopted;
  }

  // No client-side "provider retry" here on purpose. The backend's own
  // provisioning logic already tries every viable provider/offer for a
  // request within the ONE deployment it creates before ever returning a
  // failure -- a PROVISIONING_FAILED/PROVIDER_ADAPTER_ERROR response means
  // that whole internal search already ran and a real, billable resource
  // was very likely created and destroyed along the way (the backend only
  // reports these codes once a resource actually existed). A second /run
  // or /serve call here would
  // be an entirely new deployment repeating that same internal search from
  // scratch -- duplicate billable exposure for a workload that was never a
  // capacity problem in the first place. This CLI previously did retry
  // once here with a `prefer_different_provider` flag the backend never
  // actually reads (dead parameter, verified against the API source) --
  // that retry never changed routing behavior, it just doubled exposure.
  // A truthful WORKLOAD_START_FAILED/COMMAND_NOT_FOUND response (see
  // serverToKey below) isn't even reachable here -- CapacityError is only
  // for the capacity-flavored codes this function's own contract covers.

  // The backend owns all provider and tier expansion for the deployment.
  // Even NO_CAPACITY is terminal for this one submission: a second POST
  // would create a second deployment id and split cleanup/audit ownership.

  throw buildCapacityError(firstErr, false);
}

// ── GPU fallback prompt ───────────────────────────────────────────────────────

// GPU descriptions for display only — no scoring logic lives here.
const GPU_DISPLAY = {
  RTX_3080: { desc: 'Dev, light inference' },
  RTX_3090: { desc: 'Dev, inference' },
  RTX_4080: { desc: 'Inference and dev workloads' },
  RTX_4090: { desc: 'Inference, training, dev' },
  L40S:     { desc: 'Inference, vLLM, batch jobs' },
  A6000:    { desc: 'Training, large models, inference' },
  A100:     { desc: 'Large-scale training and inference' },
  H100:     { desc: 'Large model training, best throughput' },
};

/**
 * Sort alternatives for display.
 */
export function rankAlternatives(requestedGpu, alternatives, mode = 'closest') {
  if (!alternatives || alternatives.length === 0) return [];
  if (mode === 'cheapest') return [...alternatives].sort((a, b) => a.price - b.price);
  if (alternatives.some(a => a.rank != null)) {
    return [...alternatives].sort((a, b) => (a.rank ?? 999) - (b.rank ?? 999));
  }
  return [...alternatives].sort((a, b) => a.price - b.price);
}

/**
 * One-line diff for display.
 */
export function diffDescription(requestedGpu, altGpu, alt = {}) {
  return alt.diff_desc || '';
}

function ask(prompt) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => rl.question(prompt, ans => { rl.close(); resolve(ans.trim()); }));
}

/**
 * Show the interactive fallback prompt and return the chosen alternative or null.
 * Non-TTY environments auto-select the top-ranked option.
 */
export async function promptFallback(requestedGpu, ranked, chalk) {
  if (ranked.length === 0) return null;

  const top    = ranked[0];
  const others = ranked.slice(1, 4);
  const topDisp = GPU_DISPLAY[top.gpu];

  console.log(chalk.yellow(`\n  ${requestedGpu} isn't available right now.\n`));
  console.log(chalk.bold('  Closest match:'));
  console.log(`    ${chalk.cyan(top.gpu)} in ${top.region}`);
  console.log(`    ${chalk.green('$' + top.price.toFixed(2) + '/hr')} estimated price`);
  if (top.diff_desc) console.log(`    ${chalk.dim(top.diff_desc)}`);
  else if (topDisp?.desc) console.log(`    ${topDisp.desc}`);
  console.log(chalk.dim('    (availability estimated from market data — not pre-verified)'));
  console.log();

  if (!process.stdin.isTTY) {
    console.log(chalk.dim(`  Auto-selecting ${top.gpu} (non-interactive).`));
    return top;
  }

  console.log(`  Press ${chalk.bold('Enter')} to run on ${chalk.cyan(top.gpu)}`);
  if (others.length > 0) {
    console.log('  or type:');
    for (const [i, alt] of others.entries()) {
      const disp = GPU_DISPLAY[alt.gpu];
      const hint = disp ? disp.desc.split(',')[0].toLowerCase() : '';
      console.log(`    ${chalk.bold(String(i + 1))} = ${alt.gpu}${hint ? ', ' + hint : ''}`);
    }
  }
  console.log(`    ${chalk.bold('q')} = cancel`);
  console.log();

  const answer = await ask('  > ');

  if (answer === '') return top;
  if (answer.toLowerCase() === 'q') return null;

  const idx = parseInt(answer, 10);
  if (!isNaN(idx) && idx >= 1 && idx <= others.length) return others[idx - 1];

  console.log(chalk.dim(`  Unrecognised input — using ${top.gpu}.`));
  return top;
}
