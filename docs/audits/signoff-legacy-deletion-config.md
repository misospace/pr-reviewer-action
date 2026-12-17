# Signoff legacy knob deletion: configuration slice record

Date: 2026-12-14. Branch: `signoff/runtime`. Worktree base: `dd333c1a`.

This slice removes the retired specialist, smart-routing, and confidence
configuration knobs. It covers the contract, the config layer, the
consumer code, the tests, and the dogfood workflows.

The C lane landed in the working tree while this slice ran: `src/confidence/`,
`src/specialists/`, `src/gates/specialists-gate.ts`,
`src/gates/specialist-transport.ts`, `src/routing/escalation.ts`, and
`src/classification/role-selection.ts` are deleted, and `src/routing/tiers.ts`,
`src/model/*`, `src/metadata/markers.ts`, `src/gates/index.ts`, and
`src/routing/index.ts` are modified in the same uncommitted tree. This
slice is consumer-side only; the module deletions are the C lane's.

## What was deleted

42 contract ids are gone from `contracts/action-v3.yml`:

- 9 specialist inputs (`ai-specialist-model`, `ai-specialist-base-url`,
  `ai-specialist-api-format`, `ai-specialist-api-key`,
  `ai-specialist-correctness-model`, `ai-specialist-security-model`,
  `ai-specialist-tests-model`, `ai-specialist-reasoning-effort`,
  `ai-specialist-anthropic-effort-support`).
- 14 smart-routing inputs (`ai-smart-model`, `ai-smart-base-url`,
  `ai-smart-api-format`, `ai-smart-api-key`, `ai-smart-response-format`,
  `ai-smart-reasoning-effort`, `ai-smart-anthropic-effort-support`,
  `ai-smart-anthropic-structured-output-support`,
  `smart-model-context-tokens`, `smart-request-shape`,
  `smart-tool-max-requests`, `smart-tool-max-rounds`,
  `smart-tool-loop-wall-clock-sec`, `review-routing-mode`).
- 14 confidence inputs (`ai-confidence-model`, `ai-confidence-base-url`,
  `ai-confidence-api-format`, `ai-confidence-api-key`,
  `ai-confidence-reasoning-effort`, `ai-confidence-max-tokens`,
  `ai-confidence-prompt-tokens`, `ai-confidence-model-context-tokens`,
  `ai-confidence-timeout-sec`, `ai-confidence-tokens-param`,
  `ai-confidence-isolation`, `ai-confidence-enable-for-forks`,
  `ai-confidence-anthropic-effort-support`,
  `ai-confidence-structured-output-support`).
- 5 confidence outputs (`confidence-status`, `confidence-score`,
  `confidence-risk`, `confidence-reason`, `confidence-model`).

The contract `removed:` section (v2 migration history) stays. This document
is the record of the deletion.

