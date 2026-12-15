# Signoff inert-removal audit

Status: complete. This session finished the removal package the
checkpoint commit `c9093cb6` left open. The working-tree changes were
swept into commit `44b93106` ("test: triage the first full-suite
failures") by the concurrent tests-v3 session before this audit was
written; the audit file itself is the only remaining working-tree
change.

Scope: configuration and code Signoff cutover left inert. Every
removal names live consumer checked first. piece stays when
live consumer exists.

## Method

contract input id in `contracts/action-v3.yml` (inputs section
only), trace computed SCREAMING_SNAKE stage-env name (mechanical
projection in `src/run/env.ts` `stageEnvFromConfig`) and camelCase
`RuntimeConfig` field name, searched `src/` outside `src/config/`
all three forms (env name, `.field` access, bare identifier, and
`INPUT_<id>`). Hits in comments or in code paths cutover deleted
noted per input below.

Two channels count as live: a direct runtime read in `src/` outside
`src/config/`, and a config field consumed inside `src/config/` that
shapes a field consumed outside it (the `load-config` fold, the
repository-config gate). Fingerprint key-list references do not count
as runtime reads for removal decisions.

Verification this session was grep-based only. No compile, typecheck,
test run, or build was permitted. Commands and results are under
Verification below.

## Inputs removed

This session removed the eight evidence inputs. No runtime code read
them. The only references were fingerprint key lists and docs that
already said nothing reads them:

- `evidence-providers-file`
- `sarif-files`
- `sarif-max-findings`
- `evidence-provider-timeout-sec`
- `evidence-provider-max-output-bytes`
- `evidence-provider-parallelism`
- `evidence-blocker-enforcement`
- `evidence-enable-for-forks`

Removal completed in:

- `contracts/action-v3.yml`: the eight input blocks, plus four stale
  description mentions (see Code changes).
- `src/config/schema.ts`: `evidence-blocker-enforcement` and
  `evidence-enable-for-forks` from `BOOLEAN_INPUTS`; `sarif-max-findings`,
  `evidence-provider-timeout-sec`, `evidence-provider-max-output-bytes`,
  `evidence-provider-parallelism` from `INTEGER_INPUTS` and
  `POSITIVE_INTEGER_INPUTS`.
- `scripts/docs/input-groups.json`: the whole "Evidence providers" group.
- `.github/workflows/ai-pr-review-fork.yaml`: the
  `evidence-enable-for-forks: "false"` pin and its comment line. The
  main workflow had no evidence pins.
- `src/precheck/fingerprint.ts`: six `EXACT_CONFIG_KEYS` entries and
  `EVIDENCE_PROVIDERS_FILE` from `CONFIG_FILE_VARS`.

`src/config/load-config.ts` and `src/config/repository-config.ts` had
no evidence entries, so no change was needed there. Contract inputs
now number 116 (was 124).

The prior checkpoint commit `c9093cb6` removed 18 inputs, per
`git diff d51d3237 c9093cb6 -- contracts/action-v3.yml`:
`claim-falsification`, `deep-review`, `deep-review-corpus-max-bytes`,
`deep-review-max-tokens`, `deep-review-timeout-sec`,
`derived-obligations`, `image-digest-budget-sec`,
`non-blocking-finding-categories`, `npm-package-budget-sec`,
`requirement-trace`, `risk-obligations`, `tool-enable-for-forks`,
`tool-failure-enforcement`, `tool-loop-summarize`,
`tool-loop-summarize-max-tokens`, `tool-min-successful-requests`,
`tool-mode`, `tool-turn-timeout-sec`.

Neither session added `removed:` entries to the contract for these.
That matches the checkpoint precedent. The historical v2 mapping stays
in `docs/v3-migration.md`.

## Inputs kept, live consumer

Kept per the package directive (merge-gate, loop limits, availability
fallback, verdict-policy, fork policy):

- `tool-max-requests` and `primary-tool-max-requests`: live at
  `resolveToolMaxRequests` (`src/tools/budget.ts`), called by the
  engine (`src/engine/review.ts:1666`).
- `tool-max-response-bytes`: live at `src/engine/review.ts:1574`
  (dispatcher `ctx.maxResponseBytes`) and `:1671` (loop budget
  `maxToolResultBytes`), both from `loopContextLimits`. See Tool-result
  cap below.
- `verdict-policy`: read at `src/engine/review.ts:1965` and folded into
  the strict-policy seam.
- availability fallback inputs (`ai-fallback-*`), merge-gate inputs
  (`fail-on-request-changes`, `fail-on-degraded-review`,
  `ci-status-check`), fork-policy inputs (`approve-forks`,
  `linear-enable-for-forks`): kept per directive.

Kept by directive, flagged for coordinator:

- `validate-required-checks` and `required-check-validation-mode`:
  zero direct reads found. The engine never runs the required-check
  fold; it writes `required_checks: "none"` and
  `required_check_fold_status: "none"` (`src/engine/review.ts:2023-24`,
  a "reported migration gap"). They are merge-gate inputs on the keep
  list, and `docs/required-checks.md` still documents the mode, so
  they stay. A coordinator decision is needed if the fold never returns.
- `review-triage` and `review-triage-routing-mode`: only read in
  fingerprint lines (`src/precheck/fingerprint.ts:327-333`). No
  producer on path (`src/engine/review.ts:2060` writes an empty
  `reviewTriageDecision`). Kept because the knob-deletion map
  (`docs/audits/signoff-knob-deletion-map.md`) said never part of
  deletion.

Kept with live consumers found this session:

- `allowed-source-hosts-mode`: folded into `allowedSourceHosts` at
  `src/config/load-config.ts:160`, consumed at runtime
  (`src/run/stages.ts` host parsing, `src/engine/review.ts:1573`).
- `allow-repo-policy-overrides`: gates repository-config policy
  overrides in `applyRepositoryConfigValues`
  (`src/config/repository-config.ts:290`), called by the engine.

## Files deleted

This session:

- `src/enforcement/requirement-coverage.ts`: the #624 coverage fold.
  Its only callers were the deleted fixture module. Live requirement
  decisions now run through `src/requirements/verdict-contract.ts`
  (prompt rules and verdict schema) and the review boundary
  (`src/disposition/review-boundary.ts`). `isConcreteCoverageEvidence`
  and `EVIDENCE_KINDS` moved into `src/enforcement/requirement-trace.ts`
  because the trace fold calls the predicate at runtime.
- `src/enforcement/fixture.ts`: orphaned fixture CLI. `src/index.ts`
  never wired an `enforcement-fixture` mode.
- `src/evidence/providers.ts`, `src/evidence/negative-evidence.ts`,
  `src/enforcement/negative-evidence.ts`: the whole negative-evidence
  chain. The checkpoint removed the phase that produced its inputs, and
  the chain had zero `src/` consumers. The `negative_evidence?`
  artifact field in `src/enforcement/artifact.ts` went with it; nothing
  ever set it.
- `src/evidence/index.ts`: barrel that re-exported only the deleted
  lanes. `src/evidence/pyjson.ts` stays; four live consumers import it
  directly.

Prior checkpoint deletions, for the record: `src/context/image-transport.ts`,
`src/context/npm-package-transport.ts`, `src/evidence/orchestrate.ts`,
`src/evidence/sarif.ts`, `src/precheck/selection.ts`.

## Code changes

- `contracts/action-v3.yml`: removed the eight evidence inputs.
  Scrubbed stale mentions from the `fail-on-request-changes`,
  `fail-on-degraded-review`, `verdict-policy`, and
  `allow-repo-policy-overrides` descriptions (no more "evidence
  blocker", "blocking categories", or "evidence enforcement" wording).
  Fixed four tool-loop descriptions that referenced the removed
  `tool-mode` input (`tool-loop-wall-clock-sec`, `tool-max-requests`,
  `tool-max-rounds`, `tool-max-tokens-per-turn`).
- `src/tools/budget.ts`: removed the orphaned #1629 low-risk envelope
  (`LOW_RISK_BUDGET_*` constants, `LOW_RISK_BUDGET_KINDS`,
  `LowRiskBudgetSignal`, `lowRiskToolBudgetCap`, `LowRiskBudgetBasis`)
  and `toolBudgetSizeFromArtifacts`. Both had zero `src/` callers; the
  engine calls `resolveToolMaxRequests` without a size argument.
  `resolveToolMaxRequests`, `sizeScaledToolBudget`, the tier defaults,
  and `ToolBudgetSizeInput` stay: they are the live resolver and its
  documented derivation path.
- `src/model/conversation.ts`: removed `dedupeVerdictCorpus` and
  `VERDICT_DEDUP_NOTICE`. Zero `src/` callers; the verdict turn
  replaces history with `VERDICT_USER_INSTRUCTION` instead. The audit
  snapshot `docs/audits/signoff-context-loop.md` still claims a
  closing-recovery caller; that claim predates the checkpoint and is
  stale. `VERDICT_USER_INSTRUCTION` stays (live at
  `src/model/conversation.ts` and imported by tests).
- `src/enforcement/requirement-trace.ts`: received the moved predicate
  and fixed two stale comments that pointed at the deleted module.
- `src/enforcement/artifact.ts`: removed the `negative_evidence?` field.
- `src/runtime/subprocess.ts`: removed the comment describing the
  deleted evidence-provider command shape.

Tool-result cap (package item 4): already wired by the checkpoint. The
engine feeds both the dispatcher (`src/engine/review.ts:1574`) and the
loop budget (`src/engine/review.ts:1671`) from
`tool-max-response-bytes` via `loopContextLimits`. `TOOL_RESULT_MAX_BYTES
= 8000` (`src/model/conversation.ts:405`) stays as the `addToolResult`
and review-loop fallback default only. `tests-v3/conversation.test.ts`
still pins that default; the tests-v3 session owns the decision.

## Docs updated

- `docs/context-and-evidence.md`: rewrote the requirement-coverage
  passage (the live surface is the verdict contract plus the review
  boundary; the concrete-evidence predicate now lives in
  `requirement-trace.ts`), and updated "Evidence providers (removed)":
  the inputs are gone from the contract, not merely unread.
- `docs/opt-in-features.md`: checked. No stale evidence or coverage
  passages; the removed-feature sections already match reality. No
  change.
- `docs/architecture/code-map.md`: reduced the `src/evidence/` bullet
  to `pyjson.ts` plus a removal note; removed the
  `requirement-coverage.ts`, `fixture.ts`, and `negative-evidence.ts`
  clauses from the enforcement paragraph; removed the evidence-provider
  mentions from the runtime bullet; corrected the low-risk envelope
  status ("removed", not "unwired").
- `docs/repository-config.md`: reconciled the repo-configurable table
  with the contract (27 current keys; removed twelve dead rows from
  both sessions, added the missing `equivalent-paths*`,
  `syntax-context*` rows), removed the `evidence-providers-file`
  example, and fixed the repo-policy list to the six current keys.
- `docs/architecture/operator-config-and-adoption.md`: removed
  `tool-mode` and `evidence-providers-file` from the marking-example
  row. The test-description row stays: the tests still pass deleted
  keys and expect them ignored.
- `docs/telemetry.md`: low-risk envelope status corrected to "removed".
- `docs/inputs.md`, `action.yml`, `.v3-generated/*`: generated assets,
  not hand-edited. Regeneration pending.

## Passages left for coordinator

- Dead `assembleCorpus` (`src/run/stages.ts:595-723`): zero `src/`
  callers, and it reads `env.TOOL_MODE` at `:606`, which nothing sets
  anymore. Deleting it also removes the last `TOOL_MODE` reader beside
  `src/run/summary.ts:49`.
- `src/gates/env.ts:139-146`: stale child-env allowlist entries
  `DEEP_REVIEW`, `DEEP_REVIEW_TIMEOUT_SEC`, `DEEP_REVIEW_MAX_TOKENS`,
  `DEEP_REVIEW_CORPUS_MAX_BYTES`, `DEEP_REVIEW_EXECUTION`,
  `SPECIALISTS_SECTION_MAX_BYTES`, `MAX_CORPUS`.
- `src/run/entrypoints.ts:342` and the `:990` comment mention
  `TOOL_MODE`/`REVIEW_ROUTE` as historical examples. Comments only.
- `src/requirements/verdict-contract.ts`: `buildVerdictContract` and
  `validateVerdictRequirementContract` have no `src/` callers. The
  prompt-layer exports (`REQUIREMENT_DECISION_ROW_RULE`,
  `buildRunVerdictSchema`, `buildRunVerdictOutputFormat`) are live.
  Not touched; flagging in case a follow-up package trims them.
- tests-v3 files importing deleted modules, for the tests-v3 session:
  `enforcement-fixture.test.ts`, `requirement-coverage.test.ts`,
  `golden-replay.test.ts`, `enforcement.test.ts`, `evidence.test.ts`,
  `negative-evidence.test.ts` (deleted modules), `budget.test.ts` and
  `classification.test.ts` (low-risk envelope,
  `toolBudgetSizeFromArtifacts`), `conversation.test.ts`
  (`dedupeVerdictCorpus`), `run-summary.test.ts` (`TOOL_MODE`).
  Breakage from these deletions is expected. Verified against HEAD
  `44b93106` by grep.

## Verification

grep-based only, this session, no compile or test runs permitted:

- `grep -rn "evidence/providers|evidence/negative-evidence|evidence/index|enforcement/negative-evidence|enforcement/fixture|enforcement/requirement-coverage" src/`
  → no hits after deletion.
- `grep -rn "evidence|sarif" src/config/` → no hits.
- Contract input count: 116 (`awk '/^inputs:/,/^outputs:/' contracts/action-v3.yml | grep -c "^  - id:"`).
- `grep -rn "evidence-provider|sarif|evidence-enable|evidence-blocker" .github/workflows/` → no hits.
- `grep -n "LOW_RISK|lowRisk|toolBudgetSizeFromArtifacts" src/tools/budget.ts` → no hits after removal.
- `grep -n "dedupeVerdictCorpus|VERDICT_DEDUP_NOTICE" src/model/conversation.ts` → no hits after removal.
- Contract YAML was not parsed this session (no build permitted). The
  regeneration step validates it.

## Regeneration needed

`action.yml`, `docs/inputs.md`, and `.v3-generated/*` generated assets.
not hand-edited here. Regenerate updated contract
before next build.