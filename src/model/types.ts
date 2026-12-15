export type ApiFormat = "openai" | "anthropic";
export type RequestShape = "default" | "trailing_task";
export type ResponseFormatMode = "off" | "json_object" | "json_schema";
export type TokensParam = "max_tokens" | "max_completion_tokens";
/** Every verdict the runtime publishes. The `verdict` step output names exactly these. */
export const VERDICT_VALUES = ["approve", "request_changes", "incomplete"] as const;
/** #1973: the reviewer's one explicit semantic choice. Historical binary verdicts still parse;
 * a model verdict is never by itself a native approval — the final disposition owns publication. */
export type VerdictValue = (typeof VERDICT_VALUES)[number];

/** Every provenance the runtime writes to `verdict_source`: the verdict-policy
 * pass, a fail-closed enforcement layer, or the unchanged-diff skip that
 * carried the prior verdict. The `verdict-source` step output names exactly these. */
export const VERDICT_SOURCES = ["model", "findings", "enforcement", "carry_forward"] as const;
export type VerdictSource = (typeof VERDICT_SOURCES)[number];

/** The provenances the verdict-policy layer writes: every runtime provenance
 * except the unchanged-diff skip's carry-forward, which no policy pass
 * produces. Derived from the runtime vocabulary, so a provenance the runtime
 * gains needs no edit in the policy. */
export type VerdictPolicySource = Exclude<VerdictSource, "carry_forward">;

/**
 * Contract 1: model request config. Everything the request builder needs,
 * resolved from the typed action config. No provider or model names here:
 * capabilities come from config (`apiFormat`, `responseFormat`, `tokensParam`).
 */
export interface ModelRequestConfig {
  apiFormat: ApiFormat;
  model: string;
  system: string;
  user: string;
  corpus: string;
  stream: boolean;
  shape: RequestShape;
  maxTokens: number;
  /** Empty string means "omit the temperature field entirely" (v2 semantics). */
  temperature: number | "";
  /** Structured-output mode. OpenAI-compatible wires carry it as
   * `response_format`; the Anthropic wire family carries it as
   * `output_config.format` and only for `json_schema` under the lane's
   * explicit opt-in (#1047) — `json_object` has no Anthropic-native
   * equivalent and is never translated. */
  responseFormat: ResponseFormatMode;
  /** OpenAI-compatible token-limit field name. */
  tokensParam: TokensParam;
  /** #998: the resolved reasoning effort for this call, or "" to omit the
   * provider's effort field entirely. Free-form and bounded by the config
   * layer; passed through verbatim (no clamping, no invented vocabulary). */
  reasoningEffort: string;
  /** #998: the lane's own opt-in that its Anthropic-format endpoint accepts
   * `output_config.effort` (`ai-anthropic-effort-support` for the base/primary
   * route, `ai-smart-anthropic-effort-support`, `ai-fallback-anthropic-effort-support`,
   * `ai-specialist-anthropic-effort-support` — never inherited across lanes,
   * #1049 review). False means the Anthropic body carries no
   * effort field even when `reasoningEffort` is set. Ignored by OpenAI. */
  anthropicEffortSupported: boolean;
  /** #1047: the lane's own opt-in that its Anthropic-format endpoint accepts
   * Anthropic-native structured output (`output_config.format` with the
   * verdict JSON schema) — `ai-anthropic-structured-output-support` for the
   * base/primary route, `ai-smart-anthropic-structured-output-support`,
   * `ai-fallback-anthropic-structured-output-support`; never inherited across
   * lanes. False (the default) keeps the request bytes unchanged: a resolved
   * `json_schema` is NOT sent and the configuration is reported as
   * prompt-only. `json_object` is never sent on this wire family regardless
   * (no Anthropic-native equivalent exists to opt into). Ignored by OpenAI. */
  anthropicStructuredOutputSupported: boolean;
  /** #1655: whether this request's Anthropic system prompt carries the
   * prompt-cache checkpoint (a one-block `system` array with
   * `cache_control: { type: "ephemeral" }`).
   *
   * TRUE for the corpus-only REVIEW request — the request #1655 scoped, and
   * the one whose transport lane can DEGRADE a gateway that rejects the
   * marker (the #1655 checkpoint strip in `src/transport/transport.ts`).
   *
   * FALSE for every ONE-attempt lane. The confidence scorer (#1073) and the
   * follow-up answer executor (#1294) each make exactly ONE wire attempt by
   * contract — a boundary they enforce, not negotiate — so they cannot retry
   * without the marker: a gateway that accepts only a string `system` would
   * answer 400, and the capability that call exists to produce (a confidence
   * score, a follow-up answer) would be lost. The marker would buy the
   * follow-up lane nothing anyway — its system prompt is a single line, far
   * below any prompt cache's minimum prefix.
   *
   * Required, with no default: every construction site states the decision,
   * so a lane can never silently inherit a wire surface it has no way to
   * repair. Ignored by the OpenAI wire family — `cache_control` is
   * Anthropic-only. */
  anthropicCacheCheckpoint: boolean;
  /** #1368: the INNER JSON schema object used instead of the pinned verdict
   * schema when `responseFormat === "json_schema"` — the confidence scorer's
   * own compact answer contract (`CONFIDENCE_ANSWER_JSON_SCHEMA`). Absent
   * (the default) keeps the request bytes unchanged: OpenAI carries the
   * verdict schema wrapper, Anthropic the verdict output format, exactly as
   * before. */
  responseSchema?: Record<string, unknown>;
  /** #1678 hardening: the run's exact in-scope requirement IDs. When present
   * (and no `responseSchema` override claims the slot), the `json_schema`
   * response format carries the run-specific pinning — coverage non-null,
   * exactly N items, enum-pinned IDs — built by the ONE owner builder
   * (`buildRunVerdictSchema` / `buildRunVerdictOutputFormat`). Absent keeps
   * the base verdict wrapper byte-for-byte; prompt-only formats ignore it
   * entirely (the deterministic validator carries the contract there). */
  verdictRequirementIds?: readonly string[];
}

