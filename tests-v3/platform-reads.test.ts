import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ciAttemptTimeoutMs } from "../src/platform/bounded.js";
import { ForgejoEnrichClient, GitHubEnrichClient, validEnrichEndpoint } from "../src/platform/enrich.js";
import { ForgejoAdapter } from "../src/platform/forgejo.js";
import { GitHubAdapter, nextLink } from "../src/platform/github.js";
import { PlatformRequestError, type FetchLike } from "../src/platform/http.js";
import { compareCodePoints, jqCompact } from "../src/platform/jq.js";
import { forgejoJobStatusPathsMatch, forgejoSelfStatusMatches, forgejoSelfRunOrigin, GITHUB_CONVERSATION_COMMENTS_QUERY,
  groupForgejoReviewThreads, normalizeGithubReviewThreads, GITHUB_PR_BODY_REVISION_QUERY, GITHUB_REVIEW_THREADS_QUERY, githubReviewThreadsPageInfo, MAX_GITHUB_REVIEW_THREADS_CURSOR_CHARS, normalizeExternalChecks, normalizeForgejoConversationComments, normalizeForgejoRunJobs, projectPrFiles } from "../src/platform/normalize.js";
import { pyQuote, pyStr } from "../src/platform/py.js";
import { GitHubPublishApi, ForgejoPublishApi } from "../src/platform/publish-api.js";
import { parseRepoRef, repoScopedUrl, SHA_RE } from "../src/platform/repo-ref.js";
import { SemanticFixtureAdapter, semanticFixtureDir } from "../src/platform/semantic-fixture.js";
import { TangledAdapter } from "../src/platform/tangled-adapter.js";
import { buildPlatformReadAdapter } from "../src/run/platform.js";
import { enforcementView, prepareThreads } from "../src/context/review-threads.js";

interface Seen {
  url: string;
  method: string;
  auth: string | undefined;
  body: string | undefined;
  signal: AbortSignal | undefined;
}

type Handler = (url: URL, init: RequestInit | undefined) => Response | Promise<Response>;

function recorder(handler: Handler): { fetchImpl: FetchLike; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    seen.push({
      url: String(input),
      method: init?.method ?? "GET",
      auth: headers.Authorization,
      body: typeof init?.body === "string" ? init.body : undefined,
      signal: init?.signal ?? undefined,
    });
    return handler(new URL(String(input)), init);
  };
  return { fetchImpl, seen };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers });

/** A server that never answers: settles only when the request signal aborts. */
function hang(init: RequestInit | undefined): Promise<Response> {
  return new Promise((_, reject) => {
    const keepAlive = setTimeout(() => reject(new Error("hang not bounded")), 10_000);
    init?.signal?.addEventListener("abort", () => {
      clearTimeout(keepAlive);
      reject(init.signal?.reason);
    }, { once: true });
  });
}

// ── Bounded CI attempts (#663) ──────────────────────────────────────────

test("CI attempt bound: default, sanitization, CI_TIMEOUT_SEC clamp, remaining-deadline clamp, exhaustion", () => {
  assert.equal(ciAttemptTimeoutMs(), 10_000);
  assert.equal(ciAttemptTimeoutMs({ apiTimeoutSec: "3" }), 3_000);
  assert.equal(ciAttemptTimeoutMs({ apiTimeoutSec: "abc" }), 10_000);
  assert.equal(ciAttemptTimeoutMs({ apiTimeoutSec: "-5" }), 10_000);
  assert.equal(ciAttemptTimeoutMs({ apiTimeoutSec: "30", ciTimeoutSec: "7" }), 7_000);
  assert.equal(ciAttemptTimeoutMs({ apiTimeoutSec: "5", ciTimeoutSec: "garbage" }), 5_000);
  const now = (): number => 1_000_000_500;
  assert.equal(ciAttemptTimeoutMs({ apiTimeoutSec: "10", deadlineEpoch: "1000004", now }), 4_000);
  assert.equal(ciAttemptTimeoutMs({ apiTimeoutSec: "10", deadlineEpoch: "1000100", now }), 10_000);
  assert.equal(ciAttemptTimeoutMs({ deadlineEpoch: "1000000", now }), null);
  assert.equal(ciAttemptTimeoutMs({ deadlineEpoch: "999999", now }), null);
  assert.equal(ciAttemptTimeoutMs({ apiTimeoutSec: "4", deadlineEpoch: "not-a-number", now }), 4_000);
});

test("github externalChecks: both hung attempts are aborted at the bound and report the transient signal", async () => {
  const { fetchImpl, seen } = recorder((_url, init) => hang(init));
  const adapter = new GitHubAdapter({ repo: "o/r", prNumber: "1", token: "Bearer t", fetchImpl });
  const started = Date.now();
  const result = await adapter.externalChecks("abc123", { apiTimeoutSec: "1" });
  const elapsed = Date.now() - started;
  assert.equal(result, null);
  assert.deepEqual(seen.map((s) => s.url), [
    "https://api.github.com/repos/o/r/commits/abc123/check-runs?per_page=100",
    "https://api.github.com/repos/o/r/commits/abc123/status",
  ]);
  assert.ok(seen.every((s) => s.signal?.aborted), "every attempt was aborted");
  assert.ok(elapsed >= 1_800 && elapsed < 6_000, `two 1s bounds, got ${elapsed}ms`);
});

test("github externalChecks: an exhausted deadline skips every attempt without a request", async () => {
  const { fetchImpl, seen } = recorder(() => json({}));
  const adapter = new GitHubAdapter({ repo: "o/r", prNumber: "1", fetchImpl });
  assert.equal(await adapter.externalChecks("abc123", { deadlineEpoch: "1" }), null);
  assert.equal(seen.length, 0);
});

test("github externalChecks: the second attempt only gets what is left of the shared deadline", async () => {
  let clock = 1_000_000_000;
  const { fetchImpl, seen } = recorder((url) => {
    clock += 3_000; // each attempt consumes 3s of wall clock
    return url.pathname.endsWith("/status") ? json({ state: "success", total_count: 1, statuses: [{ context: "ci", state: "success" }] }) : json({ check_runs: [] });
  });
  const adapter = new GitHubAdapter({ repo: "o/r", prNumber: "1", fetchImpl });
  const result = await adapter.externalChecks("abc", { apiTimeoutSec: "10", deadlineEpoch: String(1_000_000 + 2), now: () => clock });
  // First attempt starts with 2s left and runs; the second starts past the
  // deadline and is skipped, so only the check-runs payload was folded.
  assert.equal(seen.length, 1);
  assert.deepEqual(result, []);
});

test("github externalChecks: error bodies are relayed like gh's stdout and HTTP errors never throw", async () => {
  const { fetchImpl } = recorder((url) => (url.pathname.endsWith("/check-runs") ? json({ message: "Not Found" }, 404) : new Response("<html>502</html>", { status: 502 })));
  const adapter = new GitHubAdapter({ repo: "o/r", prNumber: "1", fetchImpl });
  assert.deepEqual(await adapter.externalChecks("abc"), []);
  assert.equal(await adapter.externalChecks("../evil"), null);
});

test("Forgejo run-jobs normalization is pagination-conservative and joins the exact job URL", () => {
  assert.deepEqual(normalizeForgejoRunJobs([{ html_url: "/o/r/actions/runs/171447/jobs/11" }]), {
    state: "single", count: 1, exact: true, htmlUrl: "/o/r/actions/runs/171447/jobs/11",
  });
  assert.deepEqual(normalizeForgejoRunJobs([{ html_url: "/one" }, { html_url: "/two" }]), {
    state: "multi", count: 2, exact: true,
  });
  assert.deepEqual(normalizeForgejoRunJobs({ total_count: 2, jobs: [{ html_url: "/one" }] }), {
    state: "multi", count: 2, exact: true,
  });
  assert.deepEqual(normalizeForgejoRunJobs({ total_count: 1, jobs: [{ html_url: "/one" }] }), {
    state: "single", count: 1, exact: true, htmlUrl: "/one",
  });
  assert.deepEqual(normalizeForgejoRunJobs({ has_more: true, jobs: [{ html_url: "/one" }] }), {
    state: "multi", count: 2, exact: false,
  });
  assert.deepEqual(normalizeForgejoRunJobs(Array.from({ length: 50 }, () => ({ html_url: "/job" }))), {
    state: "multi", count: 50, exact: false,
  });
  assert.equal(forgejoJobStatusPathsMatch(
    "https://forgejo.example/o/r/actions/runs/171447/jobs/11",
    "/o/r/actions/runs/171447/jobs/11", "https://forgejo.example",
  ), true);
  assert.equal(forgejoJobStatusPathsMatch(
    "/o/r/actions/runs/171447/jobs/12", "/o/r/actions/runs/171447/jobs/11", "https://forgejo.example",
  ), false);
  assert.equal(forgejoJobStatusPathsMatch(
    "https://forgejo.example:443/o/r/actions/runs/171447/jobs/11",
    "https://forgejo.example/o/r/actions/runs/171447/jobs/11", "https://forgejo.example",
  ), true);
  assert.equal(forgejoJobStatusPathsMatch(
    "https://forgejo.example:444/o/r/actions/runs/171447/jobs/11",
    "https://forgejo.example/o/r/actions/runs/171447/jobs/11", "https://forgejo.example",
  ), false);
});

test("Forgejo v16 jobs without html_url prove a single job only for the queried run", () => {
  const job = { id: 42, run_id: 987654, name: "review", status: "running" };
  assert.deepEqual(normalizeForgejoRunJobs([job], 50, "987654"), {
    state: "single", count: 1, exact: true, htmlUrl: null,
  });
  assert.deepEqual(normalizeForgejoRunJobs([job], 50, "987655"), {
    state: "unavailable", count: null, exact: false,
  });
  assert.deepEqual(normalizeForgejoRunJobs([{ run_id: 987654 }], 50, "987654"), {
    state: "unavailable", count: null, exact: false,
  });
  assert.deepEqual(normalizeForgejoRunJobs({ has_more: true, jobs: [job] }, 50, "987654"), {
    state: "multi", count: 2, exact: false,
  });
  assert.deepEqual(normalizeForgejoRunJobs([job, { ...job, id: 43 }], 50, "987654"), {
    state: "multi", count: 2, exact: true,
  });
});

test("Forgejo self-status candidates are pending-only, unique, repo-scoped, and same-origin", () => {
  const runNumbers = ["", "abc", " 171447 "];
  const runRepo = "o/r";
  const origin = forgejoSelfRunOrigin("https://forgejo.example/api/v1", "");
  const one = [{ context: "reviewer", status: "pending", target_url: "/o/r/actions/runs/171447/jobs/11" }];
  assert.deepEqual(forgejoSelfStatusMatches(one, runNumbers, runRepo, origin), { count: 1, index: 0, context: "reviewer" });
  assert.deepEqual(forgejoSelfStatusMatches([
    { context: "run-one", status: "pending", target_url: "/o/r/actions/runs/171447/jobs/1" },
    { context: "run-two", status: "pending", target_url: "/o/r/actions/runs/171448/jobs/1" },
  ], ["171447", "171448"], runRepo, origin), { count: 2, index: null, context: null });
  assert.deepEqual(forgejoSelfStatusMatches([
    ...one,
    { context: "unit", status: "failure", target_url: "/o/r/actions/runs/171447/jobs/1" },
    { context: "security", state: "pending", target_url: "/o/r/actions/runs/171447/jobs/2" },
  ], runNumbers, runRepo, origin), { count: 2, index: null, context: null });
  assert.deepEqual(forgejoSelfStatusMatches([
    { context: "unit", status: "failure", target_url: "/o/r/actions/runs/171447/jobs/1" },
  ], runNumbers, runRepo, origin), { count: 0, index: null, context: null });
  assert.deepEqual(forgejoSelfStatusMatches([
    { context: "wrong-host", status: "pending", target_url: "https://elsewhere.example/o/r/actions/runs/171447/jobs/1" },
    { context: "wrong-repo", status: "pending", target_url: "/x/r/actions/runs/171447/jobs/1" },
    { context: "query-redirect", status: "pending", target_url: "https://forgejo.example/?redirect=/o/r/actions/runs/171447/jobs/1" },
  ], runNumbers, runRepo, origin), { count: 0, index: null, context: null });
  assert.deepEqual(forgejoSelfStatusMatches(one, ["171447"], "o/r", ""), { count: 1, index: 0, context: "reviewer" });
  assert.deepEqual(forgejoSelfStatusMatches([
    { context: "dot-segment", status: "pending", target_url: "/o/r/../x/r/actions/runs/171447/jobs/1" },
  ], ["171447"], runRepo, origin), { count: 0, index: null, context: null });
  assert.deepEqual(forgejoSelfStatusMatches([
    { context: "relative-no-leading-slash", status: "pending", target_url: "o/r/actions/runs/171447/jobs/1" },
  ], ["171447"], runRepo, origin), { count: 1, index: 0, context: "relative-no-leading-slash" });
  assert.deepEqual(forgejoSelfStatusMatches([
    { context: "absolute-needs-origin", status: "pending", target_url: "https://forgejo.example/o/r/actions/runs/171447/jobs/1" },
  ], ["171447"], runRepo, ""), { count: 0, index: null, context: null });
  assert.deepEqual(forgejoSelfStatusMatches(one, [], runRepo, origin), { count: 0, index: null, context: null });
  assert.deepEqual(forgejoSelfStatusMatches([
    { context: "literal", state: "pending", target_url: "/org.name/repo+/actions/runs/171447/jobs/1" },
  ], ["171447"], "org.name/repo+", origin), { count: 1, index: 0, context: "literal" });
  assert.deepEqual(forgejoSelfStatusMatches([
    { context: "regex-wildcard", state: "pending", target_url: "/orgXname/repoo/actions/runs/171447/jobs/1" },
  ], ["171447"], "org.name/repo+", origin), { count: 0, index: null, context: null });
  assert.deepEqual(forgejoSelfStatusMatches(one, ["171447"], "", origin), { count: 0, index: null, context: null });
  assert.deepEqual(forgejoSelfStatusMatches([
    { context: "reviewer", state: "pending", target_url: "/o/r/actions/runs/1714470/jobs/1" },
  ], ["171447"], runRepo, origin), { count: 0, index: null, context: null });
});

test("external-check auto mode excludes only the uniquely identified pending status", () => {
  const combined = JSON.stringify({ statuses: [
    { context: "pr-reviewer-action", state: "pending" },
    { context: "self", state: "pending", status: "pending", target_url: "/o/r/actions/runs/171447/jobs/11" },
    { context: "external", state: "success", status: "success" },
  ] });
  assert.deepEqual(normalizeExternalChecks("{}", combined, "", "", { selfRunNumbers: ["171447"], selfStatusIndex: 1 }), [
    { name: "pr-reviewer-action", state: "pending", conclusion: "pending", origin: "status" },
    { name: "external", state: "success", conclusion: "success", origin: "status" },
  ]);
  assert.deepEqual(normalizeExternalChecks("{}", combined, "", "", { selfRunNumbers: ["171447"] }), [
    { name: "pr-reviewer-action", state: "pending", conclusion: "pending", origin: "status" },
    { name: "self", state: "pending", conclusion: "pending", origin: "status" },
    { name: "external", state: "success", conclusion: "success", origin: "status" },
  ]);
  assert.deepEqual(normalizeExternalChecks("{}", combined, "", "", { selfRunNumbers: [] }), [
    { name: "pr-reviewer-action", state: "pending", conclusion: "pending", origin: "status" },
    { name: "self", state: "pending", conclusion: "pending", origin: "status" },
    { name: "external", state: "success", conclusion: "success", origin: "status" },
  ]);
  assert.deepEqual(normalizeExternalChecks("{}", combined, "", ""), [
    { name: "self", state: "pending", conclusion: "pending", origin: "status" },
    { name: "external", state: "success", conclusion: "success", origin: "status" },
  ]);
});

