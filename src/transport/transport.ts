import { attachAnthropicReplay, readThinkingBlock } from "../model/anthropic-replay.js";
import type { ApiFormat, NormalizedModelResponse, OpenAiWireBody, TokensParam, TransportWirePayload } from "../model/types.js";
import { reassembleSse } from "./sse.js";
import { runHttpRequest, endpointUrlCredentialOrEmpty, TransportFailure } from "./http.js";
import { callKnownSecrets } from "./headers.js";
import { classifyTerminalProviderFailure, terminalProviderFailureLine } from "./terminal.js";
import { attachTransportTiming, type TransportTiming } from "./timing.js";

/**
 * The transport seam between request building and the wire (#677): serializes
 * the wire payload, performs the HTTP call, and — for streamed calls —
 * reassembles SSE into the normalized response shape. Errors stay typed all
 * the way up so routing/fallback logic can branch on `kind`.
 */

export interface ChatRequestInput {
  baseUrl: string;
  apiFormat: ApiFormat;
  payload: TransportWirePayload;
  apiKey: string;
  anthropicVersion: string;
  requestTimeoutSec: number;
  connectTimeoutSec: number;
  /** Keep native thinking only for the in-memory review loop. */
  retainAnthropicReplay?: boolean;
  /** Response-byte ceiling; defaults to DEFAULT_MAX_RESPONSE_BYTES (#745). */
  maxResponseBytes?: number;
  /** Backoff sleep, injectable for tests; defaults to a setTimeout wait. */
  sleep?: (ms: number) => Promise<void>;
  /** #1037 (`ai-extra-headers`): carried verbatim to every attempt of this
   * request, including clamp/strip retries (they spread this input). */
  extraHeaders?: Readonly<Record<string, string>>;
  /** #1464 (review): maximum same-request 429/5xx attempts. Unset keeps
   * `HTTP_RETRY_ATTEMPTS` (3). The cap is PER loop invocation: the #824
   * clamp and #1047 strip recursions copy this input, so they inherit the
   * cap but run their own budget — the honest residual bound for a capped
   * request is one retry tree per clamp/strip hop, not one tree for the
   * whole request. Exploration-clamped callers pass 1 so a rate-limited
   * round cannot burn its backoff into the verdict's reserved slice. */
  maxRetryAttempts?: number;
  /** #726 (engine cancellation): caller-owned abort, propagated to every
   * attempt of this request (including clamp/strip retries). Once aborted,
   * the loop makes no further attempt and returns the `cancelled` failure. */
  signal?: AbortSignal;
  /** #1464 (review): optional per-attempt budget hook, in seconds. Consulted
   * before EVERY wire attempt this loop may fire — the initial request, each
   * 429/5xx retry, and the #824/#1047 clamp/strip repair recursions — so an
   * attempt preserves the remaining fractional seconds, and no wire attempt
   * starts after the hook reports that the budget is spent. This makes
   * the caller's deadline a boundary of the WHOLE transport retry tree, not
   * just the 429/5xx branch — an exploration-clamped wait can no longer
   * spend the verdict's reserved slice on a slow 400 clamp/strip repair
   * hop. */
  attemptBudgetSec?: () => number;
  /** #1200: observation hook for per-attempt retry telemetry, optional for
   * every caller that does not consume it. The loop reports ONE event per
   * actual wire call — at its decision point, after the call finished and
   * before any same-request retry or return — so callers can account the
   * discarded wire attempts a single `runChatRequest` call may make. */
  onWireCall?: (report: WireCallReport) => void;
}

/** #1200: the bounded, content-free report of ONE actual wire call the
 * request loop made. No body text, no headers, no provider prose — the
 * report carries only the loop's own decision about the call. */
export interface WireCallReport {
  /** `true` when the loop discarded this call's outcome and made a
   * same-request retry follow-up (a retryable 429/5xx status, or a 400 a
   * max_tokens clamp / structured-output strip retry answers, #824/#1047).
   * `false` when this call's outcome is what `runChatRequest` returns. */
  discarded: boolean;
  /** Wall-clock seconds of this wire call (measured around its HTTP turn). */
  elapsedSec: number;
  /** The completion-token budget THIS call actually sent
   * (`max_tokens` / `max_completion_tokens`); null when the loop payload
   * carries neither field. Repeated per call so a clamped retry's lowered
   * budget is observable per attempt. */
  maxTokens: number | null;
  /** #1466: the 1-based index of THIS wire call within the request. The
   * index counts every actual wire call the request made — including the
   * ones a #824 clamp or a #1047 strip discarded, whose follow-up calls
   * continue the same numbering — so a consumer can count retries without
   * re-deriving the request's attempt tree. Optional so a report literal
   * built by hand still compiles; the transport's own paths always set it. */
  attempt?: number;
  /** #1466: the timing of THIS wire call, when it produced a response.
   * Absent when the call failed before a response body arrived: there is
   * no timing to report, and a fabricated one would be worse than none. */
  timing?: TransportTiming;
}

