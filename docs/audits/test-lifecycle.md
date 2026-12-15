# Test lifecycle audit: the v4 test package

Date: 2026-12-15. Package: test-lifecycle/timeout work on branch `v4/runtime`.
Scope: `tests-v3/`, `tests/harness/`, the `test` script in `package.json`, and the
timeout settings in `.github/workflows/ci.yaml` and `.github/workflows/codeql.yml`.
Production code (`src/`) was not edited. Defects found there are reported, not fixed.

Verification mode: read-only. The compiled tree `.test-build` is stale (built
2026-12-15 11:20, sources edited after that), and a fresh build needs `npm`, which
this package forbids. Single-file probes were therefore impossible. Every change was
verified by reading the live code paths it touches. Each seam is named in its section.

## The hang and its fix

Runs 49624490469 and 49624714143 on the `v4/runtime` branch of PR #1994 hung and
were cancelled by hand. Wall time was 1769 s and 1339 s. Both TypeScript jobs stopped
after the line `gateway: Action mode stays unaffected`, about 46 s into the 127 s
suite. The suite printed 2,480 of its 7,708 test results and never printed a summary.
The last file to finish was `tests-v3/gitea-fork-trust.test.ts`.
The measured mechanism is in `docs/audits/ci-performance-audit.md`, section 1. Two
mechanisms combined:

1. `node --test` ran with no per-test timeout. The default for `--test-timeout` is
   `Infinity`. A test file that leaves a handle open never ends.
2. No job in `ci.yaml` or `codeql.yml` set `timeout-minutes`. A grep at audit time
   found zero occurrences in both files.

The old engine test in `tests-v3/gitea-fork-trust.test.ts` carried the defects that
produced those open handles:

- It called the legacy `runReview` entry with synthetic SHAs (`"a".repeat(40)` and
  `"b".repeat(40)`) and a plain temp directory as the workspace. The v4 review path
  re-verifies the reviewed head against a real object database before any model call.
  A plain temp directory cannot satisfy that gate.
- Its mock verdict used the retired response shape (`verdict`, `review_markdown`,
  `smart_review_requested`). The v4 terminal loop parses a different contract, so the
  run could not settle on a verdict.
- It asserted retired artifacts: `tool-harness.json` with skip reason `fork-pr` and
  `evidence-providers.json` with `configured: false`.
- It closed the mock model server (`model.close()`) outside any `finally`. If the
  test body threw or hung, the server handle stayed open, and the test process never
  exited. With no per-test timeout, `node --test` waited forever.

The fix has two layers.

1. The test now runs the real v4 path. It builds a real local git fixture (base and
   head commits), a real smart-HTTP forge that serves the fork head over
   `refs/pull/7/head`, and a Gitea platform mock whose PR object vouches for the same
   real commits. The mock model returns the terminal verdict body the loop accepts.
   Cleanup is registered with `t.after()` right after each acquisition, and the
   per-run Gitea instance closes in a `finally`.
2. Package-wide bounds catch every remaining case: a 60 s per-test timeout,
   `timeout-minutes` on every job in both workflows, `timeout` wrappers around the
   pytest and bash-suite invocations, and concurrency cancellation of superseded pull
   request runs. A hung test now fails red in about three minutes instead of holding
   two runner slots for 22 to 29 minutes.

## Files migrated

### `tests-v3/gitea-fork-trust.test.ts` (engine test, section 3)

The test keeps the guarantee it was written for: the fork flag is derived from the
object the Gitea instance serves, never supplied by the host, and a Gitea-forked PR
gets exactly the fork restrictions every other family gets. The same-repository
control proves the restrictions are the fork's, not a blanket disable.

What changed in the migrated engine test:

- Entry point: `runReview` (legacy) became `runReviewEngine` (the v4 production path).
- Workspace: a plain `mkdtempSync` directory became a real repo with a base commit and
  a head commit, created under a realpath'd temp dir. The fork lane's bare-object
  cache refuses symlinked path components, so the real path matters.
- Commits: synthetic SHAs became the real SHAs of the fixture commits. The PR object
  vouches for those same SHAs, so the snapshot authority gate and the bare-store
  acquisition read one identity.
- Forge: a smart-HTTP git fixture (`tests-v3/acquisition-fixture.ts`) serves the fork
  head over `refs/pull/7/head`. The mock Gitea instance serves the PR object over
  `/api/v1`. The PR read and the git fetch are separate surfaces, as in production.
- Verdict: the retired shape became the terminal contract's clean approve
  (`decision`, `summary`, `findings`, `unknowns`, `priorFindingChecks`) inside the
  OpenAI `chat.completion` envelope. The envelope matches the reference
  `openAiBody` shape in `tests-v3/engine-terminal-loop.test.ts`.
- Assertions: the retired artifact reads became live-behavior reads. The fork run must
  advertise no tools on the wire, settle `finalDisposition` as `incomplete` with
  reason `approval_withheld`, and report `reviewedHeadSha` equal to the commit the
  forge served. The control run must advertise its tools and certify
  (`approve` / `approval_certified`). Model requests are split between the two runs by
  count, so every request of each run is checked, not just the first or last.
