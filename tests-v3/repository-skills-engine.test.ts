/** #2072 engine-level regression: a repository-skills failure must never
 * leave a reusable (skills-bearing) diff fingerprint on a verdict that was
 * reached without the skill content. Each case runs the real
 * `runReviewEngine` against a real git fixture whose base commit carries a
 * trusted-base skill, with a PATH shim whose `git` kills itself with SIGTERM
 * on `git show <ref>:.agents/skills/...` — an infrastructure failure (a
 * signal kill, never a numeric exit status) that the skills layer must
 * distinguish from a deterministic absence. */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { runReviewEngine } from "../src/engine/review.js";
import { gitEnv } from "../src/acquisition/git-env.js";
import { startMockServer } from "./helpers.js";
import type { PlatformReadAdapter } from "../src/platform/types.js";
import type { ReviewDependencies, ReviewRequest } from "../src/engine/types.js";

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

const SKILL_BODY_MARKER = "Run the tests before approving.";
const SKILL_PATH = ".agents/skills/review-help/SKILL.md";

interface SkillsFixture {
  root: string;
  runDir: string;
  baseSha: string;
  headSha: string;
  cleanup(): void;
}

/** Base commit carries the skill plus README; the head commit edits only
 * README, so the skill exists at both refs. */
function skillsFixture(): SkillsFixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "v3-skills-engine-")));
  gitIn(root, ["init", "-q", "-b", "main", "."]);
  mkdirSync(join(root, ".agents/skills/review-help"), { recursive: true });
  writeFileSync(join(root, SKILL_PATH), `---\nname: Review help\ndescription: How to review this repository\n---\n${SKILL_BODY_MARKER}\n`);
  writeFileSync(join(root, "README.md"), "# fixture\n");
  gitIn(root, ["add", "-A"]);
  gitIn(root, ["commit", "-qm", "base with skill"]);
  const baseSha = gitIn(root, ["rev-parse", "HEAD"]).trim();
  writeFileSync(join(root, "README.md"), "# fixture\n\nworld\n");
  gitIn(root, ["add", "-A"]);
  gitIn(root, ["commit", "-qm", "head"]);
  const headSha = gitIn(root, ["rev-parse", "HEAD"]).trim();
  const runDir = join(root, "run");
  mkdirSync(runDir);
  return { root, runDir, baseSha, headSha, cleanup: (): void => rmSync(root, { recursive: true, force: true }) };
}

