import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { buildDiagnostics, DIAGNOSTICS_SCHEMA, OTHER, PublicPaths, REVIEW_ROUTE_OUTPUT_VALUES, VERDICT_OUTPUT_VALUES, VERDICT_SOURCE_OUTPUT_VALUES } from "../scripts/export-review-diagnostics.js";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const TRACKED = ["src/tools/loop.ts", "src/model/conversation.ts", "docs/guide.md", "README.md"];

// Synthetic values assembled at run time. The OPAQUE ones have no prefix or
// shape a pattern-based redactor could recognize; the SLUG ones are valid
// identifiers, so they would pass any "looks like a token" check.
const OPAQUE = ["Qx7mPz2LkV9tRw4YbN6s", "correct horse battery staple", "9f3c1e0b7a5d2c4e8f6a1b3d5c7e9f0a2b4c6d8e"];
const SLUGS = ["acme-merger-q3", "projectnightingale", "internal-payroll-svc"];
const CONFIDENTIAL = "CONFIDENTIAL-SENTINEL";
const PRIVATE_REPO = "private-org/secret-roadmap";
const SENTINELS = [CONFIDENTIAL, PRIVATE_REPO, "llm.internal.example", "RESULT-BODY", "PROMPT-BODY", "RESPONSE-BODY", ...OPAQUE, ...SLUGS];
const [OPAQUE_KEY, OPAQUE_PHRASE, OPAQUE_HEX] = OPAQUE as [string, string, string];
const [SLUG_A, SLUG_B, SLUG_C] = SLUGS as [string, string, string];

function harness(): Record<string, unknown> {
  return {
    mode: "native_loop",
    tool_budget_tier: "primary",
    stop_reason: "tool-call-budget-exhausted",
    rounds: 2,
    planned_request_count: 9,
    executed_request_count: 8,
    successful_request_count: 7,
    refused_request_count: 1,
    deduplicated_request_count: 0,
    native_loop_error: `transport failed ${OPAQUE_KEY}`,
    native_loop_verdict_error: `HTTP 500 RESPONSE-BODY ${CONFIDENTIAL}`,
    native_loop_verdict_status: "fallback",
    native_loop_verdict_reason: "transport",
    native_loop_verdict_retry_kind: SLUG_A,
    native_loop_verdict_attempts: 2,
    native_loop_verdict_failed_attempts: [
      { reason: "http_status", status: 524, elapsed_sec: 101.2, route: "streamed", body: "RESPONSE-BODY" },
      { reason: SLUG_B, status: 500, route: OPAQUE_KEY },
    ],
    partial_coverage: {
      stop_reason: "tool-call-budget-exhausted",
      changed_files_total: 3,
      unread_files: ["docs/guide.md", `notes/${CONFIDENTIAL}.md`, OPAQUE_KEY],
      leads_total: 0,
      unresolved_leads: [],
    },
    corpus_diff_covered_files: ["README.md", SLUG_C],
    tool_calls: [
      { tool: "read_file", args: { path: "src/tools/loop.ts", offset: 100, limit: 80 }, status: "ok" },
      { tool: "git_grep", args: { pattern: `compact|${CONFIDENTIAL}`, path: "src", max_results: 20 }, status: "ok" },
      // Valid tool, valid keys, confidential or opaque values.
      { tool: "read_file", args: { path: OPAQUE_KEY, offset: 1 }, status: "ok" },
      { tool: "read_file", args: { path: `../${PRIVATE_REPO}/plan.md` }, status: "error" },
      { tool: "repo_contents", args: { repo: PRIVATE_REPO, path: "src/tools/loop.ts", ref: OPAQUE_HEX, max_entries: 5 }, status: "ok" },
      { tool: "web_fetch", args: { url: `https://llm.internal.example/${SLUG_A}?k=${OPAQUE_KEY}`, headers: { cookie: OPAQUE_PHRASE } }, status: "error" },
      { tool: "web_search", args: { query: OPAQUE_PHRASE }, status: "ok" },
      { tool: "run_command", args: { command: `git_status_short; echo ${CONFIDENTIAL}` }, status: "error" },
      // Token-shaped fields carrying copied text.
      { tool: SLUG_B, args: { [SLUG_C]: 1, note: CONFIDENTIAL }, status: SLUG_A },
      { tool: "run_command", args: { command: "git_diff_stat" }, status: "ok" },
    ],
    tool_results: [
      { tool: "read_file", status: "ok", result: { content: "RESULT-BODY", truncated: false } },
      { tool: "git_grep", status: "ok", result: { content: `RESULT-BODY ${OPAQUE_KEY}`, truncated: true } },
    ],
    tool_loop_telemetry: {
      phase: "loop",
      route: SLUG_A,
      stop_reason: "tool-call-budget-exhausted",
      budget_exhausted: true,
      budget: {
        source: "tier-default", effective_max_requests: 40, prompt: "PROMPT-BODY",
        required_evidence_credits: ["obligation-1", SLUG_B],
        required_evidence_settlements: [{ id: SLUG_C, kind: "prose", materiality: OPAQUE_KEY, admitted_by: ["call-2", CONFIDENTIAL], evidence_state: "open" }],
      },
      usage: { tool_calls_issued: 9, tool_calls_executed: 8, elapsed_sec: 12.5 },
      rounds: [
        { round: 1, model_sec: 5.6, prompt_tokens: 21211, tools_requested: 2, tools_executed: 2, tools_refused: 0, tools_deduplicated: 0, finish_reason: "tool_calls", request: "PROMPT-BODY" },
        { round: 2, model_sec: 7.7, tools_requested: 7, tools_executed: 6, tools_refused: 1, completion_confirmation_requested: true, finish_reason: SLUG_A },
      ],
      verdict: { model_sec: 79.6, prompt_tokens: 83002, completion_tokens: 15120, finish_reason: "end_turn", content: "RESPONSE-BODY" },
    },
  };
}