/**
 * Contract 2: transport wire payload. Protocol-specific field names stay
 * protocol-native (snake_case where the wire format uses it); secrets never
 * appear here — auth headers are the transport's job.
 */
export interface TransportWirePayload {
  endpointPath: "/chat/completions" | "/messages";
  body: OpenAiWireBody | AnthropicWireBody;
}

export interface OpenAiMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
}

export interface OpenAiWireBody {
  model: string;
  stream: boolean;
  messages: OpenAiMessage[];
  max_tokens?: number;
  max_completion_tokens?: number;
  temperature?: number;
  response_format?: Record<string, unknown>;
  stream_options?: { include_usage: boolean };
  /** #998: the OpenAI-protocol effort field, verbatim. */
  reasoning_effort?: string;
}

/**
 * #1655: Anthropic's cache-checkpointed text block — the shape the native
 * tool loop's Conversation renderer already places on its system breakpoint
 * (`src/model/conversation.ts`). One block, one ephemeral checkpoint.
 */
export interface AnthropicSystemCacheBlock {
  type: "text";
  text: string;
  cache_control: { type: "ephemeral" };
}

/**
 * #1655: the `system` field of an Anthropic request. The one-shot corpus
 * request carries the system prompt as a single cache-checkpointed text
 * block; an empty system stays the plain string (never an empty-block array).
 */
export type AnthropicSystem = string | [AnthropicSystemCacheBlock];

export interface AnthropicWireBody {
  model: string;
  max_tokens: number;
  stream: boolean;
  /** #1655: the one-shot request carries the system prompt as a single
   * cache-checkpointed text block (mirroring the Conversation renderer's
   * stable breakpoint); an empty system passes through as the plain string. */
  system: AnthropicSystem;
  messages: [{ role: "user"; content: string }];
  temperature?: number;
  /** #998/#1047: Anthropic's own container for output controls; `effort` is
   * only present under the operator's explicit `ai-anthropic-effort-support`
   * opt-in, and `format` (#1047) only under the lane's
   * `ai-*-anthropic-structured-output-support` opt-in with a resolved
   * `json_schema`. Never carries OpenAI's `reasoning_effort`. */
  output_config?: Record<string, unknown>;
}

