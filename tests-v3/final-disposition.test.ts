import test from "node:test";
import assert from "node:assert/strict";
import {
  ADVISORY_DISPOSITION_CODES,
  MATERIAL_CODE_CLAUSES,
  MATERIAL_DISPOSITION_CODES,
  boundDispositionSubject,
  computeFinalDisposition,
  dispositionEvidence,
  parseFinalDisposition,
  unreadableFinalDisposition,
  reviewResultFromDisposition,
  type DispositionEvidence,
  type FinalDisposition,
  type FinalDispositionInput,
} from "../src/disposition/final.js";
import { applyStrictVerdictPolicy } from "../src/enforcement/verdict-policy.js";
import { computeReviewAttestation, parseReviewAttestation } from "../src/publish/attestation.js";
import { failOnRequestChanges } from "../src/run/action.js";
import { publishReview } from "../src/publish/publish.js";
import type { NativeReviewSurface, PublishPlatformApi } from "../src/platform/publish-api.js";

// ---------------------------------------------------------------------------
// #1656 — ONE authoritative post-validation final disposition. The pins
// below are the issue's deterministic acceptance fixtures plus the audit
// delta: provider-free, no live models, every surface derived from the same
// object, and kind `approve` always means a CERTIFIED APPROVE.
// ---------------------------------------------------------------------------

/** A full git object id: the attestation's `approved` conclusion is only
 * reachable when the head is a bindable SHA. */
const HEAD = "a".repeat(40);
const MARKER = "<!-- ai-pr-review -->";

/** The neutral disposition input every fixture overrides: an exact-head,
 * head-bound, verdict-bearing, certified-eligible review with no findings,
 * no evidence and a valid approve verdict. Deliberately NO route/tier/lane
 * field exists — a fallback lane certifies exactly like a primary lane
 * when it actually performed an adequate review (#1656 audit delta). */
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

// ---------------------------------------------------------------------------
// The original issue's pins.
// ---------------------------------------------------------------------------

test("pin: adequately reviewed behavior despite a lexical/proof-shape diagnostic => APPROVE (#1643-shaped)", () => {
  // The requirement-trace validator could not match its predicate at the
  // cited location, but the model/evidence adequately established the
  // behavior. The seam carries that ruling as ADVISORY proof-shape
  // evidence; nothing material stands; the disposition certifies APPROVE.
  const disposition = computeFinalDisposition(input({
    evidence: [
      dispositionEvidence("proof_shape_mismatch", "reviewer", "advisory", "req-authz-check"),
      dispositionEvidence("generic_scrutiny_row_missing", "deterministic", "advisory", "treat as high priority — verify correctness carefully"),
    ],
  }));
  assert.equal(disposition.kind, "approve");
  assert.equal(disposition.reason, "approval_certified");
  assert.equal(disposition.nativeEvent, "APPROVE");
  assert.equal(disposition.approvalCertified, true);
  assert.equal(disposition.blockerProven, false);
  assert.equal(disposition.materialUnknowns.length, 0);
  assert.equal(disposition.advisoryDiagnostics.length, 2);
  assert.match(disposition.recommendation, /✅ \*\*Automated recommendation: APPROVE\*\*/);
});

test("pin: materially unread auth/trust-boundary behavior => INCOMPLETE, never APPROVE", () => {
  const disposition = computeFinalDisposition(input({
    evidence: [dispositionEvidence("unread_affected_path", "deterministic", "material", "src/auth/session.ts")],
  }));
  assert.equal(disposition.kind, "incomplete");
  assert.equal(disposition.reason, "material_unknown");
  assert.equal(disposition.nativeEvent, "COMMENT");
  assert.equal(disposition.approvalCertified, false);
  assert.deepEqual(disposition.materialUnknowns.map((entry) => entry.code), ["unread_affected_path"]);
  assert.match(disposition.recommendation, /INCOMPLETE/);
  assert.ok(disposition.recommendation.includes(MATERIAL_CODE_CLAUSES.unread_affected_path));
});

test("pin: grounded current-head major => REQUEST_CHANGES", () => {
  const disposition = computeFinalDisposition(input({
    verdict: "request_changes",
    blockingFindingOpen: true,
  }));
  assert.equal(disposition.kind, "request_changes");
  assert.equal(disposition.reason, "blocker_proven");
  assert.equal(disposition.nativeEvent, "REQUEST_CHANGES");
  assert.equal(disposition.blockerProven, true);
  // A proven defect outranks a coverage gap in the same run.
  const withGap = computeFinalDisposition(input({
    verdict: "request_changes",
    blockingFindingOpen: true,
    evidence: [dispositionEvidence("investigation_unavailable", "deterministic", "material", "harness planning failed")],
  }));
  assert.equal(withGap.kind, "request_changes");
  assert.equal(withGap.nativeEvent, "REQUEST_CHANGES");
});

test("pin: an objectively proven unmet mandatory requirement => REQUEST_CHANGES", () => {
  const disposition = computeFinalDisposition(input({ provenUnmetRequirement: true }));
  assert.equal(disposition.kind, "request_changes");
  assert.equal(disposition.reason, "requirement_unmet");
  assert.equal(disposition.nativeEvent, "REQUEST_CHANGES");
});

