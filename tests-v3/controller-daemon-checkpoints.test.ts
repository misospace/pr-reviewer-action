/** #1855 checkpoint recovery in the controller daemon: the worker's
 * turn-boundary progress records are forwarded into the #1854 store
 * under the daemon's own lease, the captured record rides the NEXT
 * attempt's envelope, everything is off by default (no envelope field,
 * no progress reads, no store writes), a progress file describing a
 * foreign execution is never applied, and a restarted daemon still
 * resumes from the orphaned run's stored checkpoint. */

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  InMemoryControlPlaneStore,
  type ControlPlaneStore,
  type ReviewCheckpointRecord,
  type StateMutation,
} from "../src/state/index.js";
import type { CanonicalForgeEvent } from "../src/events/types.js";
import type { InstanceConfig } from "../src/config/instance-config.js";
import type { MirrorCache, WorkspaceHandle } from "../src/acquisition/index.js";
import {
  validateExecutionRequest,
  type ExecutionRequest,
  type ExecutionResult,
  type ExecutionStatusReport,
  type Executor,
} from "../src/executor/index.js";
import type { ReviewJob } from "../src/jobs/types.js";
import {
  executionCheckpointProgressPath,
  startControllerDaemon,
  type ControllerDaemon,
  type ControllerDaemonOptions,
} from "../src/controller/index.js";
import {
  captureLoopCheckpoint,
  ENGINE_CHECKPOINT_FINGERPRINT,
} from "../src/engine/resume.js";

const HEAD = "aa11bb22cc33dd44ee55ff667788990001122334";
const NEW_HEAD = "bb22cc33dd44ee55ff6600778899aabbccddeeff";
const BASE = "dd44ee55ff66aa77bb88cc99001122334455667788";
const CONFIG_FINGERPRINT = "abcdef12";

function instanceConfig(): InstanceConfig {
  return {
    version: 1,
    unknownProfilePolicy: "reject",
    forges: [],
    modelProfiles: [
      {
        name: "m",
        endpoint: "https://model.invalid/v1",
        apiFormat: "openai",
        credential: "m-cred",
        model: "daemon-test-model",
        contextTokens: null,
        pricing: null,
      },
    ],
    defaultModelProfile: "m",
    executorProfiles: [
      {
        name: "default",
        kind: "local",
        maxReviews: null,
        local: { command: "/bin/true", args: [] },
        oci: null,
        kubernetes: null,
      },
    ],
    defaultExecutorProfile: "default",
    evidenceProfiles: [],
    defaultEvidenceProfile: null,
    namespacePolicies: [],
    adoption: {
      mode: "all_allowed",
      allowlist: [],
      denylist: [],
      discoveredDefault: "adopt",
    },
    reviewerDefaults: {},
    allowRepoPolicyOverrides: false,
    reviewDeliveryMode: "sticky_comment",
    queue: { maxConcurrentReviews: 2 },
    storage: { statePath: null, workspaceCachePath: null },
  } as InstanceConfig;
}

function event(overrides: Partial<CanonicalForgeEvent> = {}): CanonicalForgeEvent {
  return {
    platform: "github",
    source: "webhook",
    kind: "synchronize",
    installationId: "12345",
    repoFullName: "owner/repo",
    prNumber: 7,
    prId: 4242,
    headSha: HEAD,
    baseSha: BASE,
    draft: false,
    fork: false,
    labelName: "",
    actor: "contributor",
    eventReference: "",
    deliveryDigest: "",
    ...overrides,
  };
}

/** The job identity every intake mints here: a checkpoint-able config
 * fingerprint (the default resolver mints "" — not checkpoint-able). */
async function resolveEventIdentity(): Promise<{
  readonly configFingerprint: string;
  readonly adoptionEpoch: string;
}> {
  return { configFingerprint: CONFIG_FINGERPRINT, adoptionEpoch: "3" };
}

/** A scripted executor: writes the envelope, offers an `onStart` hook
 * (the test's stand-in for the worker's checkpoint progress writer),
 * settles per `settleFor`, or hangs until `fail`/abort. */
