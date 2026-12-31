import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import {
  createFollowUpConsumer,
  REQUEST_CLAIM_LEASE_MS,
  type FollowUpConsumer,
  type FollowUpConsumerOptions,
  type FollowUpForgeAdapter,
} from "../src/ingress/followup-host.js";
import {
  DEFAULT_FOLLOW_UP_RATE_LIMITS,
  planFollowUp,
  type FollowUpPlanConfig,
  type FollowUpPlanDeps,
} from "../src/followup/plan.js";
import { FOLLOWUP_REPLY_MARKER } from "../src/followup/classify.js";
import { runFollowUpEvent, type FollowUpEffects } from "../src/followup/controller.js";
import { InMemoryRateLimitStore } from "../src/followup/rate-limit.js";
import { MemoryGenerationLedger, dispatchCanonicalEvent, type GenerationLedger } from "../src/ingress/dispatch.js";
import { authorizedRereviewRequestClaim } from "../src/jobs/generation.js";
import {
  normalizeForgejoEvent,
  normalizeGitHubEvent,
  type CanonicalForgeEvent,
} from "../src/events/index.js";
import type { AuthorityReading } from "../src/precheck/comment-authority.js";
import type { PrStateReading } from "../src/platform/pr.js";
import type { ReviewJob } from "../src/jobs/types.js";

// #1294: the SELF-HOSTED OPERATOR-mode consumer host for canonical
// `follow_up` events. Same canonical event + same shared planner as the
// Action path (parity is pinned in the last test); every forge read/write
// goes through the injected adapter = the configured forge capability, never
// a forge CLI. Rereviews reuse the shipped dispatch path (generation ledger
// included) and never run a second reviewer.

const BOT = "reviewer-bot";
const REREVIEW_COMMAND = "/ai-review";
const MENTION_HANDLES = [BOT];
const RESOLVED_HEAD = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

/** A REAL GitHub `issue_comment` shape: `issue.pull_request` is a url-only
 * stub, so the PR number comes from `issue.number` and the normalized head
 * stays "" (the platform adapter hydrates heads later — this host must
 * resolve them through the adapter). */
function commentEvent(body: string, user = "alice", commentId = 555): CanonicalForgeEvent {
  const event = normalizeGitHubEvent({
    name: "issue_comment",
    action: "created",
    repository: { full_name: "o/r" },
    installation: { id: 1 },
    issue: { number: 7, pull_request: { url: "https://api.github.com/repos/o/r/pulls/7" } },
    comment: { id: commentId, user: { login: user }, body },
    sender: { login: user },
  });
  assert.ok(event !== null, "fixture comment payload must normalize");
  assert.equal(event.kind, "follow_up");
  assert.equal(event.headSha, "", "comment payloads normalize with an empty head");
  return event;
}

/** The Forgejo `comment` equivalent of the same fixture. */
function forgejoCommentEvent(body: string, user = "alice", commentId = 555): CanonicalForgeEvent {
  const event = normalizeForgejoEvent({
    event: "comment",
    action: "created",
    repository: { full_name: "o/r" },
    issue: { number: 7, pull_request: { url: "https://forge.example/o/r/pulls/7" } },
    comment: { id: commentId, user: { login: user }, body },
    sender: { login: user },
  });
  assert.ok(event !== null, "fixture comment payload must normalize");
  assert.equal(event.kind, "follow_up");
  assert.equal(event.headSha, "", "comment payloads normalize with an empty head");
  return event;
}

interface AdapterCalls {
  readPermission: string[];
  readComment: [string, string][];
  fetchThreadComments: number;
  readPrState: [string, number][];
  latestManagedReview: number;
  prLastEditedAt: number;
  postComment: string[];
  resolveHeadSha: number;
  resolvePrIdentity: number;
}

interface AdapterFixtureOptions {
  permission?: AuthorityReading | null;
  permissionThrows?: boolean;
  readCommentBody?: string;
  readCommentThrows?: boolean;
  threadComments?: readonly unknown[];
  managedReview?: string;
  prLastEditedAt?: string | null;
  /** The PR-state reading the adapter reports (#1298 gate); defaults to
   * open + non-draft so the existing fixtures stay answerable. */
  prState?: PrStateReading;
  prStateThrows?: boolean;
  postCommentOk?: boolean;
  postCommentThrows?: boolean;
  resolveHeadSha?: string | null;
  resolveHeadShaThrows?: boolean;
  resolvePrIdentity?: { prId: number; baseSha: string } | null;
  resolvePrIdentityThrows?: boolean;
}

/** Recording forge-adapter fake. Defaults: an authorized (admin) reading, an
 * unreadable comment body, an empty thread, no managed review, no
 * last-edit instant, a successful post, and an unresolvable head — so a
 * test opts into the capability it wants to exercise. */
function makeAdapter(options: AdapterFixtureOptions = {}): {
  adapter: FollowUpForgeAdapter;
  calls: AdapterCalls;
} {
  const calls: AdapterCalls = {
    readPermission: [],
    readComment: [],
    fetchThreadComments: 0,
    readPrState: [],
    latestManagedReview: 0,
    prLastEditedAt: 0,
    postComment: [],
    resolveHeadSha: 0,
    resolvePrIdentity: 0,
  };
  const defaultReading: AuthorityReading = { permission: "admin", roleName: "", subject: "absent" };
  const defaultPrState: PrStateReading = { state: "open", draft: "not-draft" };
  const adapter: FollowUpForgeAdapter = {
    async readPermission(_repoFullName, login) {
      calls.readPermission.push(login);
      if (options.permissionThrows) throw new Error("permission probe failed");
      return options.permission === undefined ? defaultReading : options.permission;
    },
    async readComment(repoFullName, commentId) {
      calls.readComment.push([repoFullName, commentId]);
      if (options.readCommentThrows) throw new Error("comment read failed");
      return options.readCommentBody ?? "";
    },
    async fetchThreadComments() {
      calls.fetchThreadComments += 1;
      return options.threadComments ?? [];
    },
    async readPrState(repoFullName, prNumber) {
      calls.readPrState.push([repoFullName, prNumber]);
      if (options.prStateThrows) throw new Error("PR state read failed");
      return options.prState ?? defaultPrState;
    },
    async latestManagedReview() {
      calls.latestManagedReview += 1;
      return options.managedReview ?? "";
    },
    async prLastEditedAt() {
      calls.prLastEditedAt += 1;
      return options.prLastEditedAt ?? null;
    },
    async postComment(_repoFullName, _prNumber, body) {
      calls.postComment.push(body);
      if (options.postCommentThrows) throw new Error("post failed");
      return options.postCommentOk ?? true;
    },
    async resolveHeadSha() {
      calls.resolveHeadSha += 1;
      if (options.resolveHeadShaThrows) throw new Error("head read failed");
      return options.resolveHeadSha ?? null;
    },
    async resolvePrIdentity() {
      calls.resolvePrIdentity += 1;
      if (options.resolvePrIdentityThrows) throw new Error("identity read failed");
      return options.resolvePrIdentity ?? null;
    },
  };
  return { adapter, calls };
}

/** Consumer with the daemon's standard bindings; overrides win. */
function makeConsumer(
  adapter: FollowUpForgeAdapter,
  overrides: Partial<FollowUpConsumerOptions> = {},
): FollowUpConsumer {
  return createFollowUpConsumer({
    adapter,
    botLogin: async () => BOT,
    clock: () => 1_000_000,
    rateLimitStore: new InMemoryRateLimitStore(),
    rereviewCommand: REREVIEW_COMMAND,
    mentionHandles: MENTION_HANDLES,
    rateLimit: DEFAULT_FOLLOW_UP_RATE_LIMITS,
    answer: async () => "a bounded answer",
    ledger: new MemoryGenerationLedger(),
    ...overrides,
  });
}

/** Ledger wrapper recording addIfAbsent/remove, for reservation-contract
 * assertions. */
class RecordingLedger implements GenerationLedger {
  readonly addIfAbsentCalls: string[] = [];
  readonly removed: string[] = [];
  private readonly inner = new MemoryGenerationLedger();

  has(jobId: string): boolean {
    return this.inner.has(jobId);
  }

  add(jobId: string): void {
    this.inner.add(jobId);
  }

