/**
 * #590: the host-neutral Tangled/Spindle runner.
 *
 * These drive `platformActionMain` — precheck → review → publish in one ordinary
 * Node process — with the forge READ and WRITE capabilities injected as host
 * seams (a Tangled-shaped read adapter + a Tangled write API) and the model
 * served by a local mock. The environment deliberately carries NO GitHub
 * Actions bookkeeping (`GITHUB_EVENT_PATH` / `GITHUB_OUTPUT` /
 * `GITHUB_STEP_SUMMARY` / `RUNNER_TEMP`) and NO `GITHUB_API_URL`: if any stage
 * fell back to a GitHub or Forgejo client, it would fail rather than complete.
 *
 * Coverage of the issue's acceptance list:
 *   - a mocked Tangled context completes precheck → review → publish;
 *   - skip / no-review behavior is preserved (and publishes nothing, and the
 *     skip reason is named on stderr);
 *   - review failures propagate (the process rejects);
 *   - publish failures propagate as a non-zero exit (and a superseded head
 *     exits 0, exactly like the Action);
 *   - no GitHub Actions bookkeeping variables are required;
 *   - the runner drives the SAME `runReview` engine and the Tangled publish
 *     seam (no gh/python/shell, no GitHub/Forgejo fallback);
 *   - an explicitly configured GitHub/Forgejo platform is refused rather than
 *     routed to that forge (the config input cannot re-resolve the platform
 *     behind the runner's Tangled pin);
 *   - #1692: a publishing run whose context lacks the knot host or the
 *     repository DID is refused BEFORE the model review with a diagnostic
 *     naming the missing variable, while a run whose pull is closed or a
 *     proven draft skips without needing either;
 *   - #1696: that named diagnostic comes BEFORE the Tangled diff-read
 *     refusal, so an operator sees the missing variable and not the generic
 *     capability refusal;
 *   - #1696 review: the missing knot config also surfaces the named
 *     diagnostic when it is itself the gap that made the pull's metadata
 *     unreadable, instead of being bypassed by that failure;
 *   - the shipped bundle dispatches the `tangled` command and maps its exit
 *     code (the public entry, not only the library call).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { platformActionMain, PlatformActionError } from "../src/run/platform-action.js";
import { tangledCapabilityError, tangledContextFromEnv } from "../src/platform/tangled.js";
import { TangledHeadReadConfigError } from "../src/platform/tangled-head.js";
import { startMockServer } from "./helpers.js";
import type { PlatformReadAdapter } from "../src/platform/types.js";
import {
  type NativeReviewRequest,
  type NativeReviewSurface,
  type PublishCommentRef,
  type PublishPlatformApi,
  type PublishReviewRef,
} from "../src/platform/publish-api.js";

const HEAD = "a".repeat(40);
const HEAD2 = "b".repeat(40);
const BASE = "c".repeat(40);

/** The repository root, resolved from the COMPILED test's own directory:
 * the suite runs from `.test-build/tests-v3/`, so a repo-relative path
 * cannot be resolved against the test file's directory. */
const ROOT = resolve(__dirname, "..", "..");

function verdictResponse(): string {
  return JSON.stringify({
    id: "c1", object: "chat.completion", model: "m",
    choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify({
      decision: "approve", summary: "Looks fine.\n", findings: [], unknowns: [], priorFindingChecks: [],
    }) }, finish_reason: "stop" }],
    usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
  });
}

/** The reads a small Tangled pull needs, served offline. The object's forge tag
 * is `tangled`; the runner pins the platform so this adapter is the only read
 * source. Every method the pipeline touches under the test's feature flags
 * (tools off, deep review off) is served; nothing else is reached. */
function tangledReadCapability(overrides: {
  getPr?: () => Promise<unknown | null>;
  getPrDiff?: () => Promise<string>;
  headSha?: string;
  baseSha?: string;
} = {}): PlatformReadAdapter {
  return {
    platform: "tangled",
    getPr: overrides.getPr ?? (() => Promise.resolve({
      title: "Tangled pull",
      body: "",
      state: "open",
      draft: false,
      head: { sha: overrides.headSha ?? HEAD, ref: "feature", repo: { full_name: "did:plc:repo" } },
      base: { sha: overrides.baseSha ?? BASE, ref: "main", repo: { full_name: "did:plc:repo" } },
      user: { login: "did:plc:author" },
      changed_files: 1,
      additions: 1,
      deletions: 0,
      html_url: "at://did:plc:repo/org.tangled.pull/abc",
    })),
    getPrDiff: overrides.getPrDiff ?? (() => Promise.resolve(
      "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1,2 @@\n hello\n+world\n",
    )),
    listPrFiles: () => Promise.resolve({ ok: true, data: [{ filename: "README.md", status: "modified", additions: 1, deletions: 0, changes: 1 }] }),
    getIssue: () => Promise.resolve({ ok: false, error: "not served" }),
    listPrConversationComments: () => Promise.resolve({ ok: true, data: [] }),
    listReviewThreads: () => Promise.resolve({ ok: true, data: [] }),
    listPrReviewsPaginated: () => Promise.resolve({ ok: true, data: [] }),
    listIssueComments: () => Promise.resolve([]),
    listPrReviews: () => Promise.resolve([]),
    repoPermission: () => Promise.resolve(null),
    authenticatedIdentity: () => Promise.resolve(null),
    ghApi: () => Promise.resolve({ error: "not served" }),
    externalChecks: () => Promise.resolve([]),
  } as unknown as PlatformReadAdapter;
}

