# badgr CLI — Command Reference

`badgr` runs or serves GPU workloads from a single command. By default it uses **tier 1** (managed provider routing). Use `--tier 2` to access marketplace routing with lower-cost options.

---

## Installation

```bash
npm install -g badgr-cli
badgr login
```

---

## Commands

### `badgr login`

Authenticate with your API key. Saves credentials locally.

```bash
badgr login
```

**You don't need to run this first.** `badgr launch`/`badgr run`/`badgr
task`/`badgr comfyui`/`badgr serve` all check for a valid login and a
positive balance before doing anything, and — in an interactive terminal —
open a browser and wait for you to finish, instead of erroring. Not logged
in opens `aibadgr.com/login?cli_session=<id>`; the CLI polls until the
browser flow completes and picks up the resulting API key automatically. A
$0 balance opens Stripe Checkout the same way, polling until funded. Only
non-interactive contexts (CI, no TTY) skip straight to requiring `badgr
login` to have been run already — see `packages/badgr-cli/src/onboarding.js`
and `docs/badgr-launch-phase1-overview.md`'s "User flow" section for the
full sequence diagram. `badgr login`/`badgr billing add`/`badgr billing
status` remain available as manual utilities.

---

### `badgr detect <path>`

Inspect a local project and report the GPU job Badgr would run for it —
entry command, dependency manifest, inputs/outputs/checkpoints, ports,
model references, estimated VRAM and runtime. Purely local: reads files on
disk, makes no API calls, and never provisions anything.

```bash
badgr detect .
badgr detect ./my-project
```

Detection is domain-agnostic: it works off generic signals (entry-point
filenames like `main.py`/`app.py`/`handler.py`, a `Dockerfile`, dependency
manifests, `EXPOSE`/`--port` conventions, model-reference patterns) rather
than special-casing any one framework or provider. The same engine covers
custom scripts, ComfyUI-style workflow projects, vLLM/serverless-style
endpoints, LoRA training repos, and RunPod-style handler jobs.

Output:

```
Workload:    endpoint
Confidence:  high

Detected command:        python server.py
Detected requirements:   requirements.txt
Detected inputs:         none found
Detected outputs:        none found
Detected models/assets:  none found
Detected ports:          8000
Estimated VRAM:          24+ GB
Estimated runtime:       until stopped (endpoint)

Why: listens on port 8000; entry point: server.py; dependency manifest: requirements.txt

Suggested Badgr command:
  badgr run . --cmd "python server.py" --max-cost 5
