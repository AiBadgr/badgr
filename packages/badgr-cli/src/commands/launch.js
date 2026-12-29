import { existsSync } from 'fs';
import { runCommand, parseRunArgs } from './run.js';
import { runJob } from './job.js';
import { getCredential, setCredential, PROVIDER_ENV_KEYS, MODEL_PROVIDERS, KNOWN_MODEL_PROVIDERS, ENV_KEYS_FOR_API_KIND } from '../credentials.js';
import { VM_CLASSES, LAUNCH_VM_SIZES, vmClassForWorkload } from '../spec.js';
import { resolveLaunchRepo, rememberLaunchRepo } from '../repoResolve.js';
import { inferAcceptanceCommand } from '../repoEvidence.js';

// Phase 1 supports these coding/testing workloads via shorthand. Do not add
// more here without a real prepared image behind them — see
// docs/badgr-execution-roadmap.md. Anything else still works through the
// explicit `badgr launch <source> -- <command>` form (kept as the advanced
// escape hatch), including --image for a fully custom runtime.
//
// `opencode` rejoins this list (it was dropped from the bare-shorthand set
// in Phase 1's third revision — see docs/badgr-execution-roadmap.md's
// history note) now that it has a real image and a wrapper script verified
// against the live CLI (images/badgr-agent-opencode/badgr-opencode-run). It
// is a BYOK-only lane like claude/codex, not a Badgr-native default like
// cline — opencode has no Badgr-hosted model-token integration.
//
// `cline` is the Badgr-native default: no user credential required, since
// Badgr mints a short-lived, job-scoped token pointing at its own
// OpenAI-compatible coding-model endpoint (see the backend's own
// `_cline_model_token` / `_build_worker_command`). `claude`/`codex` are
// bring-your-own-provider lanes — if no credential is stored yet, an
// interactive terminal prompts for one inline and stores it via `badgr
// connect`'s own storage, so a missing credential doesn't force a second,
// separate command; non-interactive contexts still hard-fail with
// instructions to run `badgr connect` first.
//
// `cline`'s real npm CLI binary is `clite`, with no `task` subcommand (the
// prompt is a positional arg) — verified against the published @cline/cli
// package. Its build command actually invokes badgr-cline-run, a wrapper
// script baked into the image (images/badgr-agent-cline/badgr-cline-run)
// that runs `clite auth openai -b <OPENAI_BASE_URL> ...` first, since a
// custom OpenAI-compatible endpoint can only be configured that way, then
// execs `clite "<task>"` — see that script for why a single BADGR_CMD
// invocation can't just chain the two calls itself. `codex` similarly needs
// badgr-codex-run (login + --skip-git-repo-check) — see
// images/badgr-agent-codex/badgr-codex-run.
//
// Images live at ghcr.io/michaelmanly/badgr-agent-* — a live smoke test found
// the previously-hardcoded ghcr.io/aibadgr/* referenced a GitHub org that
// doesn't exist (confirmed via the GitHub API: 404), so no agent image could
// ever have been pulled by any of these launches. Override with
// BADGR_AGENT_IMAGE_<NAME> (or --image) once these move to a permanent home.
//
// buildCmd returns an argument array — never a shell string. The task is
// always exactly one array element, so it reaches the agent unchanged
// regardless of spaces, quotes, punctuation, or shell metacharacters: there
// is no shell-string layer left to round-trip it through (see
// command_argv on the backend and BADGR_COMMAND_JSON in the worker
// image's own entrypoint, which subprocess.run executes
// directly with shell=False — no shlex.split() involved for this path).
const AGENT_WORKLOADS = {
  cline:       { image: process.env.BADGR_AGENT_IMAGE_CLINE       || 'ghcr.io/michaelmanly/badgr-agent-cline:latest',       buildCmd: task => ['badgr-cline-run', task],       provider: null },
  claude:      { image: process.env.BADGR_AGENT_IMAGE_CLAUDE      || 'ghcr.io/michaelmanly/badgr-agent-claude:latest',      buildCmd: task => ['badgr-claude-run', task],      provider: 'anthropic' },
  codex:       { image: process.env.BADGR_AGENT_IMAGE_CODEX       || 'ghcr.io/michaelmanly/badgr-agent-codex:latest',       buildCmd: task => ['badgr-codex-run', task],       provider: 'openai' },
  opencode:    { image: process.env.BADGR_AGENT_IMAGE_OPENCODE    || 'ghcr.io/michaelmanly/badgr-agent-opencode:latest',    buildCmd: task => ['badgr-opencode-run', task],    provider: 'openai' },
  // Command Code is a single hosted account (bundled model catalog reached
  // through its own API), not an OpenAI/Anthropic-compatible endpoint —
  // there is no BYOK provider-swap lane for it, unlike claude/codex/cline
  // (see the flags.provider guard in launchAgentWorkload below).
  commandcode: { image: process.env.BADGR_AGENT_IMAGE_COMMANDCODE || 'ghcr.io/michaelmanly/badgr-agent-commandcode:latest', buildCmd: task => ['badgr-commandcode-run', task], provider: 'commandcode' },
};

