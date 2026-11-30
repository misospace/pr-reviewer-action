/** Durable review-queue controller (#731): dedupe/coalesce, supersession
 * (queued and running), settle-window dispatch, crash recovery, lease
 * expiry cycles, the publication supersession gate, publish retry without
 * executor rerun, bounded backoff, heartbeat, shutdown drain/cancel,
 * concurrency, scope caps, and round-robin fairness — all driven by a
 * fake clock and a controllable deferred executor. */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";

import {
  InMemoryQueueStore,
  JsonFileQueueStore,
  isOperatorCancellation,
  ReviewQueueController,
  newJobRecord,
  type ExecutionOutcome,
  type JobExecutor,
  type JobPublisher,
  type JobRecord,
  type PublishDisposition,
  type QueueSnapshot,
  type QueueStore,
  type SchedulerOptions,
} from "../src/queue/index.js";
import type { ReviewJob } from "../src/jobs/types.js";

// ── in-file harness ─────────────────────────────────────────────────────

/** A fully-populated immutable ReviewJob with the given jobId. */
function makeJob(jobId: string, overrides: Partial<ReviewJob> = {}): ReviewJob {
  return Object.freeze({
    jobId,
    kind: "review",
    trigger: "webhook",
    reason: "synchronize",
    platform: "github",
    installationId: "12345",
    repoFullName: "owner/repo",
    prNumber: 7,
    prId: 4242,
    headSha: "aa11bb22cc33dd44ee55ff667788990001122334",
    baseSha: "dd44ee55ff66aa77bb88cc99001122334455667788",
    configFingerprint: "",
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

const HEAD_SHA = "aa11bb22cc33dd44ee55ff667788990001122334";

const DONE: ExecutionOutcome = Object.freeze({
  status: "completed",
  resultHeadSha: HEAD_SHA,
  failureCategory: "",
});
const CANCELLED: ExecutionOutcome = Object.freeze({
  status: "cancelled",
  resultHeadSha: "",
  failureCategory: "",
});
const FAILED: ExecutionOutcome = Object.freeze({
  status: "failed",
  resultHeadSha: "",
  failureCategory: "",
});

/** One recorded executor invocation with a manually settled deferred. */
interface Invocation {
  readonly record: JobRecord;
  readonly signal: AbortSignal;
  settle(outcome: ExecutionOutcome): void;
  fail(error: Error): void;
}

class ControllableExecutor implements JobExecutor {
  readonly invocations: Invocation[] = [];

  start(record: JobRecord, signal: AbortSignal): Promise<ExecutionOutcome> {
    let settle!: (outcome: ExecutionOutcome) => void;
    let fail!: (error: unknown) => void;
    const promise = new Promise<ExecutionOutcome>((resolve, reject) => {
      settle = resolve;
      fail = reject;
    });
    this.invocations.push(
      Object.freeze({
        record,
        signal,
        settle: (outcome: ExecutionOutcome) => {
          settle(outcome);
        },
        fail: (error: Error) => {
          fail(error);
        },
      }),
    );
    return promise;
  }

  last(): Invocation {
    return this.invocations[this.invocations.length - 1]!;
  }
}

/** Publisher whose returns come from a scripted queue (default published). */
class RecordingPublisher implements JobPublisher {
  readonly calls: JobRecord[] = [];

  constructor(private readonly script: PublishDisposition[] = []) {}

  async publish(record: JobRecord): Promise<PublishDisposition> {
    this.calls.push(record);
    return this.script.length > 0 ? this.script.shift()! : { kind: "published" };
  }
}

interface Clock {
  t: number;
}

/** Drain the executor/publisher microtask chains (no real timers). */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
  await new Promise<void>((resolve) => queueMicrotask(resolve));
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

function baseOptions(executor: JobExecutor): SchedulerOptions {
  return {
    maxConcurrent: 1,
    settleWindowMs: 0,
    leaseTtlMs: 1000,
    maxAttempts: 3,
    retryBaseMs: 100,
    retryMaxMs: 1000,
    executor,
  };
}

interface Harness {
  readonly clock: Clock;
  readonly store: InMemoryQueueStore;
  readonly executor: ControllableExecutor;
  readonly controller: ReviewQueueController;
}

/** Fresh store + controller (already recovered) on a fake clock. */
function setup(overrides: Partial<SchedulerOptions> = {}): Harness {
  const clock: Clock = { t: 1_000_000 };
  const store = new InMemoryQueueStore();
  const executor = new ControllableExecutor();
  const options: SchedulerOptions = { ...baseOptions(executor), ...overrides };
  const controller = new ReviewQueueController(store, options, () => clock.t);
  controller.recover();
  return { clock, store, executor, controller };
}

function makeSnapshot(records: readonly JobRecord[]): QueueSnapshot {
  return Object.freeze({ version: 1, records: Object.freeze(records) });
}

// ── dedupe & supersession ───────────────────────────────────────────────

test("enqueue: duplicate webhooks for one jobId create exactly one record", async () => {
  const { controller } = setup();
  const job = makeJob("job-a");
  assert.deepEqual(controller.enqueue(job), { disposition: "queued", jobId: "job-a" });
  assert.deepEqual(controller.enqueue(job), { disposition: "duplicate", jobId: "job-a" });
  assert.equal(controller.snapshot().records.length, 1);
  assert.equal(controller.recordFor("job-a")!.state, "queued");
});

test("enqueue: a contract-violating job is refused before the queue is mutated", () => {
  const { controller } = setup();
  const before = controller.snapshot().records.length;
  // A `review` job requires a non-empty head SHA: the durable store
  // refuses such a job, so the controller must refuse it at intake
  // rather than mutate the queue and fail later at save time.
  assert.throws(
    () => controller.enqueue(makeJob("job-bad", { headSha: "" })),
    RangeError,
    "a review job without a head SHA is not a valid ReviewJob",
  );
  assert.equal(controller.recordFor("job-bad"), null, "no record was created");
  assert.equal(
    controller.snapshot().records.length,
    before,
    "the queue is exactly as it was",
  );
});

test("enqueue: a closed controller refuses intake with 'intake closed' whatever the payload", async () => {
  const { controller } = setup();
  await controller.shutdown(0);
  assert.throws(
    () => controller.enqueue(makeJob("job-bad", { headSha: "" })),
    /intake closed/,
    "the closed check precedes the deep validation",
  );
  assert.equal(controller.recordFor("job-bad"), null, "nothing was enqueued");
});

test("adopt: a snapshot with a duplicate generation id fails closed", () => {
  // The shipped stores reject a duplicate id, but `adopt` is the seam
  // where a custom `QueueStore` backend feeds records in: it must not
  // silently replace the first record with the second.
  const record = newJobRecord(makeJob("job-dup"), 0, 0);
  const store: QueueStore = {
    load: () => makeSnapshot([record, record]),
    save: () => undefined,
  };
  const controller = new ReviewQueueController(
    store,
    baseOptions(new ControllableExecutor()),
    () => 0,
  );
  assert.throws(
    () => controller.recordFor("job-dup"),
    /duplicate job id/,
    "a duplicate generation id is refused, not silently replaced",
  );
});

test("enqueue: B while A is queued supersedes A; only B dispatches", async () => {
  const { executor, controller } = setup();
  controller.enqueue(makeJob("job-a"));
  const result = controller.enqueue(makeJob("job-b"));
  assert.equal(result.disposition, "superseded-queued");

  const a = controller.recordFor("job-a")!;
  assert.equal(a.state, "superseded");
  assert.equal(a.failureReason, "superseded-by-newer-head");
  assert.equal(a.supersededByJobId, "job-b");

  await controller.tick();
  assert.equal(executor.invocations.length, 1);
  assert.equal(executor.last().record.job.jobId, "job-b");
});

test("enqueue: B while A is running cancels A via signal; B dispatches as the trailing generation", async () => {
  const { executor, controller } = setup();
  controller.enqueue(makeJob("job-a"));
  await controller.tick();
  const inv = executor.last();

  const result = controller.enqueue(makeJob("job-b"));
  assert.equal(result.disposition, "superseded-running");
  assert.equal(controller.recordFor("job-a")!.cancelRequested, true);
  assert.equal(inv.signal.aborted, true, "the running executor's signal is aborted");

  inv.settle(CANCELLED);
  await flush();
  const a = controller.recordFor("job-a")!;
  assert.equal(a.state, "cancelled");
  assert.equal(a.failureReason, "cancelled-by-supersession");

  await controller.tick();
  assert.equal(executor.invocations.length, 2, "exactly one trailing dispatch");
  assert.equal(executor.last().record.job.jobId, "job-b");
});

test("kind separation: a follow_up enqueue never supersedes or cancels a running review", async () => {
  const { executor, controller } = setup();
  controller.enqueue(makeJob("review-a"));
  await controller.tick();
  const inv = executor.last();

  const result = controller.enqueue(
    makeJob("followup-b", { kind: "follow_up", headSha: "", eventReference: "17" }),
  );
  assert.equal(result.disposition, "queued", "independent kinds never supersede");
  assert.equal(controller.recordFor("review-a")!.cancelRequested, false);
  assert.equal(inv.signal.aborted, false, "the running review keeps its signal");

  inv.settle(DONE);
  await flush();
  assert.equal(controller.recordFor("review-a")!.state, "completed");

  await controller.tick();
  assert.equal(executor.invocations.length, 2, "the follow_up then dispatches");
  assert.equal(executor.last().record.job.jobId, "followup-b");
  executor.last().settle(DONE);
  await flush();
  assert.equal(controller.recordFor("followup-b")!.state, "completed", "both complete");
});

// ── settle window ────────────────────────────────────────────────────────

test("settle window: a burst inside the window collapses to the newest, dispatched at expiry only", async () => {
  const { clock, executor, controller } = setup({ settleWindowMs: 500 });
  controller.enqueue(makeJob("job-a"));
  controller.enqueue(makeJob("job-b"));
  controller.enqueue(makeJob("job-c"));
  assert.equal(controller.recordFor("job-a")!.state, "superseded");
  assert.equal(controller.recordFor("job-b")!.state, "superseded");
  assert.equal(controller.recordFor("job-c")!.state, "queued");

  await controller.tick();
  assert.equal(executor.invocations.length, 0, "nothing dispatches before the window");
  clock.t += 499;
  await controller.tick();
  assert.equal(executor.invocations.length, 0);

  clock.t += 1;
  await controller.tick();
  assert.equal(executor.invocations.length, 1, "exactly one dispatch at expiry");
  assert.equal(executor.last().record.job.jobId, "job-c");
});

test("settle 0: a fresh enqueue dispatches on the very next tick", async () => {
  const { executor, controller } = setup({ settleWindowMs: 0 });
  controller.enqueue(makeJob("job-a"));
  await controller.tick();
  assert.equal(executor.invocations.length, 1);
  assert.equal(executor.last().record.state, "running");
});

// ── crash recovery & lease expiry ───────────────────────────────────────

test("restart mid-run: a fresh controller over the same store requeues the abandoned run", async () => {
  const { clock, store, executor, controller } = setup();
  controller.enqueue(makeJob("job-a"));
  await controller.tick();
  assert.equal(executor.invocations.length, 1);
  clock.t += 1001; // past the lease expiry

  const second = new ReviewQueueController(store, baseOptions(new ControllableExecutor()), () => clock.t);
  const recovered = second.recover();
  assert.deepEqual(recovered.requeued, ["job-a"]);
  assert.deepEqual(recovered.failed, []);

  const record = second.recordFor("job-a")!;
  assert.equal(record.state, "queued");
  assert.equal(record.attempt, 1, "attempt unchanged: the abandoned dispatch was already counted");
  assert.equal(record.leaseOwner, "");
  assert.equal(record.leaseExpiresAtMs, 0);
});

test("lease expiry: requeues each cycle, fails at the attempt limit, ignores the late resolution", async () => {
  const { clock, executor, controller } = setup();
  controller.enqueue(makeJob("job-a"));
  await controller.tick();
  const first = executor.last();
  assert.equal(controller.recordFor("job-a")!.attempt, 1);

  let cycles = 0;
  while (controller.recordFor("job-a")!.state !== "failed" && cycles < 5) {
    clock.t += 1001;
    await controller.tick();
    cycles += 1;
  }
  const failed = controller.recordFor("job-a")!;
  assert.ok(cycles < 5, "the retry cycle terminates");
  assert.ok(executor.invocations.length >= 2, "expired runs are redispatched");
  assert.equal(failed.state, "failed");
  assert.equal(failed.failureReason, "lease-expired-attempt-limit");

  first.settle(DONE);
  await flush();
  const still = controller.recordFor("job-a")!;
  assert.equal(still.state, "failed", "the abandoned generation cannot resurrect itself");
  assert.equal(still.failureReason, "lease-expired-attempt-limit");
});

test("lease tokens are unique per dispatch: the abandoned attempt's late resolution is revoked", async () => {
  const { clock, executor, controller } = setup();
  controller.enqueue(makeJob("job-a"));
  await controller.tick();
  const first = executor.last();
  const firstToken = controller.recordFor("job-a")!.leaseOwner;

  clock.t += 1001; // lease expiry -> requeue -> redispatch
  await controller.tick();
  assert.equal(executor.invocations.length, 2, "the requeued record was redispatched");
  const secondToken = controller.recordFor("job-a")!.leaseOwner;
  assert.notEqual(secondToken, firstToken, "each dispatch carries a unique token");

  first.settle(DONE);
  await flush();
  const held = controller.recordFor("job-a")!;
  assert.equal(held.state, "running", "the late first-attempt resolution is revoked");

  executor.last().settle(DONE);
  await flush();
  const done = controller.recordFor("job-a")!;
  assert.equal(done.state, "completed", "the live attempt still completes normally");
});

test("lease expiry never resurrects a superseded generation: the old record ends superseded", async () => {
  const { clock, executor, controller } = setup();
  controller.enqueue(makeJob("job-a"));
  await controller.tick();
  controller.enqueue(makeJob("job-b"));
  assert.equal(controller.recordFor("job-a")!.cancelRequested, true);

  clock.t += 1001; // A's lease dies while B is already queued
  await controller.tick();

  const a = controller.recordFor("job-a")!;
  assert.equal(a.state, "superseded", "A is retired, not requeued");
  assert.equal(a.failureReason, "superseded-by-newer-head");
  assert.equal(a.supersededByJobId, "job-b");
  assert.equal(executor.invocations.length, 2, "B dispatches as the trailing generation");
  assert.equal(executor.last().record.job.jobId, "job-b");
});

test("attempt budget: lease expiry requeues without consuming an attempt, so the third dispatch can still complete", async () => {
  const { clock, store, executor, controller } = setup({ maxAttempts: 3 });
  controller.enqueue(makeJob("job-a"));
  await controller.tick();
  assert.equal(executor.invocations.length, 1);
  assert.equal(controller.recordFor("job-a")!.attempt, 1);

  // First lease expiry: the requeue leaves the attempt unchanged (the
  // abandoned attempt was already counted at dispatch).
  clock.t += 1001;
  const firstRecovery = new ReviewQueueController(
    store,
    baseOptions(new ControllableExecutor()),
    () => clock.t,
  );
  assert.deepEqual(firstRecovery.recover().requeued, ["job-a"]);
  assert.equal(firstRecovery.recordFor("job-a")!.state, "queued");
  assert.equal(firstRecovery.recordFor("job-a")!.attempt, 1, "requeue keeps the attempt count");

  await controller.tick();
  assert.equal(executor.invocations.length, 2, "redispatch #2 counts attempt 2");
  assert.equal(controller.recordFor("job-a")!.attempt, 2);

  // Second lease expiry: again unchanged, leaving budget for a third dispatch.
  clock.t += 1001;
  const secondRecovery = new ReviewQueueController(
    store,
    baseOptions(new ControllableExecutor()),
    () => clock.t,
  );
  assert.deepEqual(secondRecovery.recover().requeued, ["job-a"]);
  assert.equal(secondRecovery.recordFor("job-a")!.attempt, 2, "requeue keeps the attempt count");

  await controller.tick();
  assert.equal(executor.invocations.length, 3, "the third dispatch still fits the budget");
  assert.equal(controller.recordFor("job-a")!.state, "running", "the double count would have burned the budget");
  executor.last().settle(DONE);
  await flush();
  const done = controller.recordFor("job-a")!;
  assert.equal(done.state, "completed");
});

// ── publication gate & publish retry ────────────────────────────────────

test("stale completion: a superseded generation never publishes", async () => {
  const publisher = new RecordingPublisher([{ kind: "published" }]);
  const { executor, controller } = setup({ publisher });
  controller.enqueue(makeJob("job-a"));
  await controller.tick();
  controller.enqueue(makeJob("job-b"));

  executor.last().settle(DONE);
  await flush();

  const a = controller.recordFor("job-a")!;
  assert.equal(a.state, "superseded");
  assert.equal(a.failureReason, "superseded-by-newer-head");
  assert.equal(a.supersededByJobId, "job-b");
  assert.equal(publisher.calls.length, 0, "the publisher is never called");
});

test("publish retry: publisher false then true completes WITHOUT rerunning the executor", async () => {
  const publisher = new RecordingPublisher([{ kind: "retry" }, { kind: "published" }]);
  const { clock, executor, controller } = setup({ publisher });
  controller.enqueue(makeJob("job-a"));
  await controller.tick();
  executor.last().settle(DONE);
  await flush();

  const publishing = controller.recordFor("job-a")!;
  assert.equal(publishing.state, "publishing");
  assert.equal(publishing.resultHeadSha, HEAD_SHA);
  assert.equal(publishing.nextRetryAtMs, clock.t + 100, "backoff = retryBaseMs");
  assert.equal(publisher.calls.length, 1);

  await controller.tick();
  assert.equal(publisher.calls.length, 1, "no retry before the backoff window");
  assert.equal(controller.recordFor("job-a")!.state, "publishing");

  clock.t += 100;
  await controller.tick();
  await flush();
  const done = controller.recordFor("job-a")!;
  assert.equal(done.state, "completed");
  assert.equal(publisher.calls.length, 2);
  assert.equal(executor.invocations.length, 1, "the executor never reran");
});

test("publish throw: a throwing publisher retries like false and never crashes the pass", async () => {
  const calls: JobRecord[] = [];
  let throwNext = true;
  const publisher: JobPublisher = {
    async publish(record: JobRecord): Promise<PublishDisposition> {
      calls.push(record);
      if (throwNext) {
        throwNext = false;
        throw new Error("publisher exploded");
      }
      return { kind: "published" };
    },
  };
  const { clock, executor, controller } = setup({ publisher });
  controller.enqueue(makeJob("job-a"));
  await controller.tick();
  executor.last().settle(DONE);
  await flush();

  const publishing = controller.recordFor("job-a")!;
  assert.equal(publishing.state, "publishing", "the throw leaves the record publishing");
  assert.equal(publishing.resultHeadSha, HEAD_SHA);
  assert.equal(publishing.nextRetryAtMs, clock.t + 100, "throw maps to the false-backoff");
  assert.equal(publishing.leaseOwner, "", "publishing-with-result is lease-exempt");
  assert.equal(publishing.leaseExpiresAtMs, 0);
  assert.equal(calls.length, 1);
  assert.equal(executor.invocations.length, 1, "the executor never reran");

  await controller.tick();
  assert.equal(calls.length, 1, "no retry before the backoff window");

  clock.t += 100;
  await controller.tick();
  await flush();
  const done = controller.recordFor("job-a")!;
  assert.equal(done.state, "completed");
  assert.equal(calls.length, 2, "the pass retried after the backoff");
  assert.equal(executor.invocations.length, 1, "still no executor rerun");
});

// ── crash durability at the executor->publisher handoff ────────────────

test("crash during pending publish: durable result persists before await, restart retries publish without rerunning executor", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "queue-crash-publish-"));
  const file = path.join(dir, "queue.json");
  try {
    // First publisher: hangs on its single call to simulate a crash
    // mid-publish. The returned promise is never resolved before the
    // first controller is discarded; the test deliberately does NOT
    // resolve it (resolving it would let the abandoned controller's
    // continuation race the fresh controller).
    const firstCalls: JobRecord[] = [];
    const firstDeferredRef: { current: ((d: PublishDisposition) => void) | null } = {
      current: null,
    };
    const firstPublisher: JobPublisher = {
      async publish(record: JobRecord): Promise<PublishDisposition> {
        firstCalls.push(record);
        return new Promise<PublishDisposition>((resolve) => {
          firstDeferredRef.current = resolve;
        });
      },
    };

    // Second publisher: called by the fresh controller after the
    // simulated crash. Reports published to complete the record.
    const secondCalls: JobRecord[] = [];
    const secondPublisher: JobPublisher = {
      async publish(record: JobRecord): Promise<PublishDisposition> {
        secondCalls.push(record);
        return { kind: "published" };
      },
    };

    // A separate executor for the second controller to prove the
    // executor is never invoked again.
    const secondExecutor = new ControllableExecutor();

    // First run: enqueue, dispatch, settle (with a deferred publisher).
    const clock: Clock = { t: 1_000_000 };
    const firstStore = new JsonFileQueueStore(file);
    const firstExecutor = new ControllableExecutor();
    const firstController = new ReviewQueueController(
      firstStore,
      { ...baseOptions(firstExecutor), publisher: firstPublisher },
      () => clock.t,
    );
    firstController.recover();

    firstController.enqueue(makeJob("job-a"));
    await firstController.tick();
    firstExecutor.last().settle(DONE);
    await flush();

    assert.equal(firstCalls.length, 1, "the first publisher received the publish call");
    assert.ok(
      firstDeferredRef.current !== null,
      "the first publisher is awaiting (the publish promise is in flight)",
    );

    // The critical assertion: the durable state on disk has
    // `publishing` with the durable result COMMITTED before the
    // publish call. A naive implementation would still see `running`
    // here, and a restart would requeue the executor and lose the
    // result.
    const onDisk = new JsonFileQueueStore(file).load();
    assert.equal(onDisk.records.length, 1);
    const persisted = onDisk.records[0]!;
    assert.equal(persisted.state, "publishing", "durable state committed before the publish await");
    assert.equal(persisted.resultHeadSha, HEAD_SHA, "the durable result is on disk before the side effect");
    assert.equal(persisted.attempt, 1, "the dispatch was counted exactly once");
    // The lease is still on the record at this moment (it is cleared
    // only AFTER the publish resolves); `reconcileRecoveredSnapshot`
    // clears it on recovery for `publishing`-with-result records.
    assert.notEqual(persisted.leaseOwner, "", "the dispatch lease is still on the record");
    assert.ok(persisted.leaseExpiresAtMs > clock.t, "the lease has not yet expired");

    // Simulate a crash: discard the first controller. The first
    // publisher's deferred is left dangling — in a real crash the
    // process is gone, so the in-flight publish promise is never
    // resolved. This test deliberately does NOT resolve the deferred,
    // because that would let the abandoned controller's continuation
    // write a `nextRetryAtMs` to disk and race the fresh controller.

    // Second run: a fresh controller over the same store, with a
    // fresh executor and a fresh publisher.
    const secondStore = new JsonFileQueueStore(file);
    const secondController = new ReviewQueueController(
      secondStore,
      { ...baseOptions(secondExecutor), publisher: secondPublisher },
      () => clock.t,
    );
    const recovered = secondController.recover();
    assert.deepEqual(recovered.requeued, [], "the publishing record is not requeued");
    assert.deepEqual(recovered.failed, [], "the publishing record is not failed");
    const reloaded = secondController.recordFor("job-a")!;
    assert.equal(reloaded.state, "publishing", "recover keeps the durable publishing record");
    assert.equal(reloaded.resultHeadSha, HEAD_SHA, "the durable result survives the restart");
    assert.equal(reloaded.attempt, 1, "the attempt count survives the restart");

    await secondController.tick();
    await flush();

    assert.equal(secondCalls.length, 1, "the second publisher is called by retryPublishes");
    assert.equal(secondExecutor.invocations.length, 0, "the executor is NEVER rerun on restart");
    const finished = secondController.recordFor("job-a")!;
    assert.equal(finished.state, "completed", "the fresh controller completes the publish");
    assert.equal(finished.resultHeadSha, HEAD_SHA);

    // And the durable state confirms completion.
    const finalDisk = new JsonFileQueueStore(file).load();
    assert.equal(finalDisk.records[0]!.state, "completed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("crash during pending publish: the operator's cancel after the restart is UNDETERMINED, never applied (#1772)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "queue-crash-cancel-"));
  const file = path.join(dir, "queue.json");
  try {
    // The first publisher hangs: the publication attempt is fired and
    // the process "dies" before its outcome is known.
    const firstDeferredRef: { current: ((d: PublishDisposition) => void) | null } = { current: null };
    const firstPublisher: JobPublisher = {
      async publish(_record: JobRecord): Promise<PublishDisposition> {
        return new Promise<PublishDisposition>((resolve) => {
          firstDeferredRef.current = resolve;
        });
      },
    };
    const clock: Clock = { t: 1_000_000 };
    const firstStore = new JsonFileQueueStore(file);
    const firstExecutor = new ControllableExecutor();
    const firstController = new ReviewQueueController(
      firstStore,
      { ...baseOptions(firstExecutor), publisher: firstPublisher },
      () => clock.t,
    );
    firstController.recover();
    firstController.enqueue(makeJob("job-a"));
    await firstController.tick();
    firstExecutor.last().settle(DONE);
    await flush();
    assert.notEqual(firstDeferredRef.current, null, "the publish call was fired");

    // The durable marker: the attempt was FIRED (no pending publish
    // backoff), so a restart reads the publication as undetermined
    // instead of assuming it never happened.
    const onDisk = new JsonFileQueueStore(file).load();
    assert.equal(onDisk.records[0]!.state, "publishing");
    assert.equal(onDisk.records[0]!.nextRetryAtMs, 0, "the fired attempt leaves no pending backoff");

    // The crash: the first controller is discarded with its publish
    // promise unresolved — this process never learns the outcome.
    const secondCalls: JobRecord[] = [];
    const secondPublisher: JobPublisher = {
      async publish(record: JobRecord): Promise<PublishDisposition> {
        secondCalls.push(record);
        return { kind: "published" };
      },
    };
    const secondStore = new JsonFileQueueStore(file);
    const secondController = new ReviewQueueController(
      secondStore,
      { ...baseOptions(new ControllableExecutor()), publisher: secondPublisher },
      () => clock.t,
    );
    secondController.recover();

    // The operator cancels: the publication's outcome is NOT determined
    // here (it may already have landed on the forge), so the seam must
    // not report an applied cancellation.
    assert.equal(secondController.cancel("job-a"), "publish-undetermined");
    assert.equal(secondController.recordFor("job-a")!.cancelRequested, true, "the operator's intent is registered");

    // The pending retry never publishes: the generation ends with the
    // operator's attribution.
    await secondController.tick();
    await flush();
    assert.equal(secondCalls.length, 0, "the cancelled generation is never published");
    const settled = secondController.recordFor("job-a")!;
    assert.equal(settled.state, "cancelled");
    assert.equal(settled.failureReason, "cancelled-by-operator");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("crash durability: idempotent publish — restart with a completed record never re-publishes", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "queue-crash-after-"));
  const file = path.join(dir, "queue.json");
  try {
    const calls: JobRecord[] = [];
    let throwOnce = true;
    const publisher: JobPublisher = {
      async publish(record: JobRecord): Promise<PublishDisposition> {
        calls.push(record);
        if (throwOnce) {
          throwOnce = false;
          return { kind: "retry" };
        }
        return { kind: "published" };
      },
    };

    const clock: Clock = { t: 1_000_000 };
    const firstStore = new JsonFileQueueStore(file);
    const firstExecutor = new ControllableExecutor();
    const firstController = new ReviewQueueController(
      firstStore,
      { ...baseOptions(firstExecutor), publisher },
      () => clock.t,
    );
    firstController.recover();
    firstController.enqueue(makeJob("job-a"));
    await firstController.tick();
    firstExecutor.last().settle(DONE);
    await flush();
    assert.equal(calls.length, 1, "the publish was attempted once");
    assert.equal(firstController.recordFor("job-a")!.state, "publishing");

    // Simulate a restart AFTER the durable result was committed but
    // BEFORE the next publish retry succeeded.
    const secondStore = new JsonFileQueueStore(file);
    const secondController = new ReviewQueueController(
      secondStore,
      { ...baseOptions(new ControllableExecutor()), publisher },
      () => clock.t,
    );
    secondController.recover();
    const reloaded = secondController.recordFor("job-a")!;
    assert.equal(reloaded.state, "publishing", "the durable result survives the restart");
    assert.equal(reloaded.resultHeadSha, HEAD_SHA);

    clock.t += 100; // past the publish-retry backoff
    await secondController.tick();
    await flush();
    const done = secondController.recordFor("job-a")!;
    assert.equal(done.state, "completed");
    assert.equal(calls.length, 2, "exactly one retry after the restart");

    // A SECOND restart, now that the record is `completed`, must not
    // call the publisher again — the durable result is already
    // published, the executor is long-since finished.
    const thirdStore = new JsonFileQueueStore(file);
    const thirdExecutor = new ControllableExecutor();
    const thirdController = new ReviewQueueController(
      thirdStore,
      { ...baseOptions(thirdExecutor), publisher },
      () => clock.t,
    );
    thirdController.recover();
    await thirdController.tick();
    await flush();
    assert.equal(calls.length, 2, "completed records never re-publish");
    assert.equal(thirdExecutor.invocations.length, 0, "completed records never re-execute");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── bounded retry on failure ────────────────────────────────────────────

test("failed outcomes back off exponentially and terminate at the attempt limit", async () => {
  const { clock, executor, controller } = setup();
  controller.enqueue(makeJob("job-a"));

  await controller.tick();
  executor.last().settle(FAILED);
  await flush();
  const after1 = controller.recordFor("job-a")!;
  assert.equal(after1.state, "queued");
  assert.equal(after1.nextRetryAtMs - clock.t, 100, "first backoff = retryBaseMs");

  clock.t += 100;
  await controller.tick();
  assert.equal(executor.invocations.length, 2);
  executor.last().settle(FAILED);
  await flush();
  const after2 = controller.recordFor("job-a")!;
  assert.equal(after2.state, "queued");
  assert.equal(after2.nextRetryAtMs - clock.t, 200, "second backoff doubles");

  clock.t += 200;
  await controller.tick();
  assert.equal(executor.invocations.length, 3);
  executor.last().settle(FAILED);
  await flush();
  const terminal = controller.recordFor("job-a")!;
  assert.equal(terminal.state, "failed");
  assert.equal(terminal.failureReason, "execution-failed");
  assert.equal(terminal.attempt, 3);
});

test("failed-outcome backoff is capped by retryMaxMs", async () => {
  const { clock, executor, controller } = setup({ retryMaxMs: 150 });
  controller.enqueue(makeJob("job-a"));

  await controller.tick();
  executor.last().settle(FAILED);
  await flush();
  assert.equal(controller.recordFor("job-a")!.nextRetryAtMs - clock.t, 100);

  clock.t += 100;
  await controller.tick();
  executor.last().settle(FAILED);
  await flush();
  assert.equal(
    controller.recordFor("job-a")!.nextRetryAtMs - clock.t,
    150,
    "200 capped to retryMaxMs",
  );
});

// ── the terminal queue reason carries the durable bound (#1786 review) ──

test("terminal failureReason is bounded to the run-record cap, never persisted raw (#1786 review)", async () => {
  const { executor, controller } = setup({ maxAttempts: 1 });
  controller.enqueue(makeJob("job-a"));
  await controller.tick();
  // The realistic shape from #1775: an exit-code prefix plus the full
  // 300-char git-stderr class — above the 256-char bound the control
  // plane's RunRecord validator enforces. The queue reader accepts any
  // string, so the settle path must apply the same bound itself.
  const gitClass = `git fetch: exited 128: ${"x".repeat(300)}`;
  assert.ok(gitClass.length > 256);
  executor.last().settle({ status: "failed", resultHeadSha: "", failureCategory: gitClass });
  await flush();
  const terminal = controller.recordFor("job-a")!;
  assert.equal(terminal.state, "failed");
  assert.ok(
    terminal.failureReason.length <= 256,
    `reason must fit the 256-char durable bound, got ${terminal.failureReason.length}`,
  );
  assert.ok(terminal.failureReason.startsWith("git fetch: exited 128: xxx"));
  assert.ok(terminal.failureReason.endsWith("…"), "the truncation is visible, not silent");
});

test("terminal failureReason collapses control characters and falls back when empty (#1786 review)", async () => {
  const { executor, controller } = setup({ maxAttempts: 1 });
  controller.enqueue(makeJob("job-a"));
  await controller.tick();
  executor.last().settle({
    status: "failed",
    resultHeadSha: "",
    failureCategory: " git fetch:   fatal \u001b[31m\u0007 ",
  });
  await flush();
  const terminal = controller.recordFor("job-a")!;
  assert.ok(!/[\u0000-\u001f\u007f]/.test(terminal.failureReason), "control characters collapse");
  assert.equal(terminal.failureReason.trim(), terminal.failureReason, "the reason is trimmed");
  assert.ok(terminal.failureReason.startsWith("git fetch:"));
  assert.ok(terminal.failureReason.endsWith("[31m"), "ordinary text survives");

  controller.enqueue(makeJob("job-b"));
  await controller.tick();
  executor.last().settle({ status: "failed", resultHeadSha: "", failureCategory: "   " });
  await flush();
  assert.equal(controller.recordFor("job-b")!.failureReason, "execution-failed");
});

// ── superseded attempt failure never resurrects the cancelled generation ─

const ABORT_FAILED: ExecutionOutcome = Object.freeze({
  status: "failed",
  resultHeadSha: "",
  failureCategory: "abort",
});

/** Issue #1141 (#731 queue): same-millisecond replacement with a
 * lexicographically reversed jobId must not lose the dispatch race to
 * a failed/rejected superseded attempt. Both orderings are exercised:
 * `a-old`/`z-new` (replacement sorts later) and `z-old`/`a-new`
 * (replacement sorts earlier). */
for (const [oldId, newId] of [["a-old", "z-new"], ["z-old", "a-new"]] as const) {
  test(`failed superseded attempt is retired, not requeued: ${oldId} superseded by ${newId} dispatches next (#1141)`, async () => {
    const { executor, controller } = setup();
    controller.enqueue(makeJob(oldId));
    await controller.tick();
    assert.equal(executor.invocations.length, 1);
    assert.equal(executor.invocations[0]!.record.job.jobId, oldId);

    // Same millisecond (fixed clock): the replacement supersedes the
    // running generation and stamps the supersession attribution.
    assert.equal(
      controller.enqueue(makeJob(newId)).disposition,
      "superseded-running",
    );

    // The aborted executor settles with a failure outcome.
    executor.invocations[0]!.settle(ABORT_FAILED);
    await flush();

    const old = controller.recordFor(oldId)!;
    assert.equal(old.state, "superseded", "cancelled generation is retired");
    assert.equal(old.failureReason, "superseded-by-newer-head");
    assert.equal(old.supersededByJobId, newId);

    // The next tick starts the replacement, never the cancelled
    // generation.
    await controller.tick();
    assert.equal(executor.invocations.length, 2);
    assert.equal(executor.invocations[1]!.record.job.jobId, newId);
    assert.equal(controller.recordFor(oldId)!.state, "superseded");
  });

  test(`rejected superseded attempt is retired, not requeued: ${oldId} superseded by ${newId} dispatches next (#1141)`, async () => {
    const { executor, controller } = setup();
    controller.enqueue(makeJob(oldId));
    await controller.tick();
    assert.equal(executor.invocations.length, 1);

    assert.equal(
      controller.enqueue(makeJob(newId)).disposition,
      "superseded-running",
    );

    // The aborted executor rejects instead of settling.
    executor.invocations[0]!.fail(new Error("abort"));
    await flush();

    const old = controller.recordFor(oldId)!;
    assert.equal(old.state, "superseded", "cancelled generation is retired");
    assert.equal(old.failureReason, "superseded-by-newer-head");
    assert.equal(old.supersededByJobId, newId);

    await controller.tick();
    assert.equal(executor.invocations.length, 2);
    assert.equal(executor.invocations[1]!.record.job.jobId, newId);
    assert.equal(controller.recordFor(oldId)!.state, "superseded");
  });
}

// Pre-fix (issue #1141), with no backoff the failed zombie re-enters the
// candidate list in the same tick; because jobIds are hashes, the lexical
// tie-break in `findSupersedingSibling` then makes the lexically smaller
// replacement look like the stale generation, and the obsolete
// `z-old` dispatch wins. With retryBaseMs 100 the zombie is not yet a
// candidate, so the tests above catch the regression on state alone —
// this variant observes the dispatch race directly.
test("failed superseded attempt with no backoff: replacement dispatches, never the cancelled generation (#1141)", async () => {
  const { executor, controller } = setup({ retryBaseMs: 0, retryMaxMs: 0 });
  controller.enqueue(makeJob("z-old"));
  await controller.tick();
  assert.equal(executor.invocations.length, 1);

  assert.equal(
    controller.enqueue(makeJob("a-new")).disposition,
    "superseded-running",
  );

  executor.invocations[0]!.settle(ABORT_FAILED);
  await flush();
  const old = controller.recordFor("z-old")!;
  assert.equal(old.state, "superseded");
  assert.equal(old.supersededByJobId, "a-new");

  await controller.tick();
  assert.equal(executor.invocations.length, 2);
  assert.equal(executor.invocations[1]!.record.job.jobId, "a-new");
  assert.equal(controller.recordFor("z-old")!.state, "superseded");
});

// ── heartbeat ────────────────────────────────────────────────────────────

test("heartbeat renews for the lease owner only, and only while the lease is live", async () => {
  const { clock, controller } = setup();
  controller.enqueue(makeJob("job-a"));
  await controller.tick();
  const owner = controller.recordFor("job-a")!.leaseOwner;
  assert.ok(owner !== "");

  assert.equal(controller.heartbeat("job-a", owner), true);
  assert.equal(controller.recordFor("job-a")!.leaseExpiresAtMs, clock.t + 1000);
  assert.equal(controller.heartbeat("job-a", "wrong-worker"), false);
  assert.equal(controller.heartbeat("unknown-job", owner), false);

  clock.t += 1000;
  assert.equal(controller.heartbeat("job-a", owner), false, "expiry == now is not live");
});

// ── shutdown ─────────────────────────────────────────────────────────────

test("shutdown(0): closes intake, cancels the run, and later enqueues throw", async () => {
  const { executor, controller } = setup();
  controller.enqueue(makeJob("job-a"));
  await controller.tick();
  const inv = executor.last();

  await controller.shutdown(0);
  assert.equal(controller.intakeClosed, true);
  const record = controller.recordFor("job-a")!;
  assert.equal(record.state, "cancelled");
  assert.equal(record.failureReason, "shutdown");
  assert.equal(inv.signal.aborted, true);
  assert.throws(() => controller.enqueue(makeJob("job-b")), /intake closed/);
});

test("shutdown drain: a run resolving during the drain window completes instead of cancelling", async () => {
  const { executor, controller } = setup();
  controller.enqueue(makeJob("job-a"));
  await controller.tick();
  executor.last().settle(DONE);

  await controller.shutdown(5000);
  const record = controller.recordFor("job-a")!;
  assert.equal(record.state, "completed");
  assert.equal(record.failureReason, "");
  assert.equal(controller.intakeClosed, true);
});

test("shutdown on a frozen clock returns: stuck work is cancelled, queued work is never dispatched", async () => {
  const { executor, controller } = setup();
  controller.enqueue(makeJob("job-a", { prNumber: 1 }));
  controller.enqueue(makeJob("job-b", { prNumber: 2 }));
  await controller.tick();
  assert.equal(executor.invocations.length, 1, "maxConcurrent 1 leaves job-b queued");

  // Frozen clock + an executor that never settles: the bounded drain
  // must terminate with no timers, then cancel.
  await controller.shutdown(1000);

  const a = controller.recordFor("job-a")!;
  assert.equal(a.state, "cancelled");
  assert.equal(a.failureReason, "shutdown");
  assert.equal(controller.recordFor("job-b")!.state, "queued", "closed intake dispatches nothing");
  assert.equal(executor.invocations.length, 1, "job-b was never dispatched");
});

// ── deadline expiry ──────────────────────────────────────────────────────

test("deadline expiry cancels the job and aborts its executor", async () => {
  const { clock, executor, controller } = setup();
  controller.enqueue(makeJob("job-a", { deadlineAtMs: clock.t + 500 }));
  await controller.tick();
  const inv = executor.last();
  assert.equal(inv.signal.aborted, false);

  clock.t += 500;
  await controller.tick();
  const record = controller.recordFor("job-a")!;
  assert.equal(record.state, "cancelled");
  assert.equal(record.failureReason, "deadline-expired");
  assert.equal(inv.signal.aborted, true, "the deadline aborts the worker");
});

test("deadline expiry spares a publishing record holding its durable result", async () => {
  const publisher = new RecordingPublisher([{ kind: "retry" }, { kind: "retry" }]);
  const { clock, executor, controller } = setup({ publisher });
  controller.enqueue(makeJob("job-a", { deadlineAtMs: clock.t + 500 }));
  await controller.tick();
  executor.last().settle(DONE);
  await flush();
  assert.equal(controller.recordFor("job-a")!.state, "publishing");

  clock.t += 500;
  await controller.tick();
  await flush();
  assert.equal(
    controller.recordFor("job-a")!.state,
    "publishing",
    "the deadline never throws away durable work",
  );
});

// ── concurrency, scope caps, fairness ───────────────────────────────────

test("concurrency: distinct prKeys share the global bound", async () => {
  const both = setup({ maxConcurrent: 2 });
  both.controller.enqueue(makeJob("job-a", { prNumber: 1 }));
  both.clock.t += 10;
  both.controller.enqueue(makeJob("job-b", { prNumber: 2 }));
  await both.controller.tick();
  assert.equal(both.executor.invocations.length, 2, "both dispatch in one tick");

  const single = setup({ maxConcurrent: 1 });
  single.controller.enqueue(makeJob("job-a", { prNumber: 1 }));
  single.clock.t += 10;
  single.controller.enqueue(makeJob("job-b", { prNumber: 2 }));
  await single.controller.tick();
  assert.equal(single.executor.invocations.length, 1);
  assert.equal(single.executor.last().record.job.jobId, "job-a", "the older one wins");
});

test("scope cap: a saturated scope admits one dispatch per tick across prKeys", async () => {
  const { executor, controller } = setup({
    maxConcurrent: 4,
    scopeKeyOf: () => "x",
    scopeLimitOf: (scopeKey) => (scopeKey === "x" ? 1 : 0),
  });
  controller.enqueue(makeJob("job-a", { prNumber: 1 }));
  controller.enqueue(makeJob("job-b", { prNumber: 2 }));
  await controller.tick();
  assert.equal(executor.invocations.length, 1, "the scope cap blocks the second");
});

test("fairness: round-robin across prKeys dispatches one per prKey per pass", async () => {
  const clock: Clock = { t: 1_000_000 };
  const store = new InMemoryQueueStore();
  store.save(
    makeSnapshot([
      newJobRecord(makeJob("job-a1", { prNumber: 1 }), clock.t, 0),
      newJobRecord(makeJob("job-b1", { prNumber: 2 }), clock.t, 0),
      newJobRecord(makeJob("job-a2", { prNumber: 1 }), clock.t + 1, 0),
      newJobRecord(makeJob("job-b2", { prNumber: 2 }), clock.t + 1, 0),
    ]),
  );
  const executor = new ControllableExecutor();
  const options: SchedulerOptions = { ...baseOptions(executor), maxConcurrent: 4 };
  const controller = new ReviewQueueController(store, options, () => clock.t);
  controller.recover();

  clock.t += 1; // the newer pair (created at t+1) is now past its settle window
  await controller.tick();
  assert.equal(executor.invocations.length, 2, "exactly one dispatch per prKey");
  assert.deepEqual(
    executor.invocations.map((inv) => inv.record.job.jobId).sort(),
    ["job-a2", "job-b2"],
    "the newer generation wins: the stale older siblings are defensively skipped",
  );
});

// ── liveness & fairness under a hung publisher ──────────────────────────

test("liveness: a never-resolving publisher for A does not block B's dispatch on another prKey", async () => {
  // A enters `publishing` with a durable result, and the publisher
  // hangs. B is queued for a different prKey. The next `tick()` must
  // dispatch B's executor even though A's publish is in flight, because
  // (a) `countActive()` excludes `publishing` and (b) the publish path
  // is fire-and-forget so the tick never awaits the hung publisher.
  const deferred: { current: ((d: PublishDisposition) => void) | null } = { current: null };
  const hungPublisher: JobPublisher = {
    async publish(_record: JobRecord): Promise<PublishDisposition> {
      return new Promise<PublishDisposition>((resolve) => {
        deferred.current = resolve;
      });
    },
  };
  const { executor, controller } = setup({ publisher: hungPublisher });

  controller.enqueue(makeJob("job-a", { prNumber: 1 }));
  await controller.tick();
  executor.last().settle(DONE);
  await flush();
  assert.equal(controller.recordFor("job-a")!.state, "publishing");
  assert.ok(deferred.current !== null, "A's publish is in flight");

  controller.enqueue(makeJob("job-b", { prNumber: 2 }));
  await controller.tick();
  assert.equal(
    executor.invocations.length,
    2,
    "B dispatches even though A's publish is hung (publishing is not a worker slot)",
  );
  assert.equal(executor.invocations[1]!.record.job.jobId, "job-b");
  assert.equal(
    controller.recordFor("job-a")!.state,
    "publishing",
    "A's durable result is preserved while the publish is hung",
  );

  // Unblock A's publisher: the next tick should complete A without
  // re-running the executor.
  deferred.current!({ kind: "published" });
  await flush();
  assert.equal(controller.recordFor("job-a")!.state, "completed", "A completes once the publisher resolves");
  assert.equal(executor.invocations.length, 2, "the executor is never rerun");
});

test("liveness: dispatch is not blocked by a hung publish on the initial-publish path (settleCompleted)", async () => {
  // Same liveness contract as above, but exercised via the
  // settleCompleted path: A's executor settles, the durable
  // `publishing` snapshot is committed, the publish fires and hangs,
  // and B's dispatch must still proceed on a later tick.
  const deferred: { current: ((d: PublishDisposition) => void) | null } = { current: null };
  const hungPublisher: JobPublisher = {
    async publish(_record: JobRecord): Promise<PublishDisposition> {
      return new Promise<PublishDisposition>((resolve) => {
        deferred.current = resolve;
      });
    },
  };
  const { clock, executor, controller } = setup({ publisher: hungPublisher });

  controller.enqueue(makeJob("job-a", { prNumber: 1 }));
  await controller.tick();
  executor.last().settle(DONE);
  // Flush so the settle chain (settleCompleted -> this.save() -> fire
  // publish) runs to completion; the publish promise then hangs.
  await flush();
  assert.equal(controller.recordFor("job-a")!.state, "publishing");
  assert.ok(deferred.current !== null, "A's publish is in flight (and hung)");

  clock.t += 10;
  controller.enqueue(makeJob("job-b", { prNumber: 2 }));
  await controller.tick();
  assert.equal(executor.invocations.length, 2, "B dispatches even though A's publish is hung on the initial-publish path");
  assert.equal(executor.invocations[1]!.record.job.jobId, "job-b");
  assert.equal(
    controller.recordFor("job-a")!.state,
    "publishing",
    "A's durable state is preserved (publishing + resultHeadSha)",
  );
  assert.equal(
    controller.recordFor("job-a")!.resultHeadSha,
    HEAD_SHA,
    "A's durable result is on the in-memory record",
  );

  // Cleanup: resolve the hung publisher so the test can exit cleanly.
  deferred.current!({ kind: "published" });
  await flush();
});

test("liveness: shutdown(drainMs) resolves within bound even with a hung publish; durable result is preserved", async () => {
  // A is in `publishing` with a durable result and a hung publisher.
  // `shutdown(drainMs)` must (a) return without waiting on the hung
  // publish, (b) preserve the publishing record so a later boot can
  // retry, and (c) still be bounded by its `drainMs` budget.
  const deferred: { current: ((d: PublishDisposition) => void) | null } = { current: null };
  const hungPublisher: JobPublisher = {
    async publish(_record: JobRecord): Promise<PublishDisposition> {
      return new Promise<PublishDisposition>((resolve) => {
        deferred.current = resolve;
      });
    },
  };
  const { executor, controller } = setup({ publisher: hungPublisher });

  controller.enqueue(makeJob("job-a"));
  await controller.tick();
  executor.last().settle(DONE);
  await flush();
  assert.equal(controller.recordFor("job-a")!.state, "publishing");
  assert.ok(deferred.current !== null, "A's publish is in flight");

  // The bounded drain must not block on the hung publish. The clock
  // does not advance: the only way `shutdown` can return is via the
  // countActive() === 0 early-break on the publishing record.
  const t0 = Date.now();
  await controller.shutdown(5000);
  const elapsed = Date.now() - t0;

  assert.ok(
    elapsed < 1000,
    `shutdown returned in ${elapsed}ms — must not wait on the hung publish`,
  );
  assert.equal(controller.intakeClosed, true);
  assert.equal(
    controller.recordFor("job-a")!.state,
    "publishing",
    "publishing-with-result is preserved across shutdown",
  );
  assert.equal(
    controller.recordFor("job-a")!.resultHeadSha,
    HEAD_SHA,
    "the durable result is preserved across shutdown",
  );

  // Cleanup: resolve the publisher so the background promise can run.
  deferred.current!({ kind: "published" });
  await flush();
});

test("liveness: a stuck publish does not block tick() or dispatch of other prKeys across multiple passes", async () => {
  // Drive several ticks while a publisher hangs. Each tick must
  // dispatch whatever is queued (up to `maxConcurrent` per pass) and
  // not be trapped behind the hung publish. This is the property
  // `#731` calls "poison jobs cannot starve unrelated repos".
  // Use per-call deferreds so multiple records can each hang
  // independently.
  const deferreds: Array<(d: PublishDisposition) => void> = [];
  const hungPublisher: JobPublisher = {
    async publish(_record: JobRecord): Promise<PublishDisposition> {
      return new Promise<PublishDisposition>((resolve) => {
        deferreds.push(resolve);
      });
    },
  };
  const { executor, controller } = setup({
    publisher: hungPublisher,
    maxConcurrent: 1,
  });

  // Pass 1: A in `publishing` (hung).
  controller.enqueue(makeJob("job-a", { prNumber: 1 }));
  await controller.tick();
  executor.last().settle(DONE);
  await flush();
  assert.equal(controller.recordFor("job-a")!.state, "publishing");
  assert.equal(deferreds.length, 1, "A's publish is in flight (and hung)");

  // Pass 2: B enqueued; the next tick must dispatch B even though A's
  // publish is hung, because `countActive()` excludes `publishing`.
  controller.enqueue(makeJob("job-b", { prNumber: 2 }));
  await controller.tick();
  assert.equal(executor.invocations.length, 2, "B dispatches alongside the hung A");

  // Pass 3: settle B, which fires B's publish and hangs too. Then
  // enqueue C: the next tick must dispatch C even though BOTH A and
  // B are now in `publishing` (hung).
  executor.invocations[1]!.settle(DONE);
  await flush();
  assert.equal(controller.recordFor("job-b")!.state, "publishing");
  assert.equal(deferreds.length, 2, "B's publish is also in flight (and hung)");

  controller.enqueue(makeJob("job-c", { prNumber: 3 }));
  await controller.tick();
  assert.equal(
    executor.invocations.length,
    3,
    "C dispatches alongside two hung publishes — publishing is never a worker slot",
  );

  // Cleanup: resolve all hung publishers so the background promises
  // can run.
  for (const resolve of deferreds) resolve({ kind: "published" });
  await flush();
});

test("liveness: a hung publish does not consume a per-scope slot, so a same-scoped B on a different prKey can still dispatch", async () => {
  // Regression for joryirving review against fa40cdc. `scopeFull()`
  // previously counted a `publishing` record (any isActiveState) as
  // occupying a scope slot, even though `countActive()` excludes it.
  // With `maxConcurrent: 2`, `scopeKeyOf: () => "local-model"`, and
  // `scopeLimitOf: () => 1`, let A finish execution and hang in
  // `publishing` (no worker slot in use). B for an unrelated repo on
  // the same scope must still be able to dispatch.
  const deferred: { current: ((d: PublishDisposition) => void) | null } = { current: null };
  const hungPublisher: JobPublisher = {
    async publish(_record: JobRecord): Promise<PublishDisposition> {
      return new Promise<PublishDisposition>((resolve) => {
        deferred.current = resolve;
      });
    },
  };
  const { executor, controller } = setup({
    publisher: hungPublisher,
    maxConcurrent: 2,
    scopeKeyOf: () => "local-model",
    scopeLimitOf: (scopeKey) => (scopeKey === "local-model" ? 1 : 0),
  });

  controller.enqueue(makeJob("job-a", { prNumber: 1 }));
  await controller.tick();
  executor.last().settle(DONE);
  await flush();
  assert.equal(controller.recordFor("job-a")!.state, "publishing");
  assert.ok(deferred.current !== null, "A's publish is in flight (and hung)");

  controller.enqueue(makeJob("job-b", { prNumber: 2 }));
  await controller.tick();
  assert.equal(
    executor.invocations.length,
    2,
    "B dispatches even though A is hung in publishing — publishing is not a scope slot",
  );
  assert.equal(executor.invocations[1]!.record.job.jobId, "job-b");
  assert.equal(
    controller.recordFor("job-a")!.state,
    "publishing",
    "A's durable result is preserved while the publish is hung",
  );

  // Cleanup: resolve the hung publisher so the background promise can run.
  deferred.current!({ kind: "published" });
  await flush();
});

test("liveness: a hung publish on the prior generation does not strand a newer generation of the same prKey", async () => {
  // Regression for joryirving review against fa40cdc. When A is
  // stuck in `publishing` and B is enqueued for the same prKey, the
  // controller must (a) dispatch B (a `publishing`-with-result record
  // is not an active slot for the prKey), and (b) when A's late
  // publisher finally resolves, retire A as `superseded` instead of
  // overwriting B's verdict or durable state.
  const deferreds = new Map<string, (d: PublishDisposition) => void>();
  const hungPublisher: JobPublisher = {
    async publish(record: JobRecord): Promise<PublishDisposition> {
      return new Promise<PublishDisposition>((resolve) => {
        deferreds.set(record.job.jobId, resolve);
      });
    },
  };
  const { executor, controller } = setup({ publisher: hungPublisher });

  // A: enqueue, dispatch, settle, hung publish.
  controller.enqueue(makeJob("job-a", { prNumber: 1 }));
  await controller.tick();
  executor.last().settle(DONE);
  await flush();
  assert.equal(controller.recordFor("job-a")!.state, "publishing");
  assert.ok(deferreds.has("job-a"), "A's publish is in flight (and hung)");

  // B: enqueue for the same prKey. The enqueue flags A
  // `cancelRequested`; the next tick dispatches B.
  controller.enqueue(makeJob("job-b", { prNumber: 1 }));
  assert.equal(
    controller.recordFor("job-a")!.cancelRequested,
    true,
    "A is marked cancelRequested by B's enqueue",
  );
  await controller.tick();
  assert.equal(
    executor.invocations.length,
    2,
    "B dispatches even though A is hung in publishing on the same prKey",
  );
  assert.equal(executor.invocations[1]!.record.job.jobId, "job-b");

  // B's executor runs to completion and enters publishing while A
  // is still hung.
  const aBefore = controller.recordFor("job-a")!;
  const bBefore = controller.recordFor("job-b")!;
  assert.equal(aBefore.state, "publishing");
  assert.equal(bBefore.state, "running");
  executor.invocations[1]!.settle(DONE);
  await flush();
  assert.equal(
    controller.recordFor("job-b")!.state,
    "publishing",
    "B reaches publishing with its own result while A is still hung",
  );
  assert.equal(
    controller.recordFor("job-b")!.resultHeadSha,
    HEAD_SHA,
    "B's durable result is its own, independent of A's",
  );
  assert.ok(deferreds.has("job-b"), "B's publish is in flight (will resolve immediately)");

  // B's publish resolves first; B must complete normally.
  deferreds.get("job-b")!({ kind: "published" });
  await flush();
  assert.equal(
    controller.recordFor("job-b")!.state,
    "completed",
    "B completes normally when its publish resolves",
  );

  // A's late publisher resolution: A must retire as `superseded`,
  // not overwrite B as `completed` (B was its own non-terminal
  // sibling when A's publish finally resolved).
  deferreds.get("job-a")!({ kind: "published" });
  await flush();
  const aAfter = controller.recordFor("job-a")!;
  assert.equal(aAfter.state, "superseded", "A retires as superseded after the late publish");
  assert.equal(aAfter.failureReason, "superseded-by-newer-head");
  assert.equal(aAfter.supersededByJobId, "job-b");
  const bAfter = controller.recordFor("job-b")!;
  assert.equal(bAfter.state, "completed", "B's state is unchanged by A's late publish");
  assert.equal(bAfter.resultHeadSha, HEAD_SHA);
});

// ── operator cancellation (#1772) ───────────────────────────────────────

test("cancel: an unknown job id is refused without a mutation", () => {
  const { controller } = setup();
  controller.enqueue(makeJob("job-a"));
  assert.equal(controller.cancel("job-missing"), "unknown");
  assert.equal(controller.recordFor("job-missing"), null, "no record was created");
  assert.equal(controller.recordFor("job-a")!.state, "queued", "the queue is untouched");
});

test("cancel: a terminal record is refused without a mutation", async () => {
  const { executor, controller } = setup();
  controller.enqueue(makeJob("job-a"));
  await controller.tick();
  executor.last().settle(DONE);
  await flush();
  const before = controller.recordFor("job-a")!;
  assert.equal(before.state, "completed");

  assert.equal(controller.cancel("job-a"), "terminal");
  const after = controller.recordFor("job-a")!;
  assert.equal(after.state, "completed", "a settled generation is never re-settled");
  assert.equal(after.failureReason, before.failureReason);
  assert.equal(after.updatedAtMs, before.updatedAtMs, "nothing was mutated");
});

test("cancel: a queued record settles cancelled with the operator attribution", () => {
  const { controller } = setup();
  controller.enqueue(makeJob("job-a"));
  const before = controller.recordFor("job-a")!;

  assert.equal(controller.cancel("job-a"), "cancelled");
  const after = controller.recordFor("job-a")!;
  assert.equal(after.state, "cancelled");
  assert.equal(after.failureReason, "cancelled-by-operator");
  assert.equal(after.leaseOwner, "");
  assert.equal(after.leaseExpiresAtMs, 0);
  assert.ok(after.updatedAtMs >= before.updatedAtMs);
});

test("cancel: an active record is stamped, aborted, and settles cancelled — never superseded, never retried", async () => {
  const { executor, controller } = setup();
  controller.enqueue(makeJob("job-a"));
  await controller.tick();
  const inv = executor.last();
  assert.equal(inv.record.state, "running");

  assert.equal(controller.cancel("job-a"), "cancel-requested");
  const stamped = controller.recordFor("job-a")!;
  assert.equal(stamped.cancelRequested, true, "the cancellation is requested");
  assert.equal(
    stamped.supersededByJobId,
    "",
    "the operator's cancellation carries NO superseder — that absence is what distinguishes it",
  );
  assert.equal(inv.signal.aborted, true, "the live attempt is aborted");

  inv.settle(CANCELLED);
  await flush();
  const settled = controller.recordFor("job-a")!;
  assert.equal(settled.state, "cancelled");
  assert.equal(settled.failureReason, "cancelled-by-operator");
  assert.equal(settled.supersededByJobId, "", "never reported as superseded");
  assert.equal(settled.attempt, 1, "the attempt was spent once, never retried");

  // A cancelled generation is never re-dispatched.
  await controller.tick();
  assert.equal(executor.invocations.length, 1, "the cancelled generation never ran again");
});

test("cancel: a failed attempt of an operator-cancelled generation settles cancelled, never requeued", async () => {
  const { executor, controller } = setup();
  controller.enqueue(makeJob("job-a"));
  await controller.tick();
  const inv = executor.last();

  assert.equal(controller.cancel("job-a"), "cancel-requested");
  inv.settle(FAILED);
  await flush();
  const settled = controller.recordFor("job-a")!;
  assert.equal(settled.state, "cancelled", "a failure is not a retry after an operator cancellation");
  assert.equal(settled.failureReason, "cancelled-by-operator");

  await controller.tick();
  assert.equal(executor.invocations.length, 1, "the cancelled generation is never redispatched");
});

test("cancel: a shutdown never overwrites an operator cancellation's attribution (#1772)", async () => {
  // The operator cancelled the generation and the route acknowledged it;
  // the daemon then stops before the aborted attempt settles. The
  // generation still ends with the OPERATOR's attribution — the run
  // mirror reports `cancelled-by-operator` for the same record, so a
  // "shutdown" attribution here would make the two durable views
  // disagree.
  const { executor, controller } = setup();
  controller.enqueue(makeJob("job-a"));
  await controller.tick();
  assert.equal(controller.cancel("job-a"), "cancel-requested");
  assert.equal(executor.last().signal.aborted, true, "the live attempt is aborted");

  await controller.shutdown(0);
  const settled = controller.recordFor("job-a")!;
  assert.equal(settled.state, "cancelled");
  assert.equal(settled.failureReason, "cancelled-by-operator", "the operator's attribution survives the shutdown");
  assert.equal(settled.cancelRequested, true);
  assert.equal(settled.supersededByJobId, "");
});

test("enqueue: a newer generation never overwrites an operator cancellation's attribution (#1772)", async () => {
  const { executor, controller } = setup();
  controller.enqueue(makeJob("job-a"));
  await controller.tick();
  const inv = executor.last();

  // The operator cancels the running generation.
  assert.equal(controller.cancel("job-a"), "cancel-requested");
  assert.equal(controller.recordFor("job-a")!.cancelRequested, true);
  assert.equal(controller.recordFor("job-a")!.supersededByJobId, "");

  // A newer head arrives before the aborted attempt settles: the
  // superseder is NOT stamped onto the operator-cancelled record.
  const result = controller.enqueue(makeJob("job-b"));
  assert.equal(result.disposition, "superseded-running");
  const stamped = controller.recordFor("job-a")!;
  assert.equal(stamped.cancelRequested, true, "the cancellation flag stays");
  assert.equal(
    stamped.supersededByJobId,
    "",
    "the superseder is never stamped onto an operator-cancelled record",
  );

  // The aborted attempt settles: the operator's attribution survives.
  inv.settle(CANCELLED);
  await flush();
  const settled = controller.recordFor("job-a")!;
  assert.equal(settled.state, "cancelled");
  assert.equal(settled.failureReason, "cancelled-by-operator");
  assert.equal(settled.supersededByJobId, "", "never reported as superseded");
});

test("cancel: cancelling an already-superseded active generation converts it to the operator's attribution (#1772 race)", async () => {
  // The race: generation A runs; a newer head enqueues B, so A carries
  // the supersession stamp (cancelRequested + supersededByJobId +
  // abort). Before A's attempt settles, the operator clicks Cancel on
  // A. The seam answers `cancel-requested` — the admin route will
  // acknowledge 200 — so the durable record MUST settle with the
  // operator's attribution, never supersession-shaped.
  const { executor, controller } = setup();
  controller.enqueue(makeJob("job-a"));
  await controller.tick();
  const inv = executor.last();

  controller.enqueue(makeJob("job-b"));
  const supersessionStamped = controller.recordFor("job-a")!;
  assert.equal(supersessionStamped.cancelRequested, true, "the supersession aborted A");
  assert.equal(supersessionStamped.supersededByJobId, "job-b", "the superseder is stamped before the click");

  assert.equal(controller.cancel("job-a"), "cancel-requested");
  const stamped = controller.recordFor("job-a")!;
  assert.equal(stamped.cancelRequested, true);
  assert.equal(
    stamped.supersededByJobId,
    "",
    "the operator's click CONVERTS the attribution: the acknowledgement cannot outlive a supersession stamp",
  );

  inv.settle(CANCELLED);
  await flush();
  const settled = controller.recordFor("job-a")!;
  assert.equal(settled.state, "cancelled");
  assert.equal(settled.failureReason, "cancelled-by-operator", "never cancelled-by-supersession");
  assert.equal(settled.supersededByJobId, "", "never reported as superseded");
  assert.ok(isOperatorCancellation(settled));

  // The newer generation is untouched: it still owns the prKey.
  assert.equal(controller.recordFor("job-b")!.state, "queued", "B keeps the newer head");
});

test("cancel: a failed settle of an already-superseded, operator-cancelled generation never reads as superseded (#1772 race)", async () => {
  // Same race as above; the aborted worker dies with `failed` instead
  // of `cancelled`. Before the operator's click converted the record,
  // this settle path retired A as `superseded` — contradicting the
  // cancellation the admin route had already acknowledged.
  const { executor, controller } = setup();
  controller.enqueue(makeJob("job-a"));
  await controller.tick();
  const inv = executor.last();

  controller.enqueue(makeJob("job-b"));
  assert.equal(controller.recordFor("job-a")!.supersededByJobId, "job-b");

  assert.equal(controller.cancel("job-a"), "cancel-requested");
  inv.settle(FAILED);
  await flush();
  const settled = controller.recordFor("job-a")!;
  assert.equal(settled.state, "cancelled", "the operator's cancellation outranks the failed settle");
  assert.equal(settled.failureReason, "cancelled-by-operator");
  assert.equal(settled.supersededByJobId, "", "never reported as superseded");

  await controller.tick();
  assert.equal(
    executor.invocations.filter((invocation) => invocation.record.job.jobId === "job-a").length,
    1,
    "the cancelled generation is never requeued or rerun",
  );
});

test("cancel: a record settled by the operator still classifies as an operator cancellation (#1772)", () => {
  const { controller } = setup();
  controller.enqueue(makeJob("job-a"));
  assert.equal(controller.cancel("job-a"), "cancelled");
  const settled = controller.recordFor("job-a")!;
  assert.equal(settled.state, "cancelled");
  assert.equal(settled.failureReason, "cancelled-by-operator");
  assert.equal(settled.cancelRequested, true, "the cancellation stays recorded");
  assert.equal(settled.supersededByJobId, "");
  assert.equal(
    isOperatorCancellation(settled),
    true,
    "the SETTLED record still classifies as the operator's cancellation (the run mirror's reason agrees)",
  );
});

test("publish: a publish that already succeeded settles completed, not cancelled (#1772)", async () => {
  // The publish is in flight when the operator cancels: the review
  // comment still lands on the forge, and a cancellation cannot
  // unpublish it — the truthful account is `completed`.
  const deferred: { current: ((d: PublishDisposition) => void) | null } = { current: null };
  const hungPublisher: JobPublisher = {
    async publish(_record: JobRecord): Promise<PublishDisposition> {
      return new Promise<PublishDisposition>((resolve) => {
        deferred.current = resolve;
      });
    },
  };
  const { executor, controller } = setup({ publisher: hungPublisher });
  controller.enqueue(makeJob("job-a"));
  await controller.tick();
  executor.last().settle(DONE);
  await flush();
  assert.equal(controller.recordFor("job-a")!.state, "publishing");
  assert.notEqual(deferred.current, null, "the publish is in flight");

  // A publication that is ALREADY in flight cannot promise an
  // operator-cancelled run: the forge side effect may already have
  // landed. The seam says so instead of reporting an applied
  // cancellation (#1772).
  assert.equal(controller.cancel("job-a"), "publish-undetermined");
  assert.equal(controller.recordFor("job-a")!.cancelRequested, true, "the operator's intent is still registered");

  deferred.current!({ kind: "published" });
  await flush();
  const settled = controller.recordFor("job-a")!;
  assert.equal(settled.state, "completed", "the published review is not reported as cancelled");
  assert.equal(settled.failureReason, "", "no cancellation is reported over a published review");
});

test("publish: an in-flight publication that fails settles cancelled-by-operator (#1772)", async () => {
  // The publication was already in flight when the operator cancelled,
  // and it FAILED: the review never reached the forge, so the
  // generation settles with the operator's attribution — and no retry
  // publishes it afterwards.
  const deferred: { current: ((d: PublishDisposition) => void) | null } = { current: null };
  const calls: number[] = [];
  const hungPublisher: JobPublisher = {
    async publish(_record: JobRecord): Promise<PublishDisposition> {
      calls.push(1);
      return new Promise<PublishDisposition>((resolve) => {
        deferred.current = resolve;
      });
    },
  };
  const { clock, executor, controller } = setup({ publisher: hungPublisher });
  controller.enqueue(makeJob("job-a"));
  await controller.tick();
  executor.last().settle(DONE);
  await flush();
  assert.equal(controller.recordFor("job-a")!.state, "publishing");

  assert.equal(controller.cancel("job-a"), "publish-undetermined");
  deferred.current!({ kind: "retry" });
  await flush();
  const settled = controller.recordFor("job-a")!;
  assert.equal(settled.state, "cancelled", "a publication that failed leaves the operator's cancellation in charge");
  assert.equal(settled.failureReason, "cancelled-by-operator");

  // The retry never fires for an operator-cancelled generation.
  clock.t += 1_000;
  await controller.tick();
  assert.equal(calls.length, 1, "the cancelled generation is never published again");
  assert.equal(controller.recordFor("job-a")!.state, "cancelled");
});

test("publish: an operator-cancelled generation is never published and settles cancelled-by-operator (#1772)", async () => {
  // The first publish attempt failed: the generation awaits a retry.
  // The operator cancels before the retry fires — the retry must never
  // publish, and the generation settles with the operator's reason.
  const publisher = new RecordingPublisher([{ kind: "retry" }]);
  const { clock, executor, controller } = setup({ publisher });
  controller.enqueue(makeJob("job-a"));
  await controller.tick();
  executor.last().settle(DONE);
  await flush();
  assert.equal(controller.recordFor("job-a")!.state, "publishing");
  assert.equal(publisher.calls.length, 1, "the first publish attempt happened");

  assert.equal(controller.cancel("job-a"), "cancel-requested");
  clock.t += 500;
  await controller.tick();
  assert.equal(publisher.calls.length, 1, "the retry never fires for a cancelled generation");
  const settled = controller.recordFor("job-a")!;
  assert.equal(settled.state, "cancelled");
  assert.equal(settled.failureReason, "cancelled-by-operator");
});
