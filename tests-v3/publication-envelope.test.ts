/** #1926: the durable verdict-publication envelope — composition from the
 * worker run directory (through the Action's OWN `runDirPublicationFields`
 * derivation), strict replay parsing, the containment-proving reader, the
 * ambiguous-write probe, and the shared-publisher input mapping. */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildVerdictPublishInput,
  classifyPublicationPayload,
  composePublicationEnvelope,
  createContainedRunDirReader,
  envelopeAnchorPositions,
  newPublicationReviewId,
  parsePublicationEnvelope,
  serializePublicationEnvelope,
  PUBLICATION_ENVELOPE_SCHEMA,
} from "../src/controller/publication-envelope.js";
import { findPublishedNativeReview, probePublishedNativeReview } from "../src/publish/native-write-probe.js";
import { REVIEW_HANDOFF_ANCHOR } from "../src/metadata/markers.js";
import { renderReviewHandoffBlock, REVIEW_HANDOFF_SCHEMA } from "../src/publish/handoff.js";
import { PUBLICATION_ENVELOPE_MAX_CHARS } from "../src/state/index.js";
import type { PublishPlatformApi, PublishReviewRef } from "../src/platform/publish-api.js";

const APPROVE_DISPOSITION = {
  kind: "approve",
  reason: "approval_certified",
  nativeEvent: "APPROVE",
  blockerProven: false,
  approvalCertified: true,
  materialUnknowns: [],
  advisoryDiagnostics: [],
  recommendation: "rec",
  statement: "stmt",
};

const REVIEW = {
  verdict: "approve",
  review_markdown: "All good.\n",
  findings: [],
};

function makeRunDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "publication-envelope-"));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

