import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { getEventListeners } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runReview, rawInputsFromEnv, RunReviewError } from "../src/run/review.js";
import { runReviewEngine, createRunCancellation, claimsPrepassGate } from "../src/engine/review.js";
import { gitEnv } from "../src/acquisition/git-env.js";
import { harnessGatheredNoEvidence } from "../src/tools/execution-counts.js";
import { GateLaunchError, forkGate, type ForkedGate } from "../src/gates/gates.js";
import { runEngineAdmission, admissionStageEnv } from "../src/engine/admission.js";
import type { ReviewDependencies, ReviewRequest } from "../src/engine/types.js";
import { actionStageEnv } from "../src/run/action.js";
import { forgejoTokenFromEnv } from "../src/platform/forgejo-auth.js";
import { collectConfigLines, computeConfigHash } from "../src/precheck/fingerprint.js";
import { validateContract } from "../src/config/contract.js";
import { V3_CONTRACT } from "../.v3-generated/contract.generated.js";
import { engineMain } from "../src/engine/cli.js";
import type { PlatformReadAdapter } from "../src/platform/types.js";
import { publishReview } from "../src/publish/publish.js";
import type { NativeReviewRequest, NativeReviewSurface, PublishPlatformApi } from "../src/platform/publish-api.js";
import { startMockServer } from "./helpers.js";

function mockPlatform(): PlatformReadAdapter {
  return {
    platform: "github",
    getPr: async () => ({ number: 7, title: "Update README", body: "", state: "open", draft: false, head: { sha: "a".repeat(40), ref: "feature" }, base: { ref: "main" }, user: { login: "someone" }, changed_files: 1, additions: 1, deletions: 0 }),
    getPrDiff: async () => "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1,2 @@\n hello\n+world\n",
    listPrFiles: async () => ({ ok: true, data: [{ filename: "README.md", status: "modified", additions: 1, deletions: 0, changes: 1 }] }),
    getIssue: async () => ({ ok: false, error: "not served" }),
    listPrConversationComments: async () => ({ ok: true, data: [] }),
    listReviewThreads: async () => ({ ok: true, data: [] }),
    listPrReviewsPaginated: async () => ({ ok: true, data: [] }),
    listIssueComments: async () => [],
    listPrReviews: async () => [],
    repoPermission: async () => null,
    authenticatedIdentity: async () => null,
    ghApi: async () => ({ error: "not served" }),
    externalChecks: async () => [],
  } as unknown as PlatformReadAdapter;
}

function verdictBody(): string {
  return JSON.stringify({ id: "c1", object: "chat.completion", model: "m", choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify({ verdict: "approve", review_markdown: "Looks fine.\n", smart_review_requested: false, smart_review_reason: null, findings: [], requirement_coverage: null, required_check_dispositions: [] }) }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 } });
}

// ---------------------------------------------------------------------------
// Signoff cutover fixtures: the engine's snapshot authority gate re-verifies
// the reviewed head against the workspace's OWN object database before any
// model call, so a run expected to reach the model needs a real repo holding
// that head — a plain tmpdir or a forged SHA refuses authority and settles
// through the on-model-failure notice path with zero model calls. Mirrors
// tests-v3/signoff-engine.test.ts. The terminal verdict body matches the
// live loop's contract (decision/summary/findings/unknowns/priorFindingChecks);
// the legacy verdictBody() shape is malformed to it.
// ---------------------------------------------------------------------------

const FIXTURE_GIT_IDENTITY = {
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
} as const;

function gitIn(dir: string, args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd: dir,
    env: { ...gitEnv(), ...FIXTURE_GIT_IDENTITY },
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  }) as string;
}

interface EngineGitFixture {
  root: string;
  runDir: string;
  baseSha: string;
  headSha: string;
  cleanup(): void;
}

/** A real git fixture over one file change: `baseContent` committed, then
 * `headContent` committed. The run dir lives inside the repo; the workspace
 * IS the repo, so the snapshot authority gate reads the same object DB the
 * loop's tools read. */
function gitFixtureWithChange(relativePath: string, baseContent: string, headContent: string): EngineGitFixture {
  // The real path, not the tmpdir() spelling: macOS tmpdir() sits under the
  // /var symlink, and git refuses symlinked workspace roots.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "v3-engine-git-")));
  gitIn(root, ["init", "-q", "-b", "main", "."]);
  const target = join(root, relativePath);
  mkdirSync(join(root, relativePath, ".."), { recursive: true });
  writeFileSync(target, baseContent);
  gitIn(root, ["add", "-A"]);
  gitIn(root, ["commit", "-qm", "base"]);
  const baseSha = gitIn(root, ["rev-parse", "HEAD"]).trim();
  writeFileSync(target, headContent);
  gitIn(root, ["add", "-A"]);
  gitIn(root, ["commit", "-qm", "head"]);
  const headSha = gitIn(root, ["rev-parse", "HEAD"]).trim();
  const runDir = join(root, "run");
  mkdirSync(runDir);
  return { root, runDir, baseSha, headSha, cleanup: (): void => rmSync(root, { recursive: true, force: true }) };
}

function gitFixture(): EngineGitFixture {
  return gitFixtureWithChange("README.md", "# fixture\n", "# fixture\n\nworld\n");
}

/** mockPlatform over a same-repo PR whose head/base ARE the fixture's real
 * commits, with a diff matching the fixture's README change. */
function gitPlatform(headSha: string, baseSha: string): PlatformReadAdapter {
  return {
    ...mockPlatform(),
    getPr: async () => ({ number: 7, title: "Update README", body: "", state: "open", draft: false, head: { sha: headSha, ref: "feature", repo: { full_name: "o/r" } }, base: { sha: baseSha, ref: "main", repo: { full_name: "o/r" } }, user: { login: "someone" }, changed_files: 1, additions: 2, deletions: 0, html_url: "https://github.com/o/r/pull/7" }),
    getPrDiff: async () => "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1,3 @@\n # fixture\n+\n+world\n",
    listPrFiles: async () => ({ ok: true, data: [{ filename: "README.md", status: "modified", additions: 2, deletions: 0, changes: 2 }] }),
  } as unknown as PlatformReadAdapter;
}

/** The terminal review contract's clean approve — the shape runReviewLoop
 * accepts and settles on its own merits. */
function terminalVerdictBody(verdict: Record<string, unknown> = {
  decision: "approve",
  summary: "The change is a contained fixture edit; no defect or merge-critical unknown found.",
  findings: [],
  unknowns: [],
  priorFindingChecks: [],
}): string {
  return JSON.stringify({ id: "c1", object: "chat.completion", model: "m", choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify(verdict) }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 } });
}

function gitRequest(aiBaseUrl: string, f: EngineGitFixture): ReviewRequest {
  return { ...request(aiBaseUrl, f.runDir), headSha: f.headSha };
}

function gitDeps(f: EngineGitFixture, overrides: Partial<ReviewDependencies> = {}): ReviewDependencies {
  return { ...engineDeps(f.root, f.runDir), adapter: gitPlatform(f.headSha, f.baseSha), ...overrides };
}

/** Minimal GitHub REST reads for the engine-CLI tests: the engine CLI cannot
 * inject an adapter, so admission's platform reads (PR object, diff, file
 * list, managed-comment/review lists) go over the wire. The PR carries an
 * explicit `draft: false` and same-repo head/base identity, so admission's
 * deterministic gates (draft, fork) admit the run. */
function engineCliGithubHandler(): NonNullable<Parameters<typeof startMockServer>[0]> {
  return (req, _body, res) => {
    const url = req.url ?? "";
    res.setHeader("Content-Type", "application/json");
    if (url.includes("/pulls/7/files")) {
      res.end(JSON.stringify([{ filename: "README.md", status: "modified", additions: 1, deletions: 0, changes: 1 }]));
      return;
    }
    if (url.includes("/pulls/7")) {
      if (req.headers.accept === "application/vnd.github.v3.diff") {
        res.setHeader("Content-Type", "text/plain");
        res.end("diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1,2 @@\n hello\n+world\n");
        return;
      }
      res.end(JSON.stringify({
        number: 7, state: "open", draft: false, title: "Update README", body: "",
        head: { sha: "a".repeat(40), ref: "feature", repo: { full_name: "o/r" } },
        base: { sha: "b".repeat(40), ref: "main", repo: { full_name: "o/r" } },
        user: { login: "someone" }, changed_files: 1, additions: 1, deletions: 0,
        html_url: "https://github.com/o/r/pull/7",
      }));
      return;
    }
    if (url.includes("/issues/7/comments") || url.includes("/pulls/7/reviews")) {
      res.end("[]");
      return;
    }
    res.setHeader("Connection", "close");
    res.end(verdictBody());
  };
}

/** An admission-focused platform mock: full read surface with configurable
 * managed comments, trusted identity, diff and head. Repo identity is
 * same-repo on both sides so `is_fork_pr` derives "false". */
function admissionAdapter(options: {
  headSha?: string;
  baseSha?: string;
  diff?: string;
  comments?: { body: string; author?: string }[];
  identity?: string | null;
  ghApi?: (endpoint: string) => Promise<{ data?: unknown; error?: string }>;
  getPr?: () => Promise<unknown | null>;
} = {}): PlatformReadAdapter {
  const headSha = options.headSha ?? "a".repeat(40);
  const baseSha = options.baseSha ?? "b".repeat(40);
  return {
    platform: "github",
    getPr: options.getPr ?? (async () => ({
      number: 7, title: "Update README", body: "", state: "open", draft: false,
      head: { sha: headSha, ref: "feature", repo: { full_name: "o/r" } },
      base: { sha: baseSha, ref: "main", repo: { full_name: "o/r" } },
      user: { login: "someone" }, changed_files: 1, additions: 1, deletions: 0,
      html_url: "https://github.com/o/r/pull/7",
    })),
    getPrDiff: async () => options.diff ?? "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1,2 @@\n hello\n+world\n",
    listPrFiles: async () => ({ ok: true, data: [{ filename: "README.md", status: "modified", additions: 1, deletions: 0, changes: 1 }] }),
    getIssue: async () => ({ ok: false, error: "not served" }),
    listPrConversationComments: async () => ({ ok: true, data: [] }),
    listReviewThreads: async () => ({ ok: true, data: [] }),
    listPrReviewsPaginated: async () => ({ ok: true, data: [] }),
    listIssueComments: async () => (options.comments ?? []).map((comment, index) => ({ id: index + 1, body: comment.body, created_at: "2026-01-01T00:00:00Z", author: comment.author ?? "ci-bot" })),
    listPrReviews: async () => [],
    repoPermission: async () => null,
    authenticatedIdentity: async () => options.identity ?? null,
    ghApi: options.ghApi ?? (async () => ({ error: "not served" })),
    externalChecks: async () => [],
  } as unknown as PlatformReadAdapter;
}

