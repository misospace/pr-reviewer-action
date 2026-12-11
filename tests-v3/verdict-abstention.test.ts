import test from "node:test";
import assert from "node:assert/strict";
import { normalizeVerdict, parseVerdictResponse } from "../src/model/verdict.js";
import type { ParsedReviewVerdict } from "../src/model/types.js";
import { declaredMaterialUnknownsOf, reviewArtifactFromParsed, type ReviewArtifact } from "../src/enforcement/artifact.js";
import { applyStrictVerdictPolicy, strictReviewResult } from "../src/enforcement/verdict-policy.js";
import { buildDispositionEvidence, type DispositionEvidenceParts } from "../src/disposition/engine-evidence.js";
import {
  computeFinalDisposition,
  parseFinalDisposition,
  reviewResultFromDisposition,
  type FinalDispositionInput,
} from "../src/disposition/final.js";
import { isValidPublishVerdict, publishReview } from "../src/publish/publish.js";
import type { NativeReviewSurface, PublishPlatformApi } from "../src/platform/publish-api.js";

// ---------------------------------------------------------------------------
// #1973 — the reviewer's explicit `incomplete` choice, provider-free through
// parse -> strict mapping -> evidence -> final disposition -> publication /
// handoff. One semantic choice replaces the binary verdict that forced an
// approval to arrive carrying its own semantic veto.
// ---------------------------------------------------------------------------

const HEAD = "c".repeat(40);
const MARKER = "<!-- ai-pr-review -->";

function openaiResponse(content: unknown): Record<string, unknown> {
  return { choices: [{ message: { content }, finish_reason: "stop" }], usage: { completion_tokens: 10 } };
}

function parsed(overrides: Partial<ParsedReviewVerdict> = {}): ParsedReviewVerdict {
  return {
    verdict: "approve", reviewMarkdown: "parsed review", findings: [], requirementCoverage: null,
    requiredCheckDispositions: null, requiredCheckDispositionsEmitted: false,
    threadDispositions: null, threadDispositionsEmitted: false,
    humanReviewDispositions: null, humanReviewDispositionsEmitted: false,
    smartReviewRequested: false, smartReviewReason: null,
    reviewTriageDecision: "unknown", reviewTriageReason: "", reviewTriageTargets: [],
    dependencyCoverage: null, dependencyCoverageEmitted: false,
    materialUnknowns: [], materialUnknownsEmitted: false,
    extra: {}, ...overrides,
  } as ParsedReviewVerdict;
}

function reviewChain(raw: Record<string, unknown>) {
  const verdict = parseVerdictResponse(openaiResponse(JSON.stringify(raw)));
  const artifact = reviewArtifactFromParsed(parsed({
    verdict: verdict.verdict,
    findings: verdict.findings,
    materialUnknowns: verdict.materialUnknowns,
    materialUnknownsEmitted: verdict.materialUnknownsEmitted,
  }));
  const parts: DispositionEvidenceParts = {
    completenessChecks: [], obligations: [], findings: artifact.findings,
    declaredMaterialUnknowns: declaredMaterialUnknownsOf(artifact),
    toolCapabilityFailure: null, toolFloorUnmet: false, noEvidenceReason: null,
    partialCoverageStopReason: null, traceUnresolvedMaterial: false, traceUnmetClaimed: false,
    mechanicallyProvenUnmetRequirements: 0, ciConclusion: null,
  };
  return { verdict, artifact, build: buildDispositionEvidence(parts) };
}

function input(overrides: Partial<FinalDispositionInput> = {}): FinalDispositionInput {
  return {
    reviewProduced: true, validVerdict: true, verdict: "approve", degraded: false,
    exactHead: true, publicationHeadBound: true, blockingFindingOpen: false,
    evidenceProviderBlocker: false, provenUnmetRequirement: false, verdictBearing: true,
    approvalScopeAllowed: true, evidence: [], ...overrides,
  };
}

