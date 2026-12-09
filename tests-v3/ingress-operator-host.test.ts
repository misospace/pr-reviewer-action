import test from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  createOperatorHost,
  OPERATOR_RATE_LIMIT_LEDGER_FILENAME,
  type OperatorHostOptions,
} from "../src/ingress/index.js";
import { computeForgejoWebhookSignature } from "../src/ingress/signature.js";
import { computeGitHubWebhookSignature } from "../src/ingress/github-app-signature.js";
import { MemoryGenerationLedger } from "../src/ingress/dispatch.js";
import type {
  FollowUpConsumerOptions,
  FollowUpForgeAdapter,
} from "../src/ingress/followup-host.js";
import type { CanonicalForgeEvent } from "../src/events/index.js";
import { FOLLOWUP_REPLY_MARKER } from "../src/followup/classify.js";
import { DurableRateLimitStore } from "../src/followup/durable-rate-limit.js";
import { InMemoryRateLimitStore } from "../src/followup/rate-limit.js";
import type { AuthorityReading } from "../src/precheck/comment-authority.js";

// #1294: the operator-mode ingress PRODUCTION HOST — the in-repo production
// caller of the operator event router. It constructs the router (and with it
// the follow-up consumer) UNCONDITIONALLY and binds it into the Forgejo
// webhook handler, so an operator daemon gets a fully-wired ingress it cannot
// mis-bind. The single router owns every canonical event the handler accepts:
// `follow_up` through the handler's router branch, every other kind through
// onEvent -> the router -> the dispatch seam (or `ignored` with no seam).
//
// #1295: the host also OWNS the Q&A budget's durable backend — it constructs
// the `DurableRateLimitStore` over the ledger inside the operator's durable
// state location and injects it into the consumer, so the shipped operator
// path cannot be composed with a per-process budget and the budget survives a
// daemon restart.
//
// No network beyond the local loopback harness, no sleeps: every forge
// read/write goes through the injected adapter fake, and the seams the
// question path must never touch throw.

const SECRET = "whsec_test_secret_0123456789abcdef";
const BOT = "reviewer-bot";
const HEAD_SHA = "a".repeat(40);
const BASE_SHA = "b".repeat(40);
const QUESTION = "@reviewer-bot how many times does the mirror fetch retry?";
const ANSWER = "it retries three times, then gives up";

/** The follow-up configuration WITHOUT a budget backend — the operator host
 *  owns the Q&A budget, so the configuration carries none. */
type FollowUpConfig = Omit<
  FollowUpConsumerOptions,
  "rateLimitStore" | "rateLimitLedgerPath"
>;

/** A scratch operator durable state location (the directory the host keeps
 *  the Q&A-budget ledger in). Removed when the test ends. */
function makeDurableStateDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(path.join(tmpdir(), "operator-host-state-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

// ── fixtures ────────────────────────────────────────────────────────────────

/** A REAL native Forgejo PR-comment delivery: the PR sits on a TOP-LEVEL
 *  `pull_request` object with `issue` and `comment` as siblings (the shape the
 *  ingress projection documents). The comment id and actor are parameters: a
 *  DISTINCT question needs a distinct id (the id is the request's stable
 *  identity — a redelivery of the SAME id is recognized and charged once). */
function makeForgejoCommentPayload(
  body: string,
  commentId = 55,
  actor = "dev",
): Record<string, unknown> {
  return {
    action: "created",
    repository: { full_name: "org/repo" },
    comment: { id: commentId, user: { login: actor }, body },
    issue: { number: 7, title: "a PR" },
    pull_request: {
      number: 7,
      id: 700,
      head: { sha: HEAD_SHA, repo: { full_name: "org/repo" } },
      base: { sha: BASE_SHA, repo: { full_name: "org/repo" } },
    },
    sender: { login: actor },
  };
}

/** A REAL native Forgejo PR-synchronization delivery. */
function makeForgejoSyncPayload(): Record<string, unknown> {
  return {
    action: "synchronized",
    repository: { full_name: "org/repo" },
    pull_request: {
      number: 7,
      id: 700,
      head: { sha: HEAD_SHA, repo: { full_name: "org/repo" } },
      base: { sha: BASE_SHA, repo: { full_name: "org/repo" } },
    },
    sender: { login: "octo" },
  };
}

interface AdapterCalls {
  readPermission: string[];
  readComment: [string, string][];
  fetchThreadComments: number;
  readPrState: number;
  postComment: [string, number, string][];
}
/** Recording forge-adapter fake. The actor is AUTHORIZED (an `admin`
 * reading for any login). The seams the QUESTION path must never touch
 * (head resolution, PR identity — the re-review path) THROW, so a routing
 * regression that reaches for them fails loudly. The PR-state read answers
 * an OPEN non-draft PR so the #1298 gate passes by default. */
function makeAdapter(commentBody: string): {
  adapter: FollowUpForgeAdapter;
  calls: AdapterCalls;
} {
  const calls: AdapterCalls = {
    readPermission: [],
    readComment: [],
    fetchThreadComments: 0,
    readPrState: 0,
    postComment: [],
  };
  const admin: AuthorityReading = { permission: "admin", roleName: "", subject: "absent" };
  const adapter: FollowUpForgeAdapter = {
    async readPermission(_repoFullName, login) {
      calls.readPermission.push(login);
      return admin;
    },
    async readComment(repoFullName, commentId) {
      calls.readComment.push([repoFullName, commentId]);
      return commentBody;
    },
    async fetchThreadComments() {
      calls.fetchThreadComments += 1;
      return [];
    },
    async readPrState(_repoFullName, _prNumber) {
      calls.readPrState += 1;
      return { state: "open", draft: "not-draft" };
    },
    async latestManagedReview() {
      return "";
    },
    async postComment(repoFullName, prNumber, body) {
      calls.postComment.push([repoFullName, prNumber, body]);
      return true;
    },
    async resolveHeadSha() {
      throw new Error("a question must never resolve a head (the re-review path)");
    },
    async resolvePrIdentity() {
      throw new Error("a question must never resolve a PR identity (the re-review path)");
    },
  };
  return { adapter, calls };
}

/** The operator follow-up host configuration the daemon binds; overrides win.
 *  `answerCalls` counts the model seam invocations so a test can pin ONE plan
 *  (and therefore one model call) per event directly, not only through the
 *  posted-reply count.
 *
 *  It carries NO budget backend: the operator HOST owns the Q&A budget (the
 *  durable store it constructs from the durable state location), so a
 *  configuration that brought its own store is refused at construction. */
function makeFollowUpOptions(
  adapter: FollowUpForgeAdapter,
  overrides: Partial<FollowUpConfig> = {},
  answerCalls: { n: number } = { n: 0 },
): FollowUpConfig {
  return {
    adapter,
    botLogin: async () => BOT,
    clock: () => 1_000_000,
    rereviewCommand: "/ai-review",
    mentionHandles: [BOT],
    answer: async () => {
      answerCalls.n += 1;
      return ANSWER;
    },
    ledger: new MemoryGenerationLedger(),
    ...overrides,
  };
}

// ── http harness ────────────────────────────────────────────────────────────

interface TestHandler {
  url: string;
  close: () => Promise<void>;
}

/** Install the host's BOUND handler (the host is the binding under test —
 * the test never constructs a router or a webhook handler itself). */
async function startTestHandler(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<TestHandler> {
  const server: Server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}/`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

interface PostOptions {
  event: string;
  eventType?: string;
  body: string;
}

async function post(
  url: string,
  opts: PostOptions,
): Promise<{ status: number; text: string; headers: Headers }> {
  const headers: Record<string, string> = { "x-gitea-event": opts.event };
  if (opts.eventType !== undefined) headers["x-gitea-event-type"] = opts.eventType;
  headers["x-gitea-signature"] = computeForgejoWebhookSignature(SECRET, opts.body);
  const res = await fetch(url, { method: "POST", headers, body: opts.body });
  return { status: res.status, text: await res.text(), headers: res.headers };
}

// ── 1. the host itself is the binding: a follow-up is consumed end to end ──

test("a signed follow_up delivery is consumed end to end by the host — no router option exists to supply", async (t) => {
  const { adapter, calls } = makeAdapter(QUESTION);
  const answerCalls = { n: 0 };
  const host = createOperatorHost({
    secret: SECRET,
    durableStateDir: makeDurableStateDir(t),
    followUp: makeFollowUpOptions(adapter, {}, answerCalls),
  });
  const h = await startTestHandler(host.handler);
  t.after(() => h.close());

  const body = JSON.stringify(makeForgejoCommentPayload(QUESTION));
  const res = await post(h.url, {
    event: "issue_comment",
    eventType: "pull_request_comment",
    body,
  });

  assert.equal(res.status, 202, "an authorized follow-up delivery is accepted");
  assert.deepEqual(JSON.parse(res.text), { status: "accepted", kind: "follow_up" });
  assert.equal(answerCalls.n, 1, "exactly one plan, so exactly one model call");
  assert.deepEqual(
    calls.readComment,
    [["org/repo", "55"]],
    "the operator lane reads the comment body by its canonical id",
  );
  assert.equal(calls.postComment.length, 1, "exactly one posted reply");
  assert.equal(calls.readPrState, 1, "the PR-state gate read the PR exactly once");
  assert.ok(
    calls.postComment[0]![2].startsWith(FOLLOWUP_REPLY_MARKER),
    "the posted body is the marker-stamped rendered reply",
  );
  assert.deepEqual(calls.postComment[0]!.slice(0, 2), ["org/repo", 7]);
});

// ── 2. non-follow-up deliveries reach the dispatch seam ────────────────────

test("a non-follow-up delivery reaches the dispatch seam with the canonical event", async (t) => {
  const { adapter, calls } = makeAdapter(QUESTION);
  const dispatched: CanonicalForgeEvent[] = [];
  const host = createOperatorHost({
    secret: SECRET,
    durableStateDir: makeDurableStateDir(t),
    followUp: makeFollowUpOptions(adapter),
    dispatch: (event) => {
      dispatched.push(event);
    },
  });
  const h = await startTestHandler(host.handler);
  t.after(() => h.close());

  const body = JSON.stringify(makeForgejoSyncPayload());
  const res = await post(h.url, { event: "pull_request", body });

  assert.equal(res.status, 202);
  assert.deepEqual(JSON.parse(res.text), { status: "accepted", kind: "synchronize" });
  assert.equal(dispatched.length, 1, "exactly one dispatch-seam call");
  const ev = dispatched[0]!;
  assert.equal(ev.kind, "synchronize", "the canonical kind");
  assert.equal(ev.platform, "forgejo");
  assert.equal(ev.source, "webhook");
  assert.equal(ev.repoFullName, "org/repo");
  assert.equal(ev.prNumber, 7);
  assert.equal(ev.prId, 700);
  assert.equal(ev.headSha, HEAD_SHA);
  assert.equal(ev.baseSha, BASE_SHA);
  assert.equal(ev.actor, "octo");
  assert.equal(calls.readComment.length, 0, "the follow-up consumer is never entered");
  assert.equal(calls.postComment.length, 0);
});

// ── 3. error posture: a rejecting dispatch yields the handler's fixed 500 ──

test("a rejecting dispatch seam yields the fixed 500 with no error text echoed", async (t) => {
  const { adapter } = makeAdapter(QUESTION);
  const host = createOperatorHost({
    secret: SECRET,
    durableStateDir: makeDurableStateDir(t),
    followUp: makeFollowUpOptions(adapter),
    // The daemon's scheduler seam rejects — the caller owns retry/redelivery;
    // the response must stay the fixed body.
    dispatch: () => {
      throw new Error("scheduler down");
    },
  });
  const h = await startTestHandler(host.handler);
  t.after(() => h.close());

  const body = JSON.stringify(makeForgejoSyncPayload());
  const res = await post(h.url, { event: "pull_request", body });

  assert.equal(res.status, 500);
  assert.deepEqual(JSON.parse(res.text), { status: "internal error" });
  assert.ok(!res.text.includes("scheduler down"), "error text must not be echoed");
  assert.ok(!res.text.includes(SECRET), "the secret must not be echoed");
});

// ── 4. consumption is not opt-in: it works without a dispatch seam ─────────

test("with no dispatch seam a non-follow-up delivery is still accepted and follow-up consumption still works", async (t) => {
  const { adapter, calls } = makeAdapter(QUESTION);
  const host = createOperatorHost({
    secret: SECRET,
    durableStateDir: makeDurableStateDir(t),
    followUp: makeFollowUpOptions(adapter),
  });
  const h = await startTestHandler(host.handler);
  t.after(() => h.close());

  // A non-follow-up delivery with no seam: accepted (the router reports it
  // `ignored`; nothing is scheduled), and it must not touch the consumer.
  const syncRes = await post(h.url, {
    event: "pull_request",
    body: JSON.stringify(makeForgejoSyncPayload()),
  });
  assert.equal(syncRes.status, 202, "a seam-less non-follow-up delivery is still accepted");
  assert.deepEqual(JSON.parse(syncRes.text), { status: "accepted", kind: "synchronize" });
  assert.equal(calls.postComment.length, 0, "the consumer is not entered for a non-follow-up");

  // A follow-up delivery on the SAME host: consumed, proving consumption is
  // not opt-in (it needs no dispatch seam at all).
  const questionRes = await post(h.url, {
    event: "issue_comment",
    eventType: "pull_request_comment",
    body: JSON.stringify(makeForgejoCommentPayload(QUESTION)),
  });
  assert.equal(questionRes.status, 202);
  assert.deepEqual(JSON.parse(questionRes.text), { status: "accepted", kind: "follow_up" });
  assert.equal(calls.postComment.length, 1, "the consumer posted exactly one reply");
  assert.ok(calls.postComment[0]![2].startsWith(FOLLOWUP_REPLY_MARKER));
});

// ── 5. #1295: the host owns the durable Q&A budget ─────────────────────────

test("the operator host builds the durable Q&A budget from its durable state location — the spent budget survives a restart", async (t) => {
  const durableStateDir = makeDurableStateDir(t);
  const rateLimit = {
    perPr: { limit: 1, windowMs: 15 * 60_000 },
    perActor: { limit: 1, windowMs: 15 * 60_000 },
  };
  const { adapter, calls } = makeAdapter(QUESTION);
  const answerCalls = { n: 0 };
  const first = createOperatorHost({
    secret: SECRET,
    durableStateDir,
    followUp: makeFollowUpOptions(adapter, { rateLimit }, answerCalls),
  });
  const h1 = await startTestHandler(first.handler);
  t.after(() => h1.close());

  const firstRes = await post(h1.url, {
    event: "issue_comment",
    eventType: "pull_request_comment",
    body: JSON.stringify(makeForgejoCommentPayload(QUESTION)),
  });
  assert.equal(firstRes.status, 202);
  assert.equal(answerCalls.n, 1, "the first question is planned once");
  assert.equal(calls.postComment.length, 1, "the first question is answered once");
  assert.ok(
    existsSync(path.join(durableStateDir, OPERATOR_RATE_LIMIT_LEDGER_FILENAME)),
    "the budget state lives in the operator's durable state location",
  );

  // A SECOND host over the SAME durable state location — the daemon restart.
  // The per-PR budget was spent by the first question, so the restarted host
  // must NOT hand the PR a fresh budget: the durable state is what enforces
  // it, not the process.
  const { adapter: adapter2, calls: calls2 } = makeAdapter(QUESTION);
  const restartedCalls = { n: 0 };
  const restarted = createOperatorHost({
    secret: SECRET,
    durableStateDir,
    followUp: makeFollowUpOptions(adapter2, { rateLimit }, restartedCalls),
  });
  const h2 = await startTestHandler(restarted.handler);
  t.after(() => h2.close());

  const secondRes = await post(h2.url, {
    event: "issue_comment",
    eventType: "pull_request_comment",
    // A DISTINCT question (its own comment id — the id is the request's
    // stable identity, so a repeat of the FIRST one would be a redelivery
    // and would be re-admitted) from another actor.
    body: JSON.stringify(makeForgejoCommentPayload(QUESTION, 56, "other")),
  });
  assert.equal(secondRes.status, 202, "a rate-limited question is still an accepted delivery");
  assert.equal(restartedCalls.n, 0, "the restarted host runs NO model work for a spent budget");
  assert.equal(calls2.postComment.length, 0, "no reply is posted for a rate-limited question");
});

test("the operator host sizes the durable ledger retention to the configured budget window", async (t) => {
  const durableStateDir = makeDurableStateDir(t);
  // A window WIDER than the store's default retention: the host sizes the
  // ledger retention to the widest configured window, so the question is
  // budget-checked (and answered) instead of refused with "window exceeds
  // the ledger retention" — a refusal indistinguishable from an exhausted
  // budget.
  const wideWindow = 48 * 60 * 60_000;
  const { adapter } = makeAdapter(QUESTION);
  const answerCalls = { n: 0 };
  const host = createOperatorHost({
    secret: SECRET,
    durableStateDir,
    followUp: makeFollowUpOptions(
      adapter,
      {
        rateLimit: {
          perPr: { limit: 1, windowMs: wideWindow },
          perActor: { limit: 1, windowMs: wideWindow },
        },
      },
      answerCalls,
    ),
  });
  assert.ok(
    host.rateLimitStore instanceof DurableRateLimitStore,
    "the host exposes the durable budget store it built, so the operator can read WHY a question was refused",
  );
  const h = await startTestHandler(host.handler);
  t.after(() => h.close());

  const res = await post(h.url, {
    event: "issue_comment",
    eventType: "pull_request_comment",
    body: JSON.stringify(makeForgejoCommentPayload(QUESTION)),
  });
  assert.equal(res.status, 202);
  assert.equal(
    answerCalls.n,
    1,
    "the first question is budget-checked and answered — the window is covered by the ledger retention",
  );
  assert.equal(host.rateLimitStore.degradedReason, null, "a healthy budget reports no refusal");
});

test("the operator host refuses a composition that brings its own budget backend", async (t) => {  const durableStateDir = makeDurableStateDir(t);
  const { adapter } = makeAdapter(QUESTION);
  // The operator lane's budget is the HOST's (the durable store it builds
  // from the durable state location): a configuration that injects a
  // per-process store would silently defeat the cross-restart enforcement.
  const withStore = {
    ...makeFollowUpOptions(adapter),
    rateLimitStore: new InMemoryRateLimitStore(),
  } as unknown as FollowUpConfig;
  assert.throws(
    () => createOperatorHost({ secret: SECRET, durableStateDir, followUp: withStore }),
    /budget backend belongs to the operator host/,
  );
  const withLedgerPath = {
    ...makeFollowUpOptions(adapter),
    rateLimitLedgerPath: path.join(durableStateDir, "elsewhere.json"),
  } as unknown as FollowUpConfig;
  assert.throws(
    () => createOperatorHost({ secret: SECRET, durableStateDir, followUp: withLedgerPath }),
    /budget backend belongs to the operator host/,
  );
});

test("the operator host re-validates the source offer at construction — an unvalidatable value is refused before any request is served", async (t) => {
  const { adapter } = makeAdapter(QUESTION);
  const followUp = makeFollowUpOptions(adapter);
  // The daemon validates the offer at its startup boundary, but this seam
  // composes EVERY intake: a CR/LF or beyond-Latin-1 value would make the
  // intakes' setHeader throw at response time and hang the delivery. The
  // refusal names the rule and never echoes the rejected value.
  const refusals: Array<[string, string]> = [
    ["https://x.test/a\r\nInjected-Header: 1", "whitespace or control characters"],
    ["https://example.test/日本語", "beyond Latin-1"],
    ["notaurl", "explicit http:// or https:// form"],
  ];
  for (const [bad, reason] of refusals) {
    assert.throws(
      () =>
        createOperatorHost({
          secret: SECRET,
          durableStateDir: makeDurableStateDir(t),
          followUp,
          sourceOfferUrl: bad,
        }),
      (err: unknown) =>
        err instanceof TypeError &&
        err.message.includes("OperatorHostOptions:") &&
        err.message.includes(reason),
      bad,
    );
  }
  let message = "";
  try {
    createOperatorHost({
      secret: SECRET,
      durableStateDir: makeDurableStateDir(t),
      followUp,
      sourceOfferUrl: "https://x.test/a\r\nInjected-Header: 1",
    });
  } catch (err) {
    message = err instanceof Error ? err.message : String(err);
  }
  assert.ok(!message.includes("Injected-Header"), "the refusal never echoes the rejected value");
});

test("a configured source offer rides the host's intake responses as a Link header", async (t) => {
  const { adapter } = makeAdapter(QUESTION);
  const host = createOperatorHost({
    secret: SECRET,
    durableStateDir: makeDurableStateDir(t),
    followUp: makeFollowUpOptions(adapter),
    dispatch: () => undefined,
    sourceOfferUrl: "https://source.example.test/fork",
  });
  const h = await startTestHandler(host.handler);
  t.after(() => h.close());
  const body = JSON.stringify(makeForgejoSyncPayload());
  const res = await post(h.url, { event: "pull_request", body });
  assert.equal(res.status, 202);
  assert.equal(res.headers.get("link"), '<https://source.example.test/fork>; rel="alternate"');
});

test("the operator host refuses to be composed without a usable durable state location", async (t) => {
  const { adapter } = makeAdapter(QUESTION);
  const followUp = makeFollowUpOptions(adapter);
  // Missing or empty: there is no durable budget to enforce, so the host
  // refuses to exist rather than serve an unbounded Q&A budget.
  assert.throws(
    () =>
      createOperatorHost({
        secret: SECRET,
        followUp,
      } as unknown as OperatorHostOptions),
    /durableStateDir must be a non-empty path/,
  );
  assert.throws(
    () =>
      createOperatorHost({
        secret: SECRET,
        durableStateDir: "   ",
        followUp,
      } as unknown as OperatorHostOptions),
    /durableStateDir must be a non-empty path/,
  );
  assert.throws(
    () =>
      createOperatorHost({
        secret: SECRET,
        // A path carrying a null byte — the filesystem rejects it, so the
        // host refuses it before it reaches the filesystem.
        durableStateDir: "/tmp/operator-state\u0000dir",
        followUp,
      } as unknown as OperatorHostOptions),
    /durableStateDir must not contain a null byte/,
  );
  // A location that cannot be prepared (a path UNDER a regular file): the
  // host refuses at construction — the operator sees the misconfiguration
  // instead of a silent denial wave once the first question arrives.
  const blocker = path.join(makeDurableStateDir(t), "blocker");
  writeFileSync(blocker, "not a directory", { mode: 0o600 });
  assert.throws(
    () =>
      createOperatorHost({
        secret: SECRET,
        durableStateDir: path.join(blocker, "state"),
        followUp,
      } as unknown as OperatorHostOptions),
    /durable state location is not usable/,
  );
  // A location that EXISTS but cannot be written (read-only directory): the
  // host probes it at construction, so the operator learns at startup that
  // the budget cannot be persisted.
  const readOnly = path.join(makeDurableStateDir(t), "read-only");
  mkdirSync(readOnly, { recursive: true });
  chmodSync(readOnly, 0o500);
  t.after(() => {
    try {
      chmodSync(readOnly, 0o700);
    } catch {
      // already removed with its parent directory — nothing to restore
    }
  });
  assert.throws(
    () =>
      createOperatorHost({
        secret: SECRET,
        durableStateDir: readOnly,
        followUp,
      } as unknown as OperatorHostOptions),
    /durable state location is not usable/,
  );
  // A missing follow-up configuration is a construction failure with its own
  // message, not an opaque property access.
  assert.throws(
    () =>
      createOperatorHost({
        secret: SECRET,
        durableStateDir: makeDurableStateDir(t),
      } as unknown as OperatorHostOptions),
    /followUp is required/,
  );
});

test("the operator owns the budget's idempotency horizon: a shorter one than the budget retention is refused", (t) => {
  const durableStateDir = makeDurableStateDir(t);
  const { adapter } = makeAdapter(QUESTION);
  const followUp = makeFollowUpOptions(adapter, {
    rateLimit: { perPr: { limit: 1, windowMs: 15 * 60_000 }, perActor: { limit: 1, windowMs: 15 * 60_000 } },
  });
  // An idempotency horizon SHORTER than the budget retention would let a
  // redelivery be charged twice (the identity record would die with the
  // budget window), so the host refuses the configuration at construction.
  assert.throws(
    () =>
      createOperatorHost({
        secret: SECRET,
        durableStateDir,
        followUp,
        rateLimitIdempotencyRetentionMs: 1_000,
      }),
    /rateLimitIdempotencyRetentionMs must not be shorter than the budget retention/,
  );
  // A horizon at or above the retention is accepted: the operator's ledger
  // keeps the request-identity records for as long as it says.
  const host = createOperatorHost({
    secret: SECRET,
    durableStateDir,
    followUp,
    rateLimitIdempotencyRetentionMs: 30 * 24 * 60 * 60_000,
  });
  assert.ok(host.rateLimitStore instanceof DurableRateLimitStore);
  assert.equal(host.rateLimitStore.degradedReason, null);
});

// ── 6. the host's intake is PLATFORM-AWARE ─────────────────────────────────
//
// One daemon instance serves ONE forge platform, so the host binds exactly
// one intake: the GitHub App intake (`X-GitHub-Event` +
// `X-Hub-Signature-256`) or the native Forgejo intake (`X-Gitea-Event` +
// `X-Gitea-Signature`). The two seams accept exactly what the other
// refuses — a Forgejo-style delivery must NEVER be accepted by the GitHub
// intake.

/** A REAL GitHub `pull_request` delivery: the event NAME lives in the
 *  `X-GitHub-Event` header, never in the body. */
function makeGitHubSyncPayload(): Record<string, unknown> {
  return {
    action: "synchronize",
    number: 7,
    pull_request: {
      number: 7,
      id: 4242,
      head: { sha: HEAD_SHA, repo: { full_name: "org/repo" } },
      base: { sha: BASE_SHA, repo: { full_name: "org/repo" } },
    },
    repository: { full_name: "org/repo" },
    // A REAL GitHub App delivery carries the delivering installation
    // (#1723): without it the minted job cannot authenticate.
    installation: { id: 136450513 },
    sender: { login: "octo" },
  };
}

/** The SAME delivery shape with the `installation` envelope absent — the
 *  shape a repository webhook (or a stripping proxy) produces (#1723). */
function makeGitHubSyncPayloadWithoutInstallation(): Record<string, unknown> {
  const payload = makeGitHubSyncPayload();
  delete payload["installation"];
  return payload;
}

test("the platform-aware host binds the GITHUB intake: it requires X-Hub-Signature-256 and refuses a Forgejo delivery", async (t) => {
  const { adapter } = makeAdapter(QUESTION);
  const dispatched: CanonicalForgeEvent[] = [];
  const host = createOperatorHost({
    platform: "github",
    secret: SECRET,
    durableStateDir: makeDurableStateDir(t),
    followUp: makeFollowUpOptions(adapter),
    dispatch: (event) => {
      dispatched.push(event);
    },
  });
  const h = await startTestHandler(host.handler);
  t.after(() => h.close());

  // A FORGEJO-style delivery (X-Gitea-Event + X-Gitea-Signature) is NOT
  // accepted by the GitHub intake: there is no X-GitHub-Event header, so
  // the delivery is refused before any signature work.
  const forgejoBody = JSON.stringify(makeForgejoSyncPayload());
  const forgejoRes = await fetch(h.url, {
    method: "POST",
    headers: {
      "x-gitea-event": "pull_request",
      "x-gitea-signature": computeForgejoWebhookSignature(SECRET, forgejoBody),
    },
    body: forgejoBody,
  });
  assert.equal(forgejoRes.status, 400);
  assert.deepEqual(JSON.parse(await forgejoRes.text()), { status: "invalid event header" });
  assert.equal(dispatched.length, 0, "a Forgejo delivery never reaches the dispatch seam");

  // The GitHub event header alone is not enough: the GitHub intake
  // requires the GitHub signature header, so a Forgejo signature is
  // refused with the fixed 401.
  const signedBody = JSON.stringify(makeGitHubSyncPayload());
  const wrongSignatureRes = await fetch(h.url, {
    method: "POST",
    headers: {
      "x-github-event": "pull_request",
      "x-gitea-signature": computeForgejoWebhookSignature(SECRET, signedBody),
    },
    body: signedBody,
  });
  assert.equal(wrongSignatureRes.status, 401);
  assert.deepEqual(JSON.parse(await wrongSignatureRes.text()), { status: "invalid signature" });
  assert.equal(dispatched.length, 0);

  // A REAL GitHub delivery (X-GitHub-Event + X-Hub-Signature-256) IS
  // accepted and reaches the dispatch seam as a GitHub canonical event.
  const res = await fetch(h.url, {
    method: "POST",
    headers: {
      "x-github-event": "pull_request",
      "x-hub-signature-256": computeGitHubWebhookSignature(SECRET, signedBody),
    },
    body: signedBody,
  });
  assert.equal(res.status, 202);
  assert.deepEqual(JSON.parse(await res.text()), { status: "accepted", kind: "synchronize" });
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0]!.platform, "github");
  assert.equal(dispatched[0]!.kind, "synchronize");
  assert.equal(dispatched[0]!.repoFullName, "org/repo");
  assert.equal(dispatched[0]!.prNumber, 7);
  assert.equal(
    dispatched[0]!.installationId,
    "136450513",
    "a real App delivery's installation identity reaches the dispatch seam (#1723)",
  );
});

// ── #1723: the GitHub App intake never mints an unauthenticatable job ──

test("the GitHub intake repairs a delivery that omitted installation.id from the configured installation", async (t) => {
  const { adapter } = makeAdapter(QUESTION);
  const dispatched: CanonicalForgeEvent[] = [];
  let repairs = 0;
  const host = createOperatorHost({
    platform: "github",
    secret: SECRET,
    durableStateDir: makeDurableStateDir(t),
    followUp: makeFollowUpOptions(adapter),
    installationId: "4242",
    onInstallationRepair: () => {
      repairs += 1;
    },
    dispatch: (event) => {
      dispatched.push(event);
    },
  });
  const h = await startTestHandler(host.handler);
  t.after(() => h.close());

  const body = JSON.stringify(makeGitHubSyncPayloadWithoutInstallation());
  const res = await fetch(h.url, {
    method: "POST",
    headers: {
      "x-github-event": "pull_request",
      "x-hub-signature-256": computeGitHubWebhookSignature(SECRET, body),
    },
    body,
  });
  assert.equal(res.status, 202);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0]!.installationId, "4242");
  assert.equal(repairs, 1, "the repair is observable");
});

test("the GitHub intake REFUSES a job-minting delivery with no resolvable installation id", async (t) => {
  const { adapter } = makeAdapter(QUESTION);
  const dispatched: CanonicalForgeEvent[] = [];
  let refusals = 0;
  const host = createOperatorHost({
    platform: "github",
    secret: SECRET,
    durableStateDir: makeDurableStateDir(t),
    followUp: makeFollowUpOptions(adapter),
    onMissingInstallation: () => {
      refusals += 1;
    },
    dispatch: (event) => {
      dispatched.push(event);
    },
  });
  const h = await startTestHandler(host.handler);
  t.after(() => h.close());

  const body = JSON.stringify(makeGitHubSyncPayloadWithoutInstallation());
  const res = await fetch(h.url, {
    method: "POST",
    headers: {
      "x-github-event": "pull_request",
      "x-hub-signature-256": computeGitHubWebhookSignature(SECRET, body),
    },
    body,
  });
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(await res.text()), { status: "ignored" });
  assert.equal(dispatched.length, 0, "no guaranteed-to-fail job is minted");
  assert.equal(refusals, 1, "the refusal is observable");
});

// ── #740: the GitLab intake is what the `gitlab` platform binds ──
//
// A correctly authenticated GitLab merge-request delivery reaches the
// dispatch seam as a canonical GitLab event, and a delivery carrying any
// other platform's authenticator is refused at the GitLab auth boundary —
// the single router/dispatch/budget wiring is exactly what the other
// platform tests pin, so only the intake swap needs pinning here.

function gitlabMrPayload(): Record<string, unknown> {
  return {
    object_kind: "merge_request",
    event_type: "merge_request",
    user: { name: "Bob", username: "bob" },
    project: { id: 100, path_with_namespace: "acme/widgets" },
    object_attributes: {
      iid: 4,
      id: 99,
      source_project_id: 100,
      target_project_id: 100,
      last_commit: { id: HEAD_SHA, message: "feat: thing" },
      work_in_progress: false,
      state: "opened",
      action: "open",
      title: "Add thing",
      source_branch: "feature",
      target_branch: "main",
      url: "https://gitlab.example/acme/widgets/-/merge_requests/4",
    },
    repository: { name: "widgets", url: "git@gitlab.example:acme/widgets.git" },
  };
}

test("the platform-aware host binds the GITLAB intake: it accepts a token-authenticated merge-request delivery and refuses a Forgejo one", async (t) => {
  const { adapter } = makeAdapter(QUESTION);
  const dispatched: CanonicalForgeEvent[] = [];
  const gitlabSecret = "gitlab-host-secret-0123456789";
  const host = createOperatorHost({
    platform: "gitlab",
    secret: gitlabSecret,
    durableStateDir: makeDurableStateDir(t),
    followUp: makeFollowUpOptions(adapter),
    dispatch: (event) => {
      dispatched.push(event);
    },
  });
  const h = await startTestHandler(host.handler);
  t.after(() => h.close());

  // A Forgejo-style delivery carries no `X-Gitlab-Event` header at all: the
  // GitLab intake refuses it on the event header before any auth work — the
  // same fixed-body contract the GitHub intake pins for its own header.
  const forgejoBody = JSON.stringify(makeForgejoSyncPayload());
  const forgejoRes = await fetch(h.url, {
    method: "POST",
    headers: {
      "x-gitea-event": "pull_request",
      "x-gitea-signature": computeForgejoWebhookSignature(SECRET, forgejoBody),
    },
    body: forgejoBody,
  });
  assert.equal(forgejoRes.status, 400);
  assert.equal(dispatched.length, 0, "a Forgejo delivery never reaches dispatch through the GitLab intake");

  // The event header alone is not enough: without the secret token the same
  // body is refused at the auth boundary with the fixed 401 body.
  const body = JSON.stringify(gitlabMrPayload());
  const unauthenticatedRes = await fetch(h.url, {
    method: "POST",
    headers: { "x-gitlab-event": "Merge Request Hook" },
    body,
  });
  assert.equal(unauthenticatedRes.status, 401);
  assert.equal(dispatched.length, 0);

  const res = await fetch(h.url, {
    method: "POST",
    headers: {
      "x-gitlab-event": "Merge Request Hook",
      "x-gitlab-token": gitlabSecret,
    },
    body,
  });
  assert.equal(res.status, 202);
  assert.deepEqual(JSON.parse(await res.text()), { status: "accepted", kind: "pr_opened" });
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0]!.platform, "gitlab");
  assert.equal(dispatched[0]!.kind, "pr_opened");
  assert.equal(dispatched[0]!.repoFullName, "acme/widgets");
  assert.equal(dispatched[0]!.prNumber, 4);
});
