import fs from 'fs';
import { callApi } from '../api.js';
import { ensureLoggedInReady, withReauthRetry } from '../onboarding.js';

/**
 * badgr recover: run an existing container app on other capacity after an outage or incident.
 *
 * A thin client for POST /v1/recover/quote and POST /v1/recover. It adds no execution logic: the server deploys
 * through the normal Serve/Run path, so spend caps, routing, cleanup and receipts are the same as every other command.
 * Without --yes and --max-cost it only shows the plan and starts nothing.
 */

const USAGE = `
  Usage: badgr recover (--image <ref> | --repo <github-url> | --dockerfile <file> | --compose <file> | --cmd "<command>")
                       [--port <n>] [--ref <git-ref>] [--exclude provider:<name> | node:<id>[!untrusted]]...
                       [--secret NAME=value]... [--max-cost <usd>] [--yes] [--from <page>]

  Without --yes and --max-cost nothing starts. Excluded capacity is never used for this recovery and is not changed.
  Secrets are replacement credentials only: nothing is copied from your old environment.
`;

const VALUE_FLAGS = new Set(['--image', '--repo', '--dockerfile', '--compose', '--cmd', '--port', '--ref', '--exclude', '--secret', '--max-cost', '--from', '--max-minutes', '--key']);

export function parseRecoverArgs(args) {
  const flags = { exclude: [], secret: [], yes: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--yes' || a === '-y') { flags.yes = true; continue; }
    if (!VALUE_FLAGS.has(a)) throw new Error(`Unknown option ${a}.`);
    const v = args[++i];
    if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value.`);
    if (a === '--exclude') flags.exclude.push(v);
    else if (a === '--secret') flags.secret.push(v);
    else flags[a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = v;
  }
  return flags;
}

export function parseExclusions(list) {
  return list.map((raw) => {
    const untrusted = /!untrusted$/i.test(raw);
    const [kind, ...rest] = raw.replace(/!untrusted$/i, '').split(':');
    const id = rest.join(':').trim();
    if (!['provider', 'node'].includes(kind.trim().toLowerCase()) || !id) throw new Error(`--exclude must be provider:<name> or node:<id> (got "${raw}").`);
    return { kind: kind.trim().toLowerCase(), id, reason: untrusted ? 'untrusted' : 'unavailable' };
  });
}

export function parseSecrets(list) {
  const out = {};
  for (const raw of list) {
    const i = raw.indexOf('=');
    if (i < 1) throw new Error('--secret must be NAME=value.');
    out[raw.slice(0, i)] = raw.slice(i + 1);
  }
  return out;
}

export function buildRecoverRequest(flags, readFile = (p) => fs.readFileSync(p, 'utf8')) {
  const port = flags.port === undefined ? undefined : Number(flags.port);
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error('--port must be a number from 1 to 65535.');
  const kinds = ['image', 'repo', 'dockerfile', 'compose', 'cmd'].filter((k) => flags[k]);
  if (kinds.length === 0) throw new Error('Say what to recover: --image, --repo, --dockerfile, --compose or --cmd.');
  let source;
  if (flags.compose) source = { type: 'compose', compose: readFile(flags.compose), repo_url: flags.repo, ref: flags.ref };
  else if (flags.dockerfile) source = { type: 'dockerfile', dockerfile: readFile(flags.dockerfile), repo_url: flags.repo, ref: flags.ref, port };
  else if (flags.repo) source = { type: 'repo', repo_url: flags.repo, ref: flags.ref, port };
  else if (flags.image) source = { type: 'image', image: flags.image, port, command: flags.cmd };
  else source = { type: 'command', command: flags.cmd.split(/\s+/).filter(Boolean), port };
  const cost = flags.maxCost === undefined ? undefined : Number(flags.maxCost);
  if (cost !== undefined && !(cost >= 0.01)) throw new Error('--max-cost must be at least 0.01.');
  const secrets = parseSecrets(flags.secret);
  const approve = Boolean(flags.yes);
  if (approve && cost === undefined) throw new Error('--yes needs --max-cost, the most you approve spending.');
  return {
    source, exclude: parseExclusions(flags.exclude),
    secrets: Object.keys(secrets).length ? secrets : undefined,
    max_cost_usd: cost, approve, from_page: flags.from,
    max_runtime_minutes: flags.maxMinutes ? Number(flags.maxMinutes) : undefined,
    idempotency_key: approve ? (flags.key || `cli-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`) : undefined,
  };
}

export function formatEvidence(ev) {
  const lines = [];
  lines.push(ev.verified ? 'App running again. The check passed.' : ev.status === 'failed' ? `Not recovered: ${ev.failure?.message || 'the check did not pass'}. Anything started has been stopped.` : 'Started. Not recovered until the check passes.');
  if (ev.verified && ev.endpoint) lines.push(`Address: ${ev.endpoint}`);
  for (const s of ev.services || []) lines.push(`  ${s.name}: ${s.status || 'unknown'}${s.verified ? ' (check passed)' : ''}${s.deployment_id ? `  ${s.deployment_id}` : ''}${s.receipt_id ? `  receipt ${s.receipt_id}` : ''}`);
  if (ev.cost?.accrued_usd != null) lines.push(`Cost so far: $${Number(ev.cost.accrued_usd).toFixed(2)}`);
  if (ev.recover_id) lines.push(`Logs: badgr logs ${ev.recover_id}    Stop: badgr down ${ev.recover_id}`);
  if (ev.verified && ev.scope_note) lines.push(`Note: ${ev.scope_note}`);
  return lines.join('\n');
}

export async function recoverCommand(config, args, chalk) {
  let flags, body;
  try {
    flags = parseRecoverArgs(args);
    body = buildRecoverRequest(flags);
  } catch (err) {
    console.error(chalk.red(`\n  ${err.message}`));
    console.error(chalk.dim(USAGE));
    process.exitCode = 1;
    return;
  }
  config = await ensureLoggedInReady(config, chalk);
  const call = (path, opts) => withReauthRetry(config, chalk, (cfg) => callApi(path, { apiKey: cfg.apiKey, baseUrl: cfg.baseUrl, timeoutMs: 230_000, ...opts }));
  try {
    if (!body.approve) {
      const { result } = await call('/recover/quote', { method: 'POST', body });
      const q = result;
      console.log(chalk.bold('\n  Plan (nothing has started, nothing is charged):'));
      for (const s of q.plan.services) console.log(`  ${s.name}: ${s.image}${s.port ? `, port ${s.port}` : ', runs once and finishes'}`);
      for (const n of q.plan.notes || []) console.log(chalk.dim(`  ${n}`));
      console.log(chalk.dim('\n  To start it: add --yes --max-cost <usd>\n'));
      return;
    }
    let { result: ev } = await call('/recover', { method: 'POST', body });
    for (let i = 0; i < 60 && ev.status === 'recovering' && ev.recover_id; i++) {
      await new Promise((r) => setTimeout(r, 5000));
      ({ result: ev } = await call(`/recover/${encodeURIComponent(ev.recover_id)}`));
    }
    console.log(`\n${formatEvidence(ev)}\n`);
    if (ev.status !== 'recovered') process.exitCode = 1;
  } catch (err) {
    console.error(chalk.red(`\n  ${err.message || err}\n`));
    process.exitCode = 1;
  }
}
