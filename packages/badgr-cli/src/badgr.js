#!/usr/bin/env node
import chalk from 'chalk';
import { loadConfig, saveConfig } from './config.js';
import { loginCommand }      from './commands/login.js';
import { upCommand }         from './commands/up.js';
import { downCommand }       from './commands/down.js';
import { statusCommand }     from './commands/status.js';
import { logsCommand }       from './commands/logs.js';
import { receiptsCommand }   from './commands/receipts.js';
import { runCommand }        from './commands/run.js';
import { launchCommand, refuseLaunchTarget } from './commands/launch.js';
import { jobCommand }        from './commands/job.js';
import { artifactsCommand }  from './commands/artifacts.js';
import { recoverCommand }    from './commands/recover.js';
import { serveCommand }      from './commands/serve.js';
import { modelsCommand }     from './commands/models.js';
import { capacityCommand }   from './commands/capacity.js';
import { nodeCommand }       from './commands/node.js';
import { testCommand }       from './commands/test-run.js';
import { billingCommand }    from './commands/billing.js';
import { comfyuiCommand }    from './commands/comfyui.js';
import { trainCommand }      from './commands/train.js';
import { transcribeCommand } from './commands/transcribe.js';
import { embedCommand }      from './commands/embed.js';
import { templateCommand }   from './commands/template.js';
import { workloadCommand }   from './commands/workload.js';
import { batchCommand }      from './commands/batch.js';
import { sbatchCommand }     from './commands/sbatch.js';
import { workspaceCommand }  from './commands/workspace.js';
import { detectCommand }     from './commands/detect.js';
import { restartCommand }    from './commands/restart.js';
import { rerunCommand }      from './commands/rerun.js';
import { heartbeatCommand }  from './commands/heartbeat.js';
import { keyCommand }        from './commands/key.js';
import { pullCommand }       from './commands/pull.js';
import { doctorCommand }     from './commands/doctor.js';
import { checkCommand }      from './commands/check.js';
import { diagnoseCommand }   from './commands/diagnose.js';
import { connectCommand, providerCommand }    from './commands/connect.js';
import { appsCommand, appIdForLaunch, launchAppCommand } from './commands/apps.js';
import { modelIdForLaunch, launchModelCommand } from './commands/launchModel.js';
import { localCommand } from './commands/local.js';
import { notebookCommand } from './commands/notebook.js';