test("pin: current-head-relevant major claim that cannot be grounded/refuted => INCOMPLETE (not REQUEST_CHANGES, not APPROVE)", () => {
  const disposition = computeFinalDisposition(input({
    evidence: [dispositionEvidence("unverified_blocking_claim", "deterministic", "material", "src/auth/session.ts:41")],
  }));
  assert.equal(disposition.kind, "incomplete");
  assert.equal(disposition.nativeEvent, "COMMENT");
  assert.notEqual(disposition.kind, "request_changes");
  assert.notEqual(disposition.kind, "approve");
  // The strict mapping no longer manufactures a code blocker for the same
  // artifact state: the unverified demotion keeps the verdict approve and
  // the disposition withholds certification.
  const artifactState = {
    verdict: "approve",
    verdict_source: "model",
    review_markdown: "",
    findings: [
      { severity: "minor", category: "bug", file: "src/auth/session.ts", line: 41, message: "claim", capped_from: "major", grounding_status: "unverified" },
    ],
    required_checks: "complete",
  };
  const outcome = applyStrictVerdictPolicy(artifactState as never, { modelVerdict: "approve", forced: false });
  assert.equal(outcome.verdict, "approve");
  assert.equal(outcome.source, "model");
});

test("pin: provider failure before meaningful review => UNAVAILABLE, not a fabricated code blocker", () => {
  for (const fixture of [
    input({ reviewProduced: false, validVerdict: false, verdict: "" }),
    input({ validVerdict: false, verdict: "" }),
    input({ degraded: true, verdict: "approve" }),
  ]) {
    const disposition = computeFinalDisposition(fixture);
    assert.equal(disposition.kind, "unavailable");
    assert.equal(disposition.nativeEvent, "COMMENT");
    assert.equal(disposition.blockerProven, false);
    assert.equal(disposition.approvalCertified, false);
  }
  assert.equal(computeFinalDisposition(input({ reviewProduced: false, validVerdict: false, verdict: "" })).reason, "review_failed");
  assert.equal(computeFinalDisposition(input({ validVerdict: false, verdict: "" })).reason, "no_verdict");
  assert.equal(computeFinalDisposition(input({ degraded: true, verdict: "approve" })).reason, "degraded_no_evidence");
});

test("#1994: closed-code unavailable classification — four distinct reasons, one attestation path", () => {
  // The authority was withheld before any model call: an ACQUISITION failure,
  // never read as a provider outage downstream.
  const source = computeFinalDisposition(input({
    reviewProduced: false, validVerdict: false, verdict: "unavailable", unavailableCause: "source",
  }));
  assert.equal(source.kind, "unavailable");
  assert.equal(source.reason, "source_unavailable");
  assert.equal(source.nativeEvent, "COMMENT");
  assert.equal(source.blockerProven, false);
  assert.equal(source.approvalCertified, false);
  // A REAL provider/transport outage keeps the historical reason — the ONE
  // unavailable reason that attests model_unavailable.
  const availability = computeFinalDisposition(input({
    reviewProduced: false, validVerdict: false, verdict: "unavailable", unavailableCause: "availability",
  }));
  assert.equal(availability.kind, "unavailable");
  assert.equal(availability.reason, "provider_unavailable");
  // A context limit is a capacity stop, never a provider outage.
  assert.equal(computeFinalDisposition(input({
    reviewProduced: false, validVerdict: false, verdict: "unavailable", unavailableCause: "context_limit",
  })).reason, "context_limit");
  // The loop ran but produced no usable verdict (invalid reply, budget or
  // deadline exhaustion): no_verdict, never model_unavailable.
  assert.equal(computeFinalDisposition(input({
    reviewProduced: false, validVerdict: false, verdict: "unavailable", unavailableCause: "no_usable_verdict",
  })).reason, "no_verdict");
  // …and an absent cause keeps the historical mapping (backward compatible).
  assert.equal(computeFinalDisposition(input({
    reviewProduced: false, validVerdict: false, verdict: "unavailable",
  })).reason, "review_failed");
  // The cause is only consulted when the review produced nothing: a run that
  // produced a semantic assessment never reads as source-unavailable.
  assert.notEqual(computeFinalDisposition(input({
    validVerdict: false, verdict: "unavailable", unavailableCause: "source",
  })).reason, "source_unavailable");
});

test("#1994: source-refusal detail rides ONLY under source_unavailable and round-trips bounded", () => {
  const refusal = {
    code: "source_unavailable" as const,
    numbers: {
      files_total: 12, manifest_rendered_lines: 40, manifest_omitted: 3,
      excerpts_retrieved: 2, excerpt_files_omitted: 1, diff_capture_bytes: null,
      diff_reason: "too_large" as const, render_budget_bytes: 65536,
    },
  };
  const withheld = computeFinalDisposition(input({
    reviewProduced: false, validVerdict: false, verdict: "unavailable",
    unavailableCause: "source", sourceRefusal: refusal,
  }));
  assert.equal(withheld.reason, "source_unavailable");
  assert.deepEqual(withheld.sourceRefusal, refusal);
  // Round-trip through the persisted artifact: the bounded detail survives.
  const reparsed = parseFinalDisposition(JSON.parse(JSON.stringify(withheld)));
  assert.equal(reparsed?.reason, "source_unavailable");
  assert.deepEqual(reparsed?.sourceRefusal, refusal);
  // Another cause never carries acquisition detail.
  const outage = computeFinalDisposition(input({
    reviewProduced: false, validVerdict: false, verdict: "unavailable",
    unavailableCause: "availability", sourceRefusal: refusal,
  }));
  assert.equal(outage.reason, "provider_unavailable");
  assert.equal(outage.sourceRefusal, undefined);
  assert.equal(parseFinalDisposition(JSON.parse(JSON.stringify(outage)))?.sourceRefusal, undefined);
  // Malformed projections fail closed whole: an out-of-range count, a
  // non-closed code, and detail under a foreign reason are all refused.
  const base = JSON.parse(JSON.stringify(withheld));
  assert.equal(parseFinalDisposition({ ...base, sourceRefusal: { ...refusal, code: "bogus" } }), null);
  assert.equal(parseFinalDisposition({ ...base, sourceRefusal: { code: refusal.code, numbers: { files_total: -1 } } }), null);
  assert.equal(parseFinalDisposition({ ...base, sourceRefusal: { code: refusal.code, numbers: { files_total: 1.5 } } }), null);
  assert.equal(parseFinalDisposition({ ...base, sourceRefusal: { code: refusal.code, numbers: { diff_capture_bytes: "many" } } }), null);
  assert.equal(parseFinalDisposition({ ...base, sourceRefusal: { code: refusal.code, numbers: { diff_reason: "open_upstream" } } }), null);
  const forged = { ...base, reason: "no_verdict", nativeEvent: "COMMENT" };
  assert.equal(parseFinalDisposition(forged), null, "source detail under a foreign reason is refused");
});