  addIfAbsent(jobId: string): boolean {
    this.addIfAbsentCalls.push(jobId);
    return this.inner.addIfAbsent(jobId);
  }

  remove(jobId: string): void {
    this.removed.push(jobId);
    this.inner.remove(jobId);
  }
}

class ThrowingReleaseLedger implements GenerationLedger {
  private readonly inner = new MemoryGenerationLedger();

  has(jobId: string): boolean {
    return this.inner.has(jobId);
  }

  add(jobId: string): void {
    this.inner.add(jobId);
  }

  addIfAbsent(jobId: string, ttlMs?: number): boolean {
    return this.inner.addIfAbsent(jobId, ttlMs);
  }

  addIfAbsentWithClaim(jobId: string, ttlMs?: number) {
    return this.inner.addIfAbsentWithClaim(jobId, ttlMs);
  }

  remove(): void {
    throw new Error("release unavailable");
  }

  removeClaim(): void {
    throw new Error("release unavailable");
  }
}

test("an authorized question with the body passed is answered and posted exactly once", async () => {
  const { adapter, calls } = makeAdapter();
  const prompts: string[] = [];
  const consumer = makeConsumer(adapter, {
    answer: async (prompt) => {
      prompts.push(prompt);
      return "it retries three times, then gives up";
    },
  });
  const question = "@reviewer-bot does this fix the null check?";
  const outcome = await consumer.handleEvent(commentEvent(question), question);
  assert.deepEqual(outcome, { status: "answered", posted: true });
  assert.equal(prompts.length, 1, "exactly one model answer per event");
  assert.match(prompts[0]!, /does this fix the null check/);
  assert.equal(calls.postComment.length, 1);
  assert.ok(
    calls.postComment[0]!.startsWith(FOLLOWUP_REPLY_MARKER),
    "the posted body carries the loop-guard marker",
  );
  assert.equal(calls.readComment.length, 0, "a body passed on the request must not re-read the comment");
  assert.deepEqual(calls.readPrState, [["o/r", 7]], "the open non-draft default passes the gate with one state read");
});

test("a body-absent event reads the comment through the adapter by its canonical id", async () => {
  const question = "@reviewer-bot why is the cache key installation-scoped?";
  const { adapter, calls } = makeAdapter({ readCommentBody: question });
  const prompts: string[] = [];
  const consumer = makeConsumer(adapter, {
    answer: async (prompt) => {
      prompts.push(prompt);
      return "because the installation token is scoped to it";
    },
  });
  const event = commentEvent(question);
  assert.equal(event.eventReference, "555");
  const outcome = await consumer.handleEvent(event);
  assert.deepEqual(outcome, { status: "answered", posted: true });
  assert.deepEqual(calls.readComment, [["o/r", "555"]], "readComment is called with the canonical comment id");
  assert.match(prompts[0]!, /why is the cache key installation-scoped/);
});

test("an unauthorized actor is ignored; answer, post, and the PR-state read never run", async () => {
  let answerCalls = 0;
  const { adapter, calls } = makeAdapter({
    permission: { permission: "read", roleName: "", subject: "absent" },
    postCommentThrows: true,
  });
  const consumer = makeConsumer(adapter, {
    answer: async () => {
      answerCalls += 1;
      throw new Error("model work must not run for an unauthorized actor");
    },
  });
  const outcome = await consumer.handleEvent(
    commentEvent("@reviewer-bot hello"),
    "@reviewer-bot hello",
  );
  assert.deepEqual(outcome, { status: "ignored", reason: "unauthorized" });
  assert.equal(answerCalls, 0);
  assert.equal(calls.postComment.length, 0);
  assert.equal(calls.readPrState.length, 0, "an unauthorized question never reaches the PR-state gate");
});

test("an authorized question on a closed PR is ignored before the budget: no model, no post, no budget", async () => {
  const { adapter, calls } = makeAdapter({ prState: { state: "closed", draft: "not-draft" } });
  let answerCalls = 0;
  const recorded: string[] = [];
  const consumer = makeConsumer(adapter, {
    rateLimitStore: {
      countInWindow: () => 0,
      record: (key) => {
        recorded.push(key);
      },
    },
    answer: async () => {
      answerCalls += 1;
      throw new Error("model work must not run on a closed PR");
    },
  });
  const question = "@reviewer-bot why is line 42 a null check?";
  const outcome = await consumer.handleEvent(commentEvent(question), question);
  assert.deepEqual(outcome, { status: "ignored", reason: "pr-closed" });
  assert.equal(answerCalls, 0);
  assert.equal(calls.postComment.length, 0);
  assert.equal(calls.fetchThreadComments, 0, "no answer-context read for a dead lane");
  assert.equal(recorded.length, 0, "the gate runs before the rate budget: nothing is recorded");
  assert.deepEqual(calls.readPrState, [["o/r", 7]], "the gate read the PR state once, through the adapter");
});

test("an authorized question on a draft PR is ignored: no model, no post", async () => {
  const { adapter, calls } = makeAdapter({ prState: { state: "open", draft: "draft" } });
  let answerCalls = 0;
  const consumer = makeConsumer(adapter, {
    answer: async () => {
      answerCalls += 1;
      throw new Error("model work must not run on a draft PR");
    },
  });
  const question = "@reviewer-bot what changed in this PR?";
  const outcome = await consumer.handleEvent(commentEvent(question), question);
  assert.deepEqual(outcome, { status: "ignored", reason: "pr-draft" });
  assert.equal(answerCalls, 0);
  assert.equal(calls.postComment.length, 0);
  assert.deepEqual(calls.readPrState, [["o/r", 7]]);
});

test("an unprovable PR state fails closed: no model, no post", async () => {
  for (const { options, reason } of [
    { options: { prState: { state: "unknown", draft: "unknown" } }, reason: "pr-state-unknown" },
    { options: { prState: { state: "unknown", draft: "not-draft" } }, reason: "pr-state-unknown" },
    // #1310: an unprovable draft is a distinct refusal from an unprovable
    // open/closed state.
    { options: { prState: { state: "open", draft: "unknown" } }, reason: "pr-draft-unknown" },
    { options: { prStateThrows: true }, reason: "pr-state-unknown" },
  ] as const) {
    const { adapter, calls } = makeAdapter(options);
    let answerCalls = 0;
    const consumer = makeConsumer(adapter, {
      answer: async () => {
        answerCalls += 1;
        throw new Error("model work must not run on an unproven PR state");
      },
    });
    const question = "@reviewer-bot why?";
    const outcome = await consumer.handleEvent(commentEvent(question), question);
    assert.deepEqual(outcome, { status: "ignored", reason });
    assert.equal(answerCalls, 0);
    assert.equal(calls.postComment.length, 0);
    assert.equal(calls.readPrState.length, 1, "the state read is attempted once, then fails closed");
  }
});

test("an explicit rereview command mints the exact-head review generation and enqueues it once", async () => {
  const { adapter, calls } = makeAdapter({ resolveHeadSha: RESOLVED_HEAD });
  const enqueued: ReviewJob[] = [];
  const consumer = makeConsumer(adapter, {
    enqueueRereviewJob: async (job) => {
      enqueued.push(job);
      return true;
    },
  });
  const outcome = await consumer.handleEvent(commentEvent("/ai-review"), "/ai-review");
  assert.deepEqual(outcome, { status: "rereview", disposition: "enqueued" });
  assert.equal(calls.resolveHeadSha, 1, "a comment payload's empty head is resolved through the adapter");
  assert.equal(calls.postComment.length, 0, "a rereview never posts a comment");
  assert.equal(calls.fetchThreadComments, 0, "a rereview never builds answer context");
  assert.equal(enqueued.length, 1);
  const job = enqueued[0]!;
  assert.equal(job.kind, "review");
  assert.equal(job.headSha, RESOLVED_HEAD);
  assert.equal(job.reason, "rereview_label");
  assert.equal(job.eventReference, "", "a review job's identity never carries the comment id");
  assert.equal(job.repoFullName, "o/r");
  assert.equal(job.prNumber, 7);
});

