/**
 * #1678: the Gitea forge identity inherits the fork/trust boundary UNCHANGED.
 *
 * The requirement is not "Gitea has a fork policy" — it is that introducing
 * the `gitea` identity neither WEAKENS nor ALTERS the existing one. These
 * tests compose the REAL seams a Gitea-served review crosses:
 *
 *  1. the real Gitea read adapter (`createGiteaPlatform` — the Forgejo-family
 *     adapter carrying the Gitea identity) fetches a real Gitea-shaped pull
 *     object over `/api/v1` (mock HTTP: real request paths and headers), and
 *     the ONE fork derivation (`deriveIsFork` / its fail-closed `deriveFork`
 *     wrapper) reads that object exactly as it reads a Forgejo or GitHub one;
 *  2. the real precheck comment-command gate, driven through that same Gitea
 *     adapter, defers a fork PR (`comment-fork-pr`) instead of letting a
 *     comment force a privileged review;
 *  3. the real engine boundary: with NO host-supplied `IS_FORK_PR`, the flag
 *     the engine DERIVES from the Gitea-served object (admission → fold →
 *     `review-request.json`) lands the same deterministic fork restrictions
 *     the v4 review path pins for every family: the fork lane advertises no
 *     tool surface, and a fork's clean approval is never certified.
 *
 * No Gitea-specific fork policy exists anywhere in src/: there is no fork
 * branch keyed on the declared identity, and these tests pin the
 * Gitea==Forgejo outcomes rather than re-asserting an implementation
 * expression.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runReviewEngine } from "../src/engine/review.js";
import { deriveFork } from "../src/run/stages.js";
import { deriveIsFork } from "../src/platform/pr.js";
import { createGiteaPlatform } from "../src/platform/gitea.js";
import { ForgejoAdapter } from "../src/platform/forgejo.js";
import { runPrecheck } from "../src/precheck/decide.js";
import { gitEnv } from "../src/acquisition/git-env.js";
import { initRepo, startGitHttpFixture } from "./acquisition-fixture.js";
import { startMockServer, type MockServer } from "./helpers.js";

const REPO = "acme/widgets";
const DIFF = "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1,2 @@\n hello\n+world\n";

/** A pull object shaped as upstream Gitea's `GET /api/v1/repos/{owner}/{repo}/pulls/{n}`
 * answers (GitHub-compatible `head.repo.full_name` / `base.repo.full_name`).
 * `headSha`/`baseSha` override the commit SHAs the object vouches for — the
 * engine tests pass the real fixture SHAs; the derivation tests need no
 * commits at all. */
function giteaPr(overrides: { head?: string; headSha?: string; baseSha?: string } = {}): Record<string, unknown> {
  return {
    id: 42,
    number: 7,
    title: "Add widget mode",
    body: "Implements widget mode.",
    state: "open",
    draft: false,
    merged: false,
    html_url: `https://gitea.example/${REPO}/pulls/7`,
    user: { id: 3, login: "dev" },
    head: {
      sha: overrides.headSha ?? "b".repeat(40),
      ref: "widget-mode",
      label: `${overrides.head ?? "someone/other-widgets"}:widget-mode`,
      repo: { id: 8, name: "other-widgets", full_name: overrides.head ?? "someone/other-widgets" },
    },
    base: {
      sha: overrides.baseSha ?? "a".repeat(40),
      ref: "main",
      label: `${REPO}:main`,
      repo: { id: 9, name: "widgets", full_name: REPO },
    },
  };
}

/** A mock Gitea instance speaking the family's `/api/v1` surface: PR read,
 * diff, files, comment/review lists, and the token-mode permission pair
 * (`/user` + `/collaborators/{login}/permission`). Unmatched reads 404 —
 * every consumer downstream of a failed read already fails soft by contract. */