test("pin: bookkeeping identified by TRUSTED reason codes alone => advisory, does not veto APPROVE", () => {
  // #1656 audit round 2: advisory status comes from trusted deterministic
  // reason/source codes (the citation-gate family) — never from prose
  // matching. The seam codes for generic scrutiny and stale-thread
  // bookkeeping remain available to #1657/#1654 provenance feeds.
  const disposition = computeFinalDisposition(input({
    evidence: [
      dispositionEvidence("generic_scrutiny_row_missing", "reviewer", "advisory", "linked_priority_p1"),
      dispositionEvidence("citation_allocation_failed", "deterministic", "advisory", "must_check:citation-shared"),
      dispositionEvidence("stale_thread_bookkeeping", "deterministic", "advisory", "thread:88"),
    ],
  }));
  assert.equal(disposition.kind, "approve");
  assert.equal(disposition.nativeEvent, "APPROVE");
  assert.equal(disposition.advisoryDiagnostics.length, 3);
  assert.equal(disposition.materialUnknowns.length, 0);
});

test("material-unknown floor: exact-head evidence and upstream facts withhold approval", () => {
  const exactHead = computeFinalDisposition(input({
    evidence: [dispositionEvidence("exact_head_evidence_unavailable", "deterministic", "material", "ci:required-check pending")],
  }));
  assert.equal(exactHead.kind, "incomplete");
  assert.ok(exactHead.recommendation.includes(MATERIAL_CODE_CLAUSES.exact_head_evidence_unavailable));
  const upstream = computeFinalDisposition(input({
    evidence: [dispositionEvidence("upstream_source_unavailable", "reviewer", "material", "upstream advisory")],
  }));
  assert.equal(upstream.kind, "incomplete");
});

test("decision order: capability failure outranks everything; defect outranks material unknown; material unknown outranks advisory", () => {
  const evidence = [
    dispositionEvidence("unread_affected_path", "deterministic", "material", "src/auth"),
    dispositionEvidence("serialization_diagnostic", "deterministic", "advisory", "artifact trim"),
  ];
  // No verdict wins over proven defects and material unknowns.
  assert.equal(computeFinalDisposition(input({ validVerdict: false, verdict: "", blockingFindingOpen: true, evidence })).kind, "unavailable");
  // A proven defect wins over the material unknown.
  assert.equal(computeFinalDisposition(input({ verdict: "request_changes", blockingFindingOpen: true, evidence })).kind, "request_changes");
  // The material unknown wins over the advisory diagnostics.
  assert.equal(computeFinalDisposition(input({ evidence })).kind, "incomplete");
  // Advisory alone approves.
  assert.equal(computeFinalDisposition(input({ evidence: [evidence[1]!] })).kind, "approve");
});

// ---------------------------------------------------------------------------
// Audit delta: certification lives INSIDE the disposition.
// ---------------------------------------------------------------------------

test("APPROVE means certified APPROVE: the certification gates are inputs, not a downstream authority", () => {
  // Fork scope policy withholds INSIDE the disposition: kind `approve`
  // with a COMMENT event can no longer exist.
  const fork = computeFinalDisposition(input({ approvalScopeAllowed: false }));
  assert.equal(fork.kind, "incomplete");
  assert.equal(fork.reason, "approval_withheld");
  assert.equal(fork.approvalCertified, false);
  assert.equal(fork.nativeEvent, "COMMENT");
  // The review itself completed: the recommendation keeps the reviewer's
  // direction without reading as a certified approval.
  assert.match(fork.recommendation, /APPROVE — advisory, no approval certified/);
  assert.equal(fork.materialUnknowns.length, 0);

  // A non-verdict-bearing surface (comment mode) withholds the same way;
  // the plain APPROVE recommendation line is preserved there (pre-#1656
  // byte behavior — no verdict-bearing event exists to contradict).
  const advisorySurface = computeFinalDisposition(input({ verdictBearing: false, publicationHeadBound: false }));
  assert.equal(advisorySurface.kind, "incomplete");
  assert.equal(advisorySurface.reason, "approval_withheld");
  assert.equal(advisorySurface.nativeEvent, "COMMENT");
  assert.match(advisorySurface.recommendation, /✅ \*\*Automated recommendation: APPROVE\*\*/);

  // An unproven exact head cannot certify either.
  const unprovenHead = computeFinalDisposition(input({ exactHead: false, publicationHeadBound: false }));
  assert.equal(unprovenHead.kind, "incomplete");
  assert.equal(unprovenHead.reason, "approval_withheld");
  assert.equal(unprovenHead.nativeEvent, "COMMENT");

  // With every gate satisfied, kind `approve` and the APPROVE event agree.
  const certified = computeFinalDisposition(input({}));
  assert.equal(certified.kind, "approve");
  assert.equal(certified.reason, "approval_certified");
  assert.equal(certified.approvalCertified, true);
  assert.equal(certified.nativeEvent, "APPROVE");
  assert.equal(certified.approvalCertified, certified.kind === "approve");
});

