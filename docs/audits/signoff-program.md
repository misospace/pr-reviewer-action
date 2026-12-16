# Signoff architecture replacement

The goal is one authoritative reviewer with a bounded tool loop and one deterministic publication boundary. Replace machinery that does not protect a necessary behavior. This file tracks the work across sessions. The program uses issues #1563 and #1636 as the existing reliability trackers. Read both for their organic evidence requirements. Keep both open.

## Baseline and worktrees

- Runtime baseline: `main` at `e4fc0784`. Preliminary comparison: `single-agent-review` at `8cc1193a`, PR #1985. The branch adds 905 lines and removes 452 across production and `tests-v3` combined. Do not treat it as the implementation base.
- Main has 399 tracked runtime source files and 170,865 physical lines under `src/`, excluding generated TypeScript and fixtures. The preliminary comparison retains 399 files and adds 58 net lines (319 added, 261 removed). Main has 283 measured source files under `tests-v3/` and 217,213 lines, excluding fixtures. The comparison adds one file and 395 net lines. These file counts are not test case counts.
- The action contract starts with 182 inputs and 28 outputs. Its `removed` section contains 15 historical keys.
- Historical runs `49005302644`, `48906181706`, and `49175324790` each retain a small diagnostics artifact. The diagnostics alone do not establish complete serialized prompt contents or wire parity.
- Coordinator checkout: `/Users/joryirving/git/pr-reviewer-action`. Preserve existing untracked `.test-build-me/`, `docs/audits/configuration-and-simplification-audit.md`, and `docs/audits/v3-security-trust-boundaries.md`.
- Worktrees are under `/Users/joryirving/orca/workspaces/pr-reviewer-action/`. The isolated integration worktree is `signoff-runtime` on `signoff/runtime`, based on `e4fc0784`.
- Shared engines: `litellm/qwen4-35b` routes to Strata, configured for four concurrent requests. `litellm/qwen3.8-flash-next` is Gufo. Gufo reported processing plus deferred requests. Do not reserve or preempt either engine. Check occupancy before each new dispatch.
- Orca created worktrees but rejected explicit model selection for `opencode2`. Native OpenCode subagents provide completion events with explicit models. Paseo Progress reports an unavailable plugin or service, and `paseo` is absent from PATH. Use this file for durable status. No changes to infrastructure.
- PR #1985 is open and its author is `joryirving`. Do not submit a native review on it or on any PR by that author. Read existing reviews and diagnostics only.

## Ownership and status

| Audit | Worktree and branch suffix after `signoff/` | Report | Native session | Status |
|---|---|---|---|---|
| A/B semantics and enforcement | `signoff-semantics`, `audit-semantics` | `signoff-semantics.md` | `ses_d8dc5ae34ffeIjNiFv0zjwia7Z` | Report received; dispositions subject to cutover decisions |
| C/D context and loop | `signoff-context`, `audit-context` | `signoff-context-loop.md` | `ses_d8dc57ec5ffeER1IvTAKNi9RCh` | Report and offline measurement fixture received |
| Natural review loop | `signoff-runtime`, `runtime` | `src/tools/review-loop.ts` and focused tests | `ses_d8d6e86c1ffeHUKeuom8qe6pIq` | 41 focused tests passed. The loop shares one repair allowance across parsing and boundary rejection. |
| Shared engine cutover | `signoff-runtime`, `runtime` | `src/engine/review.ts`, `src/run/stages.ts`, and engine tests | `ses_d8d6e86c1ffeHUKeuom8qe6pIq` | Initial production wiring compiled and passed all 10 engine tests. Strata is extending shared source binding and exact-head citations. |
| Objective and prior evidence | `signoff-runtime`, `runtime` | `src/disposition/signoff-evidence.ts` and focused tests | `ses_d8d269c91ffefFmmE3SbrXjuRt` | Strata is tracing trusted inputs and implementing their projection. |
| Action contract cleanup | `signoff-runtime`, `runtime` | contract, configuration, and documented consumers | `ses_d8d2066b2ffeyZJYguFZ4PXFp5` | Gufo is removing eligible routing configuration and mapping remaining callers. |
| E providers and matched qualification | `signoff-provider`, `audit-provider` | `signoff-provider.md` | `ses_d8dc57ec4ffebZpZYSPxBKONaK` | Report received; offline capture pending |
| Deterministic decision boundary | `signoff-runtime`, `runtime` | `src/disposition/review-boundary.ts` and targeted tests | `ses_d8d6da91fffe17XsIX5indTToF` | Typecheck and 29 focused tests passed; production wiring pending |
| Concurrent CI observation | `signoff-runtime`, `runtime` | `src/gates/ci-observation.ts` and focused tests | `ses_d8d269c91ffefFmmE3SbrXjuRt` | Test compilation and 20 focused tests passed. Engine wiring pending. |
| Immutable review snapshot | `signoff-runtime`, `runtime` | `src/acquisition/review-snapshot.ts` and focused tests | `ses_d8d2066b2ffeyZJYguFZ4PXFp5` | 13 snapshot tests and 40 worker tests passed. The worker now supplies the pinned commit identities. Privileged action reads still lack exact-head proof. |
| F/H operations and configuration | `signoff-operations`, `audit-operations` | `signoff-operations-config.md` | `ses_d8d269c91ffefFmmE3SbrXjuRt` | Queue, checkpoint, reuse, and contract inventory incorporated. The report lists remaining evidence gaps. |
| G historical regressions | `signoff-history`, `audit-history` | `signoff-history.md` | `ses_d8d894f62ffeKCpzYCnlbJACol` | Report received and copied to coordinator checkout |
| Exact-head publication implementation | `signoff-publication`, `publication` | Publisher and targeted tests | `ses_d8d894f65ffeq6VBmFQn44fiBc` | 312 targeted tests passed; patch applied to `signoff-runtime` |

Each audit owns its named report under `docs/audits/` in its worktree. Task files beside this document hold the full scope. Reports must cite production callers and evidence. The coordinator owns the integration contract and collects results before marking a disposition final.

The coordinator checkout holds `signoff-semantics.md`, `signoff-context-loop.md`, `signoff-provider.md`, `signoff-operations-config.md`, and `signoff-history.md`. The originals remain in their isolated worktrees.

The first F/H session (`ses_d8dc57ec3ffeZ1blOLlJXqSu7y`) timed out waiting for response headers and left no draft. At recovery, Strata reported six requests and two waiting. Gufo reported one admitted and none deferred. The recovery worker uses the same isolated worktree and writes its F findings as it goes. Dispatch H after F reports or another lane opens.

The F report maps the CI waiter, publication and credential boundaries, fork workflow, and controller entry points. Configuration classification, queue supersession, checkpoint recovery, reuse, and deployment evidence remain open. Do not infer that the self-hosted path is unused from the lack of deployment evidence. Keep authorization and credential controls outside the semantic deletion boundary.

The shared publisher and controller must change together. `src/controller/forge-capability.ts` currently interprets `native.fellBack` as proof that a write lost its binding. A body-only retry can retain the commit, so that interpretation must not survive the change. The publication worker owns this narrow controller integration and its tests. A reconciled write without verified binding cannot settle a new authoritative publication.

The GitLab adapter currently drops `request.commit_id` and sends its native verdict as a separate request. The shared call alone cannot prove binding. Refuse authoritative events before native side effects if the adapter cannot establish exact-head binding. Preserve a separate advisory surface where supported. Verify what each adapter actually sends with offline tests.

The first patch keeps the commit on a body-only retry for adapters that declare binding support. Two gaps block integration: an undeclared adapter can still retry without the commit, and reconciliation can still accept an unbound landing. The publication worker is removing both paths and updating the mocked regressions. Validate the revised patch in the single local test slot before integrating it.

The revised publication patch built, compiled, and passed 312 targeted tests in `signoff-publication`: `publish`, `publish-gitlab`, `publish-body-bound`, `controller-forge-capability`, and `publication-envelope`. The patch applied to `signoff-runtime` and passed `git diff --check` there. GitLab cannot bind its native verdict through the existing adapter and now refuses authoritative native writes. Full Linux validation remains pending.

In `signoff-runtime`, 313 publication tests and 40 worker tests passed after two more guards. An ambiguous write requires a usable publication identity before a retry. A recovered authoritative review must prove its forge event. The controller now also requires a recorded disposition for native publication. Test compilation and 68 focused controller publication tests passed after that change.

The shared action publication entry point also refuses native verdicts without a recorded disposition. All 91 `entrypoints` tests passed. The low-level publisher still contains scalar reconstruction. Delete it after migrating its remaining callers and fixtures.

The combined local run compiled tests and passed all 528 cases across 11 focused files. It covered publication, worker handoff, the review loop, the verdict boundary, local snapshots, and CI observations. It did not cover the production engine cutover or the full Linux suite.

## Decisions and constraints

1. The reviewer judges materiality and reviews the whole PR. Deterministic code validates identity, provenance, objective gates, and publication authority. Grounding checks establish what evidence existed. They do not prove that a conclusion follows from it.
2. Keep a finding distinct from an unknown and from an infrastructure failure. Missing optional evidence and exhausted tools do not establish an unknown. An invalid reply has no review authority.
3. Start CI evidence acquisition alongside investigation. Bind every result to the reviewed head. A fresh, authorized exact-head publication remains mandatory. Independent merge gates do not depend on the review result.
4. Preserve read-only, bounded tools and fork privilege separation. Do not add shell execution to the reviewer. Judge future executable verification only against an isolated, credential-free evidence service with no publication authority. Do not develop or reproduce exploits.
5. No live cloud qualification, publication of production reviews, merge, or writes to the tracking issues during the audit. Treat historical performance as observational until the wire settings match.

## Integration decisions to test

The baseline forks the CI waiter early, but `runReviewStages` joins it, refreshes PR metadata, and rebuilds the primary corpus before `runToolHarnessPhase`. The target starts the primary conversation from the initial exact-head snapshot. Ordinary CI status is optional review evidence. If a trusted policy explicitly requires a named check, settle that policy from exact-head facts at the boundary. Do not infer that policy from a job name or require all CI to finish before review. If a head or contract-bearing metadata revision changes during the run, the publisher must not certify the stale snapshot. When authoritative metadata is unavailable, do not reuse an earlier successful verdict.