function runDir(overrides: Record<string, string> = {}): (name: string) => string | null {
  const files: Record<string, string> = {
    "tool-harness.json": JSON.stringify(harness()),
    "pr-object.json": JSON.stringify({ head: { sha: HEAD }, base: { sha: BASE }, body: "PROMPT-BODY" }),
    "analysis_engine.txt": "review-model-a@https://llm.internal.example/v1 (anthropic)\n",
    "final-disposition.json": JSON.stringify({
      kind: "incomplete", reason: "material_unknown", nativeEvent: "COMMENT", blockerProven: false, approvalCertified: false,
      materialUnknowns: [{ code: "reviewer_declared_unknown", ruledBy: "reviewer", materiality: "material", subject: CONFIDENTIAL }],
      advisoryDiagnostics: [
        { code: "investigation_partial", ruledBy: "deterministic", materiality: "advisory", subject: `not_run: ${CONFIDENTIAL}` },
        { code: SLUG_A, ruledBy: SLUG_B, materiality: SLUG_C, subject: "x" },
      ],
      recommendation: "RESPONSE-BODY",
    }),
    "review-coverage.json": JSON.stringify({
      tool_loop_ran: true, route: "primary", required_checks: "complete", required_evidence_state: SLUG_A,
      final_settlements: [{ id: "obligation-1", kind: "prose", materiality: "material", evidence_state: "acquired", successful_attempt: true, admitted_by: ["call-3"], successful_by: ["call-3"], acquisition: "available", semantic: "resolved", fold_covered: true, text: "PROMPT-BODY" }],
    }),
    "required-evidence-state.json": JSON.stringify({ obligations: [
      { id: "obligation-1", source: "must_check", text: CONFIDENTIAL, status: "satisfied", cause: SLUG_B },
      { id: OPAQUE_KEY, source: SLUG_A, status: SLUG_C },
    ] }),
    // Never read: present to prove the exporter is an allowlist, not a filter.
    "review-corpus.truncated.md": "PROMPT-BODY",
    "ai-response.primary.json": JSON.stringify({ content: "RESPONSE-BODY" }),
    ...overrides,
  };
  return (name) => files[name] ?? null;
}

const CONTEXT = {
  repositoryPublic: true, trackedFiles: TRACKED,
  repository: "example-org/example-repo", prNumber: "1921", runId: "46988993100", runAttempt: "1",
  actionVersion: "v3.11.1-dev+e81aa3c", configuredModels: ["review-model-a", "review-model-b", undefined],
  outputs: { verdict: "approve", review_result: "partial", required_checks: "complete", review_route: "primary" },
};

