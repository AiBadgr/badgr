/**
 * `badgr apps`: deploy and manage seven pinned open-source AI applications, locally or on Badgr cloud.
 *
 *   badgr apps deploy <app> --target local|cloud [--model ID] [--max-cost USD] [--yes]
 *   badgr apps list [--available]      badgr apps info <app>
 *   badgr apps status|logs|stop|start|down <app-id>
 *
 * The templates (src/apps/templates.js) are the single definition of each app. Local runs use the customer's
 * Docker engine (src/apps/local.js). Cloud runs delegate to the existing hosted Serve lifecycle
 * (src/apps/cloud.js). Nothing here adds a scheduler, provisioner, billing or storage system.
 */
import { existsSync } from 'fs';
import * as api from '../api.js';
import { ensureBadgrReady, ensureLoggedInReady } from '../onboarding.js';
import { createDocker } from '../apps/docker.js';
import { serveCommand } from './serve.js';
import { downCommand } from './down.js';
import { restartCommand } from './restart.js';
import { logsCommand } from './logs.js';
import { listDeployments as listLocalDeployments } from '../store.js';
import { getTemplate, listTemplates, validateTemplate } from '../apps/templates.js';
import { AppsError, redactText, resolveCloudPlan, resolveLocalPlan } from '../apps/plan.js';
import { loadApps, findApp, APPS_FILE } from '../apps/state.js';
import { deployLocal, downLocal, healthLocal, logsLocal, startLocal, stopLocal, httpProbe } from '../apps/local.js';
import { deployCloud, downCloud, logsCloud, startCloud, statusCloud, stopCloud } from '../apps/cloud.js';

const VALUE_FLAGS = new Set(['--target', '--model', '--port', '--model-endpoint', '--mount', '--approve-credential', '--max-cost', '--region', '--confirm-delete-data', '--tail', '--min-vram']);
const BOOL_FLAGS = new Set(['--yes', '-y', '--available', '--follow', '--delete-data', '--json']);
const REPEATABLE = new Set(['--mount', '--approve-credential']);
const REFUSED_FLAGS = {
  '--image': 'Badgr Apps only runs its own pinned templates. Use badgr serve --image for a custom container.',
  '--repo': 'Badgr Apps does not deploy arbitrary repositories.',
  '--version': 'Application versions are pinned by the template and cannot be overridden.',
  '--privileged': 'Privileged containers are never allowed.',
};

export function parseAppsArgs(args) {
  const positional = [];
  const opts = { mounts: [], approveCredentials: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const eq = a.startsWith('--') && a.includes('=') ? a.indexOf('=') : -1;
    const name = eq === -1 ? a : a.slice(0, eq);
    if (REFUSED_FLAGS[name]) throw new AppsError('FLAG_REFUSED', `${name} is not supported. ${REFUSED_FLAGS[name]}`);
    if (BOOL_FLAGS.has(name)) {
      opts[name.replace(/^-+/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase()).replace(/^y$/, 'yes')] = true;
    } else if (VALUE_FLAGS.has(name)) {
      const value = eq === -1 ? args[++i] : a.slice(eq + 1);
      if (value === undefined || (eq === -1 && String(value).startsWith('--'))) throw new AppsError('FLAG_VALUE', `${name} needs a value.`);
      const key = name.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      if (REPEATABLE.has(name)) opts[key === 'mount' ? 'mounts' : 'approveCredentials'].push(value);
      else opts[key] = value;
    } else if (a.startsWith('-')) {
      throw new AppsError('FLAG_UNKNOWN', `Unknown option ${a}. Run: badgr apps --help`);
    } else {
      positional.push(a);
    }
  }
  return { positional, opts };
}

const USAGE = `Usage:
  badgr apps deploy <app> --target local|cloud [--model <id>] [--max-cost <usd>] [--yes]
  badgr apps list [--available]
  badgr apps info <app>
  badgr apps status|logs|stop|start|down <app-id>

Apps: comfyui, openclaw, hermes, vllm, ollama, openhands, open-webui`;

