# v4 residue removal — progress log

Implementation session taking over the package defined in `docs/audits/v4-residues.md`
(§0 table). Branch `v4/runtime`, working tree at `5d02bca6` plus the previous session's
uncommitted edits. Constraints honored: no commits, no network, no typecheck/npm/broad
test runs (CI validates); single-file probes only; Python files out of scope.

## 0. Assessment of the previous session's uncommitted edits

Its diff touched 23 files: deleted 13 prompt fragments + `src/prompt/user-message.ts`,
edited the prompt layer, and removed the confidence/escalation/legacy-readback plumbing.
Decision per edit:

| Edit | Verdict | Why |
|---|---|---|
| Delete `src/prompt/user-message.ts` + barrel exports | **keep** | Item 15: the v4 loop builds its first user message in `engine/review.ts`; nothing imports the old builder left in `src/`. |
| Delete `scripts/prompt_fragments/specialist_{leads,correctness,correctness_adversarial,security,tests}.txt`, `requirement_trace.txt`, `review_triage.txt` | **keep** | Item 15's dead-fragment set; their `apply*` consumers are gone with the same edit. |
| `system-prompt.ts`: remove `applySpecialistLeadsFragment`, `applyRequirementTraceFragment`, `applyReviewTriageFragment`, `renderReviewTriageRoutingFragment`, `applySupersededDiscussionFragment`, the `SPECIALIST_LEADS`/`REQUIREMENT_LEDGER`/`RELATED_CODE` dials+subs, the `requirementLedger`/`specialistLeads` presence keys | **keep** | Item 15 + §4 remove-candidate stages; the engine already calls only `resolveSystemPrompt` + `applySystemPromptFragments`. |
| `system-prompt.ts`: remove `reviewThreads`/`humanReviews` presence keys + their two `sub()` gates | **REVERTED** | Overreach: §4 marks the review-threads and human-reviews stages KEEP (presence files are written live by `run/stages.ts:197-267`, the fragments gate live guidance, and the terminal contract consumes `thread_dispositions`/`human_review_dispositions`). Deleting them changes live prompt behavior. Files, keys, gates, and placeholders restored. |
| Delete `coverage_accounting.txt` + its `COVERAGE_ACCOUNTING_GUIDANCE` sub + placeholder | **keep** | Evidence stronger than the audit: NO writer of `dependency-coverage.md` exists anywhere (src/, scripts/, pr_reviewer/, tests-v3/, evals/ — grep empty), so the gate never fired; the fragment was already dead. §7's premise ("presence file still gates it") is stale. |
| Delete `related_code.txt` / `requirement_ledger.txt` + subs + placeholders | **keep** | §4 remove-candidate stages; the engine no longer has those stages at all (see §1 below). |
| `prompt/index.ts`, `prompt/fixture.ts` edits | **keep** (comments fixed) | Consistent with the deletions; stale header mentions of `specialist_leads_calls` / phase-3 leads reworded. |
| `scripts/default_system_prompt.txt`: drop `{{RELATED_CODE_GUIDANCE}}`, `{{REVIEW_THREADS_GUIDANCE}}`, `{{HUMAN_REVIEWS_GUIDANCE}}`, `{{REQUIREMENT_LEDGER_GUIDANCE}}`, `{{SPECIALIST_LEADS_GUIDANCE}}`, `{{COVERAGE_ACCOUNTING_GUIDANCE}}` | **keep, minus the two restored** | Placeholders must match the live `sub()` calls exactly (a leftover placeholder would publish as literal `{{…}}`). `{{REVIEW_THREADS_GUIDANCE}}` + `{{HUMAN_REVIEWS_GUIDANCE}}` restored with their gates. |
| `publish/publish.ts`, `publish/outputs.ts`, `metadata/markers.ts`, `controller/publication-envelope.ts`, `run/entrypoints.ts`: remove `escalationReason`/`ESCALATION_REASON`/`escalation-reason` end to end; remove the `CONFIDENCE_*` env block + `confidenceConcernsFromEnv`; remove `publishedConfidenceReason` | **keep, completed** | §2: no `CONFIDENCE_*` writer exists, no consumer reads `escalation-reason` (workflows included); engine value was always `""`. Completion = contract entry removal + action.yml regeneration + test-trim (below). |
| `run/entrypoints.ts`: remove `ENFORCEMENT_HARNESS_NAMES` + harness read-back in `partialCoverageFromRunDir`, `unresolvedTraceRequirementIds` trace read-back, `partialCoverageOf` import | **keep, completed** | §1.4 legacy run-dir readers: v4 writes no `tool-harness*.json` and no `requirement-trace.json`; with the readers gone, `enforcement/requirement-trace.ts` has zero `src/` importers. Fail-closed UNKNOWN behavior preserved. |
| `src/index.ts`: remove `syntaxProviderWorker` export + `strip-source-text-fixture` command | **keep** | Item 3 wiring (syntax provider already deleted) + item 5 (linked-sources fixture stage already deleted). |

