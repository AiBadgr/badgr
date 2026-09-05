import { describe, it, expect, vi } from 'vitest';
import { runFanOut } from '../src/fanout.js';

describe('runFanOut', () => {
  it('submits and monitors every task, preserving input order in results', async () => {
    const submitTask = vi.fn(async (task) => ({ deploymentId: `dep-${task}`, receiptId: `rcpt-${task}`, ratePerHour: 1 }));
    const monitorTask = vi.fn(async ({ deploymentId }) => ({ status: 'succeeded', succeeded: true, runtimeMs: 1000, deploymentId }));

    const { results, allSucceeded, submittedCount, failedSubmitCount } = await runFanOut({
      tasks: ['a', 'b', 'c'],
      submitTask,
      monitorTask,
    });

    expect(submitTask).toHaveBeenCalledTimes(3);
    expect(monitorTask).toHaveBeenCalledTimes(3);
    expect(results.map(r => r.task)).toEqual(['a', 'b', 'c']);
    expect(results.every(r => r.succeeded)).toBe(true);
    expect(allSucceeded).toBe(true);
    expect(submittedCount).toBe(3);
    expect(failedSubmitCount).toBe(0);
  });

  it('keeps a task that fails to submit out of monitoring, marks it as an error, and reports allSucceeded=false', async () => {
    const submitTask = vi.fn(async (task) => {
      if (task === 'bad') throw new Error('capacity exhausted');
      return { deploymentId: `dep-${task}`, receiptId: `rcpt-${task}`, ratePerHour: 1 };
    });
    const monitorTask = vi.fn(async ({ deploymentId }) => ({ status: 'succeeded', succeeded: true, runtimeMs: 500, deploymentId }));
    const onSubmitError = vi.fn();

    const { results, allSucceeded, submittedCount, failedSubmitCount } = await runFanOut({
      tasks: ['ok1', 'bad', 'ok2'],
      submitTask,
      monitorTask,
      onSubmitError,
    });

    expect(monitorTask).toHaveBeenCalledTimes(2);
    expect(onSubmitError).toHaveBeenCalledWith('bad', expect.any(Error));
    expect(results[1]).toMatchObject({ task: 'bad', error: expect.any(Error) });
    expect(results[0].succeeded).toBe(true);
    expect(results[2].succeeded).toBe(true);
    expect(allSucceeded).toBe(false);
    expect(submittedCount).toBe(2);
    expect(failedSubmitCount).toBe(1);
  });

  it('reports allSucceeded=false when a monitored task does not succeed', async () => {
    const submitTask = vi.fn(async (task) => ({ deploymentId: `dep-${task}`, receiptId: `rcpt-${task}`, ratePerHour: 1 }));
    const monitorTask = vi.fn(async ({ deploymentId }) =>
      deploymentId === 'dep-b'
        ? { status: 'failed', succeeded: false, runtimeMs: 200 }
        : { status: 'succeeded', succeeded: true, runtimeMs: 200 });

    const { allSucceeded, results } = await runFanOut({
      tasks: ['a', 'b'],
      submitTask,
      monitorTask,
    });

    expect(allSucceeded).toBe(false);
    expect(results.find(r => r.task === 'b').succeeded).toBe(false);
  });

  it('never exceeds the configured concurrency — no more than N tasks in flight at once', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const submitTask = vi.fn(async (task) => ({ deploymentId: `dep-${task}`, receiptId: `rcpt-${task}`, ratePerHour: 1 }));
    const monitorTask = vi.fn(async ({ deploymentId }) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(r => setTimeout(r, 5));
      inFlight--;
      return { status: 'succeeded', succeeded: true, runtimeMs: 5, deploymentId };
    });

    await runFanOut({ tasks: ['a', 'b', 'c', 'd', 'e', 'f'], submitTask, monitorTask, concurrency: 2 });

    expect(maxInFlight).toBeLessThanOrEqual(2);
  });

  it('defaults to a bounded concurrency (5) when none is given — never unbounded', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const submitTask = vi.fn(async (task) => ({ deploymentId: `dep-${task}`, receiptId: `rcpt-${task}`, ratePerHour: 1 }));
    const monitorTask = vi.fn(async ({ deploymentId }) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(r => setTimeout(r, 5));
      inFlight--;
      return { status: 'succeeded', succeeded: true, runtimeMs: 5, deploymentId };
    });

    const tasks = Array.from({ length: 12 }, (_, i) => `t${i}`);
    await runFanOut({ tasks, submitTask, monitorTask });

    expect(maxInFlight).toBeLessThanOrEqual(5);
  });

  it('preserves original task order in results even with concurrency > 1', async () => {
    const submitTask = vi.fn(async (task) => ({ deploymentId: `dep-${task}`, receiptId: `rcpt-${task}`, ratePerHour: 1 }));
    const monitorTask = vi.fn(async ({ task, deploymentId }) => {
      // Later tasks resolve faster, to prove ordering isn't just resolution order.
      await new Promise(r => setTimeout(r, task === 'a' ? 20 : 1));
      return { status: 'succeeded', succeeded: true, runtimeMs: 1, deploymentId };
    });

    const { results } = await runFanOut({ tasks: ['a', 'b', 'c'], submitTask, monitorTask, concurrency: 3 });

    expect(results.map(r => r.task)).toEqual(['a', 'b', 'c']);
  });

  it('runs with an empty task list without submitting or monitoring anything', async () => {
    const submitTask = vi.fn();
    const monitorTask = vi.fn();
    const { results, allSucceeded, submittedCount } = await runFanOut({ tasks: [], submitTask, monitorTask });
    expect(submitTask).not.toHaveBeenCalled();
    expect(monitorTask).not.toHaveBeenCalled();
    expect(results).toEqual([]);
    expect(submittedCount).toBe(0);
    expect(allSucceeded).toBe(true); // vacuously true — no tasks, nothing failed
  });
});
