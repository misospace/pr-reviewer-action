# Signoff legacy deletion — audit record

Dated snapshot of the A/B/C deletion package executed in the `signoff-runtime`
worktree (branch `signoff/runtime`). Deletion is the critical path: code the
deletion plan removes is never repaired. This record lists what was deleted,
what was kept and why, and the residues other lanes own.

## Scope

- **Part A** — delete the old review harness and collateral; keep only what the
  Signoff loop uses (`src/tools/loop-limits.ts` extraction).
- **Part B** — out of lane: the three result-field compile-break files
  (`src/run/entrypoints.ts` fields, `src/run/action.ts`, `tests-v3/run.test.ts`)
  belong to another session. Only import cleanup and vestigial-read removal in
  `entrypoints.ts` were touched here.
- **Part C** — delete specialists / confidence / tiers / smart-verdict lanes:
  `src/specialists/*`, `src/confidence/*`, `src/gates/specialists-*.ts`,
  `src/classification/role-selection.ts`, the smart/specialist/confidence lanes
  in `src/routing/tiers.ts`, and `smart_review_requested` from verdict/types/
  artifact/request.

Branch totals at checkpoint time: 220 files changed, ~15.1k insertions,
~59.7k deletions vs `main` (includes parallel-session checkpoint commits).

## Deleted — source (42 files)

| Area | Files |
|---|---|
| Old harness | `src/tools/harness.ts` |
| Specialists lane | `src/specialists/*` (corpus, index, normalize, payload, prepass, prompts, render, runner, types, wire — 10) |
| Confidence lane | `src/confidence/*` (prompt, result, scorer, telemetry — 4) |
| Claims lane | `src/claims/*` (extract, index, model, pass, render, types — 6) |
| Derived lane | `src/derived/*` (index, model, pass, render, types — 5) |
| Obligations lane | `src/enforcement/derived-obligations.ts`, `src/enforcement/review-obligations.ts`, `src/enforcement/risk-obligations.ts`, `src/publish/obligations.ts` |
| Risk lane | `src/risk/*` (classify, render, types — 3) |
| Partition lane | `src/partition/*` (coverage, index, merge, plan, types — 5) |
| Specialist gates | `src/gates/specialists-gate.ts`, `src/gates/specialist-transport.ts` |
| Role selection | `src/classification/role-selection.ts` |
| Escalation routing | `src/routing/escalation.ts` |

## Deleted — tests (25 files)

The seven F-list files plus the lane's own suites were deleted (parallel session
landed some of the `rm`s): `action-confidence-gate`, `claims`,
`confidence-evidence`, `confidence`, `derived-enforcement`, `derived-hardening`,
`derived-marker`, `derived-obligations`, `derived-presentation`,
`engine-checkpoint-resume`, `fallback-evidence-failover`, `native-verdict-masking`,
`partition`, `published-review-obligations`, `requirement-trace-plan`,
`review-obligations`, `risk-obligations`, `routing`, `run-confidence`,
`specialists-gate`, `specialists`, `tool-harness-execution-counts`,
`tools-harness-verdict-contract`, `tools-harness`, `tools-telemetry-partitions`
(all `tests-v3/*.test.ts`).

## Key src surgeries

- **`src/routing/tiers.ts`: 1180 → 475 lines.** All smart/specialist/confidence
  lane resolution cut; `tierProfileFrom` is primary/fallback only. Kept
  `inputName` and `ReviewRoute`/`resolveReviewRoute` (the union still contains
  `"smart"` until the E lane; `resolveReviewRoute` returns only legacy|primary
  today). Verdicts from steps 1–2 stand: `#812` post-CI rebuild NOT restored.
- **`src/tools/loop-limits.ts` (new, 152 lines).** The only harness residue the
  Signoff loop uses: `envIntBounded`, `declaredWindowTokens`,
  `LoopContextLimits`, `LoopContextError`, `LOOP_TOOL_SCHEMA_TOKENS`,
  `LOOP_CONVERSATION_WATERMARK_FRACTION`, `loopContextLimits`,
  `resolveLoopLimits`.
- **`src/context/cap-notes.ts` (new, 81 lines).** Cap-notes extraction;
  `outputs.ts`, `publish.ts`, `verdict.ts` repointed.