## 1. Audit staleness found during assessment

The audit snapshot (`4cba8566`) predates several commits on this branch; these §0 items
are **already done** and were re-verified as such before being skipped:

- Item 3 (context chain): `context/change-anchors.ts`, `related-context.ts`,
  `equivalent-paths.ts`, `repo-map.ts`, `author-intent.ts`, `syntax/*` — all absent from
  `src/context/`; the engine has no repo-map/related-code/syntax/equivalent-paths stages.
- Item 4 (corpus assembly chain): `src/corpus/` contains only `budgets.ts`,
  `diff-priority.ts`, `truncate.ts` (the audit's keep set). `assemble.ts`,
  `projections.ts`, `harness-section.ts`, `index.ts` absent; `run/stages.ts` has no
  `assembleCorpus`.
- Item 5 (linked-sources): `context/linked-sources.ts`, `linked-sources-fixture.ts`
  absent; engine has no enrichment stage. Only the `strip-source-text.ts` module remains
  (imported by the `context/index.ts` barrel — checked before any deletion).
- Item 8 (partially): harness/trace read-back removed by the previous session (above).
- §1.3 engine helpers: `persistedLoopSettlements`, `tracePrIssueRefs`,
  `computeDeterministicBlock`, `resolveDegradedGateBypass`, `resolvePartialCoverage`,
  `partialCoverageOf`, `toolBudgetTelemetryOf`, `traceChangedText`, `traceChangedFilePaths`
  are already gone from `engine/review.ts`. **But** the `run/review.ts:13` re-export shim
  still re-exports them → the branch cannot compile as-is. Fixing the shim is in scope.
- §1.2 settlement import: `engine/review.ts` no longer imports `reconcileSettlements`.
- §2.1 (action.yml stale inputs): fixed by commit `5d02bca6` (regenerated; no retired
  input families remain — verified by grep).
- §2 dead budget-env writes (`MAX_CORPUS` etc.) and the `SUBSTANTIAL_CODE_CHANGE` write:
  already gone from the engine; only the stale `classify.ts:2538` comment remains.

## 2. Work plan (remaining)

Order is dependency-driven; each item gets checked off below as it lands. Status
as of the session-3 resume (§4):

- [x] A. Finish item 15: restore review-threads/human-reviews fragments+gates+placeholders;
      fix stale prompt-layer comments. (Reverts recorded above.)
- [x] B. Fix the broken `run/review.ts` shim; un-export engine helpers with only
      in-file callers; `classify.ts:2538` stale comment.
- [~] C. §2/§1.4: escalation-reason contract/output removal DONE (checkpoint
      `0f26229a`); `run/summary.ts` was trimmed but left a dangling
      `execution-counts` import (fixed in §4); entrypoints trust-list check — pending.
- [~] D. Unreachable/dead modules (items 1, 2, 7, 10, 11, 12, 13, 14): ALL deleted by
      checkpoint `0f26229a` (verified in §4); `VERDICT_USER_INSTRUCTION` retired (zero
      src references). Remaining in D — export-surface trims: `enforcement/verdict-policy.ts`
      dead half (item 6), `evidence-receipts.ts` receipt-builder half (item 9),
      `routing/tiers.ts`, `tools/loop-limits.ts`, `tools/dependency-evidence.ts`,
      `publish/outputs.ts`, `disposition/final.ts` un-exports, and the now
      barrel-orphaned `context/manifest-context.ts`.
- [ ] E. §3 allowlists: `gates/env.ts` specialist carrier lists (keep the CI security
      denylist), `gates/index.ts` re-exports, `gates/gates.ts` concurrent-gate dead code
      (item 16), `run/env.ts` `DEEP_REVIEW_EXECUTION` + doc comment.
- [ ] F. `tools/budget.ts` smart/escalated arm (§2 `TOOL_ESCALATION`),
      `transport/terminal.ts` lane-latch (item 17) — verify still present first.
- [ ] G. §6 stale comments sweep (`publish/publish.ts:126`, `run/summary.ts:26-32`,
      settlement narrative, conversation "collapsed verdict"); `Signoff` names are
      path-only per §6 — no code identifier carries it, verified.
- [ ] H. `src/acquisition/mirror.ts:70` `js/insecure-temporary-file` fix (explicit
      restrictive mode on the read-only open, matching the repo's established resolution
      in `src/queue/store.ts` / `src/followup/durable-rate-limit.ts` — the CWE-377 rule
      flags any `fs.open` on a temp-tainted path without a mode).
- [ ] I. Unused-import sweep under `src/`, file by file (read-only probe script).

### Deviations from the audit (recorded, with evidence)

1. **`review-route` output + `EngineRouting` kept** (§2 says remove).
   `.github/workflows/ai-pr-review.yaml:333` consumes `steps.review.outputs.review-route`
   (diagnostics), and the engine emits a live value (`"primary"`/`"legacy"`), not a
   constant tombstone. Removing it would be a behavior change with a live consumer.
2. **`REVIEW_TRIAGE_*` plumbing kept** (§2 offers "remove block + outputs + inputs, OR
   wire a producer" — an unresolved product fork). §7 of the audit keeps
   `routing/human-review-routing.ts` as live publication code, and the contract declares
   the triage outputs. The engine writes `""` today; removing the contract outputs would
   contradict §7. Not this package's call.
3. **`coverage_accounting.txt` deletion kept** though §7 expected the presence file to be
   live: no writer exists (evidence above), so the gate was already dead.
4. **`tools/coverage.ts` kept**: §1.4 assumed it leaves with the legacy decision, but
   `publish/publish.ts` still imports `PartialCoverage`/`renderCoverageGapLines` for the
   v4-written `review-coverage.json` recorded gap. (Superseded: checkpoint `0f26229a`
   removed the `STOP_HARNESS_UNREADABLE` export the diagnostics script imported; the
   script now inlines the `"harness-unreadable"` literal, consistent with its own
   "classify without importing retired modules" header.)

## 3. Progress log

### A. Item 15 (prompt layer) — COMPLETE

- Restored `scripts/prompt_fragments/review_threads.txt` + `human_reviews.txt` (live
  fragments: their presence files are written by `run/stages.ts` stages that §4 marks KEEP,
  and the fragments gate the `thread_dispositions` / `human_review_dispositions` guidance
  the terminal contract consumes).
- `src/prompt/system-prompt.ts`: restored `PROMPT_PRESENCE_FILES.reviewThreads/humanReviews`
  and the `REVIEW_THREADS_GUIDANCE` / `HUMAN_REVIEWS_GUIDANCE` gates; reworded the stale
  three-phase header (specialist-leads phase removed).
- `scripts/default_system_prompt.txt`: restored `{{REVIEW_THREADS_GUIDANCE}}` +
  `{{HUMAN_REVIEWS_GUIDANCE}}` placeholders (in their original positions).
- `src/prompt/fixture.ts`: header reworded (dropped `RELATED_CODE_CONTEXT` /
  `specialist_leads_calls` mentions).
- Kept the previous session's deletions of `user-message.ts`, the five `specialist_*.txt`,
  `requirement_trace.txt`, `review_triage.txt`, `related_code.txt`, `requirement_ledger.txt`,
  `coverage_accounting.txt` and their `apply*` functions / dials / presence keys.
- Verified: no `src/` or `scripts/` reference remains to any deleted fragment name; the
  remaining `requirement_trace` hits are the live `IncompleteReason` publish vocabulary;
  `.v3-generated/` is not committed (fragments auto-embed by directory scan at build).

### B. Broken shim + engine dead code — COMPLETE

- `src/run/review.ts:13`: the re-export shim named seven engine helpers that no longer
  exist (`computeDeterministicBlock`, `resolveDegradedGateBypass`, `resolvePartialCoverage`,
  `partialCoverageOf`, `traceChangedText`, `traceChangedFilePaths`, `toolBudgetTelemetryOf`)
  — the branch could not compile. Shim now re-exports only the four existing symbols
  (`RunReviewError`, `GATE_CHILD_ENV`, `ciGateOutputs`, `configuredKnownSecrets` — the
  last consumed by `tests-v3/extra-headers.test.ts`).
- Engine verified clean of the settlement chain (`persistedLoopSettlements`,
  `reconcileSettlements`, `LoopEvidenceSettlement`, `traceChanged*` — zero references);
  `createRunCancellation` / `tierProfileFrom` / `logInferenceGovernorTelemetry` are already
  un-exported.
- `src/classification/classify.ts`: reworded the stale `substantialCodeChange` comment
  (retired specialists gate / `SUBSTANTIAL_CODE_CHANGE` env narrative removed). The env
  writes themselves were already gone from the engine.
- Test trims for the dead shim symbols: `tests-v3/fail-gate.test.ts` (cut the
  `resolveDegradedGateBypass` table test + import), `tests-v3/tool-budget-marker.test.ts`
  (cut 4 `toolBudgetTelemetryOf` tests + import), `tests-v3/run.test.ts` (cut the
  `resolvePartialCoverage` test + import). `tests-v3/strict-verdict.test.ts` still imports
  dead shim symbols AND `enforce.ts`/`verdict-policy` dead exports — deferred to Phase D
  where the module deletions force the full cut.

## 4. Session-3 resume (2026-12-16) — tree at `4ebb68f4`

Previous session timed out; its work is committed as `0f26229a` (97 files, −31,037 lines,
including the tests-v3 migration). Tree verified clean at resume. Everything below was
re-checked against the live tree by grep before being recorded.

### 4.1 What checkpoint `0f26229a` already completed (verified)

- **Item 1** `enforcement/requirement-trace.ts` (3,838 lines) deleted; zero src/scripts
  references remain. The live `IncompleteReason` publish vocabulary (`requirement_trace`)
  is untouched.
- **Item 2** blocker-verification set (`blocker-verification.ts`, `source-verifier.ts`,
  `pinned-action-source.ts`, `action-gates.ts`, `action-source.ts`) deleted together with
  their test files in the same commit, as the item's gate required.
- **Item 7** requirement layer deleted (`requirements/` now holds only `requirement-id.ts`;
  `trace-plan.ts`, `ledger.ts`, `presence.ts`, `obligations.ts`, `verdict-contract.ts`
  gone). Engine has no ledger/obligations stage.
- **Item 10** `config/instructions.ts`, `config/effective-config.ts`,
  `config/requirement-owners.ts` deleted; their tests deleted with them.
- **Item 11** `disposition/engine-evidence.ts` deleted.
- **Items 12/13** `enforcement/settlement.ts` and `enforcement/enforce.ts` deleted;
  `reconcileSettlements` / `applyAllEnforcement` have zero references.
- **Item 14** `enforcement/workflow-inputs.ts`, `outside-diff.ts`, `ci-evidence.ts`,
  `context/author-intent.ts` deleted; `context/linked-sources*.ts` gone too (item 5).
- **Items 3/4** context chain + corpus assembler confirmed absent (session-2 §1).
- **`VERDICT_USER_INSTRUCTION` retired**: zero src references (conversation.ts trimmed
  201 lines in the checkpoint).
- **Item 18** `run/stages.ts` dead functions gone: `assembleCorpus`,
  `extractEnrichmentArtifacts`, `renderLinkedSourcesPhase`, `buildPrThreadSection`,
  `normalizedToOpenAiChat` — zero references anywhere.
- **§2**: `CONFIDENCE_*` env block gone from entrypoints (the `cap-notes.ts`
  `CONFIDENCE_CAP_NOTE` hits are unrelated "deterministic cap" vocabulary);
  `escalation-reason` contract entry + `action.yml` + `docs/inputs.md` trimmed;
  `MAX_CORPUS`/`SUBSTANTIAL_CODE_CHANGE` writes gone.
- **Item 8** harness/trace read-backs gone (session 2); the run-dir readers stay —
  `review-coverage.json` is v4-written (`engine/review.ts:1865`) and
  `partialCoverageFromRunDir` reads it fail-closed.
- **Item 20** partial: `run/summary.ts` lost `smartHarness` and the legacy rows the
  checkpoint could cut, but kept the `primaryTools` row and its
  `harnessExecutionCounts` import — the import's module no longer exists (see §4.2).
- Tests: the same commit migrated/deleted the tests-v3 side (~30k lines).

### 4.2 Typecheck-error repairs (coordinator list `docs/audits/type-errors-wip.txt`)

All seven src/scripts errors fixed; each verified by grep (no leftover references
in `src/` or `scripts/`):

1. **`scripts/export-review-diagnostics.ts:23`** — `STOP_HARNESS_UNREADABLE` was
   removed from `tools/coverage.ts` by the checkpoint. The constant was the wire
   string `"harness-unreadable"` (retired tool-loop stop reason); the script's own
   header rule is "classify persisted artifacts instead of importing retired
   modules", so the literal is inlined into `STOP_REASONS` and the import dropped.
2. **`src/engine/review.ts:2099`** — `readStandardsFileAtRef` import died in
   `b1a42bd1` while its call site stayed. RESTORED (live caller:
   `promptFileWorkspace`, called at `engine/review.ts:747` — #904/#885 trusted-base
   read of `SYSTEM_PROMPT_FILE` so a PR cannot rewrite the prompt that reviews it;
   deleting the call would be a security regression). Only the used name restored;
   `StandardsFileRefError` has no engine reference.
3. **`src/run/action.ts:543-544`** — `RunReviewResult.partialCoverage` no longer
   exists (the engine's `resolvePartialCoverage`/`partialCoverageOf` helpers were
   branch-dead per audit §1.3 and deleted; v4 writes no tool-harness artifact).
   Dead references removed: the `executionUnusable` computation is gone,
   `reviewBundleState` lost its `hasPartialCoverage` parameter (its only live
   source was that computation; the doc comment no longer claims the #810
   notice feeds it), and the attestation call no longer passes
   `partialCoverage`. The `ReviewAttestationSignals.partialCoverage` FIELD and
   the `coverage_incomplete` branch in `publish/attestation.ts` are KEPT: the
   signal table is a caller-supplied library input pinned directly by
   `tests-v3/review-attestation.test.ts`, and `coverage_incomplete` is reachable
   via the verdict/incompleteReason legs regardless. The run-dir coverage path
   (`partialCoverageFromRunDir` → `PublishInput.partialCoverage`) is untouched —
   `review-coverage.json` is v4-written (`engine/review.ts:1865`).
4. **`src/run/entrypoints.ts:1225`** — same dead field: the
   `reviewDerivedPublishFields` spread of `review.partialCoverage` removed;
   doc comments updated (#810 notice no longer rides the marker via this
   function). The standalone-publish run-dir reader (`:720`, `:738`) is live and
   stays.
5. **`src/run/summary.ts:4`** — `tools/execution-counts.ts` was deleted before the
   checkpoint, leaving the import dangling. The module's only remaining consumer
   is the summary's primary-tools row (named as the live caller), so the #1606
   counter rule (settled counters → per-call trace fallback → unknown stays
   unknown) is inlined into `summary.ts` as a local helper; behavior pinned by
   `tests-v3/run-summary.test.ts:124-193` is preserved exactly. Stale comments
   naming the deleted module / enforcement overlay reworded.

**Test-side fallout from these fixes** (for the tests session — not edited here):

- `tests-v3/review-bundle.test.ts:847-858` — `reviewBundleState` now takes three
  arguments; drop the 4th from all eight assertions. The two cases that passed
  `true` for the coverage leg (`:848` superseded-first case, `:854`
  `hasPartialCoverage → partial`) lose their meaning and should be cut or
  re-expressed.

Remaining test-side errors from the coordinator list (pre-existing, tests session
owns them): `engine.test.ts` / `outcomes` / `publish-body-bound` / `publish` /
`review-handoff` / `review-triage-routing` / `review-triage` / `run.test.ts` /
`tangled-publish` `escalationReason` pins; `final-disposition.test.ts` missing
modules + `productionReview`/`dispositionInput` names; `run.test.ts:724`
`review.partialCoverage`; the `syntax-provider-*` fixture imports (the tests
session's live diff already deletes those fixtures).