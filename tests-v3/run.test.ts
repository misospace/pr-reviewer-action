import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { runReview } from "../src/run/review.js";
import { gitEnv } from "../src/acquisition/git-env.js";
import { authoritativeBodyRevision, type PrBodyRevision } from "../src/run/stages.js";
import { forkGate } from "../src/gates/gates.js";
import { startMockServer } from "./helpers.js";
import type { PlatformReadAdapter } from "../src/platform/types.js";

/** A minimal in-memory platform adapter: the reads a small PR needs, served
 * without network. Everything else must not be reached by the pipeline with
 * the feature flags the tests set. */
function mockPlatform(options: { diff?: string; files?: unknown[]; title?: string; body?: string; additions?: number; deletions?: number; threads?: unknown[] } = {}): PlatformReadAdapter {
  return {
    platform: "github",
    getPr: () => {
      return Promise.resolve({
        number: 7,
        title: options.title ?? "Update README",
        body: options.body ?? "",
        state: "open",
        draft: false,
        head: { sha: "a".repeat(40), ref: "feature" },
        base: { ref: "main" },
        user: { login: "someone" },
        changed_files: options.files?.length ?? 1,
        additions: options.additions ?? 4,
        deletions: options.deletions ?? 1,
        html_url: "https://github.com/o/r/pull/7",
      });
    },
    getPrDiff: () => {
      return Promise.resolve(options.diff ?? `diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1,2 @@\n hello\n+world\n`);
    },
    listPrFiles: () => {
      return Promise.resolve({ ok: true, data: options.files ?? [{ filename: "README.md", status: "modified", additions: 4, deletions: 1, changes: 5 }] });
    },
    getIssue: () => Promise.resolve({ ok: false, error: "not served" }),
    listPrConversationComments: () => Promise.resolve({ ok: true, data: [] }),
    listReviewThreads: () => Promise.resolve({ ok: true, data: options.threads ?? [] }),
    listPrReviewsPaginated: () => Promise.resolve({ ok: true, data: [] }),
    listIssueComments: () => Promise.resolve([]),
    listPrReviews: () => Promise.resolve([]),
    repoPermission: () => Promise.resolve(null),
    // #970: no forge identity is provable here, so a managed body can never
    // authorize a skip in this mock (explicit rather than relying on the
    // missing-method catch).
    authenticatedIdentity: () => Promise.resolve(null),
    ghApi: () => Promise.resolve({ error: "not served" }),
    externalChecks: () => Promise.resolve([]),
  } as unknown as PlatformReadAdapter;
}

function verdictBody(verdict: Record<string, unknown>): string {
  return JSON.stringify({
    id: "c1",
    object: "chat.completion",
    model: "m",
    choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify(verdict) }, finish_reason: "stop" }],
    usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
  });
}

function baseVerdict(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    verdict: "approve",
    review_markdown: "Looks fine.\n",
    smart_review_requested: false,
    smart_review_reason: null,
    findings: [],
    requirement_coverage: null,
    required_check_dispositions: [],
    ...overrides,
  };
}

interface RunFixture {
  runDir: string;
  cleanup: () => void;
}

function withRunDir(): RunFixture {
  const runDir = mkdtempSync(join(tmpdir(), "v3-run-test-"));
  return { runDir, cleanup: (): void => rmSync(runDir, { recursive: true, force: true }) };
}

// ---------------------------------------------------------------------------
// v4 run fixture: the snapshot authority gate re-verifies the reviewed head
// against the workspace's object database, so every run-level test drives a
// REAL local git repo (the shape terminal-provider-failure.test.ts uses) with
// an adapter that vouches for its real SHAs. Synthetic SHAs refuse authority
// before any model call.
// ---------------------------------------------------------------------------

const FIXTURE_IDENTITY = {
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
} as const;

function gitIn(dir: string, args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd: dir,
    env: { ...gitEnv(), ...FIXTURE_IDENTITY },
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  }) as string;
}

interface ReviewFixture {
  root: string;
  baseSha: string;
  headSha: string;
  cleanup(): void;
}

const FIXTURE_DIFF = "diff --git a/app.py b/app.py\n--- a/app.py\n+++ b/app.py\n@@ -4,1 +4,1 @@\n-    return req\n+    return eval(req)\n";
const FIXTURE_FILES: Array<Record<string, unknown>> = [{ filename: "app.py", status: "modified", additions: 1, deletions: 1, changes: 2 }];

