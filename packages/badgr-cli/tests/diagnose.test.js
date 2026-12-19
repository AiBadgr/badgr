import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

vi.mock('../src/api.js', () => ({ callApi: vi.fn() }));
vi.mock('../src/onboarding.js', () => ({ ensureLoggedIn: vi.fn() }));

const { diagnoseCommand } = await import('../src/commands/diagnose.js');
const { callApi } = await import('../src/api.js');
const { ensureLoggedIn } = await import('../src/onboarding.js');

const chalk = { red: s => s, dim: s => s, green: s => s, bold: s => s, yellow: s => s, cyan: s => s };
const config = { apiKey: 'test-key', baseUrl: 'https://example.test/v1' };
const anonConfig = { apiKey: '', baseUrl: 'https://example.test/v1' };

const stdout = () => console.log.mock.calls.map(c => c.join(' ')).join('\n');
const stderr = () => console.error.mock.calls.map(c => c.join(' ')).join('\n');

// Minimal /run-issue/extract response — enough for _printResult to run.
function extractResponse(overrides = {}) {
  return {
    ai_available: true,
    extraction: {
      workload_type: 'vllm_serve',
      confidence: 0.9,
      summary: 'vLLM fails to start on an A100',
      docker_images: ['vllm/vllm-openai:latest'],
      models: ['Qwen/Qwen2.5-7B-Instruct'],
      commands: ['vllm serve Qwen/Qwen2.5-7B-Instruct'],
      errors: ['CUDA out of memory'],
      missing_information: [],
      ...(overrides.extraction ?? {}),
    },
    ...overrides,
  };
}

// Mirrors the real error api.js builds for a 402 (see api.js's `res.status
// === 402` branch) -- isPaymentRequired + a message carrying balance/
// required/top-up, which every paid command (run.js, serve.js, ...) reads
// via `if (err.isPaymentRequired)`.
function paymentRequiredError({ balanceUsd = 0.5, requiredUsd = 3, topupUrl = 'https://aibadgr.com/run-issue?case_id=case_4' } = {}) {
  const err = new Error(
    `\nPayment required.\nYour balance is $${balanceUsd.toFixed(2)}. This job needs a $${requiredUsd.toFixed(2)} reserve.\n\nAdd balance:\n  ${topupUrl}\n`,
  );
  err.httpStatus = 402;
  err.isPaymentRequired = true;
  return err;
}

let tmpDir;
let origStdinTTY;
let origStdoutTTY;

