import test from "node:test";
import assert from "node:assert/strict";
import { parseVerdictResponse } from "../src/model/verdict.js";
import type { ParsedReviewVerdict } from "../src/model/types.js";
import { declaredMaterialUnknownsOf, reviewArtifactFromParsed } from "../src/enforcement/artifact.js";
import { hasUnunderminedBlockingFinding } from "../src/enforcement/verdict-policy.js";
import { buildDispositionEvidence, type DispositionEvidenceParts } from "../src/disposition/engine-evidence.js";
import {
  MATERIAL_CODE_CLAUSES,
  computeFinalDisposition,
  dispositionEvidence,
  parseFinalDisposition,
  reviewResultFromDisposition,
  type FinalDispositionInput,
} from "../src/disposition/final.js";
import { publishReview } from "../src/publish/publish.js";
import type { NativeReviewSurface, PublishPlatformApi } from "../src/platform/publish-api.js";

// ---------------------------------------------------------------------------
// #1859/#1973 — the reviewer-declared questions stay observable through to
// the published body. Provider-free regression pins over the chain
// verdict.ts normalization -> artifact -> engine-evidence -> final
// disposition -> publish: minor/advisory findings alone never withhold the
// approval; #1973 — a genuine declaration under a completed verdict rides
// the ADVISORY projection (the whole-review abstention is the withholding
// decision) and an abstention publishes the declared questions' SPECIFIC
// subjects beside the generic code clause (code/subject distinction); the
// fail-closed unusable-declaration sentinel stays a distinct MATERIAL entry;
// a supported major still blocks.
// ---------------------------------------------------------------------------

const HEAD = "b".repeat(40);
const MARKER = "<!-- ai-pr-review -->";
const SENTINEL = "material_unknowns present but unusable";
const GENUINE_SUBJECT = "the canonical upstream license text was not fetched, so the SPDX comparison was not performed";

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

/** The one real chain each pin walks: serialized verdict -> parser
 * normalization -> artifact -> the engine's evidence builder. */
function reviewChain(raw: Record<string, unknown>) {
  const verdict = parseVerdictResponse(openaiResponse(JSON.stringify(raw)));
  const artifact = reviewArtifactFromParsed(parsed({
    verdict: verdict.verdict,
    findings: verdict.findings,
    materialUnknowns: verdict.materialUnknowns,
    materialUnknownsEmitted: verdict.materialUnknownsEmitted,
  }));
  const parts: DispositionEvidenceParts = {
    completenessChecks: [],
    obligations: [],
    findings: artifact.findings,
    declaredMaterialUnknowns: declaredMaterialUnknownsOf(artifact),
    toolCapabilityFailure: null,
    toolFloorUnmet: false,
    noEvidenceReason: null,
    partialCoverageStopReason: null,
    traceUnresolvedMaterial: false,
    traceUnmetClaimed: false,
    mechanicallyProvenUnmetRequirements: 0,
    ciConclusion: null,
  };
  return { verdict, build: buildDispositionEvidence(parts) };
}

function input(overrides: Partial<FinalDispositionInput> = {}): FinalDispositionInput {
  return {
    reviewProduced: true,
    validVerdict: true,
    verdict: "approve",
    degraded: false,
    exactHead: true,
    publicationHeadBound: true,
    blockingFindingOpen: false,
    evidenceProviderBlocker: false,
    provenUnmetRequirement: false,
    verdictBearing: true,
    approvalScopeAllowed: true,
    evidence: [],
    ...overrides,
  };
}

