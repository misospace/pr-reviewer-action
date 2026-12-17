/**
 * The authoritative final review disposition (#1656).
 *
 * A run publishes ONE statement about what the review concluded, and every
 * downstream surface — the human-readable recommendation line, the machine
 * handoff, the marker/attestation and the native review event — reads it
 * from THIS object. Before #1656 the semantics were re-derived in parallel
 * (the publish-time disposition #1596, the attestation's own decision table
 * #1576, `markerReviewResult`'s coverage rollup and the publish boundary's
 * withheld-approval ladder), so materially different states could reach the
 * native event through different paths and two machine surfaces could
 * disagree about the same run.
 *
 * The closed kind vocabulary (the five-audit synthesis for #1636):
 * - `request_changes` — an evidenced current-head blocker/major defect, or
 *   an objectively proven unmet mandatory requirement.
 * - `approve` — exact head, materially adequate investigation, no
 *   blocker/major finding, no material unknown, and the applicable
 *   objective approval gates satisfied.
 * - `incomplete` — no proven blocker, but a materially relevant review
 *   question remains unknown/unavailable.
 * - `unavailable` — the review failed before enough semantic assessment
 *   existed to certify anything (provider/transport/platform failure).
 *
 * Authority model (the #1656 architecture boundary):
 * - DETERMINISTIC code establishes objective state and provenance. The
 *   inputs below are objective facts the pipeline already produced; the
 *   decision table is a pure function of them.
 * - REVIEWER SEMANTICS determine relevance/materiality where it is genuinely
 *   semantic. Materiality arrives through the reason-coded evidence seam
 *   (`DispositionEvidence`), each entry carrying WHO ruled it
 *   (`ruledBy: "deterministic"` for the objective floors, `"reviewer"` for
 *   the semantic calls #1657/#1658/#1659 feed). This module never infers
 *   materiality from the `required_checks=incomplete` bit alone — a
 *   material unknown is material because a reason-coded entry says so and
 *   carries its provenance, never because a coverage bit flipped.
 * - ONE final authority: no other module may decide the native event from
 *   parallel guardrails. The publish boundary's scope policy and the
 *   publication-proof machinery stay (they are objective gates the
 *   disposition consumes), but they no longer independently choose the
 *   event.
 *
 * Materiality floors — the deterministic codes below are CAPABLE of
 * withholding approval when they apply to the changed behavior; the seam's
 * builder (and, where genuinely semantic, the reviewer's own structured
 * answer) decides applicability. Non-material proof-shape/bookkeeping/
 * serialization diagnostics are `advisory`: they stay observable in
 * `advisoryDiagnostics` but never veto an otherwise adequate approval.
 */

export type FinalDispositionKind = "request_changes" | "approve" | "incomplete" | "unavailable";

/** The native review events a disposition can permit. */
export type FinalDispositionNativeEvent = "REQUEST_CHANGES" | "COMMENT" | "APPROVE";

/**
 * Material-capable evidence codes — the objective floors that remain
 * capable of withholding approval when applicable to the changed behavior
 * (#1656 "material-unknown floor"). A material entry under one of these
 * codes makes the disposition `incomplete`.
 */
export const MATERIAL_DISPOSITION_CODES = [
  /** A materially affected (e.g. auth/security/trust-boundary) path could
   * not be inspected. */
  "unread_affected_path",
  /** Required exact-head CI/test evidence is unavailable where the changed
   * behavior needs it. #1930: pending CI is NOT this entry — the engine
   * seam no longer feeds it (the question that needs the answer stays
   * unresolved on its own required-check/obligation row), so the engine
   * does not emit this code today. Reserved seam vocabulary. */
  "exact_head_evidence_unavailable",
  /** Required exact-head CI is KNOWN failing — an objective current-head
   * gate failure; it can never certify an approval (#1656 audit delta). */
  "required_ci_failing",
  /** A necessary upstream/source fact could not be acquired. */
  "upstream_source_unavailable",
  /** A blocker/major claim remains current-head relevant but could not be
   * grounded or refuted (unknown evidence, not a refutation). #1973 gives
   * this code one documented advisory reading: a claim the boundary demoted
   * under the reviewer's own completed `approve` (see
   * `ADVISORY_DISPOSITION_CODES`). */
  "unverified_blocking_claim",
  /** An applicable mandatory objective requirement remains genuinely
   * unresolved. */
  "mandatory_requirement_unresolved",
  /** The investigation capability itself failed (tool-harness planning/
   * execution failure, every call failed, the loop recorded a no-evidence
   * degradation) — a genuine capability failure, never a call count. */
  "investigation_unavailable",
  /** #1835/#1973: the whole-review abstention's explanation and the
   * historical reading. #1973 narrowed the per-question veto: declarations
   * from a COMPLETED decision ride the ADVISORY projection instead (same
   * code, advisory materiality, added to `ADVISORY_DISPOSITION_CODES`), and
   * the semantic withholding decision is the reviewer's explicit `incomplete`
   * verdict — this module synthesizes one material entry for it. Historical
   * artifacts keep the material reading, so the code stays in BOTH closed
   * sets. A declaration whose `affects` citation names the location of an
   * open blocker/major finding the verification boundary never decided also
   * undermines THAT finding's categorical authority — upstream, per finding
   * (`hasUnunderminedBlockingFinding`), never review-wide. */
  "reviewer_declared_unknown",
  /** #1678 hardening: the authoritative closing verdict failed the exact
   * requirement-decision contract (missing/duplicate/unexpected/malformed
   * rows, or coverage absent while in-scope requirements exist) even after
   * the one bounded serialization correction — an invalid serialization,
   * which can never certify approval and is distinct from the trace's
   * per-row `mandatory_requirement_unresolved`. */
  "verdict_contract_incomplete",
] as const;
export type MaterialDispositionCode = (typeof MATERIAL_DISPOSITION_CODES)[number];

