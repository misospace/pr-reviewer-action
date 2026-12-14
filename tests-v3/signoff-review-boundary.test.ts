import test from "node:test";
import assert from "node:assert/strict";
import { decideReviewBoundary } from "../src/disposition/review-boundary.js";
import type {
  ParsedSemanticReview,
  ResolvedCitation,
  ReviewBoundaryInput,
  ReviewDecision,
  SnapshotValidation,
} from "../src/disposition/review-boundary.js";

// Signoff review boundary: the pure accept/reject decision over a parsed
// semantic review, exact-head citations, applicable mandatory requirements,
// and prior material findings. No provider, no IO — the snapshot is injected.

const HEAD = "abc123def456abc123def456abc123def456abc123";

function makeSnapshot(locations: readonly string[]): SnapshotValidation {
  const set = new Set(locations);
  // Test snapshots key on the start line; the resolver still receives the
  // full parsed citation (end line where supplied).
  return { resolveLocation: ({ file, line }) => set.has(`${file}:${line}`) };
}

function makeReview(overrides: Partial<ParsedSemanticReview> = {}): ParsedSemanticReview {
  return {
    decision: "approve",
    summary: "Reviewed the diff and the related tests.",
    findings: [],
    unknowns: [],
    priorFindingChecks: [],
    ...overrides,
  };
}

function makeInput(overrides: Partial<ReviewBoundaryInput> = {}): ReviewBoundaryInput {
  return {
    reviewedHead: HEAD,
    review: null,
    mandatoryRequirements: [],
    mandatoryObservations: [],
    priorFindings: [],
    trustedResolutions: [],
    snapshot: makeSnapshot([]),
    ...overrides,
  };
}

test("no valid terminal reply marks the review unavailable", () => {
  const decision = decideReviewBoundary(makeInput());
  assert.equal(decision.result, "unavailable");
  assert.deepEqual(decision.reasons, ["review_unusable"]);
});

test("an unusable decision value never certifies anything", () => {
  const decision = decideReviewBoundary(
    makeInput({ review: makeReview({ decision: "maybe" as unknown as ReviewDecision }) }),
  );
  assert.equal(decision.result, "unavailable");
  assert.deepEqual(decision.reasons, ["review_unusable"]);
});

test("an unestablished reviewed head refuses certification", () => {
  const decision = decideReviewBoundary(makeInput({ reviewedHead: "", review: makeReview() }));
  assert.equal(decision.result, "unavailable");
  assert.deepEqual(decision.reasons, ["reviewed_head_unavailable"]);
});

test("a grounded material finding is accepted as request_changes", () => {
  const decision = decideReviewBoundary(
    makeInput({
      review: makeReview({
        decision: "request_changes",
        findings: [
          {
            citation: "src/auth.ts:42",
            explanation: "Token comparison skips expiry when the header is absent.",
          },
        ],
      }),
      snapshot: makeSnapshot(["src/auth.ts:42"]),
    }),
  );
  assert.equal(decision.result, "request_changes");
  assert.deepEqual(decision.reasons, ["grounded_blocker_proven"]);
  assert.equal(decision.groundedFindings.length, 1);
  assert.equal(decision.groundedFindings[0]?.file, "src/auth.ts");
  assert.equal(decision.groundedFindings[0]?.line, 42);
  assert.equal(decision.groundedFindings[0]?.endLine, null);
});

test("a diff-anchor citation rides the one canonical grammar", () => {
  const decision = decideReviewBoundary(
    makeInput({
      review: makeReview({
        decision: "request_changes",
        findings: [
          { citation: "src/queue.ts:+88-95", explanation: "Retry re-enqueues a settled job." },
        ],
      }),
      snapshot: makeSnapshot(["src/queue.ts:88"]),
    }),
  );
  assert.equal(decision.result, "request_changes");
  // The anchor resolves to its FIRST (new-side) line, exactly like the
  // requirement-trace and thread-settlement channels; the range end rides
  // along in the grounded provenance.
  assert.equal(decision.groundedFindings[0]?.line, 88);
  assert.equal(decision.groundedFindings[0]?.endLine, 95);
});

