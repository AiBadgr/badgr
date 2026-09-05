/**
 * Shared fan-out primitive: submit N independent /run tasks — at most
 * `concurrency` in flight (submitted-but-not-yet-terminal) at once — monitor
 * each to a terminal state, and roll the results up into one summary.
 *
 * "Run the same program many times with different inputs" is structurally
 * identical whether the N tasks come from a Slurm `#SBATCH --array` range
 * (see commands/sbatch.js) or a directory of input files (see `badgr batch
 * run --fan-out`, commands/batch.js) — both funnel through this module so
 * the submit/monitor/summarize logic, and the concurrency cap that bounds
 * how much compute a single command can accidentally provision, exist
 * exactly once.
 */

const DEFAULT_CONCURRENCY = 5;

/**
 * @param {Array<any>} tasks - opaque per-task descriptors, passed straight
 *   through to submitTask/monitorTask/onSubmitError.
 * @param {(task) => Promise<{deploymentId, receiptId, ratePerHour}>} submitTask
 *   Submits one task. Rejecting marks it as a submit failure (never monitored).
 * @param {(submitted: {task, deploymentId, receiptId, ratePerHour}) => Promise<{status, succeeded, runtimeMs}>} monitorTask
 *   Waits for one submitted task to reach a terminal state.
 * @param {(task, err) => void} [onSubmitError] - called synchronously as each submit fails.
 * @param {number} [concurrency] - max tasks with an active deployment (submitted,
 *   not yet terminal) at once. Defaults to 5 — fan-out must never submit an
 *   unbounded number of deployments from one command by default.
 * @returns {Promise<{results: Array, allSucceeded: boolean, submittedCount: number, failedSubmitCount: number}>}
 *   `results` has one entry per input task, in the original task order, each
 *   either `{ task, error }` (never submitted) or
 *   `{ task, deploymentId, receiptId, status, succeeded, runtimeMs }`.
 */
export async function runFanOut({ tasks, submitTask, monitorTask, onSubmitError = () => {}, concurrency = DEFAULT_CONCURRENCY }) {
  const effectiveConcurrency = Math.max(1, concurrency || DEFAULT_CONCURRENCY);
  const results = new Array(tasks.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < tasks.length) {
      const i = nextIndex++;
      const task = tasks[i];
      let submitted;
      try {
        submitted = await submitTask(task);
      } catch (err) {
        onSubmitError(task, err);
        results[i] = { task, error: err };
        continue;
      }
      const monitored = await monitorTask({ task, ...submitted });
      results[i] = { task, ...submitted, ...monitored };
    }
  }

  const workerCount = Math.min(effectiveConcurrency, tasks.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const submittedCount = results.filter(r => !r.error).length;
  const failedSubmitCount = results.filter(r => r.error).length;
  const allSucceeded = failedSubmitCount === 0 && results.every(r => r.succeeded);

  return {
    results,
    allSucceeded,
    submittedCount,
    failedSubmitCount,
  };
}

export { DEFAULT_CONCURRENCY };
