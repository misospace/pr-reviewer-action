/** Exact-head review checkpoint codec, record rules, and store semantics
 * (#1854): the fenced/bounded codec, the strict validator, the
 * `put-checkpoint` write fence, expiry reads/purge, terminal cleanup, and
 * export/seed round-tripping. */

import test from "node:test";
import assert from "node:assert/strict";

import {
  CHECKPOINT_LEADS_CAP,
  CHECKPOINT_MAX_ENCODED_BYTES,
  CHECKPOINT_MAX_TTL_MS,
  CHECKPOINT_READS_CAP,
  CHECKPOINT_SCHEMA_VERSION,
  InMemoryControlPlaneStore,
  StateConflictError,
  assertFreshCheckpoint,
  checkpointIdentityMatches,
  checkpointScopeOf,
  decodeReviewCheckpoint,
  encodeReviewCheckpoint,
  newRunRecord,
  sanitizeCheckpointLine,
  seedControlPlaneStore,
  validateReviewCheckpoint,
  type CheckpointScope,
  type ReviewCheckpointRecord,
  type CheckpointIdentity,
  type RunRecord,
  type StateMutation,
  type UsageRecord,
} from "../src/state/index.js";
import { containsSecretShapedContent } from "../src/context/redact.js";

const T0 = 1_000_000;
const HEAD_SHA = "abcdef1234567";
const BASE_SHA = "1234567abcdef";
const CONFIG_FP = "abcdef1234567890";
const ENGINE_FP = "0987654321fedcba";
const CONTENT_DIGEST = "a".repeat(64);

const SCOPE: CheckpointScope = {
  platform: "github",
  installationId: "987",
  repoFullName: "octo-org/repo",
  prNumber: 7,
  headSha: HEAD_SHA,
  baseSha: BASE_SHA,
};

const GH_TOKEN = `ghp_${"a".repeat(36)}`;
const BEARER_TOKEN = `Bearer ${"Q".repeat(40)}`;
const PASSWORD_ASSIGNMENT = "password=supersecretvalue";

type Mutable = Record<string, unknown>;

function makeIdentity(overrides: Mutable = {}): Mutable {
  return {
    platform: "github",
    installationId: "987",
    repoFullName: "octo-org/repo",
    prNumber: 7,
    headSha: HEAD_SHA,
    baseSha: BASE_SHA,
    configFingerprint: CONFIG_FP,
    engineFingerprint: ENGINE_FP,
    jobId: "job-1",
    runId: "run-1",
    attempt: 0,
    leaseOwner: "worker-a",
    ...overrides,
  };
}

function makeRead(overrides: Mutable = {}): Mutable {
  return {
    tool: "read_file",
    path: "src/a.ts",
    query: "",
    revision: HEAD_SHA,
    contentDigest: CONTENT_DIGEST,
    representation: "committed_source",
    redactionCount: 0,
    summary: "module parses config",
    ...overrides,
  };
}

function makeRaw(identityOverrides: Mutable = {}, recordOverrides: Mutable = {}): Mutable {
  return {
    schemaVersion: CHECKPOINT_SCHEMA_VERSION,
    identity: makeIdentity(identityOverrides),
    route: { route: "primary", model: "gpt-test", wire: "chat-completions" },
    budgets: { modelCallsConsumed: 1, modelCallsRemaining: 3, toolCallsConsumed: 2, toolCallsRemaining: 6 },
    completedReads: [makeRead()],
    outstandingLeads: [{ kind: "unread-file", detail: "callers of loadConfig" }],
    sequence: 1,
    createdAtMs: T0,
    updatedAtMs: T0,
    expiresAtMs: T0 + 3_600_000,
    ...recordOverrides,
  };
}

function mustValidate(value: unknown): ReviewCheckpointRecord {
  const validated = validateReviewCheckpoint(value);
  assert.notEqual(validated, null, "fixture must be a valid checkpoint record");
  return validated as ReviewCheckpointRecord;
}

function validRecord(identityOverrides: Mutable = {}, recordOverrides: Mutable = {}): ReviewCheckpointRecord {
  return mustValidate(makeRaw(identityOverrides, recordOverrides));
}

function rebuild(
  record: ReviewCheckpointRecord,
  overrides: Mutable = {},
  identityOverrides: Mutable = {},
): ReviewCheckpointRecord {
  const next: Mutable = { ...record, ...overrides };
  if (Object.keys(identityOverrides).length > 0) {
    next.identity = { ...(record.identity as unknown as Mutable), ...identityOverrides };
  }
  return mustValidate(next);
}

function putCheckpoint(
  record: ReviewCheckpointRecord,
  leaseOwner = "worker-a",
  nowMs = T0 + 1,
): StateMutation {
  return { kind: "put-checkpoint", record, leaseOwner, nowMs };
}