describe('diagnoseCommand', () => {
  beforeEach(() => {
    process.exitCode = undefined;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.clearAllMocks();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'badgr-diagnose-'));
    origStdinTTY = process.stdin.isTTY;
    origStdoutTTY = process.stdout.isTTY;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    process.stdin.isTTY = origStdinTTY;
    process.stdout.isTTY = origStdoutTTY;
  });

  // ── Help / no input ─────────────────────────────────────────────────────────

  it('prints help with --help and calls nothing', async () => {
    await diagnoseCommand(config, ['--help'], chalk);
    expect(stdout()).toContain('badgr diagnose');
    expect(callApi).not.toHaveBeenCalled();
  });

  it('prints help when given no input at all', async () => {
    await diagnoseCommand(config, [], chalk);
    expect(stdout()).toContain('Usage:');
    expect(callApi).not.toHaveBeenCalled();
  });

  // ── Input auto-detection ────────────────────────────────────────────────────

  it('detects a GitHub issue URL', async () => {
    callApi.mockResolvedValueOnce(extractResponse());
    await diagnoseCommand(config, ['https://github.com/org/repo/issues/123'], chalk);

    expect(callApi).toHaveBeenCalledWith('/run-issue/extract', expect.objectContaining({
      body: { github_url: 'https://github.com/org/repo/issues/123' },
      timeoutMs: 120_000,
    }));
  });

  it('detects a bare GitHub repo URL as a repo, not an issue', async () => {
    callApi.mockResolvedValueOnce(extractResponse());
    await diagnoseCommand(config, ['https://github.com/org/repo'], chalk);

    expect(callApi).toHaveBeenCalledWith('/run-issue/extract', expect.objectContaining({
      body: { repo_url: 'https://github.com/org/repo' },
    }));
  });

  it('detects a Docker image reference', async () => {
    callApi.mockResolvedValueOnce(extractResponse());
    await diagnoseCommand(config, ['ajayrajtp/vllm_gemma412b:latest'], chalk);

    expect(callApi).toHaveBeenCalledWith('/run-issue/extract', expect.objectContaining({
      body: { docker_image: 'ajayrajtp/vllm_gemma412b:latest' },
    }));
  });

  it('detects an existing log file and sends its contents', async () => {
    const logPath = path.join(tmpDir, 'vllm.log');
    fs.writeFileSync(logPath, 'CUDA out of memory\n');
    callApi.mockResolvedValueOnce(extractResponse());

    await diagnoseCommand(config, [logPath], chalk);

    expect(callApi).toHaveBeenCalledWith('/run-issue/extract', expect.objectContaining({
      body: { text: 'CUDA out of memory\n' },
    }));
  });

  it('detects a ComfyUI workflow JSON file by its node shape', async () => {
    const wfPath = path.join(tmpDir, 'workflow.json');
    const wf = JSON.stringify({ nodes: [{ type: 'KSampler' }] });
    fs.writeFileSync(wfPath, wf);
    callApi.mockResolvedValueOnce(extractResponse());

    await diagnoseCommand(config, [wfPath], chalk);

    expect(callApi).toHaveBeenCalledWith('/run-issue/extract', expect.objectContaining({
      body: { workflow_json: wf },
    }));
  });

  it('falls back to raw text for a pasted conversation', async () => {
    callApi.mockResolvedValueOnce(extractResponse());
    const pasted = 'my vllm server keeps dying with OOM, any ideas?';

    await diagnoseCommand(config, [pasted], chalk);

    expect(callApi).toHaveBeenCalledWith('/run-issue/extract', expect.objectContaining({
      body: { text: pasted },
    }));
  });

  // Regression: `badgr diagnose vllm serve facebook/opt-125m` (unquoted, so
  // the shell splits it into three separate argv entries) previously kept
  // only the first non-flag token ("vllm") as the diagnosis input and
  // silently dropped "serve facebook/opt-125m" -- diagnosing a bare word
  // "vllm" (which then got misread as a Docker image reference) instead of
  // the full command. Every non-flag argv token must be joined into one
  // input string, so this behaves identically to the quoted form.
  it('joins unquoted multi-word positional args into one input string', async () => {
    callApi.mockResolvedValueOnce(extractResponse());

    await diagnoseCommand(config, ['vllm', 'serve', 'facebook/opt-125m'], chalk);

    expect(callApi).toHaveBeenCalledWith('/run-issue/extract', expect.objectContaining({
      body: { text: 'vllm serve facebook/opt-125m' },
    }));
  });

  it('unquoted and quoted forms of the same command produce the same request body', async () => {
    callApi.mockResolvedValueOnce(extractResponse());
    await diagnoseCommand(config, ['vllm serve facebook/opt-125m'], chalk);
    const quotedBody = callApi.mock.calls[0][1].body;

    callApi.mockClear();
    callApi.mockResolvedValueOnce(extractResponse());
    await diagnoseCommand(config, ['vllm', 'serve', 'facebook/opt-125m'], chalk);
    const unquotedBody = callApi.mock.calls[0][1].body;

    expect(unquotedBody).toEqual(quotedBody);
  });

  // The deterministic classifier already knows the runtime/model for an
  // obvious launch command -- previously the terminal showed only
  // "Detected: Explicit command" and then went silent through
  // "Analysing... Xs" until the AI-backed /run-issue/extract call
  // returned, with no visible sign anything had actually been understood.
  it('previews runtime/model for an obvious vllm serve command before the extract call resolves', async () => {
    callApi.mockResolvedValueOnce(extractResponse());
    await diagnoseCommand(config, ['vllm serve facebook/opt-125m'], chalk);

    const printed = stdout();
    expect(printed).toContain('Detected:');
    expect(printed).toContain('Runtime:');
    expect(printed).toContain('vLLM');
    expect(printed).toContain('Model:');
    expect(printed).toContain('facebook/opt-125m');
    // Still calls the real extract endpoint unchanged -- this is a preview
    // shown alongside the wait, never a substitute for the server-side
    // checks (static incompatibility, missing info, etc.).
    expect(callApi).toHaveBeenCalledWith('/run-issue/extract', expect.objectContaining({
      body: { text: 'vllm serve facebook/opt-125m' },
    }));
  });

  it('shows no runtime/model preview for troubleshooting prose that merely mentions a command', async () => {
    callApi.mockResolvedValueOnce(extractResponse());
    const pasted = 'vllm serve crashes with CUDA OOM when I set --gpu-memory-utilization 0.95';
    await diagnoseCommand(config, [pasted], chalk);

    // "Runtime:" only ever comes from the immediate preview -- the real
    // extraction result's own "Model:"/"Command:" fields are unaffected
    // and legitimately appear elsewhere in the printed output.
    expect(stdout()).not.toContain('Runtime:');
  });

  it('shows no runtime/model preview for a command shape it does not recognize', async () => {
    callApi.mockResolvedValueOnce(extractResponse());
    await diagnoseCommand(config, ['python train.py --epochs 3'], chalk);

    const printed = stdout();
    expect(printed).not.toContain('Runtime:');
  });

  it('still resolves --docker correctly when unquoted extra words follow it', async () => {
    callApi.mockResolvedValueOnce(extractResponse());
    await diagnoseCommand(config, ['--docker', 'vllm/vllm-openai:latest', 'ignored', 'extra', 'words'], chalk);

    expect(callApi).toHaveBeenCalledWith('/run-issue/extract', expect.objectContaining({
      body: { docker_image: 'vllm/vllm-openai:latest' },
    }));
  });

  // ── Explicit overrides ──────────────────────────────────────────────────────

  it('--docker overrides auto-detection', async () => {
    callApi.mockResolvedValueOnce(extractResponse());
    await diagnoseCommand(config, ['--docker', 'vllm/vllm-openai:latest'], chalk);

    expect(callApi).toHaveBeenCalledWith('/run-issue/extract', expect.objectContaining({
      body: { docker_image: 'vllm/vllm-openai:latest' },
    }));
  });

  it('--github includes an opted-in GitHub URL alongside pasted text', async () => {
    callApi.mockResolvedValueOnce(extractResponse());
    const pasted = 'see the linked issue for the trace';

    await diagnoseCommand(config, [pasted, '--github', 'https://github.com/org/repo/issues/9'], chalk);

    expect(callApi).toHaveBeenCalledWith('/run-issue/extract', expect.objectContaining({
      body: { text: pasted, github_url: 'https://github.com/org/repo/issues/9' },
    }));
  });

  it('prints an opt-in notice when the API detects an embedded GitHub URL, without fetching it', async () => {
    callApi
      .mockResolvedValueOnce(extractResponse({
        detected_github_url: 'https://github.com/org/repo/issues/42',
      }))
      .mockResolvedValueOnce({ case_id: 'case_notice', status: 'ready' });
    await diagnoseCommand(config, ['see https://github.com/org/repo/issues/42 for context'], chalk);

    expect(stdout()).toContain('Additional context found');
    expect(stdout()).toContain('https://github.com/org/repo/issues/42');
    expect(stdout()).toContain('--github https://github.com/org/repo/issues/42');
    // extract + the free run-page confirm — the detected URL itself is never auto-fetched
    expect(callApi.mock.calls.map(c => c[0])).toEqual(['/run-issue/extract', '/run-issue/confirm']);
  });

  it('--comfyui exits 1 when the file does not exist', async () => {
    await diagnoseCommand(config, ['--comfyui', path.join(tmpDir, 'nope.json')], chalk);

    expect(process.exitCode).toBe(1);
    expect(stderr()).toContain('File not found');
    expect(callApi).not.toHaveBeenCalled();
  });

  // ── Output ──────────────────────────────────────────────────────────────────

  it('--json prints the raw result and skips the human report', async () => {
    callApi.mockResolvedValueOnce(extractResponse());
    await diagnoseCommand(config, ['--json', 'https://github.com/org/repo/issues/1'], chalk);

    const printed = stdout();
    expect(JSON.parse(printed).detected).toBe('github_issue');
    expect(printed).not.toContain('Recommended action');
  });

  it('reports a static incompatibility as needing no GPU', async () => {
    callApi.mockResolvedValueOnce(extractResponse({
      static_incompatibilities: ['Image is linux/arm64, GPU fleet is linux/amd64'],
    }));
    await diagnoseCommand(config, ['vllm/vllm-openai:latest'], chalk);

    const printed = stdout();
    expect(printed).toContain('Static incompatibility');
    expect(printed).toContain('no GPU test needed');
  });

  it('reports missing information rather than a test plan', async () => {
    callApi.mockResolvedValueOnce(extractResponse({
      extraction: { missing_information: ['No Docker image or model given'] },
    }));
    await diagnoseCommand(config, ['something vague'], chalk);

    const printed = stdout();
    expect(printed).toContain('Missing information');
    expect(printed).toContain('Provide the missing details');
  });

  it('a persistent-service workload (a model to serve) is diagnosed as a service, not a capped test', async () => {
    // extractResponse's default fixture already has a model + a servable
    // workload_type -- the shape `badgr serve <model>` would convert to
    // (see backend/run_issue_routes.py's _canonical_badgr_command).
    callApi
      .mockResolvedValueOnce(extractResponse())
      .mockResolvedValueOnce({ case_id: 'case_serve', status: 'ready', findings: { canonical_command: 'badgr serve Qwen/Qwen2.5-7B-Instruct' } });
    await diagnoseCommand(config, ['vllm serve Qwen/Qwen2.5-7B-Instruct'], chalk);

    const printed = stdout();
    expect(printed).toContain('Persistent service detected');
    expect(printed).toContain('start the service');
    expect(printed).not.toContain('capped test');
    // No fabricated lifetime cap on the displayed Badgr job line.
    expect(printed).toContain('badgr serve Qwen/Qwen2.5-7B-Instruct');
    expect(printed).not.toMatch(/badgr serve Qwen\/Qwen2\.5-7B-Instruct --max-cost/);
  });

  it('a finite workload (training) is still diagnosed as a capped test', async () => {
    callApi
      .mockResolvedValueOnce(extractResponse({ extraction: { workload_type: 'training' } }))
      .mockResolvedValueOnce({ case_id: 'case_train', status: 'ready', findings: { canonical_command: null } });
    await diagnoseCommand(config, ['torchrun train.py'], chalk);

    const printed = stdout();
    expect(printed).toContain('ready for capped test');
    expect(printed).toContain('review and approve a capped test');
    expect(printed).not.toContain('Persistent service detected');
  });

  it('never provisions a GPU on a plain diagnosis', async () => {
    callApi
      .mockResolvedValueOnce(extractResponse())
      .mockResolvedValueOnce({ case_id: 'case_plain', status: 'ready' });
    await diagnoseCommand(config, ['https://github.com/org/repo/issues/1'], chalk);

    // extract + the free run-page confirm only -- no claim/approve/run.
    expect(callApi.mock.calls.map(c => c[0])).toEqual(['/run-issue/extract', '/run-issue/confirm']);
    expect(stdout()).toContain('No GPU was provisioned');
  });

  // ── Locked status ladder: NEEDS INFO / READY / SMOKE CHECKED / VERIFIED ────

  it('prints Verdict: READY with a Badgr job: block and a free Run: link, no --smoke', async () => {
    callApi
      .mockResolvedValueOnce(extractResponse())
      .mockResolvedValueOnce({ case_id: 'case_ready', status: 'ready' });
    await diagnoseCommand(config, ['https://github.com/org/repo/issues/1'], chalk);

    const printed = stdout();
    expect(printed).toContain('Verdict: READY');
    expect(printed).toContain('Badgr job:');
    expect(printed).toContain('vllm serve Qwen/Qwen2.5-7B-Instruct');
    expect(printed).toContain('Run:');
    expect(printed).toContain('https://aibadgr.com/run-issue?case_id=case_ready');
    expect(printed).not.toContain('Checks:');
    expect(printed).not.toContain('Verdict: SMOKE CHECKED');
    expect(printed).not.toContain('Verdict: NEEDS INFO');
  });

  // Regression: start-local.sh points the CLI's baseUrl at the local backend
  // (http://localhost:8000/v1) so `badgr diagnose` exercises it instead of
  // production -- the Run:/evidence links it prints must follow suit and
  // point at the local frontend (localhost:3000), not aibadgr.com.
  it('prints a localhost Run: link and interactive-flow URL when baseUrl is localhost', async () => {
    const localConfig = { apiKey: 'test-key', baseUrl: 'http://localhost:8000/v1' };
    callApi
      .mockResolvedValueOnce(extractResponse())
      .mockResolvedValueOnce({ case_id: 'case_local', status: 'ready' });
    await diagnoseCommand(localConfig, ['https://github.com/org/repo/issues/1'], chalk);

    const printed = stdout();
    expect(printed).toContain('http://localhost:3000/run-issue?case_id=case_local');
    expect(printed).toContain('Full interactive flow: http://localhost:3000/run-issue');
    expect(printed).not.toContain('aibadgr.com');
  });

  // The prepared case is the thing --approve would actually run -- once
  // /confirm has resolved a canonical `badgr ...` line, that's what "Badgr
  // job:" shows, not the raw source-framework command extraction found.
  it('prints the prepared case\'s canonical Badgr command over the raw source command, once available', async () => {
    callApi
      .mockResolvedValueOnce(extractResponse())
      .mockResolvedValueOnce({
        case_id: 'case_canon',
        status: 'ready',
        findings: { canonical_command: 'badgr serve Qwen/Qwen2.5-7B-Instruct --max-cost 5' },
      });
    await diagnoseCommand(config, ['https://github.com/org/repo/issues/1'], chalk);

    const printed = stdout();
    expect(printed).toContain('Badgr job:');
    expect(printed).toContain('badgr serve Qwen/Qwen2.5-7B-Instruct --max-cost 5');
    expect(printed).not.toContain('  vllm serve Qwen/Qwen2.5-7B-Instruct');
  });

  it('--json carries the prepared case\'s canonical Badgr command under run.canonical_command', async () => {
    callApi
      .mockResolvedValueOnce(extractResponse())
      .mockResolvedValueOnce({
        case_id: 'case_canon_json',
        status: 'ready',
        findings: { canonical_command: 'badgr serve Qwen/Qwen2.5-7B-Instruct --max-cost 5' },
      });
    await diagnoseCommand(config, ['--json', 'https://github.com/org/repo/issues/1'], chalk);

    const parsed = JSON.parse(stdout());
    expect(parsed.run).toEqual({
      case_id: 'case_canon_json',
      url: 'https://aibadgr.com/run-issue?case_id=case_canon_json',
      canonical_command: 'badgr serve Qwen/Qwen2.5-7B-Instruct --max-cost 5',
    });
  });

  it('falls back to the raw extracted command when the prepared case has no canonical command yet', async () => {
    callApi
      .mockResolvedValueOnce(extractResponse())
      .mockResolvedValueOnce({ case_id: 'case_no_canon', status: 'ready', findings: {} });
    await diagnoseCommand(config, ['https://github.com/org/repo/issues/1'], chalk);

    const printed = stdout();
    expect(printed).toContain('Badgr job:');
    expect(printed).toContain('vllm serve Qwen/Qwen2.5-7B-Instruct');
  });

  it('prints Verdict: NEEDS INFO with a Missing: block when information is missing', async () => {
    callApi.mockResolvedValueOnce(extractResponse({
      extraction: { missing_information: ['No Docker image or model given'] },
    }));
    await diagnoseCommand(config, ['something vague'], chalk);

    const printed = stdout();
    expect(printed).toContain('Verdict: NEEDS INFO');
    expect(printed).toContain('Missing:');
    expect(printed).toContain('- No Docker image or model given');
    expect(printed).not.toContain('Badgr job:');
  });

  it('prints the evidence-backed diagnosis alongside a NEEDS INFO caused only by a missing executable artifact', async () => {
    callApi.mockResolvedValueOnce(extractResponse({
      extraction: {
        missing_information: [
          'Executable artifact required: provide a repository, container image, or workflow to inspect.',
          'Launch instructions required: no executable command or entrypoint was found in the supplied artifacts.',
        ],
        diagnosis: {
          likely_issue: 'vLLM serving DeepSeek-V4.1-Flash crashes under high concurrency.',
          evidence: { errors: ['Triton dsv4_topk illegal memory access'], hardware_requirements: [], models: [], docker_images: [], commands: [] },
          classification: 'runtime_or_kernel_error',
          suspected_cause: { suspected_cause: 'illegal_memory_access', confidence: 'high', evidence: ['Triton dsv4_topk illegal memory access'] },
          smallest_bounded_proof: {
            field: 'max_num_seqs', from: '1024', to: '256', change: 'max_num_seqs: 1024 → 256', rationale: 'x',
            evidence: { current: 'max_num_seqs=1024', known_good: 'max_num_seqs=256' },
          },
          execution_requires: [],
        },
      },
    }));
    await diagnoseCommand(config, ['crash log pasted here'], chalk);

    const printed = stdout();
    expect(printed).toContain('Verdict: NEEDS INFO');
    expect(printed).toContain('vLLM serving DeepSeek-V4.1-Flash crashes under high concurrency.');
    expect(printed).toContain('max_num_seqs: 1024 → 256');
    expect(printed).toContain('runtime/kernel error (illegal memory access)');
    expect(printed).toContain('Missing:');
    expect(printed).toContain('- Executable artifact required: provide a repository, container image, or workflow to inspect.');
  });

  it('prints a plain classification label with no parenthetical when no suspected cause is established', async () => {
    callApi.mockResolvedValueOnce(extractResponse({
      extraction: {
        missing_information: [
          'Executable artifact required: provide a repository, container image, or workflow to inspect.',
          'Launch instructions required: no executable command or entrypoint was found in the supplied artifacts.',
        ],
        diagnosis: {
          likely_issue: 'vLLM serving crashes with a CUDA out-of-memory error.',
          evidence: { errors: ['CUDA error: out of memory'], hardware_requirements: [], models: [], docker_images: [], commands: [] },
          classification: 'out_of_memory',
          suspected_cause: null,
          smallest_bounded_proof: null,
          execution_requires: [],
        },
      },
    }));
    await diagnoseCommand(config, ['oom crash log pasted here'], chalk);

    const printed = stdout();
    expect(printed).toContain('Classification: out of memory');
    expect(printed).not.toContain('illegal memory access');
  });

  it('never prints a diagnosis block for a static incompatibility even when one is present', async () => {
    callApi.mockResolvedValueOnce(extractResponse({
      static_incompatibilities: ['Image is linux/arm64, GPU fleet is linux/amd64'],
      extraction: {
        diagnosis: {
          likely_issue: 'should never render here',
          evidence: { errors: [], hardware_requirements: [], models: [], docker_images: [], commands: [] },
          classification: null, smallest_bounded_proof: null, execution_requires: [],
        },
      },
    }));
    await diagnoseCommand(config, ['vllm/vllm-openai:latest'], chalk);

    const printed = stdout();
    expect(printed).toContain('Verdict: NEEDS INFO');
    expect(printed).not.toContain('should never render here');
  });

  it('prints Verdict: NEEDS INFO for a static incompatibility', async () => {
    callApi.mockResolvedValueOnce(extractResponse({
      static_incompatibilities: ['Image is linux/arm64, GPU fleet is linux/amd64'],
    }));
    await diagnoseCommand(config, ['vllm/vllm-openai:latest'], chalk);

    const printed = stdout();
    expect(printed).toContain('Verdict: NEEDS INFO');
    expect(printed).toContain('- Image is linux/arm64, GPU fleet is linux/amd64');
  });

  it('prints Verdict: SMOKE CHECKED with a Checks: block automatically, never VERIFIED', async () => {
    callApi.mockResolvedValueOnce(extractResponse({
      extraction: {
        mechanical_checks: [
          { name: 'command_syntax', status: 'pass', detail: 'ok' },
          { name: 'cli_entrypoint', status: 'skip', detail: 'no repo files' },
          { name: 'referenced_files', status: 'skip', detail: 'none referenced' },
          { name: 'docker_entrypoint', status: 'pass', detail: 'consistent' },
          { name: 'required_env_vars', status: 'skip', detail: 'none identified' },
        ],
        // Real command-scope evidence (the repository/image/service's own
        // documented default) -- without this a syntax-only pass earns
        // READY, not SMOKE CHECKED (mirrors backend _compute_smoke_status).
        smoke_check: { proof_level: 'smoke_checked', checks: ['Documented as the image default'] },
      },
    }));
    // No --smoke flag: applicable checks run and count toward the status
    // automatically now, with no separate opt-in step.
    await diagnoseCommand(config, ['vllm/vllm-openai:latest'], chalk);

    const printed = stdout();
    expect(printed).toContain('Verdict: SMOKE CHECKED');
    expect(printed).toContain('Checks:');
    expect(printed).toContain('✓ command syntax');
    expect(printed).toContain('- CLI entrypoint');
    expect(printed).toContain('- local file check skipped');
    expect(printed).toContain('Smoke test: Not run yet.');
    expect(printed).not.toContain('Verdict: VERIFIED');
    expect(printed).not.toContain('Verified');
  });

  it('--json includes the literal status word', async () => {
    callApi.mockResolvedValueOnce(extractResponse());
    await diagnoseCommand(config, ['--json', 'https://github.com/org/repo/issues/1'], chalk);

    expect(JSON.parse(stdout()).status).toBe('READY');
  });

  // Locked Free Command Check spec, problem #6: a real mechanical FAIL must
  // demote the printed status to INVALID, distinct from SKIPPED checks
  // (which never do) -- previously "SMOKE CHECKED" could print right next
  // to a red ✗ failure with no INVALID status ever reachable at all.
  it('prints Verdict: INVALID (not SMOKE CHECKED) when an applicable smoke check actually FAILs', async () => {
    callApi.mockResolvedValueOnce(extractResponse({
      extraction: {
        mechanical_checks: [
          { name: 'command_syntax', status: 'fail', detail: 'Malformed quoting.' },
          { name: 'cli_entrypoint', status: 'skip', detail: 'no repo files' },
        ],
      },
    }));
    await diagnoseCommand(config, ['vllm/vllm-openai:latest', '--smoke'], chalk);

    const printed = stdout();
    expect(printed).toContain('Verdict: INVALID');
    expect(printed).toContain('Checks:');
    expect(printed).toContain('✗ command syntax');
    expect(printed).not.toContain('Verdict: SMOKE CHECKED');
    expect(printed).not.toContain('Verified');
  });

  // A command a real check just proved broken must never become a
  // clickable "Run" page -- that would contradict what SMOKE CHECKED /
  // "Run" is supposed to mean. INVALID shows the failed check instead and
  // creates no case at all (no second /confirm call).
  it('does not create a Run page for Verdict: INVALID -- shows the failed check instead', async () => {
    callApi.mockResolvedValueOnce(extractResponse({
      extraction: {
        mechanical_checks: [
          { name: 'command_syntax', status: 'fail', detail: 'Malformed quoting.' },
        ],
      },
    }));
    await diagnoseCommand(config, ['vllm/vllm-openai:latest', '--smoke'], chalk);

    const printed = stdout();
    expect(printed).toContain('Verdict: INVALID');
    expect(printed).not.toContain('Run:');
    expect(callApi.mock.calls.map(c => c[0])).toEqual(['/run-issue/extract']);
  });

  // Backend and web must never disagree: the CLI reads the backend's own
  // `smoke_status` verdict (computed once in `_compute_smoke_status`,
  // backend/run_issue_routes.py) rather than re-deriving pass/fail itself.
  it('trusts the backend smoke_status verdict directly, not just local re-derivation', async () => {
    callApi.mockResolvedValueOnce(extractResponse({
      extraction: {
        smoke_status: 'invalid',
        // Every individual check looks fine -- if the CLI were still
        // re-deriving from mechanical_checks alone it would print SMOKE
        // CHECKED here; it must defer to the backend's smoke_status instead.
        mechanical_checks: [{ name: 'command_syntax', status: 'pass', detail: 'ok' }],
      },
    }));
    await diagnoseCommand(config, ['vllm/vllm-openai:latest', '--smoke'], chalk);

    expect(stdout()).toContain('Verdict: INVALID');
  });

  it('a backend smoke_status of smoke_checked prints Verdict: SMOKE CHECKED', async () => {
    callApi.mockResolvedValueOnce(extractResponse({
      extraction: {
        smoke_status: 'smoke_checked',
        mechanical_checks: [{ name: 'command_syntax', status: 'pass', detail: 'ok' }],
      },
    }));
    await diagnoseCommand(config, ['vllm/vllm-openai:latest', '--smoke'], chalk);

    expect(stdout()).toContain('Verdict: SMOKE CHECKED');
  });

  // Applicable checks are no longer gated behind --smoke -- a mechanical
  // FAIL always demotes the printed status, with or without the deprecated
  // flag (which is now a documented no-op, see DIAGNOSE_HELP).
  it('a mechanical FAIL demotes status to INVALID with or without the deprecated --smoke flag', async () => {
    const fixture = extractResponse({
      extraction: {
        mechanical_checks: [{ name: 'command_syntax', status: 'fail', detail: 'Malformed quoting.' }],
      },
    });
    callApi.mockResolvedValueOnce(fixture).mockResolvedValueOnce(fixture);

    await diagnoseCommand(config, ['vllm/vllm-openai:latest'], chalk);
    expect(stdout()).toContain('Verdict: INVALID');

    console.log.mockClear();
    await diagnoseCommand(config, ['vllm/vllm-openai:latest', '--smoke'], chalk);
    expect(stdout()).toContain('Verdict: INVALID');
  });

  it('prints Verdict: INVALID when --smoke finds a missing local file (model_artifact)', async () => {
    const missingPath = path.join(tmpDir, 'does-not-exist.gguf');
    callApi.mockResolvedValueOnce(extractResponse({
      extraction: { model_artifact: missingPath, mechanical_checks: [] },
    }));
    await diagnoseCommand(config, ['llama.cpp with a local model', '--smoke'], chalk);

    const printed = stdout();
    expect(printed).toContain('Verdict: INVALID');
    expect(printed).not.toContain('Verdict: SMOKE CHECKED');
  });

  // Locked Free Command Check spec, problem #3: a container-scoped absolute
  // path (e.g. worker-vllm's "python3 /src/main.py", declared by its own
  // Dockerfile) must never be checked against this machine's filesystem --
  // only a genuinely local path (no repo/Docker evidence backing it) is.
  it('does not check a command-embedded absolute path locally when Docker evidence is present (container path)', async () => {
    callApi.mockResolvedValueOnce(extractResponse({
      extraction: {
        commands: ['python3 /src/main.py'],
        docker_images: ['runpod-workers/worker-vllm:latest'],
        mechanical_checks: [{ name: 'command_syntax', status: 'pass', detail: 'ok' }],
        smoke_check: { proof_level: 'smoke_checked', checks: ['Documented as the image default'] },
      },
    }));
    // No --smoke flag: applicable checks (including this local-path rule)
    // run automatically now.
    await diagnoseCommand(config, ['runpod-workers/worker-vllm'], chalk);

    const printed = stdout();
    expect(printed).not.toContain('/src/main.py NOT FOUND');
    expect(printed).not.toContain('Verdict: INVALID');
    expect(printed).toContain('Verdict: SMOKE CHECKED');
  });

  it('does not check a command-embedded absolute path locally when repository evidence is present (repo path)', async () => {
    callApi.mockResolvedValueOnce(extractResponse({
      extraction: {
        commands: ['python3 /src/main.py'],
        docker_images: [],
        repositories: ['https://github.com/runpod-workers/worker-vllm'],
        mechanical_checks: [{ name: 'command_syntax', status: 'pass', detail: 'ok' }],
        smoke_check: { proof_level: 'smoke_checked', checks: ['Documented as the repository default'] },
      },
    }));
    await diagnoseCommand(config, ['runpod-workers/worker-vllm'], chalk);

    const printed = stdout();
    expect(printed).not.toContain('/src/main.py NOT FOUND');
    expect(printed).toContain('Verdict: SMOKE CHECKED');
  });

  it('still checks a command-embedded absolute path locally when there is no repo/Docker evidence at all', async () => {
    const missingPath = path.join(tmpDir, 'does-not-exist-src', 'main.py');
    callApi.mockResolvedValueOnce(extractResponse({
      extraction: {
        commands: [`python3 ${missingPath}`],
        docker_images: [],
        repositories: [],
        mechanical_checks: [],
      },
    }));
    await diagnoseCommand(config, [`python3 ${missingPath}`, '--smoke'], chalk);

    const printed = stdout();
    expect(printed).toContain(`${missingPath} NOT FOUND`);
    expect(printed).toContain('Verdict: INVALID');
  });

  // ── --smoke ─────────────────────────────────────────────────────────────────

  it('--smoke prints mechanical checks from the extract response, never "Verified"', async () => {
    // Includes a real FAIL (referenced_files), so this resolves to INVALID
    // overall -- no Run page gets created for it (see the dedicated INVALID
    // test above); only the free extract call happens.
    callApi.mockResolvedValueOnce(extractResponse({
      extraction: {
        mechanical_checks: [
          { name: 'command_syntax', status: 'pass', detail: 'Command tokenizes cleanly (shlex).' },
          { name: 'cli_entrypoint', status: 'skip', detail: 'No repository files were fetched.' },
          { name: 'referenced_files', status: 'fail', detail: 'Malformed reference.' },
        ],
        smoke_check: { proof_level: 'smoke_checked', checks: ['Documented as the compose default'] },
      },
    }));
    await diagnoseCommand(config, ['vllm/vllm-openai:latest', '--smoke'], chalk);

    const printed = stdout();
    expect(printed).toContain('Preflight (no GPU, no login)');
    expect(printed).toContain('command_syntax');
    expect(printed).toContain('cli_entrypoint');
    expect(printed).toContain('referenced_files');
    expect(printed).not.toContain('Verified');
    expect(callApi.mock.calls.map(c => c[0])).toEqual(['/run-issue/extract']);
  });

  it('always prints the free checks section, with or without the deprecated --smoke flag', async () => {
    callApi.mockResolvedValueOnce(extractResponse({
      extraction: { mechanical_checks: [{ name: 'command_syntax', status: 'pass', detail: 'ok' }] },
    }));
    await diagnoseCommand(config, ['vllm/vllm-openai:latest'], chalk);

    expect(stdout()).toContain('Preflight (no GPU, no login)');
  });

  it('forwards mechanical_checks/smoke_check/resolution_evidence into the /confirm case so a cold-loaded Run Link can render them', async () => {
    // Regression: a case created via `badgr diagnose` (as opposed to the web
    // page's own /confirm call, which already sent these) previously
    // persisted no free-check evidence at all -- the confirm body only ever
    // carried the raw resolved fields. Page 2, opened fresh from the printed
    // Run Link, then showed no "Free Smoke Test" section at all, not because
    // the section is broken, but because there was nothing in it to render.
    const mechanicalChecks = [{ name: 'command_syntax', status: 'pass', detail: 'ok' }];
    const smokeCheck = { proof_level: 'smoke_checked', checks: ['Documented default'] };
    const resolvedWorkload = { runtime: { value: 'vllm', source: 'explicit_command' } };
    callApi
      .mockResolvedValueOnce(extractResponse({
        extraction: {
          mechanical_checks: mechanicalChecks,
          smoke_check: smokeCheck,
          resolved_workload: resolvedWorkload,
        },
      }))
      .mockResolvedValueOnce({ case_id: 'case_evidence1', status: 'ready' });

    await diagnoseCommand(config, ['vllm serve Qwen/Qwen2.5-7B-Instruct --port 8000'], chalk);

    const confirmCall = callApi.mock.calls.find(c => c[0] === '/run-issue/confirm');
    expect(confirmCall).toBeDefined();
    expect(confirmCall[1].body.mechanical_checks).toEqual(mechanicalChecks);
    expect(confirmCall[1].body.smoke_check).toEqual(smokeCheck);
    expect(confirmCall[1].body.resolution_evidence).toEqual(resolvedWorkload);
  });

  it('--smoke checks a local file path client-side via fs.existsSync (missing file)', async () => {
    const missingPath = path.join(tmpDir, 'does-not-exist.gguf');
    callApi.mockResolvedValueOnce(extractResponse({
      extraction: { model_artifact: missingPath, mechanical_checks: [] },
    }));
    await diagnoseCommand(config, ['llama.cpp with a local model', '--smoke'], chalk);

    const printed = stdout();
    expect(printed).toContain('local_file');
    expect(printed).toContain(missingPath);
    expect(printed).toContain('NOT FOUND on this machine');
  });

  it('--smoke checks a local file path client-side via fs.existsSync (present file)', async () => {
    const presentPath = path.join(tmpDir, 'model.gguf');
    fs.writeFileSync(presentPath, 'x');
    callApi.mockResolvedValueOnce(extractResponse({
      extraction: { model_artifact: presentPath, mechanical_checks: [] },
    }));
    await diagnoseCommand(config, ['llama.cpp with a local model', '--smoke'], chalk);

    const printed = stdout();
    expect(printed).toContain(presentPath);
    expect(printed).toContain('exists on this machine');
    expect(printed).not.toContain(`${presentPath} NOT FOUND`);
  });

  it('--smoke only creates the free run-page case, never a claim/approve/GPU call', async () => {
    callApi
      .mockResolvedValueOnce(extractResponse({
        extraction: { mechanical_checks: [{ name: 'command_syntax', status: 'pass', detail: 'ok' }] },
      }))
      .mockResolvedValueOnce({ case_id: 'case_smoke_net', status: 'ready' });
    await diagnoseCommand(config, ['https://github.com/org/repo/issues/1', '--smoke'], chalk);

    expect(callApi.mock.calls.map(c => c[0])).toEqual(['/run-issue/extract', '/run-issue/confirm']);
  });

  it('--smoke and --approve can combine: smoke prints first, then the normal approve flow runs', async () => {
    callApi
      .mockResolvedValueOnce(extractResponse({
        extraction: { mechanical_checks: [{ name: 'command_syntax', status: 'pass', detail: 'ok' }] },
      }))
      .mockResolvedValueOnce({ case_id: 'case_smoke1', status: 'ready', test_plan: { gpu_type: 'A100' } })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ approved: true })
      .mockResolvedValueOnce({ job_id: 'job_smoke1' });

    await diagnoseCommand(config, ['--smoke', '--approve', 'https://github.com/org/repo/issues/1'], chalk);

    const printed = stdout();
    expect(printed).toContain('Preflight (no GPU, no login)');
    expect(printed).toContain('Run started.');
    const paths = callApi.mock.calls.map(c => c[0]);
    expect(paths).toEqual([
      '/run-issue/extract',
      '/run-issue/confirm',
      '/run-issue/cases/case_smoke1/claim',
      '/run-issue/cases/case_smoke1/approve',
      '/run-issue/cases/case_smoke1/run',
    ]);
  });

  it('--smoke --json includes mechanical_checks and local_file_checks, no run page when a local file is missing (INVALID)', async () => {
    const missingPath = path.join(tmpDir, 'missing.gguf');
    callApi.mockResolvedValueOnce(extractResponse({
      extraction: {
        model_artifact: missingPath,
        mechanical_checks: [{ name: 'command_syntax', status: 'pass', detail: 'ok' }],
      },
    }));
    await diagnoseCommand(config, ['llama.cpp local model', '--smoke', '--json'], chalk);

    const parsed = JSON.parse(stdout());
    expect(parsed.status).toBe('INVALID');
    expect(parsed.smoke.mechanical_checks).toEqual([{ name: 'command_syntax', status: 'pass', detail: 'ok' }]);
    expect(parsed.smoke.local_file_checks).toEqual([{ path: missingPath, exists: false }]);
    expect(parsed.run).toBeUndefined();
    expect(callApi.mock.calls.map(c => c[0])).toEqual(['/run-issue/extract']);
  });

  it('--smoke --json includes the run page (with its canonical command) once the local file check passes (SMOKE CHECKED)', async () => {
    const presentPath = path.join(tmpDir, 'model.gguf');
    fs.writeFileSync(presentPath, 'x');
    callApi
      .mockResolvedValueOnce(extractResponse({
        extraction: {
          model_artifact: presentPath,
          mechanical_checks: [{ name: 'command_syntax', status: 'pass', detail: 'ok' }],
          smoke_check: { proof_level: 'smoke_checked', checks: ['Documented as the image default'] },
        },
      }))
      .mockResolvedValueOnce({
        case_id: 'case_smoke_json',
        status: 'ready',
        findings: { canonical_command: 'badgr run --image llama.cpp --max-cost 5' },
      });
    await diagnoseCommand(config, ['llama.cpp local model', '--smoke', '--json'], chalk);

    const parsed = JSON.parse(stdout());
    expect(parsed.status).toBe('SMOKE CHECKED');
    expect(parsed.smoke.local_file_checks).toEqual([{ path: presentPath, exists: true }]);
    expect(parsed.run).toEqual({
      case_id: 'case_smoke_json',
      url: 'https://aibadgr.com/run-issue?case_id=case_smoke_json',
      canonical_command: 'badgr run --image llama.cpp --max-cost 5',
    });
    expect(callApi.mock.calls.map(c => c[0])).toEqual(['/run-issue/extract', '/run-issue/confirm']);
  });

  it('exits 1 when the extract call fails', async () => {
    callApi.mockRejectedValueOnce(new Error('service unavailable'));
    await diagnoseCommand(config, ['https://github.com/org/repo/issues/1'], chalk);

    expect(process.exitCode).toBe(1);
    expect(stderr()).toContain('service unavailable');
  });

  // ── --approve ───────────────────────────────────────────────────────────────

  it('--approve without an API key still creates the case, then refuses non-interactively', async () => {
    // Non-interactive (no TTY, as in CI): the case is diagnosed and created
    // anonymously — nothing is lost — but launching a real GPU test still
    // requires login, and there is no human to click a browser link.
    process.stdin.isTTY = false;
    process.stdout.isTTY = false;
    callApi
      .mockResolvedValueOnce(extractResponse())
      .mockResolvedValueOnce({ case_id: 'case_anon', status: 'ready', test_plan: { gpu_type: 'A100' } });

    await diagnoseCommand(anonConfig, ['--approve', 'https://github.com/org/repo/issues/1'], chalk);

    expect(process.exitCode).toBe(1);
    expect(stderr()).toContain('Sign in required');
    expect(stderr()).toContain('badgr login');
    expect(stderr()).toContain('case_anon'); // case is preserved, not lost
    expect(callApi).toHaveBeenCalledTimes(2); // extract + confirm — case was created
    expect(ensureLoggedIn).not.toHaveBeenCalled();
    // Never claimed/approved/launched without auth.
    expect(callApi.mock.calls.map(c => c[0])).not.toContain('/run-issue/cases/case_anon/claim');
  });

  it('--approve without an API key opens a browser sign-in and resumes the same case (interactive)', async () => {
    process.stdin.isTTY = true;
    process.stdout.isTTY = true;
    ensureLoggedIn.mockResolvedValueOnce({ apiKey: 'fresh-key', baseUrl: anonConfig.baseUrl });
    callApi
      .mockResolvedValueOnce(extractResponse())
      .mockResolvedValueOnce({ case_id: 'case_login', status: 'ready', test_plan: { gpu_type: 'A100' } })
      .mockResolvedValueOnce({})                     // claim
      .mockResolvedValueOnce({ approved: true })     // approve
      .mockResolvedValueOnce({ job_id: 'job_login' }); // run

    await diagnoseCommand(anonConfig, ['--approve', 'https://github.com/org/repo/issues/1'], chalk);

    expect(ensureLoggedIn).toHaveBeenCalledTimes(1);
    expect(stdout()).toContain('Sign in to continue. Opening browser');
    expect(stdout()).not.toContain('Invalid API key');
    expect(stderr()).not.toContain('Invalid API key');
    const paths = callApi.mock.calls.map(c => c[0]);
    expect(paths).toEqual([
      '/run-issue/extract',
      '/run-issue/confirm',
      '/run-issue/cases/case_login/claim',
      '/run-issue/cases/case_login/approve',
      '/run-issue/cases/case_login/run',
    ]);
    // The post-login calls must use the freshly-returned key, not the empty one.
    expect(callApi.mock.calls[2][1].apiKey).toBe('fresh-key');
    expect(stdout()).toContain('Run started.');
  });

  it('--approve with an existing API key never opens a browser login', async () => {
    callApi
      .mockResolvedValueOnce(extractResponse())
      .mockResolvedValueOnce({ case_id: 'case_5', status: 'ready', test_plan: { gpu_type: 'A100' } })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ approved: true })
      .mockResolvedValueOnce({ job_id: 'job_5' });

    await diagnoseCommand(config, ['--approve', 'https://github.com/org/repo/issues/1'], chalk);

    expect(ensureLoggedIn).not.toHaveBeenCalled();
    expect(stdout()).not.toContain('Sign in to continue');
  });

  it('--approve runs confirm → claim → approve → run', async () => {
    callApi
      .mockResolvedValueOnce(extractResponse())
      .mockResolvedValueOnce({ case_id: 'case_1', status: 'ready', test_plan: { gpu_type: 'A100', estimated_cost: 0.42, max_runtime_min: 10 } })
      .mockResolvedValueOnce({})                       // claim
      .mockResolvedValueOnce({ approved: true })       // approve
      .mockResolvedValueOnce({ job_id: 'job_1' });     // run

    await diagnoseCommand(config, ['--approve', 'https://github.com/org/repo/issues/1'], chalk);

    const paths = callApi.mock.calls.map(c => c[0]);
    expect(paths).toEqual([
      '/run-issue/extract',
      '/run-issue/confirm',
      '/run-issue/cases/case_1/claim',
      '/run-issue/cases/case_1/approve',
      '/run-issue/cases/case_1/run',
    ]);
    expect(stdout()).toContain('Run started.');
  });

  it('prints the requested GPU count, not [object Object], for a multi-GPU detection', async () => {
    callApi
      .mockResolvedValueOnce(extractResponse({
        multi_gpu_detected: { gpu_count: 2, evidence: '--tensor-parallel-size 2' },
      }))
      .mockResolvedValueOnce({ case_id: 'case_mgpu2', status: 'ready' });

    await diagnoseCommand(config, ['https://github.com/org/repo/issues/1'], chalk);

    const printed = stdout();
    expect(printed).toContain('Multi-GPU requested: 2 GPUs');
    expect(printed).toContain('--tensor-parallel-size 2');
    expect(printed).not.toContain('[object Object]');
    expect(printed).not.toContain('single GPU only');
  });

  it('--approve blocks and never auto-confirms a reduced single-GPU test when the requested topology is unsupported', async () => {
    // Regression: reduced_test_confirmed used to default to
    // Boolean(plan.requires_reduced_test), so plain --approve silently
    // consented to a single-GPU downgrade of a --tensor-parallel-size 2
    // request on the caller's behalf. It must now block outright and never
    // reach claim/approve/run.
    callApi
      .mockResolvedValueOnce(extractResponse({
        extraction: { commands: ['vllm serve meta-llama/Llama-3.1-8B-Instruct --tensor-parallel-size 2'] },
      }))
      .mockResolvedValueOnce({
        case_id: 'case_mgpu1',
        status: 'ready',
        test_plan: {
          gpu_type: 'A100',
          requires_reduced_test: true,
          multi_gpu_detected: { gpu_count: 2, evidence: '--tensor-parallel-size 2' },
        },
      });

    await diagnoseCommand(config, ['--approve', 'https://github.com/org/repo/issues/1'], chalk);

    const paths = callApi.mock.calls.map(c => c[0]);
    expect(paths).toEqual(['/run-issue/extract', '/run-issue/confirm']);
    expect(stderr()).toContain('Cannot run this workload as requested');
    expect(stderr()).toContain('requires 2 GPUs');
    expect(process.exitCode).toBe(1);
  });

  it('--approve stops and asks (never auto-charges) when the free Smoke Test entitlement can\'t cover this proof', async () => {
    callApi
      .mockResolvedValueOnce(extractResponse())
      .mockResolvedValueOnce({ case_id: 'case_capped1', status: 'ready', test_plan: { gpu_type: 'A100' } })
      .mockResolvedValueOnce({})           // claim
      .mockResolvedValueOnce({ approved: true }) // approve
      .mockResolvedValueOnce({             // run -- stop-and-ask response, nothing launched
        case_id: 'case_capped1',
        free_run_available: false,
        free_run_used: false,
        free_run_skipped_reason: 'daily_budget_exhausted',
        paid_execution_required: true,
        max_cost_usd: 3.5,
      });

    await diagnoseCommand(config, ['--approve', 'https://github.com/org/repo/issues/1'], chalk);

    const paths = callApi.mock.calls.map(c => c[0]);
    expect(paths).toEqual([
      '/run-issue/extract',
      '/run-issue/confirm',
      '/run-issue/cases/case_capped1/claim',
      '/run-issue/cases/case_capped1/approve',
      '/run-issue/cases/case_capped1/run',
    ]);
    const printed = stdout();
    expect(printed).toContain('Smoke test not run.');
    expect(printed).toContain('Daily free-verification budget exhausted.');
    expect(printed).toContain('Max cost:');
    expect(printed).toContain('$3.50');
    expect(printed).toContain('--paid-ok');
    expect(printed).not.toContain('Run started.');
    expect(process.exitCode).toBe(1);
  });

  it('--approve --paid-ok sends explicit paid consent and reports the run as started once confirmed', async () => {
    callApi
      .mockResolvedValueOnce(extractResponse())
      .mockResolvedValueOnce({ case_id: 'case_capped2', status: 'ready', test_plan: { gpu_type: 'A100' } })
      .mockResolvedValueOnce({})           // claim
      .mockResolvedValueOnce({ approved: true }) // approve
      .mockResolvedValueOnce({ job_id: 'job_capped2', free_run_used: false }); // run -- proceeds as paid

    await diagnoseCommand(config, ['--approve', '--paid-ok', 'https://github.com/org/repo/issues/1'], chalk);

    const runCall = callApi.mock.calls.find(c => c[0] === '/run-issue/cases/case_capped2/run');
    expect(runCall[1].body).toEqual({ paid_fallback_confirmed: true });
    expect(stdout()).toContain('Run started.');
    expect(process.exitCode).not.toBe(1);
  });

  it('--approve --json still runs confirm → claim → approve → run (does not silently skip approval)', async () => {
    callApi
      .mockResolvedValueOnce(extractResponse())
      .mockResolvedValueOnce({ case_id: 'case_json1', status: 'ready', test_plan: { gpu_type: 'A100', estimated_cost: 0.42, max_runtime_min: 10 } })
      .mockResolvedValueOnce({})                       // claim
      .mockResolvedValueOnce({ approved: true })       // approve
      .mockResolvedValueOnce({ job_id: 'job_json1' }); // run

    await diagnoseCommand(config, ['--approve', '--json', 'https://github.com/org/repo/issues/1'], chalk);

    const paths = callApi.mock.calls.map(c => c[0]);
    expect(paths).toEqual([
      '/run-issue/extract',
      '/run-issue/confirm',
      '/run-issue/cases/case_json1/claim',
      '/run-issue/cases/case_json1/approve',
      '/run-issue/cases/case_json1/run',
    ]);
    expect(stdout()).toContain('Run started.');
  });

  it('--approve --json stops on missing information without launching a test', async () => {
    callApi
      .mockResolvedValueOnce(extractResponse({
        extraction: { missing_information: ['No model given'] },
      }));

    await diagnoseCommand(config, ['--approve', '--json', 'https://github.com/org/repo/issues/1'], chalk);

    // Only extract -- NEEDS INFO never creates a case, so there is nothing
    // for --approve to act on.
    expect(callApi).toHaveBeenCalledTimes(1);
  });

  it('--approve stops at a template match without launching a test', async () => {
    callApi
      .mockResolvedValueOnce(extractResponse())
      .mockResolvedValueOnce({ case_id: 'case_2', status: 'template_matched', test_plan: { final_command: 'vllm serve X --max-model-len 4096' } });

    await diagnoseCommand(config, ['--approve', 'https://github.com/org/repo/issues/1'], chalk);

    expect(callApi).toHaveBeenCalledTimes(2);
    expect(stdout()).toContain('Matched a verified template');
  });

  it('--approve stops on missing information without launching a test', async () => {
    callApi
      .mockResolvedValueOnce(extractResponse())
      .mockResolvedValueOnce({ case_id: 'case_3', status: 'missing_information', missing_information: ['No model given'] });

    await diagnoseCommand(config, ['--approve', 'https://github.com/org/repo/issues/1'], chalk);

    expect(callApi).toHaveBeenCalledTimes(2);
    expect(stdout()).toContain('missing information');
  });

  it('--approve surfaces a payment-required failure (with balance/top-up) and exits 1', async () => {
    callApi
      .mockResolvedValueOnce(extractResponse())
      .mockResolvedValueOnce({ case_id: 'case_4', status: 'ready', test_plan: {} })
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(paymentRequiredError());

    await diagnoseCommand(config, ['--approve', 'https://github.com/org/repo/issues/1'], chalk);

    expect(process.exitCode).toBe(1);
    // Regression: this used to print a generic "Insufficient credits. Run:
    // badgr billing" that discarded the balance/required/top-up-URL details
    // api.js already builds -- it must reuse the same message every other
    // paid command shows.
    expect(stderr()).toContain('Payment required');
    expect(stderr()).toContain('$0.50');
    expect(stderr()).toContain('$3.00');
    expect(stderr()).toContain('https://aibadgr.com/run-issue?case_id=case_4');
    // Never reached the /run call.
    expect(callApi.mock.calls.map(c => c[0])).not.toContain('/run-issue/cases/case_4/run');
  });

  it('--approve succeeds but /run hits insufficient credits: surfaces payment details, not a generic launch-failed message', async () => {
    callApi
      .mockResolvedValueOnce(extractResponse())
      .mockResolvedValueOnce({ case_id: 'case_5', status: 'ready', test_plan: {} })
      .mockResolvedValueOnce({}) // claim
      .mockResolvedValueOnce({}) // approve
      .mockRejectedValueOnce(paymentRequiredError({ topupUrl: 'https://aibadgr.com/run-issue?case_id=case_5' }));

    await diagnoseCommand(config, ['--approve', 'https://github.com/org/repo/issues/1'], chalk);

    expect(process.exitCode).toBe(1);
    // Regression: /run's 402 used to fall through to the generic
    // "✗ Launch failed: ..." handler with no isPaymentRequired branch.
    expect(stderr()).not.toContain('Launch failed');
    expect(stderr()).toContain('Payment required');
    expect(stderr()).toContain('https://aibadgr.com/run-issue?case_id=case_5');
  });
});