/** The Tangled write capability (#588's managed top-level record), with a
 * configurable current-head answer for the #451 publication-boundary re-check.
 * Records the calls so a test can prove which seam published. */
class FakeTangledPublishApi implements PublishPlatformApi {
  readonly platform = "tangled" as const;
  readonly nativeReviewSurface: NativeReviewSurface = { supported: false, reason: "Tangled has no native pull-review surface" };
  readonly currentHeadUnavailableReason = "Tangled has no trustworthy current-head source yet";
  upserts = 0;
  /** The sticky comments this fake was asked to publish, in order. The
   * published BODY is the only proof of what the shared publisher rendered
   * for this run, so the fake keeps it instead of only counting calls. */
  readonly stickyComments: Array<{ marker: string; body: string }> = [];
  constructor(private readonly head: string | null) {}
  async getHeadSha(): Promise<string | null> { return this.head; }
  async listIssueComments(): Promise<PublishCommentRef[]> { return []; }
  async upsertStickyComment(marker: string, body: string): Promise<{ ok: boolean; created: boolean }> {
    this.upserts += 1;
    this.stickyComments.push({ marker, body });
    return { ok: true, created: true };
  }
  async listReviews(): Promise<PublishReviewRef[]> { return []; }
  async listManagedInlineComments() { return { supported: false, complete: false, comments: [] }; }
  async retireInlineComment(): Promise<boolean> { return false; }
  async createReview(_request: NativeReviewRequest): Promise<{ ok: boolean }> { return { ok: false }; }
  async dismissReview(): Promise<boolean> { return false; }
  async minimizedReviewIds(): Promise<string[]> { return []; }
  async minimizeReview(): Promise<boolean> { return false; }
  async unresolvedSupersededThreads(): Promise<{ ok: boolean; threads: never[]; hasNextPage: boolean }> { return { ok: false, threads: [], hasNextPage: false }; }
  async resolveThread(): Promise<boolean> { return false; }
  async removeLabel(): Promise<boolean> { return false; }
  async requestReviewers(): ReturnType<PublishPlatformApi["requestReviewers"]> {
    return { ok: false, supported: false, requestedUsers: [], requestedTeams: [], alreadyRequestedUsers: [], alreadyRequestedTeams: [] };
  }
}

/** A Tangled/Spindle host environment: only the contract-required inputs
 * (`ai-base-url`/`ai-model`) plus the Tangled context. NO `GITHUB_*` and NO
 * `RUNNER_TEMP` — the exact acceptance requirement. Deliberately NOT spread
 * from `process.env` so the test host's own runner vars never leak in. */
function tangledEnv(modelUrl: string, workspace: string, sourceSha?: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    // Contract-required inputs (+ the provider wiring the transport reads).
    "INPUT_AI-BASE-URL": modelUrl,
    "INPUT_AI-MODEL": "m",
    "INPUT_AI-API-KEY": "test-model-api-key",
    "INPUT_AI-STREAM": "false",
    "INPUT_TOOL-MODE": "off",
    "INPUT_DEEP-REVIEW": "false",
    "INPUT_PUBLISH-MODE": "comment",
    // The Tangled/Spindle context consumed through the typed platform modules.
    TANGLED_REPO_DID: "did:plc:owner",
    TANGLED_REPO_REPO_DID: "did:plc:repo",
    // The knot host the #1165 current-head read queries. `.invalid` is the
    // RFC 6761 reserved TLD: a host that can never resolve or answer, so a
    // test that misconfigured this could never reach a real knot. Every
    // publish in this file goes through the injected write seam, so this host
    // is configuration the guard (#1692) reads, never a dial target.
    TANGLED_REPO_KNOT: "knot.invalid",
    TANGLED_REPO_NAME: "tangled.example/repo",
    TANGLED_PR_SOURCE_BRANCH: "feature",
    TANGLED_PR_TARGET_BRANCH: "main",
    TANGLED_PR_SOURCE_SHA: sourceSha ?? HEAD,
    // The reviewed checkout, so the engine never reads the test repo itself.
    GITHUB_WORKSPACE: workspace,
  } as NodeJS.ProcessEnv;
}

async function withTemp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "v3-tangled-runner-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The reviewed checkout as a REAL git repository: the v4 engine builds the
 * review snapshot from the workspace's own object database, so a synthetic
 * SHA refuses closed (`commit_not_found`). The head commit carries the same
 * change the served diff describes (`hello` -> `hello\nworld`). */
