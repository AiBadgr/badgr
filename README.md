# badgr

Source for the Badgr command line, **Badgr Local** (run AI on your own computer) and the Badgr GitHub Action.

## Run AI on your own computer

```bash
npm install -g badgr-cli
badgr local              # sets up the runtime, picks a model that fits this computer, downloads it, opens the control panel
badgr launch qwen3:8b    # or serve one specific model
```

Badgr Local is a private control panel and OpenAI-compatible API for models on your own machine. It uses Ollama if you
have it and its built-in llama.cpp if not. Free, local, no account. Skills give your local model web search, page
reading, file questions, code execution, a calculator and more, and each skill asks for its permissions before it runs.

- Reference: [`docs/badgr-local.md`](docs/badgr-local.md)
- Source: [`packages/badgr-local/`](packages/badgr-local/)

## Contribute

Add a skill or improve one: see [`packages/badgr-local/CONTRIBUTING.md`](packages/badgr-local/CONTRIBUTING.md). A community
skill is a single `.mjs` file; [`examples/word-count.mjs`](packages/badgr-local/examples/word-count.mjs) is the template.

This repository is exported from Badgr's private monorepo, so a maintainer ports accepted pull requests back before
merging them here. The contributing guide explains it.

## Run from source

```bash
git clone https://github.com/AiBadgr/badgr.git
cd badgr
npm install
npm test --workspace packages/badgr-local
```

## What's in this repo

- `packages/badgr-cli/`: the `badgr` command (`badgr local`, `badgr launch`, `badgr serve`, `badgr run`, `badgr doctor`).
- `packages/badgr-local/`: Badgr Local, bundled inside `badgr-cli`.
- `packages/shared/`: code shared by the two.
- `packages/badgr-run-action/`: the GitHub Action for running a cost-capped job from CI (needs a `BADGR_API_KEY`).
- `client/`: OpenAI-compatible TypeScript and Python clients, with end-to-end encryption helpers.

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

Badgr Local needs none. Running a hosted GPU job, from the CLI or the Action, needs a Badgr API key.

## License

Apache-2.0.
