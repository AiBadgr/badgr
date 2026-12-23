import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { RUN_BLOCK, buildLaunchScript, buildServeBody, parseStartArgs } from '../src/commands/notebook.js';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function runDetached(command) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-run-'));
  // The parent shell exits straight away, as it would if the customer closed the page.
  const r = spawnSync('bash', ['-c', `cd "${dir}" && ${RUN_BLOCK}`], {
    env: { ...process.env, BADGR_RUN_CMD: command }, encoding: 'utf8',
  });
  expect(r.status).toBe(0);
  const log = path.join(dir, 'run.log');
  for (let i = 0; i < 100; i++) {
    if (fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes('command finished')) break;
    await sleep(100);
  }
  return fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
}

describe('background run', () => {
  it('keeps running after the starting shell has exited, keeps its output and records the exit code', async () => {
    const log = await runDetached('sleep 1; echo trained; echo "half" >&2; exit 3');
    expect(log).toContain('trained');
    expect(log).toContain('half');
    expect(log).toContain('exit code 3');
  });

  it('records success as exit code 0', async () => {
    expect(await runDetached('echo ok')).toContain('exit code 0');
  });

  it('keeps the command out of the launch text: it travels in an environment variable', () => {
    const body = buildServeBody({ gpu: 'AUTO', storageGb: 20, maxPriceUsd: 2.5, maxCostUsd: 2, maxHours: 1, run: 'python train.py --lr 3e-4' });
    expect(body.env.BADGR_RUN_CMD).toBe('python train.py --lr 3e-4');
    expect(body.command.join(' ')).not.toContain('train.py');
    expect(body.command.join(' ')).toContain('BADGR_RUN_CMD');
  });

  it('starts the command instead of the sample, before Jupyter, and not otherwise', () => {
    const withRun = buildLaunchScript('/workspace', { hasRun: true });
    expect(withRun).toContain('BADGR_RUN_CMD');
    expect(withRun.indexOf('BADGR_RUN_CMD')).toBeLessThan(withRun.indexOf('jupyter lab'));
    expect(withRun).not.toContain('--steps');
    expect(buildLaunchScript('/workspace')).not.toContain('BADGR_RUN_CMD');
    expect(buildServeBody({ gpu: 'AUTO', storageGb: 20, maxPriceUsd: 2.5, maxCostUsd: 2, maxHours: 1 }).env.BADGR_RUN_CMD).toBeUndefined();
  });

  it('needs nothing but the command: no project fetch step that would fail without a project', () => {
    const script = buildLaunchScript('/workspace', { hasRun: true });
    expect(script).not.toMatch(/base64 -d \| python -/);
    expect(script).not.toMatch(/BADGR_PROJECT/);
    expect(JSON.stringify(buildServeBody({ gpu: 'RTX_4090', storageGb: 20, maxPriceUsd: 1.5, maxCostUsd: 3, maxHours: 1, run: 'echo hi' }))).not.toMatch(/BADGR_PROJECT/);
  });

  it('parses --run and refuses an empty one', () => {
    expect(parseStartArgs(['--run', ' python train.py ']).run).toBe('python train.py');
    expect(() => parseStartArgs(['--run'])).toThrow(/needs a command/);
    expect(() => parseStartArgs(['--run', '  '])).toThrow(/needs a command/);
  });
});
