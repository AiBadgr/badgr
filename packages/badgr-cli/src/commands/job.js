import { callApi } from '../api.js';
import { requireApiKey } from '../config.js';
import { ensureBadgrReady } from '../onboarding.js';

/**
 * badgr job <agent> "<instruction>" --check "npm test"
 *
 * Submits a bounded coding-agent job via POST /v1/jobs (type: "agent"),
 * which creates a Job record and runs it on a GPU/CPU VM.
 * All three interfaces (website, CLI, POST /v1/jobs) share the same
 * execution path on the backend.
 *
 * Usage:
 *   badgr job cline "Fix the checkout bug" --check "npm test"
 *   badgr job claude "Add pagination" --check "npm run test:e2e" --max-cost 3
 *   badgr job codex "Refactor auth" --check "pytest tests/" --repo https://github.com/org/repo
 */

const _BOOL_FLAGS = { '--dry-run': 'dryRun', '--detach': 'detach' };
const _VALUE_FLAGS = {
  '--check': 'check', '--eval': 'check', '--eval-command': 'check',
  '--repo': 'repository', '--repository': 'repository',
  '--ref': 'ref',
  '--agent': 'agent',
  '--provider': 'provider',
  '--model': 'model',
  '--max-cost': 'maxCost',
  '--max-runtime': 'maxRuntime',
};

// Scan the arg list, pull out known flags wherever they appear, and collect
// the remaining tokens as positionals. This lets flags appear anywhere:
//   badgr job cline "Fix it" --check "npm test"
//   badgr job "Fix it" --check "npm test" --agent cline
function parseJobArgs(rawArgs) {
  const flags = {};
  const positional = [];
  let i = 0;
  while (i < rawArgs.length) {
    const tok = rawArgs[i];
    if (tok in _BOOL_FLAGS) { flags[_BOOL_FLAGS[tok]] = true; i += 1; continue; }
    if (tok in _VALUE_FLAGS) { flags[_VALUE_FLAGS[tok]] = rawArgs[i + 1]; i += 2; continue; }
    positional.push(tok);
    i += 1;
  }
  return { flags, positional };
}

// Providers the agent Job type accepts (server-side allowlist).
// The BYOK/OpenAI-compatible providers `badgr launch --provider` supports
// (openrouter, deepseek, glm, custom) are NOT among them: the Jobs API
// resolves credentials server-side from stored provider credentials and has
// nowhere to put a custom base URL, so those must be rejected in the CLI
// rather than sent on to a 400 from the server.
export const JOB_API_PROVIDERS = ['badgr', 'openai', 'anthropic', 'commandcode'];

export const JOB_AGENTS = ['cline', 'claude', 'claude-code', 'codex', 'opencode', 'commandcode', 'playwright'];

export async function jobCommand(config, args, chalk) {
  // Support both:
  //   badgr job <agent> "<instruction>" --check "..."
  //   badgr job "<instruction>" --check "..." --agent cline   (fallback)
  const { flags, positional } = parseJobArgs(args);

  let agentName = null;
  let instructionText = null;

  const knownAgents = new Set(JOB_AGENTS);

  if (positional.length >= 2 && knownAgents.has(positional[0])) {
    agentName = positional[0];
    instructionText = positional.slice(1).join(' ').trim();
  } else if (positional.length >= 1) {
    instructionText = positional.join(' ').trim();
    agentName = flags.agent ?? 'cline';
  }

  if (!instructionText || !agentName) {
    console.error(chalk.red('\nUsage: badgr job <agent> "<instruction>" --check "<command>"\n'));
    console.error(chalk.dim('  Agents: cline (default), claude-code, codex, opencode, commandcode, playwright'));
    console.error(chalk.dim('  Example: badgr job cline "Fix the checkout bug" --check "npm test"'));
    console.error(chalk.dim('  Example: badgr job claude-code "Add pagination" --check "pytest tests/" --max-cost 3\n'));
    process.exitCode = 1;
    return;
  }

  if (!flags.check) {
    console.error(chalk.red('\n  ✗ --check <command> is required — it verifies the job succeeded.\n'));
    console.error(chalk.dim('  Example: badgr job cline "Fix the bug" --check "npm test"\n'));
    process.exitCode = 1;
    return;
  }

  return runJob(config, {
    agent:       agentName,
    instruction: instructionText,
    check:       flags.check,
    provider:    flags.provider,
    model:       flags.model,
    repository:  flags.repository,
    ref:         flags.ref,
    maxCost:     flags.maxCost,
    maxRuntime:  flags.maxRuntime,
    dryRun:      flags.dryRun,
    detach:      flags.detach,
  }, chalk);
}

/**
 * Submit one agent job to POST /v1/jobs and (unless detached) poll it to a
 * terminal state. Takes an already-resolved options object rather than argv
 * so callers that have parsed their own flags — `badgr launch <agent>
 * --eval-command ...` — can reuse this path directly instead of
 * re-serializing their flags back into an argv for jobCommand to reparse.
 */