async function startGiteaInstance(pr: unknown): Promise<MockServer & { paths: string[] }> {
  const paths: string[] = [];
  const server = await startMockServer((req, _body, res) => {
    const url = (req.url ?? "").split("?")[0]!;
    paths.push(url);
    if (url.endsWith("/pulls/7.diff")) {
      res.setHeader("Content-Type", "text/plain");
      res.end(DIFF);
      return;
    }
    if (url.endsWith("/collaborators/dev/permission") || url.endsWith("/collaborators/alice/permission")) {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ permission: "write" }));
      return;
    }
    if (url === "/api/v1/user") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ login: "dev" }));
      return;
    }
    if (url.endsWith("/pulls/7/files")) {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify([{ filename: "README.md", status: "modified", additions: 1, deletions: 0, changes: 1 }]));
      return;
    }
    if (url.endsWith("/pulls/7")) {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(pr));
      return;
    }
    if (url.includes("/comments") || url.includes("/reviews") || url.endsWith("/status") || url.includes("/check-runs")) {
      res.setHeader("Content-Type", "application/json");
      res.end("[]");
      return;
    }
    res.statusCode = 404;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ errors: null }));
  });
  return Object.assign(server, { paths });
}

// --- 1. the ONE derivation reads a Gitea-fetched PR object like any family input --

test("#1678: a fork PR served by the real Gitea adapter derives fork=true through the shared derivation", async () => {
  const server = await startGiteaInstance(giteaPr());
  try {
    const adapter = createGiteaPlatform({ repo: REPO, prNumber: "7", baseUrl: server.url, token: "gitea-token" });
    const fetched = await adapter.getPr();
    assert.ok(fetched && typeof fetched === "object", "the adapter fetched the PR object over /api/v1");
    assert.ok(server.paths.includes(`/api/v1/repos/${REPO}/pulls/7`), "the request crossed the shared family endpoint");
    assert.equal(deriveIsFork(fetched), true);
    assert.equal(deriveFork(fetched), "true");

    // Same-repository head: not a fork.
    const sameRepo = await startGiteaInstance(giteaPr({ head: REPO }));
    try {
      const fetchedSameRepo = await createGiteaPlatform({ repo: REPO, prNumber: "7", baseUrl: sameRepo.url, token: "t" }).getPr();
      assert.equal(deriveIsFork(fetchedSameRepo), false);
      assert.equal(deriveFork(fetchedSameRepo), "false");
    } finally {
      await sameRepo.close();
    }

    // Fail-closed shapes on the SAME derivation: a Gitea answer whose head
    // repository identity is missing, or an unusable object, conservatively
    // derives a fork — the reading every other family input already gets.
    const headless = structuredClone(giteaPr());
    delete (headless.head as Record<string, unknown>).repo;
    assert.equal(deriveFork(headless), "true");
    assert.equal(deriveFork({}), "true");
  } finally {
    await server.close();
  }
});

test("#1678: Gitea and Forgejo adapters yield identical fork derivations for identical payloads", async () => {
  const payloads = [giteaPr(), giteaPr({ head: REPO }), { state: "open" }, {}];
  for (const payload of payloads) {
    const instance = await startGiteaInstance(payload);
    try {
      const viaGitea = deriveFork(await createGiteaPlatform({ repo: REPO, prNumber: "7", baseUrl: instance.url, token: "gt" }).getPr());
      const viaForgejo = deriveFork(await new ForgejoAdapter({ repo: REPO, prNumber: "7", baseUrl: instance.url, token: "ft" }).getPr());
      assert.equal(viaGitea, viaForgejo, "one payload, both identities, one verdict — no Gitea-specific fork reading");
    } finally {
      await instance.close();
    }
  }
});

// --- 2. the precheck seam: a Gitea fork cannot force a privileged review --------

const commentEnv = (instanceUrl: string): Record<string, string> => ({
  REPO,
  PR_NUMBER: "7",
  PLATFORM: "gitea",
  FORGEJO_API_URL: instanceUrl,
  GITEA_TOKEN: "gitea-token",
  PUBLISH_MODE: "comment",
  AI_MODEL: "test-model",
  REREVIEW_COMMAND: "/ai-review",
});