export interface NormalizedToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface NormalizedUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** #910: prompt-cache reads/writes as the provider reported them.
   * OpenAI-style providers count reads inside promptTokens; Anthropic reports
   * them outside input_tokens. The OpenAI path sets them only when non-zero;
   * the Anthropic path (#1466) sets a counter the provider REPORTED even when
   * its value is zero, and leaves an unreported counter absent. */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

/**
 * Contract 3: normalized model response — one shape regardless of provider,
 * streaming, or error source. Mirrors the v2 SSE reassembler's normalized
 * OpenAI-style output.
 */
export interface NormalizedModelResponse {
  id: string;
  object: "chat.completion";
  model: string;
  content: string;
  toolCalls: NormalizedToolCall[];
  finishReason: string;
  usage: NormalizedUsage | null;
  error: unknown;
  /** #1047: block-shape counters the streamed reassemblers fill in so an
   * unusable response can be diagnosed (reasoning-only vs zero output vs
   * framing loss) without ever retaining content. Counts only — never text.
   * `thinking` counts Anthropic thinking blocks and OpenAI-compatible
   * `reasoning_content`/`reasoning` deltas alike; `text` counts text
   * segments; `toolUse` counts tool-use blocks. Absent when a stream carried
   * none of a block kind. */
  blockCounts?: { text: number; thinking: number; toolUse: number };
}

export interface NormalizedFinding {
  severity: "blocker" | "major" | "minor" | "info";
  category: string;
  file: string | null;
  line: number | null;
  message: string;
  preliminaryFinding?: number;
  /** #762: inclusive last line of the affected range; absent means the range
   * is the single `line`. Never verdict authority. */
  endLine?: number;
  /** #762: exact replacement text for the file's lines [line..endLine];
   * rendered one-click where the forge supports it. Never verdict authority. */
  suggestion?: string;
  /** #762: a concise coding-agent prompt describing the fix, presented
   * separately. Never verdict authority. */
  agentPrompt?: string;
}

/**
 * #750: the structured dispositions a reviewer may record for a
 * deterministic `must_check` item. A required check is a mandatory review
 * QUESTION, not automatically an implementation requirement: `not_applicable`
 * is a completed disposition when the reviewer can ground it in the actual
 * change context, and `unmet` (#1381) is a completed-but-failed one — the
 * reviewer performed the check and confirmed the requirement is NOT
 * satisfied, so it is recorded but never clean coverage.
 */
export type RequiredCheckStatus = "satisfied" | "not_applicable" | "unresolved" | "unmet";

/**
 * #1003: the opt-in human-review triage answer — "does this change need a
 * specialized/owning human review?". Tri-state, and fail-closed: the parser
 * accepts only an exact match of one of the three literals, so a missing,
 * null, wrongly typed, or unrecognized answer becomes `unknown` (visible
 * "we could not decide"), never a silent `not_required`. Advisory only — it
 * never influences verdict, findings, or any capability.
 */
export type ReviewTriageDecision = "not_required" | "required" | "unknown";

export interface NormalizedRequiredCheckDisposition {
  /** The check text as the model echoed it (sanitized, bounded). */
  check: string;
  /**
   * One of the three reviewer dispositions, or the internal-only
   * `"invalid"` marker: the model attributed an answer to this check but
   * the answer was unusable (unknown status alias, ungrounded
   * not_applicable). The coverage evaluation treats it as
   * malformed and leaves the check unresolved; it is never a valid
   * disposition and never appears in the wire schema.
   */
  status: RequiredCheckStatus | "invalid";
  /** Bounded control-char-free rationale; null when absent/empty. */
  rationale: string | null;
}

/**
 * Contract 4: parsed review verdict. `extra` carries every additional key the
 * model produced (v2 passes them through to ai-output.json untouched).
 *
 * `smartReviewRequested` / `smartReviewReason` (#721) are the reviewer's
 * structured request for a smart-tier second pass, normalized by the parser:
 * requested is true only for the JSON boolean `true`, and the reason is a
 * bounded single-line string (or null). PR-controlled prose cannot forge the
 * request — the fields are read from the parsed verdict object, never from
 * review markdown.
 */
/** #766: one per unresolved review thread the corpus listed. `invalid`
 * marks an attributable entry whose disposition word was not recognized;
 * the v2 enforcement pass treats it as missing. */
export interface NormalizedThreadDisposition {
  threadId: string;
  disposition: "fixed" | "open" | "disputed" | "withdrawn" | "invalid";
  evidence: string | null;
}

/** One per outstanding human change-request review the corpus listed.
 * Unlike thread dispositions there is no alias table: only the two literal
 * words survive; anything else is `invalid` and the v2 enforcement pass
 * treats it as missing. */
export interface NormalizedHumanReviewDisposition {
  reviewId: string;
  disposition: "addressed" | "not_addressed" | "invalid";
  evidence: string | null;
}

/**
 * #1627: content-free receipt for a disposition entry the parser DROPPED
 * (an entry that cannot be attributed to any check identity, so no row can
 * ever fold from it). The reason vocabulary mirrors the fold's own: a
 * non-object array element, or an object whose check text is missing,
 * non-string, empty after sanitization, or over the echo cap.
 */
export type RequiredCheckDispositionDropReason = "non-object-entry" | "unattributable-check";

export interface RequiredCheckDispositionDrop {
  reason: RequiredCheckDispositionDropReason;
}

/**
 * #1627: bounded, content-free accounting of the parser's silent drops —
 * the receipt that makes a "5 total, 5 unresolved" run explainable from the
 * artifacts. `dropped` is capped (a hostile model answer can carry any
 * number of junk entries); `capReached` records that the
 * MAX_REQUIRED_CHECKS truncation actually dropped trailing entries. Absent
 * (null) when nothing was dropped and the cap never bound — a well-formed
 * answer keeps the artifact byte-identical.
 */
export interface RequiredCheckDispositionReceipt {
  dropped: RequiredCheckDispositionDrop[];
  capReached: boolean;
}

export interface ParsedReviewVerdict {
  verdict: VerdictValue;
  reviewMarkdown: string;
  findings: NormalizedFinding[];
  requirementCoverage: unknown;
  /**
   * #750: structured dispositions for the deterministic must_check items —
   * the normalized array when the model emitted a usable one, null when the
   * key was present but carried no usable array. Tri-state with
   * `requiredCheckDispositionsEmitted`: only true key absence may use the
   * legacy coexistence path; an explicitly emitted null/malformed value
   * fails conservatively as structured-incomplete.
   */
  requiredCheckDispositions: NormalizedRequiredCheckDisposition[] | null;
  /** True iff the model emitted the `required_check_dispositions` key at all. */
  requiredCheckDispositionsEmitted: boolean;
  /**
   * #1627: bounded content-free receipt of the entries the disposition
   * parser dropped (plus the MAX_REQUIRED_CHECKS truncation flag), so a
   * silently-unanswered check is explainable from the artifacts. Null when
   * nothing was dropped and the cap never bound. Preserved entries —
   * including `status: "invalid"` ones — are never drops.
   */
  requiredCheckDispositionReceipt?: RequiredCheckDispositionReceipt | null;
  /** #766: same tri-state as the required-check dispositions. */
  threadDispositions: NormalizedThreadDisposition[] | null;
  threadDispositionsEmitted: boolean;
  /** Same tri-state as the thread dispositions. */
  humanReviewDispositions: NormalizedHumanReviewDisposition[] | null;
  humanReviewDispositionsEmitted: boolean;
  smartReviewRequested: boolean;
  /** Bounded single-line reason; null when no request (or no usable reason). */
  smartReviewReason: string | null;
  /**
   * #1003: the tri-state human-review triage answer, fail-closed to
   * `unknown`, and its bounded single-line reason ("" when the model gave
   * none). Parsed from the verdict object — never from review markdown, so
   * PR-controlled prose cannot forge it — and it influences no other field.
   */
  reviewTriageDecision: ReviewTriageDecision;
  reviewTriageReason: string;
  /**
   * #1005: the model-selected LOGICAL routing target IDs for the human-review
   * triage answer. Bounded, control-char-free, lowercased strings, deduped;
   * empty when the model emitted none. These are logical IDs only — the model
   * can never name a concrete GitHub user or team here, and the deterministic
   * resolver validates every ID against trusted configuration before any
   * reviewer request is made.
   */
  reviewTriageTargets: string[];
  /**
   * #1337: structured dependency-upgrade coverage accounting answer,
   * normalized fail-closed (unknown status word → `invalid`, which the
   * rollup counts as not-checked). Tri-state with
   * `dependencyCoverageEmitted`, same shape as the required-check
   * dispositions: only true key absence may read "not reported".
   */
  dependencyCoverage: import("./dependency-coverage.js").NormalizedDependencyCoverageAspect[] | null;
  /** True iff the model emitted the `dependency_coverage` key at all. */
  dependencyCoverageEmitted: boolean;
  /**
   * #1835/#1973: the reviewer's declared merge-critical unresolved questions
   * — normalized fail-closed (a present but unusable serialization collapses
   * to one generic subject, never to "no unknowns"). Empty unless usable
   * declarations exist. This is the structured counterpart of the Unknowns
   * or Needs Verification section: consumed by the authoritative disposition
   * as `reviewer_declared_unknown` evidence — an ADVISORY projection under a
   * completed verdict (#1973: the whole-review `incomplete` choice is the
   * semantic withholding decision), and a fail-closed MATERIAL entry when the
   * declaration is the unreadable sentinel. A declaration whose `affects`
   * citation names the location of an open blocker/major finding the
   * verification boundary never decided undermines that finding's categorical
   * authority (per finding — never review-wide).
   */
  materialUnknowns: DeclaredMaterialUnknown[];
  /** True iff the model emitted the `material_unknowns` key at all. */
  materialUnknownsEmitted: boolean;
  extra: Record<string, unknown>;
}

/** #1835: one declared merge-critical unresolved question. `subject` is
 * a bounded one-sentence identity; `affects` is the reviewer's own
 * association — a repository-relative citation (`path`, `path:LINE`) naming
 * the location whose finding the question undermines — or null when the
 * question ties to no specific location (it then reaches no finding's
 * categorical authority). */
export interface DeclaredMaterialUnknown {
  subject: string;
  affects: string | null;
}

/** #1835/#1973: the fail-closed subject for a declaration the run cannot
 * read. The parser collapses an unusable serialization to this one bounded
 * subject; the disposition seam keeps it MATERIAL (an unreadable declaration
 * withholds, never reading as "no unknowns"), while genuine declarations
 * under a completed verdict ride the ADVISORY projection (#1973). */
export const MATERIAL_UNKNOWNS_UNUSABLE = "material_unknowns present but unusable";

/** Why a response could not be turned into a valid review verdict. */
export type VerdictParseErrorKind =
  | "endpoint_error"
  | "not_object"
  | "missing_verdict_key"
  | "missing_review_markdown_key"
  | "invalid_verdict"
  | "empty_markdown"
  | "flattened_markdown"
  | "known_secret_in_content"
  | "empty_completion";

export class VerdictParseFailure extends Error {
  readonly kind: VerdictParseErrorKind;
  /** True when the model's finish/stop reason indicates a token-cap cut. */
  readonly truncated: boolean;
  /** v2 EMPTY_COMPLETION_EXIT: callers must not burn the retry budget. */
  readonly emptyCompletion: boolean;

  constructor(kind: VerdictParseErrorKind, message: string, options: { truncated?: boolean } = {}) {
    super(message);
    this.name = "VerdictParseFailure";
    this.kind = kind;
    this.truncated = options.truncated ?? false;
    this.emptyCompletion = kind === "empty_completion";
  }
}