class MockPublishApi implements PublishPlatformApi {
  readonly platform: "github" | "forgejo" = "github";
  readonly nativeReviewSurface: NativeReviewSurface = { supported: true };
  submitted: Parameters<PublishPlatformApi["createReview"]>[0][] = [];
  async getHeadSha() { return HEAD; }
  async listIssueComments() { return []; }
  async upsertStickyComment() { return { ok: true, created: true }; }
  async listReviews() { return []; }
  async listManagedInlineComments() { return { supported: true, complete: true, comments: [] }; }
  async retireInlineComment() { return true; }
  async createReview(request: Parameters<PublishPlatformApi["createReview"]>[0]) { this.submitted.push(request); return { ok: true }; }
  async dismissReview() { return true; }
  async minimizedReviewIds(): Promise<string[]> { return []; }
  async minimizeReview() { return true; }
  async unresolvedSupersededThreads() { return { ok: true, threads: [], hasNextPage: false }; }
  async resolveThread() { return true; }
  async removeLabel() { return true; }
  async requestReviewers(): ReturnType<PublishPlatformApi["requestReviewers"]> {
    return { ok: true, supported: true, requestedUsers: [], requestedTeams: [], alreadyRequestedUsers: [], alreadyRequestedTeams: [] };
  }
}

function publishInput(overrides: Record<string, unknown> = {}): Parameters<typeof publishReview>[0] {
  return {
    mode: "review_verdict", reviewMarkdown: "## Review\n\nBody.", verdict: "approve",
    verdictPolicy: "strict", analysisEngine: "test-engine", baseSha: "base-1", headSha: HEAD,
    prNumber: "42", commentMarker: MARKER, requiredChecks: "complete", reviewRoute: "primary",
    escalationReason: "", cacheHitRatio: "-", inlineFindings: false, inlineFindingsMax: 10,
    findings: [], cleanupPreviousNativeReviews: "false", allowApprove: false, approveForks: false,
    isForkPr: false, upstreamLinkMode: "inert", conditionalPresence: {
      linkedIssue: true, evidenceProvider: true, standards: true,
      toolHarnessFindings: true, toolHarnessResults: true,
    },
    forgejoPositions: false, ...overrides,
  } as Parameters<typeof publishReview>[0];
}

function handoffPayload(body: string): { verdict: string; review_result: string } {
  const match = /<!-- ai-pr-reviewer-handoff:v1 -->\n```json\n([\s\S]*?)\n```/.exec(body);
  assert.ok(match !== null, "the body carries the handoff container");
  return JSON.parse(match![1]!) as { verdict: string; review_result: string };
}

function artifactWithFindings(findings: unknown[]): ReviewArtifact {
  return { verdict: "approve", review_markdown: "## Review", findings } as unknown as ReviewArtifact;
}

function evidenceOnly(overrides: Partial<DispositionEvidenceParts> = {}) {
  return buildDispositionEvidence({
    completenessChecks: [], obligations: [], findings: [], declaredMaterialUnknowns: [],
    toolCapabilityFailure: null, toolFloorUnmet: false, noEvidenceReason: null,
    partialCoverageStopReason: null, traceUnresolvedMaterial: false, traceUnmetClaimed: false,
    mechanicallyProvenUnmetRequirements: 0, ciConclusion: null, ...overrides,
  }).evidence;
}

const BLOCKER = { severity: "blocker", category: "security", file: "src/a.ts", line: 3, message: "auth bypass" };

// ── parse ───────────────────────────────────────────────────────────────────

test("#1973: normalizeVerdict accepts the abstention and its prose aliases; a stray word still fails closed", () => {
  assert.equal(normalizeVerdict("incomplete"), "incomplete");
  assert.equal(normalizeVerdict(" Abstain "), "incomplete");
  assert.equal(normalizeVerdict("insufficient_evidence"), "incomplete");
  assert.equal(normalizeVerdict("need more information"), "incomplete");
  // Historical binary choices keep reading unchanged.
  assert.equal(normalizeVerdict("approve"), "approve");
  assert.equal(normalizeVerdict("request_changes"), "request_changes");
  // An unrecognized value is a malformed verdict, never silently an abstention.
  assert.equal(normalizeVerdict("maybe"), null);
});

