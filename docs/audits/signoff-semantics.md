# Signoff Semantics Audit (A, B)

Audit date: 2026-12-13. Base: `main` at `e4fc0784`. Branch inspected:
`single-agent-review` at `8cc1193a` (main + 4 commits, #1985).
Method: read-only trace of source, tests, and git history in the isolated
worktree `signoff/audit-semantics`. No runtime edits. No test runs (see
section 11). GitHub inspection was read-only and found no issue titled or
tagged "signoff".

## 0. Scope note: what "Signoff A and B" means here

The task spec names subsystems by letter (A, B here; sibling tracks own
C/D context, E provider, F/H operations), but the letter enumeration is not
defined anywhere in the repository or on GitHub. This audit therefore fixes
the letters from the task text itself:

- **A — Semantic inference.** Every path where a model reads the review
  context and produces a verdict, and every deterministic gate that
  accepts, parses, relaxes, or overrides that verdict.
- **B — Evidence, requirements, and disposition.** Every path that turns
  review outputs into facts (obligations, receipts, traces, settlements)
  and then into the one authoritative conclusion object (`FinalDisposition`)
  that all publish surfaces read.

If the coordinator's letter map differs, the subsystem rows below still
stand alone: each carries its own files, callers, config, artifacts,
incidents, guards, and tests.

## 1. Production entry map

Every semantic path below is reachable from exactly one bundle entry
(`src/index.ts`, dispatched argv-first):

| Entry | Command | Path into the engine | Host role |
|---|---|---|---|
| `actionMain` (`src/run/action.ts:254`) | `""` (default) | `runActionPipeline` → `runReview` (`src/run/review.ts:71`) → `runReviewEngine` | GitHub Actions JS action (`action.yml`, `runs.using: node24`, `dist/index.js`). Sequences precheck → review → publish → label cleanup → `failOnRequestChanges` in one process. |
| `publishMain` (`src/run/entrypoints.ts`) | `publish` | Reads run-dir artifacts back, incl. `final-disposition.json` via `parseFinalDisposition` (`entrypoints.ts:735-736`, fail-closed) | Standalone publish CLI (#873). Cannot see engine memory; re-derives nothing. |
| `runReview` CLI (`src/run/review.ts:71`) | `run` | `runReviewEngine` directly | Review-only orchestrator (#809). Never publishes. |
| `platformActionMain` (`src/run/platform-action.ts`) | `tangled` | Same engine, pinned platform | Experimental Tangled runner (#590). No GitHub fallback. |
| `engineMain` (`src/engine/cli.ts:82`) | `engine` | `runReviewEngine` | Engine CLI for operator/test use. |
| `workerMain` (`src/executor/worker-main.ts:640`) | `worker` | `runReviewEngine` (DI-overridable `deps.runReview`) | Self-hosted executor worker (#733). |
| `controllerMain` (`src/controller/main.ts`) | `controller` | Composes operator libraries; consumes disposition via `src/controller/publication-envelope.ts:531` | Self-hosted controller daemon (#738/#1348). |
| `runActionFollowUp` (`src/run/followup-action.ts`) | via `issue_comment` | Separate path; "never carry or mutate a verdict" | Conversational follow-ups (#1294). Verdict-free by construction. |
| Gate children (`src/gates/workloads.ts`) | `ci-gate` / `specialists` submodes | CI and specialist gate workloads | Recursion-guarded (`GATE_CHILD_ENV`). |

All entries converge on `runReviewEngine` (`src/engine/review.ts:993`) →
`runReviewStages` (`src/engine/review.ts:1092`, the ~2750-line pipeline
body). The follow-up path is the only production surface that never reaches
the verdict machinery.
## 2. Caller order (the one pipeline sequence that matters)

`runReviewStages` (`src/engine/review.ts:1092`) runs in a fixed order. Each
arrow below is a real ordering constraint proven by a comment or an incident
in the code; reordering any pair breaks a documented guard.

1. **Admission** (`runEngineAdmission`, `src/engine/admission.ts:93` →
   `runPrecheck`). Before any model spend (#726). Skip stops the engine;
   carried verdicts keep their earlier run's attestation, never this one.
2. **Platform reads + context**: PR object, diff, files, threads view,
   human reviews, standards at base ref (`resolveStandards`,
   `src/engine/review.ts:4279`), repository config from trusted base.
3. **Classification** (`classification.json`, `src/engine/review.ts:1703`).
   Deterministic. Emits `must_check` rows (#750) that obligation folds later
   consume. Runs before the corpus so checklist rows can gate it (#1380).
4. **Evidence providers** (`evidence-providers.json/.md`;
   `runEvidenceProvidersPhase`, `src/evidence/orchestrate.ts:453`). Fork
   skip by default. Claims prepass gate orders dependency updates behind the
   evidence phase (`claimsPrepassGate`, `src/engine/review.ts:1046`).
5. **Risk obligations** (`risk-obligations.json/.md`, ~1837-1856), **derived
   obligations** (`derived-obligations.*`, ~2009-2092), **claim
   falsification** (`claim-falsification.*`, ~1880-1970).
6. **Corpus assembly** (`review-corpus.truncated.md`, ~1871/2223/2366).
   Planning context must carry the prior-findings sections for the loop
   (#1974: `src/context/review-threads.ts`, `src/corpus/assemble.ts`).
7. **Native tool loop** (`tool-harness.json/.md`, ~2354-2355) when
   `tool-mode: native_loop`. On `single-agent-review` (#1985) this ONE
   conversation carries context, tools, and the verdict; on main it is an
   evidence-gathering conversation plus a collapsed verdict turn (section 9).
8. **Verdict production** (`producePrimaryReview`,
   `src/engine/review.ts:4845`): native-loop verdict first if
   `native_loop_verdict_produced === true` (4893), else standard review call
   (`callTier`, 4402), else fallback lane (availability recovery only),
   else `on-model-failure` notice. Smart escalation after a successful
   primary ONLY on the verdict's `smart_review_requested` (#721;
   `runSmartReview`, 5303). No pre-primary smart route (#965).
9. **Verdict parse** (`parseVerdictResponse`, `src/model/verdict.ts:1004`)
   → artifact (`reviewArtifactFromParsed`,
   `src/enforcement/artifact.ts`) → `ai-output.json` (~2967).
10. **Enforcement composition** (#811 order, ~2735-2905):
    - `resolveReviewObligations` (folds must_check / trusted_base_guidance /
      derived / risk rows; writes `review-obligations.json`,
      `evidence-receipts.json`, derived + required-evidence state files);
    - completeness fold (`applyRequiredCheckValidation`) BEFORE requirement
      trace (#874: trace needs the `required_checks` write);
    - requirement trace (`applyRequirementTraceEnforcement`,
      `src/enforcement/requirement-trace.ts`); mechanical refutations counted
      (`confirmedUnmetRows`) — the only `provenUnmetRequirement` signal;
    - `applyAllEnforcement` (`src/enforcement/enforce.ts:373`): evidence
      blocker → tool-failure disclosure → obligation gate (#1381) → thread
      settlement (#1645 reconciliation, #1663 authority) → human-review
      settlement → banner normalization;
    - second blocker-verification pass over re-emitted findings (#1238);
    - negative evidence (`applyNegativeEvidenceToRecord`, #1517: after BOTH
      verification passes, before the verdict mappers);
    - verdict mapping: strict (`applyStrictVerdictPolicy`) or non-strict
      (`applyVerdictPolicy` + the three relaxers #977/#1016);
    - `reconcileEnforcedReviewMarkdown`.
11. **Disposition** (`buildDispositionEvidence`,
    `src/disposition/engine-evidence.ts:219`, then `computeFinalDisposition`,
    `src/disposition/final.ts:440`, one computation site ~3200). Writes
    `final-disposition.json` (~3222). Post-validation, pre-publish.
12. **Publish consumers** all read the same object: recommendation/prose
    (`src/publish/publish.ts:2087-2135`), marker `review_result`
    (`reviewResultFromDisposition`), attestation
    (`src/publish/attestation.ts`), bundle (`src/publish/bundle.ts`),
    handoff (`src/publish/handoff.ts`), native event
    (`disposition.nativeEvent`), controller envelope
    (`src/controller/publication-envelope.ts:531`).
    `failOnRequestChanges` (`src/run/action.ts:644`) reads the disposition
    kind. No downstream module re-derives the conclusion.
13. **Confidence scorer** (`runConfidenceScorer`,
    `src/confidence/scorer.ts`; engine ~3424-3560). After the verdict,
    advisory only: score/risk/reason render and output, never veto.
    Eligibility equals the entry's `shouldPublish` decision (#1073/#1158,
    pinned by `tests-v3/action-confidence-gate.test.ts`).

## 3. Subsystem A — Semantic inference

Disposal key: **retain** = keep as-is; **retain + change** = keep with a
specific change; **consolidate** = merge overlapping implementations;
**delete** = removal candidate; **gate** = already correct, document the
boundary. LOC are `wc -l` at `e4fc0784` unless noted.

### A1. Native tool loop and verdict acceptance — retain + change (#1985 pending)

- Files: `src/tools/harness.ts` (5574), `src/tools/loop.ts` (2165),
  `src/tools/executors.ts` (1565), `src/model/conversation.ts` (1662).
- Functions: `runToolHarnessPhase` (harness), `driveToolLoop`
  (`loop.ts:~1092`), `Conversation` (`conversation.ts`),
  `VERDICT_USER_INSTRUCTION` / `VERDICT_FIELD_CONTRACT` (`conversation.ts`).
- Callers: engine via `runToolHarnessPhase` for primary (~2354), fallback
  evidence harness (~5198 `runFallbackEvidenceHarness`), and smart tier
  (~5303 `runSmartReview`). Engine consumes `tool-harness.json` fields
  `native_loop_verdict_produced`, `native_loop_verdict_status`,
  `native_loop_verdict_reason`, `stop_reason`, `native_loop_degraded`,
  `terminal_provider_failure` at `src/engine/review.ts:4893, 5034, 5351`.
- Config: `tool-mode` (`off` | `native_loop`), `tool-min-successful-requests`
  (advisory floor only, #1656), harness env keys `TOOL_HARNESS_TIER`,
  `SMART_*` lane bindings (~5322-5340).
- Requests: the loop's model requests are recorded inside the harness
  artifact (`tool_calls`/`tool_results` traces); the verdict response lands
  in `ai-response.<tier>.json` (envelope, secret-masked).
- Artifacts: `tool-harness.json/.md`, `ai-response.primary.json`,
  `review-corpus.truncated.md` (planning input), `tool-harness.fallback.json`,
  `tool-harness.smart.json/.md`.
- Proven incidents: #205/#637 (in-conversation verdict validated by the same
  parser contract); #1837/#1846 (deliberate zero-tool-call completion was
  recorded as degradation; fixed: only a loop-chosen zero-call stop after
  transport failure/deadline records degradation); #1966/#1974/#1976
  (prior findings unsettled while an unrelated delta approved; fixed:
  investigation order in the prompt plus first-planning-turn signals);
  #810/#1636 (budget-stop coverage vetoed approval; fixed: disclosure-only).
- Overlapping guards: engine re-parses `ai-response.primary.json` with
  `parseVerdictResponse` after the harness already validated it
  (`review.ts:4903-4907`) — deliberate double acceptance, both masked;
  terminal-provider-failure short-circuit (4889-4893) prevents a failed lane
  from reaching fallback via a "produced" flag.
- Replacement: adopt #1985 (section 9). It deletes the collapsed-verdict
  turn as the primary carrier, keeps it as recovery only, and adds
  `LoopOutcome.finalResponse` + in-loop terminal validation
  (`native_loop_verdict_transport: "natural"`).
- Offline tests: existing `tests-v3/tools-harness.test.ts`,
  `tests-v3/tools-loop.test.ts`, `tests-v3/conversation.test.ts`,
  `tests-v3/tools-harness-verdict-contract.test.ts`; on the #1985 branch
  `tests-v3/single-agent-verdict.test.ts` (364 lines, new). Proposed adds:
  a harness fixture where the terminal verdict turn carries tool calls in
  the same message (must be refused as non-terminal), and a
  wall-clock-boundary fixture proving the recovery turn runs exactly once.

### A2. Tiered verdict calls, fallback, escalation — retain

- Files: `src/engine/review.ts` (`callTier` 4402, `producePrimaryReview`
  4845, `runSmartReview` 5303, `runFallbackEvidenceHarness` 5198),
  `src/model/call.ts` (684), `src/model/request.ts` (473),
  `src/routing/` (1406 incl. `escalation.ts`, `tiers.ts`).
- Callers: engine step 8 only. Fallback runs on availability failure only
  (comment-pinned invariant, `review.ts:4975`); `contractFailed` lanes skip
  fallback (#1678: a serialization failure is a quality stop, not an
  availability failure).
- Config: `ai-model`, `ai-primary-*`, `ai-fallback-model`, `ai-smart-*`,
  `on-model-failure` (`fail` | `notice`), `review-routing-mode` (`auto`
  always starts primary, #965), `ai-stream`, `ai-fallback-stream`.
- Requests: `ai-request.primary.json`, `ai-response.primary.json` (and
  `.fallback`/`.smart` slots); `ai-output.primary.json` snapshot (~2427).
- Artifacts: `ai-output.json` (authoritative parsed record),
  `review-corpus.{truncated,fallback.truncated,smart.truncated}.md`.
- Proven incidents: #1080/#1305 (misleading "after retries" wording; fixed
  to state bounded attempts); #1504 (native-loop verdict artifact is the
  only one that suppresses the standalone repair pass); #1598 (fallback
  tier's native loop enforces its own lane); #1465/#1474/#1507 (published
  engine names the lane actually dialed); #1037 (smart re-parse masking).
- Overlapping guards: fallback evidence wall-clock check
  (`fallbackEvidenceWallClockRemainingSec`, 5173) and
  `fallbackEvidenceFailoverEligible` (5140) — both read the primary harness
  before spending a fallback lane.
- Replacement: none. This is the availability-recovery spine the invariants
  require.
- Offline tests: `tests-v3/run.test.ts`, `tests-v3/call.test.ts`,
  `tests-v3/fallback-evidence-failover.test.ts`,
  `tests-v3/request.test.ts`. Proposed add: a fixture where primary fails
  terminally AND `native_loop_verdict_produced` is stale-true from a prior
  run dir, proving the flag cannot survive a lane reset (harness writes a
  fresh artifact each phase; verify the reset).

### A3. Verdict parse, abstention, declared unknowns — gate

- Files: `src/model/verdict.ts` (1038).
- Functions: `parseVerdictResponse` (1004, the ONE masking boundary),
  `parseVerdictResponseUnmasked` (849), `normalizeVerdict` (446),
  `normalizeMaterialUnknowns` (#1835), `normalizeRequiredCheckDispositions`
  (#1003/#1627 receipts), `verdictCompletionText` (475),
  `contentHasKnownSecret` (#1094 content gate).
- Callers: harness terminal validation (#1985 branch), engine native-loop
  re-parse (4903), smart re-parse (5359), fallback lane, conversation
  correction turn (#1678), `tests-v3` fixtures.
- Config: none directly; response-shape tolerance is code-pinned.
- Requests: consumes raw provider responses.
- Artifacts: failure diagnostics via `VerdictParseFailure` (masked);
  `ai-response.<tier>.json` replaced with the masked error on exhaustion.
- Proven incidents: #1973/#1979 (contradictory binary verdict replaced by
  explicit abstention: `incomplete`/`abstain` are verdict choices;
  question-level unknowns ride advisory under a completed verdict);
  #1835 (fail-closed `material_unknowns` normalization; `affects` citation
  grammar); #1678 (flattened-markdown detection for grammar-constrained
  decoding); #1094 (content embedding a configured secret is refused, not
  masked); #1003 (triage fields read fail-closed, never passed through);
  #1627 (content-free drop receipt for dispositions); #868 (single masking
  boundary for every failure kind).
- Overlapping guards: the content secret gate (parse) and
  `maskKnownSecrets` (every persisted surface) are two layers by design;
  the verdict-contract validation (#1678) runs beside parsing in the harness
  and again engine-side as the disposition backstop (~3160
  `verdictContractIncomplete`).
- Replacement: none. The fail-closed direction is correct: unknown shape →
  structured-incomplete or refusal, never a silent approve.
- Offline tests: `tests-v3/verdict.test.ts`,
  `tests-v3/verdict-abstention.test.ts`,
  `tests-v3/native-verdict-masking.test.ts`,
  `tests-v3/verdict-contract.test.ts`,
  `tests-v3/tools-harness-verdict-contract.test.ts`. Proposed add: hostile
  `material_unknowns.affects` values (traversal, absolute paths) proving the
  citation grammar refuses them at parse (adversarial-boundary rule, #252).

### A4. Verdict policy mapping and relaxers — consolidate

- Files: `src/enforcement/verdict-policy.ts` (740).
- Functions: `applyVerdictPolicy` (456), `applyStrictVerdictPolicy` (637),
  `relaxVerificationOnlyVerdict` (207), `relaxCiOnlyVerdict` (228),
  `relaxUnverifiedBlockerVerdict` (414), `hasUnunderminedBlockingFinding`
  (387), `underminedBlockingFindingIndexes` (347), caps (100/138).
- Callers: engine enforcement branches (~2735 strict / ~2820 non-strict);
  `failClosedEnforcementFired` refusal couples every relaxer to the
  obligation gate.
- Config: `verdict-policy` (`strict` | `model` | `findings_severity_gated`),
  `non-blocking-finding-categories`.
- Artifacts: verdict + findings mutations inside `ai-output.json`;
  `review-routing.json` (~3621) records routing decisions.
- Proven incidents: #775 (relaxation to approve recorded
  `verdict_source: findings`); #977 (verification-only relaxation); #1016
  (unverified blocker never relaxes to clean); #811 (composition order);
  #1381 (obligation gate rides `failClosedEnforcementFired` so no relaxer
  can undo it); #1541 (merge-gating id count); #1449 (only FORCING rows
  gate relaxation).
- Overlapping guards: the strict/non-strict branches duplicate the second
  verification pass, negative-evidence call, and obligation-filter block
  (~2760-2810 vs ~2845-2890). See deletion cluster D1.
- Replacement: consolidate the duplicated enforcement tail (D1); keep both
  policy branches — they encode a real operator choice.
- Offline tests: `tests-v3/strict-verdict.test.ts`,
  `tests-v3/review-disposition.test.ts`,
  `tests-v3/enforcement-fixture.test.ts`,
  `tests-v3/blocker-verification-integration.test.ts`. Proposed add: a
  composition fixture that runs both branches over one artifact and asserts
  byte-identical enforcement-tail effects.

### A5. Smart escalation — gate

- Files: `src/routing/escalation.ts` (`reviewerRequestedEscalation` 51),
  engine `runSmartReview` (5303).
- Callers: engine step 8 only, post-primary-success only (#721).
- Config: `ai-smart-*` lane keys, `review-routing-mode`.
- Requests/artifacts: `ai-request.smart.json`, `ai-response.smart.json`,
  `tool-harness.smart.*`, `review-corpus.smart.truncated.md`; escalation
  provenance in `analysis-engine` annotation (`escalated`, reason).
- Proven incidents: #721 (post-primary escalation is reviewer-requested
  only; `should_escalate` heuristics became telemetry); #965 (no
  pre-primary smart route); #969 (smart corpus built before its harness).
- Overlapping guards: fork gate before the smart harness
  (`gateForkForForks`, 4232); terminal-failure skip (5349-5353).
- Replacement: none. The historical `isLowConfidence` stub heuristic
  (`escalation.ts:45`) is telemetry-only; deletion cluster D3.
- Offline tests: `tests-v3/run.test.ts` (escalation cases),
  `tests-v3/prompt-assembly.test.ts`.

### A6. Confidence scorer — gate (advisory by construction)

- Files: `src/confidence/` (1681: `scorer.ts` 416, `result.ts` 680,
  `prompt.ts` 392, `telemetry.ts`).
- Callers: engine ~3424-3560 only. Fail-soft: a crash degrades to unscored
  (`unscoredConfidenceResult`), never aborts the review.
- Config: `ai-confidence-*` lane keys (model, base url, format, key,
  isolation, effort, timeouts, tokens, prompt/context caps,
  `enable-for-forks`).
- Requests: `confidence-request.json` / `confidence-response.json`
  (deep-redacted, ~3547-3554); `confidence-score.json` (~4199).
- Artifacts/outputs: confidence block in the published body
  (`renderIndependentConfidenceBlock`, `src/publish/publish.ts:2204`),
  step outputs (`src/publish/outputs.ts:458-476`).
- Proven incidents: #1073/#1158 (eligibility must equal the entry's
  publish decision); #1140 (masking rounds 1-9: exact-value masking before
  canonical result, re-bound caps after masking, composed-reason split);
  #1455 (latency/usage only when a wire attempt happened); #1481 (no
  tokensParam on the dedicated verifier); #1515 (governor admission with
  the run's cancellation scope); #998 (report what was SENT).
- Overlapping guards: credential isolation re-check inside the scorer
  (distinct endpoint never carries the primary key); governor admission;
  cancellation signal on the call.
- Replacement: none. Confidence never enters `FinalDispositionInput`
  (verified: no reference in `src/disposition/`), so the advisory-only
  property is structural, not conventional.
- Offline tests: `tests-v3/confidence.test.ts`,
  `tests-v3/action-confidence-gate.test.ts`,
  `tests-v3/run-confidence.test.ts`, `tests-v3/confidence-evidence.test.ts`.

### A7. Deterministic classification feeding inference — retain

- Files: `src/classification/` (6855: `classify.ts` 5969,
  `role-selection.ts` 470, `npm-inventory.ts` 397).
- Callers: engine (~1703 `classification.json`); consumes nothing from the
  model. Emits risk flags, `must_check` rows with trusted evidence tags
  (#1657), path-handling provenance (#749).
- Config: classification is code-owned; `validate-required-checks` decides
  whether must_check rows gate (`mustCheckObligationsEnabled`,
  `src/enforcement/review-obligations.ts:468`).
- Proven incidents: #748/#749 (path-handling false positives from trusted
  scaffolding); #1379/#1595 (scoped must_check only on positively identified
  dependency updates); #1657 (producer evidence tags).
- Overlapping guards: the classifier is the single deterministic source for
  checklist rows; no model path can add must_check rows.
- Replacement: none (context/operations tracks own detail).
- Offline tests: `tests-v3/classification.test.ts`,
  `tests-v3/claims.test.ts`, classification snapshot fixtures.

## 4. Subsystem B — Evidence, requirements, disposition

### B1. Review-obligation fold — gate

- Files: `src/enforcement/review-obligations.ts` (1523).
- Functions: `candidateRowsToObligations` (539), `foldObligationDispositions`
  (675), `deriveUnresolvedCause` (937), `unresolvedReviewObligations` (966),
  `isForcingObligation` (1054), `blockingReviewObligations` (1090),
  `applyReviewObligationEnforcement` (1120), `riskEvidenceReadPaths` (659),
  `extractApprovalPrerequisites` (289).
- Callers: engine `resolveReviewObligations` (603) at enforcement time;
  `applyAllEnforcement` (obligation gate); disposition evidence build;
  publish bundle (blocking rows).
- Config: `harness-obligations` (candidate rows from the harness),
  `validate-required-checks`, standards file (trusted-base guidance rows).
- Requests: the model's `required_check_dispositions` (parsed field) is the
  answer surface; obligations are built from deterministic sources.
- Artifacts: `review-obligations.json`, `review-coverage.json` (~3279).
- Proven incidents: #750 (required checks), #1381 (obligation gate inside
  enforcement, forcing reason rides the banner), #1388 (review-owned
  required evidence cannot degrade into non-blocking verification + APPROVE;
  alias-echo rules: must_check rows fold ONLY on exact text), #1447/#1449
  (derived rows are coverage, never a defect; they withhold the trusted
  approval, never force a verdict), #1505 (required-evidence state),
  #1521 (blocking rows computed after both branches), #1657 (receipt-backed
  satisfaction), #1822 (per-row rejection reason leads the subject).
- Overlapping guards: fold shape rules vs. disposition materiality (B8)
  both consume the same rows; `isForcingObligation` gates only the strict
  mapping's anti-relax signal, NOT disposition materiality (deliberate,
  commented at `engine-evidence.ts:290`).
- Replacement: none. The two-consumer, one-source design is the pattern the
  boundary section recommends generalizing.
- Offline tests: `tests-v3/review-obligations.test.ts`,
  `tests-v3/obligations.test.ts`, `tests-v3/published-review-obligations.test.ts`.

### B2. Evidence-receipt ledger — gate

- Files: `src/enforcement/evidence-receipts.ts` (1951).
- Functions: `buildEvidenceLedger`, `evidenceLedgerToArtifact`,
  `receiptVocabularyForTrace`, `checkEvidenceTagsFromArtifact`.
- Callers: engine (ledger rides enforcement inputs; written to
  `evidence-receipts.json` ~2699 whenever contract resolution ran, so
  `unavailable` is explicit); completeness fold validates the SAME answers
  against the SAME ledger (#1657: the two folds can never disagree);
  trace receipt vocabulary (#1753).
- Config: none operator-facing; row classes (`objective`, `review-prompt`,
  `attention`, `legacy`) are producer-tagged.
- Artifacts: `evidence-receipts.json` (strict round-trip reader; corrupt
  records refuse, never read as "no gaps").
- Proven incidents: #1657/#1665 (call-ID proof replaced by bounded
  evidence receipts; receipts prove acquisition, never semantic
  correctness), #1659 review rounds 2-5 (polarity, corrupt-record presence,
  dependency-question ownership restricted to must_check rows).
- Overlapping guards: fail-closed everywhere — a fabricated `call-<n>` can
  never remove a material veto; refused ledger credits nothing.
- Replacement: none.
- Offline tests: `tests-v3/evidence-receipts.test.ts`,
  `tests-v3/requirement-trace-wire.test.ts`.

### B3. Required-check completeness and CI evidence — gate

- Files: `src/enforcement/completeness.ts` (277),
  `src/enforcement/required-checks.ts` (345),
  `src/enforcement/required-check-ci.ts` (618),
  `src/enforcement/ci-evidence.ts` (123).
- Functions: `applyRequiredCheckValidation`, `unresolvedRequiredCheckIds`,
  `parseHeadBoundCiEvidence`, `reconcileObligationsWithCiEvidence`,
  `capCiEvidenceFindings`.
- Callers: engine step 10 (completeness BEFORE trace, #874); persisted
  reconciled result to `required-check-coverage.json` (~2916, #1594: the
  standalone publish process reads back the SAME rows instead of re-folding
  and disagreeing); disposition completeness rows (B8).
- Config: `validate-required-checks`, `required-check-validation-mode`
  (`fail` | report), CI gate conclusion feed.
- Proven incidents: #1594 (publish-side re-fold disagreement), #1930/#1936
  (pending CI no longer blanket-vetoes approval; only a KNOWN exact-head
  failure is material; a question needing CI carries its own unresolved
  row), #1518/#1541 (merge-gating ids name the open obligations).
- Overlapping guards: CI floor in disposition reads the gate's already-paid
  conclusion; no new forge call.
- Replacement: none.
- Offline tests: `tests-v3/required-check-ci.test.ts`,
  `tests-v3/ci-test-jobs.test.ts`.

### B4. Requirement trace and verdict contract — gate

- Files: `src/enforcement/requirement-trace.ts` (3811),
  `src/requirements/` (2346: `ledger.ts` 967, `trace-plan.ts` 600,
  `verdict-contract.ts` 415, `obligations.ts` 211).
- Functions: `applyRequirementTraceEnforcement`, `confirmedUnmetRows`,
  `traceUnmetClaimedInScopeRows`, `unresolvedTraceRequirementIds`,
  `createHeadLocationValidator`, `requirementTraceScope`,
  `validateVerdictRequirementContract` (`src/requirements/verdict-contract.ts`).
- Callers: engine step 10; trace summary feeds the disposition by
  PROVENANCE (#1658): `unresolved_material` rows material,
  `unresolved_advisory` diagnostics, in-scope `unmet_claimed` material
  unknown (never a synthesized blocker), out-of-scope claims
  disclosure-only.
- Config: `requirement-trace` (enable + scope), standards file rows,
  repository config requirement keys.
- Artifacts: `requirement-trace.json`, `requirement-coverage.json`,
  `verdict-contract` artifacts read by the harness (#1678).
- Proven incidents: #1658/#1666 (trace made non-certifying by default; the
  #1145 confirmed-unmet escalation removed; mechanical current-head
  refutation is the ONLY proven-requirement signal), #1678 (closing
  serialization must cover the in-scope set; ONE bounded correction, then
  fail closed as `verdict_contract_incomplete`), #1753 (satisfied row
  without an enforcement citation is an advisory proof-shape omission),
  #1863 (applicability vs. investigation scope: provenance establishes
  evidence identity, not the truth of the reviewer's conclusion).
- Overlapping guards: the contract validator runs in the verdict lanes AND
  engine-side as the disposition backstop (`verdictContractIncomplete`,
  ~3160) — deliberate redundancy over "whichever artifact ended up
  authoritative".
- Replacement: none. Note the trace's head validator is ALSO the citation
  grounding source for settlements (B7) — one grammar, three consumers
  (section 6, grounding row).
- Offline tests: `tests-v3/requirement-trace.test.ts`,
  `tests-v3/requirement-trace-narrowing.test.ts`,
  `tests-v3/requirement-trace-plan.test.ts`,
  `tests-v3/requirement-trace-wire.test.ts`,
  `tests-v3/verdict-contract*.test.ts`, `tests-v3/requirements.test.ts`.

### B5. Blocker verification and grounding — consolidate

- Files: `src/enforcement/blocker-verification.ts` (2041),
  `src/enforcement/source-verifier.ts` (176),
  `src/enforcement/action-source.ts` (178),
  `src/enforcement/pinned-action-source.ts` (247),
  `src/enforcement/workflow-inputs.ts` (325).
- Functions: `applyBlockerVerification`, `mergeBlockerVerificationPasses`
  (engine 985), `createHeadSourceReader`, `resolvePinnedActionRevision`,
  `createPinnedActionWitness`.
- Callers: engine twice (first pass pre-enforcement, second pass over
  thread-re-emitted findings, both branches ~2760/~2845); grounding status
  recorded per classified claim (#1835) on the finding.
- Config: verification is deterministic; no operator input beyond the lane
  itself (reads run against the exact-head checkout).
- Artifacts: `blocker-verification.json` (~2935, with `expected_revision`
  and demoted count; appended markdown note).
- Proven incidents: #1016 (an approve never certifies a claim the verifier
  never confirmed; `grounding_status: unverified` means "could not check",
  never "wrong"), #1238/#1240 (source-contradicted findings drive
  REQUEST_CHANGES; re-emitted findings re-verified), #1835 (per-finding
  undermining; classified claims always carry grounding), #1973 (under a
  reviewer's own completed approve, an unverified blocker rides ADVISORY;
  elsewhere it stays MATERIAL).
- Overlapping guards: the verification boundary skips already-processed
  indices; the second pass remaps filtered indices back to absolute
  positions.
- Replacement: the two passes plus the index-remap dance are duplicated
  verbatim across the strict and non-strict branches (deletion cluster D1).
- Offline tests: `tests-v3/blocker-verification.test.ts`,
  `tests-v3/blocker-verification-integration.test.ts`,
  `tests-v3/verification-findings.test.ts`.

### B6. Negative evidence — gate

- Files: `src/enforcement/negative-evidence.ts` (429),
  `src/evidence/negative-evidence.ts` (158).
- Functions: `applyNegativeEvidenceToRecord`, `negativeEvidenceRulesFromArtifact`.
- Callers: engine after BOTH verification passes, before the verdict mappers
  (#1517 placement rationale: a verifier `unverified` status is never
  overwritten by a demotion).
- Config: provider negative-evidence specs (`parseNegativeEvidenceSpec`,
  `src/evidence/providers.ts:298`; domains formatter/lint/schema; bounded
  paths/rules/tokens).
- Proven incidents: #1517 (ordering), provider-spec bounds (#252-style
  adversarial caps: generic-token refusal, path bounds).