class ScriptedExecution implements Executor {
  readonly started: ExecutionRequest[] = [];
  onStart: ((request: ExecutionRequest) => void) | null = null;
  settleFor: (request: ExecutionRequest) => boolean = () => true;
  private readonly pending = new Map<string, (result: ExecutionResult) => void>();
  private readonly settled = new Map<string, ExecutionResult>();
  private readonly pollers: NodeJS.Timeout[] = [];

  async start(request: ExecutionRequest, signal: AbortSignal): Promise<{
    observe: () => Promise<ExecutionStatusReport>;
    cancel: () => Promise<void>;
    collect: () => Promise<ExecutionResult>;
  }> {
    this.started.push(request);
    mkdirSync(request.runDir, { recursive: true });
    writeFileSync(request.requestPath, JSON.stringify(request), "utf8");
    this.onStart?.(request);
    if (this.settleFor(request)) this.complete(request);
    const done = new Promise<ExecutionResult>((resolve) => {
      this.pending.set(request.runId, resolve);
      const check = setInterval(() => {
        if (signal.aborted) {
          clearInterval(check);
          this.settleResult(request, {
            status: "cancelled",
            runId: request.runId,
            jobId: request.jobId,
            resultHeadSha: "",
            failureCategory: "",
            failureMessage: "",
            resultArtifactPath: "",
            diagnostics: "",
            artifactPaths: [],
            resourceMs: 0,
            observedAtMs: Date.now(),
          });
        } else if (this.settled.has(request.runId)) {
          clearInterval(check);
          resolve(this.settled.get(request.runId)!);
        }
      }, 5);
      this.pollers.push(check);
    });
    return {
      observe: async (): Promise<ExecutionStatusReport> => ({
        phase: this.settled.has(request.runId) || signal.aborted ? "terminal" : "running",
        status: this.settled.has(request.runId) ? "completed" : "",
        observedAtMs: Date.now(),
      }),
      cancel: async () => undefined,
      collect: () => done,
    };
  }

  /** Retryable infrastructure failure for one started attempt. */
  fail(request: ExecutionRequest, message = "worker boom"): void {
    const result: ExecutionResult = {
      status: "failed",
      runId: request.runId,
      jobId: request.jobId,
      resultHeadSha: "",
      failureCategory: "worker_error",
      failureMessage: message,
      resultArtifactPath: "",
      diagnostics: "",
      artifactPaths: [],
      resourceMs: 5,
      observedAtMs: Date.now(),
    };
    writeFileSync(request.resultPath, JSON.stringify(result), "utf8");
    this.settleResult(request, result);
  }

  complete(request: ExecutionRequest): void {
    const reviewPath = join(request.runDir, "review.json");
    writeFileSync(
      reviewPath,
      JSON.stringify({ verdict: "issues", summary: "a fake finding", headSha: request.headSha }),
      "utf8",
    );
    const result: ExecutionResult = {
      status: "completed",
      runId: request.runId,
      jobId: request.jobId,
      resultHeadSha: request.headSha,
      failureCategory: "",
      failureMessage: "",
      resultArtifactPath: reviewPath,
      diagnostics: "",
      artifactPaths: [],
      resourceMs: 5,
      observedAtMs: Date.now(),
    };
    writeFileSync(request.resultPath, JSON.stringify(result), "utf8");
    this.settleResult(request, result);
  }

  private settleResult(request: ExecutionRequest, result: ExecutionResult): void {
    this.settled.set(request.runId, result);
    this.pending.get(request.runId)?.(result);
  }

  async reconcile(): Promise<{ readonly kind: "none" }> {
    return { kind: "none" };
  }

  async cancel(): Promise<{ readonly kind: "terminated" }> {
    return { kind: "terminated" };
  }

  dispose(): void {
    for (const timer of this.pollers.splice(0)) clearInterval(timer);
  }
}

interface Harness {
  readonly controlPlane: ControlPlaneStore;
  readonly forgePublishes: Array<{ job: ReviewJob; resultPayload: string }>;
  readonly dirs: { durableStateDir: string; runsRoot: string; workspaceCacheRoot: string };
  /** The PR head the forge reports, mutable so a test can move the head
   * between attempts (the publication gate reads it per publish). */
  readonly head: { sha: string };
  readonly fake: ScriptedExecution;
  daemon: ControllerDaemon;
}

