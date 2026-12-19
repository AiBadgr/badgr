/**
 * Unified CLI error catalog — single source of truth for all user-facing errors.
 *
 * Each entry defines:
 *   message  — what happened (user-safe, no provider/host details)
 *   billing  — whether billing started, stopped, or is uncertain
 *   retried  — whether Badgr automatically retried before surfacing this error
 *   hint     — concrete next step(s) for the user
 *   severity — P1/P2/P3/P4 for backend incident tracking
 *
 * Use formatCliError() to render entries as multiline CLI output.
 * Pass internal-only fields (provider names, raw errors) via the `internal`
 * argument — they are only shown when BADGR_DEBUG=1.
 */

export const CATALOG = {
  // ── Capacity ──────────────────────────────────────────────────────────────

  NO_CAPACITY: {
    // Prefer the backend's specific detail (e.g. "CPU launch is not
    // configured on this backend (missing HETZNER_API_TOKEN)") over the
    // generic template — a real config/provider reason is far more
    // actionable than "not available right now" when that's not why.
    message: (ctx) =>
      ctx.server_message ||
      `No ${ctx.gpu || 'GPU'} available${ctx.region ? ` in ${ctx.region}` : ''} right now.`,
    billing:  'never_started',
    retried:  false,
    hint: (ctx) => [
      ...(ctx.alternatives?.length
        ? [`Closest available: ${ctx.alternatives.slice(0, 2).map(a => a.gpu).join(', ')}`]
        : []),
      ctx.region ? 'Remove --region to search globally.' : null,
      'Run `badgr capacity` to see live availability.',
    ].filter(Boolean),
    severity: 'P3',
  },

  STALE_CAPACITY: {
    message: () => 'A GPU slot appeared available but could not be reserved (stale capacity).',
    billing:  'never_started',
    retried:  true,
    hint: () => ['Please try again shortly.'],
    severity: 'P3',
  },

  PROVISIONING_TIMEOUT: {
    // Live-diagnosed: this response only means the CLI's own wait gave up
    // (see run_serve_routes._run_service_create_with_timeout) -- the
    // server-side provisioning attempt keeps running in the background and
    // can go on to actually create and start billing a real resource
    // moments later. A real Hetzner server was observed created and
    // running well after a client had already received this exact
    // response. "Billing: never started" here was a false claim of a
    // known-good outcome (never verified), not a fact -- billing status at
    // this instant is genuinely unknown, never a guess in either direction.
    message: (ctx) => ctx.deployment_id
      ? `GPU provisioning is taking longer than expected. Deployment ${ctx.deployment_id} may still be starting and billing.`
      : 'GPU provisioning timed out.',
    billing:  'check_receipt',
    retried:  false,
    hint: (ctx) => [
      'Provisioning may still be in progress on the server -- this is not a confirmed non-billing outcome.',
      ctx.deployment_id ? `Check \`badgr status\` or \`badgr down ${ctx.deployment_id}\` to confirm and stop it if running.` : 'Run `badgr status` to check for a resource that may have started.',
      'If nothing is running, try again; if this repeats, try a different --gpu type or --region.',
    ],
    severity: 'P2',
  },

  PROVISIONING_FAILED: {
    message: (ctx) =>
      ctx.failure_category === 'compat_failure'
        ? 'GPU/CUDA driver incompatibility — the container requires a CUDA version this GPU does not support.'
        : 'GPU was reserved but the container failed to start.',
    // A real resource was reserved (the message says so) before this
    // failed -- billing exposure was real, never "never_started". See
    // fallback.js's own comment on why this code no longer triggers a
    // client-side resubmission either.
    billing:  'check_receipt',
    retried:  false,
    hint: (ctx) =>
      ctx.failure_category === 'compat_failure'
        ? ['Try a different base image or a different --gpu type.']
        : ['Please try again, or try a different --gpu type.'],
    severity: 'P2',
  },

  // ── Auth / billing ────────────────────────────────────────────────────────

  AUTH_FAILED: {
    message: () => 'Invalid or expired API key.',
    billing:  'never_started',
    retried:  false,
    hint: () => ['Run `badgr login` to set a new key.'],
    severity: 'P3',
  },

  BILLING_INSUFFICIENT: {
    message: (ctx) => {
      let msg = 'Insufficient balance.';
      if (ctx.balance_usd != null) msg += ` Balance: $${Number(ctx.balance_usd).toFixed(2)}.`;
      if (ctx.required_usd != null) msg += ` Required: $${Number(ctx.required_usd).toFixed(2)}.`;
      return msg;
    },
    billing:  'never_started',
    retried:  false,
    hint: (ctx) => [`Add balance: ${ctx.topup_url || 'https://aibadgr.com/dashboard#billing'}`],
    severity: 'P3',
  },

  // ── Input validation ──────────────────────────────────────────────────────

  INVALID_GPU: {
    message: (ctx) => `GPU type '${ctx.gpu || 'unknown'}' is not recognized.`,
    billing:  'never_started',
    retried:  false,
    hint: () => ['Run `badgr gpus` to see available GPU types.'],
    severity: 'P4',
  },

  MAX_COST_TOO_LOW: {
    message: (ctx) =>
      `--max-cost $${Number(ctx.maxCost || 0).toFixed(2)} is too low to start a job.`,
    billing:  'never_started',
    retried:  false,
    hint: () => [
      'GPU jobs accrue cost from the moment a machine is reserved.',
      'Use --max-cost 1.00 or higher.',
    ],
    severity: 'P4',
  },

  INVALID_MODEL: {
    message: (ctx) =>
      ctx.server_message ||
      `Model '${ctx.model || 'unknown'}' not found or inaccessible on HuggingFace.`,
    billing:  'never_started',
    retried:  false,
    hint: () => [
      'Check the model ID at huggingface.co.',
      'For private or gated models, set HF_TOKEN in your environment.',
    ],
    severity: 'P4',
  },

  INSUFFICIENT_VRAM: {
    message: (ctx) =>
      ctx.server_message ||
      `GPU '${ctx.gpu || 'unknown'}' does not have enough VRAM for this model.`,
    billing:  'never_started',
    retried:  false,
    hint: () => ['Try --gpu L40S, --gpu A100, or --gpu H100 for larger models.'],
    severity: 'P4',
  },

  // ── Job / execution ───────────────────────────────────────────────────────

  JOB_FAILED: {
    message: (ctx) => `Job exited with code ${ctx.exitCode ?? 'unknown'}.`,
    billing:  'stopped',
    retried:  false,
    hint: (ctx) => [`Check logs: badgr logs ${ctx.deploymentId || '<id>'}`],
    severity: 'P4',
  },

  JOB_INFRASTRUCTURE_FAILURE: {
    message: () => 'Container failed to start (infrastructure error — not your code).',
    billing:  'never_started',
    retried:  false,
    hint: (ctx) => [
      'The backend retried automatically. All attempts failed.',
      'Contact support with your receipt ID for a refund.',
      `Receipt: ${ctx.receiptId || 'run `badgr receipts`'}`,
    ],
    severity: 'P2',
  },

  HEARTBEAT_LOST: {
    message: () => 'Lost connection to the running job — cloud machine became unresponsive.',
    billing:  'stopped',
    retried:  false,
    hint: (ctx) => [
      'The job was stopped and billing ended.',
      `Receipt: ${ctx.receiptId || 'run `badgr receipts`'} — contact support if you were charged unexpectedly.`,
    ],
    severity: 'P2',
  },

  // ── Serve / endpoint ──────────────────────────────────────────────────────

  HEALTH_CHECK_FAILED: {
    message: (ctx) =>
      `Endpoint at '${ctx.healthPath || '/models'}' did not become healthy.`,
    billing:  'stopped',
    retried:  false,
    hint: (ctx) => [
      'The endpoint was terminated to stop billing.',
      ctx.deploymentId ? `Logs: badgr logs ${ctx.deploymentId}` : null,
      'Check your model config or container startup behaviour.',
    ].filter(Boolean),
    severity: 'P3',
  },

  HEALTH_CHECK_DEPLOY_FAILED: {
    message: (ctx) =>
      `Deployment failed during startup: ${ctx.failReason || 'unknown error'}.`,
    billing:  'stopped',
    retried:  false,
    hint: (ctx) => [
      ctx.deploymentId ? `Logs: badgr logs ${ctx.deploymentId}` : null,
    ].filter(Boolean),
    severity: 'P3',
  },

  // ── Teardown / receipt ────────────────────────────────────────────────────

  TEARDOWN_FAILED: {
    message: () => 'Could not stop the job — billing may still be running.',
    billing:  'check_receipt',
    retried:  true,  // terminateDeployment already retries 3×
    hint: (ctx) => [
      `Run: badgr down ${ctx.deploymentId || '<dep-id>'}`,
      'Or visit your dashboard to stop billing manually.',
      `Receipt: ${ctx.receiptId || 'run `badgr receipts`'}`,
    ],
    severity: 'P1',
  },

  RECEIPT_FAILED: {
    message: () => 'Could not record a local receipt for this job.',
    billing:  'check_receipt',
    retried:  false,
    hint: () => ['Check `badgr receipts` or your dashboard for billing details.'],
    severity: 'P3',
  },

  // ── Network / connection ──────────────────────────────────────────────────

  NETWORK_ERROR: {
    message: (ctx) =>
      `Could not reach the Badgr API (${ctx.url || ctx.baseUrl || 'unknown URL'}).`,
    billing:  'never_started',
    retried:  false,
    hint: (ctx) => [
      'Check your internet connection.',
      'Run `badgr config` to verify the API URL.',
      ctx.baseUrl ? `Test: curl ${ctx.baseUrl}/health` : null,
    ].filter(Boolean),
    severity: 'P4',
  },

  CONNECTION_REFUSED: {
    message: (ctx) => `Connection refused at ${ctx.baseUrl || 'the API'}.`,
    billing:  'never_started',
    retried:  false,
    hint: () => ['Is the server running? Run `badgr config` to check the API URL.'],
    severity: 'P4',
  },

  DNS_FAILED: {
    message: (ctx) => `DNS lookup failed for ${ctx.baseUrl || 'the API'}.`,
    billing:  'never_started',
    retried:  false,
    hint: () => [
      'Check your internet connection.',
      'Run `badgr config` to verify the API URL is correct.',
    ],
    severity: 'P4',
  },
};