export async function runJob(config, opts, chalk) {
  const { agent: agentName, instruction: instructionText, check } = opts;

  // Just-in-time login — same flow badgr run/serve/comfyui trigger: if not
  // logged in, opens a browser login link and blocks right here until it
  // completes, then this function keeps running with the now-populated
  // config — no separate `badgr login` step, and the job's own progress/
  // logs print in this same terminal once auth resolves. A dry run only
  // previews the plan and never provisions/spends, so it keeps the old
  // fail-fast behavior instead of opening a browser (matches run.js).
  if (opts.dryRun) {
    requireApiKey(config, chalk);
  } else {
    config = await ensureBadgrReady(config, chalk);
  }
  const apiKey = config.apiKey;

  const provider = opts.provider ?? null;
  const model = opts.model ?? null;
  const repository = opts.repository ?? '.';
  const ref = opts.ref ?? null;
  const maxCostUsd = opts.maxCost != null ? Number(opts.maxCost) : 2.0;
  const maxRuntimeSeconds = opts.maxRuntime != null ? Number(opts.maxRuntime) : 1800;

  if (provider && !JOB_API_PROVIDERS.includes(provider)) {
    console.error(chalk.red(`\n  ✗ The Jobs API does not accept --provider ${provider}.`));
    console.error(chalk.dim(`  Supported: ${JOB_API_PROVIDERS.join(', ')}`));
    console.error(chalk.dim('  BYOK providers (openrouter, deepseek, glm, custom) work with'));
    console.error(chalk.dim('  badgr launch without --eval-command.\n'));
    process.exitCode = 1;
    return;
  }

  // Print plan.
  console.log('');
  console.log(chalk.bold(`  Job: ${instructionText}`));
  console.log(chalk.dim(`  Agent: ${agentName}${provider ? ` via ${provider}` : ''}${model ? ` / ${model}` : ''}`));
  console.log(chalk.dim(`  Check: ${check}`));
  // --max-runtime is in SECONDS on the Jobs path (unlike `badgr run`, where it is minutes); say so, because a
  // value typed in minutes (e.g. 15) otherwise silently becomes a 15-second limit.
  console.log(chalk.dim(`  Max:   $${maxCostUsd.toFixed(2)} / ${maxRuntimeSeconds}s (${Math.round(maxRuntimeSeconds / 60)} min)`));
  if (opts.maxRuntime != null && maxRuntimeSeconds < 60) {
    console.log(chalk.yellow(`  ⚠ --max-runtime is in seconds here (not minutes): ${maxRuntimeSeconds} means ${maxRuntimeSeconds} seconds. For ${maxRuntimeSeconds} minutes use ${maxRuntimeSeconds * 60}.`));
  }
  console.log('');

  if (opts.dryRun) {
    console.log(chalk.yellow('  (dry run — no job submitted)\n'));
    return;
  }

  // Submit job.
  let job;
  try {
    job = await callApi('/v1/jobs', {
      method: 'POST',
      apiKey,
      baseUrl: config.baseUrl,
      body: {
        type: 'agent',
        input: {
          repository,
          ref,
          agent: agentName,
          provider,
          model,
          instruction: instructionText,
          check,
        },
        policy: {
          max_cost: maxCostUsd,
          max_runtime_minutes: Math.round(maxRuntimeSeconds / 60),
        },
      },
    });
  } catch (err) {
    console.error(chalk.red(`\n  ✗ Could not submit job: ${err.message}\n`));
    process.exitCode = 1;
    return;
  }

  if (job?.detail || job?.error) {
    console.error(chalk.red(`\n  ✗ ${job.detail ?? job.error}\n`));
    process.exitCode = 1;
    return;
  }

  const jobId = job?.job_id;
  if (!jobId) {
    console.error(chalk.red('\n  ✗ Unexpected response from server.\n'));
    process.exitCode = 1;
    return;
  }

  console.log(chalk.green(`  ✓ Job submitted`));
  console.log(chalk.dim(`  ID: ${jobId}`));

  if (opts.detach) {
    console.log(chalk.dim(`  Status: badgr status (or GET /v1/jobs/${jobId})\n`));
    return;
  }

  // Poll until terminal.
  console.log(chalk.dim('  Waiting for job to complete…\n'));
  const pollMs = 10_000;
  const maxWaitMs = (maxRuntimeSeconds + 60) * 1000;
  const startMs = Date.now();

  while (true) {
    await new Promise(r => setTimeout(r, pollMs));
    if (Date.now() - startMs > maxWaitMs) {
      console.error(chalk.yellow(`\n  ⚠ Timed out waiting. Job ${jobId} is still running.\n`));
      console.log(chalk.dim(`  Check: badgr status (or GET /v1/jobs/${jobId})\n`));
      // Timeout is never success (or verified) — see the locked "timeout
      // never means success" invariant already enforced server-side
      // (byo_preflight/run_serve_routes). Callers that care about a
      // verified/not-verified outcome (badgr launch) must treat this as
      // unresolved, not failed and not verified.
      return { job_id: jobId, status: 'timed_out' };
    }
    let latest;
    try {
      latest = await callApi(`/v1/jobs/${jobId}`, { apiKey, baseUrl: config.baseUrl });
    } catch {
      continue;
    }
    if (!latest?.job_id) continue;
    if (latest.status === 'running' && latest.stage) {
      process.stdout.write(chalk.dim(`\r  ${latest.stage}…`));
    }
    if (latest.status === 'completed' || latest.status === 'failed' || latest.status === 'canceled') {
      console.log('');
      if (latest.status === 'completed') {
        console.log(chalk.green(`\n  ✓ Job succeeded`));
        if (latest.output?.exit_code != null) {
          console.log(chalk.green(`  Check: ${latest.output.exit_code === 0 ? 'passed' : 'failed'}`));
        }
      } else if (latest.status === 'failed') {
        console.error(chalk.red(`\n  ✗ Job failed`));
        if (latest.error?.message) console.error(chalk.dim(`  ${latest.error.message}`));
        process.exitCode = 1;
      } else {
        console.log(chalk.yellow(`\n  Job ${latest.status}`));
      }
      if (latest.charged_usd != null) {
        console.log(chalk.dim(`  Cost: $${latest.charged_usd.toFixed(4)}`));
      }
      console.log('');
      return latest;
    }
  }
}