/** #1047: the structured-output surface a strip retry removed from the wire:
 * the OpenAI `response_format` object, or the Anthropic
 * `output_config.format` key (siblings preserved). */
export type StructuredOutputSurface = "response_format" | "output_config.format";

export type ChatRequestOutcome =
  | { status: "ok"; response: NormalizedModelResponse; raw: unknown;
      /** #1466: the timing of the wire call that produced this response.
       * Optional so an outcome a caller constructed by hand still
       * compiles; the transport's own paths always set it. */
      timing?: TransportTiming;
      /** #1047 (review): set only when THIS successful response came from the
       * one-shot strip retry — the request that produced it did NOT carry the
       * named parameter, so "what was enforced" reporting must reflect the
       * stripped state, not the configuration. */
      strippedStructuredOutput?: StructuredOutputSurface | undefined;
      /** #1655 (review round 3): set only when THIS successful response came
       * from the system cache checkpoint strip retry — the request that
       * produced it sent the system prompt as the PLAIN STRING, so persisted
       * request state must not stand as if the checkpointed block array had
       * been the wire bytes. Same reporting posture as the tag above. */
      strippedSystemCacheCheckpoint?: true | undefined }
  | { status: "failure"; failure: TransportFailure };

/**
 * Transient upstream statuses worth another try (port of the v2 transport's
 * RETRYABLE_HTTP_STATUSES): 429 and 503 are what a rate-limited or
 * cooling-down gateway returns, the rest are gateway hiccups. Anything else
 * 4xx/5xx is final. `Retry-After` is honoured when present, otherwise the
 * backoff is 1s then 2s, both capped at HTTP_RETRY_MAX_DELAY_SEC.
 */
export const RETRYABLE_HTTP_STATUSES: ReadonlySet<number> = new Set([429, 500, 502, 503, 504]);
export const HTTP_RETRY_ATTEMPTS = 3;
export const HTTP_RETRY_MAX_DELAY_SEC = 30;

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function runChatRequest(input: ChatRequestInput): Promise<ChatRequestOutcome> {
  return runChatRequestLoop(input, true);
}

/** The request loop with the 429/5xx backoff (#677) plus the #824 max_tokens
 * clamp: some providers or models reject a `max_tokens` above their output
 * cap with an HTTP 400 instead of truncating, which would fail the review
 * for a drop-in user. When a 400 body states a cap below the value the
 * payload actually sent, the same request is retried once with the token
 * field set to that stated cap. The clamp sits before the 429/5xx decision
 * and does not consume its attempts: a 400 is never in
 * RETRYABLE_HTTP_STATUSES, and the clamped request re-enters this loop with
 * the ordinary retry behavior. `clampRemaining` makes the retry strictly
 * once-per-request — a clamped request that fails again returns its failure
 * unchanged, never a third attempt.
 *
 * #1047 adds the same-shaped structured-output strip on the other 400 a
 * capability mismatch produces: an endpoint that rejects the structured-
 * output parameter (an operator's opt-in assertion that turned out wrong,
 * or an OpenAI `response_format` a proxy does not implement) fails the whole
 * review otherwise. When the 400 body names the parameter AND this payload
 * carries it, the same request is retried once with the parameter removed —
 * the review degrades to prompted-JSON instead of dying. `stripRemaining`
 * makes it strictly once-per-request, exactly like the clamp.
 *
 * #1655 (review) adds a third repair of this shape on the SAME strip budget:
 * the corpus-only Anthropic request carries a prompt-cache checkpoint on its
 * system prompt (`system: [{ type: "text", text, cache_control }]`), which a
 * self-hosted Anthropic-compatible gateway that only accepts a STRING
 * `system` answers with a request-shape rejection (HTTP 400, or the 415/422
 * a validation-style gateway returns) — the review would die on request bytes
 * the pre-#1655 request never had. When that body names the checkpoint
 * AND this payload carries it, the same request is retried once with the
 * system prompt back as the plain string. It shares the #1047 budget:
 * at most ONE strip retry per request, whichever surface it was.
 *
 * #1080 adds the terminal-provider decision FIRST, before both of those: a
 * body the shared classifier recognizes as permanently unusable (quota
 * exhausted, model retired) is returned to the caller on the first attempt,
 * with one bounded redacted stderr line, instead of burning the same-request
 * retry budget. Nothing else about this loop's budgets, backoff, or statuses
 * changes. */