/**
 * Advisory evidence codes — non-material proof-shape, bookkeeping and
 * serialization diagnostics (#1656 + audit delta). They stay observable but
 * never independently veto an approval, and they are never independent
 * final-disposition authorities. These codes are SEAM vocabulary: the
 * engine feeds almost none of them today — while #1657/#1658/#1659 have not
 * landed, it maps the underlying states CONSERVATIVELY to material unknowns
 * inside this disposition (see `buildDispositionEvidence`); a code becomes
 * advisory only when trusted deterministic provenance identifies the case.
 */
export const ADVISORY_DISPOSITION_CODES = [
  /** A requirement-trace predicate/test-shape mismatch established by
   * trusted provenance (#1658 feeds this). Until then the engine maps the
   * trace's remaining incompleteness conservatively to MATERIAL
   * `mandatory_requirement_unresolved` — it never downgrades by wording. */
  "proof_shape_mismatch",
  /** Call-ID proof bookkeeping. #1657 replaced call-ID allocation with
   * objective evidence receipts (reason-coded receipt state on the row):
   * an unbacked satisfaction on an explicitly-objective row stays a
   * MATERIAL `mandatory_requirement_unresolved`, so the engine does not
   * emit this code. Reserved seam vocabulary. */
  "citation_allocation_failed",
  /** Stale historical thread bookkeeping (#1654's reconciliation state is
   * consumed as provenance only). */
  "stale_thread_bookkeeping",
  /** A generic scrutiny prompt left unresolved or answered `unmet`, fed
   * from trusted #1657 row metadata (`row_class` — the producer tags the
   * row review-prompt at emission; no lexical classification exists in
   * this runtime). Non-gating: the semantic negative is recorded for
   * accounting, and a real defect blocks through a grounded
   * blocker/major finding. */
  "generic_scrutiny_row_missing",
  /** A non-material serialization/bookkeeping failure. */
  "serialization_diagnostic",
  /** The configured minimum-successful tool-call floor was unmet — a
   * configured count, which must never define investigation adequacy by
   * itself (#1656 audit delta). */
  "investigation_floor_unmet",
  /** The tool loop stopped early: a #810 budget stop that left changed
   * files unread (#1636), or a CAP-RELEASED non-material settlement row
   * (#1659). A partial investigation, not a capability failure — an
   * unusable execution stays MATERIAL `investigation_unavailable`. */
  "investigation_partial",
  /** #1973: a reviewer-declared question on a COMPLETED decision — the
   * question-level uncertainty stays observable as advisory evidence and
   * never withholds review-wide. The code's material role (the synthesized
   * whole-review abstention entry and the historical artifact reading) is
   * unchanged; it is one of the two codes deliberately present in both
   * closed sets (see `unverified_blocking_claim` below). */
  "reviewer_declared_unknown",
  /** #1973 round 4: a blocker/major claim the verification boundary
   * discarded (demoted with `grounding_status: "unverified"` because it
   * could not check it) under the reviewer's OWN completed `approve`. The
   * reviewer already weighed that claim and finished the review; the
   * verifier's coverage gap stays observable beside the demoted finding and
   * cannot veto the completed semantic decision. Every other reading of the
   * same claim — an un-attested open blocker/major, a reviewer declaration
   * that undermines one, a relaxed approve, a carried thread never
   * reassessed (#1663) — stays the MATERIAL entry above. */
  "unverified_blocking_claim",
] as const;
export type AdvisoryDispositionCode = (typeof ADVISORY_DISPOSITION_CODES)[number];

export type DispositionEvidenceCode = MaterialDispositionCode | AdvisoryDispositionCode;

/**
 * One reason-coded evidence entry on the #1656 seam. `code` is closed;
 * `ruledBy` records the authority that decided the materiality
 * (`deterministic` for the objective floors, `reviewer` for the genuinely
 * semantic calls the parallel work feeds); `subject` is a bounded,
 * content-free identity of WHAT the entry is about (a check id, a path, a
 * finding identity) so the disposition stays explainable from provenance.
 */
export interface DispositionEvidence {
  readonly code: DispositionEvidenceCode;
  readonly ruledBy: "deterministic" | "reviewer";
  readonly materiality: "material" | "advisory";
  readonly subject: string;
}

