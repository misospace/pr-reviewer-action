/**
 * DISPOSABLE offline measurement for the Signoff request-shape comparison.
 * Not a production artifact; do not commit as product code.
 *
 * Drives the REAL production path — `runReviewEngine` end to end — against a
 * real local git fixture and a loopback mock model endpoint (no external
 * network, no model server, no live inference), exactly as
 * tests-v3/signoff-engine.test.ts does, and captures the serialized request
 * bodies the engine sends. Every byte counted here is the engine's own wire
 * bytes (transport bodyText = JSON.stringify(payload)), comparable to the
 * baseline instrument's JSON.stringify byte counts.
 *
 * Scripted loop shape (same investigation as the baseline instrument):
 * turn 1 read_file, turn 2 list_tree, turn 3 the natural terminal verdict.
 *
 * Run (from this directory, next to src/ and .v3-generated/):
 *   node_modules/.bin/esbuild measure-signoff.ts --bundle --platform=node \
 *     --format=cjs --outfile=measure-signoff.bundle.cjs
 *   node measure-signoff.bundle.cjs > measure-signoff-out.json
 */
import { execFileSync } from "node:child_process";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runReviewEngine } from "./src/engine/review.js";
import type { ReviewDependencies, ReviewRequest } from "./src/engine/types.js";
import type { PlatformReadAdapter, ExternalCheck } from "./src/platform/types.js";
import { gitEnv } from "./src/acquisition/git-env.js";

const bytes = (s: string): number => Buffer.byteLength(s, "utf8");
const jb = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), "utf8");

// ---------------------------------------------------------------------------
// Loopback mock model endpoint (request capture)
// ---------------------------------------------------------------------------

interface Captured { path: string; body: string; }
interface MockServer { url: string; requests: Captured[]; close(): Promise<void>; }

function startMockServer(
  respond: (callIndex: number, body: string) => { status?: number; body: string },
): Promise<MockServer> {
  const requests: Captured[] = [];
  let callIndex = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({ path: req.url ?? "", body });
      const responded = respond(callIndex, body);
      callIndex += 1;
      res.statusCode = responded.status ?? 200;
      res.setHeader("Content-Type", "application/json");
      res.end(responded.body);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        requests,
        close: () => new Promise<void>((done) => { server.close(() => done()); }),
      });
    });
  });
}

// Scripted replies: read_file, list_tree, then the natural terminal verdict.
const CLEAN_APPROVE = {
  decision: "approve",
  summary: "The change is a contained handler edit; no defect or merge-critical unknown found.",
  findings: [],
  unknowns: [],
  priorFindingChecks: [],
};

function openAiToolCall(id: string, name: string, args: string): string {
  return JSON.stringify({
    id: "c1", object: "chat.completion", model: "m",
    choices: [{ index: 0, role: "assistant", message: { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: args } }] }, finish_reason: "tool_calls" }],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  });
}
function openAiText(content: string): string {
  return JSON.stringify({
    id: "c2", object: "chat.completion", model: "m",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
  });
}
function anthropicToolUse(id: string, name: string, input: Record<string, unknown>): string {
  return JSON.stringify({
    id: "m1", type: "message", role: "assistant", model: "m",
    content: [{ type: "tool_use", id, name, input }],
    stop_reason: "tool_use",
    usage: { input_tokens: 100, output_tokens: 20 },
  });
}
function anthropicText(content: string): string {
  return JSON.stringify({
    id: "m2", type: "message", role: "assistant", model: "m",
    content: [{ type: "text", text: content }],
    stop_reason: "end_turn",
    usage: { input_tokens: 100, output_tokens: 40 },
  });
}

function scriptedResponder(wire: "openai" | "anthropic"): (callIndex: number, body: string) => { body: string } {
  return (callIndex: number) => {
    if (callIndex === 0) {
      return { body: wire === "anthropic"
        ? anthropicToolUse("call_1", "read_file", { path: "app.py" })
        : openAiToolCall("call_1", "read_file", '{"path":"app.py"}') };
    }
    if (callIndex === 1) {
      return { body: wire === "anthropic"
        ? anthropicToolUse("call_2", "list_tree", { path: "." })
        : openAiToolCall("call_2", "list_tree", '{"path":"."}') };
    }
    const verdict = JSON.stringify(CLEAN_APPROVE);
    return { body: wire === "anthropic" ? anthropicText(verdict) : openAiText(verdict) };
  };
}

// ---------------------------------------------------------------------------
// Git fixture (parameterized per scenario)
// ---------------------------------------------------------------------------

const FIXTURE_IDENTITY = {
  GIT_AUTHOR_NAME: "fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
} as const;

