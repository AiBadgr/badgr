# Badgr: run AI on your own computer, or on a cloud GPU

**Badgr Local** is a free, open-source local AI app. It runs open models (Qwen, Llama, Gemma and more) on your Mac, Windows or Linux machine with an **OpenAI-compatible API**, a private control panel and built-in skills. No account, no cloud, and nothing leaves your computer unless you turn a hosted option on. When you need more power, the same `badgr` command runs jobs and serves models on a cloud GPU.

```bash
npm install -g badgr-cli     # Node.js 20.10 or newer
badgr bench                  # find the best model for your computer
badgr local                  # set up, download a model, open the control panel
```

## On your computer (free, no account)

| Command | What it does |
|---|---|
| `badgr bench` (or `badgr benchmark`) | Tests models on your hardware (speed, memory, math, knowledge, instruction following, a small coding check), recommends one for coding, reasoning and general use, and saves a result card (PNG or SVG) to share. Asks before any download. Nothing is uploaded. |
| `badgr local` | Detects your hardware, installs a runtime, picks and downloads a model that fits, opens the control panel and local API. |
| `badgr launch <model>` | Serves one model, for example `qwen3:8b` or an `hf.co/...GGUF`. |
| `badgr launch <app>` | Starts ComfyUI, vLLM, Ollama, Open WebUI and more here, or on a cloud GPU if this computer cannot run it. |
| `badgr doctor` | Checks GPU, drivers, disk and whether a model fits. Read-only. `--logs error.log` explains a crash. |
| `badgr check [path]` | Validates a workload against your GPU. No login. |
| `badgr diagnose "<input>"` | Free diagnosis of a GitHub issue, Docker image, log or repo. |

`badgr bench` flags: `--max <1-30>` models to compare (Quick 3, Standard 10, Deep 20), `--select` pick the models, `--no-download` installed models only, `--yes` approve downloads, `--fresh` measure again. Models that do not fit in memory are skipped. The coding check runs on any computer: Linux uses a native sandbox, Mac and Windows offer a one-time 13.5 MB Python runtime (Pyodide, checksum-pinned) that runs with no network, no file access and a memory cap.

**Badgr Local gives you**
- **OpenAI-compatible API** at `http://127.0.0.1:<port>/v1`. Works with Open WebUI, OpenClaw, the OpenAI SDKs, LangChain, Continue and Cline. Uses Ollama if you have it, otherwise built-in llama.cpp.
- **Control panel**: Overview, Models, Tools, Playground, Settings, per-request logs and API keys.
- **Task check**: run a short Chat or Coding check on your model, save the setup, compare with one alternative, and share the result.
- **Skills** (each asks permission first): web search (private SearXNG), page reader, ask or search your files, run code in a sandbox, read a SQLite database, total invoices, calculator and unit conversion, speech to text, text to speech, image understanding. Add your own as one `.mjs` file.
- **Private by default**: files stay in the folder you choose, every request is logged locally, hosted backup is a switch you control.
- **Optional**: use your computer from your other devices through an outbound-only relay, send overflow to a hosted backup model, or [earn with a spare GPU](https://aibadgr.com/earn).

## On a cloud GPU (needs `badgr login`)

Every job has `--max-cost`, live logs, automatic teardown and a receipt. `badgr down <id>` stops billing at once.

| Task | Command |
|---|---|
| Run a project or command | `badgr run . --cmd "python train.py" --max-cost 5` |
| Serve a model (OpenAI API) | `badgr serve meta-llama/Llama-3.1-8B-Instruct --max-cost 10` |
| Coding agent on a CPU VM | `badgr launch cline\|claude\|codex\|opencode\|commandcode\|playwright "<task>"` |
| Bounded agent job with a check | `badgr job <agent> "<instruction>" --check "<command>"` |
| Jupyter notebook, files kept | `badgr notebook start` |
| Batch, fan-out, Slurm | `badgr batch run <workload.yml>`, `--fan-out <dir>`, `badgr sbatch <job.slurm>` |
| Fine-tune (LoRA) | `badgr train lora --base-model <id> --dataset ./train.jsonl` |
| Images, audio, embeddings | `badgr comfyui batch`, `badgr transcribe <audio>`, `badgr embed <model> <input>` |
| Templates and apps | `badgr template list`, `badgr serve template <name>`, `badgr apps list` |
| Manage and pay | `badgr status`, `logs`, `pull`, `artifacts`, `restart`, `rerun`, `receipts`, `billing`, `capacity` |
| Use your own GPU | `badgr connect private` or `badgr connect supply` |

Run `badgr --help` for every command. Full reference: [`packages/badgr-cli/README.md`](packages/badgr-cli/README.md) and [`docs/cli-commands.md`](docs/cli-commands.md).

## In CI and in your code

```yaml
- uses: aibadgr/badgr-run@v1
  with:
    command: npx playwright test
    max-cost: 2
    max-runtime: 30
    github-token: ${{ github.token }}
  env:
    BADGR_API_KEY: ${{ secrets.BADGR_API_KEY }}
```

[`client/`](client/) has OpenAI-compatible TypeScript and Python clients with end-to-end encryption helpers. See [`docs/badgr-run-action.md`](docs/badgr-run-action.md) for the Action.

## What's in this repo

- [`packages/badgr-cli/`](packages/badgr-cli/): the `badgr` command.
- [`packages/badgr-local/`](packages/badgr-local/): Badgr Local, bundled inside `badgr-cli`. Reference: [`docs/badgr-local.md`](docs/badgr-local.md).
- [`packages/shared/`](packages/shared/): code shared by the two.
- [`packages/badgr-run-action/`](packages/badgr-run-action/): the GitHub Action.
- [`client/`](client/): API clients.
- [`llms.txt`](llms.txt): a short summary for AI tools.

## Quick answers

**Is it free?** Badgr Local is Apache-2.0 and needs no account. Cloud GPU jobs need a Badgr API key and are billed, capped by `--max-cost`.
**Does it need Ollama?** No. It uses Ollama when found and llama.cpp otherwise.
**Does my data leave my computer?** Not by default. Search words go to the search engine only when a search runs.
**Can I add a skill?** Yes: [`packages/badgr-local/CONTRIBUTING.md`](packages/badgr-local/CONTRIBUTING.md), template [`examples/word-count.mjs`](packages/badgr-local/examples/word-count.mjs).

## Contribute

This repository is exported from Badgr's private monorepo, so a maintainer ports accepted pull requests back before merging them here.

```bash
git clone https://github.com/AiBadgr/badgr.git
cd badgr && npm install
npm test --workspace packages/badgr-local
```

Website: [aibadgr.com](https://aibadgr.com) · Docs: [aibadgr.com/docs/local](https://aibadgr.com/docs/local) · License: Apache-2.0.