function defaultDeps() {
  return {
    docker: createDocker(),
    api,
    // The existing commands the cloud target is built on (see apps/cloud.js).
    serve: serveCommand,
    down: downCommand,
    restart: restartCommand,
    logs: logsCommand,
    listLocal: () => listLocalDeployments(),
    probe: httpProbe,
    stateFile: APPS_FILE,
    env: process.env,
    isInteractive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    out: (line) => console.log(line),
    ensureReady: ensureBadgrReady,
    ensureLoggedIn: ensureLoggedInReady,
    confirm: async (question) => {
      const { confirm } = await import('@inquirer/prompts');
      return confirm({ message: question, default: false });
    },
    ask: async (question) => {
      const { input } = await import('@inquirer/prompts');
      return input({ message: question });
    },
  };
}

function templateOrThrow(id) {
  const t = getTemplate(id);
  if (!t) throw new AppsError('APP_UNKNOWN', `Unknown app "${id ?? ''}". Supported apps: ${listTemplates().map((x) => x.id).join(', ')}.`);
  return t;
}

function appOrThrow(id, stateFile) {
  if (!id) throw new AppsError('ID_REQUIRED', 'Give an app id. Find it with: badgr apps list');
  const app = findApp(id, stateFile);
  if (!app) throw new AppsError('APP_NOT_FOUND', `No app with id ${id} in this account's records. Find ids with: badgr apps list`);
  return app;
}

async function deploy(config, positional, opts, chalk, d) {
  const template = templateOrThrow(positional[0]);
  if (!['local', 'cloud'].includes(opts.target)) {
    throw new AppsError('TARGET_REQUIRED', `Choose where to run it: badgr apps deploy ${template.id} --target local   or   --target cloud`);
  }
  // Fail closed: a template that does not validate (for example an unpinned COMFYUI_IMAGE override) never runs.
  const problems = validateTemplate(template);
  if (problems.length) throw new AppsError('TEMPLATE_INVALID', `${template.name} cannot be started: ${problems[0]}`);
  const common = { ...opts, env: d.env };
  if (opts.target === 'local') {
    const [dockerInfo, gpu] = await Promise.all([d.docker.detect(), d.docker.detectGpu()]);
    const plan = resolveLocalPlan(template, common, { docker: dockerInfo, gpu: dockerInfo.available ? gpu : { available: false }, env: d.env });
    if (plan.mounts.length && !opts.yes) {
      const list = plan.mounts.map((m) => `${m.host} -> ${m.container} (${m.mode === 'ro' ? 'read only' : 'read and write'})`).join('; ');
      if (!d.isInteractive || !(await d.confirm(`Give ${template.name} access to: ${list}?`))) {
        throw new AppsError('APPROVAL_REQUIRED', `Folder access must be approved. Run in a terminal to confirm, or add --yes. Requested: ${list}`);
      }
    }
    d.out(chalk.dim(`  Starting ${template.name} ${template.version} on Docker...`));
    const res = await deployLocal(template, plan, d);
    for (const w of res.warnings) d.out(chalk.yellow(`  ! ${w}`));
    d.out(chalk.green(`\n  ✓ ${template.name} is running locally`));
    d.out(`  App id:    ${res.id}   (local Docker container, not a Badgr deployment)`);
    d.out(`  Open:      ${res.url}`);
    d.out(`  Billing:   none, it runs on your computer`);
    if (res.loginUser) d.out(`  Sign in:   username ${res.loginUser}, password in the credentials file below`);
    if (res.credentialsFile) d.out(`  Credentials (${res.credentialNames.join(', ')}) saved to ${res.credentialsFile} (owner-only file)`);
    d.out(`  Stop:      badgr apps stop ${res.id}`);
    d.out(chalk.dim(`  Manage:    badgr apps logs ${res.id} | start | down\n`));
    return;
  }
  const plan = resolveCloudPlan(template, common);
  const ready = await d.ensureReady(config, chalk);
  const res = await deployCloud(ready, template, plan, opts, { ...d, chalk, out: (l) => d.out(chalk.dim(l)) });
  d.out(chalk.green(`\n  ✓ ${template.name} is running on Badgr cloud`));
  d.out(`  App id:    ${res.id}   (Badgr deployment id)`);
  if (res.url) d.out(`  URL:       ${res.url}   (HTTPS, requires your endpoint key)`);
  d.out(chalk.dim('  API key:   shown once in the launch output above (badgr key <id> shows it again where supported)'));
  d.out(`  Billing:   metered, about $${res.ratePerHour.toFixed(2)}/hour, limit $${res.maxCostUsd.toFixed(2)}`);
  d.out(`  Stop:      badgr apps stop ${res.id}`);
  d.out(chalk.dim(`  Manage:    badgr apps logs ${res.id} | start | down\n`));
}

