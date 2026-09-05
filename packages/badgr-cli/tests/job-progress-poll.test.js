import { describe, it, expect, vi } from 'vitest';
import { pollJobUntilTerminal, renderJobClosingBlock, renderLiveBlock } from '../src/progress.js';

const chalk = new Proxy({}, { get: () => (s) => s });
const config = { apiKey: 'k', baseUrl: 'https://api.test' };

function silenceStdout() {
  return vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
}

describe('pollJobUntilTerminal', () => {
  it('returns immediately once the job reaches a terminal status', async () => {
    const writeSpy = silenceStdout();
    const detail = { job_id: 'job_1', status: 'completed', stage_label: 'Complete', health: 'completed' };
    const callApi = vi.fn().mockResolvedValue(detail);

    const result = await pollJobUntilTerminal(callApi, config, 'job_1', { chalk, maxMs: 60_000, pollMs: 1 });

    expect(result.outcome).toBe('completed');
    expect(result.detail).toBe(detail);
    writeSpy.mockRestore();
  });

  it('surfaces progress fields (stage/current/total) while polling', async () => {
    const writeSpy = silenceStdout();
    const callApi = vi.fn()
      .mockResolvedValueOnce({ job_id: 'job_2', status: 'running', stage_label: 'Generating images', progress_current: 3, progress_total: 10, progress_unit: 'images', health: 'progressing' })
      .mockResolvedValueOnce({ job_id: 'job_2', status: 'completed', stage_label: 'Complete', health: 'completed' });

    const result = await pollJobUntilTerminal(callApi, config, 'job_2', { chalk, maxMs: 60_000, pollMs: 1 });

    expect(result.outcome).toBe('completed');
    const output = writeSpy.mock.calls.map(c => c[0]).join('');
    expect(output).toContain('3/10 images');
    writeSpy.mockRestore();
  });

  it('does not swallow repeated poll failures silently — gives up and reports polling_failed', async () => {
    const writeSpy = silenceStdout();
    const callApi = vi.fn().mockRejectedValue(new Error('network down'));

    const result = await pollJobUntilTerminal(callApi, config, 'job_3', { chalk, maxMs: 60_000, pollMs: 1 });

    expect(result.outcome).toBe('polling_failed');
    // Must have warned the user at least once instead of looping silently.
    const output = writeSpy.mock.calls.map(c => c[0]).join('');
    expect(output).toMatch(/Lost contact/i);
    writeSpy.mockRestore();
  });

  it('announces a retry-on-a-different-route once, with teardown/billing status', async () => {
    const writeSpy = silenceStdout();
    const callApi = vi.fn()
      .mockResolvedValueOnce({
        job_id: 'job_retry', status: 'running', stage: 'retrying_different_route',
        stage_label: 'Retrying on a different route', health: 'progressing',
        progress_message: 'Retrying on a different route... attempt 2/2',
        teardown_status: 'ok',
      })
      .mockResolvedValueOnce({
        job_id: 'job_retry', status: 'completed', stage_label: 'Complete', health: 'completed',
      });

    const result = await pollJobUntilTerminal(callApi, config, 'job_retry', { chalk, maxMs: 60_000, pollMs: 1 });

    expect(result.outcome).toBe('completed');
    const output = writeSpy.mock.calls.map(c => c[0]).join('');
    expect(output).toContain('Retrying on a different route... attempt 2/2');
    expect(output).toContain('Previous attempt teardown: succeeded');
    expect(output).toContain('Billing: stopped');
    writeSpy.mockRestore();
  });

  it('recovers from transient poll failures once the API responds again', async () => {
    const writeSpy = silenceStdout();
    const callApi = vi.fn()
      .mockRejectedValueOnce(new Error('timeout'))
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce({ job_id: 'job_4', status: 'completed', stage_label: 'Complete', health: 'completed' });

    const result = await pollJobUntilTerminal(callApi, config, 'job_4', { chalk, maxMs: 60_000, pollMs: 1 });

    expect(result.outcome).toBe('completed');
    writeSpy.mockRestore();
  });
});

describe('renderJobClosingBlock', () => {
  it('shows teardown/billing/logs/receipt for a completed job', () => {
    const block = renderJobClosingBlock(chalk, {
      job_id: 'job_5', status: 'completed', elapsed_seconds: 252,
      charged_usd: 0.08, teardown_status: 'ok', billing_status: 'stopped',
    }, 'rcpt-abc');

    expect(block).toContain('Complete');
    expect(block).toContain('Teardown: succeeded');
    expect(block).toContain('Billing: stopped');
    expect(block).toContain('badgr logs job_5');
    expect(block).toContain('badgr receipts rcpt-abc');
  });

  it('shows failure class, stage, and next action for a failed job', () => {
    const block = renderJobClosingBlock(chalk, {
      job_id: 'job_6', status: 'failed', elapsed_seconds: 1112,
      error: { code: 'comfy_health_failed', message: 'ComfyUI did not start within 10 minutes.' },
      failure_class: 'health_check_failed', stage: 'comfy_waiting_for_health',
      teardown_status: 'ok', billing_status: 'stopped',
      next_action: 'Run `badgr logs <job_id>` or retry with a longer max-runtime.',
    });

    expect(block).toContain('Failed');
    expect(block).toContain('Class: health_check_failed');
    expect(block).toContain('Stage: comfy_waiting_for_health');
    expect(block).toContain('Next:');
  });

  it('labels a runtime/spend cap failure as "Stopped — limit reached", not a crash', () => {
    const block = renderJobClosingBlock(chalk, {
      job_id: 'job_7', status: 'failed', elapsed_seconds: 545,
      error: { code: 'max_runtime_reached', message: 'Job reached max runtime and was stopped. Billing ended.' },
      failure_class: 'runtime_cap_reached',
      teardown_status: 'ok', billing_status: 'stopped',
    });

    expect(block).toContain('Stopped — limit reached');
  });

  it('shows cancelled block distinctly from failed', () => {
    const block = renderJobClosingBlock(chalk, {
      job_id: 'job_8', status: 'canceled', elapsed_seconds: 164,
      teardown_status: 'ok', billing_status: 'stopped',
    });

    expect(block).toContain('Cancelled by user');
  });
});

describe('renderLiveBlock', () => {
  it('shows spend against the approved cap when one was given', () => {
    const lines = renderLiveBlock(chalk, {
      stageLine: '  Loading model...', elapsedSec: 12, statusWord: 'still starting',
      spend: 0.03, id: 'dep-1', maxCost: 0.50,
    });
    expect(lines.some(l => l.includes('~$0.03 / $0.50'))).toBe(true);
  });

  it('falls back to an uncapped spend line when no cap was given (--persistent)', () => {
    const lines = renderLiveBlock(chalk, {
      stageLine: '  Loading model...', elapsedSec: 12, statusWord: 'still starting',
      spend: 0.03, id: 'dep-1',
    });
    expect(lines.some(l => l.includes('~$0.03') && !l.includes('/'))).toBe(true);
  });
});
