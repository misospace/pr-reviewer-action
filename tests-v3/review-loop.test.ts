import test from "node:test";
import { normalizeNonStreamedResponse } from "../src/transport/transport.js";
import assert from "node:assert/strict";
import {
  ContextLimitRefusedError,
  parseTerminalReviewVerdict,
  runReviewLoop,
  ReviewLoopAvailabilityError,
  TERMINAL_REVIEW_CONTRACT,
  type ReviewLoopInput,
  type ReviewLoopTurnRequest,
  type ReviewModelTurn,
  type ReviewToolCallRequest,
  type ReviewToolDispatchOutcome,
  type ReviewToolDispatcher,
} from "../src/tools/review-loop.js";
import { Conversation, type ConversationEvent } from "../src/model/conversation.js";
import type { NormalizedModelResponse, NormalizedToolCall, NormalizedUsage } from "../src/model/types.js";
import { TransportFailure } from "../src/transport/http.js";
import { providerUnavailable } from "../src/run/stages.js";

// ---------------------------------------------------------------------------
// Helpers — every boundary is injected; no network, no model, no harness.
// ---------------------------------------------------------------------------

type ToolResultEvent = Extract<ConversationEvent, { kind: "tool_result" }>;
type TurnNoteEvent = Extract<ConversationEvent, { kind: "turn_note" }>;

function modelResponse(fields: {
  content?: string;
  calls?: Array<{ id: string; name: string; arguments?: string }>;
  finishReason?: string;
  error?: unknown;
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
    finishReason: fields.finishReason ?? "stop",
    usage: fields.usage ?? null,
    error: fields.error,
  };
}

function verdictContent(decision: string, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    decision,
    summary: "Reviewed the diff and inspected the affected behavior.",
    findings: [],
    ...overrides,
  });
}

type ScriptedEntry = NormalizedModelResponse | ((request: ReviewLoopTurnRequest) => NormalizedModelResponse);

function scriptedTurn(responses: ScriptedEntry[]): { turn: ReviewModelTurn; requests: ReviewLoopTurnRequest[] } {
  const requests: ReviewLoopTurnRequest[] = [];
  let index = 0;
  const turn: ReviewModelTurn = async (request) => {
    requests.push(request);
    const entry = responses[index];
    index += 1;
    if (entry === undefined) throw new Error(`scripted responses exhausted (turn ${request.turnIndex})`);
    return typeof entry === "function" ? entry(request) : entry;
  };
  return { turn, requests };
}

function recordingDispatcher(
  handler: (call: ReviewToolCallRequest) => ReviewToolDispatchOutcome,
): { dispatch: ReviewToolDispatcher; calls: NormalizedToolCall[] } {
  const calls: NormalizedToolCall[] = [];
  const dispatch: ReviewToolDispatcher = async (request) => {
    calls.push(request.call);
    return handler(request);
  };
  return { dispatch, calls };
}

function baseInput(overrides: Partial<ReviewLoopInput> & Pick<ReviewLoopInput, "modelTurn">): ReviewLoopInput {
  return {
    system: "You are a code reviewer.",
    user: "Review the change. " + TERMINAL_REVIEW_CONTRACT,
    budget: { maxTurns: 6, maxToolCalls: 8 },
    ...overrides,
  };
}

function toolResults(conversation: Conversation): ToolResultEvent[] {
  return conversation.events.filter((event): event is ToolResultEvent => event.kind === "tool_result");
}

function turnNotes(conversation: Conversation): TurnNoteEvent[] {
  return conversation.events.filter((event): event is TurnNoteEvent => event.kind === "turn_note");
}

function invalidKindOf(content: string): string {
  const parsed = parseTerminalReviewVerdict(content);
  if (parsed.ok) throw new Error("expected an invalid terminal verdict");
  return parsed.kind;
}

// ---------------------------------------------------------------------------
// Natural termination
// ---------------------------------------------------------------------------

test("a natural terminal verdict ends the loop on the first turn", async () => {
  const { turn, requests } = scriptedTurn([modelResponse({ content: verdictContent("approve") })]);
  const outcome = await runReviewLoop(baseInput({ modelTurn: turn }));
  if (outcome.status !== "verdict") throw new Error(`expected verdict, got ${outcome.status}`);
  assert.equal(outcome.verdict.decision, "approve");
  assert.equal(outcome.verdict.summary, "Reviewed the diff and inspected the affected behavior.");
  assert.deepEqual(outcome.verdict.findings, []);
  assert.deepEqual(outcome.verdict.unknowns, []);
  assert.deepEqual(outcome.verdict.priorFindingChecks, []);
  assert.equal(outcome.verdictTurn, 0);
  assert.equal(outcome.counters.turns, 1);
  assert.equal(outcome.counters.toolCallsIssued, 0);
  assert.equal(requests.length, 1);
  assert.equal(outcome.conversation.events.filter((event) => event.kind === "assistant_text").length, 1);
  assert.equal(outcome.conversation.openToolCallIds().size, 0);
  assert.ok(outcome.conversation instanceof Conversation);
});

test("INCOMPLETE with a named merge-critical unknown is a valid terminal verdict", async () => {
  const { turn } = scriptedTurn([
    modelResponse({
      content: verdictContent("incomplete", { unknowns: ["Does the migration run against the old schema?"] }),
    }),
  ]);
  const outcome = await runReviewLoop(baseInput({ modelTurn: turn }));
  if (outcome.status !== "verdict") throw new Error(`expected verdict, got ${outcome.status}`);
  assert.equal(outcome.verdict.decision, "incomplete");
  assert.deepEqual(outcome.verdict.unknowns, ["Does the migration run against the old schema?"]);
});

test("prior finding answers and full citations pass through to the verdict", async () => {
  const { turn } = scriptedTurn([
    modelResponse({
      content: verdictContent("request_changes", {
        findings: [{ citation: "src/a.ts:10-25", severity: "blocker", explanation: "Drops rows when the cursor resets." }],
        priorFindingChecks: [
          { id: "pf-1", state: "persists", citation: "src/a.ts:12", explanation: "Still drops rows." },
          { id: "pf-2", state: "resolved" },
        ],
      }),
    }),
  ]);
  const outcome = await runReviewLoop(baseInput({ modelTurn: turn }));
  if (outcome.status !== "verdict") throw new Error(`expected verdict, got ${outcome.status}`);
  assert.deepEqual(outcome.verdict.findings, [
    { citation: "src/a.ts:10-25", severity: "blocker", explanation: "Drops rows when the cursor resets." },
  ]);
  assert.deepEqual(outcome.verdict.priorFindingChecks, [
    { id: "pf-1", state: "persists", citation: "src/a.ts:12", explanation: "Still drops rows." },
    { id: "pf-2", state: "resolved" },
  ]);
});

