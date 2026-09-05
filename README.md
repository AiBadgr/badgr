# badgr

The SDK, workload spec, and GitHub Action for integrating Badgr into your CI/apps — the "install this, understand the workload format" layer.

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

```text
GitHub trigger
→ Action submits repository, exact commit, structured command, and hard limits
→ Badgr runs it cost-capped and time-capped
→ logs stream back into your workflow step
```

**No signup required to read the source and understand the workload format.** Running an actual job through the Action requires a Badgr API key (`BADGR_API_KEY`) — that's the paid boundary, not a trick. This is real, unedited content from this repo's own `packages/badgr-run-action/README.md` (17/17 tests pass standalone, no `gpu-ai` dependency).

## What's in this repo

- `client/aibadgr-client.ts`, `client/aibadgr_client.py` — OpenAI-compatible SDK client, TS and Python, plus `encryption.ts`/`example_encryption.py` for end-to-end encrypted requests.
- `packages/badgr-run-action/` — the GitHub Action above (`action.yml`, full source, tested).
- `src/workloadSpec.js`, `src/spec.js`, `src/catalog.js` — the workload spec/types Badgr's CLI and backend both build on: `workload.yml` schema (name/image/command/inputs/outputs/max_cost/max_runtime_minutes), deployment spec types, and workload template metadata.

## Known gap in this v1: no CLI here yet

This repo does **not** currently include the `badgr` command-line tool
(`badgr run`, `badgr serve`, `badgr check`, etc.). Grepping the real CLI
source found 27 files that import Badgr's private provider-routing module
directly or transitively — not just the handful originally assumed
excludable — so shipping the CLI here would either leak that private
routing code or require a real refactor of production CLI code neither of
which happened in this pass. See `docs/OPEN_SOURCE_SPLIT.md`'s "`badgr` —
narrowed scope" section for the exact file list and what fixing it
requires. Until then, this repo is the SDK/spec/Action layer only — the
ecosystem's other repos (`badgr-preflight`, `badgr-gpu-run`,
`badgr-serve`) ship their own local CLIs directly.

## What this repo does not do

This gets you the types, the client, and a way to hand one CI step to
Badgr. It does not execute anything without a Badgr account — the GitHub
Action's `BADGR_API_KEY` is required the moment you actually want a job to
run, not as an artificial gate.

```text
OSS:
install SDK/spec → integrate workload format → wire up the Action

Paid Badgr:
BADGR_API_KEY → badgr-run-action executes with a hard cost/time cap →
logs stream back
```
