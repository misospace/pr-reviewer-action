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

## Second stall: run 49655080081 on `4d1f552f`

The first bounded run cleared the `gitea-fork-trust` hang and ran further, then
stalled again. The TypeScript job reported 5,357 test results (5,166 pass, 191
fail) between 21:46:01 and 21:47:10 UTC, printed no summary, and sat silent for
13.5 minutes until the 15-minute job timeout cancelled it. Zero per-test
timeouts fired (`grep -c "timed out"` = 0), so no test was stuck; every failure
was a fast assertion failure.

### Measured mechanism

Log forensics (per-file test-name matching against the log, 250 files):

1. Every file alphabetically up to and including `run.test.js` reported its
   complete test list. The last reported test overall was `run.test.ts`'s
   `#1681 r7` at 21:47:10.33.
2. The 51 files from `runtime.test.js` to `workflow-inputs.test.js` plus
   `tests/harness/kubernetes-route.test.js` reported zero tests: they never
   started. The runner queues files as worker slots free; the queue froze with
   51 files unlaunched.
3. Since no test timed out and every launched file finished its list, the
   processes holding the slots had completed their tests and then refused to
   exit — open handles keep a file process (and its slot) alive after the last
   result. This is the same handle-leak class the first hang had, now without
   the `gitea-fork-trust` defect.

The exact lingering process cannot be named from the log alone (the runner
prints no per-process exit events). Source audits of the final active cohort
(`review-boundary` … `run`, the last 16 files to finish) found no unbalanced
server cleanup: `run.test.ts` carries 118 `startMockServer` creations against
119 closes, every creation followed by a close, all git usage synchronous
(`execFileSync`), no intervals, spawns, workers, or pools anywhere in the file.
The keep-alive class is bounded and self-healing: `server.keepAliveTimeout`
defaults to 5000 ms, and a probe that fetches then closes in `t.after` exited
the file process in 0.29 s. The remaining unbounded-handle candidates are
production-side (the inference governor's per-waiter deadline timers in
`src/model/governor.ts:215` are cleared only on cancel/dispatch; an orphaned
waiter would hold its file process until the deadline fires) — reported, not
fixed, since `src/` is out of package scope.

### Runner semantics probed on Node 26 (CI's version)

CI's TypeScript job runs `node-version: '26'` (`.github/workflows/ci.yaml`),
matching the local probe runtime. Probes ran as throwaway micro-files outside
the suite (never the suite itself):

| Probe | Result |
|---|---|
| `--test-timeout` vs a file leaking a server handle after a fast passing test | Timeout does NOT bound the file: it bounds tests (and `t.after` hooks — a hanging after hook fails at the timeout), but a file whose process lingers after its tests finish hangs the runner indefinitely. |
| `--test-force-exit` vs the same leak | Runner exits cleanly (144 ms single-file; 270 ms with a queued healthy file behind the zombie at `--test-concurrency=1`). Queued files are NOT abandoned: the healthy file still ran and reported. No orphan processes remained after exit. |
| `--test-force-exit` vs a registered-but-stuck test (no timeout) | Force-exit waits: a pending test is not "finished", so only `--test-timeout` can fail it. |
| `--test-force-exit` vs a module-load hang (top-level `await` that never settles) | Runner fails the file fast (121 ms) and exits. |
| Default isolation | Process isolation: a healthy file completed while another leaked. |

`--test-force-exit` is stable since Node v22.0.0 (v20.14.0 backport), so every
runner this repo uses (CI: 26 and 24; `engines`: >=22) supports it.

### Fix

`--test-force-exit` added to the `package.json` `test` script next to the
existing `--test-timeout 60000`. Together they bound every hang class: stuck
tests fail at 60 s, hanging after-hooks fail at 60 s, module-load hangs and
lingering handles cannot keep the run alive. Per-file wall-clock bounds are not
a native runner capability — there is no per-file timeout flag, and a wrapper
loop around each file would be new infrastructure, so none was added; the
job-level `timeout-minutes: 15` remains the outer backstop.

### Measured suite shape

Per-file totals from the log's own per-test durations (matched by test name;
template-named tests excluded):

