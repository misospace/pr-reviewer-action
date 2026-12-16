import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { publishReview, renderReviewTriageBlock, buildPublishedBody } from "../src/publish/publish.js";
import { renderStepSummary } from "../src/publish/outputs.js";
import type { StepSummaryTelemetry } from "../src/publish/outputs.js";
import type { PublishCommentRef, NativeReviewRequest, NativeReviewSurface, PublishPlatformApi, PublishReviewRef } from "../src/platform/publish-api.js";
import { resolveReviewTriageDecision } from "../src/model/triage.js";

/**
 * #1003 human-review triage: the opt-in, review-only, fail-closed
 * "does this need a specialized human review?" answer. The review-engine
 * path that appended the triage question and wrote the triage run outputs
 * is retired with the v4 cutover; what stays live is the tri-state answer
 * contract on its publish surfaces:
 *
 *  (a) the fail-closed resolver — `not_required` needs a visible supporting
 *      reason, and anything unvalidated reads as `unknown`;
 *  (b) the published body gains the triage section only when triage ran,
 *      carrying the advisory-only note on every decision/reason path;
 *  (c) the step summary row renders only when supplied and fails closed on
 *      unvalidated decisions and unsubstantiated negatives;
 *  (d) the action surface never grants fork access for triage.
 */

// #1003 fail-closed, syntactic plausibility: a `not_required` reason must
// carry at least one visible letter or number. Whitespace, ASCII controls,
// Unicode formatting characters (zero-width spaces/joiners, bidi controls,
// BOM) and punctuation-only strings are not usable evidence and fail closed.
// This pins the resolver directly, feeding each hostile value itself (#252).
test("#1003: the resolver requires a visible letter or number to keep not_required", () => {
  for (const reason of [
    "", "   ", "\n\t ", "\u200B", "\u200B\u200B", " \u200B ", "\u200D",
    "\u202E\u202C", "\u2066\u2069", "\uFEFF",
    "...", "_", "---", "…", "?!", ".", "()",
  ]) {
    assert.equal(resolveReviewTriageDecision("not_required", reason), "unknown", JSON.stringify(reason));
  }
  for (const reason of ["policy evidence", "N/A", "123", "café", "检查", "n/a (no owning team)"]) {
    assert.equal(resolveReviewTriageDecision("not_required", reason), "not_required", JSON.stringify(reason));
  }
  // `required` and `unknown` are not positive claims: no reason needed. Any
  // non-literal decision still fails closed regardless of the reason.
  assert.equal(resolveReviewTriageDecision("required", ""), "required");
  assert.equal(resolveReviewTriageDecision("unknown", ""), "unknown");
  assert.equal(resolveReviewTriageDecision("maybe", "policy evidence"), "unknown");
  assert.equal(resolveReviewTriageDecision(null, "policy evidence"), "unknown");
});

// ── (c) published body ────────────────────────────────────────────────────

const MARKER = "<!-- ai-pr-review -->";

class CapturingPublishApi implements PublishPlatformApi {
  readonly platform = "github" as const;
  readonly nativeReviewSurface: NativeReviewSurface = { supported: true };
  readonly commitBindingSupported = true;
  sticky: { marker: string; body: string }[] = [];
  submitted: NativeReviewRequest[] = [];
  async getHeadSha(): Promise<string | null> { return "a".repeat(40); }
  async listIssueComments(): Promise<PublishCommentRef[]> { return []; }
  async upsertStickyComment(marker: string, body: string) { this.sticky.push({ marker, body }); return { ok: true, created: true }; }
  async listReviews(): Promise<PublishReviewRef[]> { return []; }
  async createReview(request: NativeReviewRequest) { this.submitted.push(request); return { ok: true }; }
  async dismissReview(): Promise<boolean> { return true; }
  async minimizeReview(): Promise<boolean> { return true; }
  async minimizedReviewIds(): Promise<string[]> { return []; }
  async unresolvedSupersededThreads() { return { ok: true, threads: [], hasNextPage: false }; }
  async listManagedInlineComments(_ids: readonly string[]): ReturnType<PublishPlatformApi["listManagedInlineComments"]> { return { supported: true, complete: true, comments: [] }; }
  async retireInlineComment(_review: string, _comment: string) { return true; }
  async resolveThread(): Promise<boolean> { return true; }
  async removeLabel(): Promise<boolean> { return true; }
  async requestReviewers(): ReturnType<PublishPlatformApi["requestReviewers"]> {
    return { ok: true, supported: true, requestedUsers: [], requestedTeams: [], alreadyRequestedUsers: [], alreadyRequestedTeams: [] };
  }
}