test("a rereview event that already carries a head is not re-resolved", async () => {
  const { adapter, calls } = makeAdapter({
    resolveHeadSha: "ffffffffffffffffffffffffffffffffffffffff",
  });
  const enqueued: ReviewJob[] = [];
  const consumer = makeConsumer(adapter, {
    enqueueRereviewJob: async (job) => {
      enqueued.push(job);
      return true;
    },
  });
  const event = { ...commentEvent("/ai-review"), headSha: RESOLVED_HEAD };
  const outcome = await consumer.handleEvent(event, "/ai-review");
  assert.deepEqual(outcome, { status: "rereview", disposition: "enqueued" });
  assert.equal(calls.resolveHeadSha, 0, "a carried head is never re-resolved");
  assert.equal(enqueued[0]!.headSha, RESOLVED_HEAD);
});

test("a second rereview of the same head under a different comment mints a fresh generation", async () => {
  const { adapter } = makeAdapter({ resolveHeadSha: RESOLVED_HEAD });
  const ledger = new MemoryGenerationLedger();
  const enqueued: ReviewJob[] = [];
  const consumer = makeConsumer(adapter, {
    ledger,
    enqueueRereviewJob: async (job) => {
      enqueued.push(job);
      return true;
    },
  });
  const first = await consumer.handleEvent(commentEvent("/ai-review", "alice", 555), "/ai-review");
  const second = await consumer.handleEvent(commentEvent("/ai-review", "alice", 556), "/ai-review");
  assert.deepEqual(first, { status: "rereview", disposition: "enqueued" });
  assert.deepEqual(second, { status: "rereview", disposition: "enqueued" });
  assert.equal(enqueued.length, 2, "each authorized command mints its own generation");
  assert.notEqual(
    enqueued[0]!.jobId,
    enqueued[1]!.jobId,
    "a distinct comment is a distinct generation of the unchanged head",
  );
});

test("a redelivery of the same rereview comment dedupes without re-enqueueing", async () => {
  const { adapter } = makeAdapter({ resolveHeadSha: RESOLVED_HEAD });
  const ledger = new MemoryGenerationLedger();
  const enqueued: ReviewJob[] = [];
  const consumer = makeConsumer(adapter, {
    ledger,
    enqueueRereviewJob: async (job) => {
      enqueued.push(job);
      return true;
    },
  });
  const first = await consumer.handleEvent(commentEvent("/ai-review", "alice", 555), "/ai-review");
  const second = await consumer.handleEvent(commentEvent("/ai-review", "alice", 555), "/ai-review");
  assert.deepEqual(first, { status: "rereview", disposition: "enqueued" });
  assert.deepEqual(second, { status: "rereview", disposition: "duplicate" });
  assert.equal(enqueued.length, 1, "the redelivered command does not mint a second generation");
  assert.equal(await ledger.has(enqueued[0]!.jobId), true);
});

test("#2028: a redelivery of the same comment after the head moved still dedupes on the request", async () => {
  const { adapter } = makeAdapter();
  let head = RESOLVED_HEAD;
  let headReads = 0;
  adapter.resolveHeadSha = async () => {
    headReads += 1;
    return head;
  };
  const ledger = new MemoryGenerationLedger();
  const enqueued: ReviewJob[] = [];
  const consumer = makeConsumer(adapter, {
    ledger,
    enqueueRereviewJob: async (job) => {
      enqueued.push(job);
      return true;
    },
  });
  const first = await consumer.handleEvent(commentEvent("/ai-review", "alice", 555), "/ai-review");
  assert.deepEqual(first, { status: "rereview", disposition: "enqueued" });
  head = "f".repeat(40);
  const second = await consumer.handleEvent(commentEvent("/ai-review", "alice", 555), "/ai-review");
  assert.deepEqual(second, { status: "rereview", disposition: "duplicate" });
  assert.equal(enqueued.length, 1, "the redelivered command does not mint a generation of the moved head");
  assert.equal(headReads, 1, "the redelivery short-circuits before re-resolving the head");
});

test("#2028: a redelivery of the same comment after a previously failed identity read succeeds still dedupes", async () => {
  const { adapter } = makeAdapter({ resolveHeadSha: RESOLVED_HEAD });
  let identityAvailable = false;
  adapter.resolvePrIdentity = async () =>
    identityAvailable ? { prId: 4242, baseSha: "b".repeat(40) } : null;
  const ledger = new MemoryGenerationLedger();
  const enqueued: ReviewJob[] = [];
  const consumer = makeConsumer(adapter, {
    ledger,
    enqueueRereviewJob: async (job) => {
      enqueued.push(job);
      return true;
    },
  });
  const first = await consumer.handleEvent(commentEvent("/ai-review", "alice", 555), "/ai-review");
  assert.deepEqual(first, { status: "rereview", disposition: "enqueued" });
  assert.equal(enqueued[0]!.prId, 0, "the first delivery minted with the sentinel identity");
  identityAvailable = true;
  const second = await consumer.handleEvent(commentEvent("/ai-review", "alice", 555), "/ai-review");
  assert.deepEqual(second, { status: "rereview", disposition: "duplicate" });
  assert.equal(enqueued.length, 1, "the hydrated identity does not re-key the fulfilled request");
});

test("#2028: a duplicate dispatch recovers the handoff the queue never received", async () => {
  const { adapter } = makeAdapter({ resolveHeadSha: RESOLVED_HEAD });
  const ledger = new MemoryGenerationLedger();
  const captured: ReviewJob[] = [];
  const first = makeConsumer(adapter, {
    ledger,
    // The handoff fails: the dispatch contract releases the generation
    // reservation and the failed handoff releases the request reservation.
    // Re-seed the generation below to model the claim-horizon-expired state
    // (the generation reservation stands, the request claim is absent, and
    // the queue never knew the job).
    enqueueRereviewJob: async (job) => {
      captured.push(job);
      return false;
    },
  });
  const outcome1 = await first.handleEvent(commentEvent("/ai-review", "alice", 555), "/ai-review");
  assert.deepEqual(outcome1, { status: "rereview", disposition: "unfulfilled" });
  assert.equal(captured.length, 1);
  ledger.add(captured[0]!.jobId);

  const recovered: ReviewJob[] = [];
  const second = makeConsumer(adapter, {
    ledger,
    enqueueRereviewJob: async (job) => {
      recovered.push(job);
      return true;
    },
    hasQueuedRereviewJob: async () => false,
  });
  const outcome2 = await second.handleEvent(commentEvent("/ai-review", "alice", 555), "/ai-review");
  assert.deepEqual(outcome2, { status: "rereview", disposition: "enqueued" });
  assert.equal(recovered.length, 1, "the missing handoff is recovered on the duplicate");
  assert.equal(recovered[0]!.jobId, captured[0]!.jobId, "the same generation is re-enqueued");
});

test("#2028: a duplicate dispatch whose generation the queue still knows stays a duplicate", async () => {
  const { adapter } = makeAdapter({ resolveHeadSha: RESOLVED_HEAD });
  const ledger = new MemoryGenerationLedger();
  const captured: ReviewJob[] = [];
  const first = makeConsumer(adapter, {
    ledger,
    enqueueRereviewJob: async (job) => {
      captured.push(job);
      return false;
    },
  });
  await first.handleEvent(commentEvent("/ai-review", "alice", 555), "/ai-review");
  assert.equal(captured.length, 1);
  ledger.add(captured[0]!.jobId);

  const recovered: ReviewJob[] = [];
  const second = makeConsumer(adapter, {
    ledger,
    enqueueRereviewJob: async (job) => {
      recovered.push(job);
      return true;
    },
    hasQueuedRereviewJob: async () => true,
  });
  const outcome2 = await second.handleEvent(commentEvent("/ai-review", "alice", 555), "/ai-review");
  assert.deepEqual(outcome2, { status: "rereview", disposition: "duplicate" });
  assert.equal(recovered.length, 0, "no re-enqueue when the queue knows the generation");
});

