import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createCiObservation } from "../src/gates/ci-observation.js";
import { createCancellationScope } from "../src/runtime/signals.js";
import { forgejoSelfRunOrigin } from "../src/platform/normalize.js";
import type { ExternalCheck, ExternalChecksOptions, PlatformReadAdapter } from "../src/platform/types.js";

/**
 * Provider-free coverage for the CI observation seam: a synthetic adapter
 * serving queued (often deferred) check lists, a manual clock, and a
 * controllable sleep — no forge, no fetch, no model. The deferred-fixture
 * pattern is the cutover's proof shape: the first read is in flight while
 * the "primary review" proceeds, and CI settles afterwards.
 */

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const MOVED_HEAD = "abcdef0123456789abcdef0123456789abcdef01";
const CLOCK_START_MS = 1_700_000_000_000;

test("a foreground CI wait survives the last unrelated handle closing", () => {
  const modulePath = require.resolve("../src/gates/ci-observation.js");
  const child = spawnSync(process.execPath, ["-e", `
    const { createCiObservation } = require(${JSON.stringify(modulePath)});
    let reads = 0;
    const ci = createCiObservation({
      headSha: "${HEAD}",
      env: { CI_INTERVAL_SEC: "1", CI_TIMEOUT_SEC: "30" },
      adapter: {
        platform: "github",
        externalChecks: async () => [{ name: "build", state: ++reads === 1 ? "pending" : "success" }],
      },
    });
    ci.settled().then(({ final }) => console.log(final, reads));
  `], { env: {}, encoding: "utf8", timeout: 5000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), "success 2");
});

type Reply = ExternalCheck[] | null;
type Responder = () => Reply | Promise<Reply>;

function check(name: string, state: string, extra: Partial<ExternalCheck> = {}): ExternalCheck {
  return { name, state, ...extra };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((inner) => { resolve = inner; });
  return { promise, resolve };
}

function manualClock(startMs = CLOCK_START_MS): { now: () => number; advance: (ms: number) => void } {
  let current = startMs;
  return {
    now: (): number => current,
    advance: (ms: number): void => { current += ms; },
  };
}

interface AdapterFixture {
  adapter: PlatformReadAdapter;
  calls: { sha: string; options: ExternalChecksOptions | undefined }[];
  /** Queued replies in order; the last queued responder repeats once empty. */
  queue(...responders: Responder[]): void;
}

function adapterFixture(platform: "github" | "forgejo" | "gitlab" = "github"): AdapterFixture {
  const calls: { sha: string; options: ExternalChecksOptions | undefined }[] = [];
  let responders: Responder[] = [];
  let last: Responder | null = null;
  const adapter = {
    platform,
    getPr: async () => null,
    externalChecks: async (sha: string, options?: ExternalChecksOptions): Promise<Reply> => {
      calls.push({ sha, options });
      const next = responders.shift();
      if (next !== undefined) {
        last = next;
        return await next();
      }
      return last === null ? null : await last();
    },
  };
  return {
    calls,
    adapter: adapter as unknown as PlatformReadAdapter,
    queue(...queued: Responder[]): void { responders.push(...queued); },
  };
}

/** Lets pending microtasks (a landed read, the loop's next pass) run. */
async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

const immediateSleep = async (): Promise<void> => {};

test("observation starts immediately and never blocks the primary review", async () => {
  const gate = deferred<Reply>();
  const fixture = adapterFixture("github");
  fixture.queue(() => gate.promise);
  const observation = createCiObservation({
    adapter: fixture.adapter,
    headSha: HEAD,
    now: manualClock().now,
    sleep: immediateSleep,
  });
  assert.equal(fixture.calls.length, 1, "the first read is in flight before createCiObservation returns");
  assert.equal(observation.current(), null, "no completed read yet: no observation, not 'no CI'");

  // The deferred-CI fixture's cutover proof: a primary-review turn resolves
  // while CI is still pending — the review never waited for it.
  const primary = (async (): Promise<string> => "verdict")();
  const verdict = await primary;
  assert.equal(verdict, "verdict");
  assert.equal(observation.current(), null, "the review did not wait for CI");

  fixture.queue(() => [check("build", "success")]);
  gate.resolve([check("build", "pending")]);
  const settlement = await observation.settled({ budgetMs: 5_000 });
  assert.equal(settlement.outcome, "settled");
  assert.equal(settlement.final, "success");
  assert.equal(observation.current()?.reads, 2);
});

