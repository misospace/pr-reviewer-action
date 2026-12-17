# Downstream consumer compatibility: explicit unavailable/non-model (#1994 workstream 3)

Read-only audit of the two consumers of the published review surface, against the v4
signoff rule that capability failures emit an explicit unavailable/non-model
disposition instead of a degraded `request_changes`.

Audited at: Dispatch `62171ddd` (0.5.78), Courier `425bfe9` (0.1.30), producer
`signoff-runtime` at `45d121d0`. No downstream edits.

## Verdict

COMPATIBLE, conditional on two producer invariants that the current code already holds:

1. `unavailable` dispositions land as native **COMMENT**, never REQUEST_CHANGES
   (`src/disposition/final.ts` complete event mapping; `reviewResultFromDisposition`
   maps `unavailable` -> `partial`).
2. Any published anchored `review-handoff/v1` block carries a **non-empty**
   `verdict` string even on unavailable runs. Observed live during this audit:
   the notice/settle paths now emit the explicit `unavailable` verdict word
   (`src/engine/review.ts` WIP at this worktree, 2026-12-16) rather than the
   legacy `request_changes` notice, and engine tests pin
   `outputs.verdict === "unavailable"` with `review_result: partial`. The word
   stays a non-empty string, so both consumer parsers still accept it.

## Dispatch (`joryirving/dispatch`)

- `src/lib/pr-followup-ingestion.ts`: PR-fix work is queued only on native
  `CHANGES_REQUESTED`. A COMMENT-borne unavailable notice never enqueues; the
  `reviewLane` "CHANGES_REQUESTED -> fix lane, full stop" rule is only reached
  for that state.
- `src/lib/github-prs.ts` (#1833 withhold): only a `CHANGES_REQUESTED` aggregate
  can be withheld by a machine envelope, so an unavailable COMMENT needs no
  envelope to be inert.
- `src/lib/reviewer-observation.ts` `parseReviewerHandoff`: requires
  `verdict`/`review_id`/`head_sha` non-empty strings and `review_result`/
  `required_checks` present strings. The verdict VOCABULARY is not checked —
  `unavailable`/`incomplete` tokens parse fine. Actionability depends only on
  items/obligations, so unavailable + zero items = current-head hold.
  - Risk: a handoff block with EMPTY `verdict` is refused (`code: fields`) ->
    authority `malformed`, decides nothing, and it never falls back to the
    legacy marker. On a COMMENT run that is harmless; on a hypothetical
    mislanded REQUEST_CHANGES it fails open to pre-#1833 prose gating (fix
    lane). This is why invariant 2 matters.
- Legacy telemetry marker: `review_result` `partial`/`clean` are hold values
  (`LEGACY_HOLD_RESULTS`); `unavailable` -> `partial`, so the marker path is a
  hold. Compatible.
- `classifyReviewCheckFailure` (reviewer-job check names): operational regexes
  include `review (could not run|unavailable)`, `degraded`,
  `(publication|submission) failed`, provider/quota/network signatures. The
  current wording ("REVIEW UNAVAILABLE — no review conclusion could be
  certified") matches. Caution: future failure-wording drift could fall to
  `indeterminate` (defer-and-audit; never misfiled as PR-owned work). Keep the
  keywords in notice text.

## Courier (`misospace/courier`)

- `internal/reviewhandoff/handoff.go` `Parse`: same non-empty `Verdict`
  requirement (`ErrShape`); the verdict VALUE is never inspected. Severity
  vocabulary and shape limits mirror the producer.
- `internal/github/observer.go` `ReviewHandoff` + `internal/controller/secure_launcher.go`:
  ANY handoff failure degrades to "no structured fix input" — the fix-pr launch
  keeps its unstructured goal. A trusted-author body failing validation is
  logged as a producer defect at default verbosity (noisy if invariant 2
  breaks, never blocking).
- Zero-item handoff renders into the coordinator goal as an empty envelope —
  harmless, nothing to fix.
- Fix launching is CHANGES_REQUESTED-driven, so a COMMENT unavailable never
  launches a fix run.

## Residual watch items (no action needed today)

- Keep invariant 1 (unavailable -> COMMENT) inside the disposition decision
  table; both consumers' safety rests on it.
- Keep invariant 2 (non-empty handoff verdict); a producer bug here turns every
  Courier fix-pr read into a validation-failure log line and silently disables
  the Dispatch #1833 hold on a mislanded REQUEST_CHANGES.
- Keep failure-wording keywords (`review unavailable`, `degraded`,
  `publication failed`) stable or extend Dispatch patterns in step.