test("the marker's review_result is a projection of the disposition (kind + reason)", () => {
  assert.equal(reviewResultFromDisposition({ kind: "request_changes", reason: "blocker_proven" }, { strict: true, openFindings: 0 }), "issues");
  assert.equal(reviewResultFromDisposition({ kind: "incomplete", reason: "material_unknown" }, { strict: true, openFindings: 0 }), "partial");
  assert.equal(reviewResultFromDisposition({ kind: "unavailable", reason: "degraded_no_evidence" }, { strict: true, openFindings: 0 }), "partial");
  assert.equal(reviewResultFromDisposition({ kind: "approve", reason: "approval_certified" }, { strict: true, openFindings: 2 }), "findings");
  assert.equal(reviewResultFromDisposition({ kind: "approve", reason: "approval_certified" }, { strict: true, openFindings: 0 }), "clean");
  // A certification withholding (fork scope, advisory surface) is NOT a
  // coverage gap: the review itself completed, so the marker reads
  // findings/clean, never partial.
  assert.equal(reviewResultFromDisposition({ kind: "incomplete", reason: "approval_withheld" }, { strict: true, openFindings: 0 }), "clean");
  assert.equal(reviewResultFromDisposition({ kind: "incomplete", reason: "approval_withheld" }, { strict: true, openFindings: 2 }), "findings");
  // Non-strict policies keep the binary v2 vocabulary.
  assert.equal(reviewResultFromDisposition({ kind: "approve", reason: "approval_certified" }, { strict: false, openFindings: 2 }), "clean");
});

// ---------------------------------------------------------------------------
// Audit delta: the objective APPROVE floor and its anti-adequacy rules.
// ---------------------------------------------------------------------------

test("pin: clean adequate review => APPROVE", () => {
  const disposition = computeFinalDisposition(input({}));
  assert.equal(disposition.kind, "approve");
  assert.equal(disposition.nativeEvent, "APPROVE");
});

test("pin: zero-evidence/degraded review => UNAVAILABLE or INCOMPLETE, never APPROVE", () => {
  // A degraded no-evidence fallback is UNAVAILABLE.
  assert.equal(computeFinalDisposition(input({ degraded: true })).kind, "unavailable");
  // A recorded no-evidence degradation in an otherwise-live review is a
  // material unknown: INCOMPLETE.
  const noEvidence = computeFinalDisposition(input({
    evidence: [dispositionEvidence("investigation_unavailable", "deterministic", "material", "loop degraded: provider exhausted")],
  }));
  assert.equal(noEvidence.kind, "incomplete");
  assert.equal(noEvidence.nativeEvent, "COMMENT");
  assert.equal(noEvidence.approvalCertified, false);
  for (const kind of [noEvidence.kind, computeFinalDisposition(input({ degraded: true })).kind]) {
    assert.notEqual(kind, "approve");
  }
});

test("pin: an adequately investigated fallback may APPROVE — no route/tier field exists", () => {
  // The disposition input type carries NO route/tier/lane field: a fallback
  // run that actually performed an adequate review presents the identical
  // input shape and certifies exactly like a primary run.
  const fallbackRun: FinalDispositionInput = input({});
  assert.equal("route" in fallbackRun, false);
  assert.equal("tier" in fallbackRun, false);
  assert.equal("fromFallback" in fallbackRun, false);
  const disposition = computeFinalDisposition(fallbackRun);
  assert.equal(disposition.kind, "approve");
  assert.equal(disposition.nativeEvent, "APPROVE");
});

test("pin: route name alone cannot decide the disposition (the engine feeds no route signal)", () => {
  // Two runs identical in every disposition input get identical
  // dispositions — there is no field a route name could flow through.
  const primary = computeFinalDisposition(input({}));
  const sameRunDifferentRouteName = computeFinalDisposition(input({}));
  assert.deepEqual(
    { kind: primary.kind, reason: primary.reason, nativeEvent: primary.nativeEvent },
    { kind: sameRunDifferentRouteName.kind, reason: sameRunDifferentRouteName.reason, nativeEvent: sameRunDifferentRouteName.nativeEvent },
  );
  assert.equal(primary.kind, "approve");
});

test("pin: known-failing required exact-head CI => no APPROVE", () => {
  const disposition = computeFinalDisposition(input({
    evidence: [dispositionEvidence("required_ci_failing", "deterministic", "material", "ci-status-final=failure")],
  }));
  assert.equal(disposition.kind, "incomplete");
  assert.notEqual(disposition.nativeEvent, "APPROVE");
  assert.equal(disposition.approvalCertified, false);
  assert.ok(disposition.recommendation.includes(MATERIAL_CODE_CLAUSES.required_ci_failing));
});


