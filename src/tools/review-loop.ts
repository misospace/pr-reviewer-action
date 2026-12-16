/**
 * Terminal review-loop core (docs/audits/signoff-review-contract.md,
 * docs/audits/signoff-loop-alignment-task.md).
 *
 * One append-only conversation, one injected async model-turn boundary, and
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
 * bytes, cumulative context tokens, tool-dispatch concurrency, and an optional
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

import { Conversation, TOOL_RESULT_MAX_BYTES, type ToolSchema } from "../model/conversation.js";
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

/** Shared resource limit for the whole run: model turns (recovery turns
 * included), executed tool calls, appended tool-result bytes, cumulative
 * context tokens, and dispatch concurrency all draw from ONE budget; the
 * optional deadline bounds the run wall-clock. */
export interface ReviewLoopBudget {
  maxTurns: number;
  maxToolCalls: number;
  /** Per-tool-result byte cap. The engine sets it from the configured
   * tool-max-response-bytes so the loop and the dispatcher share one bound. */
  maxToolResultBytes?: number;
  /** Cumulative reported model-usage tokens for the whole run. Checked
   * before each new turn and before the format recovery, so a run never
   * starts a request past its context allowance; a valid verdict already in
   * hand is still returned. Unset = unbounded. */
  maxContextTokens?: number;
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
export interface ReviewLoopTurnRequest {
  conversation: Conversation;
  /** 0-based index of the model turn within the run. */
  turnIndex: number;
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
      reason: "budget_exhausted" | "invalid_format" | "cancelled" | "deadline_exceeded";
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
  readonly turnsCompleted: number;
  readonly toolCallsExecuted: number;
  readonly conversation: Conversation;