const HELP = `
${chalk.bold('badgr')} — run or serve GPU workloads from one command

${chalk.bold('COMMANDS')}
  ${chalk.cyan('badgr login')}               Open a browser to log in (or: badgr login --key <value>)
  ${chalk.cyan('badgr connect')}  Protect this device from resource freezes (macOS); also: connect status|logs|resume|stop|uninstall
  ${chalk.cyan('badgr connect private')}  Connect this device for your private jobs
  ${chalk.cyan('badgr connect supply')}  Connect this device to supply Badgr compute (--remove to undo)
  ${chalk.cyan('badgr provider add <provider>')}  Store AI provider credentials. Also: provider list, provider remove <provider>
  ${chalk.cyan('badgr check [path]')}        Validate a workload (project or workload.yaml) and check it against the local GPU — read-only, no login needed
  ${chalk.cyan('badgr detect <path>')}       Inspect a project and report the GPU job Badgr would run
  ${chalk.cyan('badgr run <command>')}       Run a one-off GPU job
  ${chalk.cyan('badgr local')}  Open Badgr Local (control panel and local API). No account, no Ollama or Docker needed
  ${chalk.cyan('badgr benchmark')}  Find the best local model for this computer and get a shareable result card (short form: badgr bench)
  ${chalk.cyan('badgr local --uncensored')}  Badgr Local with uncensored models chosen for this computer
  ${chalk.cyan('badgr launch <model>')}  Serve a local model (for example qwen3:8b) and open the Badgr Local control panel. No account needed
  ${chalk.cyan('badgr launch cline|claude|codex|opencode|commandcode|playwright "<task>"')}  Run a coding/testing workload on a CPU VM — image + command auto-selected
  ${chalk.cyan('badgr launch <source> -- <command>')}  Advanced escape hatch: run any other command on a CPU VM
  ${chalk.cyan('badgr job <agent> "<instruction>" --check "<command>"')}  Bounded coding-agent job, tracked at /jobs (POST /v1/jobs, type: agent)
  ${chalk.cyan('badgr serve <model>')}       Serve a model with an OpenAI-compatible endpoint
  ${chalk.cyan('badgr serve openwebui')}     Serve Open WebUI — chat UI, connects to a model endpoint
  ${chalk.cyan('badgr launch <app>')}        One command: start ComfyUI, vLLM, Ollama, Open WebUI and more here for free, or on Badgr cloud if this computer cannot run it
  ${chalk.cyan('badgr apps list|info|status|logs|stop|start|down')}  Manage them (also: badgr apps deploy <app> --target local|cloud)
  ${chalk.cyan('badgr diagnose "<input>"')}   Run free Badgr Preflight on any GPU issue — GitHub issue, Docker image, log, repo, or text
  ${chalk.cyan('badgr doctor')}              Local GPU / model-fit diagnosis (read-only, no login needed)
  ${chalk.cyan('badgr status')}              Show what's running and what's billing
  ${chalk.cyan('badgr logs <id>')}           Stream logs for a running job or endpoint
  ${chalk.cyan('badgr pull <id>')}           Safely pull cloud-agent patch artifacts
  ${chalk.cyan('badgr artifacts <id>')}      Download non-patch outputs (test reports, screenshots, traces)
  ${chalk.cyan('badgr recover')}             Run an existing container app on other capacity after an outage or incident
  ${chalk.cyan('badgr down <id>')}           Stop a deployment and end billing
  ${chalk.cyan('badgr restart <id>')}        Relaunch an endpoint with the same config and API key
  ${chalk.cyan('badgr rerun <id>')}          Replay a past job or endpoint with its exact original spec
  ${chalk.cyan('badgr heartbeat <id>')}      Reset an endpoint's idle-timeout clock
  ${chalk.cyan('badgr notebook start')}      Private GPU Jupyter notebook with storage that stays between sessions
  ${chalk.cyan('badgr key <id>')}            Show the endpoint key saved for a hosted --cmd serve
  ${chalk.cyan('badgr receipts')}            Show cost history
  ${chalk.cyan('badgr test')}               Run an end-to-end test (provision → run → teardown)
  ${chalk.cyan('badgr capacity')}            Check what GPU capacity is available right now
  ${chalk.cyan('badgr billing')}             Show balance and add funds
  ${chalk.cyan('badgr workload list')}       List saved workloads
  ${chalk.cyan('badgr workload run <name>')} Rerun a saved workload
  ${chalk.cyan('badgr workspace list')}      List workspace trackers (job history + cost per named context)
  ${chalk.cyan('badgr workspace create')}    Create a workspace tracker (link jobs to a named storage path)
  ${chalk.cyan('badgr batch run <workload.yml>')}   Run a generic containerized batch job with artifact capture
  ${chalk.cyan('badgr batch run <yml> --fan-out <dir>')}  Run the same program once per file in <dir> — one deployment per input, in parallel
  ${chalk.cyan('badgr batch status <run_id>')}      Show status, failure reason, cost, teardown
  ${chalk.cyan('badgr batch artifacts <run_id>')}   Download and extract output artifacts
  ${chalk.cyan('badgr batch receipt <run_id>')}     Show the full batch receipt
  ${chalk.cyan('badgr batch compare <a> <b>')}      Compare success_metric between two runs
  ${chalk.cyan('badgr sbatch <job.slurm>')}         Run an existing Slurm batch script (cpus/mem/gres/array/time translated)

${chalk.bold('SHORTCUTS')}  ${chalk.dim('(wrappers around run / serve for common workloads)')}
  ${chalk.cyan('badgr comfyui run <workflow.json>')}   Launch ComfyUI, return endpoint URL
  ${chalk.cyan('badgr comfyui batch --workflow ...')}  Blessed-workflow batch image gen (no ComfyUI setup needed)
  ${chalk.cyan('badgr train <config.yaml>')}           LoRA / fine-tuning job, stream logs
  ${chalk.cyan('badgr train lora --base-model ...')}   Productized LoRA training (preset + dataset, no config file)
  ${chalk.cyan('badgr transcribe <audio>')}            Whisper transcription, print transcript
  ${chalk.cyan('badgr embed <model> <input>')}         Text embeddings, output JSONL
  ${chalk.cyan('badgr serve template <name>')}         Launch an endpoint template (vllm, invokeai, comfyui, …)
  ${chalk.cyan('badgr run   template <name>')}         Launch a job template (axolotl, unsloth)
  ${chalk.cyan('badgr template list')}                 Browse all pre-built templates
  ${chalk.cyan('badgr serve --list-aliases')}          List blessed vLLM model shortcuts (qwen-7b, llama-8b, …)

${chalk.bold('EXAMPLES')}
  ${chalk.dim('# Frictionless launch — no source, no --, no image, no --max-cost required')}
  ${chalk.dim('# (a $2 default cost cap applies automatically; override with --max-cost).')}
  ${chalk.dim('# cline is Badgr-native (no credential needed); claude/codex prompt inline for a')}
  ${chalk.dim('# provider key the first time, then remember it; playwright needs no credential.')}
  ${chalk.dim('# Each workload auto-selects its VM class (small, or "browser" for playwright);')}
  ${chalk.dim('# override with --size small|medium|browser.')}
  badgr launch cline "Fix the checkout bug"
  badgr launch claude "Fix the checkout bug"
  badgr launch codex "Write tests"
  badgr launch opencode "Write tests"
  badgr launch commandcode "Write tests"
  badgr launch playwright "Test the checkout flow"
  badgr launch claude --size medium "Run the complete test suite"
  badgr pull <id>
  badgr artifacts <id>
  badgr logs <id>
  badgr receipts <id>

  ${chalk.dim('# Explicit form — advanced escape hatch for anything not in the five workloads above.')}
  ${chalk.dim('# Badgr flags go BEFORE --; everything after -- is passed to your command unchanged.')}
  ${chalk.dim('# The default runner image is Python-only (no Node.js/npm) — a Node-based command')}
  ${chalk.dim('# must install what it needs, or use --image with a custom image (see images/badgr-agent-*):')}
  badgr launch . --max-cost 1 -- npm test
  badgr launch https://github.com/user/repo --max-cost 1 -- python narrgo.py
  badgr artifacts <id>

  ${chalk.dim('# badgr job — bounded coding-agent job with a pass/fail check, tracked at /jobs:')}
  badgr job cline "Run the Chromium tests and tell me what failed" --check "npm run test:chromium" --max-cost 1

  ${chalk.dim('# Run free Badgr Preflight on any GPU issue (no login needed):')}
  badgr diagnose "https://github.com/org/repo/issues/123"
  badgr diagnose ./error.log
  badgr diagnose --docker ajayrajtp/vllm_gemma412b:latest
  badgr diagnose --repo https://github.com/org/repo
  badgr diagnose --comfyui workflow.json
  badgr diagnose "https://github.com/org/repo/issues/123" --approve ${chalk.dim('# approve a capped smoke test')}

  ${chalk.dim('# Local model-fit and workload diagnosis (no network):')}
  badgr doctor
  badgr doctor --model Qwen/Qwen2.5-7B-Instruct --serve
  badgr doctor --logs ./vllm.log
  badgr doctor --workflow ./workflow.json
  badgr doctor --url http://localhost:8000/health

  ${chalk.dim('# Point Badgr at any project and see what it detects:')}
  badgr detect .
  badgr run . --max-cost 5 --save my-job
  badgr workload run my-job

  ${chalk.dim('# Verify the stack works end-to-end:')}
  badgr test

  ${chalk.dim('# Serve a model (OpenAI-compatible):')}
  badgr serve meta-llama/Llama-3.1-8B-Instruct --max-cost 10

  ${chalk.dim('# Serve Open WebUI, connected to a model endpoint:')}
  badgr serve openwebui --model qwen-7b --max-cost 10

  ${chalk.dim('# Serve a Hugging Face GGUF file via llama.cpp:')}
  badgr serve --runtime llama.cpp \\
    --hf-repo org/model-repo \\
    --hf-file model.gguf \\
    --max-cost 10

  ${chalk.dim('# Serve an Ollama model by its Ollama tag (not a Hugging Face ID):')}
  badgr serve qwen3.6:35b --runtime ollama --max-cost 10

  ${chalk.dim('# Launch ComfyUI with a workflow:')}
  badgr comfyui run workflow.json --max-cost 5

  ${chalk.dim('# ...and provision models the workflow references but the image lacks:')}
  badgr comfyui run workflow.json --models manifest.json --startup-timeout 10 --max-cost 5

  ${chalk.dim('# LoRA fine-tuning:')}
  badgr train axolotl_config.yaml --max-runtime 120

  ${chalk.dim('# Transcribe audio (URL or local file ≤50 MB):')}
  badgr transcribe s3://my-bucket/meeting.mp3 --max-cost 2
  badgr transcribe recording.mp3

  ${chalk.dim('# Generate embeddings:')}
  badgr embed BAAI/bge-large-en-v1.5 documents.txt --max-cost 2

  ${chalk.dim('# Generic batch workload (CV/video/scientific batch, sim, physical-AI eval):')}
  badgr batch run workload.yml
  badgr batch artifacts dep-abc123
  badgr batch compare dep-abc123 dep-def456

  ${chalk.dim('# Run one program across many inputs — one deployment per file, in parallel:')}
  ${chalk.dim('# workload.yml must declare exactly one inputs: entry (the path that varies per task).')}
  ${chalk.dim('# --max-concurrency caps in-flight deployments (default: 5). --only reruns just the named files.')}
  badgr batch run workload.yml --fan-out ./scenarios
  badgr batch run workload.yml --fan-out ./scenarios --max-concurrency 10
  badgr batch run workload.yml --fan-out ./scenarios --only failed1.json,failed2.json

  ${chalk.dim('# Run an existing Slurm batch script — cpus-per-task/mem/gres/array/time translated:')}
  ${chalk.dim('# --max-concurrency caps in-flight array tasks (default: 5).')}
  badgr sbatch job.slurm
  badgr sbatch job.slurm --dry-run
  badgr sbatch array_job.slurm   ${chalk.dim('# #SBATCH --array=1-100 fans out into one deployment per task')}
  badgr sbatch array_job.slurm --max-concurrency 10

  ${chalk.dim('# Tier 2 — marketplace routing, lower-cost options:')}
  badgr serve meta-llama/Llama-3.1-8B-Instruct --tier 2 --max-cost 10

  ${chalk.dim('# Pin a specific GPU:')}
  badgr serve meta-llama/Llama-3.1-8B-Instruct --gpu L40S --max-cost 10

  ${chalk.dim('# Describe basic compute needs instead of a GPU model — Badgr finds a compatible machine:')}
  badgr run . --cpu 16 --memory 64GB --gpu-memory 24GB --max-cost 5
  badgr run . --gpu-memory 24GB     ${chalk.dim('# any GPU with at least 24GB VRAM')}
  badgr run . --gpu A100 --count 4  ${chalk.dim('# exact hardware, for workloads that need it')}

  ${chalk.dim('# Manage a running deployment:')}
  badgr status
  badgr logs dep-abc123
  badgr down dep-abc123
  badgr receipts dep-abc123

${chalk.bold('badgr run OPTIONS')}
  --gpu <type>           GPU type (default: auto — Badgr picks best available)
  --gpu-memory <size>    Minimum GPU VRAM, e.g. 24GB — Badgr picks any GPU that satisfies it (alias: --min-vram)
  --cpu <cores>          Minimum CPU cores
  --memory <size>        Minimum RAM, e.g. 64GB
  --no-gpu               Run on a CPU-only VM — no GPU is provisioned (conflicts with --gpu/--gpu-memory)
  --tier 1               Managed provider routing (default)
  --tier 2               Marketplace provider routing, lower-cost options
  --smoke                Cheapest compatible provider for a local/dev test run — defaults: $0.25
                         max cost, 10min max runtime (override with --max-cost/--max-runtime).
                         Always: one attempt, mandatory teardown, no --workspace.
                         Same as setting BADGR_DEV_CHEAPEST=1. An explicit --tier overrides this.
  --image <image>        Docker image (default: python:3.11-slim)
  --env KEY=VALUE        Set an environment variable (repeatable)
  --count <n>            Number of GPUs (default: 1)
  --region US|EU|AU      Region preference
  --max-price <$/hr>     Hard spend cap per GPU-hour
  --max-runtime <min>    Auto-stop after N minutes (recommended)
  --max-cost <$>         Auto-stop when spend reaches this amount
  --detach               Return immediately, don't stream logs

${chalk.bold('badgr launch OPTIONS')}
  ${chalk.yellow('All badgr launch flags below must come BEFORE --. Everything after -- is')}
  ${chalk.yellow('passed to your command verbatim, including anything that looks like a flag —')}
  ${chalk.yellow('badgr launch . -- claude --max-cost 1  sends --max-cost 1 to claude, not badgr.')}
  --cmd "<command>"      Quoted command form (equivalent to \`-- <command>\`)
  --image <image>        Custom image instead of the default CPU runtime image
  --detach               Keep running after disconnect (default for launch)
  --no-detach            Stream logs and wait instead of detaching
  --env KEY=VALUE        Set an environment variable (repeatable). Provider keys (ANTHROPIC_API_KEY,
                         etc.) passed this way may land in shell history and \`ps\` output — badgr
                         launch warns when a key looks secret. Dashboard-managed --profile secrets
                         are planned but not built yet.
  --artifacts <path>     Extra path to capture and upload as a downloadable artifact (repeatable) —
                         e.g. --artifacts playwright-report --artifacts test-results. Retrieve with
                         \`badgr artifacts <id>\`. Relative paths are resolved from the workspace root.
  --max-cost <$>         Auto-stop when spend reaches this amount
  --max-runtime <min>    Auto-stop after N minutes (default: 60)
  --region US|EU|AU      Region preference
  --size small|medium|browser  VM class override. Defaults per workload: small for cline/claude/
                         codex/opencode/commandcode/explicit form, browser for playwright (Chromium preinstalled).

${chalk.bold('badgr artifacts OPTIONS')}
  --output <dir>         Directory to extract into (default: ~/.badgr/artifacts/<id>)

${chalk.bold('badgr serve OPTIONS')}
  --gpu <type>           GPU type (default: auto — inferred from model size)
  --image <image>        Serve a custom container instead of a HuggingFace model
  --task <task>          vLLM task override, e.g. embed for embedding models
  --env KEY=VALUE        Set an environment variable (repeatable)
  --tier 1               Managed provider routing (default)
  --tier 2               Marketplace provider routing, lower-cost options
  --count <n>            Number of GPUs (default: 1)
  --region US|EU|AU      Region preference
  --max-price <$/hr>     Hard spend cap per GPU-hour
  --runtime llama.cpp    Serve a HF GGUF file via llama.cpp instead of vLLM
                         (inferred when --hf-repo/--hf-file is given)
  --runtime ollama       Serve an Ollama model tag, e.g. qwen3.6:35b. Uses Badgr's managed
                         image, so do not pass --image
  --hf-repo <repo>       Hugging Face repo (use with --runtime llama.cpp), e.g. org/model-repo
  --hf-file <file>       GGUF filename within that repo, e.g. model.gguf
  --health-path <path>   Readiness path to poll (auto-detected: comfyui → /system_stats, llama.cpp → /health)
  --startup-timeout <m>  Widen the startup allowance (1-60 min) for a known-slow cold start
                         (e.g. a large custom image, a big uncached model) — never narrows it
  --no-wait              Skip endpoint health check
  --detach, --async      Return right after the launch is accepted; prints the deployment id
                         and the status, logs --follow and down commands
  --vllm-arg <arg>       Extra vLLM CLI arg, passed through verbatim (repeatable). e.g.
                         --vllm-arg --quantization=nvfp4 --vllm-arg --max-model-len=32768
  -- <args...>           Same as repeated --vllm-arg — everything after a bare -- is passed
                         through verbatim, e.g. badgr serve MODEL -- --quantization nvfp4
                         Only applies to the vLLM launch path (ignored for --runtime llama.cpp and ollama).

${chalk.bold('AFTER SERVING')}
  ${chalk.dim('Point any OpenAI client at the returned URL:')}
  ${chalk.dim('  from openai import OpenAI')}
  ${chalk.dim('  client = OpenAI(base_url="<endpoint url>", api_key="<your key>")')}
  ${chalk.dim('  client.chat.completions.create(model="<model>", messages=[...])')}

${chalk.bold('DEBUG')}
  ${chalk.dim('BADGR_DEBUG=1 badgr run python train.py   # full request/response trace')}
  ${chalk.dim('badgr config                              # show current API config')}
`;

