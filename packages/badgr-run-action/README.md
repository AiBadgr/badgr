# badgr-run-action

<img src="images/icon.png" alt="Badgr Run" width="72" height="72">

`aibadgr/badgr-run@v1` is a GitHub Action that offloads a single workflow step to a cost-capped, time-capped [Badgr](https://aibadgr.com) remote job instead of running it on the GitHub-hosted runner. GitHub still owns the trigger (`push`, `pull_request`, `workflow_dispatch`, `schedule`, ...); the Action just hands one command — with a hard `max-cost` and `max-runtime` — to Badgr's existing `POST /v1/run` job lifecycle and streams the logs back into your step.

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
→ existing POST /v1/run creates the bounded Badgr job
→ the shared run lane clones and checks out the commit, then executes
→ existing job logs stream into the GitHub step in real time
→ existing job status, cost, receipt, and evidence return as Action outputs
→ the shared job lifecycle confirms teardown and retains evidence
```

The Action does not implement execution, routing, billing, or teardown itself — those stay part of Badgr Jobs. It is a translator: GitHub workflow context in, an existing `/v1/run` request out.

## Why use it

- **Cost and time are enforced server-side, not just requested.** `max-cost` and `max-runtime` are hard caps on the job itself, so a runaway test suite or agent loop can't silently burn budget on your CI bill.
- **Get workloads off the GitHub-hosted runner without standing up self-hosted infrastructure.** Heavy end-to-end suites, browser tests, evals, and long agent loops run on Badgr's execution lane instead of the shared GitHub runner.
- **Nothing extra to install or manage.** One `uses: aibadgr/badgr-run@v1` step and a `BADGR_API_KEY` secret — no runner fleet, no webhook server, no separate CI product to adopt.
- **Full evidence stays retrievable after the job ends.** `BADGR_RUN_URL` links to logs, receipt, and evidence even after the remote machine is torn down, so GitHub Artifact storage isn't required.
- **Cancel-safe.** If the GitHub workflow is canceled, the Action tears the job down; if the GitHub runner disappears first, the server-enforced cost cap, runtime cap, and teardown still apply.

## Use cases

- **End-to-end and browser test suites** (`npx playwright test`, Cypress, etc.) that are too slow or too flaky for the standard runner, run with a hard cost ceiling per PR.
- **CI steps that need a predictable budget cap**, e.g. staging deploy smoke tests, load tests, or nightly regression suites where an unbounded run could blow past a CI spend limit.
- **Agent and LLM-driven workflow steps** — for example an `agent-toolkit loop run daily-triage` step — where `max-cost`/`max-runtime` bound both compute and LLM API spend for that step.
- **Long-running jobs on `workflow_dispatch` or `schedule` triggers** that would otherwise need self-hosted runners or a separate execution platform.
- **Private-repository workflows** where the remote job still needs authenticated `git clone` access via a scoped, masked token.

## Quick start

1. Add `BADGR_API_KEY` as a repository or organization secret.
2. Add a step to your workflow:

   ```yaml
   jobs:
     e2e:
       runs-on: ubuntu-latest
       steps:
         - uses: aibadgr/badgr-run@v1
           with:
             command: npx playwright test
             max-cost: 2
             max-runtime: 30
             github-token: ${{ github.token }}
           env:
             BADGR_API_KEY: ${{ secrets.BADGR_API_KEY }}
   ```

3. `command` is the workload command itself — `npx playwright test`, `npm run eval`, `pytest -m slow` — **not** `badgr run` or `badgr launch`. The `uses: aibadgr/badgr-run@v1` step already submits the remote job; wrapping `command` in another `badgr run`/`badgr launch` call would try to launch a second, nested job from inside the first.

## Inputs

| Input          | Required | Default                         | Description                                                                 |
| -------------- | -------- | -------------------------------- | ----------------------------------------------------------------------------- |
| `command`      | yes      | —                                 | The workload command to execute remotely, e.g. `npx playwright test`.        |
| `max-cost`     | yes      | —                                 | Hard maximum job cost in USD, enforced server-side.                          |
| `max-runtime`  | no       | `60`                              | Hard maximum runtime in minutes, enforced server-side.                       |
| `source`       | no       | triggering repository            | GitHub repository URL to run against.                                        |
| `ref`          | no       | triggering commit                | Commit SHA or ref to check out.                                              |
| `github-token` | no       | `GITHUB_TOKEN` from the step env | Token used to clone private repositories; forwarded as `BADGR_GITHUB_TOKEN`. |
| `wait`         | no       | `true`                           | Wait for completion and stream logs; set `false` to submit and return.       |

## Outputs

| Output           | Description                                                       |
| ----------------- | ------------------------------------------------------------------- |
| `BADGR_JOB_ID`    | Badgr job ID.                                                      |
| `BADGR_STATUS`    | Final Badgr status, or `submitted` when `wait: false`.             |
| `BADGR_COST`      | Final job cost in USD.                                             |
| `BADGR_RUN_URL`   | Badgr evidence and artifact URL — stays retrievable after teardown. |

## Authentication and secrets

`BADGR_API_KEY` authenticates job creation, polling, and cancellation, and is never sent to the remote command. Supported model credentials present in the step environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`) are forwarded only to the authorized runtime. The worker redacts secret-like environment values from stdout/stderr before they reach persisted Badgr evidence, while the Action masks every credential it holds — API key, GitHub token, forwarded model keys — with `::add-mask::` before any of it can reach the GitHub workflow log.

For private repositories, pass `github-token: ${{ github.token }}` or set `GITHUB_TOKEN` in the step environment; the token is masked and forwarded to the worker as `BADGR_GITHUB_TOKEN` so it can clone the commit, and is also available to the remote command as `GITHUB_TOKEN`.

## Failure and cancellation

A workload command failure is a workload failure and is not silently retried on another route. If the GitHub workflow run is canceled, the Action calls the existing Badgr teardown operation. Cancellation from GitHub is an optimization only — the server-enforced `max-cost`, `max-runtime`, completion teardown, and receipt stay in effect even if the GitHub runner disappears mid-job.

## Not included

This Action is a request translator for GitHub workflow context, not an execution platform of its own. It does not implement scheduling, routing, billing, or teardown — those remain part of Badgr Jobs, and `BADGR_RUN_URL` is the source of truth for full logs, artifacts, receipts, and evidence.