test("#2028: concurrent deliveries of one comment serialize on the atomic request reservation", async () => {
  const { adapter, calls } = makeAdapter();
  // Park the first delivery INSIDE head resolution: the second delivery
  // arrives while the first holds the request reservation, and must dedupe
  // WITHOUT resolving the head or enqueueing. Without the atomic
  // reservation the two deliveries could resolve different heads (the head
  // moving between their reads) and mint competing generations — the second
  // enqueue would supersede the first and cancel the pinned review.
  let releaseHead: ((sha: string) => void) | undefined;
  const headGate = new Promise<string>((resolve) => {
    releaseHead = resolve;
  });
  let signalHeadEntered: () => void = () => undefined;
  const headEntered = new Promise<void>((resolve) => {
    signalHeadEntered = resolve;
  });
  adapter.resolveHeadSha = async () => {
    calls.resolveHeadSha += 1;
    signalHeadEntered();
    return headGate;
  };
  const ledger = new MemoryGenerationLedger();
  const enqueued: ReviewJob[] = [];
  const consumer = makeConsumer(adapter, {
    ledger,
    enqueueRereviewJob: async (job) => {
      enqueued.push(job);
      return true;
    },
  });
  const first = consumer.handleEvent(commentEvent("/ai-review", "alice", 555), "/ai-review");
  // Deterministic: the first delivery is parked in head resolution — past
  // the authority gate and holding the request reservation.
  await headEntered;

  const second = await consumer.handleEvent(commentEvent("/ai-review", "alice", 555), "/ai-review");
  assert.deepEqual(
    second,
    { status: "rereview", disposition: "duplicate" },
    "the second delivery dedupes on the request reservation",
  );
  assert.equal(calls.resolveHeadSha, 1, "the second delivery never re-resolves the head");
  assert.equal(enqueued.length, 0, "the second delivery never enqueues a competing generation");

  // The parked delivery completes the request: exactly ONE generation,
  // pinned to the head its own resolution read.
  releaseHead!(RESOLVED_HEAD);
  const firstOutcome = await first;
  assert.deepEqual(firstOutcome, { status: "rereview", disposition: "enqueued" });
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0]!.headSha, RESOLVED_HEAD);
});

test("#2028: a duplicate dispatch whose recovery handoff fails releases the request reservation", async () => {
  const { adapter } = makeAdapter({ resolveHeadSha: RESOLVED_HEAD });
  const ledger = new MemoryGenerationLedger();
  const captured: ReviewJob[] = [];
  const first = makeConsumer(adapter, {
    ledger,
    enqueueRereviewJob: async (job) => {
      captured.push(job);
      return false;
    },
  });
  const outcome1 = await first.handleEvent(commentEvent("/ai-review", "alice", 555), "/ai-review");
  assert.deepEqual(outcome1, { status: "rereview", disposition: "unfulfilled" });
  // Model the claim-horizon-expired state: the generation reservation
  // stands, the request claim is absent, the queue never knew the job.
  ledger.add(captured[0]!.jobId);

  // The recovery handoff fails again: the request reservation is released
  // and the dead delivery's generation reservation is never touched.
  const second = makeConsumer(adapter, {
    ledger,
    enqueueRereviewJob: async () => false,
    hasQueuedRereviewJob: async () => false,
  });
  const outcome2 = await second.handleEvent(commentEvent("/ai-review", "alice", 555), "/ai-review");
  assert.deepEqual(outcome2, { status: "rereview", disposition: "unfulfilled" });

  // A third delivery recovers the request: the reservation is free and the
  // working handoff enqueues the same generation.
  const recovered: ReviewJob[] = [];
  const third = makeConsumer(adapter, {
    ledger,
    enqueueRereviewJob: async (job) => {
      recovered.push(job);
      return true;
    },
    hasQueuedRereviewJob: async () => false,
  });
  const outcome3 = await third.handleEvent(commentEvent("/ai-review", "alice", 555), "/ai-review");
  assert.deepEqual(outcome3, { status: "rereview", disposition: "enqueued" });
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0]!.jobId, captured[0]!.jobId, "the same generation is recovered");
});

test("#2028: a redelivery in the claim-horizon window dedupes on the request probe when the head moved", async () => {
  const { adapter } = makeAdapter();
  let head = RESOLVED_HEAD;
  let headReads = 0;
  adapter.resolveHeadSha = async () => {
    headReads += 1;
    return head;
  };
  // The first delivery fulfils the request normally: it reserves the
  // REQUEST claim and enqueues the generation on its own ledger.
  const firstLedger = new MemoryGenerationLedger();
  const firstEnqueued: ReviewJob[] = [];
  const first = makeConsumer(adapter, {
    ledger: firstLedger,
    enqueueRereviewJob: async (job) => {
      firstEnqueued.push(job);
      return true;
    },
  });
  const firstOutcome = await first.handleEvent(commentEvent("/ai-review", "alice", 555), "/ai-review");
  assert.deepEqual(firstOutcome, { status: "rereview", disposition: "enqueued" });

  // Model the claim-horizon window: the claim's horizon has EXPIRED while
  // the queue still holds the generation, so the claim is ABSENT on a fresh
  // ledger while the queue snapshot still carries the nonce. The PR head has
  // since moved — the generation identity would re-key and mint a second
  // generation if nothing deduped on the REQUEST. The request-keyed probe
  // (the daemon's queue scan by nonce) is what closes the window.
  const ledger = new MemoryGenerationLedger();
  ledger.add(firstEnqueued[0]!.jobId); // the reservation stands, ...
  // ... but the request claim is absent (nothing else is seeded).
  head = "f".repeat(40);
  const queuedNonces = new Set(firstEnqueued.map((job) => job.nonce));
  const reEnqueued: ReviewJob[] = [];
  const second = makeConsumer(adapter, {
    ledger,
    enqueueRereviewJob: async (job) => {
      reEnqueued.push(job);
      return true;
    },
    hasQueuedRereviewRequest: async (nonce) => queuedNonces.has(nonce),
  });
  const secondOutcome = await second.handleEvent(commentEvent("/ai-review", "alice", 555), "/ai-review");
  assert.deepEqual(secondOutcome, { status: "rereview", disposition: "duplicate" });
  assert.equal(
    reEnqueued.length,
    0,
    "the window redelivery does not mint a second generation of the moved head",
  );
  assert.equal(headReads, 1, "the request probe dedupes before re-resolving the moved head");
});

test("#2028: a throwing request probe reads as not queued — the rereview still proceeds", async () => {
  const { adapter } = makeAdapter({ resolveHeadSha: RESOLVED_HEAD });
  const ledger = new MemoryGenerationLedger();
  const enqueued: ReviewJob[] = [];
  const consumer = makeConsumer(adapter, {
    ledger,
    enqueueRereviewJob: async (job) => {
      enqueued.push(job);
      return true;
    },
    hasQueuedRereviewRequest: async () => {
      throw new Error("probe down");
    },
  });
  const outcome = await consumer.handleEvent(commentEvent("/ai-review", "alice", 555), "/ai-review");
  assert.deepEqual(outcome, { status: "rereview", disposition: "enqueued" });
  assert.equal(enqueued.length, 1, "the rereview proceeds when the window probe throws");
});

test("#2028: the request claim is reserved under the lease, not the default horizon", async () => {
  // The request claim is the per-request serialization point, so it MUST be
  // taken under a bounded LEASE — otherwise an owner that dies before the
  // queue handoff leaves the claim standing for the ledger's multi-day
  // default horizon and the redelivery is deduped (the request lost). The
  // generation reservation inside dispatch keeps the default horizon.
  const { adapter } = makeAdapter({ resolveHeadSha: RESOLVED_HEAD });
  const taken: Array<[string, number | undefined]> = [];
  const inner = new MemoryGenerationLedger();
  const ledger: GenerationLedger = {
    has: (jobId) => inner.has(jobId),
    add: (jobId) => inner.add(jobId),
    addIfAbsent: (jobId, ttlMs) => {
      taken.push([jobId, ttlMs]);
      return inner.addIfAbsent(jobId, ttlMs);
    },
    remove: (jobId) => inner.remove(jobId),
  };
  const consumer = makeConsumer(adapter, {
    ledger,
    enqueueRereviewJob: async () => true,
  });
  const outcome = await consumer.handleEvent(commentEvent("/ai-review", "alice", 555), "/ai-review");
  assert.deepEqual(outcome, { status: "rereview", disposition: "enqueued" });
  const requestClaim = authorizedRereviewRequestClaim(commentEvent("/ai-review", "alice", 555));
  assert.ok(
    taken.some(([id, ttl]) => id === requestClaim && ttl === REQUEST_CLAIM_LEASE_MS),
    "the request claim is taken under the lease",
  );
  assert.ok(
    taken.some(([id, ttl]) => id !== requestClaim && ttl === undefined),
    "the generation reservation keeps the default horizon",
  );
});

