/**
 * Version-to-version benchmark driver. Bundled INTO each isolated ref tree
 * by scripts/benchmark/measure-refs.mjs and run against that tree's own
 * runtime — it imports ./src/engine/review.js, so the numbers it reports
 * are that ref's production request assembly, not a reimplementation.
 *
 * Adapted from the recorded instrument
 * docs/audits/fixtures/signoff-context-measure/measure-signoff.ts: same
 * loopback mock model endpoint, same four recorded scenarios, same payload
 * byte accounting. Adds the benchmark surfaces measure-signoff did not
 * report: engine wall-clock timing, tool-call accounting (issued/repeated
 * reads), usage + findings extraction from the run's own artifacts, and
 * the verdict surface used for cross-ref agreement.
 *
 * OFFLINE ONLY. The model endpoint is always the loopback mock. Its
 * replies are protocol-state-driven (see scriptedResponder): a request
 * that advertises tools advances the recorded investigation one step
 * (read_file → list_tree), a terminal or tool-less request receives the
 * scripted clean verdict. There is no code path here that reaches a live
 * model; usage figures are the engine aggregating the mock's scripted
 * numbers, and provider cost is never reported offline.
 *
 * Usage (inside a ref tree, bundled with that tree's esbuild):
 *   node_modules/.bin/esbuild benchmark-driver.mts --bundle --platform=node \
 *     --format=cjs --outfile=benchmark-driver.bundle.cjs
 *   node benchmark-driver.bundle.cjs --tree-label <label> \
 *     [--wire openai|anthropic|both] [--scenario name,name]
 * Emits one JSON document on stdout.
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
// CLI
// ---------------------------------------------------------------------------

interface CliArgs {
  treeLabel: string;
  wires: Array<"openai" | "anthropic">;
  scenarios: string[] | null;
}

function parseArgs(argv: readonly string[]): CliArgs {
  let treeLabel = "unlabeled-tree";
  let wire: "openai" | "anthropic" | "both" = "both";
  let scenarios: string[] | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--tree-label") treeLabel = argv[++i] ?? treeLabel;
    else if (arg === "--wire") wire = (argv[++i] ?? "both") as CliArgs["wires"][number] | "both";
    else if (arg === "--scenario") scenarios = (argv[++i] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    else throw new Error(`unknown argument: ${arg}`);
  }
  const wires: Array<"openai" | "anthropic"> = wire === "both" ? ["openai", "anthropic"] : [wire];
  return { treeLabel, wires, scenarios };
}

// ---------------------------------------------------------------------------
// Loopback mock model endpoint (request capture + arrival timing)
// ---------------------------------------------------------------------------

interface Captured { path: string; body: string; atMs: number; }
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
      requests.push({ path: req.url ?? "", body, atMs: performance.now() });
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

// Scripted replies: same investigation as the recorded instrument —
// read_file, list_tree, then the natural terminal verdict.
const CLEAN_APPROVE = {
  decision: "approve",
  summary: "The change is a contained handler edit; no defect or merge-critical unknown found.",
  findings: [],
  unknowns: [],
  priorFindingChecks: [],
};

// The legacy (v3-era) runtime's terminal contract shape: the same approval
// as CLEAN_APPROVE, in the object that generation's verdict parser accepts.
// The responder picks per request — refs newer than v4 carry the v4 markers,
// pre-contract refs carry "review_markdown", and a request with neither is
// not a terminal-contract call (older runtimes get the legacy shape).
const LEGACY_APPROVE = {
  verdict: "approve",
  review_markdown: "Looks fine.\n",
  smart_review_requested: false,
  smart_review_reason: null,
  findings: [],
  requirement_coverage: null,
  required_check_dispositions: [],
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

/** Protocol-state responder: what the mock answers is decided by the
 * request it receives — not by a fixed call index — so the same scripted
 * investigation (read_file → list_tree → terminal verdict) plays out
 * correctly in every wire family and conversation shape a ref produces.
 * A request that advertises no tools can only receive the terminal text;
 * tool-advertised requests advance the investigation by one step. */
