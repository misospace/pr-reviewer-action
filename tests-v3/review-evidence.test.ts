import test from "node:test";
import assert from "node:assert/strict";
import {
  assembleSignoffEvidence,
  CI_TEST_JOB_REQUIREMENT_PREFIX,
  ciTestJobRequirementId,
  type SignoffCiObservation,
  type SignoffEvidenceInput,
} from "../src/disposition/signoff-evidence.js";
import { decideReviewBoundary, type ParsedSemanticReview, type SnapshotValidation, type TrustedPriorResolution } from "../src/disposition/review-boundary.js";
import type { TrustedCiJobs, TrustedCiTestScope } from "../src/config/ci-test-jobs.js";
import type { ReviewThread, ThreadAuthorship } from "../src/context/review-threads.js";

// Signoff engine evidence: trusted producers in, boundary feed out. No
// provider, no IO — every fact is a synthetic fixture. The adversarial cases
// feed the spoofing vectors themselves: model-shaped extras, stale-head
// settlements, folded greens, forged markers, ambiguous identities.

const HEAD = "abc123def456abc123def456abc123def456abc123";
const OTHER_HEAD = "fed321cba0987654321fed321cba0987654321fed3";

function makeCiJobs(
  jobs: readonly (readonly [string, TrustedCiTestScope])[] = [],
  overrides: {
    readonly refused?: readonly (readonly [string, TrustedCiTestScope])[];
    readonly identitiesRefused?: boolean;
    readonly workflowSurfaceTrusted?: boolean;
  } = {},
): TrustedCiJobs {
  return {
    jobs: new Map(jobs),
    refusedJobs: new Map(overrides.refused ?? []),
    identitiesRefused: overrides.identitiesRefused ?? false,
    workflowSurfaceTrusted: overrides.workflowSurfaceTrusted ?? true,
  };
}

function makeObservation(
  overrides: Partial<SignoffCiObservation> = {},
): SignoffCiObservation {
  return {
    headSha: HEAD,
    checks: [],
    ...overrides,
  };
}

interface ThreadFixture {
  readonly threadId?: string;
  readonly resolved?: boolean;
  readonly outdated?: boolean;
  readonly authorship?: ThreadAuthorship;
  readonly own?: boolean;
  /** null renders an unlabeled root (the producer's minor default). */
  readonly severityLabel?: string | null;
  readonly path?: string;
  readonly line?: number | null;
  readonly parentReviewId?: string;
}

function makeThread(fixture: ThreadFixture = {}): ReviewThread {
  const label = fixture.severityLabel === undefined ? null : fixture.severityLabel;
  const body = label === null
    ? "Plain discussion without a finding label."
    : `**${label} (bug):** a prior concern about the cache key.`;
  return {
    threadId: fixture.threadId ?? "thread-1",
    path: fixture.path ?? "src/cache.ts",
    line: fixture.line ?? 42,
    originalLine: fixture.line ?? 42,
    resolved: fixture.resolved ?? false,
    outdated: fixture.outdated ?? false,
    comments: [{
      id: "comment-root",
      user: "review-bot",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      body,
      own: fixture.own ?? true,
    }],
    ...(fixture.authorship !== undefined ? { authorship: fixture.authorship } : {}),
    ...(fixture.parentReviewId !== undefined ? { parentReviewId: fixture.parentReviewId } : {}),
  };
}

function makeInput(overrides: Partial<SignoffEvidenceInput> = {}): SignoffEvidenceInput {
  return {
    reviewedHead: HEAD,
    trustedCiJobs: makeCiJobs(),
    ciObservation: makeObservation(),
    priorThreads: [],
    priorThreadsComplete: true,
    ...overrides,
  };
}

function gapCodes(evidence: ReturnType<typeof assembleSignoffEvidence>): string[] {
  return evidence.gaps.map((gap) => gap.code);
}

// ---- Applicability: trusted policy only ----------------------------------