test("external-check fold: commit statuses preserve duplicate contexts", () => {
  const statuses = JSON.stringify({ statuses: [
    { context: "ci/build", state: "success" },
    { context: "ci/build", state: "failure" },
  ] });
  assert.deepEqual(normalizeExternalChecks("{}", statuses, "", ""), [
    { name: "ci/build", state: "success", conclusion: "success", origin: "status" },
    { name: "ci/build", state: "failure", conclusion: "failure", origin: "status" },
  ]);
});

test("external-check fold: superseded runs collapse to the newest raw conclusion", () => {
  const runs = JSON.stringify({ check_runs: [
    { name: "build", status: "completed", conclusion: "cancelled", started_at: "2026-01-01T00:00:00Z", completed_at: "2026-01-01T00:01:00Z" },
    { name: "build", status: "completed", conclusion: "success", started_at: "2026-01-01T00:02:00Z", completed_at: "2026-01-01T00:03:00Z" },
    { name: "cancelled-only", status: "completed", conclusion: "cancelled" },
    { name: "skipped", status: "completed", conclusion: "skipped" },
    { name: "neutral", status: "completed", conclusion: "neutral" },
  ] });
  assert.deepEqual(normalizeExternalChecks(runs, "{}", "", ""), [
    { name: "build", state: "success", conclusion: "success", origin: "check" },
    { name: "cancelled-only", state: "failure", conclusion: "cancelled", origin: "check" },
    { name: "skipped", state: "success", conclusion: "skipped", origin: "check" },
    { name: "neutral", state: "success", conclusion: "neutral", origin: "check" },
  ]);
  const olderPending = JSON.stringify({ check_runs: [
    { name: "unit", status: "in_progress", conclusion: null, started_at: "2026-01-01T00:01:00Z" },
    { name: "unit", status: "completed", conclusion: "cancelled", started_at: "2026-01-01T00:04:00Z", completed_at: "2026-01-01T00:05:00Z" },
  ] });
  assert.deepEqual(normalizeExternalChecks(olderPending, "{}", "", ""), [
    { name: "unit", state: "failure", conclusion: "cancelled", origin: "check" },
  ], "a newer completed rerun displaces an older stuck pending run and preserves raw conclusion");

  const newerPending = JSON.stringify({ check_runs: [
    { name: "unit", status: "completed", conclusion: "cancelled", started_at: "2026-01-01T00:01:00Z", completed_at: "2026-01-01T00:02:00Z" },
    { name: "unit", status: "in_progress", conclusion: null, started_at: "2026-01-01T00:04:00Z" },
  ] });
  assert.deepEqual(normalizeExternalChecks(newerPending, "{}", "", ""), [{ name: "unit", state: "pending", origin: "check" }],
    "a genuinely newer pending rerun remains live and keeps the gate waiting");
});

test("external-check fold: id-less same-name Actions rows remain distinct", () => {
  const runs = JSON.stringify({ check_runs: [
    { name: "Unit Tests", app: { slug: "github-actions" }, status: "completed", conclusion: "failure" },
    { name: "Unit Tests", app: { slug: "github-actions" }, status: "completed", conclusion: "success" },
  ] });
  assert.deepEqual(normalizeExternalChecks(runs, "{}", "", ""), [
    { name: "Unit Tests", state: "failure", conclusion: "failure", origin: "actions" },
    { name: "Unit Tests", state: "success", conclusion: "success", origin: "actions" },
  ]);
});

test("external-check fold: same-run Actions rows collapse only when check-run ids match", () => {
  const run = (id: number, conclusion: string, started: string) => ({
    id, name: "Unit Tests", app: { slug: "github-actions" }, details_url: `https://x/actions/runs/100/job/${id}`,
    status: "completed", conclusion, started_at: started,
  });
  const distinct = normalizeExternalChecks(JSON.stringify({ check_runs: [
    run(1, "failure", "2026-01-01T00:00:00Z"),
    run(2, "success", "2026-01-02T00:00:00Z"),
  ] }), "{}", "", "");
  assert.deepEqual(distinct?.map((check) => check.state), ["failure", "success"]);
  const duplicate = normalizeExternalChecks(JSON.stringify({ check_runs: [
    run(1, "failure", "2026-01-01T00:00:00Z"),
    run(1, "success", "2026-01-02T00:00:00Z"),
  ] }), "{}", "", "");
  assert.deepEqual(duplicate?.map((check) => check.state), ["success"]);
});

test("external-check fold: Actions runs and producer apps retain distinct same-name rows", () => {
  const runs = JSON.stringify({ check_runs: [
    { id: 1, name: "Unit Tests", app: { slug: "github-actions" }, details_url: "https://x/actions/runs/100/job/1", status: "completed", conclusion: "failure", started_at: "2026-01-01T00:00:00Z" },
    { id: 2, name: "Unit Tests", app: { slug: "github-actions" }, details_url: "https://x/actions/runs/200/job/2", status: "completed", conclusion: "success", started_at: "2026-01-02T00:00:00Z" },
    { id: 3, name: "Unit Tests", app: { slug: "other-app" }, status: "completed", conclusion: "success" },
  ] });
  const result = normalizeExternalChecks(runs, JSON.stringify({ statuses: [{ context: "Unit Tests", state: "success" }] }), "", "");
  assert.deepEqual(result, [
    { name: "Unit Tests", state: "failure", conclusion: "failure", origin: "actions" },
    { name: "Unit Tests", state: "success", conclusion: "success", origin: "actions" },
    { name: "Unit Tests", state: "success", conclusion: "success", origin: "check" },
    { name: "Unit Tests", state: "success", conclusion: "success", origin: "status" },
  ]);
});

test("external-check own workflow exclusion: run id, suite siblings, and guarded workflow/job names", () => {
  const runs = JSON.stringify({ check_runs: [
    { name: "review / gate", status: "completed", conclusion: "success", details_url: "https://x/actions/runs/42/job/1", check_suite: { id: 100 }, app: { slug: "github-actions" } },
    { name: "same-suite-other", status: "completed", conclusion: "failure", check_suite: { url: "https://api.github.com/repos/o/r/check-suites/100" }, app: { slug: "github-actions" } },
    { name: "review / unit", status: "completed", conclusion: "success", check_suite: { id: 101 }, app: { slug: "github-actions" } },
    { name: "test (node 20)", status: "completed", conclusion: "success", check_suite: { id: 102 }, app: { slug: "github-actions" } },
    { name: "review / foreign", status: "completed", conclusion: "failure", check_suite: { id: 103 }, app: { slug: "other-app" } },
  ] });
  assert.deepEqual(normalizeExternalChecks(runs, "{}", "42", "", { githubWorkflow: "review", githubJob: "test" }), [
    { name: "review / foreign", state: "failure", conclusion: "failure", origin: "check" },
  ]);
  assert.deepEqual(normalizeExternalChecks(runs, "{}", "", "", { githubWorkflow: "review", githubJob: "test" }), [
    { name: "review / foreign", state: "failure", conclusion: "failure", origin: "check" },
  ]);
  const noIdentity = JSON.stringify({ check_runs: [
    { name: "review / unit", status: "completed", conclusion: "success", app: { slug: "github-actions" } },
  ] });
  assert.equal(normalizeExternalChecks(noIdentity, "{}", "", "", { githubWorkflow: "review" })?.length, 0);
  const unknownApp = JSON.stringify({ check_runs: [
    { name: "review / unit", status: "completed", conclusion: "success" },
  ] });
  assert.equal(normalizeExternalChecks(unknownApp, "{}", "", "", { githubWorkflow: "review" })?.length, 1);
});

test("external-check fold: self-exclusion, state mapping, combined fallback, transient vs degraded", () => {
  const runs = JSON.stringify({ check_runs: [
    { name: "self", status: "completed", conclusion: "failure", details_url: "https://x/actions/runs/9/job/1" },
    { name: "prefix", status: "completed", conclusion: "success", details_url: "https://x/actions/runs/90/job/1" },
    { name: "wip", status: "in_progress" },
  ] });
  const combined = JSON.stringify({ statuses: [{ context: "pr-reviewer-action", state: "pending" }, { context: "ci", state: "error" }] });
  assert.equal(jqCompact(normalizeExternalChecks(runs, combined, "9", "")), '[{"name":"prefix","state":"success","origin":"check","conclusion":"success"},{"name":"wip","state":"pending","origin":"check"},{"name":"ci","state":"failure","origin":"status","conclusion":"error"}]');
  assert.equal(normalizeExternalChecks("", "\n", "", ""), null);
  assert.deepEqual(normalizeExternalChecks("{}", JSON.stringify({ total_count: 2, state: "success", statuses: [] }), "", ""), [{ name: "(combined)", state: "success", origin: "status" }]);
  assert.deepEqual(normalizeExternalChecks("not json", "{}", "", ""), []);
  assert.deepEqual(normalizeExternalChecks("[1]", "{}", "", ""), []);
});

// ── GitHub routing ──────────────────────────────────────────────────────

test("github reads route to the REST paths the v2 seam uses, with the configured credential", async () => {
  const { fetchImpl, seen } = recorder((url) => json(url.pathname.endsWith("/files") ? [{ filename: "a" }] : { number: 3 }));
  const adapter = new GitHubAdapter({ repo: "o/r", prNumber: "7", token: "Bearer t", fetchImpl });
  assert.deepEqual(await adapter.listPrFiles(), { ok: true, data: [{ filename: "a" }] });
  assert.deepEqual(await adapter.getIssue("up/lib", "3"), { ok: true, data: { number: 3 } });
  assert.deepEqual(seen.map((s) => [s.method, s.url, s.auth]), [
    ["GET", "https://api.github.com/repos/o/r/pulls/7/files?per_page=100", "Bearer t"],
    ["GET", "https://api.github.com/repos/up/lib/issues/3", "Bearer t"],
  ]);
  assert.equal((await adapter.getIssue("up/lib/../x", "3")).ok, false);
  assert.equal((await adapter.getIssue("up/lib", "3?x=1")).ok, false);
  assert.equal(seen.length, 2, "malformed issue refs never reach the network");
});

test("github GraphQL reads POST the verbatim v2 queries with typed variables", async () => {
  const { fetchImpl, seen } = recorder((_url, init) => {
    const query = String(JSON.parse(String(init?.body)).query);
    return json(query.includes("reviewThreads")
      ? { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } }
      : { data: { repository: { pullRequest: { comments: { nodes: [] } } } } });
  });
  const adapter = new GitHubAdapter({ repo: "own/name", prNumber: "42", token: "Bearer t", fetchImpl });
  assert.deepEqual(await adapter.listPrConversationComments(), { ok: true, data: [] });
  assert.deepEqual(await adapter.listReviewThreads(), { ok: true, data: [] });
  assert.equal(seen[0]!.method, "POST");
  assert.equal(seen[0]!.url, "https://api.github.com/graphql");
  assert.deepEqual(JSON.parse(seen[0]!.body!), { query: GITHUB_CONVERSATION_COMMENTS_QUERY, variables: { owner: "own", name: "name", number: 42 } });
  assert.deepEqual(JSON.parse(seen[1]!.body!).query, GITHUB_REVIEW_THREADS_QUERY);
});

// ── #1662: the review-thread listing is paginated, and only a walk proven
//    exhausted may claim completeness (#1654's contract) ─────────────────
//
// #1654 decided what a thread listing may CLAIM: absence from a listing proves
// absence only inside a PROVEN-complete listing. So the walk certifies itself
// only on a page's own `pageInfo.hasNextPage === false`. Every other stop — a
// failed or unnormalizable LATER page, missing or malformed page-info,
// `hasNextPage: true` with no usable cursor, a repeated cursor, or the
// MAX_PAGES bound — returns the pages actually read with `complete: false`,
// the same bound-and-degrade posture as the Forgejo thread read (#1645):
// reconciliation then keeps carried threads unknown instead of certifying an
// absence the read never established. A FIRST page that fails or cannot be
// read still fails the read — nothing was enumerated, and the caller's bounded
// retry has to see that.

const threadNode = (id: string) => ({
  id,
  isResolved: false,
  isOutdated: false,
  path: "a.ts",
  line: 1,
  originalLine: 1,
  comments: { nodes: [{ databaseId: 1, body: id, createdAt: "2026-11-13T00:00:00Z", updatedAt: "2026-11-13T00:00:00Z", author: { login: "rev" } }] },
});

/** One review-threads page; `pageInfo` is absent from the payload when the
 * argument is omitted, which is what a v2-shaped response looks like. */
const threadsPage = (ids: readonly string[], pageInfo?: unknown) => json({
  data: { repository: { pullRequest: { reviewThreads: { ...(pageInfo === undefined ? {} : { pageInfo }), nodes: ids.map(threadNode) } } } },
});

const threadIds = (data: unknown[]): string[] => (data as { thread_id: string }[]).map((thread) => thread.thread_id);
const sentVariables = (seen: readonly { body: string | undefined }[]): Record<string, unknown>[] =>
  seen.map((entry) => (JSON.parse(entry.body!) as { variables: Record<string, unknown> }).variables);
const sentCursors = (seen: readonly { body: string | undefined }[]): unknown[] => sentVariables(seen).map((variables) => variables.cursor ?? null);
const requestedCursor = (init: RequestInit | undefined): string | undefined =>
  (JSON.parse(String(init?.body)).variables as { cursor?: string }).cursor;

test("github GraphQL targets <host>/api/graphql on a GHES /api/v3 base, and GraphQL errors fail the read", async () => {
  const { fetchImpl, seen } = recorder(() => json({ data: null, errors: [{ message: "nope" }] }));
  const adapter = new GitHubAdapter({ repo: "o/r", prNumber: "1", baseUrl: "https://ghe.example/api/v3", fetchImpl });
  assert.equal((await adapter.listReviewThreads()).ok, false);
  assert.equal(seen[0]!.url, "https://ghe.example/api/graphql");
});