test("a citation the snapshot refuses never grounds a finding", () => {
  const decision = decideReviewBoundary(
    makeInput({
      review: makeReview({
        decision: "request_changes",
        findings: [
          { citation: "src/auth.ts:99", explanation: "Claims a defect at a vanished location." },
        ],
      }),
      snapshot: makeSnapshot([]),
    }),
  );
  // The claim has no usable grounding: reject for bounded recovery. The
  // boundary must not drop the blocker and retain an approval.
  assert.equal(decision.result, "unavailable");
  assert.deepEqual(decision.reasons, ["review_inconsistent"]);
  assert.equal(decision.groundedFindings.length, 0);
});

test("a citation alone does not prove a defect", () => {
  const decision = decideReviewBoundary(
    makeInput({
      review: makeReview({
        decision: "request_changes",
        findings: [{ citation: "src/auth.ts:42", explanation: "" }],
      }),
      snapshot: makeSnapshot(["src/auth.ts:42"]),
    }),
  );
  assert.equal(decision.result, "unavailable");
  assert.deepEqual(decision.reasons, ["review_inconsistent"]);
});

test("the snapshot resolver receives the full parsed citation including the range end", () => {
  const seen: ResolvedCitation[] = [];
  const decision = decideReviewBoundary(
    makeInput({
      review: makeReview({
        decision: "request_changes",
        findings: [
          { citation: "src/a.ts:12-30", explanation: "Range defect." },
          { citation: "src/b.ts:5", explanation: "Plain defect." },
          { citation: "src/x-12", explanation: "File-level defect." },
        ],
      }),
      snapshot: {
        resolveLocation: (citation) => {
          seen.push(citation);
          return true;
        },
      },
    }),
  );
  assert.equal(decision.result, "request_changes");
  // The range end is delivered where supplied; a bare path that merely ends
  // in digits (`src/x-12`) is file-level and reports no range end.
  assert.deepEqual(seen, [
    { file: "src/a.ts", line: 12, endLine: 30 },
    { file: "src/b.ts", line: 5, endLine: null },
    { file: "src/x-12", line: 1, endLine: null },
  ]);
});

test("a grounded defect outranks a contradictory approve", () => {
  const decision = decideReviewBoundary(
    makeInput({
      review: makeReview({
        decision: "approve",
        findings: [
          { citation: "src/auth.ts:42", explanation: "Token comparison skips expiry." },
        ],
      }),
      snapshot: makeSnapshot(["src/auth.ts:42"]),
    }),
  );
  assert.notEqual(decision.result, "approve");
  assert.equal(decision.result, "request_changes");
  assert.deepEqual(decision.reasons, ["grounded_blocker_proven"]);
  assert.equal(decision.groundedFindings.length, 1);
});

test("approve over ungrounded claims still fails closed", () => {
  const decision = decideReviewBoundary(
    makeInput({
      review: makeReview({
        decision: "approve",
        findings: [{ citation: "src/auth.ts:99", explanation: "An unverified blocker claim." }],
      }),
      snapshot: makeSnapshot([]),
    }),
  );
  assert.notEqual(decision.result, "approve");
  assert.equal(decision.result, "unavailable");
  assert.deepEqual(decision.reasons, ["review_inconsistent"]);
});

test("approve over named merge-critical unknowns is rejected", () => {
  const decision = decideReviewBoundary(
    makeInput({
      review: makeReview({ decision: "approve", unknowns: ["Does the retry stay idempotent?"] }),
    }),
  );
  assert.equal(decision.result, "unavailable");
  assert.deepEqual(decision.reasons, ["review_inconsistent"]);
});

test("request_changes without grounding or objective failure is rejected", () => {
  const decision = decideReviewBoundary(
    makeInput({ review: makeReview({ decision: "request_changes" }) }),
  );
  assert.equal(decision.result, "unavailable");
  assert.deepEqual(decision.reasons, ["review_inconsistent"]);
});