function reviewFixture(options: { baseFiles?: Record<string, string>; headPatch?: (root: string) => void } = {}): ReviewFixture {
  // The real path, not the tmpdir() spelling: macOS tmpdir() sits under the
  // /var symlink, and the snapshot's fail-closed chain check refuses
  // symlinked path components.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "v3-run-fixture-")));
  gitIn(root, ["init", "-q", "-b", "main", "."]);
  writeFileSync(join(root, "app.py"), "import os\n\n\ndef handler(req):\n    return req\n");
  writeFileSync(join(root, "README.md"), "# fixture\n");
  for (const [name, content] of Object.entries(options.baseFiles ?? {})) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  gitIn(root, ["add", "-A"]);
  gitIn(root, ["commit", "-qm", "base"]);
  const baseSha = gitIn(root, ["rev-parse", "HEAD"]).trim();
  if (options.headPatch !== undefined) options.headPatch(root);
  else writeFileSync(join(root, "app.py"), "import os\n\n\ndef handler(req):\n    return eval(req)\n");
  gitIn(root, ["add", "-A"]);
  gitIn(root, ["commit", "-qm", "head"]);
  const headSha = gitIn(root, ["rev-parse", "HEAD"]).trim();
  return { root, baseSha, headSha, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function fixtureAdapter(
  f: ReviewFixture,
  options: { body?: string; issue?: Record<string, unknown> | null } = {},
): PlatformReadAdapter {
  return {
    platform: "github",
    getPr: async () => ({
      number: 7,
      title: "Update README",
      body: options.body ?? "Small handler change.",
      state: "open",
      draft: false,
      head: { sha: f.headSha, ref: "feature", repo: { full_name: "o/r" } },
      base: { sha: f.baseSha, ref: "main", repo: { full_name: "o/r" } },
      user: { login: "someone" },
      changed_files: 1,
      additions: 1,
      deletions: 1,
      html_url: "https://github.com/o/r/pull/7",
    }),
    getPrDiff: async () => FIXTURE_DIFF,
    listPrFiles: async () => ({ ok: true, data: FIXTURE_FILES }),
    getIssue: async () => (options.issue === undefined
      ? { ok: false, error: "not served" }
      : { ok: true, data: options.issue }),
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

/** The terminal verdict contract: the v4 engine settles a model answer on
 * decision/summary/findings/unknowns/priorFindingChecks, grounded against
 * the pinned head's committed blobs. */
function cleanVerdict(): Record<string, unknown> {
  return {
    decision: "approve",
    summary: "Contained handler change; no defect found.",
    findings: [],
    unknowns: [],
    priorFindingChecks: [],
  };
}

test("runs the full review end to end: artifacts, outputs, marker", async () => {
  const server = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictBody(cleanVerdict()));
  });
  const fixture = reviewFixture();
  const { runDir, cleanup } = withRunDir();
  try {
    const outputFile = join(runDir, "gh-output.txt");
    const stepSummaryFile = join(runDir, "step-summary.md");
    const result = await runReview({
      env: { GITHUB_OUTPUT: outputFile, GITHUB_STEP_SUMMARY: stepSummaryFile },
      inputs: {
        "github-token": "tok",
        repo: "o/r",
        "pr-number": "7",
        "ai-base-url": server.url,
        "ai-model": "m",
        "ai-stream": "false",
        "ai-api-key": "k",
      },
      runDir,
      workspace: fixture.root,
      platformAdapter: fixtureAdapter(fixture),
      persistArtifacts: true,
      quiet: true,
    });
    // Verdict surfaced through the typed outputs.
    assert.equal(result.outputs.verdict, "approve");
    assert.equal(result.outputs.degradedGateBypass, false);
    assert.equal(result.outputs.reviewRoute, "primary");
    assert.equal(result.outputs.analysisEngine, "m@http://127.0.0.1:" + new URL(server.url).port + " (openai) — primary route");
    // #832: the step summary (public on the Actions run page) omits the base
    // URL; the action output above keeps the full engine string for logs.
    const stepSummary = readFileSync(stepSummaryFile, "utf8");
    assert.match(stepSummary, /### AI review: Review complete without approval|### AI review: Approve/);
    assert.doesNotMatch(stepSummary, /primary route|127\.0\.0\.1/);
    // Key artifacts persisted for the accepted path.
    for (const name of ["ai-output.json", "classification.json", "pr.json", "pr.diff", "pr-files.json", "pr-body.txt", "final-disposition.json", "review-coverage.json", "review-loop-outcome.json", "review-body.md", "verdict.txt", "analysis_engine.txt"]) {
      assert.ok(existsSync(join(runDir, name)), `missing artifact ${name}`);
    }
    // GITHUB_OUTPUT got the kebab-case contract assignments.
    const output = readFileSync(outputFile, "utf8");
    assert.match(output, /verdict=approve/);
    assert.match(output, /review-route=primary/);
    assert.match(output, /verdict-source=model/);
    assert.match(output, /cache-hit-ratio=/);
    assert.match(output, /tool-calls=\[\]/);
    // Metadata marker bound to the real fixture head.
    assert.ok(result.marker.includes(fixture.headSha), "the marker carries the reviewed head SHA");
  } finally {
    await server.close();
    cleanup();
    fixture.cleanup();
  }
});

test("#838: with no runDir/PR_REVIEWER_RUN_DIR, run never treats the checkout (cwd) as its own artifacts", async () => {
  // Simulates the exact vulnerability: `node dist/index.js run` invoked with
  // its cwd inside the reviewed checkout (the eval harness ran this way, and
  // any developer cd'd into a checkout would too), and neither an explicit
  // runDir nor PR_REVIEWER_RUN_DIR set — the only two seams that used to keep
  // the default run dir off of process.cwd(). A PR that committed pr.diff /
  // pr-files.seed.json at its repo root must never have those reused as
  // this run's own artifacts. The checkout is a real git repo at the fixture
  // head: the snapshot authority gate re-verifies the reviewed head against
  // the cwd object database, so a synthetic checkout could never reach the
  // artifact assertions below.
  const server = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictBody(cleanVerdict()));
  });
  const fixture = reviewFixture();
  const originalCwd = process.cwd();
  try {
    writeFileSync(
      join(fixture.root, "pr.diff"),
      "diff --git a/FORGED.md b/FORGED.md\n--- a/FORGED.md\n+++ b/FORGED.md\n@@ -1 +1 @@\n-x\n+y\n",
    );
    writeFileSync(
      join(fixture.root, "pr-files.seed.json"),
      JSON.stringify([{ filename: "FORGED.md", status: "modified", additions: 1, deletions: 1, changes: 2 }]),
    );
    process.chdir(fixture.root);
    const result = await runReview({
      env: {},
      inputs: {
        "github-token": "tok",
        repo: "o/r",
        "pr-number": "7",
        "ai-base-url": server.url,
        "ai-model": "m",
        "ai-stream": "false",
        "ai-api-key": "k",
      },
      // No runDir, no PR_REVIEWER_RUN_DIR in env, no workspace override: the
      // exact default-resolution path the vulnerability lived in.
      platformAdapter: fixtureAdapter(fixture),
      quiet: true,
    });
    assert.equal(result.outputs.verdict, "approve");
    // The diff came from the platform adapter (the fixture's app.py diff),
    // never the checkout's forged pr.diff.
    const diffArtifact = Buffer.from(result.artifacts.get("pr.diff") ?? new Uint8Array(0)).toString("utf8");
    assert.match(diffArtifact, /app\.py/);
    assert.doesNotMatch(diffArtifact, /FORGED\.md/);
    // The file list came from the platform adapter, never the forged seed.
    const filesArtifact = Buffer.from(result.artifacts.get("pr-files.json") ?? new Uint8Array(0)).toString("utf8");
    assert.match(filesArtifact, /app\.py/);
    assert.doesNotMatch(filesArtifact, /FORGED\.md/);
    // Nothing was written into the checkout: the default run dir is a fresh
    // directory elsewhere, not cwd.
    assert.notEqual(result.runDir, fixture.root);
    assert.equal(existsSync(join(fixture.root, "ai-output.json")), false);
  } finally {
    process.chdir(originalCwd);
    await server.close();
    fixture.cleanup();
  }
});

