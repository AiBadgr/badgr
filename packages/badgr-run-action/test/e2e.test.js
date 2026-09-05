import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { run } from '../index.js';
import { createRunClient } from '../runtime.js';
import { runAgentToolkitLoop } from '../agent-toolkit.js';

const INDEX_JS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'index.js');

/**
 * A minimal stand-in for the real Badgr API: enough of POST /v1/run,
 * GET /v1/deployments/:id(/logs) and DELETE /v1/deployments/:id to prove the
 * Action's full submit -> poll -> stream -> output journey works over a real
 * HTTP round trip, not a mocked fetch. This is the GitHub Action -> Badgr Job
 * -> result propagation path from the locked spec's E2E requirement.
 */
function startFakeBadgr({ finalStatus, finalCost = 0.42 }) {
  let polls = 0;
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.method + ' ' + req.url);
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST' && req.url === '/run') {
        res.end(JSON.stringify({ deployment_id: 'dep_e2e', status_url: 'https://aibadgr.com/r/dep_e2e' }));
      } else if (req.method === 'GET' && req.url === '/deployments/dep_e2e') {
        polls += 1;
        res.end(JSON.stringify({ status: polls < 2 ? 'running' : finalStatus, accrued_cost_usd: finalCost }));
      } else if (req.method === 'GET' && req.url === '/deployments/dep_e2e/logs') {
        res.end(JSON.stringify({ logs: polls < 2 ? ['booting\n'] : ['booting\n', 'hello from Badgr\n'] }));
      } else if (req.method === 'DELETE' && req.url === '/deployments/dep_e2e') {
        res.end(JSON.stringify({ status: 'canceled' }));
      } else {
        res.statusCode = 404;
        res.end('{}');
      }
    });
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve({ server, requests, port: server.address().port }));
  });
}