function publishInput(overrides: Partial<Parameters<typeof publishReview>[0]> = {}): Parameters<typeof publishReview>[0] {
  return {
    mode: "comment", reviewMarkdown: "Looks fine.\n", verdict: "approve", analysisEngine: "m",
    baseSha: "base-1", headSha: "a".repeat(40), prNumber: "7", commentMarker: MARKER,
    requiredChecks: "complete", reviewRoute: "primary", escalationReason: "", cacheHitRatio: "-",
    inlineFindings: false, inlineFindingsMax: 10, findings: [], cleanupPreviousNativeReviews: "false",
    allowApprove: false, approveForks: false, isForkPr: false, upstreamLinkMode: "inert",
    conditionalPresence: {
      linkedIssue: false, evidenceProvider: false, standards: false,
      toolHarnessFindings: false, toolHarnessResults: false,
    },
    forgejoPositions: false,
    ...overrides,
  };
}

test("#1003: the published body gains the triage section only when triage ran", async () => {
  const withoutTriage = new CapturingPublishApi();
  await publishReview(publishInput(), withoutTriage, { diffText: "" });
  const withTriage = new CapturingPublishApi();
  await publishReview(
    publishInput({ reviewTriage: { decision: "required", reason: "changes the payments gateway contract" } }),
    withTriage,
    { diffText: "" },
  );
  const off = withoutTriage.sticky[0]!.body;
  const on = withTriage.sticky[0]!.body;
  assert.equal(off.includes("## Human Review Triage"), false);
  assert.equal(on.includes("## Human Review Triage"), true);
  assert.match(on, /> \*\*Human review triage: specialized human review required\*\* — changes the payments gateway contract/);
  // The rest of the body is unchanged: the section is inserted, not a rewrite.
  assert.equal(on.replace(`## Human Review Triage\n\n> **Human review triage: specialized human review required** — changes the payments gateway contract\n>\n_Advisory only: this triage answer does not change the review's verdict or findings, and it requests no reviewer._\n\n`, ""), off);
});

test("#1003: the triage section shows the reason for every decision, unknown included", () => {
  for (const [decision, label] of [
    ["not_required", "no specialized human review required"],
    ["required", "specialized human review required"],
    ["unknown", "unknown — the reviewer could not determine this"],
  ] as const) {
    const block = renderReviewTriageBlock({ decision, reason: "policy evidence" }, "inert");
    assert.match(block, new RegExp(`> \\*\\*Human review triage: ${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\*\\* — policy evidence`));
  }
  // No reason: the block still states the decision, with no dangling dash
  // AND still carries the advisory-only note — the note documents the
  // section's non-binding nature, not the reason; an empty reason never
  // hides it.
  assert.equal(
    renderReviewTriageBlock({ decision: "unknown", reason: "" }, "inert"),
    "## Human Review Triage\n\n> **Human review triage: unknown — the reviewer could not determine this**\n>\n_Advisory only: this triage answer does not change the review's verdict or findings, and it requests no reviewer._",
  );
  // Fail closed at this boundary too: a value that is not one of the three
  // literals renders as unknown.
  assert.match(renderReviewTriageBlock({ decision: "REQUESTED", reason: "" }, "inert"), /Human review triage: unknown/);
});

test("#1003: the published triage section always carries the advisory-only note, including on the empty-reason path", () => {
  // The advisory-only message is a property of the section, not of the
  // reason; it must render for every decision/reason combination, including
  // the case where the model gave no reason at all.
  for (const decision of ["not_required", "required", "unknown"] as const) {
    for (const reason of ["", "evidence here"]) {
      const block = renderReviewTriageBlock({ decision, reason }, "inert");
      assert.match(
        block,
        /_Advisory only: this triage answer does not change the review's verdict or findings, and it requests no reviewer\._/,
        `advisory-only note missing for decision=${JSON.stringify(decision)} reason=${JSON.stringify(reason)}`,
      );
    }
  }
});