async function start(overrides: {
  controlPlane?: ControlPlaneStore;
  dirs?: Harness["dirs"];
  fake?: ScriptedExecution;
  settleFor?: (request: ExecutionRequest) => boolean;
  checkpointRecovery?: ControllerDaemonOptions["checkpointRecovery"];
  fork?: boolean;
  maxAttempts?: number;
} = {}): Promise<Harness> {
  const dirs = overrides.dirs ?? {
    durableStateDir: mkdtempSync(join(tmpdir(), "prv-cp-state-")),
    runsRoot: mkdtempSync(join(tmpdir(), "prv-cp-runs-")),
    workspaceCacheRoot: mkdtempSync(join(tmpdir(), "prv-cp-cache-")),
  };
  const controlPlane = overrides.controlPlane ?? new InMemoryControlPlaneStore();
  const forgePublishes: Array<{ job: ReviewJob; resultPayload: string }> = [];
  const fake = overrides.fake ?? new ScriptedExecution();
  if (overrides.settleFor !== undefined) fake.settleFor = overrides.settleFor;
  const head = { sha: HEAD };
  const daemon = await startControllerDaemon({
    instance: instanceConfig(),
    controlPlane,
    durableStateDir: dirs.durableStateDir,
    runsRoot: dirs.runsRoot,
    workspaceCacheRoot: dirs.workspaceCacheRoot,
    forge: {
      mirrorFor: async () => ({ ensureMirror: async () => undefined }) as unknown as MirrorCache,
      currentHeadSha: async () => head.sha,
      readPrIdentity: async () => ({
        headSha: head.sha,
        prId: 4242,
        baseSha: BASE,
        fork: overrides.fork === true,
      }),
      publish: async (input) => {
        forgePublishes.push({ job: input.job, resultPayload: input.resultPayload });
        return { publicationId: "github-comment:99" };
      },
    },
    resolveProfiles: async () => ({ executor: "default", model: "m", evidence: "" }),
    credentialRefs: async () => [],
    resolveEventIdentity,
    createWorkspace: async (): Promise<WorkspaceHandle> => ({
      info: {
        rootPath: "/srv/workspace-fake",
        headSha: head.sha,
        mergeBaseSha: BASE,
        platform: "github",
        repoFullName: "owner/repo",
        createdAtMs: 1000,
      },
      close: async () => undefined,
    }),
    executors: { local: () => fake },
    tickIntervalMs: 50,
    settleWindowMs: 0,
    leaseTtlMs: 5_000,
    retryBaseMs: 100,
    ...(overrides.checkpointRecovery !== undefined
      ? { checkpointRecovery: overrides.checkpointRecovery }
      : {}),
    ...(overrides.maxAttempts !== undefined ? { maxAttempts: overrides.maxAttempts } : {}),
  });
  return { controlPlane, forgePublishes, dirs, head, fake, daemon };
}

function cleanup(h: Pick<Harness, "dirs">): void {
  for (const dir of Object.values(h.dirs)) rmSync(dir, { recursive: true, force: true });
}

async function settleFor(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, budgetMs = 15_000): Promise<void> {
  const deadline = Date.now() + budgetMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      assert.ok(predicate(), "waitFor: condition not reached within budget");
      return;
    }
    await settleFor(20);
  }
}

/** The store read the #1854 scope key resolves for this harness's PR. */
function storedCheckpoint(store: ControlPlaneStore): Promise<ReviewCheckpointRecord | null> {
  return store.getCheckpoint(
    {
      platform: "github",
      installationId: "12345",
      repoFullName: "owner/repo",
      prNumber: 7,
      headSha: HEAD,
      baseSha: BASE,
    },
    Date.now(),
  );
}

async function waitForStored(
  store: ControlPlaneStore,
  budgetMs = 12_000,
): Promise<ReviewCheckpointRecord | null> {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    const record = await storedCheckpoint(store);
    if (record !== null) return record;
    if (Date.now() > deadline) return null;
    await settleFor(50);
  }
}

