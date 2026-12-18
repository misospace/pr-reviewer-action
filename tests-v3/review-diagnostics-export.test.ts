import test from "node:test";
import assert from "node:assert/strict";
import { buildDiagnostics, DIAGNOSTICS_SCHEMA, OTHER } from "../scripts/export-review-diagnostics.js";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const SENTINELS = [
  "PRIVATE_PROMPT", "PRIVATE_RESPONSE", "PRIVATE_REASONING", "PRIVATE_SIGNATURE",
  "PRIVATE_KEY", "PRIVATE_UNKNOWN_FIELD", "PRIVATE_UNKNOWN_USAGE",
];

const OUTCOME = {
  version: 1,
  lane: "fallback",
  stop_reason: "verdict",
  turns: 2,
  tool_calls_issued: 3,
  tool_calls_executed: 2,
  tool_calls_refused: 1,
  tool_result_bytes: 120,
  usage: { promptTokens: 400, completionTokens: 90, totalTokens: 490, cacheReadTokens: 10, cacheWriteTokens: 2 },
  budget: { max_turns: 5, max_tool_calls: 8 },
  turn_telemetry: [
    {
      turn: 0, lane: "primary", phase: "investigation", duration_ms: 1200,
      signed_blocks_received: 2, signed_blocks_replayed: 1,
      usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120, cacheReadTokens: 5, cacheWriteTokens: 1, reasoningTokens: 3 },
      failure: "request_timeout",
      prompt: SENTINELS[0], response: SENTINELS[1], reasoning: SENTINELS[2], signature: SENTINELS[3],
      credential: SENTINELS[4], arbitrary: SENTINELS[5],
    },
    {
      turn: 1, lane: "fallback", phase: "closing", duration_ms: 500,
      signed_blocks_received: 0, signed_blocks_replayed: 0,
      usage: { promptTokens: 200, completionTokens: 40, totalTokens: 240, [SENTINELS[6]!]: 1 },
      failure: "provider_in_band_error",
    },
  ],
  arbitrary: SENTINELS[5],
};

function runDir(overrides: Record<string, string> = {}): (name: string) => string | null {
  const files: Record<string, string> = {
    "review-loop-outcome.json": JSON.stringify(OUTCOME),
    "pr-object.json": JSON.stringify({ head: { sha: HEAD }, base: { sha: BASE }, arbitrary: SENTINELS[5] }),
    "final-disposition.json": JSON.stringify({ kind: "incomplete", reason: "material_unknown", nativeEvent: "COMMENT" }),
    "review-coverage.json": JSON.stringify({ tool_loop_ran: true, route: "primary", required_checks: "none" }),
    // Retired harness files must not affect the current projection.
    "tool-harness.json": JSON.stringify({ private: SENTINELS[5] }),
    "tool-harness.fallback.json": JSON.stringify({ private: SENTINELS[5] }),
    ...overrides,
  };
  return (name) => files[name] ?? null;
}

const CONTEXT = {
  repositoryPublic: true,
  repository: "example-org/example-repo",
  prNumber: "1921",
  actionVersion: "v3.11.1-dev+e81aa3c",
};

test("projects allowlisted v4 outcome fields and turn telemetry, preserving the actual lane", () => {
  const trace = buildDiagnostics(runDir(), CONTEXT) as any;
  assert.equal(trace.schema, DIAGNOSTICS_SCHEMA);
  assert.equal(trace.outputs.review_route, "fallback");
  assert.equal(trace.identity.repository, "example-org/example-repo");
  assert.equal(trace.final_disposition.kind, "incomplete");
  assert.deepEqual(trace.review_loop, {
    lane: "fallback",
    stop_reason: "verdict",
    turns: 2,
    tool_calls_issued: 3,
    tool_calls_executed: 2,
    tool_calls_refused: 1,
    tool_result_bytes: 120,
    usage: { promptTokens: 400, completionTokens: 90, totalTokens: 490, cacheReadTokens: 10, cacheWriteTokens: 2 },
    budget: { max_turns: 5, max_tool_calls: 8 },
    turn_telemetry: [
      {
        turn: 0, lane: "primary", phase: "investigation", duration_ms: 1200,
        signed_blocks_received: 2, signed_blocks_replayed: 1,
        usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120, cacheReadTokens: 5, cacheWriteTokens: 1, reasoningTokens: 3 },
        failure: "request_timeout",
      },
      {
        turn: 1, lane: "fallback", phase: "closing", duration_ms: 500,
        signed_blocks_received: 0, signed_blocks_replayed: 0,
        usage: { promptTokens: 200, completionTokens: 40, totalTokens: 240 },
        failure: "provider_in_band_error",
      },
    ],
  });
  assert.equal("harness" in trace, false);
});

test("hostile and unknown outcome data, including content, keys, reasoning, and signatures, is never emitted", () => {
  const trace = buildDiagnostics(runDir(), CONTEXT);
  const serialized = JSON.stringify(trace);
  for (const sentinel of SENTINELS) assert.ok(!serialized.includes(sentinel), `leaked ${sentinel}`);
  assert.deepEqual(Object.keys((trace as any).review_loop.turn_telemetry[0]).sort(), [
    "duration_ms", "failure", "lane", "phase", "signed_blocks_received", "signed_blocks_replayed", "turn", "usage",
  ]);
});

test("unknown enum values and invalid counters are withheld as safe values", () => {
  const outcome = {
    lane: "PRIVATE_LANE", stop_reason: "PRIVATE_STOP", turns: -1,
    usage: { promptTokens: -1, cacheReadTokens: "PRIVATE_USAGE" },
    turn_telemetry: [{
      turn: -1, lane: "PRIVATE_LANE", phase: "PRIVATE_PHASE", duration_ms: -4,
      signed_blocks_received: "PRIVATE_COUNT", signed_blocks_replayed: 1,
      usage: { promptTokens: -1, completionTokens: 2, secret: "PRIVATE_UNKNOWN_USAGE" },
      failure: "PRIVATE_FAILURE", content: "PRIVATE_RESPONSE",
    }],
  };
  const trace = buildDiagnostics(runDir({ "review-loop-outcome.json": JSON.stringify(outcome) }), CONTEXT) as any;
  assert.deepEqual(trace.review_loop, {
    lane: OTHER, stop_reason: OTHER, turns: null,
    tool_calls_issued: null, tool_calls_executed: null, tool_calls_refused: null, tool_result_bytes: null,
    usage: { promptTokens: null, cacheReadTokens: null },
    budget: null,
    turn_telemetry: [{
      turn: null, lane: OTHER, phase: OTHER, duration_ms: null,
      signed_blocks_received: null, signed_blocks_replayed: 1,
      usage: { promptTokens: null, completionTokens: 2 }, failure: OTHER,
    }],
  });
});

test("malformed or absent current outcome is empty and retired harness artifacts are ignored", () => {
  const trace = buildDiagnostics((name) => name === "tool-harness.json" ? JSON.stringify(OUTCOME) : null, {}) as any;
  assert.equal(trace.review_loop, null);
  assert.equal("harness" in trace, false);
});
