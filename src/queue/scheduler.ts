/** Durable review-queue controller (#731): the scheduling brain.
 *
 * A deterministic core driven by an injected clock (`nowMs`); the only
 * asynchrony is the executor/publisher seams. NO `setTimeout`/
 * `setInterval` lives in this module — callers drive `tick()` (and the
 * shutdown drain) on their own timer, and tests drive time through the
 * injected clock.
 *
 * Invariants: at most one active record per `prIdentityKey`; at most one
 * dispatch per prKey per pass (round-robin starvation isolation); every
 * mutation batch persists through `store.save`; records are frozen and
 * never mutated in place; every dispatch takes a UNIQUE lease-owner
 * token, and a late executor resolution whose token no longer matches is
 * revoked (no-op), never resurrecting a requeued generation; a failed or
 * rejected executor settle for a supersession-aborted generation is
 * retired as `superseded`, never requeued; the
 * supersession gate is checked before EVERY publish attempt AND again
 * after a publish resolves (a late publish resolution from a generation
 * that was superseded mid-flight is retired, not allowed to overwrite
 * the trailing generation's verdict or durable state). All uncertain
 * state fails closed.
 *
 * Liveness: `countActive()`, `hasActiveFor()`, and `scopeFull()` all
 * exclude `publishing`-with-result records (a publishing record holds
 * its durable result and is just waiting for a forge side-effect — it
 * is NOT a worker or scope slot), and the publish path is
 * fire-and-forget (`tick()` never awaits `publisher.publish`). A hung
 * publisher therefore cannot block `tick()`, dispatch of unrelated
 * prKeys, dispatch of a newer generation of the same prKey, or
 * `shutdown(drainMs)`'s drain loop — a poison publisher cannot starve
 * the rest of the queue. The in-flight slot is tracked in
 * `publishInFlight` so a record is never published twice concurrently.
 */

import type { ReviewJob } from "../jobs/types.js";
import { isExpired } from "../jobs/staleness.js";
import type { QueueSnapshot, QueueStore } from "./store.js";
import {
  leaseIsValid,
  reconcileRecoveredSnapshot,
  validateReviewJob,
  withRenewedLease,
} from "./store.js";
import type { JobRecord } from "./types.js";
import {
  isActiveState,
  isOperatorCancellation,
  isTerminalState,
  newJobRecord,
  OPERATOR_CANCELLATION_REASON,
  prIdentityKey,
  runFailureReason,
  withState,
} from "./types.js";

/** What an executor reports when its run resolves. */
export interface ExecutionOutcome {
  readonly status: "completed" | "failed" | "cancelled";
  /** Head the result was computed for; "" unless status completed. */
  readonly resultHeadSha: string;
  /** Infrastructure failure category; "" unless failed. */
  readonly failureCategory: string;
}

/** Worker seam. Must observe `signal`: on abort, settle with status
 * `"cancelled"` promptly. */
export interface JobExecutor {
  start(record: JobRecord, signal: AbortSignal): Promise<ExecutionOutcome>;
}

/** What one publish call tells the scheduler about the generation:
 *
 * - `published` — the result is on the forge; the generation settles
 *   `completed`.
 * - `refused` — the publication was TERMINALLY refused (#1792): nothing
 *   reached the forge and no retry can change that. The generation settles
 *   `failed` carrying the reason, so the queue record and the control
 *   plane's run mirror tell the same story.
 * - `retry` — retry later from the durable record (no executor rerun);
 *   the generation stays `publishing` with backoff. */
export type PublishDisposition =
  | { readonly kind: "published" }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "retry" };

/** Publication seam: idempotent publish of the durable result; reports
 * which terminal outcome (or retry-later) the call established. */
export interface JobPublisher {
  publish(record: JobRecord): Promise<PublishDisposition>;
}

/** Controller configuration; all timing in epoch-ms / durations. */
export interface SchedulerOptions {
  /** Global active bound, integer >= 1. */
  readonly maxConcurrent: number;
  /** Settle/debounce window for fresh enqueues; 0 = no settle. */
  readonly settleWindowMs: number;
  /** Lease TTL, finite > 0. */
  readonly leaseTtlMs: number;
  /** Attempts per generation before terminal failure, integer >= 1. */
  readonly maxAttempts: number;
  /** Exponential-backoff base, integer >= 0. */
  readonly retryBaseMs: number;
  /** Backoff cap, >= retryBaseMs. */
  readonly retryMaxMs: number;
  /** Optional per-scope sub-limits (profile/model/executor): maps a
   * record to a scope key; "" = no scope limit. */
  readonly scopeKeyOf?: (record: JobRecord) => string;
  /** Cap for a scope key (>= 1); unbounded scopes return 0. */
  readonly scopeLimitOf?: (scopeKey: string) => number;
  /** The worker seam. */
  readonly executor: JobExecutor;
  /** Publication seam; absent => publishing completes directly. */
  readonly publisher?: JobPublisher;
}

/** What `enqueue` did: plain new generation, no-op duplicate, or a
 * supersession of an older queued / active generation. */
export type EnqueueDisposition =
  | "queued"
  | "duplicate"
  | "superseded-queued"
  | "superseded-running";

/** Result of `enqueue`. */
export interface EnqueueResult {
  readonly disposition: EnqueueDisposition;
  readonly jobId: string;
}

function requirePositiveInteger(value: number, label: string): void {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new RangeError(
      `${label} must be an integer >= 1, got ${String(value)}`,
    );
  }
}

function requireNonNegativeInteger(value: number, label: string): void {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new RangeError(
      `${label} must be an integer >= 0, got ${String(value)}`,
    );
  }
}

/** The durable scheduling controller: enqueue/coalesce, settle-window
 * dispatch, leases, bounded retries, supersession, publish retry, and
 * drain-then-cancel shutdown. Deterministic given the injected clock. */
export class ReviewQueueController {
  private readonly store: QueueStore;
  private readonly options: SchedulerOptions;
  private readonly nowMsFn: () => number;
  private readonly records = new Map<string, JobRecord>();
  /** One executor controller per jobId, tagged with the dispatch token
   * that created it, so a stale settle can release only its own entry. */
  private readonly controllers = new Map<
    string,
    { controller: AbortController; token: string }
  >();
  /** JobIds whose durable-result publish call is still pending; a
   * concurrent pass must not overlap them. */
  private readonly publishInFlight = new Set<string>();
  private leaseTokenCounter = 0;
  private closed = false;
  private loaded = false;