test("#1678: an authorized /ai-review on a Gitea-served fork PR is deferred (comment-fork-pr), not reviewed", async () => {
  const server = await startGiteaInstance(giteaPr());
  try {
    const output = await runPrecheck({
      env: commentEnv(server.url),
      adapter: createGiteaPlatform({ repo: REPO, prNumber: "7", baseUrl: server.url, token: "gitea-token" }),
      event: { name: "issue_comment", action: "created", comment: { id: 1, body: "/ai-review", user: "alice" } },
    });
    assert.equal(output.should_review, "false");
    assert.equal(output.skip_reason, "comment-fork-pr");
    // The commenter authorization itself crossed the same shared family
    // endpoint — the skip is the fork gate firing, not an earlier
    // authorization failure dressed up as one.
    assert.ok(server.paths.some((p) => p.includes("/collaborators/alice/permission")));
  } finally {
    await server.close();
  }

  // Same-repository twin: the fork gate does NOT fire — the authorized
  // command proceeds to a review. So the deferral above is the fork
  // boundary, not a blanket refusal of Gitea comment commands.
  const sameRepo = await startGiteaInstance(giteaPr({ head: REPO }));
  try {
    const output = await runPrecheck({
      env: commentEnv(sameRepo.url),
      adapter: createGiteaPlatform({ repo: REPO, prNumber: "7", baseUrl: sameRepo.url, token: "gitea-token" }),
      event: { name: "issue_comment", action: "created", comment: { id: 1, body: "/ai-review", user: "alice" } },
    });
    assert.equal(output.should_review, "true");
  } finally {
    await sameRepo.close();
  }
});

// --- 3. the engine boundary: the DERIVED flag lands the exact fork restrictions --

/** The terminal review contract's clean approve — the shape `runReviewEngine`
 * accepts and settles on its own merits. */
const CLEAN_APPROVE = {
  decision: "approve",
  summary: "The change is contained; no defect or merge-critical unknown found.",
  findings: [],
  unknowns: [],
  priorFindingChecks: [],
};

function verdictBody(verdict: Record<string, unknown>): string {
  return JSON.stringify({
    id: "c1",
    object: "chat.completion",
    model: "m",
    choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify(verdict) }, finish_reason: "stop" }],
    usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
  });
}

// The engine's snapshot authority gate re-verifies the reviewed head against
// the workspace's OWN object database before any model call, so the engine
// run needs a real repo holding the commits the PR object vouches for — a
// plain temp directory refuses authority and settles without a model call.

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

interface LocalRepo {
  root: string;
  baseSha: string;
  headSha: string;
  cleanup(): void;
}

/** A real repo with a base commit and a head commit (the same README change
 * the mock Gitea instance serves as the pull diff). The real path, not the
 * tmpdir() spelling: the fork lane's bare-object cache root refuses symlinked
 * path components (fail-closed chain check). */