/** The record the real worker would stamp from the envelope context —
 * the same mapping `worker-main` performs. */
function stampCheckpointRecord(
  request: ExecutionRequest,
  runIdOverride?: string,
): ReviewCheckpointRecord {
  const cp = request.checkpoint;
  assert.ok(cp, "the envelope must carry the checkpoint context to stamp from");
  const record = captureLoopCheckpoint(
    {
      platform: request.platform,
      installationId: cp.installationId,
      repoFullName: request.repoFullName,
      prNumber: request.prNumber,
      headSha: request.headSha,
      baseSha: request.baseSha,
      configFingerprint: cp.configFingerprint,
      engineFingerprint: ENGINE_CHECKPOINT_FINGERPRINT,
      jobId: request.jobId,
      runId: runIdOverride ?? request.runId,
      attempt: request.attempt,
      leaseOwner: cp.leaseOwner,
      route: "review",
      model: request.modelSelection.modelId,
      wire: request.modelSelection.apiFormat === "anthropic" ? "messages" : "chat-completions",
      ttlMs: cp.ttlMs,
    },
    { rounds: 1, toolCallsConsumed: 2, maxToolCalls: 10, maxRounds: 5, executed: [] },
    [],
    null,
    Date.now(),
  );
  assert.notEqual(record, null);
  return record!;
}

/** A store wrapper that records every `put-checkpoint` mutation while
 * delegating everything else to a real in-memory store. */
function recordingStore(): {
  readonly store: ControlPlaneStore;
  readonly checkpointWrites: StateMutation[];
} {
  const inner = new InMemoryControlPlaneStore();
  const checkpointWrites: StateMutation[] = [];
  const store = new Proxy(inner, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value === "function") {
        return (...args: unknown[]) => {
          if (property === "apply") {
            for (const mutation of args[0] as readonly StateMutation[]) {
              if (mutation.kind === "put-checkpoint") checkpointWrites.push(mutation);
            }
          }
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return value;
    },
  });
  return { store, checkpointWrites };
}

test("enabled: progress records are forwarded under the daemon lease and the next attempt's envelope carries the resume", async (t) => {
  const h = await start({
    checkpointRecovery: { enabled: true, pollMs: 1_000 },
    settleFor: (request) => request.attempt > 1,
  });
  t.after(() => {
    h.fake.dispose();
    void h.daemon.stop().catch(() => undefined);
    cleanup(h);
  });
  let attemptOneRecord: ReviewCheckpointRecord | null = null;
  h.fake.onStart = (request) => {
    if (request.attempt !== 1) return;
    attemptOneRecord = stampCheckpointRecord(request);
    writeFileSync(request.checkpoint!.progressPath, JSON.stringify(attemptOneRecord), "utf8");
  };
  assert.equal(await h.daemon.ingest(event()), "scheduled");
  await waitFor(() => h.fake.started.length >= 1);
  const first = h.fake.started[0]!;
  assert.ok(first.checkpoint, "the enabled daemon attaches the checkpoint context");
  assert.equal(first.checkpoint.installationId, "12345");
  assert.equal(first.checkpoint.configFingerprint, CONFIG_FINGERPRINT);
  assert.equal(first.checkpoint.ttlMs, 21_600_000);
  assert.equal(first.checkpoint.resumeCheckpoint, undefined);
  assert.equal(
    first.checkpoint.progressPath,
    executionCheckpointProgressPath(h.dirs.runsRoot, first.jobId, 1),
  );
  // The envelope round-trips through JSON exactly (the executors
  // serialize it; the worker revalidates what it reads).
  assert.deepEqual(
    validateExecutionRequest(JSON.parse(readFileSync(first.requestPath, "utf8"))),
    first,
  );
  // Live forwarding: the record lands in the store under the run's lease.
  const forwarded = await waitForStored(h.controlPlane);
  assert.notEqual(forwarded, null);
  assert.equal(forwarded!.identity.runId, first.runId);
  assert.equal(forwarded!.identity.jobId, first.jobId);
  assert.equal(forwarded!.identity.leaseOwner, first.checkpoint.leaseOwner);
  // Attempt 1 fails retryably; the queue re-dispatches; the NEXT
  // envelope carries the captured record as its resume.
  h.fake.fail(first);
  await waitFor(() => h.fake.started.length >= 2);
  const second = h.fake.started[1]!;
  assert.equal(second.attempt, 2);
  assert.deepEqual(second.checkpoint?.resumeCheckpoint, forwarded);
  assert.equal(second.jobId, first.jobId);
  // The store copy was purged by attempt 1's terminal transition; the
  // daemon's handoff — not the store — carried it across.
  assert.equal(await storedCheckpoint(h.controlPlane), null);
  await waitFor(() => h.forgePublishes.length >= 1);
  assert.equal(h.forgePublishes.length, 1, "the resumed attempt published exactly once");
});