test("#2028: a redelivery under a still-live claim lease dedupes (no premature recovery)", async () => {
  // The inverse of the recovery case: while the owner's claim lease is still
  // live, a redelivery MUST dedupe. The lease only recovers an LAPSED claim,
  // so a live owner is never raced by a re-take (no competing generation).
  let clock = 0;
  const { adapter, calls } = makeAdapter({ resolveHeadSha: RESOLVED_HEAD });
  const ledger = new MemoryGenerationLedger(() => clock);
  const event = commentEvent("/ai-review", "alice", 555);
  const requestClaim = authorizedRereviewRequestClaim(event);
  // The owner reserved the claim under the lease and is still working.
  assert.equal(ledger.addIfAbsent(requestClaim, REQUEST_CLAIM_LEASE_MS), true);
  clock += 1; // still well within the lease
  const enqueued: ReviewJob[] = [];
  const consumer = makeConsumer(adapter, {
    ledger,
    enqueueRereviewJob: async (job) => {
      enqueued.push(job);
      return true;
    },
  });
  const outcome = await consumer.handleEvent(event, "/ai-review");
  assert.deepEqual(outcome, { status: "rereview", disposition: "duplicate" });
  assert.equal(calls.resolveHeadSha, 0, "the redelivery under a live claim never re-resolves the head");
  assert.equal(enqueued.length, 0, "the redelivery under a live claim never enqueues");
});

test("#2028: a claim-missed redelivery whose queue probe proves no handoff is unfulfilled, not acked duplicate", async () => {
  // The owner reserved the request claim and died before the handoff.
  // A redelivery during the lease must NOT be ACKed as a plain duplicate:
  // the forge would never redeliver, and the request would be lost. The
  // queue probe proving nothing was queued surfaces `unfulfilled`, so
  // the router fails the delivery and the forge redelivers after the
  // lease lapses (the interrupted-owner recovery test below).
  let clock = 0;
  const { adapter, calls } = makeAdapter({ resolveHeadSha: RESOLVED_HEAD });
  const ledger = new MemoryGenerationLedger(() => clock);
  const event = commentEvent("/ai-review", "alice", 555);
  assert.equal(
    ledger.addIfAbsent(authorizedRereviewRequestClaim(event), REQUEST_CLAIM_LEASE_MS),
    true,
  );
  const enqueued: ReviewJob[] = [];
  const consumer = makeConsumer(adapter, {
    ledger,
    enqueueRereviewJob: async (job) => {
      enqueued.push(job);
      return true;
    },
    hasQueuedRereviewRequest: async () => false,
  });
  const outcome = await consumer.handleEvent(event, "/ai-review");
  assert.deepEqual(outcome, { status: "rereview", disposition: "unfulfilled" });
  assert.equal(calls.resolveHeadSha, 0, "the claim-missed delivery never resolves the head");
  assert.equal(enqueued.length, 0);
});

test("#2028: a claim-missed redelivery dedupes when the queue probe proves the handoff landed", async () => {
  const { adapter, calls } = makeAdapter({ resolveHeadSha: RESOLVED_HEAD });
  const ledger = new MemoryGenerationLedger();
  const event = commentEvent("/ai-review", "alice", 555);
  assert.equal(
    ledger.addIfAbsent(authorizedRereviewRequestClaim(event), REQUEST_CLAIM_LEASE_MS),
    true,
  );
  const consumer = makeConsumer(adapter, {
    ledger,
    enqueueRereviewJob: async () => true,
    hasQueuedRereviewRequest: async () => true,
  });
  const outcome = await consumer.handleEvent(event, "/ai-review");
  assert.deepEqual(outcome, { status: "rereview", disposition: "duplicate" });
  assert.equal(calls.resolveHeadSha, 0);
});

test("#2028: a claim-missed redelivery dedupes when the queue probe throws (fulfillment unknown)", async () => {
  const { adapter, calls } = makeAdapter({ resolveHeadSha: RESOLVED_HEAD });
  const ledger = new MemoryGenerationLedger();
  const event = commentEvent("/ai-review", "alice", 555);
  assert.equal(
    ledger.addIfAbsent(authorizedRereviewRequestClaim(event), REQUEST_CLAIM_LEASE_MS),
    true,
  );
  const consumer = makeConsumer(adapter, {
    ledger,
    enqueueRereviewJob: async () => true,
    hasQueuedRereviewRequest: async () => {
      throw new Error("probe down");
    },
  });
  const outcome = await consumer.handleEvent(event, "/ai-review");
  assert.deepEqual(outcome, { status: "rereview", disposition: "duplicate" });
  assert.equal(calls.resolveHeadSha, 0);
});

test("#2028: an interrupted owner's lapsed request claim is recoverable on redelivery", async () => {
  // The daemon died AFTER reserving the request claim but BEFORE the job
  // reached the queue. The durable claim stands; once its LEASE lapses a
  // redelivery must re-take it and recover the handoff — not dedupe until the
  // ledger's multi-day default horizon elapses.
  let clock = 0;
  const { adapter } = makeAdapter({ resolveHeadSha: RESOLVED_HEAD });
  const ledger = new MemoryGenerationLedger(() => clock);
  const event = commentEvent("/ai-review", "alice", 555);
  // Seed the claim exactly as the dead owner left it: reserved under the
  // host's lease, never fulfilled (no generation reservation, nothing queued).
  const requestClaim = authorizedRereviewRequestClaim(event);
  assert.equal(ledger.addIfAbsent(requestClaim, REQUEST_CLAIM_LEASE_MS), true);
  // The lease lapses (the dead owner never fulfils it).
  clock += REQUEST_CLAIM_LEASE_MS + 1;
  const enqueued: ReviewJob[] = [];
  const consumer = makeConsumer(adapter, {
    ledger,
    enqueueRereviewJob: async (job) => {
      enqueued.push(job);
      return true;
    },
  });
  const outcome = await consumer.handleEvent(event, "/ai-review");
  assert.deepEqual(outcome, { status: "rereview", disposition: "enqueued" });
  assert.equal(enqueued.length, 1, "the lapsed claim is re-taken and the request recovers");
});

test("#2028: a fulfilled request stays deduped after its claim lease lapses", async () => {
  // The request was fulfilled (the generation is in the queue) and the claim
  // lease has since lapsed. A redelivery must STILL dedupe on the REQUEST via
  // the nonce probe — not re-mint a second generation of a moved head.
  let clock = 0;
  const { adapter } = makeAdapter();
  let head = RESOLVED_HEAD;
  adapter.resolveHeadSha = async () => head;
  const ledger = new MemoryGenerationLedger(() => clock);
  const firstEnqueued: ReviewJob[] = [];
  const first = makeConsumer(adapter, {
    ledger,
    enqueueRereviewJob: async (job) => {
      firstEnqueued.push(job);
      return true;
    },
  });
  const firstOutcome = await first.handleEvent(commentEvent("/ai-review", "alice", 555), "/ai-review");
  assert.deepEqual(firstOutcome, { status: "rereview", disposition: "enqueued" });
  // The claim lease lapses; the PR head moves.
  clock += REQUEST_CLAIM_LEASE_MS + 1;
  head = "f".repeat(40);
  const queuedNonces = new Set(firstEnqueued.map((job) => job.nonce));
  const reEnqueued: ReviewJob[] = [];
  const second = makeConsumer(adapter, {
    ledger,
    enqueueRereviewJob: async (job) => {
      reEnqueued.push(job);
      return true;
    },
    hasQueuedRereviewRequest: async (nonce) => queuedNonces.has(nonce),
  });
  const secondOutcome = await second.handleEvent(commentEvent("/ai-review", "alice", 555), "/ai-review");
  assert.deepEqual(secondOutcome, { status: "rereview", disposition: "duplicate" });
  assert.equal(
    reEnqueued.length,
    0,
    "the lapsed-claim redelivery does not re-mint a moved-head generation",
  );
});

