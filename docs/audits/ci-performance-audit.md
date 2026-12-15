# CI performance audit: pull request validation

Date: 2026-12-15. Auditor: read-only pass over the `v4/runtime` checkout plus
`gh` reads of `misospace/pr-reviewer-action`. No workflow, script, or
configuration file was changed. The one file written is this one.

Goal: an evidence-based plan to take ordinary pull request validation from the
observed 11 minute critical path and the recent 20 minute hangs down to 3 to 5
minutes. No safeguard is weakened.

Headline finding first. The measured median critical path for a pull request is
233 seconds (3.9 minutes), not 11 minutes. The 11 minute and 20 minute
experiences come from two things that are not test work: a hung test process
that holds two runner slots for 22 to 29 minutes, and the queue delay that the
hang then inflicts on every other pull request in the same window. The measured
p90 critical path is 441 seconds and the worst non-hang value is 870 seconds.
The work inside the jobs is already small. Deleting the hang class and reducing
the number of jobs that compete for slots is where the time is. The measured
floor for the required gate is about 185 seconds, because the required CodeQL
JavaScript analysis alone costs 175 seconds of real query work.

## 1. Measured baseline

Source: `gh run list`, `gh run view --json jobs`, and
`gh api repos/misospace/pr-reviewer-action/actions/jobs/<id>` for step timings.
Logs came from the same endpoints. Branch protection on `main` requires two
contexts: `validate` and `Analyze (javascript-typescript)`. So the critical path
for a pull request is: run created to the later of the CI aggregate `validate`
check and the CodeQL `Analyze (javascript-typescript)` check.

### Per job, uncontended run

Main-push run 49299994247 and pull-request run 49536954774 both ran with no
queue wait. Values are seconds.

| Job | Queue | Runner | What the runner time is made of |
|---|---:|---:|---|
| validate-typescript | 3 | 136 (main) / 159 (PR) | container init 12-15, `npm ci` 2.2, `npm run typecheck` 2.3, `npm run build` 0.3, `tsc -p tsconfig.test.json` about 2.5, `node --test` 127.4 |
| validate-python | 3 | 190 (main) / 202 (PR) | setup-python 1-5, `pip install` 3, setup-node 2-6, `npm ci && npm run build` 3, py_compile 0, semantic gate 4-5, artifact upload 1-2, `pytest` 179.2 |
| validate-runtime-floor | 3 | 128 | same suite as validate-typescript on Node 24, no Postgres, step time 121 |
| validate-bash | 2 | 72 | auto-discovered bash suites, step time 61 |
| validate-static | 3 | 50 | actionlint image build 25, shellcheck apt install 11, gitleaks 0-1, checkout with `fetch-depth: 0` 4, yamllint 1, ruby loads 0 |
| validate (aggregate) | 53 (main run), 2 (PR run) | 3 | one shell loop over `needs.*.result` |
| CodeQL Analyze (javascript-typescript) | 3 | 175 | init 17, analyze 143 |
| CodeQL Analyze (python) | 3 | 72 | init 15, analyze 45 |

Decomposition of the 143 second JavaScript analyze step, from the job log:
database creation and finalization 68 seconds (12:11:37 to 12:12:45), query
evaluation plus SARIF export 74 seconds (12:12:45 to 12:13:59), SARIF upload 0.6
seconds, server-side processing wait 5.3 seconds. This is real analysis work,
not overhead.

### Critical path and aggregate cost

Sample: the last 40 completed CI runs, each matched to the CodeQL run from the
same trigger. n = 32 successful pairs.

| Measure | Median | p90 | Max | Excluding hangs |
|---|---:|---:|---:|---:|
| Gate satisfied (both required checks) | 233 s | 441 s | 1769 s | 870 s |
| CI run wall | 224 s | 441 s | 1769 s | 870 s |
| CI mean wall | 310 s | | | |
| Leaf-job queue wait (slowest leaf) | 3 s | 250 s | 667 s | 667 s |
| Aggregate job wait for a slot | 3 s | 98 s | 160 s | 160 s |
| Longest single leaf job | 197 s | 215 s | 1758 s | 216 s |

Runner minutes:

