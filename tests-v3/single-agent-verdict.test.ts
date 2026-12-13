// Single-agent review: the native tool loop is ONE agent conversation. The
// reviewer opens on the full review context plus the verdict contract, and a
// reply that carries a valid verdict and no tool calls ends the review on
// that turn — the closing verdict turn survives only as recovery.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  REVIEW_TURN_INSTRUCTION,
  TOOL_USE_PREAMBLE,
  VERDICT_CLOSING_INSTRUCTION,
  buildReviewContext,
  runToolHarness,
  evaluateTerminalVerdict,
  type HarnessDeps,
  type HarnessResult,
} from "../src/tools/harness.js";
import { VERDICT_FIELD_CONTRACT, VERDICT_USER_INSTRUCTION } from "../src/model/conversation.js";
import { MATERIAL_UNKNOWN_BAR, VERDICT_CHOICES_RULE } from "../src/model/materiality.js";
import { REQUIREMENT_DECISION_ROW_RULE } from "../src/requirements/verdict-contract.js";
import { parseVerdictResponse } from "../src/model/verdict.js";
import { buildVerdictContract, renderVerdictContractArtifact } from "../src/requirements/verdict-contract.js";
import { renderSpecialistLeadsSection } from "../src/specialists/index.js";

function workspace(): { root: string; deps: (overrides?: Partial<HarnessDeps>) => HarnessDeps } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "single-agent-"));
  const env: Record<string, string> = {
    REPO: "o/r",
    AI_BASE_URL: "http://model.test/v1",
    AI_MODEL: "m1",
    AI_API_KEY: "k",
    AI_STREAM: "false",
    SYSTEM_PROMPT: "You are a reviewer.",
  };
  const base: HarnessDeps = {
    env,
    cwd: root,
    readText: (name) => {
      try {
        return fs.readFileSync(path.join(root, name), "utf8");
      } catch {
        return null;
      }
    },
    exists: (name) => fs.existsSync(path.join(root, name)),
    writeArtifact: (name, text) => fs.writeFileSync(path.join(root, name), text),
    deleteArtifact: (name) => fs.rmSync(path.join(root, name), { force: true }),
    transport: async () => {
      throw new Error("no scripted transport");
    },
    timeFn: () => 0,
    renderSpecialistLeads: (roleResults, maxBytes) => renderSpecialistLeadsSection(roleResults, maxBytes),
  };
  return { root, deps: (overrides: Partial<HarnessDeps> = {}) => ({ ...base, ...overrides, env: { ...env, ...(overrides.env ?? {}) } }) };
}

type Script = unknown[];
type Wire = Record<string, unknown> & { messages: Array<{ role: string; content: unknown }> };

interface RunOutput {
  result: HarnessResult;
  /** The persisted tool-harness.json. */
  harness: Record<string, unknown>;
  /** The persisted verdict envelope (ai-response.primary.json), or null. */
  response: unknown;
  /** Every wire payload, in call order. */
  payloads: Wire[];
}

/** Runs the production harness over scripted responses; a scripted `Error`
 * is thrown by the transport in its turn. */
async function run(
  script: Script,
  options: { corpus?: string; files?: Record<string, string>; env?: Record<string, string> } = {},
): Promise<RunOutput> {
  const { root, deps } = workspace();
  fs.writeFileSync(path.join(root, "review-corpus.truncated.md"), options.corpus ?? "# PR Diff\n+ change\n");
  for (const [name, body] of Object.entries(options.files ?? {})) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), body);
  }
  const payloads: Wire[] = [];
  let calls = 0;
  const result = await runToolHarness(deps({
    ...(options.env ? { env: options.env } : {}),
    transport: async (_baseUrl, _apiFormat, payload) => {
      payloads.push(structuredClone(payload) as Wire);
      const next = script[calls++];
      if (next instanceof Error) throw next;
      return next;
    },
  }));
  const responsePath = path.join(root, "ai-response.primary.json");
  return {
    result: result.result,
    harness: JSON.parse(fs.readFileSync(path.join(root, "tool-harness.json"), "utf8")) as Record<string, unknown>,
    response: fs.existsSync(responsePath) ? JSON.parse(fs.readFileSync(responsePath, "utf8")) : null,
    payloads,
  };
}

