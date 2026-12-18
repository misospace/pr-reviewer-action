/**
 * Terminal review-loop core (docs/audits/signoff-review-contract.md,
 * docs/audits/signoff-loop-alignment-task.md).
 *
 * One conversation, one injected async model-turn boundary, and
 * one bounded read-only tool dispatcher. The conversation ends naturally on
 * the first turn whose reply parses as the strict terminal review verdict; a
 * reply that pairs verdict-looking text with ANY nonempty call list executes
 * the calls and never authorizes from the text — including when every call
 * entry fails parsing. One bounded format recovery follows an unusable
 * terminal reply and draws from the SAME turn allowance; without a valid
 * reply after it, the review is unavailable.
 *
 * The verdict is ONE shape shared with the decision boundary: the parser owns
 * field TYPES (decision vocabulary, non-empty summary, per-finding citation /
 * severity / explanation, prior-finding answer rows); decision consistency,
 * citation grounding, and evidentiary sufficiency belong to the boundary,
 * which never lets a contradictory label erase a grounded defect.
 *
 * Resource bounds are shared: turns (recovery included), tool calls, result
 * bytes, tool-dispatch concurrency, and an optional
 * run deadline. Tool failures are redacted before they enter history; every
 * recorded tool result rides the Conversation wire renderer's untrusted-data
 * envelope. Provider errors never enter the model conversation.
 *
 * Policy, gate evaluation, publication authority, transport retries, and
 * fallback selection stay with the caller. A model-turn availability failure
 * surfaces as the typed `ReviewLoopAvailabilityError` so the outer transport
 * can classify and route it; semantic exhaustion returns an explicit
 * `unavailable` outcome instead of throwing.
 */

import { TransportFailure, type TransportFailureKind } from "../transport/http.js";
import { takeAnthropicReplay } from "../model/anthropic-replay.js";
import { Conversation, TOOL_RESULT_MAX_BYTES, type ToolSchema } from "../model/conversation.js";
import { SKILL_RESULT_MAX_BYTES } from "../context/repository-skills.js";
import { redactText } from "../context/redact.js";
import type {
  NormalizedModelResponse,
  NormalizedToolCall,
  NormalizedUsage,
  VerdictValue,
} from "../model/types.js";

// ---------------------------------------------------------------------------
// Terminal review verdict — the one shape shared with the decision boundary
// ---------------------------------------------------------------------------

export type TerminalFindingSeverity = "blocker" | "major" | "minor" | "info";

/** One reported defect. `citation` is a repository-relative location in the
 * canonical citation grammar (full range included); the boundary grounds it
 * against the exact reviewed head. `severity` splits the rendering projections:
 * material findings go to the boundary, minor/info pass through for rendering.
 * An unrecognized severity is a shape error, never an implicit advisory. */
export interface TerminalReviewFinding {
  citation: string;
  severity: TerminalFindingSeverity;
  explanation: string;
}

export type TerminalPriorFindingState = "persists" | "resolved";

/** The reviewer's recheck of one prior material finding: the supplied forge
 * identity plus current evidence. Mirrors the boundary's PriorFindingCheck. */
export interface TerminalPriorFindingCheck {
  id: string;
  state: TerminalPriorFindingState;
  citation?: string;
  explanation?: string;
}

/** The parsed semantic review — the same fields the decision boundary
 * consumes (`ParsedSemanticReview`). The loop parses field types and hands the
 * review over faithfully; it never erases a claimed defect to smooth a
 * contradiction. */
export interface TerminalReviewVerdict {
  decision: VerdictValue;
  summary: string;
  findings: TerminalReviewFinding[];
  /** Specific merge-critical unanswered questions. */
  unknowns: string[];
  /** Rechecks of the prior material findings the caller supplied. */
  priorFindingChecks: TerminalPriorFindingCheck[];
}

/** Content-free classification of an unusable terminal reply. No reply text
 * is ever carried in a diagnostic — an unusable verdict is never salvaged. */
export type TerminalVerdictInvalidKind =
  | "empty_response"
  | "truncated_finish"
  | "tool_call_during_closing"
  | "not_json"
  | "not_object"
  | "missing_decision"
  | "invalid_decision"
  | "empty_summary"
  | "missing_findings"
  | "invalid_findings"
  | "invalid_unknowns"
  | "invalid_prior_finding_checks"
  | "terminal_validation_failed";

export type TerminalVerdictParse =
  | { ok: true; verdict: TerminalReviewVerdict }
  | { ok: false; kind: TerminalVerdictInvalidKind };