test("#1662: the review-threads document is forward-paginated, not the v2 capped window", () => {
  assert.match(GITHUB_REVIEW_THREADS_QUERY, /reviewThreads\(first: 100, after: \$cursor\)/);
  assert.match(GITHUB_REVIEW_THREADS_QUERY, /pageInfo \{ hasNextPage endCursor \}/);
  assert.doesNotMatch(GITHUB_REVIEW_THREADS_QUERY, /reviewThreads\(last: /);
});

test("#1662: one page whose pageInfo proves the connection exhausted is a complete listing", async () => {
  const { fetchImpl, seen } = recorder(() => threadsPage(["T1", "T2"], { hasNextPage: false, endCursor: null }));
  const adapter = new GitHubAdapter({ repo: "o/r", prNumber: "7", token: "Bearer t", fetchImpl });
  const read = await adapter.listReviewThreads();
  assert.equal(read.ok, true);
  if (!read.ok) return;
  assert.deepEqual(read.data[0], {
    thread_id: "T1",
    path: "a.ts",
    line: 1,
    original_line: 1,
    resolved: false,
    outdated: false,
    comments: [{ id: 1, user: "rev", created_at: "2026-11-13T00:00:00Z", updated_at: "2026-11-13T00:00:00Z", body: "T1" }],
  }, "the normalized thread shape is unchanged by pagination");
  assert.equal(read.complete, undefined, "a walk ended by hasNextPage: false asserts completeness");
  assert.deepEqual(sentVariables(seen), [{ owner: "o", name: "r", number: 7 }], "the first request carries no cursor");
  assert.equal(seen.length, 1, "no request follows an exhausted connection");
});

test("#1662: a carried thread beyond the first 100 is read on page two, merged in order, listing complete", async () => {
  const first = Array.from({ length: 100 }, (_, index) => `T${index + 1}`);
  const { fetchImpl, seen } = recorder((_url, init) =>
    requestedCursor(init) === "C1"
      ? threadsPage(["T101"], { hasNextPage: false, endCursor: null })
      : threadsPage(first, { hasNextPage: true, endCursor: "C1" }),
  );
  const adapter = new GitHubAdapter({ repo: "o/r", prNumber: "7", token: "Bearer t", fetchImpl });
  const read = await adapter.listReviewThreads();
  assert.equal(read.ok, true);
  if (!read.ok) return;
  const ids = threadIds(read.data);
  assert.equal(ids.length, 101);
  assert.deepEqual(ids.slice(0, 3), ["T1", "T2", "T3"], "page order is preserved");
  assert.equal(ids[100], "T101", "the thread outside the old capped window is present, not dropped");
  assert.equal(read.complete, undefined, "a walk ended by hasNextPage: false is proven complete");
  assert.deepEqual(sentCursors(seen), [null, "C1"], "the opaque endCursor rides back as $cursor");
  for (const entry of seen) {
    assert.deepEqual(JSON.parse(entry.body!).query, GITHUB_REVIEW_THREADS_QUERY, "every page requests the paginated document");
    assert.equal(entry.auth, "Bearer t", "every page carries the credential");
  }
});

test("#1654 + #1662: a page without usable pageInfo never certifies its listing", async () => {
  const shapes: Array<[string, unknown]> = [
    ["no pageInfo at all (the v2-shaped response)", undefined],
    ["pageInfo null", null],
    ["pageInfo not an object", "yes"],
    ["hasNextPage absent", { endCursor: null }],
    ["hasNextPage null", { hasNextPage: null, endCursor: null }],
    ["hasNextPage a string", { hasNextPage: "false", endCursor: null }],
  ];
  for (const [label, pageInfo] of shapes) {
    const { fetchImpl, seen } = recorder(() => threadsPage(["T1"], pageInfo));
    const adapter = new GitHubAdapter({ repo: "o/r", prNumber: "7", fetchImpl });
    const read = await adapter.listReviewThreads();
    assert.equal(read.ok, true, label);
    if (!read.ok) continue;
    assert.deepEqual(threadIds(read.data), ["T1"], `${label}: what was read is still returned`);
    assert.equal(read.complete, false, `${label}: an unproven page cannot certify completeness`);
    assert.equal(seen.length, 1, `${label}: no further request is invented`);
  }
});

test("#1662: hasNextPage: true with no usable cursor stops the walk and declares the listing incomplete", async () => {
  const oversized = "C".repeat(MAX_GITHUB_REVIEW_THREADS_CURSOR_CHARS + 1);
  const shapes: unknown[] = [
    { hasNextPage: true, endCursor: "" },
    { hasNextPage: true },
    { hasNextPage: true, endCursor: null },
    { hasNextPage: true, endCursor: oversized },
  ];
  for (const [index, pageInfo] of shapes.entries()) {
    const { fetchImpl, seen } = recorder(() => threadsPage(["T1"], pageInfo));
    const adapter = new GitHubAdapter({ repo: "o/r", prNumber: "7", fetchImpl });
    const read = await adapter.listReviewThreads();
    assert.equal(read.ok, true, `case ${index}`);
    if (!read.ok) continue;
    assert.equal(read.complete, false, `case ${index}: a promised next page that can never be requested truncates the listing`);
    assert.equal(seen.length, 1, `case ${index}: an unusable cursor issues no second request`);
  }
});

test("#1662: a repeated, non-advancing cursor stops the walk without certifying the listing", async () => {
  let requests = 0;
  const { fetchImpl, seen } = recorder(() => {
    requests += 1;
    // Every page promises another under the SAME cursor: nothing advances.
    return threadsPage([`T${requests}`], { hasNextPage: true, endCursor: "C1" });
  });
  const adapter = new GitHubAdapter({ repo: "o/r", prNumber: "7", fetchImpl });
  const read = await adapter.listReviewThreads();
  assert.equal(read.ok, true);
  if (!read.ok) return;
  assert.deepEqual(threadIds(read.data), ["T1", "T2"], "the pages actually read are kept");
  assert.equal(read.complete, false, "a cursor that does not advance never certifies a listing");
  assert.deepEqual(sentCursors(seen), [null, "C1"]);
  assert.equal(seen.length, 2, "the walk stops as soon as a cursor repeats, without burning the page bound");
});

test("#1662: the MAX_PAGES bound stops an advancing walk and a capped listing is never certified", async () => {
  let requests = 0;
  const { fetchImpl, seen } = recorder(() => {
    requests += 1;
    // Fresh cursor every page, always another page promised: only the bound stops it.
    return threadsPage([`T${requests}`], { hasNextPage: true, endCursor: `C${requests}` });
  });
  const adapter = new GitHubAdapter({ repo: "o/r", prNumber: "7", fetchImpl });
  const read = await adapter.listReviewThreads();
  assert.equal(read.ok, true, "a bounded walk degrades to an incomplete listing, it does not fail the run");
  if (!read.ok) return;
  assert.equal(read.complete, false, "a capped listing never claims completeness");
  assert.equal(threadIds(read.data).length, 100, "the pages read are still returned");
  assert.equal(seen.length, 100, "the bound fires before the 101st request");
});

test("#1662: a later page that fails keeps the earlier pages and declares the listing incomplete", async () => {
  const { fetchImpl, seen } = recorder((_url, init) =>
    requestedCursor(init) === "C1"
      ? json({}, 500)
      : threadsPage(["T1"], { hasNextPage: true, endCursor: "C1" }),
  );
  const adapter = new GitHubAdapter({ repo: "o/r", prNumber: "7", token: "Bearer t", fetchImpl });
  const read = await adapter.listReviewThreads();
  assert.equal(read.ok, true, "the pages already read still serve the context stage (#1645's posture)");
  if (!read.ok) return;
  assert.deepEqual(threadIds(read.data), ["T1"]);
  assert.equal(read.complete, false, "the first page alone is never an authoritative complete listing");
  assert.equal(seen.length, 2, "the walk stops at the failed page");
});

test("#1662: a first page that fails still fails the read, where nothing was enumerated", async () => {
  const { fetchImpl, seen } = recorder(() => json({ errors: [{ message: "nope" }] }));
  const adapter = new GitHubAdapter({ repo: "o/r", prNumber: "7", token: "Bearer t", fetchImpl });
  assert.equal((await adapter.listReviewThreads()).ok, false, "a GraphQL error is a failed read, so the caller's bounded retry can fire");
  assert.equal(seen.length, 1);
});

test("#1662: a later page whose nodes cannot be enumerated keeps the earlier pages, incomplete", async () => {
  for (const body of [
    { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: "not an array" } } } } },
    { data: { repository: { pullRequest: "not an object" } } },
  ]) {
    const { fetchImpl, seen } = recorder((_url, init) =>
      requestedCursor(init) === "C1"
        ? json(body)
        : threadsPage(["T1"], { hasNextPage: true, endCursor: "C1" }),
    );
    const adapter = new GitHubAdapter({ repo: "o/r", prNumber: "7", token: "Bearer t", fetchImpl });
    const read = await adapter.listReviewThreads();
    assert.equal(read.ok, true, "an unreadable later page fails that page, and never rejects the call");
    if (!read.ok) continue;
    assert.deepEqual(threadIds(read.data), ["T1"]);
    assert.equal(read.complete, false, "a listing it could not finish never certifies");
    assert.equal(seen.length, 2);
  }
});

test("#1662: a first page whose body cannot be read fails the read instead of rejecting", async () => {
  for (const body of [{ data: "not an object" }, { data: { repository: { pullRequest: "not an object" } } }]) {
    const { fetchImpl } = recorder(() => json(body));
    const adapter = new GitHubAdapter({ repo: "o/r", prNumber: "7", token: "Bearer t", fetchImpl });
    const result = await adapter.listReviewThreads();
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /Cannot index/);
  }
});

test("#1662: an absent reviewThreads connection fails the read — an enumeration that never started proves nothing", async () => {
  for (const body of [{ data: { repository: { pullRequest: {} } } }, { data: { repository: { pullRequest: { reviewThreads: null } } } }]) {
    const { fetchImpl } = recorder(() => json(body));
    const adapter = new GitHubAdapter({ repo: "o/r", prNumber: "7", token: "Bearer t", fetchImpl });
    const result = await adapter.listReviewThreads();
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /Cannot iterate over null/);
  }
});

test("#1662: githubReviewThreadsPageInfo certifies only a boolean hasNextPage", () => {
  for (const body of [
    { data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } },
    { data: { repository: { pullRequest: null } } },
    { data: null },
    { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: "false" }, nodes: [] } } } } },
  ]) {
    assert.deepEqual(githubReviewThreadsPageInfo(body), { proven: false, hasNextPage: false, endCursor: null });
  }
  assert.deepEqual(
    githubReviewThreadsPageInfo({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: true, endCursor: "C" }, nodes: [] } } } } }),
    { proven: true, hasNextPage: true, endCursor: "C" },
  );
  assert.deepEqual(
    githubReviewThreadsPageInfo({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] } } } } }),
    { proven: true, hasNextPage: false, endCursor: null },
  );
  // A blank, missing or oversized endCursor never advances the walk, even
  // beside hasNextPage: true.
  for (const endCursor of ["", null, undefined, "C".repeat(MAX_GITHUB_REVIEW_THREADS_CURSOR_CHARS + 1)]) {
    assert.deepEqual(
      githubReviewThreadsPageInfo({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: true, endCursor }, nodes: [] } } } } }),
      { proven: true, hasNextPage: true, endCursor: null },
    );
  }
  // A non-object intermediate throws (JqError): the adapter turns that into a
  // failed or explicitly incomplete read, never into "no more pages".
  assert.throws(() => githubReviewThreadsPageInfo({ data: "not an object" }), /Cannot index/);
});

test("github paginated reviews follow Link rel=next and merge pages in order", async () => {
  const { fetchImpl, seen } = recorder((url) => {
    const page = Number(url.searchParams.get("page") ?? "1");
    const link = page < 3 ? { Link: `<https://api.github.com/repos/o/r/pulls/7/reviews?per_page=100&page=${page + 1}>; rel="next", <https://api.github.com/x?page=9>; rel="last"` } : {};
    return json([{ id: page }], 200, link);
  });
  const adapter = new GitHubAdapter({ repo: "o/r", prNumber: "7", fetchImpl });
  assert.deepEqual(await adapter.listPrReviewsPaginated(), { ok: true, data: [{ id: 1 }, { id: 2 }, { id: 3 }] });
  assert.deepEqual(seen.map((s) => s.url), [
    "https://api.github.com/repos/o/r/pulls/7/reviews?per_page=100",
    "https://api.github.com/repos/o/r/pulls/7/reviews?per_page=100&page=2",
    "https://api.github.com/repos/o/r/pulls/7/reviews?per_page=100&page=3",
  ]);
});

test("github pagination never follows a Link to another origin with the credential", async () => {
  const { fetchImpl, seen } = recorder(() => json([{ id: 1 }], 200, { Link: '<https://evil.example/steal?page=2>; rel="next"' }));
  const adapter = new GitHubAdapter({ repo: "o/r", prNumber: "7", token: "Bearer secret", fetchImpl });
  assert.equal((await adapter.listPrReviewsPaginated()).ok, false);
  assert.deepEqual(seen.map((s) => s.url), ["https://api.github.com/repos/o/r/pulls/7/reviews?per_page=100"]);
});

test("#971: GitHub managed comments follow Link rel=next and merge all bodies in order", async () => {
  const pageOne = Array.from({ length: 100 }, (_, index) => ({
    id: index + 1,
    body: index === 0 ? "OLD managed body" : `comment ${index}`,
    user: { login: "pr-reviewer[bot]" },
  }));
  const { fetchImpl, seen } = recorder((url) => {
    if (url.searchParams.get("page") === "2") return json([{ id: 101, body: "NEWEST managed body", user: { login: "pr-reviewer[bot]" } }]);
    return json(pageOne, 200, { Link: '<https://api.github.com/repos/o/r/issues/7/comments?per_page=100&page=2>; rel="next"' });
  });
  const adapter = new GitHubAdapter({ repo: "o/r", prNumber: "7", fetchImpl });
  const comments = await adapter.listIssueComments();
  assert.equal(comments.length, 101);
  assert.deepEqual(comments.filter((comment) => comment.body.includes("managed body")).map((comment) => comment.body), [
    "OLD managed body",
    "NEWEST managed body",
  ]);
  assert.equal(seen[1]?.url, "https://api.github.com/repos/o/r/issues/7/comments?per_page=100&page=2");
});

test("#971: GitHub managed reviews follow Link rel=next and merge all bodies in order", async () => {
  const pageOne = Array.from({ length: 100 }, (_, index) => ({
    id: index + 1,
    body: index === 0 ? "OLD managed body" : `review ${index}`,
    user: { login: "pr-reviewer[bot]" },
  }));
  const { fetchImpl, seen } = recorder((url) => {
    if (url.searchParams.get("page") === "2") return json([{ id: 101, body: "NEWEST managed body", user: { login: "pr-reviewer[bot]" } }]);
    return json(pageOne, 200, { Link: '<https://api.github.com/repos/o/r/pulls/7/reviews?per_page=100&page=2>; rel="next"' });
  });
  const adapter = new GitHubAdapter({ repo: "o/r", prNumber: "7", fetchImpl });
  const reviews = await adapter.listPrReviews();
  assert.equal(reviews.length, 101);
  assert.deepEqual(reviews.filter((review) => review.body.includes("managed body")).map((review) => review.body), [
    "OLD managed body",
    "NEWEST managed body",
  ]);
  assert.equal(seen[1]?.url, "https://api.github.com/repos/o/r/pulls/7/reviews?per_page=100&page=2");
});