/** The closed reason vocabulary: WHY the kind is what it is. */
export const FINAL_DISPOSITION_REASONS = [
  /** A grounded blocker/major finding or an evidence-provider blocker. */
  "blocker_proven",
  /** An objectively proven unmet mandatory requirement (a confirmed
   * negative), with no separate finding-level blocker driving the event. */
  "requirement_unmet",
  /** Approved with the FULL objective APPROVE floor satisfied — the only
   * approve reason; kind `approve` always carries it (#1656 audit delta). */
  "approval_certified",
  /** At least one material unknown withheld certification. */
  "material_unknown",
  /** The review itself completed with no proven defect and no material
   * unknown, but the objective certification gates (fork scope policy, a
   * non-verdict-bearing surface, an unproven exact head, an unbound
   * publication) withheld the native approval (#1656 audit delta). */
  "approval_withheld",
  /** The review stage ran but produced no usable verdict. */
  "no_verdict",
  /** Historical generic failure; not proof of an outage. */
  "review_failed",
  /** Confirmed provider or transport failure. */
  "provider_unavailable",
  /** #1994: the review could not even acquire its source (the verified
   * snapshot/authority was withheld — over-bound diff with no retrievable
   * excerpt, disabled fork tool surface, missing identity or inventory). No
   * model call was dispatched, so this is an ACQUISITION failure, never a
   * provider outage; it must not attest `model_unavailable`. */
  "source_unavailable",
  /** #1994: request-size admission or the provider context window ended the
   * run before a usable verdict (`context_limit_exceeded`). A capacity limit,
   * not a provider outage; it must not attest `model_unavailable`. */
  "context_limit",
  /** The verdict came from a degraded fallback with no evidence gathered. */
  "degraded_no_evidence",
  /** The run's serialized disposition artifact was present but unreadable
   * or incoherent — publication fails closed to an unavailable abstention
   * instead of a legacy re-derivation (#1656 audit round 2). */
  "disposition_unreadable",
] as const;
export type FinalDispositionReason = (typeof FINAL_DISPOSITION_REASONS)[number];

/**
 * The authoritative disposition. Everything a consumer needs is derived
 * here ONCE: the kind, the machine reason, the native event, the wording
 * and the evidence that explains it.
 *
 * #1656 audit delta: the disposition itself carries certification. Kind
 * `approve` exists ONLY when the full objective APPROVE floor passed, and
 * it always carries nativeEvent APPROVE — no downstream `approvalCertified`
 * authority can change the event, because there is nothing left to change:
 * `approvalCertified` is DERIVED (`kind === "approve"`), never an
 * independent input. An approve the objective gates cannot certify (fork
 * scope policy, an advisory surface, an unproven/unbound head) is kind
 * `incomplete` with reason `approval_withheld` — the certification
 * withholding is INSIDE this object.
 */
export interface FinalDisposition {
  readonly kind: FinalDispositionKind;
  readonly reason: FinalDispositionReason;
  readonly nativeEvent: FinalDispositionNativeEvent;
  /** True when a blocking code defect is proven (a grounded current-head
   * blocker/major finding, an evidence-provider blocker, or a mechanically
   * proven unmet mandatory requirement). The raw/final model verdict is
   * never proof on its own — an ungrounded blocking conclusion is a
   * material unknown, not a defect. */
  readonly blockerProven: boolean;
  /** Derived, never independent: true exactly when kind is `approve` (the
   * full APPROVE floor passed and the native event is a certified APPROVE). */
  readonly approvalCertified: boolean;
  /** The material unknowns that withheld certification. Non-empty only for
   * kind `incomplete` under reason `material_unknown`. */
  readonly materialUnknowns: readonly DispositionEvidence[];
  /** Non-material diagnostics: observable, never vetoing. */
  readonly advisoryDiagnostics: readonly DispositionEvidence[];
  /** The action-owned recommendation line published above the model prose. */
  readonly recommendation: string;
  /** The plain-language statement of the disposition (no emoji/bold). */
  readonly statement: string;
  /** #1994: the bounded source-acquisition detail this disposition records
   * when — and only when — `reason` is `source_unavailable`. Absent for every
   * other reason. It projects the engine's in-memory refusal meta onto the
   * persisted `final-disposition.json`, so the WHY of an acquisition refusal
   * is durable and not only in the passive `review-authority.json` sidecar. */
  readonly sourceRefusal?: FinalDispositionSourceRefusal;
}

/** #1994: the bounded, typed source-acquisition refusal detail. Mirrors the
 * engine's in-memory `authorityRefusalMeta` so the terminal settlement passes
 * it straight into the disposition. A closed code plus numeric limits only —
 * never a raw upstream error string. Unknown totals stay absent, never an
 * estimate. */
export interface FinalDispositionSourceRefusal {
  /** Which acquisition guard withheld the source. Closed vocabulary. */
  readonly code: "source_unavailable" | "inventory_unavailable" | "authority_refused";
  /** Bounded numeric limits describing what was and was not retrievable. */
  readonly reason?: string;
  readonly numbers: FinalDispositionSourceRefusalNumbers;
}

/** The bounded numeric limits one source refusal may carry. Every numeric
 * field is a non-negative safe integer (or an explicit `null` / closed-token
 * state for the two fields that permit it); `parseFinalDisposition` refuses
 * anything outside these bounds, so the persisted projection stays bounded. */
export interface FinalDispositionSourceRefusalNumbers {
  readonly files_total?: number;
  readonly manifest_rendered_lines?: number;
  readonly manifest_omitted?: number;
  readonly excerpts_retrieved?: number;
  readonly excerpt_files_omitted?: number;
  readonly diff_capture_bytes?: number | null;
  readonly diff_reason?: "read_failed" | "too_large" | null;
  readonly render_budget_bytes?: number;
  readonly diff_limit_bytes?: number;
  readonly diff_lower_bound_bytes?: number;
}

