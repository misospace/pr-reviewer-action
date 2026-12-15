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