function seedGitWorkspace(workspace: string): { baseOid: string; headOid: string } {
  const git = (args: string[]): string =>
    execFileSync("git", [
      "-c", "commit.gpgsign=false",
      "-c", "user.name=fixture",
      "-c", "user.email=fixture@example.com",
      ...args,
    ], {
      cwd: workspace,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
      stdio: ["ignore", "pipe", "pipe"],
    }).toString("utf8").trim();
  git(["init", "-q", "-b", "main", "."]);
  writeFileSync(join(workspace, "README.md"), "hello\n");
  git(["add", "."]);
  git(["commit", "-q", "-m", "base: greeting"]);
  const baseOid = git(["rev-parse", "HEAD"]);
  writeFileSync(join(workspace, "README.md"), "hello\nworld\n");
  git(["add", "."]);
  git(["commit", "-q", "-m", "head: add the greeting"]);
  return { baseOid, headOid: git(["rev-parse", "HEAD"]) };
}

/** Swallows and records stderr while an expected log line is asserted (the
 * same pattern as the re-review comment test). */
function captureStderr(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const original = process.stderr.write;
  process.stderr.write = ((chunk: unknown): boolean => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  return { lines, restore: (): void => { process.stderr.write = original; } };
}

/** Removes `//` line comments and `/* ... *\/` block comments from a source
 * string, so the source-text scans below read CODE only. A commented-out
 * import must not satisfy an import assertion, and a commented-out helper
 * must not read as a second copy of a shared mapping. A `//` preceded by a
 * colon is left alone, so a URL inside a string literal survives. */
function stripComments(source: string): string {
  const withoutLines = source.replace(/(^|[^:])\/\/.*$/gm, "$1");
  return withoutLines.replace(/\/\*[\s\S]*?\*\//g, " ");
}

/** The named bindings a module imports from `specifier`. Read from the
 * module TEXT on purpose: the claim is about the shared IMPORT itself, and
 * a runtime shape could not tell a shared import from a copy that happens
 * to produce the same value. */
function importedBindings(source: string, specifier: string): string[] {
  const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`import\\s*\\{([^}]*)\\}\\s*from\\s*["']${escaped}["']`, "g");
  const names: string[] = [];
  for (const match of source.matchAll(pattern)) {
    for (const raw of (match[1] ?? "").split(",")) {
      const name = raw.trim().split(/\s+as\s+/)[0]?.trim() ?? "";
      if (name !== "") names.push(name);
    }
  }
  return names;
}

/** Every local DEFINITION of `name` in a module — a function declaration or
 * a variable binding — so a second copy of a shared helper is visible
 * wherever it hides (a call site is not a definition). */
function definitionsOf(source: string, name: string): string[] {
  const pattern = new RegExp(`(?:^|[^\\w$.])(?:export\\s+)?(?:async\\s+)?(?:function|const|let|var)\\s+${name}\\b`, "gm");
  return [...source.matchAll(pattern)].map((match) => match[0].trim());
}

test("#590: a mocked Tangled context completes precheck → review → publish with no GitHub Actions bookkeeping", async () => {
  const model = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictResponse());
  });
  const publishApi = new FakeTangledPublishApi(HEAD);
  try {
    await withTemp(async (workspace) => {
      const code = await platformActionMain(tangledEnv(model.url, workspace), {
        platformAdapter: tangledReadCapability(),
        publishApi,
      });
      // Published through the Tangled write capability → exit 0.
      assert.equal(code, 0);
      assert.equal(publishApi.upserts, 1, "the review published exactly once through the Tangled seam");
    });
  } finally {
    await model.close();
  }
});

test("#590: a skipped run (closed pull) is a clean no-op and publishes nothing", async () => {
  const model = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictResponse());
  });
  const publishApi = new FakeTangledPublishApi(HEAD);
  try {
    await withTemp(async (workspace) => {
      const closed = await tangledReadCapability({
        getPr: () => Promise.resolve({
          state: "closed",
          draft: false,
          head: { sha: HEAD, ref: "feature", repo: { full_name: "did:plc:repo" } },
          base: { sha: BASE, ref: "main", repo: { full_name: "did:plc:repo" } },
          user: { login: "did:plc:author" },
          title: "Closed", body: "",
        }),
      });
      const stderr = captureStderr();
      let code: number;
      try {
        code = await platformActionMain(tangledEnv(model.url, workspace), {
          platformAdapter: closed,
          publishApi,
        });
      } finally {
        stderr.restore();
      }
      assert.equal(code, 0, "a skip exits green");
      assert.equal(publishApi.upserts, 0, "a skip never publishes");
      // The runner NAMES the skip reason on stderr, so an operator can tell a
      // closed pull from a failed run. The reason is the precheck's
      // `pr-closed` state gate, not an empty placeholder.
      const skipped = stderr.lines.join("");
      assert.match(skipped, /Review skipped/);
      assert.match(skipped, /pr-closed/);
    });
  } finally {
    await model.close();
  }
});