// Non-agent workloads: no LLM credential, and the task string (if given) is
// a display label only — Playwright has no natural-language interface, so
// unlike the agent workloads above, the task text does not change what
// command actually runs. `badgr launch playwright` (no task) is equally
// valid. Declares its own report/results dirs as artifacts automatically
// unless the user already passed --artifacts explicitly.
const DIRECT_WORKLOADS = {
  playwright: {
    image: process.env.BADGR_AGENT_IMAGE_PLAYWRIGHT || 'ghcr.io/michaelmanly/badgr-agent-playwright:latest',
    // Explicit reporter + CLI-forced trace mode make output deterministic —
    // a successful test run does not by itself guarantee a report or traces
    // exist unless something asks for them. --reporter=line,html always
    // writes an HTML report (to PLAYWRIGHT_HTML_OUTPUT_DIR, set via env
    // below); --trace is a real Playwright CLI override (unlike
    // screenshot/video, which are use:{} config-only in the target repo's
    // own playwright.config.ts — not something Badgr can force without
    // editing the user's own code, so those are left alone).
    buildCmd: () => ['npx', 'playwright', 'test', '--reporter=line,html', '--trace=retain-on-failure'],
    autoArtifacts: ['playwright-report', 'test-results'],
    autoEnv: ['PLAYWRIGHT_HTML_OUTPUT_DIR=playwright-report'],
  },
};

export const KNOWN_WORKLOADS = new Set([...Object.keys(AGENT_WORKLOADS), ...Object.keys(DIRECT_WORKLOADS)]);

// No `--max-cost` required for the frictionless workload flow — this default
// caps spend automatically instead of forcing a flag or an interactive prompt.
export const DEFAULT_LAUNCH_MAX_COST = 2;

// Human-readable display only (dry-run/live banners) — never re-parsed by
// anything. The real transport is the argv array itself (see buildCmd
// above and opts.cmdArgv in run.js), not this string.
function displayCmd(argv) {
  return argv.join(' ');
}

// Flags recognized when parsing `badgr launch <workload> [flags] <task>`.
// Flags must appear BEFORE the task text; the first token that isn't one of
// these ends flag-parsing and everything from there to the end (verbatim,
// space-joined) is the task — it is never re-parsed as a flag. This is what
// guarantees a task like "Fix the --output bug" reaches the agent whole
// instead of having "--output bug" silently stolen as a Badgr flag.
const _BOOL_FLAGS = {
  '--dry-run': 'dryRun', '--detach': 'detach', '--no-detach': 'noDetach',
  '--no-fallback': 'noFallback', '--retry-safe': 'retrySafe',
};
const _VALUE_FLAGS = {
  '--image': 'image', '--count': 'count', '--region': 'region', '--tier': 'tier',
  '--max-price': 'maxPrice', '--name': 'name', '--fallback': 'fallback',
  '--max-runtime': 'maxRuntime', '--max-cost': 'maxCost', '--save': 'save',
  '--workspace': 'workspace', '--output': 'output', '--checkpoint': 'checkpoint',
  '--resume-cmd': 'resumeCmd', '--size': 'size',
  // BYOK / OpenAI-compatible model selection — `badgr launch cline` (BYOK
  // opt-in) and `codex`/`opencode` (BYOK-only) — see resolveModelProviderEnv
  // below.
  '--provider': 'provider', '--model': 'model', '--base-url': 'baseUrl',
  // When present, routes to POST /v1/jobs (type: agent) instead of the
  // plain badgr-launch GPU/CPU run path.
  '--eval-command': 'evalCommand', '--eval': 'evalCommand', '--check': 'evalCommand',
  // Repo to run the agent against — only meaningful on the Job API path
  // (--eval-command/--eval/--check); see the flags.repo guard below.
  '--repo': 'repo', '--repository': 'repo',
};
const _REPEATABLE_FLAGS = { '--env': 'env', '--artifacts': 'artifacts' };

// `badgr launch --eval-command` hands the run to the agent Job type
// (POST /v1/jobs, type: agent), which provisions and configures the VM
// server-side. These VM-shaping flags have no equivalent there, so they are
// called out instead of being silently dropped.
const JOB_API_IGNORED_FLAGS = [
  ['--base-url', 'baseUrl'], ['--env', 'env'], ['--artifacts', 'artifacts'],
  ['--workspace', 'workspace'], ['--output', 'output'], ['--size', 'size'],
  ['--image', 'image'], ['--region', 'region'], ['--tier', 'tier'],
];

const _PASSTHROUGH_FLAGS = [
  ['--image', 'image'], ['--count', 'count'], ['--region', 'region'],
  ['--tier', 'tier'], ['--max-price', 'maxPrice'], ['--name', 'name'],
  ['--fallback', 'fallback'], ['--max-runtime', 'maxRuntime'],
  ['--max-cost', 'maxCost'], ['--dry-run', 'dryRun'], ['--save', 'save'],
  ['--workspace', 'workspace'], ['--output', 'output'],
  ['--checkpoint', 'checkpoint'], ['--retry-safe', 'retrySafe'],
  ['--resume-cmd', 'resumeCmd'], ['--no-fallback', 'noFallback'],
  ['--detach', 'detach'], ['--no-detach', 'noDetach'], ['--size', 'size'],
];