// ---- badgr launch <app>: the one-command entry point over the same deploy path -----------------------------------

/**
 * The app id when `badgr launch ...` means an app, else null (so the existing launch command handles it).
 * Only an exact app id counts, it must not be a real path on disk, and it must be the only positional argument:
 * `badgr launch ollama "fix my code"` stays a free-text task, `badgr launch ./ollama` stays a source folder.
 */
export function appIdForLaunch(args, exists = existsSync) {
  const first = args[0];
  if (!first || first.startsWith('-')) return null;
  const template = getTemplate(first);
  if (!template || exists(first)) return null;
  try {
    return parseAppsArgs(args).positional.length === 1 ? template.id : null;
  } catch {
    return template.id; // an app id with an option this launcher rejects: show the apps error, do not start a task
  }
}

const HARDWARE_PROBLEMS = new Set(['DOCKER_MISSING', 'GPU_MISSING', 'GPU_TOO_SMALL', 'GPU_BUSY', 'DRIVER_TOO_OLD', 'MODEL_TOO_LARGE']);

async function askRequired(question, d, nonInteractiveError) {
  if (!d.isInteractive) throw nonInteractiveError;
  const answer = String(await d.ask(question)).trim();
  if (!answer) throw nonInteractiveError;
  return answer;
}

async function launchApp(config, args, chalk, d) {
  const { positional, opts } = parseAppsArgs(args);
  const template = templateOrThrow(positional[0]);
  if (!template.enabled) throw new AppsError('TEMPLATE_DISABLED', template.disabledReason);

  // Ask only what is needed to start: a model for vLLM, a model address for Open WebUI.
  if (template.model.kind === 'required' && !opts.model) {
    opts.model = await askRequired(`Which model? (for example ${template.model.example})`, d,
      new AppsError('MODEL_REQUIRED', `${template.name} needs a model. Example: badgr launch ${template.id} --model ${template.model.example}`));
  }
  if (template.model.kind === 'endpoint' && !opts.modelEndpoint) {
    opts.modelEndpoint = await askRequired('Which model address should it use? (an OpenAI-compatible URL, for example http://localhost:11434/v1)', d,
      new AppsError('SETUP_REQUIRED', `${template.name} needs a model address. Example: badgr launch ${template.id} --model-endpoint http://localhost:11434/v1`));
  }

  let target = opts.target;
  if (!target) {
    // Prefer this computer when it can run the app. Otherwise explain why and offer cloud, with the price shown first.
    let localProblem = null;
    if (template.targets.local.supported) {
      const dockerInfo = await d.docker.detect();
      const gpu = dockerInfo.available ? await d.docker.detectGpu() : { available: false };
      try {
        resolveLocalPlan(template, { ...opts, env: d.env }, { docker: dockerInfo, gpu, env: d.env });
        target = 'local';
      } catch (err) {
        if (!(err instanceof AppsError)) throw err;
        if (HARDWARE_PROBLEMS.has(err.code)) localProblem = err.message.replace(/ Nothing was started\.?$/, '');
        else throw err; // a bad option, not a hardware problem: say so instead of switching target
      }
    } else {
      localProblem = template.targets.local.reason;
    }
    if (!target) {
      if (!template.targets.cloud.supported) {
        throw new AppsError('NO_TARGET', `${template.name} cannot run here: ${localProblem}\n${template.targets.cloud.reason} Nothing was started.`);
      }
      d.out(chalk.yellow(`  This computer cannot run ${template.name}: ${localProblem}`));
      if (!opts.yes) {
        if (!d.isInteractive) {
          throw new AppsError('CLOUD_NEEDS_CONFIRMATION', `Run it on Badgr cloud instead with: badgr launch ${template.id} --target cloud --yes (the price is shown, and a spending limit applies). Nothing was started.`);
        }
        if (!(await d.confirm('Run it on Badgr cloud instead? You will see the price before anything starts.'))) {
          throw new AppsError('CANCELLED', 'Cancelled. Nothing was started and nothing was charged.');
        }
      }
      target = 'cloud';
    } else {
      d.out(chalk.dim(`  Running ${template.name} on this computer (free).`));
    }
  }

  if (target === 'cloud' && template.model.kind === 'optional' && !opts.model) {
    opts.model = await askRequired(`Which model? (for example ${template.model.example})`, d,
      new AppsError('MODEL_REQUIRED', `${template.name} on Badgr cloud needs a model. Example: badgr launch ${template.id} --target cloud --model ${template.model.example}`));
  }
  return deploy(config, [template.id], { ...opts, target }, chalk, d);
}

