/** #1576: the machine-verifiable trusted-review attestation.
 *
 * The unit half pins the decision table directly, including the #1565
 * acceptance scenarios (provider-exhausted advisory -> never `approved`;
 * true native APPROVE -> `approved`; native REQUEST_CHANGES -> `blocked`;
 * skip -> `skipped`; native API failure -> `unavailable`) and the guards
 * that make `approved` unreachable without a landed native approval on a
 * proven exact head. An APPROVE that landed through the body-only
 * plain-review fallback (#1249) omitted `commit_id` and binds no head —
 * it reads `incomplete`/`native_approval_unbound`, never `approved`
 * (#1580 review fix).
 *
 * The integration half drives the real `actionMain()` entry against the
 * same mocked GitHub/model seam as `review-bundle.test.ts` and reads both
 * machine surfaces (`review-attestation` step output and the bundle's
 * `attestation` section) back, asserting they agree. */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeReviewAttestation,
  parseReviewAttestation,
  serializeReviewAttestation,
  REVIEW_ATTESTATION_CONCLUSIONS,
  REVIEW_ATTESTATION_CONCLUSION_REASONS,
  REVIEW_ATTESTATION_REASON_CODES,
  type ReviewAttestationSignals,
} from "../src/publish/attestation.js";
import { buildReviewBundle, parseReviewBundle, type ReviewBundleInput } from "../src/publish/bundle.js";
import { actionMain } from "../src/run/action.js";
import { gitEnv } from "../src/acquisition/git-env.js";
import { startMockServer, type CapturedRequest } from "./helpers.js";

const HEAD = "a".repeat(40);

const FIXTURE_IDENTITY = {
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
} as const;

function gitIn(dir: string, args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd: dir,
    env: { ...gitEnv(), ...FIXTURE_IDENTITY },
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  }) as string;
}

/** The integration half's workspace: a REAL git repository whose base
 * commit holds `README.md` ("hello\n") and whose head commit appends
 * "world", so the snapshot's verified range, the served diff and the
 * cited line all agree. The tmpdir is realpath'd: macOS tmpdir() sits
 * under the /var symlink and the snapshot's fail-closed chain check
 * refuses symlinked path components. */