// Re-serializes parsed `flags` into a flat argv for `runCommand` (which
// reparses it via parseRunArgs) — shared by both the agent-workload
// shorthand and the explicit `<source> -- <command>` form below.
function buildTranslatedArgs(source, flags) {
  const translatedArgs = [source];
  if (flags.cmd) translatedArgs.push('--cmd', flags.cmd);
  if (flags.agentName) translatedArgs.push('--agent-name', flags.agentName);
  for (const [flag, key] of _PASSTHROUGH_FLAGS) {
    const value = flags[key];
    if (value === undefined) continue;
    if (value === true) translatedArgs.push(flag);
    else translatedArgs.push(flag, String(value));
  }
  if (flags.env) for (const kv of flags.env) translatedArgs.push('--env', kv);
  if (flags.artifacts) for (const p of flags.artifacts) translatedArgs.push('--artifacts', p);
  return translatedArgs;
}

function parseWorkloadShorthandArgs(rawArgs) {
  const flags = {};
  let i = 0;
  while (i < rawArgs.length) {
    const tok = rawArgs[i];
    if (tok === '--gpu') return { flags, task: null, gpuRejected: true };
    if (tok in _BOOL_FLAGS) { flags[_BOOL_FLAGS[tok]] = true; i += 1; continue; }
    if (tok in _VALUE_FLAGS) { flags[_VALUE_FLAGS[tok]] = rawArgs[i + 1]; i += 2; continue; }
    if (tok in _REPEATABLE_FLAGS) {
      const key = _REPEATABLE_FLAGS[tok];
      if (!flags[key]) flags[key] = [];
      flags[key].push(rawArgs[i + 1]);
      i += 2;
      continue;
    }
    break; // first non-flag token — task starts here, verbatim, to the end
  }
  const task = rawArgs.slice(i).join(' ').trim();
  return { flags, task, gpuRejected: false };
}

const _ALL_FLAG_NAMES = new Set([
  ...Object.keys(_BOOL_FLAGS), ...Object.keys(_VALUE_FLAGS), ...Object.keys(_REPEATABLE_FLAGS), '--gpu',
]);

// The task must never be reinterpreted as a Badgr flag (see
// parseWorkloadShorthandArgs above) — but a flag typed AFTER the task
// instead of before it (e.g. `badgr launch cline "task" --dry-run`) silently
// becomes part of the task text with no error, which can launch for real
// when the user meant a dry run. This is a non-blocking heads-up, not a
// block: a genuine task might legitimately contain a token that happens to
// match a flag name, and the spec requires the task always reach the agent
// unchanged — so we warn, but never alter or drop anything from it.
// A flag typed AFTER the task ("badgr launch cline "task" --max-cost 5 --yes") is a mistake, never task text: the
// agent would receive the flag as instructions and the real cap/behaviour would silently not apply (the cap defaults
// to $2.00). Only the TRAILING run of recognised Badgr flags (and their values) is treated this way, so a task that
// merely mentions a flag name mid-sentence ("Fix the --output bug") is untouched. `--yes`/`-y` are included because
// users routinely add them and launch has no such flag.
function findTrailingMisplacedFlags(task) {
  const tokens = task.split(' ');
  const isFlag = t => _ALL_FLAG_NAMES.has(t) || t === '--yes' || t === '-y';
  // A flag followed by a value is only recognised for flags that take a NUMBER (and only with a numeric value): for the
  // free-text flags ("--output bug") a trailing pair cannot be told apart from ordinary prose, so those stay a warning.
  const numericFlags = new Set(['--max-cost', '--max-runtime', '--count', '--max-price']);
  const found = [];
  let end = tokens.length;
  while (end > 1) {                       // the task always keeps at least its first word
    const t = tokens[end - 1];
    if (isFlag(t)) { found.unshift(t); end -= 1; continue; }
    if (end >= 3 && numericFlags.has(tokens[end - 2]) && /^\d+(\.\d+)?$/.test(t)) {
      found.unshift(tokens[end - 2], t); end -= 2; continue;
    }
    break;
  }
  return found;
}

function warnIfTaskMayHaveSwallowedAFlag(task, chalk) {
  const tokens = task.split(' ');
  const suspect = tokens.filter(t => _ALL_FLAG_NAMES.has(t));
  if (suspect.length === 0) return;
  console.error(chalk.yellow(`\n  ⚠ "${suspect.join(', ')}" appears inside the task text, not before it — it was sent to the agent as part of the task, not applied as a Badgr flag.`));
  console.error(chalk.dim('    Badgr flags must come before the task: badgr launch <agent> [--flags] "<task>"\n'));
}

/**
 * badgr launch cline "<task>"       — Badgr-hosted model, no credential needed
 * badgr launch claude "<task>"      — prompts inline for an Anthropic key if not connected
 * badgr launch codex "<task>"       — prompts inline for an OpenAI key if not connected
 * badgr launch opencode "<task>"    — prompts inline for an OpenAI key if not connected
 * badgr launch commandcode "<task>" — prompts inline for a Command Code key if not connected
 * badgr launch playwright ["<task>"] — no credential; task is a display label only
 * badgr launch claude --check "npm test" --repo <repo> "<task>" — tracked as an agent Job with a real acceptance command
 * badgr launch <source> -- <command> — explicit form / advanced escape hatch
 * badgr launch <source> --cmd "<command>"
 *
 * The Phase 1 CPU entry point: runs a coding/testing workload (or, via the
 * explicit form, any other command) on a disposable cloud CPU VM, reusing
 * `badgr run`'s upload/fallback/receipts plumbing under the hood.
 */