async function runChatRequestLoop(
  input: ChatRequestInput,
  clampRemaining: boolean,
  stripRemaining = true,
  attemptBase = 0,
): Promise<ChatRequestOutcome> {
  const sleep = input.sleep ?? defaultSleep;
  const attemptTimeoutSec = (): number => {
    if (input.attemptBudgetSec === undefined) return input.requestTimeoutSec;
    return Math.min(input.requestTimeoutSec, input.attemptBudgetSec());
  };
  const followUpAllowed = (): boolean => input.attemptBudgetSec === undefined || input.attemptBudgetSec() > 0;
  for (let attempt = 1; ; attempt++) {
    // #726: checked before every attempt, so an abort landing during a retry
    // backoff (or a clamp/strip retry) ends the request instead of firing a
    // new one into an endpoint the caller has abandoned.
    if (input.signal?.aborted) {
      return { status: "failure", failure: new TransportFailure("cancelled", "model request cancelled") };
    }
    // #1200: report ONE event per actual wire call, at its decision point.
    // A discarded call (the loop followed it with a same-request retry) and
    // a returned one alike are real provider attempts; the clamp/strip
    // recursions and the nested strip loop carry this hook with their copied
    // input, so the whole retry tree reports through it.
    const callStart = Date.now();
    const timeout = attemptTimeoutSec();
    if (timeout <= 0) return { status: "failure", failure: new TransportFailure("request_timeout", "model request deadline elapsed") };
    const outcome = await runChatRequestOnce({ ...input, requestTimeoutSec: timeout });
    const report = (discarded: boolean): void => {
      // #1466: the report carries the attempt's own index and timing, so a
      // consumer can account the discarded wire attempts exactly once and
      // see when each of them was answered.
      const timing = outcome.status === "ok" ? outcome.timing : undefined;
      input.onWireCall?.({
        discarded,
        elapsedSec: (Date.now() - callStart) / 1000,
        maxTokens: tokenFieldAndValue(input.payload.body)?.value ?? null,
        attempt: attemptBase + attempt,
        ...(timing !== undefined ? { timing } : {}),
      });
    };
    if (outcome.status === "failure") {
      // #1080: a TERMINAL provider failure (quota exhausted, model retired)
      // spends no attempt and no sleep here — the original failure is returned
      // unchanged so the tier seam sees the same instance and can fail over
      // immediately. Checked BEFORE the clamp/strip retries, deliberately: a
      // permanently-failed lane must not spend an extra wire attempt proving
      // it, and all three of those decisions only fire on a request-shape
      // rejection whose body states a token cap, names a structured-output
      // parameter, or names the system cache checkpoint (400, or the 415/422
      // a validation-style gateway returns), none of which is
      // terminal evidence. The retry budgets and backoff constants below are
      // unchanged for every non-terminal failure.
      const terminal = classifyTerminalProviderFailure(outcome.failure);
      if (terminal !== null) {
        report(false);
        process.stderr.write(`${terminalProviderFailureLine(terminal, callKnownSecrets(input.apiKey, input.extraHeaders, endpointUrlCredentialOrEmpty(input.baseUrl)))}; bypassing same-request retries\n`);
        return outcome;
      }
      const clamp = clampRemaining
        ? tokenClampRetry(input, outcome.failure)
        : null;
      if (clamp !== null && followUpAllowed()) {
        report(true);
        process.stderr.write(`clamped ${clamp.field} ${clamp.from} -> ${clamp.to} (${clamp.reason})\n`);
        // #1466: the follow-up call continues the attempt numbering, so
        // the wire calls of one request are numbered 1..N across the whole
        // retry tree.
        return runChatRequestLoop({ ...clamp.input, requestTimeoutSec: attemptTimeoutSec() }, false, stripRemaining, attemptBase + attempt);
      }
      const strip = stripRemaining
        ? structuredOutputStripRetry(input, outcome.failure)
        : null;
      if (strip !== null && followUpAllowed()) {
        report(true);
        process.stderr.write(`removed ${strip.surface} for one retry (HTTP 400 body named it)\n`);
        const retryOutcome = await runChatRequestLoop({ ...strip.input, requestTimeoutSec: attemptTimeoutSec() }, clampRemaining, false, attemptBase + attempt);
        // #1047 (review): a successful strip retry is tagged with the surface
        // it dropped, so callers can report the EFFECTIVE request rather than
        // the configuration; a failed one returns unchanged. The nested loop
        // reported its own wire calls, so this branch reports nothing more.
        if (retryOutcome.status === "ok") {
          return { ...retryOutcome, strippedStructuredOutput: strip.surface };
        }
        return retryOutcome;
      }
      // #1655 (review): the system cache checkpoint strip shares the SAME
      // single strip budget as the structured-output strip above — at most ONE
      // strip retry per request, whichever surface it was — so the recursion
      // hands over `stripRemaining` false just like the structured strip.
      const checkpoint = stripRemaining
        ? systemCacheCheckpointStripRetry(input, outcome.failure)
        : null;
      if (checkpoint !== null && followUpAllowed()) {
        report(true);
        process.stderr.write(`removed ${checkpoint.surface} for one retry (HTTP ${outcome.failure.status} body named it)\n`);
        // The nested loop reported its own wire calls, so this branch reports
        // nothing more. The outcome carries NO structured-output tag: this
        // strip dropped the checkpoint, not the structured-output parameter,
        // and that tag means exactly one thing. It DOES carry its own tag,
        // mirroring the strip above, so callers can report the EFFECTIVE
        // request bytes — the plain-string system — instead of letting a
        // pre-call persisted artifact stand as the wire's word.
        const retryOutcome = await runChatRequestLoop({ ...checkpoint.input, requestTimeoutSec: attemptTimeoutSec() }, clampRemaining, false, attemptBase + attempt);
        if (retryOutcome.status === "ok") {
          return { ...retryOutcome, strippedSystemCacheCheckpoint: true };
        }
        return retryOutcome;
      }
      if (
        outcome.failure.kind === "http_status"
        && outcome.failure.status !== undefined
        && RETRYABLE_HTTP_STATUSES.has(outcome.failure.status)
        && attempt < (input.maxRetryAttempts ?? HTTP_RETRY_ATTEMPTS)
        && followUpAllowed()
      ) {
        report(true);
        const delaySec = outcome.failure.retryAfterSec ?? 2 ** (attempt - 1);
        // Leave up to one second for the retry when a budget is set.
        const delayCapSec = input.attemptBudgetSec !== undefined
          ? Math.min(HTTP_RETRY_MAX_DELAY_SEC, Math.max(0, attemptTimeoutSec() - 1))
          : HTTP_RETRY_MAX_DELAY_SEC;
        await sleep(Math.max(0, Math.min(delaySec, delayCapSec)) * 1000);
        continue;
      }
      report(false);
    } else {
      report(false);
    }
    return outcome;
  }
}

