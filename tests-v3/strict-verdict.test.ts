import test from "node:test";
import assert from "node:assert/strict";
import type { ReviewArtifact } from "../src/enforcement/artifact.js";
import {
  applyStrictVerdictPolicy,
  hasBlockingOpenFinding,
  strictReviewResult,
} from "../src/enforcement/verdict-policy.js";
import { resolveIncompleteReason } from "../src/publish/publish.js";
import { computeFinalDisposition, dispositionEvidence, type FinalDisposition, type FinalDispositionInput } from "../src/disposition/final.js";
import { applyReviewThreadEnforcement } from "../src/enforcement/threads.js";
import { buildRunMetadataMarker } from "../src/metadata/markers.js";
import { carriedVerdict } from "../src/precheck/decide.js";
import { publishReview } from "../src/publish/publish.js";
import type { NativeReviewSurface, PublishPlatformApi } from "../src/platform/publish-api.js";

// ---------------------------------------------------------------------------
// #811 — the published verdict is a deterministic function of the normalized
// still-open findings and coverage; the model's verdict is an input.
// ---------------------------------------------------------------------------

function artifact(modelVerdict: string, findings: Array<Record<string, unknown>>, overrides: Record<string, unknown> = {}): ReviewArtifact {
  return {
    verdict: modelVerdict,
    review_markdown: "## Review\n\nBody.",
    findings,
    ...overrides,
  } as unknown as ReviewArtifact;
}

function finding(severity: string, category = "bug"): Record<string, unknown> {
  return { severity, category, file: "src/a.ts", line: 4, message: "finding" };
}

const NOTE = "_Verdict set from open findings (verdict_policy=strict):";

test("#954: incomplete-reason resolver separates trace and execution while retaining fail-closed legacy behavior", () => {
  assert.equal(resolveIncompleteReason({ requiredChecks: "incomplete", incompleteReason: "requirement_trace" }), "requirement_trace");
  assert.equal(resolveIncompleteReason({ requiredChecks: "incomplete", incompleteReason: "both" }), "both");
  assert.equal(resolveIncompleteReason({ requiredChecks: "incomplete", incompleteReason: "none" }), "execution");
  assert.equal(resolveIncompleteReason({ requiredChecks: "incomplete", incompleteReason: "invalid" }), "execution");
  assert.equal(resolveIncompleteReason({ requiredChecks: "complete", incompleteReason: "requirement_trace" }), "requirement_trace");
  // #1636: only an unusable execution stop adds `execution`; a budget stop
  // with unread files is disclosure and leaves the recorded reason alone.
  assert.equal(resolveIncompleteReason({ requiredChecks: "complete", partialCoverage: { stop_reason: "request-error" } as never, incompleteReason: "requirement_trace" }), "both");
  assert.equal(resolveIncompleteReason({ requiredChecks: "complete", partialCoverage: { stop_reason: "harness-unreadable" } as never }), "execution");
  // An unrecognized stop reason fails closed.
  assert.equal(resolveIncompleteReason({ requiredChecks: "complete", partialCoverage: { stop_reason: "budget-exhausted" } as never }), "execution");
  assert.equal(resolveIncompleteReason({ requiredChecks: "complete", partialCoverage: { stop_reason: "tool-call-budget-exhausted" } as never, incompleteReason: "requirement_trace" }), "requirement_trace");
  assert.equal(resolveIncompleteReason({ requiredChecks: "complete", partialCoverage: { stop_reason: "wall-clock-verdict-reserve" } as never }), "none");
  assert.equal(resolveIncompleteReason({ requiredChecks: "complete", incompleteReason: "both" }), "both");
});

test("a blocker re-emitted by thread settlement escalates: the mapping sees the final open set", () => {
  const a = artifact("approve", []);
  a.thread_dispositions = [{ thread_id: "t1", disposition: "open", evidence: "still present at this head: the defect the thread points at is unchanged" }];
  // "strict" is not findings_severity_gated: settlement itself never
  // escalates — the strict mapping does, after settlement re-emits the
  // blocker into the open-findings set.
  applyReviewThreadEnforcement(a, [
    { thread_id: "t1", path: "a.py", line: 3, severity: "blocker", message: "still broken", own_finding: false, replies: 0 },
  ], "strict");
  assert.equal(a.findings.length, 1);
  assert.equal(a.verdict, "approve");
  const outcome = applyStrictVerdictPolicy(a, { modelVerdict: "approve", forced: false });
  assert.equal(a.verdict, "request_changes");
  assert.equal(outcome.reviewResult, "issues");
  assert.equal(outcome.overridden, true);
  assert.ok(a.review_markdown.includes(`${NOTE} 1 blocker/major finding(s) out of 1 open`));
});