test("#971: GitHub managed reads preserve the single-page response when there is no next Link", async () => {
  const { fetchImpl, seen } = recorder((url) => url.pathname.endsWith("/comments")
    ? json([{ id: 1, body: "comment body", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-02T00:00:00Z", user: { login: "commenter" } }])
    : json([{ id: 2, body: "review body", submitted_at: "2026-01-03T00:00:00Z", user: { login: "reviewer" } }]));
  const adapter = new GitHubAdapter({ repo: "o/r", prNumber: "7", fetchImpl });
  assert.deepEqual(await adapter.listIssueComments(), [
    { body: "comment body", author: "commenter", id: 1, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-02T00:00:00Z" },
  ]);
  assert.deepEqual(await adapter.listPrReviews(), [
    { body: "review body", author: "reviewer", submitted_at: "2026-01-03T00:00:00Z" },
  ]);
  assert.equal(seen.length, 2);
});

test("#971: GitHub managed reads fail closed on failed later pages", async () => {
  const pageOne = Array.from({ length: 100 }, (_, index) => ({
    id: index + 1,
    body: index === 0 ? "OLD managed body" : `entry ${index}`,
    user: { login: "pr-reviewer[bot]" },
  }));
  const failedPage = (url: URL, path: string): boolean => url.pathname.endsWith(path) && url.searchParams.get("page") === "2";
  const comments = recorder((url) => failedPage(url, "/comments")
    ? json({ message: "server error" }, 500)
    : json(pageOne, 200, { Link: '<https://api.github.com/repos/o/r/issues/7/comments?per_page=100&page=2>; rel="next"' }));
  const commentAdapter = new GitHubAdapter({ repo: "o/r", prNumber: "7", fetchImpl: comments.fetchImpl });
  assert.deepEqual(await commentAdapter.listIssueComments(), []);
  assert.equal(comments.seen.length, 2);

  const reviews = recorder((url) => failedPage(url, "/reviews")
    ? json({ message: "server error" }, 500)
    : json(pageOne, 200, { Link: '<https://api.github.com/repos/o/r/pulls/7/reviews?per_page=100&page=2>; rel="next"' }));
  const reviewAdapter = new GitHubAdapter({ repo: "o/r", prNumber: "7", fetchImpl: reviews.fetchImpl });
  assert.deepEqual(await reviewAdapter.listPrReviews(), []);
  assert.equal(reviews.seen.length, 2);

  const transport = recorder((url) => {
    if (url.searchParams.get("page") === "2") throw new Error("page two unavailable");
    return json(pageOne, 200, { Link: '<https://api.github.com/repos/o/r/issues/7/comments?per_page=100&page=2>; rel="next"' });
  });
  assert.deepEqual(await new GitHubAdapter({ repo: "o/r", prNumber: "7", fetchImpl: transport.fetchImpl }).listIssueComments(), []);
  assert.equal(transport.seen.length, 2);
});

test("#971: GitHub managed reads stop at MAX_PAGES and fail closed", async () => {
  const alwaysNext = (url: URL): Response => {
    const page = Number(url.searchParams.get("page") ?? "1");
    const next = page + 1;
    return json([], 200, { Link: `<https://api.github.com/repos/o/r/${url.pathname.endsWith("/comments") ? `issues/7/comments` : `pulls/7/reviews`}?per_page=100&page=${next}>; rel="next"` });
  };
  const comments = recorder((url) => alwaysNext(url));
  const commentAdapter = new GitHubAdapter({ repo: "o/r", prNumber: "7", fetchImpl: comments.fetchImpl });
  assert.deepEqual(await commentAdapter.listIssueComments(), []);
  assert.equal(comments.seen.length, 100);

  const reviews = recorder((url) => alwaysNext(url));
  const reviewAdapter = new GitHubAdapter({ repo: "o/r", prNumber: "7", fetchImpl: reviews.fetchImpl });
  assert.deepEqual(await reviewAdapter.listPrReviews(), []);
  assert.equal(reviews.seen.length, 100);
});

test("#971: GitHub managed reads refuse an off-origin next Link before sending credentials", async () => {
  const hostile = (): Response => json([{ id: 1, body: "managed body", user: { login: "pr-reviewer[bot]" } }], 200, {
    Link: '<https://evil.example/steal?page=2>; rel="next"',
  });
  const comments = recorder(() => hostile());
  const commentAdapter = new GitHubAdapter({ repo: "o/r", prNumber: "7", token: "Bearer secret", fetchImpl: comments.fetchImpl });
  assert.deepEqual(await commentAdapter.listIssueComments(), []);
  assert.equal(comments.seen.length, 1);
  assert.equal(comments.seen[0]?.auth, "Bearer secret");
  assert.equal(new URL(comments.seen[0]!.url).origin, "https://api.github.com");

  const reviews = recorder(() => hostile());
  const reviewAdapter = new GitHubAdapter({ repo: "o/r", prNumber: "7", token: "Bearer secret", fetchImpl: reviews.fetchImpl });
  assert.deepEqual(await reviewAdapter.listPrReviews(), []);
  assert.equal(reviews.seen.length, 1);
  assert.equal(reviews.seen[0]?.auth, "Bearer secret");
  assert.equal(new URL(reviews.seen[0]!.url).origin, "https://api.github.com");
});

test("nextLink parses RFC 8288 rel=next among several relations", () => {
  assert.equal(nextLink('<https://a/x?page=2>; rel="next", <https://a/x?page=5>; rel="last"'), "https://a/x?page=2");
  assert.equal(nextLink('<https://a/x?page=5>; rel="last"'), null);
  assert.equal(nextLink(null), null);
});

// ── Forgejo routing ─────────────────────────────────────────────────────

test("#1299: the forgejo latest-comments cap drops malformed timestamps first, never a valid recent comment", () => {
  // The follow-up Q&A budget's snapshot-coverage proof reasons over the
  // entries the cap RETAINS: a malformed stamp sorting into a newest-first
  // slot would evict a valid recent question and could make an uncovered
  // window appear covered. Unparseable stamps therefore sort as the OLDEST
  // and are the first the cap drops.
  const malformed = { id: 1, body: "malformed", created_at: "not-a-timestamp", user: { login: "u" } };
  const valid = (index: number): Record<string, unknown> => ({
    id: 100 + index,
    body: `valid ${index}`,
    created_at: new Date(Date.UTC(2026, 9, 1, 0, 0, 0, index)).toISOString(),
    user: { login: "u" },
  });
  // Over the cap: the malformed comment is dropped, every valid one stays.
  const capped = normalizeForgejoConversationComments([malformed, ...Array.from({ length: 100 }, (_u, i) => valid(i))]);
  assert.equal(capped.length, 100);
  assert.ok(capped.every((c) => (c as Record<string, unknown>).id !== 1), "malformed stamp dropped by the cap");
  // Under the cap nothing is dropped: the malformed comment stays but sorts
  // oldest (last in the newest-first order).
  const underCap = normalizeForgejoConversationComments([malformed, valid(0), valid(1)]);
  assert.deepEqual(underCap.map((c) => (c as Record<string, unknown>).id), [101, 100, 1]);
});

test("forgejo conversation comments paginate 50 at a time and stop on a short page", async () => {  const page = (n: number, count: number): unknown[] =>
    Array.from({ length: count }, (_, i) => ({ id: n * 100 + i, body: "b", created_at: `2026-09-0${n}T00:00:${String(i).padStart(2, "0")}Z`, user: { login: "u" } }));
  const { fetchImpl, seen } = recorder((url) => json(url.searchParams.get("page") === "1" ? page(1, 50) : page(2, 2)));
  const adapter = new ForgejoAdapter({ repo: "o/r", prNumber: "5", baseUrl: "https://git.example", token: "t", fetchImpl });
  const result = await adapter.listPrConversationComments();
  assert.equal(result.ok && result.data.length, 52);
  assert.deepEqual(seen.map((s) => [s.url, s.auth]), [
    ["https://git.example/api/v1/repos/o/r/issues/5/comments?page=1&limit=50", "token t"],
    ["https://git.example/api/v1/repos/o/r/issues/5/comments?page=2&limit=50", "token t"],
  ]);
});

test("#1299: a failed forgejo comment page fails the read instead of silently truncating the ledger", async () => {
  // The follow-up Q&A budget reads this thread as its durable ledger: a
  // partial listing presented as a successful read would silently widen the
  // budget, so a failed page fails the WHOLE read (the budget then denies —
  // fail closed) instead of ending the listing with what was collected.
  const { fetchImpl, seen } = recorder((url) => {
    if (url.searchParams.get("page") === "2") return json({}, 500);
    return json(Array.from({ length: 50 }, (_, i) => ({ id: i, body: "b", created_at: `2026-09-01T00:00:${String(i).padStart(2, "0")}Z`, user: { login: "u" } })));
  });
  const adapter = new ForgejoAdapter({ repo: "o/r", prNumber: "5", baseUrl: "https://git.example", token: "t", fetchImpl });
  const result = await adapter.listPrConversationComments();
  assert.equal(result.ok, false);
  assert.deepEqual(seen.map((s) => s.url), [
    "https://git.example/api/v1/repos/o/r/issues/5/comments?page=1&limit=50",
    "https://git.example/api/v1/repos/o/r/issues/5/comments?page=2&limit=50",
  ]);
});

test("forgejo review threads fetch each integer review's comments; externalChecks reads only the commit status", async () => {
  const { fetchImpl, seen } = recorder((url) => {
    // A server that paginates: the reviews list ends on an empty page 2.
    if (url.pathname.endsWith("/reviews")) {
      return url.searchParams.get("page") === "1" ? json([{ id: 4 }, { id: "x" }, { id: 8 }]) : json([]);
    }
    if (url.pathname.endsWith("/status")) return json({ state: "success", statuses: [{ context: "ci", status: "success" }] });
    return json([]);
  });
  const adapter = new ForgejoAdapter({ repo: "o/r", prNumber: "5", baseUrl: "https://git.example/sub/", token: "t", fetchImpl });
  assert.deepEqual(await adapter.listReviewThreads(), { ok: true, data: [] });
  assert.deepEqual(await adapter.externalChecks("abc"), [{ name: "ci", state: "success", conclusion: "success", origin: "status" }]);
  // The reviews list is read page by page (page 2 is empty, so the listing
  // ends exhausted); the non-integer review id is still skipped.
  assert.deepEqual(seen.map((s) => s.url), [
    "https://git.example/sub/api/v1/repos/o/r/pulls/5/reviews?page=1&limit=50",
    "https://git.example/sub/api/v1/repos/o/r/pulls/5/reviews?page=2&limit=50",
    "https://git.example/sub/api/v1/repos/o/r/pulls/5/reviews/4/comments?page=1&limit=50",
    "https://git.example/sub/api/v1/repos/o/r/pulls/5/reviews/8/comments?page=1&limit=50",
    "https://git.example/sub/api/v1/repos/o/r/commits/abc/status",
  ]);
});

test("#1645: a Forgejo listing with a failed per-review comments read declares itself incomplete", async () => {
  const { fetchImpl } = recorder((url) => {
    // Every list except review 8's comments ends exhausted (an empty page),
    // so the failed comments read is the ONLY reason the listing is
    // incomplete.
    if (url.pathname.endsWith("/reviews")) {
      return url.searchParams.get("page") === "1" ? json([{ id: 4 }, { id: 8 }]) : json([]);
    }
    if (url.pathname.includes("/reviews/8/")) return json({}, 500);
    if (url.pathname.includes("/reviews/4/")) {
      return url.searchParams.get("page") === "1"
        ? json([{ id: 1, body: "kept thread", path: "a.ts", line: 1 }])
        : json([]);
    }
    return json([]);
  });
  const adapter = new ForgejoAdapter({ repo: "o/r", prNumber: "5", baseUrl: "https://git.example", token: "t", fetchImpl });
  const read = await adapter.listReviewThreads();
  assert.equal(read.ok, true, "the read still succeeds like before");
  if (!read.ok) return;
  assert.equal(read.complete, false, "the skipped review's threads were not enumerated");
});

test("#1645: a Forgejo reviews-page failure is an incomplete empty listing, not a proven-empty one", async () => {
  const { fetchImpl } = recorder((url) => (url.pathname.endsWith("/reviews") ? json({}, 502) : json([])));
  const adapter = new ForgejoAdapter({ repo: "o/r", prNumber: "5", baseUrl: "https://git.example", token: "t", fetchImpl });
  assert.deepEqual(await adapter.listReviewThreads(), { ok: true, data: [], complete: false });
});

test("#1645: a Forgejo reviews list spanning two pages is read in full", async () => {
  const { fetchImpl, seen } = recorder((url) => {
    if (url.pathname.endsWith("/reviews")) {
      const page = url.searchParams.get("page");
      if (page === "1") return json([{ id: 4 }]);
      if (page === "2") return json([{ id: 8 }]);
      return json([]);
    }
    if (url.pathname.includes("/reviews/4/comments")) {
      return url.searchParams.get("page") === "1"
        ? json([{ id: 41, path: "a.ts", position: 1, created_at: "2026-09-01T00:00:00Z" }])
        : json([]);
    }
    if (url.pathname.includes("/reviews/8/comments")) {
      return url.searchParams.get("page") === "1"
        ? json([{ id: 81, path: "b.ts", position: 2, created_at: "2026-09-01T00:00:01Z" }])
        : json([]);
    }
    return json([]);
  });
  const adapter = new ForgejoAdapter({ repo: "o/r", prNumber: "5", baseUrl: "https://git.example", token: "t", fetchImpl });
  const read = await adapter.listReviewThreads();
  assert.equal(read.ok, true);
  if (!read.ok) return;
  assert.equal(read.complete, undefined, "a fully enumerated listing asserts completeness");
  const threads = read.data as Array<Record<string, unknown>>;
  assert.deepEqual(threads.map((t) => t.thread_id), ["a.ts:1", "b.ts:2"], "threads from both review pages are present");
  assert.deepEqual(seen.map((s) => s.url), [
    "https://git.example/api/v1/repos/o/r/pulls/5/reviews?page=1&limit=50",
    "https://git.example/api/v1/repos/o/r/pulls/5/reviews?page=2&limit=50",
    "https://git.example/api/v1/repos/o/r/pulls/5/reviews?page=3&limit=50",
    "https://git.example/api/v1/repos/o/r/pulls/5/reviews/4/comments?page=1&limit=50",
    "https://git.example/api/v1/repos/o/r/pulls/5/reviews/4/comments?page=2&limit=50",
    "https://git.example/api/v1/repos/o/r/pulls/5/reviews/8/comments?page=1&limit=50",
    "https://git.example/api/v1/repos/o/r/pulls/5/reviews/8/comments?page=2&limit=50",
  ]);
});

test("#1645: a Forgejo listing whose page read fails mid-way stays a successful but incomplete read", async () => {
  const { fetchImpl, seen } = recorder((url) => {
    if (url.pathname.endsWith("/reviews")) {
      return url.searchParams.get("page") === "2" ? json({}, 500) : json([{ id: 4 }]);
    }
    return json([]);
  });
  const adapter = new ForgejoAdapter({ repo: "o/r", prNumber: "5", baseUrl: "https://git.example", token: "t", fetchImpl });
  const read = await adapter.listReviewThreads();
  assert.equal(read.ok, true, "the read still succeeds like before");
  if (!read.ok) return;
  assert.equal(read.complete, false, "the failed page leaves the listing incomplete");
  assert.deepEqual(seen.map((s) => s.url), [
    "https://git.example/api/v1/repos/o/r/pulls/5/reviews?page=1&limit=50",
    "https://git.example/api/v1/repos/o/r/pulls/5/reviews?page=2&limit=50",
    "https://git.example/api/v1/repos/o/r/pulls/5/reviews/4/comments?page=1&limit=50",
  ]);
});

test("#1645: a Forgejo review's comment list spanning two pages is read in full", async () => {
  const { fetchImpl, seen } = recorder((url) => {
    if (url.pathname.endsWith("/reviews")) {
      return url.searchParams.get("page") === "1" ? json([{ id: 4 }]) : json([]);
    }
    if (url.pathname.includes("/reviews/4/comments")) {
      const page = url.searchParams.get("page");
      if (page === "1") return json([{ id: 41, path: "a.ts", position: 1, created_at: "2026-09-01T00:00:00Z" }]);
      if (page === "2") return json([{ id: 42, path: "b.ts", position: 2, created_at: "2026-09-01T00:00:01Z" }]);
      return json([]);
    }
    return json([]);
  });
  const adapter = new ForgejoAdapter({ repo: "o/r", prNumber: "5", baseUrl: "https://git.example", token: "t", fetchImpl });
  const read = await adapter.listReviewThreads();
  assert.equal(read.ok, true);
  if (!read.ok) return;
  assert.equal(read.complete, undefined, "a fully enumerated comments listing asserts completeness");
  const threads = read.data as Array<Record<string, unknown>>;
  assert.deepEqual(threads.map((t) => t.thread_id), ["a.ts:1", "b.ts:2"], "comments from both pages are grouped into threads");
  assert.deepEqual(seen.map((s) => s.url), [
    "https://git.example/api/v1/repos/o/r/pulls/5/reviews?page=1&limit=50",
    "https://git.example/api/v1/repos/o/r/pulls/5/reviews?page=2&limit=50",
    "https://git.example/api/v1/repos/o/r/pulls/5/reviews/4/comments?page=1&limit=50",
    "https://git.example/api/v1/repos/o/r/pulls/5/reviews/4/comments?page=2&limit=50",
    "https://git.example/api/v1/repos/o/r/pulls/5/reviews/4/comments?page=3&limit=50",
  ]);
});

test("#1645: a Forgejo review's comments read that fails on a later page leaves the listing incomplete", async () => {
  const { fetchImpl } = recorder((url) => {
    if (url.pathname.endsWith("/reviews")) {
      return url.searchParams.get("page") === "1" ? json([{ id: 4 }]) : json([]);
    }
    if (url.pathname.includes("/reviews/4/comments")) {
      return url.searchParams.get("page") === "2"
        ? json({}, 503)
        : json([{ id: 41, path: "a.ts", position: 1 }]);
    }
    return json([]);
  });
  const adapter = new ForgejoAdapter({ repo: "o/r", prNumber: "5", baseUrl: "https://git.example", token: "t", fetchImpl });
  const read = await adapter.listReviewThreads();
  assert.equal(read.ok, true, "the read still succeeds like before");
  if (!read.ok) return;
  assert.equal(read.complete, false, "the skipped comments page leaves the listing incomplete");
});

test("#1645: a Forgejo listing whose x-total-count promises more items than were collected is incomplete", async () => {
  // The listing ends on an EMPTY page (the only proof of exhaustion), so the
  // total-count cross-check is the ONLY thing that can turn this complete
  // read into an incomplete one — a repeat page is not involved.
  const { fetchImpl, seen } = recorder((url) => {
    if (url.pathname.endsWith("/reviews")) {
      return url.searchParams.get("page") === "1"
        ? json([{ id: 4 }], 200, { "x-total-count": "5" })
        : json([]);
    }
    return json([]);
  });
  const adapter = new ForgejoAdapter({ repo: "o/r", prNumber: "5", baseUrl: "https://git.example", token: "t", fetchImpl });
  const read = await adapter.listReviewThreads();
  assert.equal(read.ok, true);
  if (!read.ok) return;
  // The listing ends on an EMPTY page (page 2), so the exhaustion itself is
  // proven — the total-count cross-check is what turns it incomplete.
  assert.deepEqual(seen.map((s) => s.url), [
    "https://git.example/api/v1/repos/o/r/pulls/5/reviews?page=1&limit=50",
    "https://git.example/api/v1/repos/o/r/pulls/5/reviews?page=2&limit=50",
    "https://git.example/api/v1/repos/o/r/pulls/5/reviews/4/comments?page=1&limit=50",
  ]);
  assert.equal(read.complete, false, "the total-count cross-check turns a complete read into an incomplete one");
});

test("#1645: a Forgejo listing whose pages repeat without a total count is incomplete", async () => {
  // The server ignores `page` and repeats the same window. That proves it
  // does NOT paginate — it does NOT prove the collection is exhausted: a
  // server that honors `limit` but ignores `page` returns the same first
  // window forever, and the rest of the collection would be unseen. Without
  // a total count the listing stays incomplete (fail closed).
  const { fetchImpl, seen } = recorder((url) => {
    if (url.pathname.endsWith("/reviews")) return json([{ id: 4 }, { id: 8 }]);
    return json([]);
  });
  const adapter = new ForgejoAdapter({ repo: "o/r", prNumber: "5", baseUrl: "https://git.example", token: "t", fetchImpl });
  const read = await adapter.listReviewThreads();
  assert.equal(read.ok, true);
  if (!read.ok) return;
  assert.equal(read.complete, false, "a repeated page alone never proves exhaustion");
  assert.deepEqual(seen.map((s) => s.url), [
    "https://git.example/api/v1/repos/o/r/pulls/5/reviews?page=1&limit=50",
    "https://git.example/api/v1/repos/o/r/pulls/5/reviews?page=2&limit=50",
    "https://git.example/api/v1/repos/o/r/pulls/5/reviews/4/comments?page=1&limit=50",
    "https://git.example/api/v1/repos/o/r/pulls/5/reviews/8/comments?page=1&limit=50",
  ], "the repeat ends the listing, the rest is still enumerated");
});

test("#1645: a Forgejo listing that hits the page cap is incomplete", async () => {
  // A distinct, non-empty page for every request: neither an empty page nor
  // a repeated page ever ends the listing, so the per-list page cap does.
  const { fetchImpl, seen } = recorder((url) => {
    const page = Number(url.searchParams.get("page") ?? "1");
    if (url.pathname.endsWith("/reviews")) return json([{ id: page }]);
    return json([]);
  });
  const adapter = new ForgejoAdapter({ repo: "o/r", prNumber: "5", baseUrl: "https://git.example", token: "t", fetchImpl });
  const read = await adapter.listReviewThreads();
  assert.equal(read.ok, true);
  if (!read.ok) return;
  assert.equal(read.complete, false, "a capped listing never claims completeness");
  const reviewPages = seen.filter((s) => s.url.includes("/pulls/5/reviews?page="));
  assert.equal(reviewPages.length, 20, "the page cap (20) bounds the reviews list read");
});

test("#1645: a Forgejo listing that exhausts the shared request budget is incomplete and stops requesting", async () => {
  // A distinct, non-empty page for every request: the read keeps asking.
  // The whole read shares ONE page-request budget (200), so the fan-out
  // stays bounded however many reviews the PR has.
  const { fetchImpl, seen } = recorder((url) => {
    const page = Number(url.searchParams.get("page") ?? "1");
    if (url.pathname.endsWith("/reviews")) return json([{ id: page }]);
    return json([{ id: page, path: `f${page}.ts`, position: page }]);
  });
  const adapter = new ForgejoAdapter({ repo: "o/r", prNumber: "5", baseUrl: "https://git.example", token: "t", fetchImpl });
  const read = await adapter.listReviewThreads();
  assert.equal(read.ok, true);
  if (!read.ok) return;
  assert.equal(read.complete, false, "a budget-exhausted enumeration never claims completeness");
  assert.ok(seen.length <= 200, `the shared request budget bounds the read, got ${seen.length} requests`);
  assert.equal(seen.length, 200, "the budget is spent exactly, and no further request is issued");
});

test("forgejo externalChecks: a hung status read is bounded and folds like a failed read", async () => {
  const { fetchImpl, seen } = recorder((_url, init) => hang(init));
  const adapter = new ForgejoAdapter({ repo: "o/r", prNumber: "5", baseUrl: "https://git.example", fetchImpl });
  assert.deepEqual(await adapter.externalChecks("abc", { apiTimeoutSec: "1" }), []);
  assert.ok(seen[0]!.signal?.aborted);
});

test("forgejo reads fail (not empty) when the authorized-integration credential cannot be obtained", async () => {
  const saved = { url: process.env.ACTIONS_ID_TOKEN_REQUEST_URL, token: process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN };
  delete process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  delete process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  try {
    const { fetchImpl, seen } = recorder(() => json([]));
    const adapter = new ForgejoAdapter({
      repo: "o/r", prNumber: "5", baseUrl: "https://git.example",
      token: "static-token", authMethod: "authorized_integration", authorizedIntegrationAudience: "aud", fetchImpl,
    });
    assert.equal((await adapter.listPrFiles()).ok, false);
    assert.equal((await adapter.listReviewThreads()).ok, false);
    assert.equal(seen.length, 0);
  } finally {
    if (saved.url !== undefined) process.env.ACTIONS_ID_TOKEN_REQUEST_URL = saved.url;
    if (saved.token !== undefined) process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = saved.token;
  }
});

test("Forgejo integration reads use OIDC even when a direct caller supplies a token", async () => {
  const saved = { url: process.env.ACTIONS_ID_TOKEN_REQUEST_URL, token: process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN };
  process.env.ACTIONS_ID_TOKEN_REQUEST_URL = "https://oidc.example/token?job=1";
  process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = "runner-oidc";
  try {
    const { fetchImpl, seen } = recorder((url) => json(url.origin === "https://oidc.example" ? { value: "integration-jwt" } : []));
    const adapter = new ForgejoAdapter({
      repo: "o/r", prNumber: "5", baseUrl: "https://git.example",
      token: "static-token", authMethod: "authorized_integration", authorizedIntegrationAudience: "aud", fetchImpl,
    });
    assert.equal((await adapter.listPrFiles()).ok, true);
    assert.deepEqual(seen.map(({ auth }) => auth), ["bearer runner-oidc", "Bearer integration-jwt"]);
  } finally {
    if (saved.url === undefined) delete process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
    else process.env.ACTIONS_ID_TOKEN_REQUEST_URL = saved.url;
    if (saved.token === undefined) delete process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
    else process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = saved.token;
  }
});

test("an explicit Forgejo token method ignores a configured OIDC audience", async () => {
  const { fetchImpl, seen } = recorder(() => json([]));
  const adapter = new ForgejoAdapter({
    repo: "o/r", prNumber: "5", baseUrl: "https://git.example",
    token: "pat", authMethod: "token", authorizedIntegrationAudience: "aud", fetchImpl,
  });
  assert.equal((await adapter.listPrFiles()).ok, true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.auth, "token pat");
});

test("forgejo ghApi joins the translated /api/v1 path to the bare base exactly once", async () => {
  const { fetchImpl, seen } = recorder(() => json({ number: 1 }));
  const adapter = new ForgejoAdapter({ repo: "o/r", prNumber: "5", baseUrl: "https://git.example", token: "t", fetchImpl });
  assert.deepEqual(await adapter.ghApi("repos/o/r/pulls/5"), { data: { number: 1 } });
  assert.equal(seen[0]!.url, "https://git.example/api/v1/repos/o/r/pulls/5");
});

test("forgejo ghApi honors the per-call timeout override (#1210)", async () => {
  // Mirror of the GitHub adapter test: the native tool loop's per-call bound
  // must reach requestText through the async (JWT-exchanging) options path.
  const adapter = new ForgejoAdapter({
    repo: "o/r",
    prNumber: "5",
    baseUrl: "https://git.example",
    token: "t",
    timeoutMs: 90_000,
    fetchImpl: ((_input: string | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      // Mirror the event-loop hold a real fetch socket provides: the transport's
      // AbortSignal.timeout timer is unref'd, so without a ref'd handle the
      // Node 22 runner drains the loop and cancels the test before the override fires.
      const keepAlive = setTimeout(() => reject(new Error("keep-alive expired")), 30_000);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(keepAlive);
        reject(new Error("aborted"));
      });
    })) as FetchLike,
  });
  const startedAt = Date.now();
  const result = await adapter.ghApi("repos/o/r/pulls/5", { timeoutMs: 20 });
  assert.match(String(result.error), /Platform request failed/);
  assert.ok(Date.now() - startedAt < 10_000, "the per-call override bound fired, not the adapter default");
});

// ── Enrichment clients ──────────────────────────────────────────────────

test("github enrichment is pinned to api.github.com and only serves the linked-source endpoint shapes", async () => {
  const { fetchImpl, seen } = recorder(() => json({ tag_name: "v1" }));
  const client = new GitHubEnrichClient({ token: "Bearer t", fetchImpl });
  assert.deepEqual(await client.release("up/lib", "v1"), { tag_name: "v1" });
  await client.tags("up/lib");
  await client.compare("up/lib", "v1...v2");
  const image = await new GitHubEnrichClient({ fetchImpl }).imageCompare("up/lib", "aaa", "bbb");
  assert.equal(image.ok, true);
  assert.deepEqual(seen.map((s) => [s.url, s.auth]), [
    ["https://api.github.com/repos/up/lib/releases/tags/v1", "Bearer t"],
    ["https://api.github.com/repos/up/lib/tags?per_page=50", "Bearer t"],
    ["https://api.github.com/repos/up/lib/compare/v1...v2", "Bearer t"],
    ["https://api.github.com/repos/up/lib/compare/aaa...bbb", undefined],
  ]);
  for (const bad of [
    "repos/up/lib/releases/tags/../../../user",
    "repos/up/lib/releases/tags/v1?per_page=1",
    "repos/up/lib/releases/tags/v1#x",
    "repos/up/lib/contents/.env",
    "user",
    "repos/up/lib/tags",
  ]) {
    assert.equal(validEnrichEndpoint(bad), false, bad);
    assert.equal(await client.get(bad), null, bad);
  }
  assert.equal(seen.length, 4, "rejected endpoints never reach the network");
  assert.equal(validEnrichEndpoint("repos/up/lib/releases/tags/app/v1.2.3+build"), true);
});

test("forgejo enrichment attaches the credential only for the configured host", async () => {
  const { fetchImpl, seen } = recorder(() => json({ tag_name: "v1", created_at: "2026-01-01T00:00:00Z", url: "u" }));
  const client = new ForgejoEnrichClient({
    configuredApiUrl: "https://Git.Example/",
    configuredAuthorization: async () => "token t",
    fetchImpl,
  });
  assert.deepEqual(await client.release("git.example", "up/lib", "v1 beta/2"), {
    tag_name: "v1", name: "", published_at: "2026-01-01T00:00:00Z", html_url: "u", body: "",
  });
  await client.compare("codeberg.org", "ext/lib", "a...b");
  assert.equal(await client.release("evil.example/@x", "up/lib", "v1"), null);
  assert.equal(await client.release("git.example", "up/lib/../../x", "v1"), null);
  assert.deepEqual(seen.map((s) => [s.url, s.auth]), [
    ["https://git.example/api/v1/repos/up/lib/releases/tags/v1%20beta%2F2", "token t"],
    ["https://codeberg.org/api/v1/repos/ext/lib/compare/a...b", undefined],
  ]);
});

test("ForgejoAdapter.enrichClient reuses the adapter credential for its own host only", async () => {
  const { fetchImpl, seen } = recorder(() => json({ total_commits: 0 }));
  const adapter = new ForgejoAdapter({ repo: "o/r", prNumber: "5", baseUrl: "https://git.example", token: "t", fetchImpl });
  const client = adapter.enrichClient();
  await client.compare("git.example", "a/b", "x...y");
  await client.compare("other.example", "a/b", "x...y");
  assert.deepEqual(seen.map((s) => s.auth), ["token t", undefined]);
});

// ── Dot-segment repo refs (#706 review: path normalization before the origin check) ──

const DOT_REFS = ["a/..", "../x", "./x", "a/.", "../..", "./.", "a/../b", "a/b/..", ".."];

test("the shared repo-ref validator rejects dot-only segments and extra segments", () => {
  for (const bad of DOT_REFS) assert.equal(parseRepoRef(bad), null, bad);
  assert.deepEqual(parseRepoRef("o.x/r..y"), { owner: "o.x", name: "r..y" });
  assert.deepEqual(parseRepoRef(".github/.dotfiles"), { owner: ".github", name: ".dotfiles" });
});

test("SHA_RE pins the lexical sha rule: charset yes, dot-only no", () => {
  for (const good of [
    "abc1234",
    "AbCdEf",
    "0f9e8d7c6b5a4938271605f4e3d2c1b0a9876543",
    "a".repeat(64),
    "1.2.3",
    ".abc",
    "a.",
    "-dash",
    "_underscore",
  ]) assert.equal(SHA_RE.test(good), true, `charset member must be accepted: ${JSON.stringify(good)}`);
  for (const bad of [
    "",
    ".",
    "..",
    "...",
    "a/b",
    "../x",
    "a b",
    "a\tb",
    "a%2e",
    "%2e%2e",
    "sha;rm",
    "a\nb",
    "abc\n",
  ]) assert.equal(SHA_RE.test(bad), false, `must be refused before reaching a URL: ${JSON.stringify(bad)}`);
});

test("SHA_RE refusals cover the dot segments a URL path would rewrite", () => {
  // "." and ".." are the rewrite holes the rule exists for: URL normalization
  // silently drops or resolves them before any origin/prefix check runs.
  assert.equal(SHA_RE.test("."), false);
  assert.notEqual(new URL("https://api.example/repos/o/r/commits/./status").pathname, "/repos/o/r/commits/./status");
  assert.equal(SHA_RE.test(".."), false);
  assert.equal(new URL("https://api.example/repos/o/r/commits/../status").pathname, "/repos/o/r/status", "dot-dot escapes the commit scope");
  // "..." survives normalization unchanged but is refused anyway: dot-only values are outside the lexical contract.
  assert.equal(SHA_RE.test("..."), false);
  for (const sha of ["abc1234", "1.2.3", ".abc"]) {
    assert.equal(SHA_RE.test(sha), true, sha);
    assert.equal(new URL(`https://api.example/repos/o/r/commits/${sha}/status`).pathname, `/repos/o/r/commits/${sha}/status`, `${sha} must survive URL normalization unchanged`);
  }
});

test("repoScopedUrl refuses a URL whose normalized path leaves the intended prefix", () => {
  assert.equal(repoScopedUrl("https://api.github.com", "o/r", "/issues/", "3"), "https://api.github.com/repos/o/r/issues/3");
  assert.equal(repoScopedUrl("https://api.github.com", "o/r", "/issues/", "../../x/y/issues/3"), null);
  assert.equal(repoScopedUrl("https://api.github.com", "o/r", "/releases/tags/", ".."), null);
  assert.equal(repoScopedUrl("https://api.github.com", "o/r", "/pulls/", "%2e%2e/%2e%2e/%2e%2e/user"), null);
  assert.equal(repoScopedUrl("https://git.example/sub", "o/r", "/pulls/", "7/files"), "https://git.example/sub/repos/o/r/pulls/7/files");
  for (const bad of DOT_REFS) assert.equal(repoScopedUrl("https://api.github.com", bad, "/issues/", "3"), null, bad);
});

test("github reads make ZERO requests for a dot-segment repo ref", async () => {
  const { fetchImpl, seen } = recorder(() => json({}));
  for (const bad of DOT_REFS) {
    const own = new GitHubAdapter({ repo: "o/r", prNumber: "7", token: "Bearer t", fetchImpl });
    assert.equal((await own.getIssue(bad, "3")).ok, false, bad);
    const adapter = new GitHubAdapter({ repo: bad, prNumber: "7", token: "Bearer t", fetchImpl });
    assert.equal(await adapter.getPr(), null, bad);
    assert.equal(await adapter.getPrDiff(), "", bad);
    assert.deepEqual(await adapter.listIssueComments(), [], bad);
    assert.deepEqual(await adapter.listPrReviews(), [], bad);
    assert.equal((await adapter.listPrFiles()).ok, false, bad);
    assert.equal((await adapter.listPrConversationComments()).ok, false, bad);
    assert.equal((await adapter.listReviewThreads()).ok, false, bad);
    assert.equal((await adapter.listPrReviewsPaginated()).ok, false, bad);
    assert.equal(await adapter.externalChecks("abc"), null, bad);
  }
  assert.equal(seen.length, 0);
});

test("forgejo reads make ZERO requests for a dot-segment repo ref", async () => {
  const { fetchImpl, seen } = recorder(() => json({}));
  for (const bad of DOT_REFS) {
    const own = new ForgejoAdapter({ repo: "o/r", prNumber: "5", baseUrl: "https://git.example", token: "t", fetchImpl });
    assert.equal((await own.getIssue(bad, "3")).ok, false, bad);
    const adapter = new ForgejoAdapter({ repo: bad, prNumber: "5", baseUrl: "https://git.example", token: "t", fetchImpl });
    assert.equal((await adapter.listPrFiles()).ok, false, bad);
    assert.equal((await adapter.listPrConversationComments()).ok, false, bad);
    assert.equal((await adapter.listReviewThreads()).ok, false, bad);
    assert.equal((await adapter.listPrReviewsPaginated()).ok, false, bad);
    assert.deepEqual(await adapter.externalChecks("abc"), [], bad);
    await assert.rejects(adapter.getPr(), /Invalid repo full name/);
    await assert.rejects(adapter.getPrDiff(), /Invalid repo full name/);
    await assert.rejects(adapter.listIssueComments(), /Invalid repo full name/);
    await assert.rejects(adapter.listPrReviews(), /Invalid repo full name/);
    await assert.rejects(adapter.repoPermission(), /Invalid repo full name/);
  }
  assert.equal(seen.length, 0);
});

// ── #1131: a capped diff read must fail visibly, never degrade to "" ──────

test("getPrDiff rethrows a too-large capped read instead of returning an empty diff", async () => {
  // An oversized diff degrading to "" would fingerprint as empty-diff and
  // silently skip every later push on the PR, so the transport's too-large
  // error must propagate out of the adapters' lenient catch. One 8 MiB
  // buffer enqueued five times shares its memory while totalling 40 MiB —
  // past the 32 MiB default cap.
  const chunk = new Uint8Array(8 * 1024 * 1024).fill(0x21);
  const oversized = () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < 5; i++) controller.enqueue(chunk);
          controller.close();
        },
      }),
      { status: 200 },
    );

  const gh = new GitHubAdapter({
    repo: "o/r",
    prNumber: "7",
    token: "Bearer t",
    fetchImpl: async () => oversized(),
  });
  await assert.rejects(
    gh.getPrDiff(),
    (e: unknown) => e instanceof PlatformRequestError && e.kind === "too-large",
  );

  const forgejo = new ForgejoAdapter({
    repo: "o/r",
    prNumber: "7",
    baseUrl: "https://git.example/",
    token: "t",
    fetchImpl: async () => oversized(),
  });
  await assert.rejects(
    forgejo.getPrDiff(),
    (e: unknown) => e instanceof PlatformRequestError && e.kind === "too-large",
  );

  // Other request failures keep the pre-existing lenient "" behavior.
  const transient = new GitHubAdapter({
    repo: "o/r",
    prNumber: "7",
    fetchImpl: () => {
      throw new TypeError("ECONNRESET");
    },
  });
  assert.equal(await transient.getPrDiff(), "");
});

