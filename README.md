# Badgr: run AI on your own computer

**Badgr Local** is a free, open-source local AI app. It runs open models (Qwen, Llama, Gemma and more) on your own Mac, Windows or Linux machine, with an **OpenAI-compatible API**, a private control panel, and built-in skills: web search, page reading, questions about your files, code execution, a calculator and more. No account, no cloud, and nothing leaves your computer unless you turn a hosted option on.

It works with [Ollama](https://ollama.com) if you have it, and its built-in [llama.cpp](https://github.com/ggml-org/llama.cpp) if you don't. Connect Open WebUI, OpenClaw, or any app that speaks the OpenAI API.

```bash
npm install -g badgr-cli
badgr bench              # test models on your computer and find the best one (a result card you can save and share)
badgr local              # installs the runtime, picks a model that fits your computer, downloads it, opens the control panel
badgr launch qwen3:8b    # or serve one specific model
```

Requires Node.js 20.10 or newer.

## Find the best model for your computer

```bash
badgr bench              # same as: badgr benchmark
```

Tests real models on your hardware (speed, memory, math, general knowledge, instruction following and a small coding check) and recommends one. You get a result card to save as a PNG or SVG and share. It asks before downloading anything. Nothing is uploaded and sharing is manual. A model that does not fit in memory is skipped, not run.

| Flag | What it does |
|------|--------------|
| `--max <1-30>` | How many models to compare (Quick 3, Standard 10, Deep 20) |
| `--select` | Pick the models yourself |
| `--no-download` | Test only the models you already have |
| `--yes` | Approve all downloads |
| `--fresh` | Measure again instead of reusing saved answers |

The coding check runs on any computer. On Linux it uses the built-in sandbox. On Mac and Windows it offers a one-time 13.5 MB download of a Python runtime (Pyodide, WebAssembly, checked against a pinned SHA-256) and runs the code with no network, no file access and a memory cap.

## What you get

- **Local OpenAI-compatible API** at `http://127.0.0.1:<port>/v1`: use it as a drop-in `base_url` for the OpenAI SDK, LangChain, Open WebUI, Continue, Cline and other clients.
- **Benchmark**: `badgr bench` compares models on your computer and recommends one.
- **Automatic model setup**: checks your RAM and GPU (Apple silicon, NVIDIA, CPU) and picks a model that fits.
- **Skills for local models**: web search through a private SearXNG on your machine, a page reader, ask your files (notes, text, code, CSV, PDF), run code in a sandbox, read a SQLite database, total invoices exactly, a calculator with unit conversion, speech to text, text to speech, image understanding, and a usage monitor. Each skill asks for its permissions before it runs.
- **Private by default**: skills run on your computer, files stay inside the folder you choose, and every request is logged locally.
- **Optional backup and earning**: send overflow requests to a hosted model, or [earn with your GPU](https://aibadgr.com/earn) by connecting spare hardware to Badgr.

## Quick answers

**Is it free?** Yes. Badgr Local is Apache-2.0 and needs no account.

**Does it need Ollama?** No. It uses Ollama when it finds it and its own llama.cpp otherwise.

**Does my data leave my computer?** Not by default. Search words go to the search engine, from your machine, only when a search runs. A hosted backup is a switch you control on the Skills page.

**Which apps can use it?** Anything with an OpenAI-compatible endpoint: Open WebUI, OpenClaw, the OpenAI Python and JavaScript SDKs, LangChain, Continue, Cline.

**Can I add my own skill?** Yes. A community skill is one `.mjs` file. See [`packages/badgr-local/CONTRIBUTING.md`](packages/badgr-local/CONTRIBUTING.md).

## Contribute

Add a skill or improve one: [`packages/badgr-local/CONTRIBUTING.md`](packages/badgr-local/CONTRIBUTING.md). The template is [`examples/word-count.mjs`](packages/badgr-local/examples/word-count.mjs).

This repository is exported from Badgr's private monorepo, so a maintainer ports accepted pull requests back before merging them here. The contributing guide explains it.

```bash
git clone https://github.com/AiBadgr/badgr.git
cd badgr
npm install
npm test --workspace packages/badgr-local
```

## What's in this repo

- [`packages/badgr-cli/`](packages/badgr-cli/): the `badgr` command (`badgr bench`, `badgr local`, `badgr launch`, `badgr serve`, `badgr run`, `badgr doctor`).
- [`packages/badgr-local/`](packages/badgr-local/): Badgr Local, bundled inside `badgr-cli`. Reference: [`docs/badgr-local.md`](docs/badgr-local.md).
- [`packages/shared/`](packages/shared/): code shared by the two.
- [`packages/badgr-run-action/`](packages/badgr-run-action/): GitHub Action that runs a cost-capped job from CI (needs a `BADGR_API_KEY`).
- [`client/`](client/): OpenAI-compatible TypeScript and Python clients with end-to-end encryption helpers.
- [`llms.txt`](llms.txt): a short, machine-readable summary of this project for AI tools.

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

## What needs a Badgr account

Badgr Local needs none. Running a hosted GPU job from the CLI or the Action needs a Badgr API key.

Website: [aibadgr.com](https://aibadgr.com) · Docs: [aibadgr.com/docs/local](https://aibadgr.com/docs/local)

## License

Apache-2.0.