test("the trace carries the ordered investigation: calls, verified read paths and ranges, rounds, stop and disposition", () => {
  const trace = buildDiagnostics(runDir(), CONTEXT) as any;
  assert.equal(trace.schema, DIAGNOSTICS_SCHEMA);
  assert.deepEqual(trace.identity, {
    repository: "example-org/example-repo", repository_public: true, pr_number: 1921, base_sha: BASE, head_sha: HEAD,
    model: "review-model-a", api_format: "anthropic", action_version: "v3.11.1-dev+e81aa3c",
    run_id: 46988993100, run_attempt: 1,
  });
  const primary = trace.harness.primary;
  assert.equal(primary.stop_reason, "tool-call-budget-exhausted");
  assert.equal(primary.counts.refused_request_count, 1);
  assert.deepEqual(primary.tool_calls[0], {
    index: 1, round: 1, tool: "read_file", status: "ok",
    args: { path: "src/tools/loop.ts", offset: 100, limit: 80, unlisted_arguments: 0, arguments_bytes: primary.tool_calls[0].args.arguments_bytes },
    result_bytes: Buffer.byteLength(JSON.stringify({ content: "RESULT-BODY", truncated: false })), result_truncated: false,
  });
  // A directory that holds tracked files is a verified path too.
  assert.equal(primary.tool_calls[1].args.path, "src");
  assert.equal(primary.tool_calls[1].args.max_results, 20);
  assert.equal(primary.tool_calls[1].result_truncated, true);
  assert.equal(primary.tool_calls[2].round, 2);
  assert.equal(primary.tool_calls[9].args.command, "git_diff_stat");
  assert.equal("completion_confirmation_requested" in primary.loop.rounds[1], false, "a retired field in an older artifact is not exported");
  assert.equal(primary.loop.rounds[1].tools_refused, 1);
  assert.deepEqual(primary.coverage_gap.unread_files, { total: 3, public_paths: ["docs/guide.md"], withheld: 2 });
  assert.equal(primary.closing_verdict.status, "fallback");
  assert.equal(primary.closing_verdict.timing.model_sec, 79.6);
  assert.deepEqual(primary.closing_verdict.failed_attempts[0], { reason: "http_status", status: 524, elapsed_sec: 101.2, route: "streamed" });
  assert.equal(trace.final_disposition.kind, "incomplete");
  assert.equal(trace.final_disposition.material_unknowns[0].code, "reviewer_declared_unknown");
  assert.equal(trace.coverage.final_settlements[0].semantic, "resolved");
  assert.deepEqual(trace.obligations[0], { id: "obligation-1", source: "must_check", status: "satisfied" });
  assert.deepEqual(trace.outputs, {
    verdict: "approve", verdict_source: null, review_result: "partial", required_checks: "complete",
    incomplete_reason: null, review_route: "primary",
  });
});

test("no opaque credential, confidential text, private reference, prompt, response or result content reaches the trace", () => {
  const serialized = JSON.stringify(buildDiagnostics(runDir(), CONTEXT));
  for (const sentinel of SENTINELS) assert.ok(!serialized.includes(sentinel), `leaked ${sentinel}`);
});

test("search text, commands, URLs and another repository's coordinates are withheld with only their size", () => {
  const calls = (buildDiagnostics(runDir(), CONTEXT) as any).harness.primary.tool_calls;
  const withheld = (value: string): unknown => ({ withheld: true, bytes: Buffer.byteLength(value) });
  assert.deepEqual(calls[1].args.pattern, withheld(`compact|${CONFIDENTIAL}`));
  // A valid key on a valid tool is not enough: the path must be a tracked one.
  assert.deepEqual(calls[2].args.path, withheld(OPAQUE_KEY));
  assert.deepEqual(calls[3].args.path, withheld(`../${PRIVATE_REPO}/plan.md`));
  // The same string that is public locally is not public in another repository.
  assert.deepEqual(calls[4].args.path, withheld("src/tools/loop.ts"));
  assert.deepEqual(calls[4].args.repo, withheld(PRIVATE_REPO));
  assert.deepEqual(calls[4].args.ref, withheld(OPAQUE_HEX));
  assert.equal(calls[4].args.max_entries, 5);
  assert.equal(calls[5].args.url.withheld, true);
  assert.equal(calls[5].args.headers, undefined);
  assert.equal(calls[5].args.unlisted_arguments, 1);
  assert.equal(calls[6].args.query.withheld, true);
  assert.equal(calls[7].args.command, OTHER);
});

test("token-shaped fields accept only their closed vocabulary", () => {
  const trace = buildDiagnostics(runDir(), CONTEXT) as any;
  const primary = trace.harness.primary;
  const unknownTool = primary.tool_calls[8];
  assert.equal(unknownTool.tool, OTHER);
  assert.equal(unknownTool.status, OTHER);
  assert.deepEqual(Object.keys(unknownTool.args).sort(), ["arguments_bytes", "unlisted_arguments"]);
  assert.equal(unknownTool.args.unlisted_arguments, 2);
  assert.equal(primary.loop.route, OTHER);
  assert.equal(primary.loop.rounds[1].finish_reason, OTHER);
  assert.equal(primary.closing_verdict.retry_kind, OTHER);
  assert.deepEqual(primary.closing_verdict.failed_attempts[1], { reason: OTHER, status: 500, route: OTHER });
  assert.deepEqual(primary.loop.budget.required_evidence_credits, ["obligation-1", OTHER]);
  assert.deepEqual(primary.loop.budget.required_evidence_settlements[0], {
    id: OTHER, kind: "prose", materiality: OTHER, admitted_by: ["call-2", OTHER], evidence_state: "open",
  });
  assert.deepEqual(trace.final_disposition.advisory_diagnostics[1], { code: OTHER, ruled_by: OTHER, materiality: OTHER, subject_bytes: 1 });
  assert.equal(trace.final_disposition.advisory_diagnostics[0].subject, undefined);
  assert.equal(trace.coverage.required_evidence_state, OTHER);
  assert.deepEqual(trace.obligations[1], { id: OTHER, source: OTHER, status: OTHER });
});