test("an investigation turn executes bounded calls, then a natural verdict ends the run", async () => {
  const { turn, requests } = scriptedTurn([
    modelResponse({
      content: "Let me look at the handler.",
      calls: [{ id: "c1", name: "read_file", arguments: '{"path":"src/a.ts"}' }],
    }),
    modelResponse({
      content: verdictContent("request_changes", {
        findings: [{ citation: "src/a.ts:42", severity: "major", explanation: "Null dereference when the list is empty." }],
      }),
    }),
  ]);
  const { dispatch, calls } = recordingDispatcher(() => ({ ok: true, output: "file contents here" }));
  const outcome = await runReviewLoop(baseInput({ modelTurn: turn, dispatch }));
  if (outcome.status !== "verdict") throw new Error(`expected verdict, got ${outcome.status}`);
  assert.equal(outcome.verdict.decision, "request_changes");
  assert.deepEqual(outcome.verdict.findings, [
    { citation: "src/a.ts:42", severity: "major", explanation: "Null dereference when the list is empty." },
  ]);
  assert.equal(outcome.verdictTurn, 1);
  assert.equal(outcome.counters.toolCallsExecuted, 1);
  assert.deepEqual(
    calls.map((call) => call.function.name),
    ["read_file"],
  );
  const results = toolResults(outcome.conversation);
  assert.equal(results.length, 1);
  assert.equal(results[0]?.content, "file contents here");
  assert.equal(results[0]?.is_error, false);
  assert.equal(results[0]?.call_id, "c1");
  assert.equal(requests.length, 2);
  assert.equal(requests[1]?.turnIndex, 1);
  assert.equal(outcome.counters.toolCallsIssued, outcome.counters.toolCallsExecuted + outcome.counters.toolCallsRefused);
  assert.equal(outcome.conversation.openToolCallIds().size, 0);
});

// ---------------------------------------------------------------------------
// Mixed call/text is never authoritative
// ---------------------------------------------------------------------------

test("verdict-looking text alongside tool calls executes the calls and never authorizes", async () => {
  const { turn } = scriptedTurn([
    modelResponse({ content: verdictContent("approve"), calls: [{ id: "c1", name: "git_grep", arguments: "{}" }] }),
    modelResponse({ content: verdictContent("request_changes") }),
  ]);
  const { dispatch, calls } = recordingDispatcher(() => ({ ok: true, output: "no matches" }));
  const outcome = await runReviewLoop(baseInput({ modelTurn: turn, dispatch }));
  if (outcome.status !== "verdict") throw new Error(`expected verdict, got ${outcome.status}`);
  // The verdict is the SECOND turn's; the mixed turn's approve text stayed history.
  assert.equal(outcome.verdict.decision, "request_changes");
  assert.equal(outcome.verdictTurn, 1);
  assert.equal(calls.length, 1);
  assert.equal(outcome.conversation.events.filter((event) => event.kind === "assistant_text").length, 2);
});

test("a malformed call alongside valid verdict text never authorizes", async () => {
  const mixed = modelResponse({ content: verdictContent("approve") });
  mixed.toolCalls = [
    { id: "", type: "function", function: { name: "read_file", arguments: "{}" } } as unknown as NormalizedToolCall,
  ];
  const { turn } = scriptedTurn([mixed, modelResponse({ content: verdictContent("request_changes") })]);
  const { dispatch, calls } = recordingDispatcher(() => ({ ok: true, output: "x" }));
  const outcome = await runReviewLoop(baseInput({ modelTurn: turn, dispatch }));
  if (outcome.status !== "verdict") throw new Error(`expected verdict, got ${outcome.status}`);
  // The verdict is the SECOND turn's; the mixed turn's approve text stays
  // history because its raw call list — malformed or not — makes it an
  // investigation turn.
  assert.equal(outcome.verdict.decision, "request_changes");
  assert.equal(outcome.verdictTurn, 1);
  assert.equal(calls.length, 0);
  assert.equal(outcome.counters.toolCallsIssued, 1);
  assert.equal(outcome.counters.toolCallsRefused, 1);
  assert.equal(outcome.counters.toolCallsExecuted, 0);
  assert.equal(outcome.conversation.events.some((event) => event.kind === "assistant_tool_calls"), false);
});

test("duplicate call ids are never dispatched", async () => {
  const { turn } = scriptedTurn([
    modelResponse({
      content: "",
      calls: [
        { id: "c1", name: "read_file", arguments: "{}" },
        { id: "c1", name: "read_file", arguments: '{"path":"other.ts"}' },
      ],
    }),
    modelResponse({ content: verdictContent("approve") }),
  ]);
  const { dispatch, calls } = recordingDispatcher(() => ({ ok: true, output: "x" }));
  const outcome = await runReviewLoop(baseInput({ modelTurn: turn, dispatch }));
  if (outcome.status !== "verdict") throw new Error(`expected verdict, got ${outcome.status}`);
  assert.equal(calls.length, 0);
  assert.equal(outcome.counters.toolCallsIssued, 2);
  assert.equal(outcome.counters.toolCallsExecuted, 0);
  assert.equal(outcome.counters.toolCallsRefused, 2);
  assert.equal(outcome.conversation.events.some((event) => event.kind === "assistant_tool_calls"), false);
  assert.equal(toolResults(outcome.conversation).length, 0);
  assert.equal(outcome.conversation.openToolCallIds().size, 0);
});

test("an ambiguous duplicate suppresses only its own id", async () => {
  const { turn } = scriptedTurn([
    modelResponse({
      content: "",
      calls: [
        { id: "c1", name: "read_file", arguments: "{}" },
        { id: "c1", name: "read_file", arguments: "{}" },
        { id: "c2", name: "git_grep", arguments: "{}" },
      ],
    }),
    modelResponse({ content: verdictContent("approve") }),
  ]);
  const { dispatch, calls } = recordingDispatcher(() => ({ ok: true, output: "x" }));
  const outcome = await runReviewLoop(baseInput({ modelTurn: turn, dispatch }));
  if (outcome.status !== "verdict") throw new Error(`expected verdict, got ${outcome.status}`);
  assert.deepEqual(calls.map((call) => call.id), ["c2"]);
  assert.equal(outcome.counters.toolCallsIssued, 3);
  assert.equal(outcome.counters.toolCallsExecuted, 1);
  assert.equal(outcome.counters.toolCallsRefused, 2);
  const results = toolResults(outcome.conversation);
  assert.deepEqual(results.map((result) => result.call_id), ["c2"]);
  assert.equal(outcome.conversation.openToolCallIds().size, 0);
});

// ---------------------------------------------------------------------------
// One bounded invalid-format recovery
// ---------------------------------------------------------------------------

test("normalization cannot turn a malformed investigation reply into a verdict", async () => {
  const content = verdictContent("approve");
  const replies = [
    { choices: [{ message: { content, tool_calls: [{}] }, finish_reason: "stop" }] },
    { content: [{ type: "text", text: content }, { type: "tool_use" }], stop_reason: "end_turn" },
  ];
  for (const reply of replies) {
    const { turn } = scriptedTurn([normalizeNonStreamedResponse(reply)]);
    const outcome = await runReviewLoop(baseInput({ modelTurn: turn, budget: { maxTurns: 1, maxToolCalls: 1 } }));
    assert.equal(outcome.status, "unavailable");
  }
});