- **C4 smart-field cut.** `smart_review_requested`/`smart_review_reason` removed
  from `src/model/verdict.ts`, `src/model/types.ts`,
  `src/enforcement/artifact.ts`, `src/model/request.ts`, plus the stale
  `requirement-coverage.ts` doc and `ai-smart-*` type docs. Strict-key
  exclusion removal means a model emitting `smart_review_*` late now passes
  those keys through `extra` (intended).
- **Confidence-telemetry chain cut.** `entrypoints.ts`:
  `confidenceTelemetryFromRunDir` + spreads removed. `publish.ts`:
  `confidenceTelemetry` field + three marker carries removed. `markers.ts`:
  seven marker keys gone (`confidence_status|score|cause|latency_ms|
  prompt_tokens|completion_tokens|total_tokens`).
- **Re-export prunes.** `routing/index.ts` (escalation),
  `classification/index.ts` (role-selection), `gates/index.ts`
  (specialists-gate/specialist-transport). `SPECIALIST_GATE_ENV_KEYS`/
  `SPECIALIST_GATE_ENV_FORBIDDEN_KEYS` kept — `env.js` lives until B4.
- **`src/tools/loop.ts` stays** — the live loop (`driveToolLoop`,
  `runReviewLoop` consumer) and its `dependency-evidence.ts` re-exports are
  Signoff-loop surface.

## Test surgeries (this lane)

| File | Change |
|---|---|
| `extra-headers.test.ts` | 1143 → 1067: two `specialistRequestFn` tests cut (header forwarding + echo masking; the masking lived in deleted `specialist-transport.ts`) |
| `model-identity.test.ts` | ~291 → 69: confidence blocks, specialist blocks, smart padding case, scorer helpers, related imports cut; fallback-lane test kept |
| `request.test.ts` | → 612: specialist credential test cut; smart override trimmed; lane-override credential refusal rebound from `AI_SMART_*` to `AI_PRIMARY_*` keys; strict-schema smart keys cut; the v2 frozen-schema pin strips `smart_review_*` as known v3-era deltas; stray trailing `});` removed |
| `classification.test.ts` | → 5991: role-selection import, specialist section, serializer deserializer+selection blocks, five inline selection blocks cut; serializer test retitled; `#1379` test retitled to route signals |
| `qualification-dataflow.test.ts` | → 589: role-selection import; selection asserts and `classificationFromArtifact` rebuilt blocks cut from six tests; seven test titles retitled (group prefixes kept — `scripts/run_semantic_eval_ci.py` matches on `✔ <group>:`); section comment updated |
| `requirement-trace.test.ts` | Stale owner-fixture paths swapped: `src/specialists/render.ts` → `src/context/syntax/render.ts`, `src/claims/render.ts` → `src/publish/markers.ts` (mechanism tests; fixture data only) |
| `verdict-contract-corpus.test.ts` | → 434: smart-escalation artifact assertion cut; section comment de-smarted; fixture `label: "smart"` → `"primary"` (`TierProfile.label` is a free string; src sets Primary/Fallback) |
| `verdict-contract-corpus-fixtures.ts` | → 118: `smart_review_requested`/`smart_review_reason` dropped from `baseVerdict` |
| `entrypoints.test.ts` | → 1962: whole #1455 telemetry section (section comment, `writeConfidenceArtifact`, four tests) cut — the run-dir artifact path is gone; `buildRunMetadataMarker` import dropped (only consumer was the dead block) |
| `terminal-provider-failure.test.ts` | 1271 → 1007: specialist section + imports cut |
| `inference-governor.test.ts` | 784 → 438: specialist section + scorer imports cut; `SPECIALIST_GATE_ENV_KEYS` test kept |
| `verdict.test.ts` | Seven smart-lane tests cut; four object-literal files cleaned of `smartReviewRequested`/`smartReviewReason` |
| `fail-gate` suite | Dead #1140 confidence pin test cut |
| `tools-loop.test.ts` | Mangled import line rebuilt: `loopContextLimits` from `../src/tools/loop-limits.js` + timing imports from `../src/transport/timing.js`. Every other imported name still exists in `loop.ts` (`DriveToolLoopOptions`, `NativeLoopRoundTelemetry`, `DependencyEvidenceObligation` all survive), so no test cases removed |
| `strict-verdict.test.ts` | No smart refs found — no action needed |

## Kept deliberately, with reason

- **`src/tools/loop.ts` + `src/tools/dependency-evidence.ts`** — live
  Signoff-loop surface; not dead code.