test("disabled by default: no envelope field, no progress reads, no store writes", async (t) => {
  const { store, checkpointWrites } = recordingStore();
  const h = await start({ controlPlane: store });
  t.after(() => {
    h.fake.dispose();
    void h.daemon.stop().catch(() => undefined);
    cleanup(h);
  });
  h.fake.onStart = (request) => {
    // Even a PUBLISHED progress file changes nothing while disabled:
    // the daemon never reads the path and never touches the store.
    const progressPath = executionCheckpointProgressPath(
      h.dirs.runsRoot,
      request.jobId,
      request.attempt,
    );
    mkdirSync(join(progressPath, ".."), { recursive: true });
    const forged = stampCheckpointRecord({
      ...request,
      checkpoint: {
        leaseOwner: "whoever",
        configFingerprint: CONFIG_FINGERPRINT,
        installationId: "12345",
        ttlMs: 600_000,
        progressPath,
      },
    } as ExecutionRequest);
    writeFileSync(progressPath, JSON.stringify(forged), "utf8");
  };
  assert.equal(await h.daemon.ingest(event()), "scheduled");
  await waitFor(() => h.forgePublishes.length >= 1);
  const first = h.fake.started[0]!;
  assert.equal(first.checkpoint, undefined);
  // Longer than any forwarding cadence the enabled path could run on.
  await settleFor(1_500);
  assert.deepEqual(checkpointWrites, []);
  assert.equal(await storedCheckpoint(store), null);
});

test("a progress file describing a foreign execution is never applied", async (t) => {
  const { store, checkpointWrites } = recordingStore();
  const h = await start({
    controlPlane: store,
    checkpointRecovery: { enabled: true, pollMs: 1_000 },
    settleFor: () => false,
  });
  t.after(() => {
    h.fake.dispose();
    h.daemon.abandon();
    cleanup(h);
  });
  h.fake.onStart = (request) => {
    const forged = stampCheckpointRecord(request, "totally-other-run");
    writeFileSync(request.checkpoint!.progressPath, JSON.stringify(forged), "utf8");
  };
  assert.equal(await h.daemon.ingest(event()), "scheduled");
  await waitFor(() => h.fake.started.length >= 1);
  assert.ok(h.fake.started[0]!.checkpoint, "the context is attached when enabled");
  // Several forwarding passes over a file that names another execution.
  await settleFor(3_500);
  assert.deepEqual(checkpointWrites, []);
  assert.equal(await storedCheckpoint(store), null);
});

test("an oversized progress file is ignored by the bounded read (never decoded, never forwarded)", async (t) => {
  const { store, checkpointWrites } = recordingStore();
  const h = await start({
    controlPlane: store,
    checkpointRecovery: { enabled: true, pollMs: 1_000 },
    settleFor: () => false,
  });
  t.after(() => {
    h.fake.dispose();
    h.daemon.abandon();
    cleanup(h);
  });
  h.fake.onStart = (request) => {
    // A valid record padded past the read cap: the guard rejects it on
    // size before it is ever parsed, so nothing is forwarded.
    const record = stampCheckpointRecord(request);
    writeFileSync(request.checkpoint!.progressPath, `${JSON.stringify(record)}${" ".repeat(90_000)}`, "utf8");
  };
  assert.equal(await h.daemon.ingest(event()), "scheduled");
  await waitFor(() => h.fake.started.length >= 1);
  assert.ok(h.fake.started[0]!.checkpoint, "the context is attached when enabled");
  await settleFor(3_500);
  assert.deepEqual(checkpointWrites, []);
  assert.equal(await storedCheckpoint(store), null);
});