test("declared trusted jobs — honored and refused — are applicable requirements", () => {
  const evidence = assembleSignoffEvidence(makeInput({
    trustedCiJobs: makeCiJobs([["unit", "unit"]], { refused: [["e2e", "e2e"]] }),
  }));
  assert.deepEqual([...evidence.mandatoryRequirements].map((r) => r.id).sort(), [
    ciTestJobRequirementId("e2e"),
    ciTestJobRequirementId("unit"),
  ]);
  assert.equal(CI_TEST_JOB_REQUIREMENT_PREFIX, "ci-test-job:");
  assert.deepEqual(evidence.gaps, []);
});

test("an unresolved trusted config discloses a gap and claims no applicability", () => {
  const evidence = assembleSignoffEvidence(makeInput({ trustedCiJobs: null }));
  assert.deepEqual(evidence.mandatoryRequirements, []);
  assert.deepEqual(evidence.mandatoryObservations, []);
  assert.ok(gapCodes(evidence).includes("trusted_ci_config_unresolved"));
});

test("an empty trusted config claims no requirements and no gap", () => {
  // Nothing declared is a resolved answer, not an unresolved config.
  const evidence = assembleSignoffEvidence(makeInput());
  assert.deepEqual(evidence.mandatoryRequirements, []);
  assert.deepEqual(evidence.gaps, []);
});

// ---- Observations: same-head forge facts only ----------------------------

test("a settled green check at the reviewed head observes a pass", () => {
  const evidence = assembleSignoffEvidence(makeInput({
    trustedCiJobs: makeCiJobs([["unit", "unit"]]),
    ciObservation: makeObservation({
      checks: [{ name: "unit", state: "success", conclusion: "success" }],
    }),
  }));
  assert.deepEqual(evidence.mandatoryObservations, [
    { id: "ci-test-job:unit", head: HEAD, outcome: "pass" },
  ]);
  assert.deepEqual(evidence.gaps, []);
});

test("a red leg at the reviewed head observes a fail — failure first", () => {
  const evidence = assembleSignoffEvidence(makeInput({
    trustedCiJobs: makeCiJobs([["unit", "unit"], ["e2e", "e2e"]]),
    ciObservation: makeObservation({
      checks: [
        { name: "unit", state: "success", conclusion: "success" },
        { name: "e2e", state: "failure", conclusion: "failure" },
      ],
    }),
  }));
  assert.deepEqual(evidence.mandatoryObservations, [
    { id: "ci-test-job:unit", head: HEAD, outcome: "pass" },
    { id: "ci-test-job:e2e", head: HEAD, outcome: "fail" },
  ]);
});

test("a pending leg is an absence, never a negative finding", () => {
  const evidence = assembleSignoffEvidence(makeInput({
    trustedCiJobs: makeCiJobs([["unit", "unit"]]),
    ciObservation: makeObservation({
      checks: [{ name: "unit", state: "pending" }],
    }),
  }));
  assert.deepEqual(evidence.mandatoryObservations, []);
  assert.deepEqual(evidence.gaps, []);
});

test("a live snapshot with terminal and pending legs folds only the terminal ones", () => {
  // The structural input is exactly what `current()` hands over mid-run: no
  // settlement vocabulary, just the head and the latest read.
  const evidence = assembleSignoffEvidence(makeInput({
    trustedCiJobs: makeCiJobs([["unit", "unit"], ["e2e", "e2e"]]),
    ciObservation: {
      headSha: HEAD,
      checks: [
        { name: "unit", state: "success", conclusion: "success" },
        { name: "e2e", state: "pending" },
      ],
    },
  }));
  assert.deepEqual(evidence.mandatoryObservations, [
    { id: "ci-test-job:unit", head: HEAD, outcome: "pass" },
  ]);
});