- Replacement: none.
- Offline tests: `tests-v3/negative-evidence.test.ts`,
  `tests-v3/npm-package-negative.test.ts`.

### B7. Thread and human-review settlement — gate

- Files: `src/enforcement/threads.ts` (677),
  `src/enforcement/human-reviews.ts` (212),
  `src/enforcement/settlement.ts` (416), `src/enforcement/citations.ts` (264).
- Functions: `applyReviewThreadEnforcement`, `applyHumanReviewEnforcement`,
  `reconcileSettlements`, `parseLoopSettlementsReport`,
  engine `buildThreadReconciliation` (1067), `persistedLoopSettlements` (563).
- Callers: inside `applyAllEnforcement` (thread/human settlement re-emits
  prior findings); settlement records feed the disposition (#1659 join at
  ~3081-3091: `persistedLoopSettlements` reconciled against the SAME
  obligation rows disposition consumes).
- Config: none operator-facing; authorship provenance is forge metadata.
- Artifacts: `review-threads.json`, `human-reviews.json` (settlement views),
  settlement report inside the harness artifact.
- Proven incidents: #1645 (stale listing cannot fabricate a blocker; live
  re-read at settlement; failed read fails open to disclosed `unknown`;
  capped/incomplete listing reconciles EVERY carried thread unknown),
  #1663/#1676 (current-head authority: bot blocker keeps severity only on
  supported re-affirmation; human-typed root under a shared PAT identity is
  `human`; managed marker on a human account is `unproven`, never
  dismissible), #1681 r6/r7 (one citation grammar; `fixed`/`addressed`
  settle against the exact-head checkout and the run's own acquisition
  receipts; per-review human aggregation only from records the review
  provably owns), #1974/#1976 (prior-findings settlement ordered FIRST in
  the investigation; planning-turn signal), #1238 (re-emission re-verified).
