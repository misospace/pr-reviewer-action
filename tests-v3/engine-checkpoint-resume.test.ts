/** #1855: exact-head review-checkpoint recovery through the native loop.
 *
 * The acceptance story: attempt 1 investigates a committed head with the
 * capture hooks armed (the in-memory array stands in for the store
 * transport); attempt 2 resumes from the last captured record and the
 * verified reads ride the FIRST model request as one synthesized turn.
 * Driven through the real loop with the real read-only executors against a
 * real git repo, so digests are re-derived from committed content exactly
 * like a production resume. */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  runNativeLoop,
  type HarnessDeps,
  type HarnessResult,
  type RunNativeLoopInput,
} from "../src/tools/harness.js";
import {
  captureCompletedRead,
  type CheckpointProducerContext,
} from "../src/engine/resume.js";
import { committedSourceProvenance } from "../src/context/evidence-provenance.js";
import type { ReviewCheckpointRecord } from "../src/state/index.js";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};

function git(args: string[]): string {
  return execFileSync("git", args, { env: GIT_ENV }).toString("utf8").trim();
}

/** A committed head carrying a.ts / b.ts / c.ts (plus an older base
 * commit) — the reads a checkpoint may claim must be revision-bound. */
function gitRepo(): { root: string; headSha: string; baseSha: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ckpt-resume-"));
  git(["init", "-q", root]);
  fs.writeFileSync(path.join(root, "base.md"), "base\n");
  git(["-C", root, "add", "-A"]);
  git(["-C", root, "commit", "-q", "-m", "base"]);
  const baseSha = git(["-C", root, "rev-parse", "HEAD"]);
  fs.writeFileSync(path.join(root, "a.ts"), "ALPHA-CONTENT\n");
  fs.writeFileSync(path.join(root, "b.ts"), "BETA-CONTENT\n");
  fs.writeFileSync(path.join(root, "c.ts"), "GAMMA-CONTENT\n");
  git(["-C", root, "add", "-A"]);
  git(["-C", root, "commit", "-q", "-m", "head"]);
  return { root, headSha: git(["-C", root, "rev-parse", "HEAD"]), baseSha };
}

function commitAll(root: string, message: string): string {
  git(["-C", root, "add", "-A"]);
  git(["-C", root, "commit", "-q", "-m", message]);
  return git(["-C", root, "rev-parse", "HEAD"]);
}

const openAiText = (content: string) => ({ choices: [{ message: { content } }] });
const openAiCalls = (calls: Array<readonly [id: string, name: string, args: string]>) => ({
  choices: [{
    message: {
      content: null,
      tool_calls: calls.map(([id, name, args]) => ({ id, type: "function", function: { name, arguments: args } })),
    },
  }],
});
const readCall = (id: string, p: string) => [id, "read_file", JSON.stringify({ path: p })] as const;
const openAiVerdict = () => openAiText(
  JSON.stringify({ verdict: "approve", review_markdown: "## Review\nlooks fine", findings: [] }),
);
/** The wire dies here and stays down: every later transport call fails the
 * same way, so a test models an outage without scripting each internal
 * retry the harness makes. */
const transportDown = (reason: string) => ({ raise: reason, sticky: true });

const freshResult = (): HarnessResult => ({
  mode: "off",
  planned_request_count: 0,
  executed_request_count: 0,
  tool_results: [],
});

function checkpointContext(
  headSha: string,
  baseSha: string,
  overrides: Partial<CheckpointProducerContext> = {},
): CheckpointProducerContext {
  return {
    platform: "github",
    installationId: "1",
    repoFullName: "o/r",
    prNumber: 7,
    headSha,
    baseSha,
    configFingerprint: "0123456789abcdef",
    engineFingerprint: "0000000000000000",
    jobId: "job-1",
    runId: "run-1",
    attempt: 1,
    leaseOwner: "worker-1",
    route: "review",
    model: "m1",
    wire: "chat-completions",
    ttlMs: 600_000,
    ...overrides,
  };
}