test("#1926: compose carries the disposition and round-trips canonically", async () => {
  const runDir = makeRunDir({
    "analysis_engine.txt": "test-model\n",
    "final-disposition.json": JSON.stringify(APPROVE_DISPOSITION),
  });
  try {
    const composed = await composePublicationEnvelope({
      runDir,
      review: REVIEW,
      reviewId: "abcd1234",
    });
    assert.equal(composed.kind, "ok");
    if (composed.kind !== "ok") return;
    assert.equal(composed.payload, JSON.stringify(JSON.parse(composed.payload)));
    assert.ok(composed.payload.startsWith(`{"schema":"${PUBLICATION_ENVELOPE_SCHEMA}"`));
    assert.equal(composed.envelope.finalDisposition?.kind, "approve");
    assert.equal(composed.envelope.analysisEngine, "test-model");
    assert.equal(composed.envelope.reviewId, "abcd1234");
    const classified = classifyPublicationPayload(composed.payload);
    assert.equal(classified.kind, "envelope");
    if (classified.kind !== "envelope") return;
    assert.deepEqual(classified.envelope, composed.envelope);
    assert.equal(serializePublicationEnvelope(composed.envelope), composed.payload);
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

test("#1926: an unreadable disposition artifact composes as a refusal, not a guess", async () => {
  const runDir = makeRunDir({
    "analysis_engine.txt": "test-model\n",
    "final-disposition.json": "{ not json",
  });
  try {
    const composed = await composePublicationEnvelope({
      runDir,
      review: REVIEW,
      reviewId: "abcd1234",
    });
    assert.equal(composed.kind, "ok");
    if (composed.kind !== "ok") return;
    assert.equal(composed.envelope.finalDisposition, null);
    const input = buildVerdictPublishInput(composed.envelope, target());
    assert.equal(input.finalDisposition, undefined);
    // The refusal signal is the ABSENT disposition itself: the publisher's
    // single unreadable-record path (`unreadableFinalDisposition`) covers
    // missing AND unreadable — no separate refusal member rides the input.
    assert.ok(!("finalDispositionRefused" in input));
    // The publisher's refusal path is what consumes this; the legacy scalar
    // derivation must stay unreachable from a REFUSED envelope.
    assert.equal(input.mode, "review_verdict");
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

test("#1926: a notice run carries NEITHER disposition member (Action parity)", async () => {
  // The Action's merge-gating read skips the disposition entirely for a
  // model-unavailable notice run — even when a disposition artifact sits in
  // the directory — and the envelope must carry that same reading.
  const runDir = makeRunDir({
    "analysis_engine.txt": "(model unavailable)\n",
    "final-disposition.json": JSON.stringify(APPROVE_DISPOSITION),
  });
  try {
    const composed = await composePublicationEnvelope({
      runDir,
      review: { verdict: "", review_markdown: "notice", findings: [] },
      reviewId: "abcd1234",
    });
    assert.equal(composed.kind, "ok");
    if (composed.kind !== "ok") return;
    assert.equal(composed.envelope.finalDisposition, null);
    const wire = JSON.parse(composed.payload) as Record<string, unknown>;
    assert.ok(!("final_disposition" in wire));
    assert.ok(!("final_disposition_refused" in wire));
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

test("#1926: the reader refuses symlinked run-dir artifacts (no-follow)", async () => {
  const runDir = makeRunDir({ "analysis_engine.txt": "test-model\n" });
  const outside = makeRunDir({});
  try {
    const secret = join(outside, "real-disposition.json");
    writeFileSync(secret, JSON.stringify(APPROVE_DISPOSITION));
    symlinkSync(secret, join(runDir, "final-disposition.json"));
    const composed = await composePublicationEnvelope({
      runDir,
      review: REVIEW,
      reviewId: "abcd1234",
    });
    assert.equal(composed.kind, "ok");
    if (composed.kind !== "ok") return;
    assert.equal(
      composed.envelope.finalDisposition,
      null,
      "a symlinked disposition is REFUSED (read absent), never followed out of the run dir",
    );
    // Direct reader probe: paths outside the run dir are refused sight unseen.
    const reader = createContainedRunDirReader(runDir);
    assert.equal(reader.readJson(join(outside, "elsewhere.json")), null);
  } finally {
    rmSync(runDir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("#1926: composition refuses a payload above the envelope ceiling (terminal)", async () => {
  const runDir = makeRunDir({
    "analysis_engine.txt": "test-model\n",
    "final-disposition.json": JSON.stringify(APPROVE_DISPOSITION),
  });
  try {
    const composed = await composePublicationEnvelope({
      runDir,
      review: { ...REVIEW, review_markdown: "m".repeat(PUBLICATION_ENVELOPE_MAX_CHARS) },
      reviewId: "abcd1234",
    });
    assert.equal(composed.kind, "too-large");
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

test("#1926: classification — legacy, tagged-invalid, envelope", () => {
  assert.equal(classifyPublicationPayload(JSON.stringify({ verdict: "approve" })).kind, "legacy");
  assert.equal(classifyPublicationPayload("not json").kind, "legacy");
  const mentioned = JSON.stringify({
    note: { schema: PUBLICATION_ENVELOPE_SCHEMA },
    top: "value",
  });
  assert.equal(
    classifyPublicationPayload(mentioned).kind,
    "legacy",
    "the tag must be at the TOP-LEVEL schema position",
  );
  assert.equal(
    classifyPublicationPayload(`{"schema":"${PUBLICATION_ENVELOPE_SCHEMA}"`).kind,
    "invalid",
    "tagged but unparseable is terminal, never sticky",
  );
  assert.equal(
    classifyPublicationPayload(`{"schema":"${PUBLICATION_ENVELOPE_SCHEMA}","junk":1}`).kind,
    "invalid",
    "tagged but contract-invalid is terminal, never reinterpreted",
  );
});

test("#1926: parsePublicationEnvelope rejects incoherent envelopes", () => {
  const base = {
    schema: PUBLICATION_ENVELOPE_SCHEMA,
    review_id: "abcd1234",
    review: REVIEW,
    analysis_engine: "",
    fields: { required_checks: "none", incomplete_reason: "none" },
  };
  assert.ok(parsePublicationEnvelope({ ...base }) !== null);
  assert.equal(parsePublicationEnvelope({ ...base, extra: 1 }), null);
  assert.equal(parsePublicationEnvelope({ ...base, review_id: "ZZZ!" }), null);
  assert.equal(
    parsePublicationEnvelope({
      ...base,
      final_disposition: APPROVE_DISPOSITION,
      final_disposition_refused: true,
    }),
    null,
    "carried and refused are mutually exclusive",
  );
  assert.equal(
    parsePublicationEnvelope({
      ...base,
      final_disposition: { ...APPROVE_DISPOSITION, approvalCertified: false },
    }),
    null,
    "the disposition keeps its own strict coherence rules",
  );
});

/** A real published handoff container: the anchor, the fence, and the
 * single-line `review-handoff/v1` document the publisher renders. */
function handoffBody(reviewId: string, headSha: string): string {
  return renderReviewHandoffBlock(JSON.stringify({
    schema: REVIEW_HANDOFF_SCHEMA,
    review_id: reviewId,
    head_sha: headSha,
    verdict: "approve",
    review_result: "clean",
    required_checks: "none",
    items: [],
    items_total: 0,
    items_truncated: false,
    unresolved_requirement_ids: [],
    unresolved_required_checks: [],
  }));
}

const PUBLISHER = { kind: "login", login: "acme-reviewer[bot]" } as const;

test("#1941: an off-vocabulary verdict_policy is a corrupt envelope, refused", () => {
  const base = {
    schema: PUBLICATION_ENVELOPE_SCHEMA,
    review_id: "abcd1234",
    review: REVIEW,
    analysis_engine: "",
    fields: { required_checks: "none", incomplete_reason: "none", verdict_policy: "strict" },
  };
  assert.ok(parsePublicationEnvelope(base) !== null);
  assert.equal(
    parsePublicationEnvelope({ ...base, fields: { ...base.fields, verdict_policy: "model" } })?.fields.verdictPolicy,
    "model",
    "the contract's other vocabularies are legal members",
  );
  assert.equal(
    parsePublicationEnvelope({ ...base, fields: { ...base.fields, verdict_policy: "strict-ish" } }),
    null,
  );
  assert.equal(
    parsePublicationEnvelope({ ...base, fields: { ...base.fields, verdict_policy: 1 } }),
    null,
  );
});

test("#1941: compose carries the engine's verdict policy from its provenance artifact", async () => {
  const runDir = makeRunDir({
    "analysis_engine.txt": "test-model\n",
    "final-disposition.json": JSON.stringify(APPROVE_DISPOSITION),
    "review-request.json": JSON.stringify({
      schema_version: "1",
      repository: "acme/widgets",
      verdict_policy: "findings_severity_gated",
    }),
  });
  try {
    const composed = await composePublicationEnvelope({ runDir, review: REVIEW, reviewId: "abcd1234" });
    if (composed.kind !== "ok") assert.fail("expected ok");
    assert.equal(composed.envelope.fields.verdictPolicy, "findings_severity_gated");
    const wire = JSON.parse(composed.payload) as { fields: Record<string, unknown> };
    assert.equal(wire.fields.verdict_policy, "findings_severity_gated");
    const replay = classifyPublicationPayload(composed.payload);
    if (replay.kind !== "envelope") assert.fail("expected envelope");
    assert.equal(
      buildVerdictPublishInput(replay.envelope, target()).verdictPolicy,
      "findings_severity_gated",
      "the replay renders under the policy the run resolved",
    );
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

test("#1941: an undisclosed policy composes empty and publishes at the contract default", async () => {
  const runDir = makeRunDir({
    "analysis_engine.txt": "test-model\n",
    "final-disposition.json": JSON.stringify(APPROVE_DISPOSITION),
    // No review-request.json at all — the provenance read reports ABSENT.
  });
  try {
    const composed = await composePublicationEnvelope({ runDir, review: REVIEW, reviewId: "abcd1234" });
    if (composed.kind !== "ok") assert.fail("expected ok");
    assert.equal(composed.envelope.fields.verdictPolicy, undefined);
    const wire = JSON.parse(composed.payload) as { fields: Record<string, unknown> };
    assert.ok(!("verdict_policy" in wire.fields));
    // The default is the shipped v3 contract default, never the legacy
    // opt-out that would drop the body's findings table.
    assert.equal(buildVerdictPublishInput(composed.envelope, target()).verdictPolicy, "strict");
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

test("#1941: a model-authored verdict_policy in the review artifact never reaches the input", async () => {
  const runDir = makeRunDir({
    "analysis_engine.txt": "test-model\n",
    "final-disposition.json": JSON.stringify(APPROVE_DISPOSITION),
    "review-request.json": JSON.stringify({ schema_version: "1", verdict_policy: "model" }),
  });
  try {
    // The artifact's extras are model-controlled passthrough: the policy is
    // read from the ENGINE's provenance artifact only.
    const composed = await composePublicationEnvelope({
      runDir,
      review: { ...REVIEW, verdict_policy: "strict" },
      reviewId: "abcd1234",
    });
    if (composed.kind !== "ok") assert.fail("expected ok");
    assert.equal(
      buildVerdictPublishInput(composed.envelope, target()).verdictPolicy,
      "model",
      "the run's own provenance wins over anything the artifact carries",
    );
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

test("#1941: the duplicate-write probe matches only its own owned handoff at its own head", () => {
  const hit: PublishReviewRef = {
    id: 77,
    body: handoffBody("abcd1234", "aaaa1111"),
    user: { login: "acme-reviewer[bot]" },
  };
  assert.equal(findPublishedNativeReview([hit], "abcd1234", "aaaa1111", PUBLISHER)?.id, 77);
  assert.equal(
    findPublishedNativeReview([{ ...hit, user: { login: "ACME-Reviewer[bot]" } }], "abcd1234", "aaaa1111", PUBLISHER)?.id,
    77,
    "the login comparison is the owner-match's own (case-insensitive)",
  );
  const miss: readonly PublishReviewRef[] = [
    { id: 1, body: "unrelated review", user: { login: "acme-reviewer[bot]" } },
    { id: 2, body: handoffBody("abcd1234", "bbbb2222"), user: { login: "acme-reviewer[bot]" } },
    { id: 3, body: handoffBody("ffff9999", "aaaa1111"), user: { login: "acme-reviewer[bot]" } },
    { id: 4, body: handoffBody("abcd1234", "aaaa1111"), user: { login: "squatter" } },
    { id: 5, body: handoffBody("abcd1234", "aaaa1111"), user: null },
    { id: 6, body: handoffBody("abcd1234", "aaaa1111") },
    {
      id: 7,
      body: [REVIEW_HANDOFF_ANCHOR, JSON.stringify({ review_id: "abcd1234", head_sha: "aaaa1111" })].join("\n"),
      user: { login: "acme-reviewer[bot]" },
    },
  ];
  assert.equal(findPublishedNativeReview(miss, "abcd1234", "aaaa1111", PUBLISHER), null);
  // A wrong-OWNER look-alike is not adopted, and neither is a body that only
  // carries the handoff tokens WITHOUT the fenced container (a loose
  // substring is not this publication); an unattributable root is not ours.
});

test("#1941: the probe reads are fail-closed — unknown is neither landed nor absent", async () => {
  const landed = {
    id: 88,
    body: handoffBody("abcd1234", "aaaa1111"),
    user: { login: "acme-reviewer[bot]" },
  };
  const api = (overrides: Partial<PublishPlatformApi>): PublishPlatformApi =>
    ({
      // #1941: the fake models a body-projecting seam by default; the
      // body-projection gate case below overrides it to false.
      reviewListingProjectsBodies: true,
      listReviews: async () => [landed],
      authenticatedIdentity: async () => "acme-reviewer[bot]",
      ...overrides,
    }) as unknown as PublishPlatformApi;

  assert.equal((await probePublishedNativeReview(api({}), "abcd1234", "aaaa1111")).kind, "landed");
  assert.equal((await probePublishedNativeReview(api({
    listReviews: async () => { throw new Error("Incomplete review listing"); },
  }), "abcd1234", "aaaa1111")).kind, "unknown");
  assert.equal((await probePublishedNativeReview(api({
    authenticatedIdentity: async () => { throw new Error("identity read failed"); },
  }), "abcd1234", "aaaa1111")).kind, "unknown");
  assert.equal((await probePublishedNativeReview(api({
    authenticatedIdentity: async () => null,
  }), "abcd1234", "aaaa1111")).kind, "unknown");
  const absent = await probePublishedNativeReview(api({
    listReviews: async () => [
      { id: 5, body: "someone else's review", user: { login: "human" } },
    ],
  }), "abcd1234", "aaaa1111");
  assert.equal(absent.kind, "absent", "a complete listing under a proven identity proves absence");
  // #1941 review: a seam that does NOT project review bodies can never prove
  // absence — an empty match is UNKNOWN, never a proven non-write.
  const noProjection = await probePublishedNativeReview(api({
    reviewListingProjectsBodies: false,
  }), "abcd1234", "aaaa1111");
  assert.equal(noProjection.kind, "unknown", "a body-less listing proves neither landed nor absent");
  assert.match(noProjection.kind === "unknown" ? noProjection.reason : "", /does not project review bodies/);
});

test("#1941 review: the probe resolves its identity through the seam, not a login-only guess", async () => {
  // The Forgejo Authorized Integration case (#1093): the account may be
  // provable ONLY as a user id, with no login to resolve. A hand-built
  // login identity would never adopt the owned review, turning a landed
  // write into a permanent defer.
  const landed = { id: 90, body: handoffBody("abcd1234", "aaaa1111"), user: { id: 7 } };
  const probe = await probePublishedNativeReview({
    reviewListingProjectsBodies: true,
    listReviews: async () => [landed],
    authenticatedIdentity: async () => null,
    resolveTrustedOwner: async () => ({ identity: { kind: "userId", userId: "7" }, reason: "authorized-integration" }),
  } as unknown as PublishPlatformApi, "abcd1234", "aaaa1111");
  assert.equal(probe.kind, "landed", "the user-id proof adopts the review it owns");
  // When the seam's own resolution proves nothing, no login fallback is
  // re-invented behind it: unproven identity stays UNKNOWN, never absent.
  const unknown = await probePublishedNativeReview({
    reviewListingProjectsBodies: true,
    listReviews: async () => [landed],
    authenticatedIdentity: async () => "acme-reviewer[bot]",
    resolveTrustedOwner: async () => ({ identity: null, reason: "unavailable" }),
  } as unknown as PublishPlatformApi, "abcd1234", "aaaa1111");
  assert.equal(unknown.kind, "unknown");
});

test("#1926: the verdict publish input is fork-fail-closed and delivers inline anchors", async () => {
  const runDir = makeRunDir({
    "analysis_engine.txt": "test-model\n",
    "final-disposition.json": JSON.stringify(APPROVE_DISPOSITION),
  });
  try {
    const composed = await composePublicationEnvelope({
      runDir,
      review: REVIEW,
      reviewId: "abcd1234",
    });
    if (composed.kind !== "ok") assert.fail("expected ok");
    const t = target();
    const input = buildVerdictPublishInput(composed.envelope, t);
    assert.equal(input.mode, "review_verdict");
    assert.equal(input.approveForks, false);
    // #1926 acceptance: inline anchors ARE delivered on the verdict route.
    assert.equal(input.inlineFindings, true);
    assert.equal(input.reviewId, "abcd1234");
    assert.equal(input.headSha, t.headSha);
    assert.equal(input.baseSha, t.baseSha);
    assert.equal(input.isForkPr, t.isForkPr);
    assert.equal(input.finalDisposition?.kind, "approve");
    // No pr.diff in this run dir → no anchor projection; the findings table
    // in the body remains the findings' channel.
    assert.equal(composed.envelope.inlineAnchors, undefined);
    // A review id round-trips only in the id grammar the probe expects.
    assert.match(input.reviewId ?? "", /^[0-9a-f]{8,32}$/);
    assert.match(newPublicationReviewId(), /^[0-9a-f]{16}$/);
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

test("#2068: compose carries carried prior findings and the evidence flag through the envelope", async () => {
  const runDir = makeRunDir({
    "analysis_engine.txt": "test-model\n",
    "final-disposition.json": JSON.stringify(APPROVE_DISPOSITION),
    "review-request.json": JSON.stringify({ head_sha: "d1c006a2cf1bdb4d5ba62d22e0d67a2e1fdf508c" }),
    "carried-prior-findings.json": JSON.stringify({
      version: 1, head_sha: "d1c006a2cf1bdb4d5ba62d22e0d67a2e1fdf508c",
      carried: [{ id: "PRRT_1", severity: "blocker", category: "bug", message: "still applies", prior_path: "app.py", prior_line: 5, path: "app.py", line: 5, end_line: 6, evidence: "eval persists" }],
      carried_total: 3, truncated: true,
      prior_evidence_unavailable: true,
      evidence_truncated: true,
    }),
  });
  try {
    const composed = await composePublicationEnvelope({ runDir, review: REVIEW, reviewId: "abcd1234" });
    if (composed.kind !== "ok") assert.fail("expected ok");
    assert.deepEqual(composed.envelope.fields.carriedPriorFindings, [
      { id: "PRRT_1", severity: "blocker", message: "still applies", category: "bug", priorPath: "app.py", priorLine: 5, path: "app.py", line: 5, endLine: 6, evidence: "eval persists" },
    ]);
    assert.equal(composed.envelope.fields.carriedPriorEvidenceUnavailable, true);
    assert.equal(composed.envelope.fields.carriedPriorEvidenceTruncated, true);
    assert.equal(composed.envelope.fields.carriedPriorFindingsSourceTotal, 3);
    assert.deepEqual(buildVerdictPublishInput(composed.envelope, target()).carriedPriorFindings, composed.envelope.fields.carriedPriorFindings);
    assert.equal(buildVerdictPublishInput(composed.envelope, target()).carriedPriorEvidenceUnavailable, true);
    assert.equal(buildVerdictPublishInput(composed.envelope, target()).carriedPriorEvidenceTruncated, true);
    assert.equal(buildVerdictPublishInput(composed.envelope, target()).carriedPriorFindingsSourceTotal, 3);
    const replay = classifyPublicationPayload(composed.payload);
    if (replay.kind !== "envelope") assert.fail("expected envelope");
    assert.equal(replay.envelope.fields.carriedPriorFindingsSourceTotal, 3);
    assert.equal(replay.envelope.fields.carriedPriorEvidenceTruncated, true);
    assert.equal(serializePublicationEnvelope(replay.envelope), composed.payload);
    // An incoherent source total below the carried array length is refused.
    const incoherent = JSON.parse(composed.payload) as Record<string, Record<string, unknown>>;
    incoherent.fields!.carried_prior_findings_source_total = 0;
    assert.equal(classifyPublicationPayload(JSON.stringify(incoherent)).kind, "invalid");
    assert.equal(parsePublicationEnvelope(JSON.parse(JSON.stringify(incoherent))), null);
    // A non-integer source total is refused like every incoherent member.
    const wrongType = JSON.parse(composed.payload) as Record<string, Record<string, unknown>>;
    wrongType.fields!.carried_prior_findings_source_total = "3";
    assert.equal(classifyPublicationPayload(JSON.stringify(wrongType)).kind, "invalid");
    assert.equal(parsePublicationEnvelope(JSON.parse(JSON.stringify(wrongType))), null);
    // A non-boolean evidence_truncated is refused like every incoherent member.
    const wrongEvidenceFlag = JSON.parse(composed.payload) as Record<string, Record<string, unknown>>;
    wrongEvidenceFlag.fields!.carried_prior_evidence_truncated = "yes";
    assert.equal(classifyPublicationPayload(JSON.stringify(wrongEvidenceFlag)).kind, "invalid");
    assert.equal(parsePublicationEnvelope(JSON.parse(JSON.stringify(wrongEvidenceFlag))), null);
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

test("#1926: the envelope persists the findings-relevant anchor projection and round-trips it", async () => {
  // A reviewed diff whose added lines are 2..4 of `a.ts`; a finding at line 3
  // anchors, and ONLY that line is projected (the full position map is not
  // carried through the durable payload).
  const diff = [
    "diff --git a/a.ts b/a.ts",
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -1,3 +1,4 @@",
    " context line 1",
    "+added line 2",
    "+added line 3",
    "+added line 4",
    " context line 5",
    "",
  ].join("\n");
  const review = {
    verdict: "request_changes",
    review_markdown: "One finding.\n",
    findings: [{ severity: "major", message: "Anchor me", file: "a.ts", line: 3 }],
  };
  const runDir = makeRunDir({
    "analysis_engine.txt": "test-model\n",
    "final-disposition.json": JSON.stringify(APPROVE_DISPOSITION),
    "pr.diff": diff,
  });
  try {
    const composed = await composePublicationEnvelope({ runDir, review, reviewId: "abcd1234" });
    if (composed.kind !== "ok") assert.fail("expected ok");
    assert.deepEqual(composed.envelope.inlineAnchors, [
      { path: "a.ts", lines: [{ line: 3, position: 3 }] },
    ]);
    // The projection survives the canonical round-trip and re-parses strictly.
    const classified = classifyPublicationPayload(composed.payload);
    assert.equal(classified.kind, "envelope");
    if (classified.kind !== "envelope") return;
    assert.deepEqual(classified.envelope.inlineAnchors, composed.envelope.inlineAnchors);
    assert.equal(serializePublicationEnvelope(classified.envelope), composed.payload);
    // The publisher-facing map shape reconstructs from the projection.
    const positions = envelopeAnchorPositions(classified.envelope);
    assert.ok(positions !== undefined);
    assert.equal(positions!.get("a.ts")!.get(3), 3);
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

test("#1926: a malformed anchor projection is refused, never guessed", async () => {
  const base = {
    schema: PUBLICATION_ENVELOPE_SCHEMA,
    review_id: "abcd1234",
    review: REVIEW,
    analysis_engine: "",
    fields: { required_checks: "none", incomplete_reason: "none" },
  };
  // A position of 0, an unsorted duplicate line, and an unknown member are
  // each a corrupt (or forged) payload: refused terminally, never published.
  for (const anchors of [
    [{ path: "a.ts", lines: [[3, 0]] }],
    [{ path: "a.ts", lines: [[5, 5], [3, 3]] }],
    [{ path: "a.ts", lines: [[3, 3]], extra: true }],
  ]) {
    const parsed = { ...base, inline_anchors: anchors };
    assert.equal(parsePublicationEnvelope(parsed), null, `refused: ${JSON.stringify(anchors)}`);
  }
});

function target() {
  return {
    prNumber: "7",
    baseSha: "ffff0000ffff0000ffff0000ffff0000ffff0000",
    headSha: "abc1234def5678abc1234def5678abc1234def56",
    isForkPr: false,
    platform: "github" as const,
    commentMarker: "<!-- pr-reviewer:managed -->",
  };
}