const inputs = { "github-token": "tok", repo: "o/r", "pr-number": "7", "ai-base-url": "", "ai-model": "m", "ai-stream": "false", "ai-api-key": "k" };

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "v3-engine-test-"));
  const runDir = join(root, "run");
  mkdirSync(runDir);
  return { root, runDir, cleanup: (): void => rmSync(root, { recursive: true, force: true }) };
}
function request(aiBaseUrl: string, runDir: string): ReviewRequest {
  return { repository: "o/r", prNumber: "7", headSha: "a".repeat(40), baseRef: "", isForkPr: "false", platform: "github", forgejoApiUrl: "", ciChecksFile: join(runDir, "ci-checks-context.md"), inputs: { ...inputs, "ai-base-url": aiBaseUrl }, ambient: {}, triggerReason: "manual", forceRereview: false };
}

/** Engine dependencies over the shared fixture; `overrides` supplies the one
 * seam a cancellation test needs to control (a gate branch, a sink). */
function noopSink(): void {}
function engineDeps(root: string, runDir: string, overrides: Partial<ReviewDependencies> = {}): ReviewDependencies {
  return { workspace: root, runDir, outputsSink: "/dev/null", stepSummaryPath: join(root, "summary.md"), adapter: mockPlatform(), persistArtifacts: true, quiet: true, log: noopSink, error: noopSink, annotate: noopSink, ...overrides };
}

test("engine runs a full review without Action-only environment", async () => {
  const server = await startMockServer((_req, _body, res) => { res.setHeader("Content-Type", "application/json"); res.end(terminalVerdictBody()); });
  const f = gitFixture();
  try {
    const result = await runReviewEngine(gitRequest(server.url, f), gitDeps(f));
    assert.equal(result.outputs.verdict, "approve");
    assert.equal(result.route, "primary");
    assert.match(result.marker, new RegExp(f.headSha));
    for (const name of ["ai-output.json", "classification.json", "final-disposition.json", "pr.json", "pr.diff", "pr-files.json", "review-body.md", "verdict.txt"]) assert.ok(existsSync(join(f.runDir, name)), name);
    const provenance = readFileSync(join(f.runDir, "review-request.json"), "utf8");
    assert.match(provenance, /"trigger_reason": "manual"/);
    assert.match(provenance, /"force_rereview": false/);
    assert.doesNotMatch(provenance, /tok|\bk\b|token/i);
  } finally { await server.close(); f.cleanup(); }
});

test("the engine writes nothing implicitly to process streams when sinks are explicit", async () => {
  const server = await startMockServer((_req, _body, res) => { res.setHeader("Content-Type", "application/json"); res.end(terminalVerdictBody()); });
  const f = gitFixture();
  const seen: string[] = [];
  const originalStdoutWrite = process.stdout.write;
  const originalStderrWrite = process.stderr.write;
  const spy = (stream: "stdout" | "stderr", original: typeof process.stdout.write): typeof process.stdout.write => {
    const patched = ((chunk: unknown, encoding?: BufferEncoding, cb?: (err?: Error | null) => void): boolean => {
      const text = typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("latin1");
      if (!text.startsWith("\u00FF\u000F")) seen.push(`${stream}:${JSON.stringify(text)}`);
      return original.call(process[stream], chunk as string, encoding, cb);
    }) as typeof process.stdout.write;
    return patched;
  };
  try {
    process.stdout.write = spy("stdout", originalStdoutWrite);
    process.stderr.write = spy("stderr", originalStderrWrite);
    const logLines: string[] = [];
    const result = await runReviewEngine(gitRequest(server.url, f), { ...gitDeps(f), quiet: false, log: (line) => logLines.push(line), error: noopSink, annotate: noopSink });
    assert.equal(result.outputs.verdict, "approve");
    assert.ok(logLines.length > 0, "log sink received lines");
  } finally {
    process.stdout.write = originalStdoutWrite;
    process.stderr.write = originalStderrWrite;
    await server.close(); f.cleanup();
  }
  assert.deepEqual(seen, [], "no implicit process-stream writes escaped the engine");
});

test("#1521: the model-unavailable notice names no obligation row, because no obligation blocked it", async () => {
  // The same dependency-update fixture, but the model never answers. The
  // notice's own `request_changes` is the whole block: no enforcement
  // overlay runs on that path, so no obligation row blocked the review.
  // Publishing the fallback `must_check` rows as "what blocked it" would
  // tell a controller the review failed checks it never performed.
  const deadServer = await startMockServer((_req, _body, res) => {
    res.statusCode = 500;
    res.end('{"error":"down"}');
  });
  const f = fixture();
  try {
    const adapter: PlatformReadAdapter = {
      ...mockPlatform(),
      getPr: async () => ({
        number: 7, title: "chore(deps): bump lodash from 1.2.3 to 4.5.6",
        body: "Only one file changed. No CRDs changed and the CRD schema is unchanged.",
        state: "open", draft: false, head: { sha: "a".repeat(40), ref: "renovate/lodash-4.x" }, base: { ref: "main" },
        user: { login: "someone" }, changed_files: 1, additions: 2, deletions: 2,
      }),
      getPrDiff: async () => "diff --git a/package-lock.json b/package-lock.json\n--- a/package-lock.json\n+++ b/package-lock.json\n@@ -1,4 +1,4 @@\n-  \"version\": \"1.2.3\",\n-  \"lodash\": \"1.2.3\",\n+  \"version\": \"4.5.6\",\n+  \"lodash\": \"4.5.6\",\n",
      listPrFiles: async () => ({ ok: true, data: [{ filename: "package-lock.json", status: "modified", additions: 2, deletions: 2, changes: 4 }] }),
    };
    const req = request(deadServer.url, f.runDir);
    req.inputs = { ...req.inputs, "on-model-failure": "notice", "ai-primary-retries": "0", "ai-primary-retry-delay-sec": "0" };
    const result = await runReviewEngine(req, engineDeps(f.root, f.runDir, { adapter }));
    assert.equal(result.outputs.verdict, "request_changes", "the notice is the block");
    assert.deepEqual(result.unresolvedReviewObligations, [], "no obligation row blocked the review");
  } finally {
    await deadServer.close();
    f.cleanup();
  }
});

test("#1380: the claim pre-pass gate is a pass-through outside dependency mode", async () => {
  const neverSettles: Promise<never> = new Promise(() => {});
  await claimsPrepassGate(false, neverSettles);
  // An unsettled evidence phase must not delay a non-dependency launch.
});

test("#1606: the evidence-cause consumer reads the successful count, so a run whose every tool call failed reads as gathering no evidence", () => {
  // The harness-written artifact shapes (#1597 partitions): the attempted
  // count and the successful count carry their own meanings.
  const allFailed = {
    planned_request_count: 2,
    executed_request_count: 2,
    successful_request_count: 0,
    tool_calls: [
      { tool: "read_file", args: { path: "missing.md" }, status: "error" },
      { tool: "list_dir", args: { path: "missing/" }, status: "error" },
    ],
    tool_results: [
      { tool: "read_file", status: "error", result: { error: "no such file" } },
      { tool: "list_dir", status: "error", result: { error: "no such directory" } },
    ],
  };
  assert.equal(harnessGatheredNoEvidence(allFailed), true, "a run whose every call failed gathered no evidence");
  const oneOk = {
    ...allFailed,
    successful_request_count: 1,
    tool_calls: [
      { tool: "read_file", args: { path: "src/a.ts" }, status: "ok" },
      { tool: "list_dir", args: { path: "missing/" }, status: "error" },
    ],
    tool_results: [
      { tool: "read_file", status: "ok", result: { content: "code" } },
      { tool: "list_dir", status: "error", result: { error: "no such directory" } },
    ],
  };
  assert.equal(harnessGatheredNoEvidence(oneOk), false, "one successful call is evidence");
  // An artifact that reports no successful count at all says nothing.
  assert.equal(harnessGatheredNoEvidence({}), false);
  assert.equal(harnessGatheredNoEvidence(null), false);
});

test("#1380: the claim pre-pass launches only after the evidence phase settles on a dependency update", async () => {
  let settleEvidence!: () => void;
  const evidencePhase = new Promise<void>((resolve) => { settleEvidence = () => resolve(); });
  let launched = false;
  const gate = claimsPrepassGate(true, evidencePhase).then(() => { launched = true; });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(launched, false, "the pre-pass must not start while the evidence phase is still running");
  settleEvidence();
  await gate;
  assert.equal(launched, true, "the pre-pass must launch once the evidence phase has settled");
});

test("#1380: an evidence-phase rejection never blocks the claim pre-pass launch", async () => {
  const rejected: Promise<never> = Promise.reject(new Error("evidence phase failed"));
  rejected.catch(() => {});
  await claimsPrepassGate(true, rejected);
});