export async function launchAppCommand(config, args, chalk, deps = {}) {
  const d = { ...defaultDeps(), ...deps };
  try {
    await launchApp(config, args, chalk, d);
  } catch (err) {
    process.exitCode = 1;
    const msg = err instanceof AppsError ? err.message : redactText(err?.message ?? String(err));
    console.error(chalk.red(`\n  ✗ ${msg}\n`));
  }
}

function targetsLabel(t) {
  const local = t.targets.local.supported ? (t.resources.gpu === 'required' ? 'local (GPU)' : t.resources.gpu === 'optional' ? 'local (GPU or CPU)' : 'local') : '-';
  const cloud = t.targets.cloud.supported ? 'cloud (GPU)' : '-';
  return [local, cloud];
}

function listAvailable(chalk, d) {
  d.out(chalk.bold('\n  APP          VERSION        LOCAL                CLOUD'));
  for (const t of listTemplates()) {
    const [l, c] = targetsLabel(t);
    d.out(`  ${t.id.padEnd(12)} ${t.version.padEnd(14)} ${(t.enabled ? l : 'disabled').padEnd(20)} ${t.enabled ? c : '-'}`);
  }
  d.out(chalk.dim('\n  Details: badgr apps info <app>\n'));
}

async function list(config, opts, chalk, d) {
  if (opts.available) return listAvailable(chalk, d);
  const apps = loadApps(d.stateFile);
  if (!apps.length) {
    d.out(chalk.dim('\n  No apps deployed. See what you can run: badgr apps list --available\n'));
    return;
  }
  let remote = null;
  if (config?.apiKey && apps.some((a) => a.target === 'cloud')) {
    remote = await d.api.listDeployments(config).then((r) => r.deployments ?? []).catch(() => null);
  }
  const dockerOk = apps.some((a) => a.target === 'local') && (await d.docker.detect()).available;
  d.out(chalk.bold('\n  ID                 APP          TARGET  STATE        RUNTIME                       ENDPOINT / BILLING'));
  for (const a of apps) {
    let state = a.state;
    if (a.target === 'local' && dockerOk && ['running', 'stopped'].includes(a.state)) {
      const s = await d.docker.state(a.container);
      state = s === 'running' ? 'running' : s === 'missing' ? 'missing' : 'stopped';
    }
    if (a.target === 'cloud' && remote) {
      const live = remote.find((r) => r.deployment_id === (a.deploymentId || a.id));
      if (live) state = live.status;
    }
    const runtime = a.target === 'local' ? `docker ${a.container}` : `Badgr deployment ${a.deploymentId || a.id}`;
    d.out(`  ${a.id.padEnd(18)} ${a.app.padEnd(12)} ${a.target.padEnd(7)} ${state.padEnd(12)} ${runtime.padEnd(29)} ${a.url ?? '-'}  [${a.billing}]`);
  }
  d.out('');
}

