# Authoritative final review disposition (#1656)

Every review run publishes ONE statement about what it concluded, and every
downstream surface — the human-readable recommendation line, the machine
handoff (`review-handoff/v1`), the marker's `review_result`, the review
attestation and the native review event — reads it from the same object.
There is no second authority: no downstream module may change an approve's
native event, re-derive the conclusion from raw bits, or withhold approval
through a parallel guardrail.

## Requirement Applicability

The requirement trace's investigation scope and approval materiality are separate.
For the #1863 published shape, an edit to the standards document keeps the
credential-transport requirement in investigation scope. The retained public
trace reports an unresolved row, but the original structured model response
and artifacts were not retained; it does not establish which component made
its applicability decision.

The requirement-coverage wire contract allows the reviewer to report
`not_applicable` after investigating an in-scope requirement. The trace requires
an explanation and current-head evidence provenance before settling the row;
provenance establishes evidence identity, not the truth of the reviewer's
semantic conclusion. Missing or unsupported claims remain unresolved. An
`unknown` on an in-scope runtime requirement remains material: the trace summary
feeds `traceUnresolvedMaterial` into the final disposition.

A settled applicability decision does not suppress independent findings,
material unknowns, or an objectively established violation. Do not infer
non-applicability from unchanged paths, absence of findings, or an approving
verdict. Provider-free contract tests cannot establish model reasoning quality.

## Where it lives

| Piece | Location |
|---|---|
| Types, decision table, wording, marker projection, artifact parser | `src/disposition/final.ts` |
| The engine-side evidence builder (reason-coded seam inputs) | `src/disposition/engine-evidence.ts` |
| The signoff evidence feed the engine assembles (current review path) | `src/disposition/signoff-evidence.ts` |
| The one computation site (post-validation, pre-publish) | `src/engine/review.ts` (`finalDisposition`) |
| Consumers | `src/publish/publish.ts`, `src/publish/handoff.ts`, `src/publish/attestation.ts`, `src/publish/bundle.ts`, `src/run/action.ts` |