test("the env adapter and engine produce identical structured results", async () => {
  const server = await startMockServer((_req, _body, res) => { res.setHeader("Content-Type", "application/json"); res.end(terminalVerdictBody()); });
  const f = gitFixture();
  const engineRunDir = join(f.root, "engine-run");
  mkdirSync(engineRunDir);
  try {
    const adapterResult = await runReview({ env: { GITHUB_OUTPUT: "/dev/null", GITHUB_STEP_SUMMARY: "", PR_HEAD_SHA: f.headSha }, inputs: { ...inputs, "ai-base-url": server.url }, runDir: f.runDir, workspace: f.root, platformAdapter: gitPlatform(f.headSha, f.baseSha), persistArtifacts: true, quiet: true });
    const engineResult = await runReviewEngine({ ...request(server.url, engineRunDir), headSha: f.headSha }, { ...gitDeps(f), runDir: engineRunDir, stepSummaryPath: "" });
    // #1837: the two paths produce IDENTICAL structured outputs. Post-splice
    // the env adapter DELEGATES to the engine, so the parity guard is the
    // env→request input mapping plus the artifact bus: both runs settle the
    // same terminal verdict on the same verified snapshot.
    assert.equal(engineResult.outputs.verdict, "approve");
    assert.equal(adapterResult.outputs.verdict, "approve");
    assert.equal(engineResult.outputs.reviewResult, "clean");
    assert.equal(adapterResult.outputs.reviewResult, "clean");
    assert.deepEqual(engineResult.outputs, adapterResult.outputs, "the engine and adapter outputs are identical");
    const engineNames = [...engineResult.artifacts.keys()].sort();
    const adapterNames = [...adapterResult.artifacts.keys()].sort();
    assert.deepEqual(engineNames, adapterNames, "the artifact buses are identical");
    for (const name of ["review-body.md", "verdict.txt", "ai-output.json"]) assert.equal(readFileSync(join(engineRunDir, name), "utf8"), readFileSync(join(f.runDir, name), "utf8"), name);
  } finally { await server.close(); f.cleanup(); }
});

test("pre-aborted engine request refuses to start", async () => {
  const f = fixture();
  try {
    await assert.rejects(runReviewEngine({ ...request("", f.runDir), signal: AbortSignal.abort() }, { workspace: f.root, runDir: f.runDir, outputsSink: "/dev/null", adapter: mockPlatform(), log: noopSink, error: noopSink, annotate: noopSink }), (error: unknown) => error instanceof RunReviewError && /cancelled/.test(error.message));
  } finally { f.cleanup(); }
});

test("cancelling mid-flight rejects the run instead of returning the in-flight model verdict", async () => {
  // Deterministic seam: the provider answers only AFTER the cancellation
  // landed, so the engine is handed a complete, approving verdict it must
  // still refuse — no sleeps, no wall-clock race. The fixture is a real git
  // repo so the run actually reaches the model request (authority withheld
  // would settle the notice path before any request, and the abort would
  // land on a completed run).
  const controller = new AbortController();
  let answered!: () => void;
  const modelAnswered = new Promise<void>((resolve) => { answered = resolve; });
  const server = await startMockServer((_req, _body, res) => {
    controller.abort(); // cancellation lands while the primary model request is in flight
    // The answer goes out on the next macrotask, strictly after the abort.
    setImmediate(() => {
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Connection", "close");
      res.end(terminalVerdictBody());
      answered();
    });
  });
  const f = gitFixture();
  try {
    await assert.rejects(
      runReviewEngine({ ...gitRequest(server.url, f), signal: controller.signal }, gitDeps(f)),
      (error: unknown) => error instanceof RunReviewError && /cancelled/.test(error.message),
    );
    // The cancelled run produced no publishable verdict surface.
    assert.ok(!existsSync(join(f.runDir, "verdict.txt")), "verdict.txt");
    assert.ok(!existsSync(join(f.runDir, "review-body.md")), "review-body.md");
    // The caller's abort listener is detached: a long-lived worker signal
    // must not retain a finished run.
    assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
    // The cancelled request was answered anyway — the verdict arrived too
    // late to be accepted, and the run never handed one out.
    await modelAnswered;
  } finally { await server.close(); f.cleanup(); }
});

test("cancelling mid-flight tears the in-flight provider request down", async () => {
  // #726 (round-3 review): racing the pipeline is not enough — the active
  // model request must receive the cancellation and physically stop. The
  // fixture is a real git repo so a model request is actually in flight when
  // the abort lands.
  const controller = new AbortController();
  let tornDown!: () => void;
  const closed = new Promise<void>((resolve) => { tornDown = resolve; });
  const live: { res: { destroy(): void } | null } = { res: null };
  const server = await startMockServer((_req, _body, res) => {
    live.res = res;
    res.on("close", () => tornDown());
    // The cancellation lands while the primary model request is in flight;
    // the server never answers, so only the client-side teardown closes it.
    controller.abort();
  });
  const f = gitFixture();
  try {
    await assert.rejects(
      runReviewEngine({ ...gitRequest(server.url, f), signal: controller.signal }, gitDeps(f)),
      (error: unknown) => error instanceof RunReviewError && /cancelled/.test(error.message),
    );
    // Hang guard (same pattern as the gate test): a regression that abandons
    // the provider request fails the assertion instead of hanging the suite.
    const torn = await Promise.race([closed.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2000))]);
    assert.equal(torn, true, "the in-flight provider request was physically torn down");
  } finally {
    try { live.res?.destroy(); } catch { /* already closed */ }
    await server.close(); f.cleanup();
  }
});

test("cancelling mid-flight finalizes the gate fork the run still owns", async () => {
  // The model is never reached: the run is cancelled while the CI gate is
  // still in flight. The server only supplies a resolvable `ai-base-url`.
  const server = await startMockServer((_req, _body, res) => { res.setHeader("Content-Type", "application/json"); res.setHeader("Connection", "close"); res.end(verdictBody()); });
  const f = fixture();
  const controller = new AbortController();
  let gateStarted!: () => void;
  const gateInFlight = new Promise<void>((resolve) => { gateStarted = resolve; });
  let releaseGate!: () => void;
  const gateReleased = new Promise<number>((resolve) => { releaseGate = () => resolve(1); });
  let gateTerminated = false;
  try {
    const running = runReviewEngine(
      { ...request(server.url, f.runDir), signal: controller.signal, inputs: { ...inputs, "ai-base-url": server.url, "ci-status-check": "true" } },
      engineDeps(f.root, f.runDir, {
        ciGate: {
          file: "",
          envAllowlist: [],
          // Stands in for the CI-gate child: it runs until the engine cuts it,
          // so the run is cancelled with an owned fork still outstanding.
          workload: async (signal: AbortSignal) => {
            signal.addEventListener("abort", () => { gateTerminated = true; releaseGate(); }, { once: true });
            // Report the gate in flight only once the fork's own promise chain
            // settled, so the engine has already taken ownership of it.
            await new Promise<void>((resolve) => { setImmediate(resolve); });
            gateStarted();
            return gateReleased;
          },
        },
      }),
    );
    await gateInFlight;
    controller.abort();
    // Hang guard: a regression that never finalizes the fork unblocks it on
    // the next macrotask and fails the assertion below instead of hanging.
    const escape = setImmediate(releaseGate);
    try {
      await assert.rejects(running, (error: unknown) => error instanceof RunReviewError && /cancelled/.test(error.message));
      // finalize() is awaited before the rejection is observable: no owned
      // gate child outlives the cancelled run.
      assert.equal(gateTerminated, true, "the outstanding owned gate fork was aborted");
      assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
    } finally { clearImmediate(escape); }
  } finally { releaseGate(); await server.close(); f.cleanup(); }
});

test("cancelling while a gate fork is launching still awaits its termination", async () => {
  // #726 review: a fork whose launch races the abort must not be cut and
  // forgotten un-awaited. The abort lands inside the gate workload, i.e.
  // while the engine is still awaiting forkGate(), so the fork's registration
  // (own()) races the cancellation rejection — finalize() drains that cut, so
  // the rejection never becomes observable while the child is winding down.
  const server = await startMockServer((_req, _body, res) => { res.setHeader("Content-Type", "application/json"); res.end(verdictBody()); });
  const f = fixture();
  const controller = new AbortController();
  let gateTerminated = false;
  let releaseGate!: () => void;
  const gateGone = new Promise<void>((resolve) => { releaseGate = resolve; });
  try {
    const running = runReviewEngine(
      { ...request(server.url, f.runDir), signal: controller.signal, inputs: { ...inputs, "ai-base-url": server.url, "ci-status-check": "true" } },
      engineDeps(f.root, f.runDir, {
        ciGate: {
          file: "",
          envAllowlist: [],
          workload: async (signal: AbortSignal) => {
            signal.addEventListener("abort", () => {
              setImmediate(() => { gateTerminated = true; releaseGate(); });
            }, { once: true });
            controller.abort();
            await gateGone;
            return 1;
          },
        },
      }),
    );
    await assert.rejects(running, (error: unknown) => error instanceof RunReviewError && /cancelled/.test(error.message));
    // Deterministic in both directions: with the fix, finalize() awaits the
    // registered cut (the macrotask above has run); a regression that abandons
    // the fork observes false here instead of hanging.
    assert.equal(gateTerminated, true, "the launch-raced fork's termination was awaited before the rejection");
    assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
  } finally { releaseGate(); await server.close(); f.cleanup(); }
});

test("#1183: a claimed fork whose launch lands after the abort is cut and awaited before finalize returns", async () => {
  // The launch-suspension seam for the PROCESS path: a controlled launch
  // handed to claimFork stands in for the forkGate launch that suspends on
  // its preflight/launch probes. The window the old own()-after-await left:
  // finalize used to be able to close its final empty pass before the fork
  // landed, making the cancellation rejection observable while the child's
  // termination was not yet awaited.
  const controller = new AbortController();
  const cancellation = createRunCancellation({ ...request("", "/run-dir"), signal: controller.signal });
  let settleLaunch!: (fork: ForkedGate) => void;
  const launch = new Promise<ForkedGate>((resolve) => { settleLaunch = resolve; });
  let cutStarted = false;
  let settleCut!: () => void;
  const cut = new Promise<void>((resolve) => { settleCut = resolve; });
  const fork: ForkedGate = {
    gate: "ci",
    join: async () => { throw new Error("a cut fork is never joined"); },
    abort: async () => { cutStarted = true; await cut; },
  };
  const claimed = cancellation.claimFork(launch);
  controller.abort();
  // The rejection is observable now; the drain must still be open.
  await assert.rejects(cancellation.cancelled, (error: unknown) => error instanceof RunReviewError && /cancelled/.test(error.message));
  let finalized = false;
  const draining = cancellation.finalize().then(() => { finalized = true; });
  // A regression to own()-after-await closes finalize on its first (empty)
  // pass immediately: give it every macrotask chance to do exactly that.
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  assert.equal(finalized, false, "finalize must stay pending while a claimed launch has not landed");
  settleLaunch(fork);
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  assert.equal(finalized, false, "finalize must stay pending while the landed fork's cut is outstanding");
  settleCut();
  // Hang guard: a drain that never completes fails here instead of hanging
  // the suite (same pattern as the gate tests above).
  const escaped = await Promise.race([
    draining.then(() => true),
    new Promise<boolean>((resolve) => { setTimeout(() => resolve(false), 2000); }),
  ]);
  assert.equal(escaped, true, "finalize completes once the landed fork's termination has");
  assert.equal(cutStarted, true, "the landed fork was cut");
  assert.equal(await claimed, fork, "the claim hands the landed fork to the caller");
});