function scriptedResponder(wire: "openai" | "anthropic"): (callIndex: number, body: string) => { body: string } {
  return (_callIndex: number, body: string) => {
    let payload: { messages?: unknown; tools?: unknown };
    try {
      payload = JSON.parse(body) as typeof payload;
    } catch {
      payload = {};
    }
    const messages = Array.isArray(payload.messages) ? payload.messages as Array<Record<string, unknown>> : [];
    const toolsAdvertised = Array.isArray(payload.tools) && payload.tools.length > 0;
    let toolResults = 0;
    for (const m of messages) {
      if (m.role === "tool") toolResults += 1;
      else if (m.role === "user" && Array.isArray(m.content)
        && m.content.some((b) => b !== null && typeof b === "object" && (b as Record<string, unknown>).type === "tool_result")) toolResults += 1;
    }
    // Answer in the terminal contract THIS ref asked for: the v4 contract
    // marker ("priorFindingChecks") in the request body identifies v4-family
    // runtimes; everything else gets the legacy shape.
    const terminal = JSON.stringify(/priorFindingChecks/.test(body) ? CLEAN_APPROVE : LEGACY_APPROVE);
    if (!toolsAdvertised || toolResults >= 2) {
      return { body: wire === "anthropic" ? anthropicText(terminal) : openAiText(terminal) };
    }
    if (toolResults === 0) {
      return { body: wire === "anthropic"
        ? anthropicToolUse("call_1", "read_file", { path: "app.py" })
        : openAiToolCall("call_1", "read_file", '{"path":"app.py"}') };
    }
    return { body: wire === "anthropic"
      ? anthropicToolUse("call_2", "list_tree", { path: "." })
      : openAiToolCall("call_2", "list_tree", '{"path":"."}') };
  };
}

