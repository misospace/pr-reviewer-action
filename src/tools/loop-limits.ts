import type { EnvLike } from "./budget.js";

/** Python `int()` semantics for env values: optional sign, digits with
 * between-digit underscores; anything else raises (v2 crashes loudly). */
function pyInt(raw: string, what: string): number {
  const text = raw.trim();
  if (!/^[+-]?[0-9]+(_[0-9]+)*$/.test(text)) {
    throw new Error(`invalid ${what}: ${JSON.stringify(raw)}`);
  }
  return Number(text.replaceAll("_", ""));
}

export function envIntBounded(env: EnvLike, name: string, defaultValue: number, minValue: number, maxValue: number): number {
  const raw = (env[name] ?? String(defaultValue)).trim();
  let value: number;
  try {
    value = pyInt(raw, name);
  } catch {
    return defaultValue;
  }
  return Math.max(minValue, Math.min(maxValue, value));
}

/** True when *name* holds a value `pyInt`-parseable int (i.e. the caller
 * explicitly set it), regardless of how `envIntBounded` ultimately clamps
 * it. Distinguishes a user override from the implicit default (#895) so the
 * round cap can track the tool-call budget only when nobody asked for a
 * specific round count. */
function envIntIsSet(env: EnvLike, name: string): boolean {
  const raw = (env[name] ?? "").trim();
  return raw !== "" && /^[+-]?[0-9]+(_[0-9]+)*$/.test(raw);
}

/** #922: the tier's declared context window in tokens (the tier input, which
 * already inherits model-context-tokens), or null when none is declared.
 * #1598 (review): the fallback tier reads its OWN lane's window
 * (FALLBACK_MODEL_CONTEXT_TOKENS — the same key `resolveTierBudgets` applies
 * to the fallback corpus budget). */
export function declaredWindowTokens(env: EnvLike, tier: string): number | null {
  const tierKey = tier === "smart"
    ? "SMART_MODEL_CONTEXT_TOKENS"
    : tier === "fallback"
      ? "FALLBACK_MODEL_CONTEXT_TOKENS"
      : "PRIMARY_MODEL_CONTEXT_TOKENS";
  const raw = ((env[tierKey]) || env.MODEL_CONTEXT_TOKENS || "").trim();
  return /^[0-9]+$/.test(raw) && Number(raw) > 0 ? Number(raw) : null;
}

function clampInt(value: number, low: number, high: number): number {
  return Math.min(Math.max(Math.floor(value), low), high);
}

export interface LoopContextLimits {
  /** Conversation size (approx tokens) past which old tool results compact. */
  maxConversationTokens: number;
  /** Bytes of review corpus in the loop's first turn. */
  corpusMaxBytes: number;
  /** Bytes kept from each tool result. */
  maxResponseBytes: number;
  /** #1635: the tier's declared window, and whether the watermark came from
   * the explicit tool-max-conversation-tokens override — attribution for the
   * loop's compaction telemetry. */
  declaredWindowTokens: number | null;
  watermarkOverride: boolean;
}

export class LoopContextError extends Error {}

/** Tokens kept free for prompt framing beside the per-turn completion. */
const LOOP_FRAMING_TOKENS = 2000;

export const LOOP_TOOL_SCHEMA_TOKENS = 2300;

const LOOP_MIN_CONVERSATION_TOKENS = 4000;

export const LOOP_CONVERSATION_WATERMARK_FRACTION = 0.75;

const LOOP_CONVERSATION_WATERMARK_CEILING = 250000;

/** #1635/#895: the loop's conversation watermark, corpus and response byte
 * budgets for a tier, derived from the tier's declared context window.
 * tool-max-conversation-tokens is the explicit watermark
 * override — it must be positive and must fit the remaining window, or the
 * run is refused rather than silently capped. */