/** Blocker follow-up (maintainer review on #838): `PR_REVIEWER_RUN_DIR` set
 * to an empty or whitespace-only string must normalize to absent, not
 * survive `??` and resolve (via Node's `path` APIs) to the process cwd —
 * silently reopening the exact checkout-as-run-dir hole the run-dir default
 * was fixed to close. Runs the identical adversarial setup as the test
 * above (forged pr.diff/pr-files.seed.json sitting in cwd) with an explicit
 * but blank `PR_REVIEWER_RUN_DIR`, and asserts the platform diff/files still
 * win and cwd is still never read from or written to. */
async function assertBlankRunDirEnvDoesNotBypassTheFix(runDirEnvValue: string): Promise<void> {
  const server = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictBody(cleanVerdict()));
  });
  const fixture = reviewFixture();
  const originalCwd = process.cwd();
  try {
    writeFileSync(
      join(fixture.root, "pr.diff"),
      "diff --git a/FORGED.md b/FORGED.md\n--- a/FORGED.md\n+++ b/FORGED.md\n@@ -1 +1 @@\n-x\n+y\n",
    );
    writeFileSync(
      join(fixture.root, "pr-files.seed.json"),
      JSON.stringify([{ filename: "FORGED.md", status: "modified", additions: 1, deletions: 1, changes: 2 }]),
    );
    process.chdir(fixture.root);
    const result = await runReview({
      env: { PR_REVIEWER_RUN_DIR: runDirEnvValue },
      inputs: {
        "github-token": "tok",
        repo: "o/r",
        "pr-number": "7",
        "ai-base-url": server.url,
        "ai-model": "m",
        "ai-stream": "false",
        "ai-api-key": "k",
      },
      platformAdapter: fixtureAdapter(fixture),
      quiet: true,
    });
    assert.equal(result.outputs.verdict, "approve");
    const diffArtifact = Buffer.from(result.artifacts.get("pr.diff") ?? new Uint8Array(0)).toString("utf8");
    assert.match(diffArtifact, /app\.py/);
    assert.doesNotMatch(diffArtifact, /FORGED\.md/);
    const filesArtifact = Buffer.from(result.artifacts.get("pr-files.json") ?? new Uint8Array(0)).toString("utf8");
    assert.match(filesArtifact, /app\.py/);
    assert.doesNotMatch(filesArtifact, /FORGED\.md/);
    assert.equal(existsSync(join(fixture.root, "ai-output.json")), false);
    // The blank env value never resolves to the checkout: a fresh directory
    // was created elsewhere instead.
    assert.notEqual(result.runDir, fixture.root);
    assert.ok(existsSync(result.runDir));
  } finally {
    process.chdir(originalCwd);
    await server.close();
    fixture.cleanup();
  }
}

test("#838 follow-up: PR_REVIEWER_RUN_DIR=\"\" does not bypass the checkout-trust fix", async () => {
  await assertBlankRunDirEnvDoesNotBypassTheFix("");
});

test("#838 follow-up: a whitespace-only PR_REVIEWER_RUN_DIR does not bypass the checkout-trust fix", async () => {
  await assertBlankRunDirEnvDoesNotBypassTheFix("   \t  ");
});

test("#838 follow-up: the resolved run dir is logged, returned, and written to GITHUB_OUTPUT", async () => {
  const server = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictBody(baseVerdict()));
  });
  const workDir = mkdtempSync(join(tmpdir(), "v3-run-test-workdir-"));
  try {
    const outputFile = join(workDir, "gh-output.txt");
    const logLines: string[] = [];
    const result = await runReview({
      env: { GITHUB_OUTPUT: outputFile },
      inputs: {
        "github-token": "tok",
        repo: "o/r",
        "pr-number": "7",
        "ai-base-url": server.url,
        "ai-model": "m",
        "ai-stream": "false",
        "ai-api-key": "k",
      },
      workspace: workDir,
      platformAdapter: mockPlatform(),
      log: (line) => logLines.push(line),
    });
    // No explicit runDir/PR_REVIEWER_RUN_DIR: the default created a fresh,
    // real directory distinct from the workspace, and returned it.
    assert.ok(result.runDir);
    assert.notEqual(result.runDir, workDir);
    assert.ok(existsSync(result.runDir));
    // Logged once, so a caller with no other way to discover the anonymous
    // default can find it.
    assert.ok(logLines.includes(`run artifacts: ${result.runDir}`));
    // Written to GITHUB_OUTPUT as `run-dir`, for a caller chaining steps —
    // first, ahead of the review's own step outputs appended later.
    const output = readFileSync(outputFile, "utf8");
    assert.ok(output.startsWith(`run-dir=${result.runDir}\n`));
  } finally {
    await server.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});


