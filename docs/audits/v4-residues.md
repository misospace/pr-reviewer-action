# v4 residue inventory

Dated snapshot of what the retired architecture still leaves in production code and
tooling, so one implementation session can delete it without re-investigating.
Read-only audit: no compile, typecheck, test run, build, network, or source edit was
performed. Working tree at `4cba8566` on `v4/runtime`; the two concurrent workers'
diffs (`tests-v3/gitea-fork-trust.test.ts`, Python eval scripts) were ignored as
instructed. This file is the only write.

Live v4 path for reference: one reviewer (`src/tools/review-loop.ts`) over a verified
snapshot (`src/acquisition/review-snapshot.ts`), one deterministic boundary
(`src/disposition/review-boundary.ts` + `review-evidence.ts`), CI observation
(`src/gates/ci-observation.ts`), head-bound publication. Everything else that names a
retired stage is a candidate here.

Legend — **[V]**: verified by grep or by the import-reachability graph.
**[I]**: inferred, needs one look at removal time. Prior lanes' inventories:
`signoff-legacy-deletion.md`, `signoff-inert-removal.md`. This list does not repeat
their already-deleted items; where it overlaps it adds current line evidence.

Two grades appear below and they are not the same job. **Unreferenced** means the symbol has
no call site anywhere outside its own definition. **Chain/branch-dead** means a call site
exists but sits inside a function that no live path reaches, or inside a conditional v4 can
never select; those need the enclosing branch cut, not just the symbol. Every §1.2 entry
states which one it is, because the grep that finds "no external caller" cannot tell the two
apart on its own.

## 0. Ranked by removable size

