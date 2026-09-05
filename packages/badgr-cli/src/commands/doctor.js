import { runGpuDoctor } from '../gpuDoctor/doctor.js';

/**
 * badgr doctor [--model <id>] [--serve] [--workflow <path>] [--logs <path>]
 *              [--url <url>] [--gpu <name>] [--vram-gb <n>] [--json]
 *
 * Read-only diagnosis. Never provisions, restarts, or mutates anything.
 */
export function parseDoctorArgs(args) {
  const flags = {};
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === '--model')     { flags.model = args[++i]; i++; continue; }
    if (a === '--serve')     { flags.serve = true; i++; continue; }
    if (a === '--workflow')  { flags.workflowPath = args[++i]; i++; continue; }
    if (a === '--logs')      { flags.logsPath = args[++i]; i++; continue; }
    if (a === '--url')       { flags.url = args[++i]; i++; continue; }
    if (a === '--gpu')       { flags.gpu = args[++i]; i++; continue; }
    if (a === '--gpu-count') { flags.gpuCount = parseInt(args[++i], 10); i++; continue; }
    if (a === '--vram-gb')   { flags.vramGb = parseFloat(args[++i]); i++; continue; }
    if (a === '--context-len') { flags.contextLen = parseInt(args[++i], 10); i++; continue; }
    if (a === '--json')      { flags.json = true; i++; continue; }
    if (a === '--no-cache')  { flags.noCache = true; i++; continue; }
    i++;
  }
  return flags;
}

function printText(report, chalk) {
  console.log();
  console.log(`${chalk.bold('Verdict:')} ${report.verdict}`);
  console.log();
  console.log(chalk.bold('Likely cause:'));
  console.log(report.likelyCause);

  if (report.evidence.length) {
    console.log();
    console.log(chalk.bold('Evidence:'));
    for (const line of report.evidence) console.log(`- ${line}`);
  }

  if (report.suggestedFixes.length) {
    console.log();
    console.log(chalk.bold('Suggested fix:'));
    for (const fix of report.suggestedFixes) console.log(`- ${fix}`);
  }

  if (report.badgrCommand) {
    console.log();
    console.log(chalk.bold('Badgr route:'));
    console.log(chalk.cyan(report.badgrCommand));
  }
  console.log();
}

function printJson(report) {
  console.log(JSON.stringify({
    verdict: report.verdictSlug,
    verdict_label: report.verdict,
    category: report.category,
    likely_cause: report.likelyCause,
    evidence: report.evidence,
    suggested_fixes: report.suggestedFixes,
    badgr_command: report.badgrCommand,
  }, null, 2));
}

const DOCTOR_HELP = `
Diagnose why a GPU workload is likely failing — read-only, no login needed.

Usage:
  badgr doctor
  badgr doctor --model <id> [--serve]
  badgr doctor --logs <path>
  badgr doctor --workflow <path>
  badgr doctor --url <url>
  badgr doctor --json

Flags:
  --model <id>           Model to evaluate against available VRAM, e.g. Qwen/Qwen2.5-7B-Instruct
  --serve                Mark the model check as a serving workload (only with --model)
  --workflow <path>      Path to a ComfyUI workflow JSON to diagnose
  --logs <path>          Path to a vLLM/GPU workload log file to classify
  --url <url>            Endpoint URL to health-check, e.g. http://localhost:8000/v1/models
  --gpu <name>           Named GPU to size against, e.g. RTX4090, A100, L40S
  --gpu-count <n>        Number of GPUs for a tensor-parallel estimate (default: 1)
  --vram-gb <n>          Override available VRAM in GB directly
  --context-len <n>      Context length used in the model VRAM estimate (default: 8192)
  --json                 Machine-readable JSON output
  --no-cache             Force fresh nvidia-smi/torch probes instead of a cached result (<=10s old)

Priority when multiple sources are given: --logs > --url > --workflow > --model.
Never mutates the machine: no restarts, no driver/CUDA changes, no installs, no uploads.

Full reference: docs/gpu-doctor.md`;

export async function doctorCommand(config, args, chalk) {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(DOCTOR_HELP);
    return;
  }

  const flags = parseDoctorArgs(args);

  if (flags.serve && !flags.model) {
    console.log(chalk.yellow('\n  Note: --serve only applies together with --model; ignoring --serve.\n'));
    flags.serve = false;
  }

  let report;
  try {
    report = await runGpuDoctor(flags, { noCache: flags.noCache });
  } catch (err) {
    console.error(chalk.red(`\n  ✗ ${err.message}\n`));
    process.exitCode = 1;
    return;
  }

  if (flags.json) {
    printJson(report);
  } else {
    printText(report, chalk);
  }
  // Diagnosis outcomes (including "likely fail") are never tool errors —
  // exit 0 unless we hit an actual runtime problem above.
}