- Cleanup: every server and temp dir registers with `t.after()` at acquisition. The
  per-run Gitea instance closes in a `finally` inside `runOne`.

Tests 1 and 2 (fork derivation, Gitea==Forgejo equivalence) and the precheck
`comment-fork-pr` test were already correctly cleaned up. They protect live behavior
and stay. Two fixture adjustments support the migration: `giteaPr` gained optional
`headSha`/`baseSha` overrides (the derivation tests still use no commits), and the
mock files listing now matches the actual diff content (1 addition, 0 deletions).

Seams checked against live code during the migration:

- `ReviewRequest` and `ReviewDependencies` field shapes match the reference
  `engineRequest`/`runEngine` helpers in `tests-v3/engine-terminal-loop.test.ts`.
- Admission takes `base_sha`, `head_sha`, and `is_fork_pr` from the served PR object
  (`normalizePrIdentity` in `src/precheck/decide.ts`).
- Fork head acquisition resolves the clone endpoint from the effective forge URL
  (`cloneEndpointFor` in `src/engine/fork-acquisition.ts`) and the token through
  `forgejoTokenFromEnv`. `FORGEJO_TOKEN` arrives from the `forgejo-token` input
  (`stageEnvFromConfig` in `src/run/env.ts`).
- Certification requires `publish-mode: review_verdict` (`certificationMode` in
  `src/engine/review.ts`). The test passes it, so the control can certify.
- A fork's approval is withheld through `approvalScopeAllowed` in `src/engine/review.ts`
  and the `approval_withheld` branch in `src/disposition/final.ts`.
- The fork lane disables tools (`toolsDisabled` in `src/engine/review.ts`). The
  same-repository lane lists the pinned tree and advertises tools.
- The CI gate never launches because `CI_STATUS_CHECK` is unset, so the run does not
  wait on CI evidence.

## CI timeouts

Phase 1 of `docs/audits/ci-performance-audit.md`, implemented as directed. Phase 2
(job merges, path filters, moving publish validation) is not implemented. No
`--test-force-exit` was added. No existing timeout was raised: both workflows had
none before this change.

### `package.json`

The `test` script gained `--test-timeout 60000` on its `node --test` invocation. The
slowest measured test is 15.1 s, so 60 s is a 4x margin. A timeout is a red test, so
nothing is masked. Both CI invocations of the suite (`npm test` in
`validate-typescript` and `validate-runtime-floor`) run this script, so both inherit
the bound from the one place it is defined.

### `.github/workflows/ci.yaml`

`timeout-minutes` on every job. Values come from the audit's measured uncontended
durations with headroom:

| Job | Measured runner time | `timeout-minutes` | Headroom |
|---|---:|---:|---:|
| `validate-typescript` | 136-159 s | 15 | about 5.6x |
| `validate-runtime-floor` | 128 s | 15 | about 7x |
| `validate-python` | 190-202 s | 10 | about 3x |
| `validate-static` | 50 s | 5 | about 6x |
| `validate-bash` | 72 s | 5 | about 4x |
| `validate` (aggregate) | 3 s body | 3 | slot wait only |

Two `timeout` wrappers bound the invocations that can wedge a runner:

- The pytest step runs as `timeout --preserve-status 600 pytest ...` (measured
  179.2 s, about 3.4x headroom).
- Each auto-discovered bash suite runs as `timeout 120 bash "$t"` (8 suites, 61 s
  measured total).

A concurrency block cancels superseded pull request runs:

```yaml
concurrency:
  group: ci-${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}
```

Only pull request events cancel. Pushes to `main` never cancel, because a cancelled
main run leaves the tree unvalidated and nothing re-runs it.

The aggregate `validate` job is unchanged. Confirmed in the file: it runs with
`if: ${{ always() }}`, and its loop still compares each dependency result to the
literal string `success`. No `if` was added that could let a skipped or cancelled job
satisfy it. A cancelled run reports no success for its SHA, which is the fail-closed
direction.

### `.github/workflows/codeql.yml`

The `analyze` job (both matrix languages) gained `timeout-minutes: 20`, the audit's
proposed value. Measured uncontended: 175 s (javascript-typescript) and 72 s
(python).

### Known bounded gap

The semantic-eval gate runs its own single-file `node --test` without the per-test
flag (`scripts/run_semantic_eval_ci.py`, argv built at line 91). It is outside this
package's scope. The `validate-python` job's 10-minute bound covers it.

## Lifecycle audit (pending)

Not started. Plan: scan `tests-v3/*.test.ts` and `tests/harness/*.test.ts` for HTTP
servers, subprocesses, timers, listeners, and sockets opened outside cleanup scope,
and for unbounded waits. Fix each with `t.after()` or try/finally. Report the count
fixed per file.

## Source-binding inventory (pending)

Not started. Plan: list, alphabetically after `gitea-fork-trust`, the test files that
drive `runReviewEngine` or `actionMain` with inputs the verified source-binding
contract cannot satisfy (synthetic SHAs, plain temp-dir workspaces). Migrate the files
that protect live behavior; delete only the files that protect retired behavior.