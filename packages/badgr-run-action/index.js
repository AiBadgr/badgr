import process from 'node:process';
import { appendFileSync } from 'node:fs';
import { toCustomRunJob } from './contract.js';
import { createRunClient, waitForRun } from './runtime.js';

function resolveApiBase(env = process.env) {
  return (env.BADGR_API_URL || 'https://aibadgr.com/v1').replace(/\/$/, '');
}

function resolveAppBase(env = process.env) {
  return (env.BADGR_APP_URL || resolveApiBase(env).replace(/\/v1$/, '')).replace(/\/$/, '');
}

export function input(name, fallback = '') {
  return process.env[`INPUT_${name.toUpperCase().replaceAll('-', '_')}`] || fallback;
}

const FORWARDED_SECRET_ENV_VARS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY'];

// Mask every secret value the Action holds before it can be written anywhere -
// GitHub Actions strips exact matches of masked strings out of all subsequent
// log output for the running job, regardless of where the value came from.
export function maskSecrets(env = process.env) {
  for (const value of [
    env.BADGR_API_KEY,
    env.GITHUB_TOKEN,
    env.INPUT_GITHUB_TOKEN,
    ...FORWARDED_SECRET_ENV_VARS.map(name => env[name]),
  ]) {
    if (value) process.stdout.write(`::add-mask::${value}\n`);
  }
}

export function parsePositive(name, value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw new Error(`${name} must be a positive number`);
  return number;
}

export function buildRequest(env = process.env) {
  const repository = env.GITHUB_REPOSITORY;
  const source = input('source') || (repository ? `https://github.com/${repository}` : '');
  const ref = input('ref') || env.GITHUB_SHA || '';
  const command = input('command').trim();
  if (!command) throw new Error('command is required');
  const githubToken = input('github-token') || env.GITHUB_TOKEN || '';
  return toCustomRunJob({
    source,
    ref,
    command: ['bash', '-lc', command],
    maxCost: parsePositive('max-cost', input('max-cost')),
    maxRuntimeMinutes: parsePositive('max-runtime', input('max-runtime', '60')),
    resource: 'cpu',
    name: `GitHub ${env.GITHUB_RUN_ID || 'run'} / ${env.GITHUB_JOB || 'job'}`,
    env: {
      GITHUB_RUN_ID: env.GITHUB_RUN_ID || '',
      GITHUB_JOB: env.GITHUB_JOB || '',
      GITHUB_REF: env.GITHUB_REF || '',
      ...(githubToken ? { GITHUB_TOKEN: githubToken, BADGR_GITHUB_TOKEN: githubToken } : {}),
      ...Object.fromEntries(FORWARDED_SECRET_ENV_VARS.filter(k => env[k]).map(k => [k, env[k]])),
    },
  });
}

export async function cancelJob(jobId) {
  if (!jobId) return;
  await createRunClient({ apiBase: resolveApiBase(), apiKey: process.env.BADGR_API_KEY }).cancel(jobId);
}

function output(name, value) {
  const rendered = String(value ?? '');
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${rendered}\n`);
  process.env[name] = rendered;
}

export async function run() {
  if (!process.env.BADGR_API_KEY) throw new Error('BADGR_API_KEY is required');
  maskSecrets();
  const client = createRunClient({ apiBase: resolveApiBase(), apiKey: process.env.BADGR_API_KEY });
  const created = await client.submit(buildRequest());
  const id = created.deployment_id;
  const runUrl = created.status_url || `${resolveAppBase()}/r/${id}`;
  output('BADGR_JOB_ID', id); output('BADGR_RUN_URL', runUrl);
  process.stdout.write(`Badgr job: ${id}\nFull evidence: ${runUrl}\n`);
  if (input('wait', 'true').toLowerCase() === 'false') { output('BADGR_STATUS', 'submitted'); return; }
  const onTerminate = signalCode => void cancelJob(id).catch(() => {}).finally(() => process.exit(signalCode));
  const onSigterm = () => onTerminate(143);
  const onSigint = () => onTerminate(130);
  process.once('SIGTERM', onSigterm);
  process.once('SIGINT', onSigint);
  try {
    const status = await waitForRun(client, id, { onLogs: text => process.stdout.write(text) });
    output('BADGR_STATUS', status.status); output('BADGR_COST', status.accrued_cost_usd ?? '');
    if (!['completed', 'succeeded'].includes(status.status)) throw new Error(`Badgr job ${status.status}`);
  } finally {
    process.removeListener('SIGTERM', onSigterm);
    process.removeListener('SIGINT', onSigint);
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  run().catch(error => { process.stderr.write(`::error::${error.message}\n`); process.exitCode = 1; });
}
