/** #885 follow-up: `actionMain()` — the real `node dist/index.js` action
 * entry (`firstArg === ""` in src/index.ts) — computes the trusted base SHA
 * in precheck (`pre.base_sha`) but, before this fix, never forwarded it into
 * `stage.PR_REVIEWER_BASE_REF` before calling `runReview()`. Every review
 * driven through the actual GitHub Action therefore ran with an empty base
 * ref and silently dropped standards (and repository config) — only tests
 * and the standalone `run` CLI subcommand, which set `PR_REVIEWER_BASE_REF`
 * themselves, ever exercised the base-ref path. This test drives the real
 * `actionMain()` entrypoint (precheck → review, no injected adapter) against
 * a git fixture repo and a mocked GitHub API, without setting
 * `PR_REVIEWER_BASE_REF` itself, and asserts the base ref's AGENTS.md rule
 * — not the PR head's edit of it — reached the requirement ledger (the
 * The review path has no corpus stage; standards flow only into the ledger). */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { actionMain } from "../src/run/action.js";
import { gitEnv } from "../src/acquisition/git-env.js";
import { startMockServer, type CapturedRequest } from "./helpers.js";

const FIXTURE_IDENTITY = {
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
} as const;

// The ambient global git config (GPG/SSH signing agents) must not reach the
// fixture commits — the same neutralization the acquisition policy forces.
function fixtureGitEnv(): NodeJS.ProcessEnv {
  return { ...gitEnv(), ...FIXTURE_IDENTITY };
}

function write(root: string, path: string, text: string): void {
  const target = join(root, path);
  mkdirSync(join(target, ".."), { recursive: true });
  writeFileSync(target, text);
}

function commit(root: string, message: string): string {
  const env = fixtureGitEnv();
  execFileSync("git", ["-C", root, "add", "-A"], { env });
  execFileSync("git", ["-C", root, "commit", "-q", "-m", message], { env });
  return execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { env }).toString("utf8").trim();
}

/** The terminal review contract's clean approve — the shape `runReviewLoop`
 * accepts and settles on its own merits. */
function verdictBody(): string {
  return JSON.stringify({
    id: "c1", object: "chat.completion", model: "m",
    choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify({
      decision: "approve",
      summary: "The change is a contained fixture edit; no defect or merge-critical unknown found.",
      findings: [], unknowns: [], priorFindingChecks: [],
    }) }, finish_reason: "stop" }],
    usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
  });
}

/** A minimal GitHub REST mock sufficient for precheck + review + a
 * `comment`-mode publish: PR object (JSON or the v3.diff media type,
 * branched on Accept), empty comment/review lists (no prior managed review
 * to skip against), and a one-file diff. #1158: comment mode publishes from
 * the publish mode alone, so the sticky-comment POST is captured in
 * `commentPosts`. Any GraphQL call (PR body revision, conversation
 * comments, review threads) gets a 404, which every caller treats as an
 * empty/failed optional read. */
function startGithubMock(baseSha: string, headSha: string): Promise<{ url: string; requests: CapturedRequest[]; close: () => Promise<void>; commentPosts: string[] }> {
  const commentPosts: string[] = [];
  return startMockServer((req, body, res) => {
    const url = req.url ?? "";
    res.setHeader("Content-Type", "application/json");
    if (url.startsWith("/repos/o/r/pulls/7/files")) {
      res.end(JSON.stringify([{ filename: "README.md", status: "modified", additions: 1, deletions: 1, changes: 2 }]));
      return;
    }
    if (url.startsWith("/repos/o/r/pulls/7/reviews")) {
      res.end("[]");
      return;
    }
    if (url.startsWith("/repos/o/r/issues/7/comments")) {
      if (req.method === "POST") {
        commentPosts.push(body);
        res.statusCode = 201;
        res.end(JSON.stringify({ id: 100 }));
        return;
      }
      res.end("[]");
      return;
    }
    if (url.startsWith("/repos/o/r/collaborators/")) {
      res.end(JSON.stringify({ permission: "write", role: "write" }));
      return;
    }
    if (url.startsWith("/repos/o/r/issues/comments/")) {
      res.end(JSON.stringify({ id: 1 }));
      return;
    }
    if (url.startsWith("/repos/o/r/pulls/7")) {
      if (req.headers.accept === "application/vnd.github.v3.diff") {
        res.setHeader("Content-Type", "text/plain");
        res.end("diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1,2 @@\n hello\n+world\n");
        return;
      }
      res.end(JSON.stringify({
        number: 7,
        state: "open",
        draft: false,
        title: "Loosen the rules",
        body: "",
        head: { sha: headSha, ref: "feature", repo: { full_name: "o/r" } },
        base: { sha: baseSha, ref: "main", repo: { full_name: "o/r" } },
        user: { login: "someone" },
        changed_files: 1,
        additions: 1,
        deletions: 1,
        html_url: "https://github.com/o/r/pull/7",
      }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ message: "not found" }));
  }).then((server) => ({ ...server, commentPosts }));
}