test("pending checks keep the observation unresolved until CI settles", async () => {
  const first = deferred<Reply>();
  const second = deferred<Reply>();
  const fixture = adapterFixture("github");
  fixture.queue(() => first.promise, () => second.promise);
  const observation = createCiObservation({
    adapter: fixture.adapter,
    headSha: HEAD,
    now: manualClock().now,
    sleep: immediateSleep,
  });
  first.resolve([check("build", "pending"), check("lint", "pending")]);
  await flush();
  const mid = observation.current();
  assert.ok(mid !== null, "a landed read is an observation even while pending");
  assert.equal(mid.final, null);
  assert.equal(mid.outcome, null);
  assert.deepEqual(mid.checks?.map((entry) => entry.name), ["build", "lint"]);
  second.resolve([check("build", "success"), check("lint", "success")]);
  const settlement = await observation.settled({ budgetMs: 5_000 });
  assert.equal(settlement.final, "success");
  assert.equal(observation.current()?.reads, 2);
});

test("a failed check settles the observation immediately, even with pending siblings", async () => {
  const fixture = adapterFixture("github");
  fixture.queue(() => [check("build", "failure"), check("lint", "pending")]);
  const observation = createCiObservation({
    adapter: fixture.adapter,
    headSha: HEAD,
    now: manualClock().now,
    sleep: immediateSleep,
  });
  const settlement = await observation.settled({ budgetMs: 5_000 });
  assert.equal(settlement.outcome, "settled");
  assert.equal(settlement.final, "failure");
  assert.equal(fixture.calls.length, 1, "a known failure is never waited on");
});

test("an empty gating list settles 'none' only after two intervals", async () => {
  const fixture = adapterFixture("github");
  fixture.queue(() => [], () => [], () => []);
  const sleeps: number[] = [];
  const observation = createCiObservation({
    adapter: fixture.adapter,
    headSha: HEAD,
    env: { CI_INTERVAL_SEC: "15" },
    now: manualClock().now,
    sleep: async (ms: number): Promise<void> => { sleeps.push(ms); },
  });
  const settlement = await observation.settled({ budgetMs: 5_000 });
  assert.equal(settlement.final, "none");
  assert.equal(fixture.calls.length, 3, "two empty reads plus the confirming third");
  assert.deepEqual(sleeps, [15_000, 15_000]);
});

test("existing CI bound keys drive the interval and the deadline sleep", async () => {
  const fixture = adapterFixture("github");
  fixture.queue(() => [], () => [], () => []);
  const sleeps: number[] = [];
  const observation = createCiObservation({
    adapter: fixture.adapter,
    headSha: HEAD,
    env: { CI_INTERVAL_SEC: "5", CI_TIMEOUT_SEC: "30" },
    now: manualClock().now,
    sleep: async (ms: number): Promise<void> => { sleeps.push(ms); },
  });
  const settlement = await observation.settled({ budgetMs: 5_000 });
  assert.equal(settlement.final, "none");
  assert.deepEqual(sleeps, [5_000, 5_000], "the sleep is clamped to the configured interval");
});

test("the pinned head is never re-targeted and a previous head never settles", async () => {
  const first = deferred<Reply>();
  const second = deferred<Reply>();
  const fixture = adapterFixture("github");
  fixture.queue(() => first.promise, () => second.promise);
  const observation = createCiObservation({
    adapter: fixture.adapter,
    headSha: HEAD,
    now: manualClock().now,
    sleep: immediateSleep,
  });
  // The PR head moves mid-observation: a new run pins the new head, but this
  // observation keeps reading the head it was created for.
  first.resolve([check("build", "pending")]);
  await flush();
  assert.ok(fixture.calls.length >= 1);
  assert.ok(fixture.calls.every((call) => call.sha === HEAD), "every read targets the pinned head");
  const settlement = await observation.settled({ budgetMs: 5 });
  assert.equal(settlement.outcome, "timeout", "the caller's bound expires while the loop is suspended");
  assert.equal(settlement.final, null);
  assert.equal(settlement.headSha, HEAD);
  assert.equal(observation.current()?.outcome, null, "the loop is still running for other consumers");
  assert.equal(fixture.calls.filter((call) => call.sha === MOVED_HEAD).length, 0);
  // The consumer rule the seam must make possible: reconciling the moved head
  // rejects this settlement — a previous head's result never settles.
  assert.notEqual(settlement.headSha, MOVED_HEAD);
  second.resolve([check("build", "success")]);
  const later = await observation.settled({ budgetMs: 5_000 });
  assert.equal(later.final, "success");
});