// ── max_tokens clamp on HTTP 400 (#824) ─────────────────────────────────────
// Parse only an explicitly stated cap from the error body; anything
// unparseable or non-token-related returns null and the original failure
// stands. The request numbers echoed inside the bodies are never trusted:
// the retry decision compares the stated cap against the value this payload
// actually sent, and a clamp only ever lowers it.

/** One explicitly stated provider cap parsed from a 400 body. */
export interface StatedTokenCap {
  cap: number;
  reason: "provider limit" | "context window";
}

// `<field>: <sent> > <cap>, which is the maximum allowed number of output
// tokens ...` — the comparison form itself states the cap.
const COMPARISON_CAP = /\bmax_(?:completion_)?tokens:\s*\d+\s*>\s*(\d+)\b/;
// `<field> is too large: <sent>. This model supports at most <cap> completion
// tokens ...` — both halves are required, and the cap number is bound to the
// completion-tokens unit it must name, so an unrelated "supports at most <N>
// tools" figure in the same sentence is never taken as the output cap.
const TOO_LARGE_SENT = /\bmax_(?:completion_)?tokens is too large:\s*\d+\b/;
const SUPPORTS_AT_MOST = /\bsupports at most (\d+) completion tokens\b/i;
// `maximum context length is <window> tokens ... request has <input> input
// tokens` — clamps to window - input, only when both numbers are present.
const CONTEXT_WINDOW = /\bmaximum context length is (\d+) tokens\b/i;
const CONTEXT_INPUT = /\brequest has (\d+) input tokens\b/i;

/** The human-readable message of a 400 body: `error.message` when the body
 * is a JSON error object, otherwise the raw body text. */
function errorMessageText(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const error = (parsed as Record<string, unknown>).error;
      if (typeof error === "object" && error !== null && !Array.isArray(error)) {
        const message = (error as Record<string, unknown>).message;
        if (typeof message === "string") return message;
      }
    }
  } catch {
    // Plain-text body: matched as-is below.
  }
  return body;
}

/** Parse the token cap a 400 body explicitly states, if any. */
export function parseStatedTokenCap(body: string | undefined): StatedTokenCap | null {
  if (body === undefined || body === "") return null;
  const message = errorMessageText(body);
  const comparison = COMPARISON_CAP.exec(message);
  if (comparison?.[1] !== undefined) {
    return { cap: Number(comparison[1]), reason: "provider limit" };
  }
  if (TOO_LARGE_SENT.test(message)) {
    const atMost = SUPPORTS_AT_MOST.exec(message);
    if (atMost?.[1] !== undefined) {
      return { cap: Number(atMost[1]), reason: "provider limit" };
    }
  }
  const window = CONTEXT_WINDOW.exec(message);
  const inputTokens = CONTEXT_INPUT.exec(message);
  if (window?.[1] !== undefined && inputTokens?.[1] !== undefined) {
    const remaining = Number(window[1]) - Number(inputTokens[1]);
    if (remaining >= 1) return { cap: remaining, reason: "context window" };
  }
  return null;
}