```

`Confidence` is `high`/`medium`/`low` based on how many corroborating
signals were found. At `low` confidence, `Detected command` is empty and
`badgr run .` will ask for a command instead of guessing.

---

### `badgr doctor`

Read-only diagnosis for GPU workload failures — checks GPU visibility,
PyTorch/CUDA, disk/cache, model VRAM fit, vLLM logs, ComfyUI workflows, and
endpoint health, then prints a verdict, likely cause, evidence, and a
suggested fix. Never mutates the machine, never requires login. See
[`docs/gpu-doctor.md`](gpu-doctor.md) for full details.

```bash
badgr doctor
badgr doctor --model Qwen/Qwen2.5-7B-Instruct --serve
badgr doctor --model meta-llama/Llama-3.1-70B-Instruct-AWQ --serve --gpu-count 2
badgr doctor --logs ./vllm.log
badgr doctor --json
```

---

### `badgr run <command>`

Run a one-off GPU job. Streams logs until the job completes.

```bash
badgr run python train.py
badgr run python train.py --gpu A100 --max-runtime 60 --max-cost 5
badgr run python train.py --tier 2
badgr run python train.py --detach
```

**Running a local project (`badgr run .`)**

```bash
badgr run . --max-cost 5 --save my-job
```

When the source is a local path, Badgr runs the same detection as
`badgr detect .` before provisioning anything:

- If a command is detected with `medium`/`high` confidence, it's used
  automatically (equivalent to passing `--cmd`) — pass `--cmd` yourself to
  override it.
- Detected `outputs/` and `checkpoints/` directories fill in `--output` /
  `--checkpoint` when those flags aren't passed explicitly.
- If no command could be detected and the shell is interactive, Badgr asks
  for exactly the missing essentials — which command to run, and (if not
  already set) the max cost — instead of failing outright. In a
  non-interactive shell (CI, scripts), it still requires `--cmd` explicitly.
- Advanced users can always pass `--cmd`, `--image`, `--env`, `--output`,
  `--checkpoint` etc. directly to skip detection entirely.

Once a run completes successfully, `--save <name>` stores the resolved
command/image/env as a reusable workload — rerun it later without repeating
detection:

```bash
badgr workload run my-job
```

| Flag | Default | Description |
|------|---------|-------------|
| `--gpu <type>` | auto | Exact GPU type (e.g. `A100`, `L40S`, `H100`) — for workloads that need specific hardware |
| `--gpu-memory <size>` | — | Minimum GPU VRAM (e.g. `24GB`) — Badgr picks any GPU that satisfies it instead of pinning a model. Alias for `--min-vram` (accepts a bare number, GB assumed); `--gpu-memory` accepts a unit suffix (`24GB`, `24576MB`) |
| `--cpu <cores>` | — | Minimum CPU cores |
| `--memory <size>` | — | Minimum RAM (e.g. `64GB`, `65536MB`) |
| `--no-gpu` | off | Run on a CPU-only VM — no GPU is provisioned. Conflicts with `--gpu`/`--gpu-memory`/`--min-vram`. `badgr run` provisions a GPU by default even with no `--gpu` flag (unchanged existing default) — `--no-gpu` is the explicit opt-out |
| `--tier 1` | default | Managed provider routing |
| `--tier 2` | — | Marketplace provider routing, lower-cost options |
| `--smoke` | off | Local/dev test run: cheapest compatible provider across all permitted tiers. Default caps of $0.25 max cost and 10-minute max runtime apply unless overridden with explicit `--max-cost`/`--max-runtime`. Always enforced regardless of overrides: one provisioning attempt, mandatory teardown (rejects `--detach`), no persistent storage (rejects `--workspace`). Same as `BADGR_DEV_CHEAPEST=1` in the environment. An explicit `--tier` overrides `--smoke`'s routing and caps entirely |
| `--image <image>` | `python:3.11-slim` | Docker image |
| `--count <n>` | `1` | Number of GPUs |
| `--region US\|EU\|AU` | — | Region preference |
| `--max-price <$/hr>` | — | Hard spend cap per GPU-hour |
| `--max-runtime <min>` | — | Auto-stop after N minutes |
| `--idempotency-key <key>` | — | Re-submitting the same key returns the existing job instead of starting a second billable run. Different keys create independent jobs. `--name` is naming only and is not an idempotency key |
| `--max-cost <$>` | — | Auto-stop when total spend hits this amount |
| `--detach` | off | Return immediately without streaming logs |
| `--save <name>` | — | Save this run as a named workload after completion |
| `--workspace <name-or-id>` | — | Link this run to a workspace (name or `ws_` ID) |
| `--output <path>` | — | Passed to the container as `BADGR_OUTPUT_DIR`; a convention for where it should write outputs it wants preserved |
| `--checkpoint <path>` | — | Passed to the container as `BADGR_CHECKPOINT_DIR`; a convention for where it should write resumable checkpoints |
| `--retry-safe` | off | Passed to the container as `BADGR_RETRY_SAFE=1` — tells a cooperating script it's safe to re-run from scratch (e.g. it checkpoints/dedupes internally) |
| `--resume-cmd "<cmd>"` | — | Purely client-side: printed back to you if the job fails, so you have the exact command to resume from a checkpoint |

Badgr doesn't itself checkpoint or resume anything — these four flags are a
convention for your own container/script to read `BADGR_OUTPUT_DIR` /
`BADGR_CHECKPOINT_DIR` and act on them; Badgr just wires the directories
through and echoes `--resume-cmd` back on failure so you don't have to dig it
out of your shell history.

**Four ways to describe compute requirements**, in order of how much you
need to know about the hardware:

```bash
badgr run . --no-gpu --cpu 16 --memory 64GB    # explicit CPU-only job — no GPU provisioned
badgr run . --gpu-memory 24GB                  # any GPU with at least 24GB VRAM
badgr run . --gpu A100 --count 4               # exact hardware, for workloads that need it
badgr run . --cpu 16 --memory 64GB             # CPU/RAM floor, alongside a GPU (default: auto)
```

`badgr run .` with no `--gpu`/`--no-gpu` flag at all still provisions a GPU
(`gpu: auto`) — that default is unchanged. `--no-gpu` is the explicit way to
get a CPU-only job; `--cpu`/`--memory` alone (no `--no-gpu`) add a resource
floor on top of whatever GPU gets picked, they don't remove the GPU.

The goal at this stage is successful execution on a compatible machine, not
perfect placement — `--gpu-memory`/`--cpu`/`--memory`/`--no-gpu` are floors Badgr
matches against, not a request for the cheapest or fastest option.

---

### `badgr provider`

Explicit, standalone credential setup for the bring-your-own-provider workloads (`claude`, `codex`, `opencode`, `commandcode`) — but you don't have to run this yourself first: `badgr launch claude|codex|opencode|commandcode "<task>"` prompts inline for the same credential the moment it's actually needed, if one isn't stored yet (see below). Not needed for `cline` or `playwright`.

```bash
badgr provider add anthropic          # prompts for the key interactively
badgr provider add anthropic --key sk-... # non-interactive (CI, scripts)
badgr provider list                  # list connected providers
badgr provider remove anthropic       # forget the stored key
```

The legacy `badgr connect <provider>` and `badgr connect list` forms still work. For devices and private compute, see [Badgr Connect](badgr-connect.md).

Supported providers today: `anthropic` (`ANTHROPIC_API_KEY`), `openai` (`OPENAI_API_KEY`), `commandcode` (`COMMAND_CODE_API_KEY`). Stored in `~/.badgr/credentials.json` with owner-only file permissions (`chmod 600`) — **this is a local file, not the platform's OS keychain** (macOS Keychain / libsecret / Windows Credential Manager); that would need a native module this CLI doesn't depend on yet. `badgr launch claude|codex|opencode|commandcode "<task>"` reads the stored key and injects it as an `--env` var automatically; an explicit `--env ANTHROPIC_API_KEY=...`/`--env OPENAI_API_KEY=...` on the command line always takes precedence over the stored one. The credential value is never printed — CLI output redacts secret-shaped `--env` values whether they came from `badgr provider add`, an inline launch-time prompt, or were typed explicitly.

Files: `packages/badgr-cli/src/credentials.js`, `packages/badgr-cli/src/commands/connect.js`.

---

`badgr launch` never runs on a connected node. Every form refuses it and launches nothing, except an app launch naming where to run (`--target local` or `--target cloud`); use `badgr run` or `badgr serve` with `--target <node>`. `run` and `serve` also refuse a `--target` with no name instead of using cloud capacity. `badgr node list --json` prints your nodes' names and state for Badgr Local.

### `badgr launch cline|claude|codex|opencode|commandcode|playwright "<task>"` — coding/testing workload shorthand

The frictionless Phase 1 entry point: no source, no `--`, no image name, and no `--max-cost` required. Image and command are resolved automatically; the source always defaults to `.` (the current directory).

```bash
badgr launch cline "Fix the checkout bug"      # → cline task 'Fix the checkout bug' on badgr-agent-cline — Badgr-hosted model, no credential at all
badgr launch claude "Fix the checkout bug"     # → claude -p 'Fix the checkout bug' on badgr-agent-claude — prompts inline for an Anthropic key if not connected
badgr launch codex "Write tests"               # → codex exec 'Write tests' on badgr-agent-codex — prompts inline for an OpenAI key if not connected
badgr launch opencode "Write tests"            # → opencode run 'Write tests' on badgr-agent-opencode — prompts inline for an OpenAI key if not connected
badgr launch commandcode "Write tests"         # → cmd -p 'Write tests' on badgr-agent-commandcode — prompts inline for a Command Code key if not connected
badgr launch playwright "Test the checkout flow"  # → npx playwright test on badgr-agent-playwright — no credential; task is a display label only
```

- **`cline`** is the Badgr-native default: Badgr mints a short-lived, job-scoped credential pointing at its own OpenAI-compatible coding-model endpoint and injects it into the worker — no Anthropic/OpenAI account required. **Unverified:** the exact Cline CLI invocation (`cline task "<task>"`) is a best-effort guess; there is no network access in this sandbox to confirm the real headless CLI's subcommand/flags, and no existing Cline harness exists in this repo. Confirm before relying on this in production.
- **`claude`**/**`codex`**/**`opencode`**/**`commandcode`** need the matching credential. If one isn't stored yet and the terminal is interactive, Badgr prompts for it right there (`Enter your Anthropic API key:`), stores it via the same mechanism as `badgr provider add`, and continues the same launch — no separate command-then-rerun needed. Non-interactive contexts (CI, no TTY) still hard-fail with `Run: badgr provider add <provider>`, since there's no one to prompt.
- **`playwright`** needs no credential at all. Its task string (if given) is a display label only — Playwright has no natural-language interface, so unlike the other three, the text does not change what command actually runs; `badgr launch playwright` (no task) is equally valid, and either way `npx playwright test` is what runs. `--artifacts playwright-report`/`--artifacts test-results` are declared automatically so `badgr artifacts <id>` retrieves the report without having to pass them by hand; an explicit `--artifacts <path>` overrides this default rather than adding to it.
- **`--check <command>` (alias for `--eval-command`/`--eval`) routes the shorthand into the agent Job API** (`POST /v1/jobs`, same path `badgr job` uses) instead of the plain CPU-VM run — tracked with a job_id, check result, and receipt. `--repo`/`--repository <url>` is only meaningful alongside `--check`/`--eval-command` (the Job API path resolves its own repo checkout); passing `--repo` without one of those is rejected before anything is provisioned, with a corrected example shown. `badgr launch claude --check "npm test" --repo https://github.com/org/repo "Fix the checkout bug"`.
- Only these six names are recognized as shorthand. `npm`, `python`, and anything else still work — just through the explicit form below, which is the advanced escape hatch for everything not in this list.
- `commandcode` has no `--provider` BYOK lane, unlike `cline`/`codex`/`opencode` — it's a single hosted account (own bundled model catalog), not an OpenAI/Anthropic-compatible endpoint. `badgr launch commandcode --provider ... ` hard-fails before provisioning.
- **Flags must come before the task, never after.** Once the task text starts (the first token that isn't a recognized Badgr flag), everything from there to the end is sent to the workload verbatim and is never reinterpreted as a flag — this is deliberate, so a task like `"Fix the --output bug"` reaches the agent whole instead of having `--output bug` silently stolen as a Badgr flag. If you put a flag (e.g. `--dry-run`) after the task by mistake, Badgr prints a non-blocking warning but still sends it to the agent as part of the task — put flags first: `badgr launch claude --max-cost 5 "Fix the checkout bug"`.
- Task strings (for `cline`/`claude`/`codex`/`opencode`/`commandcode`) are shell-quoted with the same escaping Python's `shlex.quote` uses, and the worker tokenizes with `shlex.split()` (not a naive `.split()`) — quotes, `$vars`, backticks, and newlines in the task all reach the agent unchanged. No shell ever evaluates the string, so this isn't a shell-injection surface, just correct tokenization.
- `--max-cost` defaults to **$2** when omitted (`DEFAULT_LAUNCH_MAX_COST` in `launch.js`), annotated as `(default — use --max-cost N to override)` so it's visibly a default. `--max-runtime` defaults to 60 minutes the same way.
- **VM class is auto-selected, deterministically, per workload — not a dynamic autosizing model.** `cline`/`claude`/`codex`/`opencode`/`commandcode` and the explicit form default to `small` (2 vCPU, 4 GB RAM); `playwright` defaults to `browser` (4 vCPU, 8 GB RAM — the class its preinstalled-Chromium image targets). Override with `--size small|medium|browser`; an unknown value is rejected before anything is provisioned. The selected class and its resources are shown in the dry-run/live banner (`VM class: small (2 vCPU, 4 GB RAM)`).
- **The Badgr rate is shown before provisioning, not after.** `badgr launch` calls `POST /v1/run/quote` (side-effect-free — no deployment created, nothing billed) right before `POST /v1/run`, so `Badgr rate: $0.13/hour` prints in the same banner as the VM class, ahead of the actual launch. That rate already has Badgr's markup applied server-side; the underlying provider cost and markup percentage are internal-only (`backend/deployment_service.py::resolve_cpu_pricing`, shared by the quote endpoint and actual provisioning so the two can't drift), never shown to the customer. The quote call is best-effort with a 5s timeout — if it fails, the launch still proceeds and the rate falls back to being shown once the deployment is created.
- Before the workload starts, Badgr installs the project's dependencies (`package-lock.json` → `npm ci`, `package.json` only → `npm install`, `yarn.lock`/`pnpm-lock.yaml` → `yarn`/`pnpm install --frozen-lockfile`, `requirements.txt` → `pip install -r requirements.txt`, `pyproject.toml`/`setup.py` → `pip install -e .`). **If dependency install fails, the workload never starts** — the run exits with a distinct code (`75`) and a `setup_failed`/`setup_error` marker in the patch summary, instead of running an agent or Playwright against a broken environment.
- `images/badgr-agent-cline`, `images/badgr-agent-opencode`, `images/badgr-agent-commandcode`, and `images/badgr-agent-playwright` are Dockerfiles in this repo — none has been built or pushed to a registry from this sandboxed session. The Playwright image installs `@playwright/test` and Chromium (with system deps) at *build* time specifically so a launch doesn't wait on that install, but browsers are cached under one pinned Playwright version — a project pinning a materially different version may still trigger a runtime reinstall for that mismatched build.