async function leasedRun(options: {
  store?: InMemoryControlPlaneStore;
  runId?: string;
  jobId?: string;
  attempt?: number;
  owner?: string;
  leaseTtlMs?: number;
  platform?: Exclude<RunRecord["platform"], "">;
  installationId?: string;
  repoFullName?: string;
  prNumber?: number;
  baseSha?: string;
  headSha?: string;
  configFingerprint?: string;
} = {}): Promise<{ store: InMemoryControlPlaneStore; run: RunRecord }> {
  const store = options.store ?? new InMemoryControlPlaneStore();
  const run = newRunRecord(
    {
      runId: options.runId ?? "run-1",
      jobId: options.jobId ?? "job-1",
      kind: "review",
      executorIdentity: "local:v1",
      headSha: options.headSha ?? HEAD_SHA,
      configFingerprint: options.configFingerprint ?? CONFIG_FP,
      platform: options.platform ?? "github",
      installationId: options.installationId ?? "987",
      repoFullName: options.repoFullName ?? "octo-org/repo",
      prNumber: options.prNumber ?? 7,
      baseSha: options.baseSha ?? BASE_SHA,
      attempt: options.attempt ?? 0,
    },
    T0,
  );
  await store.apply([{ kind: "create-run", record: run }]);
  assert.equal(
    await store.claimRun(run.runId, options.owner ?? "worker-a", T0, options.leaseTtlMs ?? 1_000_000),
    true,
  );
  return { store, run };
}

// ── A. codec roundtrip ──────────────────────────────────────────────────

test("codec roundtrip: encode -> decode -> deep-equal with byte-stable canonical output", () => {
  const record = validRecord();
  const first = encodeReviewCheckpoint(record);
  const decoded = decodeReviewCheckpoint(first);
  assert.deepEqual(decoded, record);
  assert.equal(encodeReviewCheckpoint(decoded as ReviewCheckpointRecord), first);
});

// ── B. schema / identity rejection ──────────────────────────────────────

test("schemaVersion other than 1 (or missing) is refused", () => {
  assert.equal(validateReviewCheckpoint(makeRaw({}, { schemaVersion: 2 })), null);
  assert.equal(validateReviewCheckpoint(makeRaw({}, { schemaVersion: 0 })), null);
  const missing = makeRaw();
  delete missing["schemaVersion"];
  assert.equal(validateReviewCheckpoint(missing), null);
});

test("non-object candidates are refused", () => {
  for (const candidate of [null, undefined, "checkpoint", 42, [], true]) {
    assert.equal(validateReviewCheckpoint(candidate), null, `candidate ${String(candidate)}`);
  }
});

test("unknown extra fields are dropped from the rebuilt record", () => {
  const rebuilt = validateReviewCheckpoint(
    makeRaw({ smuggled: "x" }, { bogus: 1, completedReads: [makeRead({ extra: true })] }),
  );
  assert.notEqual(rebuilt, null);
  assert.deepEqual(Object.keys(rebuilt as object), [
    "schemaVersion",
    "identity",
    "route",
    "budgets",
    "completedReads",
    "outstandingLeads",
    "sequence",
    "createdAtMs",
    "updatedAtMs",
    "expiresAtMs",
  ]);
  const record = rebuilt as ReviewCheckpointRecord;
  assert.deepEqual(Object.keys(record.identity), [
    "platform",
    "installationId",
    "repoFullName",
    "prNumber",
    "headSha",
    "baseSha",
    "configFingerprint",
    "engineFingerprint",
    "jobId",
    "runId",
    "attempt",
    "leaseOwner",
  ]);
  assert.deepEqual(Object.keys(record.completedReads[0] as object), [
    "tool",
    "path",
    "query",
    "revision",
    "contentDigest",
    "representation",
    "redactionCount",
    "summary",
  ]);
});

test("malformed identity is refused (sha casing, sha length, pr number, installation id, platform)", () => {
  const bad: Array<[string, Mutable]> = [
    ["uppercase head SHA", { headSha: "ABCDEF1234567" }],
    ["too-short head SHA", { headSha: "abcdef" }],
    ["prNumber 0", { prNumber: 0 }],
    ["installationId '0abc'", { installationId: "0abc" }],
    ["unknown platform 'tangled'", { platform: "tangled" }],
    ["lease owner containing a space", { leaseOwner: "worker a" }],
  ];
  for (const [label, overrides] of bad) {
    assert.equal(validateReviewCheckpoint(makeRaw(overrides)), null, label);
  }
});

