import { appendFileSync } from "node:fs";
import { renderStepSummary, type ReviewStepOutputs } from "../publish/outputs.js";
import { aspectStatusLookup, describeDependencyCoverageRollup, type DependencyCoverageRollup } from "../model/dependency-coverage.js";
import { publicAnalysisEngine } from "../prompt/index.js";
import { resolveTierBudgets } from "../corpus/budgets.js";
import type { HumanReviewRoutingPlan } from "../routing/human-review-routing.js";
import type { StageEnv } from "./env.js";
import type { RunWorkspace } from "./workspace.js";
import { safeJson } from "./stages.js";

/**
 * Step summary (review.sh `write_step_summary`): the observability table a
 * debugging user reads instead of raw logs. Extracted from `runReview` so the
 * rendering contract — findings table, tool telemetry, route/coverage rows —
 * is testable against a literal `SummaryInput` instead of a full review run.
 */
export interface SummaryInput {
  outputs: ReviewStepOutputs;
  env: StageEnv;
  /** The summary reads run artifacts; a full `RunWorkspace` satisfies this. */
  ws: Pick<RunWorkspace, "read" | "isFile">;
  reviewRecord: Record<string, unknown>;
  primaryHarness: Record<string, unknown> | null;
  coverage: Record<string, unknown> | null;
  budgets: ReturnType<typeof resolveTierBudgets>;
  route: string;
  routeReason: string;
  analysisEngine: string;
  fallbackUsed: boolean;
  /** #1005: the deterministic routing plan, supplied only when routing ran. */
  reviewRouting?: HumanReviewRoutingPlan;
}

/** Port of write_step_summary. Appends to `stepSummaryPath`; the summary is
 * observability, so a write failure never fails the review. */
export function writeStepSummary(stepSummaryPath: string, input: SummaryInput): void {
  if (stepSummaryPath === "") return;
  const { env, ws, reviewRecord, primaryHarness } = input;
  const findings = Array.isArray(reviewRecord.findings) ? reviewRecord.findings as unknown[] : [];
  // #1606: the execution counters for the primary-tools row — settled
  // counters first, per-call trace fallback; unknown stays unknown.
  const primaryCounts = harnessExecutionCounts(primaryHarness);
  const coverageSummary = (input.coverage?.summary ?? {}) as Record<string, unknown>;
  const total = typeof coverageSummary.total === "number" ? coverageSummary.total : 0;
  const unknown = typeof coverageSummary.unknown === "number" ? coverageSummary.unknown : 0;

  const budget = input.budgets.primary;
  const corpusName = "review-corpus.truncated.md";
  const corpusBytes = byteLength(ws.read(corpusName));
  const diffBytes = byteLength(ws.read("pr.diff"));

  const usageFile = input.fallbackUsed && ws.isFile("ai-response.fallback.json")
    ? "ai-response.fallback.json"
    : "ai-response.primary.json";
  const usage = (safeJson(ws.read(usageFile))?.usage ?? {}) as Record<string, unknown>;

  const table = renderStepSummary({
    analysisEngine: publicAnalysisEngine(input.analysisEngine),
    verdict: input.outputs.verdict || "unknown",
    verdictSource: input.outputs.verdictSource,
    findingsCount: findings.length,
    blockersCount: findings.filter((f) => (f as { severity?: string }).severity === "blocker").length,
    findings,
    upstreamLinkMode: upstreamLinkModeFromEnv(env),
    requiredChecksStatus: input.outputs.requiredChecks,
    // #1003: present only when triage ran (the decision output is "" when the
    // input is off), so a disabled run's summary gains no row.
    ...(input.outputs.reviewTriageDecision !== ""
      ? { reviewTriage: { decision: input.outputs.reviewTriageDecision, reason: input.outputs.reviewTriageReason } }
      : {}),
    // #1005: present only when routing ran (mode != off), so a run without
    // routing gains no row. Action-owned; no model text.
    ...(input.reviewRouting
      ? {
        reviewRouting: {
          status: input.reviewRouting.status,
          targetIds: input.reviewRouting.targetIds,
          users: input.reviewRouting.users,
          teams: input.reviewRouting.teams,
        },
      }
      : {}),
    ...(total > 0 ? { requirementCoverage: { total, unknown } } : {}),
    // #1337: present only when the model emitted a `dependency_coverage`
    // answer (the output is "" otherwise), so a run without an answer
    // gains no row. Deterministic rollup over the persisted records;
    // never model prose.
    ...(input.outputs.dependencyCoverageStatus !== undefined && input.outputs.dependencyCoverageStatus !== ""
      ? {
        dependencyCoverage: describeDependencyCoverageRollup(
          input.outputs.dependencyCoverageStatus as DependencyCoverageRollup,
          aspectStatusLookup(Array.isArray(reviewRecord.dependency_coverage) ? (reviewRecord.dependency_coverage as never) : null),
        ),
      }
      : {}),
    primaryTools: {
      // #1597/#1606: the two counts carry their OWN meanings — "executed"
      // is every call that reached an executor (successful OR failed) and
      // "successful" is the ok-status subset — so a run whose call failed
      // renders two DIFFERENT numbers instead of one count that can never
      // show the failure. One shared reader (`harnessExecutionCounts`
      // below) supplies both.
      executedRequestCount: primaryCounts.attempted ?? 0,
      successfulToolCalls: primaryCounts.succeeded ?? 0,
      rounds: typeof primaryHarness?.rounds === "number" ? primaryHarness.rounds : 0,
      stopReason: String(primaryHarness?.stop_reason ?? primaryHarness?.skip_reason ?? "disabled"),
    },
    route: input.route,
    ...(input.routeReason !== "" ? { routeReason: input.routeReason } : {}),
    budget: /^\d+$/.test(env.MODEL_CONTEXT_TOKENS ?? "") ? `model_context_tokens=${env.MODEL_CONTEXT_TOKENS}` : `context_limit_mode=${env.CONTEXT_LIMIT_MODE ?? "normal"}`,
    finalContext: `tier=primary; model_context_tokens=${contextCapacity(env)}; corpus_budget=${budget.maxCorpus}B; corpus_actual=${corpusBytes}B; diff_budget=${budget.maxDiff}B; diff_actual=${diffBytes}B; request_shape=${env.PRIMARY_REQUEST_SHAPE ?? "default"}`,
    diffBytes: { actual: `${diffBytes}B`, truncated: diffBytes > budget.maxDiff ? `yes (cap ${budget.maxDiff})` : "no" },
    corpusBytes: { actual: `${corpusBytes}B`, truncated: corpusBytes > budget.maxCorpus ? `yes (cap ${budget.maxCorpus})` : "no" },
    promptTokens: stringAt(usage, "prompt_tokens"),
    completionTokens: stringAt(usage, "completion_tokens"),
    cacheHitRatio: input.outputs.cacheHitRatio,
  });
  try {
    appendFileSync(stepSummaryPath, table);
  } catch {
    // The summary is observability; a write failure never fails the review.
  }
}