// The contract is the authority for every published output vocabulary, and it
// enumerates the values it publishes: quoted ('legacy', 'primary', …) for the
// review route and the verdict provenance, and as the list after its lead-in
// for the verdict ("AI verdict: approve, request_changes, or incomplete"). The
// guards below read them from there, so a contract that gains a value fails
// this file until the runtime vocabulary carries it — the drift that #1989
// reported.
const CONTRACT_OUTPUTS = (parse(readFileSync("contracts/action-v3.yml", "utf8")) as {
  outputs: { id: string; description: string }[];
}).outputs;

function contractValues(id: string): string[] {
  const output = CONTRACT_OUTPUTS.find((entry) => entry.id === id);
  assert.ok(output !== undefined, `the contract must declare the ${id} output`);
  const quoted = [...output.description.matchAll(/'([a-z_]+)'/g)].map((match) => match[1] ?? "");
  if (quoted.length > 0) return quoted;
  const list = output.description.slice(output.description.indexOf(":") + 1);
  return list.split(/,|\bor\b/).map((value) => value.trim()).filter((value) => /^[a-z_]+$/.test(value));
}

const CONTRACT_VERDICT_VALUES = contractValues("verdict");
const CONTRACT_VERDICT_SOURCE_VALUES = contractValues("verdict-source");
const CONTRACT_ROUTE_VALUES = contractValues("review-route");

test("the published verdict and verdict-source vocabularies are exactly the contract's", () => {
  assert.deepEqual([...VERDICT_OUTPUT_VALUES].sort(), [...CONTRACT_VERDICT_VALUES].sort());
  assert.deepEqual([...VERDICT_SOURCE_OUTPUT_VALUES].sort(), [...CONTRACT_VERDICT_SOURCE_VALUES].sort());
});

test("the verdict-policy producers take their provenance from the runtime vocabulary", () => {
  // A hand-written provenance union in the policy would need a manual edit
  // whenever the runtime gains a provenance, even though the export side is
  // bound to the runtime array — the drift the cba015e3 review reported.
  const policy = readFileSync("src/enforcement/verdict-policy.ts", "utf8");
  assert.doesNotMatch(policy, /"model"\s*\|\s*"findings"/);
  assert.match(policy, /source: VerdictPolicySource;/);
});

test("every published verdict and verdict_source value round-trips unchanged", () => {
  // A real abstention, finding override or carry-forward must never collapse to "other".
  for (const verdict of CONTRACT_VERDICT_VALUES) {
    for (const verdict_source of CONTRACT_VERDICT_SOURCE_VALUES) {
      const trace = buildDiagnostics(runDir(), { ...CONTEXT, outputs: { ...CONTEXT.outputs, verdict, verdict_source } }) as any;
      assert.equal(trace.outputs.verdict, verdict);
      assert.equal(trace.outputs.verdict_source, verdict_source);
    }
  }
  // Values the runtime never emits stay collapsed.
  for (const value of ["issues", "policy", "carried", "notice", SLUG_A]) {
    const trace = buildDiagnostics(runDir(), { ...CONTEXT, outputs: { ...CONTEXT.outputs, verdict: value, verdict_source: value } }) as any;
    assert.equal(trace.outputs.verdict, OTHER, value);
    assert.equal(trace.outputs.verdict_source, OTHER, value);
  }
});

test("the published review-route vocabulary is exactly the contract's", () => {
  assert.deepEqual([...REVIEW_ROUTE_OUTPUT_VALUES].sort(), [...CONTRACT_ROUTE_VALUES].sort());
});

