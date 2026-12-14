/**
 * Signoff review boundary: the ONE deterministic, pure decision point that
 * accepts or rejects a parsed semantic review against the authorized
 * exact-head snapshot (signoff semantic cutover).
 *
 * Scope:
 * - The review loop owns the model conversation, parsing, and bounded
 *   recovery. This module consumes an ALREADY-PARSED review plus objective
 *   facts; it never re-parses model output, keeps no evidence ledger, and
 *   performs no IO.
 * - Citations reuse the one canonical grammar (`parseCitationLocation`).
 *   Parsing accepts; the injected snapshot validator vouches, receiving the
 *   full parsed citation including the range end where supplied. A citation
 *   alone never proves a defect — a material finding also needs its failure
 *   condition and effect.
 * - Objective mandatory facts: applicability (trusted policy) is separate
 *   from observation. Every applicable requirement must be settled at the
 *   exact reviewed head; an observation at another head proves nothing in
 *   either direction, and a missing observation, a stale-only observation,
 *   or a non-pass/fail outcome is an unsettled absence — never a dropped
 *   requirement, never a negative finding.
 * - Prior material findings keep their forge identity and become a carried
 *   blocker only when the current review SUPPORTS them with a grounded
 *   current-head citation. Resolution needs a grounded citation plus reason,
 *   or a trusted caller-held resolution; duplicate conflicting rows never
 *   let a first match erase a blocker. An unsettled prior stays a named
 *   material question.
 *
 * This module decides the review RESULT only. Write authorization is a
 * separate concern the publisher checks against fresh forge state before
 * writing: nothing here can grant or withhold a write, and a valid
 * REQUEST_CHANGES can exist even when the run is no longer authorized to
 * submit it.
 *
 * Deterministic decision order (semantic cutover record):
 * 1. Reviewed head unestablished, or no usable terminal reply → unavailable.
 * 2. A known valid material defect (grounded finding, proven-unmet
 *    mandatory requirement, or supported prior blocker) outranks a
 *    contradictory label: it returns request_changes and never an approval.
 * 3. Unverified-only claims (approve over ungrounded findings or named
 *    unknowns), an ungrounded request_changes claim, or an INCOMPLETE with
 *    no concrete non-empty unknown → rejected as unavailable with
 *    `review_inconsistent`; the loop performs bounded recovery. The boundary
 *    never drops a claimed blocker to retain an approval.
 * 4. Named merge-critical unknown, unsettled applicable mandatory
 *    requirement, or unsettled prior material finding → incomplete, naming
 *    the question or required fact.
 * 5. Otherwise → approve.
 */

import { citationNamesExplicitLine, parseCitationLocation } from "../enforcement/citations.js";

/** The closed decision vocabulary of a parsed semantic review. */
export const REVIEW_DECISIONS = ["approve", "request_changes", "incomplete"] as const;
export type ReviewDecision = (typeof REVIEW_DECISIONS)[number];

/** One defect claim: a citation in the canonical grammar plus the failure
 * condition and effect. Materiality is the reviewer's semantic judgment; the
 * boundary verifies grounding only, never re-weighs the defect. */
export interface ReviewFindingClaim {
  readonly citation: string;
  readonly explanation: string;
}

/** The reviewer's recheck of one prior material finding (forge identity).
 * `persists` carries current-head evidence; `resolved` must carry a grounded
 * current-head citation plus a reason — an ungrounded or unreasoned claim,
 * in either direction, settles nothing and never erases a blocker. */
export interface PriorFindingCheck {
  readonly id: string;
  readonly state: "persists" | "resolved";
  readonly citation?: string;
  readonly explanation?: string;
}

/** A resolution the trusted caller holds OUTSIDE the model conversation
 * (e.g. forge-side authoritative settlement with its reason). Model-authored
 * rows can never claim this channel; an empty reason settles nothing. */
export interface TrustedPriorResolution {
  readonly id: string;
  readonly reason: string;
}

/** The parsed semantic review the loop hands to the boundary. `summary` is
 * bounded review prose, opaque to this module. */
export interface ParsedSemanticReview {
  readonly decision: ReviewDecision;
  readonly summary: string;
  readonly findings: readonly ReviewFindingClaim[];
  /** Specific merge-critical questions; named for INCOMPLETE. */
  readonly unknowns: readonly string[];
  readonly priorFindingChecks: readonly PriorFindingCheck[];
}

/** One applicable mandatory requirement, per trusted policy. The loop
 * resolves applicability; the boundary never classifies, and every listed
 * requirement must be settled at the exact reviewed head. */
export interface MandatoryRequirement {
  readonly id: string;
}

/** One objective observation of a requirement, bound to the head it was
 * observed at. Only exact `pass`/`fail` outcomes at the reviewed head are
 * settled; every other value, or an observation at any other head, is an
 * absence of an answer — never a negative finding, and never a settlement
 * for a requirement first observed elsewhere. */