/** The mechanical wire contract for the terminal reply. Callers embed this in
 * the first user message; the loop re-states it in the format-recovery note.
 * It describes shape only — review policy belongs to the caller. */
export const TERMINAL_REVIEW_CONTRACT =
  "Terminal review format: reply with exactly one raw JSON object, no tool calls, no code fence: " +
  '{"decision": "approve" | "request_changes" | "incomplete", ' +
  '"summary": "non-empty concise review prose", ' +
  '"findings": [{"citation": "repository-relative path:LINE or path:START-LINE in the reviewed source", ' +
  '"severity": "blocker" | "major" | "minor" | "info", ' +
  '"explanation": "the failure condition and its effect"}], ' +
  '"unknowns": ["specific merge-critical unanswered questions"], ' +
  '"priorFindingChecks": [{"id": "the prior-finding thread id, exactly as listed in the first user message", ' +
  '"state": "persists" | "resolved", ' +
  '"citation": "current-head citation for the recheck, when you have one", ' +
  '"explanation": "what the current source shows"}]}';

const DECISIONS: readonly VerdictValue[] = ["approve", "request_changes", "incomplete"];
const SEVERITIES: readonly TerminalFindingSeverity[] = ["blocker", "major", "minor", "info"];

/** Default tool-dispatch fan-out bound when the budget states none. */
const DEFAULT_TOOL_CONCURRENCY = 4;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function trimmedString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Strict parse of a terminal reply's FIELD TYPES: one raw JSON object (fenced
 * or prose-wrapped JSON is not accepted), the closed decision and severity
 * vocabularies, a non-empty summary, per-finding citation / severity /
 * explanation, and prior-finding answer rows. Decision consistency (approve
 * over material claims, unnamed INCOMPLETE, …) and citation grounding are the
 * decision boundary's calls — the loop carries the parsed review faithfully
 * and never rejects a shape it can represent.
 */
export function parseTerminalReviewVerdict(content: string): TerminalVerdictParse {
  const text = content.trim();
  if (text === "") return { ok: false, kind: "empty_response" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, kind: "not_json" };
  }
  if (!isPlainObject(parsed)) return { ok: false, kind: "not_object" };
  if (!("decision" in parsed)) return { ok: false, kind: "missing_decision" };
  const rawDecision = parsed.decision;
  if (!DECISIONS.includes(rawDecision as VerdictValue)) return { ok: false, kind: "invalid_decision" };
  const decision = rawDecision as VerdictValue;
  const summary = trimmedString(parsed.summary);
  if (summary === null) return { ok: false, kind: "empty_summary" };
  if (!Array.isArray(parsed.findings)) return { ok: false, kind: "missing_findings" };
  const findings: TerminalReviewFinding[] = [];
  for (const entry of parsed.findings) {
    if (!isPlainObject(entry)) return { ok: false, kind: "invalid_findings" };
    const severity = entry.severity;
    if (!SEVERITIES.includes(severity as TerminalFindingSeverity)) return { ok: false, kind: "invalid_findings" };
    const citation = trimmedString(entry.citation);
    if (citation === null) return { ok: false, kind: "invalid_findings" };
    const explanation = trimmedString(entry.explanation);
    if (explanation === null) return { ok: false, kind: "invalid_findings" };
    findings.push({ citation, severity: severity as TerminalFindingSeverity, explanation });
  }
  const unknownsRaw = parsed.unknowns ?? [];
  if (!Array.isArray(unknownsRaw)) return { ok: false, kind: "invalid_unknowns" };
  const unknowns: string[] = [];
  for (const entry of unknownsRaw) {
    const subject = trimmedString(entry);
    if (subject === null) return { ok: false, kind: "invalid_unknowns" };
    unknowns.push(subject);
  }
  const checksRaw = parsed.priorFindingChecks ?? [];
  if (!Array.isArray(checksRaw)) return { ok: false, kind: "invalid_prior_finding_checks" };
  const priorFindingChecks: TerminalPriorFindingCheck[] = [];
  for (const entry of checksRaw) {
    if (!isPlainObject(entry)) return { ok: false, kind: "invalid_prior_finding_checks" };
    const id = trimmedString(entry.id);
    if (id === null) return { ok: false, kind: "invalid_prior_finding_checks" };
    const state = entry.state;
    if (state !== "persists" && state !== "resolved") return { ok: false, kind: "invalid_prior_finding_checks" };
    const check: TerminalPriorFindingCheck = { id, state };
    // Optional current-evidence fields: absent or null carries no evidence;
    // a present value must be a non-empty string.
    if (entry.citation !== undefined && entry.citation !== null) {
      const citation = trimmedString(entry.citation);
      if (citation === null) return { ok: false, kind: "invalid_prior_finding_checks" };
      check.citation = citation;
    }
    if (entry.explanation !== undefined && entry.explanation !== null) {
      const explanation = trimmedString(entry.explanation);
      if (explanation === null) return { ok: false, kind: "invalid_prior_finding_checks" };
      check.explanation = explanation;
    }
    priorFindingChecks.push(check);
  }
  return { ok: true, verdict: { decision, summary, findings, unknowns, priorFindingChecks } };
}