Files: `packages/badgr-cli/src/commands/launch.js` (`AGENT_WORKLOADS`, `DIRECT_WORKLOADS`, `parseWorkloadShorthandArgs`, `resolveMissingCredential`, `resolveVmSize`), `packages/badgr-cli/src/spec.js` (`VM_CLASSES`, `LAUNCH_VM_SIZES`, `vmClassForWorkload`), `packages/badgr-cli/src/commands/run.js` (`--size` flag, `vmClassLine`, the pre-launch `quoteRun()` call and its `Badgr rate:` line, with a post-creation fallback if the quote fails), `packages/badgr-cli/src/api.js` (`quoteRun`), `images/badgr-agent-cline/Dockerfile`, `images/badgr-agent-playwright/Dockerfile`, `images/badgr-job-runner/entrypoint.py` (`shlex.split`, dependency-install-failure classification, `npm ci` vs `npm install`), `backend/jobs_routes.py` (`_cline_model_token`, `is_cline_model_token_valid`), `backend/run_serve_routes.py` (`RunBody.size`, deterministic `BADGR_CPU_SIZE` default, `RunQuoteBody`/`POST /v1/run/quote`), `backend/deployment_service.py` (`resolve_cpu_pricing`/`VM_CLASS_RESOURCES` — the shared provider-cost/markup pricing pipeline used by both provisioning and the quote endpoint).

---

### `badgr launch <source> -- <command>` — advanced escape hatch

Launch your existing local command on a cloud CPU VM instead of a GPU — "close the laptop, come back to the result." `badgr run` stays a GPU-job command and is untouched by this; `badgr launch` is a separate top-level command. Use this form for `npm`, `python`, or any other command not in the six-workload shorthand above.

```bash
badgr launch . --max-cost 1 -- claude -p "Fix the checkout bug"
badgr launch . --max-cost 1 -- codex exec "Write tests"
badgr launch . --max-cost 1 -- python narrgo.py
badgr launch https://github.com/user/repo --max-cost 1 -- python narrgo.py

badgr status
badgr logs <id>
badgr pull <id>
badgr down <id>
```

(There is no `badgr shell <id>` command today — `commands/shell.js` is an unrelated, unwired stub and `badgr.js` has no `case 'shell'`. Running it prints "Unknown command: shell.")

**Flag order matters: every `badgr launch` flag must come before `--`.**
Everything after `--` is shell passthrough — passed to your command
verbatim, including anything that looks like a flag. `badgr launch . --
claude -p "fix" --max-cost 1` sends `--max-cost 1` to `claude`, not to
Badgr — no cap gets applied. Always write `badgr launch <source> [badgr
flags...] -- <command>`. A quoted `--cmd "<command>"` form is also
accepted for scripts where `--` is awkward — flag order doesn't matter
there since the whole command is one string:

```bash
badgr launch . --max-cost 1 --cmd 'codex exec "Write tests"'
```

Old flow vs new flow:

- Before: there was no CPU launch path in the CLI at all. The only way to run a terminal agent or arbitrary command on Badgr was a GPU job via `badgr run . --cmd "..." --image <custom-image>`, which provisioned a GPU even though the workload needed none.
- After: `badgr launch <source> -- <command>` uploads the source (local project or GitHub repo, same upload/fallback/receipts plumbing as `badgr run`), provisions a CPU VM instead of a GPU, and runs the exact command given. There is no `<agent>` positional, no `--agent`/`--prompt` flags, and no translation from an agent name into a hidden CLI invocation — Badgr runs commands, the user owns the agent.

New features:

- `badgr launch cline|claude|codex|opencode|commandcode "<task>"` shorthand — see the dedicated section above (this list was narrowed to three agents in one pass, dropping `opencode`/`playwright`/`npm`/`python` for lack of a real image, then `opencode` and `commandcode` re-added/added once each had one). Auto-selects image + command, defaults `--max-cost` to $2, and pulls credentials from `badgr provider add` (not needed for `cline`).
- `badgr provider add <provider>` stores an AI provider credential.
- `badgr launch <source> -- <command>` and the equivalent `--cmd "<command>"` quoted form.
- Detached by default (`--no-detach` to stream logs and wait instead) — the CPU VM keeps running after the CLI exits.
- `--gpu` is rejected on `launch` (CPU-only); use `badgr run` for GPU jobs.
- `badgr launch` warns when an `--env KEY=...` key looks secret-shaped (`API_KEY`, `SECRET`, `TOKEN`, `PASSWORD`, `PRIVATE_KEY`, `CREDENTIAL`) — passing provider keys this way can leave them in shell history and visible to `ps` on the local machine. This is a warning, not a block, since `--env` is currently the only way to get a key into a launch VM; dashboard-managed `--profile` secrets remain the planned fix (see below).
- `--artifacts <path>` (repeatable): capture extra output paths — e.g. a Playwright/Chromium run's `playwright-report/`, `test-results/`, screenshots, or `trace.zip` — as a downloadable artifact, retrieved with `badgr artifacts <id>`. Relative paths resolve against the workspace root. Merges with (doesn't replace) the cloud-agent patch-capture dir, so an agent run can declare both code changes and test artifacts.

Removed or changed features:

- The previous `badgr run <agent> "<task>"` positional syntax, its `AGENT_SPECS` agent-to-command translation, and `ensureAgentSecret()`'s local secret prompt have been removed from `run.js` — cloud-agent runs go through `badgr launch` now, and `badgr launch` never translates an agent name into a command.
- `badgr secrets set <KEY>` (`commands/secrets.js`) has been removed. Provider API keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENCODE_API_KEY`, etc.) are no longer stored via the CLI; `badgr login` only stores the Badgr API key. Dashboard-side secret storage and a `--profile <name>` flag to select which stored profile gets injected into a `launch` VM are a planned follow-up, not yet implemented — until then, pass provider keys explicitly with `--env KEY=value` (or bake them into a custom `--image`).

Files changed:

- `packages/badgr-cli/src/commands/launch.js` — new `badgr launch` command: parses `-- <command>`/`--cmd`, rejects `--gpu`, defaults to detached, and delegates to `runCommand(..., { isLaunch: true })`.
- `packages/badgr-cli/src/commands/run.js` — removed `AGENT_SPECS`/`isAgentRun`/`buildAgentRun`/`ensureAgentSecret`; `runCommand` now accepts an `opts.isLaunch` flag that forces `gpu: 'CPU'`, sends `compute: 'cpu'`, and adjusts banner/error text for the launch flow; added `--artifacts` flag parsing and `output_paths` in the request body.
- `packages/badgr-cli/src/commands/secrets.js` — deleted.
- `packages/badgr-cli/src/badgr.js` — help text and dispatch: added `case 'launch'`, `case 'task'`, `case 'artifacts'`, removed `case 'secrets'`.
- `backend/run_serve_routes.py` — added `output_paths: Optional[List[str]]` to `RunBody`, passed through to `_build_worker_command` as `extra_output_paths`.
- `backend/jobs_routes.py` — `_build_worker_command` now merges `extra_output_paths` with the cloud-agent patch dir into `BADGR_OUTPUT_PATHS_JSON` instead of one overwriting the other; relative paths are normalized against `/workspace`.
- `packages/badgr-cli/tests/launch.test.js`, `packages/badgr-cli/tests/run-lifecycle.test.js`, `packages/badgr-cli/tests/secrets.test.js`, `packages/badgr-cli/tests/commands.test.js`, `backend/test_launch_artifacts.py` — coverage for the new command and removed paths.

Not yet built (see `docs/badgr-cloud-phase1-2-checklist.md`):

- A unified CPU runtime image guaranteeing `claude`, `codex`, and `opencode` all present (today `images/badgr-agent-{claude,codex,opencode}` remain three separate single-CLI Dockerfiles).
- Dashboard-side provider-secret storage and the `--profile <name>` flag.

---

### `badgr launch <app>` and `badgr apps`: pinned open-source apps

```bash
badgr launch ollama                                   # picks local (free) or Badgr cloud for you
badgr apps list --available                           # no login, no network
badgr apps deploy ollama --target local
badgr apps deploy vllm --target cloud --model Qwen/Qwen2.5-7B-Instruct --max-cost 5
badgr apps list | info | status | logs | stop | start | down <app-id>
```

`badgr launch <app>` runs ComfyUI, OpenClaw, Hermes Agent, vLLM, Ollama, OpenHands or Open WebUI on your own Docker engine for free, or on Badgr cloud where the app supports it, when this computer cannot run it (price shown first; no paid switch without a terminal unless `--yes`). `badgr launch` treats the input as an app only when the first word is exactly an app id, no local file or folder has that name, and nothing else follows it. `badgr launch cline|claude|codex|opencode|commandcode|playwright "<task>"`, `badgr launch "<task>"` and `badgr launch <source> -- <command>` are agent and command launches and are unchanged. Cloud targets exist only where hosted Serve can really run the app (`badgr apps info <app>` says why not). Full reference: `docs/badgr-apps.md`.

### `badgr job <agent> "<instruction>" --check "<command>"`

Submits a bounded coding-agent job via `POST /v1/jobs` (`type: "agent"`) — the same unified Jobs API used for `custom.run`, `model.serve`, and every other job type, just with agent-specific env/cmd building and credential resolution added server-side. Tracked at `/jobs`, with a job_id, status, logs, output, cost, and time — not just a launch label.

```bash
badgr job cline "Run the Chromium tests and tell me what failed" --check "npm run test:chromium" --max-cost 1
badgr job claude-code "Fix the failing checkout test" --check "npm test" --max-cost 1
```

Requires `--check <command>` (aliases: `--eval`, `--eval-command`) — a shell command that verifies success; exit 0 means the job passed. Also accepts `--repo`, `--ref`, `--provider`, `--model`, `--max-cost`, `--max-runtime <seconds>`, `--dry-run`, `--detach`.

**`--max-runtime` is in seconds on `badgr job`** (unlike `badgr run`/`badgr launch`, where it is minutes). The banner prints the limit as `<n>s (<m> min)`, and a value under 60 prints a warning with the minutes-to-seconds conversion (`--max-runtime 15` is 15 seconds; use `900` for 15 minutes). `badgr launch <agent> --check <cmd> [--repo <url>]` (aliases: `--eval`, `--eval-command`) hands off into this same path — `--repo`/`--repository` on the launch shorthand is rejected with an actionable error if `--check`/`--eval-command` isn't also given, since it has no meaning on the plain CPU-VM run path.

---

### `badgr artifacts <id>`

Downloads and extracts non-patch output — whatever paths were declared with `--artifacts` on the originating `badgr launch`/`badgr run` (test reports, screenshots, trace files, etc.). `badgr pull` is for code changes (the git patch); `badgr artifacts` is for everything else a command produced.

```bash
badgr launch . --max-cost 2 --artifacts playwright-report --artifacts test-results \
  -- bash -c "npm ci && npx playwright install --with-deps chromium && npx playwright test"
badgr artifacts <id>
badgr artifacts <id> --output ./my-report
```

**Environment note:** the default runner image (`images/badgr-job-runner`) is
built on `python:3.11-slim` — it does not have Node.js, npm, or Playwright's
browser binaries preinstalled. A plain `badgr launch . -- npx playwright test`
will fail with "command not found" on a fresh CPU VM. Either install what you
need as part of the command itself (as in the example above — slower and
costs more per run, so size `--max-cost`/`--max-runtime` accordingly), or
build a custom image that layers Node/Playwright on top of
`ghcr.io/aibadgr/badgr-job-runner` (the same pattern `images/badgr-agent-claude`
uses for the `claude` CLI) and pass it with `--image`. A unified runtime
image with common tooling preinstalled is tracked as not-yet-built in
`docs/badgr-cloud-phase1-2-checklist.md`.

If no artifact was ever uploaded (no `--artifacts` paths declared, the command failed before producing any, or the run is still in progress), this prints a clear message rather than a stack trace. Artifacts share the same download endpoint and retention window as `badgr pull`'s patch artifact.

| Flag | Default | Description |
|------|---------|-------------|
| `--output <dir>` | `~/.badgr/artifacts/<id>` | Directory to extract the downloaded artifact into |

---

### `badgr serve <model>`

Deploy a model as an OpenAI-compatible endpoint. Waits for the endpoint to become healthy, then prints the URL.

```bash
badgr serve meta-llama/Llama-3.1-8B-Instruct
badgr serve meta-llama/Llama-3.1-70B-Instruct --gpu L40S --count 2
badgr serve meta-llama/Llama-3.1-8B-Instruct --tier 2
```

| Flag | Default | Description |
|------|---------|-------------|
| `--gpu <type>` | auto | GPU type (inferred from model size if omitted) |
| `--tier 1` | default | Managed provider routing |
| `--tier 2` | — | Marketplace provider routing, lower-cost options |
| `--count <n>` | `1` | Number of GPUs |
| `--region US\|EU\|AU` | — | Region preference |
| `--max-price <$/hr>` | — | Hard spend cap per GPU-hour |
| `--max-cost <$>` | — | Auto-terminate once accrued cost reaches this |
| `--idle-timeout <minutes>` | — | Auto-terminate once idle this long. Requires `badgr heartbeat <id>` on each real request (see below) — Badgr doesn't proxy your inference traffic, so it has no other signal that the endpoint is in use. |
| `--no-wait` | off | Skip endpoint health check, return immediately |
| `--health-path <path>` | auto-detected | Override the readiness path polled after the pod starts (only needed for unrecognized custom `--image` values) |
| `--dry-run` | off | Preview the resolved route, GPU, and planned config without provisioning anything — no deployment, no endpoint URL, no receipt, no billing |

`--dry-run` works with any `badgr serve` form (blessed alias, HF model ID, `--image`, or `--runtime llama.cpp`) and, unlike a real launch, does not require `--max-cost`/`--persistent` first — that check only applies once you're actually provisioning. It still needs a stored API key (`badgr login`), since existing behavior is to fail fast with a login hint in non-interactive contexts rather than open a browser.

```bash
badgr serve meta-llama/Llama-3.1-8B-Instruct --gpu L40S --max-cost 10 --dry-run
badgr serve --image runpod/worker-v1-vllm:v2.23.0 --gpu L40S --env MODEL_NAME=... --dry-run
```

**Per-endpoint API key**

vLLM model endpoints (`badgr serve <model>`, not `--image`/custom-runtime serves) get their own API key, generated at launch and printed exactly once:

```
API key:      bge_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
  Shown once — copy it now. This key is scoped to this endpoint only.
