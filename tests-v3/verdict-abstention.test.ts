import test from "node:test";
import assert from "node:assert/strict";
import { normalizeVerdict, parseVerdictResponse } from "../src/model/verdict.js";
import type { ParsedReviewVerdict } from "../src/model/types.js";
import { declaredMaterialUnknownsOf, reviewArtifactFromParsed, type ReviewArtifact } from "../src/enforcement/artifact.js";
import { applyStrictVerdictPolicy, hasUnunderminedBlockingFinding, strictReviewResult } from "../src/enforcement/verdict-policy.js";
import { applyBlockerVerification, type SourceReader } from "../src/enforcement/blocker-verification.js";
import { buildDispositionEvidence, type DispositionEvidenceParts } from "../src/disposition/engine-evidence.js";
import {
  computeFinalDisposition,
  dispositionEvidence,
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
  readonly commitBindingSupported = true;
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

/** An exact-head source read that cannot reach the file — the shape that
 * makes the real verification boundary record `unverified` (unknown evidence,
 * never a refutation). */
const UNREADABLE_SOURCE: SourceReader = async () => ({
  status: "unavailable",
  reason: "no-exact-revision",
});

/** A claim the boundary can classify: a quoted marker in the message. */
function claimFinding(severity: string): Record<string, unknown> {
  return {
    severity, category: "bug", file: "src/queue.ts", line: 42,
    message: "the source commits the literal `[REDACTED]` in the retry handler",
  };
}

/** The production chain, with no hand-built evidence: parse -> artifact ->
 * the REAL blocker-verification boundary -> the strict mapping -> the
 * evidence fold -> the authoritative disposition. */
async function enforcementChain(options: {
  verdict: string;
  findings?: unknown[];
  materialUnknowns?: unknown;
  completenessChecks?: Array<Record<string, unknown>>;
}) {
  const raw: Record<string, unknown> = {
    verdict: options.verdict, review_markdown: "## Review", findings: options.findings ?? [],
  };
  if (options.materialUnknowns !== undefined) raw.material_unknowns = options.materialUnknowns;
  const parsedVerdict = parseVerdictResponse(openaiResponse(JSON.stringify(raw)));
  const artifact = reviewArtifactFromParsed(parsed({
    verdict: parsedVerdict.verdict,
    findings: parsedVerdict.findings,
    materialUnknowns: parsedVerdict.materialUnknowns,
    materialUnknownsEmitted: parsedVerdict.materialUnknownsEmitted,
  }));
  await applyBlockerVerification(artifact.findings, { readSource: UNREADABLE_SOURCE, expectedRevision: null });
  const outcome = applyStrictVerdictPolicy(artifact, { modelVerdict: options.verdict, forced: false });
  const declared = declaredMaterialUnknownsOf(artifact);
  const build = buildDispositionEvidence({
    completenessChecks: options.completenessChecks ?? [], obligations: [],
    findings: artifact.findings, declaredMaterialUnknowns: declared,
    modelVerdict: options.verdict, effectiveVerdict: outcome.verdict,
    toolCapabilityFailure: null, toolFloorUnmet: false, noEvidenceReason: null,
    partialCoverageStopReason: null, traceUnresolvedMaterial: false, traceUnmetClaimed: false,
    mechanicallyProvenUnmetRequirements: 0, ciConclusion: null,
  });
  const disposition = computeFinalDisposition(input({
    verdict: outcome.verdict,
    blockingFindingOpen: hasUnunderminedBlockingFinding(artifact.findings, declared),
    evidence: build.evidence,
  }));
  return { artifact, outcome, build, disposition };
}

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

test("#1973: a completed approve with a declared question certifies — the question stays visible as advisory evidence, never a review-wide veto", () => {
  const { build } = reviewChain({
    verdict: "approve",
    review_markdown: "## OK",
    material_unknowns: [{ subject: "the caller list was not exhaustive", affects: null }],
  });
  assert.deepEqual(build.evidence.map((e) => [e.code, e.ruledBy, e.materiality]), [
    ["reviewer_declared_unknown", "reviewer", "advisory"],
  ]);
  const disposition = computeFinalDisposition(input({ verdict: "approve", evidence: build.evidence }));
  assert.equal(disposition.kind, "approve");
  assert.equal(disposition.reason, "approval_certified");
  assert.equal(disposition.nativeEvent, "APPROVE");
  assert.equal(disposition.approvalCertified, true);
  // The ordinary question remains visible as advisory evidence.
  assert.deepEqual(disposition.advisoryDiagnostics.map((e) => [e.code, e.subject]), [
    ["reviewer_declared_unknown", "the caller list was not exhaustive"],
  ]);
  assert.deepEqual(disposition.materialUnknowns, []);
});

test("#1973: a budget stop after adequate investigation is advisory — the completed approve certifies", () => {
  const evidence = evidenceOnly({ partialCoverageStopReason: "tool-call-budget-exhausted" });
  assert.deepEqual(evidence.map((e) => [e.code, e.materiality]), [["investigation_partial", "advisory"]]);
  const disposition = computeFinalDisposition(input({ verdict: "approve", evidence }));
  assert.equal(disposition.kind, "approve");
  assert.equal(disposition.nativeEvent, "APPROVE");
});

test("#1973: uncertainty written only as prose produces no evidence entry — the approve certifies", () => {
  const { build } = reviewChain({
    verdict: "approve",
    review_markdown: "## OK\nOne suspicion recorded in Unknowns: the retry path might drop a queued event, but no reachable call site shows it.",
    material_unknowns: null,
  });
  assert.deepEqual(build.evidence, []);
  const disposition = computeFinalDisposition(input({ verdict: "approve", evidence: build.evidence }));
  assert.equal(disposition.kind, "approve");
  assert.equal(disposition.approvalCertified, true);
});

test("#1973: a claim the boundary demoted as unverified is advisory under the reviewer's own approve — the completed review certifies", async () => {
  const { artifact, outcome, build, disposition } = await enforcementChain({
    verdict: "approve",
    findings: [claimFinding("major")],
  });
  // The real boundary discarded the claim it could not check.
  const demoted = artifact.findings[0]!;
  assert.equal(demoted.grounding_status, "unverified");
  assert.equal(demoted.severity, "minor");
  assert.equal(demoted.capped_from, "major");
  assert.equal(outcome.verdict, "approve");
  assert.equal(outcome.source, "model", "the approval is the reviewer's own completed decision");
  assert.deepEqual(build.evidence.map((e) => [e.code, e.ruledBy, e.materiality]), [
    ["unverified_blocking_claim", "deterministic", "advisory"],
  ]);
  assert.equal(disposition.kind, "approve");
  assert.equal(disposition.approvalCertified, true);
  assert.equal(disposition.nativeEvent, "APPROVE");
  // The discarded suspicion stays observable, and never vetoes.
  assert.deepEqual(disposition.advisoryDiagnostics.map((e) => [e.code, e.subject]), [
    ["unverified_blocking_claim", "src/queue.ts:42"],
  ]);
  assert.deepEqual(disposition.materialUnknowns, []);
});

test("#1973: the same demoted claim never certifies through an enforcement relaxation — the reviewer declined to approve", async () => {
  const { outcome, build, disposition } = await enforcementChain({
    verdict: "request_changes",
    findings: [claimFinding("blocker")],
  });
  // Enforcement relaxes the verdict to approve because no defect survived.
  assert.equal(outcome.verdict, "approve");
  assert.equal(outcome.overridden, true);
  // That relaxation is not the reviewer's completed decision, so the claim
  // keeps the MATERIAL reading and withholds the certification.
  assert.deepEqual(build.evidence.map((e) => [e.code, e.materiality]), [
    ["unverified_blocking_claim", "material"],
  ]);
  assert.equal(disposition.kind, "incomplete");
  assert.equal(disposition.reason, "material_unknown");
  assert.equal(disposition.approvalCertified, false);
  assert.equal(disposition.nativeEvent, "COMMENT");
});

test("#1973: a declared merge-critical question survives an enforcement relaxation — the derived approve cannot certify", async () => {
  const { outcome, build, disposition } = await enforcementChain({
    verdict: "request_changes",
    findings: [],
    materialUnknowns: [{ subject: "whether the migration locks the live table was never established", affects: null }],
  });
  assert.equal(outcome.verdict, "approve", "enforcement relaxed the reviewer's request_changes");
  assert.deepEqual(build.evidence.map((e) => [e.code, e.materiality]), [
    ["reviewer_declared_unknown", "material"],
  ]);
  assert.equal(disposition.kind, "incomplete");
  assert.equal(disposition.reason, "material_unknown");
  assert.equal(disposition.approvalCertified, false);
  assert.deepEqual(disposition.materialUnknowns[0]!.subject, "whether the migration locks the live table was never established");
});

test("#1973: a relaxed request_changes that declared nothing still certifies — the guard is not a blanket veto", async () => {
  const { outcome, build, disposition } = await enforcementChain({ verdict: "request_changes", findings: [] });
  assert.equal(outcome.verdict, "approve");
  assert.deepEqual(build.evidence, []);
  assert.equal(disposition.kind, "approve");
  assert.equal(disposition.approvalCertified, true);
});

test("#1973: a genuinely unresolved requirement still withholds through the same production chain", async () => {
  const { outcome, disposition } = await enforcementChain({
    verdict: "approve",
    completenessChecks: [{ check: "sign the release artifacts", status: "unresolved", reason: "ci-evidence-pending" }],
  });
  assert.equal(outcome.verdict, "approve");
  assert.equal(disposition.kind, "incomplete");
  assert.equal(disposition.reason, "material_unknown");
  assert.deepEqual(disposition.materialUnknowns.map((e) => e.code), ["mandatory_requirement_unresolved"]);
});

test("#1973: a supported blocker still yields REQUEST_CHANGES regardless of uncertainty elsewhere", () => {
  const evidence = evidenceOnly({
    declaredMaterialUnknowns: [{ subject: "an ordinary detail question", affects: null }],
  });
  const disposition = computeFinalDisposition(input({
    verdict: "approve", blockingFindingOpen: true, evidence,
  }));
  assert.equal(disposition.kind, "request_changes");
  assert.equal(disposition.reason, "blocker_proven");
  assert.equal(disposition.nativeEvent, "REQUEST_CHANGES");
});

test("#1973: a genuinely unresolved mandatory requirement still withholds the approval", () => {
  const evidence = evidenceOnly({
    completenessChecks: [{ check: "sign the release artifacts", status: "unresolved", reason: "ci-evidence-pending" }],
  });
  assert.deepEqual(evidence.map((e) => [e.code, e.materiality]), [["mandatory_requirement_unresolved", "material"]]);
  const disposition = computeFinalDisposition(input({ verdict: "approve", evidence }));
  assert.equal(disposition.kind, "incomplete");
  assert.equal(disposition.reason, "material_unknown");
  assert.equal(disposition.nativeEvent, "COMMENT");
});

test("#1973: uncertainty cannot certify a blocker — an association undermining the sole open blocker withholds it", () => {
  const { build, artifact } = reviewChain({
    verdict: "approve",
    review_markdown: "## Review",
    findings: [BLOCKER],
    material_unknowns: [{ subject: "the token format could not be compared against the profile", affects: "src/a.ts:3" }],
  });
  const declared = declaredMaterialUnknownsOf(artifact);
  const blocking = hasUnunderminedBlockingFinding(artifact.findings, declared);
  assert.equal(blocking, false, "the association undermines the sole open blocker");
  assert.ok(build.evidence.some((e) => e.code === "unverified_blocking_claim" && e.materiality === "material"));
  const disposition = computeFinalDisposition(input({
    verdict: "approve", blockingFindingOpen: blocking, evidence: build.evidence,
  }));
  assert.equal(disposition.kind, "incomplete");
  assert.equal(disposition.nativeEvent, "COMMENT");
  assert.equal(disposition.approvalCertified, false);
});

test("#1973: a historical incomplete artifact with a material declared unknown still reads as partial", () => {
  // Pre-#1973 artifacts carry the declared question as a MATERIAL entry; the
  // strict reader keeps that reading and the marker projection stays partial.
  const disposition = computeFinalDisposition(input({
    verdict: "incomplete",
    evidence: [dispositionEvidence("reviewer_declared_unknown", "reviewer", "material", "the license comparison was not performed")],
  }));
  assert.equal(disposition.kind, "incomplete");
  assert.equal(disposition.reason, "material_unknown");
  assert.equal(reviewResultFromDisposition(disposition, { strict: true, openFindings: 0 }), "partial");
  const reparsed = parseFinalDisposition(JSON.parse(JSON.stringify(disposition)));
  assert.equal(reparsed?.kind, "incomplete");
  assert.equal(reparsed?.materialUnknowns[0]?.code, "reviewer_declared_unknown");
  assert.equal(reparsed?.materialUnknowns[0]?.materiality, "material");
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