/**
 * The objective inputs `computeFinalDisposition` consumes. Every field is
 * deterministic state the pipeline already produced; materiality arrives
 * only through `evidence`. There is deliberately NO route/tier/lane field:
 * a fallback lane certifies exactly like a primary lane when it actually
 * performed an adequate review, and no route name can decide the
 * disposition (#1656 audit delta).
 */
export interface FinalDispositionInput {
  /** True when the review stage produced a semantic assessment this run
   * could certify (a review ran; the model-unavailable notice never sets
   * it) — the "meaningful semantic review actually completed" floor. */
  reviewProduced: boolean;
  /** #1994: WHY the review is unavailable, when it produced no assessment —
   * the closed classification the final reason carries. Only `"availability"`
   * (a real provider/transport outage) attests `model_unavailable`; the other
   * causes are distinct and never do.
   * `"source"` — authority withheld before any model call (acquisition).
   * `"availability"` — the model lane itself was unreachable (provider outage).
   * `"context_limit"` — request-size admission / context window ended the run.
   * `"no_usable_verdict"` — the loop ran but produced no usable verdict
   * (invalid reply, budget or deadline exhaustion).
   * Absent keeps the historical mapping (`review_failed` when nothing was
   * produced), so callers without the distinction are unchanged. */
  unavailableCause?: "source" | "availability" | "context_limit" | "no_usable_verdict";
  /** #1994: the bounded, typed source-acquisition detail the engine authors in
   * memory (its `authorityRefusalMeta`) and passes DIRECTLY when
   * `unavailableCause` is `"source"`. Carried onto the disposition only under
   * reason `source_unavailable`, so the persisted `final-disposition.json` —
   * not just the passive `review-authority.json` sidecar — records WHY the
   * source was withheld. Ignored for every other cause. */
  sourceRefusal?: FinalDispositionSourceRefusal;
  /** True when the run produced a parseable final verdict. */
  validVerdict: boolean;
  /** #1678 round 3: a corpus lane CLOSED on the closing-verdict
   * requirement-decision contract (parseable verdict, invalid
   * serialization, one correction spent) and the run carries only the
   * fixed notice — no authoritative semantic verdict exists. This is NOT
   * capability failure: the review RAN and deterministically proved the
   * serialization incomplete, so the disposition is INCOMPLETE/COMMENT
   * over the material `verdict_contract_incomplete` code, never the
   * generic `unavailable` abstention (which would misname a quality
   * stop as a capability failure). */
  verdictContractFailed?: boolean;
  /** The final verdict ("approve" | "request_changes" | "incomplete" | ""
    * when none). It is an input, never proof of a defect on its own — a
    * blocking conclusion with no grounded/proven evidence behind it is a
    * material unknown, and an explicit `incomplete` is a semantic abstention
    * that never certifies (see `computeFinalDisposition` step 2). */
  verdict: string;
  /** True when the verdict came from a degraded no-evidence fallback (or
   * the model-failure notice) — the review capability was effectively
   * unavailable (#978). A degraded/zero-evidence review can never approve. */
  degraded: boolean;
  /** True when the reviewed head is a proven full git object id — the
   * exact-head APPROVE floor. The publish seam's exact-head currency
   * re-check stays upstream of any submission. */
  exactHead: boolean;
  /** True when the publication will bind to the reviewed exact head (a
   * verdict-bearing native review with the head proven). The body-only
   * fallback (#1249) remains caught downstream by the attestation's
   * `native_approval_unbound` — the publication-proof layer is preserved. */
  publicationHeadBound: boolean;
  /** True when a grounded current-head blocker/major finding is still open
   * (after verification, demotions and negative evidence). */
  blockingFindingOpen: boolean;
  /** True when a configured evidence provider reported blocker-level
   * findings. */
  evidenceProviderBlocker: boolean;
  /** True when a mandatory objective requirement is proven false by a
   * MECHANICAL current-head refutation (the #1145 confirmed-unmet
   * escalation). A model-authored `unmet` disposition is structurally
   * valid, NOT objectively true, and must never set this — it rides the
   * material-unknown floor instead (#1656 audit round 3). */
  provenUnmetRequirement: boolean;
  /** True when this publication's authoritative surface is a verdict-
   * bearing native review. */
  verdictBearing: boolean;
  /** True when the objective approval scope gates allow a native approval
   * on this surface (fork policy, publish mode). Fails closed on unknown
   * fork state. */
  approvalScopeAllowed: boolean;
  /** The reason-coded evidence seam (#1657/#1658/#1659 feed this). */
  evidence: readonly DispositionEvidence[];
}

/** Cap on one evidence subject; builders bound the identity they carry. */
export const DISPOSITION_SUBJECT_MAX_CHARS = 200;

/** Bound one evidence subject: control characters collapse, the value is
 * trimmed and capped. The subject is provenance, never free text. */
export function boundDispositionSubject(subject: string): string {
  return subject.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, DISPOSITION_SUBJECT_MAX_CHARS);
}

/** Build one evidence entry, bounding the subject. */
export function dispositionEvidence(
  code: DispositionEvidenceCode,
  ruledBy: DispositionEvidence["ruledBy"],
  materiality: DispositionEvidence["materiality"],
  subject: string,
): DispositionEvidence {
  return { code, ruledBy, materiality, subject: boundDispositionSubject(subject) };
}

function unavailableReasonForCause(
  cause: FinalDispositionInput["unavailableCause"],
): FinalDispositionReason {
  switch (cause) {
    case "source": return "source_unavailable";
    case "context_limit": return "context_limit";
    case "no_usable_verdict": return "no_verdict";
    case "availability": return "provider_unavailable";
    default: return "review_failed";
  }
}