// ---------------------------------------------------------------------------
// Injected boundaries
// ---------------------------------------------------------------------------

/** An explicit provider context capacity refusal. */
export class ContextLimitRefusedError extends Error {
  constructor() {
    super("The provider rejected the review request for exceeding its context window");
    this.name = "ContextLimitRefusedError";
  }
}

/** Investigation and closing share one conversation and wall-clock deadline. */
export interface ReviewLoopBudget {
  maxTurns: number;
  investigationTurns?: number;
  investigationDeadlineAtMs?: number;
  maxToolCalls: number;
  /** Per-tool-result byte cap. The engine sets it from the configured
   * tool-max-response-bytes so the loop and the dispatcher share one bound. */
  maxToolResultBytes?: number | (() => number);
  /** Tool dispatches in flight at once within one turn (default 4). */
  maxToolConcurrency?: number;
  /** Epoch-milliseconds deadline for the whole run, checked at turn
   * boundaries and after each turn returns; an in-flight turn runs to
   * completion. Unset = no deadline. */
  deadlineAtMs?: number;
}

/** One model-turn request. The caller renders the wire payload from
 * `conversation` (e.g. `Conversation.toRequestPayload`) and performs the
 * transport call, including any transport-level retries; the loop treats the
 * promise as one turn and never retries it itself. Must resolve a
 * `NormalizedModelResponse` or reject — rejection is an availability failure. */
export interface ReviewTurnTelemetry {
  turn: number;
  lane: "primary" | "fallback";
  phase: "investigation" | "closing";
  duration_ms: number;
  signed_blocks_received: number;
  signed_blocks_replayed: number;
  usage: NormalizedUsage | null;
  failure: TransportFailureKind | "investigation_deadline" | "deadline_exceeded" | "context_limit_exceeded" | "unknown" | null;
}

export interface ReviewLoopTurnRequest {
  conversation: Conversation;
  /** 0-based index of the model turn within the run. */
  turnIndex: number;
  onReplay?: (blocks: number) => void;
  terminalOnly?: boolean;
  deadlineAtMs?: number;
  signal?: AbortSignal;
}

export type ReviewModelTurn = (request: ReviewLoopTurnRequest) => Promise<NormalizedModelResponse>;

/** One read-only tool call. The dispatcher owns admission and the
 * read-only/allowlist scope; the loop owns the resource bounds and guarantees
 * every well-formed, unambiguous issued call receives a tool result before the
 * next turn. */
export interface ReviewToolCallRequest {
  call: NormalizedToolCall;
  turnIndex: number;
  signal?: AbortSignal;
}

export type ReviewToolDispatchOutcome =
  | { ok: true; output: unknown }
  | { ok: false; error: string };

export type ReviewToolDispatcher = (request: ReviewToolCallRequest) => Promise<ReviewToolDispatchOutcome>;

export interface ReviewLoopInput<T = unknown> {
  /** Assembled review system prompt (caller-owned; may be empty). */
  system: string;
  /** First user message: PR context plus the review contract, assembled once
   * by the caller. The loop appends it and never re-renders it. */
  user: string;
  budget: ReviewLoopBudget;
  modelTurn: ReviewModelTurn;
  /** Select a replacement provider once, without resetting the review. */
  onTurn?: (row: ReviewTurnTelemetry) => void;
  recoverModelTurn?: (cause: unknown) => ReviewModelTurn | undefined;
  sanitizeReplayText?: (text: string) => string;
  validateTerminal?: (verdict: TerminalReviewVerdict) => TerminalValidation<T> | Promise<TerminalValidation<T>>;
  /** Optional: without a dispatcher every tool call is refused with an error
   * result (the conversation stays wire-consistent). */
  dispatch?: ReviewToolDispatcher;
  /** Tool schemas advertised on the conversation; defaults to the built-in
   * read-only set when omitted. */
  toolSchemas?: readonly ToolSchema[];
  signal?: AbortSignal;
}

