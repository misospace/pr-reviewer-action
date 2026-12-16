import test from "node:test";
import assert from "node:assert/strict";
import { normalizeVerdict, parseVerdictResponse } from "../src/model/verdict.js";
import type { ParsedReviewVerdict } from "../src/model/types.js";
import { declaredMaterialUnknownsOf, reviewArtifactFromParsed, type ReviewArtifact } from "../src/enforcement/artifact.js";
import { applyStrictVerdictPolicy, hasUnunderminedBlockingFinding, strictReviewResult } from "../src/enforcement/verdict-policy.js";
import {
  computeFinalDisposition,
  dispositionEvidence,
  parseFinalDisposition,
  reviewResultFromDisposition,
  type FinalDispositionInput,
} from "../src/disposition/final.js";
import { isValidPublishVerdict } from "../src/publish/publish.js";

// ---------------------------------------------------------------------------
// #1973 — the reviewer's explicit `incomplete` choice, provider-free through
// parse -> strict mapping -> evidence -> final disposition. One semantic
// choice replaces the binary verdict that forced an approval to arrive
// carrying its own semantic veto.
// ---------------------------------------------------------------------------

function openaiResponse(content: unknown): Record<string, unknown> {
  return { choices: [{ message: { content }, finish_reason: "stop" }], usage: { completion_tokens: 10 } };
}

function parsed(overrides: Partial<ParsedReviewVerdict> = {}): ParsedReviewVerdict {
  return {
    verdict: "approve", reviewMarkdown: "parsed review", findings: [], requirementCoverage: null,
    requiredCheckDispositions: null, requiredCheckDispositionsEmitted: false,
    threadDispositions: null, threadDispositionsEmitted: false,
    humanReviewDispositions: null, humanReviewDispositionsEmitted: false,

    reviewTriageDecision: "unknown", reviewTriageReason: "", reviewTriageTargets: [],
    dependencyCoverage: null, dependencyCoverageEmitted: false,
    materialUnknowns: [], materialUnknownsEmitted: false,
    extra: {}, ...overrides,
  } as ParsedReviewVerdict;
}

function input(overrides: Partial<FinalDispositionInput> = {}): FinalDispositionInput {
  return {
    reviewProduced: true, validVerdict: true, verdict: "approve", degraded: false,
    exactHead: true, publicationHeadBound: true, blockingFindingOpen: false,
    evidenceProviderBlocker: false, provenUnmetRequirement: false, verdictBearing: true,
    approvalScopeAllowed: true, evidence: [], ...overrides,
  };
}

function artifactWithFindings(findings: unknown[]): ReviewArtifact {
  return { verdict: "approve", review_markdown: "## Review", findings } as unknown as ReviewArtifact;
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