Two live features are untouched. `review-triage-routing` and
`review-triage-routing-mode` (#1003) stay. The availability fallback
(`ai-fallback-*`) stays.

## What changed

Contract and config layer:

- `contracts/action-v3.yml`: 42 id blocks deleted, 18 kept descriptions
  scrubbed. 145 input blocks remain (matches the 145 members in
  `scripts/docs/input-groups.json`).
- `src/config/schema.ts`: retired entries removed from the boolean,
  integer, enum, secret, and positive-integer input lists.
- `src/config/load-config.ts`: the `smart-tool-max-requests` bound, the
  smart and specialist inherit chains, and the retired effort inputs are
  removed from `REASONING_EFFORT_INPUTS`.
- `src/config/repository-config.ts`: one comment now names only
  `primary-tool-max-requests`.
- `scripts/docs/input-groups.json`: the routing group is renamed to
  "Primary lane & Anthropic assertions" with its 10 surviving members.
  13 groups, 145 members. The JSON stays valid. The generator test passes
  only after the coordinator regenerates `docs/inputs.md`.

Consumers:

- `src/precheck/fingerprint.ts`: retired keys removed from all four key
  lists, the confidence gate block removed, and the dead
  `scorerSemanticActionVersion` export removed.
- `src/run/env.ts`: `AI_SMART_RETRIES` removed from `AMBIENT_KEYS`.
- `src/run/summary.ts`: the smart summary row, the smart context line, and
  the confidence row are removed. `SummaryInput.smartHarness` stays
  optional because the engine still passes the always-null record.
- `src/run/entrypoints.ts`: the dead `CONFIDENCE_*` projections in
  `publishEnvFromReview` are removed. The `publishInputFromEnv` confidence
  block stays; it reads env strings and belongs to the publish lane (see
  below).
- `src/gates/env.ts`: retired entries removed from
  `SPECIALIST_GATE_ENV_KEYS`. The export stays: `src/gates/index.ts`,
  `tests-v3/gates.test.ts`, and `tests-v3/inference-governor.test.ts` still
  import it. `AI_SMART_API_KEY` stays in `CI_GATE_FORBIDDEN_KEYS` on
  purpose: a forbidden-key list is a fail-closed boundary, and removing an
  entry weakens it.
- `src/tools/budget.ts`: the `SMART_TOOL_MAX_REQUESTS` override branch is
  removed. `PRIMARY_TOOL_MAX_REQUESTS` is now the only tier override. The
  specialist-lead size signal and `TOOL_BUDGET_REQUESTS_PER_LEAD` are
  removed. The `ToolBudgetTier` union keeps `smart` and `escalated`
  because the vocabulary is documented in files owned by other lanes.
- `src/tools/coverage.ts`: `loadSpecialistLeadRefs` and its now-dead
  `excerptOf` helper are removed.
- `src/corpus/budgets.ts`: the smart tier is removed from
  `resolveTierBudgets`. The result type is now
  `{ primary, fallback }`. The engine does not pass
  `smartModelContextTokens` and does not read `budgets.smart`, so the cut
  is safe.
- `src/publish/outputs.ts`: the five confidence output ids, the
  `confidenceAssignments` boundary, the `ReviewStepOutputs` confidence
  fields, and the step-summary confidence row are removed.
  `publishedConfidenceReason` stays exported because `src/publish/publish.ts`
  still calls it.

Workflows:

- `.github/workflows/ai-pr-review.yaml`: retired inputs and the orphaned
  #1447 confidence comment are removed.
- `.github/workflows/ai-pr-review-fork.yaml`: the review step loses the
  smart inputs and the stale policy comment. The configuration pre-flight
  no longer requires the retired `FORK_SMART_MODEL`/`FORK_SMART_FORMAT`
  pins. The guard still fails loudly on the primary pins, `LITELLM_URL`,
  and `FORK_LITELLM_API_KEY`.

## Fingerprint rotation: release-note item

The `src/precheck/fingerprint.ts` key-list edits rotate every cached
selection signature once. After this lands, the first push to each
installation gets one fresh review even when the diff is unchanged. This
is deliberate and one-time. It must appear in the release notes.

## Regeneration owed (coordinator, single slot)

These files are generated and were never hand-edited:

1. `.v3-generated/contract.generated.ts` (drives `RuntimeConfig` and
   `isRuntimeConfig`).
2. `action.yml`.
3. `docs/inputs.md` via `node scripts/generate-inputs-doc.mjs`.

Until regeneration, these staleness tests fail by design: the freshness
tests in `tests-v3/action-yml.test.ts` and `tests-v3/docs-lint.test.ts`.
After regeneration they pass again. The regenerated `types.ts` and
`isRuntimeConfig` derive from the generated contract, so they need no
manual edit.

## Known intermediate states (other lanes own these)

Typecheck will fail until the publication lane (map prereq D) lands. These
are expected, not slice bugs:

- `src/engine/review.ts` still assigns the five confidence fields
  (`confidenceStatus: ""` and friends near line 2011) to a
  `ReviewStepOutputs` literal. The interface no longer has them. Map D1
  removes these engine result fields. `src/engine/review.ts` is not in
  this slice.
- `src/publish/publish.ts` is mid-edit in the other session (confidence
  carry at the publish seam). It reads env strings and its own input
  types, not the deleted outputs fields.
- `src/controller/publication-envelope.ts` confidence carry is map D1 and
  explicitly out of this slice.

The C lane's module deletions broke five test files that still import the
deleted modules. The C lane owns these fixes; this slice did not touch them:

- `tests-v3/model-identity.test.ts` and `tests-v3/request.test.ts`: import
  `runConfidenceScorer` from the deleted `src/confidence/scorer.js`, and
  `resolveConfidenceProfile`/`resolveSpecialistProfiles`, which
  `src/routing/tiers.ts` no longer exports.
- `tests-v3/qualification-dataflow.test.ts` and
  `tests-v3/classification.test.ts`: import
  `classificationFromArtifact`/`selectSpecialistRoles` from the deleted
  `src/classification/role-selection.js`.
- `tests-v3/tool-budget-marker.test.ts`: the #1073 block passes
  `confidenceStatus`/`confidenceScore` to `buildRunMetadataMarker`, but the
  C lane removed those fields from `src/metadata/markers.ts` (83 lines).
  The block is dead coverage; the C lane deletes it. This slice removed one
  dead pointer comment in that file.

Deferred with the corpus slot:

- `src/run/stages.ts` still reads `CORPUS_DIFF_SECTION_SMART_ARTIFACT`
  (line 782) and `specialistLeadsPresent` (line 755). `src/corpus/assemble.ts`
  keeps both slots until that file changes. The assemble smart-slot tests
  in `tests-v3/corpus.test.ts` and the `specialistLeadsPresent: null`
  fixtures in the other corpus tests stay for the same reason.

Mid-refactor by the other session:

- `tests-v3/tools-loop.test.ts` has a dangling import
  (`from "../src/tools/loop-limits.js";import {...`) from the
  `harness.ts` to `loop-limits.ts` move. The strip check cannot run on it.
  This slice only changed one comment line in that file.

## Remaining references owned by other lanes

Found by a full-tree sweep of all 42 ids plus camelCase and env-name
variants. Left in place because another lane owns the file or the behavior:

- `tests-v3/run.test.ts`: smart-escalation fixtures (~69 matches). Engine
  lane. The committed engine no longer escalates to smart.
- `tests-v3/entrypoints.test.ts`: the #1455 standalone-publish confidence
  artifact tests. Publish lane.
- `src/prompt/system-prompt.ts`, `src/run/stages.ts`,
  `src/corpus/assemble.ts`: specialist-leads presence reads. The C lane
  deleted `src/specialists/`, so nothing writes
  `specialist-leads-present.txt` anymore; the reads are dead but harmless.
  The corpus-slot cleanup owns their removal (see the deferred corpus slot).
- `src/tools/loop.ts`, `src/tools/loop-limits.ts`: the smart tier key in
  loop-limit derivation. Tools refactor lane.
- `src/enforcement/evidence-receipts.ts`: a comment naming the smart corpus
  section. Enforcement lane.
- Python eval tooling: `scripts/confidence_bridge.py`,
  `scripts/confidence_calibration.py`,
  `scripts/confidence_dogfood_evidence.py`, `scripts/eval_harness.py`,
  `scripts/eval_lanes.py`, and their tests
  (`tests/test_confidence_calibration.py`,
  `tests/test_confidence_dogfood_evidence.py`,
  `tests/test_eval_harness_*.py`, `tests/test_eval_lanes.py`). These are
  auxiliary tooling, not the shipped action. The map does not assign them.

During the slice the other lane cleaned `tests-v3/fail-gate.test.ts` (53
lines) and `tests-v3/inference-governor.test.ts` of their confidence
coverage, and deleted `src/routing/escalation.ts` outright. A re-sweep shows
zero remaining references in those files.

The seven map-F test files are deleted: `routing.test.ts`,
`confidence.test.ts`, `run-confidence.test.ts`, `confidence-evidence.test.ts`,
`action-confidence-gate.test.ts`, `specialists.test.ts`,
`specialists-gate.test.ts`. `reviewer-routing-config.test.ts` and
`review-triage-routing.test.ts` stay because triage is live.

Test files adjusted for this slice: `config.test.ts` (four confidence
tests deleted, retired fixtures removed), `precheck.test.ts` (seven
confidence fingerprint tests deleted, key lists trimmed),
`budget.test.ts`, `corpus.test.ts`, `run-env.test.ts`, `outputs.test.ts`
(#1230 confidence-row block deleted), `action-yml.test.ts`,
`repository-config.test.ts`, `review-triage.test.ts` (one fixture key),
`tool-budget-marker.test.ts` (one dead pointer comment),
`tests/test_dogfood_workflow.py`, `tests/test_fork_review_workflow.py`.

## Verification record

Commands run in the worktree, 2026-12-14:

- Strip syntax check (`stripTypeScriptTypes` + `node --check`) on the 23
  edited TypeScript files: 22 pass. `tools-loop.test.ts` could not be
  checked because of the other session's dangling import described above.
  `run.test.ts` and `entrypoints.test.ts` were also checked through temp
  copies with their parameter properties neutralized (pass).
  `precheck.test.ts` was re-checked after removing a dead confidence import
  (pass).
- YAML parse: both workflows and the contract pass.
- JSON parse: `scripts/docs/input-groups.json` passes.
- `py_compile`: both edited Python test files pass.

No full-suite run was started, per the standing directive. The coordinator
owns the single validation job. Expected failures until regeneration and
the publication lane land: the staleness tests named above, and the
typecheck errors named above.