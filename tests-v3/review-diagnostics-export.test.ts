import test from "node:test";
import assert from "node:assert/strict";
import { buildDiagnostics, DIAGNOSTICS_SCHEMA, safeText } from "../scripts/export-review-diagnostics.js";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);

// Synthetic credentials, assembled so no literal secret sits in the source.
const SECRETS = [
  `ghp_${"A1b2".repeat(9)}`,
  `sk-ant-api03-${"Zz9".repeat(12)}`,
  `AKIA${"Q7".repeat(8)}`,
  `hunter2-${"pw".repeat(8)}`,
  `tok-${"c0ffee".repeat(5)}`,
];
const [GH_TOKEN, API_KEY, AWS_KEY, URL_PASSWORD, URL_TOKEN] = SECRETS as [string, string, string, string, string];
const RESULT_BODY = "RESULT-BODY-SENTINEL private file contents";
const PROMPT = "PROMPT-SENTINEL you are a reviewer";
const RESPONSE = "RESPONSE-SENTINEL the model said";
const UNKNOWN_SUBJECT = "SUBJECT-SENTINEL the reviewer could not confirm the upstream text";

function harness(): Record<string, unknown> {
  return {
    mode: "native_loop",
    stop_reason: "tool-call-budget-exhausted",
    rounds: 2,
    planned_request_count: 4,
    executed_request_count: 3,
    successful_request_count: 2,
    refused_request_count: 1,
    deduplicated_request_count: 0,
    native_loop_error: `transport failed: Authorization: Bearer ${GH_TOKEN}`,
    native_loop_verdict_error: `HTTP 500 body=${RESPONSE}`,
    native_loop_verdict_status: "fallback",
    native_loop_verdict_reason: "transport",
    native_loop_verdict_attempts: 2,
    native_loop_verdict_failed_attempts: [
      { reason: "http_status", status: 524, elapsed_sec: 101.2, route: "streamed", body: RESPONSE },
    ],
    partial_coverage: {
      stop_reason: "tool-call-budget-exhausted",
      changed_files_total: 2,
      unread_files: ["docs/guide.md", `secrets/${GH_TOKEN}.txt\n## Forged heading`],
      leads_total: 0,
      unresolved_leads: [],
    },
    tool_calls: [
      { tool: "read_file", args: { path: "src/tools/loop.ts", start: 100, end: 180 }, status: "ok" },
      { tool: "git_grep", args: { pattern: `compact|${API_KEY}`, path: "src" }, status: "ok" },
      {
        tool: "web_fetch",
        args: {
          url: `https://user:${URL_PASSWORD}@example.com/pkg/readme?token=${URL_TOKEN}#frag`,
          headers: { Authorization: `Bearer ${GH_TOKEN}` },
          body: PROMPT,
          "evil key\n": "x",
          __proto__: { polluted: true },
        },
        status: "error",
      },
      { tool: `read_file\n## Injected ${AWS_KEY}`, args: "not-an-object", status: "ok\nforged" },
    ],
    tool_results: [
      { tool: "read_file", status: "ok", result: { content: RESULT_BODY, truncated: false } },
      { tool: "git_grep", status: "ok", result: { content: `${RESULT_BODY} ${AWS_KEY}`, truncated: true } },
      { tool: "web_fetch", status: "error", result: { error: RESPONSE } },
    ],
    tool_loop_telemetry: {
      phase: "primary",
      stop_reason: "tool-call-budget-exhausted",
      budget_exhausted: true,
      budget: { source: "tier-default", effective_max_requests: 40, prompt: PROMPT },
      usage: { tool_calls_issued: 4, tool_calls_executed: 3, elapsed_sec: 12.5 },
      rounds: [
        { round: 1, model_sec: 5.6, prompt_tokens: 21211, tools_requested: 2, tools_executed: 2, tools_refused: 0, tools_deduplicated: 0, finish_reason: "tool_calls", request: PROMPT },
        { round: 2, model_sec: 7.7, tools_requested: 2, tools_executed: 1, tools_refused: 1, completion_confirmation_requested: true, finish_reason: `stop ${GH_TOKEN}` },
      ],
      verdict: { model_sec: 79.6, prompt_tokens: 83002, completion_tokens: 15120, finish_reason: "end_turn", content: RESPONSE },
    },
  };
}

