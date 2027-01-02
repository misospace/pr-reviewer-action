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
      : tier === "dependency-primary"
        ? "AI_DEPENDENCY_PRIMARY_MODEL_CONTEXT_TOKENS"
        : "PRIMARY_MODEL_CONTEXT_TOKENS";
  // The dependency primary inherits the primary window when its own is unset
  // (loadConfig already folds that through the config path; the chain here
  // covers raw-environment callers).
  const raw = ((env[tierKey])
    || (tier === "dependency-primary" ? env.PRIMARY_MODEL_CONTEXT_TOKENS : undefined)
    || env.MODEL_CONTEXT_TOKENS || "").trim();
  return /^[0-9]+$/.test(raw) && Number(raw) > 0 ? Number(raw) : null;
}

function clampInt(value: number, low: number, high: number): number {
  return Math.min(Math.max(Math.floor(value), low), high);
}

export interface LoopContextLimits {
  /** Bytes of review corpus in the loop's first turn. */
  corpusMaxBytes: number;
  /** Bytes kept from each tool result. */
  maxResponseBytes: number;
}

export class LoopContextError extends Error {}

/** Tokens kept free for prompt framing beside the per-turn completion. */
const LOOP_FRAMING_TOKENS = 2000;
export const LOOP_TOOL_SCHEMA_TOKENS = 2300;
/** Smallest conversation a declared window must leave room for. */
const LOOP_MIN_CONVERSATION_TOKENS = 4000;
export function loopContextLimits(env: EnvLike, tier: string): LoopContextLimits {
  const window = declaredWindowTokens(env, tier);
  const explicitCorpus = env.TOOL_CORPUS_MAX_BYTES || "";
  const explicitResponse = env.TOOL_MAX_RESPONSE_BYTES || "";
  const corpus = (derived: number): number => (explicitCorpus !== "" ? pyInt(explicitCorpus, "TOOL_CORPUS_MAX_BYTES") : derived);
  const response = (derived: number): number => (explicitResponse !== "" ? pyInt(explicitResponse, "TOOL_MAX_RESPONSE_BYTES") : derived);
  if (window === null) {
    return {
      corpusMaxBytes: corpus(50000),
      maxResponseBytes: response(12000),
    };
  }
  const perTurn = loopCompletionTokens(env);
  const available = window - perTurn - LOOP_FRAMING_TOKENS - LOOP_TOOL_SCHEMA_TOKENS;
  if (available < LOOP_MIN_CONVERSATION_TOKENS) {
    throw new LoopContextError(
      `Model context ${window} cannot fit TOOL_MAX_TOKENS_PER_TURN=${perTurn} plus ${LOOP_FRAMING_TOKENS} tokens of framing, ${LOOP_TOOL_SCHEMA_TOKENS} tokens of advertised tool schemas, and a ${LOOP_MIN_CONVERSATION_TOKENS}-token tool-loop conversation`,
    );
  }
  // Preserve default byte allowances without imposing a limit on history.
  const evidenceSizingTokens = Math.min(clampInt(window * 0.75, 24000, 250000), available);
  return {
    corpusMaxBytes: corpus(Math.min(clampInt(window * 0.15 * 3, 50000, 600000), Math.floor(evidenceSizingTokens * 1.8))),
    maxResponseBytes: response(Math.min(clampInt(window * 0.02 * 3, 12000, 64000), Math.max(2000, Math.floor(evidenceSizingTokens * 0.24)))),
  };
}

/** [maxRounds, wallClockSec, roundsExplicit] for a native-loop tier, from
 * env with defaults. `roundsExplicit` is true when TOOL_MAX_ROUNDS (or, on
 * the smart tier, SMART_TOOL_MAX_ROUNDS) was explicitly set (#895). */
export function resolveLoopLimits(env: EnvLike, _tier: string): [number, number, boolean] {
  return [envIntBounded(env, "TOOL_MAX_ROUNDS", 4, 1, 6),
    envIntBounded(env, "TOOL_LOOP_WALL_CLOCK_SEC", 600, 10, 900),
    envIntIsSet(env, "TOOL_MAX_ROUNDS")];
}

export function loopCompletionTokens(env: EnvLike): number {
  return pyInt(env.TOOL_MAX_TOKENS_PER_TURN || "16384", "TOOL_MAX_TOKENS_PER_TURN");
}

export function investigationRounds(rounds: number, calls: number, explicit: boolean): number {
  return explicit ? Math.min(rounds * 2, 12) : Math.min(Math.max(rounds * 2, calls), 32);
}

export function verdictWallClockReserveSec(seconds: number): number {
  return Math.min(Math.max(30, Math.ceil(seconds * 0.25)), Math.floor(seconds / 2));
}

export function loopTurnTimeoutSec(env: EnvLike): number {
  return pyInt(env.TOOL_TURN_TIMEOUT_SEC || "180", "TOOL_TURN_TIMEOUT_SEC");
}