test("#590: a review failure propagates as a rejected run (no silent success)", async () => {
  const model = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictResponse());
  });
  const publishApi = new FakeTangledPublishApi(HEAD);
  try {
    await withTemp(async (workspace) => {
      // A null PR read is an operational forge failure precheck must NOT turn
      // into a successful "no review" — the engine throws.
      const broken = tangledReadCapability({ getPr: () => Promise.resolve(null) });
      await assert.rejects(
        platformActionMain(tangledEnv(model.url, workspace), { platformAdapter: broken, publishApi }),
        (error: unknown) => error instanceof Error && /Could not read pull request/.test(error.message),
      );
      assert.equal(publishApi.upserts, 0, "a failed review publishes nothing");
    });
  } finally {
    await model.close();
  }
});

test("#590: a publish failure propagates as a non-zero exit (Tangled head unavailable fails closed)", async () => {
  const model = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictResponse());
  });
  // No trustworthy current head (the pre-#1165 state): publication is refused.
  const publishApi = new FakeTangledPublishApi(null);
  try {
    await withTemp(async (workspace) => {
      const code = await platformActionMain(tangledEnv(model.url, workspace), {
        platformAdapter: tangledReadCapability(),
        publishApi,
      });
      assert.equal(code, 1, "a failed publication exits non-zero");
      assert.equal(publishApi.upserts, 0, "the refused publication wrote no managed record");
    });
  } finally {
    await model.close();
  }
});

test("#1692: publishing without TANGLED_REPO_KNOT fails fast before the review, not at the end of it", async () => {
  // The knot host is what the #1165 current-head read queries, so a publishing
  // run without it can only ever be refused at the publication boundary. The
  // guard turns that end-of-run generic refusal into an early, named one: the
  // model is never consulted, and the diagnostic names the missing variable
  // and why publication needs it.
  const model = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictResponse());
  });
  const publishApi = new FakeTangledPublishApi(HEAD);
  try {
    await withTemp(async (workspace) => {
      const env = tangledEnv(model.url, workspace);
      delete env.TANGLED_REPO_KNOT;
      await assert.rejects(
        platformActionMain(env, { platformAdapter: tangledReadCapability(), publishApi }),
        (error: unknown) =>
          error instanceof Error
          && /TANGLED_REPO_KNOT/.test(error.message)
          && !error.message.includes("TANGLED_REPO_REPO_DID")
          && /current[- ]head/i.test(error.message)
          && /publication/i.test(error.message),
      );
      assert.equal(model.requests.length, 0, "the review never reached the model");
      assert.equal(publishApi.upserts, 0, "a refused run publishes nothing");
    });
  } finally {
    await model.close();
  }
});

test("#1696 review: an unreadable pull with a missing knot config still gets the named diagnostic", async () => {
  // The production stack reads the pull's metadata FROM the knot, so a
  // missing knot host makes the metadata read itself fail — an unknown
  // reading must not silently bypass the config guard (#1696 review,
  // major). The fake seam pins the runner-side contract: the named config
  // error replaces the generic read failure, before the model and before
  // publication. (The stock-stack shape is pinned in
  // tests-v3/tangled-e2e.test.ts.) With the config complete the probe is
  // a no-op, so an unreadable pull still proves nothing and the admission
  // path fails closed unchanged.
  const model = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictResponse());
  });
  const publishApi = new FakeTangledPublishApi(HEAD);
  try {
    await withTemp(async (workspace) => {
      const env = tangledEnv(model.url, workspace);
      delete env.TANGLED_REPO_KNOT;
      const unreadable = tangledReadCapability({
        getPr: () => Promise.reject(new Error("knot identity resolution failed")),
      });
      await assert.rejects(
        platformActionMain(env, { platformAdapter: unreadable, publishApi }),
        (error: unknown) =>
          error instanceof TangledHeadReadConfigError
          && /TANGLED_REPO_KNOT/.test(error.message)
          && !/identity resolution failed/.test(error.message),
      );
      assert.equal(model.requests.length, 0, "the review never reached the model");
      assert.equal(publishApi.upserts, 0, "a refused run publishes nothing");
    });
  } finally {
    await model.close();
  }
});

test("#1692: publishing without TANGLED_REPO_REPO_DID names that variable", async () => {
  // The knot read is bound to the repository account, so the repository DID is
  // the other thing the current-head read cannot do without.
  const model = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictResponse());
  });
  const publishApi = new FakeTangledPublishApi(HEAD);
  try {
    await withTemp(async (workspace) => {
      const env = tangledEnv(model.url, workspace);
      delete env.TANGLED_REPO_REPO_DID;
      await assert.rejects(
        platformActionMain(env, { platformAdapter: tangledReadCapability(), publishApi }),
        (error: unknown) =>
          error instanceof Error
          && /TANGLED_REPO_REPO_DID/.test(error.message)
          && !error.message.includes("TANGLED_REPO_KNOT"),
      );
      assert.equal(model.requests.length, 0, "the review never reached the model");
      assert.equal(publishApi.upserts, 0, "a refused run publishes nothing");
    });
  } finally {
    await model.close();
  }
});

