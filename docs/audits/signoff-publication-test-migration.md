# Signoff publication test migration — the publish contract after the splice

Dated triage of the 93 failing publication tests after the signoff splice
replaced the scalar-gate publish contract with a recorded-disposition contract.
The engine-side failures (`tests-v3/engine.test.ts`, 25 cases) are triaged in
`docs/audits/signoff-engine-regressions.md` and are out of scope here.

## Scope and receipts

Failure receipts (spec reporter, compiled `.test-build` at Dec 14 11:19):

- `/private/var/folders/jh/4ss4bk3x1zgd8ff7nm_j4r0c0000gn/T/opencode/publish-spec-1.txt`
- `/private/var/folders/jh/4ss4bk3x1zgd8ff7nm_j4r0c0000gn/T/opencode/publish-spec-entry.txt`

Unique failing test names: 79 in the publish suite, 14 in the entrypoint suite.
Distribution by file:

| File | Failures | Disposition |
|---|---|---|
| `tests-v3/publish.test.ts` | 75 | migrated + deleted (below) |
| `tests-v3/entrypoints.test.ts` | 14 | migrated |
| `tests-v3/publish-body-bound.test.ts` | 2 | migrated |
| `tests-v3/action-publish-status.test.ts` | 2 | migrated |
| `tests-v3/publish-gitlab.test.ts` | 0 | no edits |
| `tests-v3/publication-envelope.test.ts` | 0 | no edits |

Owned files per the task contract: the six above plus new focused test files.
No file under `src/` was edited. All edits are uncommitted.

## Root cause — one contract change, four surfaces

The splice moved every publication decision onto ONE recorded disposition.

1. **Disposition authority.** The native event and the recommendation line
   come solely from the run's recorded disposition
   (`final-disposition.json`, computed by `computeFinalDisposition` in
   `src/disposition/final.ts`). Without a parseable record, the native verdict
   modes (`review_verdict`, `review_blockers`) refuse to publish
   (`src/publish/publish.ts:2061-2068`, `src/run/entrypoints.ts:1139-1144`).
   The legacy scalars (`partialCoverage`, `coverageUnknown`, `requiredChecks`,
   `incompleteReason`, `degradedGateBypass`, `derivedObligationState`,
   `requiredEvidenceState`) affect only marker/body disclosures and
   cleanup-completeness, never the event.