class MockPublishApi implements PublishPlatformApi {
  readonly platform: "github" | "forgejo" = "github";
  readonly nativeReviewSurface: NativeReviewSurface = { supported: true };
  readonly commitBindingSupported = true;
  head: string | null = HEAD;
  submitted: Parameters<PublishPlatformApi["createReview"]>[0][] = [];
  comments: never[] = [];
  reviews: never[] = [];
  async getHeadSha(): Promise<string | null> { return this.head; }
  async listIssueComments() { return this.comments; }
  async upsertStickyComment() { return { ok: true, created: true }; }
  async listReviews() { return this.reviews; }
  async listManagedInlineComments() { return { supported: true, complete: true, comments: [] }; }
  async retireInlineComment() { return true; }
  async createReview(request: Parameters<PublishPlatformApi["createReview"]>[0]) { this.submitted.push(request); return { ok: true }; }
  async dismissReview(): Promise<boolean> { return true; }
  async minimizedReviewIds(): Promise<string[]> { return []; }
  async minimizeReview(): Promise<boolean> { return true; }
  async unresolvedSupersededThreads() { return { ok: true, threads: [], hasNextPage: false }; }
  async resolveThread(): Promise<boolean> { return true; }
  async removeLabel(): Promise<boolean> { return true; }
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

// ---------------------------------------------------------------------------

test("#1859: minor findings with advisory diagnostics alone never withhold the approval", async () => {
  const minor = { severity: "minor", category: "bug", file: "src/a.ts", line: 4, message: "naming nit" };
  const { build } = reviewChain({
    verdict: "approve", review_markdown: "## OK", findings: [minor], material_unknowns: null,
  });
  // A minor finding contributes no evidence; the reviewer declared nothing.
  assert.deepEqual(build.evidence, []);
  const disposition = computeFinalDisposition(input({
    evidence: [dispositionEvidence("investigation_floor_unmet", "deterministic", "advisory", "floor")],
    blockingFindingOpen: hasUnunderminedBlockingFinding([minor], []),
  }));
  assert.equal(disposition.kind, "approve");
  assert.equal(disposition.nativeEvent, "APPROVE");
  assert.equal(disposition.materialUnknowns.length, 0);
  assert.equal(disposition.advisoryDiagnostics.length, 1);

  const api = new MockPublishApi();
  const result = await publishReview(publishInput({
    finalDisposition: disposition,
    findings: [minor],
    reviewResult: reviewResultFromDisposition(disposition, { strict: true, openFindings: 1 }),
  }), api, { diffText: "" });
  assert.equal(result.status, "published");
  assert.equal(api.submitted[0]!.event, "APPROVE");
  assert.doesNotMatch(api.submitted[0]!.body, /Reviewer-declared/);
});

test("#1859/#1973: an abstention publishes its declared questions' specific subjects beside the generic clause", async () => {
  const { build } = reviewChain({
    verdict: "incomplete",
    review_markdown: "## Blocked\nThe license comparison was not performed.",
    material_unknowns: [{ subject: GENUINE_SUBJECT, affects: null }],
  });
  // #1973: the declaration rides the ADVISORY projection — the whole-review
  // abstention verdict is the semantic withholding decision, so the question
  // is never an independent review-wide veto.
  assert.deepEqual(build.evidence.map((entry) => [entry.code, entry.ruledBy, entry.materiality, entry.subject]), [
    ["reviewer_declared_unknown", "reviewer", "advisory", GENUINE_SUBJECT],
  ]);
  const disposition = computeFinalDisposition(input({ verdict: "incomplete", evidence: build.evidence }));
  assert.equal(disposition.kind, "incomplete");
  assert.equal(disposition.reason, "material_unknown");
  assert.equal(disposition.nativeEvent, "COMMENT");
  assert.equal(disposition.approvalCertified, false);
  // Code/subject distinction: the recommendation line carries the generic
  // clause for the abstention code; the specific authority is the declared
  // question's own subject, rendered from the advisory projection.
  assert.ok(disposition.recommendation.includes(MATERIAL_CODE_CLAUSES.reviewer_declared_unknown));
  assert.equal(disposition.advisoryDiagnostics[0]!.code, "reviewer_declared_unknown");
  assert.equal(disposition.advisoryDiagnostics[0]!.subject, GENUINE_SUBJECT);

  const api = new MockPublishApi();
  const result = await publishReview(publishInput({
    verdict: "incomplete",
    finalDisposition: disposition,
    reviewResult: reviewResultFromDisposition(disposition, { strict: true, openFindings: 0 }),
  }), api, { diffText: "" });
  assert.equal(result.status, "published");
  assert.equal(api.submitted[0]!.event, "COMMENT");
  const body = api.submitted[0]!.body;
  // The native body names the SPECIFIC authoritative reason, not only the
  // generic code clause — the exact defect #1859 reports losing.
  assert.match(body, /Reviewer-declared/);
  assert.ok(body.includes(GENUINE_SUBJECT), body);
  assert.ok(body.includes(MATERIAL_CODE_CLAUSES.reviewer_declared_unknown));
  assert.equal(handoffPayload(body).review_result, "partial");
});

test("#1973: a completed approve with the same declared question certifies — the question stays advisory", async () => {
  const { build } = reviewChain({
    verdict: "approve",
    review_markdown: "## OK",
    material_unknowns: [{ subject: GENUINE_SUBJECT, affects: null }],
  });
  const disposition = computeFinalDisposition(input({ verdict: "approve", evidence: build.evidence }));
  assert.equal(disposition.kind, "approve");
  assert.equal(disposition.approvalCertified, true);
  assert.equal(disposition.advisoryDiagnostics[0]!.code, "reviewer_declared_unknown");
  assert.deepEqual(disposition.materialUnknowns, []);
});

test("#1859: the malformed-declaration sentinel stays fail-closed and distinct from a real subject", async () => {
  const { verdict, build } = reviewChain({
    verdict: "approve", review_markdown: "## OK", material_unknowns: "the reference was not fetched",
  });
  assert.deepEqual(verdict.materialUnknowns, [{ subject: SENTINEL, affects: null }]);
  const disposition = computeFinalDisposition(input({ evidence: build.evidence }));
  // Fail closed: a declaration the run cannot read still withholds.
  assert.equal(disposition.kind, "incomplete");
  assert.equal(disposition.reason, "material_unknown");
  assert.equal(disposition.nativeEvent, "COMMENT");
  assert.equal(disposition.materialUnknowns[0]!.code, "reviewer_declared_unknown");
  assert.equal(disposition.materialUnknowns[0]!.subject, SENTINEL);
  // The serialization failure is distinct from a genuine subject and from
  // the generic clause: readers can tell "declaration unreadable" apart.
  assert.notEqual(disposition.materialUnknowns[0]!.subject, GENUINE_SUBJECT);
  assert.notEqual(disposition.materialUnknowns[0]!.subject, MATERIAL_CODE_CLAUSES.reviewer_declared_unknown);
  assert.equal(parseFinalDisposition(JSON.parse(JSON.stringify(disposition)))?.materialUnknowns[0]?.subject, SENTINEL);

  const api = new MockPublishApi();
  await publishReview(publishInput({
    finalDisposition: disposition,
    reviewResult: reviewResultFromDisposition(disposition, { strict: true, openFindings: 0 }),
  }), api, { diffText: "" });
  assert.equal(api.submitted[0]!.event, "COMMENT");
  const body = api.submitted[0]!.body;
  assert.match(body, /Reviewer-declared/);
  assert.ok(body.includes(SENTINEL), body);
});

test("#1859: a supported major blocks even alongside a declared unknown", async () => {
  const major = { severity: "major", category: "bug", file: "src/a.ts", line: 7, message: "auth bypass" };
  const declared = [{ subject: "is there a second call site the diff hides?", affects: null }];
  const { build } = reviewChain({
    verdict: "request_changes",
    review_markdown: "## OK",
    findings: [major],
    material_unknowns: declared,
  });
  assert.ok(build.evidence.some((entry) => entry.code === "reviewer_declared_unknown"));
  // The declaration carries no `affects` citation, so it undermines nothing.
  const blocking = hasUnunderminedBlockingFinding([major], declared);
  assert.equal(blocking, true);
  const disposition = computeFinalDisposition(input({
    verdict: "request_changes",
    blockingFindingOpen: blocking,
    evidence: build.evidence,
  }));
  assert.equal(disposition.kind, "request_changes");
  assert.equal(disposition.reason, "blocker_proven");
  assert.equal(disposition.nativeEvent, "REQUEST_CHANGES");
  assert.equal(disposition.blockerProven, true);

  const api = new MockPublishApi();
  await publishReview(publishInput({
    finalDisposition: disposition,
    verdict: "request_changes",
    findings: [major],
    reviewResult: reviewResultFromDisposition(disposition, { strict: true, openFindings: 1 }),
  }), api, { diffText: "" });
  assert.equal(api.submitted[0]!.event, "REQUEST_CHANGES");
  assert.equal(handoffPayload(api.submitted[0]!.body).review_result, "issues");
});