test("incomplete must name a concrete non-empty unknown", () => {
  const unnamed = decideReviewBoundary(
    makeInput({ review: makeReview({ decision: "incomplete" }) }),
  );
  assert.equal(unnamed.result, "unavailable");
  assert.deepEqual(unnamed.reasons, ["review_inconsistent"]);

  // Whitespace-only is not a concrete question.
  const whitespace = decideReviewBoundary(
    makeInput({ review: makeReview({ decision: "incomplete", unknowns: ["   "] }) }),
  );
  assert.equal(whitespace.result, "unavailable");
  assert.deepEqual(whitespace.reasons, ["review_inconsistent"]);

  // But a grounded defect still forces request_changes over the malformed
  // label — the defect outranks the contradictory review.
  const withGroundedDefect = decideReviewBoundary(
    makeInput({
      review: makeReview({
        decision: "incomplete",
        findings: [
          { citation: "src/auth.ts:42", explanation: "Token comparison skips expiry." },
        ],
      }),
      snapshot: makeSnapshot(["src/auth.ts:42"]),
    }),
  );
  assert.equal(withGroundedDefect.result, "request_changes");
  assert.deepEqual(withGroundedDefect.reasons, ["grounded_blocker_proven"]);
});

test("an exact-head failing mandatory requirement forces request_changes over approve", () => {
  const decision = decideReviewBoundary(
    makeInput({
      review: makeReview(),
      mandatoryRequirements: [{ id: "unit-tests" }],
      mandatoryObservations: [{ id: "unit-tests", head: HEAD, outcome: "fail" }],
    }),
  );
  assert.equal(decision.result, "request_changes");
  assert.deepEqual(decision.reasons, ["mandatory_requirement_unmet"]);
  assert.deepEqual(decision.unmetMandatoryFactIds, ["unit-tests"]);
});

test("a missing observation marks the requirement unsettled, not dropped", () => {
  const decision = decideReviewBoundary(
    makeInput({
      review: makeReview(),
      mandatoryRequirements: [{ id: "ci" }],
      mandatoryObservations: [],
    }),
  );
  // Applicability is never inferred from observations: the applicable
  // requirement with no observation stays a named unsettled fact.
  assert.equal(decision.result, "incomplete");
  assert.deepEqual(decision.reasons, ["mandatory_requirement_unsettled"]);
  assert.deepEqual(decision.unsettledMandatoryFactIds, ["ci"]);
  assert.notEqual(decision.result, "approve");
});

test("a stale-only observation proves nothing for the requirement", () => {
  const decision = decideReviewBoundary(
    makeInput({
      review: makeReview(),
      mandatoryRequirements: [{ id: "ci" }],
      mandatoryObservations: [{ id: "ci", head: "stale-head", outcome: "pass" }],
    }),
  );
  // A passing check on an older head proves nothing: the requirement is
  // still unsettled at the reviewed head.
  assert.equal(decision.result, "incomplete");
  assert.deepEqual(decision.unsettledMandatoryFactIds, ["ci"]);
  assert.notEqual(decision.result, "approve");
});

test("stale-head observations prove nothing in either direction", () => {
  const decision = decideReviewBoundary(
    makeInput({
      review: makeReview(),
      mandatoryRequirements: [{ id: "ci" }],
      mandatoryObservations: [
        { id: "ci", head: "stale-head", outcome: "fail" },
        { id: "ci", head: HEAD, outcome: "pass" },
      ],
    }),
  );
  // The stale failure does not force changes; only the exact-head pass
  // settles the requirement.
  assert.equal(decision.result, "approve");
  assert.deepEqual(decision.reasons, ["approved_clean"]);
});

test("an unsettled exact-head requirement is incomplete, not failure", () => {
  const decision = decideReviewBoundary(
    makeInput({
      review: makeReview(),
      mandatoryRequirements: [{ id: "ci" }],
      mandatoryObservations: [
        { id: "ci", head: HEAD, outcome: "pending" },
        { id: "ci", head: "stale-head", outcome: "fail" },
      ],
    }),
  );
  // Absence of an answer is not a negative finding: the stale fail proves
  // nothing, and the pending fact stays an open required question.
  assert.equal(decision.result, "incomplete");
  assert.deepEqual(decision.reasons, ["mandatory_requirement_unsettled"]);
  assert.notEqual(decision.result, "request_changes");
});

test("a confirmed failure dominates a concurrent same-head pass", () => {
  const decision = decideReviewBoundary(
    makeInput({
      review: makeReview(),
      mandatoryRequirements: [{ id: "ci" }],
      mandatoryObservations: [
        { id: "ci", head: HEAD, outcome: "pass" },
        { id: "ci", head: HEAD, outcome: "fail" },
      ],
    }),
  );
  assert.equal(decision.result, "request_changes");
  assert.deepEqual(decision.unmetMandatoryFactIds, ["ci"]);
});