`submitNativeReview` currently retries a failed commit-bound submission with a plain request that omits `commit_id`. Attestation marks this recovery as unbound, but the platform can still receive the native `APPROVE`. A retry without inline comments must preserve the commit binding. If the platform cannot bind an authoritative event, withhold the event. Keep the ambiguous-write check before any second write. Test a commit-bound write failure, a head change between attempts, and a lost response to a write that landed. Check whether platform adapters also discard binding.

Old findings enter as evidence to recheck, not as permission to publish a verdict for the old head. Current-head evidence that a material defect persists must survive unrelated clean changes. A grounded fix or a reasoned dispute can settle the concern. The review loop can inspect current code directly. The boundary must validate artifact identity and evidence provenance, not re-derive semantic conclusions from isolated citations. Disputed cases and the behavior for unavailable authoritative records remain subject to the history and enforcement reports.

## Validation so far

Run at most one local npm, build, typecheck, install, or test job at a time across all Signoff worktrees. The coordinator assigns the slot. Workers need that assignment before they start local validation. Prefer targeted tests and use Linux CI for the full suite.

In `signoff-runtime` at unchanged `e4fc0784`, `npm ci --offline --ignore-scripts` and `npm run typecheck` passed on macOS. `npm run build && ./node_modules/.bin/tsc -p tsconfig.test.json && node --test .test-build/tests-v3/publish.test.js` passed all 197 publication tests. Some of those tests explicitly require the known unbound retry. A passing baseline therefore does not establish the desired invariant. No runtime changes or live qualification have been made. Linux CI remains the authority for the full suite.

The existing final-disposition, CI wait, linked-issue fork boundary, and transport timing tests also passed in this baseline build. No full-suite run was started.

The exact-head publication implementation brief is `signoff-publication-task.md`. Its worktree is `signoff-publication` on `signoff/publication`. It can run in parallel with review-engine design once a local lane is available. It owns publication files only, and the coordinator will integrate it with the final review contract. The current design draft is `signoff-review-contract.md`.

The CI cutover brief is `signoff-ci-task.md`. Its engine ownership depends on the context and enforcement reports. Do not start it in parallel with another writer to `src/engine/review.ts`.

The CI observation seam starts one poll loop per reviewed head. It rejects a response after the polling deadline. Its focused tests do not exercise `runReviewEngine`. The engine cutover must distinguish required check identities from observations and show that the first model request starts before CI completes. The existing required merge gates remain independent.

The context audit traced planning, tool history, and standalone verdict requests. Main can resend the corpus in a separate conversation. PR #1985 permits a verdict in the tool loop and keeps separate recovery paths. The offline fixture measured four requests on main and three on PR #1985. Appendix A of `signoff-context-loop.md` records the serialized bytes. Signoff still needs the same measurement after integration.

The provider audit recovered the historical #1982 OpenCode 2.5.1 session: `litellm-anthropic/MiniMax-M3.1-Flash` at medium, 141.4 seconds, and 34 recorded tool calls. This corrects the recalled count of about 30. Provider token counts are not directly comparable across these captures. The historical request bodies are unavailable. Use the proposed offline capture to compare effective request settings and verify thinking replay before changing transport behavior. Do not report throughput inferred from buffered delivery as model decode speed.

The baseline Signoff transport counts thinking blocks but does not retain their contents in `NormalizedModelResponse`. Its conversation serializer therefore cannot replay them. This is a concrete wire difference, not evidence that replay explains the latency gap. Keep any replay state transient and scoped to its provider; do not add it to diagnostics or checkpoints.

The engine integration package is `signoff-engine-task.md`. It starts when the loop and boundary yield stable interfaces. It owns the production cutover, including removal of the old call path. Neither new module is a substitute for integrating and deleting the old pipeline.

The engine can consume a pinned file-list seed, but it can also fetch a live diff and list files separately. Verify revision binding on both paths. A fresh head lookup at publication cannot prove the identity of earlier source reads. The engine package must address this before the new path certifies approvals.

All three production entry points share `runReviewEngine`. The engine has separate primary, fallback, and smart harness calls. Reuse the transport admission, request cancellation, and executor setup in `src/run/stages.ts` and `src/tools/executors.ts`. Remove the old harness calls together with the smart path. Migrate `tool-harness*.json` consumers in `src/run/entrypoints.ts` and `src/corpus/assemble.ts` before deleting those artifacts. The snapshot worker owns only the local acquisition helper and its tests. The fork path still needs revision-bound forge data; it must not use the trusted-base checkout as the reviewed head.

The corrected boundary separates mandatory applicability from observations. Missing or stale observations leave applicable requirements unsettled. Prior settlement requires current evidence or trusted resolution. A grounded blocker survives contradictory approval or unrelated unknowns. A declaration-order error caught by the first typecheck was fixed. In `signoff-runtime`, `npm run typecheck && ./node_modules/.bin/tsc -p tsconfig.test.json && node --test .test-build/tests-v3/signoff-review-boundary.test.js` then passed all 29 focused tests on macOS. The local validation slot is free. The boundary still needs production integration.

The first loop patch includes 27 provider-free cases. It needs one shared verdict shape with the decision boundary. The draft loop has no prior-finding answers, and it rejects an approve reply with a finding before grounding can preserve a supported defect. It also filters malformed calls before deciding whether the reply is terminal. Any reply containing calls is nonterminal, even when every call is malformed. Keep the formatter responsible for shape and the boundary responsible for disposition. Limit cumulative transcript size and per-turn dispatch. Reuse redaction before any tool error enters the model transcript. Do not serialize private reasoning in the review outcome or its diagnostics. No validation ran on this patch.

When either Strata worker returns, resume the loop author with `signoff-loop-alignment-task.md`. Keep its two files in `signoff-context` until the boundary fields settle. Move the aligned files to `signoff-runtime` for engine wiring. Check the normal entry points before counting the loop or boundary as production code. Run their focused tests together once the files are integrated. The publication patch still has first use of the local validation slot when ready.

The history worker completed the report on Strata using the cached evidence. The report distinguishes shipped fixes from planned ones: #1966's recovery for an empty fork association is not in `e4fc0784`. Keep the live authorization rule and do not claim that the replacement fixes that availability gap without its own evidence. The regression list is in `signoff-semantic-cutover.md`.

## Semantic cutover decisions

The A/B report maps the approval veto stack and 28 historical incidents. Use its failure evidence, not its suggested retention defaults. Collapsing duplicate enforcement branches would retain the wrong architecture. Keep the exact-head citation resolver, objective policy facts, live prior-finding provenance, and one authoritative disposition. Remove the obligation and receipt lifecycle when their consumers move to these facts. Missing evidence warrants abstention only when it matters to the decision. A missing receipt, optional read, or formatting row is not itself a material gap.

Delete the separate claim-falsification, derived-obligation, specialist, smart-escalation, and confidence inference paths. None has shown a benefit that justifies a separate stage. The authoritative model investigates and challenges the change directly. Preserve provider fallback only for availability. Do not keep either set of paths behind a configuration flag. Remove the affected configuration, artifacts, entry points, and tests that only pin the deleted inference paths.

The classifier currently produces `must_check` rows and risk flags for the harness, engine, publisher intake, and specialists. Replace this semantic role. Keep a mechanical predicate only when it enforces a current objective policy. Path and host authorization stay at the point of access. A code pattern that suggests an area to review does not establish a mandatory merge gate.

`docs/architecture/final-disposition.md` promises byte compatibility for old run directories. Retire that compatibility explicitly in the contract migration. The new publisher must refuse old artifacts without an authoritative result and require a fresh review. It must not derive approval from legacy scalar outputs.

## Resume

The evidence integration and regression triage workers own separate files in `signoff-runtime`. The read-only source audit runs independently. The next free implementation slot takes the knob deletion map. Measure all three trees after the Signoff prompt and tool surface stabilize.

The coordinator owns compilation. Reuse one compiled tree per stable checkpoint. The long-running `esbuild` process belongs to Dispatch in `home-ops`. No orphaned Signoff validation process was found. `paseo-progress show` reports that its plugin or service is unavailable. Record progress here.

The shared publisher refuses native verdicts without a disposition. Migrate publication tests to explicit records. Preserve refusal, exact-head binding, fork policy, and ambiguous-write recovery as separate invariants.

Run at most one Signoff subagent on Gufo and two on Strata. These are ceilings for this project, not reservations. Account for shared contention when scheduling, but keep work moving within these limits. Do not stop workers solely because another consumer is active. Preserve all worktree edits and reuse sessions where possible. Keep one local validation slot across the project.

Verify each report in its worktree. Resolve open disputes about prior findings, objective gates, and CI freshness before the semantic cutover. Use `signoff-runtime` to integrate changes. Record measurements, test commands with results, ownership changes, deletion decisions, and open risks here.

### Integration checkpoint 2026-12-14 (second)

Measured in `signoff-runtime` with `tsc -p tsconfig.test.json` plus focused `node --test` runs:

- Signoff suites pass: 150 of 150 after two test-authoring fixes in `signoff-evidence.test.ts` (order-independent requirement ids, and removal of a "spoof" case that used a legitimate caller field).
- Provider recovery is now in-conversation: the loop takes `recoverModelTurn` once, keeps tool evidence and the spent format repair, and shares one budget and deadline. The engine no longer relaunches the review in a fresh conversation.
- `signoffModelTurn` no longer masks response text. `sanitizeReplayText` masks assistant replay text with every configured lane credential before it re-enters the conversation.
- The shared publisher requires a recorded disposition for native verdict modes and refuses a recorded APPROVE that conflicts with the mode or fork policy. Standalone `publishMain` requires the record to carry `reviewedHeadSha` equal to the requested head. Inline anchors read only the reviewed `pr.diff`; the live-diff fallback is removed.
- The `gate-specialists` submode, branch builder, and its exports are removed. `gate-workloads.test.ts` now covers the CI gate only.

Open and queued, in order:

1. Publication test migration. About 95 legacy tests across `publish`, `entrypoints`, `action-publish-status`, and `publication-envelope` fail because they publish native verdicts from scalars without a disposition record. Replace each with an explicit disposition fixture, keep refusal, fork policy, exact-head binding, and ambiguous-write recovery as separate cases, and delete tests that only pin scalar reconstruction.
2. Evidence wiring into the boundary (worker active), engine regression triage (worker active), source audit (worker active).
3. Knob deletion map execution, then contract regeneration.
4. Three-tree offline measurement, Linux CI, then the implementation PR.