test("strictReviewResult precedence is issues > partial > findings > clean", () => {
  assert.equal(strictReviewResult("request_changes", [finding("minor")], "incomplete"), "issues");
  assert.equal(strictReviewResult("approve", [finding("minor")], "incomplete"), "partial");
  assert.equal(strictReviewResult("approve", [finding("minor")], "complete"), "findings");
  assert.equal(strictReviewResult("approve", [finding("minor")], "none"), "findings");
  assert.equal(strictReviewResult("approve", [], "none"), "clean");
  assert.equal(strictReviewResult("approve", "not-an-array", "complete"), "clean");
  assert.equal(hasBlockingOpenFinding([finding("major"), finding("minor")]), true);
  assert.equal(hasBlockingOpenFinding([finding("minor"), finding("info")]), false);
  assert.equal(hasBlockingOpenFinding("garbage"), false);
});

test("strict marker values carry an approve through the unchanged-diff skip", () => {
  const marker = (reviewResult: string) => buildRunMetadataMarker({ headSha: "h", baseSha: "b", reviewResult });
  for (const result of ["findings", "partial"]) {
    const carried = carriedVerdict(`${marker(result)}\nbody`);
    assert.deepEqual(carried, { verdict: "approve", verdictSource: "carry_forward", reviewResult: result, degradedGateBypass: false }, result);
  }
  assert.deepEqual(carriedVerdict(`${marker("issues")}\nbody`), { verdict: "request_changes", verdictSource: "carry_forward", reviewResult: "issues", degradedGateBypass: false });
  assert.deepEqual(carriedVerdict(`${marker("clean")}\nbody`), { verdict: "approve", verdictSource: "carry_forward", reviewResult: "clean", degradedGateBypass: false });
});

// ---------------------------------------------------------------------------
// #1265 — the strict unknown-evidence veto is pinned to original
// blocker/major severity. An unverified minor/info finding stays visible
// and marked unknown, but never independently forces request_changes.
// ---------------------------------------------------------------------------

function unverifiedFinding(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    severity: "minor",
    category: "bug",
    file: "src/a.ts",
    line: 4,
    message: "finding",
    grounding_status: "unverified",
    ...overrides,
  };
}

test("#1656: an unverified claim demoted from blocker or major no longer forces request_changes — it is disposition evidence", () => {
  // #1656 (was #1016's forced veto): an unverified blocker/major claim is
  // unknown evidence, not a refutation AND not a defect. The strict mapping
  // leaves the verdict approve; the authoritative disposition carries the
  // `unverified_blocking_claim` MATERIAL unknown (see
  // final-disposition.test.ts), so an approve can never silently certify
  // the claim while no code blocker is fabricated either.
  for (const cappedFrom of ["blocker", "major"]) {
    const a = artifact("approve", [unverifiedFinding({ capped_from: cappedFrom })]);
    const outcome = applyStrictVerdictPolicy(a, { modelVerdict: "approve", forced: false });
    assert.equal(a.verdict, "approve", cappedFrom);
    assert.equal(outcome.verdict, "approve", cappedFrom);
    assert.equal(outcome.reviewResult, "findings", cappedFrom);
    assert.equal(outcome.overridden, false, cappedFrom);
    assert.equal(a.verdict_source, "model", cappedFrom);
    assert.ok(
      !a.review_markdown.includes("blocker-verification boundary could not confirm a demoted source claim"),
      `expected no #1016 attribution note for capped_from=${cappedFrom}: ${a.review_markdown}`,
    );
  }

  // A live unverified blocker/major finding with no cap recorded (the
  // pre-#1265 model-authored shape) still blocks: the finding is still
  // severity blocker, so the blocker-count branch owns the verdict.
  const live = artifact("approve", [unverifiedFinding({ severity: "blocker" })]);
  delete (live.findings[0] as unknown as Record<string, unknown>).capped_from;
  const liveOutcome = applyStrictVerdictPolicy(live, { modelVerdict: "approve", forced: false });
  assert.equal(live.verdict, "request_changes");
  assert.equal(liveOutcome.reviewResult, "issues");
  assert.equal(live.verdict_source, "findings");
});