| Scope | Per pull request | Daily volume, measured over 123 hours |
|---|---:|---:|
| CI (6 jobs) | 10.3 min (median, n=32) | 56 runner-min/day, 10.1 runs/day |
| CodeQL (2 jobs) | 4.1 min | 41 runner-min/day, 10.7 runs/day |
| AI PR Review (1 job) | 0.2 to 11.6 min | 70 runner-min/day, 15.8 runs/day |
| Publish images (2 jobs) | 0.6 to 0.8 min | 13 runner-min/day |
| Publish chart (2 jobs) | 0.1 to 0.2 min | 4 runner-min/day |
| Fork AI Review (2 jobs) | about 0.1 min | 3 runner-min/day |
| Total per pull request | about 17 runner-min across roughly 15 jobs | about 190 runner-min/day |

Cost: not measurable through the API. The `actions/workflows/<id>/timing`
endpoint returns an empty `billable` object for this repository. At the standard
GitHub-hosted Linux rate of $0.008 per minute, CI is about $0.08 per pull
request and the full per-pull-request fan-out is about $0.14. Treat the dollar
figures as an assumed rate, not a measurement.

### The hang, measured

Run 49624490469 and run 49624714143, both on the `v4/runtime` branch of PR #1994,
hung and were then cancelled by hand.

| Run | Wall | Runner-minutes | Hung jobs | Idle time inside the hung step |
|---|---:|---:|---|---:|
| 49624490469 | 1769 s (29.5 min) | 62.6 | validate-typescript, validate-runtime-floor | 20 min 51 s |
| 49624714143 | 1339 s (22.3 min) | 49.0 | validate-typescript, validate-runtime-floor | about 22 min |

From the log tail (`/private/var/folders/.../ci-hang-ts.log`): the last test line
is `gateway: Action mode stays unaffected` at 19:15:42.056. The next line in the
step is `##[error]The operation was canceled.` at 19:36:33.423. The suite printed
2,480 `pass` marks and no summary line. A green run reports 7,708 tests, 7,707 of
them passing, plus a summary. So the run hung about 46 seconds into a 127 second suite, with roughly
5,200 tests never executed, and then sat idle until a person cancelled it.

Two mechanisms combine:

1. `npm test` runs `node --test` with no per-test timeout. Node documents
   `--test-timeout` with a default of `Infinity`, so a test file that leaves a
   handle open never ends. The last file to finish in the hung runs is
   `tests-v3/gitea-fork-trust.test.ts`, which opens mock HTTP servers and
   temporary directories.
2. No job in `ci.yaml` or `codeql.yml` sets `timeout-minutes`. Confirmed by
   grep: `ci.yaml` and `codeql.yml` contain zero occurrences. Only
   `ai-pr-review-fork.yaml`, `eval-harness.yaml`, `harvest-human-findings.yaml`,
   `self-hosted-qualification*.yaml` set one.

The hang is not free to bystanders. Renovate PR run 49626386685 was created at
19:22:26, while the two hung runs above already held four slots. Its five leaf
jobs started at 19:23:34, 19:25:50, 19:27:17, 19:28:12, and 19:28:17. Its CI wall
was 592 seconds against a 210 second typical value, and its aggregate `validate`
job then waited 104 seconds for a slot. One hung branch made every unrelated
pull request in that window about four minutes slower.

### Not measured

- Runner pool size and the organization concurrency limit. The Actions API does
  not expose them to a repository token. The queue figures above are inferred
  from observed start times.
- Billing and included minutes. See the cost note above.
- The organization code-scanning alert threshold that turns new alerts into a
  failing status check. See section 3.
- Local suite timings. Running `npm test` locally is refused: the `typecheck`
  and `build` scripts regenerate tracked files
  (`scripts/clean-generated-assets.mjs`, `generate-v3-contract.mjs`,
  `generate-action-source.mjs`), which modifies other workers' checkouts.
- Whether `--cov` is a material share of the 179 second pytest run. The split is
  not visible in the log.

## 2. Material costs, ranked

Each row is measured. The last column names the regression the cost prevents.