test("malformed route wire, zero sequence, and malformed digest are refused", () => {
  assert.equal(
    validateReviewCheckpoint(makeRaw({}, { route: { route: "r", model: "m", wire: "grpc" } })),
    null,
  );
  assert.equal(validateReviewCheckpoint(makeRaw({}, { sequence: 0 })), null);
  assert.equal(
    validateReviewCheckpoint(makeRaw({}, { completedReads: [makeRead({ contentDigest: "abc123" })] })),
    null,
  );
  assert.equal(
    validateReviewCheckpoint(
      makeRaw({}, { completedReads: [makeRead({ contentDigest: "A".repeat(64) })] }),
    ),
    null,
  );
});

// ── C. redaction boundary (#252: feed the boundary token itself) ────────

test("a literal ghp_-shaped token in a read summary is refused", () => {
  assert.equal(
    validateReviewCheckpoint(makeRaw({}, { completedReads: [makeRead({ summary: GH_TOKEN })] })),
    null,
  );
});

test("a literal Bearer header in a lead detail is refused", () => {
  assert.equal(
    validateReviewCheckpoint(
      makeRaw({}, { outstandingLeads: [{ kind: "unread-file", detail: BEARER_TOKEN }] }),
    ),
    null,
  );
});

test("a password= assignment in a lead detail is refused", () => {
  assert.equal(
    validateReviewCheckpoint(
      makeRaw({}, { outstandingLeads: [{ kind: "unread-file", detail: PASSWORD_ASSIGNMENT }] }),
    ),
    null,
  );
});

test("sanitizeCheckpointLine folds each boundary token into an accepted, token-free value", () => {
  for (const hostile of [GH_TOKEN, BEARER_TOKEN, PASSWORD_ASSIGNMENT]) {
    const clean = sanitizeCheckpointLine(hostile);
    assert.ok(!clean.includes("ghp_"));
    assert.ok(!clean.toLowerCase().includes("bearer q"));
    assert.ok(!clean.includes("supersecretvalue"));
    assert.notEqual(
      validateReviewCheckpoint(makeRaw({}, { completedReads: [makeRead({ summary: clean })] })),
      null,
      `sanitized value for ${hostile.slice(0, 12)} must be accepted`,
    );
  }
});

test("sanitizeCheckpointLine is idempotent under re-validation", () => {
  for (const hostile of [GH_TOKEN, BEARER_TOKEN, PASSWORD_ASSIGNMENT]) {
    const once = sanitizeCheckpointLine(hostile);
    assert.equal(sanitizeCheckpointLine(once), once);
    assert.notEqual(
      validateReviewCheckpoint(makeRaw({}, { outstandingLeads: [{ kind: "k", detail: once }] })),
      null,
    );
  }
});

test("sanitizeCheckpointLine caps in UTF-16 units, the same counting the schema bounds use", () => {
  // The validator's string caps count UTF-16 units; a code-point cap
  // would let astral characters overshoot and get the record refused.
  const astral = "\u{1F600}".repeat(400);
  const even = sanitizeCheckpointLine(astral, 100);
  assert.equal(even.length, 100);
  assert.equal(even, "\u{1F600}".repeat(50));
  // An odd cap must not split the surrogate pair straddling the bound.
  const odd = sanitizeCheckpointLine(astral, 101);
  assert.equal(odd.length, 100);
  assert.notEqual(
    validateReviewCheckpoint(makeRaw({}, { outstandingLeads: [{ kind: "k", detail: odd }] })),
    null,
    "a truncated astral value must satisfy the schema bound",
  );
});

test("a credential used as a property name is detected at the boundary and never persists", () => {
  // #252: the shared durable-content fence itself must flag a credential
  // sitting in a property NAME.
  const key = `ghp_${"a".repeat(30)}z`;
  assert.equal(containsSecretShapedContent(`{"${key}":"ok"}`), true);
  // The checkpoint validator neutralizes it by rebuild: unknown keys are
  // dropped, so the credential can never reach canonical durable bytes.
  const raw = makeRaw();
  raw[key] = "ok";
  const rebuilt = validateReviewCheckpoint(raw);
  assert.notEqual(rebuilt, null);
  assert.ok(!JSON.stringify(rebuilt).includes(key));
});

// ── D. size / TTL bounds ────────────────────────────────────────────────

test(`more than ${CHECKPOINT_READS_CAP} completed reads are refused`, () => {
  const reads = Array.from({ length: CHECKPOINT_READS_CAP + 1 }, (_, i) => makeRead({ path: `src/f${i}.ts` }));
  assert.equal(validateReviewCheckpoint(makeRaw({}, { completedReads: reads })), null);
  assert.notEqual(
    validateReviewCheckpoint(makeRaw({}, { completedReads: reads.slice(0, CHECKPOINT_READS_CAP) })),
    null,
  );
});

