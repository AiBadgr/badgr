import path from 'path';
import { detectWorkload, workloadTypeLabel } from '../detect.js';

function fmtList(items, empty = 'none found') {
  return items && items.length ? items.join(', ') : empty;
}

export function suggestedCommandLine(report, { save } = {}) {
  const parts = ['badgr run .'];
  if (report.command) parts.push(`--cmd "${report.command}"`);
  if (report.outputs?.length) parts.push(`--output ${report.outputs[0]}`);
  if (report.checkpoints?.length) parts.push(`--checkpoint ${report.checkpoints[0]}`);
  parts.push('--max-cost 5');
  if (save) parts.push(`--save ${save}`);
  return parts.join(' ');
}

export function renderDetectReport(report, chalk) {
  const lines = [];
  lines.push('');
  lines.push(chalk.bold(`Workload:    ${workloadTypeLabel(report.workloadType)}`));
  const confColor = report.confidence === 'high' ? chalk.green : report.confidence === 'medium' ? chalk.yellow : chalk.red;
  lines.push(`Confidence:  ${confColor(report.confidence)}`);
  lines.push('');
  lines.push(`Detected command:        ${report.command ? chalk.cyan(report.command) : chalk.dim('(none — pass --cmd)')}`);
  if (report.dockerfile) lines.push(`Detected image:          Dockerfile (${report.dockerfile})`);
  if (report.requirements.length) lines.push(`Detected requirements:   ${fmtList(report.requirements)}`);
  lines.push(`Detected inputs:         ${fmtList(report.inputs)}`);
  lines.push(`Detected outputs:        ${fmtList(report.outputs)}`);
  if (report.checkpoints.length) lines.push(`Detected checkpoints:    ${fmtList(report.checkpoints)}`);
  lines.push(`Detected models/assets:  ${fmtList(report.models)}`);
  if (report.ports.length) lines.push(`Detected ports:          ${report.ports.join(', ')}`);
  lines.push(`Estimated VRAM:          ${report.vram}`);
  lines.push(`Estimated runtime:       ${report.runtimeEstimateMinutes != null ? `${report.runtimeEstimateMinutes} min` : 'until stopped (endpoint)'}`);
  if (report.signals.length) {
    lines.push('');
    lines.push(chalk.dim(`Why: ${report.signals.join('; ')}`));
  }
  lines.push('');
  lines.push(`Suggested Badgr command:`);
  lines.push(`  ${chalk.cyan(suggestedCommandLine(report))}`);
  lines.push('');
  return lines.join('\n');
}

export async function detectCommand(config, args, chalk) {
  const target = args.find(a => !a.startsWith('--')) || '.';
  const report = detectWorkload(target);

  if (report.error) {
    console.error(chalk.red(`\n  ✗ ${report.error}: ${path.resolve(target)}\n`));
    process.exitCode = 1;
    return report;
  }

  console.log(renderDetectReport(report, chalk));
  return report;
}