test("#1183: a claimed launch that is refused drains finalize and surfaces the refusal to the claimer", async () => {
  const controller = new AbortController();
  const cancellation = createRunCancellation({ ...request("", "/run-dir"), signal: controller.signal });
  let refuseLaunch!: (error: Error) => void;
  const launch = new Promise<ForkedGate>((_resolve, reject) => { refuseLaunch = reject; });
  const claimed = cancellation.claimFork(launch);
  controller.abort();
  // The unsettled claim keeps the drain open exactly like a landing one…
  let finalized = false;
  const draining = cancellation.finalize().then(() => { finalized = true; });
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  assert.equal(finalized, false, "finalize must stay pending while a claimed launch has not settled");
  // …and once the launch is refused, nothing was ever launched, so the drain
  // completes rather than hanging or waiting on a fork that never lands.
  refuseLaunch(new GateLaunchError("ci", "launch refused"));
  const escaped = await Promise.race([
    draining.then(() => true),
    new Promise<boolean>((resolve) => { setTimeout(() => resolve(false), 2000); }),
  ]);
  assert.equal(escaped, true, "finalize drains a refused claimed launch");
  await assert.rejects(claimed, (error: unknown) => error instanceof GateLaunchError && /launch refused/.test(error.message));
});

test("#1183: an abort inside the real fork launch window refuses the spawn with no child un-awaited", async () => {
  // Same race against the REAL process path: the claim registers before
  // forkGate suspends on its pgrep preflight, and the abort is delivered
  // synchronously right after the claim — spawn can only ever happen a
  // macrotask later, so this deterministically lands inside the launch
  // suspension. runProcess then refuses the pre-aborted launch, forkGate
  // surfaces the refusal, and the claim drain completes cleanly: no child
  // exists to outlive the run un-awaited.
  const controller = new AbortController();
  const cancellation = createRunCancellation({ ...request("", "/run-dir"), signal: controller.signal });
  const claimed = cancellation.claimFork(forkGate("ci", {
    file: "bash",
    args: ["-c", "sleep 60"],
    envAllowlist: ["PATH", "HOME"],
  }, {
    ambientEnv: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
    scope: cancellation.scope,
  }));
  controller.abort();
  const escaped = await Promise.race([
    cancellation.finalize().then(() => true),
    new Promise<boolean>((resolve) => { setTimeout(() => resolve(false), 5000); }),
  ]);
  assert.equal(escaped, true, "finalize drains the real refused launch");
  await assert.rejects(claimed, (error: unknown) => error instanceof GateLaunchError && /cancelled before launch/.test(error.message));
});

test("a completed run detaches from the caller's signal", async () => {
  const server = await startMockServer((_req, _body, res) => { res.setHeader("Content-Type", "application/json"); res.setHeader("Connection", "close"); res.end(terminalVerdictBody()); });
  const f = gitFixture();
  const controller = new AbortController();
  try {
    const result = await runReviewEngine({ ...gitRequest(server.url, f), signal: controller.signal }, gitDeps(f));
    assert.equal(result.outputs.verdict, "approve");
    assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
  } finally { await server.close(); f.cleanup(); }
});

test("a symlinked artifact name in the run dir cannot escape the engine's write boundary", async () => {
  // Required-check pin (edge-case paths): a full engine run whose run dir
  // carries a planted symlink must refuse the mirrored write outside it.
  // The git fixture lets the run complete, so guarded artifact writes
  // actually happen against the planted symlink.
  const server = await startMockServer((_req, _body, res) => { res.setHeader("Content-Type", "application/json"); res.setHeader("Connection", "close"); res.end(terminalVerdictBody()); });
  const f = gitFixture();
  const outside = join(f.root, "outside");
  mkdirSync(outside);
  const outsideFile = join(outside, "verdict.txt");
  writeFileSync(outsideFile, "SENTINEL");
  symlinkSync(outsideFile, join(f.runDir, "verdict.txt"));
  try {
    const result = await runReviewEngine(gitRequest(server.url, f), gitDeps(f));
    // The in-memory artifact bus is authoritative, so the review completes…
    assert.equal(result.outputs.verdict, "approve");
    // …but the guarded disk mirror refused to follow the symlink out.
    assert.equal(readFileSync(outsideFile, "utf8"), "SENTINEL", "nothing was written through the symlink");
  } finally { await server.close(); f.cleanup(); }
});

test("a null byte in the CLI request's runDir fails clean without writing outside", async () => {
  // Required-check pin (edge-case paths): the engine CLI boundary never
  // throws an unsurfaced error and never writes through a poisoned path.
  const server = await startMockServer(engineCliGithubHandler());
  const f = fixture();
  try {
    const poisoned = `${f.runDir}\u0000escape`;
    const data = { ...request(server.url, poisoned), workspace: f.root, runDir: poisoned, outputsSink: "/dev/null", stepSummaryPath: "", persistArtifacts: true, ambient: { GITHUB_API_URL: server.url } };
    const file = join(f.root, "nul-request.json");
    writeFileSync(file, JSON.stringify(data));
    const code = await engineMain(["--request", file]);
    assert.ok(code === 0 || code === 1, `clean exit code, got ${code}`);
    // The review really ran (platform reads and the model call reached the
    // mock endpoint) while every disk mirror was refused: the untouched real
    // run dir holds nothing.
    assert.ok(server.requests.length > 0, "the pipeline executed against the mocked endpoints");
    assert.ok(!existsSync(join(f.runDir, "review-request.json")), "no artifacts in the real run dir");
    assert.deepEqual(readdirSync(f.runDir), [], "the real run dir stayed empty");
  } finally { await server.close(); f.cleanup(); }
});

test("engineMain accepts an explicit request file and reports usage errors", async () => {
  const server = await startMockServer(engineCliGithubHandler());
  const f = fixture();
  try {
    const data = { ...request(server.url, f.runDir), workspace: f.root, runDir: f.runDir, outputsSink: "/dev/null", stepSummaryPath: "", persistArtifacts: true, ambient: { GITHUB_API_URL: server.url } };
    const file = join(f.root, "request.json");
    writeFileSync(file, JSON.stringify(data));
    assert.equal(await engineMain(["--request", file]), 0);
    assert.ok(existsSync(join(f.runDir, "review-request.json")));
    assert.equal(await engineMain(["--nope"]), 2);
  } finally { await server.close(); f.cleanup(); }
});

// ── #726: engine-owned admission (precheck/fingerprint decision) ─────────

/** Admission fixtures pin deterministic fingerprints, so deep_review=auto
 * (the contract default, whose failed selection injects a per-run unique
 * sentinel into the config hash) is explicitly off. */
const admissionInputs = { ...inputs, "deep-review": "false" };

function admissionRequest(
  aiBaseUrl: string,
  runDir: string,
  overrides: Partial<ReviewRequest> & { inputsOverrides?: Record<string, string> } = {},
): ReviewRequest {
  const { inputsOverrides, ...rest } = overrides;
  return {
    ...request(aiBaseUrl, runDir),
    inputs: { ...admissionInputs, "ai-base-url": aiBaseUrl, ...inputsOverrides },
    ...rest,
  };
}

test("engine admission: a fresh event is admitted and the review runs", async () => {
  const server = await startMockServer((_req, _body, res) => { res.setHeader("Content-Type", "application/json"); res.end(terminalVerdictBody()); });
  const f = gitFixture();
  try {
    const result = await runReviewEngine(
      admissionRequest(server.url, f.runDir, { headSha: f.headSha, event: { name: "pull_request", action: "synchronize" }, eventHeadSha: f.headSha }),
      { ...engineDeps(f.root, f.runDir), adapter: admissionAdapter({ headSha: f.headSha, baseSha: f.baseSha }) },
    );
    assert.equal(result.shouldReview, true);
    assert.equal(result.skipReason, "");
    assert.equal(result.outputs.verdict, "approve");
    assert.equal(result.admission.should_review, "true");
    assert.equal(result.admission.head_sha, f.headSha);
    assert.equal(result.admission.base_sha, f.baseSha);
    assert.equal(result.admission.is_fork_pr, "false");
    assert.equal(result.admissionBaseSha, f.baseSha);
  } finally { await server.close(); f.cleanup(); }
});

test("engine admission: a failed PR lookup fails the run, never a green skip (#1312)", async () => {
  // Pins the host-level half of the #1312 doctrine: the null lookup rejects
  // through the engine, so no host adapter can turn a forge/API outage into
  // a successful no-review result without tripping this test.
  const server = await startMockServer((_req, _body, res) => { res.setHeader("Content-Type", "application/json"); res.end(verdictBody()); });
  const f = fixture();
  try {
    await assert.rejects(
      runReviewEngine(
        admissionRequest(server.url, f.runDir, { event: { name: "pull_request", action: "synchronize" }, eventHeadSha: "a".repeat(40) }),
        { ...engineDeps(f.root, f.runDir), adapter: admissionAdapter({ getPr: async () => null }) },
      ),
      /Could not read pull request .*refusing to treat a forge\/API lookup failure as a successful review skip/,
    );
    assert.equal(server.requests.length, 0, "a failed admission lookup must never reach the model");
  } finally { await server.close(); f.cleanup(); }
});