No orphaned validation process exists. The long-running `esbuild` process belongs to Dispatch in `home-ops`. `paseo-progress` is unavailable. Nothing is committed, pushed, or published.

### Coordinator resume 2026-12-14 08:10

Reconciled without repeating investigation. At 08:08 the inference servers were busy and `tests-v3/signoff-evidence.test.ts` changed at 08:05, so the three workers (evidence integration, engine regression triage, source audit) are alive and stay at the concurrency cap. No validation job was running. The worktree diff is 1789 added and 2542 deleted lines across 45 tracked files, plus the new Signoff files. No commits exist yet.

Scrutiny of the four new contracts, by code reading only:

- Fallback continuity: the failed turn stays charged to the shared budget, cancellation and deadline stop before recovery, and a second failure settles through the notice path. No defect found.
- Credential masking: replay text is masked with every configured lane key before it re-enters the conversation, and published prose is masked again with the accepted lane's key. A key that collides with ordinary text breaks the verdict JSON, which fails closed to unavailable. Acceptable for real key lengths.
- Recorded disposition: strict parse plus mode and fork policy check at the publisher. The controller envelope reads the same record and keeps its own head binding. No defect found.
- Exact-head publication: one residual gap. `pr.diff` carries no head identity, so a reused run directory could hand publication a diff from an earlier head. The forge revalidates every inline position against the live diff, so the worst case is dropped comments, never a false anchor. Close it by writing a head sidecar beside `pr.diff` and refusing inline anchors when it disagrees with the reviewed head.

Decisions for the next free worker, in order:

1. Publication test migration, about 95 tests in `publish`, `entrypoints`, `action-publish-status`, `publication-envelope`. Give each a recorded disposition fixture. Keep refusal without a record, fork policy, blockers-only advisory, exact-head binding, ambiguous-write recovery, and the blockers-only contract as separate cases. Delete tests that only pin scalar reconstruction or derived-obligation and required-evidence gates, which Signoff retired.
2. In-band provider errors (SSE `error` events and JSON `error` bodies) reach the loop as raw bodies, so `signoffProviderUnavailable` never classifies them and the fallback lane is not spent. Add a typed transport failure for them and count them as availability failures. This restores recovery without loosening the non-provider rule.
3. `pr.diff` head sidecar, as described above.
4. Then the knob deletion map, contract regeneration, three-tree offline measurement, and Linux CI.

Commit plan at the first green focused checkpoint: one commit for the Signoff loop, boundary, snapshot and CI observation modules; one for publication enforcement; one for legacy deletion. Nothing is pushed.

### Clarifications 2026-12-14 08:12

The three workers were still active at 08:10 (inference busy, last worker edit 08:05), so nothing new was launched. The queue above stands with two amended designs:

- Exact-head publication: the inline-anchor diff must come from the verified source snapshot, or be derived from the pinned base and head identities the snapshot read already proved. Do not rely on forge position validation for semantic correctness, and do not add an independent source of truth. A sidecar is acceptable only if it binds the identity to the actual diff content and no existing snapshot read can serve publication directly.
- Provider fallback: route in-band provider errors through the existing typed availability classification and the existing retry and recovery path. No parallel error taxonomy, no new retry mechanism. Cancellation, shared budgets, credential protection and bounded recovery stay as they are.

Scope guard for both: they are small corrections inside the publication and transport seams. They must not grow into new subsystems, and they rank behind legacy deletion, consolidated enforcement and configuration removal.

### Source audit result and delegation 2026-12-14 08:20

The read-only source audit completed and found fork isolation, exact identity binding and pinned citation grounding correct. It reported five findings:

- F1 (medium-high): with an authoritative snapshot, the engine still writes `pr.diff` and `pr-files.json` from live forge reads, and downstream consumers read those bytes as the reviewed range.
- F2 (medium): a failed or truncated pinned listing falls back to unfiltered working-tree tool reads, and `read_file` falls back to working-tree bytes when a path is absent at head.
- F3 (low-medium): the fork fetch credential is resolved through the Forgejo resolver for the GitHub platform, so a Forgejo or Gitea token can be sent to github.com.
- F4 (low): the fork mirror cache on Action hosts has no sweeper.
- F5 (info): a `fetch-depth: 1` checkout refuses with `commit_not_found`; this needs a troubleshooting line.

Decisions: F1, F2 and F3 go to the evidence integration worker as small corrections in its owned files. F2 now fails closed with no source tools for the run. F4 is deferred to the operator documentation pass and adds no code in this program. F5 joins the same documentation pass.

Slots at 08:20: Qwen4-35B two of two (evidence integration, engine regression triage), QFN one of one. The QFN worker triages the failing publication tests from the existing compiled build and writes `signoff-publication-test-triage.md` with a KEEP-MIGRATE, OBSOLETE or PRODUCTION DEFECT verdict per test. The migration itself goes to the first free Qwen4-35B slot.

### Engine regression triage and delegation 2026-12-14 08:40

The engine regression triage completed. All 25 failures in `tests-v3/engine.test.ts` came from one mechanism: the snapshot authority gate refuses the legacy fixtures (plain temp directories, forged SHAs) and settles without a model call, and the live path writes none of the old obligation, harness or derived artifacts. The worker migrated 12 tests to real Git fixtures with terminal verdict bodies, and deleted 13 that only covered retired surfaces. `engine.test.ts` keeps 41 tests. The per-test table with the protected invariant is `docs/audits/signoff-engine-regressions.md` in the worktree. It found no functional production regression and flagged two residues: `unresolvedReviewObligations` on the review result is vestigial (retire it with its envelope passthrough), and the dead legacy producers (`producePrimaryReview`, `callTier`, `runSmartReview`, `runFallbackEvidenceHarness`, the obligation and claim pre-pass helpers) enter the deletion map.

Slots at 08:40: Qwen4-35B two of two (evidence integration, publication test migration), QFN one of one (publication test triage, read-only). The migration worker owns only the six publication test files and reports production defects instead of fixing them.

The coordinator started one validation job in the background: typecheck of the test project, then the engine and Signoff suites from the same compile. Its result is pending and decides whether the first local commit can be cut.

Validation result 08:55 (one compile, engine plus six Signoff suites): every Signoff suite passed. The migrated `engine.test.ts` has one type error at line 382 (a helper gets the fixture root string instead of the fixture object) and two failing tests, "the env adapter and engine produce identical structured results" and "a completed run detaches from the caller's signal". All three went back to the worker that did the migration. The run's pass counts were lost to binary output in the filter; the next run writes the full reporter output to a file.

Commit status: not yet cut. The new Signoff modules depend on edits in tracked files (`src/model/types.ts`, `src/transport/*`) and two workers are mid-edit, so no subset is both coherent and independently compilable right now. Cut the first commit at the next clean typecheck of the whole test project.

### 09:55 reconciliation

- QFN publication test triage timed out waiting for response headers at about 09:44. It wrote the raw failing-test output to `…/T/opencode/pub-triage.tap` (08:24) but no report. Gufo still showed two requests processing, so the underlying inference may continue. Do not relaunch while Gufo is busy; the migration worker classifies the same tests, so the triage is a cross-check and not on the critical path.
- The evidence integration worker ended without a report with its slice partly landed: thread completeness plumbing in `src/run/stages.ts`, removal of stale `pr.diff` on withheld authority, GitHub token selection in the gate. Not landed: the post-settlement evidence call into the boundary, F2 (tools fail closed on a failed pinned listing), and the new engine tests. The session is confirmed complete, so it was relaunched on the same session with that list.
- Coordinator compile at 09:50: four type errors, all in the partial `pr.diff` edit in `src/engine/review.ts` (missing `ReviewThread` import, two un-narrowed `SnapshotEvidence` accesses, one implicit any). Tests from that compile: 192 of 193 pass across engine and Signoff suites. The one failure is the migrated engine test "a completed run detaches from the caller's signal", already assigned to the migration worker.

Slots at 09:55: Qwen4-35B two of two (evidence integration, publication and engine test migration), QFN zero of one, held empty until Gufo is idle.

### 10:45 QFN triage

The publication test triage on QFN timed out waiting for response headers a second time and again wrote no report. Gufo showed three requests processing and one deferred, so the endpoint is saturated and the two timed-out requests may still be running there. Not retried now. Queue for Courier or the next coordinator: write `docs/audits/signoff-publication-test-triage.md` from the captured output at `…/T/opencode/pub-triage.tap`, one verdict row per failing test (KEEP-MIGRATE with disposition kind and reason, OBSOLETE, PRODUCTION DEFECT). It is a cross-check on the migration worker, not a blocker. Before launching, confirm no earlier triage request is still processing on Gufo.

Qwen4-35B slots stay at two of two: evidence integration and publication plus engine test migration.

### 11:10

Both Qwen4-35B workers are active and editing (evidence worker: `src/engine/review.ts` 10:38, `src/tools/executors.ts` and `src/run/stages.ts` 10:52, `tests-v3/signoff-engine.test.ts` 11:02, with `assembleSignoffEvidence` now called on the engine path; migration worker: `tests-v3/publish.test.ts` 11:04). No compile was started against a tree under edit. Next actions when each worker reports: one compile, the engine, Signoff and publication suites, then the first local commit. QFN slot open; the queued publication triage is the item for it once Gufo is not saturated.

### Evidence slice complete, 11:40

The evidence integration worker reported its slice complete: post-settlement CI evidence on the engine path, thread completeness (the GitHub adapter omits the flag on a proven-complete walk, so only an explicit `false` marks a listing partial), `pr.diff` and `pr-files.json` from the snapshot, stale `pr.diff` removed on withheld authority, tools fail closed on a failed pinned listing, `read_file` refuses working-tree bytes when a pinned revision cannot serve the path, GitHub-family token selection for the fork fetch, and 8 new engine tests (24 total). Nothing was compiled by the worker.

Coordinator validation is running in the background (typecheck, then engine, Signoff and `tools-executors` suites). It exceeded five minutes in the foreground, so one test may hang; the result decides the first commit.

Decision on the worker's flag 2 (#812): do not restore the post-CI metadata rebuild (PR refresh and thread re-read). Signoff publishes only against the reviewed head, so a head move is superseded at the publish boundary, and a thread state that changes during a run errs toward incomplete, never toward approval. The comment in `src/engine/review.ts` near line 1617 that still claims the rebuild is wrong and is queued for the deletion worker.