function runDir(overrides: Record<string, string> = {}): (name: string) => string | null {
  const files: Record<string, string> = {
    "tool-harness.json": JSON.stringify(harness()),
    "pr-object.json": JSON.stringify({ head: { sha: HEAD }, base: { sha: BASE }, body: PROMPT }),
    "analysis_engine.txt": `MiniMax-M3.1-Flash@https://user:${URL_PASSWORD}@llm.internal.example/v1 (anthropic)\n`,
    "final-disposition.json": JSON.stringify({
      kind: "incomplete", reason: "material_unknown", nativeEvent: "COMMENT", blockerProven: false, approvalCertified: false,
      materialUnknowns: [{ code: "reviewer_declared_unknown", ruledBy: "reviewer", materiality: "material", subject: UNKNOWN_SUBJECT }],
      advisoryDiagnostics: [{ code: "investigation_partial", ruledBy: "deterministic", materiality: "advisory", subject: "tool-call-budget-exhausted" }],
      recommendation: RESPONSE,
    }),
    "review-coverage.json": JSON.stringify({
      tool_loop_ran: true, route: "primary", required_checks: "complete", required_evidence_state: "complete",
      final_settlements: [{ id: "obligation-1", kind: "prose", materiality: "material", evidence_state: "acquired", successful_attempt: true, admitted_by: ["call-3"], successful_by: ["call-3"], acquisition: "available", semantic: "resolved", fold_covered: true, text: PROMPT }],
    }),
    "required-evidence-state.json": JSON.stringify({ obligations: [{ id: "obligation-1", source: "must_check", text: PROMPT, status: "satisfied", cause: "ok" }] }),
    // Never read: present to prove the exporter is an allowlist, not a filter.
    "review-corpus.truncated.md": PROMPT,
    "ai-response.primary.json": JSON.stringify({ content: RESPONSE }),
    ...overrides,
  };
  return (name) => files[name] ?? null;
}

const IDENTITY = {
  repository: "example-org/example-repo", prNumber: "1921", runId: "46988993100", runAttempt: "1",
  actionVersion: "v3.11.1-dev+e81aa3c",
  outputs: { verdict: "approve", review_result: "partial", required_checks: "complete", review_route: "primary" },
};

test("the trace carries the ordered investigation: calls, read ranges, search terms, rounds, stop and disposition", () => {
  const trace = buildDiagnostics(runDir(), IDENTITY) as any;
  assert.equal(trace.schema, DIAGNOSTICS_SCHEMA);
  assert.deepEqual(trace.identity, {
    repository: "example-org/example-repo", pr_number: 1921, base_sha: BASE, head_sha: HEAD,
    model: "MiniMax-M3.1-Flash", api_format: "anthropic", action_version: "v3.11.1-dev+e81aa3c",
    run_id: 46988993100, run_attempt: 1,
  });
  const primary = trace.harness.primary;
  assert.equal(primary.stop_reason, "tool-call-budget-exhausted");
  assert.deepEqual(primary.counts, {
    planned_request_count: 4, executed_request_count: 3, successful_request_count: 2,
    refused_request_count: 1, deduplicated_request_count: 0,
  });
  assert.deepEqual(primary.tool_calls[0], {
    index: 1, round: 1, tool: "read_file", status: "ok",
    args: { path: "src/tools/loop.ts", start: 100, end: 180 },
    result_bytes: Buffer.byteLength(JSON.stringify({ content: RESULT_BODY, truncated: false })), result_truncated: false,
  });
  assert.equal(primary.tool_calls[1].args.path, "src");
  assert.equal(primary.tool_calls[1].result_truncated, true);
  assert.equal(primary.tool_calls[2].round, 2);
  assert.equal(primary.loop.rounds.length, 2);
  assert.equal(primary.loop.rounds[1].completion_confirmation_requested, true);
  assert.equal(primary.loop.rounds[1].tools_refused, 1);
  assert.deepEqual(primary.coverage_gap.unread_files.slice(0, 1), ["docs/guide.md"]);
  assert.equal(primary.closing_verdict.status, "fallback");
  assert.equal(primary.closing_verdict.timing.model_sec, 79.6);
  assert.deepEqual(primary.closing_verdict.failed_attempts, [{ reason: "http_status", status: 524, elapsed_sec: 101.2, route: "streamed" }]);
  assert.equal(trace.final_disposition.kind, "incomplete");
  assert.equal(trace.final_disposition.advisory_diagnostics[0].subject, "tool-call-budget-exhausted");
  assert.equal(trace.coverage.final_settlements[0].semantic, "resolved");
  assert.deepEqual(trace.obligations, [{ id: "obligation-1", source: "must_check", status: "satisfied", cause: "ok" }]);
  assert.deepEqual(trace.outputs, {
    verdict: "approve", verdict_source: null, review_result: "partial", required_checks: "complete",
    incomplete_reason: null, review_route: "primary",
  });
});