function info(template, chalk, d) {
  const t = template;
  const line = (k, v) => d.out(`  ${k.padEnd(14)}${v}`);
  d.out(chalk.bold(`\n  ${t.name}`) + chalk.dim(`  ${t.description}`));
  if (!t.enabled) d.out(chalk.yellow(`  DISABLED: ${t.disabledReason}`));
  line('Source', `${t.source.url}  (${t.source.license})`);
  line('Version', t.version);
  line('Image', t.image);
  line('Resources', `${t.resources.cpu} CPU, ${t.resources.memoryGb} GB RAM, ${t.resources.diskGb} GB disk, GPU ${t.resources.gpu}${t.resources.minVramGb ? ` (${t.resources.minVramGb} GB+ memory)` : ''}`);
  line('Local', t.targets.local.supported ? `supported${t.targets.local.gpu === 'required' ? ', needs an NVIDIA GPU' : ''}` : `not available. ${t.targets.local.reason}`);
  line('Cloud', t.targets.cloud.supported ? 'supported on GPU capacity, billed by use' : `not available. ${t.targets.cloud.reason}`);
  if (t.runtime.port) line('Port', `${t.runtime.port} (bound to 127.0.0.1 locally)`);
  if (t.persistence.length) line('Kept data', t.persistence.map((p) => `${p.path}`).join(', '));
  line('Model', { none: 'not used', required: `required: --model ${t.model.example ?? ''}`, optional: `optional: --model ${t.model.example ?? ''}`, endpoint: 'needs --model-endpoint <url>' }[t.model.kind]);
  const fields = [...t.setup.map((s) => `${s.env}${s.required ? ' (required)' : ''}${s.approval ? ' (needs --approve-credential)' : ''}`), ...t.secrets.map((s) => `${s.env} (generated)`)];
  line('Setup fields', fields.length ? fields.join(', ') : 'none');
  if (t.allowMounts) line('Host folders', 'only with --mount, after your approval');
  line('Access', `local: ${t.auth.local ?? 'n/a'}; cloud: ${t.auth.cloud ?? 'n/a'}`);
  line('Stop / start', `${t.lifecycle.stop} / ${t.lifecycle.start}`);
  d.out('');
}