test("engine admission: an unchanged diff with a stored fingerprint skips with no model spend", async () => {
  const server = await startMockServer((_req, _body, res) => { res.setHeader("Content-Type", "application/json"); res.end(terminalVerdictBody()); });
  const f = gitFixture();
  try {
    const first = await runReviewEngine(admissionRequest(server.url, f.runDir, { headSha: f.headSha }), { ...engineDeps(f.root, f.runDir), adapter: admissionAdapter({ headSha: f.headSha, baseSha: f.baseSha }) });
    assert.equal(first.shouldReview, true);
    const fingerprint = first.diffFingerprint;
    assert.match(fingerprint, /\|cfg:/);
    const requestsAfterFirst = server.requests.length;
    assert.ok(requestsAfterFirst > 0, "the first run reached the model");
    const runDir2 = join(f.root, "run-2");
    mkdirSync(runDir2);
    const second = await runReviewEngine(
      admissionRequest(server.url, runDir2, { headSha: f.headSha }),
      {
        ...engineDeps(f.root, runDir2),
        adapter: admissionAdapter({
          headSha: f.headSha,
          baseSha: f.baseSha,
          comments: [{ body: `<!-- ai-pr-reviewer -->
<!-- ai-pr-review-fingerprint:${fingerprint} -->
`, author: "ci-bot" }],
          identity: "ci-bot",
        }),
      },
    );
    assert.equal(second.shouldReview, false);
    assert.equal(second.skipReason, "diff-unchanged");
    assert.equal(second.diffFingerprint, fingerprint);
    // A plain fingerprint skip carries no resolved SHAs (the precheck skip
    // surface leaves head/base empty); the review path resolves them.
    assert.equal(second.admissionBaseSha, "");
    assert.equal(second.outputs.verdict, "");
    assert.equal(server.requests.length, requestsAfterFirst, "the skip made no model call");
  } finally { await server.close(); f.cleanup(); }
});

test("engine admission: a diff-unchanged skip carries the previous verdict on the result", async () => {
  const server = await startMockServer((_req, _body, res) => { res.setHeader("Content-Type", "application/json"); res.end(verdictBody()); });
  const f = fixture();
  try {
    const first = await runReviewEngine(admissionRequest(server.url, f.runDir), { ...engineDeps(f.root, f.runDir), adapter: admissionAdapter() });
    const fingerprint = first.diffFingerprint;
    const requestsAfterFirst = server.requests.length;
    const runDir2 = join(f.root, "run-2");
    mkdirSync(runDir2);
    const second = await runReviewEngine(
      admissionRequest(server.url, runDir2),
      {
        ...engineDeps(f.root, runDir2),
        adapter: admissionAdapter({
          comments: [{
            body: `<!-- ai-pr-reviewer -->
<!-- ai-pr-review-fingerprint:${fingerprint} -->
<!-- ai-pr-reviewer: {"review_result":"clean","head_sha":"${"a".repeat(40)}"} -->
`,
            author: "ci-bot",
          }],
          identity: "ci-bot",
        }),
      },
    );
    assert.equal(second.shouldReview, false);
    assert.equal(second.skipReason, "diff-unchanged");
    assert.equal(second.admission.verdict, "approve");
    assert.equal(second.admission.verdict_source, "carry_forward");
    assert.equal(second.admission.review_result, "clean");
    assert.equal(second.admission.head_sha, "a".repeat(40));
    assert.equal(server.requests.length, requestsAfterFirst, "the carried skip made no model call at all");
  } finally { await server.close(); f.cleanup(); }
});

test("engine admission: a stale gate head sha skips superseded-head with no model spend", async () => {
  const server = await startMockServer((_req, _body, res) => { res.setHeader("Content-Type", "application/json"); res.end(verdictBody()); });
  const f = fixture();
  try {
    const result = await runReviewEngine(
      admissionRequest(server.url, f.runDir, {
        event: { name: "issue_comment", action: "created", comment: { id: 5, body: "/ai-review", user: "maintainer" } },
        ambient: { PR_REVIEWER_GATE_HEAD_SHA: "c".repeat(40) },
        inputsOverrides: { "rereview-command": "/ai-review" },
      }),
      {
        ...engineDeps(f.root, f.runDir),
        adapter: admissionAdapter({
          ghApi: async (endpoint) => endpoint.includes("/collaborators/") ? { data: { permission: "write" } } : { error: "not served" },
        }),
      },
    );
    assert.equal(result.shouldReview, false);
    assert.equal(result.skipReason, "superseded-head");
    assert.equal(server.requests.length, 0, "the superseded skip made no model call");
  } finally { await server.close(); f.cleanup(); }
});

test("engine admission: force rereview intent reviews despite a stored fingerprint", async () => {
  const server = await startMockServer((_req, _body, res) => { res.setHeader("Content-Type", "application/json"); res.end(terminalVerdictBody()); });
  const f = gitFixture();
  try {
    const first = await runReviewEngine(admissionRequest(server.url, f.runDir, { headSha: f.headSha }), { ...engineDeps(f.root, f.runDir), adapter: admissionAdapter({ headSha: f.headSha, baseSha: f.baseSha }) });
    const fingerprint = first.diffFingerprint;
    const requestsAfterFirst = server.requests.length;
    const runDir2 = join(f.root, "run-2");
    mkdirSync(runDir2);
    const second = await runReviewEngine(
      admissionRequest(server.url, runDir2, { headSha: f.headSha, event: { name: "pull_request", action: "labeled", label: { name: "ai-review" } } }),
      {
        ...engineDeps(f.root, runDir2),
        adapter: admissionAdapter({
          headSha: f.headSha,
          baseSha: f.baseSha,
          comments: [{ body: `<!-- ai-pr-reviewer -->
<!-- ai-pr-review-fingerprint:${fingerprint} -->
`, author: "ci-bot" }],
          identity: "ci-bot",
        }),
      },
    );
    assert.equal(second.shouldReview, true);
    assert.ok(server.requests.length > requestsAfterFirst, "the forced re-review reached the model");
  } finally { await server.close(); f.cleanup(); }
});

test("engine admission: forceRereview projects to precheck's FORCE_REVIEW gate", async () => {
  const server = await startMockServer((_req, _body, res) => { res.setHeader("Content-Type", "application/json"); res.end(terminalVerdictBody()); });
  const f = gitFixture();
  try {
    const first = await runReviewEngine(admissionRequest(server.url, f.runDir, { headSha: f.headSha }), { ...engineDeps(f.root, f.runDir), adapter: admissionAdapter({ headSha: f.headSha, baseSha: f.baseSha }) });
    const fingerprint = first.diffFingerprint;
    const stored = {
      headSha: f.headSha,
      baseSha: f.baseSha,
      comments: [{ body: `<!-- ai-pr-reviewer -->
<!-- ai-pr-review-fingerprint:${fingerprint} -->
`, author: "ci-bot" }],
      identity: "ci-bot",
    };
    // Without the intent the stored fingerprint still skips…
    const runDir2 = join(f.root, "run-2");
    mkdirSync(runDir2);
    const skipped = await runReviewEngine(
      admissionRequest(server.url, runDir2, { headSha: f.headSha, forceRereview: false }),
      { ...engineDeps(f.root, runDir2), adapter: admissionAdapter(stored) },
    );
    assert.equal(skipped.shouldReview, false);
    assert.equal(skipped.skipReason, "diff-unchanged");
    const requestsAfterSkip = server.requests.length;
    // …and with it the same request reviews afresh.
    const runDir3 = join(f.root, "run-3");
    mkdirSync(runDir3);
    const forced = await runReviewEngine(
      admissionRequest(server.url, runDir3, { headSha: f.headSha, forceRereview: true }),
      { ...engineDeps(f.root, runDir3), adapter: admissionAdapter(stored) },
    );
    assert.equal(forced.shouldReview, true);
    assert.ok(server.requests.length > requestsAfterSkip, "the forced re-review reached the model");
  } finally { await server.close(); f.cleanup(); }
});

test("engine admission: an explicit head pin that no longer matches skips superseded-head with no model spend", async () => {
  const server = await startMockServer((_req, _body, res) => { res.setHeader("Content-Type", "application/json"); res.end(verdictBody()); });
  const f = fixture();
  try {
    const result = await runReviewEngine(
      admissionRequest(server.url, f.runDir, { headSha: "c".repeat(40) }),
      { ...engineDeps(f.root, f.runDir), adapter: admissionAdapter() },
    );
    assert.equal(result.shouldReview, false);
    assert.equal(result.skipReason, "superseded-head");
    assert.equal(result.reviewedHeadSha, "a".repeat(40), "the skip carries admission's resolved head");
    assert.equal(server.requests.length, 0, "the superseded skip made no model call");
  } finally { await server.close(); f.cleanup(); }
});

test("engine admission: a matching head pin is the verified reviewed head on the result", async () => {
  const server = await startMockServer((_req, _body, res) => { res.setHeader("Content-Type", "application/json"); res.end(verdictBody()); });
  const f = fixture();
  try {
    const result = await runReviewEngine(
      admissionRequest(server.url, f.runDir, { headSha: "a".repeat(40) }),
      { ...engineDeps(f.root, f.runDir), adapter: admissionAdapter() },
    );
    assert.equal(result.shouldReview, true);
    assert.equal(result.reviewedHeadSha, "a".repeat(40));
    assert.equal(result.isForkPr, "false");
  } finally { await server.close(); f.cleanup(); }
});

test("engine admission: contradictory event and head pins reject before any adapter or model call", async () => {
  const server = await startMockServer((_req, _body, res) => { res.setHeader("Content-Type", "application/json"); res.end(verdictBody()); });
  const f = fixture();
  try {
    await assert.rejects(
      runReviewEngine(
        admissionRequest(server.url, f.runDir, { headSha: "c".repeat(40), eventHeadSha: "a".repeat(40) }),
        engineDeps(f.root, f.runDir),
      ),
      (error: unknown) => error instanceof RunReviewError && /contradictory request: eventHeadSha/.test(error.message),
    );
    assert.equal(server.requests.length, 0, "nothing reached the model");
  } finally { await server.close(); f.cleanup(); }
});