function skillsPlatform(f: SkillsFixture, advancingBase = false): PlatformReadAdapter {
  let prCalls = 0;
  return {
    platform: "github",
    getPr: async () => {
      prCalls += 1;
      // When the PR base advances between reads, only the first read is the
      // fingerprinted snapshot; later reads report a different base.
      const baseSha = advancingBase && prCalls > 1 ? "b".repeat(40) : f.baseSha;
      return {
        number: 7, title: "Update README", body: "", state: "open", draft: false,
        head: { sha: f.headSha, ref: "feature", repo: { full_name: "o/r" } },
        base: { sha: baseSha, ref: "main", repo: { full_name: "o/r" } },
        user: { login: "someone" }, changed_files: 1, additions: 2, deletions: 0,
        html_url: "https://github.com/o/r/pull/7",
      };
    },
    getPrDiff: async () => "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1,3 @@\n # fixture\n+\n+world\n",
    listPrFiles: async () => ({ ok: true, data: [{ filename: "README.md", status: "modified", additions: 2, deletions: 0, changes: 2 }] }),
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

const inputs = {
  "github-token": "tok", repo: "o/r", "pr-number": "7", "ai-model": "m",
  "ai-stream": "false", "ai-api-key": "k", "repository-skills": "true",
};

function skillsRequest(aiBaseUrl: string, f: SkillsFixture, overrides: Partial<ReviewRequest> = {}): ReviewRequest {
  return {
    repository: "o/r", prNumber: "7", headSha: f.headSha, baseRef: "", isForkPr: "false",
    platform: "github", forgejoApiUrl: "", ciChecksFile: join(f.runDir, "ci-checks-context.md"),
    inputs: { ...inputs, "ai-base-url": aiBaseUrl }, ambient: {}, triggerReason: "manual",
    forceRereview: false, ...overrides,
  };
}

function skillsDeps(f: SkillsFixture, advancingBase = false): ReviewDependencies {
  return {
    workspace: f.root, runDir: f.runDir, outputsSink: "/dev/null",
    stepSummaryPath: join(f.root, "summary.md"), adapter: skillsPlatform(f, advancingBase),
    persistArtifacts: true, quiet: true, log: () => {}, error: () => {}, annotate: () => {},
  };
}

function openAiBody(content: string, toolCalls?: Array<{ id: string; name: string; arguments: string }>): string {
  const message: Record<string, unknown> = { role: "assistant", content };
  if (toolCalls !== undefined) {
    message.tool_calls = toolCalls.map((call) => ({
      id: call.id, type: "function",
      function: { name: call.name, arguments: call.arguments },
    }));
  }
  return JSON.stringify({
    id: "c1", object: "chat.completion", model: "m",
    choices: [{ index: 0, message, finish_reason: toolCalls !== undefined ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
  });
}

function verdictBody(): string {
  return openAiBody(JSON.stringify({
    decision: "approve",
    summary: "The change is a contained fixture edit; no defect or merge-critical unknown found.",
    findings: [], unknowns: [], priorFindingChecks: [],
  }));
}

/** PATH shim whose `git` delegates to the real git but kills itself with
 * SIGTERM on `git show <ref>:.agents/skills/...`. Mode "all" kills every such
 * show (discovery infrastructure failure); mode "after-first" lets the first
 * one through (the precheck discovery that catalogues the skill) and kills
 * the rest (the review loop's read_skill body read). The real git path, mode
 * and marker path are baked into the script: engine git children spawned
 * through gitEnv run under a PATH/HOME-only allowlist and would lose injected
 * env vars, and the shim must not resolve the real git through PATH (it would
 * recurse into itself). */
function installGitShim(mode: "all" | "after-first"): { restore(): void } {
  const bin = mkdtempSync(join(tmpdir(), "v3-git-shim-bin-"));
  const marker = join(bin, "skills-show-seen");
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh
if [ "$1" = "show" ]; then
  case "$2" in
    *":.agents/skills/"*)
      if [ "${mode}" = "all" ] || [ -f "${marker}" ]; then
        kill -TERM $$
        exit 143
      fi
      : > "${marker}"
      ;;
  esac
fi
exec "${realGit}" "$@"
`);
  chmodSync(join(bin, "git"), 0o755);
  const originalPath = process.env.PATH ?? "";
  process.env.PATH = bin + delimiter + originalPath;
  return {
    restore(): void {
      process.env.PATH = originalPath;
      rmSync(bin, { recursive: true, force: true });
    },
  };
}

test("#2072 engine: a skills discovery infrastructure failure blanks the published diff fingerprint", async () => {
  const f = skillsFixture();
  const server = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictBody());
  });
  const shim = installGitShim("all");
  try {
    const result = await runReviewEngine(skillsRequest(server.url, f), skillsDeps(f));
    assert.equal(result.outputs.verdict, "approve", "the forced fresh review still completed");
    assert.equal(result.diffFingerprint, "", "a verdict reached without the skills catalog must not carry a reusable fingerprint");
  } finally {
    shim.restore();
    await server.close();
    f.cleanup();
  }
});

test("#2072 engine: the skills-enabled happy path still publishes the diff fingerprint", async () => {
  const f = skillsFixture();
  const server = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictBody());
  });
  try {
    const result = await runReviewEngine(skillsRequest(server.url, f), skillsDeps(f));
    assert.equal(result.outputs.verdict, "approve");
    assert.notEqual(result.diffFingerprint, "", "a review that consumed the catalog keeps its reusable fingerprint");
  } finally {
    await server.close();
    f.cleanup();
  }
});

test("#2072 engine: an advancing PR base does not pair the fingerprinted catalog with the new base", async () => {
  const f = skillsFixture();
  const server = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictBody());
  });
  try {
    // The first getPr() (precheck discovery) reports f.baseSha; every later
    // read reports a different base. Precheck must publish the discovery
    // snapshot's base, and the review — consuming that same catalog — keeps
    // its reusable fingerprint.
    const result = await runReviewEngine(skillsRequest(server.url, f), skillsDeps(f, true));
    assert.equal(result.outputs.verdict, "approve");
    assert.equal(result.admissionBaseSha, f.baseSha);
    assert.notEqual(result.diffFingerprint, "", "the fingerprint covers the catalog the review actually consumed");
  } finally {
    await server.close();
    f.cleanup();
  }
});

test("#2072 engine: an explicit request base that diverges from the precheck base blanks the published diff fingerprint", async () => {
  const f = skillsFixture();
  const server = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictBody());
  });
  try {
    // Precheck fingerprints at the PR base (f.baseSha) and carries that
    // catalog; the engine reviews at the explicit request base (the head
    // commit), so pre.diff_fingerprint covers a different base than the one
    // this review ran at and must not be published.
    const result = await runReviewEngine(
      skillsRequest(server.url, f, { baseRef: f.headSha }),
      skillsDeps(f),
    );
    assert.equal(result.outputs.verdict, "approve");
    assert.equal(result.diffFingerprint, "", "the fingerprint was computed at a different base than the review ran at");
  } finally {
    await server.close();
    f.cleanup();
  }
});

test("#2072 engine: a read_skill body-read infrastructure failure blanks the published diff fingerprint", async () => {
  const f = skillsFixture();
  const modelBodies: string[] = [];
  let modelCalls = 0;
  const server = await startMockServer((_req, body, res) => {
    modelBodies.push(String(body));
    modelCalls += 1;
    res.setHeader("Content-Type", "application/json");
    // First turn asks for the catalogued skill; every later turn settles the
    // terminal verdict. The shim lets precheck's discovery read succeed and
    // kills the loop's read_skill body read.
    res.end(modelCalls === 1
      ? openAiBody("", [{ id: "call_1", name: "read_skill", arguments: JSON.stringify({ path: SKILL_PATH }) }])
      : verdictBody());
  });
  const shim = installGitShim("after-first");
  try {
    const result = await runReviewEngine(skillsRequest(server.url, f), skillsDeps(f));
    assert.equal(result.outputs.verdict, "approve", "the review settled on the terminal verdict after the failed read");
    assert.ok(modelCalls >= 2, "the model was called again after the read_skill round");
    assert.match(modelBodies[0] ?? "", /read_skill/, "the first turn requested read_skill");
    assert.ok(
      modelBodies.every((body) => !body.includes(SKILL_BODY_MARKER)),
      "the skill body never reached the model: the read failed",
    );
    assert.equal(result.diffFingerprint, "", "a verdict reached without a catalogued skill body must not carry a reusable fingerprint");
  } finally {
    shim.restore();
    await server.close();
    f.cleanup();
  }
});