| Rank | Cost | Measured | What it protects |
|---|---|---:|---|
| 1 | `node --test` with no timeout, when a file leaks a handle | 1,290 to 1,731 s of dead step, twice per hung run | Nothing. It is a defect, not a safeguard. It also hides 5,200 unrun tests |
| 2 | Queue delay caused by that hang | other PRs: leaf queue up to 667 s, CI wall 592 s vs 210 s typical | Nothing |
| 3 | `pytest` battery in validate-python | 179.2 s, 2,031 tests, coverage 89.56 percent against an 80 gate | The retained Python tooling: eval harness, harvest, fork gate, judge, semantic-eval modules |
| 4 | `node --test` full suite | 127.4 s wall, 7,708 tests, sum of measured test durations 323 s | The shipped TypeScript runtime: verdict policy, publishing, transport, platform adapters, credential masking |
| 5 | CodeQL JavaScript analyze | 143 s step, 68 s extract and finalize plus 74 s queries | `src/` injection, SSRF, path traversal, token handling. This is a required context, so it is the floor of the gate |
| 6 | `node --test` repeated on Node 24 | 121 s step | The `runs.using: node24` claim in `action.yml`. The Node 26 typings alone let an API that Node 24 lacks pass |
| 7 | CodeQL Python analyze | 45 s step | The retained Python tooling, same classes as above |
| 8 | Postgres container init in validate-typescript | 12 to 15 s | Real transaction, CAS, and race semantics for the #736 control-plane battery in `tests-v3/state-postgres.test.ts` |
| 9 | actionlint Docker action image build | 25 s | Workflow syntax and expression errors that GitHub only reports at dispatch time |
| 10 | `apt-get update` and `apt-get install shellcheck` | 11 s | Nothing extra. shellcheck is preinstalled on GitHub-hosted Ubuntu images (0.9.0-1 on Ubuntu 24.04, 0.11.0-2 on Ubuntu 26.04) |
| 11 | Aggregate `validate` job slot wait | 3 s median, 98 s p90, 160 s max | The fail-closed aggregate gate itself. The job body costs 3 s |
| 12 | setup-node, setup-python, checkout across 6 CI jobs | 1 to 8 s each, about 35 s per pull request total | Fresh, pinned toolchain per job, which is what keeps jobs independent |
| 13 | bash suites in validate-bash | 61 s step | Release tagging, packaging, bootstrap contract, and other shell-level contracts |
| 14 | Publish images and Publish chart PR validation | 4 jobs, 0.7 to 0.9 min | Image and chart build breakage. Never gates merge today |
| 15 | gitleaks full-history scan, including `fetch-depth: 0` | 0 to 1 s step, about 3 s extra checkout | Hardcoded credentials in committed history. Cheap, keep it |
| 16 | All compile and generate work, per job | `npm ci` 2.2 s (23 packages), `typecheck` 2.3 s, `build` 0.3 s, test build about 2.5 s | Generated asset drift and type errors. Total about 5 s, so no shared build step is warranted |

The important shape: rank 3 and rank 4 are the only test costs above two
minutes, and rank 4 is already parallel inside its own process (323 s of test
work in 127 s of wall time). The long tail in the suite is narrow. 69 of the
7,708 tests take at least one second, and they account for 210 s of the 323 s
total. The
single slowest test takes 15.1 s. Those facts bound what any amount of sharding
can buy.

## 3. Code scanning findings

Two different things are reported under the CodeQL name, and they disagree by
design on pull request #1994 (head `cef129c4`).

| Check run | Conclusion | What it means |
|---|---|---|
| `Analyze (javascript-typescript)` (job 152847525390, run 49629816343) | success | The analysis ran and the SARIF upload completed |
| `Analyze (python)` (job 152847525844, run 49629816343) | success | Same, for Python |
| `CodeQL` (check run 152848427310, no job) | failure | Title: "31 new alerts including 1 high severity security vulnerability" |

Why the aggregate fails while both analyses pass: the `analyze` step reports
success when the query run succeeds and the results upload. Findings are data,
not build errors, so an alert count never changes a job conclusion. The failing
`CodeQL` run is not a workflow job. GitHub creates it from the stored alerts, and
it compares the alerts that CodeQL attributes to code changed by the pull
request against the base branch. Its own summary states the composition:

```
Security Alerts: 1 high
Other Alerts: 3 warnings, 27 notes
_Alerts not introduced by this pull request might have been detected because
the code changes were too large._
```