function localRepo(): LocalRepo {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gitea-fork-")));
  gitIn(root, ["init", "-q", "-b", "main", "."]);
  writeFileSync(join(root, "README.md"), "hello\n");
  gitIn(root, ["add", "-A"]);
  gitIn(root, ["commit", "-qm", "base"]);
  const baseSha = gitIn(root, ["rev-parse", "HEAD"]).trim();
  writeFileSync(join(root, "README.md"), "hello\nworld\n");
  gitIn(root, ["add", "-A"]);
  gitIn(root, ["commit", "-qm", "head"]);
  const headSha = gitIn(root, ["rev-parse", "HEAD"]).trim();
  return { root, baseSha, headSha, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

type EngineResult = Awaited<ReturnType<typeof runReviewEngine>>;

test("#1678: with no host-supplied IS_FORK_PR, the engine derives the flag from the Gitea-served pull and gates forks identically", async (t) => {
  // A real smart-HTTP forge serves the fork head over the canonical PR ref;
  // the Gitea-served PR object vouches for the SAME real commits, so the
  // snapshot authority gate and the bare-store acquisition read one identity.
  const forge = await startGitHttpFixture();
  t.after(() => forge.close());
  const forgeBase = await initRepo(forge, REPO);
  await forge.updateRef(REPO, "refs/heads/feature", forgeBase);
  const forgeHead = await forge.commit(REPO, "README.md", "hello\nworld\n", "head", "refs/heads/feature");
  await forge.updateRef(REPO, "refs/pull/7/head", forgeHead);

  const model = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictBody(CLEAN_APPROVE));
  });
  t.after(() => model.close());
  const repo = localRepo();
  t.after(repo.cleanup);

  /** One engine run against a fresh Gitea instance. NO `IS_FORK_PR` anywhere
   * (the request carries no flag): the engine must derive it from the object
   * this Gitea instance serves, exactly as the family path does. */
  const runOne = async (pr: unknown, headSha: string, runName: string): Promise<{ forkFlag: unknown; result: EngineResult }> => {
    const instance = await startGiteaInstance(pr);
    try {
      const runDir = join(repo.root, runName);
      mkdirSync(runDir, { recursive: true });
      const result = await runReviewEngine({
        repository: REPO,
        prNumber: "7",
        headSha,
        baseRef: "",
        isForkPr: "",
        platform: "gitea",
        forgejoApiUrl: forge.baseUrl,
        ciChecksFile: join(runDir, "ci-checks.md"),
        inputs: {
          "github-token": "tok",
          "forgejo-token": "gitea-token",
          repo: REPO,
          "pr-number": "7",
          platform: "gitea",
          "forgejo-api-url": forge.baseUrl,
          "ai-base-url": model.url,
          "ai-model": "m",
          "ai-stream": "false",
          "ai-api-key": "k",
          "publish-mode": "review_verdict",
          "ci-interval-sec": "1",
          "ci-timeout-sec": "30",
        },
        ambient: {},
        triggerReason: "manual",
        forceRereview: false,
      }, {
        workspace: repo.root,
        runDir,
        outputsSink: "/dev/null",
        stepSummaryPath: join(repo.root, "summary.md"),
        adapter: createGiteaPlatform({ repo: REPO, prNumber: "7", baseUrl: instance.url, token: "gitea-token" }),
        persistArtifacts: true,
        quiet: true,
        log: () => {},
        error: () => {},
        annotate: () => {},
      });
      const request = JSON.parse(readFileSync(join(runDir, "review-request.json"), "utf8")) as Record<string, unknown>;
      return { forkFlag: request.is_fork_pr, result };
    } finally {
      await instance.close();
    }
  };

  const fork = await runOne(
    giteaPr({ head: "someone/other-widgets", headSha: forgeHead, baseSha: forgeBase }),
    forgeHead,
    "run-fork",
  );
  assert.equal(fork.forkFlag, "true", "the flag the engine recorded was DERIVED from the Gitea-served pull object");
  assert.equal(fork.result.outputs.verdict, "approve");
  // The fork restrictions the v4 review path pins: the fork lane advertises
  // no tool surface on the wire…
  const forkRequestCount = model.requests.length;
  assert.ok(forkRequestCount >= 1, "the fork run reached the model");
  for (const turn of model.requests.slice(0, forkRequestCount)) {
    const forkWire = JSON.parse(turn.body) as { tools?: unknown };
    assert.ok(
      forkWire.tools === undefined || (Array.isArray(forkWire.tools) && forkWire.tools.length === 0),
      "the fork lane advertises no tools",
    );
  }
  // …and a fork's clean approval is never certified without the operator's
  // explicit scope: the disposition withholds it.
  assert.equal(fork.result.finalDisposition?.kind, "incomplete");
  assert.equal(fork.result.finalDisposition?.reason, "approval_withheld");
  assert.equal(fork.result.reviewedHeadSha, forgeHead, "the reviewed head is the commit Gitea vouched for");

  const control = await runOne(giteaPr({ head: REPO, headSha: repo.headSha, baseSha: repo.baseSha }), repo.headSha, "run-control");
  assert.equal(control.forkFlag, "false", "a same-repository Gitea pull is not a fork — the identity grants no extra trust either");
  assert.equal(control.result.outputs.verdict, "approve");
  assert.equal(control.result.finalDisposition?.kind, "approve");
  assert.equal(control.result.finalDisposition?.reason, "approval_certified");
  const controlRequests = model.requests.slice(forkRequestCount);
  assert.ok(controlRequests.length >= 1, "the control run reached the model");
  for (const turn of controlRequests) {
    const controlWire = JSON.parse(turn.body) as { tools?: unknown };
    assert.ok(
      Array.isArray(controlWire.tools) && controlWire.tools.length > 0,
      "the same-repository lane advertises its tools — the fork restriction is the fork's, not a blanket disable",
    );
  }
});