type TerminalValidation<T> = { ok: true; accepted: T } | { ok: false };

// ---------------------------------------------------------------------------
// Outcome
// ---------------------------------------------------------------------------

export interface ReviewLoopCounters {
  turns: number;
  /** Every call the model issued, including malformed ones. The tri-partition
   * invariant is `toolCallsIssued === toolCallsExecuted + toolCallsRefused`. */
  toolCallsIssued: number;
  toolCallsExecuted: number;
  /** Refused without dispatch: over the shared call cap, malformed or
   * duplicate-id (neither ever enters the conversation), or no dispatcher
   * configured. Refused calls that reached the conversation still receive an
   * error tool result. */
  toolCallsRefused: number;
  toolResultBytes: number;
}

export interface ReviewLoopUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export type ReviewLoopOutcome<T = unknown> =
  | {
      status: "verdict";
      verdict: TerminalReviewVerdict;
      accepted: T | undefined;
      /** 0-based turn that produced the terminal reply. */
      verdictTurn: number;
      conversation: Conversation;
      counters: ReviewLoopCounters;
      usage: ReviewLoopUsage;
    }
  | {
      status: "unavailable";
      reason: "budget_exhausted" | "invalid_format" | "cancelled" | "deadline_exceeded" | "context_limit_exceeded";
      /** Content-free classification of the last unusable terminal reply
       * (`invalid_format` only). */
      invalidKind?: TerminalVerdictInvalidKind;
      conversation: Conversation;
      counters: ReviewLoopCounters;
      usage: ReviewLoopUsage;
    };

/**
 * Typed availability failure for the outer transport: the injected model turn
 * rejected or returned an error body. The loop performed no fallback and no
 * retry — the caller's transport layer classifies and decides on a fallback
 * lane (which must not reset the turn or tool allowances). Carries the
 * conversation so the checkpoint seam can persist the exact state at the
 * failure boundary. Provider error bodies never enter that conversation.
 */
export class ReviewLoopAvailabilityError extends Error {
  readonly counters: ReviewLoopCounters;
  readonly usage: ReviewLoopUsage;
  readonly turnsCompleted: number;
  readonly toolCallsExecuted: number;
  readonly conversation: Conversation;

  constructor(
    message: string,
    state: {
      cause?: unknown;
      counters: ReviewLoopCounters;
      usage: ReviewLoopUsage;
      turnsCompleted: number;
      toolCallsExecuted: number;
      conversation: Conversation;
    },
  ) {
    super(message, state.cause === undefined ? {} : { cause: state.cause });
    this.name = "ReviewLoopAvailabilityError";
    this.counters = state.counters;
    this.usage = state.usage;
    this.turnsCompleted = state.turnsCompleted;
    this.toolCallsExecuted = state.toolCallsExecuted;
    this.conversation = state.conversation;
  }
}

// ---------------------------------------------------------------------------
// loop
// ---------------------------------------------------------------------------

/** Token-cap cut stop reasons, on either wire family (OpenAI `length`,
 * Anthropic `max_tokens`). A cut reply is never a terminal verdict. */
function isTruncatedFinish(finishReason: string): boolean {
  return finishReason === "length" || finishReason === "max_tokens";
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message !== "") return error.message;
  return "non-Error rejection";
}

/** Keep only calls the conversation can represent: `Conversation` drops calls
 * without a string id and name, and a dropped call could never receive its
 * mandatory tool result, so the loop refuses those up front instead. */
function wellFormedCall(call: unknown): call is NormalizedToolCall {
  if (!isPlainObject(call)) return false;
  if (typeof call.id !== "string" || call.id === "") return false;
  const fn = call.function;
  return isPlainObject(fn) && typeof fn.name === "string" && fn.name !== "";
}

