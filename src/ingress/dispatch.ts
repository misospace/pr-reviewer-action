/** Controller-side scheduling / publish gate (#730): turns canonical
 * events (#728) into deduped review generations.
 *
 * The ledger records minted generation ids: a duplicate webhook delivery
 * and a reconciliation poll of the same head/config produce the SAME
 * jobId, so exactly one job is scheduled. `follow_up` and terminal kinds
 * never mint review generations — `shouldSchedule` is the single policy
 * and this module adds no scheduling rules of its own.
 *
 * Reservation contract: a "scheduled" outcome means the generation is
 * RESERVED in the ledger, not enqueued. If the caller's enqueue/queue
 * handoff fails it MUST call `ledger.remove(jobId)` to release the
 * reservation; otherwise redelivery of the same head dedupes to
 * "duplicate" and the review is lost until restart (#736 durable state
 * owns the production lifecycle).
 */

import { shouldSchedule } from "../jobs/schedule.js";
import { buildReviewJob } from "../jobs/generation.js";
import { isExpired, resultMatchesJob } from "../jobs/staleness.js";
import type { BuildJobOptions, ReviewJob } from "../jobs/types.js";
import type { CanonicalForgeEvent } from "../events/types.js";

/** Store of already-minted generation ids (the dedupe key).
 *
 * A DURABLE implementation (the daemon's control-plane ledger) must
 * satisfy two contracts across a restart:
 *
 * - `addIfAbsent` is ATOMIC and reports whether THIS caller took the
 *   reservation: a generation already reserved (by this process before a
 *   restart, or by another controller) must be a duplicate, never a
 *   second mint;
 * - `remove` releases the DURABLE reservation, not just the caller's
 *   in-process memory: a claim left behind suppresses the redelivery
 *   until its horizon expires, which loses the review.
 *
 * An `addIfAbsent` call MAY carry a per-claim lease (`ttlMs`). The lease
 * bounds how long an UNFULFILLED claim suppresses a redelivery: an owner
 * that dies before fulfilling the request leaves the claim standing, and
 * without a lease the redelivery is deduped until the implementation's
 * default horizon (days) elapses (#2028). A lease longer than the owner's
 * work keeps concurrent deliveries serialized (the claim is still held),
 * while a dead owner's claim lapses and the next redelivery re-takes it.
 * Omitting `ttlMs` keeps the implementation's default horizon. */
export interface GenerationClaim {
  readonly jobId: string;
  readonly token: string;
}

export interface GenerationLedger {
  has(jobId: string): boolean | Promise<boolean>;
  add(jobId: string): void | Promise<void>;
  /** Atomically record the id; true when NEWLY recorded (caller owns the
   * job), false when already present. `ttlMs` (when supplied) bounds the
   * claim's lease; an EXPIRED claim is re-takeable exactly like an absent
   * one. */
  addIfAbsent(jobId: string, ttlMs?: number): boolean | Promise<boolean>;
  /** Release a reservation so a later delivery can re-mint the job. */
  remove(jobId: string): void | Promise<void>;
  addIfAbsentWithClaim?(
    jobId: string,
    ttlMs?: number,
  ): GenerationClaim | null | Promise<GenerationClaim | null>;
  removeClaim?(claim: GenerationClaim): void | Promise<void>;
}

/** Process-memory ledger. In-memory stand-in until durable state (#736);
 * unbounded — the operator's lifetime bound is the restart, not a leak
 * policy. An optional clock lets a claim's lease lapse so a test (or a
 * long-running process) can observe the expired-claim re-take; without a
 * clock every claim lives forever (the historic behavior). */
export class MemoryGenerationLedger implements GenerationLedger {
  /** id → expiry epoch-ms (0 = never expires). */
  private readonly seen = new Map<string, number>();
  private readonly owners = new Map<string, string>();
  private readonly now: () => number;
  private nextOwner = 0;

  constructor(now?: () => number) {
    this.now = now ?? (() => 0);
  }

  private ownerToken(): string {
    this.nextOwner += 1;
    return `memory-${this.nextOwner}`;
  }

  private isLive(jobId: string): boolean {
    const expiresAtMs = this.seen.get(jobId);
    if (expiresAtMs === undefined) return false;
    return expiresAtMs === 0 || expiresAtMs > this.now();
  }

  has(jobId: string): boolean {
    return this.isLive(jobId);
  }

  add(jobId: string): void {
    this.seen.set(jobId, 0);
    this.owners.set(jobId, this.ownerToken());
  }

  /** Single-threaded Map semantics make check-and-set atomic in-process;
   * durable atomicity arrives with #736. */
  addIfAbsent(jobId: string, ttlMs?: number): boolean {
    return this.addIfAbsentWithClaim(jobId, ttlMs) !== null;
  }

  addIfAbsentWithClaim(jobId: string, ttlMs?: number): GenerationClaim | null {
    if (this.isLive(jobId)) return null;
    const token = this.ownerToken();
    this.seen.set(jobId, ttlMs === undefined ? 0 : this.now() + ttlMs);
    this.owners.set(jobId, token);
    return { jobId, token };
  }

  remove(jobId: string): void {
    this.seen.delete(jobId);
    this.owners.delete(jobId);
  }

  removeClaim(claim: GenerationClaim): void {
    if (this.owners.get(claim.jobId) !== claim.token) return;
    this.seen.delete(claim.jobId);
    this.owners.delete(claim.jobId);
  }
}

/** Result of dispatching one canonical event. `duplicate` still carries
 * the job so the caller can see WHAT was suppressed. */
export type DispatchOutcome =
  | { readonly status: "scheduled"; readonly job: ReviewJob }
  | { readonly status: "duplicate"; readonly job: ReviewJob }
  | { readonly status: "ignored" };

/** Schedule (or not) the review generation a canonical event implies. */
export async function dispatchCanonicalEvent(
  event: CanonicalForgeEvent,
  options: {
    readonly ledger: GenerationLedger;
    readonly buildOptions?: BuildJobOptions | undefined;
  },
): Promise<DispatchOutcome> {
  if (!shouldSchedule(event)) return { status: "ignored" };
  const job = buildReviewJob(event, options.buildOptions ?? {});
  if (job === null) return { status: "ignored" };
  // Atomic check-and-reserve: "scheduled" means RESERVED, not enqueued —
  // on enqueue failure the caller MUST ledger.remove(job.jobId) (#736).
  if (!(await options.ledger.addIfAbsent(job.jobId))) {
    return { status: "duplicate", job };
  }
  return { status: "scheduled", job };
}

/** Result of gating a worker's result at publication time. */
export type PublishGate =
  | { readonly status: "published" }
  | { readonly status: "stale" }
  | { readonly status: "expired" };

/** Exact-head publication gate: decide whether a result may publish. */
export async function gateJobPublication(options: {
  readonly job: ReviewJob;
  readonly resultHeadSha: string;
  readonly fetchCurrentHeadSha: () => Promise<string | null>;
  readonly publish: () => Promise<void>;
  readonly nowMs: number;
}): Promise<PublishGate> {
  if (isExpired(options.job, options.nowMs)) return { status: "expired" };
  const current = await options.fetchCurrentHeadSha();
  // Freshness unprovable → fail closed: never publish when the current
  // head cannot be read.
  if (current === null) return { status: "stale" };
  // Exact-head: a result for head A never publishes over current head B.
  if (!resultMatchesJob(options.job, options.resultHeadSha, current)) {
    return { status: "stale" };
  }
  // A publish() rejection PROPAGATES — the caller owns retry; swallowing
  // it here would hide partial-publication state behind a status value.
  await options.publish();
  return { status: "published" };
}