// ── #970: forge-authenticated provenance ─────────────────────────────────

test("#970: GitHub managed reads carry the forge-reported author login", async () => {
  const { fetchImpl } = recorder((url) => {
    if (url.pathname.endsWith("/comments")) {
      return json([{ id: 1, body: "<!-- ai-pr-reviewer -->", created_at: "2024-01-01T00:00:00Z", updated_at: "2024-01-02T00:00:00Z", user: { login: "pr-reviewer[bot]" } }]);
    }
    return json([{ id: 2, body: "<!-- ai-pr-reviewer -->", submitted_at: "2024-01-02T00:00:00Z", user: { login: "pr-reviewer[bot]" } }]);
  });
  const adapter = new GitHubAdapter({ repo: "o/r", prNumber: "7", token: "Bearer t", fetchImpl });
  const comments = await adapter.listIssueComments();
  assert.equal(comments[0]?.author, "pr-reviewer[bot]");
  assert.equal(comments[0]?.body, "<!-- ai-pr-reviewer -->");
  const reviews = await adapter.listPrReviews();
  assert.equal(reviews[0]?.author, "pr-reviewer[bot]");
  // A body with no usable user object is unproven, never a fabricated author.
  const { fetchImpl: bare } = recorder(() => json([{ id: 3, body: "x" }]));
  assert.equal((await new GitHubAdapter({ repo: "o/r", prNumber: "7", token: "Bearer t", fetchImpl: bare }).listIssueComments())[0]?.author, undefined);
  // GitHub returns `user: null` for a deleted author — still unproven.
  const { fetchImpl: deleted } = recorder(() => json([{ id: 4, body: "x", user: null }]));
  assert.equal((await new GitHubAdapter({ repo: "o/r", prNumber: "7", token: "Bearer t", fetchImpl: deleted }).listIssueComments())[0]?.author, undefined);
});