function reviewFixture(): { root: string; baseSha: string; headSha: string; cleanup: () => void } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "attestation-fixture-")));
  gitIn(root, ["init", "-q", "-b", "main", "."]);
  writeFileSync(join(root, "README.md"), "hello\n");
  gitIn(root, ["add", "-A"]);
  gitIn(root, ["commit", "-qm", "base"]);
  const baseSha = gitIn(root, ["rev-parse", "HEAD"]).trim();
  writeFileSync(join(root, "README.md"), "hello\nworld\n");
  gitIn(root, ["add", "-A"]);
  gitIn(root, ["commit", "-qm", "head"]);
  const headSha = gitIn(root, ["rev-parse", "HEAD"]).trim();
  return { root, baseSha, headSha, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function attest(signals: ReviewAttestationSignals) {
  return computeReviewAttestation(signals);
}

const cleanApprove: ReviewAttestationSignals = {
  reviewProduced: true,
  verdict: "approve",
  requiredChecks: "none",
  reviewResult: "clean",
  incompleteReason: "none",
  headSha: HEAD,
};

test("#1576: a landed native APPROVE on a proven head is the ONLY approved attestation", () => {
  const a = attest({
    ...cleanApprove,
    publication: { status: "published", native: { event: "APPROVE", submitted: true } },
  });
  assert.deepEqual(a, { conclusion: "approved", reason_code: "native_approval_submitted", head_sha: HEAD });
  // required-check state "complete" qualifies identically to "none".
  assert.equal(attest({
    ...cleanApprove,
    requiredChecks: "complete",
    publication: { status: "published", native: { event: "APPROVE", submitted: true } },
  }).conclusion, "approved");
});

test("#1576: without a landed native APPROVE an approve verdict never reaches approved", () => {
  const neverApproved: Array<[string, ReviewAttestationSignals, string, string]> = [
    // Advisory publication (comment / review_comment modes): published, but
    // no verdict-bearing native event — the #1565 green-workflow case.
    ["advisory", { ...cleanApprove, publication: { status: "published" } }, "incomplete", "advisory_only"],
    // The publish boundary withheld the approval (#1447 abstention).
    ["withheld", {
      ...cleanApprove,
      publication: { status: "published", native: { event: "COMMENT", submitted: true } },
    }, "incomplete", "approval_withheld"],
    // An APPROVE that landed through the body-only plain-review fallback
    // (#1249) omitted `commit_id`: it binds no head, so it certifies
    // nothing for this exact head — never `approved` (#1580 review fix).
    ["unbound-approval", {
      ...cleanApprove,
      publication: { status: "published", native: { event: "APPROVE", submitted: true, fellBack: true } },
    }, "incomplete", "native_approval_unbound"],
    // A failed unbound APPROVE attempt stays the submission failure.
    ["submit-failed-unbound", {
      ...cleanApprove,
      publication: { status: "failed", native: { event: "APPROVE", submitted: false, fellBack: true } },
    }, "unavailable", "native_approval_failed"],
    // A native APPROVE submission that FAILED is unavailable, not silently
    // incomplete and never approved.
    ["submit-failed", {
      ...cleanApprove,
      publication: { status: "failed", native: { event: "APPROVE", submitted: false } },
    }, "unavailable", "native_approval_failed"],
    ["other-publication-failure", {
      ...cleanApprove,
      publication: { status: "failed", native: { event: "COMMENT", submitted: false } },
    }, "unavailable", "publication_failed"],
    // A newer push landed: the conclusion binds a stale head.
    ["superseded", {
      ...cleanApprove,
      publication: { status: "superseded" },
    }, "incomplete", "superseded_head"],
    // Produced but never published certifies nothing.
    ["not-published", { ...cleanApprove }, "incomplete", "not_published"],
    // Coverage and required-check gaps outrank publication.
    ["required-checks", {
      ...cleanApprove,
      requiredChecks: "incomplete",
      publication: { status: "published", native: { event: "APPROVE", submitted: true } },
    }, "incomplete", "required_checks_incomplete"],
    ["execution", {
      ...cleanApprove,
      incompleteReason: "execution",
      publication: { status: "published", native: { event: "APPROVE", submitted: true } },
    }, "incomplete", "coverage_incomplete"],
    ["result-partial", {
      ...cleanApprove,
      reviewResult: "partial",
      publication: { status: "published", native: { event: "APPROVE", submitted: true } },
    }, "incomplete", "coverage_incomplete"],
    ["partial-coverage-artifact", {
      ...cleanApprove,
      partialCoverage: true,
      publication: { status: "published", native: { event: "APPROVE", submitted: true } },
    }, "incomplete", "coverage_incomplete"],
    // An unprovable head can never carry approved.
    ["unknown-head", {
      ...cleanApprove,
      headSha: "",
      publication: { status: "published", native: { event: "APPROVE", submitted: true } },
    }, "unavailable", "head_unknown"],
  ];
  for (const [name, signals, conclusion, reason] of neverApproved) {
    const a = attest(signals);
    assert.notEqual(a.conclusion, "approved", `${name} must never attest approved`);
    assert.deepEqual(a, { conclusion, reason_code: reason, head_sha: signals.headSha ?? "" }, name);
  }
});

test("#1576: the provider-exhausted advisory paths attest unavailable, never approved (#1565)", () => {
  // Primary HTTP 429 exhausted, fallback returned an advisory approve with
  // zero evidence: the degraded gate bypass signal names it, and the
  // attestation outranks the verdict and publication surfaces.
  const degraded = attest({
    reviewProduced: true,
    degraded: true,
    verdict: "approve",
    requiredChecks: "none",
    reviewResult: "partial",
    incompleteReason: "execution",
    headSha: HEAD,
    publication: { status: "published", native: { event: "COMMENT", submitted: true } },
  });
  assert.deepEqual(degraded, { conclusion: "unavailable", reason_code: "degraded_no_evidence", head_sha: HEAD });
  // on-model-failure=notice: the engine's canonical unavailable notice is the
  // model-unavailable capability failure, not a trusted block.
  const notice = attest({
    reviewProduced: true,
    modelUnavailable: true,
    degraded: true,
    verdict: "unavailable",
    requiredChecks: "none",
    reviewResult: "issues",
    incompleteReason: "none",
    headSha: HEAD,
    publication: { status: "published", native: { event: "REQUEST_CHANGES", submitted: true } },
  });
  assert.deepEqual(notice, { conclusion: "unavailable", reason_code: "model_unavailable", head_sha: HEAD });
  // A degraded request_changes (fallback with no evidence) is not a block.
  assert.equal(attest({
    reviewProduced: true,
    degraded: true,
    verdict: "request_changes",
    headSha: HEAD,
  }).conclusion, "unavailable");
  // A run that produced no verdict at all is unavailable.
  assert.deepEqual(attest({ reviewProduced: true, verdict: "", headSha: HEAD }), {
    conclusion: "unavailable", reason_code: "no_verdict", head_sha: HEAD,
  });
});

test("#1994: an acquisition refusal attests source_unavailable, never model_unavailable", () => {
  // The authority was withheld before any model call was dispatched: the
  // disposition reason is `source_unavailable`, and the attestation must
  // carry that distinct reason — the false provider-outage attribution of
  // #1994 is exactly what this pins shut.
  const source = attest({
    reviewProduced: true,
    disposition: { kind: "unavailable", reason: "source_unavailable", blockerProven: false, approvalCertified: false, materialUnknowns: [] },
    headSha: HEAD,
    publication: { status: "published", native: { event: "COMMENT", submitted: true } },
  });
  assert.deepEqual(source, { conclusion: "unavailable", reason_code: "source_unavailable", head_sha: HEAD });
  // The provider outage keeps its historical code through the same seam.
  const model = attest({
    reviewProduced: true,
    disposition: { kind: "unavailable", reason: "provider_unavailable", blockerProven: false, approvalCertified: false, materialUnknowns: [] },
    headSha: HEAD,
  });
  assert.deepEqual(model, { conclusion: "unavailable", reason_code: "model_unavailable", head_sha: HEAD });
  // The new code is a closed-vocabulary member paired with `unavailable`.
  assert.ok(REVIEW_ATTESTATION_REASON_CODES.includes("source_unavailable"));
  assert.deepEqual(REVIEW_ATTESTATION_CONCLUSION_REASONS.source_unavailable, ["unavailable"]);
  // #1994 closed codes: a context limit attests its own code — never
  // model_unavailable — and a no-usable-verdict stop attests no_verdict.
  const contextLimited = attest({
    reviewProduced: true,
    disposition: { kind: "unavailable", reason: "context_limit", blockerProven: false, approvalCertified: false, materialUnknowns: [] },
    headSha: HEAD,
  });
  assert.deepEqual(contextLimited, { conclusion: "unavailable", reason_code: "context_limit", head_sha: HEAD });
  assert.ok(REVIEW_ATTESTATION_REASON_CODES.includes("context_limit"));
  assert.deepEqual(REVIEW_ATTESTATION_CONCLUSION_REASONS.context_limit, ["unavailable"]);
  const noUsable = attest({
    reviewProduced: true,
    disposition: { kind: "unavailable", reason: "no_verdict", blockerProven: false, approvalCertified: false, materialUnknowns: [] },
    headSha: HEAD,
  });
  assert.deepEqual(noUsable, { conclusion: "unavailable", reason_code: "no_verdict", head_sha: HEAD });
});

test("#1576: crash, request_changes and skip attest unavailable, blocked and skipped", () => {
  assert.deepEqual(attest({ crashed: true }), { conclusion: "unavailable", reason_code: "run_crashed", head_sha: "" });
  // #1580 review fix: `blocked` requires the same positive proof `approved`
  // does — a landed native REQUEST_CHANGES review. Publication that was
  // never attempted attests the cause instead (symmetric with the approve
  // path's `not_published` row): nothing certifies the block on the PR.
  assert.deepEqual(attest({ reviewProduced: true, verdict: "request_changes", headSha: HEAD }), {
    conclusion: "incomplete", reason_code: "not_published", head_sha: HEAD,
  });
  // A landed native REQUEST_CHANGES blocks even with inconsistent verdict
  // fields (defensive fail-closed).
  assert.deepEqual(attest({
    ...cleanApprove,
    publication: { status: "published", native: { event: "REQUEST_CHANGES", submitted: true } },
  }), { conclusion: "blocked", reason_code: "request_changes", head_sha: HEAD });
    // A native REQUEST_CHANGES submission the API rejected is the capability
    // failure, not a landed block — symmetric with `native_approval_failed`.
    assert.deepEqual(attest({
      reviewProduced: true,
      verdict: "request_changes",
      headSha: HEAD,
      publication: { status: "failed", native: { event: "REQUEST_CHANGES", submitted: false } },
    }), { conclusion: "unavailable", reason_code: "native_submission_failed", head_sha: HEAD });
    // #1580 review fix: a FAILED publication with NO native record at all
    // lands no block. The publish seam can fail before it ever reaches the
    // native submission (its outer catch, a mode guard, a stale-head
    // re-check) and records no native event, so the run must NOT attest a
    // landed/trustworthy block it cannot prove.
    assert.deepEqual(attest({
      reviewProduced: true,
      verdict: "request_changes",
      headSha: HEAD,
      publication: { status: "failed" },
    }), { conclusion: "unavailable", reason_code: "publication_failed", head_sha: HEAD });
    // The same case with a native record for a DIFFERENT event proves no
    // REQUEST_CHANGES block either: the publication failure is the cause.
    assert.deepEqual(attest({
      reviewProduced: true,
      verdict: "request_changes",
      headSha: HEAD,
      publication: { status: "failed", native: { event: "COMMENT", submitted: false } },
    }), { conclusion: "unavailable", reason_code: "publication_failed", head_sha: HEAD });
    // A native REQUEST_CHANGES review that DID land is a block on the pull
    // request: it stands even when the publication failed afterwards.
    assert.deepEqual(attest({
      reviewProduced: true,
      verdict: "request_changes",
      headSha: HEAD,
      publication: { status: "failed", native: { event: "REQUEST_CHANGES", submitted: true } },
    }), { conclusion: "blocked", reason_code: "request_changes", head_sha: HEAD });
    // `fellBack` demotes only APPROVE: a landed REQUEST_CHANGES through the
    // body-only fallback is still a landed block, and a COMMENT abstention
    // through it is still an abstention.
    assert.deepEqual(attest({
      reviewProduced: true,
      verdict: "request_changes",
      headSha: HEAD,
      publication: { status: "published", native: { event: "REQUEST_CHANGES", submitted: true, fellBack: true } },
    }), { conclusion: "blocked", reason_code: "request_changes", head_sha: HEAD });
    assert.deepEqual(attest({
      ...cleanApprove,
      publication: { status: "published", native: { event: "COMMENT", submitted: true, fellBack: true } },
    }), { conclusion: "incomplete", reason_code: "approval_withheld", head_sha: HEAD });
  // A request_changes verdict whose publication was withheld at the head
  // re-check (a newer push) attests the staleness cause, not a landed
  // block: nothing reached the pull request (symmetric with the approve
  // path's `superseded_head` row).
  assert.deepEqual(attest({
    reviewProduced: true,
    verdict: "request_changes",
    headSha: HEAD,
    publication: { status: "superseded" },
  }), { conclusion: "incomplete", reason_code: "superseded_head", head_sha: HEAD });
  // An ADVISORY publication of a request_changes verdict (comment mode, or
  // a platform without a native review surface) lands no native block, so
  // it attests the advisory cause — never `blocked` (#1580 review fix,
  // symmetric with the approve path's `advisory_only` row).
  assert.deepEqual(attest({
    reviewProduced: true,
    verdict: "request_changes",
    headSha: HEAD,
    publication: { status: "published" },
  }), { conclusion: "incomplete", reason_code: "advisory_only", head_sha: HEAD });
  assert.deepEqual(attest({ reviewProduced: false, headSha: HEAD }), {
    conclusion: "skipped", reason_code: "skipped", head_sha: HEAD,
  });
  // A carried verdict never promotes a skip: the earlier run owns it.
  assert.deepEqual(attest({
    reviewProduced: false,
    verdict: "approve",
    headSha: HEAD,
    publication: { status: "published", native: { event: "APPROVE", submitted: true } },
  }), { conclusion: "skipped", reason_code: "skipped", head_sha: HEAD });
});

test("#1576: serialization round-trips and the parser fails closed", () => {
  const a = attest({
    ...cleanApprove,
    publication: { status: "published", native: { event: "APPROVE", submitted: true } },
  });
  const line = serializeReviewAttestation(a);
  assert.ok(!line.includes("\n"), "the attestation output must stay one line");
  assert.deepEqual(parseReviewAttestation(JSON.parse(line)), a);
  const rejects: unknown[] = [
    null,
    "approved",
    [],
    {},
    { conclusion: "approved" },
    { conclusion: "success", reason_code: "native_approval_submitted", head_sha: HEAD },
    { conclusion: "approved", reason_code: "looks_good", head_sha: HEAD },
    { conclusion: "approved", reason_code: "native_approval_submitted", head_sha: 7 },
    { conclusion: "APPROVED", reason_code: "native_approval_submitted", head_sha: HEAD },
    // A non-SHA head_sha is refused: a malformed token must never be read
    // as a head binding, least of all for `approved`.
    { conclusion: "approved", reason_code: "native_approval_submitted", head_sha: "" },
    { conclusion: "approved", reason_code: "native_approval_submitted", head_sha: "not-a-sha" },
    { conclusion: "approved", reason_code: "native_approval_submitted", head_sha: "HEAD" },
    { conclusion: "approved", reason_code: "native_approval_submitted", head_sha: HEAD.slice(0, 7) },
    { conclusion: "approved", reason_code: "native_approval_submitted", head_sha: `${HEAD}zz` },
    // A valid reason code under an unrelated conclusion is a malformed
    // attestation, never an approval (#1580 review fix).
    { conclusion: "approved", reason_code: "request_changes", head_sha: HEAD },
    { conclusion: "approved", reason_code: "publication_failed", head_sha: HEAD },
    { conclusion: "approved", reason_code: "native_approval_unbound", head_sha: HEAD },
    { conclusion: "approved", reason_code: "skipped", head_sha: HEAD },
    { conclusion: "blocked", reason_code: "native_approval_submitted", head_sha: HEAD },
    { conclusion: "skipped", reason_code: "native_approval_submitted", head_sha: HEAD },
    { conclusion: "unavailable", reason_code: "native_approval_submitted", head_sha: HEAD },
    { conclusion: "incomplete", reason_code: "run_crashed", head_sha: HEAD },
  ];
  for (const value of rejects) {
    assert.equal(parseReviewAttestation(value), null, `${JSON.stringify(value)} must be refused`);
  }
  // A real 40-hex head round-trips, and the empty head (unprovable) parses
  // as a valid attestation of a non-approved conclusion.
  assert.deepEqual(
    parseReviewAttestation(JSON.parse(serializeReviewAttestation(a))),
    a,
  );
  assert.deepEqual(
    parseReviewAttestation(JSON.parse(serializeReviewAttestation(attest({ crashed: true })))),
    { conclusion: "unavailable", reason_code: "run_crashed", head_sha: "" },
  );
  // The vocabularies are closed and every unit-test conclusion/reason pair
  // above is a member.
  assert.ok(REVIEW_ATTESTATION_CONCLUSIONS.includes("approved"));
  assert.ok(REVIEW_ATTESTATION_REASON_CODES.includes("native_approval_submitted"));
});

test("#1576: the parser accepts only conclusion/reason pairs the table emits", () => {
  // Every reason code is keyed (the Record type enforces this at compile
  // time; asserted here for runtime drift protection).
  for (const code of REVIEW_ATTESTATION_REASON_CODES) {
    const conclusions = REVIEW_ATTESTATION_CONCLUSION_REASONS[code];
    assert.ok(conclusions.length > 0, `${code} carries at least one conclusion`);
    for (const conclusion of conclusions) {
      assert.ok(REVIEW_ATTESTATION_CONCLUSIONS.includes(conclusion), `${code} → ${conclusion} is in the vocabulary`);
    }
  }
  // A sweep over the signal space: every attestation computeReviewAttestation
  // emits must parse back — no emitted pair may be unreachable by the parser.
  const verdicts = ["approve", "request_changes", ""] as const;
  const requiredChecks = ["complete", "incomplete", "none", undefined] as const;
  const statuses = ["published", "superseded", "failed", undefined] as const;
  const natives = [
    undefined,
    { event: "APPROVE", submitted: true },
    { event: "APPROVE", submitted: false },
    { event: "APPROVE", submitted: true, fellBack: true },
    { event: "REQUEST_CHANGES", submitted: true },
    { event: "REQUEST_CHANGES", submitted: false },
    { event: "COMMENT", submitted: true },
  ] as const;
  const flagCombos = [
    {},
    { crashed: true },
    { reviewProduced: false },
    { modelUnavailable: true },
    { degraded: true },
  ] as const;
  for (const flags of flagCombos) {
    for (const verdict of verdicts) {
      for (const requiredChecksState of requiredChecks) {
        for (const status of statuses) {
          for (const native of natives) {
            for (const headSha of [HEAD, ""]) {
              const signals: ReviewAttestationSignals = { ...flags, verdict, headSha };
              if (requiredChecksState !== undefined) signals.requiredChecks = requiredChecksState;
              if (status !== undefined) {
                signals.publication = native === undefined ? { status } : { status, native };
              }
              const a = attest(signals);
              assert.deepEqual(
                parseReviewAttestation(JSON.parse(serializeReviewAttestation(a))),
                a,
                `${JSON.stringify(a)} must round-trip`,
              );
            }
          }
        }
      }
    }
  }
  // The coverage branch is driven only by `reviewResult`/`incompleteReason`/
  // `partialCoverage`, which the grid above does not vary — sweep it
  // directly so its emitted pair is round-tripped too.
  for (const reviewResult of ["", "clean", "findings", "partial"]) {
    for (const incompleteReason of [undefined, "none", "execution", "requirement_trace", "both"]) {
      for (const partialCoverage of [undefined, true]) {
        const signals: ReviewAttestationSignals = { ...cleanApprove, verdict: "approve" };
        if (reviewResult !== "") signals.reviewResult = reviewResult;
        if (incompleteReason !== undefined) signals.incompleteReason = incompleteReason;
        if (partialCoverage !== undefined) signals.partialCoverage = partialCoverage;
        const a = attest(signals);
        assert.deepEqual(
          parseReviewAttestation(JSON.parse(serializeReviewAttestation(a))),
          a,
          `${JSON.stringify(a)} must round-trip`,
        );
      }
    }
  }
});

function bundleBase(overrides: Partial<ReviewBundleInput> = {}): ReviewBundleInput {
  return {
    state: "complete",
    reviewId: "0123456789abcdef",
    generatedAt: "2026-11-09T12:00:00.000Z",
    repository: "o/r",
    prNumber: 7,
    headSha: HEAD,
    baseSha: "b".repeat(40),
    identity: { diffFingerprint: "fp", analysisEngine: "m @ https://api.example/v1 (openai)", actionVersion: "v3.0.0" },
    findings: [],
    ...overrides,
  };
}

test("#1576: the attestation rides every bundle state and the parser guards it", () => {
  const skipped = attest({ reviewProduced: false, headSha: HEAD });
  const failed = attest({ crashed: true });
  const approved = attest({
    ...cleanApprove,
    publication: { status: "published", native: { event: "APPROVE", submitted: true } },
  });
  for (const [state, attestation] of [
    ["skipped", skipped],
    ["failed", failed],
    ["complete", approved],
  ] as const) {
    const doc = parseReviewBundle(buildReviewBundle(bundleBase({ state, attestation })));
    assert.ok(doc !== null, `${state} bundle parses`);
    assert.deepEqual(doc!.attestation, attestation, `${state} bundle carries the attestation`);
  }
  // Backward compatibility: a pre-#1576 bundle (no attestation) parses
  // unchanged, and `attestation` reads as absent — never as any conclusion.
  const legacy = parseReviewBundle(buildReviewBundle(bundleBase()));
  assert.ok(legacy !== null);
  assert.equal(legacy!.attestation, undefined);
  // A malformed attestation refuses the WHOLE document: a consumer can
  // never fall back to reading `state` as an approval signal.
  for (const bogus of [
    { conclusion: "approved", reason_code: "looks_good", head_sha: HEAD },
    { conclusion: "success", reason_code: "native_approval_submitted", head_sha: HEAD },
    { conclusion: "approved", reason_code: "native_approval_submitted" },
    "approved",
    { conclusion: "approved", reason_code: "native_approval_submitted", head_sha: "not-a-sha" },
  ]) {
    const doc = JSON.parse(buildReviewBundle(bundleBase({ attestation: approved })));
    doc.attestation = bogus;
    assert.equal(parseReviewBundle(JSON.stringify(doc)), null, `refuses attestation ${JSON.stringify(bogus)}`);
  }
});

// ── Integration: the real action entry writes both surfaces at every boundary ──

function readOutputs(file: string): Record<string, string> {
  const outputs: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const eq = line.indexOf("=");
    if (eq !== -1) outputs[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return outputs;
}

function attestationOf(outputs: Record<string, string>) {
  return parseReviewAttestation(JSON.parse(outputs["review-attestation"] ?? "null"));
}

/** The v4 terminal verdict contract: decision/summary/findings/unknowns/
 * priorFindingChecks, grounded against the pinned head's committed blobs. */
function verdictBody(findings: unknown[] = [], decision = "approve"): string {
  return JSON.stringify({
    id: "c1", object: "chat.completion", model: "m",
    choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify({
      decision, summary: "Reviewed the change.", findings, unknowns: [], priorFindingChecks: [],
    }) }, finish_reason: "stop" }],
    usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
  });
}

