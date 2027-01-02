import type { EnvLike } from "../tools/budget.js";
import { REASONING_EFFORT_PATTERN } from "../config/load-config.js";
import { API_FORMAT_VALUES } from "../config/schema.js";
import { isBlankModelValue, opaqueModelId } from "../model/identity.js";
import { endpointUrlCredential } from "../transport/http.js";

/**
 * Review routing and tier bindings, ported from scripts/sections/classification.sh
 * and scripts/model_call.sh. Resolution is pure and uses injected environment
 * values; #965: the primary-first policy — `auto` always starts on the primary model.
 */
export type ReviewRoute = "legacy" | "primary" | "smart";
export interface TierSettings {
  baseUrl: string;
  model: string;
  apiFormat: string;
  apiKey: string;
}
export interface ResolvedTier extends TierSettings {
  resolved: boolean;
  retries: number;
  retryDelaySec: number;
  stream: boolean;
  requestTimeoutSec: number;
  connectTimeoutSec: number;
  /** #1009: per-lane OpenAI response_format (off/json_object/json_schema).
   * Empty lane overrides inherit `ai-response-format`. The Anthropic transport
   * ignores this field regardless of value. */
  responseFormat: "off" | "json_object" | "json_schema";
  /** #998: the lane's resolved reasoning effort, or "" when none is
   * configured (the field is then omitted from the request entirely). */
  reasoningEffort: string;
  /** #998: the per-lane assertion that this lane's Anthropic endpoint accepts
   * `output_config.effort`. Every lane asserts its own endpoint
   * (`ai-anthropic-effort-support` for the base/primary route,
   * `ai-fallback-anthropic-effort-support`); no lane inherits another, because
   * a route may target a different Anthropic-compatible backend that was
   * never asserted. */
  anthropicEffortSupported: boolean;
  /** #1047: the per-lane assertion that this lane's Anthropic endpoint
   * accepts Anthropic-native structured output (`output_config.format` with
   * the verdict JSON schema). Only `json_schema` is sendable and only under
   * this assertion (`ai-anthropic-structured-output-support` for the
   * base/primary route, `ai-fallback-…`); no lane inherits
   * another, for the same endpoint-heterogeneity reason as the effort
   * opt-in. */
  anthropicStructuredOutputSupported: boolean;
}
export type TierLane = "primary" | "fallback" | "dependency-primary";
export interface TierProfiles {
  primary: ResolvedTier;
  fallback: ResolvedTier;
  /** #2037: the opt-in primary variant for routine dependency updates. */
  dependencyPrimary: ResolvedTier;
  /** #1465: operator-facing notices from the tier resolution — for example a
   * configured model value that holds nothing but whitespace, which the lane
   * treats as unset. Never fatal, and never a secret. */
  warnings: string[];
}

function value(env: EnvLike, key: string, fallback = ""): string { return env[key] || fallback; }
/**
 * #1428: one request carries one credential, refused before ANY request the
 * run could make, not per wire attempt — at profile resolution for the
 * always-available lanes, and at selection for the dependency primary (#2037).
 * An endpoint
 * URL that carries a credential in its userinfo and a separately configured
 * API key are two channels for one request; honoring both would drop one
 * silently. The refusal names the environment variables involved and never
 * echoes a value. The transport's own wire-boundary assertion stays as the
 * defense in depth for callers that bypass profile resolution.
 */
