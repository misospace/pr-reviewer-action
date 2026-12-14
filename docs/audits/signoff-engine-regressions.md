# Signoff engine regression triage — `tests-v3/engine.test.ts`

Dated triage of the 25 failing `engine.test.ts` cases after the signoff splice
(terminal-verdict review loop + deterministic boundary replaced the legacy
enforcement pipeline in `src/engine/review.ts`).

## Reproduction

```
node --test --test-reporter=spec .test-build/tests-v3/engine.test.js
```

- 54 tests: 29 pass, 25 fail. Spec saved at
  `/private/var/folders/jh/4ss4bk3x1zgd8ff7nm_j4r0c0000gn/T/opencode/engine-compiled-spec.txt`.
- The compiled `.test-build` (08:03) contains the source slice
  (`head-blobs.js`, `fork-acquisition.js`, composition gate in `review.js`).
- Cross-check: a current-source run produces the identical 25-failure set, so
  the failures come from the splice, not from the source slice.

## Root cause — one mechanism, three contract changes

Every failure traces to the snapshot authority gate (`src/engine/review.ts`
1745–1845) plus two retired surfaces:

1. **Snapshot authority gate.** The engine requires a verified source snapshot
   before any model call. Identity comes from a host-proven
   `snapshotIdentity` or is composed from the trusted admission identities
   (`pre.base_sha` + reviewed head) and re-verified against the workspace's
   object database. The legacy fixtures (plain tmpdir workspace, forged
   `a…`/`b…` SHAs, no git repo) refuse the read → authority withheld →
   `handleModelFailure` with the contract default `on-model-failure: notice`
   settles a fixed `request_changes` notice with **zero model calls** and no
   legacy artifacts. This produces the `request_changes vs approve` and
   `model never reached` signatures.
2. **Terminal verdict shape.** The live loop (`runReviewLoop`) accepts
   `{decision, summary, findings, unknowns, priorFindingChecks}`. The legacy
   `verdictBody()` shape (`{verdict, review_markdown, …}`) is malformed to it:
   format recovery, then notice. Any migrated test that expects a completed
   review must serve the terminal shape.
3. **Retired artifacts.** The live path writes no `review-obligations.json`,
   no `review-obligations-candidates.json`, no `tool-harness.json`, no
   `derived-obligations.json`, and no `ai-request/ai-response.primary.json`
   (`callTier`/`producePrimaryReview` are orphaned — no callers). Tests that
   read those artifacts fail ENOENT or assert dead surfaces.

The live path's artifact set (from `runReviewStages`): `ai-output.json`,
`analysis_engine.txt`, `classification.json`, `final-disposition.json`,
`manifest-context.md`, `pr.json`, `pr.diff`, `pr-files.json`,
`re-review-evidence.*`, `repo-map.*`, `review-body.md`,
`review-coverage.json`, `review-loop-outcome.json`, `review-request.json`,
`specialists.md`, `verdict.txt`.

## Per-test disposition

Categories: **MIGRATE** = invariant preserved, fixture drift (real git fixture
+ terminal verdict shape needed). **DELETE** = solely coupled to a retired
surface; alternative coverage named.

### MIGRATE (12)