async function startGithubMock(overrides?: {
  failReviews?: boolean;
  /** The fixture repository's real head/base commits: the snapshot
   * authority gate re-verifies both against the workspace object
   * database, so a synthetic SHA refuses before any model call. */
  headSha?: string;
  baseSha?: string;
}): Promise<{
  url: string;
  requests: CapturedRequest[];
  reviewEvents: string[];
  flipHead: (sha: string) => void;
  /** Makes every SUBSEQUENT pull read omit `head.sha`, so the publish
   * boundary's exact-head re-check cannot prove the current head and refuses
   * to publish. The publish seam fails BEFORE it attempts any native
   * submission, so it records NO native event (#1580 review fix). */
  breakHead: () => void;
  close: () => Promise<void>;
}> {
  const reviewEvents: string[] = [];
  let headSha = overrides?.headSha ?? HEAD;
  let headBroken = false;
  const server = await startMockServer((req, body, res) => {
    const url = req.url ?? "";
    res.setHeader("Content-Type", "application/json");
    if (url.startsWith("/repos/o/r/pulls/7/reviews")) {
      if (req.method === "POST") {
        if (overrides?.failReviews === true) {
          res.statusCode = 500;
          res.end(JSON.stringify({ message: "review submission rejected" }));
          return;
        }
        try {
          reviewEvents.push(String((JSON.parse(body) as Record<string, unknown>).event ?? ""));
        } catch {
          reviewEvents.push("?");
        }
        res.statusCode = 201;
        res.end(JSON.stringify({ id: 9 }));
        return;
      }
      res.statusCode = 200;
      res.end(JSON.stringify([]));
      return;
    }
    if (url.startsWith("/repos/o/r/issues/7/comments")) {
      if (req.method === "POST") {
        res.statusCode = 201;
        res.end(JSON.stringify({ id: 100 }));
        return;
      }
      res.end("[]");
      return;
    }
    if (url.startsWith("/repos/o/r/pulls/7/files")) {
      res.end(JSON.stringify([{ filename: "README.md", status: "modified", additions: 1, deletions: 0, changes: 1 }]));
      return;
    }
    if (url.startsWith("/repos/o/r/collaborators/")) {
      res.end(JSON.stringify({ permission: "write", role: "write" }));
      return;
    }
    if (url.startsWith("/repos/o/r/pulls/7")) {
      if (req.headers.accept === "application/vnd.github.v3.diff") {
        res.setHeader("Content-Type", "text/plain");
        res.end("diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1,2 @@\n hello\n+world\n");
        return;
      }
      res.end(JSON.stringify({
        number: 7, state: "open", draft: false, title: "Update README", body: "",
        head: headBroken
          ? { ref: "feature", repo: { full_name: "o/r" } }
          : { sha: headSha, ref: "feature", repo: { full_name: "o/r" } },
        base: { sha: overrides?.baseSha ?? "b".repeat(40), ref: "main", repo: { full_name: "o/r" } },
        user: { login: "someone" }, changed_files: 1, additions: 1, deletions: 0,
        html_url: "https://github.com/o/r/pull/7",
      }));
      return;
    }
    if (url.startsWith("/user")) {
      res.end(JSON.stringify({ login: "ci-bot" }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ message: "not found" }));
  });
  return {
    ...server,
    reviewEvents,
    flipHead: (sha: string): void => {
      headSha = sha;
    },
    breakHead: (): void => {
      headBroken = true;
    },
  };
}