test("a transient read failure stays unknown and is retried, never 'no CI'", async () => {
  const first = deferred<Reply>();
  const second = deferred<Reply>();
  const fixture = adapterFixture("github");
  fixture.queue(() => first.promise, () => second.promise);
  const observation = createCiObservation({
    adapter: fixture.adapter,
    headSha: HEAD,
    now: manualClock().now,
    sleep: immediateSleep,
  });
  first.resolve(null);
  await flush();
  const mid = observation.current();
  assert.ok(mid !== null);
  assert.equal(mid.lastRead, "transient");
  assert.equal(mid.final, null, "unknown is never folded to 'none'");
  assert.equal(mid.checks, null);
  second.resolve([check("build", "success")]);
  const settlement = await observation.settled({ budgetMs: 5_000 });
  assert.equal(settlement.final, "success");
  assert.equal(observation.current()?.reads, 2);
});

test("the run's CI deadline ends the observation as timeout, never as a CI answer", async () => {
  const clock = manualClock();
  const gate = deferred<Reply>();
  const fixture = adapterFixture("github");
  fixture.queue(() => gate.promise);
  const observation = createCiObservation({
    adapter: fixture.adapter,
    headSha: HEAD,
    env: { CI_TIMEOUT_SEC: "60" },
    now: clock.now,
    sleep: immediateSleep,
  });
  assert.equal(fixture.calls[0]?.options?.deadlineEpoch, String(CLOCK_START_MS / 1000 + 60));
  clock.advance(61_000);
  gate.resolve([check("build", "success")]);
  const settlement = await observation.settled({ budgetMs: 5_000 });
  assert.equal(settlement.outcome, "timeout");
  assert.equal(settlement.final, null);
  await flush();
  assert.equal(observation.current()?.outcome, "timeout", "a late success cannot settle the observation");
  assert.equal(fixture.calls.length, 1, "the deadline ends the loop without another read");
});

test("persistent transient failures exhaust the elapsed budget as timeout", async () => {
  const fixture = adapterFixture("github");
  fixture.queue(() => null);
  const observation = createCiObservation({
    adapter: fixture.adapter,
    headSha: HEAD,
    env: { CI_TIMEOUT_SEC: "60" },
    now: manualClock().now,
    sleep: immediateSleep,
  });
  const settlement = await observation.settled({ budgetMs: 5_000 });
  assert.equal(settlement.outcome, "timeout");
  assert.equal(settlement.final, null);
  assert.ok(fixture.calls.length >= 4, "the transient read was retried, not folded");
  assert.equal(observation.current()?.lastRead, "transient");
});

test("a non-positive wait budget resolves immediately as expired", async () => {
  const gate = deferred<Reply>();
  const fixture = adapterFixture("github");
  fixture.queue(() => gate.promise);
  const observation = createCiObservation({
    adapter: fixture.adapter,
    headSha: HEAD,
    now: manualClock().now,
    sleep: immediateSleep,
  });
  const settlement = await observation.settled({ budgetMs: 0 });
  assert.equal(settlement.outcome, "timeout");
  assert.equal(settlement.final, null);
  assert.equal(observation.current(), null, "the loop keeps running for other consumers");
  gate.resolve([check("build", "success")]);
  const later = await observation.settled({ budgetMs: 5_000 });
  assert.equal(later.final, "success");
});