test("#1265: an unverified minor/info finding never independently forces request_changes", () => {
  // Unverified but originally minor (capped from minor by another path).
  const cappedMinor = artifact("approve", [unverifiedFinding({ capped_from: "minor" })]);
  const cappedMinorOutcome = applyStrictVerdictPolicy(cappedMinor, { modelVerdict: "approve", forced: false });
  assert.equal(cappedMinor.verdict, "approve");
  assert.equal(cappedMinorOutcome.reviewResult, "findings");
  assert.equal(cappedMinor.verdict_source, "model");
  assert.ok(!cappedMinor.review_markdown.includes(NOTE));

  // Unverified with no cap and minor/info severity: visible, marked
  // unknown, non-blocking.
  const liveMinor = artifact("approve", [unverifiedFinding()]);
  const liveMinorOutcome = applyStrictVerdictPolicy(liveMinor, { modelVerdict: "approve", forced: false });
  assert.equal(liveMinor.verdict, "approve");
  assert.equal(liveMinorOutcome.reviewResult, "findings");
  assert.equal(liveMinor.verdict_source, "model");

  const liveInfo = artifact("approve", [unverifiedFinding({ severity: "info" })]);
  const liveInfoOutcome = applyStrictVerdictPolicy(liveInfo, { modelVerdict: "approve", forced: false });
  assert.equal(liveInfo.verdict, "approve");
  assert.equal(liveInfoOutcome.reviewResult, "findings");

  // The mirror regression of the #811 minor-only table row: a model
  // request_changes backed only by unverified minor/info findings still
  // relaxes — the veto must not re-block what severity mapping relaxes.
  const modelChanges = artifact("request_changes", [
    unverifiedFinding({ capped_from: "minor" }),
    unverifiedFinding({ severity: "info" }),
  ]);
  const modelChangesOutcome = applyStrictVerdictPolicy(modelChanges, { modelVerdict: "request_changes", forced: false });
  assert.equal(modelChanges.verdict, "approve");
  assert.equal(modelChangesOutcome.reviewResult, "findings");
});

// ---------------------------------------------------------------------------
// Publish-side rendering (#752 shape, adopted by #811).
// ---------------------------------------------------------------------------

const MARKER = "<!-- ai-pr-review -->";
const HEAD = "head-123";

class MockPublishApi implements PublishPlatformApi {
  readonly platform: "github" | "forgejo" = "github";
  readonly nativeReviewSurface: NativeReviewSurface = { supported: true };
  readonly commitBindingSupported = true;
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
    mode: "comment", reviewMarkdown: "## Review\n\nBody.", verdict: "approve",
    verdictPolicy: "strict", analysisEngine: "test-engine", baseSha: "base-1", headSha: HEAD,
    prNumber: "42", commentMarker: MARKER, requiredChecks: "complete", reviewRoute: "primary",
    escalationReason: "", cacheHitRatio: "-", inlineFindings: false, inlineFindingsMax: 10,
    findings: [], cleanupPreviousNativeReviews: "false", allowApprove: false, approveForks: false,
    isForkPr: false, upstreamLinkMode: "inert", conditionalPresence: {
      linkedIssue: true, evidenceProvider: true, standards: true,
      toolHarnessFindings: true, toolHarnessResults: true,
    }, forgejoPositions: false, ...overrides,
  } as Parameters<typeof publishReview>[0];
}

/** A recorded disposition built through the PRODUCTION decision table
 * (computeFinalDisposition), so every publish fixture here follows the
 * same rules the engine's own record does — never a hand-assembled object.
 * The defaults are a certified clean approval on a same-repository,
 * exact-head, verdict-bearing run; overrides model the state each rendering
 * test pins. #1656: the recommendation line and the marker's review_result
 * project from THIS object, so a rendering test without it exercises the
 * unreadable-disposition fallback, never the scenario it names. */