test("a progress path that is not a regular file is ignored (no hang, no forward)", async (t) => {
  const { store, checkpointWrites } = recordingStore();
  const h = await start({
    controlPlane: store,
    checkpointRecovery: { enabled: true, pollMs: 1_000 },
    settleFor: () => false,
  });
  t.after(() => {
    h.fake.dispose();
    h.daemon.abandon();
    cleanup(h);
  });
  h.fake.onStart = (request) => {
    mkdirSync(request.checkpoint!.progressPath, { recursive: true });
  };
  assert.equal(await h.daemon.ingest(event()), "scheduled");
  await waitFor(() => h.fake.started.length >= 1);
  assert.ok(h.fake.started[0]!.checkpoint, "the context is attached when enabled");
  await settleFor(3_500);
  assert.deepEqual(checkpointWrites, []);
  assert.equal(await storedCheckpoint(store), null);
});

test("a symlink planted at the progress path is refused, never followed", async (t) => {
  const { store, checkpointWrites } = recordingStore();
  const h = await start({
    controlPlane: store,
    checkpointRecovery: { enabled: true, pollMs: 1_000 },
    settleFor: () => false,
  });
  const outside = mkdtempSync(join(tmpdir(), "prv-cp-outside-"));
  t.after(() => {
    h.fake.dispose();
    h.daemon.abandon();
    cleanup(h);
    rmSync(outside, { recursive: true, force: true });
  });
  h.fake.onStart = (request) => {
    // A VALID record parked OUTSIDE the run directory, reached through a
    // symlink at the worker-controlled progress name: a following open
    // would read and forward it.
    const victim = join(outside, "checkpoint.json");
    writeFileSync(victim, JSON.stringify(stampCheckpointRecord(request)), "utf8");
    symlinkSync(victim, request.checkpoint!.progressPath);
  };
  assert.equal(await h.daemon.ingest(event()), "scheduled");
  await waitFor(() => h.fake.started.length >= 1);
  assert.ok(h.fake.started[0]!.checkpoint, "the context is attached when enabled");
  await settleFor(3_500);
  assert.deepEqual(checkpointWrites, []);
  assert.equal(await storedCheckpoint(store), null);
});

test("a FIFO at the progress path cannot hang the forwarding poll", async (t) => {
  const { store, checkpointWrites } = recordingStore();
  const h = await start({
    controlPlane: store,
    checkpointRecovery: { enabled: true, pollMs: 1_000 },
    settleFor: () => false,
  });
  t.after(() => {
    h.fake.dispose();
    h.daemon.abandon();
    cleanup(h);
  });
  h.fake.onStart = (request) => {
    // A FIFO with no writer: a blocking open would park the poll forever;
    // the nonblocking read refuses it as not-a-regular-file.
    execFileSync("mkfifo", [request.checkpoint!.progressPath], { stdio: "ignore" });
  };
  assert.equal(await h.daemon.ingest(event()), "scheduled");
  await waitFor(() => h.fake.started.length >= 1);
  assert.ok(h.fake.started[0]!.checkpoint, "the context is attached when enabled");
  // Several forwarding passes complete WITHOUT hanging on the FIFO.
  await settleFor(3_500);
  assert.deepEqual(checkpointWrites, []);
  assert.equal(await storedCheckpoint(store), null);
});