function actionEnv(paths: {
  eventPath: string;
  runnerTemp: string;
  workspace: string;
  githubUrl: string;
  modelUrl: string;
  publishMode: string;
  omitPrNumber?: boolean;
  toolMode?: string;
  /** Configures the fallback tier on the SAME model server (routed by the
   * request's `model` field) and fails the primary over after one attempt. */
  fallback?: boolean;
}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    GITHUB_ACTIONS: "true",
    GITHUB_EVENT_NAME: "issue_comment",
    GITHUB_EVENT_PATH: paths.eventPath,
    GITHUB_REF: "refs/pull/7/merge",
    GITHUB_HEAD_REF: "feature",
    GITHUB_BASE_REF: "main",
    GITHUB_SHA: "m".repeat(40),
    GITHUB_REPOSITORY: "o/r",
    GITHUB_SERVER_URL: "https://github.com",
    GITHUB_API_URL: paths.githubUrl,
    GITHUB_WORKSPACE: paths.workspace,
    RUNNER_TEMP: paths.runnerTemp,
    GITHUB_OUTPUT: join(paths.runnerTemp, "gh-output.txt"),
    GITHUB_STEP_SUMMARY: join(paths.runnerTemp, "step-summary.md"),
    ...(paths.omitPrNumber ? {} : { PR_NUMBER: "7", "INPUT_PR-NUMBER": "7" }),
    "INPUT_GITHUB-TOKEN": "tok",
    "INPUT_AI-BASE-URL": paths.modelUrl,
    "INPUT_AI-MODEL": "m",
    "INPUT_AI-STREAM": "false",
    "INPUT_AI-API-KEY": "k",
    "INPUT_TOOL-MODE": paths.toolMode ?? "off",
    "INPUT_DEEP-REVIEW": "false",
    "INPUT_CI-STATUS-CHECK": "false",
    // Keep the #1930 CI-gate one-interval wait short; gate timing lives in ci-observation/ci-wait tests.
    CI_INTERVAL_SEC: "1",
    "INPUT_REREVIEW-COMMAND": "/ai-review",
    "INPUT_PUBLISH-MODE": paths.publishMode,
    ...(paths.fallback === true ? {
      "INPUT_AI-FALLBACK-MODEL": "fb",
      "INPUT_AI-FALLBACK-BASE-URL": paths.modelUrl,
      "INPUT_AI-FALLBACK-API-KEY": "k",
      "INPUT_AI-PRIMARY-RETRIES": "0",
      "INPUT_AI-PRIMARY-RETRY-DELAY-SEC": "0",
      "INPUT_REVIEW-ROUTING-MODE": "off",
    } : {}),
  };
}