| # | Removable set | ~lines | Evidence | Gate / caveat |
|---|---|---|---|---|
| 1 | `enforcement/requirement-trace.ts` | 3838 | [V] live surface is 3 prompt constants + `changedSubjectText` (reached only through the test-only `traceChangedText`) + `unresolvedTraceRequirementIds` (legacy run-dir read-back, `run/entrypoints.ts:41,605`) | Needs the decision to stop reading pre-v4 run dirs; keep the 3 constants or inline them |
| 2 | `enforcement/blocker-verification.ts` + `source-verifier.ts` + `pinned-action-source.ts` + `action-gates.ts` + `action-source.ts` | 2719 | [V] unreachable from `src/index.ts`; only importer of the head is the dead set itself; kept referenced by `tests-v3/blocker-verification{,-integration}.test.ts` | Delete the two test files in the same change |
| 3 | Context chain feeding only unread artifacts: `context/change-anchors.ts` 2022, `context/related-context.ts` 1830, `context/syntax/*` 2673, `context/equivalent-paths.ts` 667, `context/repo-map.ts` 795 | 7987 | [V] every output (`related-code.md/json`, `change-anchors.json`, `syntax-context.md/json`, `equivalent-paths.md/json`, `repo-map.md/json`) has no reader outside the dead corpus assembler (`run/stages.ts:595-708`) | Biggest prize, needs prompt-fragment + input cleanup (§4); also kills the `syntax-context` worker entry (`src/index.ts` `syntaxProviderWorker`) |
| 4 | Corpus assembly chain: `corpus/assemble.ts` 735, `corpus/projections.ts` 190, `corpus/harness-section.ts` 36, `corpus/index.ts` 29, `run/stages.ts:595-707` (`assembleCorpus`) 113 | 1104 | [V] `assembleCorpus` has zero callers anywhere (src, tests, scripts); its three `corpus/assemble.ts` helpers are called only inside it; `corpus/index.ts` barrel has zero importers | Keep `corpus/budgets.ts`, `diff-priority.ts`, `truncate.ts` (engine-live) |
| 5 | Linked-sources + enrichment stage: `context/linked-sources.ts` 797, `context/linked-sources-fixture.ts`, its `src/index.ts` wiring, `run/stages.ts:332-377` | ~850 | [V] `extractEnrichmentArtifacts` / `renderLinkedSourcesPhase` / `EnrichmentExtraction` zero callers; `linked-sources.ts` imported only by its test | `context/enrichment.ts` keeps a live type import from `config/source-hosts.ts` — check before deleting |
| 6 | `enforcement/verdict-policy.ts` minus `strictReviewResult` | ~600 | [V] `applyVerdictPolicy`, `applyStrictVerdictPolicy`, `relax*`, `cap*`, `parseNonBlockingCategories`, `securityRiskFlagged`, `has*/isBlocking*` have no src caller; only `strictReviewResult` is imported (`publish/publish.ts:37`) | `isBlockingOpenFinding` etc. are used internally by `strictReviewResult`; un-export, do not delete blindly [I] |
| 7 | Requirement layer: `requirements/verdict-contract.ts` 415, `requirements/trace-plan.ts` 600, `requirements/ledger.ts` 967, `requirements/presence.ts` 75, `requirements/obligations.ts` 211 | 2268 | [V] `trace-plan.ts` has zero importers; 14 of 16 `verdict-contract` exports have zero src callers (module reachable only via `model/conversation.ts:422` `REQUIREMENT_DECISION_ROW_RULE`, itself inside the dead `VERDICT_USER_INSTRUCTION`); ledger/presence/obligations are live only to write artifacts nobody reads plus one presence-gated prompt fragment (§4) | The terminal contract (`review-loop.ts:107-120`) has no `requirement_coverage` field, so the guidance asks for output the parser discards [V]. Removing the ledger also removes the `harness-obligations` input |
| 8 | Legacy run-dir readers: `run/entrypoints.ts` harness/trace read-back, `run/summary.ts` harness rows, `engine/review.ts:2294-2420`, `tools/coverage.ts` 187, `tools/execution-counts.ts` 127 | ~450 | [V] detailed in §1.4 — every one of them reads an artifact v4 never writes | **Product decision first**: stops `publish`/step-summary from describing pre-v4 runs. Do not start here |
| 9 | `enforcement/evidence-receipts.ts` receipt builder half | ~400 | [V] `buildEvidenceLedger` (938-1056) has zero callers; `executedCallId` only feeds dead `settlement.ts`; `evidenceReceiptToArtifact`, `evidenceLedgerToArtifact`, `receiptVocabularyForTrace`, `MAX_*` receipt caps have no src caller | `evaluateRowEvidence`, `receiptRefusalReason`, `evidenceTagIndex/For`, `rowEvidenceState*`, and the `CheckEvidenceTag`/`RowEvidenceState`/`EvidenceLedger` types ARE live (legacy required-check readers, `run/entrypoints.ts`) |
| 10 | `config/instructions.ts` 147 + `config/effective-config.ts` 557 + `config/requirement-owners.ts` 319 | 1023 | [V] unreachable from `src/index.ts`; only importers are `tests-v3/instructions.test.ts`, `tests-v3/requirement-trace.test.ts` | `effective-config` is documented (#727) — confirm the operator-config lane really dropped it before deleting docs claims [I] |
| 11 | `disposition/engine-evidence.ts` | 535 | [V] unreachable from the bundle entry; prior lane kept it for a 482-line test fixture | Delete with that fixture |
| 12 | `enforcement/settlement.ts` (loop-evidence settlements) | 416 | [V] only entry point was `persistedLoopSettlements` (dead); `reconcileSettlements` survives as an unused import at `engine/review.ts:141` | — |
| 13 | `enforcement/enforce.ts` + `engine/review.ts:2259-2286` | ~530 | [V] `applyAllEnforcement` appears only in a comment of the dead `outside-diff.ts`; `failClosedEnforcementFired` is called only by `computeDeterministicBlock`, which no src code calls | Verdict authority now belongs to the boundary; publish-side fail-closed is separate (`publish/publish.ts:348,2123`) |
| 14 | `enforcement/workflow-inputs.ts` 325, `enforcement/outside-diff.ts` 84, `enforcement/ci-evidence.ts` 61, `context/author-intent.ts` 201 | 671 | [V] zero importers | — |
| 15 | Prompt-layer dead fragments + old user message: `prompt/user-message.ts` 245, `prompt/system-prompt.ts:191-206` (`applySpecialistLeadsFragment`), `:208-272` (`applyRequirementTraceFragment`), `:273-310` (`applyReviewTriageFragment`), `:312-320` (`renderReviewTriageRoutingFragment`), `:345-361` (`applySupersededDiscussionFragment`), fragments `scripts/prompt_fragments/specialist_*.txt` (5), `requirement_trace.txt`, `review_triage.txt`, plus the `{{SPECIALIST_LEADS_GUIDANCE}}` placeholder in `scripts/default_system_prompt.txt` | ~900 | [V] each is reached only from `prompt/index.ts` (barrel) and `prompt/fixture.ts` / tests; engine calls only `resolveSystemPrompt` + `applySystemPromptFragments` (`engine/review.ts:1204`) | Touch `prompt/fixture.ts` (`specialist_leads_calls`) and the `prompt-assembly-fixture` command in `src/index.ts`; fragments are auto-embedded by directory scan (`scripts/generate-v3-contract.mjs:29-38`) so deleting the files is sufficient [V] |
| 16 | `gates/`: `runConcurrentGates` (`gates/gates.ts:166-262`), `launchWorkload`, `SPECIALIST_GATE_ENV_KEYS` + `SPECIALIST_GATE_FORBIDDEN_KEYS` (`gates/env.ts:94-148,162-165`) and their `gates/index.ts:4-5` re-exports | ~180 | [V] zero production callers (`forkGate`/`join` and `ciGateBranch` stay live) | `tests-v3/gates.test.ts:148-161` pins the specialist lists; cut those assertions too |
| 17 | `transport/terminal.ts` lane-latch API | ~60 | [V] `sharedTerminalLaneLatch`, `resetSharedTerminalLaneLatch`, `TerminalLaneLatch`, `MAX_SCAN_BYTES`, `TerminalProviderReason` have no src caller; `classifyTerminalProviderFailure` is live | Consistent with `signoff-legacy-deletion.md` ("dead API, reported") |
| 18 | `run/stages.ts` dead functions: `assembleCorpus` 595-707, `extractEnrichmentArtifacts` 332-351, `renderLinkedSourcesPhase` 355-377, `buildPrThreadSection` 551-564, `normalizedToOpenAiChat` 724-752 | ~250 | [V] zero callers anywhere | `buildPrThreadSection`'s module `context/pr-thread.ts` stays live for `followup/*` and `metadata/markers.ts` |
| 19 | `engine/review.ts` dead helpers (see §1.3) | ~120 | [V] | — |
| 20 | Step-summary legacy rows: `run/summary.ts:49,63-70,96-130` + vestigial `smartHarness` param | ~90 | [V] engine calls `writeStepSummary` with `primaryHarness: null, smartHarness: null, coverage: null` (`engine/review.ts:2077-2090`) | `harnessExecutionCounts` and `tools/execution-counts.ts` exist only for legacy artifacts |

## 1. Dead functions in `src/` with no caller outside tests

### 1.1 Whole modules unreachable from the bundle entry [V]

Method: Python walk of `src/**.ts` resolving every relative `…​.js` import, then
reachability from `src/index.ts` (the single bundle entry, which wires `main`,
`engineMain`, `workerMain`, `controllerMain`, `publishMain`, `actionMain`,
`platformActionMain`). Result: 334 reached, 17 unreached.

| File | Lines | Referenced by |
|---|---|---|
| `enforcement/blocker-verification.ts` | 2041 | `enforcement/source-verifier.ts` (itself unreached), `tests-v3/blocker-verification.test.ts`, `tests-v3/blocker-verification-integration.test.ts` |
| `enforcement/pinned-action-source.ts` | 247 | tests only |
| `enforcement/source-verifier.ts` | 176 | `blocker-verification.ts` |
| `enforcement/action-source.ts` / `action-gates.ts` | 178 / 77 | the two dead files above |
| `enforcement/workflow-inputs.ts` | 325 | NONE |
| `enforcement/outside-diff.ts` | 84 | NONE |
| `enforcement/ci-evidence.ts` | 61 | NONE |
| `requirements/trace-plan.ts` | 600 | NONE |
| `config/requirement-owners.ts` | 319 | `tests-v3/requirement-trace.test.ts` |
| `config/instructions.ts` | 147 | `tests-v3/instructions.test.ts` |
| `config/effective-config.ts` | 557 | `config/instructions.ts`, that test |
| `disposition/engine-evidence.ts` | 535 | a test fixture corpus |
| `context/author-intent.ts` | 201 | NONE |
| `platform/tangled-diff.ts` + `tangled-patch.ts` + `tangled-blob.ts` | 1338 | tests only — **not residue**, see §7 |

### 1.2 Dead exports inside live modules [V] (grep `-w`, own file excluded; "tests" = test files referencing it)

- `src/corpus/assemble.ts`: `buildReviewCorpus`, `gateFeatureForForks`,
  `prepareStandardsContext`, `buildBoundedRepoMap`, `prepareToolHarness` — callers exist
  only inside `run/stages.ts:595-708` (`assembleCorpus`, itself caller-less), plus
  `CORPUS_DIFF_SECTION_*_ARTIFACT` constants reached only from there.
- `src/corpus/harness-section.ts`: `replaceHarnessFindingsSection` — barrel + test only.
- `src/corpus/projections.ts`: `classificationLine`, `prMetadataLine`, `ProjectionError` —
  used only by the dead assembler.
- `src/engine/review.ts`: §1.3.
- `src/run/stages.ts`: row 18 of the §0 table lists the caller-less functions with exact line
  ranges; plus `PrBodyRevision` (type, test-only).
- `src/requirements/obligations.ts`: `BuildObligationsInput` is only the parameter type of
  `buildHarnessObligations` (`:72`), so it is an un-export candidate, not a deletion.
  `buildHarnessObligations` itself has one caller (`engine/review.ts:1081`) whose output goes
  only into the requirement ledger, so it leaves with item 7.
- `src/requirements/verdict-contract.ts`: 14 of 16 exports dead (`buildVerdictContract`,
  `validateVerdictRequirementContract`, `parseVerdictContractArtifact`,
  `renderVerdictContractArtifact`, `renderVerdictContractCorrectionMessage`,
  `describeVerdictContractDiagnostics`, `renderRequiredRequirementDecisionsBlock`,
  `REQUIREMENT_DECISION_STATUSES`, `VERDICT_CONTRACT_ARTIFACT{,_VERSION}`,
  `MAX_CONTRACT_*`, and the four types). The other two names,
  `buildRunVerdictOutputFormat` / `buildRunVerdictSchema`, are **not defined here** — `:415`
  re-exports them from `model/request.js`, where the live request builder defines them; delete
  the re-export line, not the request-builder functions. `REQUIREMENT_DECISION_ROW_RULE` (64)
  is the one export still imported (`model/conversation.ts:49,422` and `prompt/user-message.ts:38`),
  and `conversation.ts` splices it into `VERDICT_USER_INSTRUCTION`, which the
  `src/model/conversation.ts` bullet below shows is branch-dead — so inlining that one sentence into nothing (deleting it) retires the module.
- `src/routing/tiers.ts`: **unreferenced**: `effectiveWireEffort` (220),
  `effectiveWireResponseFormat` (278), `anthropicEffortInactiveWarning` (235), and
  `anthropicJsonObjectsPromptOnlyWarning` (309) together with the one function that calls
  `anthropicStructuredOutputInactiveWarning` — cut that pair as a unit. **Un-export only, do
  not delete**: `tierResponseFormat`, `normalizeReasoningEffort`, `reasoningEffortWarning`,
  `laneAnthropicEffortSupported`, `anthropicEffortSupportInput`,
  `anthropicStructuredOutputSupportInput`, `laneAnthropicStructuredOutputSupported` — each is
  called from inside live `resolveTierProfiles` (`:435-458`); the earlier "no external caller"
  grep cannot see that. Separately, `ReviewRoute` still admits `"smart"` and
  `resolveReviewRoute` is barrel-only (the prior lane's "E lane" note).
- `src/enforcement/settlement.ts`: unreferenced — `parseFinalSettlements`,
  `parseLoopSettlements`, `FinalSettlementRow`, `FinalSettlementArtifactRow`,
  `LoopEvidenceSettlementArtifactRow`, `Settlement*` types. Chain-dead (in-file callers that
  are themselves dead): `settlementsToArtifact` (called at `:213`) and
  `foldOwnershipForDependencyQuestions` (called at `:291`, inside `reconcileSettlements`).
  Only `LoopEvidenceSettlement` is imported elsewhere, and only by `engine/review.ts:517`.
- `src/enforcement/enforce.ts`: unreferenced — `toolCapabilityFailure`, `EnforcementOutcome`,
  `ToolHarnessArtifact`, `EvidenceProviderArtifact`, and `applyAllEnforcement` (its only
  mention outside the file is a comment in the dead `outside-diff.ts`). Chain-dead behind
  `applyAllEnforcement` (`:343-390`): `applyEvidenceBlockerEnforcement` (whose
  `evidence-blocker-enforcement` input is already off the contract),
  `applyToolHarnessFailureEnforcement`, `applyToolMinSuccessfulEnforcement`,
  `toolMinSuccessfulFloorUnmet`, `forceRequestChanges`, `normalizeEnforcedReviewMarkdown`,
  and `reconcileEnforcedReviewMarkdown` (a comment reference at `:341`).
- `src/enforcement/verdict-policy.ts`: unreferenced — `applyVerdictPolicy`,
  `applyStrictVerdictPolicy`, `relaxCiOnlyVerdict`, `relaxUnverifiedBlockerVerdict`,
  `relaxVerificationOnlyVerdict`, `capNonBlockingFindings`, `capCiOnlyFindings`,
  `parseNonBlockingCategories`, `securityRiskFlagged`, `hasBlockingOpenFinding`,
  `isUnattestedBlockingFinding`, `ALWAYS_NON_BLOCKING_CATEGORIES`, `SECURITY_RISK_FLAGS`,
  `NON_BLOCKING_ELIGIBLE`, `StrictVerdictOutcome`, `VerdictPolicyResult`. (Several of these
  have a second in-file occurrence, and in every case that occurrence is prose at
  `:16,145,318,547`, not a call — worth one glance, because `grep -c` alone would read as an
  internal use.) Live: `strictReviewResult` (imported at `publish/publish.ts:37`) plus whatever
  it calls internally — `isBlockingOpenFinding`, `isBlockingSeverity`,
  `isAlwaysNonBlockingCategory`, `underminedBlockingFindingIndexes`,
  `hasUnunderminedBlockingFinding` are export-surface to trim, not to delete [I].
- `src/tools/budget.ts`: `TOOL_BUDGET_FILES_PER_REQUEST`, `TOOL_BUDGET_LINES_PER_REQUEST`,
  `ToolBudgetSizeInput` have zero references anywhere. `toolBudgetRoute` (114-126),
  `sizeScaledToolBudget` (73), `TOOL_REQUEST_TIER_DEFAULTS`, `TOOL_REQUEST_HARD_MAX` are
  **reachable but branch-dead**: `resolveToolMaxRequests` calls them (`:141,151`), yet the
  engine only ever passes `tier = "primary"`/`"fallback"` and never a `size` argument
  (`engine/review.ts:1666`), so the `tier === "smart"` arm (the last `TOOL_ESCALATION` read,
  `:122`), the `"escalated"` route, `ToolBudgetTier`, and the whole size-scaled branch are
  unreachable in v4. Collapse `ToolBudgetTier` to the primary route rather than deleting the
  functions.
- `src/tools/coverage.ts`: `CoverageLeadRef`, `COVERAGE_NOTICE_MAX_ITEMS` have no consumer
  outside the file (confirm no in-file use before deleting [I]). The module itself exists for
  harness-artifact coverage that v4 never writes: engine passes `coverage: null` and
  `primaryHarness: null` to the summary (`engine/review.ts:2082-2084`), so it leaves with the
  §1.4 legacy-run-dir decision.
- `src/tools/execution-counts.ts`: `harnessGatheredNoEvidence` (79) is unreferenced.
  `isToolLoopDeadlineError` (97) is used only by `harnessFailuresAllDeadlineClamps` (`:124`),
  whose sole consumer is the dead `enforce.ts:163`, so the deadline trio
  (`isToolLoopDeadlineError`, `TOOL_LOOP_DEADLINE_ERROR`,
  `TOOL_LOOP_EXPLORATION_DEADLINE_ERROR`) is chain-dead. `harnessExecutionCounts` itself IS
  live (`run/summary.ts:52`), so keep the module and its `HarnessExecutionCounts` type.
- `src/tools/dependency-evidence.ts`: `isDependencyEvidenceChannelCall` is unreferenced.
  `DEPENDENCY_EVIDENCE_OBLIGATIONS` and `DEPENDENCY_EVIDENCE_TOOLS` have in-file references —
  treat as un-export candidates and check the referencing helper is actually reached before
  deleting it too [I].
- `src/tools/loop-limits.ts`: `declaredWindowTokens`, `LoopContextLimits`, `LoopContextError`,
  `LOOP_TOOL_SCHEMA_TOKENS`, `LOOP_CONVERSATION_WATERMARK_FRACTION` — internal use remains
  (`loop-limits.ts:86,118-138`), so these are **un-export** candidates, not deletions. [V]
- `src/model/conversation.ts`: `VERDICT_USER_INSTRUCTION` (419-427, the old closing-verdict
  prompt that still instructs `derived-<n>` / `risk-<n>` obligation rows and
  `required_check_dispositions`), `TOOL_SCHEMAS` (67), `WEB_SEARCH_SCHEMA` (378),
  `APPROX_BYTES_PER_TOKEN` (411) have no external consumer. Three of them do have
  **in-file references**, so read this as chain/branch-dead, not unreferenced:
  `VERDICT_USER_INSTRUCTION` is used only by the `options.verdictTurn &&
  !keepFullHistoryOnVerdict` arms of the private payload builders (`:1169,1253`), and no
  caller in `src/` ever sets `verdictTurn` — `toRequestPayload` defaults it to `false`
  (`:1105`) and the only `verdictTurn` mentions elsewhere are `review-loop.ts:321,697`, an
  unrelated numeric telemetry field. The whole verdict-collapse arm (`verdictTranscriptNote`
  `:1040`, `keepFullHistoryOnVerdict`) is therefore inert in v4 too. The
  `verdictRequirementIds` structured-output plumbing hanging off the same arm
  (`model/request.ts:222-268,428,461`, `model/call.ts:158,308`) is inert: `grep -rn
  verdictRequirementIds src/` returns hits only inside `src/model/`, so nothing populates the
  field [V]. `TOOL_SCHEMAS` feeds the builder's default list (`:710`), which v4
  overrides — the engine advertises built-in tools "by omission" (`engine/review.ts:1508-1511`).
  `APPROX_BYTES_PER_TOKEN` is used by the conversation's own byte estimate (`:857`), which the
  loop only consults through `maxContextTokens`; un-export rather than delete [I].
  Live surface of the module is `Conversation`, `TOOL_RESULT_MAX_BYTES`, `ToolSchema`
  (`review-loop.ts:33`).
- `src/publish/outputs.ts`: `buildCacheHitRatioOutput`, `buildToolCallsOutput`,
  `FINDINGS_SUMMARY_MAX_MESSAGE_CHARS`, `FINDINGS_SUMMARY_MAX_SEVERITY_CHARS`.
  Consistent with the engine's constant `cacheHitRatio: "-"` (`engine/review.ts:2068`).
- `src/publish/publish.ts`: `CONFIDENCE_STATUS_LABELS` (912-914) and
  `renderIndependentConfidenceBlock` (927-~985) plus `PublishInput.confidence`
  (208-215) / `confidenceBlock` (702-704, 743-744) — unreachable because no producer sets
  `CONFIDENCE_*` (§2). Prior lane labelled this "D lane".
- `src/disposition/final.ts`: **nothing to delete.** The deadscan hits here are export
  visibility only: `boundDispositionSubject` is called at `:344` from `dispositionEvidence`
  (live — `engine/review.ts:124` imports it), and `ADVISORY_DISPOSITION_CODES` /
  `MATERIAL_DISPOSITION_CODES` are both consulted at `:663` inside the live parse path.
  `DispositionEvidenceCode` likewise types the live `dispositionEvidence` signature (`:338`).
  So drop `export` where nothing outside imports it (`boundDispositionSubject`,
  `ADVISORY_DISPOSITION_CODES`, `DISPOSITION_SUBJECT_MAX_CHARS`, `AdvisoryDispositionCode`,
  `FinalDispositionKind`, `FinalDispositionReason`, `FinalDispositionNativeEvent`) and leave
  the logic alone. Note `MATERIAL_DISPOSITION_CODES` / `FINAL_DISPOSITION_REASONS` are read by
  scripts under `scripts/`, so keep those exported [V].
- `src/run/review.ts:13` — the re-export shim is what keeps seven engine helpers looking
  "used": `computeDeterministicBlock`, `resolveDegradedGateBypass`, `resolvePartialCoverage`,
  `toolBudgetTelemetryOf`, `traceChangedText`, `traceChangedFilePaths`, `configuredKnownSecrets`
  have no caller inside `engine/review.ts` (`grep -c -w` self-count is the definition only).
  `traceChangedFilePaths` has zero references outside that one re-export line, tests included.

### 1.3 `src/engine/review.ts` exports and the settlement chain [V]

Export visibility, not dead code, is the finding for most of this file's exports — the
in-file counts settle it:

- `createRunCancellation` (397) and `tierProfileFrom` (2505) are called in-file
  (`:532`, `:1674-1675`): drop `export`, keep the functions.
- `logInferenceGovernorTelemetry` (2184) is called in-file at `:2128`: drop `export`.
- `persistedLoopSettlements` (517-528) is **unreferenced**: the definition is its only
  occurrence in `src/`; one test calls it. It existed to read
  `tool_loop_telemetry.budget.required_evidence_settlements` out of `tool-harness.json`, and
  v4 writes no harness artifact at all.
- `tracePrIssueRefs` (2627) is unreferenced in `src/` (one test imports it directly).
- `computeDeterministicBlock` (2259-2272), `resolveDegradedGateBypass` (2279-2286),
  `resolvePartialCoverage` (2294-2302), `toolBudgetTelemetryOf` (2332), `traceChangedText`
  (2421): each appears exactly once in the file — its own definition — so no production path
  calls them; they survive only through the `run/review.ts:13` test shim (§1.2, last bullet).
  `partialCoverageOf` (2304) is different: it has real src callers in the legacy run-dir
  reader `run/entrypoints.ts:406`.
- `engine/review.ts:141` imports `reconcileSettlements` and never calls it (the only other
  occurrence is the doc comment at `:515`); no compile error because `tsconfig.json` sets no
  `noUnusedLocals`.
- Downstream of `persistedLoopSettlements` goes the whole settlement module (§1.2) and, with
  it, `executedCallId` in `evidence-receipts.ts`.

### 1.4 Legacy run-dir readers (delete only with an explicit compat decision) [V]

These are the last readers of artifacts v4 no longer writes. They are not dead code today
(`publish` and the step summary call them), so treat them as one package:

- `run/entrypoints.ts:337` `ENFORCEMENT_HARNESS_NAMES = {tool-harness.json,
  tool-harness.smart.json, tool-harness.fallback.json}`; `:406` `partialCoverageOf(harness)`;
  `:551-605` `requirement-trace.json` read-back via `unresolvedTraceRequirementIds`;
  `:1046-1049` run-dir trust list including `evidence-providers.md` (retired lane, no writer)
  and `tool-harness.{json,md}`.
- `run/summary.ts:49` `env.TOOL_MODE`, `:63` `native_loop_verdict_status`, `:69`
  `specialists.json`, `:118-130` `fallbackTools` row gated on `toolMode === "native_loop"`.
- `engine/review.ts:2294-2420` `resolvePartialCoverage`, `partialCoverageOf`,
  `toolBudgetTelemetryOf`.
- `tools/coverage.ts` (187) and `tools/execution-counts.ts` (127) exist to summarise harness
  artifacts: the engine hands the summary `primaryHarness: null, smartHarness: null,
  coverage: null` (`engine/review.ts:2082-2084`), so the only live call sites are the legacy
  rows above. They leave with this package, not before it.

## 2. Stale env reads and unpublished knobs

Method [V]: projected all 116 contract input ids (`contracts/action-v3.yml` inputs
section, lines 4-605) to their stage-env names with the exact rule in
`src/run/env.ts:44-57` (`id.toUpperCase().replaceAll("-","_")`), then diffed against every
`SCREAMING_SNAKE` name read in `src/` (196 names). Also grepped for writers of each suspect
(`env.X =`, object-literal `X:`).

| Env name | Read at | Producer in `src/` | Verdict |
|---|---|---|---|
| `TOOL_MODE` | `run/summary.ts:49`; `run/stages.ts:606` (inside dead `assembleCorpus`) | none | remove both readers (§1.4) |
| `TOOL_ESCALATION` | `tools/budget.ts:122`, inside `toolBudgetRoute`'s `tier === "smart"` arm | none | the read is inert: the engine resolves budgets as `"primary"` (`engine/review.ts:1666`) and `toolBudgetRoute` maps `"fallback"` to `"primary"` (`:119-121`), so no v4 call reaches the smart arm. Remove the arm and the `"escalated"` route together (§1.2) |
| `CONFIDENCE_STATUS/SCORE/RISK/REASON/MODEL/CONCERNS` | `run/entrypoints.ts:1071-1079` | none — no `CONFIDENCE_*` writer exists in `src/`; `RunReviewResult.confidenceConcerns` (`engine/review.ts:257`) is declared and never assigned | remove the block and the `publish` renderer it feeds |
| `REVIEW_ROUTE` | `run/entrypoints.ts:1005`, written only by the in-repo handoff `publishEnvFromReview` (`:1289`) from `outputs.reviewRoute`, which the engine hardcodes `"primary"` (`engine/review.ts:2056`) / `"legacy"` (`:2210`); also `prompt/fixture.ts:80` | internal constant | remove together with the `review-route` output and `EngineRouting` (`prompt/failure.ts:46`) |
| `ESCALATION_REASON` | `run/entrypoints.ts:1006`, handoff `:1290`; engine always `""` (`:2057`) | internal constant | remove with `escalation-reason` output (contract already calls it "Always empty") |
| `REVIEW_TRIAGE_DECISION` / `_REASON` | `run/entrypoints.ts:1060-1067` (`reviewTriage` block), handoff `:1293-1294` | engine always `""` (`:2060-2061`), comment: "no producer on path yet" | remove block + the `review-triage*` outputs and inputs, or wire a producer |
| `DEEP_REVIEW_EXECUTION` | `run/env.ts:98` (`AMBIENT_KEYS`) | none | remove from the allow-list |
| `DEEP_REVIEW`, `DEEP_REVIEW_TIMEOUT_SEC`, `DEEP_REVIEW_MAX_TOKENS`, `DEEP_REVIEW_CORPUS_MAX_BYTES`, `SPECIALISTS_SECTION_MAX_BYTES`, `MAX_CORPUS` | `gates/env.ts:139-145` (specialist child allowlist) | none | remove with §3 |
| `AI_SMART_API_KEY`, `TOOL_MCP_TOKEN` | `gates/env.ts:155,157,163` (forbidden-key sentinel sets) | n/a | **keep** the CI sentinel list (§3, security denylist); the specialist sentinel list goes with the specialist allowlist |
| `SMART_MODEL_CONTEXT_TOKENS` | `tools/loop-limits.ts:41` (`declaredWindowTokens` smart branch) | none | drop the `"smart"` branch; `ReviewRoute` union's `"smart"` goes too |
| `MAX_CORPUS`, `MAX_DIFF`, `MAX_FILES`, `PRIMARY_MAX_CORPUS`, `PRIMARY_MAX_DIFF`, `PRIMARY_MAX_FILES` | written at `engine/review.ts:756-761` | written, never read (only `gates/env.ts:145` and comments mention them) | delete the six writes; `resolveTierBudgets` already hands budgets to callers in memory |
| `SUBSTANTIAL_CODE_CHANGE` | written at `engine/review.ts:1200` | written, never read (the only other mention is a stale comment, `classification/classify.ts:2538`) | delete the write and the comment |
| `HUMAN_REVIEWS_CONTEXT` | `run/stages.ts:302`, `run/env.ts:98` | ambient (eval harness) | **keep** — live reader |

Everything else in the non-contract set is either ambient runner/forge plumbing already
justified in `src/run/env.ts:70-101`, a controller/operator env-only knob (`PR_REVIEWER_*`),
an internal handoff (`VERDICT`, `BASE_SHA`, `ANALYSIS_ENGINE`, `FINDINGS`, …), or an
executor/gateway key. No further residues found [V].

### 2.1 The shipped `action.yml` still advertises 63 retired inputs and 5 retired outputs [V]

`action.yml` is generated from `contracts/action-v3.yml` by
`scripts/generate-action-yml.mjs` (`--check` mode), but the committed file declares **179**
inputs against the contract's **116**, and outputs `confidence-status`, `confidence-score`,
`confidence-risk`, `confidence-reason`, `confidence-model` that the contract no longer has.
Regenerating is therefore part of this removal, and `tests-v3/action-yml.test.ts:27-29` is
the pin that currently fails on it. Stale input ids:

```
ai-confidence-anthropic-effort-support ai-confidence-api-format ai-confidence-api-key
ai-confidence-base-url ai-confidence-enable-for-forks ai-confidence-isolation
ai-confidence-max-tokens ai-confidence-model ai-confidence-model-context-tokens
ai-confidence-prompt-tokens ai-confidence-reasoning-effort
ai-confidence-structured-output-support ai-confidence-timeout-sec
ai-confidence-tokens-param ai-smart-anthropic-effort-support
ai-smart-anthropic-structured-output-support ai-smart-api-format ai-smart-api-key
ai-smart-base-url ai-smart-model ai-smart-reasoning-effort ai-smart-response-format
ai-specialist-anthropic-effort-support ai-specialist-api-format ai-specialist-api-key
ai-specialist-base-url ai-specialist-correctness-model ai-specialist-model
ai-specialist-reasoning-effort ai-specialist-security-model ai-specialist-tests-model
claim-falsification deep-review deep-review-corpus-max-bytes deep-review-max-tokens
deep-review-timeout-sec derived-obligations evidence-blocker-enforcement
evidence-enable-for-forks evidence-provider-max-output-bytes
evidence-provider-parallelism evidence-provider-timeout-sec evidence-providers-file
image-digest-budget-sec non-blocking-finding-categories npm-package-budget-sec
requirement-trace review-routing-mode risk-obligations sarif-files sarif-max-findings
smart-model-context-tokens smart-request-shape smart-tool-loop-wall-clock-sec
smart-tool-max-requests smart-tool-max-rounds tool-enable-for-forks
tool-failure-enforcement tool-loop-summarize tool-loop-summarize-max-tokens
tool-min-successful-requests tool-mode tool-turn-timeout-sec
```

The config layer is already clean: `grep -cE` for those families returns 0 in
`src/config/schema.ts`, `src/config/load-config.ts`, `src/config/repository-config.ts`,
`src/config/effective-config.ts`, `scripts/docs/input-groups.json`, and `docs/inputs.md` [V].
So the damage is limited to published metadata plus user-facing docs that reference the
names in prose (`docs/v3-migration.md`, `docs/evals.md`).

## 3. Allowlists and fingerprint key lists

| Location | Entry | Class | Action |
|---|---|---|---|
| `src/gates/env.ts:94-148` `SPECIALIST_GATE_ENV_KEYS` | whole list, incl. `DEEP_REVIEW*`, `SPECIALISTS_SECTION_MAX_BYTES`, `MAX_CORPUS`, and the model-call keys it exists to serve | retired knob carrier (no gate consumes it; `gates/index.ts:4` re-export only, `tests-v3/gates.test.ts:15,148-161` pins it) | remove list + barrel re-export + the pinning assertions |
| `src/gates/env.ts:162-165` `SPECIALIST_GATE_FORBIDDEN_KEYS` (`TOOL_MCP_TOKEN`, `LINEAR_API_KEY`) | denylist for a child that no longer exists | retired knob carrier | remove with the allowlist above |
| `src/gates/env.ts:151-158` `CI_GATE_FORBIDDEN_KEYS` (`AI_*_API_KEY`, `AI_SMART_API_KEY`, `TOOL_MCP_TOKEN`, `LINEAR_API_KEY`) | #634 sentinel set asserted against the CI child allowlist | **security denylist — keep**. Its two dead names are harmless and the test's value is the assertion, not the name; if anything, rename the comment that calls them "the review step's model/tool secrets" |
| `src/gates/env.ts:19-22` doc block describing the specialist child | prose for the removed gate | retired knob carrier | delete paragraph |
| `src/run/env.ts:98` `AMBIENT_KEYS` `DEEP_REVIEW_EXECUTION` | env-only knob with no reader | retired knob carrier | remove the entry (keep `HUMAN_REVIEWS_CONTEXT`, `AI_FALLBACK_RETRIES`) |
| `src/run/env.ts:14` doc comment naming `REVIEW_ROUTE` / `TOOL_HARNESS_TIER` as stage mutations | prose; `TOOL_HARNESS_TIER` has no reader anywhere [V] | stale prose | reword |
| `src/precheck/fingerprint.ts` `EXACT_CONFIG_KEYS` (33-83), `CONFIG_FILE_VARS` (89-98), `CONDITIONAL_AI_KEYS` (144-163), `CREDENTIAL_AI_KEYS` (243-247) | compared entry-by-entry against the contract projection [V]: the only non-contract names are `ACTION_REF`, `LINEAR_API_KEY_CONFIGURED` (both written by `run/action.ts:219-220`), `REPOSITORY_SKILLS_FINGERPRINT`, and the ambient provider vars `AZURE_*` / `OPENAI_BASE_URL` that are fingerprinted on purpose | no retired knobs remain; `AI_SMART_*`/`AI_SPECIALIST_*`/`AI_CONFIDENCE_*` are absent, and the `AI_` sweep cannot pick them up because nothing projects them | **no change** — the prior lane's "B1 fingerprint edit" is already done |

## 4. `src/engine/review.ts`: what still runs and what the loop consumes

The loop's real inputs are exactly two: the first user message
(`engine/review.ts:1490-1506` — PR title/body, snapshot file manifest, capped redacted
snapshot diff, prior unresolved finding threads, `TERMINAL_REVIEW_CONTRACT`) and the system
prompt (`env.SYSTEM_PROMPT`, assembled at `:1204-1209` = `resolveSystemPrompt` +
`applySystemPromptFragments` + the repository-skills catalog). The boundary consumes the
parsed verdict plus the pinned-head blob index (`:1613-1663`).

| Stage | Lines | Consumed by | Verdict |
|---|---|---|---|
| Config/budget resolution | 640-760 | loop budgets via `resolveLoopLimits` / `loopContextLimits` / `resolveToolMaxRequests` (`:1564,1665-1673`) | **keep** (minus the six dead budget-env writes, §2) |
| PR fetch, diff redaction, file projections | 827-988 | `pr.diff`/`pr-files.json` are the snapshot-override targets (`:1361-1377`) and publication anchors | **keep** |
| Standards file resolution | 800-830 region + `resolveStandards` 2485-2503 | feeds the requirement ledger only (`:1131-1132`) after the corpus went; `standards-present.txt` still read by legacy publish (`entrypoints.ts:1047`) | **uncertain** — keep while the ledger lives, revisit after item 7 |
| Repository skills (discovery, catalog, explicit skill) | 850-916 | catalog is appended to the system prompt (`:1209`) and `read_skill` is a live tool (`:1515,1567-1569`) | **keep** |
| Re-review scope section | 990-1014 | `re-review-scope.md` has no reader outside dead `assembleCorpus` (`stages.ts:657`); the `delta` object does feed the evidence plan (`:1063`) | artifact: **remove candidate**; keep `computeReReviewDelta` while the evidence plan lives |
| Repository map | 1026-1047 | `repo-map.md`/`.json` readers: `stages.ts:608,641` only (dead) | **remove candidate** (795 lines of `context/repo-map.ts` too) |
| Related code | 1049-1053 | outputs `related-code.md/json`, `change-anchors.json` unread; `relatedInputs` feeds obligations, equivalent paths, syntax, evidence plan — all unread | **remove candidate** (~3900 lines incl. modules) |
| Harness obligations | 1080-1081 | ledger only | **remove candidate** with the ledger + its contract input |
| Equivalent paths | 1083-1085 | `equivalent-paths.md/json` unread | **remove candidate** |
| Syntax-aware context | 1087-1097 | `syntax-context.md/json` unread | **remove candidate** (2673 lines + the worker entry) |
| Linked issues + Linear | 1109-1125 | `linked-issues.md` is read back by the ledger (`:1130`) and by publication (`entrypoints.ts:1045`) | **keep** (publication read is legacy-ish but live) |
| Requirement ledger | 1127-1139 | `requirement-ledger-present.txt` gates `REQUIREMENT_LEDGER_GUIDANCE` in the system prompt; ledger md/json unread | **remove candidate** — the terminal contract has no `requirement_coverage` field (`review-loop.ts:107-120`), so the guidance's demanded output is discarded [V] |
| Review threads | 1142 + `threadContext` | consumed twice: the loop's prior-findings section (`:1435-1489`) and the boundary re-settlement; presence file gates `REVIEW_THREADS_GUIDANCE` | **keep** |
| Human reviews | 1143 | presence file gates `HUMAN_REVIEWS_GUIDANCE` | **keep** |
| Manifest + npm inventory | 1149-1156 | `npmInventory.scope/primaryUpdate` feeds classification (`:1177`) → prompt fragments; `manifest-context.md` unread | **keep partially** — drop the `manifest-context.md` write path if nothing else reads it (`stages.ts:636` is dead) [I] |
| Classification | 1164-1200 | `classification.json` presence + `pr_kind` gate five prompt fragments (`system-prompt.ts:113-172`) | **keep** |
| System prompt assembly | 1202-1209 | the loop's system prompt | **keep**, but `PR_THREAD_CONTEXT` (`:1206`) still substitutes guidance for a PR-thread section that no longer has a producer (`buildPrThreadSection` is dead) — stale guidance, §4.1 |
| CI gate child | 1211-1233 | head-bound publication + outputs | **keep** |
| Snapshot authority gate + fork store | 1235-1377 | the loop's evidence authority | **keep** |
| Loop + boundary + CI observation join | 1404-1810 | core | **keep** |
| Tail artifacts | 2010-2075 | `final-disposition.json` is read back at the publish boundary; `review-coverage.json` by legacy publish; `review-loop-outcome.json`, `repository-skill-context.json`, `repository-skills-applied.json`, `ai-output.json`, `verdict.txt`, `review-body.md`, `analysis_engine.txt` are write-only diagnostics (`ai-output.json`/`review-body.md` are also read by eval tooling) | **keep for now**; `review-loop-outcome.json` is a **remove candidate** [I] |

### 4.1 Prompt fragments that describe sections the model no longer receives [V]

`related_code.txt`, `review_threads.txt`, `human_reviews.txt`, `requirement_ledger.txt`,
`coverage_accounting.txt` all speak of corpus sections ("the Related Code section", …).
Only `review_threads`/`human_reviews` still have a truthful presence signal, and even those
describe a corpus section rather than the loop's message. Deleting §4's stages must delete
or rewrite these fragments in the same change, otherwise the system prompt instructs the
reviewer about context it cannot see. `{{SPECIALIST_LEADS_GUIDANCE}}` remains a live
placeholder in `scripts/default_system_prompt.txt` that is always substituted with `""`
(`system-prompt.ts:129`).

## 5. Evaluation tooling outside `eval_harness.py`

| File | Residue | Evidence |
|---|---|---|
| `scripts/eval_lanes.py` (~300 lines) | entirely a specialist-lane A/B config layer: `SUPPORTED_KINDS = ("primary_only", "same_model_specialists", "heterogeneous_specialists")`, `SPECIALIST_ROLES`, `SPECIALIST_ENV_KEYS` (`AI_SPECIALIST_*`), `deep_review` per lane, `role_models` | [V] `grep` shows no other consumer except `eval_harness.py` (`import eval_lanes`, `:2755`, `:4279-4281`) — delete with the harness migration, same change |
| `scripts/eval_harness.py` | owned by the other worker; the coupling points to settle are `--deep-review` (`:188` in the workflow, `:2498,2525,2729`), `run.deep_review` (`:267,309,1106,1274,1303,3161`), `specialists` (`:222,3161`), `eval_lanes.SPECIALIST_ENV_KEYS` (`:2755`) | [V] listed so the migration does not miss them |
| `pr_reviewer/semantic_eval.py` | retired stage/route vocabulary: `RECOGNISED_STAGES = {"specialist","primary","escalation","any"}` (`:22`), `RECOGNISED_ROUTES` incl. `escalation`, and the ordering assertions "specialists launch before final" (`:218-219`) | [V] trim vocabulary; note `scripts/run_semantic_eval_ci.py` matches on test-group names, so retitling groups breaks it |
| `.github/workflows/eval-harness.yaml:36-40,188` | the `deep` input and `--deep-review` wiring | [V] retired knob carrier |
| `evals/corpus-specialists.json`, `evals/reports/deep-execution-shape/` | corpora/reports for the removed lane | [V] historical records; delete corpora, keep reports only if the house rule for `evals/reports/` still applies [I] |
| `scripts/harvest_human_findings.py`, `scripts/harvest_review_completion.py`, `scripts/live_judge_score.py`, `scripts/run_judge_calibration.py`, `scripts/eval_adjudicate.py`, `scripts/fork_review_gate.py`, `pr_reviewer/{review_completion,semantic_judge,forge,metadata,http_safe,credential_argv}.py`, `scripts/export-review-diagnostics.ts` | checked; their `confidence`/`claim`/`partition` hits are unrelated vocabulary (anchor confidence, untrusted-claim labelling, `str.partition`) or historical diagnostics vocabularies | **no residue** [V] |

## 6. Provisional names and stale current docs

- [V] `Signoff` survives in `src/` only inside audit-document paths
  (`tools/review-loop.ts:2-3`, `engine/review.ts:100,1162`) and in
  `docs/review-pipeline.md:6-10`, which states the name deliberately as the retired internal
  program name. No code identifier carries it.
- [V] One prose leftover: `docs/tool-loop.md:248` and the two `docs/review-pipeline.md`
  links point at `docs/audits/signoff-legacy-deletion*.md` — fine (paths), but the audit
  filenames themselves keep the old program name; renaming them is a docs-lane call, and the
  14 `src/`+`tests-v3/` path comments above would need the same sweep.
- [V] Stale comments naming deleted/retired things, worth fixing in the same pass:
  `classification/classify.ts:2538` (`SUBSTANTIAL_CODE_CHANGE` consumers),
  `engine/review.ts:504-516` (settlement write-time narrative),
  `gates/env.ts:9-22` (specialist child), `run/env.ts:14` (`TOOL_HARNESS_TIER`),
  `model/conversation.ts:413-418` ("collapsed verdict request"),
  `publish/publish.ts:126` (tool-harness sections),
  `run/summary.ts:26-32` ("Vestigial: the engine still passes…").
- [V] Current docs that still describe removed machinery at length: `docs/evals.md`
  (deep-review/specialist runbook — pair with §5), `docs/v3-migration.md`. Docs already
  marked historical need nothing: `docs/deep-review.md`,
  `docs/architecture/{partitioned-review,deep-review-execution-shape,requirement-proof-shapes}.md`,
  `docs/tool-loop.md`. `docs/architecture/syntax-aware-context.md` carries no retired marker
  although §4 proposes deleting the stage — update it with that change.
- [V] `docs/v3-teardown-audit.md` is a dated audit living outside `docs/audits/`; move or
  mark it while touching docs.

## 7. Not residue — do not delete in this pass [V]

`platform/tangled-diff.ts` (124), `tangled-patch.ts` (722), `tangled-blob.ts` (492) are
unreachable from the bundle entry and imported only by their own tests. That is a wiring gap
in the experimental Tangled round-diff feature (#583-#591), not retired architecture. Route
it to the Tangled lane instead of deleting.

Also deliberately kept by this inventory: `context/pr-thread.ts` (live for `followup/*` and
`metadata/markers.ts`), `tools/executors.ts` (the loop's catalog),
`gates/ci-wait.ts` + `gates/ci-observation.ts` (both live, different consumers),
`context/npm-*`, `context/dependency-coverage.ts` (its presence file still gates
`COVERAGE_ACCOUNTING_GUIDANCE`, though see §4.1), `corpus/budgets.ts`,
`corpus/diff-priority.ts`, `corpus/truncate.ts`, and the review-triage *routing* module
(`routing/human-review-routing.ts`), which is live publication code even though the triage
answer that drives it is currently always empty.

## 8. How to re-verify (read-only)

1. Module reachability: walk `src/**.ts`, resolve relative `.js` imports to `.ts`, BFS from
   `src/index.ts`; compare line counts of the unreached set.
2. Symbol callers: `grep -rn -w '<sym>' src/ | grep -v '<defining file>:'` — a hit only in
   `src/*/index.ts` means barrel-only; a hit only in `src/run/review.ts:13` means the test
   shim.
3. Artifact bus: match `ws.write("name")` against `ws.read|readText|isNonEmpty("name")`
   across `src/`; anything write-only is a stage feeding unread output (then re-check
   `run/entrypoints.ts` for run-dir readers).
4. Contract projection: diff `id.toUpperCase().replaceAll("-","_")` for the 116 ids against
   `SCREAMING_SNAKE` reads in `src/`; diff `action.yml` input keys against the same set for
   §2.1.

Suggested execution order is §0 top-down, stopping at the first item that needs a product
decision (§1.4 legacy run dirs, item 7's ledger, item 3's context chain) and asking rather
than guessing.