test("an unusable terminal reply gets exactly one format recovery", async () => {
  const { turn } = scriptedTurn([
    modelResponse({ content: "Looks good to me, approving." }),
    modelResponse({ content: verdictContent("approve") }),
  ]);
  const outcome = await runReviewLoop(baseInput({ modelTurn: turn }));
  if (outcome.status !== "verdict") throw new Error(`expected verdict, got ${outcome.status}`);
  const notes = turnNotes(outcome.conversation);
  assert.equal(notes.length, 1);
  assert.match(notes[0]?.content ?? "", /not_json/);
  assert.ok((notes[0]?.content ?? "").includes(TERMINAL_REVIEW_CONTRACT));
  assert.equal(outcome.counters.turns, 2);
});

test("semantic validation shares the format repair and returns the accepted result", async () => {
  const { turn } = scriptedTurn([
    modelResponse({ content: verdictContent("approve") }),
    modelResponse({ content: verdictContent("request_changes") }),
  ]);
  const accepted = { event: "REQUEST_CHANGES" };
  const result = await runReviewLoop({
    ...baseInput({ modelTurn: turn }),
    validateTerminal: async (verdict) => verdict.decision === "request_changes"
      ? { ok: true, accepted }
      : { ok: false },
  });
  assert.equal(result.status, "verdict");
  if (result.status !== "verdict") return;
  assert.equal(result.accepted, accepted);
  assert.equal(turnNotes(result.conversation).length, 1);
  assert.match(turnNotes(result.conversation)[0]?.content ?? "", /terminal_validation_failed/);
});

test("closing refuses tools even alongside a valid verdict and explains the refusal once", async () => {
  const mixed = modelResponse({
    content: verdictContent("approve"),
    calls: [{ id: "c1", name: "read_file", arguments: '{"path":"src/a.ts"}' }],
  });
  const { turn } = scriptedTurn([mixed, mixed]);
  const outcome = await runReviewLoop(baseInput({
    budget: { maxTurns: 3, investigationTurns: 0, maxToolCalls: 8 },
    modelTurn: turn,
    dispatch: async () => assert.fail("closing cannot execute tools"),
  }));
  if (outcome.status !== "unavailable") assert.fail("a mixed reply cannot approve");
  assert.equal(outcome.invalidKind, "tool_call_during_closing");
  assert.equal(outcome.counters.toolCallsRefused, 2);
  assert.equal(outcome.counters.toolCallsExecuted, 0);
  const notes = turnNotes(outcome.conversation);
  assert.equal(notes.length, 1);
  assert.match(notes[0]!.content, /Tools are unavailable during closing/);
  assert.ok(notes[0]!.content.includes(TERMINAL_REVIEW_CONTRACT));
});

test("a second unusable terminal reply ends the review unavailable, never salvaged", async () => {
  const { turn } = scriptedTurn([
    modelResponse({ content: "I think it is fine" }),
    modelResponse({ content: "still not json" }),
  ]);
  const outcome = await runReviewLoop(baseInput({ modelTurn: turn }));
  if (outcome.status !== "unavailable") throw new Error(`expected unavailable, got ${outcome.status}`);
  assert.equal(outcome.reason, "invalid_format");
  assert.equal(outcome.invalidKind, "not_json");
  assert.equal(outcome.counters.turns, 2);
  assert.equal(turnNotes(outcome.conversation).length, 1);
});

test("the format recovery draws from the same turn allowance", async () => {
  const { turn } = scriptedTurn([
    modelResponse({ content: "first prose reply" }),
    modelResponse({ content: "second prose reply" }),
  ]);
  const outcome = await runReviewLoop(
    baseInput({ modelTurn: turn, budget: { maxTurns: 2, maxToolCalls: 8 } }),
  );
  if (outcome.status !== "unavailable") throw new Error(`expected unavailable, got ${outcome.status}`);
  // The recovery turn consumed the last allowance: exhaustion outranks the
  // format reason, and no second recovery is offered.
  assert.equal(outcome.reason, "budget_exhausted");
  assert.equal(outcome.invalidKind, undefined);
  assert.equal(outcome.counters.turns, 2);
  assert.equal(turnNotes(outcome.conversation).length, 1);
});

test("the recovery turn may investigate, and a later invalid reply still ends unavailable", async () => {
  const { turn } = scriptedTurn([
    modelResponse({ content: "prose reply" }),
    modelResponse({ content: "", calls: [{ id: "c1", name: "find_files", arguments: "{}" }] }),
    modelResponse({ content: '{"decision":"maybe","summary":"x","findings":[]}' }),
  ]);
  const { dispatch } = recordingDispatcher(() => ({ ok: true, output: "ok" }));
  const outcome = await runReviewLoop(baseInput({ modelTurn: turn, dispatch }));
  if (outcome.status !== "unavailable") throw new Error(`expected unavailable, got ${outcome.status}`);
  assert.equal(outcome.reason, "invalid_format");
  assert.equal(outcome.invalidKind, "invalid_decision");
  assert.equal(outcome.counters.turns, 3);
  assert.equal(outcome.counters.toolCallsExecuted, 1);
  assert.equal(turnNotes(outcome.conversation).length, 1);
});

test("a truncated finish is never a terminal verdict", async () => {
  const { turn } = scriptedTurn([
    modelResponse({ content: verdictContent("approve"), finishReason: "length" }),
    modelResponse({ content: verdictContent("approve"), finishReason: "max_tokens" }),
  ]);
  const outcome = await runReviewLoop(baseInput({ modelTurn: turn }));
  if (outcome.status !== "unavailable") throw new Error(`expected unavailable, got ${outcome.status}`);
  assert.equal(outcome.reason, "invalid_format");
  assert.equal(outcome.invalidKind, "truncated_finish");
  const notes = turnNotes(outcome.conversation);
  assert.equal(notes.length, 1);
  assert.match(notes[0]?.content ?? "", /truncated_finish/);
});

// ---------------------------------------------------------------------------
// Strict verdict parsing — field types only; consistency is the boundary's
// ---------------------------------------------------------------------------

test("contradictory decisions parse faithfully — consistency is the boundary's call", () => {
  // Approve over a material finding, unnamed INCOMPLETE, unknowns under a
  // complete decision: all valid SHAPES the loop carries over untouched. The
  // boundary rejects them as review_inconsistent and its caller's bounded
  // recovery decides; the parser never erases a claimed defect.
  const approveWithBlocker = parseTerminalReviewVerdict(
    verdictContent("approve", { findings: [{ citation: "src/a.ts:1", severity: "blocker", explanation: "breaks" }] }),
  );
  assert.equal(approveWithBlocker.ok, true);
  const unnamedIncomplete = parseTerminalReviewVerdict(verdictContent("incomplete"));
  assert.equal(unnamedIncomplete.ok, true);
  const approveWithUnknowns = parseTerminalReviewVerdict(verdictContent("approve", { unknowns: ["one question"] }));
  assert.equal(approveWithUnknowns.ok, true);
});