/** The token-limit field this wire payload carries (`max_tokens`, or
 * `max_completion_tokens` per AI_TOKENS_PARAM) and the value it would send. */
function tokenFieldAndValue(body: TransportWirePayload["body"]): { field: TokensParam; value: number } | null {
  const openAi = body as OpenAiWireBody;
  if (typeof openAi.max_completion_tokens === "number") {
    return { field: "max_completion_tokens", value: openAi.max_completion_tokens };
  }
  if (typeof body.max_tokens === "number") {
    return { field: "max_tokens", value: body.max_tokens };
  }
  return null;
}

interface TokenClampRetry {
  input: ChatRequestInput;
  field: TokensParam;
  from: number;
  to: number;
  reason: StatedTokenCap["reason"];
}

/** A one-shot same-request retry input at the stated cap, or null when the
 * failure is not a clampable token-cap 400 (unparseable body, unrelated
 * 400, no token field to lower, or a stated cap that is not below the sent
 * value — a clamp never raises). */
function tokenClampRetry(input: ChatRequestInput, failure: TransportFailure): TokenClampRetry | null {
  if (failure.kind !== "http_status" || failure.status !== 400) return null;
  const field = tokenFieldAndValue(input.payload.body);
  if (field === null) return null;
  const stated = parseStatedTokenCap(failure.body);
  if (stated === null || !Number.isSafeInteger(stated.cap) || stated.cap < 1 || stated.cap >= field.value) {
    return null;
  }
  const body = { ...input.payload.body };
  if (field.field === "max_completion_tokens") (body as OpenAiWireBody).max_completion_tokens = stated.cap;
  else body.max_tokens = stated.cap;
  return {
    input: { ...input, payload: { ...input.payload, body } },
    field: field.field,
    from: field.value,
    to: stated.cap,
    reason: stated.reason,
  };
}

// ── structured-output parameter removal on HTTP 400 (#1047) ──────────────
// A 400 whose body names the structured-output surface (`response_format`,
// `output_config`, or `json_schema`) while this payload carries it is a
// capability mismatch, not a transient error: retrying identical bytes can
// never succeed. The strip is evidence-gated on BOTH sides — the body must
// name the parameter AND the request must actually carry it — and strictly
// once per request.

interface StructuredOutputStripRetry {
  input: ChatRequestInput;
  surface: StructuredOutputSurface;
}

function structuredOutputStripRetry(input: ChatRequestInput, failure: TransportFailure): StructuredOutputStripRetry | null {
  if (failure.kind !== "http_status" || failure.status !== 400) return null;
  if (failure.body === undefined) return null;
  const body = input.payload.body as unknown as Record<string, unknown>;
  const message = errorMessageText(failure.body).toLowerCase();
  const namesSurface = message.includes("response_format") || message.includes("output_config") || message.includes("json_schema");
  if (!namesSurface) return null;

  if (body.response_format !== undefined) {
    const retryBody = { ...body };
    delete retryBody.response_format;
    return {
      input: { ...input, payload: { ...input.payload, body: retryBody as unknown as TransportWirePayload["body"] } },
      surface: "response_format",
    };
  }
  const outputConfig = body.output_config;
  if (typeof outputConfig === "object" && outputConfig !== null && !Array.isArray(outputConfig)) {
    const config = outputConfig as Record<string, unknown>;
    if (config.format === undefined) return null;
    const retryConfig = { ...config };
    delete retryConfig.format;
    const retryBody = { ...body };
    if (Object.keys(retryConfig).length > 0) retryBody.output_config = retryConfig;
    else delete retryBody.output_config;
    return {
      input: { ...input, payload: { ...input.payload, body: retryBody as unknown as TransportWirePayload["body"] } },
      surface: "output_config.format",
    };
  }
  return null;
}