test(`more than ${CHECKPOINT_LEADS_CAP} outstanding leads are refused`, () => {
  const leads = Array.from({ length: CHECKPOINT_LEADS_CAP + 1 }, (_, i) => ({ kind: "lead", detail: `l${i}` }));
  assert.equal(validateReviewCheckpoint(makeRaw({}, { outstandingLeads: leads })), null);
  assert.notEqual(
    validateReviewCheckpoint(makeRaw({}, { outstandingLeads: leads.slice(0, CHECKPOINT_LEADS_CAP) })),
    null,
  );
});

test(`a benign record whose canonical encoding exceeds ${CHECKPOINT_MAX_ENCODED_BYTES} bytes is refused by validator and decoder`, () => {
  const reads = Array.from({ length: CHECKPOINT_READS_CAP }, (_, i) =>
    makeRead({ path: `src/module-${i}.ts`, summary: "u".repeat(500) }),
  );
  const raw = makeRaw({}, { completedReads: reads });
  assert.equal(validateReviewCheckpoint(raw), null);
  const text = JSON.stringify(raw);
  assert.ok(Buffer.byteLength(text, "utf8") > CHECKPOINT_MAX_ENCODED_BYTES);
  assert.equal(decodeReviewCheckpoint(text), null);
});

test("expiresAtMs must be strictly after createdAtMs", () => {
  assert.equal(validateReviewCheckpoint(makeRaw({}, { expiresAtMs: T0 })), null);
  assert.equal(validateReviewCheckpoint(makeRaw({}, { expiresAtMs: T0 - 1 })), null);
});

test(`a TTL beyond ${CHECKPOINT_MAX_TTL_MS} is refused`, () => {
  assert.equal(
    validateReviewCheckpoint(makeRaw({}, { expiresAtMs: T0 + CHECKPOINT_MAX_TTL_MS + 1 })),
    null,
  );
  assert.notEqual(
    validateReviewCheckpoint(makeRaw({}, { expiresAtMs: T0 + CHECKPOINT_MAX_TTL_MS })),
    null,
  );
});

test("encodeReviewCheckpoint throws RangeError on a malformed record", () => {
  assert.throws(
    () => encodeReviewCheckpoint({ bogus: true } as unknown as ReviewCheckpointRecord),
    RangeError,
  );
});

test("assertFreshCheckpoint refuses an expired record and a non-finite nowMs", () => {
  const record = validRecord();
  assert.doesNotThrow(() => assertFreshCheckpoint(record, T0));
  assert.throws(() => assertFreshCheckpoint(record, record.expiresAtMs), RangeError);
  assert.throws(() => assertFreshCheckpoint(record, Number.POSITIVE_INFINITY), RangeError);
});

// ── E. fenced writes on the in-memory store ─────────────────────────────

test("a fenced put-checkpoint lands and reads back at the exact scope", async () => {
  const { store } = await leasedRun();
  const record = validRecord();
  await store.apply([putCheckpoint(record)]);
  assert.deepEqual(await store.getCheckpoint(SCOPE, T0 + 1), record);
});

test("batch atomicity: a malformed member rejects the batch, leaving no checkpoint and the run unchanged", async () => {
  const { store } = await leasedRun();
  const runBefore = await store.getRun("run-1");
  await assert.rejects(
    () =>
      store.apply([
        putCheckpoint(validRecord()),
        { kind: "record-usage", entry: { bogus: true } as unknown as UsageRecord },
      ]),
    /malformed/,
  );
  assert.equal(await store.getCheckpoint(SCOPE, T0 + 1), null);
  assert.deepEqual(await store.getRun("run-1"), runBefore);
});

// ── F. stale-lease / generation refusals ────────────────────────────────

test("the lease expiry instant is the fence boundary: at expiry refused, one ms earlier accepted", async () => {
  const expired = await leasedRun({ leaseTtlMs: 1000 });
  const stored = validRecord();
  await expired.store.apply([putCheckpoint(stored)]);
  await assert.rejects(
    () => expired.store.apply([putCheckpoint(rebuild(stored, { sequence: 2 }), "worker-a", T0 + 1000)]),
    StateConflictError,
  );
  assert.deepEqual(await expired.store.getCheckpoint(SCOPE, T0 + 1001), stored);

  const live = await leasedRun({ leaseTtlMs: 1000 });
  await live.store.apply([putCheckpoint(validRecord(), "worker-a", T0 + 999)]);
  assert.notEqual(await live.store.getCheckpoint(SCOPE, T0 + 999), null);
});

test("a writer that does not hold the lease is refused and cannot rewrite the checkpoint", async () => {
  const { store } = await leasedRun();
  const stored = validRecord();
  await store.apply([putCheckpoint(stored)]);
  const rival = rebuild(stored, { sequence: 2 }, { leaseOwner: "worker-b" });
  await assert.rejects(() => store.apply([putCheckpoint(rival, "worker-b")]), StateConflictError);
  assert.deepEqual(await store.getCheckpoint(SCOPE, T0 + 2), stored);
});

