# Badgr Remote Execution Adapters

## User flow

Previously, a workflow's `run:` step executed the command on the GitHub runner. With the Badgr Run Action, GitHub still handles `push`, `pull_request`, `workflow_dispatch`, `schedule`, and other workflow triggers, but hands one command to Badgr:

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
→ existing `POST /v1/run` creates the bounded Badgr execution
→ the shared run lane clones and checks out the commit, routes compute, and executes
→ existing Job logs stream to the GitHub step
→ existing Job status, cost, receipt, and evidence return as Action outputs
→ the shared Job lifecycle confirms teardown and retains artifacts
```

## Inputs and outputs

`command` and `max-cost` are required. `max-runtime` defaults to 60 minutes, `source` defaults to the triggering repository, `ref` defaults to the triggering commit, `github-token` is optional and falls back to `GITHUB_TOKEN`, and `wait` defaults to `true`. The token is forwarded as `BADGR_GITHUB_TOKEN` so the worker can clone private repositories, and is also available to the remote command as `GITHUB_TOKEN`.

The outputs are `BADGR_JOB_ID`, `BADGR_STATUS`, `BADGR_COST`, and `BADGR_RUN_URL`. Badgr remains the source of truth for full logs, artifacts, receipts, and teardown evidence.

`command` must be the workload command itself (for example `npx playwright test`), not `badgr run` or `badgr launch`. The `uses: aibadgr/badgr-run@v1` step already submits the remote Badgr Job — wrapping `command` in another `badgr run`/`badgr launch` invocation would try to launch a second, nested Badgr job from inside the first one.

## Remote Execution Adapter contract

Adapters share a deliberately small contract: `source`, `ref`, structured `command` argv, `maxCost`, `maxRuntimeMinutes`, resource choice, approved environment, and a display name. The translator in `packages/badgr-run-action/contract.js` converts that neutral request into the existing `POST /v1/run` shape. It does not schedule, route, execute, bill, or tear down anything itself.

The first proof is `agent-toolkit loop run daily-triage`, implemented by `agent-toolkit.js` as the backend mapping Rahul confirmed fits their interchangeable platform design. It supplies the repository, exact ref, GitHub token, LLM environment, hard limits, and structured agent-toolkit argv to the same run primitive. `aibadgr/badgr-run@v1` is adapter number two and maps GitHub workflow context through the identical translator.

This contract is not a generic adapter SDK or framework. It contains only the fields required by these executable integrations.

The monorepo source is exported into the public `badgr/run` Action repository with `npm run export:badgr-run -- <output-directory>`. The exported root contains `action.yml`, the adapter, the translator, the usage README, the license, and a generated `package.json` declaring `"type": "module"` — required because `runs: using: node20` does not auto-detect ES module syntax without it — so the stable `v1` ref is directly executable by GitHub.

## Authentication and secrets

`BADGR_API_KEY` authenticates job creation, polling, and cancellation. The Action never sends that key to the remote command. Supported model credentials present in the step environment are forwarded only to the authorized runtime. The worker redacts secret-like environment values from stdout/stderr before printing them or sending completion data, and the backend applies its credential-pattern redaction before logs, artifacts, and receipts are returned.

For private repositories, pass `github-token: ${{ github.token }}` or set `GITHUB_TOKEN` in the step environment. The Action masks the token before submitting or streaming any job output.

## Failure and cleanup contract

Infrastructure failures before command execution may use the existing approved-route fallback. A command failure is a workload failure and is not retried on another route. When the workflow is canceled, the Action calls the existing deployment teardown operation. Cancellation is only an optimization: the server-enforced maximum cost, maximum runtime, completion teardown, provider deletion confirmation, and receipt remain active if the GitHub runner disappears.

GitHub Artifact storage is not required. Evidence for the run remains retrievable through `BADGR_RUN_URL` after the remote machine is destroyed.