test("the strict parser rejects malformed shapes and non-raw JSON", () => {
  assert.equal(invalidKindOf(""), "empty_response");
  assert.equal(invalidKindOf("   "), "empty_response");
  assert.equal(invalidKindOf('```json\n{"decision":"approve","summary":"r","findings":[]}\n```'), "not_json");
  assert.equal(invalidKindOf('[{"decision":"approve"}]'), "not_object");
  assert.equal(invalidKindOf("null"), "not_object");
  assert.equal(invalidKindOf('{"summary":"r","findings":[]}'), "missing_decision");
  assert.equal(invalidKindOf('{"decision":"APPROVE","summary":"r","findings":[]}'), "invalid_decision");
  assert.equal(invalidKindOf('{"decision":"approve","summary":"  ","findings":[]}'), "empty_summary");
  assert.equal(invalidKindOf('{"decision":"approve","summary":"r"}'), "missing_findings");
  assert.equal(invalidKindOf('{"decision":"approve","summary":"r","findings":"nope"}'), "missing_findings");
  assert.equal(invalidKindOf('{"decision":"approve","summary":"r","findings":[7]}'), "invalid_findings");
  // Every finding needs citation, a recognized severity, and explanation.
  assert.equal(invalidKindOf('{"decision":"approve","summary":"r","findings":[{"severity":"blocker","explanation":"s"}]}'), "invalid_findings");
  assert.equal(invalidKindOf('{"decision":"approve","summary":"r","findings":[{"citation":"a.ts:1","severity":"blocker"}]}'), "invalid_findings");
  assert.equal(invalidKindOf('{"decision":"approve","summary":"r","findings":[{"citation":"  ","severity":"minor","explanation":"s"}]}'), "invalid_findings");
  assert.equal(invalidKindOf('{"decision":"approve","summary":"r","findings":[{"citation":"a.ts:1","severity":"critical","explanation":"s"}]}'), "invalid_findings");
  assert.equal(invalidKindOf('{"decision":"approve","summary":"r","findings":[{"citation":"a.ts:1","severity":"minor","explanation":""}]}'), "invalid_findings");
  assert.equal(invalidKindOf('{"decision":"approve","summary":"r","findings":[],"unknowns":"nope"}'), "invalid_unknowns");
  assert.equal(invalidKindOf('{"decision":"approve","summary":"r","findings":[],"unknowns":[1]}'), "invalid_unknowns");
  assert.equal(invalidKindOf('{"decision":"approve","summary":"r","findings":[],"priorFindingChecks":"nope"}'), "invalid_prior_finding_checks");
  assert.equal(invalidKindOf('{"decision":"approve","summary":"r","findings":[],"priorFindingChecks":[{"state":"persists"}]}'), "invalid_prior_finding_checks");
  assert.equal(invalidKindOf('{"decision":"approve","summary":"r","findings":[],"priorFindingChecks":[{"id":"pf-1","state":"fixed"}]}'), "invalid_prior_finding_checks");
  assert.equal(invalidKindOf('{"decision":"approve","summary":"r","findings":[],"priorFindingChecks":[{"id":"pf-1","state":"persists","citation":42}]}'), "invalid_prior_finding_checks");
});

test("prior-finding rows accept absent or null evidence fields", () => {
  const parsed = parseTerminalReviewVerdict(
    '{"decision":"incomplete","summary":"s","findings":[],"priorFindingChecks":[{"id":"pf-1","state":"resolved","citation":null,"explanation":null},{"id":"pf-2","state":"persists"}]}',
  );
  if (!parsed.ok) throw new Error("expected a valid terminal verdict");
  assert.deepEqual(parsed.verdict.priorFindingChecks, [
    { id: "pf-1", state: "resolved" },
    { id: "pf-2", state: "persists" },
  ]);
});

test("the strict parser trims values and ignores extra keys", () => {
  const parsed = parseTerminalReviewVerdict(
    '{"decision":"incomplete","summary":"  prose  ","findings":[],"unknowns":[" q1 "],"extra":{"ignored":true}}',
  );
  if (!parsed.ok) throw new Error("expected a valid terminal verdict");
  assert.equal(parsed.verdict.summary, "prose");
  assert.deepEqual(parsed.verdict.unknowns, ["q1"]);
  assert.deepEqual(parsed.verdict.priorFindingChecks, []);
});

// ---------------------------------------------------------------------------
// Shared resource limits
// ---------------------------------------------------------------------------

test("the shared turn budget stops the run without a verdict", async () => {
  const { turn } = scriptedTurn([
    modelResponse({ content: "", calls: [{ id: "c1", name: "read_file", arguments: "{}" }] }),
  ]);
  const { dispatch } = recordingDispatcher(() => ({ ok: true, output: "x" }));
  const outcome = await runReviewLoop(
    baseInput({ modelTurn: turn, dispatch, budget: { maxTurns: 1, maxToolCalls: 8 } }),
  );
  if (outcome.status !== "unavailable") throw new Error(`expected unavailable, got ${outcome.status}`);
  assert.equal(outcome.reason, "budget_exhausted");
  assert.equal(outcome.counters.turns, 1);
  assert.equal(outcome.counters.toolCallsExecuted, 1);
  assert.equal(outcome.conversation.openToolCallIds().size, 0);
});

test("the shared tool-call cap refuses the overflow with error results", async () => {
  const { turn } = scriptedTurn([
    modelResponse({
      content: "",
      calls: [
        { id: "c1", name: "read_file", arguments: "{}" },
        { id: "c2", name: "read_file", arguments: "{}" },
        { id: "c3", name: "git_grep", arguments: "{}" },
      ],
    }),
    modelResponse({ content: verdictContent("approve") }),
  ]);
  const { dispatch, calls } = recordingDispatcher(() => ({ ok: true, output: "x" }));
  const outcome = await runReviewLoop(
    baseInput({ modelTurn: turn, dispatch, budget: { maxTurns: 6, maxToolCalls: 2 } }),
  );
  if (outcome.status !== "verdict") throw new Error(`expected verdict, got ${outcome.status}`);
  assert.equal(calls.length, 2);
  assert.equal(outcome.counters.toolCallsIssued, 3);
  assert.equal(outcome.counters.toolCallsExecuted, 2);
  assert.equal(outcome.counters.toolCallsRefused, 1);
  assert.equal(outcome.counters.toolCallsIssued, outcome.counters.toolCallsExecuted + outcome.counters.toolCallsRefused);
  const results = toolResults(outcome.conversation);
  assert.equal(results.length, 3);
  assert.equal(results[2]?.call_id, "c3");
  assert.equal(results[2]?.is_error, true);
  assert.match(results[2]?.content ?? "", /budget exhausted/);
});