```

Badgr keeps an encrypted copy for you. `badgr key <id>` prints it (from this machine, or from the backend if it was not saved here), `badgr restart <id>` relaunches the endpoint keeping the same key, and `badgr key <id> --rotate` issues a new key by relaunching the service under a new deployment id and tearing the old one down. See `docs/serve-lifecycle.md`.

**Readiness — what "healthy" actually means**

A cloud GPU pod reporting `RUNNING` only means the infrastructure is up — the model
server inside (vLLM, ComfyUI, llama.cpp, etc.) can still take several minutes to
download and load the model before it actually answers requests. `badgr serve`
waits for the real app-level endpoint (e.g. `/v1/models` for vLLM) to return 200,
not just for the pod to start. This check happens **on the backend**, and the CLI
polls Badgr's own deployment status (`GET /deployments/{id}`) rather than hitting
the provider's pod URL directly.

`GET /deployments/{id}` exposes:

| Field | Meaning |
|-------|---------|
| `endpoint_ready` | `true` once the health check has actually returned 200 |
| `health_path` | The path being polled (`/v1/models`, `/health`, `/system_stats`, ...) |
| `last_health_status` | Last HTTP status code seen (or `-1` if the port is unreachable) |
| `readiness_reason` | `starting` \| `port_unreachable` \| `http_404` \| `http_error` \| `ready` \| `pod_exited` \| `readiness_timeout` |
| `fix_hint` | Human-readable suggestion once readiness stalls or fails |
| `failure_class` | Same failure taxonomy the productized `/v1/jobs` API uses (e.g. `image_pull_failed`, `port_unreachable`, `cuda_unavailable`, `out_of_memory`, `missing_custom_node`, `auth_failed`, `provider_timeout`) — set once the deployment fails |
| `next_action` | Human-readable next step for that failure class |

On failure, `badgr run`, `badgr serve`, and `badgr comfyui run` all print a `Class: <failure_class>` / `Next: <next_action>` pair from these fields — the same failure vocabulary the `/v1/jobs` job-lane API (comfy.batch, train.lora, etc.) already prints, so a stuck/failed launch reads the same way regardless of which API path the command used.

If the endpoint never becomes healthy within ~15 minutes of the pod coming up (or
the pod exits unexpectedly first), the deployment is torn down automatically and
marked `failed` with a `fix_hint` — you're never left polling a stuck 404 with no
explanation. Run `badgr logs <id>` for the same signal plus provider telemetry.

**Staged progress**

`badgr serve`, `badgr run`, and `badgr comfyui run` all print numbered stages so you always know
what's happening — no provider names, GPU/route internals, region, pod IDs,
or repeated identical lines, just progress. Example for `serve`:

```
[1/5] Finding a working route... done
[2/5] Starting runtime... done
[3/5] Loading model... 122s elapsed
      Status: still starting
      Estimated spend: ~$0.04
      Logs: badgr logs <deployment-id>
      Stop billing: badgr down <deployment-id>
[4/5] Checking endpoint health...
[5/5] Ready
```

`badgr run` follows the same pattern (`[1/5] Preparing upload...` is added
as an extra stage when running from a local path; direct commands and
GitHub URLs skip straight to "Finding a working route"):

```
[1/5] Preparing upload... done
[2/5] Finding a working route... done
[3/5] Starting runtime... done
[4/5] Running command... 34s elapsed
      Status: running
      Estimated spend: ~$0.01
      Logs: badgr logs <job-id>
      Stop billing: badgr down <job-id>
[5/5] Complete
```

`badgr comfyui run` follows the same skeleton with its own stage count
(no separate "loading model" stage — health-checking `/system_stats` covers
both model load and server startup):

```
[1/4] Finding a working route... done
[2/4] Starting runtime... done
[3/4] Checking health... 130s elapsed
      Status: starting
      Estimated spend: ~$0.03
      Logs: badgr logs <deployment-id>
      Stop billing: badgr down <deployment-id>
[4/4] Ready
```

`badgr comfyui batch` (the productized batch API) uses the same shared
stage/health/progress contract, but polls `GET /v1/jobs/{id}` instead of
`GET /v1/deployments/{id}`, so its per-tick line also carries the batch's
own progress counter, e.g. `[Generating images]  3/10 images  ... Latest:
Generated image 3 of 10`.

While a stage is in progress, a status block redraws itself in place (never
appends duplicate lines) showing elapsed time, a status word (`still
starting`/`stuck` for `serve`; `running`/`no logs yet`/`stuck` for `run`),
**estimated** spend so far (never presented as a final/confirmed number while
the job is still billing), and the exact `badgr logs <id>` / `badgr down <id>`
commands. `stuck` appears once a stage's readiness signal (or heartbeat) hasn't
changed for ~90s, so a silent stall never looks identical to normal progress.

On any terminal outcome — success, failure, or a `--max-cost`/`--max-runtime`
cap — the closing block always states: the exit code (once known), whether
teardown succeeded, whether billing stopped, the job/deployment ID, and the
exact `badgr receipts <id>` command to pull the receipt. On failure it also
prints `Class:`/`Next:` lines (see the `failure_class`/`next_action` fields
above).

If `badgr run` itself loses its own connection to the API for too long (a
CLI-side network gap, not a report from the backend), it stops watching but
never tears the deployment down or reports it as failed — the server-side
job may still be running fine. Instead it prints a "may still be running"
notice with the deployment ID and the exact `badgr status`/`badgr
logs`/`badgr down` commands to check or stop it yourself.

**Using the endpoint with an OpenAI client:**

```python
from openai import OpenAI