async function main() {
  const [,, cmd, ...rest] = process.argv;
  const config = loadConfig();

  if (!cmd || cmd === '--help' || cmd === '-h') {
    console.log(HELP);
    return;
  }

  switch (cmd) {
    case 'login':    return loginCommand(chalk, saveConfig, rest);
    case 'connect':  return connectCommand(rest, chalk);
    case 'provider': return providerCommand(rest, chalk);
    case 'apps':     return appsCommand(config, rest, chalk);
    case 'check':    return checkCommand(config, rest, chalk);
    case 'detect':   return detectCommand(config, rest, chalk);
    case 'run':      return runCommand(config, rest, chalk);
    case 'local':    return localCommand(rest, chalk);
    case 'benchmark':
    case 'bench':    return localCommand(['benchmark', ...rest], chalk);
    case 'launch':   return refuseLaunchTarget(rest, chalk, { isApp: Boolean(appIdForLaunch(rest)) }) ? undefined : appIdForLaunch(rest) ? launchAppCommand(config, rest, chalk) : modelIdForLaunch(rest) ? launchModelCommand(config, rest, chalk) : launchCommand(config, rest, chalk);
    case 'job':      return jobCommand(config, rest, chalk);
    case 'artifacts': return artifactsCommand(config, rest, chalk);
    case 'recover': return recoverCommand(config, rest, chalk);
    case 'pull':     return pullCommand(config, rest, chalk);
    case 'serve':    return serveCommand(config, rest, chalk);
    case 'status':   return statusCommand(config, rest, chalk);
    case 'logs':     return logsCommand(config, rest, chalk);
    case 'down':     return downCommand(config, rest, chalk);
    case 'restart':   return restartCommand(config, rest, chalk);
    case 'rerun':     return rerunCommand(config, rest, chalk);
    case 'heartbeat': return heartbeatCommand(config, rest, chalk);
    case 'key':       return keyCommand(config, rest, chalk);
    case 'notebook':  return notebookCommand(config, rest, chalk);
    case 'diagnose':    return diagnoseCommand(config, rest, chalk);
    case 'run-issue':   return diagnoseCommand(config, rest, chalk); // alias — matches the /run-issue web flow name
    case 'doctor':      return doctorCommand(config, rest, chalk);
    case 'receipts': return receiptsCommand(config, rest, chalk);
    case 'models':   return modelsCommand(config, chalk);
    case 'capacity': return capacityCommand(config, rest, chalk);
    case 'node': return nodeCommand(config, rest, chalk);
    case 'test':     return testCommand(config, rest, chalk);
    case 'billing':    return billingCommand(config, rest, chalk);
    case 'comfyui':   return comfyuiCommand(config, rest, chalk);
    case 'train':     return trainCommand(config, rest, chalk);
    case 'transcribe': return transcribeCommand(config, rest, chalk);
    case 'embed':     return embedCommand(config, rest, chalk);
    case 'template':  return templateCommand(config, rest, chalk);
    case 'workload':   return workloadCommand(config, rest, chalk);
    case 'batch':      return batchCommand(config, rest, chalk);
    case 'sbatch':     return sbatchCommand(config, rest, chalk);
    case 'workspace':  return workspaceCommand(config, rest, chalk);
    // legacy aliases kept for compatibility
    case 'up':        return upCommand(config, rest, chalk);
    case 'config': {
      const { apiKey, ...safe } = config;
      const display = { ...safe, apiKey: apiKey ? `${apiKey.slice(0, 8)}...` : '(not set)' };
      console.log('\nCurrent config:\n');
      console.log(JSON.stringify(display, null, 2));
      console.log();
      return;
    }
    default:
      console.error(chalk.red(`Unknown command: ${cmd}\n`));
      console.log(`Run ${chalk.cyan('badgr --help')} for usage.`);
      process.exit(1);
  }
}

main().catch(err => {
  console.error(chalk.red('Fatal:'), err.message);
  process.exit(1);
});
