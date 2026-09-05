/**
 * badgr template list
 * badgr template info <name>
 *
 * Provider-neutral workload templates for common ML frameworks.
 * Launching routes through `badgr serve template <name>` / `badgr run template <name>`.
 */
import { TEMPLATES, TEMPLATE_MAP, buildTemplateFlags, parseTemplateOverrides } from '../catalog.js';
import { serveCommand } from './serve.js';
import { runCommand }   from './run.js';

// Re-export for tests
export { TEMPLATES };

// ── Helpers ────────────────────────────────────────────────────────────────────

function col(s, w) {
  return String(s ?? '').padEnd(w).slice(0, w);
}

function printList(chalk) {
  console.log(chalk.bold('\nAvailable templates\n'));
  console.log(`  ${'NAME'.padEnd(18)}  ${'TYPE'.padEnd(8)}  ${'GPU'.padEnd(10)}  DESCRIPTION`);
  console.log(`  ${'─'.repeat(18)}  ${'─'.repeat(8)}  ${'─'.repeat(10)}  ${'─'.repeat(44)}`);
  for (const t of TEMPLATES) {
    const type = t.type === 'endpoint' ? chalk.cyan(col(t.type, 8)) : chalk.yellow(col(t.type, 8));
    console.log(`  ${chalk.bold(col(t.name, 18))}  ${type}  ${col(t.gpu, 10)}  ${t.description}`);
  }
  console.log();
  console.log(chalk.dim('  badgr template info <name>               Show full template details'));
  console.log(chalk.dim('  badgr serve template <name> [flags]      Launch an endpoint template'));
  console.log(chalk.dim('  badgr run   template <name> [flags]      Launch a job template'));
  console.log();
}

function printInfo(t, chalk) {
  console.log(chalk.bold(`\n${t.title}\n`));
  console.log(`  ${chalk.bold('Name:')}         ${t.name}`);
  console.log(`  ${chalk.bold('Description:')} ${t.description}`);
  console.log(`  ${chalk.bold('Type:')}         ${t.type}`);
  console.log(`  ${chalk.bold('Image:')}        ${t.image}`);
  console.log(`  ${chalk.bold('GPU:')}          ${t.gpu} × ${t.gpu_count}  (${t.min_vram_gb}+ GB VRAM)`);
  if (t.port)        console.log(`  ${chalk.bold('Port:')}         ${t.port}`);
  if (t.health_path) console.log(`  ${chalk.bold('Health:')}       ${t.health_path}`);
  if (t.env && Object.keys(t.env).length > 0) {
    console.log(`  ${chalk.bold('Env defaults:')}`);
    for (const [k, v] of Object.entries(t.env)) {
      console.log(`    ${chalk.cyan(k)}=${chalk.dim(v)}`);
    }
  }
  if (t.command) {
    console.log(`  ${chalk.bold('Command:')}      ${t.command.join(' ')}`);
  }
  if (t.notes?.length) {
    console.log(`\n  ${chalk.bold('Notes:')}`);
    for (const n of t.notes) console.log(`    ${chalk.dim(n)}`);
  }
  console.log();
  const verb = t.type === 'job' ? 'run' : 'serve';
  console.log(`  ${chalk.bold('Launch:')}`);
  console.log(chalk.dim(`    badgr ${verb} template ${t.name} --max-cost <N>`));
  console.log();
}

// ── Main command ───────────────────────────────────────────────────────────────

export async function templateCommand(config, args, chalk) {
  const [sub, name, ...rest] = args;

  if (!sub || sub === 'list' || sub === '--help' || sub === '-h') {
    printList(chalk);
    return;
  }

  if (sub === 'info') {
    if (!name) {
      console.error(chalk.red('  Usage: badgr template info <name>\n'));
      printList(chalk);
      process.exitCode = 1;
      return;
    }
    const t = TEMPLATE_MAP[name];
    if (!t) {
      console.error(chalk.red(`\n  Unknown template: ${name}\n`));
      console.error(chalk.dim('  Run `badgr template list` to see available templates.'));
      process.exitCode = 1;
      return;
    }
    printInfo(t, chalk);
    return;
  }

  // `badgr template run <name>` — kept as a convenience alias
  if (sub === 'run') {
    if (!name) {
      console.error(chalk.red('  Usage: badgr template run <name> [--max-cost N] [--env K=V]\n'));
      printList(chalk);
      process.exitCode = 1;
      return;
    }
    const t = TEMPLATE_MAP[name];
    if (!t) {
      console.error(chalk.red(`\n  Unknown template: ${name}\n`));
      console.error(chalk.dim('  Run `badgr template list` to see available templates.'));
      process.exitCode = 1;
      return;
    }
    const overrides = parseTemplateOverrides(rest);
    const flags = buildTemplateFlags(t, overrides);
    console.log(chalk.dim(`  Template: ${t.title}  →  badgr ${t.type === 'job' ? 'run' : 'serve'} ${flags.join(' ')}\n`));
    return t.type === 'job'
      ? runCommand(config, flags, chalk)
      : serveCommand(config, flags, chalk);
  }

  console.error(chalk.red(`\n  Unknown subcommand: badgr template ${sub}\n`));
  console.error(chalk.dim('  Subcommands: list, info <name>'));
  process.exitCode = 1;
}