test("a clean approve needs settled objective guards and settled priors", () => {
  const decision = decideReviewBoundary(
    makeInput({
      review: makeReview({
        priorFindingChecks: [
          {
            id: "pf-1",
            state: "resolved",
            citation: "src/retry.ts:20",
            explanation: "The retry guard removes the path.",
          },
        ],
      }),
      mandatoryRequirements: [{ id: "ci" }],
      mandatoryObservations: [{ id: "ci", head: HEAD, outcome: "pass" }],
      priorFindings: [{ id: "pf-1" }],
      snapshot: makeSnapshot(["src/retry.ts:20"]),
    }),
  );
  assert.equal(decision.result, "approve");
  assert.deepEqual(decision.reasons, ["approved_clean"]);
  assert.deepEqual(decision.carriedPriorFindingIds, []);
  assert.deepEqual(decision.unresolvedPriorFindingIds, []);
});

test("a reviewer-declared incomplete with a concrete question is accepted", () => {
  const decision = decideReviewBoundary(
    makeInput({
      review: makeReview({ decision: "incomplete", unknowns: ["Does the migration hold on a replica?"] }),
    }),
  );
  assert.equal(decision.result, "incomplete");
  assert.deepEqual(decision.reasons, ["material_unknown_declared"]);
});

test("a supported prior blocker persists as a blocker", () => {
  const decision = decideReviewBoundary(
    makeInput({
      review: makeReview({
        decision: "request_changes",
        priorFindingChecks: [
          {
            id: "pf-9",
            state: "persists",
            citation: "src/queue.ts:88",
            explanation: "Retry still re-enqueues a settled job.",
          },
        ],
      }),
      snapshot: makeSnapshot(["src/queue.ts:88"]),
      priorFindings: [{ id: "pf-9" }],
    }),
  );
  assert.equal(decision.result, "request_changes");
  assert.deepEqual(decision.reasons, ["supported_prior_blocker"]);
  assert.deepEqual(decision.carriedPriorFindingIds, ["pf-9"]);
});

test("a supported prior blocker outranks a contradictory approve over a trusted resolution", () => {
  // Precedence: a grounded persistence claim carries whatever else the rows
  // and the caller claim — a trusted resolution cannot erase a blocker the
  // current head still grounds.
  const decision = decideReviewBoundary(
    makeInput({
      review: makeReview({
        decision: "approve",
        priorFindingChecks: [
          {
            id: "pf-9",
            state: "persists",
            citation: "src/queue.ts:88",
            explanation: "Retry still re-enqueues a settled job.",
          },
        ],
      }),
      trustedResolutions: [{ id: "pf-9", reason: "Settled on the forge." }],
      snapshot: makeSnapshot(["src/queue.ts:88"]),
      priorFindings: [{ id: "pf-9" }],
    }),
  );
  assert.equal(decision.result, "request_changes");
  assert.deepEqual(decision.reasons, ["supported_prior_blocker"]);
  assert.deepEqual(decision.carriedPriorFindingIds, ["pf-9"]);
});

test("a duplicate conflicting row cannot erase a grounded blocker", () => {
  // The resolved row comes FIRST: a first-match settlement must never erase
  // the grounded persistence claim.
  const decision = decideReviewBoundary(
    makeInput({
      review: makeReview({
        decision: "request_changes",
        priorFindingChecks: [
          {
            id: "pf-9",
            state: "resolved",
            citation: "src/queue.ts:10",
            explanation: "Settled by the retry guard.",
          },
          {
            id: "pf-9",
            state: "persists",
            citation: "src/queue.ts:88",
            explanation: "Retry still re-enqueues a settled job.",
          },
        ],
      }),
      snapshot: makeSnapshot(["src/queue.ts:10", "src/queue.ts:88"]),
      priorFindings: [{ id: "pf-9" }],
    }),
  );
  assert.equal(decision.result, "request_changes");
  assert.deepEqual(decision.carriedPriorFindingIds, ["pf-9"]);
  assert.deepEqual(decision.unresolvedPriorFindingIds, []);
});