// ---------------------------------------------------------------------------
// Git fixture (the recorded scenarios, verbatim)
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
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pr-benchmark-fixture-")));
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
 * ~2100 diff lines (the recorded dependency fixture's scale). */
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
 * This variant matches that diff-text scale so cross-tree byte rows stay
 * fixture-equivalent; the full-lockfile row is the production-shape one. */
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
// Adapter / request / dependency assembly (fixed PR identity, equivalent
// settings for every ref; mirrors the recorded instrument)
// ---------------------------------------------------------------------------

function benchAdapter(sc: Scenario, headSha: string, baseSha: string): PlatformReadAdapter {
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

function benchInputs(serverUrl: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    "github-token": "tok", repo: "o/r", "pr-number": "7",
    "ai-base-url": serverUrl, "ai-model": "m", "ai-stream": "false", "ai-api-key": "k",
    "publish-mode": "review_verdict", "ci-interval-sec": "1", "ci-timeout-sec": "30",
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// Payload measurement (same accounting as the recorded instruments)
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
// Tool-call accounting from the captured conversation
// ---------------------------------------------------------------------------

interface ToolCallRecord { name: string; target: string | null; }
interface ToolAccounting {
  issued: number;
  calls: ToolCallRecord[];
  repeatedReadTargets: string[];
}

/** The last request's conversation echoes every assistant tool_call the
 * loop issued; counting them there is ref-agnostic (both wire families
 * land in `messages`) and needs no engine-internal seam. */
function accountToolCalls(lastRequest: string | undefined): ToolAccounting {
  if (lastRequest === undefined) return { issued: 0, calls: [], repeatedReadTargets: [] };
  let messages: Array<Record<string, unknown>>;
  try {
    messages = (JSON.parse(lastRequest) as { messages?: Array<Record<string, unknown>> }).messages ?? [];
  } catch {
    return { issued: 0, calls: [], repeatedReadTargets: [] };
  }
  const calls: ToolCallRecord[] = [];
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    const toolCalls = m.tool_calls;
    if (!Array.isArray(toolCalls)) continue;
    for (const tc of toolCalls as Array<Record<string, unknown>>) {
      const fn = tc.function as Record<string, unknown> | undefined;
      const name = String(fn?.name ?? tc.name ?? "unknown");
      let target: string | null = null;
      const rawArgs = fn?.arguments ?? tc.input;
      if (typeof rawArgs === "string") {
        try {
          const parsed = JSON.parse(rawArgs) as Record<string, unknown>;
          const candidate = parsed.path ?? parsed.root ?? parsed.query ?? parsed.url;
          if (typeof candidate === "string") target = candidate;
        } catch { target = null; }
      } else if (rawArgs !== null && typeof rawArgs === "object") {
        const candidate = (rawArgs as Record<string, unknown>).path;
        if (typeof candidate === "string") target = candidate;
      }
      calls.push({ name, target });
    }
  }
  const readCounts = new Map<string, number>();
  for (const c of calls) {
    if (c.target === null) continue;
    readCounts.set(`${c.name}:${c.target}`, (readCounts.get(`${c.name}:${c.target}`) ?? 0) + 1);
  }
  const repeatedReadTargets = [...readCounts.entries()].filter(([, n]) => n > 1).map(([k]) => k);
  return { issued: calls.length, calls, repeatedReadTargets };
}

// ---------------------------------------------------------------------------
// Artifact extraction (defensive: refs differ in what they persist)
// ---------------------------------------------------------------------------

function readJsonFile(file: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

interface UsageReport {
  inputTokens: number | null;
  cacheReadTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  source: string;
  scripted: true;
}

/** Tokens "where available": the engine's own aggregation of the mock's
 * scripted usage, read from the run's artifacts. Offline the numbers are
 * structural (which lanes/turns contributed), never real token counts. */
function extractUsage(runDir: string): UsageReport | null {
  const loopOutcome = readJsonFile(path.join(runDir, "review-loop-outcome.json"));
  const loopUsage = loopOutcome?.usage as Record<string, unknown> | undefined;
  if (loopUsage !== undefined) {
    const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
    return {
      inputTokens: num(loopUsage.promptTokens),
      cacheReadTokens: num(loopUsage.cacheReadTokens),
      completionTokens: num(loopUsage.completionTokens),
      totalTokens: num(loopUsage.totalTokens),
      source: "review-loop-outcome.json",
      scripted: true,
    };
  }
  const aiOutput = readJsonFile(path.join(runDir, "ai-output.json"));
  for (const key of ["usage", "tokenUsage", "token_usage"]) {
    const u = aiOutput?.[key] as Record<string, unknown> | undefined;
    if (u !== undefined && typeof u === "object") {
      const num = (keys: string[]): number | null => {
        for (const k of keys) if (typeof u[k] === "number") return u[k] as number;
        return null;
      };
      return {
        inputTokens: num(["prompt_tokens", "promptTokens", "input_tokens", "inputTokens"]),
        cacheReadTokens: num(["cache_read_input_tokens", "cacheReadTokens", "cacheReadTokens"]),
        completionTokens: num(["completion_tokens", "completionTokens", "output_tokens", "outputTokens"]),
        totalTokens: num(["total_tokens", "totalTokens"]),
        source: `ai-output.json:${key}`,
        scripted: true,
      };
    }
  }
  return null;
}

interface FindingsSummary { count: number; severities: string[]; source: string; }

function extractFindings(runDir: string, outcome: Record<string, unknown> | null): FindingsSummary | null {
  const aiOutput = readJsonFile(path.join(runDir, "ai-output.json"));
  const candidates: Array<[unknown, string]> = [
    [aiOutput?.findings, "ai-output.json"],
    [outcome?.findings, "engine-result"],
  ];
  for (const [raw, source] of candidates) {
    if (Array.isArray(raw)) {
      const severities = raw
        .map((f) => (f as Record<string, unknown>)?.severity)
        .filter((s): s is string => typeof s === "string")
        .sort();
      return { count: raw.length, severities, source };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Scenario run
// ---------------------------------------------------------------------------

async function runScenario(
  sc: Scenario,
  wire: "openai" | "anthropic",
  treeLabel: string,
): Promise<Record<string, unknown>> {
  const server = await startMockServer(scriptedResponder(wire));
  const f = gitFixture(sc.baseFiles, sc.headFiles);
  const t0 = performance.now();
  try {
    const runDir = path.join(f.root, "run");
    fs.mkdirSync(runDir, { recursive: true });
    const dependencies: ReviewDependencies = {
      workspace: f.root,
      runDir,
      outputsSink: "/dev/null",
      stepSummaryPath: path.join(f.root, "summary.md"),
      adapter: benchAdapter(sc, f.headSha, f.baseSha),
      persistArtifacts: true,
      quiet: true,
      log: noopSink,
      error: noopSink,
      annotate: noopSink,
      // v4 authority seam; older refs ignore the extra field at runtime.
      snapshotIdentity: { baseSha: f.baseSha, headSha: f.headSha, mergeBaseSha: f.baseSha },
    } as ReviewDependencies;
    const request = {
      repository: "o/r",
      prNumber: "7",
      headSha: f.headSha,
      baseRef: "",
      isForkPr: "false",
      platform: "github",
      forgejoApiUrl: "",
      ciChecksFile: path.join(runDir, "ci-checks.md"),
      inputs: benchInputs(server.url, wire === "anthropic" ? { "ai-api-format": "anthropic" } : {}),
      ambient: {},
      triggerReason: "manual",
      forceRereview: false,
    } as ReviewRequest;
    let outcome: {
      verdict: unknown;
      reviewResult: unknown;
      requiredChecks: unknown;
      incompleteReason: unknown;
      route: unknown;
      dispositionKind: string | null;
      dispositionReason: string | null;
      findings: unknown;
    } | null = null;
    let thrown: string | null = null;
    try {
      const result = await runReviewEngine(request, dependencies);
      const outputs = (result.outputs ?? {}) as Record<string, unknown>;
      outcome = {
        verdict: outputs.verdict ?? null,
        reviewResult: outputs.reviewResult ?? null,
        requiredChecks: outputs.requiredChecks ?? null,
        incompleteReason: outputs.incompleteReason ?? null,
        route: result.route ?? null,
        dispositionKind: (result.finalDisposition as Record<string, unknown> | undefined)?.kind ?? null,
        dispositionReason: (result.finalDisposition as Record<string, unknown> | undefined)?.reason ?? null,
        findings: (result.reviewArtifact as Record<string, unknown> | undefined)?.findings ?? null,
      };
    } catch (err: unknown) {
      thrown = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    }
    const wallMs = performance.now() - t0;
    const payloads = server.requests.map((r, i) => measurePayload(JSON.parse(r.body) as Record<string, unknown>, i));
    const firstArrival = server.requests[0]?.atMs;
    const tools = accountToolCalls(server.requests.at(-1)?.body);
    // The scripted terminal verdict is a clean approve; a runtime that still
    // surfaces incomplete did so without model-side cause.
    const unnecessaryIncomplete = thrown === null
      && outcome !== null
      && (outcome.reviewResult === "incomplete" || outcome.requiredChecks === "incomplete"
        || (typeof outcome.incompleteReason === "string" && outcome.incompleteReason !== "" && outcome.incompleteReason !== "none"));
    return {
      treeLabel,
      scenario: sc.name,
      apiFormat: wire,
      engine: { thrown, ...(outcome !== null ? { outcome } : {}) },
      requests: payloads.length,
      totalBytes: payloads.reduce((a, p) => a + p.totalBytes, 0),
      firstRequestBytes: payloads[0]?.totalBytes ?? null,
      rawWireBytes: server.requests.map((r) => bytes(r.body)),
      endpoints: server.requests.map((r) => r.path),
      timing: {
        msToFirstRequest: firstArrival === undefined ? null : Math.round((firstArrival - t0) * 10) / 10,
        msToVerdict: Math.round(wallMs * 10) / 10,
      },
      usage: extractUsage(runDir),
      findings: extractFindings(runDir, outcome),
      tools,
      unnecessaryIncomplete,
      // The mock never reports provider cost; offline runs cannot produce one.
      providerCost: null,
      payloads,
    };
  } finally {
    await server.close();
    f.cleanup();
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const selected = args.scenarios === null
    ? SCENARIOS
    : SCENARIOS.filter((s) => args.scenarios!.includes(s.name));
  if (selected.length === 0) throw new Error(`no scenario matched ${JSON.stringify(args.scenarios)}`);
  const out: Record<string, unknown> = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    tree: args.treeLabel,
    shape: "runReviewEngine end to end; state-driven scripted investigation (read_file -> list_tree -> terminal verdict); loopback mock only",
    results: [],
  };
  for (const sc of selected) {
    for (const wire of args.wires) {
      // eslint-disable-next-line no-await-in-loop
      (out.results as unknown[]).push(await runScenario(sc, wire, args.treeLabel));
    }
  }
  process.stdout.write(JSON.stringify(out, null, 2) + "\n");
}

main().catch((err) => {
  process.stderr.write(`benchmark driver failed: ${err instanceof Error ? err.stack ?? String(err) : String(err)}\n`);
  process.exit(1);
});