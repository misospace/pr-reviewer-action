/**
 * Effective model-turn allowance for the native review loop.
 *
 * The allowance is one straightforward number: every model call in the loop
 * draws from it (investigation turns, the terminal verdict turn, the one
 * bounded format-repair turn, provider-recovery replacements). These tests
 * wire the PRODUCTION resolver (resolveLoopLimits) into the real loop budget
 * and prove the allowance, its default/ceiling, and bounded exhaustion.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { resolveLoopLimits } from "../src/tools/loop-limits.js";
import {
  runReviewLoop,
  TERMINAL_REVIEW_CONTRACT,
  type ReviewLoopInput,
  type ReviewModelTurn,
  type ReviewToolCallRequest,
  type ReviewToolDispatchOutcome,
  type ReviewToolDispatcher,
} from "../src/tools/review-loop.js";
import type { NormalizedModelResponse, NormalizedUsage } from "../src/model/types.js";

// ---------------------------------------------------------------------------
// Helpers (same injected-boundary pattern as review-loop.test.ts)
// ---------------------------------------------------------------------------

function modelResponse(fields: {
  content?: string;
  calls?: Array<{ id: string; name: string; arguments?: string }>;
  usage?: NormalizedUsage | null;
}): NormalizedModelResponse {
  return {
    id: "resp",
    object: "chat.completion",
    model: "test-model",
    content: fields.content ?? "",
    toolCalls: (fields.calls ?? []).map((call) => ({
      id: call.id,
      type: "function",
      function: { name: call.name, arguments: call.arguments ?? "{}" },
    })),
    finishReason: "stop",
    usage: fields.usage ?? null,
    error: undefined,
  };
}

function verdictContent(decision: string): string {
  return JSON.stringify({
    decision,
    summary: "Reviewed the diff and inspected the affected behavior.",
    findings: [],
  });
}

type ScriptedEntry = NormalizedModelResponse | (() => NormalizedModelResponse);

function scriptedTurn(responses: ScriptedEntry[]): { turn: ReviewModelTurn } {
  let index = 0;
  const turn: ReviewModelTurn = async (request) => {
    const entry = responses[index];
    if (entry !== undefined) {
      index += 1;
      return typeof entry === "function" ? entry() : entry;
    }
    return modelResponse({
      content: "Still reading.",
      calls: [{ id: `c${request.turnIndex}`, name: "read_file", arguments: '{"path":"src/a.ts"}' }],
    });
  };
  return { turn };
}

const benignDispatcher: ReviewToolDispatcher = async (
  _request: ReviewToolCallRequest,
): Promise<ReviewToolDispatchOutcome> => ({ ok: true, output: "file contents here" });

function loopInput(modelTurn: ReviewModelTurn, env: Record<string, string>): ReviewLoopInput {
  const [maxTurns] = resolveLoopLimits(env, "primary");
  return {
    system: "You are a code reviewer.",
    user: "Review the change. " + TERMINAL_REVIEW_CONTRACT,
    budget: { maxTurns, maxToolCalls: 40 },
    modelTurn,
    dispatch: benignDispatcher,
  };
}

function readTurns(count: number): NormalizedModelResponse[] {
  return Array.from({ length: count }, (_, i) =>
    modelResponse({
      content: `Reading file ${i}.`,
      calls: [{ id: `c${i}`, name: "read_file", arguments: `{"path":"src/file-${i}.ts"}` }],
    }));
}

// ---------------------------------------------------------------------------
// The allowance itself
// ---------------------------------------------------------------------------

test("default effective allowance is 12 model turns", () => {
  const [maxTurns, wallClock, explicit] = resolveLoopLimits({}, "primary");
  assert.equal(maxTurns, 12);
  assert.equal(wallClock, 600);
  assert.equal(explicit, false);
});

test("explicit allowance is honored verbatim within the 1..40 bound", () => {
  assert.equal(resolveLoopLimits({ TOOL_MAX_ROUNDS: "40" }, "primary")[0], 40);
  assert.equal(resolveLoopLimits({ TOOL_MAX_ROUNDS: "33" }, "primary")[0], 33, "past the legacy 32 is honored");
  assert.equal(resolveLoopLimits({ TOOL_MAX_ROUNDS: "21" }, "primary")[0], 21, "above the legacy 20 is honored");
  assert.equal(resolveLoopLimits({ TOOL_MAX_ROUNDS: "3" }, "primary")[0], 3);
  assert.equal(resolveLoopLimits({ TOOL_MAX_ROUNDS: "41" }, "primary")[0], 40, "above ceiling clamps");
  assert.equal(resolveLoopLimits({ TOOL_MAX_ROUNDS: "0" }, "primary")[0], 1, "floor clamps");
  assert.equal(resolveLoopLimits({ TOOL_MAX_ROUNDS: "-3" }, "primary")[0], 1, "negative clamps");
  assert.equal(resolveLoopLimits({ TOOL_MAX_ROUNDS: "abc" }, "primary")[0], 12, "malformed falls back to default");
  assert.equal(resolveLoopLimits({ TOOL_MAX_ROUNDS: "10" }, "primary")[2], true, "explicit flag tracks the raw value");
});

// ---------------------------------------------------------------------------
// Production wiring: resolver -> loop budget -> real loop behavior
// ---------------------------------------------------------------------------

test("benign reads past six turns still reach an accepted terminal verdict at the default allowance", async () => {
  // Eight investigation turns (past the legacy six-turn cap) plus the
  // terminal verdict: nine turns, inside the default allowance of 12.
  const { turn } = scriptedTurn([...readTurns(8), modelResponse({ content: verdictContent("approve") })]);
  const outcome = await runReviewLoop(loopInput(turn, {}));
  if (outcome.status !== "verdict") throw new Error(`expected verdict, got ${outcome.status}`);
  assert.equal(outcome.verdict.decision, "approve");
  assert.equal(outcome.counters.turns, 9);
  assert.equal(outcome.verdictTurn, 8);
});

test("an explicit allowance of ten permits eight reads plus the verdict", async () => {
  const { turn } = scriptedTurn([...readTurns(8), modelResponse({ content: verdictContent("request_changes") })]);
  const outcome = await runReviewLoop(loopInput(turn, { TOOL_MAX_ROUNDS: "10" }));
  if (outcome.status !== "verdict") throw new Error(`expected verdict, got ${outcome.status}`);
  assert.equal(outcome.verdict.decision, "request_changes");
  assert.equal(outcome.counters.turns, 9);
});

test("exhaustion stays bounded by the configured allowance", async () => {
  // A model that never settles: the loop must stop at exactly the allowance.
  const { turn } = scriptedTurn([() => modelResponse({
    content: "Reading.",
    calls: [{ id: "cx", name: "read_file", arguments: '{"path":"src/a.ts"}' }],
  })]);
  const outcome = await runReviewLoop(loopInput(turn, { TOOL_MAX_ROUNDS: "4" }));
  assert.notEqual(outcome.status, "verdict", "never settles without a terminal verdict");
  assert.equal(outcome.counters.turns, 4, "turns bounded exactly by the allowance");
});