function gitIn(dir: string, args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd: dir, env: { ...gitEnv(), ...FIXTURE_IDENTITY },
    encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
  }) as string;
}

interface GitFixture { root: string; baseSha: string; headSha: string; cleanup(): void; }

function gitFixture(baseFiles: Record<string, string>, headFiles: Record<string, string>): GitFixture {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "signoff-measure-")));
  gitIn(root, ["init", "-q", "-b", "main", "."]);
  for (const [name, content] of Object.entries(baseFiles)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
  gitIn(root, ["add", "-A"]);
  gitIn(root, ["commit", "-qm", "base"]);
  const baseSha = gitIn(root, ["rev-parse", "HEAD"]).trim();
  for (const [name, content] of Object.entries(headFiles)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
  gitIn(root, ["add", "-A"]);
  gitIn(root, ["commit", "-qm", "head"]);
  const headSha = gitIn(root, ["rev-parse", "HEAD"]).trim();
  return { root, baseSha, headSha, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const APP_BASE = "import os\n\n\ndef handler(req):\n    return req\n";
const APP_HEAD = "import os\n\n\ndef handler(req):\n    return eval(req)\n";

const LOCK_BASE = npmLock("2.3.1");
const LOCK_HEAD = npmLock("2.4.0");

/** Invented lockfile with 1050 package rows so the version bump refreshes
 * ~2100 diff lines (the baseline instrument's dependency fixture scale). */
function npmLock(version: string): string {
  const packages: Record<string, unknown> = {
    "": { name: "fixture-app", dependencies: { "acme-lib": version } },
  };
  for (let i = 0; i < 1050; i += 1) {
    packages[`node_modules/acme-lib/node_modules/pkg-${i}`] = {
      version,
      resolved: `https://registry.npmjs.org/acme-lib/-/pkg-${i}-${version}.tgz`,
      integrity: `sha512-fake${i}`,
    };
  }
  return JSON.stringify({ name: "fixture-app", lockfileVersion: 3, packages }, null, 2) + "\n";
}
const PKG_JSON = (version: string): string =>
  JSON.stringify({ name: "fixture-app", version: "1.0.0", dependencies: { "acme-lib": version } }, null, 2) + "\n";

/** Parity lockfile: the baseline instrument's dependency fixture carried a
 * STUB diff (a few hundred bytes of hunk text with +2104/-2098 metadata).
 * This variant matches that diff-text scale so the cross-tree byte rows are
 * fixture-equivalent; the full-lockfile row above is the production-shape one. */
function npmLockSmall(version: string): string {
  const packages: Record<string, unknown> = {
    "": { name: "fixture-app", dependencies: { "acme-lib": version } },
    "node_modules/acme-lib": {
      version,
      resolved: `https://registry.npmjs.org/acme-lib/-/acme-lib-${version}.tgz`,
      integrity: `sha512-fake-top-${version}`,
    },
  };
  return JSON.stringify({ name: "fixture-app", lockfileVersion: 3, packages }, null, 2) + "\n";
}

interface Scenario {
  name: "app-code" | "dependency-upgrade" | "dependency-upgrade-parity" | "threads-ledger";
  title: string;
  body: string;
  baseFiles: Record<string, string>;
  headFiles: Record<string, string>;
  threads: unknown[];
  humanReviews: unknown[];
}

const SCENARIOS: Scenario[] = [
  {
    name: "app-code",
    title: "feat(cache): synchronous cache invalidation on write",
    body: "Invalidate the write-through cache entry synchronously and queue revalidation.\n\nRelated to REQ-77: cache must reflect writes before the next read.\nTouch: src/cache.ts.",
    baseFiles: { "app.py": APP_BASE, "README.md": "# fixture\n" },
    headFiles: { "app.py": APP_HEAD },
    threads: [],
    humanReviews: [],
  },
  {
    name: "dependency-upgrade",
    title: "chore(deps): bump acme-lib to 2.4.0",
    body: "Refresh the lockfile for acme-lib 2.3.1 -> 2.4.0 and record the upstream release note check.\n\nRelated to REQ-88: dependency upgrades verify upstream provenance before merge.",
    baseFiles: { "app.py": APP_BASE, "package.json": PKG_JSON("2.3.1"), "package-lock.json": LOCK_BASE },
    headFiles: { "package.json": PKG_JSON("2.4.0"), "package-lock.json": LOCK_HEAD },
    threads: [],
    humanReviews: [],
  },
  {
    name: "dependency-upgrade-parity",
    title: "chore(deps): bump acme-lib to 2.4.0",
    body: "Refresh the lockfile for acme-lib 2.3.1 -> 2.4.0 and record the upstream release note check.\n\nRelated to REQ-88: dependency upgrades verify upstream provenance before merge.",
    baseFiles: { "app.py": APP_BASE, "package.json": PKG_JSON("2.3.1"), "package-lock.json": npmLockSmall("2.3.1") },
    headFiles: { "package.json": PKG_JSON("2.4.0"), "package-lock.json": npmLockSmall("2.4.0") },
    threads: [],
    humanReviews: [],
  },
  {
    name: "threads-ledger",
    title: "fix(cache): synchronous invalidation with revalidation queue",
    body: "Invalidate synchronously and queue revalidation; answers the open review threads on lost revisions and unbounded pending growth.\n\nRequirement: the cache is invalidated on write and revalidated before the next read.",
    baseFiles: { "app.py": APP_BASE, "README.md": "# fixture\n" },
    headFiles: { "app.py": APP_HEAD },
    threads: [
      { id: "PRRT_1", isResolved: false, comments: { nodes: [{ body: "scheduleRevalidate overwrites an in-flight revalidation for the same key; the earlier revision is lost. app.py:5.", author: { login: "reviewer-a" } }] } },
      { id: "PRRT_2", isResolved: false, comments: { nodes: [{ body: "pending map has no eviction; bulk writes grow it without bound. app.py:8.", author: { login: "reviewer-b" } }] } },
    ],
    humanReviews: [{ state: "CHANGES_REQUESTED", body: "Please confirm revalidation ordering matches session-cache before merge.", user: { login: "maintainer-x" } }],
  },
];

// ---------------------------------------------------------------------------
// Adapter / request / dependency assembly (mirrors tests-v3/signoff-engine.test.ts)
// ---------------------------------------------------------------------------

function signoffAdapter(sc: Scenario, headSha: string, baseSha: string): PlatformReadAdapter {
  return {
    platform: "github",
    getPr: async () => ({
      number: 7, title: sc.title, body: sc.body, state: "open", draft: false,
      head: { sha: headSha, ref: "feature", repo: { full_name: "o/r" } },
      base: { sha: baseSha, ref: "main", repo: { full_name: "o/r" } },
      user: { login: "someone" }, changed_files: 1, additions: 1, deletions: 1,
      html_url: "https://github.com/o/r/pull/7",
    }),
    getPrDiff: async () => "diff --git a/app.py b/app.py\n--- a/app.py\n+++ b/app.py\n@@ -4,1 +4,1 @@\n-    return req\n+    return eval(req)\n",
    listPrFiles: async () => ({ ok: true, data: [{ filename: "app.py", status: "modified", additions: 1, deletions: 1, changes: 2 }] }),
    getIssue: async () => ({ ok: false, error: "not served" }),
    listPrConversationComments: async () => ({ ok: true, data: [] }),
    listReviewThreads: async () => ({ ok: true, data: sc.threads }),
    listPrReviewsPaginated: async () => ({ ok: true, data: sc.humanReviews }),
    listIssueComments: async () => [],
    listPrReviews: async () => sc.humanReviews,
    repoPermission: async () => null,
    authenticatedIdentity: async () => null,
    ghApi: async () => ({ error: "not served" }),
    externalChecks: async (): Promise<ExternalCheck[]> => [{ name: "ci", state: "success" }],
  } as unknown as PlatformReadAdapter;
}

function noopSink(): void {}

function signoffInputs(serverUrl: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    "github-token": "tok", repo: "o/r", "pr-number": "7",
    "ai-base-url": serverUrl, "ai-model": "m", "ai-stream": "false", "ai-api-key": "k",
    "publish-mode": "review_verdict", "ci-interval-sec": "1", "ci-timeout-sec": "30",
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// Payload measurement (same accounting as the baseline instrument)
// ---------------------------------------------------------------------------

interface PayloadMeasure {
  index: number;
  totalBytes: number;
  systemBytes: number;
  toolsBytes: number | null;
  toolCount: number | null;
  messageCount: number;
  firstUserBytes: number | null;
  perMessageBytes: number[];
}

function measurePayload(payload: Record<string, unknown>, index: number): PayloadMeasure {
  const messages = (payload.messages ?? []) as Array<Record<string, unknown>>;
  let systemBytes = 0;
  if (payload.system !== undefined) {
    systemBytes = typeof payload.system === "string" ? bytes(payload.system) : jb(payload.system);
  } else {
    const first = messages[0];
    if (first !== undefined && first.role === "system") systemBytes = bytes(String(first.content ?? ""));
  }
  let firstUserBytes: number | null = null;
  const perMessageBytes: number[] = [];
  for (const m of messages) {
    const content = m.content;
    const b = typeof content === "string" ? bytes(content) : content === null ? bytes(JSON.stringify(m.tool_calls ?? [])) : jb(content);
    perMessageBytes.push(b);
    if (firstUserBytes === null && m.role === "user") firstUserBytes = typeof content === "string" ? bytes(content) : jb(content);
  }
  const tools = payload.tools;
  return {
    index,
    totalBytes: jb(payload),
    systemBytes,
    toolsBytes: tools === undefined ? null : jb(tools),
    toolCount: Array.isArray(tools) ? tools.length : null,
    messageCount: messages.length,
    firstUserBytes,
    perMessageBytes,
  };
}

// ---------------------------------------------------------------------------
// Scenario run
// ---------------------------------------------------------------------------

async function runScenario(sc: Scenario, wire: "openai" | "anthropic"): Promise<Record<string, unknown>> {
  const server = await startMockServer(scriptedResponder(wire));
  const f = gitFixture(sc.baseFiles, sc.headFiles);
  try {
    const runDir = path.join(f.root, "run");
    fs.mkdirSync(runDir, { recursive: true });
    const dependencies: ReviewDependencies = {
      workspace: f.root,
      runDir,
      outputsSink: "/dev/null",
      stepSummaryPath: path.join(f.root, "summary.md"),
      adapter: signoffAdapter(sc, f.headSha, f.baseSha),
      persistArtifacts: true,
      quiet: true,
      log: noopSink,
      error: noopSink,
      annotate: noopSink,
      snapshotIdentity: { baseSha: f.baseSha, headSha: f.headSha, mergeBaseSha: f.baseSha },
    };
    const request = {
      repository: "o/r",
      prNumber: "7",
      headSha: f.headSha,
      baseRef: "",
      isForkPr: "false",
      platform: "github",
      forgejoApiUrl: "",
      ciChecksFile: path.join(runDir, "ci-checks.md"),
      inputs: signoffInputs(server.url, wire === "anthropic" ? { "ai-api-format": "anthropic" } : {}),
      ambient: {},
      triggerReason: "manual",
      forceRereview: false,
    } as ReviewRequest;
    let outcome: Record<string, unknown> | null = null;
    let thrown: string | null = null;
    try {
      const result = await runReviewEngine(request, dependencies);
      outcome = {
        verdict: result.outputs.verdict,
        reviewResult: result.outputs.reviewResult,
        route: result.route,
        dispositionKind: result.finalDisposition?.kind ?? null,
        dispositionReason: result.finalDisposition?.reason ?? null,
      };
    } catch (err: unknown) {
      thrown = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    }
    const payloads = server.requests.map((r, i) => measurePayload(JSON.parse(r.body) as Record<string, unknown>, i));
    // One-shot probe: keep the tool-result messages from the last request so
    // the run proves the executors answered, not refused.
    let probe: unknown = null;
    if (sc.name === "app-code" && wire === "openai" && server.requests.length >= 2) {
      const msgs = (JSON.parse(server.requests[server.requests.length - 1].body) as { messages?: Array<{ role: string; content?: string }> }).messages ?? [];
      probe = msgs.filter((m) => m.role === "tool").map((m) => String(m.content ?? "").slice(0, 300));
    }
    return {
      ...(probe !== null ? { probe } : {}),
      scenario: sc.name,
      apiFormat: wire,
      engine: { thrown, ...(outcome !== null ? { outcome } : {}) },
      requests: payloads.length,
      totalBytes: payloads.reduce((a, p) => a + p.totalBytes, 0),
      rawWireBytes: server.requests.map((r) => bytes(r.body)),
      endpoints: server.requests.map((r) => r.path),
      payloads,
    };
  } finally {
    await server.close();
    f.cleanup();
  }
}

async function main(): Promise<void> {
  const out: Record<string, unknown> = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    tree: "signoff-runtime working tree (uncommitted, at 31c982c8 + dirty)",
    shape: "runReviewEngine end to end; scripted read_file + list_tree then natural terminal verdict",
    results: [],
  };
  for (const sc of SCENARIOS) {
    for (const wire of ["openai", "anthropic"] as const) {
      // eslint-disable-next-line no-await-in-loop
      (out.results as unknown[]).push(await runScenario(sc, wire));
    }
  }
  process.stdout.write(JSON.stringify(out, null, 2) + "\n");
}

main().catch((err) => {
  process.stderr.write(`measure-signoff failed: ${err instanceof Error ? err.stack ?? String(err) : String(err)}\n`);
  process.exit(1);
});