test("the run's cancellation scope ends the loop and releases waiters as aborted", async () => {
  const scope = createCancellationScope();
  const gate = deferred<Reply>();
  const fixture = adapterFixture("github");
  fixture.queue(() => gate.promise);
  const observation = createCiObservation({
    adapter: fixture.adapter,
    headSha: HEAD,
    scope,
    now: manualClock().now,
    sleep: immediateSleep,
  });
  const waiting = observation.settled({ budgetMs: 5_000 });
  scope.abort("review cancelled");
  const settlement = await waiting;
  assert.equal(settlement.outcome, "aborted");
  assert.equal(settlement.final, null);
  assert.equal(settlement.headSha, HEAD);
  gate.resolve([check("build", "success")]);
  await flush();
  assert.equal(fixture.calls.length, 1, "no read is issued after cancellation");
});

test("an already-cancelled scope never starts a read", async () => {
  const scope = createCancellationScope();
  scope.abort("cancelled before start");
  const fixture = adapterFixture("github");
  const observation = createCiObservation({
    adapter: fixture.adapter,
    headSha: HEAD,
    scope,
    now: manualClock().now,
    sleep: immediateSleep,
  });
  assert.equal(fixture.calls.length, 0);
  const settlement = await observation.settled();
  assert.equal(settlement.outcome, "aborted");
  const snapshot = observation.current();
  assert.equal(snapshot?.outcome, "aborted");
  assert.equal(snapshot?.reads, 0);
});

test("stop() lets a review that ends before CI clean up without dangling work", async () => {
  const gate = deferred<Reply>();
  const fixture = adapterFixture("github");
  fixture.queue(() => gate.promise);
  const observation = createCiObservation({
    adapter: fixture.adapter,
    headSha: HEAD,
    now: manualClock().now,
    sleep: immediateSleep,
  });
  const waiting = observation.settled({ budgetMs: 5_000 });
  observation.stop();
  const settlement = await waiting;
  assert.equal(settlement.outcome, "stopped");
  assert.equal(settlement.final, null);
  gate.resolve([check("build", "success")]);
  await flush();
  assert.equal(fixture.calls.length, 1, "the in-flight read is discarded, nothing re-reads");
  observation.stop();
  const after = await observation.settled();
  assert.equal(after.outcome, "stopped", "stop is idempotent and late waiters resolve at once");
  assert.equal(observation.current()?.outcome, "stopped");
});

test("concurrent waiters and on-demand reads share one poll loop", async () => {
  const first = deferred<Reply>();
  const second = deferred<Reply>();
  const fixture = adapterFixture("github");
  fixture.queue(() => first.promise, () => second.promise, () => [check("build", "success")]);
  const observation = createCiObservation({
    adapter: fixture.adapter,
    headSha: HEAD,
    now: manualClock().now,
    sleep: immediateSleep,
  });
  const waiters = Promise.all([
    observation.settled({ budgetMs: 5_000 }),
    observation.settled({ budgetMs: 5_000 }),
    observation.settled(),
  ]);
  first.resolve([check("build", "pending")]);
  await flush();
  second.resolve([check("build", "pending")]);
  await flush();
  const settlements = await waiters;
  assert.equal(fixture.calls.length, 3, "three reads: one per loop pass; waiters never poll");
  for (const settlement of settlements) {
    assert.equal(settlement.outcome, "settled");
    assert.equal(settlement.final, "success");
  }
  const callsBefore = fixture.calls.length;
  const again = await observation.settled();
  assert.equal(again.final, "success");
  assert.equal(fixture.calls.length, callsBefore, "a settled observation is never re-read");
});

test("an independent reviewer's pending row never holds the observation open", async () => {
  const fixture = adapterFixture("github");
  fixture.queue(() => [
    check("build", "success"),
    check("codeql", "pending", { independentReview: true }),
  ]);
  const observation = createCiObservation({
    adapter: fixture.adapter,
    headSha: HEAD,
    now: manualClock().now,
    sleep: immediateSleep,
  });
  const settlement = await observation.settled({ budgetMs: 5_000 });
  assert.equal(settlement.final, "success", "a pending unrelated job is not abstention");
  assert.deepEqual(settlement.checks?.map((entry) => entry.name), ["build"], "the snapshot carries gating rows only");
  assert.equal(fixture.calls.length, 1);
});