test("#2028: a build-options resolver refusal refuses the rereview and releases the request reservation", async () => {
  const { adapter } = makeAdapter({ resolveHeadSha: RESOLVED_HEAD });
  const ledger = new RecordingLedger();
  let enqueueCalls = 0;
  let resolverRefused = true;
  const consumer = makeConsumer(adapter, {
    ledger,
    // The adoption policy refused the repository: the same gate the daemon
    // intake applies.
    resolveBuildOptions: async () => (resolverRefused ? null : { configFingerprint: "abcd1234" }),
    enqueueRereviewJob: async () => {
      enqueueCalls += 1;
      return true;
    },
  });
  const outcome = await consumer.handleEvent(commentEvent("/ai-review"), "/ai-review");
  assert.deepEqual(outcome, { status: "rereview", disposition: "refused" });
  assert.equal(
    ledger.addIfAbsentCalls.length,
    1,
    "only the request reservation is taken — no generation is minted when the policy refuses the repository",
  );
  assert.deepEqual(ledger.removed, ledger.addIfAbsentCalls, "the request reservation is released");
  assert.equal(
    await ledger.has(ledger.addIfAbsentCalls[0]!),
    false,
    "released, so a redelivery can retry the request",
  );
  assert.equal(enqueueCalls, 0);

  // The failed handoff is recoverable: once the policy grants the
  // repository, a redelivery of the same comment enqueues.
  resolverRefused = false;
  const retry = await consumer.handleEvent(commentEvent("/ai-review"), "/ai-review");
  assert.deepEqual(retry, { status: "rereview", disposition: "enqueued" });
  assert.equal(enqueueCalls, 1);
});

test("#2028: the resolver's build options are the ones the mint carries", async () => {
  const { adapter } = makeAdapter({ resolveHeadSha: RESOLVED_HEAD });
  const enqueued: ReviewJob[] = [];
  const seen: CanonicalForgeEvent[] = [];
  const consumer = makeConsumer(adapter, {
    resolveBuildOptions: async (event) => {
      seen.push(event);
      return { configFingerprint: "abcd1234", adoptionEpoch: "7" };
    },
    enqueueRereviewJob: async (job) => {
      enqueued.push(job);
      return true;
    },
  });
  const outcome = await consumer.handleEvent(commentEvent("/ai-review"), "/ai-review");
  assert.deepEqual(outcome, { status: "rereview", disposition: "enqueued" });
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.kind, "rereview_label", "the resolver sees the projected event");
  assert.equal(seen[0]!.headSha, RESOLVED_HEAD);
  assert.equal(enqueued[0]!.configFingerprint, "abcd1234");
  assert.equal(enqueued[0]!.adoptionEpoch, "7");
});

test("#2028: an unschedulable projection refuses the rereview and releases the request reservation", async () => {
  const { adapter } = makeAdapter({ resolveHeadSha: RESOLVED_HEAD });
  const ledger = new RecordingLedger();
  const consumer = makeConsumer(adapter, {
    ledger,
    // An invalid static fingerprint makes buildReviewJob refuse the
    // projection: the dispatch outcome is "ignored" — the request
    // reservation is released so a redelivery can retry.
    buildOptions: { configFingerprint: "ZZZZ" },
    enqueueRereviewJob: async () => {
      throw new Error("must not enqueue an unschedulable projection");
    },
  });
  const outcome = await consumer.handleEvent(commentEvent("/ai-review"), "/ai-review");
  assert.deepEqual(outcome, { status: "rereview", disposition: "refused" });
  assert.equal(ledger.addIfAbsentCalls.length, 1, "only the request reservation is taken");
  assert.deepEqual(ledger.removed, ledger.addIfAbsentCalls, "the request reservation is released");
  assert.equal(await ledger.has(ledger.addIfAbsentCalls[0]!), false, "released, so a redelivery can retry");
});

test("a rereview with an unresolvable head is unfulfilled, not acked, and a redelivery recovers it", async () => {
  for (const options of [{ resolveHeadSha: null }, { resolveHeadShaThrows: true }] as const) {
    const { adapter } = makeAdapter(options);
    const ledger = new RecordingLedger();
    let enqueueCalls = 0;
    const consumer = makeConsumer(adapter, {
      ledger,
      enqueueRereviewJob: async () => {
        enqueueCalls += 1;
        return true;
      },
    });
    const outcome = await consumer.handleEvent(commentEvent("/ai-review"), "/ai-review");
    assert.deepEqual(outcome, { status: "rereview", disposition: "unfulfilled" });
    assert.equal(
      ledger.addIfAbsentCalls.length,
      1,
      "only the request reservation is taken — no generation is minted without a provable exact head",
    );
    assert.deepEqual(ledger.removed, ledger.addIfAbsentCalls, "the request reservation is released");
    assert.equal(
      await ledger.has(ledger.addIfAbsentCalls[0]!),
      false,
      "released, so a redelivery can retry the request",
    );
    assert.equal(enqueueCalls, 0);

    // The unfulfilled outcome is recoverable: a terminal `refused` would be
    // ACKed by the router and silently lose the authorized request, so the
    // redelivery must still be able to mint and enqueue once the head
    // resolves.
    adapter.resolveHeadSha = async () => RESOLVED_HEAD;
    const retry = await consumer.handleEvent(commentEvent("/ai-review"), "/ai-review");
    assert.deepEqual(retry, { status: "rereview", disposition: "enqueued" });
    assert.equal(enqueueCalls, 1);
  }
});

test("a throwing rereview effect settles as unfulfilled, never a terminal refusal (the consumer is total)", async () => {
  const { adapter } = makeAdapter();
  const event = commentEvent("/ai-review");
  const deps: FollowUpPlanDeps = {
    clock: () => 1_000_000,
    botLogin: BOT,
    readPermission: (login) => adapter.readPermission(event.repoFullName, login),
    rateLimitStore: new InMemoryRateLimitStore(),
    fetchThreadComments: () => adapter.fetchThreadComments(event.repoFullName, event.prNumber),
    readPrState: () => adapter.readPrState(event.repoFullName, event.prNumber),
    latestManagedReview: () => adapter.latestManagedReview!(event.repoFullName, event.prNumber),
    prLastEditedAt: () => adapter.prLastEditedAt!(event.repoFullName, event.prNumber),
  };
  const config: FollowUpPlanConfig = {
    rereviewCommand: REREVIEW_COMMAND,
    mentionHandles: MENTION_HANDLES,
    rateLimit: DEFAULT_FOLLOW_UP_RATE_LIMITS,
  };
  const effects: FollowUpEffects = {
    answer: async () => "unused",
    postComment: async () => true,
    rereview: async () => {
      throw new Error("ledger down");
    },
  };
  // An escaping host failure means fulfillment could not be proven: the
  // outcome must be `unfulfilled` so the host boundary surfaces a failure
  // and the forge redelivers — a terminal `refused` would ACK and silently
  // lose the authorized request.
  const outcome = await runFollowUpEvent({ event, body: "/ai-review" }, deps, config, effects);
  assert.deepEqual(outcome, { status: "rereview", disposition: "unfulfilled" });
});

test("#2028: head and resolver failures stay unfulfilled when the claim release also fails", async () => {
  // A failed release leaves the claim standing until REQUEST_CLAIM_LEASE_MS
  // lapses; the outcome must still be `unfulfilled` so the router fails the
  // delivery and the redelivery re-takes the claim after the lease.
  const headless = makeConsumer(makeAdapter({ resolveHeadSha: null }).adapter, {
    ledger: new ThrowingReleaseLedger(),
  });
  assert.deepEqual(
    await headless.handleEvent(commentEvent("/ai-review"), "/ai-review"),
    { status: "rereview", disposition: "unfulfilled" },
  );
  const resolverDown = makeConsumer(makeAdapter({ resolveHeadSha: RESOLVED_HEAD }).adapter, {
    ledger: new ThrowingReleaseLedger(),
    resolveBuildOptions: async () => {
      throw new Error("identity store down");
    },
  });
  assert.deepEqual(
    await resolverDown.handleEvent(commentEvent("/ai-review"), "/ai-review"),
    { status: "rereview", disposition: "unfulfilled" },
  );
});

test("a rereview command on a closed or draft PR is still handed back; the PR-state seam is never read", async () => {
  for (const prState of [
    { state: "closed", draft: "not-draft" },
    { state: "open", draft: "draft" },
  ] as const) {
    const { adapter, calls } = makeAdapter({ resolveHeadSha: RESOLVED_HEAD, prState });
    const enqueued: ReviewJob[] = [];
    const consumer = makeConsumer(adapter, {
      enqueueRereviewJob: async (job) => {
        enqueued.push(job);
        return true;
      },
    });
    const outcome = await consumer.handleEvent(commentEvent("/ai-review"), "/ai-review");
    assert.deepEqual(outcome, { status: "rereview", disposition: "enqueued" });
    assert.equal(calls.readPrState.length, 0, "the rereview hand-off never reads PR state");
    assert.equal(calls.postComment.length, 0);
    assert.equal(enqueued.length, 1);
  }
});