- **`src/engine/evidence-receipts.ts`** — live importers (deviation from the
  deletion map; kept whole).
- **`derivedObligationState` string family** in publish/handoff/bundle —
  self-contained, no producer; kept (deviation, reported).
- **`engine-evidence.ts`** — 482-line test fixture corpus still uses it
  (deviation, kept).
- **`SMART_REVIEW_REASON_CONTROL`** — general control-char scrubber used ~10
  sites in `verdict.ts`; only the name is a misnomer now.
- **`PublishInput.confidence` + `renderIndependentConfidenceBlock`** in
  `publish.ts` — D lane.
- **`entrypoints.ts` env-confidence block, `confidenceConcernsFromEnv`,
  `CONFIDENCE_*` env handoff** — A3/D territory, intentionally kept.
- **`gates.ts` specialist branch wiring** — self-contained generic
  concurrency, no dangling imports, not in the deletion map (residue, reported).
- **`transport/terminal.ts` lane-latch API** — survives with ZERO src
  consumers (dead API, reported); module-scoped lane-latch test kept in
  `terminal-provider-failure.test.ts`.
- **Scope guards untouched**: availability fallback, independent CI gate child
  + env allowlist, fork gate, review-triage routing, repository config trust,
  security boundaries, `computeFinalDisposition`, citations, required-check
  validation, verdict policy.

## Residues owned by other lanes

- `src/engine/review.ts:88` dangling import + `:258`/`:276` result fields —
  A3 coordinator lane.
- `tests-v3/precheck.test.ts:27` dangling import — B1 lane (src-side
  `fingerprint.ts` already clean; the B1 fingerprint key-list edit rotates
  cached selection signatures once — record in release notes).
- `tests-v3/corpus.test.ts` — other session.
- `tests-v3/run.test.ts:3679` — reserved, not touched.
- Stale comments referencing deleted modules: `docs-lint` allowlist entries
  (permissive; E lane owns docs), `budget.ts:269/277`, `coverage.ts`,
  `call.ts:99/221`, `classify.ts:2530`.
- `ReviewRoute` union still carries `"smart"` until the E lane.
- `SMART_REVIEW_REASON_CONTROL` rename candidate (cosmetic).

## Verification

- esbuild transform-only syntax probe (no typecheck, no import resolution) on
  all ten files touched by this lane — all OK.
- No compile, npm, commits, or network run from this lane; the coordinator
  compiles. Brace/paren balance of every surgically trimmed file checked
  against its `HEAD` counterpart.
## Old tool-loop retirement (follow-up package, 2026-12-14)

Coordinator confirmed `driveToolLoop` has zero src callers outside
`src/tools/loop.ts` and Signoff runs `src/tools/review-loop.ts`;
independently re-verified — loop.ts's only importers were
`stream-attempt.ts` (type), `coverage.ts` (STOP_*/`LoopOutcome`), the
`tools/index.ts` barrel, five test files, and
`scripts/export-review-diagnostics.ts`.

### Deleted

- `src/tools/loop.ts` — the retired native tool loop (`driveToolLoop`,
  `adaptiveLoopBudgets`, `LoopOutcome`, the STOP_* wire vocabulary, and the
  per-round telemetry surface).
- `src/tools/stream-attempt.ts` — its only src consumer was loop.ts (the
  `StreamedAttemptFailureRecord` type). Went wholesale, including the
  terminal-failure-class mapping and the SSE quality-probe read.
- `tests-v3/tools-loop.test.ts` — the earlier `telemetryLoop` deletion pass
  is subsumed by the whole-file deletion.
- `tests-v3/stream-attempt.test.ts` — subject module deleted; the lane
  reservation was lifted by the ownership transfer ("you own this").

### Trimmed (live consumers named)

- `src/tools/coverage.ts` 390→187 lines. Kept the publisher/engine/
  enforcement surface: `PartialCoverage`, `STOP_HARNESS_UNREADABLE`,
  `isUnusableExecutionStopReason`, `renderCoverageGapLines` (all three read
  by `publish.ts` / `engine-evidence.ts` / `action.ts` / `engine/review.ts`),
  `corpusDiffCoveredFiles` (live at `evidence-receipts.ts:1000`),
  `CoverageLeadRef`, `COVERAGE_NOTICE_MAX_ITEMS`. Deleted the fold side:
  `computePartialCoverage`, `coverageGaps`, `readPathsFromToolLog`,
  `pathsTouchedByLoop`, `loadChangedFilePaths`/`loadRemovedFilePaths`/
  `parseChangedManifest`, `isIncompleteInvestigationStopReason`,
  `COVERAGE_LEAD_EXCERPT_CHARS`; `isBudgetStopReason` became private with
  the retired loop's wire literals inlined (only
  `isUnusableExecutionStopReason` consumes it). The `LoopOutcome` dependency
  is gone; header rewritten to the surviving surface.