// Human-readable billing status labels.
const _BILLING_LABEL = {
  never_started: 'Billing: never started.',
  stopped:       'Billing: stopped.',
  check_receipt: 'Billing: check your receipt or dashboard.',
  charged:       'Billing: you were charged.',
};

/**
 * Render a structured error as a multiline CLI string ready for console.error().
 *
 * @param {string} code         - Key from CATALOG
 * @param {object} ctx          - Context passed to message/hint templates
 * @param {object} chalk        - chalk instance (or passthrough mock in tests)
 * @param {object} [internal]   - Internal-only fields shown only with BADGR_DEBUG=1
 * @returns {string}
 */
export function formatCliError(code, ctx = {}, chalk, internal = {}) {
  const entry = CATALOG[code];
  if (!entry) {
    return chalk.red(`\n  ✗ ${code} — An unexpected error occurred.\n`) +
           chalk.dim('  Run BADGR_DEBUG=1 … for a full trace.\n');
  }

  const msg    = typeof entry.message === 'function' ? entry.message(ctx) : entry.message;
  const hints  = (typeof entry.hint === 'function' ? entry.hint(ctx) : entry.hint) ?? [];
  const billing = _BILLING_LABEL[entry.billing] ?? '';
  const debug   = process.env.BADGR_DEBUG === '1' || process.env.BADGR_DEBUG === 'true';

  const lines = [chalk.red(`\n  ✗ ${code} — ${msg}`)];
  if (entry.retried) lines.push(chalk.dim('  Badgr retried automatically.'));
  if (billing)       lines.push(chalk.dim(`  ${billing}`));

  if (hints.length) {
    lines.push('');
    for (const h of hints) lines.push(chalk.dim(`  → ${h}`));
  }

  if (debug && Object.keys(internal).length > 0) {
    lines.push('');
    lines.push(chalk.dim('  [debug]'));
    for (const [k, v] of Object.entries(internal)) {
      if (v != null) lines.push(chalk.dim(`    ${k}: ${String(v)}`));
    }
  }

  lines.push('');
  return lines.join('\n');
}