/**
 * `badgr launch` has no way to run on a connected node: every form uses this computer or a cloud VM. So a `--target` is
 * refused before anything starts, rather than dropped or read as task text, which would run private work on paid cloud.
 * The one exception is an app launch (`badgr launch ollama --target local|cloud`), where the person names where it runs.
 */
export function refuseLaunchTarget(args, chalk, { isApp = false } = {}) {
  const sep = args.indexOf('--');
  const own = sep === -1 ? args : args.slice(0, sep);   // after `--` the words belong to the person's own command
  const values = own.flatMap((a, i) => (a === '--target' ? [own[i + 1]] : a.startsWith('--target=') ? [a.slice(9)] : []));
  if (!values.length || (isApp && values.every((v) => v === 'local' || v === 'cloud'))) return false;
  console.error(chalk.red('\n  ✗ badgr launch cannot use --target, so it would not run on your connected machine. Nothing was launched.\n'));
  console.error(chalk.dim('  Run a job on your machine:   badgr run . --cmd "python train.py" --target <node> --max-cost 5'));
  console.error(chalk.dim('  Serve a model on it:         badgr serve <model> --target <node> --max-cost 5\n'));
  process.exitCode = 1;
  return true;
}

export async function launchCommand(config, args, chalk) {
  const firstArg = args[0] ?? null;

  if (firstArg === null) {
    console.error(chalk.red('\nUsage:'));
    console.error(chalk.dim('  badgr launch cline "Fix the checkout bug"'));
    console.error(chalk.dim('  badgr launch claude "Fix the checkout bug"'));
    console.error(chalk.dim('  badgr launch codex "Fix the checkout bug"'));
    console.error(chalk.dim('  badgr launch opencode "Fix the checkout bug"'));
    console.error(chalk.dim('  badgr launch commandcode "Fix the checkout bug"'));
    console.error(chalk.dim('  badgr launch playwright "Test the checkout flow"'));
    console.error(chalk.dim('  badgr launch . --max-cost 1 -- npm test   (explicit escape hatch)'));
    console.error('');
    process.exitCode = 1;
    return;
  }

  // Note: a local directory literally named e.g. "cline" or "playwright"
  // (without a `./` prefix) is shadowed by the shorthand below — use
  // `./cline` explicitly to launch such a directory as a source instead.
  if (firstArg in AGENT_WORKLOADS) {
    return launchAgentWorkload(config, firstArg, args.slice(1), chalk);
  }
  if (firstArg in DIRECT_WORKLOADS) {
    return launchDirectWorkload(config, firstArg, args.slice(1), chalk);
  }

  // `badgr launch "<task>"` — the bare-task Launch lane (spec §27-36): a
  // freeform natural-language task with no workload keyword and no
  // explicit source. Anything that looks like a source (a local path, a
  // git/http(s) URL, or the explicit `-- <command>` escape hatch) still
  // goes through launchExplicitForm below, unchanged.
  if (!args.includes('--') && !firstArg.startsWith('--') && !_looksLikeSource(firstArg)) {
    return launchTaskCommand(config, args, chalk);
  }

  return launchExplicitForm(config, args, chalk);
}

// A token that names a real source for the explicit `badgr launch <source>
// -- <command>` form, not freeform task text — checked structurally
// (syntax only, exactly like `run.js`'s own `_isLocalPath`/`_isGitHubUrl`),
// never by guessing intent from the words themselves.
function _looksLikeSource(token) {
  if (token === '.' || token.startsWith('./') || token.startsWith('../') || token.startsWith('/')) return true;
  if (/^https?:\/\//i.test(token) || token.startsWith('git@')) return true;
  try {
    if (existsSync(token)) return true;
  } catch {
    // ignore — fall through to "not a source"
  }
  return false;
}

// Validates an explicit `--size`, or applies the deterministic
// workload → VM class default (see spec.js's vmClassForWorkload) when the
// user didn't give one. Returns false (after printing an error) for an
// unknown size, so the caller can bail out before calling the API.
function resolveVmSize(flags, workloadName, chalk) {
  if (flags.size === undefined) {
    flags.size = vmClassForWorkload(workloadName);
    return true;
  }
  if (!LAUNCH_VM_SIZES.includes(flags.size)) {
    console.error(chalk.red(`\n  ✗ Unknown --size "${flags.size}". Must be one of: ${LAUNCH_VM_SIZES.join(', ')}\n`));
    return false;
  }
  return true;
}

async function resolveMissingCredential(provider, chalk, label) {
  const displayLabel = label ?? (provider === 'anthropic' ? 'Anthropic' : 'OpenAI');
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error(chalk.red(`\n  ✗ No ${displayLabel} credential found.\n`));
    console.error(chalk.dim(`  Run: badgr connect ${provider}\n`));
    return null;
  }

  console.log(chalk.yellow(`\n  ${displayLabel} is not connected.`));
  if (label) {
    console.log(chalk.dim(`  Your own ${displayLabel} API key pays for model usage — Badgr credits still pay for the disposable VM.\n`));
  } else {
    console.log(chalk.dim(`  ${displayLabel === 'Anthropic' ? 'Claude Code' : 'Codex'} uses your ${displayLabel} account for model usage.`));
    console.log(chalk.dim('  Badgr credits still pay for the disposable VM.\n'));
  }

  try {
    const { password } = await import('@inquirer/prompts');
    const key = await password({
      message: `Enter your ${displayLabel} API key:`,
      validate: v => v.trim() ? true : 'API key is required',
    });
    const trimmed = key.trim();
    if (!trimmed) return null;
    setCredential(provider, trimmed);
    console.log(chalk.green(`  ✓ ${displayLabel} connected\n`));
    return trimmed;
  } catch {
    // Ctrl+C or a non-interactive stdin that lied about isTTY.
    return null;
  }
}

