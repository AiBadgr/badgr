/**
 * `badgr bench` is the short form of `badgr benchmark`. These run the REAL CLI (no mocks): `--help` prints the usage and exits
 * before anything is detected, loaded or downloaded, so they are free and quick.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const run = (file, ...args) => spawnSync(process.execPath, [fileURLToPath(new URL(file, import.meta.url)), ...args], { encoding: 'utf8', timeout: 60000 });

describe('badgr bench', () => {
  it('prints the same usage as badgr benchmark and exits 0', () => {
    const long = run('../src/badgr.js', 'benchmark', '--help');
    const short = run('../src/badgr.js', 'bench', '--help');
    expect(long.status).toBe(0);
    expect(long.stdout).toMatch(/^Usage: badgr benchmark /);
    expect(short.status).toBe(0);
    expect(short.stdout).toBe(long.stdout);
  });
  it('badgr-local bench is the same as badgr-local benchmark', () => {
    const long = run('../../badgr-local/bin/badgr-local.js', 'benchmark', '--help');
    const short = run('../../badgr-local/bin/badgr-local.js', 'bench', '--help');
    expect(short.status).toBe(0);
    expect(short.stdout).toBe(long.stdout);
    expect(short.stdout).toMatch(/Usage: badgr benchmark/);
  });
  it('a name that is not the alias is still unknown', () => {
    const r = run('../src/badgr.js', 'benchx', '--help');
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).toMatch(/Unknown command/);
  });
  it('badgr --help lists the short form', () => {
    expect(run('../src/badgr.js', '--help').stdout).toMatch(/badgr bench\)/);
  });
});
