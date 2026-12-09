/** PostgreSQL backend conformance (#736).
 *
 * The SAME scenario battery the in-memory backend passes, run against
 * the production backend whenever a disposable database is available:
 * set `PR_REVIEWER_TEST_PG_DSN` (e.g.
 * `postgres://user:pass@localhost:5432/pr_reviewer_test`) to enable.
 * CI provisions a disposable PostgreSQL service container for the
 * `validate-typescript` job and sets the DSN, so the transaction and
 * race semantics run in CI. Without a DSN the battery SKIPS — that
 * skip is the LOCAL state, not a pass: the PostgreSQL path needs a
 * real server for its transaction/concurrency semantics.
 *
 * The suite TRUNCATES every `cp_` table before the battery: the DSN
 * must point at a disposable database, never at operator state.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

import {
  checkpointScopeKey,
  InMemoryControlPlaneStore,
  PostgresControlPlaneStore,
  PostgresQueueSnapshotStore,
runControlPlaneMigrations,
seedControlPlaneStore,
  StateConflictError,
  StateRecordValidationError,
  validateInvestigationEvidence,
  validateReviewCheckpoint,
  type CheckpointScope,
  type ControlPlaneStore,
  type InvestigationEvidencePurgeFilter,
  type InvestigationEvidenceRecord,
  type PublicationRecord,
  type ReviewCheckpointRecord,
  type RunRecord,
  type UsageRecord,
} from "../src/state/index.js";
import {
  emptyQueueSnapshot,
  newJobRecord,
  reconcileRecoveredSnapshot,
  type QueueSnapshot,
} from "../src/queue/index.js";
import type { ReviewJob } from "../src/jobs/types.js";

const DSN = process.env["PR_REVIEWER_TEST_PG_DSN"] ?? "";
const pgTest = DSN === "" ? test.skip : test;

const T0 = 1_000_000;

function makeRun(runId: string, jobId: string, overrides: Partial<RunRecord> = {}): RunRecord {
  const base = seedRunBase(runId, jobId);
  return Object.freeze({ ...base, ...overrides }) as RunRecord;
}

function seedRunBase(runId: string, jobId: string): RunRecord {
  return {
    runId,
    jobId,
    kind: "review",
    state: "queued",
    executorIdentity: "local:v1",
    attempt: 0,
    headSha: "abcdef1234567",
    configFingerprint: "abcdef1234567890",
    leaseOwner: "",
    leaseExpiresAtMs: 0,
    resultHeadSha: "",
    failureReason: "",
    supersededByJobId: "",
    platform: "github",
    installationId: "987",
    repoFullName: "octo-org/repo",
    prNumber: 7,
    baseSha: "1234567abcdef",
    createdAtMs: T0,
    updatedAtMs: T0,
    startedAtMs: 0,
    finishedAtMs: 0,
  } as RunRecord;
}

function makePublication(jobId: string, overrides: Partial<PublicationRecord> = {}): PublicationRecord {
  return Object.freeze({
    jobId,
    publicationState: "pending",
    destination: "github-comment:42",
    publicationId: "",
    attempt: 0,
    lastError: "",
    resultHeadSha: "",
    resultPayload: '{"verdict":"approved"}',
    history: [],
    createdAtMs: T0,
    updatedAtMs: T0,
    ...overrides,
  }) as PublicationRecord;
}

function makeUsage(usageId: string, runId: string, overrides: Partial<UsageRecord> = {}): UsageRecord {
  return Object.freeze({
    usageId,
    runId,
    route: "primary-profile",
    role: "primary",
    requestCount: 1,
    inputTokens: 100,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 20,
    costMicros: 0,
    costProvenance: "unknown",
    recordedAtMs: T0,
    ...overrides,
  }) as UsageRecord;
}

function makeJob(jobId: string, overrides: Partial<ReviewJob> = {}): ReviewJob {
  // The literal is CHECKED against ReviewJob (no cast): a new required
  // identity field that a fixture does not carry is a typecheck error,
  // not a runtime drift the snapshot parser silently papers over (#1440).
  return Object.freeze({
    jobId,
    kind: "review" as const,
    trigger: "webhook" as const,
    reason: "pull_request.synchronize",
    platform: "github" as const,
    installationId: "123",
    repoFullName: "octo-org/repo",
    prNumber: 1,
    prId: 0,
    headSha: "abcdef1234567",
    baseSha: "",
    configFingerprint: "abcdef1234567890",
    nonce: "",
    adoptionEpoch: "",
    eventReference: "",
    forgeIntegration: "",
    fork: false,
    deadlineAtMs: 0,
    runId: "",
    ...overrides,
  });
}

const CP_BASE_SHA = "1234567abcdef";
const CP_DIGEST = "b".repeat(64);

/** The exact-scope lookup key of a checkpoint fixture (matches makeRun's
 * head/config so the write fence sees a coherent live run). */
function checkpointScope(prNumber = 7, headSha = "abcdef1234567", baseSha = CP_BASE_SHA): CheckpointScope {
  return {
    platform: "github",
    installationId: "987",
    repoFullName: "octo-org/repo",
    prNumber,
    headSha,
    baseSha,
  };
}

function makeCheckpoint(
  overrides: {
    runId?: string;
    jobId?: string;
    platform?: CheckpointScope["platform"];
    installationId?: string;
    repoFullName?: string;
    prNumber?: number;
    baseSha?: string;
    configFingerprint?: string;
    leaseOwner?: string;
    sequence?: number;
    expiresAtMs?: number;
    detail?: string;
  } = {},
): ReviewCheckpointRecord {
  const record = validateReviewCheckpoint({
    schemaVersion: 1,
    identity: {
      platform: overrides.platform ?? "github",
      installationId: overrides.installationId ?? "987",
      repoFullName: overrides.repoFullName ?? "octo-org/repo",
      prNumber: overrides.prNumber ?? 7,
      headSha: "abcdef1234567",
      baseSha: overrides.baseSha ?? CP_BASE_SHA,
      configFingerprint: overrides.configFingerprint ?? "abcdef1234567890",
      engineFingerprint: "0987654321fedcba",
      jobId: overrides.jobId ?? "job-1",
      runId: overrides.runId ?? "run-1",
      attempt: 0,
      leaseOwner: overrides.leaseOwner ?? "worker-a",
    },
    route: { route: "primary", model: "gpt-test", wire: "chat-completions" },
    budgets: { modelCallsConsumed: 1, modelCallsRemaining: 3, toolCallsConsumed: 2, toolCallsRemaining: 6 },
    completedReads: [
      {
        tool: "read_file",
        path: "src/a.ts",
        query: "",
        revision: "abcdef1234567",
        contentDigest: CP_DIGEST,
        representation: "committed_source",
        redactionCount: 0,
        summary: "",
      },
    ],
    outstandingLeads: [{ kind: "unread-file", detail: overrides.detail ?? "callers of loadConfig" }],
    sequence: overrides.sequence ?? 1,
    createdAtMs: T0,
    updatedAtMs: T0,
    expiresAtMs: overrides.expiresAtMs ?? T0 + 3_600_000,
  });
  assert.notEqual(record, null, "checkpoint fixture must validate");
  return record as ReviewCheckpointRecord;
}