test("every published review route round-trips unchanged, the escalated lane included", () => {
  for (const route of CONTRACT_ROUTE_VALUES) {
    const trace = buildDiagnostics(runDir(), { ...CONTEXT, outputs: { ...CONTEXT.outputs, review_route: route } }) as any;
    assert.equal(trace.outputs.review_route, route);
  }
  // A value the contract does not publish stays collapsed.
  for (const value of ["fallback", SLUG_A]) {
    const trace = buildDiagnostics(runDir(), { ...CONTEXT, outputs: { ...CONTEXT.outputs, review_route: value } }) as any;
    assert.equal(trace.outputs.review_route, OTHER, value);
  }
});

test("the escalated lane's route and tier survive the export", () => {
  // The escalated lane publishes the "escalated" route and runs on the
  // "escalated" budget tier; neither may export as "other".
  const base = harness();
  const trace = buildDiagnostics(runDir({
    "tool-harness.json": JSON.stringify({
      ...base,
      tool_budget_tier: "escalated",
      tool_loop_telemetry: { ...(base.tool_loop_telemetry as Record<string, unknown>), route: "escalated" },
    }),
    "review-coverage.json": JSON.stringify({ tool_loop_ran: true, route: "escalated", required_checks: "complete" }),
  }), { ...CONTEXT, outputs: { ...CONTEXT.outputs, review_route: "escalated" } }) as any;
  assert.equal(trace.outputs.review_route, "escalated");
  assert.equal(trace.coverage.route, "escalated");
  assert.equal(trace.harness.primary.tier, "escalated");
  assert.equal(trace.harness.primary.loop.route, "escalated");
});

test("identity is built from exact shapes and configured values, never echoed", () => {
  const trace = buildDiagnostics(runDir({
    "pr-object.json": JSON.stringify({ head: { sha: `${HEAD}\n${OPAQUE_KEY}` }, base: { sha: "main" } }),
    "analysis_engine.txt": `${SLUG_A}@https://llm.internal.example (${SLUG_B})`,
  }), {
    ...CONTEXT, repository: `example-org/example-repo ${OPAQUE_KEY}`, prNumber: "12; rm -rf", headSha: OPAQUE_HEX.slice(0, 39),
    baseSha: BASE, runId: SLUG_C, actionVersion: `v3.11.1-${SLUG_A}`, outputs: { verdict: SLUG_A, review_route: OPAQUE_KEY },
  }) as any;
  assert.deepEqual(trace.identity, {
    repository: null, repository_public: true, pr_number: null, base_sha: BASE, head_sha: null, model: OTHER,
    api_format: OTHER, action_version: null, run_id: null, run_attempt: 1,
  });
  assert.equal(trace.outputs.verdict, OTHER);
  assert.equal(trace.outputs.review_route, OTHER);
  const serialized = JSON.stringify(trace.identity) + JSON.stringify(trace.outputs);
  for (const sentinel of SENTINELS) assert.ok(!serialized.includes(sentinel), `leaked ${sentinel}`);
});

test("a repository not reported public exports no path at all", () => {
  for (const repositoryPublic of [false, undefined]) {
    const trace = buildDiagnostics(runDir(), { ...CONTEXT, repositoryPublic } as never) as any;
    assert.equal(trace.identity.repository_public, false);
    const serialized = JSON.stringify(trace);
    for (const path of TRACKED) assert.ok(!serialized.includes(path), `exported ${path}`);
    assert.deepEqual(trace.harness.primary.tool_calls[0].args.path, { withheld: true, bytes: Buffer.byteLength("src/tools/loop.ts") });
    assert.equal(trace.harness.primary.tool_calls[0].args.offset, 100);
  }
});

test("only an exact tracked file or directory verifies as a public path", () => {
  const paths = new PublicPaths(["src/tools/loop.ts", "README.md"]);
  assert.equal(paths.verified("src/tools/loop.ts"), "src/tools/loop.ts");
  assert.equal(paths.verified("./src/tools/"), "src/tools");
  assert.equal(paths.verified("."), ".");
  for (const hostile of ["src/tools/loop.ts ", "src/tools/loop.ts\n", "src/tools/../../etc/passwd", "/src/tools/loop.ts", "SRC/tools/loop.ts", "src/tools/loop", "", "constructor", "__proto__", 7, null]) {
    assert.equal(paths.verified(hostile), null, JSON.stringify(hostile));
  }
});

test("a run that failed before the harness wrote anything still exports a well-formed trace", () => {
  const trace = buildDiagnostics((name) => (name === "tool-harness.json" ? "{not json" : null), {}) as any;
  assert.equal(trace.schema, DIAGNOSTICS_SCHEMA);
  assert.deepEqual(trace.harness, { primary: null, fallback: null, smart: null });
  assert.equal(trace.final_disposition, null);
  assert.equal(trace.coverage, null);
  assert.deepEqual(trace.obligations, []);
});