test("a checkpoint write against a terminal run is refused", async () => {
  const { store } = await leasedRun();
  const stored = validRecord();
  await store.apply([putCheckpoint(stored)]);
  await store.apply([
    { kind: "transition-run", runId: "run-1", from: "queued", to: "starting", nowMs: T0 + 2 },
    { kind: "transition-run", runId: "run-1", from: "starting", to: "running", nowMs: T0 + 3 },
    { kind: "transition-run", runId: "run-1", from: "running", to: "publishing", nowMs: T0 + 4 },
    { kind: "transition-run", runId: "run-1", from: "publishing", to: "completed", nowMs: T0 + 5 },
  ]);
  await assert.rejects(
    () => store.apply([putCheckpoint(rebuild(stored, { sequence: 1 }), "worker-a", T0 + 6)]),
    StateConflictError,
  );
});

test("a record claiming a stale generation is refused", async () => {
  // A new generation's run (attempt 1, dispatched through `running`)
  // refuses the previous generation's (attempt 0) checkpoint writer.
  const { store } = await leasedRun({ attempt: 1 });
  await store.apply([
    { kind: "transition-run", runId: "run-1", from: "queued", to: "starting", nowMs: T0 + 1 },
    { kind: "transition-run", runId: "run-1", from: "starting", to: "running", nowMs: T0 + 2 },
  ]);
  const stored = validRecord({ attempt: 1 });
  await store.apply([putCheckpoint(stored)]);
  const stale = validRecord({ attempt: 0 }, { sequence: 2 });
  await assert.rejects(() => store.apply([putCheckpoint(stale)]), StateConflictError);
  assert.deepEqual(await store.getCheckpoint(SCOPE, T0 + 3), stored);
});

test("a record whose head differs from the run's head is refused", async () => {
  const { store } = await leasedRun();
  const stored = validRecord();
  await store.apply([putCheckpoint(stored)]);
  const moved = validRecord({ headSha: "9999999999999" });
  await assert.rejects(() => store.apply([putCheckpoint(moved)]), StateConflictError);
  assert.deepEqual(await store.getCheckpoint(SCOPE, T0 + 2), stored);
  assert.equal(
    await store.getCheckpoint({ ...SCOPE, headSha: "9999999999999" }, T0 + 2),
    null,
  );
});

test("a record naming a different lease owner than the writing lease is a plain error", async () => {
  const { store } = await leasedRun();
  const stored = validRecord();
  await store.apply([putCheckpoint(stored)]);
  await assert.rejects(
    () => store.apply([putCheckpoint(stored, "worker-z")]),
    (error: unknown) => error instanceof Error && !(error instanceof StateConflictError),
  );
  assert.deepEqual(await store.getCheckpoint(SCOPE, T0 + 2), stored);
});

// ── F2. forge-scope binding on the run row (#1854 review) ───────────────

const FORGERY: Array<[string, Mutable, CheckpointScope, string]> = [
  ["platform", { platform: "forgejo" }, { ...SCOPE, platform: "forgejo" }, "platform"],
  ["installationId", { installationId: "654" }, { ...SCOPE, installationId: "654" }, "installation"],
  ["repoFullName", { repoFullName: "evil-corp/repo" }, { ...SCOPE, repoFullName: "evil-corp/repo" }, "repository"],
  ["prNumber", { prNumber: 8 }, { ...SCOPE, prNumber: 8 }, "pull request"],
  ["baseSha", { baseSha: "9999999999999" }, { ...SCOPE, baseSha: "9999999999999" }, "base"],
  ["configFingerprint", { configFingerprint: "0000111122223333" }, SCOPE, "config fingerprint"],
];

test("a live lease cannot checkpoint under a forged forge scope", async () => {
  const { store } = await leasedRun();
  for (const [field, identityOverride, forgedScope, reasonPart] of FORGERY) {
    const forged = validRecord(identityOverride);
    await assert.rejects(
      () => store.apply([putCheckpoint(forged, "worker-a", T0 + 1)]),
      (error: unknown) =>
        error instanceof StateConflictError &&
        error.message === `put-checkpoint: ${reasonPart} does not match the run`,
      field,
    );
    assert.equal(await store.getCheckpoint(forgedScope, T0 + 1), null, field);
  }
  assert.equal(await store.getCheckpoint(SCOPE, T0 + 1), null, "nothing written under the own scope either");
});

/** A run row shaped like a pre-#1854 record: the forge scope / head / base /
 * config fields carry their unbound sentinels, which `validateRun` still
 * accepts so the row loads. */