- Overlapping guards: citation parsing (syntax) vs. head resolution
  (provenance truth) vs. acquisition receipts (what the run holds) — three
  independent channels feeding one settlement decision.
- Replacement: none. This is the strongest fact/judgment separation in the
  repo and the model for section 6.
- Offline tests: `tests-v3/review-threads.test.ts`,
  `tests-v3/settlement.test.ts`, `tests-v3/human-reviews.test.ts`,
  `tests-v3/citations.test.ts`, `tests-v3/pr-thread.test.ts`,
  `tests-v3/dependency-evidence-settlement.test.ts`.

### B8. Final disposition — gate (the single authority)

- Files: `src/disposition/final.ts` (701), `src/disposition/engine-evidence.ts`
  (609). Authoritative doc: `docs/architecture/final-disposition.md`.
- Functions: `computeFinalDisposition` (final.ts:440),
  `reviewResultFromDisposition` (576), `parseFinalDisposition` (600, strict
  reader refusing cross-polarity codes), `unreadableFinalDisposition` (689),
  `buildDispositionEvidence` (engine-evidence.ts:219), closed vocabularies
  `MATERIAL_DISPOSITION_CODES` (62) / `ADVISORY_DISPOSITION_CODES` (122) /
  `FINAL_DISPOSITION_REASONS` (193).