test("#970: GitHub authenticatedIdentity uses GraphQL viewer (installation-token safe) with a REST /user fallback", async () => {
  // GraphQL `viewer` answers for installation tokens, GITHUB_TOKEN, and PATs;
  // REST GET /user 403s for installation tokens, so it must be tried second.
  const gql = recorder((url) => url.pathname === "/graphql"
    ? json({ data: { viewer: { login: "its-saffron[bot]" } } })
    : json({ message: "Resource not accessible by integration" }, 403));
  const adapter = new GitHubAdapter({ repo: "o/r", prNumber: "7", token: "Bearer t", fetchImpl: gql.fetchImpl });
  assert.equal(await adapter.authenticatedIdentity(), "its-saffron[bot]");
  assert.ok(gql.seen[0]?.url.endsWith("/graphql"));
  assert.equal(gql.seen.length, 1, "no REST /user call is needed when GraphQL answers");

  // REST /user fallback for credentials where GraphQL is unavailable.
  const rest = recorder((url) => url.pathname === "/graphql"
    ? json({ errors: [{ message: "GraphQL not available" }] })
    : json({ login: "joryirving", type: "User" }));
  const fallback = new GitHubAdapter({ repo: "o/r", prNumber: "7", token: "Bearer t", fetchImpl: rest.fetchImpl });
  assert.equal(await fallback.authenticatedIdentity(), "joryirving");
  assert.ok(rest.seen.some((entry) => entry.url.endsWith("/user")));

  // No token: nothing to authenticate as.
  assert.equal(await new GitHubAdapter({ repo: "o/r", prNumber: "7", fetchImpl: gql.fetchImpl }).authenticatedIdentity(), null);
  // Transport failure on both.
  const failing = new GitHubAdapter({ repo: "o/r", prNumber: "7", token: "Bearer t", fetchImpl: (async () => { throw new Error("boom"); }) as never });
  assert.equal(await failing.authenticatedIdentity(), null);
  // GraphQL 200 without a viewer; REST 200 without a usable login.
  const unusable = new GitHubAdapter({
    repo: "o/r", prNumber: "7", token: "Bearer t",
    fetchImpl: recorder((url) => url.pathname === "/graphql" ? json({ data: {} }) : json({ id: 1 })).fetchImpl,
  });
  assert.equal(await unusable.authenticatedIdentity(), null);
  // An explicit `viewer: null` falls through to REST, which then decides.
  const nullViewer = new GitHubAdapter({
    repo: "o/r", prNumber: "7", token: "Bearer t",
    fetchImpl: recorder((url) => url.pathname === "/graphql" ? json({ data: { viewer: null } }) : json({ login: "fallback-user" })).fetchImpl,
  });
  assert.equal(await nullViewer.authenticatedIdentity(), "fallback-user");
  // Both sources reject.
  const denied = new GitHubAdapter({ repo: "o/r", prNumber: "7", token: "Bearer t", fetchImpl: recorder(() => json({ message: "Bad credentials" }, 401)).fetchImpl });
  assert.equal(await denied.authenticatedIdentity(), null);
});

test("#970: Forgejo managed reads carry the author login and authenticatedIdentity resolves /user", async () => {
  const { fetchImpl, seen } = recorder((url) => {
    if (url.pathname.endsWith("/user")) return json({ login: "pr-reviewer" });
    if (url.pathname.endsWith("/reviews")) return json([{ id: 2, body: "<!-- ai-pr-reviewer -->", user: { login: "pr-reviewer" } }]);
    return json([{ id: 1, body: "<!-- ai-pr-reviewer -->", created_at: "2024-01-01T00:00:00Z", user: { login: "pr-reviewer" } }]);
  });
  const adapter = new ForgejoAdapter({ repo: "o/r", prNumber: "5", baseUrl: "https://git.example", token: "t", fetchImpl });
  assert.equal((await adapter.listIssueComments())[0]?.author, "pr-reviewer");
  assert.equal((await adapter.listPrReviews())[0]?.author, "pr-reviewer");
  assert.equal(await adapter.authenticatedIdentity(), "pr-reviewer");
  assert.ok(seen.some((entry) => entry.url.endsWith("/api/v1/user")));
});

test("enrichment clients make ZERO requests for a dot-segment repo ref or ref tail", async () => {
  const { fetchImpl, seen } = recorder(() => json({}));
  const github = new GitHubEnrichClient({ token: "Bearer t", fetchImpl });
  const forgejo = new ForgejoEnrichClient({ configuredApiUrl: "https://git.example", configuredAuthorization: async () => "token t", fetchImpl });
  for (const bad of DOT_REFS) {
    assert.equal(await github.release(bad, "v1"), null, bad);
    assert.equal(await github.tags(bad), null, bad);
    assert.equal(await github.compare(bad, "a...b"), null, bad);
    assert.equal((await github.imageCompare(bad, "a", "b")).ok, false, bad);
    assert.equal(await github.get(`repos/${bad}/releases/tags/v1`), null, bad);
    assert.equal(await forgejo.release("git.example", bad, "v1"), null, bad);
    assert.equal(await forgejo.compare("git.example", bad, "a...b"), null, bad);
  }
  assert.equal(await forgejo.release("git.example", "o/r", ".."), null);
  assert.equal(await forgejo.release("git.example", "o/r", "."), null);
  assert.equal(await forgejo.compare("git.example", "o/r", ".."), null);
  assert.equal(await github.release("o/r", ".."), null);
  assert.equal(await github.compare("o/r", "../../../user"), null);
  assert.equal(seen.length, 0);
});

test("enrichClient on a path-prefixed instance authenticates its real host (and port) only", async () => {
  const { fetchImpl, seen } = recorder(() => json({ total_commits: 0 }));
  const adapter = new ForgejoAdapter({ repo: "o/r", prNumber: "5", baseUrl: "https://git.example/sub/", token: "t", fetchImpl });
  const client = adapter.enrichClient();
  await client.compare("git.example", "a/b", "x...y");
  await client.compare("GIT.EXAMPLE:443", "a/b", "x...y");
  await client.compare("git.example:8443", "a/b", "x...y");
  await client.compare("other.example", "a/b", "x...y");
  assert.deepEqual(seen.map((s) => [s.url, s.auth]), [
    ["https://git.example/api/v1/repos/a/b/compare/x...y", "token t"],
    ["https://git.example/api/v1/repos/a/b/compare/x...y", "token t"],
    ["https://git.example:8443/api/v1/repos/a/b/compare/x...y", undefined],
    ["https://other.example/api/v1/repos/a/b/compare/x...y", undefined],
  ]);
  const ported = new ForgejoEnrichClient({ configuredApiUrl: "https://git.example:8443/forgejo", configuredAuthorization: async () => "token p", fetchImpl });
  await ported.compare("git.example:8443", "a/b", "x...y");
  await ported.compare("git.example", "a/b", "x...y");
  assert.deepEqual(seen.slice(4).map((s) => s.auth), ["token p", undefined]);
});