test("a folded success without a raw success does not pass", () => {
  const skipped = assembleSignoffEvidence(makeInput({
    trustedCiJobs: makeCiJobs([["unit", "unit"]]),
    ciObservation: makeObservation({ checks: [{ name: "unit", state: "success", conclusion: "skipped" }] }),
  }));
  assert.deepEqual(skipped.mandatoryObservations, []);
  const neutral = assembleSignoffEvidence(makeInput({
    trustedCiJobs: makeCiJobs([["unit", "unit"]]),
    ciObservation: makeObservation({ checks: [{ name: "unit", state: "success", conclusion: "neutral" }] }),
  }));
  assert.deepEqual(neutral.mandatoryObservations, []);
  // No raw conclusion at all: the folded success stands.
  const bare = assembleSignoffEvidence(makeInput({
    trustedCiJobs: makeCiJobs([["unit", "unit"]]),
    ciObservation: makeObservation({ checks: [{ name: "unit", state: "success" }] }),
  }));
  assert.deepEqual(bare.mandatoryObservations, [{ id: "ci-test-job:unit", head: HEAD, outcome: "pass" }]);
});

test("an observation at another head proves nothing in either direction", () => {
  const evidence = assembleSignoffEvidence(makeInput({
    trustedCiJobs: makeCiJobs([["unit", "unit"]]),
    ciObservation: makeObservation({
      headSha: OTHER_HEAD,
      checks: [{ name: "unit", state: "success", conclusion: "success" }],
    }),
  }));
  assert.deepEqual(evidence.mandatoryObservations, []);
  assert.deepEqual(evidence.mandatoryRequirements, [{ id: "ci-test-job:unit" }]);
  assert.ok(gapCodes(evidence).includes("ci_observation_head_mismatch"));
});

test("an observation without a landed read discloses a gap and observes nothing", () => {
  const noRead = assembleSignoffEvidence(makeInput({
    trustedCiJobs: makeCiJobs([["unit", "unit"]]),
    ciObservation: makeObservation({ checks: null }),
  }));
  assert.deepEqual(noRead.mandatoryObservations, []);
  assert.ok(gapCodes(noRead).includes("ci_observation_unresolved"));
  const missing = assembleSignoffEvidence(makeInput({
    trustedCiJobs: makeCiJobs([["unit", "unit"]]),
    ciObservation: null,
  }));
  assert.ok(gapCodes(missing).includes("ci_observation_unavailable"));
});

test("an empty check list answers the observation without claiming a gap", () => {
  const evidence = assembleSignoffEvidence(makeInput({
    trustedCiJobs: makeCiJobs([["unit", "unit"]]),
    ciObservation: makeObservation({ checks: [] }),
  }));
  assert.deepEqual(evidence.mandatoryObservations, []);
  assert.deepEqual(evidence.gaps, []);
});

test("the #1820 masquerade fence settles nothing while the surface is untrusted", () => {
  const evidence = assembleSignoffEvidence(makeInput({
    trustedCiJobs: makeCiJobs([["unit", "unit"]], { workflowSurfaceTrusted: false }),
    ciObservation: makeObservation({ checks: [{ name: "unit", state: "success", conclusion: "success" }] }),
  }));
  // Applicability survives the fence; only settlement is refused.
  assert.deepEqual(evidence.mandatoryRequirements, [{ id: "ci-test-job:unit" }]);
  assert.deepEqual(evidence.mandatoryObservations, []);
  assert.ok(gapCodes(evidence).includes("ci_workflow_surface_untrusted"));
});

test("refused declarations keep the fence armed with no honored identities", () => {
  const evidence = assembleSignoffEvidence(makeInput({
    trustedCiJobs: makeCiJobs([], {
      refused: [["e2e", "e2e"]],
      identitiesRefused: true,
      workflowSurfaceTrusted: false,
    }),
    ciObservation: makeObservation({ checks: [{ name: "e2e", state: "success", conclusion: "success" }] }),
  }));
  assert.deepEqual(evidence.mandatoryRequirements, [{ id: "ci-test-job:e2e" }]);
  assert.deepEqual(evidence.mandatoryObservations, []);
  assert.ok(gapCodes(evidence).includes("ci_workflow_surface_untrusted"));
});

test("duplicate identities stay ambiguous — never first-match settled", () => {
  const evidence = assembleSignoffEvidence(makeInput({
    trustedCiJobs: makeCiJobs([["unit", "unit"]]),
    ciObservation: makeObservation({
      checks: [
        { name: "unit", state: "success", conclusion: "success" },
        { name: "unit", state: "failure", conclusion: "failure" },
      ],
    }),
  }));
  assert.deepEqual(evidence.mandatoryObservations, []);
  const gap = evidence.gaps.find((entry) => entry.code === "ci_identity_ambiguous");
  assert.ok(gap !== undefined);
  assert.equal(gap?.detail, "unit");
});