test("the Action env adapter and the engine produce identical admission decisions", async () => {
  const server = await startMockServer((_req, _body, res) => { res.setHeader("Content-Type", "application/json"); res.end(verdictBody()); });
  const f = fixture();
  try {
    // One engine run to learn the deterministic broad fingerprint…
    const first = await runReviewEngine(admissionRequest(server.url, f.runDir), { ...engineDeps(f.root, f.runDir), adapter: admissionAdapter() });
    const fingerprint = first.diffFingerprint;
    // …then the SAME fixture (same inputs, same event, same stored marker)
    // through both paths, with a fresh adapter per path.
    const stored = { comments: [{ body: `<!-- ai-pr-reviewer -->
<!-- ai-pr-review-fingerprint:${fingerprint} -->
`, author: "ci-bot" }], identity: "ci-bot" };
    const event = { name: "pull_request", action: "synchronize" } as const;
    const eventHeadSha = "a".repeat(40);
    const adapterResult = await runReview({
      env: { GITHUB_OUTPUT: "/dev/null" },
      inputs: { ...admissionInputs, "ai-base-url": server.url },
      runDir: join(f.root, "adapter-run"),
      workspace: f.root,
      platformAdapter: admissionAdapter(stored),
      event,
      eventHeadSha,
      quiet: true,
    });
    const engineRunDir = join(f.root, "engine-run");
    mkdirSync(engineRunDir);
    const engineResult = await runReviewEngine(
      admissionRequest(server.url, engineRunDir, { event, eventHeadSha }),
      { ...engineDeps(f.root, engineRunDir), adapter: admissionAdapter(stored) },
    );
    assert.equal(engineResult.shouldReview, adapterResult.shouldReview);
    assert.equal(engineResult.skipReason, adapterResult.skipReason);
    assert.equal(engineResult.diffFingerprint, adapterResult.diffFingerprint);
    assert.equal(engineResult.admissionBaseSha, adapterResult.admissionBaseSha);
    for (const key of ["should_review", "skip_reason", "diff_fingerprint", "head_sha", "base_sha", "is_fork_pr", "resolved_platform", "effective_forgejo_api_url"] as const) {
      assert.equal(engineResult.admission[key], adapterResult.admission[key], key);
    }
    // And a fresh-diff run through both paths must also agree (review case).
    const adapterFresh = await runReview({
      env: { GITHUB_OUTPUT: "/dev/null" },
      inputs: { ...admissionInputs, "ai-base-url": server.url },
      runDir: join(f.root, "adapter-fresh"),
      workspace: f.root,
      platformAdapter: admissionAdapter(),
      event,
      eventHeadSha,
      quiet: true,
    });
    const engineFreshRunDir = join(f.root, "engine-fresh");
    mkdirSync(engineFreshRunDir);
    const engineFresh = await runReviewEngine(
      admissionRequest(server.url, engineFreshRunDir, { event, eventHeadSha }),
      { ...engineDeps(f.root, engineFreshRunDir), adapter: admissionAdapter() },
    );
    assert.equal(engineFresh.shouldReview, true);
    assert.equal(adapterFresh.shouldReview, true);
    assert.equal(engineFresh.diffFingerprint, adapterFresh.diffFingerprint);
    assert.equal(engineFresh.admissionBaseSha, adapterFresh.admissionBaseSha);
  } finally { await server.close(); f.cleanup(); }
});

// ── #726 review: admission seams pinned ──────────────────────────────────

test("engine admission: onAdmission is not invoked when admission skips", async () => {
  const server = await startMockServer((_req, _body, res) => { res.setHeader("Content-Type", "application/json"); res.end(verdictBody()); });
  const f = fixture();
  try {
    const first = await runReviewEngine(admissionRequest(server.url, f.runDir), { ...engineDeps(f.root, f.runDir), adapter: admissionAdapter() });
    const fingerprint = first.diffFingerprint;
    const runDir2 = join(f.root, "run-2");
    mkdirSync(runDir2);
    let calls = 0;
        const second = await runReviewEngine(
          admissionRequest(server.url, runDir2),
      {
        ...engineDeps(f.root, runDir2),
        adapter: admissionAdapter({
          comments: [{ body: `<!-- ai-pr-reviewer -->
<!-- ai-pr-review-fingerprint:${fingerprint} -->
`, author: "ci-bot" }],
          identity: "ci-bot",
        }),
        onAdmission: () => { calls += 1; },
      },
    );
    assert.equal(second.shouldReview, false);
    assert.equal(second.skipReason, "diff-unchanged");
    assert.equal(calls, 0, "onAdmission never fired on a skipped admission");
    assert.ok(!existsSync(join(runDir2, "verdict.txt")), "no review ran past the skip");
  } finally { await server.close(); f.cleanup(); }
});

test("engine admission: a throwing onAdmission fails the run before any review stage", async () => {
  const server = await startMockServer((_req, _body, res) => { res.setHeader("Content-Type", "application/json"); res.end(verdictBody()); });
  const f = fixture();
  try {
    await assert.rejects(
      runReviewEngine(
        admissionRequest(server.url, f.runDir),
        {
          ...engineDeps(f.root, f.runDir),
          adapter: admissionAdapter(),
          onAdmission: () => { throw new Error("ack reaction exploded"); },
        },
      ),
      /ack reaction exploded/,
    );
    assert.ok(!existsSync(join(f.runDir, "verdict.txt")), "no verdict was produced");
    assert.equal(server.requests.length, 0, "the model was never reached");
  } finally { await server.close(); f.cleanup(); }
});

test("admission stage env keeps the Action fingerprint config byte-identical", () => {
  const contract = validateContract(V3_CONTRACT);
  const workspace = "/checkouts/pr";
  // A representative fully-populated Action env: contract inputs as the
  // runner exports them (INPUT_<ID>), runner ambient context, and the
  // derived bindings actionMain computes. Everything is a defined string —
  // collectConfigLines skips nothing on either side.
  const env: NodeJS.ProcessEnv = {
    "INPUT_GITHUB-TOKEN": "tok",
    "INPUT_REPO": "o/r",
    "INPUT_PR-NUMBER": "7",
    "INPUT_AI-BASE-URL": "https://model.invalid",
    "INPUT_AI-MODEL": "m",
    "INPUT_AI-STREAM": "false",
    "INPUT_AI-API-KEY": "k",
    "INPUT_DEEP-REVIEW": "false",
    "INPUT_TOOL-MODE": "off",
    "INPUT_COMMENT-MARKER": "<!-- ai-pr-reviewer -->",
    "INPUT_PUBLISH-MODE": "comment",
    GITHUB_REPOSITORY: "o/r",
    GITHUB_SERVER_URL: "https://github.com",
    GITHUB_ACTION_REF: "v3",
    GITHUB_WORKSPACE: workspace,
    GITHUB_API_URL: "https://api.github.com",
    PLATFORM: "github",
    PR_NUMBER: "7",
    EVENT_HEAD_SHA: "a".repeat(40),
  };
  const request: ReviewRequest = {
    repository: env.GITHUB_REPOSITORY ?? "",
    prNumber: env.PR_NUMBER ?? "",
    headSha: "",
    baseRef: "",
    isForkPr: "",
    platform: env.PLATFORM ?? "",
    forgejoApiUrl: env.FORGEJO_API_URL ?? "",
    ciChecksFile: "",
    inputs: rawInputsFromEnv(contract, env),
    ambient: env,
    triggerReason: "push",
    forceRereview: false,
    ...(env.EVENT_HEAD_SHA !== undefined ? { eventHeadSha: env.EVENT_HEAD_SHA } : {}),
  };
  const admissionLines = collectConfigLines(admissionStageEnv(contract, request, workspace));
  const actionLines = collectConfigLines(actionStageEnv(env) as Record<string, string>);
  assert.deepEqual(admissionLines, actionLines, "the fingerprint config hash inputs are byte-identical");
});

// #1678 alias, #1683 review: the engine's pre-admission env binds the forge token
// for the read adapter, so the alias must be honored there exactly as in
// `actionStageEnv` — the same credential, not the GitHub fallback.
test("admission stage env honors the GITEA_TOKEN alias like the action stage env", () => {
  const contract = validateContract(V3_CONTRACT);
  const workspace = "/checkouts/pr";
  const env: NodeJS.ProcessEnv = {
    "INPUT_GITHUB-TOKEN": "tok",
    "INPUT_REPO": "o/r",
    "INPUT_PR-NUMBER": "7",
    "INPUT_AI-BASE-URL": "https://model.invalid",
    "INPUT_AI-MODEL": "m",
    "INPUT_PLATFORM": "gitea",
    "INPUT_FORGEJO-API-URL": "https://gitea.example.invalid",
    GITHUB_REPOSITORY: "o/r",
    GITHUB_SERVER_URL: "https://gitea.example.invalid",
    GITHUB_WORKSPACE: workspace,
    GITEA_TOKEN: "gitea-pat",
  };
  const request: ReviewRequest = {
    repository: "o/r",
    prNumber: "7",
    headSha: "",
    baseRef: "",
    isForkPr: "",
    platform: "gitea",
    forgejoApiUrl: "https://gitea.example.invalid",
    ciChecksFile: "",
    inputs: rawInputsFromEnv(contract, env),
    ambient: env,
    triggerReason: "push",
    forceRereview: false,
  };
  const admission = admissionStageEnv(contract, request, workspace) as Record<string, string>;
  const action = actionStageEnv(env) as Record<string, string>;
  assert.equal(admission.FORGEJO_TOKEN, "gitea-pat");
  assert.equal(action.FORGEJO_TOKEN, "gitea-pat");
  assert.equal(forgejoTokenFromEnv(admission), forgejoTokenFromEnv(action));

  // Integration mode binds no token in either path, alias included. (A Gitea
  // platform would be refused by config validation outright, so this checks the
  // family's own integration path.)
  const integrationEnv: NodeJS.ProcessEnv = {
    ...env,
    "INPUT_PLATFORM": "forgejo",
    "INPUT_FORGEJO-AUTH-METHOD": "authorized_integration",
    "INPUT_FORGEJO-AUTHORIZED-INTEGRATION-AUDIENCE": "aud",
  };
  const integrationAdmission = admissionStageEnv(
    contract,
    { ...request, platform: "forgejo", inputs: rawInputsFromEnv(contract, integrationEnv) },
    workspace,
  ) as Record<string, string>;
  assert.equal(integrationAdmission.FORGEJO_TOKEN, "");
  assert.equal(actionStageEnv(integrationEnv).FORGEJO_TOKEN, "");
});