const openAiText = (content: string) => ({ choices: [{ message: { content } }] });
const openAiCall = (id: string, name: string, args: string, text: unknown = null) => ({
  choices: [{ message: { content: text, tool_calls: [{ id, type: "function", function: { name, arguments: args } }] } }],
});
const verdictText = (verdict = "approve", extra: Record<string, unknown> = {}) =>
  JSON.stringify({ verdict, review_markdown: `## Review\n${verdict} on the evidence above.`, findings: [], ...extra });
const verdictReply = (verdict?: string, extra?: Record<string, unknown>) => openAiText(verdictText(verdict, extra));
const readSrc = (id: string) => openAiCall(id, "read_file", '{"path":"src.ts"}');
const lastUserText = (payload: Wire): string => {
  const last = payload.messages.at(-1)!;
  return typeof last.content === "string" ? last.content : JSON.stringify(last.content);
};

test("a valid verdict on the first turn ends the review: one request, no tool call, no closing turn", async () => {
  const { result, payloads, harness, response } = await run([verdictReply("approve")]);
  assert.equal(payloads.length, 1, "no inference after the terminal verdict");
  assert.equal(result.native_loop_verdict_produced, true);
  assert.equal(result.native_loop_verdict_status, "accepted");
  assert.equal(result.native_loop_verdict_transport, "natural");
  assert.equal(result.native_loop_verdict_round, 1);
  assert.equal(result.native_loop_verdict_attempts, 1);
  assert.equal(result.stop_reason, "no-tool-calls");
  assert.equal(result.executed_request_count, 0);
  assert.equal(result.native_loop_degraded, undefined, "a zero-tool verdict is a decision, not a failed investigation");
  assert.equal(result.budget_exhausted, undefined);
  // The persisted verdict re-parses through the ONE verdict authority.
  assert.equal(parseVerdictResponse(response).verdict, "approve");
  const telemetry = harness.tool_loop_telemetry as Record<string, unknown>;
  assert.equal((telemetry.verdict as Record<string, unknown>).produced, true);
  assert.equal(telemetry.degraded, false);
  assert.equal((telemetry.usage as Record<string, unknown>).requests_remaining_at_stop, 40);
  // The verdict turn IS a loop round: its usage rides the round record and no
  // second verdict record double-counts it.
  assert.equal((telemetry.rounds as unknown[]).length, 1);
  assert.equal((telemetry.verdict as Record<string, unknown>).attempts, 0);
});

test("natural termination after investigation keeps the unused budget and never asks for the verdict again", async () => {
  const { result, payloads, harness, response } = await run([readSrc("c1"), openAiCall("c2", "git_grep", '{"pattern":"x"}'), verdictReply("approve")], {
    files: { "src.ts": "export const x = 1;\n" },
  });
  assert.equal(payloads.length, 3, "two investigation turns and the verdict turn — nothing after it");
  assert.equal(result.native_loop_verdict_transport, "natural");
  assert.equal(result.native_loop_verdict_round, 3);
  assert.equal(result.executed_request_count, 2);
  assert.equal(result.stop_reason, "model-stopped");
  const telemetry = harness.tool_loop_telemetry as Record<string, unknown>;
  assert.equal((telemetry.usage as Record<string, unknown>).requests_remaining_at_stop, 38);
  assert.equal(telemetry.budget_exhausted, false);
  assert.equal(harness.partial_coverage, undefined, "a verdict the reviewer chose to end on is not an incomplete investigation");
  for (const payload of payloads) {
    assert.equal(JSON.stringify(payload).includes(VERDICT_CLOSING_INSTRUCTION.slice(0, 60)), false);
  }
  // The verdict arrives on an ordinary loop turn: tools stay advertised and
  // the request prefix (system, context) is byte-stable across all turns.
  const third = payloads[2]!;
  assert.ok(Array.isArray(third.tools), "a natural verdict turn is a tool-capable turn");
  assert.equal("response_format" in third, false);
  assert.deepEqual(payloads[0]!.messages[0], third.messages[0], "system prompt never changes");
  assert.deepEqual(payloads[0]!.messages[1], third.messages[1], "the review context never changes");
});