async function drive(
  root: string,
  script: unknown[],
  checkpoint?: HarnessDeps["checkpoint"],
  maxRequests = 24,
): Promise<{ result: HarnessResult; payloads: Record<string, unknown>[]; calls: number; logs: string[] }> {
  const payloads: Record<string, unknown>[] = [];
  const logs: string[] = [];
  let index = 0;
  let downReason: string | null = null;
  const deps: HarnessDeps = {
    // PATH must ride the stage env: the harness's revision probe and the
    // committed-file reads shell out to git through the allowlisted child env.
    env: { PATH: process.env.PATH ?? "" },
    cwd: root,
    readText: (name) => {
      try {
        return fs.readFileSync(path.join(root, name), "utf8");
      } catch {
        return null;
      }
    },
    exists: (name) => fs.existsSync(path.join(root, name)),
    writeArtifact: (name, text) => fs.writeFileSync(path.join(root, name), text),
    deleteArtifact: (name) => fs.rmSync(path.join(root, name), { force: true }),
    transport: async (_baseUrl: string, _apiFormat: string, payload: Record<string, unknown>) => {
      payloads.push(payload);
      if (downReason !== null) throw new Error(downReason);
      const next = script[index++];
      if (next === undefined) throw new Error(`scripted transport overran after ${index - 1} call(s)`);
      if (next !== null && typeof next === "object" && "raise" in (next as Record<string, unknown>)) {
        const entry = next as Record<string, unknown>;
        if (entry.sticky === true) downReason = String(entry.raise);
        throw new Error(String(entry.raise));
      }
      return next;
    },
    timeFn: () => 0,
    log: (line) => { logs.push(line); },
    ...(checkpoint !== undefined ? { checkpoint } : {}),
  };
  const result = freshResult();
  const input: RunNativeLoopInput = {
    repo: "o/r",
    baseUrl: "http://model.test/v1",
    apiFormat: "openai",
    model: "m1",
    apiKey: "k",
    corpusText: "# PR Diff\n+ change\n",
    allowedGhApiRepos: new Set(["o/r"]),
    allowedHosts: ["github.com"],
    workspaceRoot: root,
    maxResponseBytes: 20000,
    requestTimeout: 5,
    maxRequests,
    turnTimeout: 30,
    maxTokensPerTurn: 400,
    result,
    tier: "primary",
    deps,
  };
  const handled = await runNativeLoop(input);
  assert.equal(handled, true, "the loop must handle every scripted scenario here");
  return { result, payloads, calls: index, logs };
}

/** The full uninterrupted control investigation: two read turns, a stop,
 * and the in-conversation verdict (four transport calls). Returns the last
 * captured checkpoint alongside the run record. */
async function controlRun(root: string, ctx: CheckpointProducerContext) {
  const captured: ReviewCheckpointRecord[] = [];
  const run = await drive(root, [
    openAiCalls([readCall("c1", "a.ts")]),
    openAiCalls([readCall("c2", "b.ts")]),
    openAiText("evidence gathered"),
    openAiVerdict(),
  ], { context: ctx, onCheckpoint: (record) => { captured.push(record); } });
  return { ...run, captured };
}

function checkpointField(result: HarnessResult): Record<string, unknown> {
  return result.checkpoint as Record<string, unknown>;
}