Slots at 11:40: Qwen4-35B two of two (publication and engine test migration; in-band provider error recovery, reusing the typed availability classification), QFN one of one (publication test triage, third attempt). Legacy deletion per the knob map launches after the first commit so the checkpoint stays coherent.

### 11:35 QFN triage, third timeout

The publication test triage timed out waiting for response headers a third time, with no report. Gufo showed three requests processing and two deferred at 11:31. Likely second cause: the session's first attempt read the 185 KB captured output into its context, so every later turn on that session carries it and is slow to first byte. Not retried on that session. If relaunched, use a fresh QFN session and feed only the 94 `not ok` lines (`rg -a '^not ok' …/T/opencode/pub-triage.tap`), never the whole file. The migration worker already classifies the same tests, so this remains a cross-check.

### 12:40

- Coordinator validation job ran one hour and stalled inside `signoff-engine.test.js`, so it was stopped (it was the coordinator's own job). Its typecheck was clean except three errors in `tests-v3/publish.test.ts` (lines 594, 723, 735: a string where the verdict union is required). From that compile: engine and Signoff suites had three failures before the stall: "CI overlap — failing CI withholds certification", "a settled exact-head CI pass settles the declared leg and the approval certifies", plus the still-failing migrated engine test "a completed run detaches from the caller's signal". A spec run of `signoff-engine.test.js` with a 45 s per-test timeout is in the background to locate the hang and the causes; it is in the new post-settlement CI evidence path.
- The publication migration worker reported done: 93 tests handled (74 migrated to `computeFinalDisposition` fixtures, 19 deleted as retired scalar-gate behaviour, 6 replacements). Report: `docs/audits/signoff-publication-test-migration.md` in the worktree. Decision on its flag: coverage no longer withholds approval by design in Signoff; only unsettled mandatory requirements, unverified claims and CI failure are material. Its three type errors and the "detaches" engine test went back to it.
- The transport worker reported done: in-band provider errors convert at `runChatRequestOnce` into one new `TransportFailure` kind, classified by the existing terminal grammar, availability-eligible in `signoffProviderUnavailable`, no new retry path. Follow-ups sent: map the kind in `src/tools/stream-attempt.ts`, and remove the now-unreachable loop throw if confirmed.
- Deletion residues collected for the deletion package: stale #812 comment in `src/engine/review.ts` (~1617), vestigial `unresolvedReviewObligations`, dead `evaluateApprovalGuardrails` export and the stale claim in `src/enforcement/enforce.ts`, `action-rereview-comment.test.ts` three failures with the empty-tempdir cause.

Slots at 12:40: Qwen4-35B two of two (both on the short follow-ups above), QFN open. Legacy deletion launches on the first freed Qwen4-35B slot; the CI evidence failures go to the evidence session after that.

### Checkpoint commits 2026-12-14 13:10

Local commits now protect the work; nothing is pushed. `signoff/runtime`: `f2490a55` holds the whole runtime integration (code and tests, validation not yet green) and `af867444` holds every Signoff audit report and task brief. Each audit worktree has one checkpoint commit on its own branch. The copy of this file in `signoff-runtime/docs/audits` is the live one from now on; the untracked copy in the main checkout is stale and can be deleted.

### 13:30

Transport follow-up complete: `provider_in_band_error` maps to the `provider_error_object` record in `src/tools/stream-attempt.ts`. Decision: the loop's own `if (response.error) throw` stays. It is the loop's boundary for any injected model turn, a live test pins it, and removing it would turn an error body into a spent format repair.

Engine suite run with a per-test timeout (compile 12:25) stopped by the coordinator after 16 minutes because the timeout did not end the hang. Found:

- "an unsettled declared mandatory requirement makes a clean approval incomplete" and "a settled exact-head CI pass settles the declared leg" fail with ENOENT on `.github/pr-reviewer-ci-tests.yml` under the fixture directory: the trusted CI test-job config is read from the workspace path and the new `gitFixture(baseFiles)` fixture does not leave it there.
- "CI overlap — failing CI withholds certification": the CI state is undefined where the test expects `failure`.
- A later test never completes and keeps the process alive; not yet located.

These go to the evidence session on the first free Qwen4-35B slot. The deletion package (the knob map, steps 1 to 6) launched on the transport session, which now owns legacy deletion. A fresh QFN session triages the 94 failing publication test names from a plain list, verdicts from names only.

Slots at 13:30: Qwen4-35B two of two (publication test type and "detaches" fixes; legacy deletion), QFN one of one (publication triage).

### 13:50

The publication migration session finished its fixes. Its three type errors in `tests-v3/publish.test.ts` were fixture typing: the helper's verdict parameter now follows the production input type, and the hostile-verdict fixture arrays are literal unions. The still-failing engine test "a completed run detaches from the caller's signal" was a real production leak, now fixed in `src/runtime/subprocess.ts`: each git subprocess left an abort listener attached to the caller's signal after a clean exit; `settle()` now detaches it. Uncompiled until the next coordinator run.

The three CI evidence failures and the engine suite hang went to the session that owns the engine evidence path. That session is the one already running legacy deletion, so the two packages run in one session: dead-helper deletion in the lower half of `src/engine/review.ts`, CI evidence fixes in the active path and `tests-v3/signoff-engine.test.ts`. Open question it must answer: whether the trusted CI test-job config is read from the base commit or from an unverified working-tree path.

Slots at 13:50: Qwen4-35B one of two in use (deletion plus CI evidence fixes), QFN one of one (publication triage).

### 14:05

The publication test triage finished (`docs/audits/signoff-publication-test-triage.md`, verdicts from test names only): 71 keep and migrate, 22 obsolete, 1 unclear. It agrees with the migration on direction and flags four items to confirm by running the tests rather than by argument: #3 (a CLI withhold-on-partial-coverage name that reads as retired), #5 and #6 (the retired fresh-read fallback, re-scoped), #64 (a degraded approve candidate, survivability depends on engine certification), and a 94 versus 93 count gap. Decision: the compiled test run after the deletion lands is the arbiter; a migrated test whose name asserts retired scalar withholding is renamed or removed then.

A fresh QFN session now holds a read-only adversarial review of the new trust seams: in-band provider error conversion, provider recovery and replay masking, and the publication head-binding gate.

Slots at 14:05: Qwen4-35B one of two (deletion plus CI evidence fixes), QFN one of one (adversarial review).

### 14:25

The combined session reported only the CI evidence fixes; the deletion package was not started because the session read it as another worker's job. Confirmed by inspection: `src/specialists`, `src/confidence`, `producePrimaryReview` and `runToolHarnessPhase` are all still present. The session was told it owns deletion and to run it now.

CI evidence root causes it found: the ENOENT was a fixture bug (nested directory not created before the write); the trusted CI config is read from the base commit through `git show` after verifying the ref, so production is correct. The CI overlap failure came from the rewrite stopping the observation when no declared leg could settle, so a check that turned red one poll later was never seen. The 16-minute hang was an unclosed mock server (created before the fixture, outside try/finally), not the observation; about 20 older tests share the pattern and were left alone.

Decision overriding its fix: waiting up to `CI_TIMEOUT_SEC` whenever any check is pending breaks the contract that ordinary CI is optional evidence. With a declared leg unsettled, wait to the CI deadline. With nothing declared, take one extra observation of at most one poll interval after the loop, so a check already turning red is seen, then certify; record the settled final in every case and never record a clean state for pending or unknown.

Lesson for delegation: a package sent to a running session joins that run and the session may misattribute it. Name the owner explicitly in every follow-up.

### 14:50 adversarial review

The QFN review of the new trust seams verified the main chains correct (no transport-level retry for the in-band kind, cancellation never falls back, recovery is one-shot under the shared budget and deadline, no provider error body enters the conversation, the publish gate refuses missing, malformed, foreign-head and policy-conflicting records). It found eight issues; decisions:

- Accepted and assigned: terminal classification by model phrases only for `http_status` (a gateway can echo PR text inside a 2xx error envelope and latch a lane); falsy `error` keys are not errors in the stream attempt classifier; tool call id, name and arguments are masked on replay through the loop's `sanitizeReplayText` instead of on the response, with lane secrets shorter than 8 characters skipped so a short key cannot destroy every tool call; a review clears `final-disposition.json`, `pr.diff`, `pr-files.json` and the outcomes ledger at start so a reused run directory cannot publish the previous run's approval at the same head; the disposition and diff reads in `src/run/entrypoints.ts` use the bounded no-follow reader; the unused `finalDispositionRefused` field is dropped.
- Declined as out of scope: the tier-layer retry in `src/model/call.ts` and the diagnostic branch in `src/gates/specialist-transport.ts`. Both sit in legacy code scheduled for deletion.

Slots at 14:50: Qwen4-35B two of two (deletion plus CI wait correction; review fixes), QFN free.

### 15:10 run-directory ownership

Question: does run-directory ownership prevent a concurrent review or publication from consuming another run's disposition, so that clearing at start is only defence in depth?

- Action: `createRunDir` is `mkdtempSync` under the job's runner temp directory, so every action run gets a fresh, uniquely named directory and two runs cannot share one. Publication runs in the same process and uses the in-memory disposition. The run directory is exported as the `run-dir` output for later steps of the same job. It is not an action input, and no workflow in the repository sets `PR_REVIEWER_RUN_DIR`.
- Standalone `publish` command: reads `PR_REVIEWER_RUN_DIR` from the environment. Sharing across runs is possible only if an operator points it at a kept directory by hand. The at-start clearing assigned earlier covers exactly this case. No lock or ownership artifact is added.
- Controller: the run directory comes from the execution request and is created by the executor backend after containment validation under the executor root. Publication reads it through the contained reader bound to that execution's result. Not traced to the controller's naming of the directory per execution; treat per-execution uniqueness as probable, not verified.

Decision: no new ownership mechanism. Exclusivity is by construction on the Action path and by execution identity on the controller path.

Priority note for all workers: do not repair code that the deletion plan removes. After the safety fixes in flight, removal of the superseded harness, specialist inference, confidence machinery and their configuration surfaces is the critical path.

### Correction 14:35 (actual clock)

The headings "13:30", "13:50", "14:05", "14:25", "14:50" and "15:10" above were estimated, not read from the clock, and are wrong: the last real reading before them was 13:20 and the real time is now about 14:35. Order and content are correct; treat those headings as roughly 13:20 to 14:30.

Liveness check at 14:30: Strata reported two requests running and one waiting; the two Qwen4-35B sessions were editing within the last seven minutes (`tests-v3/entrypoints.test.ts` 14:23 for the review fixes, `src/engine/review.ts` 14:25 for the CI wait correction and deletion). Deletion has not yet removed `src/specialists` or `src/confidence`, and `signoff-legacy-deletion.md` does not exist yet, so the deletion session is still on the CI wait correction.

### Validation after the safety fixes (clock time on the line above)

Compile of the whole test project: five errors, all from deletion in progress (`DerivedObligationState` and `RequiredEvidenceState` references in `src/engine/review.ts`, and three tests importing helpers the deletion removed: `claimsPrepassGate`, `fallbackEvidenceFailoverEligible`, `fallbackEvidenceWallClockRemainingSec`). The safety fixes compile.

Suites from that compile, 635 tests: 616 pass, 19 fail. Every Signoff suite passes, including the CI evidence tests and the hang test, and so do engine (apart from three deleted-helper tests), transport, stream-attempt, terminal and publication-envelope. The 19 failures: three `engine.test.ts` claim pre-pass tests that go with the deleted helper, eleven `entrypoints.test.ts` tests from the #873/#838/#1447/#1161 families, and five `publish.test.ts` tests (#1447 material-unknown COMMENT, three #1080 terminal-failure lines). The entrypoints and publish ones went back to the session that owns those files.

Deletion is split across the two Qwen4-35B sessions with disjoint file ownership: engine, stages, module deletion and enforcement (one); consumers, workflows, public contract and configuration tests (the other). QFN audits controller run-directory ownership.

Controller run-directory ownership: closed as EXCLUSIVE (`docs/audits/signoff-controller-rundir-ownership.md`). Evidence: the run directory is `<runsRoot>/<jobId>/<attempt>` and every dispatch increments the attempt, so a retry or requeue gets a fresh directory; one active attempt per pull request; same run id refused on both executor backends; publication takes its coordinates only from the durable queue record and requires the result and request envelopes to carry that run id and the queue head; artifacts are read through the containment reader and frozen into the durable payload. No two executions, and no execution and publication, can consume one disposition record in a supported configuration.

Residual, inferred and accepted without new machinery: nothing in code enforces the single-controller assumption. Two controller daemons sharing one runs root on the local executor could in theory dispatch the same attempt into one directory. That is deployment misuse, not a reachable path in a supported configuration. Add one sentence to the self-hosted deployment runbook in the documentation pass; no lock.

Queued for QFN when the tree is stable after deletion: the three-tree offline request measurement (main, PR #1985, Signoff), one local build and run in the coordinator's validation slot.

### 15:25 deletion step 2 and decisions

Deletion step 2 done by the engine session: `src/claims/*`, `src/enforcement/risk-obligations.ts`, and three test files (`claims`, `risk-obligations`, `tools-harness`, about 6,000 lines) are gone; `src/engine/review.ts` is down to about 2,580 lines; the vestigial `unresolvedReviewObligations` family is removed from the result and the controller envelope (stale durable envelopes carrying that key now fail closed, by policy).

Coordinator decision: delete the old review harness wholesale. `src/tools/harness.ts` keeps only the loop limit helpers the Signoff loop uses, moved to a small module. What the harness alone kept alive goes with it: `src/derived/*`, derived obligations, review obligations, `src/risk/*`, the partition and engine-evidence modules where the boundary replaced them, and the receipt module except the one dependency-scope type classification needs. The derived-lane tests go too. Rule for the worker: never keep a module alive only because a test imports it.

Compile at 15:18: 30 errors, all attributable to work in flight (run-lane carries of removed fields: 14; tests of the derived lane and deleted helpers: 16). A checkpoint commit was taken so the sessions need not wait for green.

### Test fixes accepted and a validation rule enforced

The run-lane and test session fixed the 16 assigned failures and the run-lane compile errors without substitutes. Root causes: twelve entrypoints tests built a run directory without `analysis_engine.txt`, so the kept engine-record gate (#1537) correctly refused to load the disposition; two tests pinned old clause wording; three #1080 terminal-failure tests needed the Signoff engine shape (real Git fixture, adapter-vouched SHAs, terminal verdict body).

Rule incident: that session started three overlapping full-suite `node --test` runs in the background against the stale 14:33 compile, two writing one output file. The coordinator terminated all three (confirmed duplicates of a program job, all against one stale build). Workers may run only single-file, name-filtered probes of an existing compile; full-suite runs belong to the coordinator, one at a time. It also reported that the contract removal had not started; it was told again, with ownership named, to proceed.

The stale-compile sweep it mentioned showed a family of `ensureMirror` acquisition test failures. Not yet triaged; the next coordinator compile decides whether they are deletion fallout (fork acquisition now uses `MirrorCache`) or environmental.

### 17:45 configuration deletion done

The configuration session removed all 42 contract knobs (9 specialist, 14 smart-routing, 14 confidence inputs, 5 confidence outputs): `contracts/action-v3.yml` now has 145 inputs, matching `scripts/docs/input-groups.json`; schema, load config, repository config, fingerprint key lists, run env and summary, entrypoints confidence projections, gates env, tool budget and coverage, corpus budgets, publish outputs and both dogfood workflows are scrubbed; 11 TypeScript test files adjusted, 2 Python workflow gates fixed, 7 map files deleted. Record: `docs/audits/signoff-legacy-deletion-config.md`. Kept on purpose: `AI_SMART_API_KEY` in the forbidden-key list (removal would weaken a fail-closed list). Release note: the fingerprint rotation causes one fresh review per installation after landing.

Coordinator compile at 17:40: 4 errors, all syntax errors in three test files the deletion session was editing at that minute (`model-identity`, `request`, `tools-loop`). Gone from the tree: `src/specialists`, `src/confidence`, `src/claims`, `src/risk`, `src/derived`, `src/partition`, `src/tools/harness.ts`. The engine session is still finishing its test cuts and owes `signoff-legacy-deletion.md`.

A docs package (prose aligned with the removal, AGENTS.md authority and code-map lines, final-disposition compatibility rule, a short `docs/signoff.md` with the migration and operator notes) launched on the freed session. Next coordinator steps when the deletion session reports: compile, regenerate generated assets and `docs/inputs.md`, one full-suite run with a per-test timeout, then real commits and push.

### 19:50

Clock note: real time is 19:50; the "17:45" heading above was the real time of that entry.

- The docs session timed out waiting for response headers before editing anything (README, AGENTS.md and SECURITY.md unchanged, no docs/signoff.md). Strata showed two running and one waiting, so its request may still be in flight. Not relaunched: both Qwen4-35B sessions count as outstanding. Relaunch on a fresh session with the same brief when a slot is confirmed free.
- The deletion session made no file edit after 17:53 and left three test files half cut: `tests-v3/tools-loop.test.ts` (mangled import at line 25), `tests-v3/request.test.ts` (stray `});` at line 616), `tests-v3/model-identity.test.ts` (unterminated construct before line 40). Coordinator compiles at 17:40 and 19:46 show exactly these four errors and nothing else, so the production tree typechecks. It was told to finish those three, write its deletion report from what it knows, and stop.

Blocked on those three files: regeneration of generated assets, the full-suite run, and split commits. If the session does not return, the next coordinator repairs the three files directly (mechanical) and proceeds.

### Deletion reports in; full validation running

The deletion session repaired the three half-cut test files and delivered `docs/audits/signoff-legacy-deletion.md`: 42 source files and 25 test files deleted by area; `src/routing/tiers.ts` reduced from about 1,180 to 475 lines; the loop limit helpers and cap notes extracted into small modules; smart verdict fields and the confidence telemetry chain removed. Kept with reason: `src/tools/loop.ts`, `dependency-evidence.ts`, one dependency-scope type, and a dead terminal-latch API. Residues it listed for later: stale comments in `src/engine/review.ts`, `tests-v3/precheck.test.ts`, `tests-v3/run.test.ts`.

Coordinator validation job (one local job, background): `npm run typecheck` with asset regeneration, `node scripts/generate-inputs-doc.mjs`, test compile, then the full suite with a two-minute per-test timeout. Its result decides the split commits.

Strata was idle at launch time, so the docs package started on a fresh session (the earlier one timed out before editing anything), told to write files early so partial work survives a timeout.

### Validation made fail-fast; reduction measured against the original baseline

Validation job rebuilt as a gated chain: typecheck with regeneration, then the inputs reference, then a cleaned test output directory and a fresh test compile, then tests. Each stage runs only after the previous one exits zero, the stage name is written to a file, and the test output file is deleted before each run so a stale result cannot be read. Full suite on macOS runs once per stable state; Linux CI is the authoritative full-suite environment.

First gated run stopped at the typecheck stage: three errors in `tests-v3/tools-loop.test.ts` (`telemetryLoop` removed by a cut, three cases still use it). Assigned to the deletion session. No tests ran.

Production code reduction against the original main baseline `e4fc0784` (TypeScript under `src/`, working tree at measurement, generated files excluded):

- Files: 399 to 366 (33 fewer, after adding about 12 new Signoff modules; 42 source files deleted).
- Lines: 170,865 to 150,558 (20,307 fewer, about 12 percent). Diff: 104 files changed, 4,590 insertions, 24,894 deletions.
- Tests: 88 files changed, 5,754 insertions, 34,506 deletions.
- Public contract: 182 inputs to 145; 5 confidence outputs removed.

The engine file is about 2,580 lines and the routing tiers module about 475. Further reduction is possible in `src/engine/review.ts`, which still carries the precheck, classification and context stages around the loop.

### Old tool loop retired too

The `telemetryLoop` fix showed something larger: the eleven cases pinned per-round telemetry of `driveToolLoop`, whose only production consumer was the deleted harness. Coordinator check: `driveToolLoop(` has no caller in `src/` outside `src/tools/loop.ts`. So `src/tools/loop.ts` and what serves only it (`stream-attempt.ts`, `dependency-evidence.ts`, the old-loop parts of `coverage.ts`, the barrel exports) are retired production code. The deletion session was told to delete that chain with its tests (tools-loop, settlement, dependency-evidence-settlement, tools-coverage, and the old-loop cases in run-env and classification), stopping only at a named live consumer. `tools-loop.test.ts` had already shrunk from 3,999 to 3,582 lines; it now goes entirely.

Waiting on that and on the docs session before the next gated validation run.

### Old tool loop deleted

The deletion session removed `src/tools/loop.ts` (2,165 lines), `src/tools/stream-attempt.ts`, `tests-v3/tools-loop.test.ts` (3,582 lines) and `tests-v3/stream-attempt.test.ts`; cut `src/tools/coverage.ts` from 390 to 187 lines, keeping only the live coverage surface; trimmed three other test files. Kept with named live consumers: `dependency-evidence.ts` (required checks, receipts, settlement), `loop-limits.ts`. Net about 7,300 lines. A follow-up removes what this exposed: the production-orphaned `src/tools/mcp.ts` with its configuration and tests, the SSE reassembly-quality trio, the empty tools barrel, and four stale comments.

### Orphan sweep done; gated validation running

Removed: `src/tools/mcp.ts` (production-orphaned), the empty tools barrel, six MCP executor tests, the SSE reassembly-quality machinery in `src/transport/sse.ts` (561 to 476 lines), and four stale comments. Three contract inputs went with the MCP tools: `tool-mcp-servers`, `tool-mcp-token`, `tool-mcp-name-prefixes` (142 inputs remain). Kept on purpose: the `TOOL_MCP_TOKEN` exclusion in the gates env allowlist (a fail-closed list) and stale prose in `docs/v3-migration.md`, `docs/tool-loop.md` and the code map, which the docs session owns. Net about 800 lines.

The gated validation chain is running on this state (typecheck with regeneration, inputs reference, clean test compile, one full-suite run with a per-test timeout). Commits by area follow its result.

### Gated validation stopped at typecheck again

The fail-fast chain worked as intended: typecheck failed, the test output directory was cleaned, no test ran. 131 errors, all fallout of the last deletion passes, which could not compile: 3 in production (`src/engine/review.ts` still imports the deleted confidence telemetry and still emits a confidence output field; `src/disposition/engine-evidence.ts` passes rows of the wrong type into the settlement fold) and 128 in seven test files (109 in `dependency-evidence-settlement.test.ts` whose helpers were cut while their uses remain). All assigned to the deletion session with the rule: repair what protects behaviour Signoff keeps, delete what covers deleted modules, no `any` or casts to silence errors.

This is the expected full-suite fallout phase; it is deferred cost of workers not being allowed to compile, and it is cheaper than the earlier overlapping full-suite runs.

### 23:35 first near-green typecheck

The 131 fallout errors are repaired (net 53 added, 1,630 removed across 12 files). Gated validation stopped at typecheck again, now with exactly five errors, all in one file: `scripts/confidence_bridge.ts`, the bridge for the confidence calibration tooling (it imports the deleted confidence modules). Everything under `src/` and `tests-v3/` typechecks for the first time. The bridge, its Python module, test and eval report are being deleted with the deletion session; the matching passages in docs/evals.md and the code map go to the docs session. One worker ran the typecheck itself once mid-package against the constraint; the constraint was restated.

After that deletion the chain should reach the test stage for the first time on the new architecture.

### Confidence scorer family fully removed

Deleted with the calibration bridge: `evals/confidence-calibration/` (22 files), `evals/confidence-canary/`, the canary and dogfood reports under `evals/reports/`, `scripts/confidence_dogfood_evidence.py` and its test. No executable surface referenced them. Kept: judge calibration tooling, adjudication confidence in the eval harness, and the dogfood review workflow family. Note for the docs session: `docs/evals.md` currently says the calibration fixtures "remain as historical research data"; that sentence is now false and must go.

### 2026-12-15 00:50 first full-suite stage

The gated chain passed typecheck, the inputs reference and the clean test compile, and reached the test stage for the first time. The test stage hit the one-hour job limit and was stopped. What it showed: the first file only, `acquisition-mirror`, with 29 failures, all with `cache root path component is not a real directory: /var`. That is a macOS artifact: the temp directory lives under `/var`, a symlink to `/private/var`, and the mirror cache refuses symlinked path components. `src/acquisition/mirror.ts` is unchanged from baseline. The engine tests already use the real path for the same reason.

Decision: no code change for it. The test stage is rerun with `TMPDIR` set to its real path. Linux CI stays the authoritative full-suite environment.

QFN now holds the three-tree offline measurement (main, PR #1985, Signoff) with equivalent fixtures, writing `measure-signoff.ts`, raw JSON and `docs/audits/signoff-offline-measurement.md`. One small bundle in a temp directory was allowed for it.

### Documentation alignment done; inert surfaces next

The docs session finished: README, AGENTS.md, SECURITY.md, the architecture and operations docs, telemetry, opt-in features, context and evidence, verdicts and publishing, fork review and repository config now describe the current runtime; removed subsystems appear only as removal notes or labelled history; `docs/signoff.md` carries the migration and operator notes.

Its open findings, now one removal package on a Qwen4-35B session ("inert inputs and orphaned phases"): contract inputs with no runtime consumer (`tool-mode`, `tool-enable-for-forks`, `deep-review*`, `requirement-trace`, `claim-falsification`, `derived-obligations`, `risk-obligations`, found by tracing each id's env name through src), the fork workflow pins of inert inputs, three evidence phases and requirement coverage with no production caller, dead compaction code in `src/model/conversation.ts`, and the split tool-result cap (8 KB constant against the configured 12 KB input). `verdict-policy` stays because it still shapes `review_result`.

### 2026-12-15 08:40 measurement, full-suite stage, and next packages

Offline measurement done (`docs/audits/signoff-offline-measurement.md`, raw JSON and `measure-signoff.ts` under `docs/audits/fixtures/signoff-context-measure/`). Baselines reproduced byte for byte from `git archive` copies: main 97,621 / 105,124 / 114,400 / 135,568 bytes over 4 requests per fixture; PR #1985 85,587 / 85,063 / 98,007 / 114,084 over 3. Signoff, driving the real `runReviewEngine` against a local mock with the same scripted shape (read_file, list_tree, terminal verdict): app code on OpenAI 63,605 bytes total, first request 20,447 (PR #1985: 85,587 and 27,691; main: 97,621 and 24,674); system prompt 9,931 bytes flat across fixtures; 11 tools advertised. Two caveats stated in the report: the dependency-upgrade row is not fixture-equivalent because Signoff carries the real lockfile diff (141,496 bytes, under budget; a parity variant measured 66,147), and bytes do not prove latency, token cost or quality.

The measurement exposed a functional gap, now fixed in source (uncompiled): prior review threads never reached the model conversation, so the reviewer could not recheck earlier findings and the boundary carried every prior blocker as unanswered. The first user message now renders unresolved prior findings as fenced untrusted data (20 threads, 400 bytes each, 8 KB total, overflow disclosed) with the same thread ids the boundary consumes, and the terminal contract names those ids. The parser accepts `persists` and `resolved` only; the contract was aligned to that rather than promising states the parser rejects.

Full-suite stage on macOS (temp path fixed): stopped at the time limit after 2,540 passes and 32 failures visible; it did not finish in about two hours, so macOS will not be used for whole-suite runs again. Linux CI is authoritative.

Two Qwen4-35B packages running on fresh sessions (both previous sessions timed out): finishing the inert-input and orphaned-phase removal (the earlier session landed the contract, schema and fork workflow edits but left its audit a skeleton), and triage of the 32 failures (left for regeneration, deleted, migrated, production defect, environment). After both: gated typecheck, regeneration and compile; commit; push; open the implementation PR for Linux CI.

### Suite triage done

All 32 visible macOS failures resolved (`docs/audits/signoff-suite-triage.md`): 13 deleted (12 `ai-response.<tier>.json` persistence cases for an artifact Signoff no longer writes, with the live masking guarantees confirmed in the verdict, engine and outputs modules; one retired #1016 claims case), 5 migrated (the four action-entry tests to real Git fixtures with the terminal verdict body, one to the requirement ledger), 3 fixed, 1 rewritten (the code-map lint), 5 left for regeneration, 1 already consistent, 4 left as Linux-only or environment (Gitea intake probe EPIPE on macOS, executor long path beyond the macOS PATH_MAX, two `/proc`-based recovery identity tests). No production defect.

Limit stated by the triage: 161 of 260 test files never ran on macOS, so Linux CI is the first complete picture.

### Inert removal finished

Eight inert evidence inputs removed from the contract, schema, docs groups, the fork workflow and the fingerprint key lists: the contract is at 116 inputs. Deleted: requirement coverage, the negative-evidence chain, the #1629 low-risk envelope, `toolBudgetSizeFromArtifacts`, `dedupeVerdictCorpus`. The tool-result cap follows the configured input, with the old 8 KB constant only as a fallback. Audit: `docs/audits/signoff-inert-removal.md`. Nine test files still import deleted modules; assigned to the tests session. Coordinator residues listed in the audit for later: dead `assembleCorpus`, stale `TOOL_MODE` reads, `gates/env.ts` allowlist entries for retired keys.

### Release decision

The operator confirmed Signoff ships as a v4 major release of the action: 66 inputs and 5 outputs were removed, the review architecture changed, and old run directories need a fresh review. Release notes must say so.

### Pull request opened; validation moves to Linux CI

The operator's direction: stop spending the laptop on validation; rely on GitHub runners. The local focused test run was stopped. Draft pull request #1993 (`signoff/runtime` against `main`) is open: https://github.com/misospace/pr-reviewer-action/pull/1993 . A background `gh pr checks --watch` reports when its checks finish.

Final measured reduction against `e4fc0784` at the time of the pull request: `src/` 170,865 to 143,080 lines (399 to 351 files); diff 4,751 insertions and 32,533 deletions under `src/`, 6,098 and 52,249 in tests; 132 files deleted in total. Contract: 182 to 116 inputs, 5 outputs removed.

From here: fix fallout on the pull request from CI results, with local workers editing and CI validating. No more full-suite runs on macOS.

### Provisional name retired

Operator direction: the name "Signoff" is retired; the project stays pr-reviewer-action and no other name is introduced. Done by the coordinator:

- Branch renamed `signoff/runtime` to `v4/runtime`. The branch rename API did not retarget the open pull request: #1993 closed when the old head disappeared. The same body and the requested title opened draft #1994 from `v4/runtime`: https://github.com/misospace/pr-reviewer-action/pull/1994 . Title: `refactor!: simplify review architecture for v4`. The local worktree is on `v4/runtime`, tracking the new remote branch. The five `signoff/audit-*` branches are untouched as historical records.
- One Qwen4-35B worker renames the new production identifiers, file names and test files to functional names (`review-evidence.ts`, `reviewModelTurn`, `providerUnavailable`, `docs/review-pipeline.md` and so on) and rewrites comments and current documentation. Everything under docs/audits/ keeps its name and content as history. This file keeps its name.

Linux CI is running on the first commit; a background watch on #1994 reports when its checks finish.

### First Linux CI results (2026-12-15)

On the first commit: CodeQL analyses, validate-static, validate-bash and both publish jobs passed. The TypeScript suite job was cancelled at 22 minutes when #1993 closed, so its result is unknown; the run for #1994 (run 49624490469) is in progress and a background watch reports its end.

validate-python failed ten tests, all expectations of removed inputs or old artifacts: the AGENTS.md durable-rule marker list (the docs pass rewrote the authority section), two dogfood workflow tests (`requirement-trace`, default claim falsification), two fork workflow tests (`tool-mode` pinned, `deep-review` auto), and five eval-harness tests that still pass removed inputs, expect old artifacts, or need a real git workspace for the engine. Assigned to one Qwen4-35B session (Python tests, eval harness and its workflows) with the rule: update the expectation only where the guarded behaviour is retired or renamed, never weaken a gate.

The other Qwen4-35B session is retiring the provisional name in production identifiers, file names and current documentation.

## Work package: integration, CI optimization, qualification (opened 2026-12-15)

Canonical pull request: #1994 from `v4/runtime`, draft. Reliability issues #1563 and #1636 stay open. No merge, release, repository rename or live inference without approval.

### Reconciliation

- Pushes are held until the hang fix and the name retirement are in the tree: every push starts two TypeScript jobs that hang, and one push (cef129c4) landed mid-rename and failed typecheck on a moved file. That failure is noise, not a regression.
- Confirmed by the job log of run 49624490469 (job 152829236480): 2,480 tests passed in about two minutes, the last line is the gateway file's final test, and the job then stalled. The next file in order is `tests-v3/gitea-fork-trust.test.ts`, matching the operator's hypothesis (mock model server closed outside `finally`, synthetic SHAs, retired artifact assertions). That run was cancelled by the coordinator. The whole TypeScript suite is therefore about two to three minutes when nothing hangs; the 3 to 5 minute target is reachable by removing redundant work.
- First full Linux run (49624714143): validate-python 1,815 passed, 10 failed (all listed by the operator), coverage 90.48 percent; static and bash green; both TypeScript jobs cancelled after about 22 minutes.

### Assignments at opening

- Qwen4-35B, session A: Python tests and eval harness migration to v4 (the ten failures).
- Qwen4-35B, session B: retiring the provisional name in production identifiers, files and current documentation.
- QFN: CI duplication and performance audit with measured timings, plus the open code-scanning alerts (`docs/audits/ci-performance-audit.md`).
- Queued for the first free Qwen4-35B slot: test lifecycle audit and fixes (servers and subprocesses cleaned up through `t.after()` or `finally`, fixtures inside cleanup scopes, bounded waits, `gitea-fork-trust` migrated to the verified snapshot and terminal verdict), explicit per-file timeouts so a hang names its file, then the TypeScript regression inventory from a complete Linux run.
- Queued after the audit: CI workflow changes as separate commits from runtime fixes; then the repeatable benchmark (refreshed offline numbers first).

## Name retirement: renamed files and identifiers (2026-12-15)

Provisional name retired from production identifiers, file names, and current documentation. The project stays pr-reviewer-action; no new name introduced.

**Files renamed (git mv, all references updated):**
- `src/disposition/signoff-evidence.ts` → `src/disposition/review-evidence.ts`
- `docs/signoff.md` → `docs/review-pipeline.md` (README.md and AGENTS.md links fixed; every relative link in docs/ updated)
- `tests-v3/signoff-review-loop.test.ts` → `tests-v3/review-loop.test.ts`
- `tests-v3/signoff-review-boundary.test.ts` → `tests-v3/review-boundary.test.ts`
- `tests-v3/signoff-evidence.test.ts` → `tests-v3/review-evidence.test.ts`
- `tests-v3/signoff-review-snapshot.test.ts` → `tests-v3/review-snapshot.test.ts`
- `tests-v3/signoff-ci-observation.test.ts` → `tests-v3/ci-observation.test.ts`
- `tests-v3/signoff-engine.test.ts` → `tests-v3/engine-terminal-loop.test.ts`

**Identifiers renamed:**
- `assembleSignoffEvidence` → `assembleReviewEvidence`
- `SignoffEvidenceInput` / `SignoffBoundaryEvidence` / `SignoffEvidenceGap` / `SignoffEvidenceGapCode` / `SignoffPriorFindingProvenance` / `SignoffCiObservation` → `ReviewEvidenceInput` / `ReviewBoundaryEvidence` / `ReviewEvidenceGap` / `ReviewEvidenceGapCode` / `ReviewPriorFindingProvenance` / `ReviewCiObservation`
- `SIGNOFF_EVIDENCE_GAP_CODES` → `REVIEW_EVIDENCE_GAP_CODES`
- `signoffModelTurn` → `reviewModelTurn`
- `signoffProviderUnavailable` → `providerUnavailable`
- `MAX_SIGNOFF_WIRE_BYTES` → `MAX_REVIEW_WIRE_BYTES`
- Test helpers: `runSignoff` → `runEngine`, `signoffAdapter` → `forgeAdapter`, `signoffInputs` → `defaultInputs`, `signoffRequest` → `engineRequest`

**Artifact and log strings renamed:**
- Route reason `"signoff-terminal-loop"` → `"terminal-loop"` (no consumer asserted the old value)
- Fork mirror cache directory `signoff-mirror-cache/` → `mirror-cache/`
- Log strings: `signoff authority:` → `review authority:`, `signoff tools:` → `review tools:`, "signoff authoritative re-run returned unavailable…" → "authoritative re-run returned unavailable…"

**Comments and strings** under src/ and tests-v3/ now describe the behaviour plainly ("the review loop", "the terminal review loop", "review evidence feed", "snapshot identity"); test titles "signoff engine: …" became "the review engine: …". Comments pointing at `docs/audits/signoff-*.md` records keep those paths as historical pointers.

**Kept unchanged:** everything under `docs/audits/` (names and content, including `docs/audits/fixtures/signoff-context-measure/`), `CHANGELOG.md`, and the five `signoff/audit-*` branches. Current documentation says "the v4 review architecture" or "the v4 cutover"; the one allowed historical mention (the internal program was called Signoff) lives in `docs/review-pipeline.md`.

**Verification:** case-insensitive grep for `signoff` is clean under `src/` and `tests-v3/` (only audit-path pointers remain), and across the repo outside `docs/audits/` and `CHANGELOG.md` (the single historical mention in `docs/review-pipeline.md` excepted). No compile or test runs were performed for this package; confirmation needs the next build.

### CI performance audit result

`docs/audits/ci-performance-audit.md`. The measured median pull request gate over the last 40 runs is 233 seconds, not 11 minutes; the long tail is queue time (leaf queue p90 250 s, max 667 s) and the 20-minute experience is the hang. Runner time for real work is small: pytest 179 s is the critical path, `node --test` 127 s for 7,708 tests, every build and generation step about 5 s, `npm ci` 2 s. The floor is the required CodeQL JavaScript job at 175 s.

Root mechanism of the hang: no `timeout-minutes` on CI or CodeQL jobs and no `--test-timeout` on `node --test`. Each hang burned about an hour of runner time and starved other runs.

Decisions:
- Phase 1 now, in the lifecycle package: job timeouts, a 60 s per-test timeout, `timeout` wrappers around the bash and pytest suites, and `concurrency` with `cancel-in-progress` for pull requests only; the aggregate `validate` job stays as it is (compares each dependency to literal `success`, runs with `always()`).
- Phase 2 later, as commits separate from runtime fixes: merge the static and bash jobs, drop the redundant ShellCheck install, move image and chart PR validation behind a path filter plus main and weekly. Expected gate about 210 s with 13 jobs instead of 15. No Python sharding (about 25 s at the cost of three jobs, against a queue problem).
- Code scanning: 24 open alerts on main. On this PR the aggregate failed because GitHub compares alerts in changed code: one real finding, `js/insecure-temporary-file` (high) at `src/acquisition/mirror.ts:70`, plus about 25 unused-import notes left by the deletion. Fix the real finding and delete the unused imports; suppress nothing. No alert baseline input exists in the pinned action.

QFN now audits the remaining architectural residues into `docs/audits/v4-residues.md` (dead functions, stale env reads, allowlist entries, which stages around the loop the terminal loop actually consumes, evaluation tooling coupling, leftover names).

### Residue audit result

`docs/audits/v4-residues.md`: a 20-row table ranked by removable size with evidence. Highlights: 17 whole modules unreachable from `src/index.ts`; dead exports and a settlement chain in `src/engine/review.ts`; a committed `action.yml` that still advertises 179 inputs against the contract's 116 (stale generated asset; the next regeneration before a push fixes it); stale reads of retired env names in src/; retired knob carriers in the gates and run env allowlists (security denylist entries marked keep); a line-ranged map of the pre-loop stages in the engine showing which the terminal loop consumes; eval tooling residues outside the migrated harness (`eval_lanes.py`, `semantic_eval.py`, `--deep-review` in a workflow); and prompt fragments that describe sections the model no longer receives. Explicit do-not-delete set: the Tangled modules are a wiring gap, not residue. The audit corrected four of its own draft claims on final verification (branch-dead versus unreferenced), so implement from the table, not from the prose.

Queued for the first free Qwen4-35B slot, in this order: (1) residue removal per the table, plus the code-scanning fixes (the insecure temporary file at `src/acquisition/mirror.ts:70` and the unused imports the deletion left); (2) the Phase 2 CI job changes as separate commits; (3) the benchmark package once the eval harness migration lands.

### Hang fixed; first bounded Linux run in progress

The hang cause is confirmed by reading: `tests-v3/gitea-fork-trust.test.ts` drove the old entry with synthetic SHAs, a plain temp directory and the retired verdict shape, and closed its mock server outside any `finally`; with no per-test timeout the process never ended. It is migrated to the v4 shape (real Git fixture, smart-HTTP forge serving the fork head, Gitea mock vouching the real commits), with the fork-trust guarantees kept: the fork lane advertises no tools and settles `approval_withheld`; the same-repository control certifies.

Phase 1 CI bounds landed with it (commit c5e59809): `--test-timeout 60000` in the `test` script, `timeout-minutes` on every CI and CodeQL job, `timeout` wrappers around pytest and each bash suite, and `concurrency` cancelling superseded pull request runs only. The aggregate `validate` job is unchanged. A quick local typecheck passed (about ten seconds; the only local validation used) and the commit was pushed; CI run 49654696933 is the first bounded run and a background watch reports its end.

Sessions: Qwen4-35B two of two (lifecycle audit and obsolete fixtures, continuing; Python and eval harness migration, relaunched after that session ended silently with only partial harness edits committed). QFN free. Queued: residue removal with the code-scanning fixes; Phase 2 CI job changes; the benchmark.

### First complete TypeScript inventory from Linux (run 49655080081 on 4d1f552f)

The bounds work as designed: both TypeScript jobs ended at the 15-minute job timeout instead of running forever, and the aggregate gate failed correctly on them. Before the bound, the suite reported 5,166 passes and 191 failures (5,357 of 7,708 tests). The 191 are extracted to `…/T/opencode/ts-fail-names.txt`. They are overwhelmingly tests of retired machinery: golden replays of the old engine's outputs, the thread settlement and receipt families (#1596, #1645, #1662, #1663, #1681, #1837, #1882), the post-CI metadata refresh (#812), harness obligations, and publication wording produced only by scalar reconstruction. A later file still stalls or the run is too slow; the last reported tests are the human-thread settlement cases.

Policy given to the lifecycle session: delete tests whose subject is a retired subsystem (and the whole file when nothing live remains, with one replacement test on the v4 path if a live invariant loses its only coverage); migrate tests of live invariants to the v4 shape; read the generated-asset failures instead of assuming regeneration. It also has to locate the remaining stall and add a whole-file bound if the runner supports one.

validate-python still fails on the ten known tests; that migration is in progress.

### Operator decisions: Python retirement; CI priorities

Python: v4 eliminates Python as a maintained project dependency, including auxiliary tooling. Not a line-for-line migration: every surviving capability must justify itself. Delete obsolete tooling, consolidate duplicates into existing TypeScript modules, port only what is genuinely necessary, and preserve fork authorization, credential protection and evaluation integrity by naming where each guard remains. Remove pytest, the dependency manifests, the Python CI job and interpreter setup once their responsibilities are gone. The Python migration session was told to stop repairing Python and report what it had changed. QFN audits the retirement into `docs/audits/python-retirement.md` (capability inventory, decision per capability, guard replacement per safety test, every Python CI step, safe removal order).

CI: hosted runner concurrency rises from 20 to 60 with GitHub Team, so do not design around the old constraint. Priorities in order: test hangs and resource leaks, redundant execution, Python validation retirement, simpler workflow topology, cancelling superseded runs, security and behavioural coverage. Reassess performance after Python retirement; do not optimize a workload that will be deleted. The Phase 2 job merges wait for that reassessment. Principle: lean, simple, easy to maintain; deletion over migration, consolidation over duplication.

The stopped Python session left two complete edits (tests/test_agents_md_budget.py and tests/test_dogfood_workflow.py) uncommitted; their fate follows the retirement audit. Its committed harness change in c5e59809 (a fixture materializer creating real base and head commits, removal of retired knobs from the child env) may be worth porting if the harness capability survives.

Residue removal launched on the freed Qwen4-35B session: the unreachable modules, dead exports and settlement chain, unconsumed pre-loop stages, stale env reads and allowlist carriers, stale prompt fragments, the insecure temporary file at `src/acquisition/mirror.ts:70`, the unused imports behind the code-scanning notes, and leftover names. It reports test files it affects for the lifecycle session. Slots: Qwen4-35B two of two (lifecycle and inventory; residue removal), QFN one of one (Python retirement audit).

### Python retirement audit result

`docs/audits/python-retirement.md` (370 lines). Python is tooling and tests only: 9 modules under pr_reviewer/ (4,417 lines), 13 scripts (10,256), 30 tests (28,994), plus the requirements files, two mise tasks and the yamllint config; the shipped action never imports Python.

Decisions per capability:
- PORT (genuinely necessary, no TypeScript equivalent): the fork review gate (fork authorization) as a `node dist/index.js fork-gate` command; the forge CLI over `src/platform`; the deterministic offline semantic gate as `tests-v3/semantic-eval.test.ts` (merge-blocking evaluation integrity).
- CONSOLIDATE: forge and metadata helpers into `src/platform` and `src/metadata`; credential primitives into the transport and redaction modules; the generated-asset guard into a small Node script; the workflow structural tests (dogfood, fork, AGENTS.md budget, docs lint) into node:test files; yamllint's duplicate-key check into the existing YAML parser check.
- DELETE: the live eval-harness family and its workflow, the semantic-judge family (retired verdict shapes, never in CI), the harvest and metrics tools (no CI entry point), the retired semantic vocabulary, the differential port tests.
- Operator calls, default DELETE unless the operator objects (recoverable from history): the live sweep, harvest mining, and the #1602 metrics tool.

Guard rule: the audit names the surviving TypeScript test for every fork-authorization, credential and evaluation-integrity guard, and marks four that must be written first (fork review gate and workflow, transport credentials, semantic eval, organic regressions). One structural consequence: the fork gate runs today before any `dist/` build, so the port needs a build before that gate in the fork workflow.

Removal follows the audit's nine steps, test first, each leaving the repository consistent, ending with no `.py`, no requirements files, no pytest, no Python job and no interpreter setup. Implementation is queued for Qwen4-35B in this order: (1) write the four guard tests and the semantic gate in TypeScript, (2) port the fork gate and forge CLI, (3) move the workflow and docs structural tests, (4) delete Python and its CI steps, (5) reassess CI topology and performance.

### Operator decisions on the Python retirement (approved)

- Delete all three optional capabilities (live sweep, harvest mining, #1602 metrics); do not port them.
- Benchmarking stays lightweight and version-to-version; do not migrate the legacy live evaluation framework to achieve it. The existing small measurement script and a manual workflow or command are the mechanism.
- The TypeScript fork authorization gate must be built exclusively from trusted source and locked dependencies before it runs.
- Duplicate YAML key detection must be preserved when yamllint is replaced.
- No additional frameworks, unnecessary abstractions or compatibility layers.

QFN is writing the port specification for the fork gate (behavioural contract, decision table, credential handling, every existing test vector restated for node:test, the smallest TypeScript shape reusing existing modules, the workflow reorder that builds before the gate runs) and the duplicate-key check that replaces yamllint: `docs/audits/fork-gate-port.md`. Implementation waits for a Qwen4-35B slot.

Fork gate port specification complete: `docs/audits/fork-gate-port.md` (513 lines). It gives the implementer the inputs in order with Python line ranges, the full decision table in precedence order for gate, labeled and verify modes with all twelve reason constants (three are defined but never emitted and must not be wired), credential handling (header-only travel, manual redirect origin binding, token-free logging), all 39 Python test vectors restated for node:test including the adversarial boundary vectors, the smallest TypeScript shape (`src/gates/fork-gate.ts` with `forkGateMain(argv, env, deps?)`, reusing `requestJson`, `repoScopedUrl`, `parsePlatformBaseUrl`, `exitAfterFlush`, `assertSupportedNode`; not the loose `SHA_RE` in repo-ref nor the PR-scoped adapter), and the workflow reorder: the build steps move inside the `gate` job before the gate step and ahead of verify in the `review` job, with the job timeout raised to fit the build. One port decision recorded: argparse's exit 2 versus exit 1 for a bad `--pr-number`; only the no-API-call-before-validation property is load-bearing.

### 20:25 silent session endings

The operator saw no active sessions on Strata while two Qwen4-35B sessions were recorded as running. Checked by file time: the residue removal session last edited `src/` at 18:57 and the lifecycle session last edited a test at 15:56 (its report at 18:04). Neither delivered a completion or error event. Conclusion: resumed sessions can end without an event reaching the coordinator. Rule from here: before assuming a session is alive, check the newest edit time under its owned paths and the Strata running count; a session with no edit for about 30 minutes is treated as stopped and its package is relaunched on a fresh session with a state-assessment brief.

Both packages relaunched on fresh sessions: residue removal (assess and complete or revert the uncommitted edits, then the table, the mirror temporary-file fix and the unused imports) and the test inventory migration (191 failures, the 51 never-launched files, lifecycle rows).

Also in this interval: the lifecycle session's second-stall analysis (51 files never launched because one worker slot hung; suite test time about 70 s) and its `--test-force-exit` addition. Decision: accept `--test-force-exit` together with the 60 s per-test timeout as the bound for hangs outside any test, documented as debt to be removed once the lifecycle audit has removed the leaked handles. `action.yml` was stale (179 inputs, 28 outputs) and was regenerated and pushed in 5d02bca6.

### 2026-12-16 00:50 sessions timed out again; checkpoint pushed

Both relaunched Qwen4-35B sessions worked from about 20:30 to 23:32 (the tree grew to 96 changed files) and then timed out waiting for response headers without a report. Strata showed two requests still running afterwards, so their inference may continue uselessly. A local typecheck (ten-second probe) showed 35 errors mid-edit: 6 in src/ and scripts/, 29 in tests. The tree was committed and pushed as a work-in-progress checkpoint (0f26229a); its CI run will fail typecheck quickly and is not a signal. The error list is saved as docs/audits/type-errors-wip.txt.

Both packages relaunched on fresh sessions, each starting from that error list: residue removal owns src/ and scripts/; the test inventory owns tests-v3. The next meaningful CI signal comes when both report and the typecheck is clean.

Observation for scheduling: long-running resumed sessions on Strata tend to time out after about three hours without delivering a final report. Give sessions smaller packages with instructions to write their audit file continuously, and check edit times before assuming liveness.

### 2026-12-16 02:50 production tree typechecks; CI run 49758657081

The residue session timed out again at about 01:28 after fixing every production-side type error (the mirror temporary file, the dead references in entrypoints, action, summary and the engine). A ten-second local typecheck now shows zero errors under src/ and scripts/ and nine in one test file, tests-v3/review-bundle.test.ts. That state is committed and pushed as 3bd6690d; CI run 49758657081 on it is the first run of the whole suite on a tree whose production code compiles, with the per-test timeout and force-exit in place. A background watch reports its end.

Strata was contended at the check (three running, one waiting), with lingering requests from timed-out sessions, so the test package was not relaunched into that queue. It resumes with the CI inventory as its input once a slot is free: the nine errors in review-bundle.test.ts come first.