function writeCommentEvent(eventPath: string, body: string, withPrLink: boolean): void {
  writeFileSync(eventPath, JSON.stringify({
    issue: withPrLink
      ? { number: 7, pull_request: { url: "https://api.github.com/repos/o/r/pulls/7" } }
      : { number: 7 },
    comment: { id: 42, body, user: { login: "alice" } },
    action: "created",
  }));
}

test("#1576: a native APPROVE publication attests approved, and both surfaces agree", async () => {
  const fixture = reviewFixture();
  const runnerTemp = mkdtempSync(join(tmpdir(), "attestation-approve-temp-"));
  const github = await startGithubMock({ headSha: fixture.headSha, baseSha: fixture.baseSha });
  const eventPath = join(runnerTemp, "event.json");
  writeCommentEvent(eventPath, "/ai-review", true);
  const model = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictBody());
  });
  const env = actionEnv({ eventPath, runnerTemp, workspace: fixture.root, githubUrl: github.url, modelUrl: model.url, publishMode: "review_verdict" });
  try {
    const exitCode = await actionMain(env);
    assert.equal(exitCode, 0);
    assert.deepEqual(github.reviewEvents, ["APPROVE"], "the native APPROVE must have been submitted");
    const outputs = readOutputs(env.GITHUB_OUTPUT!);
    assert.equal(outputs["publish-status"], "published");
    const a = attestationOf(outputs);
    assert.deepEqual(a, { conclusion: "approved", reason_code: "native_approval_submitted", head_sha: fixture.headSha });
    const bundle = parseReviewBundle(outputs["review-bundle"] ?? "");
    assert.ok(bundle !== null);
    assert.deepEqual(bundle!.attestation, a, "the bundle and the step output carry one attestation");
  } finally {
    await model.close();
    await github.close();
    fixture.cleanup();
    rmSync(runnerTemp, { recursive: true, force: true });
  }
});