test("the shared tool-result byte cap truncates appended results", async () => {
  const { turn } = scriptedTurn([
    modelResponse({ content: "", calls: [{ id: "c1", name: "read_file", arguments: "{}" }] }),
    modelResponse({ content: verdictContent("approve") }),
  ]);
  const { dispatch } = recordingDispatcher(() => ({ ok: true, output: "y".repeat(500) }));
  const outcome = await runReviewLoop(
    baseInput({ modelTurn: turn, dispatch, budget: { maxTurns: 6, maxToolCalls: 8, maxToolResultBytes: 40 } }),
  );
  if (outcome.status !== "verdict") throw new Error(`expected verdict, got ${outcome.status}`);
  const results = toolResults(outcome.conversation);
  assert.ok((results[0]?.content.length ?? 999) <= 40);
  assert.ok(outcome.counters.toolResultBytes <= 40);
});

test("a local context refusal ends the run explicitly — no recovery, no second turn", async () => {
  // The payload seam refuses an over-budget rendered request BEFORE sending;
  // the loop maps the typed refusal to an explicit unavailable ending — never
  // a format recovery, provider retry, or fallback relaunch.
  let calls = 0;
  let recoveryConsulted = 0;
  const turn: ReviewModelTurn = async () => {
    calls += 1;
    throw new ContextLimitRefusedError();
  };
  const outcome = await runReviewLoop(
    baseInput({
      modelTurn: turn,
      budget: { maxTurns: 6, maxToolCalls: 8 },
      recoverModelTurn: () => { recoveryConsulted += 1; return undefined; },
    }),
  );
  if (outcome.status !== "unavailable") throw new Error(`expected unavailable, got ${outcome.status}`);
  assert.equal(outcome.reason, "context_limit_exceeded");
  assert.equal(turnNotes(outcome.conversation).length, 0);
  assert.equal(outcome.counters.turns, 1);
  assert.equal(calls, 1, "the refused turn was not retried");
  assert.equal(recoveryConsulted, 0, "provider recovery was never consulted for a local refusal");
});

test("usage is recorded as telemetry and never gates the loop", async () => {
  // Request-size admission lives at the production payload seam now; the loop
  // records usage/cache telemetry without letting it stop or shorten anything.
  const { turn } = scriptedTurn([
    modelResponse({
      content: "",
      calls: [{ id: "c1", name: "read_file", arguments: "{}" }],
      usage: { promptTokens: 2000, completionTokens: 100, totalTokens: 2100 },
    }),
    modelResponse({
      content: "",
      calls: [{ id: "c2", name: "read_file", arguments: "{}" }],
      usage: { promptTokens: 2000, completionTokens: 100, totalTokens: 2100 },
    }),
    modelResponse({
      content: verdictContent("approve"),
      usage: { promptTokens: 2000, completionTokens: 50, totalTokens: 2050 },
    }),
  ]);
  const outcome = await runReviewLoop(
    baseInput({ modelTurn: turn, budget: { maxTurns: 6, maxToolCalls: 8 } }),
  );
  if (outcome.status !== "verdict") throw new Error(`expected verdict, got ${outcome.status}`);
  assert.equal(outcome.verdict.decision, "approve");
  assert.ok(outcome.usage.totalTokens > 3000, "cumulative usage is recorded as telemetry");
});

test("tool dispatch fan-out respects the concurrency bound and issue order", async () => {
  const { turn } = scriptedTurn([
    modelResponse({
      content: "",
      calls: [
        { id: "c1", name: "read_file", arguments: "{}" },
        { id: "c2", name: "read_file", arguments: "{}" },
        { id: "c3", name: "read_file", arguments: "{}" },
      ],
    }),
    modelResponse({ content: verdictContent("approve") }),
  ]);
  let inFlight = 0;
  let maxInFlight = 0;
  const dispatch: ReviewToolDispatcher = async (request) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      return { ok: true, output: request.call.id };
    } finally {
      inFlight -= 1;
    }
  };
  const outcome = await runReviewLoop(
    baseInput({ modelTurn: turn, dispatch, budget: { maxTurns: 6, maxToolCalls: 8, maxToolConcurrency: 1 } }),
  );
  if (outcome.status !== "verdict") throw new Error(`expected verdict, got ${outcome.status}`);
  assert.equal(maxInFlight, 1);
  assert.equal(outcome.counters.toolCallsExecuted, 3);
  const results = toolResults(outcome.conversation);
  assert.deepEqual(results.map((result) => result.call_id), ["c1", "c2", "c3"]);
  assert.deepEqual(results.map((result) => result.content), ["c1", "c2", "c3"]);
});

// ---------------------------------------------------------------------------
// Typed availability for the outer transport
// ---------------------------------------------------------------------------

test("a rejecting model turn surfaces as the typed availability error", async () => {
  const down = new Error("endpoint down");
  await assert.rejects(
    runReviewLoop(baseInput({ modelTurn: async () => { throw down; } })),
    (error: unknown) => {
      assert.ok(error instanceof ReviewLoopAvailabilityError);
      assert.equal(error.name, "ReviewLoopAvailabilityError");
      assert.equal(error.cause, down);
      assert.equal(error.turnsCompleted, 0);
      assert.equal(error.toolCallsExecuted, 0);
      assert.ok(error.conversation instanceof Conversation);
      return true;
    },
  );
});

test("an error body from the model turn surfaces as the typed availability error", async () => {
  const body = { message: "upstream 500" };
  await assert.rejects(
    runReviewLoop(baseInput({ modelTurn: async () => modelResponse({ error: body }) })),
    (error: unknown) => {
      assert.ok(error instanceof ReviewLoopAvailabilityError);
      assert.equal(error.cause, body);
      // The provider error body never enters the model conversation: only
      // the first user message was appended before the failure.
      assert.equal(error.conversation.events.length, 1);
      assert.equal(error.conversation.events[0]?.kind, "user");
      return true;
    },
  );
});

test("provider recovery keeps tool evidence and the spent format repair", async () => {
  const down = new Error("endpoint down mid-run");
  const { turn } = scriptedTurn([
    modelResponse({ content: "", calls: [{ id: "c1", name: "read_file", arguments: "{}" }] }),
    modelResponse({ content: "not a verdict" }),
    () => { throw down; },
  ]);
  const { dispatch } = recordingDispatcher(() => ({ ok: true, output: "retained evidence" }));
  const outcome = await runReviewLoop(baseInput({
    modelTurn: turn,
    dispatch,
    recoverModelTurn: (cause) => {
      assert.equal(cause, down);
      return async ({ conversation, turnIndex }) => {
        assert.equal(turnIndex, 3);
        assert.equal(toolResults(conversation)[0]?.content, "retained evidence");
        return modelResponse({ content: "still not a verdict" });
      };
    },
  }));
  assert.equal(outcome.status, "unavailable");
  if (outcome.status === "unavailable") assert.equal(outcome.reason, "invalid_format");
  assert.equal(outcome.counters.turns, 4);
  assert.equal(outcome.counters.toolCallsExecuted, 1);
});