export function loopContextLimits(env: EnvLike, tier: string): LoopContextLimits {
  const window = declaredWindowTokens(env, tier);
  const explicitCorpus = env.TOOL_CORPUS_MAX_BYTES || "";
  const explicitResponse = env.TOOL_MAX_RESPONSE_BYTES || "";
  const corpus = (derived: number): number => (explicitCorpus !== "" ? pyInt(explicitCorpus, "TOOL_CORPUS_MAX_BYTES") : derived);
  const response = (derived: number): number => (explicitResponse !== "" ? pyInt(explicitResponse, "TOOL_MAX_RESPONSE_BYTES") : derived);
  // #1635: the explicit watermark override, validated once for both branches.
  const overrideRaw = (env.TOOL_MAX_CONVERSATION_TOKENS ?? "").trim();
  let override: number | null = null;
  if (overrideRaw !== "") {
    try {
      override = pyInt(overrideRaw, "TOOL_MAX_CONVERSATION_TOKENS");
    } catch (cause) {
      throw new LoopContextError(
        `invalid TOOL_MAX_CONVERSATION_TOKENS: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
    if (override <= 0) {
      throw new LoopContextError(
        `TOOL_MAX_CONVERSATION_TOKENS must be a positive token count, got ${override}`,
      );
    }
  }
  if (window === null) {
    return {
      maxConversationTokens: override ?? 24000,
      corpusMaxBytes: corpus(50000),
      maxResponseBytes: response(12000),
      declaredWindowTokens: null,
      watermarkOverride: override !== null,
    };
  }
  const perTurn = pyInt(env.TOOL_MAX_TOKENS_PER_TURN || "400", "TOOL_MAX_TOKENS_PER_TURN");
  const available = window - perTurn - LOOP_FRAMING_TOKENS - LOOP_TOOL_SCHEMA_TOKENS;
  if (available < LOOP_MIN_CONVERSATION_TOKENS) {
    throw new LoopContextError(
      `Model context ${window} cannot fit TOOL_MAX_TOKENS_PER_TURN=${perTurn} plus ${LOOP_FRAMING_TOKENS} tokens of framing, ${LOOP_TOOL_SCHEMA_TOKENS} tokens of advertised tool schemas, and a ${LOOP_MIN_CONVERSATION_TOKENS}-token tool-loop conversation`,
    );
  }
  if (override !== null && override > available) {
    throw new LoopContextError(
      `TOOL_MAX_CONVERSATION_TOKENS=${override} does not fit model context ${window}: TOOL_MAX_TOKENS_PER_TURN=${perTurn} plus ${LOOP_FRAMING_TOKENS} tokens of framing and ${LOOP_TOOL_SCHEMA_TOKENS} tokens of advertised tool schemas leave ${available}`,
    );
  }
  const maxConversationTokens = override
    ?? Math.min(
      clampInt(window * LOOP_CONVERSATION_WATERMARK_FRACTION, 24000, LOOP_CONVERSATION_WATERMARK_CEILING),
      available,
    );
  return {
    maxConversationTokens,
    corpusMaxBytes: corpus(Math.min(clampInt(window * 0.15 * 3, 50000, 600000), Math.floor(maxConversationTokens * 1.8))),
    maxResponseBytes: response(Math.min(clampInt(window * 0.02 * 3, 12000, 64000), Math.max(2000, Math.floor(maxConversationTokens * 0.24)))),
    declaredWindowTokens: window,
    watermarkOverride: override !== null,
  };
}

/** Effective model-turn allowance for the native review loop. One number, one
 * meaning: every model call the loop makes draws from it — investigation/tool
 * turns, the terminal verdict turn, the one bounded format-repair turn, and
 * any provider-recovery replacement turn. Default 12; explicit values clamp
 * to 1..20; a malformed value falls back to the default. The fallback tier's
 * loop uses the same keys (#1598); its single availability-recovery call is
 * not a loop turn and is not counted here. */
export const LOOP_MAX_TURNS_DEFAULT = 12;
export const LOOP_MAX_TURNS_FLOOR = 1;
export const LOOP_MAX_TURNS_CEILING = 20;

/** [maxRounds, wallClockSec, roundsExplicit] for a native-loop tier, from
 * env with defaults. `roundsExplicit` is true when TOOL_MAX_ROUNDS holds a
 * parseable int the user set, distinguishing an override from the implicit
 * default. #1598: the fallback tier has no loop-limit keys of its own — it
 * uses the exact primary keys above (explicit branch, not an implicit
 * fall-through). */
export function resolveLoopLimits(env: EnvLike, tier: string): [number, number, boolean] {
  const maxRounds = envIntBounded(
    env, "TOOL_MAX_ROUNDS", LOOP_MAX_TURNS_DEFAULT, LOOP_MAX_TURNS_FLOOR, LOOP_MAX_TURNS_CEILING,
  );
  const wallClock = envIntBounded(env, "TOOL_LOOP_WALL_CLOCK_SEC", 600, 10, 900);
  const roundsExplicit = envIntIsSet(env, "TOOL_MAX_ROUNDS");
  return [maxRounds, wallClock, roundsExplicit];
}