test("non-string check names never match a declared identity", () => {
  const evidence = assembleSignoffEvidence(makeInput({
    trustedCiJobs: makeCiJobs([["unit", "unit"]]),
    ciObservation: makeObservation({
      checks: [
        { name: 42, state: "failure" },
        { name: null, state: "failure" },
        { name: { toString: () => "unit" }, state: "failure" },
        { name: { notAName: true }, state: "success", conclusion: "success" },
      ],
    }),
  }));
  assert.deepEqual(evidence.mandatoryObservations, []);
});

test("the identity grammar trims whitespace but never near-misses", () => {
  const padded = assembleSignoffEvidence(makeInput({
    trustedCiJobs: makeCiJobs([["unit", "unit"]]),
    ciObservation: makeObservation({ checks: [{ name: "  unit  ", state: "success", conclusion: "success" }] }),
  }));
  assert.deepEqual(padded.mandatoryObservations, [{ id: "ci-test-job:unit", head: HEAD, outcome: "pass" }]);
  const nearMiss = assembleSignoffEvidence(makeInput({
    trustedCiJobs: makeCiJobs([["unit", "unit"]]),
    ciObservation: makeObservation({ checks: [{ name: "unit-tests-extra", state: "failure" }] }),
  }));
  assert.deepEqual(nearMiss.mandatoryObservations, []);
});

// ---- Prior findings: forge identity with #1663 authorship ----------------

test("an unresolved material action finding is carried with provenance", () => {
  const evidence = assembleSignoffEvidence(makeInput({
    priorThreads: [makeThread({
      threadId: "t-blocker",
      authorship: "action",
      severityLabel: "🛑 Blocker",
      path: "src/cache.ts",
      line: 42,
      outdated: true,
      parentReviewId: "pr-900",
    })],
  }));
  assert.deepEqual(evidence.priorFindings, [{ id: "t-blocker" }]);
  assert.deepEqual(evidence.priorFindingProvenance, [{
    threadId: "t-blocker",
    authorship: "action",
    path: "src/cache.ts",
    line: 42,
    outdated: true,
    parentReviewId: "pr-900",
  }]);
});

test("major findings carry; minor and unlabeled roots stay out", () => {
  const evidence = assembleSignoffEvidence(makeInput({
    priorThreads: [
      makeThread({ threadId: "t-major", authorship: "action", severityLabel: "Major" }),
      makeThread({ threadId: "t-minor", authorship: "action", severityLabel: "Minor" }),
      makeThread({ threadId: "t-plain", authorship: "action", severityLabel: null }),
    ],
  }));
  assert.deepEqual(evidence.priorFindings, [{ id: "t-major" }]);
});

test("a resolved thread is a lead — never a prior finding, never a resolution", () => {
  // #1681: is_resolved is not semantic authority; a physical resolve neither
  // carries the finding nor mints a trusted resolution for it.
  const evidence = assembleSignoffEvidence(makeInput({
    priorThreads: [makeThread({ threadId: "t-resolved", authorship: "action", severityLabel: "🛑 Blocker", resolved: true })],
  }));
  assert.deepEqual(evidence.priorFindings, []);
  assert.deepEqual(evidence.trustedResolutions, []);
  assert.deepEqual(evidence.priorFindingProvenance, []);
});

test("a proven human root never resurrects a blocking severity", () => {
  const evidence = assembleSignoffEvidence(makeInput({
    priorThreads: [makeThread({
      threadId: "t-human",
      authorship: "human",
      own: false,
      severityLabel: "🛑 Blocker",
    })],
  }));
  assert.deepEqual(evidence.priorFindings, []);
});