test("#1692: a run that only skips is unaffected by a missing TANGLED_REPO_KNOT", async () => {
  // The guard reads the pull's own metadata: a CLOSED pull never reaches it.
  // A closed pull skips, publishes nothing, and must still exit green with
  // the knot unset — the config error belongs to the runs whose pull is open.
  const model = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictResponse());
  });
  const publishApi = new FakeTangledPublishApi(HEAD);
  try {
    await withTemp(async (workspace) => {
      const closed = await tangledReadCapability({
        getPr: () => Promise.resolve({
          state: "closed",
          draft: false,
          head: { sha: HEAD, ref: "feature", repo: { full_name: "did:plc:repo" } },
          base: { sha: BASE, ref: "main", repo: { full_name: "did:plc:repo" } },
          user: { login: "did:plc:author" },
          title: "Closed", body: "",
        }),
      });
      const env = tangledEnv(model.url, workspace);
      delete env.TANGLED_REPO_KNOT;
      const stderr = captureStderr();
      let code: number;
      try {
        code = await platformActionMain(env, { platformAdapter: closed, publishApi });
      } finally {
        stderr.restore();
      }
      assert.equal(code, 0, "the skip is unaffected by the missing knot");
      assert.match(stderr.lines.join(""), /pr-closed/);
      assert.equal(publishApi.upserts, 0, "a skip never publishes");
    });
  } finally {
    await model.close();
  }
});

test("#1696: a proven draft pull skips without the knot config", async () => {
  // A PROVEN draft is a proven skip, so the publication-config guard does
  // not fire for it: a missing knot stays irrelevant and the run skips
  // cleanly. An UNPROVEN draft bit is not a proven skip — the production
  // adapter emits `draft` only when the upstream record carries a boolean
  // (see the production-shaped case in tests-v3/tangled-e2e.test.ts).
  const model = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictResponse());
  });
  const publishApi = new FakeTangledPublishApi(HEAD);
  try {
    await withTemp(async (workspace) => {
      const draft = tangledReadCapability({
        getPr: () => Promise.resolve({
          state: "open",
          draft: true,
          head: { sha: HEAD, ref: "feature", repo: { full_name: "did:plc:repo" } },
          base: { sha: BASE, ref: "main", repo: { full_name: "did:plc:repo" } },
          user: { login: "did:plc:author" },
          title: "Draft", body: "",
        }),
      });
      const env = tangledEnv(model.url, workspace);
      delete env.TANGLED_REPO_KNOT;
      const stderr = captureStderr();
      let code: number;
      try {
        code = await platformActionMain(env, { platformAdapter: draft, publishApi });
      } finally {
        stderr.restore();
      }
      assert.equal(code, 0, "the proven draft skips green");
      assert.match(stderr.lines.join(""), /pr-draft/);
      assert.equal(model.requests.length, 0, "a skip never reaches the model");
      assert.equal(publishApi.upserts, 0, "a skip never publishes");
    });
  } finally {
    await model.close();
  }
});

test("#1696: the knot diagnostic precedes the Tangled diff-read refusal for a publishable pull", async () => {
  const model = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictResponse());
  });
  const publishApi = new FakeTangledPublishApi(HEAD);
  try {
    await withTemp(async (workspace) => {
      const env = tangledEnv(model.url, workspace);
      delete env.TANGLED_REPO_KNOT;
      const capability = tangledReadCapability({
        getPrDiff: () => Promise.reject(tangledCapabilityError("pull diff reads (#586)")),
      });
      await assert.rejects(
        platformActionMain(env, { platformAdapter: capability, publishApi }),
        (error: unknown) =>
          error instanceof Error
          && /TANGLED_REPO_KNOT/.test(error.message)
          && !/pull diff reads/.test(error.message),
      );
      assert.equal(model.requests.length, 0, "the review never reached the model");
      assert.equal(publishApi.upserts, 0, "a refused run publishes nothing");
    });
  } finally {
    await model.close();
  }
});

test("#590: a newer head supersedes the publication and exits 0 (parity with the Action)", async () => {
  const model = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictResponse());
  });
  // The pull advanced mid-run: the fresh head differs from the reviewed head.
  const publishApi = new FakeTangledPublishApi(HEAD2);
  try {
    await withTemp(async (workspace) => {
      const code = await platformActionMain(tangledEnv(model.url, workspace), {
        platformAdapter: tangledReadCapability(),
        publishApi,
      });
      assert.equal(code, 0, "a superseded publication is not a failure");
      assert.equal(publishApi.upserts, 0, "a superseded run writes nothing");
    });
  } finally {
    await model.close();
  }
});

