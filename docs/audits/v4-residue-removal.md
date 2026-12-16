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

Order is dependency-driven; each item gets checked off below as it lands.

- [ ] A. Finish item 15: restore review-threads/human-reviews fragments+gates+placeholders;
      fix stale prompt-layer comments. (Reverts recorded above.)
- [ ] B. Fix the broken `run/review.ts` shim; un-export engine helpers with only
      in-file callers; `classify.ts:2538` stale comment.
- [ ] C. Finish §2/§1.4: `run/summary.ts` legacy rows + vestigial params; entrypoints
      trust-list check; contract `escalation-reason` output removal + action.yml regen;
      trim every test referencing the removed fields.
- [ ] D. Delete unreachable/dead modules (items 1, 2, 7, 10, 11, 12, 13, 14) + the
      `VERDICT_USER_INSTRUCTION` retirement in `model/conversation.ts` that frees
      `requirements/verdict-contract.ts`; cut importing test cases (listed at the end).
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
   v4-written `review-coverage.json` recorded gap, and `scripts/export-review-diagnostics.ts`
   imports `STOP_HARNESS_UNREADABLE` from it. Not dead.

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