2. **Coverage withholding (#1447) retired at the publish boundary.** The
   engine's disposition computation no longer maps partial or unknown tool
   coverage to material evidence. Evidence comes only from
   `mandatory_requirement_unresolved`, `unverified_blocking_claim`, and
   `required_ci_failing` (`src/engine/review.ts:2399-2410`). Coverage is
   disclosure-only. Withholding now rides the disposition's material evidence.
3. **Fresh-read diff fallback (#1520) retired.** The run-dir `pr.diff` is the
   only source of inline anchors (`src/run/entrypoints.ts`, `buildPublishApi`
   and `publishWithOutcome`). A fresh forge read could anchor a comment on
   content this run never reviewed.
4. **Workspace snapshot authority.** The engine requires a verified git
   workspace snapshot before any model call (signoff authority,
   `src/engine/review-snapshot.ts`). Tests that passed an empty `mkdtemp` dir
   got `review snapshot refused (commit_not_found)`, the model never ran, and
   the `on-model-failure` contract default (`notice`) published the fixed
   request_changes notice instead.

## Decisions and counts

Every previously failing test was handled. Three decision classes:

### Migrated to explicit disposition fixtures: 74 tests

Each migrated test builds its record through `computeFinalDisposition` (or a
helper that wraps it) instead of relying on scalar reconstruction:

- `publish.test.ts` (56): the `recordedDisposition` helper (defaults: certified
  clean approval) feeds the #1161, #762, #1581, #1941, #1093 (incl. Forgejo
  integration), #1101, #1144, #1176, #1518, #1249, #1505-blocking, exact-head,
  cleanup-listing, degraded, sticky-summary, and complete-clean-replacement
  families. The `runIntegrationCleanupScenario` and `runTokenCleanupScenario`
  helpers both carry a final disposition.
- `entrypoints.test.ts` (14): a new `writeDispositionArtifact` helper writes
  `final-disposition.json` as `{...disposition, reviewedHeadSha: head}`, the
  exact shape the engine writes (`src/engine/review.ts:2433`). Input-level
  coverage assertions (run-dir-is-authoritative) are kept; publish assertions
  moved to the current INCOMPLETE clause wording.
- `publish-body-bound.test.ts` (2): the #1554 fallback-body family through a
  `recordedRequestChangesDisposition()` helper.
- `action-publish-status.test.ts` (2): the #1257 pair now uses a real git repo
  fixture with actual base/head commit SHAs (`initWorkspaceRepo`), a
  parameterized GitHub mock pinned to those SHAs, the terminal-shaped verdict
  body (`decision`/`summary`/`findings`/`unknowns`/`priorFindingChecks`), and
  `realpathSync` workspace roots (git refuses symlinked roots on macOS).

### Deleted: 19 tests protecting retired behaviour

Each deletion sits next to a pointer comment explaining the retirement:

- 8 × `review_verdict` withhold loop ("withholds APPROVE as COMMENT when
  coverage is incomplete (#1447)"): the publisher no longer re-derives the
  native event from coverage scalars.
- 8 × comment-mode loop ("never headers as APPROVE"): the header is the
  recorded disposition's recommendation line; the scalar verdict no longer
  feeds it.
- 1 × "an unknown coverage state withholds approval and names BOTH possible
  causes": replaced by a disclosure test (marker `"coverage":"unknown"`, event
  follows the record).
- 1 × "#1449: a native approval cannot bypass the derived-obligation state"
  and 1 × "#1505: a native approval cannot bypass the required-evidence
  state": the publisher no longer reconstructs or withholds from the scalar
  gate states.

### Replacement tests added at the seam: 6

The invariants survive at the seam, driven by the record:

- 2 × material-unknown withhold (`review_verdict`: COMMENT with the clause
  wording, `"review_result":"partial"` marker, named cause).
- 2 × comment-mode header neutrality (INCOMPLETE wording, never APPROVE).
- 1 × coverage-unknown disclosure (marker discloses, event follows the record).
- 1 × comment-mode verdict-neutral header for a missing or invalid verdict
  (#1161 family, reworked).

### Kept as separate cases (task contract)

Refusal without a record, fork policy both ways, blockers-only advisory
output, exact-head binding at publish, ambiguous-write recovery and body-only
fallback, hostile verdict never publishing as approval, and comment-mode
header neutrality all remain separate cases. They now pass through disposition
fixtures. Two #1520 tests were re-scoped to pin the RETIRED fallback: without
a run-dir `pr.diff`, no platform builds inline anchors and the seam's
`diffProvider` is never consulted for anchors.

## Production defects and observations

No new hard defects found. One observation and one cross-reference:

- **O-1 (observation): `evaluateApprovalGuardrails` is dead code.**
  `src/publish/publish.ts:1770` exports it, but no production caller remains;
  only tests call it. The comment at `src/enforcement/enforce.ts:349-352`
  still claims the publish boundary uses it to withhold a trusted approval.
  In the current slice the obligation fold does not run at all
  (`src/engine/review.ts:2435-2439`), so derived-obligation and
  required-evidence states cannot arise and the guarantee is vacuous rather
  than broken. Proposed fix: delete the export and the stale comment, or wire
  the guardrail back into the publish boundary if the obligation fold returns.
- **Cross-reference: flag #0** in `docs/audits/signoff-engine-regressions.md`
  (abort-listener leak, `src/runtime/subprocess.ts:391-397`). One engine test
  stays red until it is fixed.

Resolved candidates, recorded so nobody re-investigates them:

- `reviewedHeadSha` binding: fixed. `src/engine/review.ts:2433` writes the
  disposition with `reviewedHeadSha: headSha`.
- `verdictBearing` / `approvalScopeAllowed` (`src/engine/review.ts:2427-2428`):
  intentional and documented. The certification allowlist comment (2411-2415)
  explains that only `review_verdict` certifies approval, and the fork check
  fails closed on unknown fork state.
- Fresh-read fallback removal in `buildPublishApi`/`publishWithOutcome`:
  intentional, documented in the diff ("Without the reviewed diff, there is
  no source for inline anchors").

## Behaviour change to flag (not a test bend)

#1447 coverage withholding is gone from the publish boundary, and the engine
no longer feeds tool coverage into the disposition's material evidence. A run
with partial tool coverage and no other material evidence now gets a certified
APPROVE with a partial-coverage disclosure. If the product intent is that a
coverage gap withholds approval, the fix belongs in the engine's evidence
inputs (`src/engine/review.ts:2399-2410`), not the publish boundary. Flagged
for the product owner; no test was bent to force the old behaviour.

## Out-of-ownership report

`tests-v3/action-rereview-comment.test.ts` has 3 failures with the same
git-workspace root cause (empty tmpdir → snapshot refused → notice path). The
file is outside this task's owned files. Report only; the fix is the same
`initWorkspaceRepo`-style fixture used in `action-publish-status.test.ts`.

## Verification status and handoff

The edited tests are NOT run-verified: this task forbade compile, build, and
npm. Verification performed:

- Syntax check via `node:module` `stripTypeScriptTypes` on all four edited
  files (a temp copy neutralized only the pre-existing parameter property at
  `tests-v3/entrypoints.test.ts:299`; the repo file is untouched).
- Reproduction against the compiled `.test-build` confirmed src was current
  at build time. The build does NOT contain the test edits below.

The coordinator must recompile before running. Exact file list:

```
node --test .test-build/tests-v3/publish.test.js \
  .test-build/tests-v3/publish-body-bound.test.js \
  .test-build/tests-v3/entrypoints.test.js \
  .test-build/tests-v3/action-publish-status.test.js
```

Optional regression checks (no failures expected, no edits made):
`publish-gitlab.test.js`, `publication-envelope.test.js`.