| Test (line) | Reproduced | Invariant preserved | Fix |
|---|---|---|---|
| engine runs a full review without Action-only environment (139) | `request_changes` vs `approve` | Engine completes a review with explicit sinks and no Action-only env; provenance artifact is secret-free | Real git fixture; terminal verdict; live artifact list; marker asserts fixture head |
| the engine writes nothing implicitly to process streams (155) | `request_changes` vs `approve` | Explicit sinks ⇒ zero implicit `process.stdout/stderr` writes | Real git fixture + terminal verdict; stream-spy assertions unchanged |
| the env adapter and engine produce identical structured results (675) | `request_changes` vs `approve` | `runReview` (env adapter) and `runReviewEngine` produce identical results (#1837) | Both runs on the git fixture; drop the retired harness-artifact symmetry machinery (`review-obligations-candidates.json`, fork-gate substitution) — both paths are the same code post-delegation |
| cancelling mid-flight rejects the run (724) | Missing expected rejection | Abort during an in-flight model request rejects with `/cancelled/`, no verdict surface, listener detached | Git fixture so the run actually reaches the model (the deterministic abort seam only fires once a request is in flight); terminal verdict |
| cancelling mid-flight tears the provider request down (759) | Missing expected rejection | The in-flight provider request is physically torn down (#726 r3) | Same as above |
| a completed run detaches from the caller's signal (968) | `request_changes` vs `approve` | No `abort` listener leak after completion | Git fixture + terminal verdict |
| a symlinked artifact name cannot escape the write boundary (979) | `request_changes` vs `approve` | Guarded disk mirror refuses a symlinked run-dir artifact; the in-memory bus stays authoritative | Git fixture so artifacts are actually written; sentinel assertion unchanged. `RunWorkspace.resolveArtifactPath` containment is intact in production |
| engine admission: a fresh event is admitted and the review runs (1052) | `request_changes` vs `approve` | Fresh synchronize event admits; admission identities land on the result | `admissionAdapter({headSha, baseSha})` over fixture SHAs; event/head pins = fixture head |
| engine admission: unchanged diff skips with no model spend (1089) | "the first run reached the model" false | Fingerprint skip semantics | Fixture SHAs so the first run reviews; skip assertions unchanged |
| engine admission: force rereview reviews despite a stored fingerprint (1182) | "the forced re-review reached the model" false | `ai-review` label forces a fresh review | Same wiring |
| engine admission: forceRereview projects to FORCE_REVIEW (1208) | "the forced re-review reached the model" false | `forceRereview` intent bypasses the fingerprint skip | Same wiring across all three runs |
| #1930: pending head-bound CI inert; KNOWN failure still withholds (2283) | disposition `unavailable` vs `approve` | Pending CI never becomes a material unknown; a failing CI settles `required_ci_failing` (INCOMPLETE/COMMENT); the disposition reaches the publish seam as a native APPROVE | Pin-bump git fixture; CI via the adapter's `externalChecks` observation (the live seam — `CiObservationFinal = success\|failure\|none`, pending never a verdict); `ciGate` workload kept (the engine still spawns it); publish assertions unchanged |

### DELETE (13) — retired surfaces, alternative coverage named

| Test (line) | Reproduced | Retired surface | Alternative coverage |
|---|---|---|---|
| #1380: dependency-update classification drives the claim pass end-to-end (184) | `request_changes` vs `approve` | Claim pre-pass: `claimsPrepassGate` has no production caller; the live path never runs it | The three passing unit tests in this file (548, 657, 669) keep the gate function itself covered |
| #1521: the engine result carries the obligation rows (226) | `request_changes` vs `approve` | Obligation ledger: the live result never sets `unresolvedReviewObligations` (see flag 1) | The #1505 "coverage, never a block" semantics are retired; blocking now rides `finalDisposition` (covered by `final-disposition.test.ts`, `signoff-review-boundary.test.ts`) |
| #1448: derived-obligations pre-pass runs on the primary route (298) | `request_changes` vs `approve` | Engine-side derived pre-pass: nothing writes `derived-obligations.json` on the live path | `derived-obligations.test.ts` (31 tests) covers the derivation; the prompt-side consumer (`user-message.ts` `derivedEvidenceRows`) stays dormant |
| #1448: a failing derivation renders a visible unavailable note (347) | `request_changes` vs `approve` | Same | Same |
| #1448: disabled derived-obligations records no artifact (382) | `request_changes` vs `approve` | Same | Same |
| #1448 review: the derivation is fed the complete diff (419) | `request_changes` vs `approve` | Same | Same |
| #1448 review: a clipped derivation input renders incomplete coverage (492) | `request_changes` vs `approve` | Same | Same |
| #1388: resolveReviewObligations stamps a cause on unresolved rows (554) | ENOENT `review-obligations.json` | `resolveReviewObligations` is orphaned (no callers) | `review-obligations.test.ts` pins `deriveUnresolvedCause` precedence and the folds (43 tests) |
| #1657: must_check satisfactions validated against the evidence ledger (1850) | ENOENT `tool-harness.json` | Legacy must_check ledger + native-loop harness artifact | `review-obligations.test.ts`, `signoff-review-boundary.test.ts` (29 tests); grounding is now blob-citation based — `signoff-engine.test.ts` pins out-of-range/symlink/ungrounded refusals |
| #1627: paired positive — applicability answers discharge (1903) | ENOENT `review-obligations.json` | Same ledger | Same |
| #1657: one executed acquisition cannot manufacture five satisfactions (1939) | ENOENT `review-obligations.json` | Same ledger | Same |
| #1726: the loop's upstream evidence settles its dependency rows (1968) | ENOENT `tool-harness.json` | Ledger-based dependency settlement at the engine seam | `dependency-evidence-settlement.test.ts` (47 tests) pins the #1726 replay, positive, and #1748 cases |
| #1726: the fully evidenced positive case reaches native APPROVE (2101) | ENOENT `tool-harness.json` | Same | Same |

## Production flags for the evidence worker

No functional production regression found among the 25 — every failure is
test-side contract drift. One genuine production defect surfaced in the
coordinator's post-migration validation round, plus two contract residues:

0. **Abort-listener leak in `src/runtime/subprocess.ts:391-397`** (found via
   the migrated "a completed run detaches from the caller's signal" test,
   which fails post-migration for a real reason). **FIXED** (post-audit
   round): the spawn path attached an anonymous `abort` listener to the
   caller's external signal with `{ once: true }` but never removed it on
   normal completion — `once` only self-removes after the signal actually
   fires. Every subprocess the engine launches (git plumbing: head-blobs,
   fork-acquisition, …) leaked one permanent listener onto the caller's
   signal; a clean fixture run left 6. Invariant violated: a completed run is
   fully detached from the caller's signal. Failure mode: a long-lived signal
   reused across runs/retries accumulates one listener per spawned subprocess
   (Node's 10-listener MaxListeners warning territory), and any later abort
   fires `terminateTree` against every dead handle from every prior run.
   Fix applied as proposed: the listener is a named function, a
   `detachExternalAbort` hook is assigned right after attachment, and
   `settle()` (the single convergence point, where `settled` flips) detaches
   it. The `once: true` attachment stays for the mid-flight case. Every
   `settle` path is async relative to the attachment, so the hook is always
   assigned before any settle can run; the pre-listener refusal paths
   (`refusedHandle`, already-aborted) never attach. The test is correct as
   migrated and passes once this fix is compiled.

1. **`RunReviewResult.unresolvedReviewObligations` is vestigial.** Declared
   optional (`src/engine/review.ts:341`), set to `[]` only on the
   admission-skip path (`:2427`); the live review path never sets it. The
   controller's `publication-envelope.ts` treats it as optional (carries it
   when present). Decide: populate `[]` on the live path for contract
   consistency, or retire the field and the envelope passthrough. No consumer
   requires it today, so this is not a break — but the split behavior is
   confusing.
2. **Dead legacy producers in `src/engine/review.ts`.** `producePrimaryReview`
   (:3442, no callers), `callTier` (only dead callers at :3549/:3683/:3976),
   `runSmartReview` (retired smart lane), `runFallbackEvidenceHarness` (called
   only from dead code), `resolveReviewObligations`/`persistReviewObligations`
   (orphaned), `claimsPrepassGate` (no production caller; three unit tests in
   `engine.test.ts` still exercise it). Schedule removal in the knob-deletion
   map; when `claimsPrepassGate` goes, its three unit tests go with it.

## Verification

- **Reproduction** (pre-edit state): compiled `.test-build` spec run — 54
  tests, 29 pass, 25 fail; saved spec above. The identical 25-failure set also
  reproduces against current source, attributing it to the splice.
- **Post-edit static checks** (this session ran no compile/build/npm per task
  constraint):
  - `node --test` count: 41 tests remain (54 − 13 deleted).
  - No dangling references to the deleted citation/derived/claim helpers
    (`citationRun`, `CITATION_CHECKS`, `citationLoopHandler`,
    `lodashSnapshotCommits`, `gitInit`, `diffChunk`, `DERIVE_*`).
  - No references to retired artifacts (`review-obligations*`,
    `tool-harness.json`, `derived-obligations.json`, `claim-falsification.json`)
    remain in the test file.
  - Syntax parse: `stripTypeScriptTypes` (Node module API, parse-only) passes
    on the edited file with the one pre-existing constructor parameter property
    rewritten in a temp copy (strip mode refuses non-erasable syntax; the
    project compiles via tsc regardless).
  - Kept helpers (`fixture`, `verdictBody`, `mockPlatform`, `engineDeps`,
    `request`, `admissionRequest`, `admissionAdapter`) all still have callers.
- **Not verified**: typecheck and test execution. The next build cycle must
  run `npm run test` (or `mise run test`) to confirm the migrated set; the
  compiled reproduction predates these edits.