Enforcement detail, and its limit: repository branch protection on `main` lists
only two required contexts, `validate` and
`Analyze (javascript-typescript)`. The repository has no rulesets
(`GET /rulesets` is empty) and code scanning default setup reports
`not-configured`, so this is advanced setup driven by `codeql.yml`. The blocking
threshold therefore lives in code scanning settings above the repository
(organization security policy), which a repository token cannot read. Treat that
as an unverified inference. The observable facts are that the alert-comparison
check fails and the two analysis jobs pass.

The single alert that matters is new on this branch:

| Rule | Severity | Path and line | Status |
|---|---|---|---|
| `js/insecure-temporary-file` | high (security) | `src/acquisition/mirror.ts:70` | New on the branch. Message: "Insecure creation of file in the os temp dir" |

Open alerts on `main` (24 total, all with their most recent instance on
`refs/heads/main`, so none is introduced by this branch). "In the PR set" marks
the six that the pull request re-surfaces because CodeQL re-detected them inside
changed code.

| # | Rule | Severity | Path:line | Created | In the PR set |
|---|---|---|---|---|---|
| 233 | js/comparison-between-incompatible-types | warning | `src/routing/tiers.ts:209` | 2026-10-15 | yes |
| 236 | js/unused-local-variable | note | `tests-v3/golden-replay.test.ts:615` | 2026-10-16 | yes |
| 317 | js/reflected-xss | error | `tests-v3/controller-main.test.ts:1237` | 2026-11-03 | no |
| 330 | py/unused-local-variable | note | `tests/test_eval_harness_real_pr_corpus.py:2494` | 2026-11-10 | no |
| 334 | js/file-access-to-http | warning | `src/executor/kubernetes-api.ts:361` | 2026-11-11 | no |
| 360 | js/unused-local-variable | note | `tests-v3/review-obligations.test.ts:22` | 2026-11-14 | no |
| 361 | js/unused-local-variable | note | `src/requirements/trace-plan.ts:25` | 2026-11-14 | no |
| 362 | js/unused-local-variable | note | `src/tools/loop.ts:131` | 2026-11-14 | no |
| 363 | js/unused-local-variable | note | `src/tools/harness.ts:38` | 2026-11-14 | no |
| 364 | js/unused-local-variable | note | `src/tools/harness.ts:54` | 2026-11-14 | no |
| 365 | js/unused-local-variable | note | `src/tools/harness.ts:941` | 2026-11-14 | no |
| 366 | js/unused-local-variable | note | `src/tools/harness.ts:4945` | 2026-11-14 | no |
| 367 | js/unused-local-variable | note | `tests-v3/requirement-trace-plan.test.ts:423` | 2026-11-14 | no |
| 368 | js/unused-local-variable | note | `tests-v3/run.test.ts:14` | 2026-11-14 | yes |
| 369 | js/unused-local-variable | note | `tests-v3/run.test.ts:5634` | 2026-11-14 | yes |
| 370 | js/unused-local-variable | note | `tests-v3/run.test.ts:6059` | 2026-11-14 | yes |
| 371 | js/unused-local-variable | note | `tests-v3/tools-harness.test.ts:83` | 2026-11-14 | no |
| 372 | js/useless-assignment-to-local | warning | `src/engine/review.ts:2448` | 2026-11-14 | no |
| 378 | js/unused-local-variable | note | `tests-v3/tangled-adapter.test.ts:13` | 2026-11-17 | no |
| 391 | js/file-access-to-http | warning | `src/executor/kubernetes-api.ts:309` | 2026-11-23 | no |
| 392 | js/file-access-to-http | warning | `src/executor/kubernetes-api.ts:312` | 2026-11-23 | no |
| 396 | js/unused-local-variable | note | `src/enforcement/completeness.ts:32` | 2026-11-28 | no |
| 404 | js/unused-local-variable | note | `tests-v3/classification.test.ts:4` | 2026-12-02 | yes |
| 412 | js/unused-local-variable | note | `src/requirements/ledger.ts:247` | 2026-12-09 | no |

The other 25 entries in the pull request set are new on the branch. Two of them
deserve attention:

| Rule | Severity | Path:line | Note |
|---|---|---|---|
| js/comparison-between-incompatible-types | warning | `src/engine/review.ts:1778` | `ciObservation` compared against null |
| js/constant condition (always true) | warning | `tests-v3/golden-replay.test.ts:468` | `published` always evaluates to true, so a branch in a publishing test never runs |