/**
 * BYOK / OpenAI-compatible or Anthropic-compatible model selection.
 *
 * `badgr launch <cline|codex|opencode> --provider <name> --model <id> [--base-url <url>]`
 * uses apiKind='openai' (injects OPENAI_API_KEY/OPENAI_BASE_URL/MODEL).
 * `badgr launch claude --provider <name> --model <id> [--base-url <url>]`
 * uses apiKind='anthropic' (injects ANTHROPIC_API_KEY/ANTHROPIC_BASE_URL/MODEL).
 *
 * Validates before provisioning — unknown provider, missing --model, or
 * missing --base-url for `custom` all hard-fail here, no VM created.
 * Returns the extra env pairs to inject, or null on validation failure.
 */
async function resolveModelProviderEnv(flags, chalk, apiKind = 'openai') {
  const provider = flags.provider;
  if (!(provider in MODEL_PROVIDERS)) {
    console.error(chalk.red(`\n  ✗ Unknown model provider: ${provider}`));
    console.error(chalk.dim(`  Supported: ${KNOWN_MODEL_PROVIDERS.join(', ')}\n`));
    return null;
  }
  if (!flags.model) {
    console.error(chalk.red(`\n  ✗ --provider ${provider} requires --model <model-id> — no default model is assumed.\n`));
    return null;
  }
  const baseUrl = flags.baseUrl || MODEL_PROVIDERS[provider].defaultBaseUrl;
  if (!baseUrl) {
    console.error(chalk.red(`\n  ✗ --provider custom requires --base-url <url>.\n`));
    return null;
  }

  const envKeys = ENV_KEYS_FOR_API_KIND[apiKind];
  const userEnvKeys = new Set((flags.env || []).map(kv => kv.split('=')[0]));
  const env = [];

  if (!userEnvKeys.has(envKeys.apiKey)) {
    let credential = getCredential(provider);
    if (!credential) {
      credential = await resolveMissingCredential(provider, chalk, MODEL_PROVIDERS[provider].label);
      if (!credential) return null;
    }
    env.push(`${envKeys.apiKey}=${credential}`);
  }
  if (!userEnvKeys.has(envKeys.model)) env.push(`${envKeys.model}=${flags.model}`);
  if (!userEnvKeys.has(envKeys.baseUrl)) env.push(`${envKeys.baseUrl}=${baseUrl}`);

  return env;
}