// ── Semantic fixture adapter ────────────────────────────────────────────

test("semantic fixture mode requires both SEMANTIC_FIXTURE_MODE=true and a directory", () => {
  assert.equal(semanticFixtureDir({ SEMANTIC_FIXTURE_MODE: "true", SEMANTIC_FIXTURE_DIR: "/x" }), "/x");
  assert.equal(semanticFixtureDir({ SEMANTIC_FIXTURE_MODE: "true" }), null);
  assert.equal(semanticFixtureDir({ SEMANTIC_FIXTURE_MODE: "TRUE", SEMANTIC_FIXTURE_DIR: "/x" }), null);
  assert.equal(semanticFixtureDir({ SEMANTIC_FIXTURE_DIR: "/x" }), null);
});

test("semantic fixture adapter serves .semantic-fixture files and empty stubs, and never reaches the network", async () => {
  const dir = mkdtempSync(join(tmpdir(), "semantic-"));
  try {
    mkdirSync(join(dir, ".semantic-fixture"));
    writeFileSync(join(dir, ".semantic-fixture", "pr.json"), JSON.stringify({ number: 7 }));
    writeFileSync(join(dir, ".semantic-fixture", "diff"), "diff --git a/x b/x\n");
    writeFileSync(join(dir, ".semantic-fixture", "files.json"), JSON.stringify([{ filename: "x" }]));
    const adapter = new SemanticFixtureAdapter({ dir });
    assert.deepEqual(await adapter.getPr(), { number: 7 });
    assert.equal(await adapter.getPrDiff(), "diff --git a/x b/x\n");
    assert.deepEqual(await adapter.listPrFiles(), { ok: true, data: [{ filename: "x" }] });
    assert.deepEqual(await adapter.getIssue("o/r", "12"), { ok: true, data: { number: 12, title: "", state: "open", html_url: "", labels: [], body: "" } });
    writeFileSync(join(dir, ".semantic-fixture", "issues.json"), JSON.stringify({ "o/r#12": { number: 12, body: "fixture issue" } }));
    assert.deepEqual(await adapter.getIssue("o/r", "12"), { ok: true, data: { number: 12, body: "fixture issue" } });
    assert.deepEqual(await adapter.getIssue("other/r", "12"), { ok: true, data: { number: 12, title: "", state: "open", html_url: "", labels: [], body: "" } });
    assert.deepEqual(await adapter.listPrConversationComments(), { ok: true, data: [] });
    assert.deepEqual(await adapter.listReviewThreads(), { ok: true, data: [] });
    assert.deepEqual(await adapter.listPrReviewsPaginated(), { ok: true, data: [] });
    assert.deepEqual(await adapter.externalChecks("abc"), []);
    assert.equal(await adapter.repoPermission(), "unknown");
    assert.match((await adapter.ghApi("repos/o/r/pulls/7")).error ?? "", /semantic fixture mode/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildPlatformReadAdapter: fixture env wins with an offline adapter; without it a real adapter is built", async () => {
  const dir = mkdtempSync(join(tmpdir(), "semantic-"));
  try {
    mkdirSync(join(dir, ".semantic-fixture"));
    writeFileSync(join(dir, ".semantic-fixture", "pr.json"), JSON.stringify({ number: 9 }));
    const fixture = buildPlatformReadAdapter({
      REPO: "o/r", PR_NUMBER: "9", PLATFORM: "github", GH_TOKEN: "t",
      SEMANTIC_FIXTURE_MODE: "true", SEMANTIC_FIXTURE_DIR: dir,
    });
    assert.ok(fixture instanceof SemanticFixtureAdapter);
    assert.deepEqual(await fixture.getPr(), { number: 9 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const real = buildPlatformReadAdapter({ REPO: "o/r", PR_NUMBER: "9", PLATFORM: "github", GH_TOKEN: "t" });
  assert.ok(!(real instanceof SemanticFixtureAdapter));
  assert.ok(real instanceof GitHubAdapter);
});

// ── Normalization helpers ───────────────────────────────────────────────

test("helpers: code-point ordering, Python str/quote, pr-files projection", () => {
  assert.ok(compareCodePoints("￿", "\u{1F600}") < 0, "astral sorts after U+FFFF like jq/Python");
  assert.equal(pyStr(null), "None");
  assert.equal(pyStr(true), "True");
  assert.equal(pyStr(1.5), "1.5");
  assert.equal(pyStr(1e-7), "1e-07");
  assert.equal(pyStr(0.0001), "0.0001");
  assert.equal(pyStr(123.25), "123.25");
  assert.equal(pyQuote("v1.0+b/é~_-"), "v1.0%2Bb%2F%C3%A9~_-");
  assert.equal(projectPrFiles([{ filename: "a", extra: 1 }], 101), '[{"filename":"a","status":null,"additions":null,"deletions":null,"changes":null,"previous_filename":null},{"note":"file list truncated to first 100 of 101 changed files"}]\n');
  assert.equal(jqCompact(["\u007f"]), '["\\u007f"]');
});

test("enrich endpoints: percent-encoded dot segments in the ref tail are rejected; encoded slashes in real tags pass", () => {
  assert.equal(validEnrichEndpoint("repos/up/lib/releases/tags/..%2F..%2Fvictim%2Freleases%2Ftags%2Fv1"), false);
  assert.equal(validEnrichEndpoint("repos/up/lib/releases/tags/%2E%2E%2Fx"), false);
  assert.equal(validEnrichEndpoint("repos/up/lib/compare/a...b%2F..%2Fc"), false);
  assert.equal(validEnrichEndpoint("repos/up/lib/releases/tags/%E0%A4%A"), false);
  assert.equal(validEnrichEndpoint("repos/up/lib/releases/tags/release%2Fv1.2.3"), true);
  assert.equal(validEnrichEndpoint("repos/up/lib/compare/v1.0.0...v1.1.0"), true);
});

test("enrich: a hostile encoded tag makes no request", async () => {
  let calls = 0;
  const fetchImpl: FetchLike = async () => { calls += 1; return new Response("{}", { status: 200 }); };
  const client = new GitHubEnrichClient({ token: "Bearer t", fetchImpl });
  assert.equal(await client.get("repos/up/lib/releases/tags/..%2F..%2Fvictim%2Freleases%2Ftags%2Fv1"), null);
  assert.equal(calls, 0);
});

test("ciAttemptTimeoutMs: 0 means no per-attempt limit, like curl --max-time 0", () => {
  assert.equal(ciAttemptTimeoutMs({ apiTimeoutSec: "0" }), undefined);
  assert.equal(ciAttemptTimeoutMs({ apiTimeoutSec: "0", ciTimeoutSec: "7" }), 7_000);
  const now = () => 1_000_000_000;
  assert.equal(ciAttemptTimeoutMs({ apiTimeoutSec: "0", deadlineEpoch: String(1_000_000 + 4), now }), 4_000);
  assert.equal(ciAttemptTimeoutMs({ apiTimeoutSec: "0", deadlineEpoch: "1", now }), null);
});

test("forgejo enrich: encoded traversal tags and specs make no request", async () => {
  let calls = 0;
  const fetchImpl: FetchLike = async () => { calls += 1; return new Response("{}", { status: 200 }); };
  const client = new ForgejoEnrichClient({ fetchImpl, configuredApiUrl: "https://git.example", configuredAuthorization: async () => "token t" });
  // Raw tags are quote()d, so '/' becomes %2F and would slip past a plain
  // segment check; the decoded form is checked. (A tag that is itself
  // "%2F"-text is double-encoded and stays literal after one decode.)
  for (const tag of ["../../../x", "a/../../b", "..", "./x"]) {
    assert.equal(await client.release("git.example", "up/lib", tag), null, tag);
  }
  assert.equal(await client.compare("git.example", "up/lib", "../../x...main"), null);
  assert.equal(calls, 0);
  assert.notEqual(await client.release("git.example", "up/lib", "release/v1.2.3"), undefined);
  assert.equal(calls, 1);
});

// ── #812: the atomic body-revision seam ─────────────────────────────────

test("github getPrBodyRevision returns body and lastEditedAt from ONE GraphQL document", async () => {
  const { fetchImpl, seen } = recorder(() => json({ data: { repository: { pullRequest: { body: "BODY A", lastEditedAt: "2026-09-28T10:00:00Z" } } } }));
  const adapter = new GitHubAdapter({ repo: "o/r", prNumber: "1", fetchImpl });
  assert.deepEqual(await adapter.getPrBodyRevision(), { body: "BODY A", editedAt: "2026-09-28T10:00:00Z" });
  assert.equal(seen[0]!.url, "https://api.github.com/graphql");
  const sent = JSON.parse(seen[0]!.body!) as { query: string };
  assert.equal(sent.query, GITHUB_PR_BODY_REVISION_QUERY);
  assert.ok(sent.query.includes("body lastEditedAt"), "body and edit instant share one document");

  // Never edited: lastEditedAt is null, the body still is the snapshot.
  const unedited = recorder(() => json({ data: { repository: { pullRequest: { body: "BODY A", lastEditedAt: null } } } }));
  assert.deepEqual(await new GitHubAdapter({ repo: "o/r", prNumber: "1", fetchImpl: unedited.fetchImpl }).getPrBodyRevision(), { body: "BODY A", editedAt: null });

  // A payload without a usable body is not a snapshot: null, never a guess.
  const bodiless = recorder(() => json({ data: { repository: { pullRequest: { lastEditedAt: "2026-09-28T10:00:00Z" } } } }));
  assert.equal(await new GitHubAdapter({ repo: "o/r", prNumber: "1", fetchImpl: bodiless.fetchImpl }).getPrBodyRevision(), null);

  // GraphQL errors and transport failures stay fail-soft: null, no snapshot.
  const errored = recorder(() => json({ data: null, errors: [{ message: "nope" }] }));
  assert.equal(await new GitHubAdapter({ repo: "o/r", prNumber: "1", fetchImpl: errored.fetchImpl }).getPrBodyRevision(), null);
  const failing = recorder(() => { throw new Error("down"); });
  assert.equal(await new GitHubAdapter({ repo: "o/r", prNumber: "1", fetchImpl: failing.fetchImpl }).getPrBodyRevision(), null);
});

test("a resolved tangled platform builds the Tangled read adapter before fixture interception (#585)", () => {
  // Same ordering as the v2 shell seam's tangled guard: the Tangled branch
  // runs before the fixture seam, so a resolved Tangled run never falls back
  // into the fixture path (or any github/forgejo adapter) — it gets the
  // read-only TangledAdapter. Tangled addresses repos by DID, not owner/repo,
  // so the env carries no REPO/PR_NUMBER.
  const dir = mkdtempSync(join(tmpdir(), "semantic-"));
  try {
    mkdirSync(join(dir, ".semantic-fixture"));
    writeFileSync(join(dir, ".semantic-fixture", "pr.json"), "{}");
    const env: Record<string, string> = {
      PLATFORM: "tangled", TANGLED_REPO_DID: "did:plc:repo",
      SEMANTIC_FIXTURE_MODE: "true", SEMANTIC_FIXTURE_DIR: dir,
    };
    assert.ok(buildPlatformReadAdapter(env) instanceof TangledAdapter);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── #1027: the publish-side issue-comment completeness signal ──────────────

test("github publish issue-comment enumeration reports completeness (#1027)", async () => {
  const publish = (fetchImpl: FetchLike) => new GitHubPublishApi({ repo: "o/r", prNumber: "9", token: "Bearer t", fetchImpl });
  const comment = (id: number) => ({ id, body: `c${id}` });
  const page = (from: number, count: number) => Array.from({ length: count }, (_, index) => comment(from + index));
  const nextHeader = (url: string) => ({ link: `<${url}>; rel="next", <${url}>; rel="last"` });
  const firstPage = "https://api.github.com/repos/o/r/issues/9/comments?per_page=100";

  // Following the Link targets to their end proves the enumeration finished:
  // a full first page carrying a next target, then a last page without one.
  const complete = recorder((url) => (url.searchParams.get("page") === null
    ? json(page(0, 100), 200, nextHeader(`${firstPage}&page=2`))
    : json([comment(100)])));
  const proven = await publish(complete.fetchImpl).listIssueCommentsResult();
  assert.equal(proven.complete, true);
  assert.equal(proven.comments.length, 101);

  // #1121: the absence of a next target is the proof of the end — a final
  // page that happens to be exactly full still completes.
  const exactEnd = recorder(() => json(page(0, 100)));
  const exact = await publish(exactEnd.fetchImpl).listIssueCommentsResult();
  assert.equal(exact.complete, true);
  assert.equal(exact.comments.length, 100);
  assert.equal(exactEnd.seen.length, 1);

  // The next page fails: the accumulated comments still come back, but
  // completeness is explicitly false — a newer comment may live on the page
  // that failed, which is what makes the old untyped list unsafe to read.
  const truncated = recorder((url) => (url.searchParams.get("page") === null
    ? json(page(0, 100), 200, nextHeader(`${firstPage}&page=2`))
    : json({ message: "boom" }, 502)));
  const incomplete = await publish(truncated.fetchImpl).listIssueCommentsResult();
  assert.equal(incomplete.complete, false);
  assert.equal(incomplete.comments.length, 100);
  // The untyped read keeps its exact behavior: the same accumulated list.
  assert.deepEqual(await publish(truncated.fetchImpl).listIssueComments(), incomplete.comments);

  // A THROWN next-page request is the other truncation shape and must report
  // the same thing — the boundary input is the transport failure itself, not
  // a synthesized empty page.
  const throwing = recorder((url) => {
    if (url.searchParams.get("page") === "2") throw new Error("page two unavailable");
    return json(page(0, 100), 200, nextHeader(`${firstPage}&page=2`));
  });
  const thrown = await publish(throwing.fetchImpl).listIssueCommentsResult();
  assert.equal(thrown.complete, false);
  assert.equal(thrown.comments.length, 100);
  assert.equal(throwing.seen.length, 2);

  // A non-array page is unusable, not a completed empty enumeration.
  const malformed = recorder(() => json({ message: "not a list" }));
  const bad = await publish(malformed.fetchImpl).listIssueCommentsResult();
  assert.equal(bad.complete, false);
  assert.deepEqual(bad.comments, []);

  // #1121/#252: on THIS consumer the Link target is itself untrusted input
  // (the precheck adapter pins its own version of these boundary tokens).
  // A cross-origin next target never receives the token — the origin-bound
  // transport refuses before fetching — and degrades the read to incomplete
  // without ever requesting the hostile URL.
  const crossOrigin = recorder((url) => (url.hostname === "evil.example"
    ? json([])
    : json(page(0, 100), 200, { link: `<https://evil.example/next>; rel="next"` })));
  const poisoned = await publish(crossOrigin.fetchImpl).listIssueCommentsResult();
  assert.equal(poisoned.complete, false);
  assert.equal(poisoned.comments.length, 100);
  assert.equal(crossOrigin.seen.length, 1, "the cross-origin Link target is never fetched");

  // A syntactically unusable next target is the same failure shape: an
  // unverifiable continuation proves no end.
  const badTarget = recorder(() => json(page(0, 100), 200, { link: `<https://api.github.com:bad/x>; rel="next"` }));
  const unresolved = await publish(badTarget.fetchImpl).listIssueCommentsResult();
  assert.equal(unresolved.complete, false);
  assert.equal(badTarget.seen.length, 1, "an unparseable target is rejected, not fetched");

  // Every page full WITH a next target means the enumeration never PROVED
  // an end: the page cap is an incomplete read, so it fails closed rather
  // than claiming the accumulated set is the whole set.
  const neverEnds = recorder(() => json(page(0, 100), 200, nextHeader(`${firstPage}&page=next`)));
  const capped = await publish(neverEnds.fetchImpl).listIssueCommentsResult();
  assert.equal(capped.complete, false);
  assert.equal(capped.comments.length, 10_000);
  assert.equal(neverEnds.seen.length, 100);

  // #1121: the cap is the DEGRADE bound, not a completeness cliff — a PR
  // past the old fixed 10-page loop's 1000-comment reach still enumerates
  // to a proven end (the old loop reported every such PR as permanently
  // incomplete, degrading every absence-reasoning reader forever).
  const justPastTheOldCliff = recorder((url) => (url.searchParams.get("page") === null
    ? json(page(0, 100), 200, nextHeader(`${firstPage}&page=2`))
    : url.searchParams.get("page") === "2"
      ? json(page(100, 100), 200, nextHeader(`${firstPage}&page=3`))
      : json([comment(200)])));
  const past = await publish(justPastTheOldCliff.fetchImpl).listIssueCommentsResult();
  assert.equal(past.complete, true);
  assert.equal(past.comments.length, 201);
});

// ── #1027: the Forgejo publish-side enumeration is fail-closed too ─────────

test("forgejo publish issue-comment enumeration reports completeness (#1027)", async () => {
  const forgejo = (fetchImpl: FetchLike) =>
    new ForgejoPublishApi({ repo: "o/r", prNumber: "9", token: "t", baseUrl: "https://forge.example", fetchImpl });
  const comment = (id: number) => ({ id, body: `c${id}` });
  // A short final page (< the forge's 50-per-page) is a proven enumeration.
  const complete = recorder(() => json([comment(1), comment(2)]));
  assert.deepEqual(await forgejo(complete.fetchImpl).listIssueCommentsResult(), {
    complete: true,
    comments: [comment(1), comment(2)],
  });
  assert.equal(complete.seen.length, 1);

  // On THIS platform a failed read is the NORMAL outcome (the strict reader
  // throws rather than returning a partial list), so both failure shapes must
  // report an unusable enumeration — and the untyped read keeps returning the
  // empty list it always did on those failures.
  for (const failing of [
    recorder(() => json({ message: "boom" }, 502)),
    recorder(() => { throw new Error("instance unreachable"); }),
  ]) {
    assert.deepEqual(await forgejo(failing.fetchImpl).listIssueCommentsResult(), { complete: false, comments: [] });
    assert.deepEqual(await forgejo(failing.fetchImpl).listIssueComments(), []);
  }
});

// ── #1121: sticky upsert patch-target selection fails closed on an
//    unproven issue-comment enumeration ──────────────────────────────────────

test("#1121: github sticky upsert refuses to pick a patch target from a truncated enumeration", async () => {
  const publish = (fetchImpl: FetchLike) => new GitHubPublishApi({ repo: "o/r", prNumber: "9", token: "Bearer t", fetchImpl });
  const marker = "<!-- m -->";
  const ownedSticky = { id: 7, body: `${marker}\nold`, updated_at: "2026-10-14T08:00:00Z", user: { login: "ci-bot" } };
  const filler = (n: number) => ({ id: n, body: `human ${n}`, user: { login: "human" } });
  const firstPage = "https://api.github.com/repos/o/r/issues/9/comments?per_page=100";
  // The hostile input ITSELF: a full first page that already returned the
  // owned sticky candidate, followed by a failed next page. The old code
  // PATCHed the older sticky (or created a duplicate when the owned sticky
  // lived past the truncation); the selection is a claim about absence, so
  // an unproven enumeration must produce NO write and NO identity read.
  for (const failing of [
    recorder((url) => (url.searchParams.get("page") === null
      ? json([ownedSticky, ...Array.from({ length: 99 }, (_, i) => filler(i))], 200, { link: `<${firstPage}&page=2>; rel="next"` })
      : json({ message: "boom" }, 502))),
    recorder((url) => {
      if (url.searchParams.get("page") === "2") throw new Error("page two unavailable");
      return json([ownedSticky, ...Array.from({ length: 99 }, (_, i) => filler(i))], 200, { link: `<${firstPage}&page=2>; rel="next"` });
    }),
  ]) {
    const result = await publish(failing.fetchImpl).upsertStickyComment(marker, `${marker}\nnew`);
    assert.equal(result.ok, false, "an incomplete enumeration never mutates");
    assert.equal(result.created, false);
    assert.ok(typeof result.error === "string" && result.error !== "", "the failure is reported, not silent");
    assert.equal(failing.seen.filter((c) => c.method === "PATCH").length, 0, "no PATCH on a truncated enumeration");
    assert.equal(failing.seen.filter((c) => c.method === "POST").length, 0, "no create on a truncated enumeration");
    assert.equal(failing.seen.filter((c) => c.url === "https://api.github.com/graphql").length, 0,
      "the identity read is skipped entirely — nothing can be authorized from a partial list");
  }

  // The duplicate-creation shape of the same hazard: partial pages that
  // happen to contain NO marker comment would fall to the creation path and
  // leave a second managed sticky alongside the real (unread) publication.
  const noMarkerYet = recorder((url) => (url.searchParams.get("page") === null
    ? json(Array.from({ length: 100 }, (_, i) => filler(i)), 200, { link: `<${firstPage}&page=2>; rel="next"` })
    : json({ message: "boom" }, 502)));
  const duplicate = await publish(noMarkerYet.fetchImpl).upsertStickyComment(marker, `${marker}\nnew`);
  assert.equal(duplicate.ok, false);
  assert.equal(noMarkerYet.seen.filter((c) => c.method === "POST").length, 0,
    "absence of a marker in a PARTIAL list proves nothing — never create");

  // Page-cap exhaustion is the third unproven shape.
  const capped = recorder(() => json([ownedSticky, ...Array.from({ length: 99 }, (_, i) => filler(i))], 200, { link: `<${firstPage}&page=next>; rel="next"` }));
  const capResult = await publish(capped.fetchImpl).upsertStickyComment(marker, `${marker}\nnew`);
  assert.equal(capResult.ok, false);
  assert.equal(capped.seen.filter((c) => c.method === "PATCH").length, 0);
  assert.equal(capped.seen.filter((c) => c.method === "POST").length, 0);

  // Positive control proving the check (mutation probe: dropping the
  // completeness guard turns the failures above red, dropping the proof of
  // the end turns this one red): a Link-followed enumeration that ENDS
  // selects the newest owned marker exactly as before.
  const proven = recorder((url, init) => {
    if ((init?.method ?? "GET") === "PATCH") return json({ id: 8, updated_at: "2026-10-16T09:00:00Z" });
    if (url.pathname === "/graphql") return json({ data: { viewer: { login: "ci-bot" } } });
    if (url.searchParams.get("page") === null) {
      return json([
        { id: 3, body: `${marker}\ncontributor quote`, updated_at: "2026-10-16T10:00:00Z", user: { login: "contributor" } },
        { id: 7, body: `${marker}\nolder`, updated_at: "2026-10-14T08:00:00Z", user: { login: "ci-bot" } },
        ...Array.from({ length: 98 }, (_, i) => filler(i)),
      ], 200, { link: `<${firstPage}&page=2>; rel="next"` });
    }
    return json([{ id: 8, body: `${marker}\nowned newest`, updated_at: "2026-10-15T09:00:00Z", user: { login: "ci-bot" } }]);
  });
  const patched = await publish(proven.fetchImpl).upsertStickyComment(marker, `${marker}\nnew`);
  assert.deepEqual(patched, { ok: true, created: false, commentId: 8, updatedAt: "2026-10-16T09:00:00Z" });
  assert.equal(proven.seen.filter((c) => c.method === "PATCH").length, 1);
  assert.ok(proven.seen.some((c) => c.method === "PATCH" && c.url === "https://api.github.com/repos/o/r/issues/comments/8"),
    "the newest OWNED marker wins across pages, the foreign newest is never touched");
});

test("#1121: forgejo sticky upsert stays fail closed when its strict enumeration read fails", async () => {
  const forgejo = (fetchImpl: FetchLike) =>
    new ForgejoPublishApi({ repo: "o/r", prNumber: "9", token: "t", baseUrl: "https://forge.example", fetchImpl });
  const marker = "<!-- m -->";
  const ownedSticky = { id: 7, body: `${marker}\nold`, updated_at: "2026-10-14T08:00:00Z", user: { login: "ci-bot" } };
  // The same hostile input: the FIRST page already returned the owned
  // candidate, the next page fails or throws. The strict reader throws rather
  // than returning a partial list, and the upsert turns that into a reported
  // failure — it never PATCHes the older sticky and never creates a duplicate.
  // (The first page must be exactly full for the reader to reach the second.)
  const firstFullPage = [ownedSticky, ...Array.from({ length: 49 }, (_, i) => ({ id: 100 + i, body: `human ${i}`, user: { login: "human" } }))];
  for (const failing of [
    recorder((url) => (url.searchParams.get("page") === "1"
      ? json(firstFullPage)
      : json({ message: "boom" }, 502))),
    recorder((url) => {
      if (url.searchParams.get("page") === "2") throw new Error("instance unreachable");
      return json(firstFullPage);
    }),
  ]) {
    const result = await forgejo(failing.fetchImpl).upsertStickyComment(marker, `${marker}\nnew`);
    assert.equal(result.ok, false, "a failed strict enumeration never authorizes a mutation");
    assert.equal(result.created, false);
    assert.ok(typeof result.error === "string" && result.error !== "");
    assert.equal(failing.seen.filter((c) => c.method === "PATCH").length, 0, "no PATCH on a failed enumeration");
    assert.equal(failing.seen.filter((c) => c.method === "POST").length, 0, "no create on a failed enumeration");
  }

  // Pin the already-safe positive: a complete short enumeration still patches.
  const ok = recorder((url) => (url.pathname.endsWith("/issues/comments/7")
    ? json({ id: 7, updated_at: "2026-10-16T09:00:00Z" })
    : json([ownedSticky])));
  assert.deepEqual(await forgejo(ok.fetchImpl).upsertStickyComment(marker, `${marker}\nnew`), {
    ok: true, created: false, commentId: 7, updatedAt: "2026-10-16T09:00:00Z",
  });
});

// #1663: the GitHub review-thread seam MUST project the forge-reported
// actor type; without it every marked root classifies `unproven` and the
// automation contract never engages on the real wire.
test("#1663: the review-thread GraphQL seam carries author.__typename into the normalized actor type", () => {
  assert.match(GITHUB_REVIEW_THREADS_QUERY, /author \{ __typename login \}/,
    "the shipped query selects the actor type beside the login");
  const page = { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [
    { id: "PRRT_a", isResolved: false, isOutdated: false, path: "a.ts", line: 1, originalLine: 1,
      comments: { nodes: [
        { databaseId: 1, body: "finding", createdAt: "2026-11-13T00:00:00Z", updatedAt: "", author: { __typename: "Bot", login: "its-saffron[bot]" } },
        { databaseId: 2, body: "reply", createdAt: "2026-11-13T01:00:00Z", updatedAt: "", author: { __typename: "User", login: "alice" } },
        { databaseId: 3, body: "legacy", createdAt: "2026-11-13T02:00:00Z", updatedAt: "", author: { login: "old-doc" } },
      ] } },
  ] } } } } };
  const [thread] = normalizeGithubReviewThreads(page) as Array<{ comments: Array<Record<string, unknown>> }>;
  assert.ok(thread);
  assert.equal(thread.comments[0]!.user_type, "Bot", "a GitHub App author is proven automation on the wire");
  assert.equal(thread.comments[1]!.user_type, "User", "and a person is proven human");
  assert.equal("user_type" in thread.comments[2]!, false, "a document that selected no type projects none — never an inferred one");
  // The Forgejo grouping carries `type`/`user_type` when the deployment
  // reports it, and stays silent when it does not.
  const [group] = groupForgejoReviewThreads([[
    { id: 1, body: "c", created_at: "", updated_at: "", user: { login: "ci-bot", type: "bot" } },
    { id: 2, body: "d", created_at: "", updated_at: "", user: { login: "someone" } },
  ]]) as Array<{ comments: Array<Record<string, unknown>> }>;
  assert.ok(group);
  assert.equal(group.comments[0]!.user_type, "bot");
  assert.equal("user_type" in group.comments[1]!, false);
});

// #1681 r7: the review-thread seam carries the forge-proven PARENT REVIEW
// id — the only authority binding a human thread to the change request that
// raised it. A document that did not select it projects nothing; the
// normalization seam carries it through to the enforcement view.
test("#1681 r7: the review-thread seam carries pullRequestReview.databaseId through to the enforcement view", () => {
  assert.match(GITHUB_REVIEW_THREADS_QUERY, /pullRequestReview \{ databaseId \}/,
    "the shipped query selects the owning review submission beside the comment author");
  const page = { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [
    { id: "PRRT_p", isResolved: false, isOutdated: false, path: "a.ts", line: 1, originalLine: 1,
      comments: { nodes: [
        { databaseId: 10, body: "root", createdAt: "2026-11-13T00:00:00Z", updatedAt: "", author: { __typename: "User", login: "joryirving" }, pullRequestReview: { databaseId: 5931073237 } },
        { databaseId: 11, body: "reply", createdAt: "2026-11-13T01:00:00Z", updatedAt: "", author: { __typename: "User", login: "alice" }, pullRequestReview: null },
      ] } },
    { id: "PRRT_q", isResolved: false, isOutdated: false, path: "b.ts", line: 2, originalLine: 2,
      comments: { nodes: [
        { databaseId: 20, body: "no parent", createdAt: "2026-11-13T00:00:00Z", updatedAt: "", author: { __typename: "User", login: "bob" } },
      ] } },
  ] } } } } };
  const threads = normalizeGithubReviewThreads(page) as Array<{ thread_id: string; comments: Array<Record<string, unknown>> }>;
  assert.equal(threads[0]!.comments[0]!.parent_review_id, "5931073237", "a numeric GraphQL databaseId projects to the review-id string spelling");
  assert.ok(!("parent_review_id" in threads[0]!.comments[1]!), "a reply without a parent stays unprojected");
  assert.ok(!("parent_review_id" in threads[1]!.comments[0]!), "a document that selected no parent projects none — never a guessed one");
  // The context seam carries it: normalize → enforcement view keys on the
  // root comment's parent only.
  const prepared = prepareThreads(threads, undefined, "run-bot");
  assert.equal(prepared[0]!.parentReviewId, "5931073237");
  assert.ok(!("parentReviewId" in prepared[1]!));
  const view = enforcementView(prepared);
  assert.equal(view[0]!.parent_review_id, "5931073237");
  assert.ok(!("parent_review_id" in view[1]!));
});