test("#1855: capture grows a monotonic ledger; the resume rides the FIRST model request as ONE synthesized turn", async () => {
  const repo = gitRepo();
  fs.writeFileSync(path.join(repo.root, "review-corpus.truncated.md"), "# PR Diff\n+ change\n");
  const ctx = checkpointContext(repo.headSha, repo.baseSha);

  const first = await controlRun(repo.root, ctx);
  assert.equal(first.calls, 4);
  assert.equal(first.result.native_loop_verdict_produced, true);
  assert.equal(checkpointField(first.result).outcome, "fresh");
  assert.ok(first.logs.includes("  native_loop: checkpoint armed (fresh investigation)"));
  assert.deepEqual(first.captured.map((record) => record.sequence), [1, 2, 3],
    "one write per completed turn boundary, monotonic over the run");
  const last = first.captured.at(-1)!;
  assert.deepEqual(last.completedReads.map((read) => read.path), ["a.ts", "b.ts"]);
  assert.equal(last.budgets.toolCallsConsumed, 2);
  assert.equal(last.budgets.modelCallsConsumed, 3);

  const resumedCaptured: ReviewCheckpointRecord[] = [];
  const second = await drive(repo.root, [
    openAiText("no further reads needed"),
    openAiVerdict(),
  ], { context: ctx, resume: last, onCheckpoint: (record) => { resumedCaptured.push(record); } });

  assert.ok(second.calls < first.calls,
    `the resumed investigation must ask the model fewer times: ${second.calls} vs ${first.calls}`);
  const messages = second.payloads[0]!.messages as Array<Record<string, unknown>>;
  const assistantWithCalls = messages.filter((message) => Array.isArray(message.tool_calls));
  assert.equal(assistantWithCalls.length, 1, "the replay is ONE synthesized assistant turn");
  assert.equal((assistantWithCalls[0]!.tool_calls as unknown[]).length, 2);
  const wire = JSON.stringify(messages);
  assert.ok(wire.includes("ALPHA-CONTENT") && wire.includes("BETA-CONTENT"),
    "verified read results ride the FIRST resumed request");
  const cp = checkpointField(second.result);
  assert.equal(cp.outcome, "resumed");
  assert.equal(cp.saved_reads, 2);
  assert.ok(second.logs.some((line) => line.startsWith("  native_loop: checkpoint resumed — 2 read(s) reused")));

  // The verdict is unchanged from the control, and the resumed run keeps
  // writing its own ledger forward (sequence continues, budgets carried).
  assert.equal(second.result.native_loop_verdict_produced, true);
  const verdictArtifact = JSON.parse(fs.readFileSync(path.join(repo.root, "ai-response.primary.json"), "utf8")) as {
    choices: Array<{ message: { content: string } }>;
  };
  assert.deepEqual(JSON.parse(verdictArtifact.choices[0]!.message.content),
    { verdict: "approve", review_markdown: "## Review\nlooks fine", findings: [] });
  assert.equal(second.result.rounds, 4, "the seeded round count carries (3 prior + 1 reply)");
  assert.equal(resumedCaptured.length, 1, "one boundary write for the resumed run's single completed round");
  assert.equal(resumedCaptured[0]!.sequence, last.sequence + 1);
  assert.equal(resumedCaptured[0]!.createdAtMs, last.createdAtMs, "the ledger's creation time carries");
  assert.deepEqual(resumedCaptured.at(-1)!.completedReads.map((read) => read.path), ["a.ts", "b.ts"]);
});

test("#1855: an attempt interrupted by a transport failure leaves the checkpoint its retry replays", async () => {
  const repo = gitRepo();
  fs.writeFileSync(path.join(repo.root, "review-corpus.truncated.md"), "# PR Diff\n+ change\n");
  const ctx = checkpointContext(repo.headSha, repo.baseSha);

  // Attempt 1 completes two read turns, then the wire dies mid-investigation.
  // The errored turn records no boundary, so the ledger holds exactly the
  // completed reads — and the run never reaches its closing verdict, which is
  // precisely why the retry needs the checkpoint instead of a rerun.
  const captured: ReviewCheckpointRecord[] = [];
  const first = await drive(repo.root, [
    openAiCalls([readCall("c1", "a.ts")]),
    openAiCalls([readCall("c2", "b.ts")]),
    transportDown("connection reset"),
  ], { context: ctx, onCheckpoint: (record) => { captured.push(record); } });
  assert.equal(first.result.stop_reason, "request-error");
  assert.equal(first.result.native_loop_verdict_status, "fallback",
    "the interrupted attempt never produced a verdict");
  assert.ok(first.logs.some((line) => line.includes("the standard review call will synthesize the verdict")),
    "the closing turn that died on the same wire defers to the standard review");
  assert.deepEqual(captured.map((record) => record.sequence), [1, 2],
    "the errored turn records no checkpoint boundary");
  const last = captured.at(-1)!;
  assert.deepEqual(last.completedReads.map((read) => read.path), ["a.ts", "b.ts"]);
  assert.equal(last.budgets.toolCallsConsumed, 2);
  assert.equal(last.budgets.modelCallsConsumed, 2);

  // The retry adopts that record: both reads re-derive from the repository
  // and ride the FIRST request, so the model stops after one turn instead of
  // gathering the same evidence again, and closes with its verdict.
  const second = await drive(repo.root, [
    openAiText("no further reads needed"),
    openAiVerdict(),
  ], { context: ctx, resume: last, onCheckpoint: () => {} });
  const cp = checkpointField(second.result);
  assert.equal(cp.outcome, "resumed");
  assert.equal(cp.saved_reads, 2);
  const wire = JSON.stringify(second.payloads[0]!.messages as Array<Record<string, unknown>>);
  assert.ok(wire.includes("ALPHA-CONTENT") && wire.includes("BETA-CONTENT"),
    "the interrupted attempt's verified reads carry into the retry");
  assert.equal(second.payloads.length, 2, "one stop turn plus the closing verdict");
  assert.ok(second.payloads.length < first.payloads.length,
    `the retry spends fewer requests than the interrupted attempt: ${second.payloads.length} vs ${first.payloads.length}`);
  assert.equal(second.result.native_loop_verdict_produced, true);
});

