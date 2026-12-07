/** The #1855 checkpoint context on the execution request envelope:
 * absent stays absent (the byte-identical default), a valid context is
 * accepted with its optional resume record surviving the JSON round
 * trip, and every malformed identity/path/nested shape is refused at
 * `validateExecutionRequest` — the ONE boundary every layer shares. */

import test from "node:test";
import assert from "node:assert/strict";

import {
  validateExecutionRequest,
  type ExecutionCheckpointContext,
  type ExecutionRequest,
} from "../src/executor/index.js";
import {
  captureLoopCheckpoint,
  ENGINE_CHECKPOINT_FINGERPRINT,
} from "../src/engine/resume.js";
import type { ReviewCheckpointRecord } from "../src/state/index.js";

const HEAD = "aa11bb22cc33dd44ee55ff667788990001122334";
const BASE = "dd44ee55ff66aa77bb88cc99001122334455667788";

function baseRequest(): ExecutionRequest {
  return validateExecutionRequest({
    jobId: "job-1",
    runId: "run-1",
    attempt: 1,
    kind: "review",
    platform: "github",
    forgeApiUrl: "https://api.github.com",
    repoFullName: "owner/repo",
    prNumber: 7,
    headSha: HEAD,
    baseSha: BASE,
    deadlineAtMs: 0,
    workspace: {
      rootPath: "/srv/workspace",
      headSha: HEAD,
      mergeBaseSha: BASE,
      platform: "github",
      repoFullName: "owner/repo",
      createdAtMs: 0,
    },
    profiles: { executor: "local", model: "m", evidence: "" },
    modelSelection: {
      baseUrl: "https://model.invalid/v1",
      modelId: "test-model",
      apiFormat: "openai",
    },
    credentials: [],
    runDir: "/srv/runs/job-1/1",
    requestPath: "/srv/runs/job-1/1/request.json",
    resultPath: "/srv/runs/job-1/1/result.json",
  });
}

function validContext(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    leaseOwner: "daemon-instance-7",
    configFingerprint: "abcdef12",
    installationId: "12345",
    ttlMs: 21_600_000,
    progressPath: "/srv/runs/job-1/1/checkpoint-progress.json",
    ...overrides,
  };
}

/** A real turn-boundary record built the way the engine builds one —
 * the shape the envelope must round-trip verbatim. */
function resumeRecord(): ReviewCheckpointRecord {
  const record = captureLoopCheckpoint(
    {
      platform: "github",
      installationId: "12345",
      repoFullName: "owner/repo",
      prNumber: 7,
      headSha: HEAD,
      baseSha: BASE,
      configFingerprint: "abcdef12",
      engineFingerprint: ENGINE_CHECKPOINT_FINGERPRINT,
      jobId: "job-1",
      runId: "run-1",
      attempt: 1,
      leaseOwner: "daemon-instance-7",
      route: "review",
      model: "test-model",
      wire: "chat-completions",
      ttlMs: 600_000,
    },
    { rounds: 2, toolCallsConsumed: 3, maxToolCalls: 12, maxRounds: 8, executed: [] },
    [],
    null,
    1_700_000_000_000,
  );
  assert.notEqual(record, null);
  return record!;
}

test("an absent checkpoint context stays absent (the default envelope)", () => {
  const request = baseRequest();
  assert.equal(request.checkpoint, undefined);
  assert.equal("checkpoint" in request, false);
});

test("a valid checkpoint context is accepted and round-trips through JSON", () => {
  const request = validateExecutionRequest({
    ...baseRequest(),
    checkpoint: validContext(),
  });
  assert.notEqual(request.checkpoint, undefined);
  assert.equal(request.checkpoint!.leaseOwner, "daemon-instance-7");
  assert.equal(request.checkpoint!.progressPath, "/srv/runs/job-1/1/checkpoint-progress.json");
  const roundTripped = validateExecutionRequest(JSON.parse(JSON.stringify(request)));
  assert.deepEqual(roundTripped, request);
});

test("a resume checkpoint survives the envelope JSON round trip and revalidates", () => {
  const resume = resumeRecord();
  const request = validateExecutionRequest({
    ...baseRequest(),
    checkpoint: validContext({ resumeCheckpoint: resume }),
  });
  assert.notEqual(request.checkpoint!.resumeCheckpoint, undefined);
  const json = JSON.parse(JSON.stringify(request));
  const roundTripped = validateExecutionRequest(json);
  assert.deepEqual(roundTripped, request);
  assert.deepEqual(roundTripped.checkpoint!.resumeCheckpoint, resume);
});