- `src/tools/index.ts` — dropped the `./loop.js` re-export.
- `scripts/export-review-diagnostics.ts` — inlined the STOP_* and
  STREAMED_ATTEMPT wire vocabularies as local constants (historical
  diagnostics artifacts still carry those strings; validation behavior
  unchanged). Still imports `STOP_HARNESS_UNREADABLE` from the surviving
  `coverage.js`; every export `review-diagnostics-export.test.ts` imports
  is intact.
- `tests-v3/settlement.test.ts` 1146→752 lines, 24→15 tests: deleted the 9
  loop-driven #1659 cases (incl. both section comments), the loop.js import
  block, and the dead helpers (`openAiCall`/`openAiText`/`recordingLoop`/
  `recordingTime`/`depRows`); kept the enforcement/disposition fold tests.
- `tests-v3/dependency-evidence-settlement.test.ts` 1406→1347 lines, 32→31
  tests: deleted the #1721 loop-replay counterpart + its section comment.
  The four imports that died with it (`evaluateRequiredCheckCoverage`,
  `isMergeAffectingRowClass`, `reconcileRequiredCheckRows`,
  `NormalizedRequiredCheckDisposition`) were pruned — their live behavior is
  covered by `required-checks.test.ts`, `required-check-ci.test.ts`,
  `entrypoints.test.ts`, `ci-test-jobs.test.ts`, and
  `npm-review-inventory.test.ts`.
- `tests-v3/run-env.test.ts` 393→376 lines, 14→13 tests: deleted #895 (pure
  adaptive-cap scaling); trimmed #1020 to its live `resolveLoopLimits` +
  config-hash assertions (removed the `caps` helper, the `primaryCap` type
  field, and both `primaryCap` assertions).
- `tests-v3/classification.test.ts` — repointed the
  `dependencyObligationForCheckText` import from loop.js (whose re-export
  block is gone) to `src/tools/dependency-evidence.js`, where the function
  is defined and live (`settlement.ts:59`). No test deleted; the
  dataflow-group test titles are untouched.
- `tests-v3/tools-coverage.test.ts` 384→95 lines, 20→4 tests: kept the four
  pure `corpusDiffCoveredFiles` #921 tests (prioritizer credit,
  new/renamed/mode-only, clipped/omitted, and the marker-quoting/
  header-forging adversarial — #252 boundary class, live via
  evidence-receipts). Deleted the fold-side tests; the file's
  `loadSpecialistLeadRefs` import was already dangling before this package
  (the loader no longer exists in `coverage.ts`).

### Kept edges (live production consumers — rule 3)

- `src/tools/dependency-evidence.ts` — consumers:
  `enforcement/required-checks.ts` (the obligation type),
  `enforcement/evidence-receipts.ts` (7 names),
  `enforcement/settlement.ts` (`dependencyObligationForCheckText`); all
  three enforcement modules are live (engine/review, classify, entrypoints).
- `src/tools/loop-limits.ts` — `engine/review.ts` imports
  `resolveLoopLimits`/`loopContextLimits`.
- `src/tools/coverage.ts` (surface above), `budget.ts`, `executors.ts`,
  `execution-counts.ts`, `review-loop.ts` — unchanged live modules.

### Reported, not touched (outside the loop-only scope)

- `src/tools/mcp.ts` is production-orphaned: its only importers are the
  barrel and `tools-executors.test.ts`; zero references in `executors.ts`
  or `review-loop.ts`. Deletion candidate for a follow-up lane.
- The `src/tools/index.ts` barrel has zero consumers repo-wide after the
  trim; kept as the re-export surface.
- `transport/sse.ts`: `attachSseReassemblyQuality`/
  `readSseReassemblyQuality`/`SSE_REASSEMBLY_QUALITY` are now orphaned —
  stream-attempt.ts and its test were the only consumers.