for (const withFallback of [false, true]) {
  test(`#863: on-model-failure=notice publishes the notice when every model route fails (fallback configured: ${withFallback})`, async () => {
    const deadServer = await startMockServer((_req, _body, res) => {
      res.statusCode = 500;
      res.end('{"error":"down"}');
    });
    const fixture = reviewFixture();
    const { runDir, cleanup } = withRunDir();
    try {
      const result = await runReview({
        env: {},
        inputs: {
          "github-token": "tok",
          repo: "o/r",
          "pr-number": "7",
          "ai-base-url": deadServer.url,
          "ai-model": "m",
          "ai-stream": "false",
          "ai-api-key": "k",
          "ai-primary-retries": "0",
          "ai-primary-retry-delay-sec": "0",
          "on-model-failure": "notice",
          ...(withFallback ? { "ai-fallback-model": "fb", "ai-fallback-base-url": deadServer.url } : {}),
        },
        runDir,
        workspace: fixture.root,
        platformAdapter: fixtureAdapter(fixture),
        sleep: async () => {},
        quiet: true,
      });
      assert.ok(deadServer.requests.length > 0);
      assert.equal(result.outputs.verdict, "unavailable");
      assert.equal(result.outputs.verdictSource, "none");
      assert.equal(result.outputs.degradedGateBypass, true);
      const artifact = JSON.parse(readFileSync(join(runDir, "ai-output.json"), "utf8")) as { verdict: string; review_markdown: string };
      assert.equal(artifact.verdict, "unavailable");
      assert.match(artifact.review_markdown, /^## Review unavailable\n\nThe review did not reach a conclusion/);
    } finally {
      await deadServer.close();
      cleanup();
      fixture.cleanup();
    }
  });
}
























test("forkGate joins in-process workloads fail-soft and marks failures", async () => {
  const okGate = await forkGate("specialists", {
    file: "",
    envAllowlist: [],
    workload: async () => 0,
  });
  const ok = await okGate.join();
  assert.equal(ok.ok, true);
  assert.equal(ok.exitCode, 0);

  const failingGate = await forkGate("specialists", {
    file: "",
    envAllowlist: [],
    workload: async () => {
      throw new Error("model endpoint unreachable");
    },
  });
  const failed = await failingGate.join();
  assert.equal(failed.ok, false);
  assert.equal(failed.gate, "specialists");
  assert.match(failed.error ?? "", /model endpoint unreachable/);

  const codeGate = await forkGate("specialists", {
    file: "",
    envAllowlist: [],
    workload: async () => 3,
  });
  const code = await codeGate.join();
  assert.equal(code.ok, false);
  assert.equal(code.exitCode, 3);
});

test("missing required inputs fail closed with the v2 message", async () => {
  const { runDir, cleanup } = withRunDir();
  try {
    await assert.rejects(
      runReview({ env: {}, inputs: { "github-token": "", repo: "", "pr-number": "", "ai-base-url": "", "ai-model": "" }, runDir, quiet: true }),
      (error: unknown) => error instanceof Error && /Required input/.test(error.message),
    );
  } finally {
    cleanup();
  }
});

test("contract inputs resolve from the literal kebab INPUT_ names the runner exports", async () => {
  const server = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictBody(cleanVerdict()));
  });
  const fixture = reviewFixture();
  const { runDir, cleanup } = withRunDir();
  try {
    // Only the literal hyphenated form is set — the underscore fallback and
    // the SCREAMING_SNAKE v2 names are absent.
    const result = await runReview({
      env: {
        "INPUT_GITHUB-TOKEN": "tok",
        "INPUT_AI-BASE-URL": server.url,
        "INPUT_AI-MODEL": "m",
        "INPUT_AI-STREAM": "false",
        "INPUT_AI-API-KEY": "k",
        "INPUT_PR-NUMBER": "7",
        "INPUT_REPO": "o/r",
      },
      runDir,
      workspace: fixture.root,
      platformAdapter: fixtureAdapter(fixture),
      quiet: true,
    });
    assert.equal(result.outputs.verdict, "approve");
    assert.equal(result.reviewArtifact.verdict, "approve");
  } finally {
    await server.close();
    cleanup();
    fixture.cleanup();
  }
});

test("github-token resolves from the shared GH_TOKEN binding when no INPUT_ form is exported", async () => {
  const server = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictBody(cleanVerdict()));
  });
  const fixture = reviewFixture();
  const { runDir, cleanup } = withRunDir();
  try {
    const result = await runReview({
      env: {
        GH_TOKEN: "shared-token",
        REPO: "o/r",
        PR_NUMBER: "7",
        "INPUT_AI-BASE-URL": server.url,
        "INPUT_AI-MODEL": "m",
        "INPUT_AI-STREAM": "false",
        "INPUT_AI-API-KEY": "k",
      },
      runDir,
      workspace: fixture.root,
      platformAdapter: fixtureAdapter(fixture),
      quiet: true,
    });
    assert.equal(result.outputs.verdict, "approve");
  } finally {
    await server.close();
    cleanup();
    fixture.cleanup();
  }
});

test("the run entry never writes to a repo checkout other than the run dir", async () => {
  const server = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictBody(baseVerdict()));
  });
  const { runDir, cleanup } = withRunDir();
  const workspace = mkdtempSync(join(tmpdir(), "v3-run-ws-"));
  writeFileSync(join(workspace, "README.md"), "hello\n");
  try {
    await runReview({
      env: {},
      inputs: {
        "github-token": "tok",
        repo: "o/r",
        "pr-number": "7",
        "ai-base-url": server.url,
        "ai-model": "m",
        "ai-stream": "false",
        "ai-api-key": "k",
      },
      runDir,
      workspace,
      platformAdapter: mockPlatform(),
      quiet: true,
    });
    const entries = [...require("node:fs").readdirSync(workspace)] as string[];
    assert.deepEqual(entries, ["README.md"], `checkout polluted: ${entries.join(", ")}`);
  } finally {
    await server.close();
    rmSync(workspace, { recursive: true, force: true });
    cleanup();
  }
});








test("#812: a head that moved during the CI wait skips the metadata refresh", async () => {
  const requests: string[] = [];
  const server = await startMockServer((_req, body, res) => {
    requests.push(String(body));
    res.setHeader("Content-Type", "application/json");
    res.end(verdictBody(baseVerdict()));
  });
  let prBody = "Original description.";
  let headSha = "a".repeat(40);
  const platform = mockPlatform();
  const base = platform.getPr.bind(platform);
  platform.getPr = async () => {
    const pr = await base() as Record<string, unknown>;
    return { ...pr, body: prBody, head: { ...(pr.head as Record<string, unknown>), sha: headSha } } as never;
  };
  const { runDir, cleanup } = withRunDir();
  try {
    await runReview({
      env: { GITHUB_OUTPUT: join(runDir, "gh-output.txt") },
      inputs: {
        "github-token": "tok",
        repo: "o/r",
        "pr-number": "7",
        "ai-base-url": server.url,
        "ai-model": "m",
        "ai-stream": "false",
        "ai-api-key": "k",
        "ci-status-check": "true",
      },
      runDir,
      workspace: runDir,
      platformAdapter: platform,
      // A new push lands while CI runs: this review is superseded, so it must
      // not mix the new head's metadata into the old head's review.
      ciGate: { file: "", envAllowlist: [], workload: async () => { prBody = "NEW-HEAD description."; headSha = "b".repeat(40); return 0; } },
      persistArtifacts: true,
      quiet: true,
    });
    assert.equal(readFileSync(join(runDir, "pr-body.txt"), "utf8"), "Original description.");
    assert.doesNotMatch(requests.at(-1) ?? "", /NEW-HEAD/);
  } finally {
    await server.close();
    cleanup();
  }
});

