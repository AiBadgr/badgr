import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const _fakeConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-artifacts-configdir-'));

vi.mock('../src/config.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, CONFIG_DIR: _fakeConfigDir };
});

const { parseArtifactsArgs, listFilesRecursive, artifactsCommand } = await import('../src/commands/artifacts.js');

afterAll(() => {
  fs.rmSync(_fakeConfigDir, { recursive: true, force: true });
});

describe('parseArtifactsArgs', () => {
  it('parses the deployment id and --output', () => {
    expect(parseArtifactsArgs(['dep-123'])).toEqual({ deploymentId: 'dep-123', flags: {} });
    expect(parseArtifactsArgs(['dep-123', '--output', './out'])).toEqual({
      deploymentId: 'dep-123',
      flags: { output: './out' },
    });
  });

  it('returns an undefined deploymentId when no positional arg is given', () => {
    expect(parseArtifactsArgs(['--output', './out']).deploymentId).toBeUndefined();
  });

  it('parses the deployment id without any flags', () => {
    expect(parseArtifactsArgs(['dep-xyz'])).toEqual({ deploymentId: 'dep-xyz', flags: {} });
  });
});

describe('listFilesRecursive', () => {
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-artifacts-test-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('lists nested files with relative paths', () => {
    fs.mkdirSync(path.join(dir, 'playwright-report'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'playwright-report', 'index.html'), '<html></html>');
    fs.writeFileSync(path.join(dir, 'summary.json'), '{}');

    const files = listFilesRecursive(dir);
    expect(files).toEqual(['playwright-report/index.html', 'summary.json']);
  });

  it('returns an empty array for an empty directory', () => {
    expect(listFilesRecursive(dir)).toEqual([]);
  });

  it('lists deeply nested files and sorts the result', () => {
    fs.mkdirSync(path.join(dir, 'a', 'b', 'c'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'a', 'b', 'c', 'deep.txt'), 'x');
    fs.writeFileSync(path.join(dir, 'zzz.txt'), 'x');
    fs.writeFileSync(path.join(dir, 'aaa.txt'), 'x');

    expect(listFilesRecursive(dir)).toEqual(['a/b/c/deep.txt', 'aaa.txt', 'zzz.txt']);
  });
});

let tarExtractBehavior = () => {};

vi.mock('tar', () => {
  const x = vi.fn(async opts => tarExtractBehavior(opts));
  return { default: { x }, x };
});

function extractTestResults({ cwd }) {
  fs.mkdirSync(path.join(cwd, 'test-results'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'test-results', 'trace.zip'), 'fake-zip');
}

function extractNothing() {
  // empty artifact — no files written
}

describe('artifactsCommand', () => {
  const chalk = { red: s => s, dim: s => s, green: s => s };
  const config = { apiKey: 'test-key', baseUrl: 'https://example.test/v1' };
  let destDir;

  beforeEach(() => {
    process.exitCode = undefined;
    tarExtractBehavior = extractTestResults;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    destDir = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-artifacts-dest-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
    delete global.fetch;
    fs.rmSync(destDir, { recursive: true, force: true });
  });

  it('requires a deployment id', async () => {
    await artifactsCommand(config, [], chalk);
    expect(process.exitCode).toBe(1);
    const logged = console.error.mock.calls.map(c => c.join(' ')).join('\n');
    expect(logged).toContain('Usage');
  });

  it('reports a clear error on 404 (no artifact uploaded)', async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 404, statusText: 'Not Found', text: async () => '' });
    await artifactsCommand(config, ['dep-missing'], chalk);
    expect(process.exitCode).toBe(1);
    const logged = console.error.mock.calls.map(c => c.join(' ')).join('\n');
    expect(logged).toContain('No artifact found for dep-missing');
  });

  it('reports a generic error on a 500', async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 500, statusText: 'Internal Server Error', text: async () => 'boom' });
    await artifactsCommand(config, ['dep-broken'], chalk);
    expect(process.exitCode).toBe(1);
    const logged = console.error.mock.calls.map(c => c.join(' ')).join('\n');
    expect(logged).toContain('500');
    expect(logged).toContain('boom');
  });

  it('reports a clear error when the network request itself fails', async () => {
    global.fetch = vi.fn().mockRejectedValue(new Error('getaddrinfo ENOTFOUND'));
    await artifactsCommand(config, ['dep-offline'], chalk);
    expect(process.exitCode).toBe(1);
    const logged = console.error.mock.calls.map(c => c.join(' ')).join('\n');
    expect(logged).toContain('Could not reach Badgr');
  });

  it('downloads and extracts the artifact tarball, listing files', async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) });
    await artifactsCommand(config, ['dep-abc', '--output', destDir], chalk);

    expect(process.exitCode).toBeUndefined();
    expect(fs.existsSync(path.join(destDir, 'test-results', 'trace.zip'))).toBe(true);
    const logged = console.log.mock.calls.map(c => c.join(' ')).join('\n');
    expect(logged).toContain('test-results/trace.zip');
    expect(logged).toContain(destDir);
  });

  it('reports an empty artifact without erroring', async () => {
    tarExtractBehavior = extractNothing;
    global.fetch = vi.fn().mockResolvedValue({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) });
    await artifactsCommand(config, ['dep-empty', '--output', destDir], chalk);

    expect(process.exitCode).toBeUndefined();
    const logged = console.log.mock.calls.map(c => c.join(' ')).join('\n');
    expect(logged).toContain('artifact was empty');
  });

  it('defaults to <CONFIG_DIR>/artifacts/<id> when --output is not given', async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) });
    await artifactsCommand(config, ['dep-default-dir'], chalk);

    expect(process.exitCode).toBeUndefined();
    const logged = console.log.mock.calls.map(c => c.join(' ')).join('\n');
    expect(logged).toContain(path.join(_fakeConfigDir, 'artifacts', 'dep-default-dir'));
  });
});
