/**
 * Signoff engine evidence: the ONE assembler that turns trusted producers
 * into the `decideReviewBoundary` feed (signoff semantic cutover).
 *
 * Scope:
 * - Pure and IO-free: every fact arrives already resolved by its owner
 *   (trusted config resolution, the head-pinned CI observation seam, the
 *   forge thread read). This module folds, never fetches, and holds no
 *   state between calls.
 * - Applicability is separate from observation. Mandatory requirements come
 *   ONLY from the trusted CI test-jobs config — every DECLARED leg (honored
 *   and refused) is applicable, the #1820 every-declared-leg rule. The
 *   masquerade fence rides with them: declared identities plus an
 *   untrusted workflow surface settle nothing, so every requirement stays
 *   unsettled instead of being silently dropped.
 * - Observations bind to the exact reviewed head or do not exist: an
 *   observation at another head, an observation whose first read has not
 *   landed, a pending leg, or a folded success without a raw success are
 *   absences — never negative findings, never settlement. The input is the
 *   structural `{headSha, checks}` both the bounded settlement and the live
 *   snapshot carry, so pending CI never blocks folding — it simply settles
 *   nothing. Checks arrive through the seam's ONE `ciGatingChecks` filter,
 *   so the action's own status and an independent reviewer's rows can never
 *   be folded here.
 * - No spoofing vector: the parsed review is NOT an input. Model-authored
 *   text (verdict fields, prior-finding answers, resolutions) can never
 *   mint a requirement, an observation, or a trusted resolution. A
 *   physically resolved thread is an investigation lead, never a resolution
 *   (#1681: `is_resolved` is not semantic authority) — resolutions pass
 *   through from the caller only.
 * - Prior findings keep forge identity and #1663 authorship: unresolved
 *   material (blocker/major) finding roots, read through the exported
 *   `enforcementView` projection so a proven human root never resurrects a
 *   blocking severity and a marker-bearing unproven root stays carried. An
 *   unavailable listing carries nothing; an incomplete listing (#1645)
 *   carries the positively-known unresolved material roots and discloses
 *   the gap — it never claims completeness.
 * - Gaps are a closed vocabulary with bounded detail: absence of evidence
 *   is disclosed, never invented, never silent.
 */

import { enforcementView, type ReviewThread, type ThreadAuthorship } from "../context/review-threads.js";
import type { TrustedCiJobs, TrustedCiTestScope } from "../config/ci-test-jobs.js";
import type { ExternalCheck } from "../platform/normalize.js";
import type {
  MandatoryObservation,
  MandatoryRequirement,
  PriorMaterialFinding,
  TrustedPriorResolution,
} from "./review-boundary.js";

/** Requirement ids for trusted CI test-jobs legs. The prefix keeps the
 * vocabulary self-describing in artifacts; only this module mints it. */
export const CI_TEST_JOB_REQUIREMENT_PREFIX = "ci-test-job:";

export function ciTestJobRequirementId(identity: string): string {
  return `${CI_TEST_JOB_REQUIREMENT_PREFIX}${identity}`;
}

/** Closed gap vocabulary: WHY a fact is absent from the feed. */
export const SIGNOFF_EVIDENCE_GAP_CODES = [
  /** Reviewed head empty/unusable: nothing can be bound to it. */
  "reviewed_head_unavailable",
  /** Trusted CI config was not resolved this run: applicability unknown. */
  "trusted_ci_config_unresolved",
  /** No head-pinned CI observation reached the assembler. */
  "ci_observation_unavailable",
  /** The observation binds to another head: it proves nothing either way. */
  "ci_observation_head_mismatch",
  /** The observation carries no landed read: no check list, no CI answer. */
  "ci_observation_unresolved",
  /** Declared identities plus an untrusted workflow surface: the #1820
   * masquerade fence — no evidence settles anything this run. */
  "ci_workflow_surface_untrusted",
  /** More than one same-head check claims a declared identity: ambiguous,
   * never first-match settled. */
  "ci_identity_ambiguous",
  /** Forge thread read failed or is unsupported: priors unknown, disclosed. */
  "prior_threads_unavailable",
  /** Thread listing declared incomplete (#1645): the positively-known
   * unresolved material roots are carried, but the listing cannot vouch
   * for completeness — the gap stays disclosed. */
  "prior_thread_listing_incomplete",
  /** Caller-supplied resolution rows failed shape validation and were
   * dropped (count in detail). */
  "trusted_resolution_malformed",
] as const;
export type SignoffEvidenceGapCode = (typeof SIGNOFF_EVIDENCE_GAP_CODES)[number];