The engine writes the object to `final-disposition.json` in the run
directory; the standalone `publish` CLI reads it back (`parseFinalDisposition`,
fail-closed) instead of re-deriving anything. Signoff changed the
missing-artifact path: a native verdict now publishes only from a recorded,
head-bound disposition, so a run directory without the artifact refuses to
publish ("Native verdict publication requires a fresh review with a recorded
disposition") — old artifacts need a fresh review. The pre-#1656 legacy
scalar derivation no longer exists.

## The closed vocabulary

- `request_changes` — an evidenced current-head blocker/major defect
  (grounded finding, evidence-provider blocker) or an objectively proven
  unmet mandatory requirement. Always native `REQUEST_CHANGES`.
- `approve` — the full objective APPROVE floor passed. Always native
  `APPROVE`. There is no uncertified approve: kind `approve` means a
  certified APPROVE, and `approvalCertified` is derived
  (`kind === "approve"`), never an independent flag.
- `incomplete` — certification withheld with no proven defect. Reasons:
  `material_unknown` (a materially relevant review question remains
  unknown/unavailable) or `approval_withheld` (the review itself completed,
  but an objective certification gate withheld the native approval: fork
  scope policy, a non-verdict-bearing surface, an unproven/unbound head).
- `unavailable` — the review failed before enough semantic assessment
  existed to certify anything (`review_failed`, `no_verdict`,
  `degraded_no_evidence`).

## The APPROVE floor

Kind `approve` requires ALL of, evaluated inside `computeFinalDisposition`:

- a meaningful semantic review actually completed (not a
  provider/transport/platform failure, not a degraded no-evidence fallback,
  no recorded zero-evidence degradation);
- exact reviewed head (`exactHead`) and a publication bound to it
  (`publicationHeadBound`; the body-only fallback remains caught by the
  attestation's `native_approval_unbound`);
- no open blocker/major finding, no evidence-provider blocker, no proven
  unmet mandatory requirement;
- no material unknown (below);
- the applicable objective gates: verdict-bearing surface, fork scope
  policy, head-bound publication.

When the review is otherwise clean but a certification gate withholds, the
disposition is `incomplete`/`approval_withheld` — the marker's
`review_result` stays `findings`/`clean` (the review itself completed) while
the native event is a COMMENT.

**Adequacy is never defined by** a tool-call count, a route/tier name, a
primary-good/fallback-bad rule, or a read-every-file requirement: the
disposition input carries no route/tier field, and a fallback lane certifies
exactly like a primary lane when the evidence it actually gathered was
adequate.

## Materiality: the reason-coded seam

Materiality never derives from the `required_checks=incomplete` bit. The
seam (`DispositionEvidence`) carries closed reason codes, WHO ruled the
materiality (`deterministic` for the objective floors, `reviewer` for the
genuinely semantic calls #1657/#1658/#1659 feed) and a bounded subject.
For a deterministic unresolved requirement the subject leads with the row's
own per-row rejection reason (the same closed code the obligation fold and
the published body render — #1822), so the record names why the requirement
stayed open, not only which one it was.

Material codes (each can withhold approval when applicable to the changed
behavior): `unread_affected_path`, `exact_head_evidence_unavailable`,
`required_ci_failing`, `upstream_source_unavailable`,
`unverified_blocking_claim`, `mandatory_requirement_unresolved`,
`investigation_unavailable`, `reviewer_declared_unknown` (#1835/#1973 —
the synthesized whole-review abstention entry and the fail-closed
unreadable sentinel; historical artifacts keep the material reading).

Advisory codes (observable, never vetoing, never independent authorities):
`proof_shape_mismatch`, `citation_allocation_failed`,
`stale_thread_bookkeeping`, `generic_scrutiny_row_missing`,
`serialization_diagnostic`, `investigation_floor_unmet`,
`investigation_partial`, `reviewer_declared_unknown` (#1973 — a genuine
reviewer declaration under a completed verdict: question-level uncertainty
stays observable and never withholds review-wide) and
`unverified_blocking_claim` (#1973 — a blocker/major claim the verification
boundary discarded as unchecked, under the reviewer's own completed
`approve`). These two codes are the deliberate dual-role members of both
closed sets: each has one documented material reading and one documented
advisory reading, and `parseFinalDisposition` still refuses any other
cross-pairing.
 These are SEAM vocabulary: the engine feeds
`investigation_floor_unmet` (the configured min-successful CALL-COUNT floor —
a count never defines adequacy), `generic_scrutiny_row_missing` and
`investigation_partial` (#1657/#1659 row metadata, and since #1636 a #810 budget stop that left changed files unread — only an unusable execution stop stays material `investigation_unavailable`), and `stale_thread_bookkeeping`
(#1645: the settlement-time reconciliation of carried review threads reported
`incomplete`, i.e. at least one carried thread whose live state the listing
could not prove — provenance for the disclosure only, never a veto and never a
blocker). `proof_shape_mismatch` is fed since #1753: the requirement trace's
satisfied-no-enforcement-citation serialization omission (no citation emitted,
evidence disclosed) rides it as an ADVISORY diagnostic — never a material
unknown by itself. `citation_allocation_failed` and `serialization_diagnostic`
stay unfed reserved vocabulary.

> **Current wiring note.** The engine does not call `buildDispositionEvidence`
> on the Signoff path: it assembles the evidence seam directly from the
> boundary's output (`mandatory_requirement_unresolved` for unsettled
> applicable requirements, `unverified_blocking_claim` for unsettled prior
> findings, `required_ci_failing` for a known-failing CI observation). The
> mapping below describes the seam library's contract as built; its producers
> (the trace validators, the obligation fold, the harness degradation record)
> are pre-Signoff machinery.

The mapping after #1657/#1658 (`buildDispositionEvidence`) — still
deliberately CONSERVATIVE where settlement has not arrived, so #1656 does not
raise native APPROVE merely because the old proof machinery could not
settle a state:

- a model-authored `unmet` row (must_check, trusted-base) is a MATERIAL
  unknown — a usable rationale makes the disposition structurally valid,
  not objectively true; only a MECHANICAL current-head refutation (the
  #1658 requirement-trace validators' `confirmed_unmet` rows, re-derived
  from the checkout at head) may prove a requirement and drive
  `request_changes`;
- unresolved required-check rows (receipt states — #1657 classifies them by
  trusted `row_class`; the #1634 safety contract) and the #810
  loop-stopped-early record are MATERIAL unknowns;
- the requirement trace settles by PROVENANCE (#1658): the artifact's
  reason-coded summary classes feed the seam — `unresolved_material` rows
  are a MATERIAL unknown (INCOMPLETE), `unresolved_advisory` rows are
  diagnostics that can never veto approval, and an IN-SCOPE
  `unmet_claimed` row is likewise a MATERIAL unknown: a claim alone can
  never certify an approve, yet is never converted into a refutation or a
  synthesized blocker — a grounded blocker/major finding outranks it into
  REQUEST_CHANGES through the existing finding path, while an
  OUT-OF-SCOPE claim (the row's `out-of-scope-reported-unmet` marker)
  stays disclosure-only and can never independently prevent APPROVE;
- a tool CAPABILITY failure (planning/execution error, every call failed)
  and a RECORDED zero-evidence loop degradation (`native_loop_degraded`,
  lane-independent — never a route/tier name) are MATERIAL. #1837 narrows
  the producer: the harness records the degradation only for a zero-call
  stop the LOOP chose (a transport failure or deadline before any model
  reply); the model's own `no-tool-calls` reply is a deliberate
  corpus-direct completion — the same evidence surface a `tool-mode: off`
  run has — and is not recorded, so that run settles the way the
  tools-disabled run settles (investigation adequacy decides approval
  eligibility, never the call count);
- #1659's canonical per-question settlement record feeds the seam. Its two
  dimensions are deliberately separate: the loop writes EVIDENCE state
  (`acquired` / `cap-released` / `open` — acquisition is never proof of a clean settlement), and after the
  verdict the engine reconciles each tracked question with the fold's
  SEMANTIC outcome (`resolved` / `finding` / `unknown` / `not-tracked`) over
  the SAME obligation rows this disposition consumes — dependency shape rows
  join their fold row through that row's own TEXT, since the loop keys them
  by obligation name, and ONLY the classifier-owned `must_check` row may own
  one (`foldOwnershipForDependencyQuestions`, the mirror of the harness's
  shape-row dedupe — a satisfied `derived`/`risk`/trusted-base row that
  merely mentions the dependency vocabulary can neither resolve the question
  nor hide it; reconcile and the disposition's dedupe call the SAME helper).
  So the record and the disposition cannot disagree. A
  MATERIAL question with no semantic resolution AND no fold row owning it
  (left `open`, cap/budget released, or an acquisition that failed) becomes a
  MATERIAL `investigation_unavailable` unknown — never a certified
  APPROVE; a non-material one becomes the ADVISORY `investigation_partial`
  diagnostic (never a material code with advisory materiality, which
  `parseFinalDisposition` refuses). A question the folds already own keeps
  its single entry — the obligation row (or the must_check completeness row
  found through the text join) is the disclosure; `not-tracked` is reserved
  for the #1658 trace rows AND is refused by the strict reader on any other
  row kind, so it can never hide an unanswered material question. A question
  the producer tagged `attention` or `review-prompt` is recorded ADVISORY
  even when the obligation fold drops it (#1657's non-gating classes can
  never acquire a material veto through this seam). Admission alone never
  overrides this disposition. A persisted
  record the strict reader had to DROP rows from is itself a MATERIAL
  `investigation_unavailable` unknown — a corrupted record can never read as
  "no gaps";
- the exact-head CI floor reads the CI gate's already-paid conclusion — a
  KNOWN failure is always material; a PENDING conclusion is NOT a
  disposition input of its own (#1930 — the old "head-bound evidence
  contract proves CI materially required" rule conflated "CI is queued" with
  "CI is required"): the review question that needs the CI answer carries
  its own entry — a test-run ask waiting on CI stays `unresolved` in the
  required-check/obligation folds with its `ci-evidence-*` reason, and a
  semantic need the folds cannot see is the reviewer's declared material
  unknown — so unrelated pending CI can never blanket-withhold an otherwise
  settled review, and `exact_head_evidence_unavailable` is now reserved
  seam vocabulary the engine does not emit;
 - #1973 round 4: verdict PROVENANCE decides what a completed decision is.
   The engine passes the reviewer's own verdict (`modelVerdict`, captured
   before any enforcement mapping) beside the effective one
   (`effectiveVerdict`, what the disposition reads). A blocker/major the
   verification boundary demoted with `grounding_status: unverified` means
   "could not check", not "wrong". Under the reviewer's OWN completed
   `approve` that discarded claim rides the ADVISORY
   `unverified_blocking_claim` projection beside the demoted finding, so it
   stays observable but cannot veto a decision the reviewer finished. Under
   any other verdict, or when the provenance is absent, it keeps the #1656
   MATERIAL reading, so #1016's guarantee (an approve never certifies a
   claim the verifier never confirmed) still answers with an abstention.
   The same provenance guards the relaxation: an `approve` enforced out of
   the reviewer's `request_changes` is not their completed decision, so
   their declared question stays MATERIAL instead of riding the advisory
   projection, and the relaxed review publishes INCOMPLETE/COMMENT. A
   relaxation with nothing declared still certifies. Every objective floor
   (an unresolved mandatory requirement, unread material path, failing
   exact-head CI, unusable execution, a carried thread never reassessed
   (#1663)) and the #1835 per-finding undermining below stay material in
   both readings;
 - #1835/#1973: the reviewer's own declared merge-critical unresolved

  questions (the parser's fail-closed `material_unknowns` normalization on
  the verdict — the structured counterpart of the Unknowns or Needs
  Verification section). #1973 narrowed the review-wide veto: a genuine
  declaration rides the ADVISORY `reviewer_declared_unknown` projection —
  a completed decision's question-level uncertainty never withholds
  review-wide, because the model's explicit whole-review `incomplete`
  verdict is the semantic withholding decision (the disposition
  synthesizes one material abstention entry for it) — while only the
  fail-closed unreadable sentinel stays a MATERIAL entry. The disposition
  never validates the subject:
  the reviewer judges what relevant evidence means. Round 2 made the
  undermining PER FINDING: a declaration's own `affects` citation — the
  reviewer's answer to WHICH location's finding the question contradicts —
  is matched structurally by the one canonical citation grammar against the
  open blocker/major findings; a matched finding that the verification
  boundary never positively grounded (`grounding_status` recorded per
  classified claim since #1835; "grounded", a capping path, or an
  evidence-provider signal is immune) is excluded from
  `blockingFindingOpen` upstream (`hasUnunderminedBlockingFinding`), so the
  disposition's own rule stays severity-only over a set the association has
  already narrowed. Round 3: an association resolves only when it matches
  EXACTLY ONE suppressible candidate — a bare path over several undecided
  majors in one file, or a line shared by several independent findings, is
  ambiguous and suppresses nothing (every candidate keeps its standing
  authority), and an explicit line never reaches a line-less finding. The undermined finding keeps its severity and stays
  listed, disclosed as `unverified_blocking_claim`; the disposition
  publishes INCOMPLETE/COMMENT. An unrelated declared unknown never touches
  another finding's standing authority, a declaration without an
  association never touches any finding, and runs that never declare
  unknowns are behavior-identical.

The historical enforcement layer may keep rendering the model-authored
`unmet` rows and forcing the artifact verdict (telemetry), but it is never a
second final authority: the disposition ignores the raw verdict (an
ungrounded blocking conclusion is itself an unverified claim) and the
fail-on-request-changes gate reads the disposition kind.

## Consumers (all read the same object)

- Recommendation line and prose reconciliation: `disposition.recommendation`
  / `statement` (wording contract in `final.ts`).
- Native review event: `disposition.nativeEvent` — nothing else chooses it.
- Marker `review_result`: `reviewResultFromDisposition` (kind + reason;
  `approval_withheld` is not a coverage gap).
- Attestation: `computeReviewAttestation` consumes the disposition for the
  semantic conclusion and owns only the publication proof (whether a
  commit-bound native event actually landed).
- Handoff/bundle: verdict-level words and the additive
  `disposition_kind`/`disposition_reason` fields.

## Evidence provenance for settlements (#1681 r6/r7)

Detail behind the AGENTS.md #1663 invariant; the normative rules stay there.

- **One citation grammar** (`src/enforcement/citations.ts`): `path`,
  `path:LINE`, `path:LINE-END`, and the corpus diff anchor
  `path:+START-END[:INDEX]` (`+` = new-side numbering = head numbering; the
  trailing ordinal is evidence-entry metadata, never a line). Citations are
  repository-relative: absolute, drive-shaped and traversal paths are
  refused at the parse door; the exact-head checkout resolver keeps its
  containment/symlink/existence/line guards as defense-in-depth. Parsing is
  syntax only; resolution against the reviewed head is provenance truth.
  The free-text extractor only discovers candidate spans and delegates
  every one to the canonical parser, so structured requirement refs and
  prose evidence can never drift into two vocabularies.
- **Thread/human-review grounding** consumes the same grammar plus the
  engine-supplied `EvidenceGrounding` (the requirement trace's own head
  validator, plus the run's head-bound acquisition receipts that let a bot
  `fixed` rest on evidence the run already holds when no citation was
  attempted). An attempted-but-unresolvable citation is never rescued by
  acquisition.
- **Per-review human aggregation**: settled human-thread records carry the
  semantic concern state (`addressed`/`present`/`unresolved`) and the
  forge-proven `parent_review_id` (GitHub `pullRequestReview.databaseId`;
  platforms without the link leave every concern unassociated). The
  human-change-request pass aggregates only the settlement's OWN records,
  filtered to the review that provably owns them — never the artifact
  field (which can still hold raw model rows), never by login/timing/text
  guesses. A review with no attributable concerns keeps its own grounded
  model claim.
- **Disclosure vs downgrade**: settlement notes that overwrite the model's
  disposition count as downgrades; annotation-only notes (e.g. a
  proven-addressed human thread that stays physically open) count as
  disclosures — the section still renders, the telemetry does not lie.