test("no synthetic secret, prompt, response body or tool-result content reaches the trace", () => {
  const serialized = JSON.stringify(buildDiagnostics(runDir(), IDENTITY));
  for (const secret of SECRETS) assert.ok(!serialized.includes(secret), `leaked ${secret.slice(0, 6)}…`);
  for (const sentinel of ["RESULT-BODY-SENTINEL", "PROMPT-SENTINEL", "RESPONSE-SENTINEL", "SUBJECT-SENTINEL"]) {
    assert.ok(!serialized.includes(sentinel), `leaked ${sentinel}`);
  }
  assert.ok(!serialized.includes("llm.internal.example"));
  assert.ok(!serialized.includes("Authorization"));
  assert.ok(!serialized.includes("Bearer"));
});

test("hostile call records cannot forge structure: bad names drop, unknown arguments keep only their size", () => {
  const trace = buildDiagnostics(runDir(), IDENTITY) as any;
  const [, , fetch, forged] = trace.harness.primary.tool_calls;
  assert.equal(fetch.args.url, "https://example.com/pkg/readme");
  assert.deepEqual(Object.keys(fetch.args).sort(), ["body", "headers", "url"]);
  assert.equal(fetch.args.headers.omitted, true);
  assert.equal(fetch.args.body.omitted, true);
  assert.equal(({} as any).polluted, undefined);
  assert.equal(forged.tool, null);
  assert.equal(forged.status, null);
  assert.deepEqual(forged.args, {});
  assert.equal(trace.harness.primary.loop.rounds[1].finish_reason, null);
  const serialized = JSON.stringify(trace);
  assert.ok(!serialized.includes("Forged heading\\n"));
  assert.ok(!/\\n|\\r|\\u0000/.test(serialized));
  // A reviewer-ruled subject is model prose: only its size survives.
  assert.equal(trace.final_disposition.material_unknowns[0].subject, null);
  assert.equal(trace.final_disposition.material_unknowns[0].subject_bytes, Buffer.byteLength(UNKNOWN_SUBJECT));
});

test("identity fields that are not exactly a SHA, repository or version are dropped, not echoed", () => {
  const trace = buildDiagnostics(runDir({ "pr-object.json": JSON.stringify({ head: { sha: `${HEAD}\n${GH_TOKEN}` }, base: { sha: "main" } }) }), {
    repository: `example-org/example-repo ${GH_TOKEN}`, prNumber: "12; rm -rf", headSha: "not-a-sha", baseSha: BASE,
    actionVersion: "v3\nforged", outputs: { verdict: `approve\n${GH_TOKEN}` },
  }) as any;
  assert.deepEqual(trace.identity, {
    repository: null, pr_number: null, base_sha: BASE, head_sha: null, model: "MiniMax-M3.1-Flash",
    api_format: "anthropic", action_version: null, run_id: null, run_attempt: null,
  });
  assert.equal(trace.outputs.verdict, null);
});

test("a run that failed before the harness wrote anything still exports a well-formed trace", () => {
  const trace = buildDiagnostics((name) => (name === "tool-harness.json" ? "{not json" : null), {}) as any;
  assert.equal(trace.schema, DIAGNOSTICS_SCHEMA);
  assert.deepEqual(trace.harness, { primary: null, fallback: null, smart: null });
  assert.equal(trace.final_disposition, null);
  assert.equal(trace.coverage, null);
  assert.deepEqual(trace.obligations, []);
});

test("free text is bounded to one redacted line", () => {
  const text = safeText(`a\nb\u202e${"x".repeat(500)}`);
  assert.ok(text !== null && text.length <= 201);
  assert.ok(!/[\n\u202e]/.test(text!));
  assert.equal(safeText(42), null);
});
