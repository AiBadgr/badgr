/**
 * Cloud target: a thin layer over the EXISTING serve, down, restart and logs commands. Every billable call is a mock.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { TEMPLATES } from '../src/apps/templates.js';
import { resolveCloudPlan } from '../src/apps/plan.js';
import { buildServeArgs, deployCloud, downCloud, logsCloud, pickGpuTier, startCloud, stopCloud, validateCostLimit } from '../src/apps/cloud.js';
import { TEMPLATE_MAP } from '../src/catalog.js';
import { claimApp, findApp, loadApps, ownerOf } from '../src/apps/state.js';
import { cloudFakes } from './helpers/apps-cloud-fakes.js';

const config = { apiKey: 'sk-owner-key-123456', baseUrl: 'https://api.test/v1' };
const chalk = new Proxy({}, { get: () => (s) => s });
let dir; let stateFile; let clock;

const deps = (fakes, extra = {}) => ({ ...fakes, chalk, stateFile, confirm: vi.fn().mockResolvedValue(true), isInteractive: true, now: () => clock, out: vi.fn(), ...extra });
const plan = (id, opts = {}) => resolveCloudPlan(TEMPLATES[id], { mounts: [], approveCredentials: [], ...opts });
const vllmPlan = () => plan('vllm', { model: 'Qwen/Qwen2.5-7B-Instruct' });

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'badgr-apps-cloud-')); stateFile = join(dir, 'apps.json'); clock = 5_000_000; process.exitCode = undefined; });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); process.exitCode = undefined; });

describe('cloud deploy delegates to the existing serve command', () => {
  it('shows the rate, confirms, then calls serve once with a spending limit and records the result', async () => {
    const f = cloudFakes(); const d = deps(f);
    const res = await deployCloud(config, TEMPLATES.vllm, vllmPlan(), { maxCost: 5 }, d);
    expect(d.confirm).toHaveBeenCalledOnce();
    expect(d.out.mock.calls.flat().join('\n')).toMatch(/\$0\.60\/hour/);
    expect(f.serve).toHaveBeenCalledOnce();
    const args = f.serve.mock.calls[0][1];
    expect(args[0]).toBe('Qwen/Qwen2.5-7B-Instruct');
    expect(args[args.indexOf('--max-cost') + 1]).toBe('5');
    expect(args).toEqual(expect.arrayContaining(['--idle-timeout', '--startup-timeout', '--name', 'vllm']));
    expect(res).toMatchObject({ id: 'dep-launch1', url: 'https://dep-launch1.example.com/v1' });
    expect(findApp('dep-launch1', stateFile)).toMatchObject({ state: 'running', owner: ownerOf(config.apiKey), deploymentId: 'dep-launch1' });
  });

  it('never forwards --yes to serve, where it would mean "allow a duplicate" and switch off the server guard', async () => {
    const f = cloudFakes();
    await deployCloud(config, TEMPLATES.vllm, vllmPlan(), { maxCost: 5, yes: true }, deps(f, { isInteractive: false }));
    expect(f.serve.mock.calls[0][1]).not.toContain('--yes');
    expect(f.serve.mock.calls[0][1]).not.toContain('-y');
  });

  it('ComfyUI and Ollama are refused for cloud before anything is started or charged (no authentication on the endpoint)', () => {
    for (const id of ['comfyui', 'ollama']) {
      expect(() => plan(id, { model: 'qwen3:8b' })).toThrow(/not available on Badgr cloud/);
      expect(() => plan(id, { model: 'qwen3:8b' })).toThrow(/Nothing was started and nothing was charged/);
      expect(TEMPLATES[id].targets.cloud.supported).toBe(false);
    }
  });

  it('vLLM is a plain model serve', () => {
    const v = buildServeArgs(TEMPLATES.vllm, vllmPlan(), { maxCost: 5, gpu: 'RTX_4090' });
    expect(v).not.toContain('--runtime');
    expect(v).not.toContain('--image');
  });

  it('names a GPU only when the user raised --min-vram, otherwise serve picks it', () => {
    expect(buildServeArgs(TEMPLATES.vllm, vllmPlan(), { maxCost: 5, gpu: 'L40S' })).not.toContain('--gpu');
    const raised = plan('vllm', { model: 'Qwen/Qwen2.5-7B-Instruct', minVram: '40' });
    const args = buildServeArgs(TEMPLATES.vllm, raised, { maxCost: 5, gpu: 'L40S' });
    expect(args[args.indexOf('--gpu') + 1]).toBe('L40S');
  });

  it('passes the host HF token as an --env flag only', () => {
    const p = resolveCloudPlan(TEMPLATES.vllm, { mounts: [], approveCredentials: [], model: 'Qwen/Qwen2.5-7B-Instruct', env: { HF_TOKEN: 'hf_abcdefghijklmnopqrstuv' } });
    const args = buildServeArgs(TEMPLATES.vllm, p, { maxCost: 5, gpu: 'RTX_4090' });
    expect(args[args.indexOf('--env') + 1]).toBe('HF_TOKEN=hf_abcdefghijklmnopqrstuv');
  });

  it('does not store or print the endpoint key itself: the existing serve output owns that', async () => {
    const f = cloudFakes(); const d = deps(f);
    const res = await deployCloud(config, TEMPLATES.vllm, vllmPlan(), { maxCost: 5 }, d);
    expect(JSON.stringify(res)).not.toMatch(/bge_/);
    expect(JSON.stringify(loadApps(stateFile))).not.toMatch(/bge_|endpoint_api_key|endpointKey/);
  });
});

describe('fail closed before any spend', () => {
  const noSpend = (f) => { expect(f.serve).not.toHaveBeenCalled(); expect(loadApps(stateFile)).toEqual([]); };

  it('requires login', async () => {
    const f = cloudFakes();
    await expect(deployCloud({}, TEMPLATES.vllm, vllmPlan(), { maxCost: 5 }, deps(f))).rejects.toMatchObject({ code: 'LOGIN_REQUIRED' });
    noSpend(f);
  });
  it('rejects bad spending limits', () => {
    for (const bad of ['abc', NaN, true, 0.5, 1000, Infinity]) expect(() => validateCostLimit(bad)).toThrow();
    expect(validateCostLimit('5')).toBe(5);
  });
  it('uses the existing computed default limit when none is given, and says so', async () => {
    const f = cloudFakes(); const d = deps(f);
    await deployCloud(config, TEMPLATES.vllm, vllmPlan(), {}, d);
    const args = f.serve.mock.calls[0][1];
    expect(Number(args[args.indexOf('--max-cost') + 1])).toBeGreaterThanOrEqual(1);
    expect(d.out.mock.calls.flat().join()).toMatch(/\(default\)/);
  });
  it('refuses when the price cannot be verified', async () => {
    for (const f of [cloudFakes({ previewFails: true }), cloudFakes({ rate: 0 })]) {
      await expect(deployCloud(config, TEMPLATES.vllm, vllmPlan(), { maxCost: 5 }, deps(f))).rejects.toMatchObject({ code: 'PRICING_UNVERIFIED' });
      noSpend(f);
    }
  });
  it('refuses when the limit cannot cover a minimum run at the quoted rate', async () => {
    const f = cloudFakes({ rate: 20 });
    await expect(deployCloud(config, TEMPLATES.vllm, vllmPlan(), { maxCost: 1 }, deps(f))).rejects.toMatchObject({ code: 'LIMIT_TOO_LOW' });
    noSpend(f);
  });
  it('requires confirmation: declined, non-interactive without --yes, and --yes skips the prompt', async () => {
    let f = cloudFakes();
    await expect(deployCloud(config, TEMPLATES.vllm, vllmPlan(), { maxCost: 5 }, deps(f, { confirm: vi.fn().mockResolvedValue(false) }))).rejects.toMatchObject({ code: 'CANCELLED' });
    noSpend(f);
    f = cloudFakes();
    await expect(deployCloud(config, TEMPLATES.vllm, vllmPlan(), { maxCost: 5 }, deps(f, { isInteractive: false }))).rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED' });
    noSpend(f);
    f = cloudFakes();
    await deployCloud(config, TEMPLATES.vllm, vllmPlan(), { maxCost: 5, yes: true }, deps(f, { isInteractive: false }));
    expect(f.serve).toHaveBeenCalledOnce();
  });
  it('refuses a model too large for one hosted GPU', () => {
    expect(() => pickGpuTier(TEMPLATES.vllm, { model: 'meta-llama/Llama-3.1-405B-Instruct' })).toThrow(/more than one hosted GPU/);
  });
  it('picks a GPU class from the model estimate', () => {
    expect(pickGpuTier(TEMPLATES.vllm, { model: 'org/m-7B' }).gpu).toBe('RTX_4090');
    expect(pickGpuTier(TEMPLATES.vllm, { model: 'org/m-14B' }).gpu).toBe('L40S');
  });
});

describe('failures, duplicates and the HTTPS rule', () => {
  it('serve failed and created nothing: no record is left, and the message says to check status', async () => {
    const f = cloudFakes({ failServe: true });
    await expect(deployCloud(config, TEMPLATES.vllm, vllmPlan(), { maxCost: 5 }, deps(f))).rejects.toMatchObject({ code: 'SERVE_FAILED', message: expect.stringMatching(/badgr status.*badgr down/s) });
    expect(loadApps(stateFile)).toEqual([]);
    expect(process.exitCode).toBe(1);
  });
  it('serve failed after creating something: the record is kept as unverified so it can be stopped', async () => {
    const f = cloudFakes({ failServe: true, createOnFail: true });
    await expect(deployCloud(config, TEMPLATES.vllm, vllmPlan(), { maxCost: 5 }, deps(f))).rejects.toMatchObject({ code: 'SERVE_FAILED' });
    expect(findApp('dep-launch1', stateFile)).toMatchObject({ state: 'unverified', deploymentId: 'dep-launch1' });
  });
  it('an address that is not HTTPS is never exposed: the deployment is stopped through the existing down command', async () => {
    const f = cloudFakes({ url: 'http://203.0.113.9:8188' });
    await expect(deployCloud(config, TEMPLATES.vllm, vllmPlan(), { maxCost: 5, yes: true }, deps(f, { isInteractive: false }))).rejects.toMatchObject({ code: 'NOT_HTTPS' });
    expect(f.down).toHaveBeenCalledWith(config, ['dep-launch1'], expect.anything());
    expect(loadApps(stateFile)).toEqual([]);
  });
  it('and if that stop cannot be confirmed, the record stays and names the down command', async () => {
    const f = cloudFakes({ url: 'http://203.0.113.9:8188', failDown: true });
    await expect(deployCloud(config, TEMPLATES.vllm, vllmPlan(), { maxCost: 5, yes: true }, deps(f, { isInteractive: false }))).rejects.toMatchObject({ message: expect.stringMatching(/badgr down dep-launch1/) });
    expect(findApp('dep-launch1', stateFile).state).toBe('teardown_unconfirmed');
  });
  it('a second identical request is refused while the first is active, before serve is called again', async () => {
    const f = cloudFakes();
    await deployCloud(config, TEMPLATES.vllm, vllmPlan(), { maxCost: 5 }, deps(f));
    await expect(deployCloud(config, TEMPLATES.vllm, vllmPlan(), { maxCost: 5 }, deps(f))).rejects.toMatchObject({ code: 'DUPLICATE' });
    expect(f.serve).toHaveBeenCalledOnce();
  });
  it('a caller exit code that was already set is not lost on success', async () => {
    process.exitCode = 3;
    await deployCloud(config, TEMPLATES.vllm, vllmPlan(), { maxCost: 5 }, deps(cloudFakes()));
    expect(process.exitCode).toBe(3);
  });
});

describe('manage: stop, start, down and logs are the existing commands', () => {
  const seed = (extra = {}) => claimApp({ id: 'dep-aaa111', app: 'vllm', target: 'cloud', state: 'running', model: 'Qwen/Qwen2.5-7B-Instruct', owner: ownerOf(config.apiKey), deploymentId: 'dep-aaa111', url: 'https://old/v1', billing: 'Badgr cloud, metered', ...extra }, stateFile);

  it('stop runs `badgr down` for the deployment and keeps the record', async () => {
    seed(); const f = cloudFakes();
    await stopCloud(config, findApp('dep-aaa111', stateFile), deps(f));
    expect(f.down).toHaveBeenCalledWith(config, ['dep-aaa111'], expect.anything());
    expect(findApp('dep-aaa111', stateFile).state).toBe('stopped');
  });
  it('down runs `badgr down` and removes the record', async () => {
    seed(); const f = cloudFakes();
    await downCloud(config, findApp('dep-aaa111', stateFile), deps(f));
    expect(f.down).toHaveBeenCalled();
    expect(loadApps(stateFile)).toEqual([]);
  });
  it('when the existing down command reports failure, the record is kept so the user can retry', async () => {
    seed(); const f = cloudFakes({ failDown: true });
    await expect(downCloud(config, findApp('dep-aaa111', stateFile), deps(f))).rejects.toMatchObject({ code: 'DOWN_FAILED' });
    await expect(stopCloud(config, findApp('dep-aaa111', stateFile), deps(f))).rejects.toMatchObject({ code: 'STOP_FAILED' });
    expect(findApp('dep-aaa111', stateFile).state).toBe('running');
  });
  it('start runs `badgr restart` and follows the new deployment id; it will not start a copy of something running', async () => {
    seed({ state: 'stopped' });
    let f = cloudFakes();
    const out = await startCloud(config, findApp('dep-aaa111', stateFile), deps(f));
    expect(f.restart).toHaveBeenCalledWith(config, ['dep-aaa111'], expect.anything());
    expect(out).toMatchObject({ id: 'dep-restarted1', url: 'https://dep-restarted1.example.com/v1' });
    expect(findApp('dep-restarted1', stateFile)).toMatchObject({ state: 'running', deploymentId: 'dep-restarted1' });
    expect(findApp('dep-aaa111', stateFile)).toBeNull();

    f = cloudFakes(); f.api.getDeployment = vi.fn().mockResolvedValue({ status: 'running' });
    await expect(startCloud(config, findApp('dep-restarted1', stateFile), deps(f))).rejects.toMatchObject({ code: 'ALREADY_RUNNING' });
    expect(f.restart).not.toHaveBeenCalled();
  });
  it('another account cannot manage the app, and no existing command is run', async () => {
    seed(); const f = cloudFakes(); const other = { apiKey: 'sk-someone-else-9999' };
    for (const fn of [stopCloud, downCloud, logsCloud, startCloud]) {
      await expect(fn(other, findApp('dep-aaa111', stateFile), deps(f))).rejects.toMatchObject({ code: 'NOT_OWNER' });
    }
    expect(f.down).not.toHaveBeenCalled();
    expect(f.restart).not.toHaveBeenCalled();
    expect(f.logs).not.toHaveBeenCalled();
  });
  it('logs run `badgr logs`, with --follow when asked', async () => {
    seed(); const f = cloudFakes();
    await logsCloud(config, findApp('dep-aaa111', stateFile), deps(f), { follow: true });
    expect(f.logs).toHaveBeenCalledWith(config, ['dep-aaa111', '--follow'], expect.anything());
  });
});