// ── #1657: trusted row metadata drives materiality on the seam ───────────









// ---------------------------------------------------------------------------
// The attestation consumes the SAME disposition object.
// ---------------------------------------------------------------------------

test("the attestation derives its conclusion from the disposition object", () => {
  const certified: FinalDisposition = computeFinalDisposition(input({}));
  const approved = computeReviewAttestation({
    reviewProduced: true,
    verdict: "approve",
    headSha: HEAD,
    disposition: certified,
    publication: { status: "published", native: { event: "APPROVE", submitted: true } },
  });
  assert.equal(approved.conclusion, "approved");
  assert.equal(approved.reason_code, "native_approval_submitted");

  const incomplete: FinalDisposition = computeFinalDisposition(input({
    evidence: [dispositionEvidence("unread_affected_path", "deterministic", "material", "src/auth")],
  }));
  const withheld = computeReviewAttestation({
    reviewProduced: true,
    verdict: "approve",
    headSha: HEAD,
    disposition: incomplete,
    publication: { status: "published", native: { event: "COMMENT", submitted: true } },
  });
  assert.equal(withheld.conclusion, "incomplete");
  assert.equal(withheld.reason_code, "material_unknown");

  // A certification withholding attests `approval_withheld`, never a
  // coverage gap.
  const scopeWithheld: FinalDisposition = computeFinalDisposition(input({ approvalScopeAllowed: false }));
  const scopeAttestation = computeReviewAttestation({
    reviewProduced: true,
    verdict: "approve",
    headSha: HEAD,
    disposition: scopeWithheld,
    publication: { status: "published", native: { event: "COMMENT", submitted: true } },
  });
  assert.equal(scopeAttestation.conclusion, "incomplete");
  assert.equal(scopeAttestation.reason_code, "approval_withheld");

  const blocked: FinalDisposition = computeFinalDisposition(input({ verdict: "request_changes", blockingFindingOpen: true }));
  const blockedAttestation = computeReviewAttestation({
    reviewProduced: true,
    verdict: "request_changes",
    headSha: HEAD,
    disposition: blocked,
    publication: { status: "published", native: { event: "REQUEST_CHANGES", submitted: true } },
  });
  assert.equal(blockedAttestation.conclusion, "blocked");

  const unavailable: FinalDisposition = computeFinalDisposition(input({ degraded: true }));
  const unavailableAttestation = computeReviewAttestation({
    reviewProduced: true,
    verdict: "approve",
    degraded: true,
    headSha: HEAD,
    disposition: unavailable,
    publication: { status: "published", native: { event: "COMMENT", submitted: true } },
  });
  assert.equal(unavailableAttestation.conclusion, "unavailable");
  assert.equal(unavailableAttestation.reason_code, "degraded_no_evidence");

  // The serialized attestation still parses (the machine surfaces agree).
  assert.equal(parseReviewAttestation(JSON.parse(JSON.stringify(approved)))?.conclusion, "approved");
});

// ---------------------------------------------------------------------------
// The run-dir artifact parser is fail-closed and coherence-checked.
// ---------------------------------------------------------------------------

test("parseFinalDisposition accepts the computed object and refuses malformed shapes", () => {
  const disposition: FinalDisposition = computeFinalDisposition(input({
    evidence: [dispositionEvidence("unread_affected_path", "deterministic", "material", "src/auth")],
  }));
  assert.equal(parseFinalDisposition(JSON.parse(JSON.stringify(disposition)))?.kind, "incomplete");
  const certified: FinalDisposition = computeFinalDisposition(input({}));
  assert.equal(parseFinalDisposition(JSON.parse(JSON.stringify(certified)))?.kind, "approve");
  const scopeWithheld: FinalDisposition = computeFinalDisposition(input({ approvalScopeAllowed: false }));
  assert.equal(parseFinalDisposition(JSON.parse(JSON.stringify(scopeWithheld)))?.reason, "approval_withheld");

  // An approve/COMMENT forgery and a vocabulary escape are refused: kind
  // `approve` MUST carry the APPROVE event.
  const forged = JSON.parse(JSON.stringify(certified));
  forged.nativeEvent = "COMMENT";
  assert.equal(parseFinalDisposition(forged), null);

  // The COMPLETE native-event mapping is enforced: every kind carries
  // exactly one event, and any other pairing is refused (the fail-closed
  // unreadable-disposition path takes over).
  const blocked: FinalDisposition = computeFinalDisposition(input({ verdict: "request_changes", blockingFindingOpen: true }));
  const forgedBlockEvent = JSON.parse(JSON.stringify(blocked));
  forgedBlockEvent.nativeEvent = "COMMENT";
  assert.equal(parseFinalDisposition(forgedBlockEvent), null, "request_changes carries exactly REQUEST_CHANGES");
  const forgedIncompleteEvent = JSON.parse(JSON.stringify(disposition));
  forgedIncompleteEvent.nativeEvent = "REQUEST_CHANGES";
  assert.equal(parseFinalDisposition(forgedIncompleteEvent), null, "incomplete carries exactly COMMENT");
  const forgedUnavailableEvent = JSON.parse(JSON.stringify(unreadableFinalDisposition()));
  forgedUnavailableEvent.nativeEvent = "REQUEST_CHANGES";
  assert.equal(parseFinalDisposition(forgedUnavailableEvent), null, "unavailable carries exactly COMMENT");
  assert.equal(parseFinalDisposition({ ...JSON.parse(JSON.stringify(certified)), kind: "clean" }), null);
  assert.equal(parseFinalDisposition(null), null);
  assert.equal(parseFinalDisposition("approve"), null);
});