describe('diagnoseCommand — resuming an existing case (free-run entitlement)', () => {
  beforeEach(() => {
    process.exitCode = undefined;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it('detects a bare case_id and resumes it instead of extracting new input', async () => {
    callApi.mockResolvedValueOnce({
      case_id: 'repro_abc123', status: 'approved', workload_type: 'vllm',
      known_command: 'vllm serve X', missing_information: [],
      free_verification_available: false, test_plan: { max_cost_usd: 1.2 },
    });

    await diagnoseCommand(config, ['repro_abc123'], chalk);

    expect(callApi).toHaveBeenCalledTimes(1);
    expect(callApi.mock.calls[0][0]).toBe('/run-issue/cases/repro_abc123');
    expect(stdout()).toContain('Verification available');
  });

  it('detects a shared /repro/<case_id> URL', async () => {
    callApi.mockResolvedValueOnce({ case_id: 'repro_xyz789', status: 'approved', missing_information: [] });
    await diagnoseCommand(config, ['https://aibadgr.com/repro/repro_xyz789'], chalk);
    expect(callApi.mock.calls[0][0]).toBe('/run-issue/cases/repro_xyz789');
  });

  it('detects a shared /run-issue?case_id=<id> URL', async () => {
    callApi.mockResolvedValueOnce({ case_id: 'repro_qq1', status: 'approved', missing_information: [] });
    await diagnoseCommand(config, ['https://aibadgr.com/run-issue?case_id=repro_qq1'], chalk);
    expect(callApi.mock.calls[0][0]).toBe('/run-issue/cases/repro_qq1');
  });

  it('shows an admin-granted free run as available', async () => {
    callApi.mockResolvedValueOnce({
      case_id: 'repro_free1', status: 'approved', missing_information: [],
      free_verification_available: true, free_verification_max_cost_usd: 5.0,
    });
    await diagnoseCommand(config, ['repro_free1'], chalk);
    expect(stdout()).toContain('1 free verification job available');
    expect(stdout()).toContain('$5');
  });

  it('shows a consumed free run as already used', async () => {
    callApi.mockResolvedValueOnce({
      case_id: 'repro_used1', status: 'testing', missing_information: [],
      free_verification_available: false, free_verification_consumed: true,
    });
    await diagnoseCommand(config, ['repro_used1'], chalk);
    expect(stdout()).toContain('already been used');
  });

  it('prints Verdict: READY for an in-progress case resume (not yet run)', async () => {
    callApi.mockResolvedValueOnce({
      case_id: 'repro_ready1', status: 'approved', missing_information: [],
    });
    await diagnoseCommand(config, ['repro_ready1'], chalk);
    expect(stdout()).toContain('Verdict: READY');
  });

  it('prints Verdict: VERIFIED with Command:/Result: after a real successful run', async () => {
    callApi.mockResolvedValueOnce({
      case_id: 'repro_verified1', status: 'verified', missing_information: [],
      final_command: 'vllm serve Qwen/Qwen2.5-7B-Instruct --port 8000',
      actual_cost_usd: 0.87,
      lead_summary: {
        status: 'verified',
        command: 'vllm serve Qwen/Qwen2.5-7B-Instruct --port 8000',
        test_checklist: ['container becomes healthy', 'vLLM endpoint responds'],
      },
    });
    await diagnoseCommand(config, ['repro_verified1'], chalk);

    const printed = stdout();
    expect(printed).toContain('Verdict: VERIFIED');
    expect(printed).toContain('Command:');
    expect(printed).toContain('vllm serve Qwen/Qwen2.5-7B-Instruct --port 8000');
    expect(printed).toContain('Result:');
    expect(printed).toContain('- container becomes healthy');
    expect(printed).toContain('$0.87 USD');
    expect(printed).not.toContain('AUD');
  });

  it('--approve on an existing case skips /confirm and goes straight to claim → approve → run', async () => {
    callApi
      .mockResolvedValueOnce({ case_id: 'repro_go1', status: 'approved', missing_information: [], test_plan: { gpu: 'A100' } })
      .mockResolvedValueOnce({})                    // claim
      .mockResolvedValueOnce({ approved: true })    // approve
      .mockResolvedValueOnce({ job_id: 'job_free1', free_run_used: true }); // run

    await diagnoseCommand(config, ['repro_go1', '--approve'], chalk);

    const paths = callApi.mock.calls.map(c => c[0]);
    expect(paths).toEqual([
      '/run-issue/cases/repro_go1',
      '/run-issue/cases/repro_go1/claim',
      '/run-issue/cases/repro_go1/approve',
      '/run-issue/cases/repro_go1/run',
    ]);
    expect(stdout()).not.toContain('/run-issue/confirm');
    expect(stdout()).toContain('Free run — no charge');
  });

  it('cannot grant a free run from the CLI — no such command exists', () => {
    // The CLI's only case-resume path is diagnoseCommand; there is no grant
    // flag or subcommand anywhere in this module.
    const source = fs.readFileSync(new URL('../src/commands/diagnose.js', import.meta.url), 'utf8');
    expect(source).not.toMatch(/grant-free-run/);
    expect(source).not.toMatch(/--grant/);
  });
});
