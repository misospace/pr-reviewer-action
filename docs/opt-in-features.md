# Opt-in features

The features below default to `false`. None change verdict policy on their own; each adds context or coverage for the final reviewer to use, and fails soft on error. Sections marked as removed describe features the v4 cutover deleted. The inert-removal cleanup also deleted their contract inputs, so there is nothing left to configure.

## `claim-falsification`

The v4 cutover removed the claims pre-pass (`src/claims/`): the quantified-claim
extraction call is gone, `claim-falsification.json`/`.md` are not written,
and the `claim-falsification` input was removed from the contract. The core
reviewer still investigates the claims a PR makes, without that additional
extraction call. The former description of the pre-pass, its artifacts, and
the `CLAIM_FALSIFICATION_*` knobs is preserved in git history.
## `derived-obligations`

The v4 cutover removed the derived lane (`src/derived/`): no derivation call runs,
no derived-obligation rows exist, `derived-obligation-state.json` is not
written, and the `derived-obligations` input was removed from the contract. The
bundle's `derived_obligation_state` field survives in the contract and
publishes `null` on current runs (see
[`review-bundle.md`](review-bundle.md)). The former description of the
derivation call, corpus section, and coverage enforcement is preserved in
git history.
## `risk-obligations`

The v4 cutover removed the risk lane (`src/risk/`): no deterministic risk scan
runs, no risk obligations are raised, and the `risk-obligations` input was
removed from the contract. The former description of the risk-evidence obligation
contract and its enforcement semantics is preserved in git history.
## `requirement-trace`

The v4 cutover removed the requirement-trace machinery: no trace rows are recorded,
no repair pass runs, and the `requirement-trace` input was removed from the
contract. The `src/enforcement/requirement-trace.ts` module survives only as
helpers (changed-subject text, and the prompt layer's group-size constants);
the disposition layer's trace-related evidence classes have no producer on
current runs. The former description of trace scope, proof domains, umbrella
narrowing, and the repair-pass knobs is preserved in git history.
## `equivalent-paths`

**What it does:** a bounded, deterministic (no model) detector over the
diff's already-extracted change anchors (`src/context/equivalent-paths.ts`).
For groups of changed files that implement the same behavior through
different code paths (parallel validators, duplicate guards, alternative
dispatch tables), it renders an "Equivalent paths to compare" section and
writes the `equivalent-paths.*` run-dir artifacts from the anchors the
related-code layer already extracted.

**Enable:** `equivalent-paths: true`.

**Artifacts and knobs:** `equivalent-paths-max-bytes` (default `6000`) caps
the section's size.

**Status:** default off, experimental. The three-feature bundle it was
measured with (`claim-falsification`, `derived-obligations`,
`risk-obligations`) was removed by the v4 cutover, and their inputs are gone from
the contract, so its measurement history is historical only.
## `harness-obligations`

**What it does:** derives deterministic verification questions from what the
related-code layer already resolved — callers of edited functions (#790),
consumers of changed keys (#795), counterpart (port) pairs, and dispatch
sites for UPPER_SNAKE literals (#793). These are blast-radius review
questions the diff alone does not show. They are injected as `invariant`
ledger entries (source `harness`) in the requirement-ledger artifacts, and
the ledger's presence signal gates the system prompt's ledger-guidance
fragment. No separate reviewer surface is added.

**Enable:** `harness-obligations: true` (workflow input only).

**Artifacts and knobs:** no dedicated artifact file — the obligations are
ledger entries, visible in `requirement-ledger.json`/`requirement-ledger.md`.

**Status:** default off, and this one has actual measurement. A 37-PR
blind-adjudicated A/B (`evals/reports/harness-obligations/`) found no
measurable difference in findings, verdicts, or FP rate versus control, so
it stays off by default.
## Summary

Two of the original opt-in features remain: `equivalent-paths` and
`harness-obligations`. Both are off by default because no measurement has
shown them helpful as a default; `harness-obligations` has its own
blind-adjudicated A/B. They are safe to try (each fail-soft and leaves
verdict policy alone), but treat them as experiments. The v4 cutover removed the
other four (`claim-falsification`, `derived-obligations`,
`risk-obligations`, `requirement-trace`), and the inert-removal cleanup
deleted their contract inputs. They are gone from the action entirely.