test("a restarted daemon resumes the next attempt from the orphaned run's stored checkpoint", async (t) => {
  const h = await start({
    checkpointRecovery: { enabled: true, pollMs: 1_000 },
    settleFor: () => false,
  });
  h.fake.onStart = (request) => {
    if (request.attempt !== 1) return;
    const record = stampCheckpointRecord(request);
    writeFileSync(request.checkpoint!.progressPath, JSON.stringify(record), "utf8");
  };
  assert.equal(await h.daemon.ingest(event()), "scheduled");
  await waitFor(() => h.fake.started.length >= 1);
  const forwarded = await waitForStored(h.controlPlane);
  assert.notEqual(forwarded, null, "attempt 1's checkpoint reached the store pre-crash");
  // The daemon "crashes" (no drain, no flush of in-memory state).
  h.daemon.abandon();

  // A fresh daemon over the SAME durable state: its handoff map is
  // empty, so the resume must come from the still-stored checkpoint.
  const secondFake = new ScriptedExecution();
  const h2 = await start({
    controlPlane: h.controlPlane,
    dirs: h.dirs,
    fake: secondFake,
    checkpointRecovery: { enabled: true, pollMs: 1_000 },
  });
  t.after(() => {
    h.fake.dispose();
    secondFake.dispose();
    h2.daemon.abandon();
    cleanup(h);
  });
  // The queue lease must expire before the orphaned record is
  // re-dispatched (harness lease ttl is 5s).
  await waitFor(() => secondFake.started.length >= 1, 25_000);
  const second = secondFake.started[0]!;
  assert.equal(second.jobId, forwarded!.identity.jobId);
  assert.equal(second.attempt, 2);
  assert.deepEqual(second.checkpoint?.resumeCheckpoint, forwarded);
  // Once the reconcile mirrors the orphaned run terminal, the store
  // copy is purged — the capture already happened at envelope time.
  const deadline = Date.now() + 15_000;
  for (;;) {
    if (await storedCheckpoint(h.controlPlane) === null) break;
    if (Date.now() > deadline) assert.fail("the terminal mirror never purged the store copy");
    await settleFor(50);
  }
  await waitFor(() => h2.forgePublishes.length >= 1);
});

/** Bounded wait for the store copy to be GONE (a terminal transition
 * purges it by run id; the mirror rides the daemon's 50ms tick). */
async function waitForPurged(
  store: ControlPlaneStore,
  budgetMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    if (await storedCheckpoint(store) === null) return;
    if (Date.now() > deadline) {
      assert.fail("the terminal mirror never purged the store copy");
    }
    await settleFor(50);
  }
}

test("a fork job never receives the checkpoint context, even when recovery is enabled", async (t) => {
  const { store, checkpointWrites } = recordingStore();
  const h = await start({
    controlPlane: store,
    checkpointRecovery: { enabled: true, pollMs: 1_000 },
    fork: true,
  });
  t.after(() => {
    h.fake.dispose();
    void h.daemon.stop().catch(() => undefined);
    cleanup(h);
  });
  assert.equal(await h.daemon.ingest(event({ fork: true })), "scheduled");
  await waitFor(() => h.forgePublishes.length >= 1);
  const first = h.fake.started[0]!;
  // The fork carve-out is the eligibility gate itself: no context, so
  // the worker has nothing to stamp and the forwarder has nothing to read.
  assert.equal(first.checkpoint, undefined);
  // Longer than any forwarding cadence the enabled path could run on.
  await settleFor(1_500);
  assert.deepEqual(checkpointWrites, []);
  assert.equal(await storedCheckpoint(store), null);
});

test("a checkpoint captured at one head is never resumed across a changed head", async (t) => {
  const h = await start({
    checkpointRecovery: { enabled: true, pollMs: 1_000 },
    // The new-head generation completes; the old-head attempt hangs
    // until the head change fails it.
    settleFor: (request) => request.headSha === NEW_HEAD,
  });
  t.after(() => {
    h.fake.dispose();
    void h.daemon.stop().catch(() => undefined);
    cleanup(h);
  });
  h.fake.onStart = (request) => {
    if (request.headSha !== HEAD) return;
    const record = stampCheckpointRecord(request);
    writeFileSync(request.checkpoint!.progressPath, JSON.stringify(record), "utf8");
  };
  assert.equal(await h.daemon.ingest(event()), "scheduled");
  await waitFor(() => h.fake.started.length >= 1);
  const first = h.fake.started[0]!;
  const forwarded = await waitForStored(h.controlPlane);
  assert.notEqual(forwarded, null, "the old-head checkpoint reached the store");
  // The head moves before the queue can re-dispatch attempt 2: the new
  // generation supersedes the failing one (expected), and ITS envelope
  // must not inherit the old head's record.
  h.fake.fail(first);
  h.head.sha = NEW_HEAD;
  assert.equal(await h.daemon.ingest(event({ headSha: NEW_HEAD })), "scheduled");
  await waitFor(() => h.fake.started.length >= 2);
  const second = h.fake.started.find((request) => request.headSha === NEW_HEAD)!;
  assert.ok(second, "the new-head generation dispatched");
  assert.notEqual(second.jobId, first.jobId);
  assert.ok(second.checkpoint, "the new-head job is itself checkpoint-eligible");
  assert.equal(
    second.checkpoint.resumeCheckpoint,
    undefined,
    "a checkpoint captured at another head is never offered as a resume",
  );
  await waitFor(() => h.forgePublishes.length >= 1);
  assert.equal(
    await storedCheckpoint(h.controlPlane),
    null,
    "the old-head scope holds nothing resumable once its run mirrors terminal",
  );
});