async function launchAgentWorkload(config, agentName, rawArgs, chalk) {
  const { flags, task, gpuRejected } = parseWorkloadShorthandArgs(rawArgs);

  if (gpuRejected) {
    console.error(chalk.red('\n  ✗ badgr launch runs on a CPU VM and does not accept --gpu.\n'));
    process.exitCode = 1;
    return;
  }

  if (!task) {
    console.error(chalk.red(`\n  ✗ ${agentName} needs a task: badgr launch ${agentName} "Fix the checkout bug"\n`));
    process.exitCode = 1;
    return;
  }

  const misplacedFlags = findTrailingMisplacedFlags(task);
  if (misplacedFlags.length) {
    console.error(chalk.red(`\n  ✗ "${misplacedFlags.join(' ')}" comes after the task, so it would be sent to the agent as part of the task and NOT applied.\n`));
    console.error(chalk.dim(`    Put Badgr flags before the task: badgr launch ${agentName} [--flags] "<task>"`));
    console.error(chalk.dim('    Nothing was launched.\n'));
    process.exitCode = 1;
    return;
  }

  warnIfTaskMayHaveSwallowedAFlag(task, chalk);

  // When --eval-command is given, route to the agent Job type
  // (POST /v1/jobs, type: agent) which tracks check results and stores a
  // receipt — same UX path, different backend record type. Runs after the
  // --gpu / empty-task guards above so those still apply, and calls runJob
  // directly with the already-parsed flags rather than re-serializing them
  // into an argv (which silently dropped everything the re-serializer
  // forgot to list).
  if (flags.evalCommand) {
    const ignored = JOB_API_IGNORED_FLAGS.filter(([, key]) => flags[key] !== undefined);
    if (ignored.length) {
      console.error(chalk.yellow(`\n  ⚠ ${ignored.map(([f]) => f).join(', ')} ${ignored.length === 1 ? 'is' : 'are'} not supported with --eval-command and will be ignored.`));
      console.error(chalk.dim('    The Jobs API provisions and configures the VM itself.\n'));
    }
    return runJob(config, {
      agent:       agentName,
      instruction: task,
      check:       flags.evalCommand,
      repository:  flags.repo,
      provider:    flags.provider,
      model:       flags.model,
      maxCost:     flags.maxCost,
      maxRuntime:  flags.maxRuntime,
      dryRun:      flags.dryRun,
      detach:      flags.detach,
    }, chalk);
  }

  if (flags.repo) {
    console.error(chalk.red(`\n  ✗ --repo/--repository requires --check (or --eval-command) — it only applies to the agent Job API path.\n`));
    console.error(chalk.dim(`  Example: badgr launch ${agentName} --check "npm test" --repo ${flags.repo} "Fix the checkout bug"\n`));
    process.exitCode = 1;
    return;
  }

  if (!resolveVmSize(flags, agentName, chalk)) {
    process.exitCode = 1;
    return;
  }

  const spec = AGENT_WORKLOADS[agentName];

  if (agentName === 'commandcode' && flags.provider) {
    console.error(chalk.red(`\n  ✗ --provider is not supported for \`badgr launch commandcode\` — it has no BYOK/swappable-endpoint lane, only its own hosted account.\n`));
    console.error(chalk.dim(`  Run \`badgr connect commandcode\` instead.\n`));
    process.exitCode = 1;
    return;
  }

  if (spec.provider && flags.provider) {
    // BYOK override for a fixed-provider workload (claude → anthropic,
    // codex → openai). Skip the managed credential flow and inject the
    // BYOK model provider env vars instead. The apiKind determines which
    // env var names the agent image reads (ANTHROPIC_* vs OPENAI_*).
    const apiKind = spec.provider === 'anthropic' ? 'anthropic' : 'openai';
    const modelEnv = await resolveModelProviderEnv(flags, chalk, apiKind);
    if (!modelEnv) {
      process.exitCode = 1;
      return;
    }
    if (!flags.env) flags.env = [];
    flags.env.push(...modelEnv);
    flags.authRequired = { provider: flags.provider, status: 'connected' };
  } else if (spec.provider) {
    // Standard managed-credential flow: anthropic → ANTHROPIC_API_KEY,
    // openai → OPENAI_API_KEY. Prompts inline on first use in a TTY.
    const envKey = PROVIDER_ENV_KEYS[spec.provider];
    const userSuppliedKey = flags.env?.some(kv => kv.startsWith(`${envKey}=`));
    let credential = userSuppliedKey ? null : getCredential(spec.provider);
    flags.authRequired = { provider: spec.provider, status: credential || userSuppliedKey ? 'connected' : 'missing' };
    if (!credential && !userSuppliedKey) {
      // Missing credential no longer forces a separate `badgr connect` +
      // rerun in an interactive terminal — prompt inline and continue the
      // same launch (including under --dry-run, so the dry-run preview
      // reflects the connected state the real launch will actually use, and
      // a follow-up real launch never needs a second prompt). Non-interactive
      // contexts still hard-fail as before.
      credential = await resolveMissingCredential(spec.provider, chalk);
      if (!credential) {
        process.exitCode = 1;
        return;
      }
      flags.authRequired.status = 'connected';
    }
    // An explicit --env always wins over the stored credential — never
    // append the injected default alongside a user-supplied value for the
    // same key (the last --env wins downstream, so appending here would
    // silently override what the user typed).
    if (credential && !userSuppliedKey) {
      if (!flags.env) flags.env = [];
      flags.env.push(`${envKey}=${credential}`);
    }
  } else if (flags.provider) {
    // BYOK for cline (spec.provider is null) — injects OPENAI_API_KEY,
    // OPENAI_BASE_URL, MODEL. The backend skips its managed model token
    // when it sees an existing OPENAI_API_KEY (handled server-side).
    const modelEnv = await resolveModelProviderEnv(flags, chalk, 'openai');
    if (!modelEnv) {
      process.exitCode = 1;
      return;
    }
    if (!flags.env) flags.env = [];
    flags.env.push(...modelEnv);
    flags.authRequired = { provider: flags.provider, status: 'connected' };
  } else {
    flags.authRequired = { provider: null, status: 'none' };
  }
  // cline with no --provider: Badgr mints a short-lived job-scoped model
  // token server-side; the CLI never handles
  // or displays that token. --provider switches cline to BYOK instead.

  const cmdArgv = spec.buildCmd(task);
  flags.cmd = displayCmd(cmdArgv);
  if (!flags.image) flags.image = spec.image;
  flags.agentName = agentName;

  if (flags.maxCost === undefined) {
    flags.maxCost = DEFAULT_LAUNCH_MAX_COST;
    flags.maxCostIsDefault = true;
  }

  const translatedArgs = buildTranslatedArgs('.', flags);
  return runCommand(config, translatedArgs, chalk, { isLaunch: true, maxCostIsDefault: flags.maxCostIsDefault === true, cmdArgv });
}