test("#1003: a hostile triage reason cannot break out of the triage block", () => {
  const block = renderReviewTriageBlock(
    { decision: "required", reason: "|\n## Injected heading\n- [click](https://evil.example)" },
    "inert",
  );
  // Whitespace is flattened after sanitization, so the reason can never open
  // a line and forge a heading, and every pipe is table-escaped so it cannot
  // start a row. (Links are left exactly as the review body itself leaves
  // them — same sanitization pass, same link mode.)
  assert.equal(block.includes("\n## Injected heading"), false);
  assert.equal(block.split("\n").some((line) => line.startsWith("|")), false);
  assert.match(block, /\| ## Injected heading/);
  assert.match(block, /Human review triage: specialized human review required/);
  // A hostile reason must not be able to close the blockquote and put prose
  // outside it either.
  assert.equal(block.split("\n").filter((line) => line === ">").length, 1);
});

// #1269: the section's 300-char cut of the model-authored reason can reveal a
// cap-note look-alike at the trailing edge (complete, or truncated into an
// unterminated fragment). The triage reason NEVER carries an action-owned
// note, so the confidence module's reveal strip runs UNCONDITIONALLY here —
// unlike `publishedConfidenceReason`, there is no fitted-reason exemption.
test("#1269: the published triage reason never ends in a model-authored cap-note look-alike", () => {
  // The REAL note template and a REAL cap token — the adversarial payload is
  // the vocabulary itself, not a paraphrase of it.
  const token = "blocker_cap_2";
  const lookalike = ` [deterministic cap: ${token}]`;
  const cap = 300;

  // (a) trailing look-alike on a SHORT (uncut) reason: stripped anyway.
  let block = renderReviewTriageBlock({ decision: "required", reason: `the gateway contract changed${lookalike}` }, "inert");
  assert.ok(!block.includes("[deterministic cap:"), block);
  assert.ok(!block.includes(token), block);
  assert.match(block, /> \*\*Human review triage: specialized human review required\*\* — the gateway contract changed$/m);

  // (b) the cut lands exactly on the look-alike's closing "]": the whole
  // look-alike is revealed COMPLETE at the trailing edge.
  const completeHead = "x".repeat(cap - lookalike.length);
  assert.equal(`${completeHead}${lookalike}tail`.slice(0, cap), `${completeHead}${lookalike}`);
  block = renderReviewTriageBlock({ decision: "required", reason: `${completeHead}${lookalike} and the model kept talking after it` }, "inert");
  assert.ok(!block.includes("[deterministic cap:"), block);
  assert.ok(!block.includes(token), block);
  assert.ok(block.includes(`— ${completeHead}`), block);

  // (c) the look-alike STRADDLES the cut: the cut leaves an unterminated
  // fragment at the trailing edge.
  const fragment = " [deterministic cap: yyy";
  const straddleHead = "x".repeat(cap - fragment.length);
  assert.equal(`${straddleHead}${fragment}acker_cap_2] tail`.slice(0, cap), `${straddleHead}${fragment}`);
  block = renderReviewTriageBlock({ decision: "required", reason: `${straddleHead}${fragment}acker_cap_2] and the model kept talking after it` }, "inert");
  assert.ok(!block.includes("[deterministic cap:"), block);
  assert.ok(block.includes(`— ${straddleHead}`), block);

  // (d) a CASING variant is stripped too: the vocabulary is matched
  // case-insensitively.
  const upperFragment = " [DETERMINISTIC CAP: yyy";
  const upperHead = "x".repeat(cap - upperFragment.length);
  block = renderReviewTriageBlock({ decision: "required", reason: `${upperHead}${upperFragment}acker_cap_2] tail` }, "inert");
  assert.ok(!block.includes("DETERMINISTIC CAP"), block);
  assert.ok(!block.includes("[deterministic cap:"), block);

  // (e) a benign reason renders byte-identical to the pre-fix section.
  assert.equal(
    renderReviewTriageBlock({ decision: "required", reason: "changes the payments gateway contract" }, "inert"),
    "## Human Review Triage\n\n> **Human review triage: specialized human review required** — changes the payments gateway contract\n>\n_Advisory only: this triage answer does not change the review's verdict or findings, and it requests no reviewer._",
  );

  // (f) the strip feeds this surface's decision re-resolution: a
  // `not_required` whose only substantiation was a look-alike renders as
  // `unknown` with no reason, never as an unsubstantiated pass.
  block = renderReviewTriageBlock({ decision: "not_required", reason: `[deterministic cap: ${token}]` }, "inert");
  assert.match(block, /Human review triage: unknown — the reviewer could not determine this\*\*$/m);
  assert.ok(!block.includes(token), block);
});

// Adversarial boundary (#252): the published body is a public surface, so an
// unvalidated decision must fail closed there exactly as it does in the step
// summary — never render a fourth decision nobody validated.
test("#1003: the published triage section fails closed on an unvalidated decision", () => {
  for (const decision of ["not_required ", "Required", "MAYBE", "no_review_needed"]) {
    const block = renderReviewTriageBlock({ decision, reason: "x" }, "inert");
    assert.match(block, /Human review triage: unknown — the reviewer could not determine this/);
    assert.equal(block.includes(decision), false, `decision ${JSON.stringify(decision)} must not render verbatim`);
  }
});

// #1003 fail-closed: the same evidence rule at the published body — an
// unsubstantiated `not_required` renders as `unknown`, never as "no
// specialized human review required" without a supporting statement.
test("#1003: the published triage section fails closed on an unsubstantiated not_required", () => {
  for (const reason of ["", "   ", "\n\t"]) {
    const block = renderReviewTriageBlock({ decision: "not_required", reason }, "inert");
    assert.match(block, /Human review triage: unknown — the reviewer could not determine this/, JSON.stringify(reason));
    assert.equal(block.includes("no specialized human review required"), false, JSON.stringify(reason));
  }
  const kept = renderReviewTriageBlock({ decision: "not_required", reason: "no owning team in the escalation policy" }, "inert");
  assert.match(kept, /Human review triage: no specialized human review required\*\* — no owning team in the escalation policy/);
});

test("#1003: buildPublishedBody is byte-identical when no triage block is supplied", () => {
  const options = { markers: MARKER, analysisEngine: "m (openai)", sanitizedMarkdown: "REVIEW", actionVersion: "" };
  assert.equal(buildPublishedBody(options), `${MARKER}\n_Analysis engine: m (openai)_\n\nREVIEW\n`);
  assert.notEqual(buildPublishedBody({ ...options, triageBlock: "T" }), buildPublishedBody(options));
});

// ── step summary row ──────────────────────────────────────────────────────

function telemetry(overrides: Partial<StepSummaryTelemetry> = {}): StepSummaryTelemetry {
  return {
    analysisEngine: "engine", verdict: "approve", verdictSource: "model", findingsCount: 0, blockersCount: 0,
    requiredChecksStatus: "complete", primaryTools: { stopReason: "disabled" }, route: "legacy",
    budget: "-", finalContext: "-", diffBytes: { actual: "1", truncated: "0" },
    corpusBytes: { actual: "1", truncated: "0" }, promptTokens: "0", completionTokens: "0", cacheHitRatio: "-",
    ...overrides,
  };
}

test("#1003: the step summary triage row renders only when supplied and escapes the reason", () => {
  assert.equal(renderStepSummary(telemetry()).includes("Review triage"), false);
  const row = renderStepSummary(telemetry({ reviewTriage: { decision: "required", reason: "policy | evidence" } }));
  assert.match(row, /\| Review triage \| required: policy \\\| evidence \(advisory only\) \|/);
  const unknown = renderStepSummary(telemetry({ reviewTriage: { decision: "unknown", reason: "" } }));
  assert.match(unknown, /\| Review triage \| unknown \(advisory only\) \|/);
});

// Adversarial boundary (#252): feed the fence the hostile value itself, not
// just benign input. A decision that is neither empty nor one of the three
// literals must fail closed to `unknown` at this public surface — the summary
// must never render a fourth decision a downstream gate could act on.
test("#1003: the step summary triage row fails closed on an unvalidated decision", () => {
  for (const decision of ["not_required ", "Required", "MAYBE", "no_review_needed", ""]) {
    const row = renderStepSummary(telemetry({ reviewTriage: { decision, reason: "x" } }));
    assert.match(row, /\| Review triage \| unknown: x \(advisory only\) \|/, `decision ${JSON.stringify(decision)} must fail closed`);
    // The unvalidated value must not reach the triage row in any form (the
    // check is scoped to that row — elsewhere in the summary "Required" is
    // legitimate text, e.g. the required-checks row).
    if (decision.trim() !== "") {
      const triageRow = row.split("\n").find((line) => line.startsWith("| Review triage |")) ?? "";
      assert.equal(triageRow.includes(decision.trim()), false, `decision ${JSON.stringify(decision)} must not render verbatim`);
    }
  }
});

// #1003 fail-closed: the summary applies the same evidence rule, so an
// unsubstantiated `not_required` shows `unknown` here too.
test("#1003: the step summary triage row fails closed on an unsubstantiated not_required", () => {
  for (const reason of ["", "   ", "\n\t"]) {
    const row = renderStepSummary(telemetry({ reviewTriage: { decision: "not_required", reason } }));
    assert.match(row, /\| Review triage \| unknown \(advisory only\) \|/, JSON.stringify(reason));
    const triageRow = row.split("\n").find((line) => line.startsWith("| Review triage |")) ?? "";
    assert.equal(triageRow.includes("not_required"), false, JSON.stringify(reason));
  }
  const kept = renderStepSummary(telemetry({ reviewTriage: { decision: "not_required", reason: "policy evidence" } }));
  assert.match(kept, /\| Review triage \| not_required: policy evidence \(advisory only\) \|/);
});

// ── no capability grant ─────────────────────────────────────────────────

test("#1003: there is no fork-grant input for triage", async () => {
  const contract = readFileSync("contracts/action-v3.yml", "utf8");
  assert.equal(/id: review-triage-enable-for-forks/.test(contract), false);
  // Operator-only: repository config must never be able to switch triage on.
  const entry = /- id: review-triage\n(?:\s+[a-z-]+: [^\n]*\n)*/.exec(contract)![0];
  assert.equal(entry.includes("repo-configurable"), false);
  assert.equal(entry.includes("v2_id"), false);
});