/**
 * The user-visible wording of each disposition. These strings are a
 * CONTRACT (the published recommendation line is what a human reads), so
 * they live here — one place — and every surface renders the same line.
 * The request_changes/approve/advisory-approve/no-verdict lines are
 * byte-identical to the pre-#1656 published wording (#1596).
 */
const REQUEST_CHANGES_WORDING = {
  recommendation: "⚠️ **Automated recommendation: REQUEST CHANGES**",
  statement: "Request changes",
} as const;
const APPROVE_WORDING = {
  recommendation: "✅ **Automated recommendation: APPROVE**",
  statement: "Approve",
} as const;
const ADVISORY_APPROVE_WORDING = {
  recommendation: "🟡 **Automated recommendation: APPROVE — advisory, no approval certified**",
  statement: "Approve",
} as const;
const NO_VERDICT_WORDING = {
  recommendation: "🟡 **Automated recommendation: NO VERDICT**",
  statement: "No verdict",
} as const;
const DEGRADED_NO_EVIDENCE_WORDING = {
  recommendation: "🟡 **Automated recommendation: REVIEW UNAVAILABLE — no review conclusion could be certified (degraded no-evidence fallback)**",
  statement: "Review unavailable",
} as const;

/**
 * The reader-facing clause per material code, used in the INCOMPLETE
 * recommendation line and statement: the published line names WHY the
 * approval was withheld, so an abstention is never unexplained.
 */
export const MATERIAL_CODE_CLAUSES: Readonly<Record<MaterialDispositionCode, string>> = Object.freeze({
  unread_affected_path: "changed behavior could not be fully inspected",
  exact_head_evidence_unavailable: "required exact-head evidence is unavailable",
  required_ci_failing: "required exact-head CI is failing",
  upstream_source_unavailable: "a necessary source fact could not be acquired",
  unverified_blocking_claim: "an open blocker/major claim could not be grounded or refuted",
  mandatory_requirement_unresolved: "a mandatory requirement remains unresolved",
  investigation_unavailable: "the investigation did not finish",
  reviewer_declared_unknown: "the reviewer declared a materially relevant question unresolved",
  // #1678 hardening: name the SERIALIZATION failure, not a semantic unknown.
  verdict_contract_incomplete: "the closing verdict did not decide every required requirement",
});

function incompleteWording(materialUnknowns: readonly DispositionEvidence[]): {
  recommendation: string;
  statement: string;
} {
  const first = materialUnknowns[0];
  const clause = first !== undefined && MATERIAL_CODE_CLAUSES[first.code as MaterialDispositionCode] !== undefined
    ? MATERIAL_CODE_CLAUSES[first.code as MaterialDispositionCode]!
    : "material review questions remain unresolved";
  return {
    recommendation: `🟡 **Automated recommendation: INCOMPLETE — no blocking code defect proven; approval withheld (${clause})**`,
    statement: `Incomplete — no blocking code defect proven; approval withheld (${clause})`,
  };
}

/**
 * Compute THE final disposition of a review. Total, pure, fail-closed at
 * every step; the decision order is fixed:
 *
 * 1. Capability failures first — a run with no semantic assessment (no
 *    review, no usable verdict, or a degraded no-evidence fallback) is
 *    `unavailable`. It can never certify anything, and it never
 *    fabricates a code blocker out of its own failure.
 * 2. Proven defects — a grounded current-head blocker/major finding, an
 *    evidence-provider blocker, or an objectively proven unmet mandatory
 *    requirement — are `request_changes`. The RAW verdict is not proof: a
 *    `request_changes` conclusion without grounded/proven blocking
 *    evidence is itself an unverified blocking claim (step 3), never a
 *    fabricated block. A proven defect outranks every coverage state.
 * 3. Material unknowns — any material evidence entry (an uninspected
 *    affected path, known-failing required exact-head CI, an unverified
 *    blocking claim, …) — withhold certification as `incomplete` under
 *    `material_unknown`. Never an approval, never a defect claim.
 * 4. The APPROVE floor (#1656 audit delta): kind `approve` requires the
 *    full objective floor — exact head, publication bound to it, the
 *    verdict-bearing surface, the scope gates, no blocker/major, no
 *    material unknown, a meaningful semantic review actually completed.
 *    When the review itself is complete but the certification gates
 *    withhold (fork scope policy, an advisory surface, an unproven or
 *    unbound head), the disposition is `incomplete` under
 *    `approval_withheld` — the withholding lives INSIDE this object, so
 *    no downstream authority can change an approve's native event.
 *
 * Adequacy is never defined by a tool-call count, a route/tier name, a
 * primary-good/fallback-bad rule, or a read-every-file requirement: a
 * fallback lane certifies exactly like a primary lane when the evidence it
 * actually gathered was adequate (#1656 audit delta).
 */