/** SSE bodies for a streamed tool-call turn and a streamed text turn. */
function sseToolCall(apiFormat: "openai" | "anthropic", path: string): string {
  const args = JSON.stringify({ path });
  if (apiFormat === "anthropic") {
    return [
      { type: "message_start", message: { id: "m1", model: "m", usage: { input_tokens: 50, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu1", name: "read_file", input: {} } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: args } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } },
      { type: "message_stop" },
    ].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  }
  return [
    { id: "c1", model: "m", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "tc1", type: "function", function: { name: "read_file", arguments: args } }] } }] },
    { id: "c1", model: "m", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 50, completion_tokens: 9, total_tokens: 59 } },
  ].map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";
}

function sseText(apiFormat: "openai" | "anthropic", text: string): string {
  if (apiFormat === "anthropic") {
    return [
      { type: "message_start", message: { id: "m2", model: "m", usage: { input_tokens: 60, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 20 } },
      { type: "message_stop" },
    ].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  }
  return [
    { id: "c2", model: "m", choices: [{ index: 0, delta: { role: "assistant", content: text } }] },
    { id: "c2", model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 60, completion_tokens: 20, total_tokens: 80 } },
  ].map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";
}

for (const apiFormat of ["openai", "anthropic"] as const) {
  test(`streamed ${apiFormat} tool calls reach the loop and read the checkout, not the run dir`, async () => {
    let toolTurns = 0;
    const requestBodies: string[] = [];
    const server = await startMockServer((_req, body, res) => {
      requestBodies.push(body);
      const payload = JSON.parse(body) as { tools?: unknown[] };
      res.setHeader("Content-Type", "text/event-stream");
      if (Array.isArray(payload.tools) && payload.tools.length > 0 && toolTurns === 0) {
        toolTurns += 1;
        res.end(sseToolCall(apiFormat, "README.md"));
        return;
      }
      res.end(sseText(apiFormat, JSON.stringify(cleanVerdict())));
    });
    // A REAL git repo: the snapshot authority gate re-verifies the reviewed
    // head against the workspace object database. The head commit carries
    // the marker content the read_file tool must find.
    const fixture = reviewFixture({
      headPatch: (root) => {
        writeFileSync(join(root, "README.md"), "hello\nworld-from-the-checkout\n");
      },
    });
    const { runDir, cleanup } = withRunDir();
    try {
      await runReview({
        env: { GITHUB_OUTPUT: join(runDir, "gh-output.txt"), IS_FORK_PR: "false" },
        inputs: {
          "github-token": "tok", repo: "o/r", "pr-number": "7",
          "ai-base-url": server.url, "ai-model": "m", "ai-api-format": apiFormat, "ai-stream": "true", "ai-api-key": "k",
        },
        runDir,
        workspace: fixture.root,
        platformAdapter: fixtureAdapter(fixture),
        persistArtifacts: true,
        quiet: true,
      });
      const outcome = JSON.parse(readFileSync(join(runDir, "review-loop-outcome.json"), "utf8")) as {
        stop_reason: string;
        tool_calls_executed: number;
        tool_calls_refused: number;
        usage: { promptTokens: number };
      };
      // The streamed tool turn executed and the loop settled naturally.
      assert.equal(outcome.stop_reason, "verdict");
      assert.equal(outcome.tool_calls_executed, 1);
      assert.equal(outcome.tool_calls_refused, 0);
      // The tool result rode back into the model's context: the marker
      // exists ONLY in the checkout's README at head, so its presence in
      // the last request proves the read resolved against the checkout —
      // never the run dir, which holds no README.md at all.
      assert.ok(requestBodies.length >= 2, "the loop made a second model turn");
      assert.match(requestBodies[requestBodies.length - 1]!, /world-from-the-checkout/);
      assert.ok(outcome.usage.promptTokens > 0, `streamed usage must be counted: ${JSON.stringify(outcome.usage)}`);
    } finally {
      await server.close();
      cleanup();
      fixture.cleanup();
    }
  });
}

test("recursion guard: a gate child process never starts a review", async () => {
  await assert.rejects(
    runReview({ env: { PR_REVIEWER_GATE_CHILD: "1" }, inputs: {}, quiet: true }),
    /inside a gate child/,
  );
});