/** A valid ledger entry: `committed_source` with zero redactions, the
 * coupling the #1015 producers promise and the evidence validator
 * enforces rather than repairs. */
function makeEvidence(
  overrides: Partial<InvestigationEvidenceRecord> = {},
): InvestigationEvidenceRecord {
  const record = validateInvestigationEvidence({
    evidenceId: "run-1:0",
    runId: "run-1",
    source: "tool",
    sourceId: "read_file",
    path: "src/a.ts",
    query: "read a",
    revision: "abcdef1234567",
    contentDigest: "a".repeat(64),
    representation: "committed_source",
    redactionCount: 0,
    summary: "a exists",
    recordedAtMs: T0,
    ...overrides,
  });
  assert.notEqual(record, null, "investigation-evidence fixture must validate");
  return record as InvestigationEvidenceRecord;
}

async function createAndClaimRun(
  store: ControlPlaneStore,
  runId: string,
  jobId: string,
  owner = "worker-a",
  ttlMs = 1_000_000,
): Promise<void> {
  await store.apply([{ kind: "create-run", record: makeRun(runId, jobId) }]);
  assert.equal(await store.claimRun(runId, owner, T0, ttlMs), true);
}

/** The scenario battery, parameterized by backend factory: run against
 * the in-memory backend ALWAYS (the shared conformance core) and
 * against PostgreSQL when the DSN is set. */
type TestFn = (name: string, fn: () => Promise<void>) => unknown;