function validateInput(input: ReviewLoopInput): void {
  if (typeof input.system !== "string") throw new TypeError("review loop: system must be string");
  if (typeof input.user !== "string") throw new TypeError("review loop: user must be string");
  if (typeof input.modelTurn !== "function") throw new TypeError("review loop: modelTurn must be function");
  if (input.dispatch !== undefined && typeof input.dispatch !== "function") {
    throw new TypeError("review loop: dispatch must be function");
  }
  if (input.toolSchemas !== undefined && !Array.isArray(input.toolSchemas)) {
    throw new TypeError("review loop: toolSchemas must be an array");
  }
  const budget = input.budget;
  if (!isPlainObject(budget)) throw new TypeError("review loop: budget must be an object");
  if (!Number.isInteger(budget.maxTurns) || budget.maxTurns < 1) {
    throw new TypeError("review loop: budget.maxTurns must be an integer >= 1");
  }
  if (!Number.isInteger(budget.maxToolCalls) || budget.maxToolCalls < 0) {
    throw new TypeError("review loop: budget.maxToolCalls must be an integer >= 0");
  }
  if (
    typeof budget.maxToolResultBytes === "number" &&
    (!Number.isInteger(budget.maxToolResultBytes) || budget.maxToolResultBytes < 1)
  ) {
    throw new TypeError("review loop: budget.maxToolResultBytes must be an integer >= 1");
  }
  if (
    budget.maxToolConcurrency !== undefined &&
    (!Number.isInteger(budget.maxToolConcurrency) || budget.maxToolConcurrency < 1)
  ) {
    throw new TypeError("review loop: budget.maxToolConcurrency must be an integer >= 1");
  }
  if (
    budget.deadlineAtMs !== undefined &&
    (typeof budget.deadlineAtMs !== "number" || !Number.isFinite(budget.deadlineAtMs))
  ) {
    throw new TypeError("review loop: budget.deadlineAtMs must be a finite number");
  }
  if (input.signal !== undefined && typeof (input.signal as AbortSignal).aborted !== "boolean") {
    throw new TypeError("review loop: signal must be an AbortSignal");
  }
}

/**
 * Run the replacement review loop. Resolves a terminal `verdict` or an
 * explicit `unavailable` outcome; rejects only with
 * `ReviewLoopAvailabilityError` (model-turn failure) or `TypeError` (invalid
 * input). Never retries a model turn, never rewrites conversation history,
 * and never turns an unavailable review into a verdict.
 */
export async function runReviewLoop<T>(input: ReviewLoopInput<T>): Promise<ReviewLoopOutcome<T>> {
  validateInput(input);

  const conversation = new Conversation();
  conversation.system = input.system;
  conversation.addUser(input.user);
  if (input.toolSchemas !== undefined) conversation.toolSchemas = [...input.toolSchemas];
  try {
    return await driveReviewLoop(input, conversation);
  } finally {
    conversation.clearAnthropicReplay();
  }
}