// ---------------------------------------------------------------------------
// Integration: recommendation, handoff, marker projection and the native
// event all derive from the SAME final object.
// ---------------------------------------------------------------------------

class MockPublishApi implements PublishPlatformApi {
  readonly platform: "github" | "forgejo" = "github";
  readonly nativeReviewSurface: NativeReviewSurface;
  readonly commitBindingSupported = true;
  constructor(surface: NativeReviewSurface = { supported: true }) { this.nativeReviewSurface = surface; }
  head: string | null = HEAD;
  sticky: { marker: string; body: string }[] = [];
  submitted: Parameters<PublishPlatformApi["createReview"]>[0][] = [];
  removedLabels: string[] = [];
  comments: never[] = [];
  reviews: never[] = [];
  async getHeadSha(): Promise<string | null> { return this.head; }
  async listIssueComments() { return this.comments; }
  async upsertStickyComment(marker: string, body: string) { this.sticky.push({ marker, body }); return { ok: true, created: true }; }
  async listReviews() { return this.reviews; }
  async listManagedInlineComments() { return { supported: true, complete: true, comments: [] }; }
  async retireInlineComment() { return true; }
  async createReview(request: Parameters<PublishPlatformApi["createReview"]>[0]) { this.submitted.push(request); return { ok: true }; }
  async dismissReview(): Promise<boolean> { return true; }
  async minimizedReviewIds(): Promise<string[]> { return []; }
  async minimizeReview(): Promise<boolean> { return true; }
  async unresolvedSupersededThreads() { return { ok: true, threads: [], hasNextPage: false }; }
  async resolveThread(): Promise<boolean> { return true; }
  async removeLabel(label: string): Promise<boolean> { this.removedLabels.push(label); return true; }
  async requestReviewers(): ReturnType<PublishPlatformApi["requestReviewers"]> {
    return { ok: true, supported: true, requestedUsers: [], requestedTeams: [], alreadyRequestedUsers: [], alreadyRequestedTeams: [] };
  }
}