async function launchDirectWorkload(config, workloadName, rawArgs, chalk) {
  const { flags, gpuRejected } = parseWorkloadShorthandArgs(rawArgs);
  // The task text (if any) is a display label only for these workloads —
  // there's no natural-language interface to hand it to, unlike the agent
  // workloads above. Read but intentionally not passed to buildCmd().

  if (flags.provider) {
    console.error(chalk.red(`\n  ✗ --provider is not supported for \`badgr launch ${workloadName}\` — it is a test runner with no LLM component.\n`));
    console.error(chalk.dim(`  Use \`badgr launch claude/cline/codex/opencode/commandcode\` for AI agent workloads.\n`));
    process.exitCode = 1;
    return;
  }

  if (gpuRejected) {
    console.error(chalk.red('\n  ✗ badgr launch runs on a CPU VM and does not accept --gpu.\n'));
    process.exitCode = 1;
    return;
  }

  if (!resolveVmSize(flags, workloadName, chalk)) {
    process.exitCode = 1;
    return;
  }

  const spec = DIRECT_WORKLOADS[workloadName];
  const cmdArgv = spec.buildCmd();
  flags.cmd = displayCmd(cmdArgv);
  if (!flags.image) flags.image = spec.image;
  if (!flags.artifacts && spec.autoArtifacts) flags.artifacts = [...spec.autoArtifacts];
  if (spec.autoEnv) {
    if (!flags.env) flags.env = [];
    const existingKeys = new Set(flags.env.map(kv => kv.split('=')[0]));
    for (const kv of spec.autoEnv) {
      if (!existingKeys.has(kv.split('=')[0])) flags.env.push(kv);
    }
  }
  flags.agentName = workloadName;

  if (flags.maxCost === undefined) {
    flags.maxCost = DEFAULT_LAUNCH_MAX_COST;
    flags.maxCostIsDefault = true;
  }

  const translatedArgs = buildTranslatedArgs('.', flags);
  return runCommand(config, translatedArgs, chalk, { isLaunch: true, maxCostIsDefault: flags.maxCostIsDefault === true, cmdArgv });
}

/**
 * badgr launch <source> -- <command>   (advanced escape hatch)
 * badgr launch <source> --cmd "<command>"
 */
async function launchExplicitForm(config, args, chalk) {
  const { flags, positional, commandArgv } = parseRunArgs(args);

  if (positional.length === 0 && commandArgv === null) {
    console.error(chalk.red('\nUsage:'));
    console.error(chalk.dim('  badgr launch . --max-cost 1 -- npm test'));
    console.error(chalk.dim('  badgr launch https://github.com/user/repo --max-cost 1 -- python eval.py'));
    console.error('');
    process.exitCode = 1;
    return;
  }

  if (flags.gpu) {
    console.error(chalk.red('\n  ✗ badgr launch runs on a CPU VM and does not accept --gpu.\n'));
    console.error(chalk.dim('  Use `badgr run` for GPU jobs.\n'));
    process.exitCode = 1;
    return;
  }

  let cmdArgv;
  if (commandArgv !== null) {
    if (commandArgv.length === 0) {
      console.error(chalk.red('\n  ✗ No command after --. Provide a command to launch.\n'));
      console.error(chalk.dim('  Example: badgr launch . -- npm test\n'));
      process.exitCode = 1;
      return;
    }
    if (flags.cmd) {
      console.error(chalk.red('\n  ✗ Use either `-- <command>` or --cmd, not both.\n'));
      process.exitCode = 1;
      return;
    }
    // Pass the array straight through as the real transport — joining it
    // into a string here and sending it via the legacy --cmd path would
    // throw away the exact bug this form exists to avoid (a multi-word
    // argument like a quoted task getting torn apart on every space).
    cmdArgv = commandArgv;
    flags.cmd = displayCmd(commandArgv);
  }

  if (flags.maxCost === undefined) {
    flags.maxCost = DEFAULT_LAUNCH_MAX_COST;
    flags.maxCostIsDefault = true;
  }

  if (!resolveVmSize(flags, null, chalk)) {
    process.exitCode = 1;
    return;
  }

  const source = positional[0];
  const rest = positional.slice(1);
  if (rest.length > 0) {
    console.error(chalk.red(`\n  ✗ Unexpected extra arguments: ${rest.join(', ')}\n`));
    console.error(chalk.dim('  Put the command after `--`, e.g.: badgr launch . -- npm test\n'));
    process.exitCode = 1;
    return;
  }

  const translatedArgs = buildTranslatedArgs(source, flags);
  return runCommand(config, translatedArgs, chalk, { isLaunch: true, maxCostIsDefault: flags.maxCostIsDefault === true, cmdArgv });
}

/**
 * `badgr launch "<task>"` — the bare-task Launch lane (spec §27-36).
 *
 * Deliberately built entirely on top of the existing agent-job execution
 * engine (`POST /v1/jobs` via `runJob`/`job.js`) rather than a new
 * execution/scheduler/provider stack — per spec §38 ("do not build a new
 * execution engine ... Launch must be built on top of what Run/Serve
 * already provide"). What Launch adds on top of that existing engine is
 * exactly the three things it didn't already do:
 *
 *   1. Repo resolution (explicit --repo → current local git repo →
 *      previously remembered launch repo), via repoResolve.js.
 *   2. Acceptance/"done" command inference from real repo evidence
 *      (package.json/pytest config/Makefile/CI), via repoEvidence.js — the
 *      existing engine already refuses to trust the agent's own "Done."
 *      text (`determine_agent_verification` in jobs_routes.py), but only
 *      when a `check` command is supplied; this makes that the default
 *      instead of an opt-in nothing calls unless a user remembers to.
 *   3. `✓ Verified` / `NOT VERIFIED` result reporting, and remembering a
 *      resolved local repo for the next bare-task launch.
 */