  /** Build a controller over a durable store. Fails closed: every
   * option is validated (RangeError) before the constructor returns;
   * no store I/O happens here (state loads lazily on first use). */
  constructor(store: QueueStore, options: SchedulerOptions, nowMs: () => number) {
    if (store === null || typeof store !== "object") {
      throw new RangeError("store must be a QueueStore object");
    }
    if (options === null || typeof options !== "object") {
      throw new RangeError("options must be a SchedulerOptions object");
    }
    if (typeof nowMs !== "function") {
      throw new RangeError("nowMs must be a function");
    }
    if (
      options.executor === null ||
      typeof options.executor !== "object" ||
      typeof options.executor.start !== "function"
    ) {
      throw new RangeError("options.executor must provide start()");
    }
    requirePositiveInteger(options.maxConcurrent, "maxConcurrent");
    requireNonNegativeInteger(options.settleWindowMs, "settleWindowMs");
    if (
      typeof options.leaseTtlMs !== "number" ||
      !Number.isFinite(options.leaseTtlMs) ||
      options.leaseTtlMs <= 0
    ) {
      throw new RangeError(
        `leaseTtlMs must be a finite number > 0, got ${String(options.leaseTtlMs)}`,
      );
    }
    requirePositiveInteger(options.maxAttempts, "maxAttempts");
    requireNonNegativeInteger(options.retryBaseMs, "retryBaseMs");
    if (
      typeof options.retryMaxMs !== "number" ||
      !Number.isFinite(options.retryMaxMs) ||
      options.retryMaxMs < options.retryBaseMs
    ) {
      throw new RangeError(
        `retryMaxMs must be a finite number >= retryBaseMs (${String(options.retryBaseMs)}), got ${String(options.retryMaxMs)}`,
      );
    }
    this.store = store;
    this.options = options;
    this.nowMsFn = nowMs;
  }

  /** True after `shutdown` closed intake. */
  get intakeClosed(): boolean {
    return this.closed;
  }

  /** Crash recovery: load the durable snapshot, reconcile abandoned
   * active states (`reconcileRecoveredSnapshot`), adopt the result, and
   * persist it. Returns the moved jobIds. */
  recover(): { requeued: string[]; failed: string[] } {
    const reconciled = reconcileRecoveredSnapshot(
      this.store.load(),
      this.nowMsFn(),
      this.options.maxAttempts,
    );
    this.adopt(reconciled.snapshot);
    this.store.save(reconciled.snapshot);
    return { requeued: reconciled.requeued, failed: reconciled.failed };
  }

  /** Enqueue a job as a new generation. Throws `Error("intake closed")`
   * after shutdown. Throws `RangeError` when the job violates the
   * `ReviewJob` contract (the same rules the durable store enforces) —
   * BEFORE any mutation, so a refused enqueue leaves the queue exactly
   * as it found it. A jobId already present is a `duplicate` (no state
   * change); older queued records for the same prKey become
   * `superseded`, active records get `cancelRequested` + executor abort,
   * and the new record always enters `queued` with the settle window. */
  enqueue(job: ReviewJob): EnqueueResult {
    // Validate before ANY mutation: an enqueue that cannot name its
    // generation must leave the queue exactly as it found it.
    if (
      job === null ||
      typeof job !== "object" ||
      typeof job.jobId !== "string" ||
      job.jobId === ""
    ) {
      throw new RangeError("enqueue: job.jobId must be a non-empty string");
    }
    if (this.closed) {
      throw new Error("intake closed");
    }
    // Validate the WHOLE job before ANY mutation: a job that violates
    // the `ReviewJob` contract would be rejected by the durable store
    // at save time — after this.records was already mutated — so the
    // queue would keep a record the store refused. Refuse it here, at
    // intake, and carry the store's rebuilt (frozen) job so the
    // caller's own object can never reach the queue.
    const validatedJob = validateReviewJob(job);
    if (validatedJob === null) {
      throw new RangeError("enqueue: job is not a valid ReviewJob");
    }
    this.ensureLoaded();
    const now = this.nowMsFn();
    // Read the identity from the VALIDATED job, never from the caller's
    // object: a job with getters can return different values on
    // successive reads, and the scope key the supersession sweep
    // compares against must be the one the record actually carries.
    const jobId = validatedJob.jobId;
    if (this.records.has(jobId)) {
      return { disposition: "duplicate", jobId };
    }
    const prKey = prIdentityKey(validatedJob);
    let supersededQueued = false;
    let supersededRunning = false;
    for (const existing of [...this.records.values()]) {
      if (existing.prKey !== prKey) continue;
      const existingId = existing.job.jobId;
      if (existing.state === "queued") {
        this.records.set(
          existingId,
          Object.freeze({
            ...withState(existing, "superseded", now),
            failureReason: "superseded-by-newer-head",
            supersededByJobId: jobId,
          }),
        );
        supersededQueued = true;
      } else if (isActiveState(existing.state)) {
        // Stamp the superseder jobId on the existing record so the
        // eventual `superseded` transition (from `runPublish` after a
        // hung publish resolves, from `expireLeases` if the lease
        // dies first, or from the executor's cancellation settle) can
        // attribute the supersession even after the superseder itself
        // has reached a terminal state.
        //
        // An OPERATOR-cancelled record keeps its (empty) superseder: the
        // operator cancelled THIS generation, and a newer head arriving
        // afterwards does not change why it ended. Stamping the
        // superseder here would make the record read as a supersession
        // and erase the operator's attribution (#1772).
        this.records.set(
          existingId,
          Object.freeze({
            ...existing,
            cancelRequested: true,
            ...(isOperatorCancellation(existing) ? {} : { supersededByJobId: jobId }),
          }),
        );
        const entry = this.controllers.get(existingId);
        if (entry !== undefined) entry.controller.abort();
        supersededRunning = true;
      }
    }
    this.records.set(
      jobId,
      newJobRecord(validatedJob, now, this.options.settleWindowMs),
    );
    this.save();
    const disposition: EnqueueDisposition = supersededRunning
      ? "superseded-running"
      : supersededQueued
        ? "superseded-queued"
        : "queued";
    return { disposition, jobId };
  }

