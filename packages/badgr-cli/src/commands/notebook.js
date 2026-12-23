import { SAMPLE_FILE, SAMPLE_SCRIPT } from '../notebookSample.js';
import { GPU_RATE_CEILING_USD_PER_HR, DEFAULT_GPU_RATE_CEILING_USD_PER_HR, computeDefaultMaxCost } from '../costDefaults.js';

export const NOTEBOOK_IMAGE = 'runpod/pytorch:2.4.0-py3.11-cuda12.4.1-devel-ubuntu22.04';
export const NOTEBOOK_PORT = 8888;
export const DEFAULT_STORAGE_GB = 10;
export const TRAIN_LOG = 'train.log';
export const TRAIN_STEPS = 100000;
export const DEFAULT_MAX_HOURS = 4;
// Provider's published network volume rate. Shown as an estimate, never a quote.
export const STORAGE_USD_PER_GB_MONTH = 0.07;
const CREDITS_PER_USD = 10000;

const HELP = `
badgr notebook: a private GPU Jupyter notebook with storage that stays between sessions

  badgr notebook start [--gpu <type>] [--storage <GB>] [--max-price <usd/hr>] [--max-hours <h>] [--max-cost <usd>] [--run "<command>"] [--yes]
  badgr notebook open <deployment-id>     Print the notebook link again (the same running session)

--run starts your command in the background in /workspace. It keeps going if you close the browser or lose your connection, and
its output goes to run.log in /workspace and to: badgr logs <deployment-id>. The GPU stops at the time or spend limit even if it is still running.

If the GPU you name is not free, another may be used, never above the hourly limit.

Your files live in /workspace (private to your account) and stay after you stop the GPU.
Stop the GPU and its billing with: badgr down <deployment-id>
`;

// The token reaches the container only through the JUPYTER_TOKEN environment variable (added by the server), never the command text.
// `set -o pipefail` keeps a Jupyter failure visible as the pod's exit status despite the redaction pipe.
// Runs the customer's command detached from Jupyter and from any browser, so closing the page cannot stop it. The command
// reaches the container through BADGR_RUN_CMD (never the launch text), its output is kept in run.log on the storage and
// also printed so `badgr logs` shows it, and the exit code is written at the end.
export const RUN_BLOCK = `{ nohup bash -c 'bash -lc "$BADGR_RUN_CMD" 2>&1 | tee -a run.log; echo "[badgr] command finished, exit code \${PIPESTATUS[0]}" | tee -a run.log' & }`;

export function buildLaunchScript(mountPath, { hasRun = false } = {}) {
  const sample = Buffer.from(SAMPLE_SCRIPT, 'utf8').toString('base64');
  // With a command of the customer's own the sample is not added; without one, the sample trains as a check.
  const work = hasRun
    ? []
    : [`[ -f ${SAMPLE_FILE} ] || echo ${sample} | base64 -d > ${SAMPLE_FILE}`,
      // Training starts here, detached from any browser or terminal, logging to the volume. A restart resumes from the
      // newest checkpoint (the sample says so, or says it starts fresh). A failing run is logged and never blocks Jupyter.
      `{ nohup python ${SAMPLE_FILE} --steps ${TRAIN_STEPS} >> ${TRAIN_LOG} 2>&1 & }`];
  return ['set -o pipefail',
    '[ -n "$JUPYTER_TOKEN" ] || { echo "notebook token missing; not starting" >&2; exit 1; }',
    `mkdir -p ${mountPath}/checkpoints && cd ${mountPath}`,
    ...work,
    ...(hasRun ? [RUN_BLOCK] : []),
    'command -v jupyter-lab >/dev/null 2>&1 || pip install -q jupyterlab',
    // Jupyter prints its own startup link, token included, to its log; the log is customer-visible and stored,
    // so every line passes through a redaction of the token first.
    `jupyter lab --ip=0.0.0.0 --port=${NOTEBOOK_PORT} --no-browser --allow-root ` +
      `--ServerApp.token="$JUPYTER_TOKEN" --ServerApp.root_dir=${mountPath} --ServerApp.trust_xheaders=True ` +
      `2>&1 | sed -u "s/$JUPYTER_TOKEN/[REDACTED]/g"`,
  ].join(' && ');
}