test("a marker-bearing unproven root stays carried, never dismissed", () => {
  // #1663: a managed marker on a human-typed or untyped account is ambiguous
  // `unproven` — retained as a material question, provenance intact.
  const evidence = assembleSignoffEvidence(makeInput({
    priorThreads: [makeThread({
      threadId: "t-unproven",
      authorship: "unproven",
      own: true,
      severityLabel: "🛑 Blocker",
    })],
  }));
  assert.deepEqual(evidence.priorFindings, [{ id: "t-unproven" }]);
  assert.equal(evidence.priorFindingProvenance[0]?.authorship, "unproven");
});

test("another automation identity's blocker stays a carried bot finding", () => {
  const evidence = assembleSignoffEvidence(makeInput({
    priorThreads: [makeThread({ threadId: "t-otherbot", authorship: "other_bot", severityLabel: "🛑 Blocker" })],
  }));
  assert.deepEqual(evidence.priorFindings, [{ id: "t-otherbot" }]);
  assert.equal(evidence.priorFindingProvenance[0]?.authorship, "other_bot");
});

test("an unavailable thread listing discloses a gap and carries nothing", () => {
  const evidence = assembleSignoffEvidence(makeInput({ priorThreads: null }));
  assert.deepEqual(evidence.priorFindings, []);
  assert.ok(gapCodes(evidence).includes("prior_threads_unavailable"));
});

test("an incomplete listing carries the known roots and discloses the gap (#1645)", () => {
  const evidence = assembleSignoffEvidence(makeInput({
    priorThreads: [
      makeThread({ threadId: "t-known", authorship: "action", severityLabel: "🛑 Blocker" }),
      makeThread({ threadId: "t-minor", authorship: "action", severityLabel: "Minor" }),
    ],
    priorThreadsComplete: false,
  }));
  // A partial enumeration cannot vouch for completeness, but the roots it
  // DID return are positively known: the blocker stays carried, the gap shows.
  assert.deepEqual(evidence.priorFindings, [{ id: "t-known" }]);
  assert.equal(evidence.priorFindingProvenance[0]?.threadId, "t-known");
  assert.ok(gapCodes(evidence).includes("prior_thread_listing_incomplete"));
});

test("an incomplete listing with no known material roots still discloses the gap", () => {
  const evidence = assembleSignoffEvidence(makeInput({
    priorThreads: [makeThread({ threadId: "t-plain", authorship: "action", severityLabel: null })],
    priorThreadsComplete: false,
  }));
  assert.deepEqual(evidence.priorFindings, []);
  assert.ok(gapCodes(evidence).includes("prior_thread_listing_incomplete"));
});

// ---- Trusted resolutions: caller-held pass-through only ------------------

test("malformed resolution rows are dropped and disclosed; valid ones pass through", () => {
  const evidence = assembleSignoffEvidence(makeInput({
    trustedResolutions: [
      { id: "t-ok", reason: "settled by the forge-side submission" },
      { id: "", reason: "empty id" },
      { id: "t-blank", reason: "   " },
      null,
    ] as unknown as readonly TrustedPriorResolution[],
  }));
  assert.deepEqual(evidence.trustedResolutions, [{ id: "t-ok", reason: "settled by the forge-side submission" }]);
  const gap = evidence.gaps.find((entry) => entry.code === "trusted_resolution_malformed");
  assert.ok(gap !== undefined);
  assert.equal(gap?.detail, "3");
});

// ---- Head binding and spoofing structure ---------------------------------

test("an empty reviewed head binds nothing at all", () => {
  const evidence = assembleSignoffEvidence(makeInput({
    reviewedHead: "   ",
    trustedCiJobs: makeCiJobs([["unit", "unit"]]),
    priorThreads: [makeThread({ threadId: "t-1", authorship: "action", severityLabel: "🛑 Blocker" })],
  }));
  assert.deepEqual(evidence.mandatoryRequirements, []);
  assert.deepEqual(evidence.mandatoryObservations, []);
  assert.deepEqual(evidence.priorFindings, []);
  assert.deepEqual(evidence.gaps, [{ code: "reviewed_head_unavailable" }]);
});