client = OpenAI(base_url="<endpoint url>", api_key="<the endpoint's API key printed above>")
client.chat.completions.create(model="<model>", messages=[...])
```

---

### `badgr serve openwebui`

Serve Open WebUI — a chat UI that connects to a model endpoint, usually vLLM. Reuses a running vLLM endpoint for the model if one exists, or launches one first via the same `badgr serve <model>` path, then wires Open WebUI to it automatically.

```bash
badgr serve openwebui --model qwen-7b --max-cost 10
badgr serve openwebui --connect https://existing-endpoint.example.com/v1 --max-cost 10
```

- `--model <alias-or-hf-id>` — which model to connect to (defaults to `qwen-7b`). If a matching vLLM endpoint is already running, it's reused; otherwise one is launched first, then Open WebUI is wired to it via `OPENAI_API_BASE_URL` / `OPENAI_API_KEY` — no manual env wiring needed. An explicit `--env OPENAI_API_BASE_URL=...` always overrides the auto-wired value.
- `--connect <url>` — skip vLLM discovery/launch entirely and point Open WebUI at any existing OpenAI-compatible endpoint. No model is provisioned in this mode.
- All other flags (`--gpu`, `--max-cost`, `--persistent`, `--env`, …) apply to the Open WebUI deployment itself.

**Two separate bills when vLLM is auto-launched.** If no matching vLLM endpoint is running, `--max-cost`/`--persistent` are reused for that auto-launched vLLM deployment too — it is a second, independently billed deployment with its own cap of the same size, not a shared budget. The CLI prints the total possible spend across both before launching. If Open WebUI then fails to start, the vLLM endpoint it was connecting to is left running (it may still be useful on its own) and the CLI prints the exact `badgr down <id>` command to stop it.

Health check: `/health`. Chat history and settings persist only for the life of the deployment.

---

### `badgr secrets set <KEY>` (removed)

This command no longer exists. Provider API keys are not managed through the CLI — `badgr login` only stores your Badgr API key. Pass provider keys to a `badgr launch`/`badgr run` job explicitly with `--env KEY=value`, or bake them into a custom `--image`. Dashboard-managed provider-secret profiles (selected via a future `--profile <name>` flag) are planned but not yet implemented — see `docs/badgr-cloud-phase1-2-checklist.md`.

---


---

### `badgr pull <id>`

Safely retrieve cloud-agent changes. Agent runs upload a patch artifact when they finish. `badgr pull` downloads that patch, checks whether local edits touch the same files, and refuses to overwrite conflicts by default.

```bash
badgr pull dep-abc123
badgr pull dep-abc123 --diff-only
badgr pull dep-abc123 --branch
```

- Clean local files: applies the patch and prints changed files.
- Conflicting local edits: does not modify the worktree; use `--diff-only` to inspect or `--branch` to apply on a new local branch.
- No code changes to pull (e.g. a test/eval command that only produced logs or `--artifacts` output, nothing patch-worthy): prints an informational message and points to `badgr artifacts <id>` instead of erroring.

**Bug fix (found via expanded test coverage):** conflict detection parses `git status --porcelain` output, whose format is a fixed-width 3-character prefix (2 status chars, often a literal leading space, + 1 separator space) before the filename. `localChangedFiles()` previously called `.trim()` on each line before slicing those 3 characters off — for the common case of an unstaged modification (` M file.js`), that trim ate the leading status space and shifted the slice, corrupting the reported filename (` M src/checkout.ts` → `rc/checkout.ts` instead of `src/checkout.ts`). This meant conflict detection could silently miss a real conflict for unstaged changes. Fixed to strip only a trailing `\r`, never the fixed-width prefix — see `localChangedFiles` in `packages/badgr-cli/src/commands/pull.js` and its direct unit tests in `packages/badgr-cli/tests/pull.test.js`.

### `badgr status`

Show all running deployments, their IDs, and current billing status.

```bash
badgr status
```

---

### `badgr logs <id>`

Stream logs for a running job or endpoint.

```bash
badgr logs dep-abc123
badgr logs dep-abc123 --follow
```

| Flag | Description |
|------|-------------|
| `--follow`, `-f` | Live log streaming |

For endpoint deployments, output includes the readiness fields (`endpoint_ready`,
`health_path`, `last_health_status`, `readiness_reason`) and a `fix_hint` line when
readiness has stalled or failed. Note: RunPod's API does not expose container
stdout, so for cloud-managed providers this is inferred from health-check results
and provider telemetry (pod status, CPU/GPU utilization) rather than a literal log
tail — managed-provider finite jobs (`badgr run`) get their real captured
stdout/stderr appended once the job completes. For a job running on your own
connected node (`badgr node connect`), real workload stdout/stderr is included
directly, both while the job is still running and after it finishes — no
`--output` flag required.

If `badgr serve` failed to provision, `badgr logs <id>` also includes a
"Could not start endpoint" block: one normalized, customer-safe reason per
route actually attempted (`capacity_unavailable`, `quota_unavailable`,
`compatibility_failed`, `provisioning_failed`, `runtime_failed`,
`startup_timeout`) plus an aggregate result (e.g. `CAPACITY_EXHAUSTED` when
every attempt was capacity/quota-related), attempt count, spend, and
teardown state — never a provider/vendor name, instance type, offer ID, or
other internal routing detail. `badgr serve`'s own immediate failure output
shows the same block right away, without needing a separate `badgr logs` call.

---

### `badgr down <id>`

Stop a deployment and end billing immediately.

```bash
badgr down dep-abc123
```

An agent job id (`job_*`) is cancelled through the Jobs API (`POST /v1/jobs/{id}/cancel`), which tears the job's compute down and settles credits: `badgr down job_abc123`. A deployment id (`dep-*`) keeps the deployment route because it prints the billing summary that route returns.

---

### `badgr restart <id>`

Tear down the current pod and relaunch an endpoint with the same config (GPU, model, price/cost caps, endpoint API key).

```bash
badgr restart dep-abc123
```

Returns a *new* deployment ID and endpoint URL — the old pod's IP is gone, so update any client pointed at it. The endpoint API key is unchanged, so callers holding it don't need a new one.

A restart replays the endpoint's stored launch spec exactly (port, served model, key, startup window, mounts and so on). An endpoint launched before specs were stored cannot be replayed exactly, so `badgr restart` and `badgr rerun` refuse it with "predates persisted Serve specs" instead of guessing; relaunch it with `badgr serve`. If the relaunch call outlasts the CLI's wait, the CLI adopts the new deployment and says it is still starting.

---

### `badgr rerun <id>`

Replay a *previous* job or endpoint with its exact original spec — same image, command, env vars, GPU, and cost/runtime caps.

```bash
badgr rerun dep-abc123
```

Unlike `badgr restart` (endpoints only, tears down the source pod), `rerun` works for one-off jobs too, never tears down or requires the source deployment to still exist in a running state, and always creates a brand-new deployment. Useful for exact-replay of a past run — e.g. re-running a training job or batch workflow that already worked, without re-specifying every flag. The response's `rerun_of` field points back to the original deployment ID.

---

### `badgr batch run <workload.yml>`

Generic containerized batch-job runner. Point it at a `workload.yml` and it
provisions a GPU, runs your own container image, streams logs, enforces
cost/runtime caps, captures declared output artifacts, and writes a receipt —
the same primitives `badgr run`/`train`/`transcribe`/`embed` use, extended
with artifact capture and metric comparison. Unlike `badgr run`, it launches
your custom image directly instead of substituting the generic job-runner
image.

```bash
badgr batch run workload.yml       # provisions, streams logs, enforces caps, captures artifacts, writes a receipt
badgr batch status <run_id>        # status, failure reason, cost, provider, teardown
badgr batch logs <run_id>          # delegates to the existing `badgr logs`
badgr batch artifacts <run_id>     # download + extract declared output paths
badgr batch receipt <run_id>       # full receipt: workload, image, runtime, cost, provider, status, artifacts, teardown
badgr batch compare <a> <b>        # success_metric delta + regression/improvement call
```

`workload.yml` declares an arbitrary image + command, named input/output
paths, and an optional `success_metric`. See `docs/badgr-batch.md` for the
full schema and old-vs-new flow.

#### `badgr batch run <workload.yml> --fan-out <dir>` — one program, many inputs

"Run the same program many times with different inputs" — batch inference,
render frames, Monte Carlo sweeps, parameter sweeps, robotics scenarios,
batch scoring, and dozens of superficially different verticals collapse
into this one pattern: one input file in, one deployment out, run in
parallel.

```bash
badgr batch run workload.yml --fan-out ./scenarios
badgr batch run workload.yml --fan-out ./scenarios --max-concurrency 10
badgr batch run workload.yml --fan-out ./scenarios --only s3.json,s7.json
```

Requirements: `workload.yml` must declare exactly one `inputs:` entry — the
container path is kept, but its local path is replaced per task with each
file directly inside `<dir>` (non-recursive). Before submitting anything,
Badgr prints how many tasks were found and the effective concurrency cap
(`Inputs dir: ./scenarios (100 task(s), max 5 concurrent)`) so the resource
footprint is visible before any deployment is created. It then submits one
`/run` deployment per file — never more than `--max-concurrency` (default
**5**) with an active, not-yet-terminal deployment at once — monitors each
independently (cost/runtime caps apply per task, not shared across the
fan-out), and prints one summary table keyed by input filename. Each task's
deployment also gets `BADGR_FANOUT_INPUT=<filename>` in its environment.

| Flag | Default | Description |
|------|---------|-------------|
| `--max-concurrency <n>` | 5 | Max deployments with an active, not-yet-terminal task at once. Rejected before submission if not a positive integer — fan-out never submits an unbounded number of deployments by default. |
| `--only <f1,f2,...>` | — | Restrict the fan-out to specific filenames instead of every file in `<dir>` — pair with the rerun command printed on a failed run (below) to retry just the tasks that didn't succeed. |

Exits non-zero if any task fails to submit or does not succeed — a failed
run prints exactly which input files failed and a ready-to-copy rerun
command using `--only`:

```text
✗ Fan-out incomplete (8/10 task(s) succeeded)

Rerun only the failed task(s):
  badgr batch run workload.yml --fan-out ./scenarios --only s3.json,s7.json