test("#1576: an advisory review_comment publication of the same approve verdict never attests approved", async () => {
  const fixture = reviewFixture();
  const runnerTemp = mkdtempSync(join(tmpdir(), "attestation-advisory-temp-"));
  const github = await startGithubMock({ headSha: fixture.headSha, baseSha: fixture.baseSha });
  const eventPath = join(runnerTemp, "event.json");
  writeCommentEvent(eventPath, "/ai-review", true);
  const model = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictBody());
  });
  const env = actionEnv({ eventPath, runnerTemp, workspace: fixture.root, githubUrl: github.url, modelUrl: model.url, publishMode: "review_comment" });
  try {
    const exitCode = await actionMain(env);
    assert.equal(exitCode, 0, "the advisory publication still exits green");
    const outputs = readOutputs(env.GITHUB_OUTPUT!);
    assert.equal(outputs["verdict"], "approve", "the verdict output is still the review conclusion");
    const a = attestationOf(outputs);
    assert.deepEqual(a, { conclusion: "incomplete", reason_code: "advisory_only", head_sha: fixture.headSha });
    assert.notEqual(a!.conclusion, "approved");
    const bundle = parseReviewBundle(outputs["review-bundle"] ?? "");
    assert.deepEqual(bundle!.attestation, a);
  } finally {
    await model.close();
    await github.close();
    fixture.cleanup();
    rmSync(runnerTemp, { recursive: true, force: true });
  }
});