function recordedDisposition(overrides: {
  verdict?: FinalDispositionInput["verdict"];
  blockingFindingOpen?: boolean;
  approvalScopeAllowed?: boolean;
  verdictBearing?: boolean;
  evidence?: FinalDispositionInput["evidence"];
} = {}): FinalDisposition {
  const verdict = overrides.verdict ?? "approve";
  return computeFinalDisposition({
    reviewProduced: true,
    validVerdict: true,
    verdict,
    degraded: false,
    exactHead: true,
    publicationHeadBound: true,
    blockingFindingOpen: overrides.blockingFindingOpen ?? verdict === "request_changes",
    evidenceProviderBlocker: false,
    provenUnmetRequirement: false,
    verdictBearing: overrides.verdictBearing ?? true,
    approvalScopeAllowed: overrides.approvalScopeAllowed ?? true,
    evidence: overrides.evidence ?? [],
  });
}

test("comment mode renders counts on the verdict line and the findings section at the top", async () => {
  const api = new MockPublishApi();
  await publishReview(publishInput({ findings: [finding("minor"), finding("minor"), finding("info")], finalDisposition: recordedDisposition() }), api, { diffText: "" });
  const body = api.sticky[0]!.body;
  assert.ok(body.includes("✅ **Automated recommendation: APPROVE** · 2 minor, 1 info"));
  const engine = body.indexOf("_Analysis engine: test-engine_");
  const findingsHeading = body.indexOf("### Findings (2 minor, 1 info)");
  const reviewBody = body.indexOf("## Review");
  assert.ok(engine < findingsHeading && findingsHeading < reviewBody, "findings render at the top, before the review body");
  assert.ok(body.includes("| Severity | Location | Finding |"));
  assert.ok(body.includes("| Minor | `src/a.ts:4` | finding |"));
  assert.ok(body.includes('"review_result":"findings"'));
});

test("clean strict review renders no state block and a clean marker", async () => {
  const api = new MockPublishApi();
  await publishReview(publishInput({ finalDisposition: recordedDisposition() }), api, { diffText: "" });
  const body = api.sticky[0]!.body;
  assert.ok(body.includes("✅ **Automated recommendation: APPROVE**\n"));
  assert.ok(!body.includes("### Findings"));
  assert.ok(!body.includes("Partial coverage"));
  assert.ok(body.includes('"review_result":"clean"'));
});

test("partial coverage renders the gap notice above the review and a partial marker", async () => {
  const api = new MockPublishApi();
  await publishReview(publishInput({ requiredChecks: "incomplete" }), api, { diffText: "" });
  const body = api.sticky[0]!.body;
  assert.ok(body.includes("> **Partial coverage**: required-check coverage is incomplete"));
  assert.ok(body.indexOf("Partial coverage") < body.indexOf("## Review"));
  assert.ok(body.includes('"review_result":"partial"'));
});

test("#954: trace-only incompleteness renders trace-appropriate prose and preserves partial result", async () => {
  // #1656: the recommendation line and the withheld notice are the recorded
  // disposition's — a trace gap is a MATERIAL `mandatory_requirement_unresolved`
  // unknown, so the line names that clause and the native event is COMMENT.
  const traceDisposition = recordedDisposition({
    evidence: [dispositionEvidence("mandatory_requirement_unresolved", "deterministic", "material", "requirement-trace")],
  });
  const api = new MockPublishApi();
  await publishReview(publishInput({ requiredChecks: "incomplete", incompleteReason: "requirement_trace", finalDisposition: traceDisposition }), api, { diffText: "" });
  const body = api.sticky[0]!.body;
  assert.ok(body.includes("🟡 **Automated recommendation: INCOMPLETE — no blocking code defect proven; approval withheld (a mandatory requirement remains unresolved)**"));
  assert.ok(body.includes("**Requirement traceability gap**"));
  assert.ok(body.includes('"review_result":"partial"'));
  assert.ok(!body.includes("did not resolve every required check"));

  const native = new MockPublishApi();
  await publishReview(publishInput({
    mode: "review_verdict", allowApprove: true,
    requiredChecks: "incomplete", incompleteReason: "requirement_trace",
    finalDisposition: traceDisposition,
  }), native, { diffText: "" });
  // #1447: a trace gap is incomplete coverage, so the approve verdict
  // abstains as COMMENT rather than certifying trusted approval.
  assert.equal(native.submitted[0]!.event, "COMMENT");
  const nativeBody = native.submitted[0]!.body;
  assert.ok(nativeBody.includes("**Review incomplete**: a mandatory requirement remains unresolved No native approval is certified."));
  assert.ok(!nativeBody.includes("did not resolve every required check"));
});