function legacyRun(overrides: Mutable): RunRecord {
  return {
    runId: "run-1",
    jobId: "job-1",
    kind: "review",
    state: "queued",
    executorIdentity: "local:v1",
    attempt: 0,
    headSha: HEAD_SHA,
    configFingerprint: CONFIG_FP,
    leaseOwner: "",
    leaseExpiresAtMs: 0,
    resultHeadSha: "",
    failureReason: "",
    supersededByJobId: "",
    platform: "github",
    installationId: "987",
    repoFullName: "octo-org/repo",
    prNumber: 7,
    baseSha: BASE_SHA,
    createdAtMs: T0,
    updatedAtMs: T0,
    startedAtMs: 0,
    finishedAtMs: 0,
    ...overrides,
  };
}

test("a run whose forge scope is unbound is refused fail-closed", async () => {
  const unbound = [
    { platform: "" },
    { installationId: "" },
    { repoFullName: "" },
    { prNumber: 0 },
  ];
  for (const overrides of unbound) {
    const store = new InMemoryControlPlaneStore();
    await store.apply([{ kind: "create-run", record: legacyRun(overrides) }]);
    assert.equal(await store.claimRun("run-1", "worker-a", T0, 1_000_000), true);
    await assert.rejects(
      () => store.apply([putCheckpoint(validRecord(), "worker-a", T0 + 1)]),
      (error: unknown) =>
        error instanceof StateConflictError &&
        error.message === "put-checkpoint: forge scope not bound on the run",
      JSON.stringify(overrides),
    );
  }
});

test("a run with an unbound head, base, or config fingerprint is refused", async () => {
  const unbound: Array<[Mutable, string]> = [
    [{ headSha: "" }, "put-checkpoint: head not bound on the run"],
    [{ baseSha: "" }, "put-checkpoint: base not bound on the run"],
    [{ configFingerprint: "" }, "put-checkpoint: config fingerprint not bound on the run"],
  ];
  for (const [overrides, reason] of unbound) {
    const store = new InMemoryControlPlaneStore();
    await store.apply([{ kind: "create-run", record: legacyRun(overrides) }]);
    assert.equal(await store.claimRun("run-1", "worker-a", T0, 1_000_000), true);
    await assert.rejects(
      () => store.apply([putCheckpoint(validRecord(), "worker-a", T0 + 1)]),
      (error: unknown) => error instanceof StateConflictError && error.message === reason,
      reason,
    );
  }
});

// ── G. idempotency / sequence / generation replacement ──────────────────

test("an identical replay of the same sequence is a byte-identical no-op", async () => {
  const { store } = await leasedRun();
  const record = validRecord();
  await store.apply([putCheckpoint(record)]);
  const first = await store.getCheckpoint(SCOPE, T0 + 1);
  await store.apply([putCheckpoint(record, "worker-a", T0 + 2)]);
  const second = await store.getCheckpoint(SCOPE, T0 + 2);
  assert.deepEqual(second, first);
  assert.equal((second as ReviewCheckpointRecord).updatedAtMs, record.updatedAtMs);
  assert.equal(encodeReviewCheckpoint(second as ReviewCheckpointRecord), encodeReviewCheckpoint(record));
});

test("divergent content on the same sequence is a conflict and leaves the stored record", async () => {
  const { store } = await leasedRun();
  const stored = validRecord();
  await store.apply([putCheckpoint(stored)]);
  const divergent = rebuild(stored, {
    outstandingLeads: [{ kind: "unread-file", detail: "A DIVERGENT INVESTIGATION" }],
  });
  await assert.rejects(() => store.apply([putCheckpoint(divergent, "worker-a", T0 + 2)]), StateConflictError);
  assert.deepEqual(await store.getCheckpoint(SCOPE, T0 + 2), stored);
});

test("a higher sequence from the same writer replaces the checkpoint", async () => {
  const { store } = await leasedRun();
  const first = validRecord();
  await store.apply([putCheckpoint(first)]);
  const next = rebuild(first, { sequence: 2, updatedAtMs: T0 + 2 });
  await store.apply([putCheckpoint(next, "worker-a", T0 + 3)]);
  const stored = await store.getCheckpoint(SCOPE, T0 + 3);
  assert.deepEqual(stored, next);
  assert.equal((stored as ReviewCheckpointRecord).sequence, 2);
});

test("a lower sequence can never rewind a newer checkpoint", async () => {
  const { store } = await leasedRun();
  const newer = rebuild(validRecord(), { sequence: 5, updatedAtMs: T0 + 2 });
  await store.apply([putCheckpoint(newer, "worker-a", T0 + 3)]);
  const older = validRecord({}, { sequence: 4 });
  await assert.rejects(() => store.apply([putCheckpoint(older, "worker-a", T0 + 4)]), StateConflictError);
  assert.deepEqual(await store.getCheckpoint(SCOPE, T0 + 5), newer);
});