test("an old blocker is not copied onto a new head without support", () => {
  const ungrounded = makeInput({
    review: makeReview({
      decision: "approve",
      priorFindingChecks: [{ id: "pf-9", state: "persists" }],
    }),
    priorFindings: [{ id: "pf-9" }],
  });
  const asIncomplete = decideReviewBoundary(ungrounded);
  assert.equal(asIncomplete.result, "incomplete");
  assert.deepEqual(asIncomplete.reasons, ["prior_finding_unresolved"]);
  assert.deepEqual(asIncomplete.carriedPriorFindingIds, []);
  assert.deepEqual(asIncomplete.unresolvedPriorFindingIds, ["pf-9"]);

  // The same unsupported claim presented as a change request is rejected,
  // never published as an ungrounded blocker.
  const asChangeRequest = decideReviewBoundary({
    ...ungrounded,
    review: makeReview({
      decision: "request_changes",
      priorFindingChecks: [{ id: "pf-9", state: "persists" }],
    }),
  });
  assert.equal(asChangeRequest.result, "unavailable");
  assert.deepEqual(asChangeRequest.reasons, ["review_inconsistent"]);
});

test("a resolved prior needs a grounded citation plus reason", () => {
  const unreasoned = decideReviewBoundary(
    makeInput({
      review: makeReview({
        priorFindingChecks: [{ id: "pf-1", state: "resolved", explanation: "Looks fixed." }],
      }),
      priorFindings: [{ id: "pf-1" }],
    }),
  );
  assert.equal(unreasoned.result, "incomplete");
  assert.deepEqual(unreasoned.unresolvedPriorFindingIds, ["pf-1"]);

  const ungroundedCitation = decideReviewBoundary(
    makeInput({
      review: makeReview({
        priorFindingChecks: [
          { id: "pf-1", state: "resolved", citation: "src/gone.ts:5", explanation: "Moved." },
        ],
      }),
      priorFindings: [{ id: "pf-1" }],
      snapshot: makeSnapshot([]),
    }),
  );
  assert.equal(ungroundedCitation.result, "incomplete");
  assert.deepEqual(ungroundedCitation.unresolvedPriorFindingIds, ["pf-1"]);
});

test("a trusted caller resolution settles an ungrounded prior", () => {
  const settled = decideReviewBoundary(
    makeInput({
      review: makeReview(),
      trustedResolutions: [{ id: "pf-1", reason: "Settled authoritatively on the forge." }],
      priorFindings: [{ id: "pf-1" }],
    }),
  );
  assert.equal(settled.result, "approve");
  assert.deepEqual(settled.reasons, ["approved_clean"]);

  // An empty reason settles nothing.
  const emptyReason = decideReviewBoundary(
    makeInput({
      review: makeReview(),
      trustedResolutions: [{ id: "pf-1", reason: "" }],
      priorFindings: [{ id: "pf-1" }],
    }),
  );
  assert.equal(emptyReason.result, "incomplete");
  assert.deepEqual(emptyReason.unresolvedPriorFindingIds, ["pf-1"]);
});

test("an unchecked prior finding stays an unanswered question, never an approval", () => {
  const decision = decideReviewBoundary(
    makeInput({ review: makeReview(), priorFindings: [{ id: "pf-1" }] }),
  );
  assert.equal(decision.result, "incomplete");
  assert.deepEqual(decision.reasons, ["prior_finding_unresolved"]);
  assert.deepEqual(decision.unresolvedPriorFindingIds, ["pf-1"]);
});

test("an established failure is not erased by unrelated unknowns or junk claims", () => {
  const decision = decideReviewBoundary(
    makeInput({
      review: makeReview({
        decision: "incomplete",
        unknowns: ["Is the rollout feature-flagged everywhere?"],
        findings: [
          { citation: "src/auth.ts:42", explanation: "Token comparison skips expiry." },
          { citation: "prose only", explanation: "" },
        ],
      }),
      mandatoryRequirements: [{ id: "ci" }],
      mandatoryObservations: [{ id: "ci", head: HEAD, outcome: "pending" }],
      snapshot: makeSnapshot(["src/auth.ts:42"]),
    }),
  );
  assert.equal(decision.result, "request_changes");
  assert.deepEqual(decision.reasons, ["grounded_blocker_proven"]);
  // The grounded finding survives beside the ungrounded junk claim.
  assert.equal(decision.groundedFindings.length, 1);
});