test("#1973: a full parse round-trips the incomplete verdict and its declared question", () => {
  const { verdict } = reviewChain({
    verdict: "incomplete",
    review_markdown: "## Blocked\nCan't certify the license comparison.",
    material_unknowns: [{ subject: "the upstream license text was not fetched", affects: null }],
  });
  assert.equal(verdict.verdict, "incomplete");
  assert.equal(verdict.materialUnknowns.length, 1);
});

// ── strict mapping ──────────────────────────────────────────────────────────

test("#1973: the strict mapping preserves the abstention as `partial`, and a proven blocker still outranks it", () => {
  const clean = artifactWithFindings([]);
  const cleanOutcome = applyStrictVerdictPolicy(clean, { modelVerdict: "incomplete", forced: false });
  assert.equal(cleanOutcome.verdict, "incomplete");
  assert.equal(cleanOutcome.reviewResult, "partial");
  assert.equal(cleanOutcome.overridden, false);
  assert.equal(cleanOutcome.source, "model");

  const blocked = artifactWithFindings([BLOCKER]);
  const blockedOutcome = applyStrictVerdictPolicy(blocked, { modelVerdict: "incomplete", forced: false });
  assert.equal(blockedOutcome.verdict, "request_changes");
  assert.equal(blockedOutcome.reviewResult, "issues");
});

test("#1973: strictReviewResult reads an incomplete verdict as a coverage-like partial, never clean", () => {
  assert.equal(strictReviewResult("incomplete", [], "none"), "partial");
});

// ── final disposition ─────────────────────────────────────────────────────────

test("#1973: an abstention that declared no unknown still never certifies — it settles to incomplete", () => {
  const disposition = computeFinalDisposition(input({ verdict: "incomplete", evidence: [] }));
  assert.equal(disposition.kind, "incomplete");
  assert.equal(disposition.reason, "material_unknown");
  assert.equal(disposition.nativeEvent, "COMMENT");
  assert.equal(disposition.approvalCertified, false);
  // The single synthesized entry is reviewer-ruled, material, and explainable.
  assert.deepEqual(disposition.materialUnknowns.map((e) => [e.code, e.ruledBy, e.materiality]), [
    ["reviewer_declared_unknown", "reviewer", "material"],
  ]);
});

test("#1973: a grounded blocker outranks an explicit abstention into request_changes", () => {
  const disposition = computeFinalDisposition(input({ verdict: "incomplete", blockingFindingOpen: true }));
  assert.equal(disposition.kind, "request_changes");
  assert.equal(disposition.nativeEvent, "REQUEST_CHANGES");
});

test("#1973: a contradictory approve-plus-material-unknown fails closed to the incomplete state", () => {
  const { build } = reviewChain({
    verdict: "approve",
    review_markdown: "## OK",
    material_unknowns: [{ subject: "the trust-boundary caller could not be traced", affects: null }],
  });
  const disposition = computeFinalDisposition(input({ verdict: "approve", evidence: build.evidence }));
  assert.equal(disposition.kind, "incomplete");
  assert.equal(disposition.reason, "material_unknown");
  assert.equal(disposition.approvalCertified, false);
});

// ── publication / handoff ─────────────────────────────────────────────────────

test("#1973: isValidPublishVerdict accepts the abstention; a failed verdict does not", () => {
  assert.equal(isValidPublishVerdict("incomplete"), true);
  assert.equal(isValidPublishVerdict("approve"), true);
  assert.equal(isValidPublishVerdict(""), false);
});

test("#1973: the abstention publishes a non-blocking COMMENT and the handoff says partial, never a clean approve", async () => {
  const { build } = reviewChain({
    verdict: "incomplete",
    review_markdown: "## Blocked\nUnresolved current-head contract.",
    material_unknowns: [{ subject: "the changed contract's caller could not be shown", affects: null }],
  });
  const disposition = computeFinalDisposition(input({ verdict: "incomplete", evidence: build.evidence }));
  const api = new MockPublishApi();
  const result = await publishReview(publishInput({
    verdict: "incomplete",
    finalDisposition: disposition,
    reviewResult: reviewResultFromDisposition(disposition, { strict: true, openFindings: 0 }),
  }), api, { diffText: "" });
  assert.equal(result.status, "published");
  assert.equal(api.submitted[0]!.event, "COMMENT");
  const handoff = handoffPayload(api.submitted[0]!.body);
  assert.equal(handoff.verdict, "incomplete");
  assert.equal(handoff.review_result, "partial");
});