export function computeFinalDisposition(input: FinalDispositionInput): FinalDisposition {
  let materialUnknowns: DispositionEvidence[] = input.evidence.filter((entry) => entry.materiality === "material");
  const advisoryDiagnostics = input.evidence.filter((entry) => entry.materiality === "advisory");

  let kind: FinalDispositionKind;
  let reason: FinalDispositionReason;
  if (input.verdictContractFailed === true) {
    // #1678 round 3: the lane CLOSED on the exact-set contract. The review
    // capability worked — it ran, parsed, and deterministically proved the
    // closing serialization incomplete — so this settles as INCOMPLETE over
    // the material `verdict_contract_incomplete` evidence entry, NOT the
    // generic capability abstention below (whose reason would misname a
    // quality stop as `review_failed`). It can never approve: no
    // authoritative verdict exists, and the material entry keeps even the
    // withhold-inside-approve floor out.
    kind = "incomplete";
    reason = "material_unknown";
  } else if (!input.reviewProduced || !input.validVerdict) {
    kind = "unavailable";
    // #1994 closed-code unavailable classification. The cause is read ONLY
    // when the review produced no assessment; a review that ran but yielded no
    // valid verdict is `no_verdict`. Only `"availability"` (a real provider
    // outage) reaches `provider_unavailable`; acquisition,
    // context-limit and no-usable-verdict causes carry distinct reasons.
    // Absent cause keeps the historical map (`review_failed`).
    reason = input.reviewProduced
      ? "no_verdict"
      : unavailableReasonForCause(input.unavailableCause);
  } else if (input.degraded) {
    kind = "unavailable";
    reason = "degraded_no_evidence";
  } else {
    // #1656 audit round 2: the RAW model verdict is not proof of a
    // blocker. `request_changes` is emitted only from a grounded current-
    // head blocker/major finding, an objective evidence-provider blocker,
    // or an objectively proven unmet mandatory requirement. A blocking
    // conclusion with no grounded/proven claim behind it is an UNVERIFIED
    // BLOCKING CLAIM — a material unknown (INCOMPLETE/COMMENT), never a
    // fabricated block and never a silent approve.
    // #1835 round 2: the per-finding undermining lives UPSTREAM — the
    // engine's `blockingFindingOpen` excludes exactly the open blocker/major
    // findings a reviewer-declared `affects` association undermines
    // (`hasUnunderminedBlockingFinding`; attested findings are immune), so
    // the disposition's own rule stays the plain severity-only read of a
    // set the association has already narrowed.
    const findingBlocker = input.blockingFindingOpen || input.evidenceProviderBlocker;
    if (findingBlocker || input.provenUnmetRequirement) {
      kind = "request_changes";
      reason = findingBlocker || !input.provenUnmetRequirement ? "blocker_proven" : "requirement_unmet";
    } else {
      // #1973: the reviewer's explicit `incomplete` choice is THE semantic
      // withholding decision — a whole-review abstention, never a clean
      // approve. A grounded blocker still outranks it (the `findingBlocker`
      // branch above owns that). An abstention that met an objective material
      // floor is already withheld above; one that met none still must not
      // certify, so it rides the reviewer-ruled `reviewer_declared_unknown`
      // material code — a model choice, not a fabricated defect and not a
      // silent approve. The reviewer's declared questions on a completed
      // decision (#1973) ride the ADVISORY projection upstream and never
      // withhold review-wide.
      const evidenceUnknowns = input.verdict === "request_changes"
        ? [
            ...materialUnknowns,
            dispositionEvidence("unverified_blocking_claim", "deterministic", "material", "model-verdict"),
          ]
        : input.verdict === "incomplete" && materialUnknowns.length === 0
          ? [
              dispositionEvidence("reviewer_declared_unknown", "reviewer", "material", "model-verdict"),
            ]
          : materialUnknowns;
      if (evidenceUnknowns.length > 0) {
        kind = "incomplete";
        reason = "material_unknown";
        materialUnknowns = evidenceUnknowns;
      } else if (
        input.verdictBearing
        && input.approvalScopeAllowed
        && input.exactHead
        && input.publicationHeadBound
      ) {
        kind = "approve";
        reason = "approval_certified";
      } else {
        // The review itself completed clean, but the objective certification
        // gates withheld the native approval. The withholding is part of THIS
        // disposition — kind `approve` always means a certified APPROVE.
        kind = "incomplete";
        reason = "approval_withheld";
      }
    }
  }

  const blockerProven = kind === "request_changes";
  // #1656 audit delta: certification is DERIVED from the kind, never an
  // independent authority — kind `approve` is emitted only above the full
  // APPROVE floor and always carries the APPROVE event.
  const approvalCertified = kind === "approve";
  const nativeEvent: FinalDispositionNativeEvent = blockerProven
    ? "REQUEST_CHANGES"
    : approvalCertified
      ? "APPROVE"
      : "COMMENT";
  const wording = kind === "request_changes"
    ? REQUEST_CHANGES_WORDING
    : kind === "incomplete"
      ? reason === "approval_withheld"
        ? // The review completed clean; the certification gates withheld the
          // native approval. On a verdict-bearing surface the line must never
          // read as a certified approval; on an advisory surface there is no
          // verdict-bearing event to contradict (pre-#1656 byte behavior).
          input.verdictBearing ? ADVISORY_APPROVE_WORDING : APPROVE_WORDING
        : incompleteWording(materialUnknowns)
      : kind === "approve"
        ? APPROVE_WORDING
        : reason === "degraded_no_evidence" ? DEGRADED_NO_EVIDENCE_WORDING : NO_VERDICT_WORDING;
  // #1994: the bounded source detail rides ONLY under `source_unavailable`,
  // so the persisted disposition never carries acquisition detail for a cause
  // that did not withhold the source.
  const sourceRefusal = reason === "source_unavailable" ? input.sourceRefusal : undefined;
  return {
    kind,
    reason,
    nativeEvent,
    blockerProven,
    approvalCertified,
    // Only a `material_unknown` abstention is EXPLAINED by its material
    // unknowns; other kinds record the evidence in the advisory/diagnostic
    // trail so the object stays explainable without implying a coverage
    // veto that did not fire.
    materialUnknowns: kind === "incomplete" && reason === "material_unknown" ? materialUnknowns : [],
    advisoryDiagnostics,
    recommendation: wording.recommendation,
    statement: wording.statement,
    ...(sourceRefusal !== undefined ? { sourceRefusal } : {}),
  };
}