- Callers: engine ~3200 (ONE computation site, post-validation pre-publish);
  publish.ts (~2087), handoff, attestation, bundle, action outputs,
  controller envelope (section 1). The engine writes `final-disposition.json`
  (~3222); the standalone publish CLI reads it back fail-closed.
- Config: none — the disposition consumes fact inputs, never config.
- Requests: none (no model call).
- Proven incidents: the whole #1656 series (single object; APPROVE floor;
  reason-coded seam; model `unmet` is not proof; verdict-not-proof; no
  lexical materiality; fail-closed artifact; disposition-gated CI),
  #1656 audit rounds 1-3, #1835 rounds 1-3 (per-finding undermining,
  exactly-one-candidate rule), #1973 rounds 1-4 (abstention, advisory
  projection under completed verdict, provenance decides completedness),
  #1930 (pending CI not a blanket veto), #1645/#1663 (thread authority),
  #1659 (settlement join), #1678 (contract-closed lane settles
  INCOMPLETE), #1576 (attestation consumes the disposition's conclusion and
  owns only publication proof).
- Overlapping guards: the APPROVE floor duplicates checks that
  `evaluateApprovalGuardrails` (publish.ts:1773) also computes — but on the
  authoritative path the guardrails "no longer choose the event"
  (publish.ts:2099-2101 comment); they feed the legacy path and the
  withheld-approval notices. This is the one place where the #1656
  "no parallel guardrail" invariant could drift if someone wires
  `guardrails.canApprove` back into event choice. Keep the comment's
  invariant pinned by a test (proposed below).