test("#954: execution plus trace incompleteness gets combined prose", async () => {
  // #1656: the combined notice is the input's `both` reason; the recorded
  // disposition carries the execution gap as its first material clause.
  const bothDisposition = recordedDisposition({
    evidence: [dispositionEvidence("investigation_unavailable", "deterministic", "material", "required-checks")],
  });
  const api = new MockPublishApi();
  await publishReview(publishInput({ requiredChecks: "incomplete", incompleteReason: "both", finalDisposition: bothDisposition }), api, { diffText: "" });
  const body = api.sticky[0]!.body;
  assert.ok(body.includes("🟡 **Automated recommendation: INCOMPLETE — no blocking code defect proven; approval withheld (the investigation did not finish)**"));
  assert.ok(body.includes("**Partial coverage and requirement traceability gap**"));
  assert.ok(body.includes("required-check coverage is incomplete, and one or more in-scope requirements could not be verified"));

  const native = new MockPublishApi();
  await publishReview(publishInput({ mode: "review_verdict", allowApprove: true, requiredChecks: "incomplete", incompleteReason: "both", finalDisposition: bothDisposition }), native, { diffText: "" });
  assert.equal(native.submitted[0]!.event, "COMMENT");  // #1447: incomplete/unknown coverage withholds trusted approval
  assert.ok(native.submitted[0]!.body.includes("**Review incomplete**: the investigation did not finish No native approval is certified."));
});

test("#954: execution and legacy incomplete publish callers keep the generic coverage notice", async () => {
  // #1656: the execution gap is the material `investigation_unavailable`
  // clause; the generic notice is still the input's required-check reason.
  const executionDisposition = recordedDisposition({
    evidence: [dispositionEvidence("investigation_unavailable", "deterministic", "material", "required-checks")],
  });
  for (const overrides of [
    { requiredChecks: "incomplete", incompleteReason: "execution" },
    { requiredChecks: "incomplete" },
  ]) {
    const api = new MockPublishApi();
    await publishReview(publishInput({ ...overrides, finalDisposition: executionDisposition }), api, { diffText: "" });
    const body = api.sticky[0]!.body;
    assert.ok(body.includes("did not resolve every required check"));
    assert.ok(body.includes("🟡 **Automated recommendation: INCOMPLETE — no blocking code defect proven; approval withheld (the investigation did not finish)**"));
    assert.ok(!body.includes("Requirement traceability gap"));
  }
});

test("blocking strict review shows the blocker beside the verdict and an issues marker", async () => {
  const api = new MockPublishApi();
  await publishReview(publishInput({ verdict: "request_changes", findings: [finding("blocker")], finalDisposition: recordedDisposition({ verdict: "request_changes" }) }), api, { diffText: "" });
  const body = api.sticky[0]!.body;
  assert.ok(body.includes("⚠️ **Automated recommendation: REQUEST CHANGES** · 1 blocker"));
  assert.ok(body.includes("### Findings (1 blocker)"));
  assert.ok(body.includes('"review_result":"issues"'));
});

test("hostile findings cannot split the table or forge structure", async () => {
  const api = new MockPublishApi();
  const hostile = {
    severity: "minor", category: "bug", file: "a|b.ts", line: 3,
    message: "evil | row\n## Forged heading\n`code` <script> & <https://github.com/acme/lib/pull/8>",
  };
  await publishReview(publishInput({ findings: [hostile] }), api, { diffText: "" });
  const body = api.sticky[0]!.body;
  const tableRows = body.split("\n").filter((line) => line.startsWith("| Minor |"));
  assert.equal(tableRows.length, 1, "the hostile message stays one row");
  assert.ok(!body.split("\n").some((line) => line.startsWith("## Forged heading")), "no forged heading at line start");
  assert.ok(!body.includes("<script>"));
  assert.ok(body.includes("upstream acme/lib PR 8"), "upstream links are neutralized in the findings table");
  assert.ok(body.includes("| Minor | `a\\|b.ts:3` |"), "pipes in paths are escaped inside the location cell");
});

test("the findings table caps at 50 rows with a visible N-more line", async () => {
  const api = new MockPublishApi();
  const many = Array.from({ length: 55 }, (_, i) => finding("minor")).map((f, i) => ({ ...f, message: `m${i}` }));
  await publishReview(publishInput({ findings: many }), api, { diffText: "" });
  const body = api.sticky[0]!.body;
  assert.equal(body.split("\n").filter((line) => line.startsWith("| Minor |")).length, 50);
  assert.ok(body.includes("_…and 5 more finding(s) not listed._"));
});