The remaining 22 are `js/unused-local-variable` notes, mostly unused imports in
test files: `src/engine/review.ts` (8), `tests-v3/inference-governor.test.ts`
(4), `tests-v3/run.test.ts` (already partly listed above),
`tests-v3/precheck.test.ts` (2), `tests-v3/review-bundle.test.ts` (2), and one
each in `src/acquisition/fork-acquisition.ts`,
`tests-v3/npm-review-inventory.test.ts`, `tests-v3/prompt-assembly.test.ts`,
`tests-v3/required-check-ci.test.ts`, `tests-v3/terminal-provider-failure.test.ts`,
`tests-v3/classification.test.ts`, and
`docs/audits/fixtures/signoff-context-measure/measure.ts`.

Read this as a latency issue, not only a hygiene issue. The gate counts alerts in
changed code, so a backlog of note-level alerts on `main` plus a large
architecture branch produces a 31 line wall around the one real finding. Two
notes on fixes:

1. The `queries: security-and-quality` configuration in `codeql.yml` is what
   pulls in the maintainability notes. Removing them weakens the scan, so do
   not do it silently. If the maintainer wants less noise, the honest options are
   to delete the unused imports (they are dead code either way) or to add a path
   classifier to the existing local pack so quality queries do not run over
   `tests-v3/**`. The second option trades away the signal that alert #317
   (`js/reflected-xss`) sits in a test file, so it needs a decision, not a
   default.
2. Do not plan on an alert baseline. The `analyze` action at the pinned commit
   `81959589` (v4.39.6) exposes no `alert-baseline` input. That was read directly
   from `analyze/action.yml` at that tag.

## 4. Target design

Two facts set the shape. First, the CI aggregate is the binding constraint today
by only about 30 seconds over the required CodeQL JavaScript job: 224 s against
178 s in run 49536954774. Second, that CodeQL job is 143 seconds of extraction
and query work. So the honest floor for the gate is about 185 seconds. Work
inside CI only matters down to that line. Below it, further leaf optimization
buys nothing while it adds jobs that compete for the slots that cause the tail.

### Phase 1: stop the hang and stop the queue

1. Add `timeout-minutes` to every job in `ci.yaml` and `codeql.yml`. Proposed
   values: 12 for `validate-typescript` and `validate-runtime-floor`, 10 for
   `validate-python`, 10 for the merged shell job, 3 for the aggregate, and 20
   for the CodeQL matrix jobs. Measured headroom against each ceiling is about
   5x.
2. Give `node --test` a per-test ceiling: `--test-timeout 60000`. Node documents
   the flag and documents the default as `Infinity`, which is why the hang in
   section 1 ran for 21 idle minutes. The slowest measured test is 15.1 s, so
   60 s is a 4x margin. A timeout is a red test, so nothing is masked.
3. Wrap each auto-discovered bash suite in `timeout 120 bash "$t"` and wrap the
   pytest step in `timeout --preserve-status 600 pytest ...`. A suite that wedges
   then fails its job instead of wedging the runner.
4. Cancel superseded pull request runs:

   ```yaml
   concurrency:
     group: ci-${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}
     cancel-in-progress: ${{ github.event_name == 'pull_request' }}
   ```

   Do not cancel pushes to `main`. A cancelled main run leaves the tree
   unvalidated, and nothing re-runs it.

Expected: the median stays about 233 s. The p90 drops from 441 s to roughly 250
to 280 s, because that difference is queue time and these four changes remove
queue time. The 1,339 to 1,769 second hangs become red jobs in about three
minutes. Each hung run stops burning about 55 runner-minutes.

### Phase 2: remove redundant work

