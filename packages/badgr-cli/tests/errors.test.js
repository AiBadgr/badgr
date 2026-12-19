/**
 * Tests for the unified error catalog (errors.js).
 * Verifies that every catalog entry produces output matching the four CLI guarantees:
 *   1. What happened   (code + message in output)
 *   2. Retry status    (retried note when entry.retried === true)
 *   3. Billing status  (billing label in output)
 *   4. Next step       (at least one → hint in output)
 */
import { describe, it, expect } from 'vitest';
import { CATALOG, formatCliError } from '../src/errors.js';

// Passthrough chalk mock — identical to what the lifecycle test suite uses.
const chalk = new Proxy({}, {
  get: () => (s) => s,
});

describe('CATALOG completeness', () => {
  const REQUIRED_FIELDS = ['message', 'billing', 'retried', 'hint', 'severity'];
  const VALID_BILLING   = ['never_started', 'stopped', 'check_receipt', 'charged'];
  const VALID_SEVERITY  = ['P1', 'P2', 'P3', 'P4'];

  for (const [code, entry] of Object.entries(CATALOG)) {
    it(`${code} has all required fields`, () => {
      for (const f of REQUIRED_FIELDS) {
        expect(entry, `${code} missing field: ${f}`).toHaveProperty(f);
      }
      expect(VALID_BILLING, `${code}.billing invalid`).toContain(entry.billing);
      expect(VALID_SEVERITY, `${code}.severity invalid`).toContain(entry.severity);
    });
  }
});

describe('formatCliError', () => {
  it('includes the error code in the output', () => {
    const out = formatCliError('NO_CAPACITY', {}, chalk);
    expect(out).toContain('NO_CAPACITY');
  });

  it('includes billing label in output', () => {
    const out = formatCliError('NO_CAPACITY', {}, chalk);
    expect(out).toContain('Billing: never started');
  });

  it('includes a → hint line', () => {
    const out = formatCliError('NO_CAPACITY', {}, chalk);
    expect(out).toContain('→');
  });

  it('shows "Badgr retried automatically" only for retried=true entries', () => {
    // PROVISIONING_FAILED is no longer retried=true -- a real resource was
    // already reserved by the time this fires, so the CLI never
    // resubmits a second deployment on top of it (see fallback.js).
    const retried = formatCliError('STALE_CAPACITY', {}, chalk);
    expect(retried).toContain('Badgr retried automatically');

    const notRetried = formatCliError('NO_CAPACITY', {}, chalk);
    expect(notRetried).not.toContain('Badgr retried automatically');

    const provisioningFailed = formatCliError('PROVISIONING_FAILED', {}, chalk);
    expect(provisioningFailed).not.toContain('Badgr retried automatically');
  });

  it('does not expose internal fields by default', () => {
    const out = formatCliError('PROVISIONING_FAILED', {}, chalk, { detail: 'SECRET_PROVIDER_URL' });
    expect(out).not.toContain('SECRET_PROVIDER_URL');
  });

  it('exposes internal fields when BADGR_DEBUG=1', () => {
    process.env.BADGR_DEBUG = '1';
    try {
      const out = formatCliError('PROVISIONING_FAILED', {}, chalk, { detail: 'SECRET_PROVIDER_URL' });
      expect(out).toContain('SECRET_PROVIDER_URL');
    } finally {
      delete process.env.BADGR_DEBUG;
    }
  });

  it('falls back gracefully for unknown codes', () => {
    const out = formatCliError('TOTALLY_UNKNOWN_CODE', {}, chalk);
    expect(out).toContain('TOTALLY_UNKNOWN_CODE');
    expect(out).toContain('unexpected error');
  });

  // ── Specific catalog entries ──────────────────────────────────────────────

  it('PROVISIONING_FAILED compat_failure contains incompatib and GPU type/image', () => {
    const out = formatCliError('PROVISIONING_FAILED', { failure_category: 'compat_failure' }, chalk);
    expect(out).toContain('incompatib');
    expect(out).toMatch(/GPU type|image/i);
  });

  it('PROVISIONING_FAILED generic contains "failed to start" and "try again"', () => {
    const out = formatCliError('PROVISIONING_FAILED', {}, chalk);
    expect(out).toContain('failed to start');
    expect(out).toMatch(/try again/i);
    expect(out).not.toContain('incompatib');
  });

  it('NO_CAPACITY output contains "capacity" (satisfies /capacity/i test)', () => {
    const out = formatCliError('NO_CAPACITY', {}, chalk);
    expect(out).toMatch(/capacity/i);
  });

  it('TEARDOWN_FAILED is P1 severity', () => {
    expect(CATALOG.TEARDOWN_FAILED.severity).toBe('P1');
  });

  it('TEARDOWN_FAILED billing is check_receipt', () => {
    expect(CATALOG.TEARDOWN_FAILED.billing).toBe('check_receipt');
  });

  it('TEARDOWN_FAILED output contains billing warning', () => {
    const out = formatCliError('TEARDOWN_FAILED', { deploymentId: 'dep-123', receiptId: 'rcpt-456' }, chalk);
    expect(out).toContain('check your receipt');
    expect(out).toContain('dep-123');
  });

  it('JOB_INFRASTRUCTURE_FAILURE billing is never_started', () => {
    expect(CATALOG.JOB_INFRASTRUCTURE_FAILURE.billing).toBe('never_started');
  });

  it('PROVISIONING_FAILED billing is check_receipt, never never_started', () => {
    // Regression for a live-diagnosed billing-truthfulness bug: this
    // code's own message says "GPU was reserved but the container failed
    // to start" -- a real resource was created, so billing exposure was
    // real. Labeling it never_started directly contradicted the message
    // shown right above it.
    expect(CATALOG.PROVISIONING_FAILED.billing).toBe('check_receipt');
  });

  it('PROVISIONING_TIMEOUT billing is check_receipt, never never_started', () => {
    // Live-diagnosed: this response only means the CLI's own client-side
    // wait gave up -- the server-side provisioning attempt keeps running
    // in the background afterward (see run_serve_routes.
    // _run_service_create_with_timeout's own comment). A real Hetzner
    // server was observed created and billing well after a client had
    // already received this exact PROVISIONING_TIMEOUT response with the
    // old "Billing: never started" label -- a false claim of a verified
    // non-billing outcome that was never actually confirmed.
    expect(CATALOG.PROVISIONING_TIMEOUT.billing).toBe('check_receipt');
  });

  it('PROVISIONING_TIMEOUT points the user at the specific deployment to check when one is known', () => {
    const out = formatCliError('PROVISIONING_TIMEOUT', { deployment_id: 'dep-abc123' }, chalk);
    expect(out).toContain('dep-abc123');
    expect(out).toContain('Billing: check your receipt or dashboard.');
  });

  it('HEALTH_CHECK_FAILED billing is stopped', () => {
    expect(CATALOG.HEALTH_CHECK_FAILED.billing).toBe('stopped');
  });

  it('BILLING_INSUFFICIENT shows balance and required when provided', () => {
    const out = formatCliError('BILLING_INSUFFICIENT', {
      balance_usd: 1.23,
      required_usd: 5.00,
      topup_url: 'https://example.com/billing',
    }, chalk);
    expect(out).toContain('1.23');
    expect(out).toContain('5.00');
    expect(out).toContain('example.com/billing');
  });
});