export function buildServeBody({ gpu, storageGb, maxPriceUsd, maxCostUsd, maxHours, image, name, mountPath = '/workspace', run = null }) {
  return {
    image: image || NOTEBOOK_IMAGE,
    command: ['bash', '-lc', buildLaunchScript(mountPath, { hasRun: Boolean(run) })],
    port: NOTEBOOK_PORT,
    health_path: '/login',
    // The server derives the Jupyter token, adds it to the container at launch and returns it once. It is never
    // stored in the spec, so nothing sensitive is sent or kept here.
    env: {
      BADGR_NOTEBOOK_AUTH: 'derive',
      ...(run ? { BADGR_RUN_CMD: run } : {}),
    },
    gpu: gpu || 'AUTO',
    persistent_storage_gb: storageGb,
    persistent_storage_path: mountPath,
    // The server never picks or falls back to a GPU billed above this rate.
    max_price_per_hour: maxPriceUsd,
    max_cost_usd: maxCostUsd,
    max_runtime_minutes: Math.round(maxHours * 60),
    ...(name ? { name } : {}),
  };
}

export function parseStartArgs(args) {
  const out = { gpu: 'AUTO', storageGb: DEFAULT_STORAGE_GB, maxHours: DEFAULT_MAX_HOURS, maxPriceUsd: null, maxCostUsd: null, yes: false, image: null, name: null, run: null };
  const num = (flag, v) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`${flag} needs a positive number`);
    return n;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--yes' || a === '-y') out.yes = true;
    else if (a === '--gpu') out.gpu = String(args[++i] || '').toUpperCase().replace(/[-\s]/g, '_');
    else if (a === '--storage') out.storageGb = num(a, args[++i]);
    else if (a === '--max-hours') out.maxHours = num(a, args[++i]);
    else if (a === '--max-price') out.maxPriceUsd = num(a, args[++i]);
    else if (a === '--max-cost') out.maxCostUsd = num(a, args[++i]);
    else if (a === '--image') out.image = args[++i];
    else if (a === '--name') out.name = args[++i];
    else if (a === '--run') { out.run = String(args[++i] || '').trim(); if (!out.run) throw new Error('--run needs a command'); }
    else throw new Error(`Unknown option ${a}`);
  }
  if (!Number.isInteger(out.storageGb) || out.storageGb < 10 || out.storageGb > 200) {
    throw new Error('--storage must be a whole number of GB from 10 to 200');
  }
  if (!out.gpu) throw new Error('--gpu needs a GPU type');
  if (out.maxPriceUsd == null) out.maxPriceUsd = GPU_RATE_CEILING_USD_PER_HR[out.gpu] || DEFAULT_GPU_RATE_CEILING_USD_PER_HR;
  if (out.maxCostUsd == null) {
    out.maxCostUsd = computeDefaultMaxCost({ gpuTier: out.gpu, maxRuntimeMinutes: out.maxHours * 60 });
  }
  return out;
}

export function notebookUrl(endpointUrl, token) {
  const base = String(endpointUrl).replace(/\/+$/, '');
  return `${base}/lab?token=${token}`;
}

// What the customer is agreeing to, before anything starts. Rates are ceilings, not quotes.
export function summaryLines(opts, balanceUsd) {
  const gpuKey = opts.gpu === 'AUTO' ? null : opts.gpu;
  const gpuLine = gpuKey
    ? `${gpuKey} preferred. If none is free, another GPU may be used; the one you get is shown once it starts.`
    : 'Chosen for you from the available NVIDIA GPUs (the exact GPU is shown once it starts)';
  const monthly = (opts.storageGb * STORAGE_USD_PER_GB_MONTH).toFixed(2);
  const lines = [
    `GPU:            ${gpuLine}`,
    `Hourly limit:   never more than $${opts.maxPriceUsd.toFixed(2)} per hour. If nothing is free at that price, nothing starts.`,
    `Billing:        while the GPU runs, until you stop it with badgr down. It also stops on its own after ${opts.maxHours} hours or at the spend limit.`,
    `Spend limit:    $${opts.maxCostUsd.toFixed(2)} maximum for this session`,
    `Storage:        ${opts.storageGb} GB private, estimated $${monthly} per month. It stays after you stop the GPU and keeps costing until it is removed.`,
  ];
  if (balanceUsd == null) {
    lines.push('Balance:        could not be read; the start is refused if it cannot cover the spend limit');
  } else {
    const after = Math.max(0, opts.maxCostUsd - balanceUsd);
    lines.push(`Balance:        $${balanceUsd.toFixed(2)}. ${after > 0 ? `It does not cover the $${opts.maxCostUsd.toFixed(2)} limit, so the start will be refused.` : 'It covers the spend limit; unused amounts are released when you stop.'}`);
  }
  return lines;
}