| Change | Detail | Effect |
|---|---|---|
| Merge `validate-static` and `validate-bash` into `validate-shell-and-metadata` | One checkout with `fetch-depth: 0`, one `pip install --require-hashes`, then gitleaks, yamllint key-duplicates, actionlint, the ruby YAML loads, `bash -n`, shellcheck, the Forgejo smoke parse, and the auto-discovered bash loop last | Wall 105 to 125 s, still far under the critical path. Saves one runner slot per pull request and about 10 s of runner time. Security steps run first so they always report |
| Delete the `apt-get update` and `apt-get install shellcheck` step | shellcheck is preinstalled on the hosted Ubuntu images. Replace the install with a fail-closed presence test: `command -v shellcheck` or exit 1 | Removes 11 s and one network package install from every pull request |
| Leave `validate-typescript`, `validate-python`, and `validate-runtime-floor` alone | Do not merge them. A merge puts 340 s of serial work on the gate. Do not shard the 249 test files either: 127 s is not the critical path, and two more jobs make the queue worse | Neutral on the median, positive on the tail |
| Do not centralize the build | Measured duplicated work is about 5 s per job: `npm ci` 2.2 s across 23 packages, `typecheck` 2.3 s, `build` 0.3 s, test build about 2.5 s. A shared build job adds a serialized 20 to 30 s prefix plus an artifact upload and download for four consumers, and it moves `dist/` behind a download for the exact-head publication tests | Keep the generators (`clean-generated-assets`, `generate-v3-contract`, `generate-action-source`) inside `typecheck` and `build`, where a stale generated asset fails closed |

Expected: CI wall goes from 224 s to about 208 s, so the gate lands at about 208
to 215 s, which is 3.5 minutes. Jobs per pull request across all workflows go
from about 15 to 13.

### What moves off pull requests, and where its protection stays

These two workflows run on every pull request to `main` but are not part of the
required gate. Today they cost slots and protect nothing at merge time.

| Work moved | Failure class it catches | Where the protection stays |
|---|---|---|
| `publish-images` pull-request validation, 2 jobs | A Dockerfile, base image, or pinned image digest change that makes the controller or worker image fail to build. Renovate digest bumps are this class exactly | A path filter for `Dockerfile*`, `deploy/**`, and the workflow file, so a pull request that can break it still runs it. Every merge to `main`. A weekly rebuild, which is the only place that catches an upstream base-image move with no commit at all. The release path still builds before it publishes |
| `publish-chart` pull-request validation, 2 jobs | Chart lint, template, or packaging break that fails the release publish | A path filter for the chart tree, every merge to `main`, the weekly run, plus the release workflow itself |

Keep unchanged: `Charts` and `Site` are already path filtered. `AI PR Review` is
the largest single consumer at up to 11.6 runner-minutes, but it already declares
its own concurrency group, so repeated pushes do not stack reviews. `Eval
Harness` and `Harvest Human Findings` are already scheduled.

Keep on every pull request, unconditionally: the full Node 26 suite, the full
Node 24 floor suite, the whole pytest battery with its coverage gate, the semantic
regression gate, gitleaks over full history, shellcheck, yamllint duplicate keys,
actionlint, the credential and fork-trust tests, the exact-head publication
tests, and both CodeQL languages. Nothing in this plan moves a test off a pull
request.

### PostgreSQL stays real

`validate-typescript` keeps its `services.postgres` container: `postgres:19`
pinned by digest, the existing `pg_isready` health check, and
`PR_REVIEWER_TEST_PG_DSN` pointed at it. Do not mock the control-plane battery,
do not move it to `main`, and do not move it to a schedule. Its measured cost is
the 12 to 15 second container init, which makes it the cheapest safeguard in the
file. The one structural risk to guard is this: the battery skips when the DSN is
absent, so placement is what keeps it real. If the suite is ever split, keep the
service on exactly one shard and add a test that fails when any file reading
`PR_REVIEWER_TEST_PG_DSN` (today that is only
`tests-v3/state-postgres.test.ts`) falls outside the file list for that shard. Auto
discover that list, in the same spirit as the bash suite discovery, so a new file
cannot silently skip.

### Cancellation that cannot satisfy the gate

The aggregate keeps its current shape: `if: ${{ always() }}` plus the explicit
per-name loop over `needs.<job>.result`. Four reasons a cancellation cannot read
as green:

1. The loop compares against the literal string `success`. A `cancelled`,
   `skipped`, or empty result fails it. That is measured behavior: run
   49624714143 published `validate` as `failure` after its leaves were cancelled.
2. Never add an `if` condition that can skip the aggregate job itself. GitHub
   treats a skipped required check as satisfied, which is the hazard the comment
   at the top of `ci.yaml` already names.