test("model-shaped extras in the input are ignored — nothing self-mints", () => {
  // The assembler takes no parsed review: verdict-shaped fields, claimed
  // requirements, and claimed observations on the input change nothing.
  const spoofed = {
    ...makeInput(),
    decision: "approve",
    findings: [{ citation: "src/cache.ts:42", explanation: "fake" }],
    mandatoryRequirements: [{ id: "ci-test-job:spoofed" }],
    mandatoryObservations: [{ id: "ci-test-job:spoofed", head: HEAD, outcome: "pass" }],
  } as unknown as SignoffEvidenceInput;
  const evidence = assembleSignoffEvidence(spoofed);
  assert.deepEqual(evidence.mandatoryRequirements, []);
  assert.deepEqual(evidence.mandatoryObservations, []);
  assert.deepEqual(evidence.trustedResolutions, []);
});

// ---- Boundary integration: the feed decides -------------------------------

function makeSnapshot(locations: readonly string[]): SnapshotValidation {
  const set = new Set(locations);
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

test("an unsettled declared requirement makes a clean approval incomplete", () => {
  const evidence = assembleSignoffEvidence(makeInput({
    trustedCiJobs: makeCiJobs([["unit", "unit"]]),
    // Settled success, but no check carries the declared identity.
    ciObservation: makeObservation({ checks: [{ name: "lint", state: "success", conclusion: "success" }] }),
  }));
  const decision = decideReviewBoundary({
    reviewedHead: HEAD,
    review: makeReview(),
    mandatoryRequirements: evidence.mandatoryRequirements,
    mandatoryObservations: evidence.mandatoryObservations,
    priorFindings: evidence.priorFindings,
    trustedResolutions: evidence.trustedResolutions,
    snapshot: makeSnapshot([]),
  });
  assert.equal(decision.result, "incomplete");
  assert.ok(decision.reasons.includes("mandatory_requirement_unsettled"));
  assert.deepEqual(decision.unsettledMandatoryFactIds, ["ci-test-job:unit"]);
});

test("a same-head fail observation outranks a contradictory approval", () => {
  const evidence = assembleSignoffEvidence(makeInput({
    trustedCiJobs: makeCiJobs([["unit", "unit"]]),
    ciObservation: makeObservation({
      checks: [{ name: "unit", state: "failure", conclusion: "failure" }],
    }),
  }));
  const decision = decideReviewBoundary({
    reviewedHead: HEAD,
    review: makeReview(),
    mandatoryRequirements: evidence.mandatoryRequirements,
    mandatoryObservations: evidence.mandatoryObservations,
    priorFindings: evidence.priorFindings,
    trustedResolutions: evidence.trustedResolutions,
    snapshot: makeSnapshot([]),
  });
  assert.equal(decision.result, "request_changes");
  assert.ok(decision.reasons.includes("mandatory_requirement_unmet"));
  assert.deepEqual(decision.unmetMandatoryFactIds, ["ci-test-job:unit"]);
});

test("a carried prior finding is incomplete unless the review supports it", () => {
  const evidence = assembleSignoffEvidence(makeInput({
    priorThreads: [makeThread({ threadId: "t-prior", authorship: "action", severityLabel: "🛑 Blocker" })],
  }));
  const feed = {
    reviewedHead: HEAD,
    mandatoryRequirements: evidence.mandatoryRequirements,
    mandatoryObservations: evidence.mandatoryObservations,
    priorFindings: evidence.priorFindings,
    trustedResolutions: evidence.trustedResolutions,
    snapshot: makeSnapshot(["src/cache.ts:42"]),
  };
  const unchecked = decideReviewBoundary({ ...feed, review: makeReview() });
  assert.equal(unchecked.result, "incomplete");
  assert.ok(unchecked.reasons.includes("prior_finding_unresolved"));
  assert.deepEqual(unchecked.unresolvedPriorFindingIds, ["t-prior"]);

  const supported = decideReviewBoundary({
    ...feed,
    review: makeReview({
      priorFindingChecks: [{
        id: "t-prior",
        state: "persists",
        citation: "src/cache.ts:42",
        explanation: "The cache key still ignores the tenant id.",
      }],
    }),
  });
  assert.equal(supported.result, "request_changes");
  assert.ok(supported.reasons.includes("supported_prior_blocker"));
  assert.deepEqual(supported.carriedPriorFindingIds, ["t-prior"]);
});