/**
 * The metadata marker's `review_result`, projected from the authoritative
 * disposition (#1656) so the marker can never disagree with it: `issues`
 * for a proven defect; `partial` for a coverage abstention (a material
 * unknown) or an unavailable review; `findings`/`clean` when the review
 * itself completed — including an `approval_withheld` abstention, where
 * the review is complete and only the native certification was withheld
 * (fork scope policy, advisory surface). The `findings` state only exists
 * under the strict policy (every other policy keeps the v2 binary
 * vocabulary consumers rely on). Open non-blocking findings count only for
 * the completed states.
 */
export function reviewResultFromDisposition(
  disposition: { kind: FinalDispositionKind; reason: FinalDispositionReason },
  options: { strict: boolean; openFindings: number },
): "issues" | "partial" | "findings" | "clean" {
  if (disposition.kind === "request_changes") return "issues";
  if (disposition.kind === "unavailable") return "partial";
  if (disposition.kind === "incomplete" && disposition.reason === "material_unknown") return "partial";
  return options.strict && options.openFindings > 0 ? "findings" : "clean";
}


/**
 * Fail-closed parse for consumers of the `final-disposition.json` run-dir
 * artifact (the standalone `publish` CLI read-back). Exact closed
 * vocabularies for every field, booleans as booleans, and the core
 * coherence invariants the decision table guarantees. #1656 audit round 2:
 * the certification flag is strictly derived, and the evidence lists are
 * polarity-checked — a MATERIAL code may only appear in `materialUnknowns`
 * with materiality "material", an ADVISORY code only in
 * `advisoryDiagnostics` with materiality "advisory"; any cross-pairing (an
 * `approve` carrying a material code as advisory, a material code under
 * `advisoryDiagnostics`, …) is refused. Anything this refuses must be
 * treated as an unreadable disposition — never re-derived into an approval.
 */
export function parseFinalDisposition(value: unknown): FinalDisposition | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const kind = record.kind;
  const reason = record.reason;
  if (typeof kind !== "string" || !isFinalDispositionKind(kind)) return null;
  if (typeof reason !== "string" || !isFinalDispositionReason(reason)) return null;
  if (typeof record.nativeEvent !== "string"
    || !(record.nativeEvent === "REQUEST_CHANGES" || record.nativeEvent === "COMMENT" || record.nativeEvent === "APPROVE")) return null;
  if (typeof record.blockerProven !== "boolean" || typeof record.approvalCertified !== "boolean") return null;
  if (typeof record.recommendation !== "string" || typeof record.statement !== "string") return null;
  const evidence = parseEvidenceList(record.materialUnknowns, "material");
  const advisory = parseEvidenceList(record.advisoryDiagnostics, "advisory");
  if (evidence === null || advisory === null) return null;
  // #1994: the bounded source-refusal projection. Present-but-malformed is
  // refused whole (fail closed); it is valid ONLY under `source_unavailable`,
  // so acquisition detail can never ride another reason.
  const sourceRefusalPresent = record.sourceRefusal !== undefined;
  const sourceRefusal = parseSourceRefusal(record.sourceRefusal);
  if (sourceRefusalPresent && sourceRefusal === null) return null;
  if (sourceRefusal !== null && reason !== "source_unavailable") return null;
  // Coherence with the decision table's own outputs.
  if (kind === "request_changes" && (!record.blockerProven || evidence.length > 0)) return null;
  if (kind === "incomplete" && record.blockerProven) return null;
  if (kind === "approve" && record.blockerProven) return null;
  if (kind === "unavailable" && (record.blockerProven || evidence.length > 0)) return null;
  if (reason === "material_unknown" && (kind !== "incomplete" || evidence.length === 0)) return null;
  if (reason === "approval_withheld" && (kind !== "incomplete" || evidence.length > 0)) return null;
  if (reason === "disposition_unreadable" && kind !== "unavailable") return null;
  if ((reason === "no_verdict" || reason === "review_failed" || reason === "provider_unavailable" || reason === "source_unavailable" || reason === "context_limit" || reason === "degraded_no_evidence") && kind !== "unavailable") return null;
  if ((reason === "blocker_proven" || reason === "requirement_unmet") && kind !== "request_changes") return null;
  // The certification flag is strictly DERIVED: kind `approve` — and only
  // kind `approve` — is certified, and it always carries the APPROVE event.
  if (record.approvalCertified !== (kind === "approve")) return null;
  if ((reason === "approval_certified") !== (kind === "approve")) return null;
  // The COMPLETE native-event mapping: each kind carries exactly one event,
  // and every other pairing is a malformed disposition, never a re-derivation.
  const expectedEvent: string = kind === "request_changes"
    ? "REQUEST_CHANGES"
    : kind === "approve"
      ? "APPROVE"
      : "COMMENT";
  if (record.nativeEvent !== expectedEvent) return null;
  return {
    kind,
    reason,
    nativeEvent: record.nativeEvent as FinalDisposition["nativeEvent"],
    blockerProven: record.blockerProven,
    approvalCertified: record.approvalCertified,
    materialUnknowns: evidence,
    advisoryDiagnostics: advisory,
    recommendation: record.recommendation,
    statement: record.statement,
    ...(sourceRefusal !== null ? { sourceRefusal } : {}),
  };
}