// #1683 review: the family chain has ONE definition (the seam's
// `bindForgejoToken`, which both stage envs call), so the two lanes cannot
// drift on the alias or on the precedence. This pins the observable property:
// for every credential shape, both lanes bind the same credential — the one
// the family resolver reads back.
test("the action and admission stage envs bind the family token through one chain", () => {
  const contract = validateContract(V3_CONTRACT);
  const workspace = "/checkouts/pr";
  const shapes: Array<{ name: string; ambient: Record<string, string>; expected: string }> = [
    {
      name: "the family's own name wins",
      ambient: { FORGEJO_TOKEN: "family-pat", GITEA_TOKEN: "alias-pat" },
      expected: "family-pat",
    },
    {
      name: "the alias wins over the GitHub fallback",
      ambient: { GITEA_TOKEN: "alias-pat" },
      expected: "alias-pat",
    },
    {
      name: "the GitHub credential is the last resort",
      ambient: {},
      expected: "runner-pat",
    },
  ];
  for (const shape of shapes) {
    const env: NodeJS.ProcessEnv = {
      "INPUT_GITHUB-TOKEN": "runner-pat",
      "INPUT_REPO": "o/r",
      "INPUT_PR-NUMBER": "7",
      "INPUT_AI-BASE-URL": "https://model.invalid",
      "INPUT_AI-MODEL": "m",
      "INPUT_PLATFORM": "gitea",
      "INPUT_FORGEJO-API-URL": "https://gitea.example.invalid",
      GITHUB_REPOSITORY: "o/r",
      GITHUB_SERVER_URL: "https://gitea.example.invalid",
      GITHUB_WORKSPACE: workspace,
      ...shape.ambient,
    };
    const request: ReviewRequest = {
      repository: "o/r",
      prNumber: "7",
      headSha: "",
      baseRef: "",
      isForkPr: "",
      platform: "gitea",
      forgejoApiUrl: "https://gitea.example.invalid",
      ciChecksFile: "",
      inputs: rawInputsFromEnv(contract, env),
      ambient: env,
      triggerReason: "push",
      forceRereview: false,
    };
    const action = actionStageEnv(env) as Record<string, string>;
    const admission = admissionStageEnv(contract, request, workspace) as Record<string, string>;
    assert.equal(action.FORGEJO_TOKEN, shape.expected, shape.name);
    assert.equal(admission.FORGEJO_TOKEN, shape.expected, shape.name);
    // The resolver reads back exactly what the stage bound.
    assert.equal(forgejoTokenFromEnv(action), shape.expected, shape.name);
    assert.equal(forgejoTokenFromEnv(admission), shape.expected, shape.name);
  }
});

// #1635 (PR #1638 review): the compaction watermark reaches the precheck
// fingerprint through the WORKFLOW INPUT — the admission env is what
// `collectConfigLines` hashes, and the input is projected into it. A changed
// watermark therefore invalidates a cached review instead of skipping it.
// The repository-config file cannot set the input at all (it is not
// repo-configurable), so there is no second source that could miss the
// fingerprint — see tests-v3/repository-config.test.ts.
test("a configured compaction watermark reaches the admission fingerprint", () => {
  const contract = validateContract(V3_CONTRACT);
  const workspace = "/checkouts/pr";
  const env: NodeJS.ProcessEnv = {
    "INPUT_GITHUB-TOKEN": "tok",
    "INPUT_REPO": "o/r",
    "INPUT_PR-NUMBER": "7",
    "INPUT_AI-BASE-URL": "https://model.invalid",
    "INPUT_AI-MODEL": "m",
    "INPUT_AI-API-KEY": "k",
    "INPUT_TOOL-MAX-CONVERSATION-TOKENS": "60000",
    GITHUB_REPOSITORY: "o/r",
    GITHUB_WORKSPACE: workspace,
  };
  const request: ReviewRequest = {
    repository: env.GITHUB_REPOSITORY ?? "",
    prNumber: env.PR_NUMBER ?? "",
    headSha: "",
    baseRef: "",
    isForkPr: "",
    platform: "github",
    forgejoApiUrl: "",
    ciChecksFile: "",
    inputs: rawInputsFromEnv(contract, env),
    ambient: env,
    triggerReason: "push",
    forceRereview: false,
  };
  const lines = collectConfigLines(admissionStageEnv(contract, request, workspace));
  assert.ok(lines.includes("TOOL_MAX_CONVERSATION_TOKENS=60000"), "the watermark is part of the admission config hash");
  // The property the line exists for: a DIFFERENT watermark must produce a
  // different config hash, so a cached review is invalidated instead of
  // skipped.
  const hashOf = (value: string) => computeConfigHash(collectConfigLines(admissionStageEnv(contract, {
    ...request,
    inputs: rawInputsFromEnv(contract, { ...env, "INPUT_TOOL-MAX-CONVERSATION-TOKENS": value }),
  }, workspace)));
  assert.notEqual(hashOf("60000"), hashOf("40000"));
  // The unset shape (the contract default) contributes nothing — an existing
  // installation's cached reviews stay valid across the upgrade.
  assert.notEqual(hashOf(""), hashOf("60000"));
});

// #1929: the EFFECTIVE source-host authority reaches the same fingerprint
// through the two workflow inputs. The admission env is what
// `collectConfigLines` hashes, and `loadConfig` merges the list with the mode
// before `stageEnvFromConfig` projects it, so an appended or narrowed
// allowlist invalidates a cached review instead of replaying one that could
// read a different set of hosts. The repository config file cannot set either
// input, so there is no second source that could miss the fingerprint.
test("the allowed source-host list and its mode reach the admission fingerprint", () => {
  const contract = validateContract(V3_CONTRACT);
  const workspace = "/checkouts/pr";
  const env: NodeJS.ProcessEnv = {
    "INPUT_GITHUB-TOKEN": "tok",
    "INPUT_REPO": "o/r",
    "INPUT_PR-NUMBER": "7",
    "INPUT_AI-BASE-URL": "https://model.invalid",
    "INPUT_AI-MODEL": "m",
    "INPUT_AI-API-KEY": "k",
    GITHUB_REPOSITORY: "o/r",
    GITHUB_WORKSPACE: workspace,
  };
  const request: ReviewRequest = {
    repository: env.GITHUB_REPOSITORY ?? "",
    prNumber: env.PR_NUMBER ?? "",
    headSha: "",
    baseRef: "",
    isForkPr: "",
    platform: "github",
    forgejoApiUrl: "",
    ciChecksFile: "",
    inputs: rawInputsFromEnv(contract, env),
    ambient: env,
    triggerReason: "push",
    forceRereview: false,
  };
  const linesOf = (extra: Record<string, string>) => collectConfigLines(admissionStageEnv(contract, {
    ...request,
    inputs: rawInputsFromEnv(contract, { ...env, ...extra }),
  }, workspace));
  // The untouched configuration states no deviation, so it contributes nothing.
  assert.deepEqual(linesOf({}).filter((line) => line.startsWith("ALLOWED_SOURCE_HOSTS=")), []);
  const hashOf = (extra: Record<string, string>) => computeConfigHash(linesOf(extra));
  // An extension and a narrowing are each a different authority from the default.
  const appended = { "INPUT_ALLOWED-SOURCE-HOSTS": "mirror.internal.example", "INPUT_ALLOWED-SOURCE-HOSTS-MODE": "append" };
  const narrowed = { "INPUT_ALLOWED-SOURCE-HOSTS": "mirror.internal.example" };
  assert.notEqual(hashOf(appended), hashOf({}));
  assert.notEqual(hashOf(narrowed), hashOf({}));
  assert.notEqual(hashOf(appended), hashOf(narrowed));
  // The line an append produces carries BOTH the added host and the defaults it
  // kept, which is the whole point of the mode.
  const appendedLine = linesOf(appended).find((line) => line.startsWith("ALLOWED_SOURCE_HOSTS=")) ?? "";
  for (const host of ["mirror.internal.example", "github.com", "quay.io"]) {
    assert.ok(appendedLine.includes(host), host);
  }
  // An append with nothing to add is not a change of authority, and the same
  // authority spelled in another order is not one either.
  assert.equal(hashOf({ "INPUT_ALLOWED-SOURCE-HOSTS-MODE": "append" }), hashOf({}));
  assert.equal(
    hashOf({ "INPUT_ALLOWED-SOURCE-HOSTS": "quay.io,github.com" }),
    hashOf({ "INPUT_ALLOWED-SOURCE-HOSTS": " GitHub.com ,,quay.io " }),
  );
});

test("review-request.json records the folded admission identity on an Action-path request", async () => {
  const server = await startMockServer((_req, _body, res) => { res.setHeader("Content-Type", "application/json"); res.end(verdictBody()); });
  const f = fixture();
  try {
    // Action-path shape: the raw request carries no head/base/fork/platform
    // (the adapter path fills them from the event); admission resolves them.
    const result = await runReviewEngine(
      {
        ...admissionRequest(server.url, f.runDir, { eventHeadSha: "a".repeat(40) }),
        headSha: "",
        baseRef: "",
        isForkPr: "",
        platform: "",
      },
      { ...engineDeps(f.root, f.runDir), adapter: admissionAdapter() },
    );
    assert.equal(result.shouldReview, true);
    const provenance = JSON.parse(readFileSync(join(f.runDir, "review-request.json"), "utf8")) as Record<string, unknown>;
    assert.equal(provenance.head_sha, "a".repeat(40), "the reviewed head is the folded event/admission head, not the empty request value");
    assert.equal(provenance.base_ref, "b".repeat(40), "the base ref is the admission-resolved base, not the empty request value");
    assert.equal(provenance.is_fork_pr, "false", "the fork flag is the admission-derived one, not the empty request value");
    assert.equal(provenance.platform, "github", "the platform is the admission-resolved one, not the empty request value");
    assert.equal(provenance.forgejo_api_url, "", "the Forgejo URL is admission's effective value");
    assert.equal(provenance.verdict_policy, "strict", "#1941: the artifact records the EFFECTIVE policy (here the contract default)");
  } finally { await server.close(); f.cleanup(); }
});