export interface SignoffEvidenceGap {
  readonly code: SignoffEvidenceGapCode;
  /** Bounded, non-secret discriminator (e.g. the ambiguous identity). */
  readonly detail?: string;
}

/** #1663/#1681 provenance for one carried prior finding. The boundary
 * consumes the id; the engine discloses or reconciles against this. */
export interface SignoffPriorFindingProvenance {
  readonly threadId: string;
  readonly authorship: ThreadAuthorship;
  readonly path: string | null;
  readonly line: number | null;
  readonly outdated: boolean;
  /** #1681: the forge-proven review submission owning the thread root,
   * when the read carries one. Absent means unassociated, never guessed. */
  readonly parentReviewId?: string;
}

/** Structural CI observation: the `{headSha, checks}` pair both the
 * bounded settlement (`settled()`) and the live snapshot (`current()`)
 * carry. The fold reads terminal per-check state only, so how the
 * observation ended is irrelevant — pending CI simply settles nothing. */
export interface SignoffCiObservation {
  readonly headSha: string;
  readonly checks: readonly ExternalCheck[] | null;
}

export interface SignoffEvidenceInput {
  /** The exact reviewed head every observation must bind to. */
  readonly reviewedHead: string;
  /** Trusted CI test-jobs config resolved by its owner. `null` means it was
   * NOT resolved this run (disclosed); an empty config means nothing was
   * declared (no gap). */
  readonly trustedCiJobs: TrustedCiJobs | null;
  /** The head-pinned CI observation (settlement or live snapshot), or
   * `null` when no observation was taken. */
  readonly ciObservation: SignoffCiObservation | null;
  /** Parsed forge threads, or `null` when the read failed/was unsupported. */
  readonly priorThreads: readonly ReviewThread[] | null;
  /** `false` when the listing was capped or a sub-read failed (#1645). */
  readonly priorThreadsComplete: boolean;
  /** Caller-held trusted resolutions; never derived from thread state. */
  readonly trustedResolutions?: readonly TrustedPriorResolution[];
}

export interface SignoffBoundaryEvidence {
  readonly mandatoryRequirements: readonly MandatoryRequirement[];
  readonly mandatoryObservations: readonly MandatoryObservation[];
  readonly priorFindings: readonly PriorMaterialFinding[];
  readonly trustedResolutions: readonly TrustedPriorResolution[];
  readonly priorFindingProvenance: readonly SignoffPriorFindingProvenance[];
  readonly gaps: readonly SignoffEvidenceGap[];
}

/** Material severities the boundary carries as prior findings; minor and
 * informational findings stay rendering-only (the engine's material-claims
 * filter uses the same vocabulary). */
const MATERIAL_PRIOR_SEVERITIES: ReadonlySet<string> = new Set(["blocker", "major"]);

/** Mirrors MAX_CI_TEST_JOB_IDENTITY_CHARS in the config module; kept local
 * to avoid a runtime dependency for a display bound. */
const MAX_GAP_DETAIL_CHARS = 200;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function boundedDetail(value: string): string {
  return value.length > MAX_GAP_DETAIL_CHARS ? value.slice(0, MAX_GAP_DETAIL_CHARS) : value;
}

/** One trusted test-jobs declaration map for the run. Honored identities
 * win over refused ones on a collision; the union is the declared-leg set
 * the #1820 rule makes applicable. */
function declaredLegs(trustedCiJobs: TrustedCiJobs): Map<string, TrustedCiTestScope> {
  return new Map<string, TrustedCiTestScope>([...trustedCiJobs.refusedJobs, ...trustedCiJobs.jobs]);
}

/** Fold trusted producers into the boundary feed. Same input, same output;
 * no IO, no clock, no model input. */