test("#1855: head content moved — every revision-bound read fails re-derivation: zero replay, carried spend", async () => {
  const repo = gitRepo();
  fs.writeFileSync(path.join(repo.root, "review-corpus.truncated.md"), "# PR Diff\n+ change\n");
  const ctx = checkpointContext(repo.headSha, repo.baseSha);
  const first = await controlRun(repo.root, ctx);
  const last = first.captured.at(-1)!;

  // Any new commit moves the revision every read is bound to, so the whole
  // ledger re-derives differently — replay verifies nothing (honest cut),
  // and the run keeps its evidence fresh rather than trusting moved content.
  // The spent counters still carry: identity was re-asserted, so the prior
  // spend is this job's own budget, not a launderable balance.
  fs.writeFileSync(path.join(repo.root, "b.ts"), "MUTATED-BETA\n");
  commitAll(repo.root, "move the head");

  const second = await drive(repo.root, [
    openAiCalls([readCall("c1", "a.ts")]),
    openAiCalls([readCall("c2", "b.ts")]),
    openAiText("evidence gathered"),
    openAiVerdict(),
  ], { context: ctx, resume: last, onCheckpoint: () => {} });
  const cp = checkpointField(second.result);
  assert.equal(cp.outcome, "resumed");
  assert.equal(cp.saved_reads, 0);
  assert.equal(cp.reason, "replay_empty");
  assert.equal(cp.stopped_at, 0);
  assert.ok(second.logs.some((line) => line.includes("checkpoint spend carried, replay empty")));
  assert.ok(second.logs.some((line) => line.includes("digest_mismatch at 0")));
  const messages = second.payloads[0]!.messages as Array<Record<string, unknown>>;
  assert.equal(messages.filter((message) => Array.isArray(message.tool_calls)).length, 0,
    "nothing verified: no synthesized replay turn");
  assert.equal(second.result.rounds, 6, "the carried spend (3 prior rounds) plus this run's three loop rounds");
});

test("#1855: a zero-read checkpoint still carries spend — an empty ledger cannot launder a fresh budget", async () => {
  const repo = gitRepo();
  fs.writeFileSync(path.join(repo.root, "review-corpus.truncated.md"), "# PR Diff\n+ change\n");
  const ctx = checkpointContext(repo.headSha, repo.baseSha);

  // Attempt 1 spends only on calls that can never be ledger entries: a
  // failed read skips capture, so the last record has an EMPTY completedReads
  // ledger with positive consumed counters.
  const captured: ReviewCheckpointRecord[] = [];
  await drive(repo.root, [
    openAiCalls([readCall("c1", "missing.ts")]),
    openAiText("nothing readable"),
    openAiVerdict(),
  ], { context: ctx, onCheckpoint: (record) => { captured.push(record); } });
  const last = captured.at(-1)!;
  assert.equal(last.completedReads.length, 0);
  assert.equal(last.budgets.toolCallsConsumed, 1);
  assert.equal(last.budgets.modelCallsConsumed, 2);

  // The retry sees the compatible checkpoint, replay finds nothing, and the
  // carried spend still holds: total 2, carried 1 → exactly ONE new call.
  const second = await drive(repo.root, [
    openAiCalls([readCall("c2", "a.ts")]),
    openAiCalls([readCall("c3", "b.ts")]),
    openAiVerdict(),
  ], { context: ctx, resume: last, onCheckpoint: () => {} }, 2);
  const cp = checkpointField(second.result);
  assert.equal(cp.outcome, "resumed");
  assert.equal(cp.saved_reads, 0);
  assert.equal(cp.reason, "replay_empty");
  assert.ok(second.logs.some((line) => line.includes("checkpoint spend carried, replay empty")));
  const messages = second.payloads[0]!.messages as Array<Record<string, unknown>>;
  assert.equal(messages.filter((message) => Array.isArray(message.tool_calls)).length, 0,
    "an empty ledger must not synthesize a replay turn");
  assert.equal(second.result.stop_reason, "tool-call-budget-exhausted");
  assert.equal(second.result.executed_request_count, 1, "carried 1 + one new spend the total of 2");
});