test("a supported REQUEST_CHANGES and a legitimate INCOMPLETE both terminate naturally", async () => {
  const changes = await run([
    readSrc("c1"),
    verdictReply("request_changes", { findings: [{ severity: "major", category: "bug", file: "src.ts", line: 1, message: "x is read before it is assigned." }] }),
  ], { files: { "src.ts": "export const x = 1;\n" } });
  assert.equal(changes.payloads.length, 2);
  assert.equal(changes.result.native_loop_verdict_transport, "natural");
  const parsedChanges = parseVerdictResponse(changes.response);
  assert.equal(parsedChanges.verdict, "request_changes");
  assert.equal(parsedChanges.findings[0]!.severity, "major");

  const incomplete = await run([verdictReply("incomplete", { material_unknowns: [{ subject: "The migrations this change depends on are not in the repository.", affects: "src/a.ts" }] })]);
  assert.equal(incomplete.payloads.length, 1);
  assert.equal(incomplete.result.native_loop_verdict_transport, "natural");
  assert.equal(parseVerdictResponse(incomplete.response).verdict, "incomplete");
});

test("an invalid terminal reply is never a verdict: the closing turn recovers exactly once", async () => {
  const invalid: Array<[string, unknown]> = [
    ["prose summary", openAiText("I read the file and found no problems.")],
    ["malformed JSON", openAiText('{"verdict": "approve", "review_markdown": "## Review')],
    ["unknown verdict value", openAiText('{"verdict": "looks_good", "review_markdown": "## Review\\nok"}')],
    ["verdict inside a list of findings", openAiText(JSON.stringify([{ severity: "major", message: "x" }]))],
  ];
  for (const [label, reply] of invalid) {
    const { result, payloads, harness, response } = await run([readSrc("c1"), reply, verdictReply("approve")], { files: { "src.ts": "export const x = 1;\n" } });
    assert.equal(payloads.length, 2 + 1, `${label}: the loop, then ONE closing recovery turn`);
    assert.equal(result.native_loop_verdict_transport, "non-streamed", label);
    assert.ok(lastUserText(payloads[2]!).includes(VERDICT_CLOSING_INSTRUCTION), label);
    assert.equal(result.native_loop_verdict_round, undefined, label);
    // Only the closing turn's validated response is persisted.
    assert.equal(parseVerdictResponse(response).verdict, "approve", label);
  }
});

test("a reply that pairs a verdict with tool calls is not terminal: the calls run and the loop continues", async () => {
  const { result, payloads, harness, response } = await run([
    openAiCall("c1", "read_file", '{"path":"src.ts"}', verdictText("approve")),
    verdictReply("request_changes"),
  ], { files: { "src.ts": "export const x = 1;\n" } });
  assert.equal(payloads.length, 2, "the tool result goes back to the model before any verdict can stand");
  assert.equal(result.executed_request_count, 1, "the outstanding call is answered, never discarded");
  // The verdict that stands is the clean reply AFTER the evidence came back.
  assert.equal(parseVerdictResponse(response).verdict, "request_changes");
  assert.equal(result.native_loop_verdict_round, 2);
});

test("applicable mandatory requirements cannot be skipped by ending early", async () => {
  const contract = renderVerdictContractArtifact(buildVerdictContract({ requirements: [{ id: "req-000000000001", text: "The cache is invalidated on write." }] }, ["req-000000000001"]));
  const row = { requirement_id: "req-000000000001", status: "satisfied", evidence: [{ kind: "file", ref: "src/a.ts", detail: "the write path invalidates the cache" }] };

  // A natural verdict that omits the required decision is not terminal: the
  // closing turn restates the contract and the corrected verdict stands.
  const skipped = await run([readSrc("c1"), verdictReply("approve"), verdictReply("approve", { requirement_coverage: [row] })], {
    files: { "src.ts": "export const x = 1;\n", "verdict-contract.json": contract },
  });
  assert.equal(skipped.payloads.length, 3);
  assert.match(lastUserText(skipped.payloads[2]!), /Required requirement decisions/);
  assert.equal(skipped.result.native_loop_verdict_transport, "non-streamed");

  // With the decision present the same verdict is terminal on its own turn.
  const answered = await run([readSrc("c1"), verdictReply("approve", { requirement_coverage: [row] })], {
    files: { "src.ts": "export const x = 1;\n", "verdict-contract.json": contract },
  });
  assert.equal(answered.payloads.length, 2);
  assert.equal(answered.result.native_loop_verdict_transport, "natural");
  // The exact expected decisions are in the reviewer's hands from turn one.
  const first = lastUserText(answered.payloads[0]!);
  assert.match(first, /Required requirement decisions/);
  assert.match(first, /req-000000000001/);
});