export function assembleSignoffEvidence(input: SignoffEvidenceInput): SignoffBoundaryEvidence {
  const gaps: SignoffEvidenceGap[] = [];
  const reviewedHead = typeof input.reviewedHead === "string" ? input.reviewedHead : "";
  if (reviewedHead.trim() === "") {
    return {
      mandatoryRequirements: [],
      mandatoryObservations: [],
      priorFindings: [],
      trustedResolutions: [],
      priorFindingProvenance: [],
      gaps: [{ code: "reviewed_head_unavailable" }],
    };
  }

  // ---- Applicability: trusted policy only -------------------------------
  const trustedCiJobs = input.trustedCiJobs;
  const mandatoryRequirements: MandatoryRequirement[] = [];
  const mandatoryObservations: MandatoryObservation[] = [];
  if (trustedCiJobs === null || trustedCiJobs === undefined) {
    gaps.push({ code: "trusted_ci_config_unresolved" });
  } else {
    const legs = declaredLegs(trustedCiJobs);
    for (const identity of legs.keys()) {
      mandatoryRequirements.push({ id: ciTestJobRequirementId(identity) });
    }
    // ---- Observation: same-head forge facts only ------------------------
    const observation = input.ciObservation;
    if (observation === null || observation === undefined) {
      gaps.push({ code: "ci_observation_unavailable" });
    } else if (observation.headSha !== reviewedHead) {
      gaps.push({ code: "ci_observation_head_mismatch" });
    } else if (observation.checks === null) {
      gaps.push({ code: "ci_observation_unresolved" });
    } else if (
      (trustedCiJobs.jobs.size > 0 || trustedCiJobs.identitiesRefused)
      && !trustedCiJobs.workflowSurfaceTrusted
    ) {
      // #1820 masquerade fence: the PR can mint any check name while the
      // workflow surface is untrusted, so no evidence settles anything.
      gaps.push({ code: "ci_workflow_surface_untrusted" });
    } else {
      const checks = observation.checks;
      for (const [identity] of legs) {
        // The trusted identity grammar: exact trimmed name equality.
        const matches = checks.filter(
          (check) => isNonEmptyString(check.name) && check.name.trim() === identity,
        );
        if (matches.length === 0) continue; // absence is never a finding
        if (matches.length > 1) {
          gaps.push({ code: "ci_identity_ambiguous", detail: boundedDetail(identity) });
          continue;
        }
        const check = matches[0]!;
        const id = ciTestJobRequirementId(identity);
        if (check.state === "failure") {
          // Failure-first: one red leg refutes the suite for this head.
          mandatoryObservations.push({ id, head: reviewedHead, outcome: "fail" });
        } else if (check.state === "success"
          && (check.conclusion === undefined || check.conclusion === "success")) {
          // A folded success with a non-success raw conclusion (skipped /
          // neutral collapsed green) means the leg did not run: absence.
          mandatoryObservations.push({ id, head: reviewedHead, outcome: "pass" });
        }
        // Any other state (pending, unknown) settles nothing.
      }
    }
  }

  // ---- Prior findings: forge identity with #1663 authorship -------------
  const priorFindings: PriorMaterialFinding[] = [];
  const priorFindingProvenance: SignoffPriorFindingProvenance[] = [];
  const priorThreads = input.priorThreads;
  if (priorThreads === null || priorThreads === undefined) {
    gaps.push({ code: "prior_threads_unavailable" });
  } else {
    if (!input.priorThreadsComplete) {
      // #1645: the listing cannot vouch for completeness, but the roots it
      // DID return are positively known — carry them and disclose the gap;
      // an incomplete listing must not hide a known prior blocker.
      gaps.push({ code: "prior_thread_listing_incomplete" });
    }
    const unresolved = priorThreads.filter(
      (thread) => thread !== null && typeof thread === "object"
        && isNonEmptyString(thread.threadId) && !thread.resolved,
    );
    const views = new Map(enforcementView(unresolved).map((view) => [view.thread_id, view]));
    const seen = new Set<string>();
    for (const thread of unresolved) {
      const view = views.get(thread.threadId);
      // `enforcementView` applies the #1663 finding-root rule: a proven
      // human root reads as non-finding (minor), a marker-bearing unproven
      // root stays a finding without blocking authority.
      if (view === undefined || !MATERIAL_PRIOR_SEVERITIES.has(view.severity)) continue;
      if (seen.has(thread.threadId)) continue;
      seen.add(thread.threadId);
      priorFindings.push({ id: thread.threadId });
      priorFindingProvenance.push({
        threadId: thread.threadId,
        authorship: view.authorship,
        path: view.path,
        line: view.line,
        outdated: Boolean(thread.outdated),
        ...(thread.parentReviewId !== undefined ? { parentReviewId: thread.parentReviewId } : {}),
      });
    }
  }

  // ---- Trusted resolutions: caller-held pass-through only ---------------
  const trustedResolutions: TrustedPriorResolution[] = [];
  let malformed = 0;
  for (const row of input.trustedResolutions ?? []) {
    if (row !== null && typeof row === "object"
      && isNonEmptyString(row.id) && isNonEmptyString(row.reason)) {
      trustedResolutions.push({ id: row.id, reason: row.reason });
    } else {
      malformed += 1;
    }
  }
  if (malformed > 0) {
    gaps.push({ code: "trusted_resolution_malformed", detail: String(malformed) });
  }

  return {
    mandatoryRequirements,
    mandatoryObservations,
    priorFindings,
    trustedResolutions,
    priorFindingProvenance,
    gaps,
  };
}