// ── Anthropic system cache checkpoint removal on a shape-rejecting status
// (#1655 review) ──
// #1655 gave the corpus-only Anthropic request a prompt-cache checkpoint on
// the system prompt (`system: [{ type: "text", text, cache_control }]`). A
// self-hosted Anthropic-compatible gateway that only accepts a STRING
// `system` — or rejects `cache_control` outright — answers with a request-
// shape rejection, and the review dies on request bytes the pre-#1655 request
// never carried. The repair is the posture the #824 clamp and the #1047 strip
// already take: DEGRADE the request once instead of failing the review.
//
// The status set is the family shape-rejecting gateways actually answer with
// (review round 3): HTTP 400 Bad Request, 415 Unsupported Media Type, and
// 422 Unprocessable Content — a validation-style gateway may reject the
// block-array `system` with any of them. Only these three; 401/403/404 are
// authorization/routing failures the body gate must not paper over.
//
// The gate is evidence-gated on BOTH sides, exactly like the #1047 strip: the
// error body must NAME the checkpoint surface AND the request must actually
// CARRY it. The body-side gate is deliberately narrow — `cache_control`
// anywhere in the message, or `system` together with one of
// `string`/`array`/`type`/`expected` — so an unrelated failure ("internal
// system error") never spends the strip on a request that needs no repair.
//
// The request-side gate is what keeps the NATIVE TOOL LOOP untouched: its
// body carries tool definitions and a moving message breakpoint, so it never
// matches and its behavior is unchanged. Only the corpus-only one-shot body
// — the one request shape #1655 changed — can ever match.
//
// Like the #1047 strip, this shares the SAME single strip budget: at most
// ONE strip retry per request, structured-output or checkpoint, never both.

/** The request-shape-rejection statuses a checkpoint-rejecting gateway may
 * answer with: 400 Bad Request, 415 Unsupported Media Type, and 422
 * Unprocessable Content (validation-style gateways). Narrow on purpose —
 * authorization (401/403) and routing (404) failures are never a shape
 * rejection and must fail as-is. None of these is in RETRYABLE_HTTP_STATUSES,
 * so the strip and the backoff loop never both fire on one status. */
const SHAPE_REJECTION_STATUSES: ReadonlySet<number> = new Set([400, 415, 422]);

interface SystemCacheCheckpointStripRetry {
  input: ChatRequestInput;
  surface: "system cache checkpoint";
}

/**
 * Does a shape-rejection error body NAME the Anthropic system checkpoint
 * surface? `cache_control` is that surface's own wire field, so its presence
 * is decisive; a body that only says `system` needs a second word that narrows
 * it to the field's TYPE (`string`/`array`/`type`/`expected`), because a bare
 * "system" also shows up in unrelated failures ("internal system error").
 */
function namesSystemCacheCheckpoint(message: string): boolean {
  if (message.includes("cache_control")) return true;
  if (!message.includes("system")) return false;
  return message.includes("string") || message.includes("array") || message.includes("type") || message.includes("expected");
}

/**
 * The corpus-only Anthropic body that carries the #1655 system checkpoint:
 * `system` is EXACTLY ONE cache-checkpointed text block, there are no tool
 * definitions, the single user message's content is a plain string, and no
 * OTHER `cache_control` marker exists anywhere in the body. The last two
 * conditions are what keep the NATIVE TOOL LOOP out — its body carries tools
 * and a moving message breakpoint — so only the one-shot request #1655
 * changed can ever match. Returns the block's text (the plain string the
 * stripped request sends), or null when this body is not that shape.
 */
function corpusOnlySystemCheckpoint(body: Record<string, unknown>): { text: string } | null {
  const system = body.system;
  if (!Array.isArray(system) || system.length !== 1) return null;
  const block = system[0];
  if (typeof block !== "object" || block === null || Array.isArray(block)) return null;
  const record = block as Record<string, unknown>;
  if (record.type !== "text" || typeof record.text !== "string") return null;
  const cacheControl = record.cache_control;
  if (typeof cacheControl !== "object" || cacheControl === null || Array.isArray(cacheControl)) return null;
  if ((cacheControl as Record<string, unknown>).type !== "ephemeral") return null;
  if (body.tools !== undefined) return null;
  const messages = body.messages;
  if (!Array.isArray(messages) || messages.length !== 1) return null;
  const message = messages[0];
  if (typeof message !== "object" || message === null || Array.isArray(message)) return null;
  if (typeof (message as Record<string, unknown>).content !== "string") return null;
  if (carriesCacheControlOutsideSystem(body)) return null;
  return { text: record.text };
}

/**
 * Does any object OUTSIDE the `system` field carry a `cache_control` key? The
 * marker is a WIRE FIELD, not a substring: a prompt that merely mentions
 * `cache_control` is not a checkpoint, and the `system` block's own marker is
 * the one this strip is about to remove.
 */
function carriesCacheControlOutsideSystem(body: Record<string, unknown>): boolean {
  const seen = new WeakSet<object>();
  const visit = (value: unknown): boolean => {
    if (typeof value !== "object" || value === null) return false;
    if (seen.has(value)) return false;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        if (visit(item)) return true;
      }
      return false;
    }
    const record = value as Record<string, unknown>;
    if ("cache_control" in record) return true;
    for (const child of Object.values(record)) {
      if (visit(child)) return true;
    }
    return false;
  };
  for (const [key, child] of Object.entries(body)) {
    if (key === "system") continue;
    if (visit(child)) return true;
  }
  return false;
}