| File | Total test time | Tests |
|---|---:|---:|
| `controller-daemon-checkpoints` | 33.1 s | 12 |
| `controller-daemon` | 13.6 s | 78 |
| `engine-terminal-loop` | 11.5 s | 31 |
| `controller-main` | 10.6 s | 64 |
| `executor-local` | 10.3 s | 63 |
| `acquisition-mirror` | 9.3 s | 38 |
| `acquisition-workspace` | 7.6 s | 25 |
| `gates` | 6.4 s | 14 |
| `run` | 5.9 s | 133 |
| `engine` | 5.1 s | 38 |

The suite is not too slow: ~70 s of test wall time at the runner's default
concurrency (`ncpu - 1`; 4-core hosted runner → 3). The 15-minute job bound has
ample headroom once the stall class is fixed. The 51 unlaunched files carry the
remaining ~1,000 tests and will run for the first time on the next CI run.

## Lifecycle audit

Completed across the package. One fix was required:

| File | Resource | Fix |
|---|---|---|
| `tests-v3/runtime.test.ts` | detached descendant process that escapes the runner's process group ("descendant that escapes the process group is swept by the snapshot" test) | `t.after()` registered right after the pid-file read, SIGKILLing the escaped pid if still alive; no-op once the sweep reaped it |

Verified clean without change (cleanup registered at acquisition or in
`finally`/`t.after`, or waits bounded by design): `ingress-gitea-events`,
`safe-fetch`, `gateway`, `golden-replay`, `executor-kubernetes-credential-store`,
`system-prompt-file-ref`, `admin-oidc`, `action-follow-up`,
`action-publish-env`, `action-publish-status`, `action-rereview-comment`,
`action-rereview-label`, `action-standards-base-ref`, `rereview-evidence`,
`review-handoff`, `run`, `controller-main`, `gate-workloads`,
`github-ancillary`, `ingress-github-webhook`, `controller-daemon`,
`controller-daemon-checkpoints`, `transport`, `config`, `executor-local`
(bounded sleeps; detached-fixture helpers all register their `stop()`),
`followup-durable-rate-limit` (spawns awaited via `Promise.all`),
`kubernetes-route`, `classification` (the `spawn` hit is a fixture string),
`admin-dashboard`, `admin-server`, `review-triage`, `standards-base-ref`,
`verdict-contract-corpus`, `rereview-scope`, `engine`, `mcp-host`,
`syntax-context-provider` (deadline-raced waits via `withDeadline`),
`ci-observation`, `controller-publication`, `queue-scheduler`.

Known non-fixes, recorded deliberately: `tests-v3/helpers.ts` `close()` is
`server.close(cb)` only (no `closeAllConnections`); changing it would touch ~37
consumers, and the keep-alive class is bounded at 5 s plus the new
`--test-force-exit` backstop. `execFileSync` fixture commands and short bounded
`setTimeout` sleeps are not the documented hang class. `runtime.test.ts` tree
tests rely on `runProcess` terminating their self-terminating 60 s `sleep`
fixtures (documented in-file).

## Failing-test inventory: v4 cutover (run 49655080081)

191 tests failed. `src/run/review.ts` is now a shim over `runReviewEngine`, so
every legacy test drives the v4 engine with retired fixtures: synthetic SHAs
(`"a".repeat(40)`) meet the snapshot authority gate (`review snapshot refused
(commit_not_found)` in the job log) and retired verdict shapes meet the terminal
contract. Policy applied per test: retired subject → delete (whole file when
nothing live remains); live invariant (exact-head publication, attestation
agreement, superseded head at publication, secret masking, run-dir trust, fork
separation, commit-bound native writes, verdict never reconstructed from
scalars) → migrate to the v4 shape; generated-asset failures → verified against
the tree, fixed or reported. No `any`/casts added anywhere. Table follows, built
as the edits land.

### Production defect reported (not fixed; `src/` and generated assets out of scope)

`action.yml` on this commit is stale, contradicting the assumption that it is
current: 179 inputs vs the contract's 116 (63 retired inputs still declared,
matching `docs/audits/v4-residues.md` §2.1 exactly), and 28 outputs vs 23 (the
five retired `confidence-*` outputs). Regeneration via
`scripts/generate-action-yml.mjs` is the fix; the two `action-yml.test.ts`
failures are legitimate detections of it and were left untouched.