- Stale comments referencing deleted modules (files owned by other lanes):
  `executors.ts:1301` ("see driveToolLoop"), `precheck/metadata.ts:75`,
  `engine/review.ts:246`, `metadata/markers.ts:489` (references to
  `adaptiveLoopBudgets` in `src/tools/loop.ts`).

### Verification

esbuild transform-only probes pass on all eight edited files; repo-wide
greps for `tools/loop.js`, `stream-attempt`, and every deleted symbol are
clean (residual hits: `loop-limits.js` prefix false-positives, the
`ReviewLoopOutcome` Signoff type, and the stale comments above); no unused
imports remain in the trimmed test files; no compile/npm/commits/network ran
from this lane.

## Orphan sweep (follow-up package 2, 2026-12-14)

### Deleted

- `src/tools/mcp.ts` — consumer check: its only importers were the barrel
  and `tests-v3/tools-executors.test.ts`; zero references from
  `executors.ts`, `review-loop.ts`, the engine, or the controller (the
  broad `mcp` grep's remaining src hits are the unrelated #1349
  operator-MCP/admin surface, the legacy env-gate exclusion, and comments).
- `src/tools/index.ts` — the barrel: zero consumers repo-wide (ts + mjs).
- The six MCP tests in `tests-v3/tools-executors.test.ts` (verb gate +
  #1217 ×1 + #1233 ×4) and the now-MCP-only `tools/mcp.js` /
  `helpers.js` imports. File 1569→1306 lines, 44 tests kept; the
  `unifi-network-mcp` web_fetch fixture (package-name coincidence) stays.

### Contract ids removed

- `tool-mcp-servers` (v2 `tool_mcp_servers`)
- `tool-mcp-token` (v2 `tool_mcp_token`)
- `tool-mcp-name-prefixes` (v2 `tool_mcp_name_prefixes`)

Cut from `contracts/action-v3.yml`, `action.yml`,
`scripts/docs/input-groups.json` (tool-harness group), `docs/inputs.md`
(3 rows — `generate-inputs-doc.mjs --check` reports the doc FRESH
afterwards), and `src/config/schema.ts` (`SECRET_INPUTS`). The dogfood
workflows (`eval-harness.yaml`, `self-hosted-qualification*.yaml`) carry
no MCP references — nothing to remove there.

Deliberately kept: `src/gates/env.ts` `TOOL_MCP_TOKEN` exclusions (the
defensive legacy env-gate list; `gates.test.ts`/`gate-workloads.test.ts`/
`evidence.test.ts`/`runtime.test.ts` sentinel tests pin that behavior),
`tests-v3/action-yml.test.ts`'s `NEVER_REPO_CONFIGURABLE` entries (harmless
policy-set entries for ids no longer in the contract), and the docs-lane
files (`docs/v3-migration.md` historical mapping table,
`docs/tool-loop.md` §MCP, `docs/architecture/code-map.md` gates sentence).

### SSE reassembly-quality probe

`src/transport/sse.ts` 561→476 lines: deleted `SSE_REASSEMBLY_QUALITY`,
`attachSseReassemblyQuality`, `readSseReassemblyQuality`, the
`SseReassemblyQuality` interface, `countField`, the `quality` parameter
threading through `reassembleOpenai`/`reassembleAnthropic`, all 7 fill
sites, and the probe construction/attach in `reassembleSse`. `reassembleSse`'s
public signature is unchanged; `adoptPlainErrorBody`,
`isContentBearingSseFrame`, and `bumpCount` stay (live counts). No test
covered the trio — `stream-attempt.test.ts` was the only consumer and was
deleted with the loop.

### Stale comments (sentence-level only)

- `src/tools/executors.ts`: dropped "The loop raises its
  conversation-append budget for this tool to hold the complete body (see
  driveToolLoop)."
- `src/precheck/metadata.ts`, `src/engine/review.ts`,
  `src/metadata/markers.ts`: dropped the "(see `adaptiveLoopBudgets` in
  src/tools/loop.ts)" parentheticals. Repo-wide grep: zero remaining
  `driveToolLoop`/`adaptiveLoopBudgets` references.

### Verification

esbuild transform probes: 0 errors on all six edited TS files;
`generate-inputs-doc.mjs --check` passes; repo-wide greps clean for
`tools/mcp`, `tools/index`, the SSE trio, and the removed input ids
(remaining `TOOL_MCP` hits are the legacy env-gate and its sentinel tests,
and docs-lane files above). No compile/npm/commits/network from this lane.