/**
 * A one-shot same-request retry with the #1655 system cache checkpoint
 * removed, or null when the failure is not a checkpoint-naming request-shape
 * rejection (400/415/422) on a corpus-only Anthropic body that carries the
 * checkpoint. The retry body is the exact pre-#1655 bytes: the same body with
 * `system` set back to the block's plain text.
 */
function systemCacheCheckpointStripRetry(input: ChatRequestInput, failure: TransportFailure): SystemCacheCheckpointStripRetry | null {
  if (failure.kind !== "http_status" || failure.status === undefined || !SHAPE_REJECTION_STATUSES.has(failure.status)) return null;
  if (failure.body === undefined) return null;
  const message = errorMessageText(failure.body).toLowerCase();
  if (!namesSystemCacheCheckpoint(message)) return null;
  if (input.apiFormat !== "anthropic") return null;
  const body = input.payload.body as unknown as Record<string, unknown>;
  const checkpoint = corpusOnlySystemCheckpoint(body);
  if (checkpoint === null) return null;
  const retryBody = { ...body, system: checkpoint.text };
  return {
    input: { ...input, payload: { ...input.payload, body: retryBody as unknown as TransportWirePayload["body"] } },
    surface: "system cache checkpoint",
  };
}

/**
 * An in-band provider error as a typed failure: the wire call succeeded
 * (2xx), but the body itself declares a provider error — a non-stream JSON
 * `error` envelope or an SSE `error` event. Consumers then see an ordinary
 * transport failure: the SAME terminal/availability classification, secret
 * masking, and bounded lane recovery apply, and no consumer ever receives a
 * "successful" response carrying a raw error body. The failure carries the
 * provider's error text for the classifier's bounded scan; a stream has no
 * single body, so the captured error value rides a synthesized envelope the
 * classifier's own grammar reads.
 */
function inBandProviderError(bodyText: string): TransportFailure {
  return new TransportFailure(
    "provider_in_band_error",
    "model endpoint answered with an in-band provider error",
    { body: bodyText },
  );
}

/**
 * The single-shot transport path: exactly one wire attempt, no 429/5xx
 * backoff loop and no clamp/strip retries. #1073's confidence scorer uses
 * this — its contract is one bounded attempt that degrades to `unscored`
 * on any failure, never a retry — while every review lane keeps
 * `runChatRequest`. An in-band provider error (a 2xx body declaring an
 * error) surfaces as a `provider_in_band_error` failure here, so BOTH
 * entries of the transport surface report it the same way.
 */
export async function runChatRequestOnce(input: ChatRequestInput): Promise<ChatRequestOutcome> {
  const streaming = input.payload.body.stream === true;
  const retainReplay = input.apiFormat === "anthropic" && input.retainAnthropicReplay === true;
  try {
    const result = await runHttpRequest({
      baseUrl: input.baseUrl,
      apiFormat: input.apiFormat,
      bodyText: JSON.stringify(input.payload.body),
      apiKey: input.apiKey,
      anthropicVersion: input.anthropicVersion,
      requestTimeoutSec: input.requestTimeoutSec,
      connectTimeoutSec: input.connectTimeoutSec,
      stream: streaming,
      ...(input.maxResponseBytes !== undefined ? { maxResponseBytes: input.maxResponseBytes } : {}),
      ...(input.extraHeaders !== undefined ? { extraHeaders: input.extraHeaders } : {}),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });
    if (!streaming) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(result.body);
      } catch {
        return {
          status: "failure",
          failure: new TransportFailure("network", "model endpoint returned a non-JSON body"),
        };
      }
      // #1466: the timing rides the objects the caller receives — the
      // parsed provider body (when it is an object) and the normalized
      // projection alike. The property is non-enumerable, so the persisted
      // response body stays byte-identical to what the provider sent.
      if (parsed !== null && typeof parsed === "object") attachTransportTiming(parsed, result.timing);
      const response = attachTransportTiming(normalizeNonStreamedResponse(parsed, retainReplay), result.timing);
      // The conversion boundary is the loop's own consumption view (a
      // truthy `error` is the error it would throw): a falsy error key
      // (`null`, `false`, absent) stays a success, byte-for-byte as before.
      if (response.error) {
        const failure = inBandProviderError(result.body);
        attachTransportTiming(failure, result.timing);
        return { status: "failure", failure };
      }
      return { status: "ok", response, raw: retainReplay ? response : parsed, timing: result.timing };
    }
    const response = attachTransportTiming(reassembleSse(result.body, input.apiFormat, retainReplay), result.timing);
    if (response.error) {
      const failure = inBandProviderError(JSON.stringify({ error: response.error }));
      attachTransportTiming(failure, result.timing);
      return { status: "failure", failure };
    }
    return { status: "ok", response, raw: response, timing: result.timing };
  } catch (error) {
    if (error instanceof TransportFailure) return { status: "failure", failure: error };
    throw error;
  }
}