function publishInput(overrides: Record<string, unknown> = {}): Parameters<typeof publishReview>[0] {
  return {
    mode: "review_verdict", reviewMarkdown: "## Review\n\nBody.", verdict: "approve",
    verdictPolicy: "strict", analysisEngine: "test-engine", baseSha: "base-1", headSha: HEAD,
    prNumber: "42", commentMarker: MARKER, requiredChecks: "complete", reviewRoute: "primary",
    cacheHitRatio: "-", inlineFindings: false, inlineFindingsMax: 10,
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

const MATERIAL_AUTH: DispositionEvidence[] = [
  dispositionEvidence("unread_affected_path", "deterministic", "material", "src/auth/session.ts"),
];

test("same object: INCOMPLETE disposition drives recommendation, handoff, marker projection and native event", async () => {
  const disposition = computeFinalDisposition(input({ evidence: MATERIAL_AUTH }));
  const api = new MockPublishApi();
  const result = await publishReview(publishInput({
    finalDisposition: disposition,
    reviewResult: reviewResultFromDisposition(disposition, { strict: true, openFindings: 0 }),
  }), api, { diffText: "" });
  assert.equal(result.status, "published");
  const body = api.submitted[0]!.body;
  // The native event is the disposition's.
  assert.equal(api.submitted[0]!.event, "COMMENT");
  // The recommendation line is the disposition's wording.
  assert.ok(body.includes(disposition.recommendation));
  // The handoff names the disposition's abstention, not a clean approve.
  const handoff = handoffPayload(body);
  assert.equal(handoff.review_result, "partial");
  assert.notEqual(handoff.verdict, "request_changes");
});

test("same object: grounded major drives REQUEST_CHANGES everywhere", async () => {
  const disposition = computeFinalDisposition(input({ verdict: "request_changes", blockingFindingOpen: true }));
  const api = new MockPublishApi();
  await publishReview(publishInput({
    finalDisposition: disposition,
    verdict: "request_changes",
    reviewResult: reviewResultFromDisposition(disposition, { strict: true, openFindings: 1 }),
    findings: [{ severity: "major", category: "bug", file: "src/a.ts", line: 4, message: "grounded major" }],
  }), api, { diffText: "" });
  assert.equal(api.submitted[0]!.event, "REQUEST_CHANGES");
  const body = api.submitted[0]!.body;
  assert.ok(body.includes(disposition.recommendation));
  const handoff = handoffPayload(body);
  assert.equal(handoff.verdict, "request_changes");
  assert.equal(handoff.review_result, "issues");
});

test("same object: advisory-only diagnostics cannot stop a certified APPROVE", async () => {
  const disposition = computeFinalDisposition(input({
    evidence: [dispositionEvidence("generic_scrutiny_row_missing", "deterministic", "advisory", "linked_priority_p1")],
  }));
  const api = new MockPublishApi();
  await publishReview(publishInput({ finalDisposition: disposition }), api, { diffText: "" });
  assert.equal(api.submitted[0]!.event, "APPROVE");
  const body = api.submitted[0]!.body;
  assert.ok(body.includes(disposition.recommendation));
  const handoff = handoffPayload(body);
  assert.equal(handoff.review_result, "clean");
});

test("same object: a degraded no-evidence run publishes UNAVAILABLE, COMMENT, no certified approval", async () => {
  const disposition = computeFinalDisposition(input({ degraded: true }));
  const api = new MockPublishApi();
  await publishReview(publishInput({
    finalDisposition: disposition,
    degradedGateBypass: true,
    reviewResult: reviewResultFromDisposition(disposition, { strict: true, openFindings: 0 }),
  }), api, { diffText: "" });
  assert.equal(api.submitted[0]!.event, "COMMENT");
  const body = api.submitted[0]!.body;
  assert.ok(body.includes(disposition.recommendation));
  assert.ok(body.includes("**Review unavailable**"));
  const handoff = handoffPayload(body);
  assert.equal(handoff.review_result, "partial");
});

test("same object: a fork-scope withholding publishes the advisory-approve line with a COMMENT event", async () => {
  const disposition = computeFinalDisposition(input({ approvalScopeAllowed: false }));
  const api = new MockPublishApi();
  await publishReview(publishInput({
    finalDisposition: disposition,
    approveForks: false,
    isForkPr: true,
    reviewResult: reviewResultFromDisposition(disposition, { strict: true, openFindings: 0 }),
  }), api, { diffText: "" });
  assert.equal(api.submitted[0]!.event, "COMMENT");
  const body = api.submitted[0]!.body;
  assert.ok(body.includes(disposition.recommendation));
  assert.ok(body.includes("Approval withheld by scope policy"));
  const handoff = handoffPayload(body);
  assert.equal(handoff.review_result, "clean");
});

// ---------------------------------------------------------------------------
// Audit round 2: the raw model verdict is not proof of a blocker.
// ---------------------------------------------------------------------------

test("pin: verdict=request_changes with no grounded/proven blocker => INCOMPLETE, never REQUEST_CHANGES, never APPROVE", () => {
  const disposition = computeFinalDisposition(input({ verdict: "request_changes" }));
  assert.equal(disposition.kind, "incomplete");
  assert.equal(disposition.reason, "material_unknown");
  assert.equal(disposition.nativeEvent, "COMMENT");
  assert.notEqual(disposition.kind, "request_changes");
  assert.notEqual(disposition.kind, "approve");
  assert.equal(disposition.approvalCertified, false);
  // The inconsistency is represented as an unverified blocking claim.
  assert.deepEqual(disposition.materialUnknowns.map((entry) => entry.code), ["unverified_blocking_claim"]);
  // A model request_changes WITH a grounded finding is still a block.
  const grounded = computeFinalDisposition(input({ verdict: "request_changes", blockingFindingOpen: true }));
  assert.equal(grounded.kind, "request_changes");
  // ...and with an objectively proven unmet mandatory requirement.
  const proven = computeFinalDisposition(input({ verdict: "request_changes", provenUnmetRequirement: true }));
  assert.equal(proven.kind, "request_changes");
});

// ---------------------------------------------------------------------------
// Audit round 2: the serialized disposition record fails closed.
// ---------------------------------------------------------------------------

test("parseFinalDisposition refuses cross-polarity evidence and a forged certification flag", () => {
  const certified: FinalDisposition = computeFinalDisposition(input({}));
  const materialOnly: FinalDisposition = computeFinalDisposition(input({
    evidence: [dispositionEvidence("unread_affected_path", "deterministic", "material", "src/auth")],
  }));
  assert.equal(parseFinalDisposition(JSON.parse(JSON.stringify(materialOnly)))?.kind, "incomplete");

  // An `approve` carrying a MATERIAL code as advisory is refused.
  const forgedAdvisory = JSON.parse(JSON.stringify(certified));
  forgedAdvisory.advisoryDiagnostics = [{ code: "unread_affected_path", ruledBy: "deterministic", materiality: "advisory", subject: "src/auth" }];
  assert.equal(parseFinalDisposition(forgedAdvisory), null);

  // A material code under advisoryDiagnostics with material materiality is
  // refused (cross-pairing).
  const crossPaired = JSON.parse(JSON.stringify(certified));
  crossPaired.advisoryDiagnostics = [{ code: "unread_affected_path", ruledBy: "deterministic", materiality: "material", subject: "src/auth" }];
  assert.equal(parseFinalDisposition(crossPaired), null);

  // A certification flag that disagrees with the kind is refused.
  const forgedFlag = JSON.parse(JSON.stringify(certified));
  forgedFlag.approvalCertified = false;
  assert.equal(parseFinalDisposition(forgedFlag), null);
  const forgedFlag2 = JSON.parse(JSON.stringify(materialOnly));
  forgedFlag2.approvalCertified = true;
  assert.equal(parseFinalDisposition(forgedFlag2), null);

  // An incomplete abstention carrying materialUnknowns with advisory
  // polarity is refused.
  const forgedIncomplete = JSON.parse(JSON.stringify(materialOnly));
  forgedIncomplete.materialUnknowns = [{ ...forgedIncomplete.materialUnknowns[0], materiality: "advisory" }];
  assert.equal(parseFinalDisposition(forgedIncomplete), null);
});

test("unreadableFinalDisposition: the canonical unavailable abstention for a refused record", () => {
  const disposition = unreadableFinalDisposition();
  assert.equal(disposition.kind, "unavailable");
  assert.equal(disposition.reason, "disposition_unreadable");
  assert.equal(disposition.nativeEvent, "COMMENT");
  assert.equal(disposition.approvalCertified, false);
  // It round-trips through the parser (the artifact-era contract holds).
  assert.equal(parseFinalDisposition(JSON.parse(JSON.stringify(disposition)))?.kind, "unavailable");
});

// ---------------------------------------------------------------------------
// Audit round 2: fail-on-request-changes gates on the FINAL disposition.
// ---------------------------------------------------------------------------

test("pin: raw verdict request_changes + final disposition INCOMPLETE => the workflow does not fail", () => {
  const stage = { FAIL_ON_REQUEST_CHANGES: "true", FAIL_ON_DEGRADED_REVIEW: "false" };
  const disposition = computeFinalDisposition(input({ verdict: "request_changes" }));
  assert.equal(disposition.kind, "incomplete");
  // The disposition — not the raw verdict — is the gate's authority on a
  // #1656 run: an abstention never becomes a blocking workflow failure.
  assert.equal(
    failOnRequestChanges(stage as never, "request_changes", false, false, "[]", "", disposition.kind),
    0,
  );
  // A request_changes DISPOSITION still fails the workflow.
  const blocked = computeFinalDisposition(input({ verdict: "request_changes", blockingFindingOpen: true }));
  assert.equal(
    failOnRequestChanges(stage as never, "request_changes", false, false, "[]", "", blocked.kind),
    1,
  );
  // No disposition (the carried/precheck skip path) keeps the legacy
  // verdict-based behavior.
  assert.equal(failOnRequestChanges(stage as never, "request_changes", false, false, "", ""), 1);
  // UNAVAILABLE with the operator's degraded-failure opt-in still fails.
  assert.equal(
    failOnRequestChanges(stage as never, "approve", true, true, "", "", "unavailable"),
    1,
  );
  assert.equal(
    failOnRequestChanges(stage as never, "approve", true, false, "", "", "unavailable"),
    0,
  );
});

// ---------------------------------------------------------------------------
// Audit round 3: a model-authored `unmet` is NOT objective proof.
// ---------------------------------------------------------------------------



test("pin: a grounded major finding still => REQUEST_CHANGES (the ordinary semantic-defect path)", () => {
  const disposition = computeFinalDisposition(input({ verdict: "request_changes", blockingFindingOpen: true }));
  assert.equal(disposition.kind, "request_changes");
  assert.equal(disposition.reason, "blocker_proven");
  assert.equal(disposition.nativeEvent, "REQUEST_CHANGES");
});


// ---------------------------------------------------------------------------
// Audit round 3: the recorded zero-evidence degradation is consumed.
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// #1753: the satisfied-no-citation proof-shape omission feeds the reserved
// ADVISORY `proof_shape_mismatch` vocabulary and never vetoes approval.
// ---------------------------------------------------------------------------



// ---------------------------------------------------------------------------
// Audit round 3: hostile-boundary regression for `boundDispositionSubject`.
// ---------------------------------------------------------------------------

test("#252 hostile boundary: boundDispositionSubject collapses controls and bounds the subject", () => {
  // The hostile token is the boundary itself: control characters (which
  // could forge log lines or break single-line consumers) and oversized
  // input (which could bloat the disposition artifact).
  const controls = "src\u0000/\u001bauth\u0007/\nsession\u007f.ts";
  const bounded = boundDispositionSubject(controls);
  assert.equal(/[\u0000-\u001f\u007f]/.test(bounded), false, "no control character survives");
  assert.ok(bounded.length <= 200, "the subject stays within the cap");
  assert.ok(bounded.includes("src"), "readable content survives the collapse");
  // A 500-char hostile run is bounded to exactly the cap.
  const long = "x".repeat(500);
  assert.equal(boundDispositionSubject(long).length, 200);
  // A forged delimiter-style token is flattened but never grows the
  // subject beyond the cap.
  const forged = "ghadelimiter_" + "a".repeat(300) + "\u0000" + "b".repeat(300);
  const forgedBounded = boundDispositionSubject(forged);
  assert.equal(forgedBounded.length, 200);
  assert.equal(/[\u0000-\u001f\u007f]/.test(forgedBounded), false);
  // Empty and non-hostile inputs are stable.
  assert.equal(boundDispositionSubject(""), "");
  assert.equal(boundDispositionSubject("src/auth/session.ts"), "src/auth/session.ts");
});

// ---------------------------------------------------------------------------
// Audit round 3: the min-successful disclosure never denies a certification.
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// Vocabulary discipline: the closed sets stay total; exactly two codes are
// deliberately DUAL-ROLE, each with a documented material and advisory
// reading: `reviewer_declared_unknown` (material in historical artifacts and
// the synthesized whole-review abstention entry, advisory as a completed
// decision's question-level projection) and #1973's
// `unverified_blocking_claim` (material unknown evidence by default, advisory
// only when the reviewer's own completed approve already weighed the claim
// the verification boundary discarded).
// ---------------------------------------------------------------------------

const DUAL_ROLE_CODES = new Set(["reviewer_declared_unknown", "unverified_blocking_claim"]);

test("the evidence vocabularies are closed, with the two documented dual-role codes", () => {
  const material = new Set<string>(MATERIAL_DISPOSITION_CODES);
  const advisory = new Set<string>(ADVISORY_DISPOSITION_CODES);
  let dual = 0;
  for (const code of material) {
    if (advisory.has(code)) {
      dual += 1;
      assert.ok(DUAL_ROLE_CODES.has(code), `${code} is not a documented dual-role code`);
    }
  }
  for (const code of advisory) assert.equal(material.has(code), DUAL_ROLE_CODES.has(code));
  assert.equal(dual, DUAL_ROLE_CODES.size);
});