test("a new writer generation fenced at the same scope head replaces the checkpoint wholesale", async () => {
  const store = new InMemoryControlPlaneStore();
  const a = await leasedRun({ store });
  await a.store.apply([putCheckpoint(rebuild(validRecord(), { sequence: 7 }))]);
  const b = await leasedRun({ store, runId: "run-2", jobId: "job-2", owner: "worker-b" });
  const replacement = validRecord({ runId: "run-2", jobId: "job-2", leaseOwner: "worker-b" });
  await b.store.apply([putCheckpoint(replacement, "worker-b", T0 + 2)]);
  const stored = await b.store.getCheckpoint(SCOPE, T0 + 2);
  assert.deepEqual(stored, replacement);
  assert.equal((stored as ReviewCheckpointRecord).identity.runId, "run-2");
});

// ── H. tenant isolation ─────────────────────────────────────────────────

test("checkpoint reads are isolated per repo, PR, exact head, base, and platform", async () => {
  const { store } = await leasedRun();
  await store.apply([putCheckpoint(validRecord())]);
  assert.notEqual(await store.getCheckpoint(SCOPE, T0 + 1), null);
  const differing: Array<[string, CheckpointScope]> = [
    ["repo", { ...SCOPE, repoFullName: "octo-org/other-repo" }],
    ["prNumber", { ...SCOPE, prNumber: 8 }],
    ["headSha", { ...SCOPE, headSha: "9999999999999" }],
    ["baseSha", { ...SCOPE, baseSha: "9999999999999" }],
    ["platform", { ...SCOPE, platform: "forgejo" }],
  ];
  for (const [label, scope] of differing) {
    assert.equal(await store.getCheckpoint(scope, T0 + 1), null, label);
  }
});

test("a malformed scope throws at the read boundary", async () => {
  const { store } = await leasedRun();
  await assert.rejects(
    () => store.getCheckpoint({ ...SCOPE, prNumber: 0 }, T0 + 1),
    /malformed checkpoint scope/,
  );
});

test("checkpointScopeOf projects the lookup scope from a checkpoint identity", () => {
  assert.deepEqual(checkpointScopeOf(validRecord().identity), SCOPE);
  assert.throws(
    () =>
      checkpointScopeOf({ ...validRecord().identity, prNumber: 0 } as unknown as CheckpointIdentity),
    /malformed checkpoint identity/,
  );
});

test("checkpointIdentityMatches pins the fingerprints a scope key cannot carry", () => {
  const record = validRecord();
  const current = { ...SCOPE, configFingerprint: CONFIG_FP, engineFingerprint: ENGINE_FP };
  assert.equal(checkpointIdentityMatches(record, current), true);
  // A checkpoint written under a different effective config or engine
  // schema shares the scope key but must never be trusted for resume.
  assert.equal(checkpointIdentityMatches(record, { ...current, configFingerprint: "0".repeat(16) }), false);
  assert.equal(checkpointIdentityMatches(record, { ...current, engineFingerprint: "0".repeat(16) }), false);
  assert.equal(checkpointIdentityMatches(record, { ...current, headSha: "9999999999999" }), false);
  assert.equal(checkpointIdentityMatches(record, { ...current, prNumber: 8 }), false);
  // A malformed expectation matches nothing; it never throws.
  assert.equal(checkpointIdentityMatches(record, { ...current, headSha: "not-a-sha" }), false);
});

// ── I. expiry reads and purge ───────────────────────────────────────────

test("a checkpoint reads absent at expiresAtMs and present one ms before", async () => {
  const { store } = await leasedRun();
  const record = validRecord({}, { expiresAtMs: T0 + 100 });
  await store.apply([putCheckpoint(record)]);
  assert.notEqual(await store.getCheckpoint(SCOPE, T0 + 99), null);
  assert.equal(await store.getCheckpoint(SCOPE, T0 + 100), null);
});

test("purgeExpiredCheckpoints removes exactly the expired rows and reports the count", async () => {
  const store = new InMemoryControlPlaneStore();
  const a = await leasedRun({ store });
  await a.store.apply([putCheckpoint(validRecord({}, { expiresAtMs: T0 + 100 }))]);
  const b = await leasedRun({ store, runId: "run-2", jobId: "job-2", prNumber: 8 });
  await b.store.apply([
    putCheckpoint(validRecord({ runId: "run-2", jobId: "job-2", prNumber: 8 }, { expiresAtMs: T0 + 500_000 }), "worker-a", T0 + 2),
  ]);
  assert.equal(await store.purgeExpiredCheckpoints(T0 + 100), 1);
  assert.equal(await store.getCheckpoint(SCOPE, T0 + 101), null);
  assert.notEqual(await store.getCheckpoint({ ...SCOPE, prNumber: 8 }, T0 + 101), null);
  assert.equal(await store.purgeExpiredCheckpoints(T0 + 101), 0);
});