export interface MandatoryObservation {
  readonly id: string;
  readonly head: string;
  readonly outcome: string;
}

/** A prior material finding from forge history; identity stays forge. */
export interface PriorMaterialFinding {
  readonly id: string;
}

/** One citation resolved through the canonical grammar. The grammar
 * validates a range end and collapses the citable location to its start
 * line; `endLine` keeps the full citation for the snapshot resolver, and
 * is `null` when the citation named no range. */
export interface ResolvedCitation {
  readonly file: string;
  readonly line: number;
  readonly endLine: number | null;
}

/** Injected exact-head snapshot validation. The resolver receives the full
 * parsed citation — file, start line, and range end where supplied — and
 * proves it exists in the reviewed snapshot. Parsing accepts; this vouches. */
export interface SnapshotValidation {
  readonly resolveLocation: (citation: ResolvedCitation) => boolean;
}

/** Everything the boundary needs. All fields are objective run state or the
 * parsed review itself; no module holds hidden state between calls. */
export interface ReviewBoundaryInput {
  /** The exact reviewed head. Empty or missing means the reviewed revision
   * cannot be established and nothing can be certified. */
  readonly reviewedHead: string;
  /** `null` when the conversation produced no valid terminal reply. */
  readonly review: ParsedSemanticReview | null;
  /** Applicable mandatory requirements (trusted policy identity only). */
  readonly mandatoryRequirements: readonly MandatoryRequirement[];
  /** Objective observations, each bound to its observed head. A requirement
   * with no observation at the reviewed head — or only a stale-head one —
   * stays unsettled; applicability is never inferred from observations. */
  readonly mandatoryObservations: readonly MandatoryObservation[];
  /** Prior material findings the current review must recheck. */
  readonly priorFindings: readonly PriorMaterialFinding[];
  /** Caller-held trusted resolutions of prior findings. */
  readonly trustedResolutions: readonly TrustedPriorResolution[];
  readonly snapshot: SnapshotValidation;
}

/** Closed reason vocabulary: WHY the decision is what it is. */
export const REVIEW_BOUNDARY_REASONS = [
  /** No valid terminal reply, or an unusable decision value. */
  "review_unusable",
  /** Contradictory result; bounded recovery required before any publication. */
  "review_inconsistent",
  /** Reviewed revision cannot be established. */
  "reviewed_head_unavailable",
  /** Accepted: a finding whose citation parsed and the snapshot vouched for. */
  "grounded_blocker_proven",
  /** Accepted: applicable mandatory requirement proven unmet at the head. */
  "mandatory_requirement_unmet",
  /** Accepted: prior material finding supported at the current head. */
  "supported_prior_blocker",
  /** Incomplete: reviewer-declared material unknown (question named or
   * declared). */
  "material_unknown_declared",
  /** Incomplete: applicable mandatory fact unsettled at the head. */
  "mandatory_requirement_unsettled",
  /** Incomplete: prior material finding not settled at the current head. */
  "prior_finding_unresolved",
  /** Approved with the objective guards satisfied. */
  "approved_clean",
] as const;
export type ReviewBoundaryReason = (typeof REVIEW_BOUNDARY_REASONS)[number];

/** The review-result vocabulary — the same four kinds the publication seam
 * consumes. */
export type ReviewBoundaryResult = "request_changes" | "approve" | "incomplete" | "unavailable";

/** One finding the boundary accepted as grounded. */
export interface GroundedFinding {
  readonly citation: string;
  readonly file: string;
  readonly line: number;
  readonly endLine: number | null;
  readonly explanation: string;
}

/** The boundary decision: review result plus bounded provenance. Carries NO
 * write permission — publication authorization is checked separately by the
 * publisher against fresh forge state. */