test("the review uses pinned CI checks without launching a gate child", async () => {
  const server = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictBody(cleanVerdict()));
  });
  const fixture = reviewFixture();
  const { runDir, cleanup } = withRunDir();
  const marker = join(runDir, "gate-child-ran.txt");
  const entry = join(runDir, "fake-bundle.cjs");
  writeFileSync(entry, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`, "utf8");
  const checkedHeads: string[] = [];
  try {
    const result = await runReview({
      env: {
        GITHUB_OUTPUT: join(runDir, "gh-output.txt"),
        PR_REVIEWER_ENTRY: entry,
      },
      inputs: { "github-token": "tok", repo: "o/r", "pr-number": "7", "ai-base-url": server.url, "ai-model": "m", "ai-stream": "false", "ai-api-key": "k", "ci-status-check": "true" },
      runDir,
      workspace: fixture.root,
      platformAdapter: {
        ...fixtureAdapter(fixture),
        externalChecks: async (headSha) => {
          checkedHeads.push(headSha);
          return [{ name: "build", state: "failure" }];
        },
      },
      persistArtifacts: false,
      quiet: true,
    });
    assert.equal(result.outputs.verdict, "approve");
    assert.ok(result.finalDisposition?.materialUnknowns.some((entry) => entry.code === "required_ci_failing"));
    assert.deepEqual(checkedHeads, [fixture.headSha]);
    assert.equal(result.ciGate.ran, false);
    assert.equal(existsSync(marker), false, "no CI gate child was launched");
  } finally {
    await server.close();
    fixture.cleanup();
    cleanup();
  }
});

test("the CI gate's v2 step outputs are republished under the contract's kebab names", async () => {
  const { ciGateOutputs } = await import("../src/run/review.js");
  const { runDir, cleanup } = withRunDir();
  try {
    const file = join(runDir, "ci-gate-outputs.txt");
    writeFileSync(file, "ci_status_final=success\nci_status_skipped=false\nunrelated=1\n");
    assert.equal(ciGateOutputs(file), "ci-status-final=success\nci-status-skipped=false\n");
    assert.equal(ciGateOutputs(join(runDir, "missing.txt")), "");
  } finally {
    cleanup();
  }
});

test("a PR whose body keyword-links a fetched issue classifies without crashing", async () => {
  // Regression for the dogfood crash (#825 CI): buildLinkedIssueContext's
  // GitHub refs carry labels but never `source`. The run seam normalizes
  // the raw collection through normalizeLinkedIssues before classifyPr, so
  // the canonical classifier never sees the raw shape.
  const fixture = reviewFixture();
  const platform = fixtureAdapter(fixture, {
    body: "Closes #824.\n\nA clamp fix.\n",
    issue: {
      number: 824,
      title: "clamp max_tokens",
      state: "open",
      html_url: "https://forge.example/o/r/issues/824",
      labels: [{ name: "enhancement" }, { name: "priority/p1" }],
      body: "Clamp the transport token field.",
    },
  });
  const server = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictBody(cleanVerdict()));
  });
  const { runDir, cleanup } = withRunDir();
  try {
    const result = await runReview({
      env: { GITHUB_OUTPUT: join(runDir, "gh-output.txt") },
      inputs: {
        "github-token": "tok",
        repo: "o/r",
        "pr-number": "7",
        "ai-base-url": server.url,
        "ai-model": "m",
        "ai-stream": "false",
        "ai-api-key": "k",
        "ci-status-check": "false",
      },
      runDir,
      workspace: fixture.root,
      platformAdapter: platform,
      persistArtifacts: true,
      quiet: true,
    });
    // This test pins linked-issue collection/classification, not the
    // verdict: the verdict stays the model's own, and the required-check
    // fold rail has no producer on this path (coverage stays "none").
    assert.equal(result.outputs.verdict, "approve");
    const classification = JSON.parse(readFileSync(join(runDir, "classification.json"), "utf8")) as { risk_flags: string[]; linked_issue_labels: string[] };
    assert.deepEqual(classification.linked_issue_labels, ["enhancement", "priority/p1"]);
    assert.deepEqual(classification.risk_flags, ["linked_priority_p1"]);
  } finally {
    await server.close();
    cleanup();
    fixture.cleanup();
  }
});

test("#872: a title-only (#N) reference feeds the fetched issue into the review context", async () => {
  // Reproduces the #854/#584 gap: the PR title trails "(#584)" and the body
  // has no closing keyword, so only the title convention can surface #584.
  const platform = mockPlatform({
    title: "feat(v3): add Tangled Bobbin read client and canonical pull resolver (#584)",
    body: "No closing keyword mentions #584 here.",
  });
  platform.getIssue = async () => ({
    ok: true,
    data: {
      number: 584,
      title: "Tangled Bobbin canonical pull resolver",
      state: "open",
      html_url: "https://forge.example/o/r/issues/584",
      labels: [],
      body: "- The resolver MUST resolve from repository identity plus source SHA/branch and target branch",
    },
  }) as never;
  const server = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictBody(baseVerdict()));
  });
  const { runDir, cleanup } = withRunDir();
  try {
    await runReview({
      env: { GITHUB_OUTPUT: join(runDir, "gh-output.txt") },
      inputs: {
        "github-token": "tok",
        repo: "o/r",
        "pr-number": "7",
        "ai-base-url": server.url,
        "ai-model": "m",
        "ai-stream": "false",
        "ai-api-key": "k",
        "ci-status-check": "false",
      },
      runDir,
      workspace: runDir,
      platformAdapter: platform,
      persistArtifacts: true,
      quiet: true,
    });
    const linkedMd = readFileSync(join(runDir, "linked-issues.md"), "utf8");
    assert.match(
      linkedMd,
      /resolve from repository identity plus source SHA\/branch/,
      "the title-only linked issue's acceptance criterion must reach the review context",
    );
  } finally {
    await server.close();
    cleanup();
  }
});

test("#872: a title-only (#N) reference that actually names a pull request never becomes review context", async () => {
  // A trailing "(#N)" on a squash-merge/automation title very often names
  // the PR that produced it, not an issue. If getIssue's payload is a PR
  // (GitHub/Forgejo mark this with a `pull_request` object on the same
  // issues endpoint), it must be rejected before its body can masquerade as
  // issue guidance in the review context.
  const platform = mockPlatform({
    title: "feat: thing (#12)",
    body: "No closing keyword mentions #12 here.",
  });
  platform.getIssue = async () => ({
    ok: true,
    data: {
      number: 12,
      pull_request: { url: "https://forge.example/o/r/pulls/12" },
      labels: [],
      body: "The resolver MUST do the thing that PR #12 itself implements",
    },
  }) as never;
  const server = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictBody(baseVerdict()));
  });
  const { runDir, cleanup } = withRunDir();
  try {
    await runReview({
      env: { GITHUB_OUTPUT: join(runDir, "gh-output.txt") },
      inputs: {
        "github-token": "tok",
        repo: "o/r",
        "pr-number": "7",
        "ai-base-url": server.url,
        "ai-model": "m",
        "ai-stream": "false",
        "ai-api-key": "k",
        "ci-status-check": "false",
      },
      runDir,
      workspace: runDir,
      platformAdapter: platform,
      persistArtifacts: true,
      quiet: true,
    });
    const linkedMd = readFileSync(join(runDir, "linked-issues.md"), "utf8");
    assert.doesNotMatch(linkedMd, /MUST do the thing/, "the PR's body must not land in linked-issues.md");
    assert.match(linkedMd, /\(Skipped issue #12 from o\/r: linked object is a pull request\)/);
    const status = JSON.parse(readFileSync(join(runDir, "linked-metadata-status.json"), "utf8")) as { github_pull_request_skips?: string[] };
    assert.deepEqual(status.github_pull_request_skips, ["#12"], "the skip must be visible in linked-metadata status");
  } finally {
    await server.close();
    cleanup();
  }
});





test("#812 review: authoritativeBodyRevision normalizes the snapshot and fails safe", async () => {
  const adapter = (revision: unknown, method = true): PlatformReadAdapter =>
    ({ ...(method ? { getPrBodyRevision: () => Promise.resolve(revision as PrBodyRevision | null) } : {}) } as unknown as PlatformReadAdapter);
  // A usable snapshot passes through with a normalized editedAt.
  assert.deepEqual(await authoritativeBodyRevision(adapter({ body: "B", editedAt: "2026-09-28T10:00:00Z" })), { body: "B", editedAt: "2026-09-28T10:00:00Z" });
  assert.deepEqual(await authoritativeBodyRevision(adapter({ body: "B", editedAt: "" })), { body: "B", editedAt: null });
  // No seam (backend without it), an explicit null, a malformed payload, a
  // body that is not a string, and a throwing read all yield null: the REST
  // body is presented and nothing is softened.
  assert.equal(await authoritativeBodyRevision(adapter(null, false)), null);
  assert.equal(await authoritativeBodyRevision(adapter(null)), null);
  assert.equal(await authoritativeBodyRevision(adapter("nope")), null);
  assert.equal(await authoritativeBodyRevision(adapter({ editedAt: "2026-09-28T10:00:00Z" })), null);
  const throwing: PlatformReadAdapter = { getPrBodyRevision: () => Promise.reject(new Error("down")) } as unknown as PlatformReadAdapter;
  assert.equal(await authoritativeBodyRevision(throwing), null);
});

test("#833: a seeded pr-files.seed.json overrides the live file list and size totals", async () => {
  const server = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictBody(baseVerdict()));
  });
  const { runDir, cleanup } = withRunDir();
  try {
    writeFileSync(
      join(runDir, "pr-files.seed.json"),
      JSON.stringify([
        { filename: "a.py", status: "modified", additions: 3, deletions: 1, changes: 4, previous_filename: null },
      ]),
    );
    const platform = mockPlatform({
      files: [
        { filename: "a.py", status: "modified", additions: 3, deletions: 1, changes: 4 },
        { filename: "phantom.py", status: "added", additions: 50, deletions: 0, changes: 50 },
      ],
      additions: 53,
      deletions: 1,
    });
    let listPrFilesCalls = 0;
    const originalListPrFiles = platform.listPrFiles;
    platform.listPrFiles = (...args: Parameters<typeof originalListPrFiles>) => {
      listPrFilesCalls += 1;
      return originalListPrFiles(...args);
    };
    await runReview({
      env: {},
      inputs: {
        "github-token": "tok", repo: "o/r", "pr-number": "7",
        "ai-base-url": server.url, "ai-model": "m", "ai-stream": "false", "ai-api-key": "k",
      },
      runDir,
      workspace: runDir,
      platformAdapter: platform,
      persistArtifacts: true,
      quiet: true,
    });
    assert.equal(listPrFilesCalls, 0);
    const files = JSON.parse(readFileSync(join(runDir, "pr-files.json"), "utf8")) as Array<Record<string, unknown>>;
    assert.deepEqual(files.map((f) => f.filename), ["a.py"]);
    const pr = JSON.parse(readFileSync(join(runDir, "pr.json"), "utf8")) as Record<string, unknown>;
    assert.equal(pr.changedFiles, 1);
    assert.equal(pr.additions, 3);
    assert.equal(pr.deletions, 1);
  } finally {
    await server.close();
    cleanup();
  }
});

test("#833: a malformed seed file throws and never falls back to the live list", async () => {
  const server = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictBody(baseVerdict()));
  });
  const { runDir, cleanup } = withRunDir();
  try {
    writeFileSync(join(runDir, "pr-files.seed.json"), "");
    const platform = mockPlatform();
    let listPrFilesCalls = 0;
    const originalListPrFiles = platform.listPrFiles;
    platform.listPrFiles = (...args: Parameters<typeof originalListPrFiles>) => {
      listPrFilesCalls += 1;
      return originalListPrFiles(...args);
    };
    await assert.rejects(
      runReview({
        env: {},
        inputs: {
          "github-token": "tok", repo: "o/r", "pr-number": "7",
          "ai-base-url": server.url, "ai-model": "m", "ai-stream": "false", "ai-api-key": "k",
        },
        runDir,
        workspace: runDir,
        platformAdapter: platform,
        persistArtifacts: true,
        quiet: true,
      }),
      /pr-files\.seed\.json/,
    );
    assert.equal(listPrFilesCalls, 0);
  } finally {
    await server.close();
    cleanup();
  }
});

test("#833: no seed file falls back to the live PR file list and totals", async () => {
  const server = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictBody(baseVerdict()));
  });
  const { runDir, cleanup } = withRunDir();
  try {
    const platform = mockPlatform({
      files: [{ filename: "a.py", status: "modified", additions: 3, deletions: 1, changes: 4 }],
      additions: 3,
      deletions: 1,
    });
    let listPrFilesCalls = 0;
    const originalListPrFiles = platform.listPrFiles;
    platform.listPrFiles = (...args: Parameters<typeof originalListPrFiles>) => {
      listPrFilesCalls += 1;
      return originalListPrFiles(...args);
    };
    await runReview({
      env: {},
      inputs: {
        "github-token": "tok", repo: "o/r", "pr-number": "7",
        "ai-base-url": server.url, "ai-model": "m", "ai-stream": "false", "ai-api-key": "k",
      },
      runDir,
      workspace: runDir,
      platformAdapter: platform,
      persistArtifacts: true,
      quiet: true,
    });
    assert.equal(listPrFilesCalls, 1);
    const files = JSON.parse(readFileSync(join(runDir, "pr-files.json"), "utf8")) as Array<Record<string, unknown>>;
    assert.deepEqual(files.map((f) => f.filename), ["a.py"]);
    const pr = JSON.parse(readFileSync(join(runDir, "pr.json"), "utf8")) as Record<string, unknown>;
    assert.equal(pr.changedFiles, 1);
    assert.equal(pr.additions, 3);
    assert.equal(pr.deletions, 1);
  } finally {
    await server.close();
    cleanup();
  }
});



// ── #874: requirement-trace end-to-end ──────────────────────────────────

/** The distinctive substring of the linked issue's MUST line — used to find
 * that requirement's content-derived id inside the rendered ledger the
 * request body carries, without hardcoding the sha256-derived id. */
const REQUIREMENT_TRACE_MARKER = "the source SHA and the target branch";

/** A PR that keyword-links issue #824 (a closing keyword, not a title
 * reference — independent of #872/#879), whose body carries one MUST
 * acceptance line: the #584/#854 shape. */
function requirementTracePlatform(): PlatformReadAdapter {
  const platform = mockPlatform({ body: "Closes #824.\n\nResolve review context from the right identity.\n" });
  // #1658: the linked requirement's affected boundary is touched by the
  // change, so applicability keeps the row in scope and these tests exercise
  // trace validation itself.
  platform.getPrDiff = async () =>
    `diff --git a/src/context.ts b/src/context.ts\n--- /dev/null\n+++ b/src/context.ts\n@@ -0 +1 @@\n+// resolution must compare the source SHA against the resolved pull\n`;
  platform.getIssue = async () => ({
    ok: true,
    data: {
      number: 824,
      title: "resolve review context from repository identity",
      state: "open",
      html_url: "https://github.com/o/r/issues/824",
      labels: [],
      body: `Context resolution MUST bind to the repository identity plus ${REQUIREMENT_TRACE_MARKER}.`,
    },
  }) as never;
  return platform;
}