test("#1161: review_verdict withholds an approval only by the scope policy or by incomplete coverage", async () => {
  // A same-repository PR with complete coverage publishes the verdict
  // natively — the deprecated allow-approve input no longer withholds it,
  // and a review that carries findings is not published as a clean
  // approval either way. #1656: the native event and the recommendation
  // line are the recorded disposition's.
  const api = new MockPublishApi();
  await publishReview(publishInput({ mode: "review_verdict", findings: [finding("minor")], finalDisposition: recordedDisposition() }), api, { diffText: "" });
  assert.equal(api.submitted[0]!.event, "APPROVE");
  assert.ok(api.submitted[0]!.body.includes("✅ **Automated recommendation: APPROVE**"));
  assert.ok(!api.submitted[0]!.body.includes("Approval withheld"));

  // A fork PR without approve-forks still withholds the approval: the
  // disposition is approval_withheld, so the native event is COMMENT and
  // the scope-policy notice says why. The recommendation is the advisory
  // APPROVE line — never a claim of a clean approval (#752).
  const fork = new MockPublishApi();
  await publishReview(publishInput({ mode: "review_verdict", isForkPr: true, findings: [finding("minor")], finalDisposition: recordedDisposition({ approvalScopeAllowed: false }) }), fork, { diffText: "" });
  assert.equal(fork.submitted[0]!.event, "COMMENT");
  assert.ok(fork.submitted[0]!.body.includes("Approval withheld by scope policy"));
  assert.ok(fork.submitted[0]!.body.includes("🟡 **Automated recommendation: APPROVE — advisory, no approval certified**"));

  // The same withheld approval on a clean review stays withheld by the
  // scope policy — the fork gate withholds regardless of the findings set.
  const cleanFork = new MockPublishApi();
  await publishReview(publishInput({ mode: "review_verdict", isForkPr: true, finalDisposition: recordedDisposition({ approvalScopeAllowed: false }) }), cleanFork, { diffText: "" });
  assert.equal(cleanFork.submitted[0]!.event, "COMMENT");
  assert.ok(cleanFork.submitted[0]!.body.includes("Approval withheld by scope policy"));
  assert.ok(cleanFork.submitted[0]!.body.includes("🟡 **Automated recommendation: APPROVE — advisory, no approval certified**"));
});

test("non-strict policies keep today's bodies and the binary clean/issues marker", async () => {
  const api = new MockPublishApi();
  await publishReview(publishInput({ verdictPolicy: "model", findings: [finding("minor")], finalDisposition: recordedDisposition() }), api, { diffText: "" });
  const body = api.sticky[0]!.body;
  assert.ok(!body.includes("### Findings"));
  assert.ok(!body.includes("· 1 minor"));
  assert.ok(body.includes('"review_result":"clean"'));
  assert.ok(!body.includes("Partial coverage"));

  const gated = new MockPublishApi();
  await publishReview(publishInput({ verdictPolicy: "findings_severity_gated", findings: [finding("minor")], finalDisposition: recordedDisposition() }), gated, { diffText: "" });
  assert.ok(gated.sticky[0]!.body.includes('"review_result":"clean"'));
  assert.ok(!gated.sticky[0]!.body.includes("### Findings"));

  // #874 fail closed across policies: an incomplete required-check state
  // (which includes a known-`unmet` requirement trace) never reads as a
  // clean result, even under the binary clean/issues non-strict markers.
  // #1656: the marker projects the recorded disposition, so the incomplete
  // run carries the material-unknown disposition under every policy.
  for (const policy of ["model", "findings_severity_gated"]) {
    const partial = new MockPublishApi();
    await publishReview(publishInput({
      verdictPolicy: policy, requiredChecks: "incomplete",
      finalDisposition: recordedDisposition({ evidence: [dispositionEvidence("investigation_unavailable", "deterministic", "material", "required-checks")] }),
    }), partial, { diffText: "" });
    assert.ok(partial.sticky[0]!.body.includes('"review_result":"partial"'), policy);
    assert.ok(!partial.sticky[0]!.body.includes('"review_result":"clean"'), policy);
  }
});
