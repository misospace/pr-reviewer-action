/**
 * Tier-aware native tool-loop request budget (#701), scaled by PR size
 * (#810).
 *
 * The request budget is the primary lane's conservative default, scaled by
 * PR size — never above the hard safety ceiling. Explicit user configuration
 * always wins, bounded to 1..TOOL_REQUEST_HARD_MAX; an unparsable value
 * falls through to the next source, never widening the budget.
 *
 * #810: when no explicit override wins, the default is derived from the PR's
 * changed-file count and changed lines, floored at the route's tier default
 * (so a small PR's budget matches the pre-#810 value
 * exactly) and capped at the hard ceiling. The derivation needs workspace
 * artifacts (pr.json / pr-files.json); when the caller
 * supplies no size signal the tier default is used as-is, as tested in
 * tests-v3/budget.test.ts.
 *
 * This module is the v3 port of `tool_budget_route` /
 * `resolve_tool_max_requests` in scripts/run_tool_harness.py. The two stay
 * in lockstep on the explicit/override precedence and the tier defaults,
 * so the #678 migration cannot regress to a single
 * undifferentiated request ceiling. They deliberately differ on the primary
 * tier default (v3 40, v2 16), while the size-scaled default is v3-only (#810).
 *
 * The Python side reads os.environ; this side takes the environment as a
 * plain record so the resolver is pure and tests can evaluate cases without
 * process-global state. The production caller passes
 * `process.env`.
 */

export type ToolBudgetTier = "primary" | "smart" | "escalated";

/**
 * Where the effective ceiling came from (#702 budget provenance). The
 * telemetry contract is primary-override / smart-override > explicit >
 * tier-default, matching resolve_tool_budget in
 * scripts/run_tool_harness.py. `size-scaled` (#810) replaces `tier-default`
 * only when the PR-size derivation strictly exceeds the tier default; when
 * the floor binds, the tier default is what won and the source says so.
 */
export type ToolBudgetSource = "primary-override" | "smart-override" | "explicit" | "tier-default" | "size-scaled";

export const TOOL_REQUEST_HARD_MAX = 50;

export const TOOL_REQUEST_TIER_DEFAULTS: Readonly<
  Record<ToolBudgetTier, number>
> = Object.freeze({ primary: 40, smart: 45, escalated: 50 });

/**
 * PR-size weights for the #810 scaled default. One request per few changed
 * files, one per block of changed lines. Provider-, model- and forge-
 * agnostic by construction: the inputs are diff sizes, nothing else.
 */
export const TOOL_BUDGET_FILES_PER_REQUEST = 4;
export const TOOL_BUDGET_LINES_PER_REQUEST = 400;

/** PR-size signal for the #810 scaled default, in changed PR units. */
export interface ToolBudgetSizeInput {
  changedFiles: number;
  changedLines: number;
}

function countOf(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

/**
 * The #810 size-scaled default: enough requests to touch the diff at the
 * weights above, floored at the route's tier default (a small PR keeps
 * today's budget) and capped at the hard ceiling.
 */
export function sizeScaledToolBudget(size: ToolBudgetSizeInput, route: ToolBudgetTier): number {
  const derived =
    Math.ceil(countOf(size.changedFiles) / TOOL_BUDGET_FILES_PER_REQUEST) +
    Math.ceil(countOf(size.changedLines) / TOOL_BUDGET_LINES_PER_REQUEST);
  return Math.min(
    TOOL_REQUEST_HARD_MAX,
    Math.max(TOOL_REQUEST_TIER_DEFAULTS[route], derived),
  );
}

export type EnvLike = Readonly<Record<string, string | undefined>>;

function flagTrue(value: string | undefined): boolean {
  return (value ?? "").trim().toLowerCase() === "true";
}

/**
 * int()-shaped parse: optional sign, digits with Python-style between-digit
 * underscores, then clamp to [1, TOOL_REQUEST_HARD_MAX]. Anything else
 * returns null so the caller falls through to the next budget source.
 */
function clampedPositive(raw: string | undefined): number | null {
  const text = (raw ?? "").trim();
  if (!/^[+-]?[0-9]+(_[0-9]+)*$/.test(text)) return null;
  const value = Number(text.replaceAll("_", ""));
  return Math.max(1, Math.min(TOOL_REQUEST_HARD_MAX, value));
}

/**
 * Classify a harness run's budget tier. Mirrors tool_budget_route:
 *   primary   — the ordinary primary-tier harness run;
 *   smart     — a harness run on the smart tier (TOOL_HARNESS_TIER=smart);
 *   escalated — the smart-tier harness run under post-review escalation
 *               (run_review.sh exports TOOL_ESCALATION=true around it).
 *
 * #1253: the tier argument is the only route signal. The historical
 * REVIEW_CONTEXT_PROFILE=smart ambient override is gone — the stage env is
 * a constructed record that never carries that key (src/run/env.ts), and the
 * engine forced it to "primary" before any consumer ran, so the override
 * branch was unreachable and has been removed.
 */
export function toolBudgetRoute(tier: string, env: EnvLike): ToolBudgetTier {
  // #1598: the fallback-tier evidence loop rides the SAME tool-call budget as
  // the primary lane — the fallback harness is availability recovery for the
  // primary's failed investigation, not a second-class budget.
  if (tier === "fallback") {
    return "primary";
  }
  if (tier === "smart") {
    return flagTrue(env.TOOL_ESCALATION) ? "escalated" : "smart";
  }
  return "primary";
}

/**
 * Resolve the effective native-loop request budget for one harness run.
 * Precedence: PRIMARY_TOOL_MAX_REQUESTS >
 * TOOL_MAX_REQUESTS > the #810 size-scaled default (floored at the route's
 * tier default; without a `size` signal this is exactly the tier default).
 * The `source` reports which input won and `configured` echoes the winning
 * explicit integer (null for the derived defaults) — the #702 provenance
 * fields the loop telemetry carries, kept in lockstep with resolve_tool_budget.
 */
export function resolveToolMaxRequests(
  tier: string,
  env: EnvLike,
  size?: ToolBudgetSizeInput | null,
): { route: ToolBudgetTier; budget: number; source: ToolBudgetSource; configured: number | null } {
  const route = toolBudgetRoute(tier, env);
  const tierOverride = clampedPositive(env.PRIMARY_TOOL_MAX_REQUESTS);
  if (tierOverride !== null) {
    return { route, budget: tierOverride, source: "primary-override", configured: tierOverride };
  }
  const explicit = clampedPositive(env.TOOL_MAX_REQUESTS);
  if (explicit !== null) {
    return { route, budget: explicit, source: "explicit", configured: explicit };
  }
  if (size !== undefined && size !== null) {
    const scaled = sizeScaledToolBudget(size, route);
    if (scaled > TOOL_REQUEST_TIER_DEFAULTS[route]) {
      return { route, budget: scaled, source: "size-scaled", configured: null };
    }
  }
  return {
    route,
    budget: TOOL_REQUEST_TIER_DEFAULTS[route],
    source: "tier-default",
    configured: null,
  };
}
