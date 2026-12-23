import { describe, it, expect, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildServeBody, buildLaunchScript, notebookStopLines, parseStartArgs, summaryLines, notebookUrl, startNotebook, openNotebook,
  NOTEBOOK_IMAGE, NOTEBOOK_PORT,
} from '../src/commands/notebook.js';
import { SAMPLE_SCRIPT, SAMPLE_FILE } from '../src/notebookSample.js';

function deps(over = {}) {
  const out = [];
  const errs = [];
  const saved = [];
  const d = {
    log: (s = '') => out.push(s),
    err: (s = '') => errs.push(s),
    sleep: vi.fn().mockResolvedValue(undefined),
    now: (() => { let t = 0; return () => (t += 1000); })(),
    balanceUsd: vi.fn().mockResolvedValue(20),
    confirm: vi.fn().mockResolvedValue(true),
    isInteractive: true,
    serve: vi.fn().mockResolvedValue({ deployment_id: 'dep-1', name: 'nb', status: 'starting', gpu_type: 'RTX_4090', endpoint_url: 'https://pod-8888.proxy.example', notebook_token: 'srv-tok-1' }),
    getDeployment: vi.fn(),
    store: {
      addDeployment: vi.fn((x) => saved.push(x)),
      updateDeployment: vi.fn(),
      findDeployment: vi.fn(),
    },
    ...over,
  };
  return { d, out, errs, saved };
}
const text = (lines) => lines.join('\n');