test("release failures keep a failed enqueue handoff unfulfilled", async () => {
  const { adapter } = makeAdapter({ resolveHeadSha: RESOLVED_HEAD });
  const consumer = makeConsumer(adapter, {
    ledger: new ThrowingReleaseLedger(),
    enqueueRereviewJob: async () => false,
  });
  const outcome = await consumer.handleEvent(commentEvent("/ai-review"), "/ai-review");
  assert.deepEqual(outcome, { status: "rereview", disposition: "unfulfilled" });
});

test("a policy-refused rereview with an uncertain release is unfulfilled", async () => {
  const { adapter } = makeAdapter({ resolveHeadSha: RESOLVED_HEAD });
  const consumer = makeConsumer(adapter, {
    ledger: new ThrowingReleaseLedger(),
    resolveBuildOptions: async () => null,
  });
  const outcome = await consumer.handleEvent(commentEvent("/ai-review"), "/ai-review");
  assert.deepEqual(outcome, { status: "rereview", disposition: "unfulfilled" });
});

test("#2028: a throwing build-options resolver is unfulfilled (transient), not a refusal, and a redelivery recovers", async () => {
  const { adapter } = makeAdapter({ resolveHeadSha: RESOLVED_HEAD });
  const ledger = new RecordingLedger();
  let resolverThrows = true;
  let enqueueCalls = 0;
  const consumer = makeConsumer(adapter, {
    ledger,
    resolveBuildOptions: async () => {
      if (resolverThrows) throw new Error("identity store down");
      return { configFingerprint: "abcd1234" };
    },
    enqueueRereviewJob: async () => {
      enqueueCalls += 1;
      return true;
    },
  });
  const outcome = await consumer.handleEvent(commentEvent("/ai-review"), "/ai-review");
  assert.deepEqual(outcome, { status: "rereview", disposition: "unfulfilled" });
  assert.equal(ledger.addIfAbsentCalls.length, 1, "only the request reservation is taken");
  assert.deepEqual(ledger.removed, ledger.addIfAbsentCalls, "the request reservation is released");
  assert.equal(enqueueCalls, 0);

  // The daemon intake lets the same resolver throw fail the delivery; the
  // comment path must converge: an unfulfilled outcome the redelivery can
  // recover once the resolver works again.
  resolverThrows = false;
  const retry = await consumer.handleEvent(commentEvent("/ai-review"), "/ai-review");
  assert.deepEqual(retry, { status: "rereview", disposition: "enqueued" });
  assert.equal(enqueueCalls, 1);
});

test("an uncertain request claim acquisition is unfulfilled", async () => {
  const { adapter } = makeAdapter({ resolveHeadSha: RESOLVED_HEAD });
  const inner = new MemoryGenerationLedger();
  const ledger: GenerationLedger = {
    has: (jobId) => inner.has(jobId),
    add: (jobId) => inner.add(jobId),
    addIfAbsent: () => {
      throw new Error("claim unavailable");
    },
    remove: (jobId) => inner.remove(jobId),
  };
  const consumer = makeConsumer(adapter, { ledger });
  const outcome = await consumer.handleEvent(commentEvent("/ai-review"), "/ai-review");
  assert.deepEqual(outcome, { status: "rereview", disposition: "unfulfilled" });
});

test("a generation claim failure is unfulfilled and releases the request claim", async () => {
  const { adapter } = makeAdapter({ resolveHeadSha: RESOLVED_HEAD });
  const event = commentEvent("/ai-review", "alice", 555);
  const inner = new MemoryGenerationLedger();
  let calls = 0;
  const ledger: GenerationLedger = {
    has: (jobId) => inner.has(jobId),
    add: (jobId) => inner.add(jobId),
    addIfAbsent: (jobId, ttlMs) => {
      calls += 1;
      if (calls === 2) throw new Error("generation claim unavailable");
      return inner.addIfAbsent(jobId, ttlMs);
    },
    remove: (jobId) => inner.remove(jobId),
  };
  const consumer = makeConsumer(adapter, { ledger });
  const outcome = await consumer.handleEvent(event, "/ai-review");
  assert.deepEqual(outcome, { status: "rereview", disposition: "unfulfilled" });
  assert.equal(calls, 2);
  assert.equal(await inner.has(authorizedRereviewRequestClaim(event)), false);
});

test("a failed enqueue handoff releases the minted reservation", async () => {
  const { adapter } = makeAdapter({ resolveHeadSha: RESOLVED_HEAD });
  const ledger = new RecordingLedger();
  const consumer = makeConsumer(adapter, {
    ledger,
    enqueueRereviewJob: async () => false,
  });
  const outcome = await consumer.handleEvent(commentEvent("/ai-review"), "/ai-review");
  assert.deepEqual(outcome, { status: "rereview", disposition: "unfulfilled" });
  assert.equal(ledger.addIfAbsentCalls.length, 2, "the request reservation AND the generation reservation");
  assert.deepEqual(
    [...ledger.removed].sort(),
    [...ledger.addIfAbsentCalls].sort(),
    "both reservations are released",
  );
  assert.equal(await ledger.has(ledger.addIfAbsentCalls[0]!), false, "released, so a redelivery can re-mint");
  assert.equal(await ledger.has(ledger.addIfAbsentCalls[1]!), false);

  // The failed handoff is recoverable: a redelivery with a working handoff
  // mints and enqueues the review.
  const redelivered: ReviewJob[] = [];
  const second = makeConsumer(adapter, {
    ledger,
    enqueueRereviewJob: async (job) => {
      redelivered.push(job);
      return true;
    },
  });
  const retry = await second.handleEvent(commentEvent("/ai-review"), "/ai-review");
  assert.deepEqual(retry, { status: "rereview", disposition: "enqueued" });
  assert.equal(redelivered.length, 1);
});

test("a throwing enqueue handoff releases the minted reservation too", async () => {
  const { adapter } = makeAdapter({ resolveHeadSha: RESOLVED_HEAD });
  const ledger = new RecordingLedger();
  const consumer = makeConsumer(adapter, {
    ledger,
    enqueueRereviewJob: async () => {
      throw new Error("queue down");
    },
  });
  const outcome = await consumer.handleEvent(commentEvent("/ai-review"), "/ai-review");
  assert.deepEqual(outcome, { status: "rereview", disposition: "unfulfilled" });
  assert.equal(ledger.addIfAbsentCalls.length, 2);
  assert.deepEqual([...ledger.removed].sort(), [...ledger.addIfAbsentCalls].sort());
  assert.equal(await ledger.has(ledger.addIfAbsentCalls[0]!), false);
  assert.equal(await ledger.has(ledger.addIfAbsentCalls[1]!), false);
});

test("a Forgejo comment rereview mints the same exact-head generation shape", async () => {
  const { adapter, calls } = makeAdapter({ resolveHeadSha: RESOLVED_HEAD });
  const enqueued: ReviewJob[] = [];
  const consumer = makeConsumer(adapter, {
    enqueueRereviewJob: async (job) => {
      enqueued.push(job);
      return true;
    },
  });
  const outcome = await consumer.handleEvent(forgejoCommentEvent("/ai-review"), "/ai-review");
  assert.deepEqual(outcome, { status: "rereview", disposition: "enqueued" });
  assert.equal(calls.resolveHeadSha, 1);
  const job = enqueued[0]!;
  assert.equal(job.kind, "review");
  assert.equal(job.platform, "forgejo");
  assert.equal(job.headSha, RESOLVED_HEAD);
  assert.equal(job.reason, "rereview_label");
  assert.equal(job.eventReference, "");
});