test("#590: a missing TANGLED_REPO_DID fails closed in the typed Tangled context - no forge request, no publication", async () => {
  const forge = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify([]));
  });
  const publishApi = new FakeTangledPublishApi(HEAD);
  try {
    await withTemp(async (workspace) => {
      const env = tangledEnv("http://127.0.0.1:1", workspace);
      // A GitHub token and API URL are present on purpose: a run that reached
      // a GitHub client would use them, and the mock server would record the
      // request.
      env.GITHUB_TOKEN = "token-that-must-never-be-used";
      env.GH_TOKEN = "token-that-must-never-be-used";
      env.GITHUB_API_URL = forge.url;
      // The Tangled host never supplied its required DID: the typed context
      // must fail closed on it instead of defaulting to another forge.
      delete env.TANGLED_REPO_DID;
      // The typed context module itself is where the fail-closed decision
      // lives, and it names the variable that is missing.
      assert.throws(
        () => tangledContextFromEnv(env),
        (error: unknown) => error instanceof Error && /TANGLED_REPO_DID/.test(error.message),
      );
      // The runner surfaces that failure instead of continuing with it.
      await assert.rejects(
        platformActionMain(env, { publishApi }),
        (error: unknown) => error instanceof Error && /TANGLED_REPO_DID/.test(error.message),
      );
      assert.equal(forge.requests.length, 0, "no GitHub request was ever issued");
      assert.equal(publishApi.upserts, 0, "a failed-closed run publishes nothing");
    });
  } finally {
    await forge.close();
  }
});

test("#590: with no injected seams the engine still routes to the Tangled read capability", async () => {
  // Locks the production no-seam path: the engine rebuilds its stage from
  // the contract config (where the runner pinned `platform` to `tangled`) and
  // reaches Tangled only through the resolved DID. The real `TangledAdapter`
  // then fails closed reading its review identity from the unreachable knot
  // (#1690) — it never
  // constructs or reads through a GitHub or Forgejo client, and never dies on a
  // missing GitHub token.
  await withTemp(async (workspace) => {
    await assert.rejects(
      platformActionMain(tangledEnv("http://127.0.0.1:1", workspace), {}),
      (error: unknown) =>
        error instanceof Error
        && /tangled|knot/i.test(error.message)
        && !/GitHub|GH_TOKEN|GITHUB_TOKEN|Forgejo/i.test(error.message),
    );
  });
});

test("#590: an explicitly configured GitHub/Forgejo platform is refused, never routed to that forge", async () => {
  // The engine rebuilds its stage from the CONTRACT CONFIG, so an operator's
  // `INPUT_PLATFORM=github` (or `forgejo`) used to re-resolve the platform
  // during admission and drive a GitHub/Forgejo client — the fallback #590
  // forbids. The runner pins the platform input to `tangled` and refuses a
  // contradictory explicit platform instead of silently ignoring it.
  const forge = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify([]));
  });
  try {
    for (const platform of ["github", "forgejo"]) {
      await withTemp(async (workspace) => {
        const publishApi = new FakeTangledPublishApi(HEAD);
        const env = tangledEnv("http://127.0.0.1:1", workspace);
        env["INPUT_PLATFORM"] = platform;
        // A GitHub token and API URL are present on purpose: a run that
        // reached a GitHub client would use them, and the mock server would
        // record the request.
        env.GITHUB_TOKEN = "token-that-must-never-be-used";
        env.GH_TOKEN = "token-that-must-never-be-used";
        env.GITHUB_API_URL = forge.url;
        await assert.rejects(
          platformActionMain(env, { publishApi }),
          (error: unknown) =>
            error instanceof PlatformActionError
            && new RegExp(`platform '${platform}'`).test(error.message),
        );
        assert.equal(forge.requests.length, 0, `no ${platform} request was ever issued`);
        assert.equal(publishApi.upserts, 0, "a refused platform publishes nothing");
      });
    }
  } finally {
    await forge.close();
  }
});

test("#590: an explicit 'auto' platform still resolves to Tangled through the DID", async () => {
  // `auto` is the contract default and is compatible with the Tangled host:
  // the DID decides, so the run stays on the Tangled capability. The same
  // holds for an explicit `tangled`.
  for (const platform of ["auto", "tangled"]) {
    await withTemp(async (workspace) => {
      const env = tangledEnv("http://127.0.0.1:1", workspace);
      env["INPUT_PLATFORM"] = platform;
      await assert.rejects(
        platformActionMain(env, {}),
        (error: unknown) =>
          error instanceof Error
          && /tangled|knot/i.test(error.message)
          && !/GitHub|GH_TOKEN|GITHUB_TOKEN|Forgejo/i.test(error.message),
      );
    });
  }
});