function refuseConflictingCredentialChannels(
  baseUrlKey: string,
  apiKeyKey: string,
  baseUrl: string,
  apiKey: string,
): void {
  const urlCredential = endpointUrlCredential(baseUrl);
  if (urlCredential === "" || apiKey === "") return;
  throw new Error(
    `${baseUrlKey} carries a credential in its userinfo and ${apiKeyKey} carries a separate model credential; one request carries one credential, so remove one`,
  );
}
function numberValue(env: EnvLike, key: string, fallback: number): number {
  const parsed = Number.parseInt(env[key] ?? "", 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}
function trueValue(raw: string | undefined): boolean { return (raw ?? "").trim().toLowerCase() === "true"; }
/** #1009: per-lane `response_format` resolution. Empty/unset lane overrides
 * inherit `ai-response-format` (the contract base), so existing single-value
 * workflows stay request-byte compatible. Only OpenAI-compatible lanes use
 * the value; the Anthropic transport ignores it (see request.ts). */
export function tierResponseFormat(tier: TierLane, env: EnvLike): "off" | "json_object" | "json_schema" {
  const base = (env.AI_RESPONSE_FORMAT ?? "off").trim().toLowerCase();
  const key = tier === "fallback" ? "AI_FALLBACK_RESPONSE_FORMAT"
    : tier === "dependency-primary" ? "AI_DEPENDENCY_PRIMARY_RESPONSE_FORMAT"
    : "AI_PRIMARY_RESPONSE_FORMAT";
  const laneValue = (env[key] ?? "").trim().toLowerCase();
  const resolved = laneValue === "" ? base : laneValue;
  if (resolved === "json_object" || resolved === "json_schema" || resolved === "off") return resolved;
  // The contract validates user-supplied values, but values that reach here
  // via ambient overrides or test rigs may be other strings; quietly fall
  // back to off rather than crashing the review.
  return "off";
}

// ── #998: reasoning effort ───────────────────────────────────────────────
// Free-form by design: providers and proxies define their own effort
// vocabularies, so the action imposes no enum and clamps nothing. What it does
// impose is a SHAPE — a short, lowercase, JSON-safe token — because the value
// travels into a provider request body. The shape lives in exactly one place
// (`src/config/load-config.ts`, the loader's boundary check); this module
// consumes it rather than keeping a second copy in step.
export { REASONING_EFFORT_PATTERN };

/** The normalized effort for a raw value, or null when it is unset or fails
 * the shape check. Pure: the caller decides how loudly to report a drop. */
export function normalizeReasoningEffort(raw: string | undefined): string | null {
  const normalized = (raw ?? "").trim().toLowerCase();
  if (normalized === "") return null;
  return REASONING_EFFORT_PATTERN.test(normalized) ? normalized : null;
}

/** The bounded, key-naming notice a dropped effort produces. Never echoes the
 * rejected value: the warning is a log line and the value is free text. */
export function reasoningEffortWarning(key: string): string {
  return `${key} ignored: the reasoning effort must match ${REASONING_EFFORT_PATTERN.source} (lowercase letters, digits, '-', and '_'; up to 32 characters)`;
}

/** The env key a lane's own effort override lives under. Every per-lane
 * override has its own key — fallback included (#1053): availability
 * recovery still wants a per-lane effort so an operator can tune the
 * fallback lane separately, and the empty-or-rejected value then falls
 * back to the base `AI_REASONING_EFFORT`. */
function tierReasoningEffortKey(tier: TierLane): string {
  if (tier === "fallback") return "AI_FALLBACK_REASONING_EFFORT";
  if (tier === "dependency-primary") return "AI_DEPENDENCY_PRIMARY_REASONING_EFFORT";
  return "AI_PRIMARY_REASONING_EFFORT";
}

interface EffortResolution {
  value: string;
  warning: string | null;
}

/** Resolve one env value: normalize-and-accept, or drop it with a warning. */
function effortFrom(env: EnvLike, key: string): EffortResolution {
  const raw = env[key] ?? "";
  if (raw.trim() === "") return { value: "", warning: null };
  const normalized = normalizeReasoningEffort(raw);
  if (normalized === null) return { value: "", warning: reasoningEffortWarning(key) };
  return { value: normalized, warning: null };
}

/**
 * #998: a lane's effective reasoning effort, mirroring `tierResponseFormat`'s
 * inheritance — an empty lane override inherits `ai-reasoning-effort` (the
 * contract base). The fallback lane (#1053) now has its own override too;
 * it stays availability recovery (never an escalation target) but inherits
 * the base only when its override is empty or malformed. A value that fails
 * validation is dropped as unset (announced loudly) so the inheritance below
 * still applies; "" means "omit the field from the request".
 *
 * Validation is repeated here on purpose: `loadConfig` guards
 * contract-supplied values, but these inputs can also arrive from ambient env
 * overrides or eval-harness rigs, which never pass through the loader.
 */
export function tierReasoningEffort(
  tier: TierLane,
  env: EnvLike,
  onWarning?: (warning: string) => void,
): string {
  const emit = (warning: string | null): void => {
    if (warning === null) return;
    if (onWarning !== undefined) onWarning(warning);
    else process.emitWarning(`WARNING: ${warning}`, "PrReviewerConfigWarning");
  };
  const lane = effortFrom(env, tierReasoningEffortKey(tier));
  emit(lane.warning);
  if (lane.value !== "") return lane.value;
  const base = effortFrom(env, "AI_REASONING_EFFORT");
  emit(base.warning);
  return base.value;
}

/** #998: the operator's explicit opt-in that the configured
 * Anthropic-compatible endpoint accepts `output_config.effort`. True only on
 * the exact word "true"; anything else (including a malformed value) is off,
 * so an Anthropic request never carries an effort field by accident. This is
 * the base assertion: it scopes the base and primary lanes. Every other
 * lane requires its own assertion (below), because a heterogeneous
 * configuration routes it to a different Anthropic-compatible backend that
 * was never asserted to accept the field. */
export function anthropicEffortSupported(env: EnvLike): boolean {
  return (env.AI_ANTHROPIC_EFFORT_SUPPORT ?? "").trim().toLowerCase() === "true";
}

/** #998 (#1049 review): the per-lane Anthropic `output_config.effort`
 * assertion. No lane inherits another: an opt-in made for one endpoint must
 * never silently enable the field on a different Anthropic-compatible backend
 * the operator never asserted — which is why the fallback lane (its own
 * `AI_FALLBACK_BASE_URL`) asserts its own endpoint too, even though it
 * inherits the base effort. */
export function laneAnthropicEffortSupported(
  tier: TierLane,
  env: EnvLike,
): boolean {
  const key = tier === "fallback" ? "AI_FALLBACK_ANTHROPIC_EFFORT_SUPPORT"
    : tier === "dependency-primary" ? "AI_DEPENDENCY_PRIMARY_ANTHROPIC_EFFORT_SUPPORT"
    : "";
  // The base/primary lane delegates to the shared coercion, so every lane
  // agrees on what an asserted endpoint means.
  return key === "" ? anthropicEffortSupported(env) : (env[key] ?? "").trim().toLowerCase() === "true";
}

// ── #1047: Anthropic-native structured output ───────────────────────────
// The Messages API's structured-output contract is
// `output_config.format = {type: "json_schema", schema}` — a sibling of
// `effort` in the same object. A wire family is not proof a backend supports
// its optional features, so the parameter is opt-in per lane, exactly like
// the effort opt-in: asserted endpoints only, never inherited across lanes,
// never translated from `json_object` (that mode has no Anthropic-native
// equivalent at all).

/** #1047: the per-lane Anthropic structured-output assertion. True only on
 * the exact word "true"; anything else (including a malformed value) is off,
 * so an Anthropic request never carries `output_config.format` by accident.
 * Like the effort opt-in, no lane inherits another. */
export function laneAnthropicStructuredOutputSupported(
  tier: TierLane,
  env: EnvLike,
): boolean {
  const key = tier === "fallback" ? "AI_FALLBACK_ANTHROPIC_STRUCTURED_OUTPUT_SUPPORT"
    : tier === "dependency-primary" ? "AI_DEPENDENCY_PRIMARY_ANTHROPIC_STRUCTURED_OUTPUT_SUPPORT"
    : "";
  return key === ""
    ? (env.AI_ANTHROPIC_STRUCTURED_OUTPUT_SUPPORT ?? "").trim().toLowerCase() === "true"
    : (env[key] ?? "").trim().toLowerCase() === "true";
}

/** #965: the primary-first policy. In `auto` mode the initial review always
 * uses the primary profile; the smart model is reached only when the completed
 * primary verdict explicitly sets `smart_review_requested: true` (#721), and
 * fallback remains availability recovery, never escalation. Deterministic
 * classification (`route_signals`) stays available for specialist role
 * selection, required checks, and telemetry — never for model routing. */
export function resolveReviewRoute(input: { routingMode: string }): { route: ReviewRoute; reason: string } {
  if (input.routingMode.trim().toLowerCase() !== "auto") return { route: "legacy", reason: "routing off" };
  return { route: "primary", reason: "primary-first: the primary reviews first; smart is reviewer-requested only (#721)" };
}

/** The env key a lane's resolved value actually came from, for refusal
 * messages that name the configuration the operator must fix. */
function effectiveKey(env: EnvLike, laneKey: string, baseKey: string): string {
  return (env[laneKey] ?? "") !== "" ? laneKey : baseKey;
}

/** #1493: the fail-closed check behind `laneApiFormat`. The message names the
 * environment variable that must be fixed and the input id the operator
 * edits, and never echoes the rejected value. */
function checkedApiFormat(envKey: string, value: string): string {
  if (API_FORMAT_VALUES.includes(value)) return value;
  throw new Error(
    `${envKey} (${inputName(envKey)}) must be one of: ${API_FORMAT_VALUES.join(", ")}`,
  );
}

/** #1493: the base wire family, checked even when every review lane shadows it. */
function baseApiFormat(env: EnvLike): string {
  const base = env.AI_API_FORMAT ?? "";
  return base === "" ? "openai" : checkedApiFormat("AI_API_FORMAT", base);
}

/** #1493: the wire family a review lane dials, resolved from the raw
 * environment. The lane's own value wins; an empty lane value inherits the
 * base value; an empty base value is the documented `openai` default.
 *
 * Every non-empty value is checked against the shared vocabulary and a value
 * outside it FAILS CLOSED. The transport dials the Anthropic wire only for
 * the exact `anthropic` family and treats every other string as the OpenAI
 * wire, so an unvalidated value (`Anthropic`, `openai-compatible`, …) would
 * silently review on a protocol the operator never asked for — a wrong-wire
 * request that still looks successful. The config loader validates the same
 * vocabulary for the action inputs (`ENUM_INPUTS`); this check closes the
 * raw-environment path, where the value arrives from the ambient process
 * environment and the contract never validated it. */
function laneApiFormat(env: EnvLike, laneKey: string, base: string): string {
  const lane = env[laneKey] ?? "";
  return lane === "" ? base : checkedApiFormat(laneKey, lane);
}

export function resolveTierProfiles(env: EnvLike): TierProfiles {
  // #1465: a configured model value that holds nothing but whitespace carries
  // no name, so every lane treats it as unset. The lane reports it instead of
  // dropping it silently: the operator has to know that a value they set is
  // not the model the lane will call.
  const warnings: string[] = [];
  // #1493: the base wire family is resolved and checked once, before the
  // lanes, so an unusable base is refused even when every lane shadows it.
  const baseFormat = baseApiFormat(env);
  const blankModelNotices: Array<[string, string]> = [
    ["AI_MODEL", "ai-model holds only whitespace, so it is treated as unset and the review lanes have no model to call"],
    ["AI_PRIMARY_MODEL", "ai-primary-model holds only whitespace, so it is treated as unset and the primary lane falls back to ai-model"],
    ["AI_FALLBACK_MODEL", "ai-fallback-model holds only whitespace, so it is treated as unset and the fallback lane stays off"],
    ["AI_DEPENDENCY_PRIMARY_MODEL", "ai-dependency-primary-model holds only whitespace, so it is treated as unset and the dependency primary stays off"],
  ];
  for (const [key, notice] of blankModelNotices) {
    if (isBlankModelValue(env[key])) warnings.push(notice);
  }
  const primaryFormat = laneApiFormat(env, "AI_PRIMARY_API_FORMAT", baseFormat);
  const primary = {
    baseUrl: value(env, "AI_PRIMARY_BASE_URL", value(env, "AI_BASE_URL")),
    // #1465: every lane's model is an opaque provider token, resolved
    // through the one shared place (`opaqueModelId`) — trimmed, never
    // case-folded. An empty lane override still inherits the base model.
    model: opaqueModelId(env.AI_PRIMARY_MODEL) || opaqueModelId(env.AI_MODEL),
    apiFormat: primaryFormat,
    apiKey: value(env, "AI_PRIMARY_API_KEY", value(env, "AI_API_KEY")),
  };
  refuseConflictingCredentialChannels(
    effectiveKey(env, "AI_PRIMARY_BASE_URL", "AI_BASE_URL"),
    effectiveKey(env, "AI_PRIMARY_API_KEY", "AI_API_KEY"),
    primary.baseUrl,
    primary.apiKey,
  );
  const fallback = {
    // #1251: raw-env parity with the config loader's resolveInherited —
    // an unset/empty fallback endpoint inherits the base endpoint (but never
    // the base model; the config loader deliberately leaves that unset).
    baseUrl: value(env, "AI_FALLBACK_BASE_URL", value(env, "AI_BASE_URL")),
    model: opaqueModelId(env.AI_FALLBACK_MODEL),
    apiFormat: laneApiFormat(env, "AI_FALLBACK_API_FORMAT", baseFormat),
    apiKey: value(env, "AI_FALLBACK_API_KEY", value(env, "AI_API_KEY")),
  };
  refuseConflictingCredentialChannels(
    effectiveKey(env, "AI_FALLBACK_BASE_URL", "AI_BASE_URL"),
    effectiveKey(env, "AI_FALLBACK_API_KEY", "AI_API_KEY"),
    fallback.baseUrl,
    fallback.apiKey,
  );
  const primaryRetries = numberValue(env, "AI_PRIMARY_RETRIES", 8);
  const delay = numberValue(env, "AI_PRIMARY_RETRY_DELAY_SEC", 15);
  const stream = trueValue(env.AI_STREAM === undefined ? "true" : env.AI_STREAM);
  const timeout = numberValue(env, "AI_REQUEST_TIMEOUT_SEC", 300);
  const connectTimeout = numberValue(env, "AI_CONNECT_TIMEOUT_SEC", 30);
  // #1251: raw-env parity with resolveInherited — an empty/unset
  // ai-fallback-stream inherits the base ai-stream, including its
  // unset-means-"true" default (v2: `${AI_FALLBACK_STREAM:-$AI_STREAM}`).
  const baseStreamRaw = env.AI_STREAM === undefined ? "true" : env.AI_STREAM;
  const fallbackStreamRaw = env.AI_FALLBACK_STREAM ?? "";
  const fallbackStream = trueValue(fallbackStreamRaw === "" ? baseStreamRaw : fallbackStreamRaw);
  // #2037: a primary variant for routine dependency updates. Its model never
  // inherits (like the fallback model); endpoint, format, and key inherit
  // through the primary lane to the base. Retries, streaming, and timeouts
  // are the primary lane's, so a dependency-primary review reuses the
  // primary allowance rather than a second transport policy.
  const dependencyPrimary = {
    baseUrl: value(env, "AI_DEPENDENCY_PRIMARY_BASE_URL", value(env, "AI_PRIMARY_BASE_URL", value(env, "AI_BASE_URL"))),
    model: opaqueModelId(env.AI_DEPENDENCY_PRIMARY_MODEL),
    apiFormat: laneApiFormat(env, "AI_DEPENDENCY_PRIMARY_API_FORMAT", primaryFormat),
    apiKey: value(env, "AI_DEPENDENCY_PRIMARY_API_KEY", value(env, "AI_PRIMARY_API_KEY", value(env, "AI_API_KEY"))),
  };
  return {
    primary: {
      ...primary, resolved: Boolean(primary.model), retries: primaryRetries, retryDelaySec: delay, stream,
      requestTimeoutSec: timeout, connectTimeoutSec: connectTimeout,
      responseFormat: tierResponseFormat("primary", env),
      reasoningEffort: tierReasoningEffort("primary", env),
      anthropicEffortSupported: laneAnthropicEffortSupported("primary", env),
      // #1047: the base assertion scopes the base/primary route, exactly like
      // the effort opt-in.
      anthropicStructuredOutputSupported: laneAnthropicStructuredOutputSupported("primary", env),
    },
    fallback: {
      ...fallback, resolved: Boolean(fallback.baseUrl && fallback.model), retries: numberValue(env, "AI_FALLBACK_RETRIES", 2), retryDelaySec: delay,
      stream: fallbackStream, requestTimeoutSec: numberValue(env, "AI_FALLBACK_REQUEST_TIMEOUT_SEC", timeout),
      connectTimeoutSec: numberValue(env, "AI_FALLBACK_CONNECT_TIMEOUT_SEC", connectTimeout),
      responseFormat: tierResponseFormat("fallback", env),
      // #998 / #1053: availability recovery, never quality escalation — the
      // fallback lane now has its own override input
      // (ai-fallback-reasoning-effort) but stays byte-compatible when it is
      // empty or malformed: the base effort is then inherited, exactly like
      // the primary lane.
      reasoningEffort: tierReasoningEffort("fallback", env),
      // #998: like its effort, the fallback lane shares the base endpoint
      // assertion; it has no effort opt-in input of its own.
      anthropicEffortSupported: laneAnthropicEffortSupported("fallback", env),
      // #1047: the fallback endpoint asserts its own support (it runs on its
      // own ai-fallback-base-url, which may be a different backend).
      anthropicStructuredOutputSupported: laneAnthropicStructuredOutputSupported("fallback", env),
    },
    dependencyPrimary: {
      ...dependencyPrimary,
      resolved: Boolean(dependencyPrimary.baseUrl && dependencyPrimary.model),
      retries: primaryRetries, retryDelaySec: delay, stream,
      requestTimeoutSec: timeout, connectTimeoutSec: connectTimeout,
      responseFormat: tierResponseFormat("dependency-primary", env),
      reasoningEffort: tierReasoningEffort("dependency-primary", env),
      anthropicEffortSupported: laneAnthropicEffortSupported("dependency-primary", env),
      anthropicStructuredOutputSupported: laneAnthropicStructuredOutputSupported("dependency-primary", env),
    },
    warnings,
  };
}

/** #2037: the one primary selection. The dependency primary reviews only
 * when the operator opted in, the exact-head eligibility proof holds, and
 * the lane resolved; every other state keeps the ordinary primary. The
 * fallback lane is untouched: it remains availability recovery only. */
/** The env keys the dependency primary's credential channels actually came
 * from, following the same inheritance as `resolveTierProfiles`. */
function dependencyCredentialKeys(env: EnvLike): { baseUrlKey: string; apiKeyKey: string } {
  return {
    baseUrlKey: (env.AI_DEPENDENCY_PRIMARY_BASE_URL ?? "") !== "" ? "AI_DEPENDENCY_PRIMARY_BASE_URL"
      : (env.AI_PRIMARY_BASE_URL ?? "") !== "" ? "AI_PRIMARY_BASE_URL" : "AI_BASE_URL",
    apiKeyKey: (env.AI_DEPENDENCY_PRIMARY_API_KEY ?? "") !== "" ? "AI_DEPENDENCY_PRIMARY_API_KEY"
      : (env.AI_PRIMARY_API_KEY ?? "") !== "" ? "AI_PRIMARY_API_KEY" : "AI_API_KEY",
  };
}

export function selectEffectivePrimary(
  profiles: TierProfiles,
  env: EnvLike,
  lowerCostReviewerEligible: boolean,
): { lane: "primary" | "dependency-primary"; profile: ResolvedTier } {
  if (
    lowerCostReviewerEligible
    && trueValue(env.AI_DEPENDENCY_PRIMARY_ENABLED)
    && profiles.dependencyPrimary.resolved
  ) {
    // #2037: only a selected lane can make a request, so its credential
    // channels are refused only here — a disabled or ineligible lane with a
    // conflicting configuration must not abort the ordinary primary.
    const { baseUrlKey, apiKeyKey } = dependencyCredentialKeys(env);
    refuseConflictingCredentialChannels(
      baseUrlKey,
      apiKeyKey,
      profiles.dependencyPrimary.baseUrl,
      profiles.dependencyPrimary.apiKey,
    );
    return { lane: "dependency-primary", profile: profiles.dependencyPrimary };
  }
  return { lane: "primary", profile: profiles.primary };
}

export function tierRequestShape(profile: "primary" | "fallback", env: EnvLike): "default" | "trailing_task" {
  if (profile === "fallback") return "default";
  const key = "PRIMARY_REQUEST_SHAPE";
  const shape = env[key];
  return shape === "trailing_task" ? "trailing_task" : "default";
}

/** #1465: the public input name for an env key (`AI_PRIMARY_MODEL` becomes
 * `ai-primary-model`), so a warning names the input the operator edits. */
function inputName(envKey: string): string {
  return envKey.toLowerCase().replaceAll("_", "-");
}