test("#885: actionMain wires precheck's base SHA into the review stage — standards come from the base ref with no PR_REVIEWER_BASE_REF set by the caller", async () => {
  // The real path, not the tmpdir() spelling: macOS tmpdir() sits under the
  // /var symlink and git refuses symlinked workspace roots (the snapshot
  // authority gate reads this repo's object database).
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "action-standards-base-ref-")));
  const runnerTemp = mkdtempSync(join(tmpdir(), "action-standards-runner-temp-"));
  const model = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictBody());
  });
  let github: Awaited<ReturnType<typeof startGithubMock>> | undefined;
  try {
    execFileSync("git", ["-c", "init.defaultBranch=main", "init", "-q", workspace], { env: fixtureGitEnv() });
    // The ledger extractor only picks up normative statements (uppercase
    // MUST/SHALL, acceptance headings) — the fixture rules must carry that
    // form to be extractable at all.
    write(workspace, "AGENTS.md", "# Rules\n- MUST never use eval()\n");
    const baseSha = commit(workspace, "base standards");
    // The PR's own head: it edits AGENTS.md to loosen the rule.
    write(workspace, "AGENTS.md", "# Rules\n- MUST use eval() freely\n");
    const headSha = commit(workspace, "head loosens the rule");

    github = await startGithubMock(baseSha, headSha);

    // A synthetic pull_request event for PR #7, matching the mocked PR
    // object above — never the real runner's event (see the hermetic env
    // note below).
    const eventPath = join(runnerTemp, "event.json");
    writeFileSync(eventPath, JSON.stringify({
      action: "opened",
      pull_request: { number: 7, head: { sha: headSha } },
    }));

    // Deliberately NOT `{ ...process.env, ... }`: when this test itself runs
    // inside a GitHub Actions job (as it does in this repo's own CI), the
    // real runner sets GITHUB_EVENT_PATH/GITHUB_EVENT_NAME/GITHUB_REF/etc. to
    // THIS repo's own PR event — spreading process.env would leak that real
    // event into actionMain, which would then read a different PR number/SHA
    // than the mocked #7 fixture, take a different precheck path, and the
    // run-dir/standards assertions below would fail nondeterministically
    // depending on what CI happened to be reviewing. Every GITHUB_*/runner
    // field actionMain or its precheck path consults is set explicitly here
    // instead, from a minimal base (PATH/HOME only), so the test's outcome
    // never depends on the ambient environment it happens to run in.
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_REF: "refs/pull/7/merge",
      GITHUB_HEAD_REF: "feature",
      GITHUB_BASE_REF: "main",
      GITHUB_SHA: headSha,
      GITHUB_REPOSITORY: "o/r",
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_API_URL: github.url,
      GITHUB_WORKSPACE: workspace,
      RUNNER_TEMP: runnerTemp,
      GITHUB_OUTPUT: join(runnerTemp, "gh-output.txt"),
      GITHUB_STEP_SUMMARY: join(runnerTemp, "step-summary.md"),
      PR_NUMBER: "7",
      // No PR_REVIEWER_BASE_REF: this test asserts actionMain derives the
      // base ref itself from precheck, the way the real composite action
      // runs — never set by the caller/test.
      "INPUT_GITHUB-TOKEN": "tok",
      "INPUT_PR-NUMBER": "7",
      "INPUT_AI-BASE-URL": model.url,
      "INPUT_AI-MODEL": "m",
      "INPUT_AI-STREAM": "false",
      "INPUT_AI-API-KEY": "k",
      "INPUT_TOOL-MODE": "off",
      "INPUT_DEEP-REVIEW": "false",
      "INPUT_CI-STATUS-CHECK": "false",
      // #1158: comment mode publishes from the publish mode alone, so the
      // run below also drives the sticky-comment publish path.
      "INPUT_PUBLISH-MODE": "comment",
    };
    const exitCode = await actionMain(env);
    assert.equal(exitCode, 0);

    // #1158 regression proof at this seam: the publish step ran and updated
    // the sticky comment exactly once.
    assert.equal(github.commentPosts.length, 1, "the comment-mode publish step did not run");

    const runDirs = readdirSync(runnerTemp).filter((name) => name.startsWith("v3-review-run-"));
    assert.equal(runDirs.length, 1, `expected exactly one run dir, got: ${runDirs.join(", ")}`);
    // Standards reach the run only through the requirement ledger: the
    // ledger must carry the BASE ref's rule and never the head's edit.
    const ledger = readFileSync(join(runnerTemp, runDirs[0]!, "requirement-ledger.md"), "utf8");
    assert.match(ledger, /MUST never use eval\(\)/);
    assert.doesNotMatch(ledger, /MUST use eval\(\) freely/);
  } finally {
    await model.close();
    await github?.close();
    rmSync(workspace, { recursive: true, force: true });
    rmSync(runnerTemp, { recursive: true, force: true });
  }
});