test("#590: the runner forces the CI gate off, so no gate child is ever launched", async () => {
  // Tangled has no pipeline-status seam, so CI waiting stays unsupported. The
  // runner forces `ci-status-check` off even when the host asks for it: a
  // gate child would resolve the platform to tangled and fail there
  // (`requireImplementedBackend`), so the review must not launch one. The
  // fake bundle writes a marker when a child starts, which proves the gate
  // stayed off.
  const model = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictResponse());
  });
  const publishApi = new FakeTangledPublishApi(HEAD);
  try {
    await withTemp(async (workspace) => {
      const marker = join(workspace, "gate-child-ran.txt");
      const entry = join(workspace, "fake-bundle.cjs");
      writeFileSync(entry, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "gate-ran");\n`, "utf8");
      const env = tangledEnv(model.url, workspace);
      env["INPUT_CI-STATUS-CHECK"] = "true";
      env.PR_REVIEWER_ENTRY = entry;
      const code = await platformActionMain(env, {
        platformAdapter: tangledReadCapability(),
        publishApi,
      });
      assert.equal(code, 0, "the run completes without a CI gate");
      assert.equal(existsSync(marker), false, "no CI gate child was launched");
      assert.equal(publishApi.upserts, 1, "the review still published");
    });
  } finally {
    await model.close();
  }
});

test("#590: the runner completes with no GitHub Actions bookkeeping variables (no event file, no outputs, no step summary, no runner temp)", async () => {
  const model = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictResponse());
  });
  const publishApi = new FakeTangledPublishApi(HEAD);
  try {
    await withTemp(async (workspace) => {
      const env = tangledEnv(model.url, workspace);
      // These four assertions SET THE PRECONDITION: the Tangled host hands
      // the runner no Actions bookkeeping at all — no event file to read the
      // pull from, no outputs sink to append to, no step summary to render
      // into, no runner temp dir to stage the run directory in. The EVIDENCE
      // that the run really needs none of them is that it still completes
      // (exit 0, review published) and that the reviewed checkout gains no
      // file.
      assert.equal(env.GITHUB_EVENT_PATH, undefined, "the host env carries no event file");
      assert.equal(env.GITHUB_OUTPUT, undefined, "the host env carries no step-output sink");
      assert.equal(env.GITHUB_STEP_SUMMARY, undefined, "the host env carries no step summary");
      assert.equal(env.RUNNER_TEMP, undefined, "the host env carries no runner temp dir");

      const before = readdirSync(workspace).sort();
      const code = await platformActionMain(env, {
        platformAdapter: tangledReadCapability(),
        publishApi,
      });
      assert.equal(code, 0, "the run completes without any Actions bookkeeping");
      assert.equal(publishApi.upserts, 1, "the review published exactly once");

      // The reviewed checkout is the ONLY writable place the runner was
      // given, so a step-output file or a step summary would have to show up
      // there. It gained no file at all.
      const after = readdirSync(workspace).sort();
      assert.deepEqual(after, before, "the reviewed checkout gained no file");
      assert.deepEqual(
        after.filter((name) => /output|summary/i.test(name)),
        [],
        "the runner wrote no step-output and no step-summary file",
      );
    });
  } finally {
    await model.close();
  }
});

test("#590: a fork pull reuses the shared fork gate - the shared admission records the fork flag", async () => {
  const model = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictResponse());
  });
  try {
    await withTemp(async (dir) => {
      const workspace = join(dir, "workspace");
      mkdirSync(workspace, { recursive: true });
      // The SAME runner, the SAME pull, twice: the control run's head
      // repository IS the base repository, the fork run's head repository is
      // another repository. Nothing else differs, so the recorded fork flag
      // is what the two runs must disagree on.
      const recordedForkFlag = async (label: string, headRepoFullName: string): Promise<unknown> => {
        // A run directory per run, outside the reviewed checkout.
        const runDir = join(dir, `run-${label}`);
        mkdirSync(runDir, { recursive: true });
        const publishApi = new FakeTangledPublishApi(HEAD);
        const pull = tangledReadCapability({
          getPr: () => Promise.resolve({
            title: "Tangled pull",
            body: "",
            state: "open",
            draft: false,
            head: { sha: HEAD, ref: "feature", repo: { full_name: headRepoFullName } },
            base: { sha: BASE, ref: "main", repo: { full_name: "did:plc:repo" } },
            user: { login: "did:plc:author" },
            changed_files: 1,
            additions: 1,
            deletions: 0,
            html_url: "at://did:plc:repo/org.tangled.pull/abc",
          }),
        });
        const code = await platformActionMain(tangledEnv(model.url, workspace), {
          platformAdapter: pull,
          publishApi,
          runDir,
        });
        // A fork pull is still REVIEWED: the fork policy gates capabilities,
        // it does not skip the review.
        assert.equal(code, 0, "the pull is still reviewed");
        assert.equal(publishApi.upserts, 1, "the review published exactly once");
        const request = JSON.parse(readFileSync(join(runDir, "review-request.json"), "utf8")) as { is_fork_pr?: unknown };
        return request.is_fork_pr;
      };

      const control = await recordedForkFlag("control", "did:plc:repo");
      assert.ok(
        control === false || control === "false",
        "the control pull (head repository = base repository) is not a fork",
      );
      const fork = await recordedForkFlag("fork", "did:plc:fork");
      assert.ok(
        fork === true || fork === "true",
        "the fork pull (head repository ≠ base repository) is a fork",
      );
    });
  } finally {
    await model.close();
  }
});

test("#590: the published comment is the shared engine's review - the runner publishes through the shared review-to-publish mapping", async () => {
  const model = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(verdictResponse());
  });
  try {
    await withTemp(async (workspace) => {
      // The v4 engine snapshots the workspace's OWN object database: the
      // checkout must be a real git repo and every SHA seam must carry the
      // fixture's real OIDs, or the snapshot refuses closed. The publish
      // seam's current-head answer is the SAME OID: the #451
      // publication-boundary re-check compares reviewed against current,
      // and a mismatch reads as a newer push superseding the review.
      const { baseOid, headOid } = seedGitWorkspace(workspace);
      const publishApi = new FakeTangledPublishApi(headOid);
      const code = await platformActionMain(tangledEnv(model.url, workspace, headOid), {
        platformAdapter: tangledReadCapability({ headSha: headOid, baseSha: baseOid }),
        publishApi,
      });
      assert.equal(code, 0, "the run completes");
      assert.equal(publishApi.stickyComments.length, 1, "exactly one sticky comment was published");
      const published = publishApi.stickyComments[0]!;
      assert.ok(published.marker.length > 0, "the published comment carries a marker");

      // The shared publisher's rendering of THIS run's review: the model's
      // own review prose, the action-owned recommendation line for the
      // recorded disposition, and the engine line only the shared publisher
      // emits.
      assert.ok(published.body.includes("Looks fine."), "the published body carries the model's review markdown");
      assert.ok(published.body.includes("Automated recommendation: APPROVE"), "the published body carries the approve verdict");
      assert.match(published.body, /_Analysis engine: m\b/, "the published body carries the shared publisher's engine line");

      // The runner has no body of its own: only the shared publisher writes
      // the managed comment through that seam, so the runner must never call
      // `upsertStickyComment` itself. Comments are stripped first, because a
      // commented-out call is not a call.
      const runnerSource = stripComments(readFileSync(resolve(ROOT, "src/run/platform-action.ts"), "utf8"));
      assert.ok(
        !runnerSource.includes("upsertStickyComment"),
        "the runner never writes the managed comment through the publish seam itself",
      );
    });
  } finally {
    await model.close();
  }
});

test("#590: the Action entry and the Tangled runner share one publish mapping", () => {
  // Comments are stripped BEFORE the scans: a commented-out import must not
  // satisfy an import assertion, and a commented-out helper must not read as
  // a second copy of the shared mapping.
  const actionSource = stripComments(readFileSync(resolve(ROOT, "src/run/action.ts"), "utf8"));
  const runnerSource = stripComments(readFileSync(resolve(ROOT, "src/run/platform-action.ts"), "utf8"));
  const entrypointsSource = stripComments(readFileSync(resolve(ROOT, "src/run/entrypoints.ts"), "utf8"));
  const hosts = [["src/run/action.ts", actionSource], ["src/run/platform-action.ts", runnerSource]] as const;

  // Both hosts build the publish input the SAME way: they import the shared
  // mapping instead of each assembling their own from the review result.
  for (const [name, source] of hosts) {
    const imported = importedBindings(source, "./entrypoints.js");
    for (const required of ["publishEnvFromReview", "publishInputFromEnv", "reviewDerivedPublishFields"]) {
      assert.ok(imported.includes(required), `${name} must import ${required} from "./entrypoints.js"`);
    }
  }

  // The shared mapping lives in ONE place: `entrypoints.ts` defines it
  // exactly once, and NEITHER host keeps a copy of its own.
  assert.equal(definitionsOf(entrypointsSource, "publishEnvFromReview").length, 1, "entrypoints.ts defines publishEnvFromReview exactly once");
  assert.equal(definitionsOf(entrypointsSource, "reviewDerivedPublishFields").length, 1, "entrypoints.ts defines reviewDerivedPublishFields exactly once");
  for (const [name, source] of hosts) {
    assert.deepEqual(definitionsOf(source, "publishEnvFromReview"), [], `${name} defines no publishEnvFromReview of its own`);
    assert.deepEqual(definitionsOf(source, "reviewDerivedPublishFields"), [], `${name} defines no reviewDerivedPublishFields of its own`);
  }
});

test("#590: the shipped bundle dispatches the 'tangled' command and refuses a non-Tangled platform", async () => {
  // The runner's public entry is `node dist/index.js tangled`. The other cases
  // in this file call `platformActionMain` directly, so they prove the library
  // path but NOT the shipped dispatch or its exit-code mapping. This drives the
  // BUILT bundle, in a workspace with no GitHub Actions bookkeeping, and asks
  // for a platform the runner must refuse.
  const bundle = resolve(ROOT, "dist", "index.js");
  assert.ok(existsSync(bundle), "the built bundle is the runner's entry point");
  const forge = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify([]));
  });
  try {
    await withTemp(async (workspace) => {
      const result = spawnSync(process.execPath, [bundle, "tangled"], {
        cwd: workspace,
        encoding: "utf8",
        env: {
          ...tangledEnv("http://127.0.0.1:1", workspace),
          INPUT_PLATFORM: "github",
          // A GitHub token and API URL are present on purpose: a run that
          // reached a GitHub client would use them, and the mock server would
          // record the request.
          GITHUB_TOKEN: "token-that-must-never-be-used",
          GH_TOKEN: "token-that-must-never-be-used",
          GITHUB_API_URL: forge.url,
        },
      });
      assert.equal(result.status, 1, `the bundle exits non-zero: ${result.stderr}`);
      assert.match(result.stderr, /refuses platform 'github'/);
      assert.equal(forge.requests.length, 0, "no GitHub request was ever issued");
    });
  } finally {
    await forge.close();
  }
});
