import { existsSync, statSync } from 'fs';
import { detectWorkload } from '../detect.js';
import { parseWorkloadYaml, WorkloadSpecError } from '../workloadSpec.js';
import { runGpuDoctor } from '../gpuDoctor/doctor.js';
import { renderDetectReport, suggestedCommandLine } from './detect.js';

const CHECK_HELP = `
Validate a workload before you run it: identify what it is, check it's
well-formed, and check it against the local GPU/runtime — all read-only,
no login needed.

Usage:
  badgr check [path]
  badgr check workload.yaml
  badgr check --json

Flags:
  --json    Machine-readable JSON output

path defaults to "." — a project directory or a batch workload.yml file.
Never mutates the machine: no restarts, no driver/CUDA changes, no installs.

Full reference: docs/gpu-doctor.md, docs/badgr-batch.md`;

function isWorkloadYaml(target) {
  return /\.ya?ml$/i.test(target) && existsSync(target) && statSync(target).isFile();
}

// Routes a check result to the next Badgr command family (run/serve/job/batch),
// matching the badgr-serve/-run/-agent-jobs/-ai-api conversion paths in
// docs/OPEN_SOURCE_SPLIT.md's "badgr check" hero demo.
function nextStep(kind, detectReport) {
  if (kind === 'workload-yaml') {
    return 'badgr batch run <workload.yaml>';
  }
  if (detectReport?.workloadType === 'endpoint') {
    return 'badgr serve <model>';
  }
  return suggestedCommandLine(detectReport || {});
}

export async function checkCommand(config, args, chalk) {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(CHECK_HELP);
    return;
  }
  const json = args.includes('--json');
  const target = args.find(a => !a.startsWith('--')) || '.';

  const result = { target, kind: null, workload: null, detect: null, gpu: null, errors: [] };

  if (isWorkloadYaml(target)) {
    result.kind = 'workload-yaml';
    try {
      result.workload = parseWorkloadYaml(target);
    } catch (err) {
      const message = err instanceof WorkloadSpecError ? err.message : `Could not parse ${target}: ${err.message}`;
      result.errors.push(message);
    }
  } else {
    result.kind = 'project';
    result.detect = detectWorkload(target);
    if (result.detect.error) result.errors.push(result.detect.error);
  }

  try {
    result.gpu = await runGpuDoctor({}, {});
  } catch (err) {
    // GPU probing is best-effort here — a missing/unreadable GPU shouldn't
    // block workload validation, which is the more common local check.
    result.gpu = null;
  }

  result.nextCommand = result.errors.length === 0 ? nextStep(result.kind, result.detect) : null;

  if (json) {
    console.log(JSON.stringify({
      target: result.target,
      kind: result.kind,
      valid: result.errors.length === 0,
      errors: result.errors,
      workload: result.workload,
      detect: result.detect,
      gpu_verdict: result.gpu?.verdictSlug ?? null,
      next_command: result.nextCommand,
    }, null, 2));
    if (result.errors.length > 0) process.exitCode = 1;
    return result;
  }

  console.log();
  if (result.kind === 'workload-yaml') {
    if (result.errors.length > 0) {
      console.log(chalk.red(`✗ ${target} is invalid:`));
      for (const e of result.errors) console.log(chalk.red(`  - ${e}`));
    } else {
      console.log(chalk.green(`✓ ${target} is a valid workload`));
      console.log(`  name: ${result.workload.name}`);
      console.log(`  image: ${result.workload.image}`);
      console.log(`  command: ${result.workload.command.join(' ')}`);
      console.log(`  max_cost: $${result.workload.maxCost}`);
      console.log(`  max_runtime_minutes: ${result.workload.maxRuntimeMinutes}`);
    }
  } else {
    if (result.errors.length > 0) {
      console.log(chalk.red(`✗ ${result.errors[0]}`));
    } else {
      console.log(renderDetectReport(result.detect, chalk));
    }
  }

  if (result.gpu) {
    console.log();
    console.log(chalk.bold('Local GPU/runtime:'));
    console.log(`  ${result.gpu.verdict}: ${result.gpu.likelyCause}`);
  }

  if (result.nextCommand) {
    console.log();
    console.log(chalk.bold('Next step:'));
    console.log(`  ${chalk.cyan(result.nextCommand)}`);
  }
  console.log();

  if (result.errors.length > 0) process.exitCode = 1;
  return result;
}