async function driveReviewLoop<T>(input: ReviewLoopInput<T>, conversation: Conversation): Promise<ReviewLoopOutcome<T>> {
  const counters: ReviewLoopCounters = {
    turns: 0,
    toolCallsIssued: 0,
    toolCallsExecuted: 0,
    toolCallsRefused: 0,
    toolResultBytes: 0,
  };
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let cacheReadTokens: number | undefined;
  let cacheWriteTokens: number | undefined;
  let recoveryUsed = false;
  let toolExhaustionNoteAdded = false;
  let terminalOnly = input.budget.investigationTurns === 0;
  let modelTurn = input.modelTurn;
  let providerRecoveryUsed = false;
  const concurrency = input.budget.maxToolConcurrency ?? DEFAULT_TOOL_CONCURRENCY;

  const snapshotUsage = (): ReviewLoopUsage => ({
    promptTokens,
    completionTokens,
    totalTokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
  });

  const makeUnavailable = (
    reason: "budget_exhausted" | "invalid_format" | "cancelled" | "deadline_exceeded" | "context_limit_exceeded",
    invalidKind?: TerminalVerdictInvalidKind,
  ): ReviewLoopOutcome<T> => ({
    status: "unavailable",
    reason,
    ...(invalidKind !== undefined ? { invalidKind } : {}),
    conversation,
    counters: { ...counters },
    usage: snapshotUsage(),
  });

  // Read fresh at every check: the caller may shorten the budget mid-run.
  const deadlineExceeded = (): boolean =>
    input.budget.deadlineAtMs !== undefined && Date.now() >= input.budget.deadlineAtMs;

  /** Append one tool-result event and account its bytes. `addToolResult`
   * truncates to `maxBytes`, the per-result cap; the accounted bytes are the
   * post-truncation length read back from the event. The untrusted-data
   * envelope and fence-defanging apply at wire-render time, never here. */
  const appendToolResult = (callId: string, body: unknown, isError: boolean, maxBytes: number): void => {
    conversation.addToolResult(callId, body, { isError, maxBytes });
    const last = conversation.events[conversation.events.length - 1];
    if (last !== undefined && last.kind === "tool_result") {
      counters.toolResultBytes += Buffer.byteLength(last.content, "utf8");
    }
  };

  // The engine sets this from the configured tool-max-response-bytes — the
  // same bound the dispatcher caps each tool result with. The constant stays
  // as the fallback for budgets built without it.
  const resultMaxBytes = (): number => {
    const cap = input.budget.maxToolResultBytes;
    return typeof cap === "function" ? cap() : cap ?? TOOL_RESULT_MAX_BYTES;
  };

  /**
   * An unusable terminal reply: either one bounded format recovery (a single
   * driver-authored correction note, spent once per run, drawn from the SAME
   * turn allowance) or an explicit unavailable ending. Resource exhaustion
   * outranks the format reason — the loop stops because no turn or deadline
   * is left, not because of the reply's shape.
   */
  const settleInvalidReply = (
    kind: TerminalVerdictInvalidKind,
  ): { recover: true } | { recover: false; outcome: ReviewLoopOutcome<T> } => {
    if (counters.turns >= input.budget.maxTurns) return { recover: false, outcome: makeUnavailable("budget_exhausted") };
    if (deadlineExceeded()) return { recover: false, outcome: makeUnavailable("deadline_exceeded") };
    if (!recoveryUsed) {
      recoveryUsed = true;
      if (input.budget.investigationTurns !== undefined) terminalOnly = true;
      const correction = kind === "tool_call_during_closing"
        ? "The review is closing. The requested tools did not run. Use only the evidence already collected."
        : `The previous reply was not a valid terminal review (${kind}).`;
      conversation.addTurnNote(`${correction} ${TERMINAL_REVIEW_CONTRACT}`);
      return { recover: true };
    }
    return { recover: false, outcome: makeUnavailable("invalid_format", kind) };
  };

  while (true) {
    if (input.signal !== undefined && input.signal.aborted) return makeUnavailable("cancelled");
    if (counters.turns >= input.budget.maxTurns) return makeUnavailable("budget_exhausted");
    if (deadlineExceeded()) return makeUnavailable("deadline_exceeded");

    const investigationDeadline = input.budget.investigationDeadlineAtMs;
    if (!terminalOnly && (
      (input.budget.investigationTurns !== undefined && counters.turns >= input.budget.investigationTurns) ||
      (investigationDeadline !== undefined && Date.now() >= investigationDeadline)
    )) {
      terminalOnly = true;
      conversation.addTurnNote(`Investigation allowance ended. Close the review using the evidence already collected. ${TERMINAL_REVIEW_CONTRACT}`);
    }
    const turnDeadline = terminalOnly ? input.budget.deadlineAtMs : investigationDeadline ?? input.budget.deadlineAtMs;
    const phaseSignal = turnDeadline === undefined ? undefined : AbortSignal.timeout(Math.max(1, turnDeadline - Date.now()));
    const turnSignal = phaseSignal === undefined ? input.signal : input.signal === undefined
      ? phaseSignal : AbortSignal.any([input.signal, phaseSignal]);

    counters.turns += 1;
    const turnIndex = counters.turns - 1;
    let response: NormalizedModelResponse;
    let replayed = 0;
    const started = performance.now();
    const report = (failure: ReviewTurnTelemetry["failure"], result?: NormalizedModelResponse): void => {
      const usage = result?.usage;
      input.onTurn?.({
        turn: turnIndex,
        lane: providerRecoveryUsed ? "fallback" : "primary",
        phase: terminalOnly ? "closing" : "investigation",
        duration_ms: Math.round(performance.now() - started),
        signed_blocks_received: result?.signedBlocksReceived ?? 0,
        signed_blocks_replayed: replayed,
        usage: usage ? {
          promptTokens: usage.promptTokens, completionTokens: usage.completionTokens, totalTokens: usage.totalTokens,
          ...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
          ...(usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
          ...(usage.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
        } : null,
        failure,
      });
    };
    try {
      response = await modelTurn({
        conversation,
        turnIndex,
        onReplay: (blocks) => { replayed = blocks; },
        terminalOnly,
        ...(turnDeadline !== undefined ? { deadlineAtMs: turnDeadline } : {}),
        ...(turnSignal !== undefined ? { signal: turnSignal } : {}),
      });
      if (response.error) throw response.error;
    } catch (error) {
      if (input.signal?.aborted) { report("cancelled"); return makeUnavailable("cancelled"); }
      if (deadlineExceeded()) { report("deadline_exceeded"); return makeUnavailable("deadline_exceeded"); }
      if (error instanceof ContextLimitRefusedError) { report("context_limit_exceeded"); return makeUnavailable("context_limit_exceeded"); }
      if (!terminalOnly && investigationDeadline !== undefined && (phaseSignal?.aborted || Date.now() >= investigationDeadline)) {
        report("investigation_deadline");
        continue;
      }
      report(error instanceof TransportFailure ? error.kind : "unknown");
      if (!providerRecoveryUsed && counters.turns < input.budget.maxTurns) {
        const replacement = input.recoverModelTurn?.(error);
        if (replacement !== undefined) {
          conversation.clearAnthropicReplay();
          providerRecoveryUsed = true;
          modelTurn = replacement;
          continue;
        }
      }
      throw new ReviewLoopAvailabilityError("review loop model turn failed", {
        cause: error,
        counters: { ...counters },
        usage: snapshotUsage(),
        turnsCompleted: turnIndex,
        toolCallsExecuted: counters.toolCallsExecuted,
        conversation,
      });
    }

    // Cancellation or deadline observed during the turn: stop before any
    // further work; the abandoned turn leaves no conversation trace.
    if (input.signal?.aborted) { report("cancelled", response); return makeUnavailable("cancelled"); }
    if (deadlineExceeded()) { report("deadline_exceeded", response); return makeUnavailable("deadline_exceeded"); }
    report(null, response);

    const usage: NormalizedUsage | null = response.usage;
    if (usage !== null && isPlainObject(usage)) {
      promptTokens += usage.promptTokens || 0;
      completionTokens += usage.completionTokens || 0;
      totalTokens += usage.totalTokens || 0;
      if (typeof usage.cacheReadTokens === "number") cacheReadTokens = (cacheReadTokens ?? 0) + usage.cacheReadTokens;
      if (typeof usage.cacheWriteTokens === "number") cacheWriteTokens = (cacheWriteTokens ?? 0) + usage.cacheWriteTokens;
    }

    const text = typeof response.content === "string" ? response.content : "";
    if (text !== "") conversation.addAssistantText(input.sanitizeReplayText?.(text) ?? text);

    const rawCalls = Array.isArray(response.toolCalls) ? response.toolCalls : [];
    // A nonempty RAW call list classifies the turn as investigation BEFORE
    // any call entry is filtered: verdict-looking text never ends a
    // conversation that carries calls, and a turn whose calls all fail
    // parsing is still not a verdict.
    if (rawCalls.length > 0 || response.toolUsePresent === true || response.finishReason === "tool_calls" || response.finishReason === "tool_use") {
      if (terminalOnly && input.dispatch !== undefined) {
        counters.toolCallsIssued += rawCalls.length;
        counters.toolCallsRefused += rawCalls.length;
        const settled = settleInvalidReply("tool_call_during_closing");
        if (settled.recover) continue;
        return settled.outcome;
      }
      if (rawCalls.length === 0) {
        conversation.addTurnNote("The previous turn did not contain any usable tool calls. Continue the review.");
        continue;
      }
      counters.toolCallsIssued += rawCalls.length;
      const calls = rawCalls.filter(wellFormedCall);
      counters.toolCallsRefused += rawCalls.length - calls.length;
      // Duplicate call ids within one turn are ambiguous: a result cannot be
      // told apart from its twin, so no occurrence is dispatched and none
      // enters the conversation.
      const idCounts = new Map<string, number>();
      for (const call of calls) idCounts.set(call.id, (idCounts.get(call.id) ?? 0) + 1);
      let unique = calls.filter((call) => idCounts.get(call.id) === 1);
      counters.toolCallsRefused += calls.length - unique.length;

      // Replay hygiene: every turn's conversation is re-sent to the
      // (possibly different) provider, so each call entering it carries the
      // caller's replay sanitizer over id/name/arguments — a configured
      // secret echoed into a call is masked before it can travel. Dispatch
      // and the tool results use the SAME sanitized objects, so the
      // transcript stays wire-consistent and the call still executes.
      if (input.sanitizeReplayText !== undefined) {
        const sanitize = input.sanitizeReplayText;
        unique = unique.map((call) => ({
          ...call,
          id: sanitize(call.id),
          function: {
            ...call.function,
            name: sanitize(call.function.name),
            arguments: sanitize(call.function.arguments),
          },
        }));
      }

      conversation.addAssistantToolCalls(unique);
      const replay = takeAnthropicReplay(response);
      if (replay !== undefined && unique.length > 0) {
        const replayIds = replay.flatMap((block) => block.type === "tool_use" ? [block.id] : []);
        const sanitize = input.sanitizeReplayText ?? ((value: string) => value);
        const replayText = replay.flatMap((block) => block.type === "text" ? [block.text] : []).join("");
        const unchanged = (value: string) => sanitize(value) === value;
        // A filtered or sanitized turn is no longer the provider's original turn.
        if (rawCalls.length === unique.length && replayIds.length === unique.length && unique.every((call, index) =>
          replayIds[index] === call.id && call.function.name === rawCalls[index]?.function.name
          && call.function.arguments === rawCalls[index]?.function.arguments)
          && replayText === text && unchanged(text)
          && replay.every((block) => block.type === "text" || block.type === "tool_use"
            || (block.type === "thinking" ? unchanged(block.thinking) && unchanged(block.signature) : unchanged(block.data)))) {
          conversation.rememberAnthropicToolTurn(replay, text !== "");
        }
      }

      const dispatch = input.dispatch;
      const allowed = Math.max(0, Math.min(unique.length, input.budget.maxToolCalls - counters.toolCallsExecuted));
      const dispatched: ReviewToolDispatchOutcome[] = [];
      if (allowed > 0 && dispatch !== undefined) {
        const run = async (call: NormalizedToolCall): Promise<ReviewToolDispatchOutcome> => {
          try {
            return await dispatch({ call, turnIndex, ...(turnSignal !== undefined ? { signal: turnSignal } : {}) });
          } catch (error) {
            return { ok: false, error: errorMessage(error) };
          }
        };
        while (dispatched.length < allowed) {
          const batch: Promise<ReviewToolDispatchOutcome>[] = [];
          const end = Math.min(dispatched.length + concurrency, allowed);
          for (let i = dispatched.length; i < end; i++) {
            // Synchronous tool setup can cross the deadline before the abort timer runs.
            if (turnSignal?.aborted || (turnDeadline !== undefined && Date.now() >= turnDeadline)) break;
            batch.push(run(unique[i]!));
          }
          if (batch.length === 0) break;
          const settled = await Promise.all(batch);
          counters.toolCallsExecuted += settled.length;
          dispatched.push(...settled);
        }
      }
      for (let i = 0; i < dispatched.length; i++) {
        const call = unique[i]!;
        const outcome = dispatched[i]!;
        // Redact BEFORE the error body enters history.
        appendToolResult(
          call.id,
          outcome.ok ? outcome.output : redactText(`tool execution failed: ${outcome.error}`).slice(0, 200),
          !outcome.ok,
          call.function.name === "read_skill" && outcome.ok ? SKILL_RESULT_MAX_BYTES : resultMaxBytes(),
        );
      }
      const refusalReason = dispatch === undefined ? "no tool dispatcher configured"
        : input.signal?.aborted ? "review cancelled; no result"
        : dispatched.length < allowed ? "tool deadline reached; no result"
        : "tool call budget exhausted; no result";
      for (let i = dispatched.length; i < unique.length; i++) {
        const call = unique[i]!;
        appendToolResult(call.id, refusalReason, true, resultMaxBytes());
        counters.toolCallsRefused += 1;
      }
      // Cue the close as soon as the allowance is spent — exact exhaustion
      // included — so the next request carries it without a refused round-trip.
      if (
        dispatch !== undefined &&
        !toolExhaustionNoteAdded &&
        counters.toolCallsExecuted >= input.budget.maxToolCalls
      ) {
        toolExhaustionNoteAdded = true;
        if (input.budget.investigationTurns !== undefined) terminalOnly = true;
        conversation.addTurnNote("Tool-call budget exhausted: further tool calls will not execute. Close the review with a terminal verdict now.");
      }
      continue;
    }

    // No tool calls: terminal candidate. Validity is decided here and only
    // here; truncated finishes are never verdicts.
    if (isTruncatedFinish(response.finishReason)) {
      const settled = settleInvalidReply("truncated_finish");
      if (settled.recover) continue;
      return settled.outcome;
    }

    const parsed = parseTerminalReviewVerdict(text);
    if (parsed.ok) {
      const validation = await input.validateTerminal?.(parsed.verdict);
      if (input.signal?.aborted) return makeUnavailable("cancelled");
      if (deadlineExceeded()) return makeUnavailable("deadline_exceeded");
      if (validation?.ok === false) {
        const settled = settleInvalidReply("terminal_validation_failed");
        if (settled.recover) continue;
        return settled.outcome;
      }
      return {
        status: "verdict",
        verdict: parsed.verdict,
        accepted: validation?.accepted,
        verdictTurn: turnIndex,
        conversation,
        counters: { ...counters },
        usage: snapshotUsage(),
      };
    }

    const settled = settleInvalidReply(parsed.kind);
    if (settled.recover) continue;
    return settled.outcome;
  }
}
