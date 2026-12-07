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
  findPublishedNativeReview,
  newPublicationReviewId,
  parsePublicationEnvelope,
  serializePublicationEnvelope,
  PUBLICATION_ENVELOPE_SCHEMA,
} from "../src/controller/publication-envelope.js";
import { REVIEW_HANDOFF_ANCHOR } from "../src/metadata/markers.js";
import { PUBLICATION_ENVELOPE_MAX_CHARS } from "../src/state/index.js";
import type { PublishReviewRef } from "../src/platform/publish-api.js";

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
    assert.equal(composed.envelope.finalDispositionRefused, false);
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
    assert.equal(composed.envelope.finalDispositionRefused, true);
    const input = buildVerdictPublishInput(composed.envelope, target());
    assert.equal(input.finalDisposition, undefined);
    assert.equal(input.finalDispositionRefused, true);
    // The refusal member is what publish consumes; the legacy scalar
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
    assert.equal(composed.envelope.finalDispositionRefused, false);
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
      composed.envelope.finalDispositionRefused,
      true,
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

test("#1926: the duplicate-write probe matches only its own review at its own head", () => {
  const body = [
    REVIEW_HANDOFF_ANCHOR,
    JSON.stringify({ review_id: "abcd1234", head_sha: "aaaa1111" }),
  ].join("\n");
  const hit: PublishReviewRef = { id: 77, body };
  const miss: readonly PublishReviewRef[] = [
    { id: 1, body: "unrelated review" },
    { id: 2, body: body.replace("aaaa1111", "bbbb2222") },
    { id: 3, body: body.replace("abcd1234", "ffff9999") },
  ];
  assert.equal(findPublishedNativeReview([hit], "abcd1234", "aaaa1111")?.id, 77);
  assert.equal(findPublishedNativeReview(miss, "abcd1234", "aaaa1111"), null);
});

test("#1926: the verdict publish input is fork-fail-closed and inline-free", async () => {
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
    assert.equal(input.inlineFindings, false);
    assert.equal(input.reviewId, "abcd1234");
    assert.equal(input.headSha, t.headSha);
    assert.equal(input.baseSha, t.baseSha);
    assert.equal(input.isForkPr, t.isForkPr);
    assert.equal(input.finalDisposition?.kind, "approve");
    // A review id round-trips only in the id grammar the probe expects.
    assert.match(input.reviewId ?? "", /^[0-9a-f]{8,32}$/);
    assert.match(newPublicationReviewId(), /^[0-9a-f]{16}$/);
  } finally {
    rmSync(runDir, { recursive: true, force: true });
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
