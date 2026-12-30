/** #904: a repository-relative system-prompt-file resolves against the
 * trusted base ref, not the run's artifact directory (which made every repo
 * path fail) and not the PR head. */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runReview } from "../src/run/review.js";
import { startMockServer } from "./helpers.js";
import type { PlatformReadAdapter } from "../src/platform/types.js";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};

function gitIn(dir: string, args: readonly string[]): string {
  return execFileSync("git", args, { cwd: dir, env: GIT_ENV, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }) as string;
}

/** The v4 terminal verdict contract: a clean approve settles the run on the
 * first model turn, so the captured bodies are the primary lane's. */
function verdictBody(): string {
  return JSON.stringify({
    id: "c1", object: "chat.completion", model: "m",
    choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify({
      decision: "approve",
      summary: "Contained change; no defect found.",
      findings: [], unknowns: [], priorFindingChecks: [],
    }) }, finish_reason: "stop" }],
    usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
  });
}

interface PromptFixture {
  workspace: string;
  runDir: string;
  baseSha: string;
  headSha: string;
  adapter: PlatformReadAdapter;
  cleanup: () => void;
}

/** A REAL git repo with an adapter that vouches for its real SHAs: the
 * snapshot authority gate re-verifies the reviewed head against the
 * workspace's object database, and the base-ref reads (#904) resolve
 * against the same database. Synthetic SHAs refuse authority before any
 * model call. */
