/** Work aimed at a private machine must never turn into cloud work. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { refuseLaunchTarget } from '../src/commands/launch.js';
import { parseRunArgs } from '../src/commands/run.js';
import { appIdForLaunch } from '../src/commands/apps.js';

const cli = fileURLToPath(new URL('../src/badgr.js', import.meta.url));
const chalk = new Proxy({}, { get: () => (s) => s });
afterEach(() => { process.exitCode = 0; vi.restoreAllMocks(); });

describe('badgr launch --target', () => {
  // Every launch form: explicit, agent shorthand, bare task, direct workload, app and model.
  for (const args of [['.', '--target', 'gpu', '--', 'npm', 'test'], ['.', '--target=gpu', '--cmd', 'npm test'], ['cline', '--target', 'gpu', 'Fix it'],
    ['cline', 'Fix it', '--target', 'gpu'], ['Fix the bug', '--target', 'gpu'], ['playwright', '--target', 'gpu'], ['ollama', '--target', 'gpu'], ['ollama', '--target', 'local', '--target', 'gpu'], ['vllm', '--target=my-gpu'], ['qwen3:8b', '--target', 'gpu']]) {
    it(`refuses: ${args.join(' ')}`, () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-target-'));
      // An unreachable API: if anything tried to launch, it could not succeed quietly.
      const r = spawnSync(process.execPath, [cli, 'launch', ...args], { encoding: 'utf8', timeout: 20000, env: { ...process.env, HOME: home, BADGR_API_KEY: 'test', BADGR_BASE_URL: 'http://127.0.0.1:9' } });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('cannot use --target');
    });
  }
  // App launches name where they run; those must keep working.
  for (const args of [['ollama', '--target', 'local'], ['vllm', '--target', 'cloud'], ['vllm', '--target=cloud']]) {
    it(`passes on to the app: ${args.join(' ')}`, () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-target-'));
      // No Docker on PATH and an unreachable API, so nothing can really start.
      const r = spawnSync(process.execPath, [cli, 'launch', ...args], { encoding: 'utf8', timeout: 20000, env: { HOME: home, PATH: home, BADGR_API_KEY: 'test', BADGR_BASE_URL: 'http://127.0.0.1:9' } });
      expect(r.stderr + r.stdout).not.toContain('cannot use --target');
      expect(r.stderr + r.stdout).toMatch(args[0] === 'vllm' ? /needs a model/ : /docker/i);
    });
  }
  it('accepts every app command the website publishes', () => {
    const pages = fs.readFileSync(fileURLToPath(new URL('../../../frontend/lib/apps-pages.json', import.meta.url)), 'utf8');
    const commands = [...pages.matchAll(/badgr launch ([a-z-]+ --target [^"\\]*)/g)].map((m) => m[1].trim().split(/\s+/));
    expect(commands.length).toBeGreaterThan(5);
    for (const args of commands) expect([args.join(' '), refuseLaunchTarget(args, chalk, { isApp: Boolean(appIdForLaunch(args)) })]).toEqual([args.join(' '), false]);
  });
  it('leaves the person\'s own command after -- alone', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(refuseLaunchTarget(['.', '--', 'make', '--target', 'x'], chalk)).toBe(false);
  });
});

describe('badgr run --target', () => {
  it('keeps the name, and never leaves a nameless target unset (unset means cloud)', () => {
    expect(parseRunArgs(['.', '--target', 'gpu']).flags.target).toBe('gpu');
    expect(parseRunArgs(['.', '--target=gpu']).flags.target).toBe('gpu');
    for (const args of [['.', '--target'], ['.', '--target='], ['.', '--target', '--max-cost', '5']]) expect(parseRunArgs(args).flags.target).toBe('(no name given)');
    expect(parseRunArgs(['.', '--target', '--max-cost', '5']).flags.maxCost).toBe(5);
  });
});