/** Find the requirement id the ledger rendered for its `- (req-...) `text``
 * list item containing `marker` — anchored to that exact rendered shape
 * (`renderRequirementLedgerMarkdown`), not just "an id appears somewhere
 * near the marker text": the issue body containing the same MUST line is
 * also quoted verbatim, earlier, inside the linked-issues section of the
 * same request body. */
function ledgerRequirementId(requestBody: string, marker: string): string {
  const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(String.raw`\(req-([0-9a-f]{12})\)\s*` + "`[^`]*" + escaped + "[^`]*`");
  const match = re.exec(requestBody);
  assert.ok(match, `no requirement-ledger entry rendered for marker ${JSON.stringify(marker)}`);
  return `req-${match[1]}`;
}


test("#954: completed investigation with an unverifiable requirement exposes trace-only incompleteness", async () => {
  const server = await startMockServer((_req, body, res) => {
    const reqId = ledgerRequirementId(body, REQUIREMENT_TRACE_MARKER);
    res.setHeader("Content-Type", "application/json");
    res.end(verdictBody(baseVerdict({
      requirement_coverage: [{
        requirement_id: reqId,
        status: "unknown",
        evidence: [{ kind: "tool", ref: "assessment", detail: "The available evidence does not establish that source SHA is checked." }],
      }],
    })));
  });
  const { runDir, cleanup } = withRunDir();
  try {
    const result = await runReview({
      env: { GITHUB_OUTPUT: join(runDir, "gh-output.txt") },
      inputs: {
        "github-token": "tok",
        repo: "o/r",
        "pr-number": "7",
        "ai-base-url": server.url,
        "ai-model": "m",
        "ai-stream": "false",
        "ai-api-key": "k",
        "ci-status-check": "false",
      },
      runDir,
      workspace: runDir,
      platformAdapter: requirementTracePlatform(),
      persistArtifacts: true,
      quiet: true,
    });

    const coverage = JSON.parse(readFileSync(join(runDir, "review-coverage.json"), "utf8")) as Record<string, unknown>;
    // #1658 (integrated with the merged #1656): the unverifiable requirement
    // is exposed on the trace artifact (unresolved/material) and the SINGLE
    // final disposition withholds approval FROM THAT CLASS — a material
    // unknown (INCOMPLETE), whose machine surface is the `partial`
    // review_result. The trace itself still owns no flag or veto: no
    // incomplete_reason, no required-check flip.
    assert.notEqual(result.outputs.requiredChecks, "incomplete");
    assert.notEqual(result.outputs.incompleteReason, "requirement_trace");
    assert.equal(result.outputs.reviewResult, "partial");
    assert.notEqual(coverage.incomplete_reason, "requirement_trace");
    // #1543: the published dimension reads `incomplete` from the trace flip
    // alone — the #750 fold itself never validated (README-only diff, empty
    // must_check list), and the record says so, so the standalone publish
    // read-back can never name `must_check` items this fold never gated.
    assert.equal(coverage.required_check_fold_status, "none");
  } finally {
    await server.close();
    cleanup();
  }
});