function isFinalDispositionKind(value: string): value is FinalDispositionKind {
  return value === "request_changes" || value === "approve" || value === "incomplete" || value === "unavailable";
}

function isFinalDispositionReason(value: string): value is FinalDispositionReason {
  return (FINAL_DISPOSITION_REASONS as readonly string[]).includes(value);
}

/** #1994: closed acquisition-guard codes the typed source refusal may carry. */
const SOURCE_REFUSAL_CODES: readonly string[] = ["source_unavailable", "inventory_unavailable", "authority_refused"];
/** Numeric-limit fields, each a non-negative safe integer when present. */
const SOURCE_REFUSAL_NUMBER_FIELDS: readonly string[] = [
  "files_total", "manifest_rendered_lines", "manifest_omitted", "excerpts_retrieved",
  "excerpt_files_omitted", "diff_capture_bytes", "render_budget_bytes", "diff_limit_bytes", "diff_lower_bound_bytes",
];
const SOURCE_REFUSAL_DIFF_REASONS: readonly string[] = ["read_failed", "too_large"];

/** Fail-closed parse of the bounded source-refusal projection: a closed code,
 * a `numbers` object whose present numeric fields are non-negative safe
 * integers (or explicit `null` for the one nullable count), and a closed
 * `diff_reason` token when present. Anything else is `null` — never a
 * lenient partial. `undefined` (absent) is also `null`; the caller treats a
 * present-but-`null` result as a refusal. */
function parseSourceRefusal(value: unknown): FinalDispositionSourceRefusal | null {
  if (value === undefined) return null;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.code !== "string" || !SOURCE_REFUSAL_CODES.includes(record.code)) return null;
  const numbers = record.numbers;
  if (numbers === null || typeof numbers !== "object" || Array.isArray(numbers)) return null;
  const source = numbers as Record<string, unknown>;
  const parsed: Record<string, number | null | string> = {};
  for (const field of SOURCE_REFUSAL_NUMBER_FIELDS) {
    if (!(field in source)) continue;
    const v = source[field];
    if (v === null) {
      // Only the byte count permits an explicit null (unknown total).
      if (field !== "diff_capture_bytes") return null;
      parsed[field] = null;
    } else if (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER) {
      parsed[field] = v;
    } else {
      return null;
    }
  }
  if ("diff_reason" in source) {
    const dr = source.diff_reason;
    if (dr === null) parsed.diff_reason = null;
    else if (typeof dr === "string" && SOURCE_REFUSAL_DIFF_REASONS.includes(dr)) parsed.diff_reason = dr;
    else return null;
  }
  return {
    code: record.code as FinalDispositionSourceRefusal["code"],
    ...(typeof record.reason === "string" && record.reason.length <= 512 ? { reason: record.reason } : {}),
    numbers: parsed as FinalDispositionSourceRefusalNumbers,
  };
}

/** Parse one evidence list under a REQUIRED polarity: every entry must
 * carry the list's own materiality and a code from the matching closed set.
 * A cross-pairing is a malformed disposition, never a re-labeled one. */
function parseEvidenceList(value: unknown, polarity: "material" | "advisory"): DispositionEvidence[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const allowedCodes: readonly string[] = polarity === "material" ? MATERIAL_DISPOSITION_CODES : ADVISORY_DISPOSITION_CODES;
  const entries: DispositionEvidence[] = [];
  for (const item of value) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return null;
    const entry = item as Record<string, unknown>;
    const code = entry.code;
    if (typeof code !== "string" || !allowedCodes.includes(code)) return null;
    if (entry.ruledBy !== "deterministic" && entry.ruledBy !== "reviewer") return null;
    if (entry.materiality !== polarity) return null;
    if (typeof entry.subject !== "string" || entry.subject.length > DISPOSITION_SUBJECT_MAX_CHARS) return null;
    entries.push({
      code: code as DispositionEvidenceCode,
      ruledBy: entry.ruledBy,
      materiality: polarity,
      subject: entry.subject,
    });
  }
  return entries;
}

/**
 * The canonical disposition for a run whose serialized disposition record
 * was present but UNREADABLE or incoherent (#1656 audit round 2): an
 * unavailable abstention, never a legacy re-derivation. Publication
 * proceeds as a non-blocking COMMENT that certifies nothing.
 */
export function unreadableFinalDisposition(): FinalDisposition {
  return {
    kind: "unavailable",
    reason: "disposition_unreadable",
    nativeEvent: "COMMENT",
    blockerProven: false,
    approvalCertified: false,
    materialUnknowns: [],
    advisoryDiagnostics: [],
    recommendation: "🟡 **Automated recommendation: REVIEW UNAVAILABLE — the run's disposition record was unreadable; no conclusion is certified**",
    statement: "Review unavailable — the run's disposition record was unreadable; no conclusion is certified",
  };
}