test("terminal failure at the attempt limit purges the resumable state (no indefinite parking)", async (t) => {
  const h = await start({
    checkpointRecovery: { enabled: true, pollMs: 1_000 },
    settleFor: () => false,
    maxAttempts: 1,
  });
  t.after(() => {
    h.fake.dispose();
    void h.daemon.stop().catch(() => undefined);
    cleanup(h);
  });
  h.fake.onStart = (request) => {
    if (request.attempt !== 1) return;
    const record = stampCheckpointRecord(request);
    writeFileSync(request.checkpoint!.progressPath, JSON.stringify(record), "utf8");
  };
  assert.equal(await h.daemon.ingest(event()), "scheduled");
  await waitFor(() => h.fake.started.length >= 1);
  const first = h.fake.started[0]!;
  const forwarded = await waitForStored(h.controlPlane);
  assert.notEqual(forwarded, null, "attempt 1's checkpoint reached the store");
  h.fake.fail(first);
  // attempt >= maxAttempts is a TERMINAL failed settle (no requeue), and
  // the terminal mirror purges the stored checkpoint with it.
  await waitForPurged(h.controlPlane);
  // Comfortably past any retry backoff the failed settle could have armed.
  await settleFor(1_000);
  assert.equal(h.fake.started.length, 1, "the attempt limit is terminal, not a park");
  assert.equal(h.forgePublishes.length, 0);
});

test("a superseded attempt's forwarded checkpoint is not resurrected for the newer head", async (t) => {
  const h = await start({
    checkpointRecovery: { enabled: true, pollMs: 1_000 },
    // The old-head attempt hangs until the new head cancels it; the
    // new-head generation completes.
    settleFor: (request) => request.headSha === NEW_HEAD,
  });
  t.after(() => {
    h.fake.dispose();
    void h.daemon.stop().catch(() => undefined);
    cleanup(h);
  });
  h.fake.onStart = (request) => {
    if (request.headSha !== HEAD) return;
    const record = stampCheckpointRecord(request);
    writeFileSync(request.checkpoint!.progressPath, JSON.stringify(record), "utf8");
  };
  assert.equal(await h.daemon.ingest(event()), "scheduled");
  await waitFor(() => h.fake.started.length >= 1);
  const forwarded = await waitForStored(h.controlPlane);
  assert.notEqual(forwarded, null, "the running attempt's checkpoint reached the store");
  // A newer head arrives mid-flight: the queue aborts the live attempt
  // (cancelled-by-supersession) and schedules the new generation.
  h.head.sha = NEW_HEAD;
  assert.equal(await h.daemon.ingest(event({ headSha: NEW_HEAD })), "scheduled");
  await waitFor(() => h.fake.started.length >= 2);
  const second = h.fake.started.find((request) => request.headSha === NEW_HEAD)!;
  assert.ok(second, "the new-head generation dispatched");
  assert.ok(second.checkpoint);
  assert.equal(
    second.checkpoint.resumeCheckpoint,
    undefined,
    "a cancelled attempt's forwarded record is never a resume for the superseding head",
  );
  // The cancelled attempt's run mirrors terminal, and its scope purges.
  await waitForPurged(h.controlPlane);
  await waitFor(() => h.forgePublishes.length >= 1);
});