test("an availability failure after completed turns reports the turns consumed", async () => {
  const { turn } = scriptedTurn([
    modelResponse({ content: "", calls: [{ id: "c1", name: "read_file", arguments: "{}" }] }),
    () => {
      throw new Error("endpoint down mid-run");
    },
  ]);
  const { dispatch } = recordingDispatcher(() => ({ ok: true, output: "x" }));
  await assert.rejects(
    runReviewLoop(baseInput({ modelTurn: turn, dispatch })),
    (error: unknown) => {
      assert.ok(error instanceof ReviewLoopAvailabilityError);
      assert.equal(error.turnsCompleted, 1);
      assert.equal(error.toolCallsExecuted, 1);
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// Run deadline
// ---------------------------------------------------------------------------

test("an investigation timeout enters closing on the same model without resetting the budget", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const investigationDeadlineAtMs = Date.now() + 1750;
  const deadlineAtMs = investigationDeadlineAtMs + 5000;
  const turns: Array<Pick<ReviewLoopTurnRequest, "turnIndex" | "terminalOnly" | "deadlineAtMs">> = [];
  const telemetry: Array<Parameters<NonNullable<ReviewLoopInput["onTurn"]>>[0]> = [];
  const outcome = await runReviewLoop(baseInput({
    budget: { maxTurns: 2, maxToolCalls: 8, investigationDeadlineAtMs, deadlineAtMs },
    modelTurn: async ({ turnIndex, terminalOnly, deadlineAtMs: turnDeadline, conversation }) => {
      turns.push({ turnIndex, terminalOnly: Boolean(terminalOnly), deadlineAtMs: turnDeadline! });
      if (turnIndex === 0) {
        t.mock.timers.setTime(investigationDeadlineAtMs);
        throw new TransportFailure("request_timeout", "synthetic timeout");
      }
      assert.match(turnNotes(conversation).map((note) => note.content).join("\n"), /Investigation allowance ended/);
      return modelResponse({ content: verdictContent("approve") });
    },
    recoverModelTurn: () => assert.fail("investigation exhaustion is not provider unavailability"),
    onTurn: (row) => telemetry.push(row),
  }));
  assert.equal(outcome.status, "verdict");
  assert.deepEqual(turns, [
    { turnIndex: 0, terminalOnly: false, deadlineAtMs: investigationDeadlineAtMs },
    { turnIndex: 1, terminalOnly: true, deadlineAtMs },
  ]);
  assert.deepEqual(telemetry.map(({ lane, phase, failure }) => [lane, phase, failure]), [
    ["primary", "investigation", "investigation_deadline"],
    ["primary", "closing", null],
  ]);
});

test("the investigation deadline stops queued tools before the timer callback fires", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const investigationDeadlineAtMs = Date.now() + 5000;
  const outcome = await runReviewLoop(baseInput({
    budget: { maxTurns: 2, maxToolCalls: 8, maxToolConcurrency: 8, investigationDeadlineAtMs, deadlineAtMs: investigationDeadlineAtMs + 5000 },
    modelTurn: async ({ turnIndex, terminalOnly }) => {
      if (turnIndex === 0) return modelResponse({
        calls: ["a", "b"].map(id => ({ id, name: "read_file", arguments: JSON.stringify({ path: id }) })),
      });
      assert.equal(terminalOnly, true);
      return modelResponse({ content: verdictContent("approve") });
    },
    dispatch: async () => {
      t.mock.timers.setTime(investigationDeadlineAtMs);
      return { ok: true, output: "retained evidence" };
    },
  }));
  assert.equal(outcome.status, "verdict");
  assert.equal(outcome.counters.toolCallsExecuted, 1);
  assert.equal(outcome.counters.toolCallsRefused, 1);
  const results = toolResults(outcome.conversation);
  assert.equal(results[0]?.content, "retained evidence");
  assert.match(results[1]!.content, /deadline/);
  assert.equal(outcome.conversation.openToolCallIds().size, 0);
  assert.match(turnNotes(outcome.conversation).map(note => note.content).join("\n"), /Investigation allowance ended/);
});

test("an elapsed deadline stops the run before any model turn", async () => {
  let called = 0;
  const outcome = await runReviewLoop(
    baseInput({
      modelTurn: async () => {
        called += 1;
        return modelResponse({ content: verdictContent("approve") });
      },
      budget: { maxTurns: 6, maxToolCalls: 8, deadlineAtMs: Date.now() - 1 },
    }),
  );
  if (outcome.status !== "unavailable") throw new Error(`expected unavailable, got ${outcome.status}`);
  assert.equal(outcome.reason, "deadline_exceeded");
  assert.equal(called, 0);
});

test("a deadline expiring during a turn stops before dispatch", async () => {
  const budget = { maxTurns: 6, maxToolCalls: 8, deadlineAtMs: Date.now() + 60_000 };
  const { turn } = scriptedTurn([
    () => {
      budget.deadlineAtMs = Date.now() - 1;
      return modelResponse({ content: "", calls: [{ id: "c1", name: "read_file", arguments: "{}" }] });
    },
  ]);
  const { dispatch, calls } = recordingDispatcher(() => ({ ok: true, output: "x" }));
  const outcome = await runReviewLoop(baseInput({ modelTurn: turn, dispatch, budget }));
  if (outcome.status !== "unavailable") throw new Error(`expected unavailable, got ${outcome.status}`);
  assert.equal(outcome.reason, "deadline_exceeded");
  assert.equal(calls.length, 0);
  assert.equal(outcome.conversation.events.some((event) => event.kind === "assistant_tool_calls"), false);
});

test("a deadline expiring during dispatch stops the next turn", async () => {
  const budget = { maxTurns: 6, maxToolCalls: 8, deadlineAtMs: Date.now() + 60_000 };
  const { turn } = scriptedTurn([
    modelResponse({ content: "", calls: [{ id: "c1", name: "read_file", arguments: "{}" }] }),
    modelResponse({ content: verdictContent("approve") }),
  ]);
  const dispatch: ReviewToolDispatcher = async () => {
    budget.deadlineAtMs = Date.now() - 1;
    return { ok: true, output: "x" };
  };
  const outcome = await runReviewLoop(baseInput({ modelTurn: turn, dispatch, budget }));
  if (outcome.status !== "unavailable") throw new Error(`expected unavailable, got ${outcome.status}`);
  assert.equal(outcome.reason, "deadline_exceeded");
  assert.equal(outcome.counters.turns, 1);
  assert.equal(outcome.counters.toolCallsExecuted, 1);
  assert.equal(toolResults(outcome.conversation).length, 1);
});

// ---------------------------------------------------------------------------
// Cancellation
// ---------------------------------------------------------------------------

test("cancellation before any turn returns unavailable without calling the model", async () => {
  const controller = new AbortController();
  controller.abort();
  let called = 0;
  const outcome = await runReviewLoop(
    baseInput({
      modelTurn: async () => {
        called += 1;
        return modelResponse({ content: verdictContent("approve") });
      },
      signal: controller.signal,
    }),
  );
  if (outcome.status !== "unavailable") throw new Error(`expected unavailable, got ${outcome.status}`);
  assert.equal(outcome.reason, "cancelled");
  assert.equal(called, 0);
});

test("cancellation during a turn stops before dispatch and leaves the conversation clean", async () => {
  const controller = new AbortController();
  const { turn, requests } = scriptedTurn([
    () => {
      controller.abort();
      return modelResponse({ content: "", calls: [{ id: "c1", name: "read_file", arguments: "{}" }] });
    },
  ]);
  const { dispatch, calls } = recordingDispatcher(() => ({ ok: true, output: "x" }));
  const outcome = await runReviewLoop(baseInput({ modelTurn: turn, dispatch, signal: controller.signal }));
  if (outcome.status !== "unavailable") throw new Error(`expected unavailable, got ${outcome.status}`);
  assert.equal(outcome.reason, "cancelled");
  assert.equal(calls.length, 0);
  assert.equal(outcome.conversation.events.some((event) => event.kind === "assistant_tool_calls"), false);
  assert.equal(requests[0]?.signal, controller.signal);
});

// ---------------------------------------------------------------------------
// Dispatcher failure is evidence, not availability
// ---------------------------------------------------------------------------

test("a dispatcher failure becomes an error tool result, not an availability failure", async () => {
  const { turn } = scriptedTurn([
    modelResponse({ content: "", calls: [{ id: "c1", name: "web_fetch", arguments: "{}" }] }),
    modelResponse({ content: verdictContent("incomplete", { unknowns: ["Could not reach the release notes page."] }) }),
  ]);
  const { dispatch } = recordingDispatcher(() => {
    throw new Error("fetch exploded");
  });
  const outcome = await runReviewLoop(baseInput({ modelTurn: turn, dispatch }));
  if (outcome.status !== "verdict") throw new Error(`expected verdict, got ${outcome.status}`);
  const results = toolResults(outcome.conversation);
  assert.equal(results.length, 1);
  assert.equal(results[0]?.is_error, true);
  assert.match(results[0]?.content ?? "", /tool execution failed: fetch exploded/);
});

test("a {ok:false} dispatch outcome becomes an error tool result", async () => {
  const { turn } = scriptedTurn([
    modelResponse({ content: "", calls: [{ id: "c1", name: "repo_contents", arguments: "{}" }] }),
    modelResponse({ content: verdictContent("approve") }),
  ]);
  const { dispatch } = recordingDispatcher(() => ({ ok: false, error: "path outside allowlist" }));
  const outcome = await runReviewLoop(baseInput({ modelTurn: turn, dispatch }));
  if (outcome.status !== "verdict") throw new Error(`expected verdict, got ${outcome.status}`);
  const results = toolResults(outcome.conversation);
  assert.equal(results[0]?.is_error, true);
  assert.match(results[0]?.content ?? "", /tool execution failed: path outside allowlist/);
});

test("tool errors are redacted before they enter history", async () => {
  const secret = `sk-${"a".repeat(24)}`;
  const bearer = `Bearer ${"x".repeat(30)}`;
  const { turn } = scriptedTurn([
    modelResponse({
      content: "",
      calls: [
        { id: "c1", name: "gh_api", arguments: "{}" },
        { id: "c2", name: "web_fetch", arguments: "{}" },
      ],
    }),
    modelResponse({ content: verdictContent("approve") }),
  ]);
  const dispatch: ReviewToolDispatcher = async (request) => {
    if (request.call.id === "c1") return { ok: false, error: `token ${secret} rejected` };
    throw new Error(`auth ${bearer} expired`);
  };
  const outcome = await runReviewLoop(baseInput({ modelTurn: turn, dispatch }));
  if (outcome.status !== "verdict") throw new Error(`expected verdict, got ${outcome.status}`);
  const results = toolResults(outcome.conversation);
  assert.equal(results.length, 2);
  assert.equal(results[0]?.is_error, true);
  assert.equal(results[1]?.is_error, true);
  assert.ok((results[0]?.content ?? "").includes("[REDACTED]"));
  assert.ok((results[1]?.content ?? "").includes("[REDACTED]"));
  // Neither the returned error body nor the thrown message reaches history.
  const serialized = JSON.stringify(outcome.conversation.events);
  assert.ok(!serialized.includes(secret));
  assert.ok(!serialized.includes(bearer));
});

test("without a dispatcher every call is refused with an error result", async () => {
  const { turn } = scriptedTurn([
    modelResponse({ content: "", calls: [{ id: "c1", name: "read_file", arguments: "{}" }] }),
    modelResponse({ content: verdictContent("approve") }),
  ]);
  const outcome = await runReviewLoop(baseInput({ modelTurn: turn }));
  if (outcome.status !== "verdict") throw new Error(`expected verdict, got ${outcome.status}`);
  assert.equal(outcome.counters.toolCallsRefused, 1);
  assert.equal(outcome.counters.toolCallsExecuted, 0);
  const results = toolResults(outcome.conversation);
  assert.equal(results.length, 1);
  assert.equal(results[0]?.is_error, true);
  assert.match(results[0]?.content ?? "", /no tool dispatcher configured/);
});

test("malformed tool calls are refused without entering the conversation", async () => {
  const malformed = modelResponse({ content: "" });
  malformed.toolCalls = [
    { id: "", type: "function", function: { name: "read_file", arguments: "{}" } } as unknown as NormalizedToolCall,
  ];
  const { turn } = scriptedTurn([malformed, modelResponse({ content: verdictContent("approve") })]);
  const { dispatch, calls } = recordingDispatcher(() => ({ ok: true, output: "x" }));
  const outcome = await runReviewLoop(baseInput({ modelTurn: turn, dispatch }));
  if (outcome.status !== "verdict") throw new Error(`expected verdict, got ${outcome.status}`);
  assert.equal(outcome.counters.toolCallsIssued, 1);
  assert.equal(outcome.counters.toolCallsRefused, 1);
  assert.equal(outcome.counters.toolCallsExecuted, 0);
  assert.equal(calls.length, 0);
  assert.equal(outcome.conversation.events.some((event) => event.kind === "assistant_tool_calls"), false);
});

// ---------------------------------------------------------------------------
// Append-only conversation, telemetry, passthrough
// ---------------------------------------------------------------------------

test("history is append-only across turns and recovery", async () => {
  const snapshots: string[] = [];
  const { turn } = scriptedTurn([
    (request) => {
      snapshots.push(request.conversation.events.map((event) => event.kind).join(","));
      return modelResponse({ content: "", calls: [{ id: "c1", name: "read_file", arguments: "{}" }] });
    },
    (request) => {
      snapshots.push(request.conversation.events.map((event) => event.kind).join(","));
      return modelResponse({ content: "not json yet" });
    },
    (request) => {
      snapshots.push(request.conversation.events.map((event) => event.kind).join(","));
      return modelResponse({ content: verdictContent("approve") });
    },
  ]);
  const { dispatch } = recordingDispatcher(() => ({ ok: true, output: "x" }));
  const outcome = await runReviewLoop(baseInput({ modelTurn: turn, dispatch }));
  if (outcome.status !== "verdict") throw new Error(`expected verdict, got ${outcome.status}`);
  const finalKinds = outcome.conversation.events.map((event) => event.kind).join(",");
  for (const snapshot of snapshots) {
    assert.ok(
      finalKinds.startsWith(`${snapshot},`),
      `history was rewritten: ${snapshot} vs ${finalKinds}`,
    );
  }
  assert.equal(snapshots.length, 3);
});

test("usage accumulates across turns", async () => {
  const { turn } = scriptedTurn([
    modelResponse({
      content: "",
      calls: [{ id: "c1", name: "read_file", arguments: "{}" }],
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, cacheReadTokens: 4 },
    }),
    modelResponse({
      content: verdictContent("approve"),
      usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
    }),
  ]);
  const { dispatch } = recordingDispatcher(() => ({ ok: true, output: "x" }));
  const outcome = await runReviewLoop(baseInput({ modelTurn: turn, dispatch }));
  if (outcome.status !== "verdict") throw new Error(`expected verdict, got ${outcome.status}`);
  assert.deepEqual(outcome.usage, { promptTokens: 30, completionTokens: 15, totalTokens: 45, cacheReadTokens: 4 });
});

test("tool schemas pass through to the conversation", async () => {
  const custom = await runReviewLoop(
    baseInput({ modelTurn: scriptedTurn([modelResponse({ content: verdictContent("approve") })]).turn, toolSchemas: [] }),
  );
  assert.deepEqual(custom.conversation.toolSchemas, []);
  const defaulted = await runReviewLoop(
    baseInput({ modelTurn: scriptedTurn([modelResponse({ content: verdictContent("approve") })]).turn }),
  );
  assert.ok(defaulted.conversation.toolSchemas.length > 0);
});

test("invalid input fails closed with TypeError", async () => {
  const turn = scriptedTurn([modelResponse({ content: verdictContent("approve") })]).turn;
  await assert.rejects(runReviewLoop(baseInput({ modelTurn: turn, budget: { maxTurns: 0, maxToolCalls: 1 } })), TypeError);
  await assert.rejects(runReviewLoop(baseInput({ modelTurn: turn, budget: { maxTurns: 1.5, maxToolCalls: 1 } })), TypeError);
  await assert.rejects(runReviewLoop(baseInput({ modelTurn: turn, budget: { maxTurns: 1, maxToolCalls: -1 } })), TypeError);
  await assert.rejects(
    runReviewLoop(baseInput({ modelTurn: turn, budget: { maxTurns: 1, maxToolCalls: 1, maxToolResultBytes: 0 } })),
    TypeError,
  );
  await assert.rejects(
    runReviewLoop({ ...baseInput({ modelTurn: turn }), modelTurn: undefined as unknown as ReviewModelTurn }),
    TypeError,
  );
  await assert.rejects(
    runReviewLoop({ ...baseInput({ modelTurn: turn }), dispatch: 42 as unknown as ReviewToolDispatcher }),
    TypeError,
  );
  await assert.rejects(
    runReviewLoop(baseInput({ modelTurn: turn, budget: { maxTurns: 1, maxToolCalls: 1, maxToolConcurrency: 0 } })),
    TypeError,
  );
  await assert.rejects(
    runReviewLoop(baseInput({ modelTurn: turn, budget: { maxTurns: 1, maxToolCalls: 1, deadlineAtMs: Number.NaN } })),
    TypeError,
  );
});

// ---------------------------------------------------------------------------
// In-band provider failures: the transport seam converts a 2xx body that
// declares a provider error into a typed `provider_in_band_error` failure,
// so the loop's existing one-shot recovery sees an ordinary availability
// condition — exactly one fallback lane, on the shared budget, and a
// cancellation always wins over the recovery.
// ---------------------------------------------------------------------------

function inBandFailure(message: string): TransportFailure {
  return new TransportFailure(
    "provider_in_band_error",
    "model endpoint answered with an in-band provider error",
    { body: JSON.stringify({ error: { message, type: "server_error" } }) },
  );
}

test("an in-band provider failure on the primary spends exactly one fallback lane, on the shared budget", async () => {
  const recovered: unknown[] = [];
  const fallbackTurn: ReviewModelTurn = async () => modelResponse({ content: verdictContent("approve") });
  const primaryTurn: ReviewModelTurn = async () => {
    throw inBandFailure("The model is overloaded, please try again later.");
  };
  const result = await runReviewLoop({
    ...baseInput({ modelTurn: primaryTurn }),
    recoverModelTurn: (cause) => {
      recovered.push(cause);
      return providerUnavailable(cause) ? fallbackTurn : undefined;
    },
  });
  if (result.status !== "verdict") throw new Error(`expected verdict, got ${result.status}`);
  assert.equal(result.verdict.decision, "approve");
  // Exactly one fallback: the recovery fired once, on the primary's failure.
  assert.equal(recovered.length, 1);
  assert.ok(recovered[0] instanceof TransportFailure);
  // Shared budget: both lanes' turns count against the same maxTurns.
  assert.equal(result.counters.turns, 2);
});

test("the fallback lane is spent once: a second in-band failure ends the review without a second recovery", async () => {
  const recovered: unknown[] = [];
  const primaryTurn: ReviewModelTurn = async () => {
    throw inBandFailure("The model is overloaded, please try again later.");
  };
  const fallbackTurn: ReviewModelTurn = async () => {
    throw inBandFailure("The model is overloaded again.");
  };
  await assert.rejects(
    runReviewLoop({
      ...baseInput({ modelTurn: primaryTurn }),
      recoverModelTurn: (cause) => {
        recovered.push(cause);
        return providerUnavailable(cause) ? fallbackTurn : undefined;
      },
    }),
    ReviewLoopAvailabilityError,
  );
  assert.equal(recovered.length, 1);
});

test("cancellation observed during an in-band failure never spends the fallback", async () => {
  const controller = new AbortController();
  let recoveries = 0;
  const turn: ReviewModelTurn = async () => {
    controller.abort();
    throw inBandFailure("The model is overloaded, please try again later.");
  };
  const result = await runReviewLoop({
    ...baseInput({ modelTurn: turn, signal: controller.signal }),
    recoverModelTurn: () => {
      recoveries += 1;
      return undefined;
    },
  });
  if (result.status !== "unavailable") throw new Error(`expected unavailable, got ${result.status}`);
  assert.equal(result.reason, "cancelled");
  assert.equal(recoveries, 0);
});

test("the availability predicate treats an in-band provider failure like an HTTP provider failure", () => {
  // Availability-eligible: the wire answered and the body declared an error.
  assert.equal(providerUnavailable(inBandFailure("The model is overloaded")), true);
  // Terminal-marked too: the fallback lane is a different lane, so the
  // primary's terminal evidence never gates it.
  const terminalMarked = inBandFailure("You exceeded your current quota");
  terminalMarked.markTerminalProviderFailure("quota_exhausted");
  assert.equal(providerUnavailable(terminalMarked), true);
  // Cancellation and non-transport causes never recover.
  assert.equal(providerUnavailable(new TransportFailure("cancelled", "model request cancelled")), false);
  assert.equal(providerUnavailable(new Error("not a transport failure")), false);
});