```

This is the same submit → monitor → summarize loop `badgr sbatch --array`
uses for Slurm job arrays (`src/fanout.js`) — two entry points into one
fan-out primitive, not two implementations of it. Same concurrency cap, same
rules, same code.

---

### `badgr sbatch <job.slurm>`

Run an existing Slurm batch script without rewriting it. Translates the
common 20% of `#SBATCH` directives into the same `/run` request `badgr
batch run` submits — this is another entry point into the existing
execution path, not a new one.

```bash
badgr sbatch job.slurm              # parse + submit, stream to completion
badgr sbatch job.slurm --dry-run    # parse only, print the translated plan, no GPU touched
badgr sbatch job.slurm --image myorg/hpc:latest --max-cost 5 --max-runtime 120
badgr sbatch array_job.slurm --max-concurrency 10   # cap array-task concurrency (default: 5)
```

Supported directives: `--job-name`, `--cpus-per-task`, `--mem` /
`--mem-per-cpu`, `--gres=gpu:[type:]N` / `--gpus`, `--time`, `--array`
(ranges, steps, and comma lists — e.g. `1-100`, `1-100:5`, `1,3,5-8`),
`--export`. Anything else (`--partition`, `--qos`, `--account`,
`--mail-user`, ...) is parsed but ignored, and printed as a warning —
those flags have no meaning for a single-provider GPU marketplace.

`--array` fans out into one deployment per task index — never more than
`--max-concurrency` (default **5**) with an active task at once — each with
`SLURM_ARRAY_TASK_ID`/`SLURM_ARRAY_JOB_ID` set in its environment the way a
real Slurm array would, monitored independently, then summarized as one job.
A task that fails to submit is reported separately and doesn't prevent the
rest of the array from running or being reported.

---

### `badgr heartbeat <id>`

Reset an endpoint's idle-timeout clock (only relevant if it was launched with `badgr serve --idle-timeout <minutes>`).

```bash
badgr heartbeat dep-abc123
```

Badgr doesn't sit in the inference data path, so it can't observe real request traffic on its own — call this on each real request (or wire it into your own client) or the endpoint auto-stops once idle past the configured timeout, even while still reachable.

---

### `badgr receipts [id]`

Show cost history. Pass an ID to fetch a single receipt.

```bash
badgr receipts
badgr receipts dep-abc123
```

---

### `badgr capacity`

Check what GPU capacity is available right now.

```bash
badgr capacity
badgr capacity --gpu A100
badgr capacity --gpu L40S --region US
```

| Flag | Description |
|------|-------------|
| `--gpu <type>` | Check a specific GPU type |
| `--region US\|EU\|AU` | Filter by region |
| `--max-price <$/hr>` | Filter by max price |

---

### `badgr models`

List available models that can be served.

```bash
badgr models
```

---

### `badgr test`

Run an end-to-end smoke test: provision a GPU → run a job → tear down.

```bash
badgr test
badgr test --provider tier1    # test tier 1 explicitly
badgr test --provider tier2    # test tier 2
```

---

### `badgr config`

Show the current API config (key is truncated for safety).

```bash
badgr config
```

---

## Shortcuts

Wrappers around `run` / `serve` for common workloads. Same flags as their underlying command unless noted.

### `badgr comfyui run <workflow.json>`

Launch ComfyUI with a workflow file, wait for it to become healthy, and return the endpoint URL.

```bash
badgr comfyui run workflow.json --max-cost 10
badgr comfyui run workflow.json --gpu RTX_4090 --region US --max-cost 5
badgr comfyui run workflow.json --persistent
badgr comfyui run workflow.json --target my-gpu --max-cost 5
```

Requires either `--max-cost` or `--persistent` to prevent runaway billing.

| Flag | Default | Description |
|------|---------|-------------|
| `--target <node>` | — | Run on your own connected node (`badgr node connect`) instead of Badgr-rented cloud capacity. Same name/`node_…`-id resolution as `badgr run`/`badgr serve`. |
| `--gpu <type>` | auto (16+ GB VRAM) | GPU type override |
| `--max-cost <$>` | — | Auto-stop when total spend hits this amount |
| `--max-price <$/hr>` | — | Hard spend cap per GPU-hour |
| `--tier 1\|2` | 1 | Provider tier |
| `--region US\|EU\|AU` | — | Region preference |
| `--check-nodes <n1,n2>` | — | Verify custom nodes are installed after startup |
| `--no-wait` | off | Skip health check, return immediately |
| `--persistent` | off | Run until manually stopped (no auto-stop) |
| `--env KEY=VALUE` | — | Environment variable (repeatable) |
| `--yes` / `-y` | off | Skip duplicate-deployment warning |
| `--dry-run` | off | Preview the workflow, GPU, and cost without provisioning anything — no deployment, no URL, no receipt, no billing. Works without `--max-cost`/`--persistent`. |

---

### `badgr train <config.yaml>`

Run a LoRA / fine-tuning job on GPU. Auto-detects framework (axolotl, unsloth, trl) from the config file. Streams logs until completion.

```bash
badgr train config.yaml
badgr train config.yaml --gpu A100 --max-runtime 240 --max-cost 20
badgr train config.yaml --framework unsloth --env HF_TOKEN=$HF_TOKEN
```

| Flag | Default | Description |
|------|---------|-------------|
| `--gpu <type>` | auto (40+ GB VRAM preferred) | GPU type override |
| `--max-runtime <min>` | 120 | Auto-stop after N minutes |
| `--max-cost <$>` | — | Auto-stop when total spend hits this amount |
| `--max-price <$/hr>` | — | Hard spend cap per GPU-hour |
| `--tier 1\|2` | 1 | Provider tier |
| `--region US\|EU\|AU` | — | Region preference |
| `--framework <name>` | auto-detect | Force framework: `axolotl`, `unsloth`, `trl` |
| `--env KEY=VALUE` | — | Environment variable (repeatable) |
| `--detach` | off | Launch and return immediately, don't stream logs |

---

### `badgr train lora`

Productized LoRA training — a preset + dataset, no Axolotl config file needed. Runs via the `/v1/jobs` API (`train.lora`).

```bash
badgr train lora --base-model mistralai/Mistral-7B-v0.1 --dataset ./train.jsonl --preset small --max-cost 20
badgr train lora --base-model ... --dataset ./train.jsonl --max-cost 20 --resume https://.../checkpoint.tar.gz
badgr train lora --base-model ... --dataset ./train.jsonl --max-cost 20 --dry-run
```

| Flag | Default | Description |
|------|---------|-------------|
| `--base-model <id>` | required | Hugging Face model ID |
| `--dataset <path\|url>` | one dataset source required | Local `.jsonl` file (uploaded first), a direct URL, or `s3://` |
| `--file-id <id>` | — | Reuse a Badgr upload ID instead of `--dataset` |
| `--preset small\|medium` | small | Rank/epoch preset (mirrors `LORA_PRESETS` server-side) |
| `--gpu-type <type>` | preset default | Override the preset's GPU |
| `--resume <checkpoint-url>` | — | Continue training from a prior job's `checkpoint_url` instead of the base model |
| `--max-cost <$>` | required (unless `--dry-run`) | Auto-stop when total spend hits this amount |
| `--max-runtime <min>` | 240 | Auto-stop after N minutes |
| `--tier 1\|2` | — | Provider tier |
| `--dry-run` | off | Preview the job (preset, GPU, cost) without uploading or provisioning |

**Local `.jsonl` datasets:**
- Validated before upload — a malformed line or an empty file is rejected immediately, so a bad dataset never reaches a provisioned GPU.
- Content-hashed and cached (`~/.badgr/upload-cache.json`) — rerunning `train lora` against an unchanged dataset file reuses the prior upload instead of re-uploading it.

Adapter and checkpoint URLs are printed on completion; pass the checkpoint URL to `--resume` on a follow-up run to continue training instead of restarting from the base model.

---

### `badgr transcribe <audio>`

Transcribe audio using Whisper on GPU. Accepts a public URL, S3/GCS URI, or a local file under 50 MB. Transcript streams in logs and is printed to stdout.

```bash
badgr transcribe recording.mp3
badgr transcribe s3://my-bucket/meeting.mp3 --max-cost 2
badgr transcribe https://example.com/lecture.mp4 --model large-v3 --language en
```

| Flag | Default | Description |
|------|---------|-------------|
| `--model <name>` | `large-v3` | Whisper model |
| `--gpu <type>` | auto (8+ GB VRAM) | GPU type override |
| `--language <code>` | — | Language hint (e.g. `en`, `fr`) |
| `--output <format>` | — | Output format (e.g. `srt`, `vtt`, `txt`) |
| `--max-runtime <min>` | 30 | Auto-stop after N minutes |
| `--max-cost <$>` | — | Auto-stop when total spend hits this amount |
| `--max-price <$/hr>` | — | Hard spend cap per GPU-hour |
| `--tier 1\|2` | 1 | Provider tier |
| `--region US\|EU\|AU` | — | Region preference |
| `--env KEY=VALUE` | — | Environment variable (repeatable) |
| `--detach` | off | Launch and return immediately, don't stream logs |
| `--dry-run` | off | Preview the model, GPU, and cost without provisioning anything — no deployment, no receipt, no billing |

---

### `badgr embed <model> <input>`

Generate text embeddings on GPU using vLLM. Accepts a public URL, S3/GCS URI, or a local text file under 10 MB. Outputs JSONL to stdout.