test("the first turn carries the whole review context and the output contract once", async () => {
  const corpus = [
    "# PR Classification",
    "kind: app_code",
    "",
    "# PR Diff",
    "```diff",
    "+ change",
    "```",
    "",
    "# CI Check Results",
    "- all required checks passed at the reviewed head",
    "",
    "# Evidence Providers",
    "- no provider findings",
  ].join("\n");
  const { result, payloads, harness, response } = await run([verdictReply("approve")], { corpus });
  assert.equal(payloads.length, 1);
  const first = lastUserText(payloads[0]!);
  // Sections the planning view carries are not repeated; everything else
  // that the closing turn used to re-send is already here.
  assert.equal(first.split("# CI Check Results").length - 1, 1);
  assert.equal(first.split("# Evidence Providers").length - 1, 1);
  assert.match(first, /- all required checks passed at the reviewed head/);
  // The verdict's structured-field contract reaches the reviewer — before
  // this change it rode a request shape production never sent.
  assert.ok(first.includes(VERDICT_FIELD_CONTRACT));
  assert.ok(first.includes("Review this exact pull request"));
  assert.equal(first.includes(REVIEW_TURN_INSTRUCTION), true);
  // No rule is stated twice: the shared rules stay in the system prompt (and
  // the required-decisions block), never restated in the first turn.
  for (const rule of [MATERIAL_UNKNOWN_BAR, VERDICT_CHOICES_RULE, REQUIREMENT_DECISION_ROW_RULE]) {
    assert.equal(first.includes(rule), false, "shared rule must not be restated in the first turn");
    assert.equal(VERDICT_USER_INSTRUCTION.includes(rule), true, "the complete contract keeps every shared rule");
  }
  // The instruction is the last trusted text; the corpus never follows it.
  assert.ok(first.indexOf("# CI Check Results") < first.indexOf(VERDICT_FIELD_CONTRACT));

  const system = String(payloads[0]!.messages[0]!.content);
  assert.equal(system, "You are a reviewer." + TOOL_USE_PREAMBLE);
  assert.equal(system.includes("evidence gatherer"), false);
  assert.match(system, /Stop investigating when further evidence is unlikely to change your recommendation/);
  assert.match(system, /issue it as soon as the evidence supports it, on any turn/);
  assert.equal(result.native_loop_verdict_transport, "natural");
});