  /** Cancel one generation, by job id (#1772): the queue's OWN
   *  cancellation seam.
   *
   *  WHY the queue owns it: the queue is the scheduling truth — only it
   *  can abort a live attempt, release its lease, and settle the record.
   *  An operator's cancellation is NOT a supersession: the record
   *  settles `cancelled` with the operator attribution
   *  (`cancelled-by-operator`), never `superseded` — the operator's
   *  intent ("stop this review") must never be reported as "a newer
   *  head replaced it".
   *
   *  - `unknown` — no record with that id (no mutation);
   *  - `terminal` — the record already settled (no mutation);
   *  - `cancelled` — a `queued` record settled `cancelled` now;
   *  - `cancel-requested` — an active record was stamped and its
   *    executor aborted; the attempt settles `cancelled` when it
   *    observes the abort;
   *  - `publish-undetermined` — the generation is `publishing` and its
   *    publication attempt was FIRED, so the outcome is not determined
   *    here: the forge side effect may already have landed and it
   *    cannot be undone, so the cancellation cannot guarantee an
   *    operator-cancelled terminal state (#1772). The operator's intent
   *    is still REGISTERED — the stamp stops a would-be retry and a
   *    publication that fails settles the generation
   *    `cancelled-by-operator` — but the terminal state belongs to the
   *    publication's outcome, so the caller must not report an applied
   *    cancellation.
   *
   *  The stamp carries NO superseding job id: that absence is exactly
   *  what distinguishes the operator's cancellation from a supersession
   *  (`isOperatorCancellation`). An already-superseded-but-unsettled
   *  active record is CONVERTED to the operator attribution here, so a
   *  cancellation acknowledgement is never contradicted by the durable
   *  record. */
  cancel(jobId: string): "cancelled" | "cancel-requested" | "publish-undetermined" | "unknown" | "terminal" {
    this.ensureLoaded();
    const record = this.records.get(jobId);
    if (record === undefined) return "unknown";
    if (isTerminalState(record.state)) return "terminal";
    const now = this.nowMsFn();
    if (record.state === "queued") {
      // A queued generation holds no worker: it settles immediately.
      this.settleOperatorCancellation(jobId, record, now);
      this.save();
      return "cancelled";
    }
    // An active generation: the attempt is aborted and its own settle
    // reports the cancellation. `supersededByJobId` is CLEARED — the
    // operator's cancellation is distinguishable by exactly that.
    //
    // The clear also wins the supersession race (#1772): a newer
    // generation may already have stamped this record
    // (`cancelRequested` + `supersededByJobId` + abort) before the
    // operator clicked Cancel. The stamp would keep the record
    // supersession-shaped at settle time (`cancelled-by-supersession`,
    // or `superseded` on a failed settle) while the seam had already
    // acknowledged the operator's cancellation. Once the operator's
    // intent is registered it OWNS the attribution — the same rule the
    // enqueue sweep applies in the other order, where an
    // operator-cancelled record keeps its empty superseder. The
    // newer generation runs regardless: this only says why THIS
    // generation ended.
    //
    // A generation whose PUBLICATION outcome is not determined here is
    // the one case the caller cannot report as an applied cancellation:
    // the forge side effect may already have landed, and it cannot be
    // undone. The record's publication attempt is FIRED (no pending
    // publish backoff) — the attempt is in flight, or it was and this
    // process lost the answer (the marker survives a crash). The
    // operator's intent is still REGISTERED (the stamp stops a
    // would-be retry and a publication that fails settles
    // `cancelled-by-operator`), but the terminal state is the
    // publication's outcome — so the seam says `publish-undetermined`
    // and the caller answers "accepted, undetermined" instead of the
    // applied-cancellation 200 contract (#1772).
    const publicationUndetermined =
      record.state === "publishing" && record.resultHeadSha !== "" && record.nextRetryAtMs === 0;
    this.records.set(
      jobId,
      Object.freeze({
        ...record,
        cancelRequested: true,
        supersededByJobId: "",
      }),
    );
    const entry = this.controllers.get(jobId);
    if (entry !== undefined) entry.controller.abort();
    this.save();
    return publicationUndetermined ? "publish-undetermined" : "cancel-requested";
  }

  /** One scheduling pass: lease expiry, deadline expiry, publish
   * retries, then dispatch (only while intake is open). Idempotent; safe
   * on a timer or after every event. Persists once at the end.
   *
   * Publish retries are FIRE-AND-FORGET: a hung `publisher.publish`
   * never blocks `tick()`. The durable result is committed before the
   * external call is fired (so a process death during a publish leaves
   * the record `publishing` for `recover()` to keep), and the in-flight
   * publish slot is tracked in `publishInFlight` so the next `tick()`
   * skips that record until the background promise settles. */
  async tick(): Promise<void> {
    this.ensureLoaded();
    const now = this.nowMsFn();
    this.expireLeases(now);
    this.expireDeadlines(now);
    this.retryPublishes(now);
    // Once intake is closed no new work may start; the lease/publish
    // maintenance above still runs.
    if (!this.closed) this.dispatchEligible(now);
    this.save();
  }

  /** Worker heartbeat: renew the lease when it belongs to `owner` and
   * is still live. False (no change) when the lease is lost. */
  heartbeat(jobId: string, owner: string): boolean {
    this.ensureLoaded();
    const record = this.records.get(jobId);
    if (record === undefined) return false;
    const now = this.nowMsFn();
    if (!leaseIsValid(record, owner, now)) return false;
    this.records.set(jobId, withRenewedLease(record, owner, now, this.options.leaseTtlMs));
    this.save();
    return true;
  }

  /** Feed a RECOVERED execution's terminal outcome into the queue without
   * a new dispatch (#1348): after a controller restart the daemon asks the
   * executor seam (`reconcile`) what became of an abandoned worker and, if
   * the execution settled, routes the result here instead of letting the
   * queue redispatch and rerun the model (#733: a settled reconciliation
   * result "MUST NOT be rerun").
   *
   * The seam applies ONLY to a record this process does not currently have
   * in flight — `starting`/`running` with no live dispatch entry (the
   * in-process handle map was empty at restart). A record a live dispatch
   * owns, a `publishing` record (the retry path already owns its
   * republication), and terminal records refuse (`false`, no change). The
   * outcome itself is validated like an executor settle: the same
   * supersession/attempts/backoff rules apply, and a late duplicate is
   * revoked by the same lease-owner check. */
  async resolveRecovered(jobId: string, outcome: ExecutionOutcome): Promise<boolean> {
    this.ensureLoaded();
    const record = this.records.get(jobId);
    if (record === undefined || isTerminalState(record.state)) return false;
    if (record.state !== "starting" && record.state !== "running") return false;
    // A live in-process dispatch owns this record; its own settle path
    // must stay the only writer.
    if (this.controllers.has(jobId)) return false;
    // The recovered record carries its persisted lease owner; settle's
    // lease-token check accepts exactly that owner and nothing else.
    const token = record.leaseOwner;
    if (token === "") return false;
    await this.settle(jobId, token, outcome);
    return true;
  }