```bash
badgr embed BAAI/bge-large-en-v1.5 documents.txt --max-cost 2
badgr embed BAAI/bge-large-en-v1.5 s3://bucket/corpus.jsonl
badgr embed documents.txt   # uses default model (BAAI/bge-large-en-v1.5)
```

| Flag | Default | Description |
|------|---------|-------------|
| `--gpu <type>` | auto (8+ GB VRAM) | GPU type override |
| `--batch-size <n>` | — | Embedding batch size |
| `--max-runtime <min>` | 30 | Auto-stop after N minutes |
| `--max-cost <$>` | — | Auto-stop when total spend hits this amount |
| `--max-price <$/hr>` | — | Hard spend cap per GPU-hour |
| `--tier 1\|2` | 1 | Provider tier |
| `--region US\|EU\|AU` | — | Region preference |
| `--env KEY=VALUE` | — | Environment variable (repeatable) |
| `--detach` | off | Launch and return immediately, don't stream logs |
| `--dry-run` | off | Preview the model, GPU, and cost without provisioning anything — no deployment, no receipt, no billing |

---

### `badgr workload`

Manage saved workloads. A workload is a named, reusable job configuration that tracks run history, success rate, avg cost, and known-good GPU/provider routes.

```bash
badgr workload list                          # list all saved workloads (default 20)
badgr workload list 50                       # list up to 50
badgr workload info <name-or-id>             # detailed stats, route history, recent jobs
badgr workload run <name-or-id>              # re-run with saved defaults
badgr workload run <name-or-id> --max-cost 5
badgr workload run <name-or-id> --max-runtime 60
badgr workload run <name-or-id> --set KEY=VALUE
badgr workload delete <name-or-id>          # remove a saved workload
```

Workloads are created by passing `--save <name>` to `badgr run`. The scheduler automatically skips provider/GPU combinations that previously failed for this workload.

| Subcommand | Description |
|------------|-------------|
| `list [n]` | List saved workloads, optional count |
| `info <name>` | Show stats, recommended route, bad routes, recent jobs |
| `run <name>` | Submit a new job using the workload's saved config |
| `delete <name>` | Delete the workload record (does not affect past jobs) |

`run` flags:

| Flag | Description |
|------|-------------|
| `--max-cost <$>` | Override default max cost for this run |
| `--max-runtime <min>` | Override default max runtime for this run |
| `--set KEY=VALUE` | Override a config key (repeatable) |

---

### `badgr notebook`

A private GPU Jupyter notebook with storage that stays between sessions. It is a hosted Serve (`POST /v1/serve`) with `persistent_storage_gb`, so spend limits, credit reservation, receipts and `badgr down` are the existing ones.

```bash
badgr notebook start --storage 10 --max-hours 4 --max-cost 6   # shows GPU, spend limit, storage and balance, then asks
badgr notebook open <deployment-id>                              # same link, same running session
# Storage is 10 GB or more.
badgr notebook start --run "python train.py" --storage 20 --max-hours 4 --max-cost 8   # training that does not need the browser
# Bring data: in a notebook terminal, download it onto /workspace (for example `wget <link>` or `pip install gdown && gdown <drive-link>`). Not yet tried at 10 GB.
badgr down <deployment-id>                                       # stops the GPU; the storage stays
```

| Flag | Default | Meaning |
|---|---|---|
| `--gpu <type>` | `AUTO` | Preferred NVIDIA GPU type. If none is free, another may be used within `--max-price`; the one you get is printed once it starts. |
| `--max-price <usd/hr>` | per GPU, else `2.50` | Hourly limit, sent to the server. No GPU billed above it is started, including a fallback. If nothing is free at that price, nothing starts. |
| `--storage <GB>` | `10` | Private storage mounted at `/workspace` (1 to 200). Reused by every later notebook on your account. |
| `--max-hours <h>` | `4` | The GPU stops by itself after this long. |
| `--max-cost <usd>` | computed | Spend limit. The start is refused if your balance cannot cover it. |
| `--run "<command>"` | none | Start this command in the background in `/workspace`. It keeps going if you close the browser. Output goes to `run.log` and `badgr logs <id>`, ending with the exit code. The GPU still stops at the time or spend limit. The command is saved with the session, so keep secrets out of it. |
| `--yes` | off | Skip the confirmation (required in a non-interactive shell). |

- Notebook access is a random token passed as an environment variable and saved in `~/.badgr/deployments.json` (owner-only). The link contains the token, so treat it as a password.
- The storage volume is named from your account, so no other customer can attach it. If it cannot be created or attached, nothing starts: there is no fallback that runs the GPU without your files, and a capacity retry never drops it.
- Storage is on one provider only, so notebook starts are limited to that provider's GPUs.
- `badgr_checkpoint_demo.py` is copied into `/workspace` on first start (never overwritten). It trains on the GPU, writes checkpoints atomically to `/workspace/checkpoints`, and resumes from the newest one that loads; with none it says it is starting from step 0. Run it with `nohup` to keep training after the browser closes.
- Storage keeps costing after the GPU stops. The estimate printed before the start is the provider's published rate; it is not yet metered into receipts.

### `badgr workspace`

Manage workspace trackers. A workspace is a named cost and job aggregation bucket — link multiple runs to one workspace to track total spend and job history together.

```bash
badgr workspace list                                        # list all workspaces
badgr workspace create my-project                          # create a new workspace
badgr workspace create my-project --storage s3://bucket/path
badgr workspace create my-project --desc "NLP experiments"
badgr workspace info <name-or-id>                         # show stats and recent jobs
badgr workspace delete <name-or-id>                       # archive a workspace
```

Link jobs to a workspace with `badgr run --workspace <name-or-id> <command>`.

| Subcommand | Description |
|------------|-------------|
| `list` | List all workspaces with total jobs and cost |
| `create <name>` | Create a new workspace tracker |
| `info <name>` | Show job history and total spend |
| `delete <name>` | Archive the workspace |

`create` flags:

| Flag | Description |
|------|-------------|
| `--storage <s3-or-gcs-path>` | Associate a storage path with this workspace |
| `--desc <text>` | Description for this workspace |

---

### `badgr batch`

Run a generic containerized batch job from a `workload.yml` file — the
bridge from `badgr run`/`train`/`comfyui` into non-vLLM GPU workloads (CV
batch, video batch, scientific batch, Monte Carlo, sim, physical-AI eval).
Full reference: [`docs/badgr-batch.md`](./badgr-batch.md).

```bash
badgr batch run workload.yml
badgr batch status <run_id>
badgr batch logs <run_id>
badgr batch artifacts <run_id>
badgr batch receipt <run_id>
badgr batch compare <run_a> <run_b>
```

| Subcommand | Description |
|------------|-------------|
| `run <workload.yml>` | Parse the workload, provision, stream logs, enforce cost/runtime caps, capture artifacts |
| `status <run_id>` | Status, failure reason, runtime, cost, provider, teardown |
| `logs <run_id>` | Stream logs (delegates to `badgr logs`) |
| `artifacts <run_id>` | Download and extract declared output paths |
| `receipt <run_id>` | Full batch receipt: workload, image, runtime, cost, provider, status, artifacts, teardown |
| `compare <run_a> <run_b>` | Compare `success_metric` between two runs (or two raw `metrics.json` files) |

---

## Provider Tiers

| Tier | Description |
|------|-------------|
| `1` (default) | Managed provider routing — reliable, consistent performance |
| `2` | Marketplace provider routing — lower-cost options, wider selection |

Tier 1 is the default. Use `--tier 2` to access marketplace capacity.

For local/dev test runs, `badgr run ... --smoke` (or `BADGR_DEV_CHEAPEST=1`)
searches all permitted providers price-first instead of reliability-first,
under strict default caps — see the `badgr run` flag table above. An
explicit `--tier` always overrides `--smoke`.

---

## Workload-Aware Routing

`badgr run` and `badgr serve` route by workload type. The scheduler matches GPU type to workload requirements (e.g. large models get multi-GPU nodes, training jobs get high-VRAM cards).

---

## Environment Variables

| Variable | Description |
|----------|-------------|
| `BADGR_DEBUG=1` | Print full request/response trace for debugging |
| `BADGR_DEV_CHEAPEST=1` | Local default equivalent to always passing `--smoke` to `badgr run` — put it in your local shell/`.env`, not production. An explicit `--tier` still overrides it |