// ── J. terminal cleanup ─────────────────────────────────────────────────

test("a completed transition atomically clears the run's checkpoint", async () => {
  const { store } = await leasedRun();
  await store.apply([putCheckpoint(validRecord())]);
  await store.apply([
    { kind: "transition-run", runId: "run-1", from: "queued", to: "starting", nowMs: T0 + 2 },
    { kind: "transition-run", runId: "run-1", from: "starting", to: "running", nowMs: T0 + 3 },
    { kind: "transition-run", runId: "run-1", from: "running", to: "publishing", nowMs: T0 + 4 },
    { kind: "transition-run", runId: "run-1", from: "publishing", to: "completed", nowMs: T0 + 5 },
  ]);
  assert.equal(await store.getCheckpoint(SCOPE, T0 + 6), null);
});

test("failed, cancelled and superseded transitions each clear the checkpoint", async () => {
  for (const to of ["failed", "cancelled", "superseded"] as const) {
    const { store } = await leasedRun();
    await store.apply([putCheckpoint(validRecord())]);
    await store.apply([
      { kind: "transition-run", runId: "run-1", from: "queued", to, nowMs: T0 + 2 },
    ]);
    assert.equal(await store.getCheckpoint(SCOPE, T0 + 3), null, to);
  }
});

test("a rejected transition (stale `from`) leaves the checkpoint", async () => {
  const { store } = await leasedRun();
  const stored = validRecord();
  await store.apply([putCheckpoint(stored)]);
  await assert.rejects(
    () =>
      store.apply([
        { kind: "transition-run", runId: "run-1", from: "starting", to: "running", nowMs: T0 + 2 },
      ]),
    StateConflictError,
  );
  assert.deepEqual(await store.getCheckpoint(SCOPE, T0 + 3), stored);
});

test("terminal cleanup of one run never clears another run's checkpoint at a different scope", async () => {
  const store = new InMemoryControlPlaneStore();
  const a = await leasedRun({ store });
  await a.store.apply([putCheckpoint(validRecord())]);
  const b = await leasedRun({ store, runId: "run-2", jobId: "job-2", prNumber: 8 });
  const recordB = validRecord({ runId: "run-2", jobId: "job-2", prNumber: 8 });
  await b.store.apply([putCheckpoint(recordB, "worker-a", T0 + 2)]);
  await store.apply([
    { kind: "transition-run", runId: "run-1", from: "queued", to: "failed", nowMs: T0 + 3 },
  ]);
  assert.equal(await store.getCheckpoint(SCOPE, T0 + 4), null);
  assert.deepEqual(await store.getCheckpoint({ ...SCOPE, prNumber: 8 }, T0 + 4), recordB);
});

// ── K. export / seed ────────────────────────────────────────────────────

test("exportState checkpoints round-trip through seedControlPlaneStore", async () => {
  const { store } = await leasedRun();
  const record = validRecord();
  await store.apply([putCheckpoint(record)]);
  const exported = await store.exportState();
  assert.equal(exported.checkpoints?.length, 1);
  const seeded = seedControlPlaneStore(exported);
  assert.deepEqual(await seeded.getCheckpoint(SCOPE, T0 + 1), record);
  assert.deepEqual((await seeded.exportState()).checkpoints, exported.checkpoints);
});

test("a seed export missing checkpoints loads empty", async () => {
  const { store } = await leasedRun();
  await store.apply([putCheckpoint(validRecord())]);
  const exported = await store.exportState();
  const clone: Mutable = { ...exported };
  delete clone["checkpoints"];
  const seeded = seedControlPlaneStore(clone);
  assert.equal((await seeded.exportState()).checkpoints?.length, 0);
  assert.equal(await seeded.getCheckpoint(SCOPE, T0 + 1), null);
});

test("a seed export with a duplicate scope key or a malformed checkpoint throws", async () => {
  const { store } = await leasedRun();
  const record = validRecord();
  await store.apply([putCheckpoint(record)]);
  const exported = await store.exportState();
  assert.throws(
    () => seedControlPlaneStore({ ...exported, checkpoints: [record, record] }),
    /duplicate checkpoint scope/,
  );
  assert.throws(
    () => seedControlPlaneStore({ ...exported, checkpoints: [{ bogus: true }] }),
    /malformed checkpoint/,
  );
});

test("an expired-but-unpurged checkpoint is still included in the export", async () => {
  const { store } = await leasedRun();
  await store.apply([putCheckpoint(validRecord({}, { expiresAtMs: T0 + 100 }))]);
  const exported = await store.exportState();
  assert.equal(exported.checkpoints?.length, 1);
  assert.equal((exported.checkpoints as readonly ReviewCheckpointRecord[])[0]?.expiresAtMs, T0 + 100);
});