- Replacement: none.
- Offline tests: `tests-v3/final-disposition.test.ts`,
  `tests-v3/final-disposition-declared-unknowns.test.ts`,
  `tests-v3/review-disposition.test.ts`. Proposed add: a publish-input
  fixture where disposition kind is `approve` but `derivedObligationState`
  is `unresolved`, asserting the native event stays whatever the disposition
  says and the guardrail only shapes notices (pins "guardrails never choose
  the event").

### B9. Evidence providers — gate (operations track owns execution)

- Files: `src/evidence/` (2539: `providers.ts` 674, `sarif.ts` 600,
  `pyjson.ts` 569, `orchestrate.ts` 475, `negative-evidence.ts` 158).
- Callers: engine step 4; `has_blocker` feeds the disposition
  (`evidenceProviderBlocker`, gated on `evidence-blocker-enforcement`) and
  `applyEvidenceBlockerEnforcement` inside `applyAllEnforcement`.
- Config: provider specs, `allowed-source-hosts` (default-deny),
  `evidence-blocker-enforcement`, `tool-failure-enforcement`,
  fork gates (`evidenceForkGateApplies`).
- Proven incidents: #2e6e02fd-era deny-all empty allowlist (#1935),
  provider caps (#1656-era bounds), fork privilege separation.
- Replacement: none in semantics scope.
- Offline tests: provider suites under `tests-v3/` (grep `evidence`).

## 5. The approval veto stack (overlapping guards, in caller order)

An approval must survive all of these. Each layer is fact-based except
where marked (judgment); the stack is deliberate defense-in-depth, not
accident, but three overlaps are worth naming.

1. Verdict-policy relaxers refuse when `failClosedEnforcementFired`
   (obligation gate, evidence blocker, thread escalation) or fail-mode
   completeness fired (`review.ts:2803-2806`, `2878-2881`).
2. Obligation gate (`applyReviewObligationEnforcement`) forces or discloses.
3. Completeness fold (required checks) — `required_checks` bit never feeds
   materiality; rows speak through reason codes + row classes.
4. Requirement trace — provenance classes only; mechanical refutation is
   the only proof signal.
5. Blocker verification — `grounding_status` per claim; unverified never
   relaxes to clean (#1016).
6. Negative evidence — deterministic clean signals after verification.
7. `computeFinalDisposition` APPROVE floor: completed semantic review,
   exact head + publication bound, no open blocker/major, no evidence
   blocker, no proven unmet requirement, no material unknown, verdict-bearing
   surface, fork scope allowed.
8. Publish guardrails (`evaluateApprovalGuardrails`): fork scope, derived
   state, required-evidence state. On the authoritative path these shape
   notices only; on the legacy path they certify.
9. Attestation (`computeReviewAttestation`): publication proof — a
   commit-bound native APPROVE must have landed; body-only fallback never
   certifies (`native_approval_unbound`).
10. `failOnRequestChanges` gate reads the disposition kind
    (`src/run/action.ts:644`).
11. Publish-boundary exact-head guard + supersession (`publish-status`
    output: `superseded` when a newer push landed).

Named overlaps:

- **O1.** Derived/required-evidence withholding exists twice: as material
  disposition codes (B1 rows through B8) and as publish guardrail states
  (layer 8). Authoritative path: disposition decides, guardrails notify.
  Legacy path: guardrails certify. The duplication is transitional (legacy
  run dirs), not a defect — but it is deletion cluster D3's neighbor and a
  drift risk if anyone re-wires `canApprove` into event choice.
- **O2.** Verdict contract validation runs in the verdict lanes (harness)
  and engine-side (disposition backstop). Deliberate: "whichever artifact
  ended up authoritative" gets the same validator.
- **O3.** The native-loop verdict is validated in the harness and re-parsed
  by the engine with masking. Deliberate double acceptance (A1); both
  directions fail closed.

## 6. Minimum fact-based deterministic boundary (design)

The repo already runs this boundary; the audit's job is to state it
precisely enough to delete against. Four fact domains, one rule each.

### Rule G — Grounding

Facts the deterministic layer owns:

- citation syntax (`src/enforcement/citations.ts`: `path`, `path:LINE`,
  `path:LINE-END`, `path:+START-END[:INDEX]`; repo-relative only; absolute,
  drive-shaped, traversal paths refused at the parse door);
- resolution at the exact reviewed head (containment, symlink, existence,
  line guards — `createHeadLocationValidator`);
- acquisition: did THIS run hold the evidence (receipt ledger, corpus-diff
  payloads, `riskEvidenceReadPaths`);
- verifier outcome per claim: `grounded` / `contradicted` / `unverified`
  (blocker verification; `unverified` means "could not check").

The reviewer owns: what evidence MEANS, whether a grounded citation actually
supports the claim's reasoning, and severity after re-evaluation.

Boundary rule: a blocker/major may withhold approval only when a fact
channel proves its subject exists at head and the run's finding set keeps
it open; an `unverified` claim never blocks and never certifies — it forces
abstention (INCOMPLETE) outside a completed reviewer approve, and rides the
advisory projection inside one (#1973 r4). Current grounding computation is
spread over three consumers (B5 verifier, B4 trace validator, B7 settlement
grounding). They share ONE grammar and ONE head validator already; the
remaining duplication is call-site shape, not semantics. Minimum change:
keep three call sites, pin the shared inputs with a composition test (one
fixture, three consumers, identical resolution outcomes).

### Rule M — Mandatory policies

Facts the deterministic layer owns:

- the row set: must_check (trusted classification #750), trusted-base
  guidance (standards at base ref), derived (code-owned derivation), risk
  (evidence obligations) — all built WITHOUT model input;
- answer shape: exact-text/id echo, rationale naming a listed location,
  receipt-backed satisfaction (#1657), verdict-contract coverage (#1678);
- mechanical refutation at current head (the only proven-unmet signal).

The reviewer owns: whether a requirement is semantically satisfied
(`satisfied` with grounded rationale), whether `not_applicable` is
reasonable (trace requires explanation + head provenance; provenance
establishes identity, not truth), and whether a row's answer is honest.

Boundary rule: shape failure ⇒ row stays `unresolved` ⇒ material unknown
(INCOMPLETE/COMMENT) at the disposition — never a silent approve, never a
synthesized blocker (a grounded finding outranks an in-scope
`unmet_claimed` row into REQUEST_CHANGES through the finding path only).
Model-authored `unmet` is structurally valid, not objectively true
(#1656 r3). This is already exactly implemented (B1 fold + B8 evidence
build); the boundary is the reason the fold validates shape and stops.

### Rule P — Known material prior findings

Facts the deterministic layer owns:

- thread liveness at settlement time (live listing re-read, `complete`
  flag; failed/capped read ⇒ every carried thread `unknown`, disclosed,
  never promoted);
- authorship provenance (forge metadata: `action` / `other_bot` / `human` /
  `unproven`; account identity is not comment provenance);
- whether a `fixed`/`addressed` settlement is grounded: current-head
  citation resolution OR acquisition receipts the run already holds;
- whether a re-affirmation exists and what it still shows;
- the planning-turn signal: prior-findings sections surfaced in the first
  loop turn (#1974) — a fact the deterministic layer must deliver, not a
  suggestion.

The reviewer owns: severity re-evaluation from code it can show, whether a
concern is addressed, and the investigation order (prompt-level; the
deterministic layer guarantees the signal exists and the settlement is
grounded, then gets out of the way).

Boundary rule: a carried bot blocker/major keeps severity ONLY on a
supported current-head re-affirmation or a fresh finding proving the same
concern (#1663/#1681 r6); a grounded `fixed` at head settles the finding as
addressed — disclosed with its open physical state, never re-emitted, never
blocking; any weaker claim keeps the fail-closed open reading at the
human-side non-blocking severity; an unproven root is closed by neither.
A live historical bot blocker with no re-evaluation forces
`unverified_blocking_claim` (INCOMPLETE/COMMENT). Only the forge's resolved
state closes a human thread physically.

### Rule E — Missing evidence

Facts the deterministic layer owns:

- what was NOT acquired: budget/partial-coverage stop reasons, cap-released
  questions, failed reads, zero-evidence degradation (lane-independent,
  `native_loop_degraded` only for a loop-chosen zero-call stop #1837);
- CI state at exact head: KNOWN failure (material) vs. PENDING (not a
  blanket veto #1930 — the question needing CI carries its own row);
- trace unresolved classes (material vs. advisory) and receipt vocabulary;
- settlement record states (`acquired` / `cap-released` / `open`; semantic
  `resolved` / `finding` / `unknown` / `not-tracked`), corrupt-record drops
  (material `investigation_unavailable`, never "no gaps").

The reviewer owns: whether a missing piece is merge-critical (declared
`material_unknowns` against the documented bar).

Boundary rule: every missing-evidence fact is disclosed as a closed
vocabulary code; materiality (approval veto) attaches ONLY to objective
codes (`unread_affected_path`, `required_ci_failing`,
`mandatory_requirement_unresolved`, `investigation_unavailable`,
`exact_head_evidence_unavailable` [reserved, unfed],
`unverified_blocking_claim` outside completed approves,
`reviewer_declared_unknown` only for the fail-closed unreadable sentinel
and whole-review `incomplete` verdicts). A reviewer declaration under a
completed verdict is ADVISORY (#1973 r1-r3): question-level uncertainty
never withholds review-wide. Adequacy is NEVER defined by tool-call count,
route/tier name, or read-every-file rules.

### What provenance proves vs. what only the reviewer can judge

| Provenance PROVES (deterministic) | Only the reviewer JUDGES (semantic) |
|---|---|
| Evidence identity: what was acquired, from where, at which head | Whether acquired evidence satisfies a requirement |
| Citation resolution at exact head | Whether a resolution supports the claim's reasoning |
| Thread liveness, authorship, forge-resolved state | Whether a prior concern is addressed; severity re-evaluation |
| Verdict serialization shape and contract coverage | Whether the verdict is the right conclusion |
| Publication binding (commit-bound native event landed) | Whether the review was adequate (no count-based proxy) |
| Secret containment in completion content | Whether a declared unknown is merge-critical |
| Mechanical refutation of a requirement at head | Whether a model-authored `unmet` is honest |
| Loop stop reasons and degradation records | Investigation order and sufficiency judgment |

The invariant binding both columns: provenance never fabricates a semantic
conclusion (a receipt cannot mark a requirement satisfied; a liveness read
cannot mark a concern addressed), and a semantic conclusion never fabricates
a fact (a declared unknown cannot delete an open finding; a model `unmet`
cannot force REQUEST_CHANGES without a grounded finding or mechanical
refutation). Every gap between the columns resolves to disclosure plus
abstention (INCOMPLETE/COMMENT), never to a silent approve and never to a
manufactured block.

## 7. Deletion clusters and caller order

Clusters ordered by confidence. "Caller order" states what must still run
first after the deletion; nothing here is authorized for implementation in
this audit (no runtime edits).

### D1 — Duplicated enforcement tail across verdict-policy branches (consolidate)

`src/engine/review.ts` strict branch (~2760-2810) and non-strict branch
(~2845-2905) repeat, near-verbatim: the second `applyBlockerVerification`
pass with processed-index/pending/absoluteIndex remap and
`mergeBlockerVerificationPasses`, the `applyNegativeEvidenceToRecord` call,
the forcing-obligation filter (`unresolvedReviewObligations(...filter(
isForcingObligation))`), the `forced` computation
(`failClosedEnforcementFired || completeness fail`), and
`reconcileEnforcedReviewMarkdown`. The only real branch differences are the
verdict mapper (strict vs. the three relaxers) and the comment text.

- Deletion: extract one `runEnforcementTail(...)` helper called after the
  branch-specific mapper decision inputs are known. Roughly 100-120 lines
  collapse to one call site each branch.
- Caller order constraint: the tail must run AFTER `applyAllEnforcement`
  (obligation gate visibility) and BEFORE the verdict mapper/relaxers see
  final severities (#1517/#977 placement). Extraction must preserve that;
  a composition fixture (A4 proposed test) pins it.
- Risk: low. Both branches already compute identical values; the duplication
  is mechanical. But this is the pipeline's heart — land with the full
  `mise run test` suite, not a subset.

### D2 — Collapsed-verdict-turn machinery (partially done on #1985)

On main, the native loop is evidence-gathering only; a collapsed verdict
turn (system note folding history, `includeTurnNotes=false`, re-injected
corpus) produces the verdict. #1985 deletes `NATIVE_LOOP_SYSTEM`, rewrites
`TOOL_USE_PREAMBLE` so the reviewer owns the whole review in ONE
conversation, and keeps the closing turn as recovery only (budget/wall-clock
exits, non-verdict replies, withheld context). Residual deletion candidates
on the branch: the `Conversation` collapse path's `includeTurnNotes`/
`system_note` plumbing if the recovery turn no longer needs full-history
collapse (branch shrinks `conversation.ts` by ~218 lines; verify the
recovery turn's message shape before claiming more).

- Caller order constraint: harness natural-verdict acceptance (terminal,
  parse-validated, contract-validated, deadline-checked) runs BEFORE the
  recovery turn; the recovery turn never runs after a valid terminal
  verdict. Engine callers (`review.ts:4893/5034/5351`) consume the same
  `native_loop_verdict_produced` flag and are order-agnostic.
- Risk: medium. This changes WHEN a verdict can arrive (mid-investigation
  vs. always-last). The branch's acceptance rules (no tool calls in the
  terminal message; contract re-validation; deadline) are the guard. Full
  analysis in section 8.

### D3 — Legacy scalar disposition derivation (delete when run-dir provenance is universal)

`src/publish/publish.ts:2092-2128`: the pre-#1656 scalar derivation runs
only for callers with NO run-directory provenance; a REFUSED record already
maps to `unreadableFinalDisposition()` (canonical abstention). Candidates:
`computeReviewDisposition` legacy branch, `markerReviewResult` legacy
rollup, and the legacy certification check inside `evaluateApprovalGuardrails`
(the guardrail function itself stays — notices and the legacy path still
read it).

- Caller order constraint: resolution order must stay (1) explicit
  authoritative object, (2) refused → abstention, (3) legacy only with no
  run-dir provenance. Deleting step 3 before every supported caller writes
  `final-disposition.json` would turn legacy invocations into abstentions
  — which is fail-closed, so the deletion is safe in direction but breaks
  byte-compatibility promises for old run dirs.
- Precondition: decide whether pre-#1656 run dirs remain a supported input
  (the controller/executor paths always write one; the standalone `publish`
  CLI on an old dir is the only legacy surface found).
- Risk: low-medium (compatibility, not correctness).

### D4 — `should_escalate` v2 keyword heuristics (delete)

`src/routing/escalation.ts`: `isLowConfidence` (45) and the keyword table
are telemetry-only since #721/#1252 ("the historical `should_escalate`
heuristics are telemetry only" — AGENTS.md invariant). `reviewerRequested
Escalation` (51) is the live path.

- Caller order: none — verify no artifact consumer reads the telemetry
  fields before deleting the producer (grep at implementation time).
- Risk: low. AGENTS.md already declares them non-authoritative.

### D5 — v2 input-name fallbacks (delete with the migration closure)

`src/run/review.ts:57-64` (`rawInputsFromEnv` v2_id fallback) and the
`v2_id` fields in `contracts/action-v3.yml`. Operations track owns the
migration state; listed here because it touches the config surface every
semantic subsystem reads.

- Risk: low, but coordinate with the operations track (F/H) — the fingerprint
  config sweep (`collectConfigLines`) must stay byte-identical on the Action
  path when names change.

### Non-clusters (look deletable, are not)

- The harness verdict re-parse in the engine (A1/O3): double acceptance is
  deliberate masking + fail-closed layering, not redundancy.
- `applyEvidenceBlockerEnforcement` forcing AND disposition
  `evidenceProviderBlocker`: force-at-enforcement (banner/body truth) and
  withhold-at-disposition (certification truth) are different decisions.
- The three relaxers: each answers a distinct incident (#977, #1016, CI-only)
  with different refusal conditions.
- `resolveDegradedGateBypass` / `resolvePartialCoverage` re-exports:
  consumed by gates and publish surfaces outside this audit's scope.

## 8. #1985 `single-agent-review` — caller analysis

Branch state: `8cc1193a`, main + 4 commits
(`2150e602` prompt field-contract sharing, `8050eba3` accept verdicts during
the loop, `a112b9ff` agpl CI drain, `8cc1193a` natural-verdict tests).
Diff: 16 files, +918/−454. `src/engine/review.ts` is NOT touched.

What changes semantically:

1. ONE conversation carries context, tools, and verdict. The reviewer opens
   on the full review context (system prompt + `TOOL_USE_PREAMBLE`),
   investigates, and returns verdict JSON on any turn once evidence
   supports it. The transcript and system prompt are never rewritten
   mid-conversation (prompt-cache prefix stability, #263/#1790 lineage).
2. `LoopOutcome.finalResponse` (new): the raw response of the text-only
   turn that ended the loop. The harness validates it as a terminal verdict:
   parse (`parseVerdictResponse`), requirement-contract re-validation
   (`validateVerdictRequirementContract`), deadline check, and no-tool-calls
   shape. On success: `native_loop_verdict_produced = true`,
   `native_loop_verdict_status = "accepted"`,
   `native_loop_verdict_transport = "natural"`,
   `native_loop_verdict_attempts = 1`, `native_loop_verdict_round`.
3. The closing verdict turn survives ONLY as recovery: it runs when the
   loop stopped without a valid terminal verdict (budget/wall-clock
   boundary, non-verdict reply, withheld review context) and never after
   one. `NATIVE_LOOP_SYSTEM` (the "evidence gatherer" persona) is deleted;
   the preamble now tells the reviewer it owns the whole review.
4. `VERDICT_FIELD_CONTRACT` becomes the shared structured-field contract
   constant; `VERDICT_USER_INSTRUCTION` is one composition of it plus the
   shared rules, so the corpus instruction and the verdict instruction
   cannot drift. `dedupeVerdictCorpus` splits into `corpusSectionStarts`
   (pure index scan) + dedupe.
5. Prior-findings settlement order (#1974) now lives inside the single
   investigation: settle prior-review findings against current head FIRST,
   then falsify acceptance criteria, then other material risks. No minimum
   call count.

Callers materially changed:

- `src/tools/harness.ts` (+357/−~120): terminal-verdict validation block,
  recovery-turn gating, artifact fields. The engine's consumption points
  (`review.ts:4893/5034/5351`) read the SAME flags, so no engine call-site
  changes — the flag's MEANING widens (set by natural acceptance OR
  recovery), which is exactly what the new tests pin.
- `src/tools/loop.ts` (+5): `finalResponse` on the outcome.
- `src/model/conversation.ts` (−218 net): collapse machinery removal.
- Tests: `single-agent-verdict.test.ts` (+364, new), `engine.test.ts`,
  `run.test.ts`, `conversation.test.ts` (−106), `tools-harness.test.ts`,
  `prompt-assembly.test.ts`, `extra-headers.test.ts`,
  `fallback-evidence-failover.test.ts`, `tools-coverage.test.ts`,
  `agpl-verify.test.ts` updated.

Boundary interaction: #1985 strengthens Rule P (prior findings settled in
the same conversation that judges them — no verdict-turn re-injection gap)
and leaves Rules G/M/E untouched. The disposition seam consumes only
artifacts the harness still writes, so sections 5-6 hold unchanged on the
branch.

Residual risks to verify before merging #1985 (not done here — no test runs):

- R1: a terminal verdict that embeds tool calls in the same assistant
  message must be refused as non-terminal (harness shape check).
- R2: the recovery turn must never run after a valid natural terminal
  verdict (double-verdict risk); the branch comment says "never after
  one" — pin with a fixture.
- R3: `native_loop_verdict_round` telemetry must not leak into adequacy
  decisions anywhere (AGENTS.md: count never defines adequacy).
- R4: fork gates and terminal-provider-failure short-circuits must still
  precede natural-verdict acceptance on the smart/fallback lanes.

## 9. Proven incident ledger (compact cross-reference)

Each row: issue → mechanism → the guard that now holds → primary offline
test. Mechanisms were verified in source comments/commit bodies at
`e4fc0784` (or on the branch where noted).

| Issue | Mechanism | Guard | Test |
|---|---|---|---|
| #1966/#1974/#1976 | Unrelated delta re-reviewed; prior finding still reachable; approve | Investigation order in prompt + first-planning-turn prior-findings signal; settlement grounding (Rule P) | `review-threads.test.ts`, `prompt-assembly.test.ts` |
| #1973/#1979 | Contradictory binary verdict; review-wide veto on question-level unknowns | Explicit abstention choice; advisory projection under completed verdict; material only for sentinel/whole-review `incomplete` | `verdict-abstention.test.ts`, `final-disposition-declared-unknowns.test.ts` |
| #1930/#1936 | Pending CI blanket-withheld approval | CI floor reads known failures only; pending questions carry own rows | `required-check-ci.test.ts` |
| #1837/#1846 | Deliberate zero-tool-call completion recorded as degradation | Degradation recorded only for loop-chosen zero-call stop after transport failure/deadline | `tools-harness.test.ts`, `tools-loop.test.ts` |
| #1835/#1843 | Reviewer's own record contradicted a categorical blocker | Per-finding undermining via `affects`; exactly-one-candidate rule; grounding_status immune to cap | `verification-findings.test.ts` |
| #1753/#1848 | Satisfied row without enforcement citation | Advisory proof-shape omission; per-row rejection reason leads subject | `requirement-trace.test.ts` |
| #1681/#1676 | Gitea wire family; per-channel citation dialects | One citation grammar; head validator + acquisition receipts settle `fixed`/`addressed` | `citations.test.ts`, `platform-gitea.test.ts` |
| #1663 | Carried bot blocker dismissed by identity or stale state | Current-head authority; supported re-affirmation only; `unproven` never dismissible | `review-threads.test.ts`, `settlement.test.ts` |
| #1645 | Stale/capped thread listing fabricated a blocker | Live re-read at settlement; fail-open to disclosed unknown | `pr-thread.test.ts` |
| #1659 | Loop evidence record could disagree with disposition | Post-verdict reconciliation over the SAME obligation rows; corrupt record → material unknown | `settlement.test.ts`, `final-disposition.test.ts` |
| #1658/#1666 | Trace synthesized findings/forced verdicts | Trace non-certifying; mechanical refutation only proof signal | `requirement-trace-narrowing.test.ts` |
| #1657/#1665 | Call-ID proof spoofable | Bounded evidence receipts; acquisition proven, satisfaction semantic | `evidence-receipts.test.ts` |
| #1656 series | Multiple conclusion authorities; lexical materiality | One disposition object; reason-coded seam; APPROVE floor; verdict-not-proof | `final-disposition.test.ts`, `review-disposition.test.ts` |
| #1594 | Publish re-folded coverage, disagreed with engine | Persisted reconciled `required-check-coverage.json`; strict reader | `entrypoints.test.ts` |
| #1517 | Negative evidence overwrote verifier `unverified` | Placement after both passes, before mappers | `negative-evidence.test.ts` |
| #1505/#1449 | Derived coverage read as defect / required evidence degraded | Withhold trusted approval, never force verdict; forcing-only relaxation gates | `derived-enforcement.test.ts`, `obligations.test.ts` |
| #1381/#1388 | Obligation gate outside enforcement; alias-echo discharge | Gate inside `applyAllEnforcement`; exact-text echo for must_check | `review-obligations.test.ts` |
| #1238/#1240 | Source-contradicted finding approved; re-emitted findings unverified | Second verification pass; strict mapping over final severities | `blocker-verification-integration.test.ts` |
| #1016 | Approve certified an unconfirmed claim | `grounding_status` unverified never relaxes to clean | `blocker-verification.test.ts`, `strict-verdict.test.ts` |
| #977 | Verification-ask-only request_changes not relaxable | `relaxVerificationOnlyVerdict` with forced/obligation refusals | `strict-verdict.test.ts` |
| #811 | Enforcement composition order | Documented order pinned by fixture | `enforcement-fixture.test.ts` |
| #750 | Required checks unvalidated | Completeness fold + merge-gating ids | `requirements.test.ts` |
| #721/#965 | Heuristic escalation; pre-primary smart route | Reviewer-requested escalation only; auto always starts primary | `run.test.ts` |
| #1073/#1158 | Confidence scorer fired on non-publishing runs | Eligibility equals `shouldPublish` | `action-confidence-gate.test.ts` |
| #1678 | Closing serialization missed in-scope requirements | Verdict contract + ONE bounded correction; fail closed `verdict_contract_incomplete` | `verdict-contract*.test.ts` |
| #1094 | Gateway echoed a configured key into completion content | Content secret gate refuses the response | `native-verdict-masking.test.ts`, `request.test.ts` |
| #1337 | Dependency-upgrade coverage unaccounted | Structured `dependency_coverage` accounting, fail-closed | `dependency-coverage.test.ts` |
| #1985 (branch) | Two-conversation review; verdict-turn persona swap | One conversation; terminal-verdict acceptance; recovery-only closing turn | `single-agent-verdict.test.ts` (branch) |

## 10. Evidence gaps and unresolved questions

1. **Letter map.** "Signoff A and B" is not defined in the repo or on
   GitHub (searched issues; no matches). Section 0 states the interpretation
   used. If the coordinator's enumeration differs (e.g., A = grounding,
   B = disposition), the subsystem rows still map; confirm before filing
   follow-up issues under those letters.
2. **No test runs.** Per instruction (laptop load), nothing was built or
   run: no `npm test`, no `mise run test`, no typecheck. Every "pinned by
   test" claim above cites a test file that exists at `e4fc0784` (verified
   by listing), not a passing run. The #1985 branch was inspected by diff
   only; its 364-line new test file was not executed.
3. **#1985 merge readiness** is outside this audit's evidence: R1-R4
   (section 8) are proposed verifications, not findings. The branch also
   touches `scripts/verify-agpl.sh` and CI (operations track, F/H).
4. **D3 precondition unproven.** Whether pre-#1656 run directories remain a
   supported publish input was not settled: the standalone `publish` CLI on
   an old run dir is the only legacy surface found by grep, but controller/
   executor paths were not exhaustively traced for artifact guarantees.
5. **LOC estimates** are `wc -l` totals at `e4fc0784`; D1's "100-120 lines"
   is an estimate from the two duplicated blocks (~2760-2810, ~2845-2890),
   not a measured deletion.
6. **Context-track overlap.** Corpus assembly, planning context, and the
   prior-findings signal sections (#1974) sit partly in the C/D track's
   ownership (`src/context/`, `src/corpus/`). This audit traces them only
   as callers/consumers of the semantic boundary; byte-level request
   reconstruction belongs to that track.
7. **Provider track overlap.** E owns the wire-level comparison against
   historical OpenCode V2; this audit did not inspect provider endpoints or
   captured requests.
8. **Historical branches not chased.** Per task instruction, the audit
   stopped at main + #1985. The `signoff/audit-context`,
   `signoff/audit-operations`, and `signoff/audit-provider` worktrees were
   checked for existence only (all at main, no commits yet).

## 11. Verification notes

- Worktree: `/Users/joryirving/orca/workspaces/pr-reviewer-action/signoff-semantics`,
  branch `signoff/audit-semantics` at `e4fc0784`, clean before this audit.
- Reads: source, tests listing, git history (`git log`, `git show --stat`,
  `git diff --stat main..single-agent-review`, targeted diff hunks), and
  the repo's own audit/architecture docs as leads. No GitHub writes; the
  one GitHub query (issue search for "signoff") was read-only and returned
  no matches.
- Only file owned/changed by this audit: `docs/audits/signoff-semantics.md`
  (this document). No runtime edits, no commits, no installs, no builds,
  no test runs.
- Facts marked "proven" above come from source comments, commit bodies, or
  test-file existence; where only inference was possible, the row says so.