function defaultDeps() {
  return {
    log: (s = '') => console.log(s),
    err: (s = '') => console.error(s),
    sleep: (ms) => new Promise(r => setTimeout(r, ms)),
    now: () => Date.now(),
  };
}

async function realDeps(config, chalk) {
  const { ensureLoggedInReady } = await import('../onboarding.js');
  const { callApi, serveModel, getDeployment } = await import('../api.js');
  const store = await import('../store.js');
  const ready = await ensureLoggedInReady(config, chalk);
  return {
    ...defaultDeps(),
    serve: (body) => serveModel(ready, body),
    getDeployment: (id) => getDeployment(ready, id),
    balanceUsd: async () => {
      try {
        const apiUrl = ready.baseUrl.replace('/v1', '').replace('/api/v1', '');
        const me = await callApi('/api/me', { apiKey: ready.apiKey, baseUrl: apiUrl });
        return (me.credits ?? 0) / CREDITS_PER_USD;
      } catch { return null; }
    },
    confirm: async (message) => { const { confirm } = await import('@inquirer/prompts'); return confirm({ message, default: false }); },
    isInteractive: Boolean(process.stdin.isTTY),
    store,
  };
}

async function waitForUrl(d, dep, timeoutMs = 15 * 60 * 1000) {
  const deadline = d.now() + timeoutMs;
  let current = dep;
  while (!current.endpoint_url && d.now() < deadline) {
    if (['failed', 'terminated', 'stopped'].includes(String(current.status || '').toLowerCase())) break;
    await d.sleep(3000);
    try { current = await d.getDeployment(dep.deployment_id); } catch { /* keep trying until the deadline */ }
  }
  return current;
}

export async function startNotebook(args, d) {
  let opts;
  try { opts = parseStartArgs(args); } catch (e) { d.err(e.message); return { ok: false, reason: 'bad_args' }; }

  const balance = await d.balanceUsd();
  d.log('');
  for (const line of summaryLines(opts, balance)) d.log(`  ${line}`);
  if (opts.run) d.log(`  Command:        ${opts.run}  (runs in the background in /workspace; it is saved with the session, so keep secrets out of it)`);
  d.log('');

  if (!opts.yes) {
    if (!d.isInteractive) {
      d.err('  Add --yes to start. Nothing was started and nothing was charged.');
      return { ok: false, reason: 'needs_confirmation' };
    }
    if (!(await d.confirm('Start this notebook?'))) {
      d.log('  Nothing was started and nothing was charged.');
      return { ok: false, reason: 'declined' };
    }
  }

  let dep;
  try {
    dep = await d.serve(buildServeBody({ ...opts, name: opts.name, run: opts.run }));
  } catch (e) {
    // A timed-out or failed request may still have started something on the server side.
    d.err(`  The notebook did not start: ${e.message}`);
    d.err('  Check for anything left running with: badgr status');
    d.err('  See what is free and at what price: badgr capacity. A higher limit is set with --max-price.');
    return { ok: false, reason: 'serve_failed' };
  }
  if (!dep || !dep.deployment_id) {
    d.err('  The notebook did not start and no GPU was provisioned.');
    return { ok: false, reason: 'no_deployment' };
  }

  const token = dep.notebook_token;
  if (!token) {
    d.err(`  The notebook started without a sign-in token, so it cannot be opened. Stop it with: badgr down ${dep.deployment_id}`);
    return { ok: false, reason: 'no_token', deploymentId: dep.deployment_id };
  }
  // Saved locally first so the link can be recovered even if the wait below is interrupted.
  d.store.addDeployment({
    id: dep.deployment_id, name: dep.name, type: 'notebook', gpu: dep.gpu_type, status: dep.status,
    endpointUrl: dep.service_url || dep.endpoint_url || null, createdAt: new Date().toISOString(), costPerHour: dep.cost_per_hour || 0,
    notebookToken: token, storageGb: opts.storageGb,
  });
  d.log(`  Starting. Deployment: ${dep.deployment_id}`);
  d.log(`  Stop the GPU and its billing any time: badgr down ${dep.deployment_id}`);

  const ready = await waitForUrl(d, dep);
  if (!ready.endpoint_url) {
    d.err(`  Not ready yet (status: ${ready.status || 'unknown'}). Check: badgr status ${dep.deployment_id}`);
    d.err(`  When it is ready, get the link with: badgr notebook open ${dep.deployment_id}`);
    return { ok: false, reason: 'not_ready', deploymentId: dep.deployment_id };
  }
  d.store.updateDeployment(dep.deployment_id, { endpointUrl: ready.service_url || ready.endpoint_url, status: ready.status });
  d.log('');
  if (ready.gpu_type) d.log(`  GPU: ${ready.gpu_type}${ready.cost_per_hour ? ` at $${Number(ready.cost_per_hour).toFixed(2)} per hour` : ''}`);
  d.log(`  Notebook: ${notebookUrl(ready.service_url || ready.endpoint_url, token)}`);
  d.log('  Anyone with this link can use your notebook. Do not share it.');
  if (opts.run) {
    d.log('  Your command is running in the background. It keeps going if you close the browser.');
    d.log(`  Output: run.log in /workspace, or badgr logs ${dep.deployment_id}. It ends with the exit code.`);
    d.log('  The GPU still stops at the time or spend limit, so set both to cover the whole run.');
  } else {
    d.log(`  Sample training started in the background; it keeps running if you close the browser. Progress: ${TRAIN_LOG} in /workspace.`);
  }
  d.log('');
  return { ok: true, deploymentId: dep.deployment_id, url: notebookUrl(ready.service_url || ready.endpoint_url, token) };
}