  /** Take over an ACTIVE record's lease after a controller restart
   * (#1348).
   *
   * WHY: a recovered record whose worker is PROVABLY alive must never
   * become dispatchable again — a redispatch runs the same review twice
   * (duplicate model spend). `recover()` requeues every active record
   * whose lease is absent or expired, so the daemon needs a seam that
   * claims the record FIRST and keeps its lease alive while it
   * re-reconciles the orphaned worker.
   *
   * The claim is deliberately narrow, and an uncertain claim changes
   * NOTHING: the record must exist, be in `starting`/`running`, have NO
   * in-process dispatch entry (a live dispatch owns its own settle path
   * and must stay the only writer), and the owner token must be a
   * non-empty string. The claim takes the lease (owner, expiry,
   * `updatedAtMs`) and persists it, so the expiry path sees a live lease
   * and leaves the record alone. */
  adoptRecovered(jobId: string, owner: string): boolean {
    if (typeof owner !== "string" || owner === "") return false;
    this.ensureLoaded();
    const record = this.records.get(jobId);
    if (record === undefined) return false;
    if (record.state !== "starting" && record.state !== "running") return false;
    // A live in-process dispatch owns this record; its own settle path
    // must stay the only writer.
    if (this.controllers.has(jobId)) return false;
    const now = this.nowMsFn();
    this.records.set(jobId, withRenewedLease(record, owner, now, this.options.leaseTtlMs));
    this.save();
    return true;
  }

  /** Stop intake, drain active work for up to `drainMs` of the injected
   *  clock (driving `tick` + microtask flushes — NO real sleeping; the
   *  drain is bounded at 128 passes and stops early once a pass makes no
   *  observable progress), then abort the remaining executors, cancel
   *  their records (`failureReason` "shutdown" — an OPERATOR-cancelled
   *  record keeps the operator's attribution instead, #1772), and
   *  persist. A `publishing` record holding its durable result is never
   *  cancelled: it stays `publishing` for the next boot / a later tick
   *  to retry. */
  async shutdown(drainMs: number): Promise<void> {
    this.closed = true;
    const budget =
      typeof drainMs === "number" && Number.isFinite(drainMs) && drainMs > 0
        ? drainMs
        : 0;
    const start = this.nowMsFn();
    let previous = this.drainFingerprint();
    for (let pass = 0; pass < 128; pass += 1) {
      if (this.countActive() === 0) break;
      if (this.nowMsFn() - start >= budget) break;
      await this.tick();
      // Flush microtasks (executor/publisher resolutions) without any
      // timer: settle is async but never awaits a real timeout.
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      const next = this.drainFingerprint();
      if (next === previous) break;
      previous = next;
    }
    for (const entry of this.controllers.values()) entry.controller.abort();
    this.controllers.clear();
    const now = this.nowMsFn();
    for (const [jobId, record] of [...this.records.entries()]) {
      if (!isActiveState(record.state)) continue;
      if (record.state === "publishing" && record.resultHeadSha !== "") {
        continue;
      }
      // An operator-cancelled generation keeps the OPERATOR's attribution:
      // the cancellation the admin route already acknowledged is the
      // proximate cause of the end, and the control plane's run mirror
      // reports `cancelled-by-operator` for the same record. A "shutdown"
      // attribution here would contradict the acknowledgement the route
      // gave and make the two durable views disagree (#1772).
      if (isOperatorCancellation(record)) {
        this.settleOperatorCancellation(jobId, record, now);
        continue;
      }
      this.records.set(
        jobId,
        Object.freeze({
          ...withState(record, "cancelled", now),
          failureReason: "shutdown",
          leaseOwner: "",
          leaseExpiresAtMs: 0,
        }),
      );
    }
    this.save();
  }

  /** The current durable-snapshot view of the queue (frozen). */
  snapshot(): QueueSnapshot {
    this.ensureLoaded();
    const snapshot: QueueSnapshot = {
      version: 1,
      records: Object.freeze([...this.records.values()]),
    };
    return Object.freeze(snapshot);
  }

  /** The record for a jobId, or null when unknown. */
  recordFor(jobId: string): JobRecord | null {
    this.ensureLoaded();
    return this.records.get(jobId) ?? null;
  }

