/**
 * `badgr launch "<task>"` — the bare-task Launch lane (spec §27-36).
 *
 * Covers, end to end with a mocked backend (`callApi`) and a real temp-dir
 * git repo (mocked git via a `.git` marker file — no real `git`/network
 * calls, matching this suite's existing mock conventions, e.g.
 * `backend/test_byo_preflight.py`'s in-memory fakes and this package's own
 * `run-lifecycle.test.js`/`serve-lifecycle.test.js`):
 *   - Repo resolution order: explicit --repo > current git repo > remembered
 *   - Acceptance-command inference from package.json / pytest / Makefile / CI
 *   - No inferable command and no --check → hard fail, never launches unverified
 *   - Launch reuses the existing `/v1/jobs` agent execution engine (no new
 *     execution/scheduler stack) — POST body matches job.js's own shape
 *   - `✓ Verified` only on a real verification_status:"verified" result
 *   - `NOT VERIFIED` on failure and on a still-running timeout
 *   - A verified local-repo launch remembers the repo for next time
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const _fakeConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-launch-configdir-'));
const _fakeConfigFile = path.join(_fakeConfigDir, 'config.json');

vi.mock('../src/config.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, CONFIG_DIR: _fakeConfigDir, CONFIG_FILE: _fakeConfigFile, requireApiKey: vi.fn(() => 'test-api-key') };
});

vi.mock('../src/api.js', () => ({
  callApi: vi.fn(),
}));

// Polling resolves immediately.
vi.stubGlobal('setTimeout', (fn) => { fn(); return 0; });

const { launchCommand } = await import('../src/commands/launch.js');
const { callApi } = await import('../src/api.js');

const chalk = { red: s => s, dim: s => s, green: s => s, bold: s => s, yellow: s => s, cyan: s => s };
const config = { apiKey: 'test-key', baseUrl: 'https://example.test/v1' };

let repoDir;
let prevCwd;

function initFakeGitRepo(dir) {
  fs.mkdirSync(path.join(dir, '.git')); // enough for findGitRoot's existsSync check
}

beforeEach(() => {
  process.exitCode = undefined;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.clearAllMocks();
  if (fs.existsSync(_fakeConfigFile)) fs.rmSync(_fakeConfigFile);
  // Resolve symlinks (e.g. macOS's /var -> /private/var) so repoDir matches
  // the canonical cwd that findGitRoot()/process.cwd() resolve to.
  repoDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-launch-repo-')));
  prevCwd = process.cwd();
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  process.chdir(prevCwd);
  fs.rmSync(repoDir, { recursive: true, force: true });
});

afterAll(() => {
  fs.rmSync(_fakeConfigDir, { recursive: true, force: true });
});

describe('badgr launch "<task>" — repo resolution', () => {
  it('fails with a clear error when no repo can be resolved (no git repo, nothing remembered, no --repo)', async () => {
    // A plain temp dir with no .git and no remembered launch repo.
    process.chdir(repoDir);
    await launchCommand(config, ['Fix the checkout bug'], chalk);
    expect(process.exitCode).toBe(1);
    const logged = console.error.mock.calls.map(c => c.join(' ')).join('\n');
    expect(logged).toContain('Could not resolve a repo');
  });

  it('resolves the current local git repo when run from inside one', async () => {
    initFakeGitRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ scripts: { test: 'jest' } }));
    process.chdir(repoDir);

    callApi
      .mockResolvedValueOnce({ job_id: 'job_1', status: 'queued' })
      .mockResolvedValueOnce({ job_id: 'job_1', status: 'completed', output: { verification_status: 'verified' } });

    await launchCommand(config, ['Fix the checkout bug'], chalk);

    expect(callApi).toHaveBeenCalledWith('/v1/jobs', expect.objectContaining({
      body: expect.objectContaining({
        input: expect.objectContaining({ repository: repoDir }),
      }),
    }));
  });

  it('an explicit --repo always wins over the current git repo', async () => {
    initFakeGitRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ scripts: { test: 'jest' } }));
    process.chdir(repoDir);

    callApi
      .mockResolvedValueOnce({ job_id: 'job_2', status: 'queued' })
      .mockResolvedValueOnce({ job_id: 'job_2', status: 'completed', output: { verification_status: 'verified' } });

    await launchCommand(config, ['Fix it', '--repo', 'https://github.com/org/other-repo', '--check', 'npm test'], chalk);

    expect(callApi).toHaveBeenCalledWith('/v1/jobs', expect.objectContaining({
      body: expect.objectContaining({
        input: expect.objectContaining({ repository: 'https://github.com/org/other-repo' }),
      }),
    }));
  });

  it('falls back to a previously remembered repo when not run from inside a git repo', async () => {
    // Seed the remembered-repo memory the same way a prior verified launch would.
    fs.writeFileSync(_fakeConfigFile, JSON.stringify({ launch: { lastRepo: '/remembered/repo' } }));
    process.chdir(repoDir); // no .git here

    callApi
      .mockResolvedValueOnce({ job_id: 'job_3', status: 'queued' })
      .mockResolvedValueOnce({ job_id: 'job_3', status: 'completed', output: { verification_status: 'verified' } });

    await launchCommand(config, ['Fix it', '--check', 'npm test'], chalk);

    expect(callApi).toHaveBeenCalledWith('/v1/jobs', expect.objectContaining({
      body: expect.objectContaining({
        input: expect.objectContaining({ repository: '/remembered/repo' }),
      }),
    }));
  });
});

describe('badgr launch "<task>" — acceptance-command inference', () => {
  beforeEach(() => {
    initFakeGitRepo(repoDir);
    process.chdir(repoDir);
  });

  it('infers `npm test` from a real package.json scripts.test', async () => {
    fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ scripts: { test: 'jest --ci' } }));
    callApi
      .mockResolvedValueOnce({ job_id: 'job_4', status: 'queued' })
      .mockResolvedValueOnce({ job_id: 'job_4', status: 'completed', output: { verification_status: 'verified' } });

    await launchCommand(config, ['Fix it'], chalk);

    expect(callApi).toHaveBeenCalledWith('/v1/jobs', expect.objectContaining({
      body: expect.objectContaining({ input: expect.objectContaining({ check: 'npm test' }) }),
    }));
  });

  it('never infers a command from npm\'s placeholder "no test specified" script', async () => {
    fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({
      scripts: { test: 'echo "Error: no test specified" && exit 1' },
    }));

    await launchCommand(config, ['Fix it'], chalk);

    expect(process.exitCode).toBe(1);
    expect(callApi).not.toHaveBeenCalled();
    const logged = console.error.mock.calls.map(c => c.join(' ')).join('\n');
    expect(logged).toContain('Could not infer an acceptance/test command');
  });

  it('infers `pytest` from pytest.ini', async () => {
    fs.writeFileSync(path.join(repoDir, 'pytest.ini'), '[pytest]\n');
    callApi
      .mockResolvedValueOnce({ job_id: 'job_5', status: 'queued' })
      .mockResolvedValueOnce({ job_id: 'job_5', status: 'completed', output: { verification_status: 'verified' } });

    await launchCommand(config, ['Fix it'], chalk);

    expect(callApi).toHaveBeenCalledWith('/v1/jobs', expect.objectContaining({
      body: expect.objectContaining({ input: expect.objectContaining({ check: 'pytest' }) }),
    }));
  });

  it('infers `make test` from a Makefile test: target', async () => {
    fs.writeFileSync(path.join(repoDir, 'Makefile'), 'test:\n\tgo test ./...\n');
    callApi
      .mockResolvedValueOnce({ job_id: 'job_6', status: 'queued' })
      .mockResolvedValueOnce({ job_id: 'job_6', status: 'completed', output: { verification_status: 'verified' } });

    await launchCommand(config, ['Fix it'], chalk);

    expect(callApi).toHaveBeenCalledWith('/v1/jobs', expect.objectContaining({
      body: expect.objectContaining({ input: expect.objectContaining({ check: 'make test' }) }),
    }));
  });

  it('an explicit --check always overrides inference', async () => {
    fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ scripts: { test: 'jest' } }));
    callApi
      .mockResolvedValueOnce({ job_id: 'job_7', status: 'queued' })
      .mockResolvedValueOnce({ job_id: 'job_7', status: 'completed', output: { verification_status: 'verified' } });

    await launchCommand(config, ['Fix it', '--check', 'npm run e2e'], chalk);

    expect(callApi).toHaveBeenCalledWith('/v1/jobs', expect.objectContaining({
      body: expect.objectContaining({ input: expect.objectContaining({ check: 'npm run e2e' }) }),
    }));
  });

  it('fails closed (never launches unverified) when no evidence and no --check are available', async () => {
    // Empty repo — no package.json/pytest/Makefile/CI.
    await launchCommand(config, ['Fix it'], chalk);

    expect(process.exitCode).toBe(1);
    expect(callApi).not.toHaveBeenCalled();
  });
});

describe('badgr launch "<task>" — verification result reporting', () => {
  beforeEach(() => {
    initFakeGitRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, 'pytest.ini'), '[pytest]\n');
    process.chdir(repoDir);
  });

  it('prints ✓ Verified and remembers the repo on a real verified success', async () => {
    callApi
      .mockResolvedValueOnce({ job_id: 'job_8', status: 'queued' })
      .mockResolvedValueOnce({
        job_id: 'job_8', status: 'completed',
        output: { verification_status: 'verified', commit_created: 'abc123', pr_created: 'https://github.com/org/repo/pull/1' },
      });

    await launchCommand(config, ['Fix it'], chalk);

    expect(process.exitCode).toBeUndefined();
    const logged = console.log.mock.calls.map(c => c.join(' ')).join('\n');
    expect(logged).toContain('Verified');
    expect(logged).toContain('https://github.com/org/repo/pull/1');

    const remembered = JSON.parse(fs.readFileSync(_fakeConfigFile, 'utf8'));
    expect(remembered.launch.lastRepo).toBe(repoDir);
  });

  it('prints NOT VERIFIED and exits 1 when the job fails verification (never trusts the agent\'s own "done")', async () => {
    callApi
      .mockResolvedValueOnce({ job_id: 'job_9', status: 'queued' })
      .mockResolvedValueOnce({
        job_id: 'job_9', status: 'failed',
        error: { code: 'VERIFICATION_FAILED', message: 'VERIFICATION_FAILED: check exited non-zero' },
      });

    await launchCommand(config, ['Fix it'], chalk);

    expect(process.exitCode).toBe(1);
    const logged = console.log.mock.calls.map(c => c.join(' ')).join('\n');
    expect(logged).toContain('NOT VERIFIED');
  });

  it('prints NOT VERIFIED (not Verified, not Failed) on a still-running timeout', async () => {
    // Never terminal — drive the poll loop past its wall-clock deadline on
    // the very first check instead of spinning for real wall-clock time.
    const realNow = Date.now();
    let calls = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => (calls++ === 0 ? realNow : realNow + 10 * 60_000));
    callApi
      .mockResolvedValueOnce({ job_id: 'job_10', status: 'queued' })
      .mockResolvedValue({ job_id: 'job_10', status: 'running', stage: 'agent_running' });

    await launchCommand(config, ['Fix it', '--max-runtime', '0'], chalk);

    const logged = console.log.mock.calls.map(c => c.join(' ')).join('\n');
    expect(logged).toContain('NOT VERIFIED');
    expect(logged).not.toContain('✓ Verified');
  });

  it('a --dry-run never calls the API and never remembers a repo', async () => {
    await launchCommand(config, ['Fix it', '--dry-run'], chalk);

    expect(callApi).not.toHaveBeenCalled();
    expect(fs.existsSync(_fakeConfigFile)).toBe(false);
  });
});
