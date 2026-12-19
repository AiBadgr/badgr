#!/usr/bin/env node
/**
 * Real-Docker evidence for the local target. NOT part of `npm test`: it pulls and starts the pinned images.
 *
 *   node scripts/verify-apps-local.mjs                 # every enabled app this machine can run
 *   node scripts/verify-apps-local.mjs ollama comfyui  # chosen apps
 *   BADGR_VERIFY_MODEL=Qwen/Qwen2.5-0.5B-Instruct node scripts/verify-apps-local.mjs vllm
 *
 * For each app it runs the real CLI: launch (readiness included), status health, stop, start, down (data kept).
 * It uses a temporary HOME so your own Badgr state is untouched, and always removes what it started.
 * Prints PASS / FAIL / SKIPPED per app with the reason. Paste the output into the PR record.
 */
import { spawnSync } from 'child_process';
import { mkdtempSync, rmSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { listTemplates } from '../src/apps/templates.js';

const cli = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'badgr.js');
const home = mkdtempSync(join(tmpdir(), 'badgr-verify-'));
const run = (...args) => spawnSync('node', [cli, ...args], { env: { ...process.env, HOME: home, BADGR_API_KEY: '' }, encoding: 'utf8', timeout: 45 * 60_000 });
const wanted = process.argv.slice(2);
const extra = {
  vllm: ['--model', process.env.BADGR_VERIFY_MODEL ?? 'Qwen/Qwen2.5-0.5B-Instruct'],
  'open-webui': ['--model-endpoint', 'https://api.example.com/v1'],
};

const results = [];
for (const t of listTemplates()) {
  if (wanted.length && !wanted.includes(t.id)) continue;
  if (!t.enabled) { results.push([t.id, 'SKIPPED', `disabled: ${t.disabledReason}`]); continue; }
  const steps = [];
  const step = (name, r, ok) => { steps.push(`${ok ? 'ok' : 'FAILED'} ${name}`); return ok; };
  let id = null;
  try {
    const up = run('launch', t.id, '--target', 'local', ...(extra[t.id] ?? []));
    const m = /App id:\s+(app-[0-9a-f]{8})/.exec(up.stdout);
    id = m?.[1] ?? null;
    if (!step('launch and readiness', up, Boolean(id))) { results.push([t.id, up.stderr.includes('needs an NVIDIA GPU') || up.stderr.includes('Docker is not available') ? 'SKIPPED' : 'FAIL', (up.stderr || up.stdout).trim().split('\n').filter(Boolean).slice(-3).join(' | ')]); continue; }
    const st = run('apps', 'status', id);
    if (!step('status health', st, /Health:\s+answering/.test(st.stdout))) throw new Error(st.stdout);
    if (!step('stop', null, run('apps', 'stop', id).status === 0)) throw new Error('stop');
    if (!step('start', null, run('apps', 'start', id).status === 0)) throw new Error('start');
    const st2 = run('apps', 'status', id);
    if (!step('health after restart', st2, /Health:\s+answering/.test(st2.stdout))) throw new Error(st2.stdout);
    if (!step('down keeps data', null, /Saved data was kept/.test(run('apps', 'down', id).stdout))) throw new Error('down');
    id = null;
    results.push([t.id, 'PASS', steps.join(', ')]);
  } catch (err) {
    results.push([t.id, 'FAIL', `${steps.join(', ')} :: ${String(err.message).trim().slice(0, 200)}`]);
  } finally {
    if (id) run('apps', 'down', id);
    const apps = (() => { try { return JSON.parse(readFileSync(join(home, '.badgr', 'apps.json'), 'utf8')).apps; } catch { return []; } })();
    for (const a of apps) run('apps', 'down', a.id, '--delete-data', '--confirm-delete-data', a.id);
  }
}
rmSync(home, { recursive: true, force: true });
for (const [id, verdict, why] of results) console.log(`${verdict.padEnd(8)} ${id.padEnd(11)} ${why}`);
process.exitCode = results.some((r) => r[1] === 'FAIL') ? 1 : 0;