function promptFixture(options: { baseFiles: Record<string, string>; headPatch?: (root: string) => void }): PromptFixture {
  // The real path, not the tmpdir() spelling: macOS tmpdir() sits under the
  // /var symlink, and the snapshot's fail-closed chain check refuses
  // symlinked path components.
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "v3-prompt-ws-")));
  const runDir = mkdtempSync(join(tmpdir(), "v3-prompt-run-"));
  gitIn(workspace, ["init", "-q", "-b", "main", "."]);
  for (const [name, content] of Object.entries(options.baseFiles)) {
    const target = join(workspace, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  gitIn(workspace, ["add", "-A"]);
  gitIn(workspace, ["commit", "-qm", "base"]);
  const baseSha = gitIn(workspace, ["rev-parse", "HEAD"]).trim();
  if (options.headPatch !== undefined) options.headPatch(workspace);
  else writeFileSync(join(workspace, "app.py"), "def handler(req):\n    return eval(req)\n");
  gitIn(workspace, ["add", "-A"]);
  gitIn(workspace, ["commit", "-qm", "head"]);
  const headSha = gitIn(workspace, ["rev-parse", "HEAD"]).trim();
  const adapter = {
    platform: "github",
    getPr: async () => ({
      number: 7,
      title: "Loosen the rules",
      body: "",
      state: "open",
      draft: false,
      head: { sha: headSha, ref: "feature", repo: { full_name: "o/r" } },
      base: { sha: baseSha, ref: "main", repo: { full_name: "o/r" } },
      user: { login: "someone" },
      changed_files: 1,
      additions: 1,
      deletions: 1,
      html_url: "https://github.com/o/r/pull/7",
    }),
    getPrDiff: async () => "diff --git a/app.py b/app.py\n--- a/app.py\n+++ b/app.py\n@@ -1 +1 @@\n-def handler(req):\n-    return req\n+def handler(req):\n+    return eval(req)\n",
    listPrFiles: async () => ({ ok: true, data: [{ filename: "app.py", status: "modified", additions: 1, deletions: 1, changes: 2 }] }),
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
  return {
    workspace, runDir, baseSha, headSha, adapter,
    cleanup: (): void => { rmSync(workspace, { recursive: true, force: true }); rmSync(runDir, { recursive: true, force: true }); },
  };
}

async function reviewWithPrompt(fixture: PromptFixture, env: Record<string, string>, promptFile = ".agents/review.md"): Promise<string[]> {
  const bodies: string[] = [];
  const server = await startMockServer((_req, reqBody, res) => {
    bodies.push(String(reqBody));
    res.setHeader("Content-Type", "application/json");
    res.end(verdictBody());
  });
  try {
    await runReview({
      env: { GITHUB_OUTPUT: join(fixture.runDir, "gh-output.txt"), IS_FORK_PR: "false", ...env },
      inputs: {
        "github-token": "tok", repo: "o/r", "pr-number": "7",
        "ai-base-url": server.url, "ai-model": "m", "ai-stream": "false", "ai-api-key": "k",
        "system-prompt-file": promptFile, "system-prompt-mode": "append",
      },
      runDir: fixture.runDir, workspace: fixture.workspace, platformAdapter: fixture.adapter, persistArtifacts: true, quiet: true,
    });
  } finally {
    await server.close();
  }
  return bodies;
}

/** The system slot's content of every captured request body: the diff rides
 * the corpus too, so a whole-body match cannot tell the resolved prompt from
 * a diff line that happens to quote it. */
function systemContents(bodies: string[]): string[] {
  return bodies.map((body) => {
    const parsed = JSON.parse(body) as { messages?: Array<{ role?: string; content?: unknown }> };
    const system = parsed.messages?.find((message) => message.role === "system");
    return typeof system?.content === "string" ? system.content : "";
  });
}

test("#904: a relative system-prompt-file is read from the base ref, not the run dir or the PR head", async () => {
  const fixture = promptFixture({
    baseFiles: {
      "app.py": "def handler(req):\n    return req\n",
      ".agents/review.md": "BASE PROMPT RULE\n",
    },
    headPatch: (root) => {
      writeFileSync(join(root, "app.py"), "def handler(req):\n    return eval(req)\n");
      writeFileSync(join(root, ".agents/review.md"), "HEAD PROMPT RULE\n");
    },
  });
  try {
    // The adversarial placement #904 fixes: the same repo-relative path also
    // exists in the run's artifact directory. Only the base-ref read may win.
    mkdirSync(join(fixture.runDir, ".agents"), { recursive: true });
    writeFileSync(join(fixture.runDir, ".agents", "review.md"), "RUNDIR PROMPT RULE\n");

    const bodies = await reviewWithPrompt(fixture, { PR_REVIEWER_BASE_REF: fixture.baseSha });
    assert.ok(bodies.length > 0, "the review must reach the model instead of failing on the prompt file");
    const systems = systemContents(bodies);
    assert.ok(systems.some((system) => system.includes("BASE PROMPT RULE")), "the base ref's prompt must reach the system slot");
    assert.ok(!systems.some((system) => system.includes("HEAD PROMPT RULE")), "the PR head's rewrite must not reach the system slot");
    assert.ok(!bodies.some((body) => body.includes("RUNDIR PROMPT RULE")), "the run dir's copy must never be read");
  } finally {
    fixture.cleanup();
  }
});

test("#904: an absolute prompt path inside the workspace is read from the base ref, not the checkout", async () => {
  const fixture = promptFixture({
    baseFiles: {
      "app.py": "def handler(req):\n    return req\n",
      ".agents/review.md": "BASE PROMPT RULE\n",
    },
    headPatch: (root) => {
      writeFileSync(join(root, "app.py"), "def handler(req):\n    return eval(req)\n");
      writeFileSync(join(root, ".agents/review.md"), "HEAD PROMPT RULE\n");
    },
  });
  try {
    const bodies = await reviewWithPrompt(
      fixture,
      { PR_REVIEWER_BASE_REF: fixture.baseSha },
      join(fixture.workspace, ".agents/review.md"),
    );
    const systems = systemContents(bodies);
    assert.ok(systems.some((system) => system.includes("BASE PROMPT RULE")), "the base ref's prompt must reach the system slot");
    assert.ok(!systems.some((system) => system.includes("HEAD PROMPT RULE")), "the PR head's rewrite must not reach the system slot");
  } finally {
    fixture.cleanup();
  }
});

test("#904: with no base ref the prompt file is read from the checkout", async () => {
  const fixture = promptFixture({
    baseFiles: {
      "app.py": "def handler(req):\n    return req\n",
      ".agents/review.md": "CHECKOUT PROMPT RULE\n",
    },
  });
  try {
    const bodies = await reviewWithPrompt(fixture, {});
    const systems = systemContents(bodies);
    assert.ok(systems.some((system) => system.includes("CHECKOUT PROMPT RULE")));
  } finally {
    fixture.cleanup();
  }
});

test("#904: an absolute operator prompt path is read from disk, never from the repository", async () => {
  // v4's snapshot authority refuses an unresolvable base ref before any model
  // call, so the disk-read invariant is exercised against a resolvable base
  // that does NOT carry the prompt file: the absolute path still wins, and
  // the repository contributes nothing to the system slot.
  const fixture = promptFixture({ baseFiles: { "app.py": "def handler(req):\n    return req\n" } });
  try {
    const promptPath = join(fixture.runDir, "operator-prompt.md");
    writeFileSync(promptPath, "OPERATOR PROMPT RULE\n");

    const bodies = await reviewWithPrompt(fixture, { PR_REVIEWER_BASE_REF: fixture.baseSha }, promptPath);
    const systems = systemContents(bodies);
    assert.ok(systems.some((system) => system.includes("OPERATOR PROMPT RULE")));
  } finally {
    fixture.cleanup();
  }
});