// Flags for the bare-task Launch lane (launchTaskCommand) can appear
// anywhere in the argv, unlike the agent-workload shorthand above —
// matching `job.js`'s own `parseJobArgs` convention, since a freeform task
// has no natural "flags must come first" boundary a user would expect.
const _TASK_VALUE_FLAGS = {
  '--repo': 'repo', '--repository': 'repo', '--agent': 'agent',
  '--check': 'evalCommand', '--eval': 'evalCommand', '--eval-command': 'evalCommand',
  '--provider': 'provider', '--model': 'model',
  '--max-cost': 'maxCost', '--max-runtime': 'maxRuntime',
};
const _TASK_BOOL_FLAGS = { '--dry-run': 'dryRun', '--detach': 'detach' };

function _parseTaskArgs(rawArgs) {
  const flags = {};
  const taskTokens = [];
  let i = 0;
  while (i < rawArgs.length) {
    const tok = rawArgs[i];
    if (tok in _TASK_BOOL_FLAGS) { flags[_TASK_BOOL_FLAGS[tok]] = true; i += 1; continue; }
    if (tok in _TASK_VALUE_FLAGS) { flags[_TASK_VALUE_FLAGS[tok]] = rawArgs[i + 1]; i += 2; continue; }
    taskTokens.push(tok);
    i += 1;
  }
  return { flags, task: taskTokens.join(' ').trim() };
}

async function launchTaskCommand(config, args, chalk) {
  const { flags, task } = _parseTaskArgs(args);

  if (!task) {
    console.error(chalk.red('\nUsage:'));
    console.error(chalk.dim('  badgr launch "Fix the checkout bug"'));
    console.error(chalk.dim('  badgr launch "Fix the checkout bug" --repo https://github.com/org/repo'));
    console.error(chalk.dim('  badgr launch "Fix the checkout bug" --check "npm test"\n'));
    process.exitCode = 1;
    return;
  }

  const repoInfo = resolveLaunchRepo({ explicitRepo: flags.repo, cwd: process.cwd() });
  if (!repoInfo.path) {
    console.error(chalk.red('\n  ✗ Could not resolve a repo to launch against.\n'));
    console.error(chalk.dim('  Run this from inside a git repo, or pass --repo <path-or-url>.\n'));
    process.exitCode = 1;
    return;
  }
  console.log(chalk.dim(`\n  Repo: ${repoInfo.path} (${repoInfo.source})`));

  let checkCommand = flags.evalCommand;
  let inferredFrom = null;
  if (!checkCommand && !repoInfo.isRemote) {
    const inferred = inferAcceptanceCommand(repoInfo.path);
    if (inferred) {
      checkCommand = inferred.command;
      inferredFrom = inferred.source;
    }
  }

  if (!checkCommand) {
    console.error(chalk.red('\n  ✗ Could not infer an acceptance/test command from this repo.\n'));
    console.error(chalk.dim('  Checked package.json, pytest config, Makefile, and .github/workflows/*.yml.'));
    console.error(chalk.dim('  Pass one explicitly: badgr launch "<task>" --check "<command>"\n'));
    console.error(chalk.dim('  Launch never accepts the agent\'s own "done" claim as success.'));
    console.error(chalk.dim('  a real, objective acceptance command is required, not optional.\n'));
    process.exitCode = 1;
    return;
  }
  if (inferredFrom) {
    console.log(chalk.dim(`  Check: ${checkCommand}  (inferred from ${inferredFrom})`));
  } else {
    console.log(chalk.dim(`  Check: ${checkCommand}`));
  }

  const agentName = flags.agent || 'cline';
  const result = await runJob(config, {
    agent:       agentName,
    instruction: task,
    check:       checkCommand,
    repository:  repoInfo.path,
    provider:    flags.provider,
    model:       flags.model,
    maxCost:     flags.maxCost,
    maxRuntime:  flags.maxRuntime,
    dryRun:      flags.dryRun,
    detach:      flags.detach,
  }, chalk);

  if (flags.dryRun || flags.detach) return result;

  // Result reporting (spec §34): `✓ Verified` only for a real,
  // objectively-checked success; `NOT VERIFIED` for everything else,
  // including a still-running timeout — never inferred from the agent's
  // own "done" text, and never from a bare non-zero-exit-code guess.
  if (result?.status === 'completed' && result?.output?.verification_status === 'verified') {
    console.log(chalk.green('  ✓ Verified'));
    const evidence = result.output;
    if (evidence?.commit_created) console.log(chalk.dim(`  Commit: ${evidence.commit_created}`));
    if (evidence?.pr_created) console.log(chalk.dim(`  PR: ${evidence.pr_created}`));
    else if (evidence?.has_changes) console.log(chalk.dim('  Verified branch/diff available (no PR authorization configured: see `badgr connect github`).'));
    console.log('');
    // Only remember a repo that actually reached a verified result, and
    // only a local path — never persist a one-off explicit remote URL as
    // the new silent default for the next unrelated bare-task launch.
    if (repoInfo.source !== 'remembered' && !repoInfo.isRemote) {
      rememberLaunchRepo(repoInfo.path);
    }
  } else {
    console.log(chalk.yellow('  NOT VERIFIED'));
    if (result?.error?.message) console.log(chalk.dim(`  ${result.error.message}`));
    if (result?.status === 'timed_out') console.log(chalk.dim('  Still running: check `badgr status` for the final result.'));
    console.log('');
    process.exitCode = process.exitCode ?? 1;
  }

  return result;
}