  // ── internals ──────────────────────────────────────────────────────────

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.adopt(this.store.load());
    this.loaded = true;
  }

  private adopt(snapshot: QueueSnapshot): void {
    this.records.clear();
    this.controllers.clear();
    for (const record of snapshot.records) {
      const jobId = record.job.jobId;
      // Fail closed on a duplicate generation id: the shipped stores
      // reject one, but `adopt` is the seam where a custom `QueueStore`
      // backend feeds records in, and silently replacing the first
      // record would lose a generation.
      if (this.records.has(jobId)) {
        throw new Error("queue snapshot: duplicate job id in snapshot");
      }
      this.records.set(jobId, record);
    }
    this.loaded = true;
  }

  private save(): void {
    this.store.save(this.snapshot());
  }

  private countActive(): number {
    // A `publishing` record holds its durable result and is just
    // waiting for a forge side-effect (the publish call), which is NOT
    // a worker/model slot. Counting it here would let a hung publisher
    // starve unrelated prKeys under `maxConcurrent` and trap
    // `shutdown(drainMs)`'s drain loop behind a stuck external call.
    // Only `starting`/`running` records consume a worker slot;
    // `publishing` is excluded so a never-resolving publish cannot
    // monopolize executor concurrency.
    let count = 0;
    for (const record of this.records.values()) {
      if (record.state === "starting" || record.state === "running") {
        count += 1;
      }
    }
    return count;
  }

  private hasActiveFor(prKey: string): boolean {
    for (const record of this.records.values()) {
      if (record.prKey !== prKey) continue;
      if (!isActiveState(record.state)) continue;
      // A `publishing` record holding its durable result is just
      // waiting for a forge side-effect — it is NOT a worker slot.
      // Allow a newer generation for the same prKey to dispatch while
      // the previous one is stuck in a hung publish; the late
      // resolution is gated on the supersession re-check in
      // `runPublish`, so a stale publish can never overwrite the
      // trailing generation's verdict or durable state.
      if (record.state === "publishing" && record.resultHeadSha !== "") continue;
      return true;
    }
    return false;
  }

  private scopeKeyOf(record: JobRecord): string {
    return this.options.scopeKeyOf?.(record) ?? "";
  }

  private scopeFull(record: JobRecord): boolean {
    const scopeKey = this.scopeKeyOf(record);
    if (scopeKey === "") return false;
    const limit = this.options.scopeLimitOf?.(scopeKey) ?? 0;
    if (limit === 0) return false;
    let activeInScope = 0;
    for (const other of this.records.values()) {
      if (!isActiveState(other.state)) continue;
      // Mirror `countActive()`: a `publishing` record does NOT
      // consume a scope slot. Counting it would let a hung publisher
      // starve unrelated prKeys under per-scope caps even though no
      // model/worker slot is being used.
      if (other.state === "publishing" && other.resultHeadSha !== "") continue;
      if (this.scopeKeyOf(other) === scopeKey) activeInScope += 1;
    }
    return activeInScope >= limit;
  }

  private expireLeases(now: number): void {
    for (const [jobId, record] of [...this.records.entries()]) {
      if (!isActiveState(record.state)) continue;
      // A publishing record that already holds its durable result
      // finishes publishing or fails — an expired lease never requeues
      // completed work.
      if (record.state === "publishing" && record.resultHeadSha !== "") {
        continue;
      }
      if (record.leaseExpiresAtMs <= 0 || record.leaseExpiresAtMs > now) continue;
      this.abortAndForget(jobId);
      if (isOperatorCancellation(record)) {
        // The operator cancelled this generation and its worker died
        // before it observed the abort: the record settles `cancelled`
        // and is NEVER requeued — a requeue would resurrect a
        // generation the operator already cancelled (#1772).
        this.settleOperatorCancellation(jobId, record, now);
        continue;
      }
      if (record.attempt < this.options.maxAttempts) {
        const superseder = this.findSupersedingSibling(record);
        if (superseder !== null) {
          // Never resurrect a superseded generation: a newer
          // non-terminal sibling already owns the prKey.
          this.records.set(
            jobId,
            Object.freeze({
              ...withState(record, "superseded", now),
              failureReason: "superseded-by-newer-head",
              supersededByJobId: superseder,
              leaseOwner: "",
              leaseExpiresAtMs: 0,
            }),
          );
        } else {
          this.records.set(
            jobId,
            Object.freeze({
              ...withState(record, "queued", now),
              readyAtMs: now,
              nextRetryAtMs: 0,
              leaseOwner: "",
              leaseExpiresAtMs: 0,
              cancelRequested: false,
            }),
          );
        }
      } else {
        this.records.set(
          jobId,
          Object.freeze({
            ...withState(record, "failed", now),
            failureReason: "lease-expired-attempt-limit",
            leaseOwner: "",
            leaseExpiresAtMs: 0,
          }),
        );
      }
    }
  }

  private expireDeadlines(now: number): void {
    for (const [jobId, record] of [...this.records.entries()]) {
      if (isTerminalState(record.state)) continue;
      // A publishing record WITH a durable result finishes publishing
      // or fails — the deadline never cancels durable work.
      if (record.state === "publishing" && record.resultHeadSha !== "") continue;
      if (!isExpired(record.job, now)) continue;
      // The abandoned attempt's AbortController dies with the record —
      // no leaked controllers.
      this.abortAndForget(jobId);
      if (isOperatorCancellation(record)) {
        // The operator's cancellation is the reason the generation
        // ended; the deadline is not (#1772). The record settles
        // `cancelled` either way — only the attribution differs.
        this.settleOperatorCancellation(jobId, record, now);
        continue;
      }
      this.records.set(
        jobId,
        Object.freeze({
          ...withState(record, "cancelled", now),
          failureReason: "deadline-expired",
          leaseOwner: "",
          leaseExpiresAtMs: 0,
        }),
      );
    }
  }

  private retryPublishes(now: number): void {
    const publisher = this.options.publisher;
    if (publisher === undefined) return;
    for (const [jobId, record] of [...this.records.entries()]) {
      if (record.state !== "publishing") continue;
      if (record.resultHeadSha === "") continue;
      if (record.nextRetryAtMs !== 0 && record.nextRetryAtMs > now) continue;
      // A publish call for this record (settle or an earlier pass) is
      // still pending — never overlap invocations.
      if (this.publishInFlight.has(jobId)) continue;
      // The supersession gate is re-checked before EVERY publish
      // attempt: a superseded generation is retired, not published.
      if (!this.mayPublish(record)) {
        if (isOperatorCancellation(record)) {
          // The operator cancelled it: the durable result is never
          // published, and the generation settles `cancelled` with the
          // operator attribution (#1772).
          this.settleOperatorCancellation(jobId, record, now);
          continue;
        }
        this.records.set(
          jobId,
          Object.freeze({
            ...withState(record, "superseded", now),
            failureReason: "superseded-by-newer-head",
            supersededByJobId: this.findSupersedingSibling(record) ?? "",
            leaseOwner: "",
            leaseExpiresAtMs: 0,
          }),
        );
        continue;
      }
      // The retry attempt is FIRED: the publication's outcome is now
      // unknown until it resolves, so the record carries the attempt
      // marker (no pending backoff) BEFORE the call is fired. A crash
      // between the write and its outcome leaves the same marker in the
      // durable snapshot, so a later process reads the publication as
      // undetermined instead of assuming it never happened (#1772).
      const firing = Object.freeze({ ...record, nextRetryAtMs: 0, updatedAtMs: now });
      this.records.set(jobId, firing);
      this.save();
      // Fire-and-forget: a hung publisher must not block `tick()`,
      // dispatch of unrelated prKeys, or `shutdown(drainMs)`'s drain
      // loop. The background promise eventually settles, mutates the
      // record, and `save()`s; the next `tick()` that finds
      // `publishInFlight.has(jobId) === false` will re-fire if the
      // backoff has elapsed.
      this.firePublishRetry(jobId, firing, now);
    }
  }

  private dispatchEligible(now: number): void {
    const candidates = [...this.records.values()]
      .filter(
        (record) =>
          record.state === "queued" &&
          (record.readyAtMs === 0 || record.readyAtMs <= now) &&
          (record.nextRetryAtMs === 0 || record.nextRetryAtMs <= now),
      )
      .sort(
        (a, b) =>
          a.enqueuedAtMs - b.enqueuedAtMs ||
          (a.job.jobId < b.job.jobId ? -1 : a.job.jobId > b.job.jobId ? 1 : 0),
      );
    const dispatchedPrKeys = new Set<string>();
    for (const candidate of candidates) {
      if (dispatchedPrKeys.has(candidate.prKey)) continue;
      if (this.hasActiveFor(candidate.prKey)) continue;
      // Defensive: a queued record with a newer non-terminal sibling is
      // a stale generation enqueue should already have superseded.
      if (this.findSupersedingSibling(candidate) !== null) continue;
      if (this.countActive() >= this.options.maxConcurrent) break;
      if (this.scopeFull(candidate)) continue;
      this.start(candidate, now);
      dispatchedPrKeys.add(candidate.prKey);
    }
  }

  private start(record: JobRecord, now: number): void {
    const jobId = record.job.jobId;
    // Lease tokens are UNIQUE per dispatch: a late resolution from an
    // abandoned attempt can never match the live lease.
    this.leaseTokenCounter += 1;
    const token = `lease-${jobId.slice(0, 8)}-${this.leaseTokenCounter}`;
    const running: JobRecord = Object.freeze({
      ...withState(withState(record, "starting", now), "running", now),
      attempt: record.attempt + 1,
      leaseOwner: token,
      leaseExpiresAtMs: now + this.options.leaseTtlMs,
    });
    this.records.set(jobId, running);
    const controller = new AbortController();
    this.controllers.set(jobId, { controller, token });
    this.options.executor.start(running, controller.signal).then(
      (outcome: ExecutionOutcome) => {
        void this.settle(jobId, token, outcome).catch(() => undefined);
      },
      (err: unknown) => {
        const message = err instanceof Error ? err.message : "";
        void this.settle(jobId, token, {
          status: "failed",
          resultHeadSha: "",
          failureCategory: message !== "" ? message : "executor-error",
        }).catch(() => undefined);
      },
    );
  }

  /** Resolve one executor outcome. Revoked (no-op) when the record is
   * gone, terminal, or its lease token no longer matches (a late
   * resolution from a generation the scheduler already abandoned). */
  private async settle(
    jobId: string,
    token: string,
    outcome: ExecutionOutcome,
  ): Promise<void> {
    const record = this.records.get(jobId);
    if (
      record === undefined ||
      isTerminalState(record.state) ||
      record.leaseOwner !== token
    ) {
      // A revoked settle must still not leak its controller entry —
      // but it must never drop the LIVE dispatch's entry either.
      this.releaseController(jobId, token);
      return;
    }
    const now = this.nowMsFn();
    // The operator's cancellation outranks every other outcome (#1772):
    // the generation settles `cancelled` with the operator attribution —
    // never `superseded` (a false attribution) and never a retry (a
    // requeued generation would run a review the operator cancelled).
    if (isOperatorCancellation(record)) {
      this.settleOperatorCancellation(jobId, record, now);
      this.releaseController(jobId, token);
      this.save();
      return;
    }
    if (outcome.status === "completed") {
      await this.settleCompleted(jobId, token, record, outcome, now);
    } else if (outcome.status === "failed") {
      // Never resurrect a superseded generation: a supersession-aborted
      // executor that fails (or rejects) is retired with its
      // supersession attribution, not requeued. Requeuing it would let
      // the obsolete generation win the next dispatch against its
      // replacement when both carry the same enqueue timestamp and the
      // replacement's jobId is lexicographically smaller (jobIds are
      // hashes — lexical order is not arrival order). The
      // `cancelRequested` stamp from `enqueue` is authoritative; the
      // live-sibling lookup is the defensive fallback.
      if (record.cancelRequested || this.findSupersedingSibling(record) !== null) {
        const superseder = record.supersededByJobId !== ""
          ? record.supersededByJobId
          : this.findSupersedingSibling(record) ?? "";
        this.records.set(
          jobId,
          Object.freeze({
            ...withState(record, "superseded", now),
            failureReason: "superseded-by-newer-head",
            supersededByJobId: superseder,
            leaseOwner: "",
            leaseExpiresAtMs: 0,
          }),
        );
      } else if (record.attempt >= this.options.maxAttempts) {
        this.records.set(
          jobId,
          Object.freeze({
            ...withState(record, "failed", now),
            // The queue snapshot reader accepts any string here, so the
            // executor-supplied category (git-stderr classes included,
            // #1775) goes through the SAME bounded single-line rule the
            // control-plane run mirror applies — never persisted raw
            // and unbounded (#1786 review).
            failureReason: runFailureReason(outcome.failureCategory, "execution-failed"),
            leaseOwner: "",
            leaseExpiresAtMs: 0,
          }),
        );
      } else {
        const backoff = Math.min(
          this.options.retryBaseMs * 2 ** (record.attempt - 1),
          this.options.retryMaxMs,
        );
        this.records.set(
          jobId,
          Object.freeze({
            ...withState(record, "queued", now),
            nextRetryAtMs: now + backoff,
            readyAtMs: now,
            leaseOwner: "",
            leaseExpiresAtMs: 0,
          }),
        );
      }
    } else {
      this.records.set(
        jobId,
        Object.freeze({
          ...withState(record, "cancelled", now),
          failureReason: record.cancelRequested
            ? "cancelled-by-supersession"
            : "cancelled-shutdown",
          leaseOwner: "",
          leaseExpiresAtMs: 0,
        }),
      );
    }
    this.releaseController(jobId, token);
    this.save();
  }

  private async settleCompleted(
    jobId: string,
    token: string,
    record: JobRecord,
    outcome: ExecutionOutcome,
    now: number,
  ): Promise<void> {
    // INVARIANT (the #1772 cancel race): no `await` may sit between
    // `settle`'s `isOperatorCancellation(record)` check and the
    // `records.set` below. `withState(record, ...)` re-spreads the exact
    // snapshot that check validated, and `cancel()` is fully synchronous,
    // so check → set is one event-loop block: a `cancelRequested: true`
    // stamped mid-path can never be clobbered by the stale spread. A
    // cancel landing AFTER the set acts on the written `publishing`
    // record — `runPublish` re-reads it fresh before settling.
    const publishing: JobRecord = Object.freeze({
      ...withState(record, "publishing", now),
      resultHeadSha: outcome.resultHeadSha,
      // The publication attempt is FIRED from here: no pending backoff
      // (the attempt marker). A crash between the forge write and its
      // outcome leaves this marker in the durable snapshot, so a later
      // process reads the publication as UNDETERMINED instead of
      // assuming it never happened (#1772).
      nextRetryAtMs: 0,
    });
    this.records.set(jobId, publishing);
    // Supersession gate BEFORE publish: never publish a result that is
    // no longer the newest generation of its prKey.
    if (!this.mayPublish(publishing)) {
      this.records.set(
        jobId,
        Object.freeze({
          ...withState(publishing, "superseded", now),
          failureReason: "superseded-by-newer-head",
          // The enqueue path's own attribution is authoritative when it
          // is already on the record (a sibling whose jobId ties/losses
          // the lexical tie-break is still the superseder the enqueue
          // named); the sibling lookup is the fallback.
          supersededByJobId:
            publishing.supersededByJobId !== ""
              ? publishing.supersededByJobId
              : (this.findSupersedingSibling(publishing) ?? ""),
          leaseOwner: "",
          leaseExpiresAtMs: 0,
        }),
      );
      return;
    }
    const publisher = this.options.publisher;
    if (publisher === undefined) {
      this.records.set(
        jobId,
        Object.freeze({
          ...withState(publishing, "completed", now),
          leaseOwner: "",
          leaseExpiresAtMs: 0,
        }),
      );
      return;
    }
    if (this.publishInFlight.has(jobId)) {
      // Defensive: a retry pass already owns this record's publish
      // slot; the record stays `publishing` for a later tick.
      return;
    }
    this.publishInFlight.add(jobId);
    // CRITICAL: persist the durable result BEFORE firing the external
    // publisher. If the process dies during the publish, the next
    // `recover()` keeps the `publishing` record (with `resultHeadSha`
    // populated) and a later `tick()`'s `retryPublishes` retries the
    // publish — the executor is never rerun. The lease is NOT cleared
    // here so the post-publish `current.leaseOwner !== token` check
    // in the background promise can still detect a late resolution
    // from an abandoned generation. `reconcileRecoveredSnapshot`
    // clears the lease for `publishing`-with-result records on
    // recovery, so a crashed mid-publish never strands a live lease.
    this.save();
    // Fire-and-forget: a hung `publisher.publish` must not block the
    // settle chain, `tick()`, dispatch of unrelated prKeys, or
    // `shutdown(drainMs)`. The background promise settles, mutates
    // the record, and `save()`s.
    this.firePublishSettle(jobId, token, publishing, now);
  }

  /** Background publish from `retryPublishes`: any caller on any prKey
   * may fire. The post-publish state update is gated on
   * `record.state === "publishing"` only (no lease check — the record
   * may be a fresh `recover()`-d generation with a cleared lease, or
   * a retry where the lease was already cleared on the prior
   * completion cycle). */
  private firePublishRetry(
    jobId: string,
    record: JobRecord,
    now: number,
  ): void {
    this.publishInFlight.add(jobId);
    // Fire-and-forget, but NEVER unhandled: a durable-write failure in the
    // background publish must not crash the process. The record stays
    // `publishing` and the next tick retries the publish.
    void this.runPublish(jobId, "", record, now, /*requireLeaseMatch*/ false).catch(() => undefined);
  }

  /** Background publish from `settleCompleted`: the in-process
   * generation owns a live lease token. The post-publish update
   * re-checks `leaseOwner === token` so a late resolution from an
   * abandoned generation cannot mutate a re-dispatched record. */
  private firePublishSettle(
    jobId: string,
    token: string,
    record: JobRecord,
    now: number,
  ): void {
    void this.runPublish(jobId, token, record, now, /*requireLeaseMatch*/ true).catch(() => undefined);
  }

  /** Shared background publish driver. Always mutates the record
   * and `save()`s when the post-conditions match; otherwise leaves
   * the record (and the durable snapshot) untouched. The `token`
   * gates the in-process generation; a `requireLeaseMatch === false`
   * call ignores the token (used for `retryPublishes`, where
   * recovered/retry generations have a cleared lease anyway). */
  private async runPublish(
    jobId: string,
    token: string,
    record: JobRecord,
    now: number,
    requireLeaseMatch: boolean,
  ): Promise<void> {
    const publisher = this.options.publisher;
    if (publisher === undefined) {
      this.publishInFlight.delete(jobId);
      return;
    }
    let disposition: PublishDisposition;
    try {
      disposition = await publisher.publish(record);
    } catch {
      // A throwing publisher behaves exactly like a `retry` return:
      // bounded backoff retry, never a crashed pass.
      disposition = { kind: "retry" };
    } finally {
      this.publishInFlight.delete(jobId);
    }
    const current = this.records.get(jobId);
    if (current === undefined || current.state !== "publishing") return;
    if (requireLeaseMatch && current.leaseOwner !== token) return;
    // Re-check the supersession gate after the publish completes: a
    // newer non-terminal sibling may have been enqueued while the
    // publish was in flight (the publish path is fire-and-forget so
    // a hung publisher cannot block dispatch). The result must NOT
    // overwrite the trailing generation's verdict or durable state
    // — retire the record as `superseded` instead. A late publish
    // resolution from an abandoned generation still goes through this
    // check, so a stale publish can never resurrect a re-dispatched
    // prKey.
    if (!this.mayPublish(current)) {
      if (isOperatorCancellation(current)) {
        if (disposition.kind === "published") {
          // The publish ALREADY succeeded: the review comment is on the
          // forge, and a cancellation cannot unpublish it. The truthful
          // account of what the forge now carries is the normal
          // `completed` path — telling the operator the review was
          // cancelled while its verdict is published would be a lie
          // about the forge's state (#1772).
          this.records.set(
            jobId,
            Object.freeze({
              ...withState(current, "completed", now),
              nextRetryAtMs: 0,
              leaseOwner: "",
              leaseExpiresAtMs: 0,
            }),
          );
        } else {
          // The publish did NOT succeed: the operator's cancellation
          // stopped it (or stopped a pending retry), so the generation
          // settles `cancelled` with the operator's attribution — the
          // review never reached the forge.
          this.settleOperatorCancellation(jobId, current, now);
        }
        this.save();
        return;
      }
      // Prefer the superseder stamped at enqueue time (the enqueue
      // for the trailing generation sets `supersededByJobId` on the
      // prior active record so the supersession attribution
      // survives even after the superseder itself reaches a
      // terminal state). Fall back to the live non-terminal sibling
      // lookup if the stamp is absent.
      const superseder = current.supersededByJobId !== ""
        ? current.supersededByJobId
        : this.findSupersedingSibling(current) ?? "";
      this.records.set(
        jobId,
        Object.freeze({
          ...withState(current, "superseded", now),
          failureReason: "superseded-by-newer-head",
          supersededByJobId: superseder,
          leaseOwner: "",
          leaseExpiresAtMs: 0,
        }),
      );
      this.save();
      return;
    }
    if (disposition.kind === "published") {
      this.records.set(
        jobId,
        Object.freeze({
          ...withState(current, "completed", now),
          nextRetryAtMs: 0,
          leaseOwner: "",
          leaseExpiresAtMs: 0,
        }),
      );
    } else if (disposition.kind === "refused") {
      // #1792: a terminally refused publication settles the generation
      // `failed` with the reason — `completed` would tell the queue the
      // review reached the forge while the run mirror already closed the
      // attempt as failed. The publisher keeps the durable publication
      // record (and the run's account) as the explanation; the queue's
      // own terminal record agrees with both.
      this.records.set(
        jobId,
        Object.freeze({
          ...withState(current, "failed", now),
          // Same bounded single-line rule every terminal reason obeys.
          failureReason: runFailureReason(disposition.reason, "publication-refused"),
          nextRetryAtMs: 0,
          leaseOwner: "",
          leaseExpiresAtMs: 0,
        }),
      );
    } else {
      this.records.set(
        jobId,
        Object.freeze({
          ...current,
          nextRetryAtMs: now + this.publishRetryDelayMs(),
          updatedAtMs: now,
          // Publishing-with-result is lease-exempt: a dead worker
          // must never be able to heartbeat this record.
          leaseOwner: "",
          leaseExpiresAtMs: 0,
        }),
      );
    }
    this.save();
  }

  /** Settle a record the OPERATOR cancelled (#1772): `cancelled` with
   *  the operator attribution, the lease released.
   *
   *  The ONE place a cancelled-by-operator record is written, so the
   *  queue's snapshot, the control plane's run mirror, and the admin
   *  surface can never disagree about why the generation ended. The
   *  transition is the settled state machine's own (`withState`): a
   *  `queued`/`starting`/`running`/`publishing` record all admit
   *  `cancelled`.
   *
   *  `cancelRequested` stays TRUE: the cancellation WAS requested, and
   *  with no superseder beside it the SETTLED record still classifies
   *  as an operator cancellation (`isOperatorCancellation`) — so the
   *  control plane's run mirror reports the operator's reason and not a
   *  generic cancellation. */
  private settleOperatorCancellation(
    jobId: string,
    record: JobRecord,
    now: number,
  ): void {
    this.records.set(
      jobId,
      Object.freeze({
        ...withState(record, "cancelled", now),
        cancelRequested: true,
        failureReason: OPERATOR_CANCELLATION_REASON,
        leaseOwner: "",
        leaseExpiresAtMs: 0,
      }),
    );
  }

  /** The supersession gate: a record may attempt to publish only when
   * no cancellation was requested and no newer NON-TERMINAL sibling
   * generation exists for its prKey (terminal siblings never
   * supersede). */
  private mayPublish(record: JobRecord): boolean {
    return !record.cancelRequested && this.findSupersedingSibling(record) === null;
  }