// ── historical binary artifact ────────────────────────────────────────────────

test("#1973: a historical binary approve artifact is never reinterpreted as a clean abstention", () => {
  // A pre-#1973 artifact: verdict approve, no abstention. Reads as a normal
  // approve — the new choice does not retroactively downgrade old approvals.
  const disposition = computeFinalDisposition(input({ verdict: "approve", evidence: [] }));
  assert.equal(disposition.kind, "approve");
  // And its serialized disposition still round-trips through the strict reader.
  assert.deepEqual(parseFinalDisposition(disposition)?.kind, "approve");
});

// ── objective gates outrank the semantic choice ───────────────────────────────

test("#1973: a verified blocker outranks a model approval, and an ungrounded claim stays an incomplete claim", () => {
  const grounded = computeFinalDisposition(input({ verdict: "approve", blockingFindingOpen: true }));
  assert.equal(grounded.kind, "request_changes");
  assert.equal(grounded.reason, "blocker_proven");
  assert.equal(grounded.nativeEvent, "REQUEST_CHANGES");

  // The supported-blocker vs ungrounded-claim distinction is unchanged: a raw
  // blocking conclusion with no evidence behind it never fabricates a block.
  const ungrounded = computeFinalDisposition(input({ verdict: "request_changes", evidence: [] }));
  assert.equal(ungrounded.kind, "incomplete");
  assert.deepEqual(ungrounded.materialUnknowns.map((e) => e.code), ["unverified_blocking_claim"]);
});

test("#1973: an objectively proven unmet mandatory requirement outranks the abstention", () => {
  const disposition = computeFinalDisposition(input({ verdict: "incomplete", provenUnmetRequirement: true }));
  assert.equal(disposition.kind, "request_changes");
  assert.equal(disposition.reason, "requirement_unmet");
});

test("#1973: unusable execution stays a material unknown, never a fabricated defect or an approval", () => {
  const evidence = evidenceOnly({ toolCapabilityFailure: "git_diff_stat exited 128" });
  assert.deepEqual(evidence.map((e) => [e.code, e.materiality]), [["investigation_unavailable", "material"]]);
  const disposition = computeFinalDisposition(input({ verdict: "incomplete", evidence }));
  assert.equal(disposition.kind, "incomplete");
  assert.equal(disposition.reason, "material_unknown");
  assert.equal(disposition.nativeEvent, "COMMENT");
  assert.equal(disposition.blockerProven, false);
});

test("#1973: a stale or unbound head withholds certification; an abstention is never an approve", () => {
  const stale = computeFinalDisposition(input({ verdict: "approve", exactHead: false }));
  assert.equal(stale.kind, "incomplete");
  assert.equal(stale.reason, "approval_withheld");

  // The abstention rides the same non-blocking surface on an advisory lane.
  const advisory = computeFinalDisposition(input({ verdict: "incomplete", verdictBearing: false }));
  assert.equal(advisory.kind, "incomplete");
  assert.equal(advisory.nativeEvent, "COMMENT");
  assert.equal(advisory.approvalCertified, false);
});

test("#1973: a malformed verdict is a refusal, not an abstention", () => {
  assert.throws(
    () => parseVerdictResponse(openaiResponse(JSON.stringify({ verdict: "maybe", review_markdown: "x" }))),
    /'approve', 'request_changes', or 'incomplete'/,
  );
  const disposition = computeFinalDisposition(input({ verdict: "", validVerdict: false }));
  assert.equal(disposition.kind, "unavailable");
  assert.equal(disposition.reason, "no_verdict");
});