test("action/operator parity: one event + fixtures yields a byte-identical prompt and plan", async () => {
  const question = "@reviewer-bot what happens when the mirror fetch is interrupted?";
  const thread = [
    { id: 11, user: { login: "alice" }, created_at: "2024-01-01T00:00:00Z", body: "context A" },
    { id: 12, user: { login: "bob" }, created_at: "2024-01-01T01:00:00Z", body: "context B" },
  ];
  const managed = "<!-- ai-pr-reviewer -->\n## Findings\n- one finding";
  const editedAt = "2024-01-02T00:00:00Z";
  const { adapter } = makeAdapter({
    threadComments: thread,
    managedReview: managed,
    prLastEditedAt: editedAt,
  });
  const event = commentEvent(question);

  // The operator host (this module).
  let hostPrompt = "";
  const consumer = makeConsumer(adapter, {
    answer: async (prompt) => {
      hostPrompt = prompt;
      return "it resumes from the last fetched ref";
    },
  });
  const outcome = await consumer.handleEvent(event, question);

  // The Action path: the SAME shared planner, the SAME fixtures.
  const deps: FollowUpPlanDeps = {
    clock: () => 1_000_000,
    botLogin: BOT,
    readPermission: (login) => adapter.readPermission(event.repoFullName, login),
    rateLimitStore: new InMemoryRateLimitStore(),
    fetchThreadComments: () => adapter.fetchThreadComments(event.repoFullName, event.prNumber),
    readPrState: () => adapter.readPrState(event.repoFullName, event.prNumber),
    latestManagedReview: () => adapter.latestManagedReview!(event.repoFullName, event.prNumber),
    prLastEditedAt: () => adapter.prLastEditedAt!(event.repoFullName, event.prNumber),
  };
  const config: FollowUpPlanConfig = {
    rereviewCommand: REREVIEW_COMMAND,
    mentionHandles: MENTION_HANDLES,
    rateLimit: DEFAULT_FOLLOW_UP_RATE_LIMITS,
  };
  const plan = await planFollowUp({ event, body: question }, deps, config);

  assert.equal(plan.action, "answer");
  assert.deepEqual(outcome, { status: "answered", posted: true });
  assert.equal(hostPrompt, plan.prompt, "the two hosts must build byte-identical prompts for the same event");
});

test("a post that returns false settles as answered with posted: false and is never retried", async () => {
  const { adapter, calls } = makeAdapter({ postCommentOk: false });
  const question = "@reviewer-bot is the retry bounded?";
  const outcome = await makeConsumer(adapter).handleEvent(commentEvent(question), question);
  assert.deepEqual(outcome, { status: "answered", posted: false });
  assert.equal(calls.postComment.length, 1, "exactly one post attempt — the consumer never retries");
});

test("a post that throws settles as answered with posted: false (the consumer is total)", async () => {
  const { adapter, calls } = makeAdapter({ postCommentThrows: true });
  const question = "@reviewer-bot is the retry bounded?";
  const outcome = await makeConsumer(adapter).handleEvent(commentEvent(question), question);
  assert.deepEqual(outcome, { status: "answered", posted: false });
  assert.equal(calls.postComment.length, 1);
});

test("a hydrated PR identity still mints a fresh generation for an authorized comment re-review", async () => {
  const baseSha = "b".repeat(40);
  const { adapter, calls } = makeAdapter({
    resolveHeadSha: RESOLVED_HEAD,
    resolvePrIdentity: { prId: 9001, baseSha },
  });
  const ledger = new MemoryGenerationLedger();
  const enqueued: ReviewJob[] = [];
  const consumer = makeConsumer(adapter, {
    ledger,
    enqueueRereviewJob: async (job) => {
      enqueued.push(job);
      return true;
    },
  });
  // The daemon already scheduled the `ai-review` LABEL generation.
  const labelEvent = normalizeGitHubEvent({
    name: "pull_request",
    action: "labeled",
    repository: { full_name: "o/r" },
    installation: { id: 1 },
    label: { name: "ai-review" },
    pull_request: { id: 9001, number: 7, head: { sha: RESOLVED_HEAD }, base: { sha: baseSha } },
    sender: { login: "maintainer" },
  });
  assert.ok(labelEvent !== null && labelEvent.kind === "rereview_label");
  const label = await dispatchCanonicalEvent(labelEvent, { ledger });
  assert.equal(label.status, "scheduled");
  // The comment-command rereview of the same head is an AUTHORIZED request
  // for a fresh review: it mints its OWN generation (the comment is the
  // request) instead of deduping against the label generation.
  const outcome = await consumer.handleEvent(commentEvent("/ai-review"), "/ai-review");
  assert.deepEqual(outcome, { status: "rereview", disposition: "enqueued" });
  assert.equal(enqueued.length, 1, "the authorized request mints its own generation");
  assert.notEqual(
    enqueued[0]!.jobId,
    label.status === "scheduled" ? label.job.jobId : "",
    "the re-review generation is not the label generation",
  );
  assert.equal(calls.resolvePrIdentity, 1);
});

test("a failed PR-identity read only loses the hydrated identity — the rereview still mints one generation", async () => {
  const { adapter, calls } = makeAdapter({ resolveHeadSha: RESOLVED_HEAD, resolvePrIdentityThrows: true });
  const enqueued: ReviewJob[] = [];
  const consumer = makeConsumer(adapter, {
    enqueueRereviewJob: async (job) => {
      enqueued.push(job);
      return true;
    },
  });
  const outcome = await consumer.handleEvent(commentEvent("/ai-review"), "/ai-review");
  assert.deepEqual(outcome, { status: "rereview", disposition: "enqueued" });
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0]!.prId, 0, "the sentinel identity fields are kept on a failed hydration");
  assert.equal(enqueued[0]!.baseSha, "");
  assert.equal(calls.resolvePrIdentity, 1);
});

// ── production budget-backend wiring (#1295) ─────────────────────────────

const ledgerScratchDirs: string[] = [];
after(() => {
  for (const dir of ledgerScratchDirs) rmSync(dir, { recursive: true, force: true });
});

/** The host configuration MINUS the budget backend (the seam under test). */
function budgetOptions(
  adapter: FollowUpForgeAdapter,
): Omit<FollowUpConsumerOptions, "rateLimitStore" | "rateLimitLedgerPath"> {
  return {
    adapter,
    botLogin: async () => BOT,
    clock: () => 1_000_000,
    rereviewCommand: REREVIEW_COMMAND,
    mentionHandles: MENTION_HANDLES,
    rateLimit: {
      perPr: { limit: 1, windowMs: 15 * 60_000 },
      perActor: { limit: 1, windowMs: 15 * 60_000 },
    },
    answer: async () => "a bounded answer",
    ledger: new MemoryGenerationLedger(),
  };
}

test("createFollowUpConsumer requires exactly one budget backend", () => {
  const { adapter } = makeAdapter();
  // Neither: the composition cannot enforce a budget it was never given.
  assert.throws(
    () => createFollowUpConsumer(budgetOptions(adapter) as FollowUpConsumerOptions),
    /one of rateLimitStore or rateLimitLedgerPath is required/,
  );
  // Both: ambiguous ownership of the budget state is a programmer error.
  assert.throws(
    () =>
      createFollowUpConsumer({
        ...budgetOptions(adapter),
        rateLimitStore: new InMemoryRateLimitStore(),
        rateLimitLedgerPath: "/tmp/unused.json",
      }),
    /provide either rateLimitStore or rateLimitLedgerPath, not both/,
  );
});

test("rateLimitLedgerPath constructs the durable backend: the budget survives a consumer restart", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "followup-wiring-"));
  ledgerScratchDirs.push(dir);
  const filePath = path.join(dir, "rate-limit.json");
  const question = "@reviewer-bot does the retry loop terminate?";
  const { adapter } = makeAdapter();
  // The ledger path IS the production wiring: the host constructs and
  // injects the durable cross-restart store itself.
  const first = createFollowUpConsumer({
    ...budgetOptions(adapter),
    rateLimitLedgerPath: filePath,
  });
  assert.deepEqual(
    await first.handleEvent(commentEvent(question), question),
    { status: "answered", posted: true },
  );
  // A SECOND consumer constructed over the same ledger path — the restart —
  // still enforces the spent budget (per-PR limit 1 is consumed above).
  const restarted = createFollowUpConsumer({
    ...budgetOptions(adapter),
    rateLimitLedgerPath: filePath,
  });
  const outcome = await restarted.handleEvent(commentEvent(question, "alice", 556), question);
  assert.deepEqual(outcome, { status: "ignored", reason: "rate-limited" },
    "the restarted consumer must NOT hand the PR a fresh budget");
});