test("#1576: a rejected native APPROVE submission attests unavailable and the run fails", async () => {
  const fixture = reviewFixture();
  const runnerTemp = mkdtempSync(join(tmpdir(), "attestation-approvefail-temp-"));
  const github = await startGithubMock({ failReviews: true, headSha: fixture.headSha, baseSha: fixture.baseSha });
  const eventPath = join(runnerTemp, "event.json");
  writeCommentEvent(eventPath, "/ai-review", true);
  const model = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictBody());
  });
  const env = actionEnv({ eventPath, runnerTemp, workspace: fixture.root, githubUrl: github.url, modelUrl: model.url, publishMode: "review_verdict" });
  const originalWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    const exitCode = await actionMain(env);
    assert.equal(exitCode, 1, "the failed publication still fails the run");
    const outputs = readOutputs(env.GITHUB_OUTPUT!);
    assert.equal(outputs["publish-status"], "failed");
    const a = attestationOf(outputs);
    assert.deepEqual(a, { conclusion: "unavailable", reason_code: "native_approval_failed", head_sha: fixture.headSha });
    const bundle = parseReviewBundle(outputs["review-bundle"] ?? "");
    assert.deepEqual(bundle!.attestation, a);
  } finally {
    process.stdout.write = originalWrite;
    await model.close();
    await github.close();
    fixture.cleanup();
    rmSync(runnerTemp, { recursive: true, force: true });
  }
});

test("#1576: a newer push at the publication boundary attests incomplete/superseded_head", async () => {
  const fixture = reviewFixture();
  const runnerTemp = mkdtempSync(join(tmpdir(), "attestation-supersede-temp-"));
  const github = await startGithubMock({ headSha: fixture.headSha, baseSha: fixture.baseSha });
  const eventPath = join(runnerTemp, "event.json");
  writeCommentEvent(eventPath, "/ai-review", true);
  // The head flips as soon as the model answers: the publication boundary
  // re-check sees the newer push and withholds the review.
  let flipped = false;
  const model = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictBody());
    if (!flipped) {
      flipped = true;
      github.flipHead("c".repeat(40));
    }
  });
  const env = actionEnv({ eventPath, runnerTemp, workspace: fixture.root, githubUrl: github.url, modelUrl: model.url, publishMode: "review_verdict" });
  try {
    const exitCode = await actionMain(env);
    assert.equal(exitCode, 0, "a superseded publication still exits 0 (#1257)");
    assert.deepEqual(github.reviewEvents, [], "nothing was submitted for the stale head");
    const outputs = readOutputs(env.GITHUB_OUTPUT!);
    assert.equal(outputs["publish-status"], "superseded");
    const a = attestationOf(outputs);
    assert.deepEqual(a, { conclusion: "incomplete", reason_code: "superseded_head", head_sha: fixture.headSha });
    const bundle = parseReviewBundle(outputs["review-bundle"] ?? "");
    assert.equal(bundle!.state, "superseded");
    assert.equal(bundle!.head_sha, fixture.headSha, "the bundle pins the exact head that was reviewed");
    assert.deepEqual(bundle!.attestation, a);
  } finally {
    await model.close();
    await github.close();
    fixture.cleanup();
    rmSync(runnerTemp, { recursive: true, force: true });
  }
});

test("#1576: a request_changes block whose publication failed with no native record attests unavailable, not blocked", async () => {
  // #1580 review fix, end to end: the publish seam's exact-head re-check
  // cannot prove the current head, so publication FAILS BEFORE any native
  // submission is attempted and the seam records NO native event at all. A
  // request_changes verdict must not attest a landed/trustworthy block it
  // cannot prove — the run reads `unavailable`/`publication_failed`.
  const fixture = reviewFixture();
  const runnerTemp = mkdtempSync(join(tmpdir(), "attestation-noblock-temp-"));
  const github = await startGithubMock({ headSha: fixture.headSha, baseSha: fixture.baseSha });
  const eventPath = join(runnerTemp, "event.json");
  writeCommentEvent(eventPath, "/ai-review", true);
  const model = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    // The model answers with a BLOCKING finding, so the strict policy
    // derives the request_changes verdict the publish seam would turn into a
    // native REQUEST_CHANGES review — but the head break below stops the
    // seam before that submission is attempted.
    res.end(verdictBody([
      { citation: "README.md:1", severity: "major", explanation: "a real defect" },
    ], "request_changes"));
    // The head becomes unprovable once the review is done, so only the
    // publish boundary's re-check sees it (same shape as the superseded
    // test's head flip).
    github.breakHead();
  });
  const env = actionEnv({ eventPath, runnerTemp, workspace: fixture.root, githubUrl: github.url, modelUrl: model.url, publishMode: "review_verdict" });
  try {
    const exitCode = await actionMain(env);
    assert.equal(exitCode, 1, "the failed publication still fails the run");
    const outputs = readOutputs(env.GITHUB_OUTPUT!);
    assert.equal(outputs["verdict"], "request_changes", "the review verdict is still request_changes");
    assert.equal(outputs["publish-status"], "failed", "the publication failed");
    assert.deepEqual(github.reviewEvents, [], "no native review was submitted");
    const a = attestationOf(outputs);
    assert.deepEqual(a, { conclusion: "unavailable", reason_code: "publication_failed", head_sha: fixture.headSha });
    assert.notEqual(a!.conclusion, "blocked", "a failed publication must never attest a landed block");
    const bundle = parseReviewBundle(outputs["review-bundle"] ?? "");
    assert.deepEqual(bundle!.attestation, a);
  } finally {
    await model.close();
    await github.close();
    fixture.cleanup();
    rmSync(runnerTemp, { recursive: true, force: true });
  }
});