3. Concurrency cancels only runs on the same ref whose commit is superseded.
   Branch protection evaluates the checks attached to the current head SHA. The
   run that can satisfy the gate for a SHA is therefore the newest run for that
   SHA, and that run is never the cancelled one.
4. If a run is cancelled before the aggregate starts, no `validate` success is
   reported for that SHA at all. The pull request then shows the required context
   as unsatisfied until the next push produces a complete run. That is the
   fail-closed direction.

As a free extra, have the aggregate print `github.sha` next to
`github.event.pull_request.head.sha` and fail when a pull request event reports
two different values. It costs nothing and it states which commit the aggregate
vouches for.

### Expected result

| Measure | Now | Phase 1 | Phase 2 | Phase 3, deferred |
|---|---:|---:|---:|---:|
| Gate, median | 233 s | 233 s | about 210 s | about 185 s |
| Gate, p90 | 441 s | about 260 s | about 250 s | about 200 s |
| Worst observed, non-hang | 870 s | about 900 s, only under a shared runner incident | same | same |
| Worst observed, hang | 1,769 s | red job in about 3 min, ceiling 12 min | same | same |
| CI runner-minutes per pull request | 10.3 | 10.3 | about 10.2 | about 10.6 |
| Jobs per pull request, all workflows | about 15 | about 15 | 13 | 14 |

Phase 3 splits `validate-python` into two static file partitions and adds a small
coverage-combine job, because each shard measures partial coverage and the 80
percent gate must apply to the union. That is about 115 s of shards plus about
25 s of combine, which puts CI at about 148 s, below the CodeQL floor of about
180 s. The net gain is then about 25 seconds, in exchange for two extra jobs, an
artifact handoff, and a new failure mode. Recommendation: do not do Phase 3.
Spend the effort on Phase 4, which lowers the floor itself.

### Phase 4, to go below 185 seconds

Both options need a measured A/B. Neither is measured in this audit.

1. `upload-database: false` on pull-request analyses only. The input exists in
   the pinned `analyze/action.yml` and defaults to `true`. Detection is
   unaffected, because alerts travel in the SARIF upload, which stays. What you
   lose is the database browser for pull-request scoped analyses. Keep uploads on
   `main`.
2. Trim the JavaScript database with `paths-ignore` on `init` for non-shipped
   TypeScript: `docs/audits/fixtures/**`, `site/**`, and `deploy/**`. Keep
   `src/**` and `tests-v3/**` in the database. Alert #317 lives in a test file.
   Excluding `tests-v3/**` loses real signal, so this audit refuses it.

Leave `wait-for-processing` at its default `true`. Setting it false returns the
job before the server finishes ingesting the results, which lets the aggregate
alert gate lag behind the green check.

## 5. Per-step savings and risks