async function runConformanceBattery(
  testFn: TestFn,
  makeStore: () => Promise<ControlPlaneStore>,
  hooks: {
    beforeEach?: () => Promise<void>;
  } = {},
): Promise<void> {
  await testFn("conformance: apply lands every mutation of a valid batch", async () => {
    await hooks.beforeEach?.();
    const store = await makeStore();
    await store.apply([
      {
        kind: "put-installation",
        record: {
          installationId: "123",
          platform: "github",
          profileName: "default",
          accountLogin: "octo-org",
          configRef: "instance-config:rev-7",
          createdAtMs: T0,
          updatedAtMs: T0,
        },
      },
      {
        kind: "put-adopted-repository",
        record: {
          platform: "github",
          installationId: "123",
          repoFullName: "octo-org/repo",
          adoptionEpoch: "epoch-1",
          configFingerprint: "abcdef1234567890",
          headFingerprint: "",
          enabled: true,
          adoptedAtMs: T0,
          updatedAtMs: T0,
        },
      },
      { kind: "put-publication", record: makePublication("job-1") },
      { kind: "create-run", record: makeRun("run-1", "job-1") },
      { kind: "transition-run", runId: "run-1", from: "queued", to: "starting", nowMs: T0 + 10 },
      { kind: "claim-idempotency", key: "evt-1", binding: "job-1", nowMs: T0 + 10, expiresAtMs: 0 },
      { kind: "record-usage", entry: makeUsage("run-1:0", "run-1") },
    ]);
    assert.equal((await store.getRun("run-1"))!.state, "starting");
    assert.equal((await store.getIdempotencyKey("evt-1"))!.binding, "job-1");
    assert.equal((await store.getPublication("job-1"))!.jobId, "job-1");
    assert.equal((await store.aggregateUsage()).totals.requestCount, 1);
    // The text-column identity fields must read back EXACTLY on every
    // backend (a numeric-looking id like "123" must not cross any
    // number conversion on the way out of the database).
    assert.equal((await store.getInstallation("123"))!.accountLogin, "octo-org");
    assert.equal(
      (await store.getAdoptedRepository("github", "123", "octo-org/repo"))!.repoFullName,
      "octo-org/repo",
    );
  });

  await testFn("conformance: batch atomicity rejects the whole batch on conflict", async () => {
    await hooks.beforeEach?.();
    const store = await makeStore();
    await store.apply([{ kind: "create-run", record: makeRun("run-1", "job-1") }]);
    await assert.rejects(
      () =>
        store.apply([
          { kind: "transition-run", runId: "run-1", from: "queued", to: "starting", nowMs: T0 + 5 },
          { kind: "create-run", record: makeRun("run-1", "job-2") },
        ]),
      StateConflictError,
    );
    assert.equal((await store.getRun("run-1"))!.state, "queued");
    assert.equal((await store.getRun("run-1"))!.updatedAtMs, T0);
    // The rolled-back batch left nothing behind: run-1's transition
    // rolled back WITH the conflicting mutation.
  });

  await testFn("conformance: CAS transition rejects a stale completion", async () => {
    await hooks.beforeEach?.();
    const store = await makeStore();
    await store.apply([
      { kind: "create-run", record: makeRun("run-1", "job-1") },
      { kind: "transition-run", runId: "run-1", from: "queued", to: "starting", nowMs: T0 + 1 },
      { kind: "transition-run", runId: "run-1", from: "starting", to: "running", nowMs: T0 + 2 },
      { kind: "transition-run", runId: "run-1", from: "running", to: "superseded", nowMs: T0 + 3 },
    ]);
    await assert.rejects(
      () =>
        store.apply([
          { kind: "transition-run", runId: "run-1", from: "running", to: "publishing", nowMs: T0 + 4 },
        ]),
      StateConflictError,
    );
    const run = (await store.getRun("run-1"))!;
    assert.equal(run.state, "superseded");
    assert.equal(run.resultHeadSha, "");
  });

  await testFn("conformance: CAS transition is race-safe under concurrency", async () => {
    await hooks.beforeEach?.();
    const store = await makeStore();
    await store.apply([{ kind: "create-run", record: makeRun("run-1", "job-1") }]);
    // Two controllers race the SAME queued -> starting transition:
    // exactly one wins, one rolls back as a conflict.
    const results = await Promise.allSettled([
      store.apply([{ kind: "transition-run", runId: "run-1", from: "queued", to: "starting", nowMs: T0 + 1 }]),
      store.apply([{ kind: "transition-run", runId: "run-1", from: "queued", to: "starting", nowMs: T0 + 1 }]),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal((await store.getRun("run-1"))!.state, "starting");
  });

  await testFn("conformance: lease claim/expiry/steal and heartbeat ownership", async () => {
    await hooks.beforeEach?.();
    const store = await makeStore();
    await store.apply([{ kind: "create-run", record: makeRun("run-1", "job-1") }]);
    assert.equal(await store.claimRun("run-1", "worker-a", T0, 1000), true);
    assert.equal((await store.getRun("run-1"))!.leaseOwner, "worker-a");
    assert.equal(await store.claimRun("run-1", "worker-b", T0 + 500, 1000), false);
    assert.equal(await store.claimRun("run-1", "worker-a", T0 + 900, 1000), true);
    assert.equal(await store.claimRun("run-1", "worker-b", T0 + 3000, 1000), true);
    assert.equal(await store.heartbeatRun("run-1", "worker-a", T0 + 3100, 1000), false);
    assert.equal(await store.heartbeatRun("run-1", "worker-b", T0 + 3100, 1000), true);
    assert.equal((await store.getRun("run-1"))!.leaseExpiresAtMs, T0 + 4100);
  });

  await testFn("conformance: idempotency key replay/conflict/expiry", async () => {
    await hooks.beforeEach?.();
    const store = await makeStore();
    await store.apply([
      { kind: "claim-idempotency", key: "evt-1", binding: "job-1", nowMs: T0, expiresAtMs: 0 },
    ]);
    // Redelivery replays without error.
    await store.apply([
      { kind: "claim-idempotency", key: "evt-1", binding: "job-1", nowMs: T0 + 5, expiresAtMs: 0 },
    ]);
    // A different binding conflicts while the key is live.
    await assert.rejects(
      () =>
        store.apply([
          { kind: "claim-idempotency", key: "evt-1", binding: "job-2", nowMs: T0 + 6, expiresAtMs: 0 },
        ]),
      StateConflictError,
    );
    // Expiry re-claims.
    await store.apply([
      { kind: "claim-idempotency", key: "evt-exp", binding: "old", nowMs: T0, expiresAtMs: T0 + 100 },
    ]);
    await store.apply([
      { kind: "claim-idempotency", key: "evt-exp", binding: "new", nowMs: T0 + 101, expiresAtMs: 0 },
    ]);
    assert.equal((await store.getIdempotencyKey("evt-exp"))!.binding, "new");
  });

  await testFn("conformance: release-idempotency frees only the caller's own claim", async () => {
    await hooks.beforeEach?.();
    const store = await makeStore();
    await store.apply([
      { kind: "claim-idempotency", key: "evt-1", binding: "job-1", nowMs: T0, expiresAtMs: 0 },
    ]);
    // A caller that does not own the claim can never release it.
    await assert.rejects(
      () =>
        store.apply([
          { kind: "release-idempotency", key: "evt-1", binding: "job-2", nowMs: T0 + 1 },
        ]),
      StateConflictError,
    );
    assert.notEqual(await store.getIdempotencyKey("evt-1"), null);
    // The owner releases it: the key is GONE (durable, not a memory
    // detail), so a redelivery re-mints the work.
    await store.apply([
      { kind: "release-idempotency", key: "evt-1", binding: "job-1", nowMs: T0 + 2 },
    ]);
    assert.equal(await store.getIdempotencyKey("evt-1"), null);
    // Releasing an absent key is a successful no-op.
    await store.apply([
      { kind: "release-idempotency", key: "evt-1", binding: "job-1", nowMs: T0 + 3 },
    ]);
    // An EXPIRED key owns nothing: anyone may release it.
    await store.apply([
      {
        kind: "claim-idempotency",
        key: "evt-exp",
        binding: "old",
        nowMs: T0,
        expiresAtMs: T0 + 100,
      },
    ]);
    await store.apply([
      { kind: "release-idempotency", key: "evt-exp", binding: "other", nowMs: T0 + 101 },
    ]);
    assert.equal(await store.getIdempotencyKey("evt-exp"), null);
    // A malformed release fails closed.
    await assert.rejects(
      () =>
        store.apply([
          { kind: "release-idempotency", key: "evt-2", binding: "job-1", nowMs: Number.NaN },
        ]),
      RangeError,
    );
  });

  await testFn("conformance: publication retry grows capped history from the stored record", async () => {
    await hooks.beforeEach?.();
    const store = await makeStore();
    await store.apply([
      {
        kind: "put-publication",
        record: makePublication("job-1", { resultHeadSha: "abcdef1234567" }),
      },
    ]);
    for (let index = 1; index <= 40; index += 1) {
      await store.apply([
        {
          kind: "record-publication-attempt",
          jobId: "job-1",
          atMs: T0 + index,
          outcome: index === 40 ? "published" : "failed",
          detail: index === 40 ? "" : `err-${index}`,
        },
      ]);
    }
    const publication = (await store.getPublication("job-1"))!;
    assert.equal(publication.publicationState, "published");
    assert.equal(publication.attempt, 40);
    assert.equal(publication.history.length, 32);
    assert.equal(publication.history[0]!.detail, "err-9");
  });

  await testFn("conformance: usage replays idempotently and aggregates without double-counting", async () => {
    await hooks.beforeEach?.();
    const store = await makeStore();
    await store.apply([
      { kind: "record-usage", entry: makeUsage("run-1:0", "run-1") },
      { kind: "record-usage", entry: makeUsage("run-1:1", "run-1", { requestCount: 2, inputTokens: 40 }) },
    ]);
    const before = (await store.aggregateUsage()).totals;
    // The restart/retry replay: identical entries re-recorded.
    await store.apply([
      { kind: "record-usage", entry: makeUsage("run-1:0", "run-1") },
      { kind: "record-usage", entry: makeUsage("run-1:1", "run-1", { requestCount: 2, inputTokens: 40 }) },
    ]);
    const after = (await store.aggregateUsage()).totals;
    assert.deepEqual(after, before);
    assert.equal(after.requestCount, 3);
    assert.equal(after.inputTokens, 140);
    // A divergent replay conflicts.
    await assert.rejects(
      () =>
        store.apply([
          { kind: "record-usage", entry: makeUsage("run-1:0", "run-1", { outputTokens: 999 }) },
        ]),
      StateConflictError,
    );
  });

  await testFn("conformance: recorded evidence lists per run in recorded order", async () => {
    await hooks.beforeEach?.();
    const store = await makeStore();
    await store.apply([
      // Inserted newest-first: the listing order must come from the
      // recorded stamp, not from write order.
      { kind: "record-investigation-evidence", record: makeEvidence({ evidenceId: "run-1:2", recordedAtMs: T0 + 20 }) },
      { kind: "record-investigation-evidence", record: makeEvidence({ evidenceId: "run-1:1", recordedAtMs: T0 + 10 }) },
      { kind: "record-investigation-evidence", record: makeEvidence() },
      // Another run's ledger is invisible to this listing.
      { kind: "record-investigation-evidence", record: makeEvidence({ evidenceId: "run-2:0", runId: "run-2" }) },
    ]);
    const listed = await store.listInvestigationEvidence("run-1");
    assert.deepEqual(
      listed.map((entry) => entry.evidenceId),
      ["run-1:0", "run-1:1", "run-1:2"],
    );
    assert.equal(listed[0]!.runId, "run-1");
    // An unknown run lists empty — there is no unbounded listing.
    assert.deepEqual(await store.listInvestigationEvidence("run-unknown"), []);
  });

  await testFn("conformance: evidence replays idempotently by evidenceId and conflicts on divergence", async () => {
    await hooks.beforeEach?.();
    const store = await makeStore();
    const first = makeEvidence();
    await store.apply([{ kind: "record-investigation-evidence", record: first }]);
    // The restart/retry replay: the same ledger entry, unchanged.
    await store.apply([{ kind: "record-investigation-evidence", record: first }]);
    assert.equal((await store.listInvestigationEvidence("run-1")).length, 1);
    // A divergent body under the same id is a conflict, and the stored
    // entry stays exactly as it was (the ledger cannot be rewritten).
    await assert.rejects(
      () =>
        store.apply([
          {
            kind: "record-investigation-evidence",
            record: makeEvidence({ summary: "A DIVERGENT INVESTIGATION" }),
          },
        ]),
      StateConflictError,
    );
    const listed = await store.listInvestigationEvidence("run-1");
    assert.equal(listed.length, 1);
    assert.deepEqual(listed[0], first);
  });

  await testFn("conformance: evidence ties on recordedAtMs order by id byte order", async () => {
    await hooks.beforeEach?.();
    const store = await makeStore();
    // Ids differing only in case: a locale collation would rank
    // "run-1:B" BEFORE "run-1:a", so this pins the byte-order tie-break.
    await store.apply([
      { kind: "record-investigation-evidence", record: makeEvidence({ evidenceId: "run-1:a", recordedAtMs: T0 }) },
      { kind: "record-investigation-evidence", record: makeEvidence({ evidenceId: "run-1:B", recordedAtMs: T0 }) },
    ]);
    const listed = await store.listInvestigationEvidence("run-1");
    assert.deepEqual(
      listed.map((entry) => entry.evidenceId),
      ["run-1:B", "run-1:a"],
    );
  });

  await testFn("conformance: evidence purge is scoped to exactly its filter", async () => {
    await hooks.beforeEach?.();
    const store = await makeStore();
    await store.apply([
      { kind: "record-investigation-evidence", record: makeEvidence({ evidenceId: "run-1:0", recordedAtMs: T0 }) },
      // Exactly at the horizon: an age purge is inclusive of its boundary.
      { kind: "record-investigation-evidence", record: makeEvidence({ evidenceId: "run-1:1", recordedAtMs: T0 + 50 }) },
      { kind: "record-investigation-evidence", record: makeEvidence({ evidenceId: "run-2:0", runId: "run-2", recordedAtMs: T0 + 500 }) },
    ]);
    // By age: everything recorded at or before the horizon, ACROSS runs.
    assert.equal(await store.purgeInvestigationEvidence({ beforeMs: T0 + 50 }), 2);
    assert.deepEqual((await store.listInvestigationEvidence("run-1")).map((e) => e.evidenceId), []);
    assert.deepEqual((await store.listInvestigationEvidence("run-2")).map((e) => e.evidenceId), ["run-2:0"]);
    // By run: exactly that run's rows, and nothing of the survivor's.
    assert.equal(await store.purgeInvestigationEvidence({ runId: "run-2" }), 1);
    assert.deepEqual(await store.listInvestigationEvidence("run-1"), []);
    assert.deepEqual(await store.listInvestigationEvidence("run-2"), []);
    assert.equal(await store.purgeInvestigationEvidence({ runId: "run-2" }), 0);
    // An unscoped purge is not an option: it REJECTS and deletes NOTHING.
    await assert.rejects(
      () => store.purgeInvestigationEvidence({} as unknown as InvestigationEvidencePurgeFilter),
      /malformed/,
    );
  });

  await testFn("conformance: a terminal transition keeps the run's evidence while dropping its checkpoint", async () => {
    await hooks.beforeEach?.();
    const store = await makeStore();
    await createAndClaimRun(store, "run-1", "job-1");
    await store.apply([
      { kind: "put-checkpoint", record: makeCheckpoint(), leaseOwner: "worker-a", nowMs: T0 + 1 },
      { kind: "record-investigation-evidence", record: makeEvidence() },
    ]);
    await store.apply([
      { kind: "transition-run", runId: "run-1", from: "queued", to: "failed", nowMs: T0 + 2 },
    ]);
    // The contrast the ledger exists for: the resumable state dies with
    // the run, the account of what it read does not.
    assert.equal(await store.getCheckpoint(checkpointScope(), T0 + 3), null);
    assert.equal((await store.listInvestigationEvidence("run-1")).length, 1);
  });

  await testFn("conformance: listUsageForRun returns only that run's usage in recorded order", async () => {
    await hooks.beforeEach?.();
    const store = await makeStore();
    await store.apply([
      { kind: "record-usage", entry: makeUsage("run-1:1", "run-1", { recordedAtMs: T0 + 10 }) },
      { kind: "record-usage", entry: makeUsage("run-1:0", "run-1") },
      { kind: "record-usage", entry: makeUsage("run-2:0", "run-2", { recordedAtMs: T0 + 50 }) },
    ]);
    const listed = await store.listUsageForRun("run-1");
    assert.deepEqual(
      listed.map((entry) => entry.usageId),
      ["run-1:0", "run-1:1"],
    );
    assert.deepEqual(await store.listUsageForRun("run-unknown"), []);
  });

  await testFn("conformance: transition-run validates patch fields fail closed", async () => {
    await hooks.beforeEach?.();
    const store = await makeStore();
    await store.apply([{ kind: "create-run", record: makeRun("run-1", "job-1") }]);
    await assert.rejects(
      () =>
        store.apply([
          {
            kind: "transition-run",
            runId: "run-1",
            from: "queued",
            to: "starting",
            patch: { resultHeadSha: "NOT-A-SHA" },
            nowMs: T0 + 1,
          },
        ]),
      /malformed/,
    );
    await assert.rejects(
      () =>
        store.apply([
          {
            kind: "transition-run",
            runId: "run-1",
            from: "queued",
            to: "starting",
            patch: { failureReason: "bad\ndetail" },
            nowMs: T0 + 1,
          },
        ]),
      /malformed/,
    );
    assert.equal((await store.getRun("run-1"))!.state, "queued");
  });

  await testFn("conformance: a terminal transition clears the lease and stops heartbeats", async () => {
    await hooks.beforeEach?.();
    const store = await makeStore();
    await store.apply([{ kind: "create-run", record: makeRun("run-1", "job-1") }]);
    assert.equal(await store.claimRun("run-1", "worker-a", T0, 100_000), true);
    await store.apply([
      { kind: "transition-run", runId: "run-1", from: "queued", to: "failed", nowMs: T0 + 1 },
    ]);
    const run = (await store.getRun("run-1"))!;
    assert.equal(run.leaseOwner, "");
    assert.equal(run.leaseExpiresAtMs, 0);
    // A stale worker can never heartbeat a finished run.
    assert.equal(await store.heartbeatRun("run-1", "worker-a", T0 + 2, 1000), false);
  });

  await testFn("conformance: claim/heartbeat refuse an unleaseable owner", async () => {
    await hooks.beforeEach?.();
    const store = await makeStore();
    await store.apply([{ kind: "create-run", record: makeRun("run-1", "job-1") }]);
    // "" would "succeed" while leaving the run unleased — refused.
    await assert.rejects(() => store.claimRun("run-1", "", T0, 1000), RangeError);
    // An over-long owner would write a row the validator rejects — refused.
    const longOwner = "w".repeat(65);
    await assert.rejects(() => store.claimRun("run-1", longOwner, T0, 1000), RangeError);
    await assert.rejects(() => store.heartbeatRun("run-1", longOwner, T0, 1000), RangeError);
    assert.equal((await store.getRun("run-1"))!.leaseOwner, "");
  });

  await testFn("conformance: claim-idempotency and record-publication-attempt validate their write paths", async () => {
    await hooks.beforeEach?.();
    const store = await makeStore();
    await store.apply([{ kind: "put-publication", record: makePublication("job-1") }]);
    // A control character in a key would make the export un-restartable.
    await assert.rejects(
      () =>
        store.apply([
          { kind: "claim-idempotency", key: "bad\nkey", binding: "b", nowMs: T0, expiresAtMs: 0 },
        ]),
      /malformed/,
    );
    // An unbounded detail would make the publication record unreadable.
    await assert.rejects(
      () =>
        store.apply([
          {
            kind: "record-publication-attempt",
            jobId: "job-1",
            atMs: T0 + 1,
            outcome: "failed",
            detail: "x".repeat(2001),
          },
        ]),
      /malformed/,
    );
    // A multi-line detail violates the single-line rule.
    await assert.rejects(
      () =>
        store.apply([
          {
            kind: "record-publication-attempt",
            jobId: "job-1",
            atMs: T0 + 2,
            outcome: "failed",
            detail: "line one\nline two",
          },
        ]),
      /malformed/,
    );
  });

  await testFn("conformance: empty usage table aggregates to a zero/unknown total", async () => {
    await hooks.beforeEach?.();
    const store = await makeStore();
    const aggregate = await store.aggregateUsage();
    assert.equal(aggregate.rows.length, 0);
    assert.equal(aggregate.totals.requestCount, 0);
    assert.equal(aggregate.totals.costMicros, 0);
    assert.equal(aggregate.totals.costProvenance, "unknown");
  });

  await testFn("conformance: malformed records are refused by every mutation kind", async () => {
    await hooks.beforeEach?.();
    const store = await makeStore();
    await assert.rejects(
      () => store.apply([{ kind: "create-run", record: { bogus: true } as unknown as RunRecord }]),
      /malformed/,
    );
    await assert.rejects(
      () =>
        store.apply([
          { kind: "put-publication", record: { bogus: true } as unknown as PublicationRecord },
        ]),
      /malformed/,
    );
    await assert.rejects(
      () => store.apply([{ kind: "record-usage", entry: { bogus: true } as unknown as UsageRecord }]),
      /malformed/,
    );
    await assert.rejects(
      () =>
        store.apply([
          {
            kind: "record-investigation-evidence",
            record: { bogus: true } as unknown as InvestigationEvidenceRecord,
          },
        ]),
      /malformed/,
    );
    // The representation/redaction coupling is enforced at the write
    // boundary: "committed" bytes claiming redactions is a contradiction,
    // never something a backend coerces into a valid record.
    await assert.rejects(
      () =>
        store.apply([
          { kind: "record-investigation-evidence", record: { ...makeEvidence(), redactionCount: 3 } },
        ]),
      /malformed/,
    );
    assert.deepEqual(await store.listInvestigationEvidence("run-1"), []);
  });

  await testFn("conformance: export round-trips through the in-memory seeder", async () => {
    await hooks.beforeEach?.();
    const store = await makeStore();
    await store.apply([
      { kind: "create-run", record: makeRun("run-1", "job-1") },
      { kind: "record-usage", entry: makeUsage("run-1:0", "run-1") },
      { kind: "claim-idempotency", key: "evt-1", binding: "job-1", nowMs: T0, expiresAtMs: 0 },
      { kind: "record-investigation-evidence", record: makeEvidence() },
      { kind: "record-investigation-evidence", record: makeEvidence({ evidenceId: "run-1:1", recordedAtMs: T0 + 10 }) },
    ]);
    const mirror = seedControlPlaneStore(await store.exportState());
    const mirrorUsage = await mirror.aggregateUsage();
    assert.equal(mirrorUsage.totals.requestCount, 1);
    assert.equal((await mirror.getRun("run-1"))!.jobId, "job-1");
    assert.deepEqual(
      (await mirror.listInvestigationEvidence("run-1")).map((entry) => entry.evidenceId),
      ["run-1:0", "run-1:1"],
    );
    // The seeded ledger is live state, not export baggage: it purges.
    assert.equal(await mirror.purgeInvestigationEvidence({ runId: "run-1" }), 2);
  });

  await testFn("conformance: fenced checkpoint put reads back at the exact scope only", async () => {
    await hooks.beforeEach?.();
    const store = await makeStore();
    await createAndClaimRun(store, "run-1", "job-1");
    const record = makeCheckpoint();
    await store.apply([
      { kind: "put-checkpoint", record, leaseOwner: "worker-a", nowMs: T0 + 1 },
    ]);
    assert.deepEqual(await store.getCheckpoint(checkpointScope(), T0 + 1), record);
    assert.equal(
      await store.getCheckpoint(checkpointScope(7, "abcdef1234567", "0000000000000"), T0 + 1),
      null,
    );
  });

  await testFn("conformance: a live lease cannot checkpoint under a forged forge scope", async () => {
    await hooks.beforeEach?.();
    const store = await makeStore();
    await createAndClaimRun(store, "run-1", "job-1");
    const forgeries: Array<[string, Parameters<typeof makeCheckpoint>[0], CheckpointScope, string]> = [
      ["platform", { platform: "forgejo" }, { ...checkpointScope(), platform: "forgejo" }, "platform"],
      ["installationId", { installationId: "654" }, { ...checkpointScope(), installationId: "654" }, "installation"],
      ["repoFullName", { repoFullName: "evil-corp/repo" }, { ...checkpointScope(), repoFullName: "evil-corp/repo" }, "repository"],
      ["prNumber", { prNumber: 8 }, { ...checkpointScope(), prNumber: 8 }, "pull request"],
      ["baseSha", { baseSha: "9999999999999" }, { ...checkpointScope(), baseSha: "9999999999999" }, "base"],
      ["configFingerprint", { configFingerprint: "0000111122223333" }, checkpointScope(), "config fingerprint"],
    ];
    for (const [field, overrides, forgedScope, reasonPart] of forgeries) {
      await assert.rejects(
        () =>
          store.apply([
            { kind: "put-checkpoint", record: makeCheckpoint(overrides), leaseOwner: "worker-a", nowMs: T0 + 1 },
          ]),
        (error: unknown) =>
          error instanceof StateConflictError &&
          error.message === `put-checkpoint: ${reasonPart} does not match the run`,
        field,
      );
      assert.equal(await store.getCheckpoint(forgedScope, T0 + 1), null, field);
    }
    assert.equal(await store.getCheckpoint(checkpointScope(), T0 + 1), null);
  });

  await testFn("conformance: an unbound run scope/head/base/config is refused fail-closed", async () => {
    const refusals: Array<[Partial<RunRecord>, string]> = [
      [{ platform: "" }, "put-checkpoint: forge scope not bound on the run"],
      [{ installationId: "" }, "put-checkpoint: forge scope not bound on the run"],
      [{ repoFullName: "" }, "put-checkpoint: forge scope not bound on the run"],
      [{ prNumber: 0 }, "put-checkpoint: forge scope not bound on the run"],
      [{ headSha: "" }, "put-checkpoint: head not bound on the run"],
      [{ baseSha: "" }, "put-checkpoint: base not bound on the run"],
      [{ configFingerprint: "" }, "put-checkpoint: config fingerprint not bound on the run"],
    ];
    for (const [overrides, reason] of refusals) {
      // Each iteration re-creates run-1: the shared-PG-table backend needs the
      // per-scenario truncate here too, not just once per test.
      await hooks.beforeEach?.();
      const store = await makeStore();
      await store.apply([{ kind: "create-run", record: makeRun("run-1", "job-1", overrides) }]);
      assert.equal(await store.claimRun("run-1", "worker-a", T0, 1_000_000), true);
      await assert.rejects(
        () =>
          store.apply([
            { kind: "put-checkpoint", record: makeCheckpoint(), leaseOwner: "worker-a", nowMs: T0 + 1 },
          ]),
        (error: unknown) => error instanceof StateConflictError && error.message === reason,
        reason,
      );
    }
  });

  await testFn("conformance: a checkpoint write with an expired lease is a conflict", async () => {
    await hooks.beforeEach?.();
    const store = await makeStore();
    await createAndClaimRun(store, "run-1", "job-1", "worker-a", 1000);
    await assert.rejects(
      () =>
        store.apply([
          { kind: "put-checkpoint", record: makeCheckpoint(), leaseOwner: "worker-a", nowMs: T0 + 1000 },
        ]),
      StateConflictError,
    );
    assert.equal(await store.getCheckpoint(checkpointScope(), T0 + 1000), null);
  });

  await testFn("conformance: an expired checkpoint reads as absent", async () => {
    await hooks.beforeEach?.();
    const store = await makeStore();
    await createAndClaimRun(store, "run-1", "job-1");
    await store.apply([
      {
        kind: "put-checkpoint",
        record: makeCheckpoint({ expiresAtMs: T0 + 100 }),
        leaseOwner: "worker-a",
        nowMs: T0 + 1,
      },
    ]);
    assert.notEqual(await store.getCheckpoint(checkpointScope(), T0 + 99), null);
    assert.equal(await store.getCheckpoint(checkpointScope(), T0 + 100), null);
  });

  await testFn("conformance: purgeExpiredCheckpoints removes exactly the expired rows", async () => {
    await hooks.beforeEach?.();
    const store = await makeStore();
    await createAndClaimRun(store, "run-1", "job-1");
    await store.apply([
      {
        kind: "put-checkpoint",
        record: makeCheckpoint({ expiresAtMs: T0 + 100 }),
        leaseOwner: "worker-a",
        nowMs: T0 + 1,
      },
    ]);
    // Run B is bound to the PR its checkpoint claims (the fence binds scope
    // to the run row, #1854).
    await store.apply([{ kind: "create-run", record: makeRun("run-2", "job-2", { prNumber: 8 }) }]);
    assert.equal(await store.claimRun("run-2", "worker-a", T0, 1_000_000), true);
    await store.apply([
      {
        kind: "put-checkpoint",
        record: makeCheckpoint({ runId: "run-2", jobId: "job-2", prNumber: 8, expiresAtMs: T0 + 500_000 }),
        leaseOwner: "worker-a",
        nowMs: T0 + 2,
      },
    ]);
    assert.equal(await store.purgeExpiredCheckpoints(T0 + 100), 1);
    assert.notEqual(await store.getCheckpoint(checkpointScope(8), T0 + 101), null);
    assert.equal(await store.purgeExpiredCheckpoints(T0 + 101), 0);
  });

  await testFn("conformance: a terminal transition clears the run's checkpoint", async () => {
    await hooks.beforeEach?.();
    const store = await makeStore();
    await createAndClaimRun(store, "run-1", "job-1");
    await store.apply([
      { kind: "put-checkpoint", record: makeCheckpoint(), leaseOwner: "worker-a", nowMs: T0 + 1 },
    ]);
    await store.apply([
      { kind: "transition-run", runId: "run-1", from: "queued", to: "failed", nowMs: T0 + 2 },
    ]);
    assert.equal(await store.getCheckpoint(checkpointScope(), T0 + 3), null);
  });

  await testFn("conformance: an identical checkpoint replay is a byte-identical no-op", async () => {
    await hooks.beforeEach?.();
    const store = await makeStore();
    await createAndClaimRun(store, "run-1", "job-1");
    const record = makeCheckpoint();
    await store.apply([
      { kind: "put-checkpoint", record, leaseOwner: "worker-a", nowMs: T0 + 1 },
    ]);
    await store.apply([
      { kind: "put-checkpoint", record, leaseOwner: "worker-a", nowMs: T0 + 2 },
    ]);
    const stored = await store.getCheckpoint(checkpointScope(), T0 + 2);
    assert.deepEqual(stored, record);
    assert.equal((stored as ReviewCheckpointRecord).updatedAtMs, record.updatedAtMs);
  });

  await testFn("conformance: divergent content on the same sequence is a conflict", async () => {
    await hooks.beforeEach?.();
    const store = await makeStore();
    await createAndClaimRun(store, "run-1", "job-1");
    const stored = makeCheckpoint();
    await store.apply([
      { kind: "put-checkpoint", record: stored, leaseOwner: "worker-a", nowMs: T0 + 1 },
    ]);
    await assert.rejects(
      () =>
        store.apply([
          {
            kind: "put-checkpoint",
            record: makeCheckpoint({ detail: "A DIVERGENT INVESTIGATION" }),
            leaseOwner: "worker-a",
            nowMs: T0 + 2,
          },
        ]),
      StateConflictError,
    );
    assert.deepEqual(await store.getCheckpoint(checkpointScope(), T0 + 2), stored);
  });

  await testFn("conformance: exportState carries the stored checkpoints", async () => {
    await hooks.beforeEach?.();
    const store = await makeStore();
    await createAndClaimRun(store, "run-1", "job-1");
    const record = makeCheckpoint();
    await store.apply([
      { kind: "put-checkpoint", record, leaseOwner: "worker-a", nowMs: T0 + 1 },
    ]);
    const exported = await store.exportState();
    assert.equal(exported.checkpoints?.length, 1);
    assert.equal(exported.checkpoints![0]!.identity.runId, "run-1");
    assert.deepEqual(await store.getCheckpoint(checkpointScope(), T0 + 2), record);
  });
}

pgTest("pg: migrations forward from empty and current", async () => {
  const pool = new Pool({ connectionString: DSN });
  try {
    // The DSN points at a DISPOSABLE database: on a fresh one the cp_
    // tables do not exist yet, so the FIRST boot migrates BEFORE any
    // truncate; every later boot migrates (no-op) then truncates.
    const first = await runControlPlaneMigrations(pool);
    assert.ok(first.length >= 1);
    await truncateAll(pool);
    // Already current: the next boot applies nothing.
    const second = await runControlPlaneMigrations(pool);
    assert.deepEqual(second, []);
  } finally {
    await pool.end();
  }
});

pgTest("pg: conformance battery (same scenarios as the in-memory backend)", async () => {
  const pool = new Pool({ connectionString: DSN });
  try {
    await runControlPlaneMigrations(pool);
    await truncateAll(pool);
    const store = new PostgresControlPlaneStore(pool);
    // Every scenario reuses the SAME ids (run-1, evt-1, job-1): the
    // in-memory backend gets a fresh store per scenario, so the PG
    // backend must get a fresh table state per scenario — otherwise
    // scenario N inherits scenario N-1's rows and the battery measures
    // nothing. (This hook existing but never being wired is exactly
    // what made an unrun battery look green.)
    await runConformanceBattery(test, async () => store, {
      beforeEach: async () => {
        await truncateAll(pool);
      },
    });
  } finally {
    await pool.end();
  }
});

pgTest("pg: queue snapshot store round-trips and replaces atomically", async () => {
  const pool = new Pool({ connectionString: DSN });
  try {
    await runControlPlaneMigrations(pool);
    await truncateAll(pool);
    const store = new PostgresQueueSnapshotStore(pool);
    // Missing backing state => the empty snapshot (the one fresh start).
    assert.deepEqual(await store.load(), emptyQueueSnapshot());
    // Save, load: identical snapshot.
    const job = newJobRecord(makeJob("job-1"), T0, 0);
    const snapshot: QueueSnapshot = { version: 1, records: Object.freeze([job]) };
    await store.save(snapshot);
    assert.deepEqual(await store.load(), snapshot);
    // Replace: the second save fully replaces the first.
    const job2 = newJobRecord(makeJob("job-2"), T0 + 1, 0);
    await store.save({ version: 1, records: Object.freeze([job2]) });
    const reloaded = await store.load();
    assert.equal(reloaded.records.length, 1);
    assert.equal(reloaded.records[0]!.job.jobId, "job-2");
    // Fail closed: a malformed snapshot never reaches the database.
    await assert.rejects(
      () => store.save({ version: 7, records: [] } as unknown as QueueSnapshot),
      Error,
    );
  } finally {
    await pool.end();
  }
});

pgTest("pg: queue recovery reconcile runs over the loaded snapshot", async () => {
  const pool = new Pool({ connectionString: DSN });
  try {
    await runControlPlaneMigrations(pool);
    await truncateAll(pool);
    const store = new PostgresQueueSnapshotStore(pool);
    const job = newJobRecord(makeJob("job-1"), T0, 0);
    const running = Object.freeze({
      ...job,
      state: "running" as const,
      leaseOwner: "worker-a",
      leaseExpiresAtMs: T0 + 1000,
    });
    await store.save({ version: 1, records: Object.freeze([running as typeof job]) });
    // Restart recovery: the expired lease requeues the record —
    // controller restart never loses queue truth.
    const reloaded = await store.load();
    const recovered = reconcileRecoveredSnapshot(reloaded, T0 + 5000, 3);
    assert.deepEqual(recovered.requeued, ["job-1"]);
    await store.save(recovered.snapshot);
    assert.equal((await store.load()).records[0]!.state, "queued");
  } finally {
    await pool.end();
  }
});

pgTest("pg: a persisted publication row failing the CURRENT validator is a typed read refusal (#1561)", async () => {
  const pool = new Pool({ connectionString: DSN });
  try {
    await runControlPlaneMigrations(pool);
    await truncateAll(pool);
    const store = new PostgresControlPlaneStore(pool);
    await store.apply([
      { kind: "put-publication", record: makePublication("job-1") },
    ]);
    // Plant the pre-fix shape: the row's payload passed the WRITE-time
    // validation of an older binary but is not the canonical encoding the
    // CURRENT validator requires. The row mapper must refuse the stored
    // bytes with the typed error the durable publisher settles
    // terminally — every replayed read fails identically (the bytes are
    // final), never a generic read failure a retry could "fix".
    await pool.query(
      "UPDATE cp_publications SET result_payload = $1 WHERE job_id = $2",
      ['{"verdict":"issues","verdict":"passed"}', "job-1"],
    );
    await assert.rejects(
      () => store.getPublication("job-1"),
      StateRecordValidationError,
    );
  } finally {
    await pool.end();
  }
});

pgTest("pg: a live checkpoint row failing the CURRENT validator is replaceable, never poison", async () => {
  const pool = new Pool({ connectionString: DSN });
  try {
    await runControlPlaneMigrations(pool);
    await truncateAll(pool);
    const store = new PostgresControlPlaneStore(pool);
    await createAndClaimRun(store, "run-1", "job-1");
    // Plant a future-schema (or pre-rule) row that the CURRENT validator
    // refuses, still inside its TTL. Reads keep refusing it typed (#1561);
    // a freshly fenced writer must still be able to REPLACE it — an older
    // planted sequence cannot block the scope until expiry.
    const planted = { ...makeCheckpoint(), schemaVersion: 2 };
    await pool.query(
      `INSERT INTO cp_review_checkpoints
         (scope_key, run_id, job_id, attempt, seq, checkpoint, created_at_ms, updated_at_ms, expires_at_ms)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)`,
      [
        checkpointScopeKey(makeCheckpoint().identity),
        "run-1",
        "job-1",
        0,
        99,
        JSON.stringify(planted),
        T0,
        T0,
        T0 + 3_600_000,
      ],
    );
    await assert.rejects(
      () => store.getCheckpoint(checkpointScope(), T0 + 1),
      StateRecordValidationError,
    );
    const record = makeCheckpoint({ sequence: 1 });
    await store.apply([
      { kind: "put-checkpoint", record, leaseOwner: "worker-a", nowMs: T0 + 1 },
    ]);
    assert.deepEqual(await store.getCheckpoint(checkpointScope(), T0 + 1), record);
  } finally {
    await pool.end();
  }
});

pgTest("pg: a pre-migration-3 run row with NULL scope columns loads unbound and is refused", async () => {
  const pool = new Pool({ connectionString: DSN });
  try {
    await runControlPlaneMigrations(pool);
    await truncateAll(pool);
    const store = new PostgresControlPlaneStore(pool);
    // The genuine legacy shape: a row written before migration 3, whose
    // new scope columns are SQL NULL (never the "" sentinel an INSERT of a
    // sentinel record would store). mapRun must map NULL to the sentinels.
    await pool.query(
      `INSERT INTO cp_runs
         (run_id, job_id, kind, state, executor_identity, attempt, head_sha, config_fingerprint,
          lease_owner, lease_expires_at_ms, result_head_sha, failure_reason, superseded_by_job_id,
          created_at_ms, updated_at_ms, started_at_ms, finished_at_ms)
       VALUES ('run-1', 'job-1', 'review', 'queued', 'local:v1', 0, 'abcdef1234567', 'abcdef1234567890',
               '', 0, '', '', '', $1, $1, 0, 0)`,
      [T0],
    );
    const loaded = await store.getRun("run-1");
    assert.equal(loaded?.platform, "");
    assert.equal(loaded?.installationId, "");
    assert.equal(loaded?.repoFullName, "");
    assert.equal(loaded?.prNumber, 0);
    assert.equal(loaded?.baseSha, "");
    assert.equal(await store.claimRun("run-1", "worker-a", T0, 1_000_000), true);
    await assert.rejects(
      () =>
        store.apply([
          { kind: "put-checkpoint", record: makeCheckpoint(), leaseOwner: "worker-a", nowMs: T0 + 1 },
        ]),
      (error: unknown) =>
        error instanceof StateConflictError &&
        error.message === "put-checkpoint: forge scope not bound on the run",
    );
  } finally {
    await pool.end();
  }
});

/** The deployed production schema at the shipped v1 head: a FROZEN,
 * verbatim copy of migration 1's DDL plus the runner's ledger table with
 * version 1 applied. Deliberately NOT replayed from CONTROL_PLANE_MIGRATIONS
 * — the deployed schema is a fact, and replaying current code against itself
 * proves nothing about it (the #1863 review finding). If migration 1's
 * statements are ever rewritten, the upgraded-shape comparison below fails. */
const FROZEN_V1_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE cp_schema_migrations (
  version integer PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
)`,
  `CREATE TABLE cp_installations (
  installation_id text PRIMARY KEY,
  platform text NOT NULL,
  profile_name text NOT NULL,
  account_login text NOT NULL,
  config_ref text NOT NULL,
  created_at_ms bigint NOT NULL,
  updated_at_ms bigint NOT NULL
)`,
  `CREATE TABLE cp_adopted_repositories (
  platform text NOT NULL,
  installation_id text NOT NULL,
  repo_full_name text NOT NULL,
  adoption_epoch text NOT NULL,
  config_fingerprint text NOT NULL,
  head_fingerprint text NOT NULL,
  enabled boolean NOT NULL,
  adopted_at_ms bigint NOT NULL,
  updated_at_ms bigint NOT NULL,
  PRIMARY KEY (platform, installation_id, repo_full_name)
)`,
  `CREATE TABLE cp_runs (
  run_id text PRIMARY KEY,
  job_id text NOT NULL,
  kind text NOT NULL,
  state text NOT NULL,
  executor_identity text NOT NULL,
  attempt bigint NOT NULL,
  head_sha text NOT NULL,
  config_fingerprint text NOT NULL,
  lease_owner text NOT NULL,
  lease_expires_at_ms bigint NOT NULL,
  result_head_sha text NOT NULL,
  failure_reason text NOT NULL,
  superseded_by_job_id text NOT NULL,
  created_at_ms bigint NOT NULL,
  updated_at_ms bigint NOT NULL,
  started_at_ms bigint NOT NULL,
  finished_at_ms bigint NOT NULL
)`,
  `CREATE INDEX cp_runs_job_id_idx ON cp_runs (job_id)`,
  `CREATE TABLE cp_idempotency_keys (
  key text PRIMARY KEY,
  binding text NOT NULL,
  created_at_ms bigint NOT NULL,
  expires_at_ms bigint NOT NULL
)`,
  `CREATE INDEX cp_idempotency_keys_expiry_idx ON cp_idempotency_keys (expires_at_ms)
  WHERE expires_at_ms <> 0`,
  `CREATE TABLE cp_publications (
  job_id text PRIMARY KEY,
  publication_state text NOT NULL,
  destination text NOT NULL,
  publication_id text NOT NULL,
  attempt bigint NOT NULL,
  last_error text NOT NULL,
  result_head_sha text NOT NULL,
  result_payload text NOT NULL,
  history jsonb NOT NULL,
  created_at_ms bigint NOT NULL,
  updated_at_ms bigint NOT NULL
)`,
  `CREATE TABLE cp_usage (
  usage_id text PRIMARY KEY,
  run_id text NOT NULL,
  route text NOT NULL,
  role text NOT NULL,
  request_count bigint NOT NULL,
  input_tokens bigint NOT NULL,
  cache_read_tokens bigint NOT NULL,
  cache_write_tokens bigint NOT NULL,
  output_tokens bigint NOT NULL,
  cost_micros bigint NOT NULL,
  cost_provenance text NOT NULL,
  recorded_at_ms bigint NOT NULL
)`,
  `CREATE INDEX cp_usage_run_id_idx ON cp_usage (run_id)`,
  `CREATE INDEX cp_usage_route_role_idx ON cp_usage (route, role)`,
  `CREATE TABLE cp_queue_snapshot (
  id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  revision bigint NOT NULL,
  snapshot jsonb NOT NULL
)`,
];

pgTest("pg: migrations upgrade a frozen copy of the shipped v1 schema to the fresh-install shape", async () => {
  // Production-schema compatibility (#1863 review): P1+ upgrades must apply
  // cleanly to a COPY of the schema a deployed controller actually holds —
  // ledger at version 1, v1 DDL verbatim, one genuine v1 run row (SQL NULL
  // scope columns) — and land on exactly the shape a fresh install builds.
  const scratch = (name: string) => {
    const url = new URL(DSN);
    url.pathname = `/${name}`;
    return url.toString();
  };
  const admin = new Pool({ connectionString: DSN });
  const frozen = new Pool({ connectionString: scratch("cp_upgrade_v1_frozen") });
  const fresh = new Pool({ connectionString: scratch("cp_upgrade_fresh") });
  try {
    for (const name of ["cp_upgrade_v1_frozen", "cp_upgrade_fresh"]) {
      await admin.query(`DROP DATABASE IF EXISTS ${name}`);
      await admin.query(`CREATE DATABASE ${name}`);
    }
    for (const statement of FROZEN_V1_SCHEMA_STATEMENTS) await frozen.query(statement);
    await frozen.query("INSERT INTO cp_schema_migrations (version) VALUES (1)");
    await frozen.query(
      `INSERT INTO cp_runs
         (run_id, job_id, kind, state, executor_identity, attempt, head_sha, config_fingerprint,
          lease_owner, lease_expires_at_ms, result_head_sha, failure_reason, superseded_by_job_id,
          created_at_ms, updated_at_ms, started_at_ms, finished_at_ms)
       VALUES ('run-1', 'job-1', 'review', 'queued', 'local:v1', 0, 'abcdef1234567', 'abcdef1234567890',
               '', 0, '', '', '', $1, $1, 0, 0)`,
      [T0],
    );

    assert.deepEqual(await runControlPlaneMigrations(fresh), [1, 2, 3, 4]);
    assert.deepEqual(await runControlPlaneMigrations(frozen), [2, 3, 4]);

    const shape = async (pool: Pool) =>
      (
        await pool.query(
          `SELECT table_name, column_name, data_type, is_nullable
             FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name LIKE 'cp\\_%'
            ORDER BY table_name, ordinal_position`,
        )
      ).rows;
    assert.deepEqual(await shape(frozen), await shape(fresh));

    // The upgraded deployed copy is fully usable under the #1854 rules: the
    // legacy row loads unbound and its checkpoint writes are refused
    // fail-closed, while a post-upgrade bound run writes and reads normally.
    const store = new PostgresControlPlaneStore(frozen);
    const legacy = await store.getRun("run-1");
    assert.equal(legacy?.platform, "");
    assert.equal(legacy?.baseSha, "");
    assert.equal(await store.claimRun("run-1", "worker-a", T0, 1_000_000), true);
    await assert.rejects(
      () =>
        store.apply([
          { kind: "put-checkpoint", record: makeCheckpoint(), leaseOwner: "worker-a", nowMs: T0 + 1 },
        ]),
      (error: unknown) =>
        error instanceof StateConflictError &&
        error.message === "put-checkpoint: forge scope not bound on the run",
    );
    await createAndClaimRun(store, "run-2", "job-2");
    const record = makeCheckpoint({ runId: "run-2", jobId: "job-2" });
    await store.apply([
      { kind: "put-checkpoint", record, leaseOwner: "worker-a", nowMs: T0 + 1 },
    ]);
    assert.deepEqual(await store.getCheckpoint(checkpointScope(), T0 + 1), record);
  } finally {
    await frozen.end();
    await fresh.end();
    await admin.end();
  }
});

/** The conformance battery ALSO runs against the in-memory backend on
 * every test invocation (no DSN needed): one scenario list, two
 * backends, so a PG-only regression cannot hide behind a missing DSN
 * and an in-memory drift cannot hide behind a skip. */
test("conformance battery: in-memory backend passes the same scenarios", async () => {
  await runConformanceBattery(test, async () => new InMemoryControlPlaneStore());
});

async function truncateAll(pool: Pool): Promise<void> {
  await pool.query(`
    TRUNCATE cp_installations, cp_adopted_repositories, cp_runs,
             cp_idempotency_keys, cp_publications, cp_usage, cp_queue_snapshot,
             cp_review_checkpoints, cp_investigation_evidence
  `);
}