test("an expired resume checkpoint still validates (expiry is a use-time rule)", () => {
  // Captured at an epoch-ms "now" so its expiry is long past: the
  // envelope validator must accept it (consumers check at use).
  const expired = captureLoopCheckpoint(
    {
      platform: "github",
      installationId: "12345",
      repoFullName: "owner/repo",
      prNumber: 7,
      headSha: HEAD,
      baseSha: BASE,
      configFingerprint: "abcdef12",
      engineFingerprint: ENGINE_CHECKPOINT_FINGERPRINT,
      jobId: "job-1",
      runId: "run-1",
      attempt: 1,
      leaseOwner: "daemon-instance-7",
      route: "review",
      model: "test-model",
      wire: "chat-completions",
      ttlMs: 600_000,
    },
    { rounds: 1, toolCallsConsumed: 0, maxToolCalls: 10, maxRounds: 5, executed: [] },
    [],
    null,
    1_000,
  );
  assert.notEqual(expired, null);
  assert.ok(expired!.expiresAtMs < Date.now());
  const request = validateExecutionRequest({
    ...baseRequest(),
    checkpoint: validContext({ resumeCheckpoint: expired }),
  });
  assert.equal(request.checkpoint!.resumeCheckpoint!.expiresAtMs, expired!.expiresAtMs);
});

const rejections: ReadonlyArray<{ name: string; checkpoint: unknown; pattern: RegExp }> = [
  { name: "non-mapping", checkpoint: "yes", pattern: /must be a mapping/ },
  { name: "leaseOwner charset", checkpoint: validContext({ leaseOwner: "bad owner!" }), pattern: /leaseOwner/ },
  { name: "leaseOwner empty", checkpoint: validContext({ leaseOwner: "" }), pattern: /leaseOwner/ },
  { name: "leaseOwner too long", checkpoint: validContext({ leaseOwner: "x".repeat(65) }), pattern: /leaseOwner/ },
  { name: "configFingerprint shape", checkpoint: validContext({ configFingerprint: "ZZZZ" }), pattern: /configFingerprint/ },
  { name: "configFingerprint short", checkpoint: validContext({ configFingerprint: "abcdef" }), pattern: /configFingerprint/ },
  { name: "installationId zero", checkpoint: validContext({ installationId: "0" }), pattern: /installationId/ },
  { name: "installationId non-numeric", checkpoint: validContext({ installationId: "abc" }), pattern: /installationId/ },
  { name: "ttlMs zero", checkpoint: validContext({ ttlMs: 0 }), pattern: /ttlMs/ },
  { name: "ttlMs over bound", checkpoint: validContext({ ttlMs: 86_400_001 }), pattern: /ttlMs/ },
  { name: "ttlMs non-integer", checkpoint: validContext({ ttlMs: 1.5 }), pattern: /ttlMs/ },
  { name: "progressPath outside runDir", checkpoint: validContext({ progressPath: "/srv/runs/job-1/2/checkpoint.json" }), pattern: /inside runDir/ },
  { name: "progressPath sibling path", checkpoint: validContext({ progressPath: "/srv/runs/checkpoint.json" }), pattern: /inside runDir/ },
  { name: "progressPath relative", checkpoint: validContext({ progressPath: "checkpoint.json" }), pattern: /absolute path/ },
  { name: "progressPath traversal", checkpoint: validContext({ progressPath: "/srv/runs/job-1/1/../9/checkpoint.json" }), pattern: /\.\./ },
  { name: "unknown nested field", checkpoint: validContext({ extra: 1 }), pattern: /unsupported field 'extra'/ },
  { name: "malformed resumeCheckpoint", checkpoint: validContext({ resumeCheckpoint: { schemaVersion: 1 } }), pattern: /resumeCheckpoint/ },
];

for (const rejection of rejections) {
  test(`checkpoint context rejected: ${rejection.name}`, () => {
    assert.throws(
      () => validateExecutionRequest({ ...baseRequest(), checkpoint: rejection.checkpoint }),
      rejection.pattern,
    );
  });
}

test("the checkpoint context is a frozen rebuild (never the caller's object)", () => {
  const mutable = validContext();
  const request = validateExecutionRequest({ ...baseRequest(), checkpoint: mutable });
  assert.equal(Object.isFrozen(request.checkpoint), true);
  const context = request.checkpoint as ExecutionCheckpointContext;
  assert.throws(() => {
    (context as { leaseOwner: string }).leaseOwner = "swapped";
  }, TypeError);
});