| Change | Measured today | Expected saving | Risk, and the bound on it |
|---|---:|---|---|
| `timeout-minutes` on all 8 CI and CodeQL jobs | 0 s normal, 1,290 to 1,731 s per hung step, 2 slots held | Removes the 20 to 29 minute class and about 55 runner-minutes per hung run. Frees neighbors: the bystander CI run measured 592 s against a 210 s norm | A ceiling below a legitimately slow run turns a green pull request red during a runner slowdown. Ceilings are 5x the measured median, and a re-run is cheap |
| `--test-timeout 60000` | 7,708 tests, slowest 15.1 s | Turns a leaked-handle hang into a red test at 60 s, so the gate reports in about 3 minutes instead of a person noticing after 20 | A future test that needs more than 60 s fails and must get a per-test timeout. Nothing is hidden, because a timeout is a failure |
| `timeout` around pytest and each bash suite | pytest 179.2 s, bash step 61 s | Same class, on the two suites that shell out | A suite slower than its bound fails rather than hangs. Bounds are 3x measured |
| `concurrency` with cancel-in-progress for pull requests | leaf queue median 3 s, p90 250 s, max 667 s. The aggregate slot wait is p90 98 s, max 160 s | The main lever on the tail. Gate p90 441 s to about 260 s | A maintainer inspecting a mid-flight run loses it. The run stays in history and the next push re-runs it. Main pushes are excluded, so no push is ever cancelled |
| Merge `validate-static` and `validate-bash` | 50 s plus 72 s in two jobs | Wall neutral, since both are off the critical path. About 10 s of runner time and one fewer slot per pull request | One job conclusion now covers both areas. Bound: gitleaks, yamllint, actionlint, and shellcheck run before the bash loop, the bash loop still sets `failed=1` so every suite runs, and the aggregate fails on any leaf failure |
| Remove the shellcheck `apt-get` install | 11 s | 11 s of runner time and one network install per pull request | The image decides the shellcheck version, so lint output can shift on an image refresh. The current apt install step is unpinned too. The presence test fails closed if the binary is absent |
| Path filter plus main plus weekly for `publish-images` and `publish-chart` | 4 jobs, 0.7 to 0.9 runner-min per pull request | 2 fewer competing jobs per pull request, about 1 runner-minute | A break in an area the filter does not cover is caught after merge instead of before. It is still caught before any release, and the weekly run is new coverage that does not exist today for base-image drift |
| Fix `js/insecure-temporary-file` at `src/acquisition/mirror.ts:70` | Blocks PR #1994 | No latency. It is the one finding in section 3 that is a genuine new security alert on this branch | None. Fix it before merge |
| Delete the accumulated unused imports, 22 new notes plus 18 on `main` | A 31 line alert wall around 1 real finding | No measured latency. It restores signal to the alert gate, so the next real finding is visible | It touches many files. Keep it a separate commit from any behavior change |
| Phase 4 `upload-database: false` on pull requests | 143 s analyze step, split 68 s extract and finalize, 74 s queries, 6 s upload and wait | Unmeasured. Worth an A/B | You lose PR-scoped database browsing in the alert UI. Detection is unchanged |
| Phase 4 `paths-ignore` for non-shipped TypeScript | same step | Unmeasured, likely small | Excluding analyzed paths removes coverage there. Restricted to `docs`, `site`, and `deploy` fixtures |

### Deliberately not recommended

- No dynamic test selection, no path-based test picking, and no diff-aware test
  selection. The Phase 3 partition, if it is ever built, is a static split of a
  fixed file list with an auto-discovery guard.
- No custom scheduler and no job-graph orchestration layer.
- No new caching layer. `setup-node` and `setup-python` caches already exist, and
  `npm ci` takes 2.2 s across 23 packages, so there is nothing to win.
- No `--test-force-exit`. It hides exactly the leaked-handle defect that caused
  this audit, and it reports a clean suite over unrun tests.
- No shared `dist/` build job and no cross-job artifact handoff, for the reason in
  Phase 2.
- No removal of CodeQL queries, the Node 24 floor, gitleaks history depth, the
  Postgres service, or the aggregate gate.

## Appendix: how these numbers were produced

```sh
gh run list --repo misospace/pr-reviewer-action --workflow ci.yaml --limit 40 \
  --json databaseId,createdAt,updatedAt,headBranch,event,conclusion,status
gh run view <run> --repo misospace/pr-reviewer-action --json jobs
gh api repos/misospace/pr-reviewer-action/actions/jobs/<job_id>
curl -sL .../actions/jobs/<job_id>/logs
gh api repos/misospace/pr-reviewer-action/branches/main/protection \
  --jq .required_status_checks.contexts
gh api repos/misospace/pr-reviewer-action/commits/cef129c4/check-runs
gh api repos/misospace/pr-reviewer-action/check-runs/152848427310/annotations
gh api "repos/misospace/pr-reviewer-action/code-scanning/alerts?state=open&per_page=100"
gh api repos/misospace/pr-reviewer-action/actions/runs?per_page=100
```

Queue per job is `job.started_at` minus `run.created_at`. The slot wait for the
aggregate job is its `started_at` minus the completion of the last leaf, so DAG dependency
and scheduler queue stay separate. Runner minutes are the sum of per-job
`completed_at` minus `started_at`. Gate time is the later of the CI `validate`
completion and the CodeQL JavaScript analysis completion, measured from run
creation. Percentiles come from the 32 successful run pairs in the sample window,
so the two hangs and the failures sit outside the median.

Two API gaps are worth recording. `actions/workflows/<id>/timing` returns an empty
`billable` object here, so cost stays an assumed rate. The `codeql-action` analyze
action at the pinned tag exposes no `alert-baseline` input, which rules out the
usual noise-suppression route.