function contentBlocksText(value: unknown): string {
  if (!Array.isArray(value)) return "";
  return value.flatMap((item) => {
    if (typeof item !== "object" || item === null) return [];
    const block = item as Record<string, unknown>;
    return block.type === "text" && typeof block.text === "string" ? [block.text] : [];
  }).join("");
}

/**
 * Normalize a non-streamed provider body into the shared response shape.
 * Verdict parsing operates on the raw body (`raw`), which keeps its
 * protocol-native shape exactly like v2; this projection only feeds
 * consumers that want one provider-neutral shape.
 */
export function normalizeNonStreamedResponse(parsed: unknown, retainReplay = false): NormalizedModelResponse {
  const record = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : {};
  const usageRecord = typeof record.usage === "object" && record.usage !== null ? record.usage as Record<string, unknown> : null;
  const promptTokens = typeof usageRecord?.prompt_tokens === "number"
    ? usageRecord.prompt_tokens
    : typeof usageRecord?.input_tokens === "number" ? usageRecord.input_tokens : 0;
  const completionTokens = typeof usageRecord?.completion_tokens === "number"
    ? usageRecord.completion_tokens
    : typeof usageRecord?.output_tokens === "number" ? usageRecord.output_tokens : 0;

  let content = "";
  let toolCalls: NormalizedModelResponse["toolCalls"] = [];
  let toolUsePresent = false;
  let finishReason: string;
  if (Array.isArray(record.choices)) {
    const first = typeof record.choices[0] === "object" && record.choices[0] !== null
      ? record.choices[0] as Record<string, unknown>
      : {};
    const message = typeof first.message === "object" && first.message !== null ? first.message as Record<string, unknown> : {};
    content = typeof message.content === "string" ? message.content : "";
    const rawToolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    toolUsePresent = rawToolCalls.length > 0;
    toolCalls = rawToolCalls.flatMap((item) => {
      if (typeof item !== "object" || item === null) return [];
      const tool = item as Record<string, unknown>;
      const fn = typeof tool.function === "object" && tool.function !== null ? tool.function as Record<string, unknown> : {};
      const id = typeof tool.id === "string" ? tool.id : "";
      const name = typeof fn.name === "string" ? fn.name : "";
      const args = typeof fn.arguments === "string" ? fn.arguments : "{}";
      if (id === "" || name === "") return [];
      return [{ id, type: "function" as const, function: { name, arguments: args } }];
    });
    finishReason = typeof first.finish_reason === "string" ? first.finish_reason : "stop";
  } else {
    content = contentBlocksText(record.content);
    if (Array.isArray(record.content)) {
      for (const block of record.content) {
        if (block === null || typeof block !== "object" || block.type !== "tool_use") continue;
        toolUsePresent = true;
        if (typeof block.id !== "string" || !block.id || typeof block.name !== "string" || !block.name) continue;
        toolCalls.push({ id: block.id, type: "function", function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) } });
      }
    }
    finishReason = typeof record.stop_reason === "string" ? record.stop_reason : "stop";
  }
  const response: NormalizedModelResponse = {
    id: typeof record.id === "string" ? record.id : "",
    object: "chat.completion",
    model: typeof record.model === "string" ? record.model : "",
    content,
    toolCalls,
    ...(toolUsePresent ? { toolUsePresent: true as const } : {}),
    finishReason,
    usage: usageRecord ? { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens } : null,
    error: record.error ?? undefined,
  };
  if (response.usage && usageRecord) {
    const details = (usageRecord.output_tokens_details ?? usageRecord.completion_tokens_details) as Record<string, unknown> | undefined;
    const promptDetails = usageRecord.prompt_tokens_details as Record<string, unknown> | undefined;
    const reasoning = details?.thinking_tokens ?? details?.reasoning_tokens;
    const cacheRead = usageRecord.cache_read_input_tokens ?? promptDetails?.cached_tokens;
    if (typeof reasoning === "number") response.usage.reasoningTokens = reasoning;
    if (typeof cacheRead === "number") response.usage.cacheReadTokens = cacheRead;
    if (typeof usageRecord.cache_creation_input_tokens === "number") response.usage.cacheWriteTokens = usageRecord.cache_creation_input_tokens;
  }
  if (retainReplay && Array.isArray(record.content)) {
    if (record.content.every((block) => block !== null && typeof block === "object" && !Array.isArray(block))) {
      const signedCount = record.content.filter((block) => readThinkingBlock(block) !== undefined).length;
      if (signedCount > 0) response.signedBlocksReceived = signedCount;
      if (finishReason === "tool_use") attachAnthropicReplay(response, record.content);
    }
  }
  return response;
}