/** The newest non-terminal sibling generation (same prKey, other
   * jobId) enqueued strictly after `record` — or, on an exact enqueue tie,
   * only when the sibling's jobId is lexicographically greater (a
   * deterministic tie-break, so tied records cannot mutually block).
   * Returns its jobId, or null. */
  private findSupersedingSibling(record: JobRecord): string | null {
    let winner: string | null = null;
    let winnerEnqueued = -1;
    for (const other of this.records.values()) {
      if (other.prKey !== record.prKey) continue;
      const otherId = other.job.jobId;
      if (otherId === record.job.jobId) continue;
      if (isTerminalState(other.state)) continue;
      if (other.enqueuedAtMs < record.enqueuedAtMs) continue;
      if (
        other.enqueuedAtMs === record.enqueuedAtMs &&
        otherId <= record.job.jobId
      ) {
        continue;
      }
      if (
        winner === null ||
        other.enqueuedAtMs > winnerEnqueued ||
        (other.enqueuedAtMs === winnerEnqueued && otherId > winner)
      ) {
        winner = otherId;
        winnerEnqueued = other.enqueuedAtMs;
      }
    }
    return winner;
  }

  /** The one shared publish-retry delay:
   * `min(max(retryBaseMs, 0), retryMaxMs)`. */
  private publishRetryDelayMs(): number {
    return Math.min(Math.max(this.options.retryBaseMs, 0), this.options.retryMaxMs);
  }

  /** Abort and forget the executor controller for `jobId` (no-op when
   * absent). */
  private abortAndForget(jobId: string): void {
    const entry = this.controllers.get(jobId);
    if (entry === undefined) return;
    entry.controller.abort();
    this.controllers.delete(jobId);
  }

  /** Forget the controller entry for `jobId` only when it still belongs
   * to the dispatch identified by `token`: a stale settle must never
   * drop the live dispatch's controller. */
  private releaseController(jobId: string, token: string): void {
    const entry = this.controllers.get(jobId);
    if (entry !== undefined && entry.token === token) {
      this.controllers.delete(jobId);
    }
  }

  /** Cheap fingerprint of the drain-relevant state: the record count
   * plus (jobId, state, attempt, nextRetryAtMs) of every active record.
   * Unchanged between two drain passes means no further progress is
   * possible without the clock moving or a worker settling. */
  private drainFingerprint(): string {
    const parts: string[] = [String(this.records.size)];
    for (const [jobId, record] of this.records) {
      if (!isActiveState(record.state)) continue;
      parts.push(
        `${jobId}:${record.state}:${record.attempt}:${record.nextRetryAtMs}`,
      );
    }
    return parts.join("|");
  }
}