async function manage(action, config, positional, opts, chalk, d) {
  const app = appOrThrow(positional[0], d.stateFile);
  const template = templateOrThrow(app.app);
  const isCloud = app.target === 'cloud';
  let cfg = config;
  if (isCloud) cfg = await d.ensureLoggedIn(config, chalk);

  if (action === 'status') {
    const dep = isCloud ? await statusCloud(cfg, app, d) : null;
    const state = isCloud ? dep?.status ?? app.state : (await d.docker.state(app.container)) === 'running' ? 'running' : app.state;
    d.out(`\n  ${template.name} ${app.version}   ${app.id}`);
    d.out(`  Runtime:  ${isCloud ? `Badgr cloud deployment ${app.deploymentId || app.id}` : `local Docker container ${app.container}`}`);
    d.out(`  State:    ${state}`);
    d.out(`  Endpoint: ${app.url ?? '-'}`);
    if (!isCloud && state === 'running') {
      const h = await healthLocal(template, app, d);
      d.out(`  Health:   ${h.healthy ? 'answering' : 'NOT ANSWERING'} (${h.detail})${h.healthy ? '' : `. Check: badgr apps logs ${app.id}`}`);
    }
    d.out(`  Billing:  ${isCloud ? `metered${app.ratePerHour ? `, about $${app.ratePerHour.toFixed(2)}/hour, limit $${app.maxCostUsd?.toFixed(2)}` : ''}${dep?.accrued_cost_usd != null ? `, spent $${Number(dep.accrued_cost_usd).toFixed(2)}` : ''}` : app.billing}\n`);
    return;
  }
  if (action === 'logs') {
    if (isCloud) await logsCloud(cfg, app, { ...d, chalk }, { follow: Boolean(opts.follow) });
    else d.out(await logsLocal(app, { docker: d.docker, tail: Number(opts.tail) || 200 }));
    return;
  }
  if (action === 'stop') {
    isCloud ? await stopCloud(cfg, app, { ...d, chalk }) : await stopLocal(app, d);
    d.out(chalk.green(`\n  ✓ Stopped ${app.id}.`) + (isCloud ? ' Billing has ended. Cloud app data is not kept.\n' : ' Your data is kept. Restart it with: badgr apps start ' + app.id + '\n'));
    return;
  }
  if (action === 'start') {
    const res = isCloud ? await startCloud(cfg, app, { ...d, chalk }) : (await startLocal(template, app, d), { url: app.url });
    d.out(chalk.green(`\n  ✓ Started ${app.id}`) + (res.url ? `   ${res.url}\n` : '\n'));
    return;
  }
  // down
  if (opts.deleteData) {
    if (isCloud) throw new AppsError('NO_CLOUD_DATA', 'Cloud apps keep no persistent data, so there is nothing to delete.');
    const typed = opts.confirmDeleteData ?? (d.isInteractive ? await d.ask(`This permanently deletes the saved data for ${template.name} (${template.persistence.map((p) => p.path).join(', ')}). Type ${app.id} to confirm`) : null);
    if (typed !== app.id) {
      throw new AppsError('DELETE_NOT_CONFIRMED', `Data was not deleted and the app was not removed. To delete data, confirm with: badgr apps down ${app.id} --delete-data --confirm-delete-data ${app.id}`);
    }
  }
  if (isCloud) {
    await downCloud(cfg, app, { ...d, chalk });
    d.out(chalk.green(`\n  ✓ Removed ${app.id}. Compute destroyed and billing ended.\n`));
  } else {
    const res = await downLocal(template, app, { ...d, deleteData: Boolean(opts.deleteData) });
    d.out(chalk.green(`\n  ✓ Removed ${app.id}.`) + (res.dataDeleted ? ' Saved data was deleted.\n' : ` Saved data was kept (${res.volumes.join(', ')}). A new deploy reuses it.\n`));
  }
}

export async function appsCommand(config, args, chalk, deps = {}) {
  const d = { ...defaultDeps(), ...deps };
  const [sub, ...rest] = args;
  try {
    if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
      d.out(USAGE);
      return;
    }
    const { positional, opts } = parseAppsArgs(rest);
    if (sub === 'deploy') return await deploy(config, positional, opts, chalk, d);
    if (sub === 'list') return await list(config, opts, chalk, d);
    if (sub === 'info') return info(templateOrThrow(positional[0]), chalk, d);
    if (['status', 'logs', 'stop', 'start', 'down'].includes(sub)) return await manage(sub, config, positional, opts, chalk, d);
    throw new AppsError('SUBCOMMAND_UNKNOWN', `Unknown command "badgr apps ${sub}".\n${USAGE}`);
  } catch (err) {
    process.exitCode = 1;
    const msg = err instanceof AppsError ? err.message : redactText(err?.message ?? String(err));
    console.error(chalk.red(`\n  ✗ ${msg}\n`));
  }
}