describe('serve body', () => {
  const body = buildServeBody({ gpu: 'RTX_4090', storageGb: 10, maxCostUsd: 6, maxHours: 4 });

  it('puts private storage, caps and the Jupyter port on the existing serve request', () => {
    expect(body).toMatchObject({
      image: NOTEBOOK_IMAGE, port: NOTEBOOK_PORT, health_path: '/login', gpu: 'RTX_4090',
      persistent_storage_gb: 10, persistent_storage_path: '/workspace', max_cost_usd: 6, max_runtime_minutes: 240,
    });
  });

  it('sends no secret: the server derives the token, so the request and stored spec carry only a marker', () => {
    expect(body.env).toEqual({ BADGR_NOTEBOOK_AUTH: 'derive' });
    expect(JSON.stringify(body)).not.toMatch(/JUPYTER_TOKEN=|"JUPYTER_TOKEN"/);
    expect(buildLaunchScript('/workspace')).toContain('"$JUPYTER_TOKEN"');
  });

  it('redacts the token from Jupyter\'s own log output and keeps failures visible', () => {
    const script = buildLaunchScript('/workspace');
    expect(script).toContain('sed -u "s/$JUPYTER_TOKEN/[REDACTED]/g"');
    expect(script.startsWith('set -o pipefail')).toBe(true);
  });

  it('refuses to start Jupyter with an empty token, so a replay can never expose an open notebook', () => {
    expect(buildLaunchScript('/workspace')).toContain('[ -n "$JUPYTER_TOKEN" ] ||');
    const r = spawnSync('bash', ['-c', buildLaunchScript('/tmp/never-used')], { env: { PATH: process.env.PATH }, encoding: 'utf8' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('notebook token missing');
  });

  it('puts the sample in storage without overwriting a customer file', () => {
    const script = buildLaunchScript('/workspace');
    expect(script).toContain(`[ -f ${SAMPLE_FILE} ] ||`);
    expect(script).toContain('--ServerApp.root_dir=/workspace');
  });
});

describe('arguments', () => {
  it('defaults to 10 GB, 4 hours and a computed spend limit', () => {
    const o = parseStartArgs([]);
    expect(o).toMatchObject({ gpu: 'AUTO', storageGb: 10, maxHours: 4, yes: false });
    expect(o.maxCostUsd).toBeGreaterThan(0);
  });
  it.each([['--storage', '0'], ['--storage', '9'], ['--storage', '10.5'], ['--storage', '500'], ['--max-cost', '-1'], ['--max-hours', 'x']])('rejects %s %s', (f, v) => {
    expect(() => parseStartArgs([f, v])).toThrow();
  });
  it('rejects unknown options instead of ignoring them', () => {
    expect(() => parseStartArgs(['--bogus'])).toThrow(/Unknown option/);
  });
});

describe('hourly price limit', () => {
  it.each([
    [['--gpu', 'RTX_4090'], 1.5],
    [[], 2.5],
    [['--gpu', 'L4'], 2.5],
    [['--gpu', 'RTX_4090', '--max-price', '4'], 4],
  ])('%j sends the server a limit of $%s per hour and says so first', (args, limit) => {
    const opts = parseStartArgs(args);
    expect(buildServeBody(opts).max_price_per_hour).toBe(limit);
    expect(text(summaryLines(opts, 20))).toContain(`never more than $${limit.toFixed(2)} per hour`);
  });
  it.each([['0'], ['-1'], ['x']])('rejects --max-price %s', (v) => {
    expect(() => parseStartArgs(['--max-price', v])).toThrow();
  });
});

describe('what the customer sees before starting', () => {
  it('shows GPU, billing, spend limit, storage cost that continues, and balance', () => {
    const t = text(summaryLines(parseStartArgs(['--gpu', 'rtx-4090', '--max-cost', '5']), 20));
    expect(t).toContain('RTX_4090');
    expect(t).toContain('never more than $1.50 per hour');
    expect(t).toContain('another GPU may be used');
    expect(t).toContain('$5.00 maximum');
    expect(t).toContain('estimated $0.70 per month');
    expect(t).toContain('keeps costing until it is removed');
    expect(t).toContain('$20.00');
  });
  it('says the start will be refused when the balance does not cover the limit', () => {
    expect(text(summaryLines(parseStartArgs(['--max-cost', '5']), 2))).toContain('will be refused');
  });
  it('admits an unreadable balance instead of inventing one', () => {
    expect(text(summaryLines(parseStartArgs([]), null))).toContain('could not be read');
  });
});

describe('start', () => {
  it('starts nothing without confirmation in a non-interactive shell', async () => {
    const { d, errs } = deps({ isInteractive: false });
    const r = await startNotebook([], d);
    expect(r).toMatchObject({ ok: false, reason: 'needs_confirmation' });
    expect(d.serve).not.toHaveBeenCalled();
    expect(text(errs)).toContain('nothing was charged');
  });

  it('starts nothing when the customer says no', async () => {
    const { d } = deps({ confirm: vi.fn().mockResolvedValue(false) });
    expect(await startNotebook([], d)).toMatchObject({ reason: 'declined' });
    expect(d.serve).not.toHaveBeenCalled();
  });

  it('with --yes starts once, saves the link locally and prints a link carrying the token', async () => {
    const { d, out, saved } = deps();
    const r = await startNotebook(['--yes', '--storage', '10'], d);
    expect(r.ok).toBe(true);
    expect(d.serve).toHaveBeenCalledTimes(1);
    const sent = d.serve.mock.calls[0][0];
    expect(JSON.stringify(sent)).not.toContain('srv-tok-1');
    const token = 'srv-tok-1';
    expect(saved[0]).toMatchObject({ id: 'dep-1', notebookToken: token, type: 'notebook' });
    expect(text(out)).toContain(`https://pod-8888.proxy.example/lab?token=${token}`);
    expect(text(out)).toContain('badgr down dep-1');
  });

  it('never prints the token before the notebook is reachable', async () => {
    const { d, out, errs } = deps({
      serve: vi.fn().mockResolvedValue({ deployment_id: 'dep-2', status: 'starting', notebook_token: 'srv-tok-2' }),
      getDeployment: vi.fn().mockResolvedValue({ deployment_id: 'dep-2', status: 'starting' }),
    });
    const r = await startNotebook(['--yes'], d);
    expect(r).toMatchObject({ ok: false, reason: 'not_ready', deploymentId: 'dep-2' });
    expect(text(out)).not.toContain('token=');
    expect(text(errs)).toContain('badgr notebook open dep-2');
  });

  it('tells the customer to stop a notebook the server started without a token', async () => {
    const { d, errs, saved } = deps({ serve: vi.fn().mockResolvedValue({ deployment_id: 'dep-3', status: 'starting' }) });
    expect(await startNotebook(['--yes'], d)).toMatchObject({ ok: false, reason: 'no_token', deploymentId: 'dep-3' });
    expect(text(errs)).toContain('badgr down dep-3');
    expect(saved).toHaveLength(0);
  });

  it('reports a failed start, points at badgr status, and records no notebook', async () => {
    const { d, errs, saved } = deps({ serve: vi.fn().mockRejectedValue(new Error('402 balance too low')) });
    const r = await startNotebook(['--yes'], d);
    expect(r).toMatchObject({ ok: false, reason: 'serve_failed' });
    expect(text(errs)).toContain('402 balance too low');
    expect(text(errs)).toContain('badgr status');
    expect(saved).toHaveLength(0);
  });
});

describe('stopping', () => {
  it('says billing stopped only when teardown is confirmed, and always that storage remains', () => {
    const ok = text(notebookStopLines({ type: 'notebook', storageGb: 10 }, true));
    expect(ok).toContain('billing has stopped');
    expect(ok).toContain('10 GB of private storage');
    expect(ok).toContain('keep costing until removed');
    const bad = text(notebookStopLines({ type: 'notebook', storageGb: 10 }, false));
    expect(bad).not.toContain('billing has stopped');
    expect(bad).toContain('NOT confirmed');
    expect(bad).toContain('remain');
  });
  it('prints nothing for a deployment that is not a notebook', () => {
    expect(notebookStopLines({ type: 'serve' }, true)).toEqual([]);
    expect(notebookStopLines(null, true)).toEqual([]);
  });
});

describe('background training', () => {
  it('starts the sample detached, logging to the volume, without blocking Jupyter', () => {
    const script = buildLaunchScript('/workspace');
    expect(script).toContain('{ nohup python badgr_checkpoint_demo.py --steps 100000 >> train.log 2>&1 & }');
    expect(script.indexOf('nohup')).toBeLessThan(script.indexOf('jupyter lab'));
  });
});

describe('reconnect', () => {
  const known = { id: 'dep-1', endpointUrl: null, notebookToken: 'abc' };

  it('re-reads the deployment, so a notebook that became ready after start gave up is reachable', async () => {
    const { d, out } = deps({ getDeployment: vi.fn().mockResolvedValue({ status: 'running', endpoint_url: 'https://late/' }) });
    d.store.findDeployment.mockReturnValue(known);
    expect((await openNotebook('dep-1', d)).ok).toBe(true);
    expect(text(out)).toBe(notebookUrl('https://late/', 'abc'));
    expect(d.store.updateDeployment).toHaveBeenCalledWith('dep-1', expect.objectContaining({ endpointUrl: 'https://late/' }));
  });

  it('shows the Badgr address, never the provider one, when the server gives one', async () => {
    const { d, out } = deps({ getDeployment: vi.fn().mockResolvedValue({ status: 'running', endpoint_url: 'https://pod-8888.proxy.example/', service_url: 'https://dep-1.nb.example' }) });
    d.store.findDeployment.mockReturnValue(known);
    expect((await openNotebook('dep-1', d)).ok).toBe(true);
    expect(text(out)).toBe(notebookUrl('https://dep-1.nb.example', 'abc'));
    expect(text(out)).not.toContain('proxy.example');
  });

  it('says so when it is still not ready', async () => {
    const { d, out, errs } = deps({ getDeployment: vi.fn().mockResolvedValue({ status: 'starting' }) });
    d.store.findDeployment.mockReturnValue(known);
    expect(await openNotebook('dep-1', d)).toMatchObject({ ok: false, reason: 'not_ready' });
    expect(out).toHaveLength(0);
    expect(text(errs)).toContain('badgr status dep-1');
  });

  it('does not print a link for a stopped or failed notebook and says the files are kept', async () => {
    for (const status of ['stopped', 'failed', 'terminated']) {
      const { d, out, errs } = deps({ getDeployment: vi.fn().mockResolvedValue({ status, endpoint_url: 'https://old/' }) });
      d.store.findDeployment.mockReturnValue({ ...known, endpointUrl: 'https://old/' });
      expect(await openNotebook('dep-1', d)).toMatchObject({ ok: false, reason: 'ended' });
      expect(out).toHaveLength(0);
      expect(text(errs)).toContain('files in /workspace are kept');
    }
  });

  it('on an API error shows the last known link with a warning, or fails when there is none', async () => {
    const boom = vi.fn().mockRejectedValue(new Error('network down'));
    const withUrl = deps({ getDeployment: boom });
    withUrl.d.store.findDeployment.mockReturnValue({ ...known, endpointUrl: 'https://x/' });
    expect((await openNotebook('dep-1', withUrl.d)).ok).toBe(true);
    expect(text(withUrl.errs)).toContain('last known link');
    const without = deps({ getDeployment: boom });
    without.d.store.findDeployment.mockReturnValue(known);
    expect(await openNotebook('dep-1', without.d)).toMatchObject({ ok: false, reason: 'lookup_failed' });
    expect(without.out).toHaveLength(0);
  });

  it('refuses an unknown id and a deployment that is not a notebook', async () => {
    const { d } = deps();
    d.store.findDeployment.mockReturnValue({ id: 'dep-9', endpointUrl: 'https://x' });
    expect(await openNotebook('dep-9', d)).toMatchObject({ ok: false, reason: 'unknown' });
    expect(await openNotebook(undefined, d)).toMatchObject({ ok: false });
  });
});

// The checkpoint sample runs for real when PyTorch is installed here; otherwise this is reported as skipped.
const hasTorch = spawnSync('python3', ['-c', 'import torch']).status === 0;
describe.skipIf(!hasTorch)('checkpoint sample (real PyTorch, CPU)', () => {
  const run = (dir, script, extra) => spawnSync('python3', [script, '--dir', join(dir, 'ckpt'), '--every', '5', ...extra], { encoding: 'utf8' });
  it('starts fresh, checkpoints, then a later run resumes from the saved step and skips a corrupt newest file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nb-'));
    const script = join(dir, SAMPLE_FILE);
    writeFileSync(script, SAMPLE_SCRIPT);
    const first = run(dir, script, ['--steps', '10']);
    expect(first.stdout).toContain('no checkpoint found');
    expect(readdirSync(join(dir, 'ckpt')).sort()).toEqual(['ckpt_00000005.pt', 'ckpt_00000010.pt']);
    writeFileSync(join(dir, 'ckpt', 'ckpt_00000099.pt'), 'not a checkpoint');
    const second = run(dir, script, ['--steps', '15']);
    expect(second.stdout).toContain('skipping unreadable checkpoint');
    expect(second.stdout).toContain('resumed from checkpoint at step 10');
    expect(second.stdout).toContain('step 15');
  }, 120_000); // each run imports PyTorch
});