test("#1855: a resume clamps to the stored remaining, never the grown configured total", async () => {
  const repo = gitRepo();
  fs.writeFileSync(path.join(repo.root, "review-corpus.truncated.md"), "# PR Diff\n+ change\n");
  const ctx = checkpointContext(repo.headSha, repo.baseSha);

  // Attempt 1 runs on the narrow envelope: total 4, one failed read spent,
  // so the record names remaining 3 and nothing replayable.
  const captured: ReviewCheckpointRecord[] = [];
  await drive(repo.root, [
    openAiCalls([readCall("c1", "missing.ts")]),
    openAiText("nothing readable"),
    openAiVerdict(),
  ], { context: ctx, onCheckpoint: (record) => { captured.push(record); } }, 4);
  const last = captured.at(-1)!;
  assert.equal(last.budgets.toolCallsConsumed, 1);
  assert.equal(last.budgets.toolCallsRemaining, 3);

  // The retry's configured envelope is far wider. The adopted checkpoint
  // still caps the loop at consumed + stored remaining: a resume can never
  // launder the wider total.
  const second = await drive(repo.root, [
    openAiCalls([readCall("c2", "a.ts")]),
    openAiCalls([readCall("c3", "b.ts")]),
    openAiCalls([readCall("c4", "c.ts")]),
    openAiCalls([readCall("c5", "base.md")]),
    openAiVerdict(),
  ], { context: ctx, resume: last, onCheckpoint: () => {} }, 24);
  assert.equal(checkpointField(second.result).outcome, "resumed");
  assert.equal(second.result.stop_reason, "tool-call-budget-exhausted");
  assert.equal(second.result.executed_request_count, 3, "carried 1 + stored remaining 3 is the ceiling, not 24");
});

test("#1855: budgets carry — the resumed run refuses at the carried total, not at a fresh budget", async () => {
  const repo = gitRepo();
  fs.writeFileSync(path.join(repo.root, "review-corpus.truncated.md"), "# PR Diff\n+ change\n");
  const ctx = checkpointContext(repo.headSha, repo.baseSha);
  const first = await controlRun(repo.root, ctx);
  const last = first.captured.at(-1)!;
  assert.equal(last.budgets.toolCallsConsumed, 2);

  // Total budget 3, carried spend 2 → exactly ONE new call may execute.
  const second = await drive(repo.root, [
    openAiCalls([readCall("c3", "c.ts")]),
    openAiVerdict(),
  ], { context: ctx, resume: last, onCheckpoint: () => {} }, 3);
  assert.equal(checkpointField(second.result).outcome, "resumed");
  assert.equal(second.result.stop_reason, "tool-call-budget-exhausted");
  assert.equal(second.result.executed_request_count, 3, "2 replayed + 1 new spend the whole budget");
});

