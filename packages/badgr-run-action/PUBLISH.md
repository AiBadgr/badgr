# Publish aibadgr/badgr-run

This folder is a **public-only** export. Do not commit it back into the private monorepo.
Source lives in `packages/badgr-run-action` inside the private gpu-ai repo.

## Status: stable

The real GitHub Actions → production Badgr smoke test has passed. `v1.0.0` is published
and the floating `v1` tag points at it.

```text
v0.1.0  → first public pre-release, immutable
v1.0.0  → first stable release, immutable
v1      → movable major-version tag pointing at v1.0.0
```

## Publish

```bash
npm run publish:badgr-run
```

This exports, commits, and tags the version read from
`packages/badgr-run-action/package.json`, then pushes `main` and that version tag.
Because the major version is `1`, the script also creates/moves the floating `v1` tag
to point at the new release.

## Draft the GitHub Release (Marketplace listing)

Open `https://github.com/aibadgr/badgr-run/releases/new` and fill in:

| Field                | Value                                                              |
| --------------------- | ------------------------------------------------------------------- |
| Tag                  | `v1.0.0`                                                           |
| Release title        | `Badgr Remote Run v1.0.0`                                          |
| Primary category     | `Continuous integration`                                           |
| Secondary category   | `AI Assisted` — not `Utilities`. This targets agents, Playwright, evals, and scheduled AI jobs, not generic CI runners. |
| Pre-release           | No                                                                 |
| Set as latest release | Yes                                                                |

Description:

```markdown
First stable release of Badgr Remote Run.

Run a GitHub workflow command remotely as a bounded Badgr Job while GitHub continues to
handle the trigger.

​```yaml
- uses: aibadgr/badgr-run@v1
  with:
    command: npx playwright test
    max-cost: 2
    max-runtime: 30
  env:
    BADGR_API_KEY: ${{ secrets.BADGR_API_KEY }}
​```

Includes:
- remote command execution through Badgr Jobs
- exact repository/commit execution
- hard cost and runtime limits
- streamed logs and status
- pass/fail propagation
- cancellation and teardown
- job ID, status, cost and run URL outputs

This Action is a thin adapter over Badgr's existing remote execution API. It does not
replace GitHub Actions scheduling or workflow triggers.
```

## Verify (GitHub Action)

In any repo with `BADGR_API_KEY` secret:

```yaml
- uses: aibadgr/badgr-run@v1
  with:
    command: echo hello
    max-cost: 0.10
    max-runtime: 5
  env:
    BADGR_API_KEY: ${{ secrets.BADGR_API_KEY }}
```