// Printed by `badgr down` after a notebook is stopped. Billing is said to have stopped only when teardown is confirmed;
// storage is always said to remain, because it keeps costing until it is removed.
export function notebookStopLines(dep, teardownConfirmed) {
  if (!dep || dep.type !== 'notebook') return [];
  const lines = [];
  lines.push(teardownConfirmed
    ? '  GPU billing has stopped (teardown confirmed).'
    : '  GPU billing is NOT confirmed stopped. Check badgr status and retry badgr down.');
  const gb = dep.storageGb ? `${dep.storageGb} GB of ` : '';
  lines.push(`  Your ${gb}private storage and files in /workspace remain, and keep costing until removed. Start again with: badgr notebook start`);
  return lines;
}

const ENDED = ['failed', 'terminated', 'stopped', 'cancelled', 'canceled'];

// Reconnect reads the deployment again, so a notebook that finished starting after `start` gave up waiting is
// reachable through the command `start` told the customer to run.
export async function openNotebook(idOrName, d) {
  const dep = idOrName ? d.store.findDeployment(idOrName) : null;
  if (!dep || !dep.notebookToken) {
    d.err('  No notebook with that id was started from this computer.');
    return { ok: false, reason: 'unknown' };
  }
  let url = dep.endpointUrl || null;
  try {
    const current = await d.getDeployment(dep.id);
    const status = String(current?.status || '').toLowerCase();
    if (ENDED.includes(status)) {
      d.err(`  That notebook is ${status}, so there is no link. Your files in /workspace are kept; start a new one with: badgr notebook start`);
      return { ok: false, reason: 'ended' };
    }
    if (current?.endpoint_url) {
      url = current.service_url || current.endpoint_url;
      if (url !== dep.endpointUrl) d.store.updateDeployment(dep.id, { endpointUrl: url, status: current.status });
    }
  } catch (e) {
    if (!url) {
      d.err(`  Could not check the notebook (${e.message}). Try again, or run: badgr status ${dep.id}`);
      return { ok: false, reason: 'lookup_failed' };
    }
    d.err(`  Could not confirm the notebook is still running (${e.message}); showing the last known link.`);
  }
  if (!url) {
    d.err(`  The notebook is not ready yet. Check: badgr status ${dep.id}`);
    return { ok: false, reason: 'not_ready' };
  }
  d.log(notebookUrl(url, dep.notebookToken));
  return { ok: true };
}

export async function notebookCommand(config, args, chalk) {
  const [sub, ...rest] = args;
  if (!sub || sub === 'help' || sub === '--help') { console.log(HELP); return; }
  if (sub !== 'start' && sub !== 'open') { console.error(chalk.red(`Unknown notebook command: ${sub}`)); console.log(HELP); process.exitCode = 1; return; }
  const d = await realDeps(config, chalk);
  const result = sub === 'start'
    ? await startNotebook(rest, d)
    : await openNotebook(rest.find(a => !a.startsWith('--')), d);
  if (!result.ok) process.exitCode = 1;
}