  constructor(
    message: string,
    state: {
      cause?: unknown;
      turnsCompleted: number;
      toolCallsExecuted: number;
      conversation: Conversation;
    },
  ) {
    super(message, state.cause === undefined ? {} : { cause: state.cause });
    this.name = "ReviewLoopAvailabilityError";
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
    budget.maxToolResultBytes !== undefined &&
    (!Number.isInteger(budget.maxToolResultBytes) || budget.maxToolResultBytes < 1)
  ) {
    throw new TypeError("review loop: budget.maxToolResultBytes must be an integer >= 1");
  }
  if (
    budget.maxContextTokens !== undefined &&
    (!Number.isInteger(budget.maxContextTokens) || budget.maxContextTokens < 1)
  ) {
    throw new TypeError("review loop: budget.maxContextTokens must be an integer >= 1");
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
  // The CURRENT request's provider-reported prompt size — replaces, never
  // accumulates. Cumulative usage/cache counters above stay telemetry-only.
  let currentRequestTokens: number | null = null;
  let cacheReadTokens: number | undefined;
  let cacheWriteTokens: number | undefined;
  let recoveryUsed = false;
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
    reason: "budget_exhausted" | "invalid_format" | "cancelled" | "deadline_exceeded",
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
  // The conversation watermark bounds the CURRENT request size, not cumulative
  // spend: the provider-reported prompt size of the latest request already
  // carries the serialized prompt, tool schemas, framing, and provider-specific
  // shaping, and it is a conservative upper bound on conversation size (exact
  // tokenization is unavailable at this seam). Per-turn completion headroom is
  // bounded separately by the per-turn token cap. When a provider reports no
  // usage the watermark is unverifiable and does not bind; turn, dispatch, and
  // wall-clock limits still do. Cumulative usage/cache accounting stays
  // independent telemetry.
  const contextCapReached = (): boolean =>
    input.budget.maxContextTokens !== undefined &&
    currentRequestTokens !== null &&
    currentRequestTokens >= input.budget.maxContextTokens;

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
  const resultMaxBytes = (): number => input.budget.maxToolResultBytes ?? TOOL_RESULT_MAX_BYTES;

  /**
   * An unusable terminal reply: either one bounded format recovery (a single
   * driver-authored correction note, spent once per run, drawn from the SAME
   * turn allowance) or an explicit unavailable ending. Resource exhaustion
   * outranks the format reason — the loop stops because no turn or context is
   * left, not because of the reply's shape.
   */
  const settleInvalidReply = (
    kind: TerminalVerdictInvalidKind,
  ): { recover: true } | { recover: false; outcome: ReviewLoopOutcome<T> } => {
    if (counters.turns >= input.budget.maxTurns) return { recover: false, outcome: makeUnavailable("budget_exhausted") };
    if (deadlineExceeded()) return { recover: false, outcome: makeUnavailable("deadline_exceeded") };
    if (contextCapReached()) return { recover: false, outcome: makeUnavailable("budget_exhausted") };
    if (!recoveryUsed) {
      recoveryUsed = true;
      conversation.addTurnNote(`The previous reply was not a valid terminal review (${kind}). ${TERMINAL_REVIEW_CONTRACT}`);
      return { recover: true };
    }
    return { recover: false, outcome: makeUnavailable("invalid_format", kind) };
  };

  while (true) {
    if (input.signal !== undefined && input.signal.aborted) return makeUnavailable("cancelled");
    if (counters.turns >= input.budget.maxTurns) return makeUnavailable("budget_exhausted");
    if (deadlineExceeded()) return makeUnavailable("deadline_exceeded");
    if (contextCapReached()) return makeUnavailable("budget_exhausted");

    counters.turns += 1;
    const turnIndex = counters.turns - 1;
    let response: NormalizedModelResponse;
    try {
      response = await modelTurn({
        conversation,
        turnIndex,
        ...(input.budget.deadlineAtMs !== undefined ? { deadlineAtMs: input.budget.deadlineAtMs } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      });
      if (response.error) throw response.error;
    } catch (error) {
      if (input.signal?.aborted) return makeUnavailable("cancelled");
      if (deadlineExceeded()) return makeUnavailable("deadline_exceeded");
      if (!providerRecoveryUsed && counters.turns < input.budget.maxTurns && !contextCapReached()) {
        const replacement = input.recoverModelTurn?.(error);
        if (replacement !== undefined) {
          providerRecoveryUsed = true;
          modelTurn = replacement;
          continue;
        }
      }
      throw new ReviewLoopAvailabilityError("review loop model turn failed", {
        cause: error,
        turnsCompleted: turnIndex,
        toolCallsExecuted: counters.toolCallsExecuted,
        conversation,
      });
    }

    // Cancellation or deadline observed during the turn: stop before any
    // further work; the abandoned turn leaves no conversation trace.
    if (input.signal !== undefined && input.signal.aborted) return makeUnavailable("cancelled");
    if (deadlineExceeded()) return makeUnavailable("deadline_exceeded");

    const usage: NormalizedUsage | null = response.usage;
    if (usage !== null && isPlainObject(usage)) {
      promptTokens += usage.promptTokens || 0;
      completionTokens += usage.completionTokens || 0;
      totalTokens += usage.totalTokens || 0;
      if (typeof usage.promptTokens === "number" && usage.promptTokens > 0) currentRequestTokens = usage.promptTokens;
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

      const dispatch = input.dispatch;
      const allowed = Math.max(0, Math.min(unique.length, input.budget.maxToolCalls - counters.toolCallsExecuted));
      const dispatched: ReviewToolDispatchOutcome[] = [];
      if (allowed > 0 && dispatch !== undefined) {
        counters.toolCallsExecuted += allowed;
        // Bounded fan-out: at most `concurrency` dispatches in flight,
        // results appended in issue order so the transcript stays
        // deterministic under concurrency.
        for (let start = 0; start < allowed; start += concurrency) {
          const settled = await Promise.all(
            unique.slice(start, Math.min(start + concurrency, allowed)).map(async (call) => {
              try {
                return await dispatch({
                  call,
                  turnIndex,
                  ...(input.signal !== undefined ? { signal: input.signal } : {}),
                });
              } catch (error) {
                return { ok: false as const, error: errorMessage(error) };
              }
            }),
          );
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
          resultMaxBytes(),
        );
      }
      const refusalReason = dispatch === undefined ? "no tool dispatcher configured" : "tool call budget exhausted; no result";
      for (let i = dispatched.length; i < unique.length; i++) {
        const call = unique[i]!;
        appendToolResult(call.id, refusalReason, true, resultMaxBytes());
        counters.toolCallsRefused += 1;
      }
      if (dispatch !== undefined && dispatched.length < unique.length) {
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