test("self-exclusion and bound options mirror the CI gate child's", async () => {
  const gate = deferred<Reply>();
  const fixture = adapterFixture("github");
  fixture.queue(() => gate.promise);
  const observation = createCiObservation({
    adapter: fixture.adapter,
    headSha: HEAD,
    env: {
      GITHUB_RUN_ID: "42",
      GITHUB_WORKFLOW: "ci.yml",
      GITHUB_JOB: "test",
      CI_API_TIMEOUT_SEC: "8",
      CI_TIMEOUT_SEC: "120",
    },
    now: manualClock().now,
    sleep: immediateSleep,
  });
  const options = fixture.calls[0]?.options;
  assert.equal(options?.runId, "42");
  assert.equal(options?.githubWorkflow, "ci.yml");
  assert.equal(options?.githubJob, "test");
  assert.equal(options?.statusContext, "pr-reviewer-action", "GitHub defaults to the action's own status context");
  assert.equal(options?.apiTimeoutSec, "8");
  assert.equal(options?.deadlineEpoch, String(CLOCK_START_MS / 1000 + 120));
  assert.equal(options?.transientAsUnknown, true);
  observation.stop();
});

test("forgejo auto mode passes run-identity self-exclusion; an explicit context disables it", async () => {
  const forgejo = adapterFixture("forgejo");
  forgejo.queue(() => null);
  const auto = createCiObservation({
    adapter: forgejo.adapter,
    headSha: HEAD,
    env: {
      FORGEJO_RUN_NUMBER: "7",
      GITHUB_RUN_NUMBER: "9",
      FORGEJO_RUN_ID: "3",
      FORGEJO_REPOSITORY: "owner/repo",
      FORGEJO_API_URL: "https://forgejo.example",
      GITHUB_SERVER_URL: "https://github.example",
    },
    now: manualClock().now,
    sleep: immediateSleep,
  });
  const autoOptions = forgejo.calls[0]?.options;
  assert.deepEqual(autoOptions?.selfRunNumbers, ["7", "9"]);
  assert.equal(autoOptions?.selfRunId, "3");
  assert.equal(autoOptions?.selfRunRepo, "owner/repo");
  assert.equal(autoOptions?.selfRunOrigin, forgejoSelfRunOrigin("https://forgejo.example", "https://github.example"));
  assert.ok(autoOptions?.selfStatusDiscovery !== undefined);
  auto.stop();

  const explicit = adapterFixture("forgejo");
  explicit.queue(() => null);
  const manual = createCiObservation({
    adapter: explicit.adapter,
    headSha: HEAD,
    env: { CI_STATUS_CONTEXT: "review-status", FORGEJO_RUN_NUMBER: "7" },
    now: manualClock().now,
    sleep: immediateSleep,
  });
  const manualOptions = explicit.calls[0]?.options;
  assert.equal(manualOptions?.statusContext, "review-status");
  assert.equal(manualOptions?.selfRunNumbers, undefined, "explicit context disables run-number guessing");
  manual.stop();
});

test("the default status context is GitHub-only", async () => {
  const gitlab = adapterFixture("gitlab");
  gitlab.queue(() => null);
  const observation = createCiObservation({
    adapter: gitlab.adapter,
    headSha: HEAD,
    now: manualClock().now,
    sleep: immediateSleep,
  });
  assert.equal(gitlab.calls[0]?.options?.statusContext, "");
  observation.stop();
});

test("an empty head refuses to start rather than observing nothing", () => {
  const fixture = adapterFixture("github");
  assert.throws(
    () => createCiObservation({ adapter: fixture.adapter, headSha: "", now: manualClock().now }),
    /pinned head SHA/,
  );
  assert.equal(fixture.calls.length, 0);
});

test("every observation and settlement carries adapter provenance", async () => {
  const fixture = adapterFixture("gitlab");
  fixture.queue(() => [check("pipeline", "success")]);
  const observation = createCiObservation({
    adapter: fixture.adapter,
    headSha: HEAD,
    now: manualClock().now,
    sleep: immediateSleep,
  });
  const settlement = await observation.settled({ budgetMs: 5_000 });
  assert.equal(observation.platform, "gitlab");
  assert.equal(observation.headSha, HEAD);
  assert.equal(settlement.platform, "gitlab");
  assert.equal(settlement.headSha, HEAD);
  assert.equal(observation.current()?.platform, "gitlab");
});