test("budget exhaustion takes the existing closing recovery path", async () => {
  const { result, payloads, harness, response } = await run(
    [readSrc("c1"), openAiCall("c2", "git_grep", '{"pattern":"x"}'), verdictReply("approve")],
    { files: { "src.ts": "export const x = 1;\n" }, env: { TOOL_MAX_REQUESTS: "2" } },
  );
  assert.equal(result.stop_reason, "tool-call-budget-exhausted");
  assert.equal(result.budget_exhausted, true);
  assert.equal(payloads.length, 3, "two investigation turns, then the closing verdict turn");
  const closing = lastUserText(payloads[2]!);
  assert.ok(closing.includes(VERDICT_CLOSING_INSTRUCTION));
  assert.match(closing, /## PR Diff\n\(unchanged — provided in full in the first message of this conversation\)/, "only non-duplicate context is re-sent");
  assert.equal(result.native_loop_verdict_transport, "non-streamed");
  assert.equal(result.native_loop_verdict_round, undefined);
  assert.equal(result.native_loop_verdict_produced, true);
});

test("provider failure on the verdict turn never yields a verdict: closing recovery, then the standard review call", async () => {
  // The transport dies on the turn that would have carried the verdict; the
  // closing turn recovers it in-conversation.
  const recovered = await run([readSrc("c1"), new Error("provider 503"), verdictReply("approve")], { files: { "src.ts": "export const x = 1;\n" } });
  assert.equal(recovered.result.stop_reason, "request-error");
  assert.equal(recovered.payloads.length, 3);
  assert.equal(recovered.result.native_loop_verdict_transport, "non-streamed");

  // Both attempts fail: no verdict is claimed and the engine's standard
  // review call takes over (status "fallback").
  const failed = await run([readSrc("c1"), new Error("provider 503"), new Error("provider 503")], { files: { "src.ts": "export const x = 1;\n" } });
  assert.equal(failed.result.native_loop_verdict_produced, undefined);
  assert.equal(failed.result.native_loop_verdict_status, "fallback");
  assert.equal(failed.response, null);
});

test("review context the loop budget withholds is delivered by the closing turn before any verdict stands", async () => {
  const corpus = "# PR Diff\n+ change\n\n# CI Check Results\n" + Array.from({ length: 60 }, (_, i) => `- check ${i + 1} passed at the reviewed head\n`).join("");
  const { result, payloads, harness, response } = await run([readSrc("c1"), verdictReply("approve"), verdictReply("approve")], { files: { "src.ts": "x\n" }, corpus, env: { TOOL_CORPUS_MAX_BYTES: "400" } });
  assert.equal(payloads.length, 3, "no reply can be terminal while evidence is withheld");
  const first = lastUserText(payloads[0]!);
  assert.ok(first.includes("# CI Check Results"), "the section head still rides the truncated planning view");
  assert.equal(first.includes("check 60 passed"), false, "the budget kept the tail of the section out of the first turn");
  assert.ok(lastUserText(payloads[2]!).includes("check 60 passed"), "the withheld evidence reaches the reviewer before the verdict");
  assert.equal(result.native_loop_verdict_transport, "non-streamed");
  assert.equal(result.native_loop_verdict_produced, true);
});

test("buildReviewContext admits whole sections the planning view lacks and reports what the budget kept out", () => {
  const planning = "# Planning Notes\nAlready provided: A; B.\n\n# A\nsame bytes\n\n# B (head)\ntruncated";
  const corpus = "# A\nsame bytes\n\n# B\nfull body\n\n# C\n" + "c\n".repeat(400) + "\n# D\nd";
  const whole = buildReviewContext(planning, corpus, 10_000);
  assert.equal(whole.withheld, false);
  assert.equal(whole.text.split("# A\n").length - 1, 1, "a byte-identical section is not repeated");
  assert.ok(whole.text.includes("# B\nfull body"), "a partially overlapping section is sent in full");
  assert.ok(whole.text.endsWith("# D\nd"));
  assert.equal(whole.text.split("same bytes").length - 1, 1);

  const tight = buildReviewContext(planning, corpus, Buffer.byteLength(planning) + Buffer.byteLength("# B\nfull body") + 2 + 10);
  assert.equal(tight.withheld, true);
  assert.ok(tight.text.includes("# B\nfull body"), "leading sections that fit are admitted whole");
  assert.equal(tight.text.includes("# C"), false, "a section that does not fit is never sliced in");

  const none = buildReviewContext(planning, "# A\nsame bytes", 10_000);
  assert.equal(none.withheld, false);
  assert.equal(none.text, planning);
  assert.equal(buildReviewContext("", "# X\ny", 10).text, "# X\ny");
});

test("evaluateTerminalVerdict is the closing turn's gate with no recovery behind it", () => {
  const ids = ["req-000000000001"];
  const row = { requirement_id: ids[0]!, status: "satisfied", evidence: [{ kind: "file", ref: "src/a.ts", detail: "d" }] };
  assert.equal(evaluateTerminalVerdict(verdictReply("approve", { requirement_coverage: [row] }), ids).ok, true);
  const missing = evaluateTerminalVerdict(verdictReply("approve"), ids);
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, "parse");
  assert.match(missing.detail, /1 of 1 required requirement rows/);
  // A reply that carries tool calls is no verdict at all (#1790).
  const toolUse = { stop_reason: "tool_use", content: [{ type: "tool_use", id: "v", name: "read_file", input: {} }] };
  assert.equal(evaluateTerminalVerdict(toolUse, []).ok, false);
  assert.equal(evaluateTerminalVerdict(openAiText("looks good to me"), []).ok, false);
  assert.equal(evaluateTerminalVerdict(null, []).ok, false);
  // No expected requirements: the parser contract alone decides.
  assert.equal(evaluateTerminalVerdict(verdictReply("approve"), []).ok, true);
});