export interface ReviewBoundaryDecision {
  readonly result: ReviewBoundaryResult;
  readonly reasons: readonly ReviewBoundaryReason[];
  /** Findings whose citation parsed in the canonical grammar and the
   * snapshot vouched for at the reviewed head. */
  readonly groundedFindings: readonly GroundedFinding[];
  /** Prior finding ids carried as current blockers (supported at head). */
  readonly carriedPriorFindingIds: readonly string[];
  /** Prior finding ids whose relevance remains an unanswered question. */
  readonly unresolvedPriorFindingIds: readonly string[];
  /** Applicable mandatory requirements proven unmet at the exact head. */
  readonly unmetMandatoryFactIds: readonly string[];
  /** Applicable mandatory requirements with no settled exact-head answer
   * (missing, stale-only, or unsettled observation) — the required facts an
   * incomplete decision must name. */
  readonly unsettledMandatoryFactIds: readonly string[];
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/** Read the range end from a citation the canonical grammar ALREADY
 * accepted. The grammar's parser collapses ranges to the start line, so the
 * end is read here from the exact suffix the grammar defines — gated by
 * `citationNamesExplicitLine`, so a bare path that merely ends in digits
 * (e.g. `src/x-12`) never reports a range end. Never an acceptance check:
 * `parseCitationLocation` alone decides validity. */
function citationEndLine(ref: string): number | null {
  if (!citationNamesExplicitLine(ref)) return null;
  const match = /-(\d+)(?::\d+)?$/.exec(ref.trim());
  if (match === null) return null;
  const end = Number(match[1]);
  return Number.isSafeInteger(end) ? end : null;
}

/** Ground one claim: canonical grammar parse + snapshot vouch + non-empty
 * explanation. Any gap means the claim is not a usable material finding. */
function groundClaim(
  claim: ReviewFindingClaim | undefined | null,
  snapshot: SnapshotValidation | undefined | null,
): GroundedFinding | null {
  if (!claim || typeof claim !== "object") return null;
  if (!isNonEmptyString(claim.explanation)) return null;
  const location = parseCitationLocation(claim.citation);
  if (location === null) return null;
  if (typeof snapshot?.resolveLocation !== "function") return null;
  const citation: ResolvedCitation = {
    file: location.file,
    line: location.line,
    endLine: citationEndLine(claim.citation),
  };
  if (!snapshot.resolveLocation(citation)) return null;
  return {
    citation: claim.citation,
    file: location.file,
    line: location.line,
    endLine: citation.endLine,
    explanation: claim.explanation,
  };
}

/** Settle every prior material finding against the reviewer's recheck and
 * the caller's trusted resolutions. Precedence per finding id, evaluated
 * over ALL rows for that id — a duplicate conflicting row never lets a first
 * match erase an established blocker:
 * 1. any grounded `persists` row carries the blocker forward, whatever the
 *    other rows claim;
 * 2. otherwise a trusted caller-held resolution (non-empty reason) settles;
 * 3. otherwise a `resolved` row settles only with a grounded current-head
 *    citation plus reason;
 * 4. otherwise the finding stays an unresolved material question. */
function settlePriorFindings(
  priorFindings: readonly PriorMaterialFinding[],
  checks: readonly PriorFindingCheck[],
  trustedResolutions: readonly TrustedPriorResolution[],
  snapshot: SnapshotValidation | undefined | null,
): { carried: string[]; unresolved: string[] } {
  const carried = new Set<string>();
  const unresolved = new Set<string>();
  for (const prior of priorFindings) {
    if (!prior || !isNonEmptyString(prior.id)) continue;
    const id = prior.id;
    const rows = checks.filter((row) => row && row.id === id);
    const persistsGrounded = rows.some(
      (row) =>
        row.state === "persists" &&
        groundClaim(
          { citation: row.citation ?? "", explanation: row.explanation ?? "" },
          snapshot,
        ) !== null,
    );
    if (persistsGrounded) {
      carried.add(id);
      continue;
    }
    const trusted = trustedResolutions.find(
      (resolution) => resolution && resolution.id === id && isNonEmptyString(resolution.reason),
    );
    if (trusted !== undefined) continue;
    const resolvedGrounded = rows.some(
      (row) =>
        row.state === "resolved" &&
        groundClaim(
          { citation: row.citation ?? "", explanation: row.explanation ?? "" },
          snapshot,
        ) !== null,
    );
    if (resolvedGrounded) continue;
    unresolved.add(id);
  }
  return { carried: [...carried], unresolved: [...unresolved] };
}

/** Accept or reject the parsed semantic review against the authorized
 * snapshot. Pure: same input, same decision; no IO, no state. */
export function decideReviewBoundary(input: ReviewBoundaryInput): ReviewBoundaryDecision {
  const noProvenance = {
    groundedFindings: [] as readonly GroundedFinding[],
    carriedPriorFindingIds: [] as readonly string[],
    unresolvedPriorFindingIds: [] as readonly string[],
    unmetMandatoryFactIds: [] as readonly string[],
    unsettledMandatoryFactIds: [] as readonly string[],
  };
  if (!input || typeof input !== "object") {
    return { result: "unavailable", reasons: ["review_unusable"], ...noProvenance };
  }

  // The reviewed revision must be established before anything can be
  // certified against it.
  if (!isNonEmptyString(input.reviewedHead)) {
    return { result: "unavailable", reasons: ["reviewed_head_unavailable"], ...noProvenance };
  }

  const review = input.review;
  if (!review || typeof review !== "object") {
    return { result: "unavailable", reasons: ["review_unusable"], ...noProvenance };
  }
  const decision = review.decision;
  if (!REVIEW_DECISIONS.includes(decision)) {
    return { result: "unavailable", reasons: ["review_unusable"], ...noProvenance };
  }

  const claims: readonly ReviewFindingClaim[] = Array.isArray(review.findings) ? review.findings : [];
  const groundedFindings = claims
    .map((claim) => groundClaim(claim, input.snapshot))
    .filter((g): g is GroundedFinding => g !== null);
  const unknowns: readonly string[] = Array.isArray(review.unknowns)
    ? review.unknowns.filter((u) => isNonEmptyString(u))
    : [];
  const checks: readonly PriorFindingCheck[] = Array.isArray(review.priorFindingChecks)
    ? review.priorFindingChecks
    : [];
  const priorFindings: readonly PriorMaterialFinding[] = Array.isArray(input.priorFindings)
    ? input.priorFindings
    : [];
  const trustedResolutions: readonly TrustedPriorResolution[] = Array.isArray(
    input.trustedResolutions,
  )
    ? input.trustedResolutions
    : [];
  const { carried, unresolved } = settlePriorFindings(
    priorFindings,
    checks,
    trustedResolutions,
    input.snapshot,
  );
  // Applicability is separate from observation: EVERY applicable requirement
  // must be settled at the exact reviewed head. An observation at another
  // head proves nothing in either direction, a missing observation, a
  // stale-only observation, or a non-pass/fail outcome is an unsettled
  // absence — never silently dropped.
  const requirements: readonly MandatoryRequirement[] = Array.isArray(input.mandatoryRequirements)
    ? input.mandatoryRequirements
    : [];
  const observations: readonly MandatoryObservation[] = Array.isArray(input.mandatoryObservations)
    ? input.mandatoryObservations
    : [];
  const failedIds = new Set<string>();
  const passedIds = new Set<string>();
  for (const observation of observations) {
    if (!observation || !isNonEmptyString(observation.id)) continue;
    if (observation.head !== input.reviewedHead) continue;
    if (observation.outcome === "fail") failedIds.add(observation.id);
    else if (observation.outcome === "pass") passedIds.add(observation.id);
  }
  const unmetMandatoryFactIds: string[] = [];
  const unsettledMandatoryFactIds: string[] = [];
  for (const requirement of requirements) {
    if (!requirement || !isNonEmptyString(requirement.id)) continue;
    // A confirmed failure dominates a concurrent same-head pass.
    if (failedIds.has(requirement.id)) unmetMandatoryFactIds.push(requirement.id);
    else if (!passedIds.has(requirement.id)) unsettledMandatoryFactIds.push(requirement.id);
  }
  const provenance = {
    groundedFindings,
    carriedPriorFindingIds: carried,
    unresolvedPriorFindingIds: unresolved,
    unmetMandatoryFactIds,
    unsettledMandatoryFactIds,
  };

  const establishedFailure =
    groundedFindings.length > 0 || unmetMandatoryFactIds.length > 0 || carried.length > 0;

  // Contradiction guards — evaluated only while no failure is established:
  // a known valid material defect outranks a contradictory label (a grounded
  // blocker under approve becomes request_changes, never an approval).
  // Unverified-only claims still fail closed: reject for bounded recovery,
  // never drop the claim and never approve. INCOMPLETE must name a concrete
  // non-empty unknown; an unnamed claim is unusable unless an established
  // failure already forces request_changes.
  if (!establishedFailure) {
    if (decision === "approve" && (claims.length > 0 || unknowns.length > 0)) {
      return { result: "unavailable", reasons: ["review_inconsistent"], ...provenance };
    }
    if (decision === "request_changes") {
      return { result: "unavailable", reasons: ["review_inconsistent"], ...provenance };
    }
    if (decision === "incomplete" && unknowns.length === 0) {
      return { result: "unavailable", reasons: ["review_inconsistent"], ...provenance };
    }
  }

  const failureReasons: ReviewBoundaryReason[] = [];
  if (groundedFindings.length > 0) failureReasons.push("grounded_blocker_proven");
  if (unmetMandatoryFactIds.length > 0) failureReasons.push("mandatory_requirement_unmet");
  if (carried.length > 0) failureReasons.push("supported_prior_blocker");
  if (failureReasons.length > 0) {
    return { result: "request_changes", reasons: failureReasons, ...provenance };
  }

  const unknownReasons: ReviewBoundaryReason[] = [];
  if (decision === "incomplete" || unknowns.length > 0) unknownReasons.push("material_unknown_declared");
  if (unsettledMandatoryFactIds.length > 0) unknownReasons.push("mandatory_requirement_unsettled");
  if (unresolved.length > 0) unknownReasons.push("prior_finding_unresolved");
  if (unknownReasons.length > 0) {
    return { result: "incomplete", reasons: unknownReasons, ...provenance };
  }

  return { result: "approve", reasons: ["approved_clean"], ...provenance };
}