function byteLength(bytes: Uint8Array | null | undefined): number {
  return bytes === null || bytes === undefined ? 0 : bytes.length;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** #1606: the harness artifact's execution counters. The settled counters are
 * the source; an artifact without them is read from its per-call trace; a
 * count that is neither reported nor traceable is UNKNOWN (null), not zero. */
function harnessExecutionCounts(harness: unknown): { attempted: number | null; succeeded: number | null } {
  if (harness === null || typeof harness !== "object") return { attempted: null, succeeded: null };
  const record = harness as Record<string, unknown>;
  const trace = Array.isArray(record.tool_results) ? record.tool_results
    : Array.isArray(record.tool_calls) ? record.tool_calls
      : [];
  const entries = trace.filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === "object");
  const executed = finiteNumber(record.executed_request_count);
  const successful = finiteNumber(record.successful_request_count);
  return {
    attempted: executed ?? (entries.length > 0 ? entries.length : null),
    succeeded: successful ?? (entries.length > 0 ? entries.filter((entry) => entry.status === "ok").length : null),
  };
}

/** #975: mirror of `entrypoints.ts`' upstream-link-mode normalization — the
 * step-summary findings table neutralizes links exactly like the published
 * body does. */
function upstreamLinkModeFromEnv(env: StageEnv): "inert" | "togithub" {
  const value = (env.UPSTREAM_LINK_MODE ?? "").trim().toLowerCase();
  return value === "togithub" ? "togithub" : "inert";
}

function stringAt(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return value === undefined || value === null ? "-" : String(value);
}

function contextCapacity(env: StageEnv): string {
  return env.PRIMARY_MODEL_CONTEXT_TOKENS || env.MODEL_CONTEXT_TOKENS || "unset";
}