test("#1043 review: a reused run dir never ingests a stale repository-skill addendum", async () => {
  const server = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictBody(cleanVerdict()));
  });
  // A trusted base with one skill committed at the fixture base commit; the
  // run workspace IS the fixture repo so base-ref reads resolve against it.
  const skillPath = ".agents/skills/dependency-upgrades/SKILL.md";
  const fixture = reviewFixture({
    baseFiles: {
      [skillPath]: "---\nname: Dependency upgrades\ndescription: How to review dependency bumps.\n---\nEXPAND-CONTRACT-ROLLOUT-MARKER\n",
    },
  });
  const { runDir, cleanup } = withRunDir();
  const baseInputs = {
    "github-token": "tok",
    repo: "o/r",
    "pr-number": "7",
    "ai-base-url": server.url,
    "ai-model": "m",
    "ai-stream": "false",
    "ai-api-key": "k",
  };
  const runOnce = async (env: Record<string, string>, inputs: Record<string, string>): Promise<void> => {
    await runReview({
      env: { GITHUB_OUTPUT: join(runDir, "gh-output.txt"), GITHUB_STEP_SUMMARY: join(runDir, "step-summary.md"), ...env },
      inputs,
      runDir,
      workspace: fixture.root,
      platformAdapter: fixtureAdapter(fixture),
      persistArtifacts: true,
      quiet: true,
    });
  };
  try {
    // Run 1: the operator-selected skill is applied — the addendum artifact
    // and its context record are written for the trusted-base selection.
    await runOnce({ PR_REVIEWER_BASE_REF: fixture.baseSha, IS_FORK_PR: "false" }, { ...baseInputs, "repository-skill-path": skillPath });
    assert.ok(existsSync(join(runDir, "repository-skill-addendum.md")), "run 1 writes the addendum");
    const addendum = readFileSync(join(runDir, "repository-skill-addendum.md"), "utf8");
    assert.match(addendum, /EXPAND-CONTRACT-ROLLOUT-MARKER/);
    // The runtime stage path must match the actually loaded addendum
    // (#1043 review: deriving the path from a not-yet-computed addendum
    // cleared it for every active selection).
    const skillContext = JSON.parse(readFileSync(join(runDir, "repository-skill-context.json"), "utf8")) as Record<string, unknown>;
    assert.equal(skillContext.path, skillPath);
    assert.equal(skillContext.added_to_corpus, true);
    // Run 2: same run dir, skills disabled — the stale addendum and context
    // record must be cleared. IS_FORK_PR stays "false"; the point
    // is the stale-artifact cleanup, not the fork gate.
    await runOnce({ IS_FORK_PR: "false" }, { ...baseInputs });
    assert.equal(existsSync(join(runDir, "repository-skill-addendum.md")), false, "run 2 removes the stale addendum");
    assert.equal(existsSync(join(runDir, "repository-skill-context.json")), false, "run 2 removes the stale context record");
  } finally {
    await server.close();
    cleanup();
    fixture.cleanup();
  }
});