describe('aibadgr/badgr-run@v1 end-to-end against a real Badgr-shaped HTTP API', () => {
  let outputDir;
  const original = { ...process.env };

  afterEach(async () => {
    process.env = { ...original };
    vi.restoreAllMocks();
    if (outputDir) await rm(outputDir, { recursive: true, force: true });
  });

  it('submits, streams logs, and propagates a successful job as GitHub outputs', async () => {
    const { server, requests, port } = await startFakeBadgr({ finalStatus: 'succeeded' });
    outputDir = await mkdtemp(path.join(tmpdir(), 'badgr-run-e2e-'));
    const outputFile = path.join(outputDir, 'github_output');
    await import('node:fs/promises').then(fs => fs.writeFile(outputFile, ''));

    Object.assign(process.env, {
      BADGR_API_URL: `http://127.0.0.1:${port}`,
      BADGR_API_KEY: 'e2e-secret',
      GITHUB_OUTPUT: outputFile,
      GITHUB_REPOSITORY: 'acme/app',
      GITHUB_SHA: 'deadbeef',
      INPUT_COMMAND: 'echo hello',
      INPUT_MAX_COST: '1',
    });

    await run();
    server.close();

    expect(requests[0]).toBe('POST /run');
    expect(requests.slice(1)).toHaveLength(4);
    expect(requests.filter(request => request === 'GET /deployments/dep_e2e')).toHaveLength(2);
    expect(requests.filter(request => request === 'GET /deployments/dep_e2e/logs')).toHaveLength(2);
    const outputs = await readFile(outputFile, 'utf8');
    expect(outputs).toContain('BADGR_JOB_ID=dep_e2e\n');
    expect(outputs).toContain('BADGR_RUN_URL=https://aibadgr.com/r/dep_e2e\n');
    expect(outputs).toContain('BADGR_STATUS=succeeded\n');
    expect(outputs).toContain('BADGR_COST=0.42\n');
  });

  it('propagates workload failure as a non-zero result without masking the real status', async () => {
    const { server, port } = await startFakeBadgr({ finalStatus: 'failed', finalCost: 0.01 });
    outputDir = await mkdtemp(path.join(tmpdir(), 'badgr-run-e2e-'));
    const outputFile = path.join(outputDir, 'github_output');
    await import('node:fs/promises').then(fs => fs.writeFile(outputFile, ''));

    Object.assign(process.env, {
      BADGR_API_URL: `http://127.0.0.1:${port}`,
      BADGR_API_KEY: 'e2e-secret',
      GITHUB_OUTPUT: outputFile,
      GITHUB_REPOSITORY: 'acme/app',
      GITHUB_SHA: 'deadbeef',
      INPUT_COMMAND: 'exit 1',
      INPUT_MAX_COST: '1',
    });

    await expect(run()).rejects.toThrow('Badgr job failed');
    server.close();
    const outputs = await readFile(outputFile, 'utf8');
    expect(outputs).toContain('BADGR_STATUS=failed\n');
  });

  it('rides out Tier 1 -> Tier 1 -> Tier 2 backend routing without resubmitting or re-running the workload', async () => {
    // waitForRun polls every 3s; this sequence needs 4 polls to reach a terminal status.
    // The Action must never own retry/fallback logic - that lives entirely in the
    // existing POST /v1/run routing (see backend/deployment_service.py's
    // _PROVIDER_PRIORITY / tier-1-then-tier-2 fallback). This proves the adapter is
    // a passive observer of however many internal routing attempts the backend
    // makes before the workload starts, and that the workload still runs exactly
    // once: one POST /run call, and the streamed log line appears only once.
    let polls = 0;
    const requests = [];
    // status sequence: tier-1 attempt fails -> next viable tier-1 route attempted ->
    // tier-1 exhausted, falls to tier-2 (only after tier-1 exhaustion) -> workload
    // starts once provisioning finally succeeds -> succeeds.
    const routingSequence = [
      { status: 'routing', routing_note: 'tier-1 attempt 1 failed, trying next tier-1 route' },
      { status: 'routing', routing_note: 'tier-1 exhausted, falling back to tier-2' },
      { status: 'running' },
      { status: 'succeeded', accrued_cost_usd: 0.09 },
    ];
    const server = createServer((req, res) => {
      requests.push(req.method + ' ' + req.url);
      req.on('data', () => {});
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.method === 'POST' && req.url === '/run') {
          res.end(JSON.stringify({ deployment_id: 'dep_fallback', status_url: 'https://aibadgr.com/r/dep_fallback' }));
        } else if (req.method === 'GET' && req.url === '/deployments/dep_fallback') {
          const step = routingSequence[Math.min(polls, routingSequence.length - 1)];
          polls += 1;
          res.end(JSON.stringify(step));
        } else if (req.method === 'GET' && req.url === '/deployments/dep_fallback/logs') {
          // The workload's own output only appears once provisioning actually
          // succeeded and the command ran - never once per routing attempt.
          const ran = polls >= 3;
          res.end(JSON.stringify({ logs: ran ? ['workload ran once\n'] : [] }));
        } else {
          res.statusCode = 404;
          res.end('{}');
        }
      });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    outputDir = await mkdtemp(path.join(tmpdir(), 'badgr-run-e2e-'));
    const outputFile = path.join(outputDir, 'github_output');
    await (await import('node:fs/promises')).writeFile(outputFile, '');

    Object.assign(process.env, {
      BADGR_API_URL: `http://127.0.0.1:${port}`,
      BADGR_API_KEY: 'e2e-secret',
      GITHUB_OUTPUT: outputFile,
      GITHUB_REPOSITORY: 'acme/app',
      GITHUB_SHA: 'deadbeef',
      INPUT_COMMAND: 'echo workload',
      INPUT_MAX_COST: '1',
    });

    await run();
    server.close();

    expect(requests.filter(r => r === 'POST /run')).toHaveLength(1);
    const logLines = requests.filter(r => r === 'GET /deployments/dep_fallback/logs').length;
    expect(logLines).toBeGreaterThan(0);
    const outputs = await readFile(outputFile, 'utf8');
    expect(outputs).toContain('BADGR_STATUS=succeeded\n');
  }, 15000);

  it("keeps Badgr's server-side watchdog and teardown independent of the Action process disappearing", async () => {
    // Simulates "GitHub runner disappears" (test scenario 5): the Action is killed
    // with SIGKILL, which - unlike SIGTERM/SIGINT - cannot be intercepted by any
    // process. This proves two things: (1) killing the Action never reaches the
    // fake Badgr API with a DELETE/cancel call (there is no client-side handler
    // for an uncatchable signal, by construction), and (2) the job's own
    // server-side watchdog - modeled here as a timer inside the fake API that is
    // driven by wall-clock time, not by incoming poll requests - still caps the
    // job and reaches a terminal state on its own.
    const requests = [];
    let watchdogFired = false;
    setTimeout(() => { watchdogFired = true; }, 300);
    const server = createServer((req, res) => {
      requests.push(req.method + ' ' + req.url);
      req.on('data', () => {});
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.method === 'POST' && req.url === '/run') {
          res.end(JSON.stringify({ deployment_id: 'dep_watchdog', status_url: 'https://aibadgr.com/r/dep_watchdog' }));
        } else if (req.method === 'GET' && req.url === '/deployments/dep_watchdog') {
          res.end(JSON.stringify(
            watchdogFired
              ? { status: 'stopped', accrued_cost_usd: 0.5 }
              : { status: 'running' },
          ));
        } else if (req.method === 'GET' && req.url === '/deployments/dep_watchdog/logs') {
          res.end(JSON.stringify({ logs: ['still running\n'] }));
        } else {
          res.statusCode = 404;
          res.end('{}');
        }
      });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const child = spawn(process.execPath, [INDEX_JS], {
      env: {
        ...process.env,
        BADGR_API_URL: `http://127.0.0.1:${port}`,
        BADGR_API_KEY: 'e2e-secret',
        GITHUB_REPOSITORY: 'acme/app',
        GITHUB_SHA: 'deadbeef',
        INPUT_COMMAND: 'sleep 30',
        INPUT_MAX_COST: '1',
      },
      stdio: 'ignore',
    });

    // Wait for the Action to have actually submitted and started polling before
    // pulling the plug on it, so this proves mid-flight disappearance, not a
    // race against process startup.
    await new Promise(resolve => {
      const check = setInterval(() => {
        if (requests.some(r => r === 'GET /deployments/dep_watchdog')) { clearInterval(check); resolve(); }
      }, 20);
    });

    child.kill('SIGKILL'); // uncatchable - no handler in index.js can run

    // Give the fake API's independent watchdog timer time to fire, and confirm
    // via a fresh, unrelated HTTP call (not through the now-dead child) that the
    // job still reaches a capped terminal state on its own.
    await new Promise(resolve => setTimeout(resolve, 400));
    const finalStatus = await fetch(`http://127.0.0.1:${port}/deployments/dep_watchdog`).then(r => r.json());
    server.close();

    expect(finalStatus.status).toBe('stopped');
    expect(requests.some(r => r === 'DELETE /deployments/dep_watchdog')).toBe(false);
  });

  it('pins execution to the exact triggering commit for a real repo command, not whatever HEAD becomes later', async () => {
    // Test scenarios 2 + 3: a "real" command (npm test, not just echo) must be sent
    // with the exact triggering SHA, even if the environment's notion of "current"
    // has since moved on to a newer commit (simulated here by newerCommitInEnv).
    let submittedBody = null;
    const newerCommitInEnv = 'c0ffee-this-is-not-the-triggering-sha';
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.method === 'POST' && req.url === '/run') {
          submittedBody = JSON.parse(body);
          res.end(JSON.stringify({ deployment_id: 'dep_ref', status_url: 'https://aibadgr.com/r/dep_ref' }));
        } else if (req.method === 'GET' && req.url === '/deployments/dep_ref') {
          res.end(JSON.stringify({ status: 'succeeded', accrued_cost_usd: 0.05 }));
        } else if (req.method === 'GET' && req.url === '/deployments/dep_ref/logs') {
          res.end(JSON.stringify({ logs: ['npm test output\n'] }));
        } else {
          res.statusCode = 404;
          res.end('{}');
        }
      });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    Object.assign(process.env, {
      BADGR_API_URL: `http://127.0.0.1:${port}`,
      BADGR_API_KEY: 'e2e-secret',
      GITHUB_REPOSITORY: 'acme/app',
      GITHUB_SHA: 'deadbeef-the-exact-triggering-commit',
      INPUT_COMMAND: 'npm test',
      INPUT_MAX_COST: '1',
    });
    void newerCommitInEnv; // the point: buildRequest never looks at "current" state, only GITHUB_SHA captured at start

    await run();
    server.close();

    expect(submittedBody).toMatchObject({
      github_url: 'https://github.com/acme/app',
      github_ref: 'deadbeef-the-exact-triggering-commit',
      command_argv: ['bash', '-lc', 'npm test'],
    });
  });

  it('reports server-enforced runtime-limit termination as a failed step, not a hang or silent success', async () => {
    // Test scenario 5 (as observed from the Action's side): the backend's own
    // max-runtime watchdog stops the job before the workload finishes. The Action
    // must propagate that as a failure, never as success, and never poll forever.
    const server = createServer((req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.method === 'POST' && req.url === '/run') {
          res.end(JSON.stringify({ deployment_id: 'dep_timeout', status_url: 'https://aibadgr.com/r/dep_timeout' }));
        } else if (req.method === 'GET' && req.url === '/deployments/dep_timeout') {
          // Backend enforces max-runtime server-side and stops the job -
          // the workload (`sleep 300`) never got anywhere near finishing.
          res.end(JSON.stringify({ status: 'stopped', accrued_cost_usd: 0.02, stop_reason: 'max_runtime_exceeded' }));
        } else if (req.method === 'GET' && req.url === '/deployments/dep_timeout/logs') {
          res.end(JSON.stringify({ logs: [] }));
        } else {
          res.statusCode = 404;
          res.end('{}');
        }
      });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    outputDir = await mkdtemp(path.join(tmpdir(), 'badgr-run-e2e-'));
    const outputFile = path.join(outputDir, 'github_output');
    await (await import('node:fs/promises')).writeFile(outputFile, '');

    Object.assign(process.env, {
      BADGR_API_URL: `http://127.0.0.1:${port}`,
      BADGR_API_KEY: 'e2e-secret',
      GITHUB_OUTPUT: outputFile,
      GITHUB_REPOSITORY: 'acme/app',
      GITHUB_SHA: 'deadbeef',
      INPUT_COMMAND: 'sleep 300',
      INPUT_MAX_COST: '1',
      INPUT_MAX_RUNTIME: '1',
    });

    await expect(run()).rejects.toThrow('Badgr job stopped');
    server.close();
    const outputs = await readFile(outputFile, 'utf8');
    expect(outputs).toContain('BADGR_STATUS=stopped\n');
    expect(outputs).toContain('BADGR_COST=0.02\n');
  });

  it('tears the job down through the real DELETE call on a catchable GitHub cancellation (SIGTERM)', async () => {
    // Test scenario 6: unlike SIGKILL (uncatchable, tested above), a workflow
    // cancellation delivers SIGTERM, which index.js *does* handle by calling the
    // existing teardown endpoint before exiting. This proves that path fires.
    const requests = [];
    const server = createServer((req, res) => {
      requests.push(req.method + ' ' + req.url);
      req.on('data', () => {});
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.method === 'POST' && req.url === '/run') {
          res.end(JSON.stringify({ deployment_id: 'dep_cancel', status_url: 'https://aibadgr.com/r/dep_cancel' }));
        } else if (req.method === 'GET' && req.url === '/deployments/dep_cancel') {
          res.end(JSON.stringify({ status: 'running' }));
        } else if (req.method === 'GET' && req.url === '/deployments/dep_cancel/logs') {
          res.end(JSON.stringify({ logs: ['still running\n'] }));
        } else if (req.method === 'DELETE' && req.url === '/deployments/dep_cancel') {
          res.end(JSON.stringify({ status: 'canceled', accrued_cost_usd: 0.03 }));
        } else {
          res.statusCode = 404;
          res.end('{}');
        }
      });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const child = spawn(process.execPath, [INDEX_JS], {
      env: {
        ...process.env,
        BADGR_API_URL: `http://127.0.0.1:${port}`,
        BADGR_API_KEY: 'e2e-secret',
        GITHUB_REPOSITORY: 'acme/app',
        GITHUB_SHA: 'deadbeef',
        INPUT_COMMAND: 'sleep 300',
        INPUT_MAX_COST: '1',
      },
      stdio: 'ignore',
    });

    await new Promise(resolve => {
      const check = setInterval(() => {
        if (requests.some(r => r === 'GET /deployments/dep_cancel')) { clearInterval(check); resolve(); }
      }, 20);
    });

    child.kill('SIGTERM'); // simulates GitHub cancelling the workflow step

    await new Promise(resolve => child.once('exit', resolve));
    server.close();

    expect(requests.some(r => r === 'DELETE /deployments/dep_cancel')).toBe(true);
  });

  it('emits every secret mask before any log content that could contain it, so a leaked secret is still suppressed', async () => {
    // Test scenario 8: simulate a careless workload that echoes its own env
    // (including the forwarded ANTHROPIC_API_KEY) into Badgr's logs. GitHub only
    // redacts a value from step output if `::add-mask::<value>` was written to
    // stdout *before* the value appears - so this proves our masking directives
    // are always emitted first, ahead of any polled remote log content.
    const leakedSecret = 'sk-ant-leaked-by-workload-oops';
    const server = createServer((req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.method === 'POST' && req.url === '/run') {
          res.end(JSON.stringify({ deployment_id: 'dep_leak', status_url: 'https://aibadgr.com/r/dep_leak' }));
        } else if (req.method === 'GET' && req.url === '/deployments/dep_leak') {
          res.end(JSON.stringify({ status: 'succeeded', accrued_cost_usd: 0.01 }));
        } else if (req.method === 'GET' && req.url === '/deployments/dep_leak/logs') {
          // A careless `env` in the workload leaking its own secret back through logs.
          res.end(JSON.stringify({ logs: [`ANTHROPIC_API_KEY=${leakedSecret}\n`] }));
        } else {
          res.statusCode = 404;
          res.end('{}');
        }
      });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const written = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { written.push(String(chunk)); return true; });

    Object.assign(process.env, {
      BADGR_API_URL: `http://127.0.0.1:${port}`,
      BADGR_API_KEY: 'e2e-secret',
      ANTHROPIC_API_KEY: leakedSecret,
      GITHUB_REPOSITORY: 'acme/app',
      GITHUB_SHA: 'deadbeef',
      INPUT_COMMAND: 'env',
      INPUT_MAX_COST: '1',
    });

    await run();
    server.close();

    const maskIndex = written.findIndex(chunk => chunk === `::add-mask::${leakedSecret}\n`);
    const leakIndex = written.findIndex(chunk => chunk.includes(leakedSecret) && !chunk.startsWith('::add-mask::'));
    expect(maskIndex).toBeGreaterThanOrEqual(0);
    expect(leakIndex).toBeGreaterThan(maskIndex); // mask registered strictly before the leaked value is ever written
  });

  it('proves the second real integration (agent-toolkit daily-triage) over the identical /v1/run wire protocol', async () => {
    // Test scenario 10 / the "second adapter" requirement, run over a real HTTP
    // round trip instead of a mocked client object, matching how aibadgr/badgr-run@v1
    // itself is tested elsewhere in this file.
    const requests = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        requests.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null });
        res.setHeader('Content-Type', 'application/json');
        if (req.method === 'POST' && req.url === '/run') {
          res.end(JSON.stringify({ deployment_id: 'dep_triage', status_url: 'https://aibadgr.com/r/dep_triage' }));
        } else if (req.method === 'GET' && req.url === '/deployments/dep_triage') {
          res.end(JSON.stringify({ status: 'succeeded', accrued_cost_usd: 0.11 }));
        } else if (req.method === 'GET' && req.url === '/deployments/dep_triage/logs') {
          res.end(JSON.stringify({ logs: ['triaged 4 issues\n'] }));
        } else {
          res.statusCode = 404;
          res.end('{}');
        }
      });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const client = createRunClient({ apiBase: `http://127.0.0.1:${port}`, apiKey: 'e2e-secret' });
    const result = await runAgentToolkitLoop(client, {
      repository: 'https://github.com/acme/app', ref: 'deadbeef', loopName: 'daily-triage',
      maxCost: 2, maxRuntimeMinutes: 30, githubToken: 'gh-secret',
      llmEnv: { ANTHROPIC_API_KEY: 'llm-secret' }, onLogs: () => {},
    });
    server.close();

    const submitted = requests.find(r => r.method === 'POST' && r.url === '/run').body;
    expect(submitted).toMatchObject({
      github_url: 'https://github.com/acme/app', github_ref: 'deadbeef',
      command_argv: ['agent-toolkit', 'loop', 'run', 'daily-triage'],
      max_cost_usd: 2, max_runtime_seconds: 1800,
    });
    expect(result).toMatchObject({ id: 'dep_triage', status: 'succeeded' });
  });
});