test("#1855: a different head in the current context invalidates the checkpoint (identity_mismatch)", async () => {
  const repo = gitRepo();
  fs.writeFileSync(path.join(repo.root, "review-corpus.truncated.md"), "# PR Diff\n+ change\n");
  const ctx = checkpointContext(repo.headSha, repo.baseSha);
  const first = await controlRun(repo.root, ctx);
  const last = first.captured.at(-1)!;

  const second = await drive(repo.root, [
    openAiCalls([readCall("c1", "a.ts")]),
    openAiCalls([readCall("c2", "b.ts")]),
    openAiText("evidence gathered"),
    openAiVerdict(),
  ], {
    context: checkpointContext("f".repeat(40), repo.baseSha),
    resume: last,
    onCheckpoint: () => {},
  });
  const cp = checkpointField(second.result);
  assert.equal(cp.outcome, "invalidated");
  assert.equal(cp.reason, "identity_mismatch");
  assert.ok(second.logs.includes("  native_loop: checkpoint invalidated (identity_mismatch) — running fresh"));
  const messages = second.payloads[0]!.messages as Array<Record<string, unknown>>;
  assert.equal(messages.filter((message) => Array.isArray(message.tool_calls)).length, 0);
});

test("#1855: an expired checkpoint is refused (expired)", async () => {
  const repo = gitRepo();
  fs.writeFileSync(path.join(repo.root, "review-corpus.truncated.md"), "# PR Diff\n+ change\n");
  const ctx = checkpointContext(repo.headSha, repo.baseSha);
  const first = await controlRun(repo.root, ctx);
  const last = first.captured.at(-1)!;
  const stale = { ...last, expiresAtMs: Date.now() - 1 } as ReviewCheckpointRecord;

  const second = await drive(repo.root, [
    openAiCalls([readCall("c1", "a.ts")]),
    openAiCalls([readCall("c2", "b.ts")]),
    openAiText("evidence gathered"),
    openAiVerdict(),
  ], { context: ctx, resume: stale, onCheckpoint: () => {} });
  const cp = checkpointField(second.result);
  assert.equal(cp.outcome, "invalidated");
  assert.equal(cp.reason, "expired");
  assert.ok(second.logs.includes("  native_loop: checkpoint invalidated (expired) — running fresh"));
});

test("#1855: no checkpoint wired → no checkpoint diagnostic, behavior untouched", async () => {
  const repo = gitRepo();
  fs.writeFileSync(path.join(repo.root, "review-corpus.truncated.md"), "# PR Diff\n+ change\n");
  const plain = await drive(repo.root, [
    openAiCalls([readCall("c1", "a.ts")]),
    openAiText("evidence gathered"),
    openAiVerdict(),
  ]);
  assert.equal(plain.result.native_loop_verdict_produced, true);
  assert.equal("checkpoint" in plain.result, false);
  assert.equal(plain.logs.some((line) => line.includes("checkpoint")), false);
});

// ── captureCompletedRead dispositions ───────────────────────────────────

test("#1855: captureCompletedRead — secret-shaped args cut, overlong args cut, committed read replays, gh_api skips", () => {
  const revision = "a".repeat(40);
  const okResult = (file: string | null) => ({
    tool: "x",
    status: "ok",
    result: { content: "body" },
    provenance: committedSourceProvenance(file, revision),
  });
  const secret = captureCompletedRead("git_grep", { pattern: "sk-abcdefghijklmnop1234567890" }, okResult(null));
  assert.equal(secret.kind, "cut", "args the sanitizer would mask are unreconstructable — cut, never skip");
  const long = captureCompletedRead("read_file", { path: "x".repeat(600) }, okResult(null));
  assert.equal(long.kind, "cut", "args past the durable cap cannot be the replay's argument source");
  const replayable = captureCompletedRead("read_file", { path: "src/a.ts" }, okResult("src/a.ts"));
  assert.equal(replayable.kind, "replayable");
  if (replayable.kind === "replayable") {
    assert.equal(replayable.evidence.tool, "read_file");
    assert.equal(replayable.evidence.path, "src/a.ts");
    assert.equal(replayable.evidence.representation, "committed_source");
    assert.match(replayable.evidence.contentDigest, /^[0-9a-f]{64}$/);
  }
  assert.equal(captureCompletedRead("gh_api", { endpoint: "/repos/o/r" }, okResult(null)).kind, "skip");
  assert.equal(captureCompletedRead("read_file", { path: "src/a.ts" }, { ...okResult("src/a.ts"), status: "error" }).kind, "skip");
});