test("#1576: every model route 429 attests unavailable on the notice path", async () => {
  const fixture = reviewFixture();
  const runnerTemp = mkdtempSync(join(tmpdir(), "attestation-outage-temp-"));
  const github = await startGithubMock({ headSha: fixture.headSha, baseSha: fixture.baseSha });
  const eventPath = join(runnerTemp, "event.json");
  writeCommentEvent(eventPath, "/ai-review", true);
  // Every model route returns HTTP 429 — the provider is exhausted, so the
  // run publishes the model-unavailable notice (on-model-failure default).
  // This is the NOTICE path; the fallback-approved #1565 shape has its own
  // test below.
  const model = await startMockServer((_req, _body, res) => {
    res.statusCode = 429;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: { message: "Token Plan rate limit exhausted" } }));
  });
  const env = actionEnv({ eventPath, runnerTemp, workspace: fixture.root, githubUrl: github.url, modelUrl: model.url, publishMode: "review_verdict" });
  try {
    const exitCode = await actionMain(env);
    assert.equal(exitCode, 0, "the notice path still exits 0 (on-model-failure default)");
    const outputs = readOutputs(env.GITHUB_OUTPUT!);
    const a = attestationOf(outputs);
    assert.equal(a!.conclusion, "unavailable");
    assert.equal(a!.reason_code, "model_unavailable");
    assert.notEqual(a!.conclusion, "approved");
    const bundle = parseReviewBundle(outputs["review-bundle"] ?? "");
    assert.deepEqual(bundle!.attestation, a);
  } finally {
    await model.close();
    await github.close();
    fixture.cleanup();
    rmSync(runnerTemp, { recursive: true, force: true });
  }
});

test("#1576: the #1565 shape - primary exhausted and the fallback recovery exhausted too - never attests approved", async () => {
  // The #1565 scenario end to end: the primary lane is quota-exhausted
  // before any investigation reply, and the failover investigation on the
  // fallback lane fails the same way. The v4 engine settles the run on the
  // model-unavailable notice (the `on-model-failure` contract default): a
  // synthetic request_changes notice, zero evidence, engine marker
  // "(model unavailable)". The publish boundary withholds the trusted block
  // (the ungrounded notice rides a COMMENT abstention), and the attestation
  // reads the capability failure — `model_unavailable`, which the signal
  // table ranks ahead of any degraded signal — never `approved`, even though
  // the run exits 0 green.
  const fixture = reviewFixture();
  const runnerTemp = mkdtempSync(join(tmpdir(), "attestation-1565-temp-"));
  const github = await startGithubMock({ headSha: fixture.headSha, baseSha: fixture.baseSha });
  const eventPath = join(runnerTemp, "event.json");
  writeCommentEvent(eventPath, "/ai-review", true);
  // One model server hosts both tiers: the primary AND the fallback are
  // both quota-exhausted on every request — the #1565 shape is a run that
  // gathered no evidence on ANY lane, so no fallback verdict ever settles.
  const model = await startMockServer((_req, _body, res) => {
    res.statusCode = 429;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: { message: "Token Plan rate limit exhausted" } }));
  });
  const env = actionEnv({
    eventPath, runnerTemp, workspace: fixture.root,
    githubUrl: github.url, modelUrl: model.url,
    publishMode: "review_verdict", toolMode: "native_loop", fallback: true,
  });
  try {
    const exitCode = await actionMain(env);
    assert.equal(exitCode, 0, "the degraded fallback review still exits green (#1565)");
    assert.ok(!github.reviewEvents.includes("APPROVE"),
      `the withheld approval must not submit a native APPROVE: ${github.reviewEvents.join(",")}`);
    const outputs = readOutputs(env.GITHUB_OUTPUT!);
    const a = attestationOf(outputs);
    assert.deepEqual(a, { conclusion: "unavailable", reason_code: "model_unavailable", head_sha: fixture.headSha });
    const bundle = parseReviewBundle(outputs["review-bundle"] ?? "");
    assert.deepEqual(bundle!.attestation, a);
  } finally {
    await model.close();
    await github.close();
    fixture.cleanup();
    rmSync(runnerTemp, { recursive: true, force: true });
  }
});

test("#1576: a skipped run attests skipped, including the plain-issue no-op boundary", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "attestation-skip-workspace-"));
  const runnerTemp = mkdtempSync(join(tmpdir(), "attestation-skip-temp-"));
  const github = await startGithubMock();
  const eventPath = join(runnerTemp, "event.json");
  writeCommentEvent(eventPath, "/ai-review", false);
  const model = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictBody());
  });
  const env = actionEnv({ eventPath, runnerTemp, workspace, githubUrl: github.url, modelUrl: model.url, publishMode: "review_verdict", omitPrNumber: true });
  try {
    const exitCode = await actionMain(env);
    assert.equal(exitCode, 0);
    const outputs = readOutputs(env.GITHUB_OUTPUT!);
    const a = attestationOf(outputs);
    assert.equal(a!.conclusion, "skipped");
    assert.equal(a!.reason_code, "skipped");
    const bundle = parseReviewBundle(outputs["review-bundle"] ?? "");
    assert.equal(bundle!.state, "skipped");
    assert.deepEqual(bundle!.attestation, a);
  } finally {
    await model.close();
    await github.close();
    rmSync(workspace, { recursive: true, force: true });
    rmSync(runnerTemp, { recursive: true, force: true });
  }
});

test("#1576: a crash before any review still leaves the attestation output (unavailable)", async () => {
  const runnerTemp = mkdtempSync(join(tmpdir(), "attestation-crash-temp-"));
  const outputFile = join(runnerTemp, "gh-output.txt");
  try {
    // A missing required input fails in the host setup, before any stage.
    await assert.rejects(actionMain({
      GITHUB_REPOSITORY: "o/r",
      PR_NUMBER: "7",
      GITHUB_OUTPUT: outputFile,
      RUNNER_TEMP: runnerTemp,
    }));
    const a = attestationOf(readOutputs(outputFile));
    assert.deepEqual(a, { conclusion: "unavailable", reason_code: "run_crashed", head_sha: "" });
    const bundle = parseReviewBundle(readOutputs(outputFile)["review-bundle"] ?? "");
    assert.deepEqual(bundle!.attestation, a);
  } finally {
    rmSync(runnerTemp, { recursive: true, force: true });
  }
});