test("engine admission routes precheck diagnostics to the injected error sink only", async () => {
  const f = fixture();
  const stderrChunks: string[] = [];
  const errorLines: string[] = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = ((chunk: unknown, encoding?: BufferEncoding, cb?: (err?: Error | null) => void): boolean => {
    stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString(encoding ?? "utf8"));
    if (cb) cb(null);
    return true;
  }) as typeof process.stderr.write;
  try {
    const output = await runEngineAdmission(
      validateContract(V3_CONTRACT),
      admissionRequest("https://model.invalid", f.runDir),
      f.root,
      // A marker-bearing managed comment with an unproven identity fires
      // precheck's fail-closed diagnostic (no skip, no carry).
      admissionAdapter({
        comments: [{ body: "<!-- ai-pr-reviewer -->\n<!-- ai-pr-review-fingerprint:stale -->\n", author: "someone" }],
        identity: null,
      }),
      (line) => errorLines.push(line),
    );
    assert.equal(output.should_review, "true", "the unproven identity forced a fresh review instead of a skip");
  } finally {
    process.stderr.write = originalWrite;
    f.cleanup();
  }
  assert.ok(
    errorLines.some((line) => line.includes("could not authenticate the action's own forge identity")),
    "the precheck diagnostic reached the injected error sink",
  );
  assert.deepEqual(stderrChunks, [], "nothing reached process.stderr during admission");
});

test("#1930: pending head-bound CI is inert at the engine seam — the pin-bump replay certifies native APPROVE; a KNOWN failure still withholds", async () => {
  // Replay of the observed #1930 state through the REAL engine → disposition
  // → native-event seam (no provider): a one-line workflow pin bump, the
  // review settled, and the head-bound CI contract still PENDING (queued
  // platform jobs among green ones). Pre-#1930 the pending contract fed a
  // material `exact_head_evidence_unavailable` (INCOMPLETE/COMMENT); now the
  // CI observation's pending answer never becomes a verdict (an unresolved
  // observation settles null — inert at the boundary), while a KNOWN failing
  // conclusion still certifies nothing, which is what proves the wiring
  // carries the CI state rather than dropping it.
  class CapturingPublishApi implements PublishPlatformApi {
    readonly platform = "github" as const;
    readonly nativeReviewSurface: NativeReviewSurface = { supported: true };
    readonly commitBindingSupported = true;
    submitted: NativeReviewRequest[] = [];
    comments: string[] = [];
    constructor(private readonly head: string) {}
    async getHeadSha() { return this.head; }
    async listIssueComments() { return []; }
    async upsertStickyComment(_marker: string, body: string) { this.comments.push(body); return { ok: true, created: true }; }
    async listReviews() { return []; }
    async listManagedInlineComments() { return { supported: true, complete: true, comments: [] }; }
    async retireInlineComment() { return true; }
    async createReview(request: NativeReviewRequest) { this.submitted.push(request); return { ok: true }; }
    async dismissReview() { return true; }
    async minimizedReviewIds() { return []; }
    async minimizeReview() { return true; }
    async unresolvedSupersededThreads() { return { ok: true, threads: [], hasNextPage: false }; }
    async resolveThread() { return true; }
    async removeLabel() { return true; }
    async requestReviewers(): ReturnType<PublishPlatformApi["requestReviewers"]> {
      return { ok: true, supported: true, requestedUsers: [], requestedTeams: [], alreadyRequestedUsers: [], alreadyRequestedTeams: [] };
    }
  }

  async function pinBumpRunWithCi(checksState: "pending" | "failure"): Promise<{
    result: Awaited<ReturnType<typeof runReviewEngine>>;
    runDir: string;
    cleanup: () => void;
    close: () => Promise<void>;
    publishedEvents: () => NativeReviewRequest["event"][];
  }> {
    const server = await startMockServer((_req, _body, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(terminalVerdictBody({ decision: "approve", summary: "Single-line pin bump; nothing else changed.", findings: [], unknowns: [], priorFindingChecks: [] }));
    });
    // The pin bump is a REAL commit pair: the snapshot authority gate reads
    // the reviewed head from the workspace's object database, so the fixture
    // must hold the workflow pin change itself.
    const f = gitFixtureWithChange(
      ".github/workflows/review.yaml",
      "jobs:\n  review:\n    uses: some-org/reusable-workflow/.github/workflows/review.yml@3333333333333333333333333333333333333333 # v2.1.0\n",
      "jobs:\n  review:\n    uses: some-org/reusable-workflow/.github/workflows/review.yml@4444444444444444444444444444444444444444 # v2.2.0\n",
    );
    const req = gitRequest(server.url, f);
    req.inputs = { ...req.inputs, "ci-status-check": "true", "publish-mode": "review_verdict", "ci-interval-sec": "1", "ci-timeout-sec": "3" };
    const result = await runReviewEngine(req, engineDeps(f.root, f.runDir, {
      adapter: {
        ...mockPlatform(),
        getPr: async () => ({ number: 7, title: "chore(ci): bump the reviewer action pin", body: "", state: "open", draft: false, head: { sha: f.headSha, ref: "pin-bump", repo: { full_name: "o/r" } }, base: { sha: f.baseSha, ref: "main", repo: { full_name: "o/r" } }, user: { login: "someone" }, changed_files: 1, additions: 1, deletions: 1, html_url: "https://github.com/o/r/pull/7" }),
        getPrDiff: async () => "diff --git a/.github/workflows/review.yaml b/.github/workflows/review.yaml\n--- a/.github/workflows/review.yaml\n+++ b/.github/workflows/review.yaml\n@@ -10,7 +10,7 @@\n jobs:\n   review:\n-    uses: some-org/reusable-workflow/.github/workflows/review.yml@3333333333333333333333333333333333333333 # v2.1.0\n+    uses: some-org/reusable-workflow/.github/workflows/review.yml@4444444444444444444444444444444444444444 # v2.2.0\n",
        listPrFiles: async () => ({ ok: true, data: [{ filename: ".github/workflows/review.yaml", status: "modified", additions: 1, deletions: 1, changes: 2 }] }),
        externalChecks: async () => checksState === "pending"
          ? [
            { name: "test (ubuntu-latest)", state: "success", conclusion: "success", origin: "check" },
            { name: "test (macos-15)", state: "pending", conclusion: "pending", origin: "check" },
          ]
          : [{ name: "test (ubuntu-latest)", state: "failure", conclusion: "failure", origin: "check" }],
      } as unknown as PlatformReadAdapter,
      // The CI gate child still spawns under ci-status-check; the disposition's
      // CI answer comes from the observation above (pending never becomes a
      // verdict; a failure settles `required_ci_failing`).
      ciGate: {
        file: "",
        envAllowlist: [],
        workload: async (_signal: AbortSignal) => {
          writeFileSync(join(f.runDir, "ci-gate-outputs.txt"), `ci_status_final=${checksState}\nci_status_skipped=false\n`);
          return 0;
        },
      },
    }));
    // Publish through the real publication boundary: it submits the
    // disposition's native event and nothing else (#1656).
    const api = new CapturingPublishApi(f.headSha);
    await publishReview(
      {
        mode: "review_verdict",
        reviewMarkdown: result.outputs.reviewMarkdown,
        verdict: result.outputs.verdict,
        verdictPolicy: result.verdictPolicy,
        ...(result.finalDisposition !== undefined ? { finalDisposition: result.finalDisposition } : {}),
        analysisEngine: result.outputs.analysisEngine,
        baseSha: f.baseSha,
        headSha: f.headSha,
        prNumber: "7",
        commentMarker: "<!-- ai-pr-review -->",
        requiredChecks: result.outputs.requiredChecks,
        reviewRoute: result.outputs.reviewRoute,
        escalationReason: result.outputs.escalationReason,
        cacheHitRatio: result.outputs.cacheHitRatio,
        inlineFindings: false,
        inlineFindingsMax: 5,
        findings: JSON.parse(result.outputs.findings),
        cleanupPreviousNativeReviews: "false",
        allowApprove: true,
        approveForks: false,
        isForkPr: false,
        upstreamLinkMode: "inert",
        conditionalPresence: { linkedIssue: false, evidenceProvider: false, standards: false, toolHarnessFindings: false, toolHarnessResults: false },
        forgejoPositions: false,
      },
      api,
      { diffText: "" },
    );
    return { result, runDir: f.runDir, cleanup: f.cleanup, close: (): Promise<void> => server.close(), publishedEvents: (): NativeReviewRequest["event"][] => api.submitted.map((review) => review.event) };
  }

  const pending = await pinBumpRunWithCi("pending");
  try {
    const disposition = JSON.parse(readFileSync(join(pending.runDir, "final-disposition.json"), "utf8"));
    assert.equal(disposition.kind, "approve");
    assert.equal(disposition.nativeEvent, "APPROVE");
    assert.deepEqual(disposition.materialUnknowns, []);
    assert.equal(pending.result.outputs.verdict, "approve");
    assert.deepEqual(pending.publishedEvents(), ["APPROVE"]);
  } finally {
    await pending.close();
    pending.cleanup();
  }

  // The failure control keeps the SAME engine wiring live: the gate's
  // conclusion reaches the builder, and a KNOWN failure still withholds.
  const failing = await pinBumpRunWithCi("failure");
  try {
    const disposition = JSON.parse(readFileSync(join(failing.runDir, "final-disposition.json"), "utf8"));
    assert.equal(disposition.kind, "incomplete");
    assert.equal(disposition.nativeEvent, "COMMENT");
    assert.deepEqual(disposition.materialUnknowns.map((entry: { code: string }) => entry.code), ["required_ci_failing"]);
  } finally {
    await failing.close();
    failing.cleanup();
  }
});
