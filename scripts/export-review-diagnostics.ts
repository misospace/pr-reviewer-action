/**
 * Dogfood-only: project a review run directory into a small investigation
 * trace for upload as a PUBLIC workflow artifact. Not part of the action.
 *
 * The run handles text that may be confidential (other repositories, model
 * output, fetched pages), and no heuristic redaction can clear such text for
 * publication. So nothing free-form is exported. Every emitted value is one of:
 *   - a number or boolean the harness itself produced;
 *   - a member of a closed vocabulary (anything else becomes "other");
 *   - a path that exactly names a tracked file or directory of the public
 *     repository checkout, which is already public by definition.
 * Everything else is reduced to its byte size.
 *
 *   node <bundle> <run-dir> <out-file> <tracked-paths-file>
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ADVISORY_DISPOSITION_CODES,
  FINAL_DISPOSITION_REASONS,
  MATERIAL_DISPOSITION_CODES,
} from "../src/disposition/final.js";
import { ACTION_VERSION } from "../src/version.js";
import { publicAnalysisEngine } from "../src/prompt/failure.js";

export const DIAGNOSTICS_SCHEMA = "review-diagnostics/v2";
export const OTHER = "other";

const MAX_CALLS = 400;
const MAX_ROUNDS = 200;
const MAX_LIST = 200;
const MAX_INT = 100_000_000;

const REPOSITORY_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const VERSION_RE = /^v\d{1,4}\.\d{1,4}\.\d{1,4}(-dev\+[0-9a-f]{7,40})?$/;
const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
// A fixed prefix and a short counter: no room for copied text.
const ROW_ID_RE = /^(obligation|derived|risk|call)-\d{1,4}$/;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Rec = Record<string, unknown>;
type Sanitizer = (value: unknown) => Json;

function vocabulary(...values: Array<string | Iterable<string>>): ReadonlySet<string> {
  const out = new Set<string>();
  for (const value of values) {
    if (typeof value === "string") out.add(value);
    else for (const entry of value) out.add(entry);
  }
  return out;
}

/** Wire vocabulary of the retired native tool loop's stop reasons (#810) and
 * streamed-attempt classifier (#1628). No live loop emits them; persisted
 * diagnostics artifacts from older runs still carry them, so the exporter
 * keeps classifying them instead of importing retired modules. */
const STOP_REASONS = vocabulary(
  "model-stopped", "no-tool-calls", "max-rounds", "tool-call-budget-exhausted",
  "wall-clock-exceeded", "wall-clock-verdict-reserve", "request-error",
  "investigation-complete", "obligations-settled", "harness-unreadable",
);
const STREAMED_ATTEMPT_FAILURE_REASONS = new Set<string>([
  "http_status", "transport_timeout", "connection_closed", "cancelled",
  "sse_malformed", "provider_error_object", "empty_completion", "unknown",
]);
const CALL_STATUSES = vocabulary("ok", "error");
const MODES = vocabulary("native_loop", "off");
const TIERS = vocabulary("primary", "smart", "fallback");
const ROUTES = vocabulary("primary", "smart", "fallback", "legacy");
const PHASES = vocabulary("loop", "pre-loop");
const BUDGET_SOURCES = vocabulary("derived", "explicit", "size-scaled", "tier-default", "low-risk-cap");
const FINISH_REASONS = vocabulary(
  "stop", "length", "tool_calls", "function_call", "content_filter",
  "end_turn", "max_tokens", "tool_use", "stop_sequence", "pause_turn", "refusal",
);
const VERDICT_STATUSES = vocabulary("accepted", "fallback");
const VERDICT_REASONS = vocabulary(
  "accepted", "transport", "parse", "empty", "contract", "deadline", "error", "terminal-provider-failure", "tool-error",
);
const RETRY_KINDS = vocabulary("stream", "transport");
const WIRE_ROUTES = vocabulary("streamed", "non-streamed", "non_streamed");
const SETTLEMENT_KINDS = vocabulary("prose", "dependency", "trace");
const MATERIALITIES = vocabulary("material", "advisory");
const EVIDENCE_STATES = vocabulary("acquired", "cap-released", "open");
const SEMANTIC_STATES = vocabulary("resolved", "finding", "unknown", "not-tracked");
const ACQUISITIONS = vocabulary("available", "unavailable", "failed", "truncated");
const OBLIGATION_SOURCES = vocabulary("must_check", "trusted_base_guidance", "derived", "risk");
const OBLIGATION_STATUSES = vocabulary("satisfied", "unmet", "unresolved", "not_applicable");
const ROW_CLASSES = vocabulary("attention", "objective", "review-prompt", "legacy");
const DISPOSITION_KINDS = vocabulary("request_changes", "approve", "incomplete", "unavailable");
const DISPOSITION_REASONS = vocabulary(FINAL_DISPOSITION_REASONS);
const DISPOSITION_CODES = vocabulary(MATERIAL_DISPOSITION_CODES, ADVISORY_DISPOSITION_CODES);
const NATIVE_EVENTS = vocabulary("REQUEST_CHANGES", "COMMENT", "APPROVE");
const RULED_BY = vocabulary("deterministic", "reviewer");
const CHECK_STATES = vocabulary("none", "complete", "incomplete");
const EVIDENCE_CONTRACT_STATES = vocabulary("complete", "unresolved", "incomplete");
const CONTRACT_REASONS = vocabulary("not-discharged");
const API_FORMATS = vocabulary("openai", "anthropic");
const COMMANDS = vocabulary("git_status_short", "git_diff_stat", "git_diff_name_only");

const OUTPUT_VOCABULARIES: Record<string, ReadonlySet<string>> = {
  // #1994: the verdict set is the three semantic verdicts plus the canonical
  // machine `unavailable` outcome; verdict_source names `none` for it.
  verdict: vocabulary("approve", "request_changes", "incomplete", "unavailable"),
  verdict_source: vocabulary("model", "policy", "carried", "notice", "none", "carry_forward"),
  review_result: vocabulary("clean", "findings", "partial", "issues"),
  required_checks: CHECK_STATES,
  incomplete_reason: vocabulary("none", "execution", "requirement_trace", "both"),
  review_route: ROUTES,
};

/** Per-tool argument policy. An argument not named here is never emitted. */
type ArgKind = "int" | "path" | "command" | "size";
const TOOL_ARGUMENTS: Record<string, Record<string, ArgKind>> = {
  read_skill: { path: "path" },
  read_file: { path: "path", offset: "int", limit: "int" },
  find_files: { pattern: "size", path: "path", max_results: "int" },
  list_tree: { path: "path", depth: "int", max_entries: "int" },
  git_log: { path: "path", max_count: "int" },
  git_blame: { path: "path", start: "int", end: "int" },
  git_grep: { pattern: "size", path: "path", max_results: "int" },
  // Another repository's coordinates may be private: sizes only.
  repo_contents: { repo: "size", path: "size", ref: "size", max_entries: "int" },
  gh_api: { endpoint: "size" },
  web_fetch: { url: "size" },
  web_search: { query: "size" },
  run_command: { command: "command" },
};
const TOOLS = vocabulary(Object.keys(TOOL_ARGUMENTS));

function isRec(value: unknown): value is Rec {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function bool(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function boundedInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_INT ? value : null;
}

/** A closed-vocabulary member, "other" for any other present value, null when absent. */
function oneOf(allowed: ReadonlySet<string>): Sanitizer {
  return (value) => {
    if (value === null || value === undefined || value === "") return null;
    return typeof value === "string" && allowed.has(value) ? value : OTHER;
  };
}

function rowId(value: unknown): Json {
  if (value === null || value === undefined) return null;
  return typeof value === "string" && ROW_ID_RE.test(value) ? value : OTHER;
}

function rowIdList(value: unknown): Json {
  return (Array.isArray(value) ? value : []).slice(0, MAX_LIST).map(rowId);
}

function sha(value: unknown): string | null {
  return typeof value === "string" && SHA_RE.test(value) ? value : null;
}

function byteLength(value: unknown): number {
  if (value === undefined || value === null) return 0;
  return Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value) ?? "", "utf8");
}

function pick(source: unknown, fields: Record<string, Sanitizer>): { [key: string]: Json } | null {
  if (!isRec(source)) return null;
  const out: { [key: string]: Json } = {};
  for (const [key, sanitize] of Object.entries(fields)) {
    if (Object.hasOwn(source, key)) out[key] = sanitize(source[key]);
  }
  return out;
}

/** The tracked files of a public checkout, with every directory that holds one. */
export class PublicPaths {
  private readonly known = new Set<string>(["."]);

  constructor(trackedFiles: Iterable<string>) {
    for (const file of trackedFiles) {
      if (file === "") continue;
      this.known.add(file);
      let cut = file.lastIndexOf("/");
      while (cut > 0) {
        this.known.add(file.slice(0, cut));
        cut = file.lastIndexOf("/", cut - 1);
      }
    }
  }

  /** The path when it exactly names a tracked file or directory, else null. */
  verified(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const path = value.startsWith("./") ? value.slice(2) : value;
    const bare = path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
    return this.known.has(bare) ? bare : null;
  }
}

function pathList(value: unknown, paths: PublicPaths): Json {
  const entries = Array.isArray(value) ? value : [];
  const shown = entries.slice(0, MAX_LIST).map((entry) => paths.verified(entry)).filter((entry): entry is string => entry !== null);
  return { total: entries.length, public_paths: shown, withheld: entries.length - shown.length };
}

function sanitizeArgs(tool: string | null, args: unknown, paths: PublicPaths): { [key: string]: Json } {
  const policy = tool === null ? undefined : TOOL_ARGUMENTS[tool];
  const record = isRec(args) ? args : {};
  const out: { [key: string]: Json } = {};
  let unlisted = 0;
  for (const key of Object.keys(record)) {
    if (policy === undefined || !Object.hasOwn(policy, key)) unlisted++;
  }
  if (policy !== undefined) {
    for (const [key, kind] of Object.entries(policy)) {
      if (!Object.hasOwn(record, key)) continue;
      const value = record[key];
      if (kind === "int") {
        out[key] = boundedInt(value);
      } else if (kind === "command") {
        out[key] = oneOf(COMMANDS)(value);
      } else if (kind === "path") {
        const path = paths.verified(value);
        out[key] = path !== null ? path : { withheld: true, bytes: byteLength(value) };
      } else {
        out[key] = { withheld: true, bytes: byteLength(value) };
      }
    }
  }
  out.unlisted_arguments = unlisted;
  out.arguments_bytes = byteLength(args);
  return out;
}

/** The round each executed call ran in, from the per-round executed counts. */
function roundOfCall(harness: Rec): Array<number | null> {
  const telemetry = isRec(harness.tool_loop_telemetry) ? harness.tool_loop_telemetry : {};
  const rounds = Array.isArray(telemetry.rounds) ? telemetry.rounds : [];
  const owners: Array<number | null> = [];
  for (const round of rounds.slice(0, MAX_ROUNDS)) {
    const record = isRec(round) ? round : {};
    const executed = Math.min(MAX_CALLS, boundedInt(record.tools_executed) ?? 0);
    for (let i = 0; i < executed && owners.length < MAX_CALLS; i++) owners.push(boundedInt(record.round));
  }
  return owners;
}

function toolCalls(harness: Rec, paths: PublicPaths): Json[] {
  const calls = Array.isArray(harness.tool_calls) ? harness.tool_calls : [];
  const results = Array.isArray(harness.tool_results) ? harness.tool_results : [];
  const rounds = roundOfCall(harness);
  return calls.slice(0, MAX_CALLS).map((call, index): Json => {
    const record = isRec(call) ? call : {};
    const result = isRec(results[index]) ? (results[index] as Rec) : {};
    const body = isRec(result.result) ? result.result : {};
    const tool = typeof record.tool === "string" && TOOLS.has(record.tool) ? record.tool : null;
    return {
      index: index + 1,
      round: rounds[index] ?? null,
      tool: tool ?? OTHER,
      status: oneOf(CALL_STATUSES)(record.status),
      args: sanitizeArgs(tool, record.args, paths),
      result_bytes: byteLength(result.result),
      result_truncated: bool(body.truncated),
    };
  });
}

const FAILURE_FIELDS: Record<string, Sanitizer> = {
  reason: oneOf(STREAMED_ATTEMPT_FAILURE_REASONS), status: boundedInt, elapsed_sec: num, first_byte_sec: num,
  first_sse_event_sec: num, first_content_sec: num, retry_elapsed_sec: num, route: oneOf(WIRE_ROUTES),
};

const TIMING_FIELDS: Record<string, Sanitizer> = {
  model_sec: num, prompt_tokens: num, completion_tokens: num, cached_tokens: num, cache_write_tokens: num,
  uncached_prompt_tokens: num, ttft_sec: num, first_event_sec: num, decode_tokens_per_sec: num,
  attempts: num, wire_calls: num, finish_reason: oneOf(FINISH_REASONS), streamed_fallback: bool,
};

const ROUND_FIELDS: Record<string, Sanitizer> = {
  ...TIMING_FIELDS,
  round: num, tools_requested: num, tools_executed: num, tools_refused: num, tools_deduplicated: num,
  tool_elapsed_sec: num, requests_remaining: num, rounds_remaining: num, wall_clock_remaining_sec: num,
  stream_failure: (value) => pick(value, FAILURE_FIELDS),
};

const SETTLEMENT_FIELDS: Record<string, Sanitizer> = {
  id: rowId, kind: oneOf(SETTLEMENT_KINDS), materiality: oneOf(MATERIALITIES), source: oneOf(OBLIGATION_SOURCES),
  evidence_state: oneOf(EVIDENCE_STATES), successful_attempt: bool, admitted_by: rowIdList, successful_by: rowIdList,
  acquisition: oneOf(ACQUISITIONS), semantic: oneOf(SEMANTIC_STATES), fold_covered: bool,
};

function settlementRows(value: unknown): Json {
  return (Array.isArray(value) ? value : []).slice(0, MAX_LIST).map((row) => pick(row, SETTLEMENT_FIELDS));
}

const BUDGET_FIELDS: Record<string, Sanitizer> = {
  source: oneOf(BUDGET_SOURCES), effective_max_requests: num, configured_max_requests: num, max_rounds: num,
  wall_clock_sec: num, verdict_reserve_sec: num, max_conversation_tokens: num, declared_window_tokens: num,
  required_evidence_requests_hint: num, required_evidence_refusals: num, required_evidence_required: num,
  required_evidence_attempts: num, required_evidence_released: bool, required_evidence_settled_stop: bool,
  required_evidence_credits: rowIdList, required_evidence_settlements: settlementRows,
};

const USAGE_FIELDS: Record<string, Sanitizer> = {
  tool_calls_issued: num, tool_calls_executed: num, tool_calls_successful: num, tool_calls_refused: num,
  tool_calls_deduplicated: num, rounds_used: num, requests_remaining_at_stop: num, elapsed_sec: num,
  tool_result_bytes: num, peak_conversation_tokens: num,
};

function coverageGap(value: unknown, paths: PublicPaths): Json {
  return pick(value, {
    stop_reason: oneOf(STOP_REASONS), changed_files_total: num, leads_total: num,
    unread_files: (entries) => pathList(entries, paths),
    unresolved_leads: (entries) => (Array.isArray(entries) ? entries.length : 0),
  });
}

function loopTelemetry(harness: Rec): Json {
  const telemetry = isRec(harness.tool_loop_telemetry) ? harness.tool_loop_telemetry : {};
  const rounds = Array.isArray(telemetry.rounds) ? telemetry.rounds : [];
  return {
    phase: oneOf(PHASES)(telemetry.phase),
    route: oneOf(ROUTES)(telemetry.route),
    stop_reason: oneOf(STOP_REASONS)(telemetry.stop_reason ?? harness.stop_reason),
    budget_exhausted: bool(telemetry.budget_exhausted),
    degraded: bool(telemetry.degraded),
    escalated: bool(telemetry.escalated),
    budget: pick(telemetry.budget, BUDGET_FIELDS),
    usage: pick(telemetry.usage, USAGE_FIELDS),
    compaction: pick(telemetry.compaction, { summarize: num, truncate: num }),
    rounds: rounds.slice(0, MAX_ROUNDS).map((round) => pick(round, ROUND_FIELDS)),
  };
}

function closingVerdict(harness: Rec): Json {
  const telemetry = isRec(harness.tool_loop_telemetry) ? harness.tool_loop_telemetry : {};
  const failed = Array.isArray(harness.native_loop_verdict_failed_attempts) ? harness.native_loop_verdict_failed_attempts : [];
  return {
    produced: bool(harness.native_loop_verdict_produced),
    status: oneOf(VERDICT_STATUSES)(harness.native_loop_verdict_status),
    reason: oneOf(VERDICT_REASONS)(harness.native_loop_verdict_reason),
    attempts: boundedInt(harness.native_loop_verdict_attempts),
    retried: bool(harness.native_loop_verdict_retried),
    retry_kind: oneOf(RETRY_KINDS)(harness.native_loop_verdict_retry_kind),
    transport: oneOf(WIRE_ROUTES)(harness.native_loop_verdict_transport),
    error_recorded: typeof harness.native_loop_verdict_error === "string" && harness.native_loop_verdict_error !== "",
    timing: pick(telemetry.verdict, TIMING_FIELDS),
    stream_failure: pick(harness.native_loop_verdict_stream_failure, FAILURE_FIELDS),
    failed_attempts: failed.slice(0, 8).map((entry) => pick(entry, FAILURE_FIELDS)),
  };
}

function harnessTrace(harness: unknown, paths: PublicPaths): Json {
  if (!isRec(harness)) return null;
  return {
    mode: oneOf(MODES)(harness.mode),
    tier: oneOf(TIERS)(harness.tool_budget_tier ?? harness.tier),
    stop_reason: oneOf(STOP_REASONS)(harness.stop_reason),
    rounds: boundedInt(harness.rounds),
    counts: pick(harness, {
      planned_request_count: num, executed_request_count: num, successful_request_count: num,
      refused_request_count: num, deduplicated_request_count: num,
    }),
    loop_error_recorded: ["native_loop_error", "loop_error", "planning_error", "error"]
      .some((key) => typeof harness[key] === "string" && harness[key] !== ""),
    coverage_gap: coverageGap(harness.partial_coverage, paths),
    corpus_diff_covered_files: pathList(harness.corpus_diff_covered_files, paths),
    tool_calls: toolCalls(harness, paths),
    loop: loopTelemetry(harness),
    closing_verdict: closingVerdict(harness),
  };
}

/** An evidence subject can be model or repository prose: only its size is kept. */
function dispositionEvidence(value: unknown): Json[] {
  return (Array.isArray(value) ? value : []).slice(0, 50).map((entry): Json => {
    const record = isRec(entry) ? entry : {};
    return {
      code: oneOf(DISPOSITION_CODES)(record.code),
      ruled_by: oneOf(RULED_BY)(record.ruledBy),
      materiality: oneOf(MATERIALITIES)(record.materiality),
      subject_bytes: byteLength(record.subject),
    };
  });
}

/** The current review loop owns a single content-free outcome record.
 * Project only its actual fields; never copy the artifact wholesale. */
function reviewLoop(value: unknown): Json {
  if (!isRec(value) || value.version !== 1) return null;
  return pick(value, {
    version: boundedInt,
    lane: oneOf(vocabulary("primary", "fallback")),
    stop_reason: oneOf(vocabulary("verdict", "budget_exhausted", "invalid_format", "cancelled", "deadline_exceeded", "context_limit_exceeded")),
    turns: boundedInt,
    tool_calls_issued: boundedInt,
    tool_calls_executed: boundedInt,
    tool_calls_refused: boundedInt,
    tool_result_bytes: boundedInt,
    usage: (usage) => pick(usage, {
      promptTokens: boundedInt, completionTokens: boundedInt, totalTokens: boundedInt,
      cacheReadTokens: boundedInt, cacheWriteTokens: boundedInt,
    }),
    budget: (budget) => pick(budget, {
      max_turns: boundedInt, max_tool_calls: boundedInt,
    }),
  });
}

function finalDisposition(value: unknown): Json {
  if (!isRec(value)) return null;
  return {
    kind: oneOf(DISPOSITION_KINDS)(value.kind),
    reason: oneOf(DISPOSITION_REASONS)(value.reason),
    native_event: oneOf(NATIVE_EVENTS)(value.nativeEvent),
    blocker_proven: bool(value.blockerProven),
    approval_certified: bool(value.approvalCertified),
    material_unknowns: dispositionEvidence(value.materialUnknowns),
    advisory_diagnostics: dispositionEvidence(value.advisoryDiagnostics),
  };
}

function coverage(value: unknown, paths: PublicPaths): Json {
  if (!isRec(value)) return null;
  return {
    tool_loop_ran: bool(value.tool_loop_ran),
    route: oneOf(ROUTES)(value.route),
    required_checks: oneOf(CHECK_STATES)(value.required_checks),
    required_check_fold_status: oneOf(CHECK_STATES)(value.required_check_fold_status),
    required_evidence_state: oneOf(EVIDENCE_CONTRACT_STATES)(value.required_evidence_state),
    required_evidence_reason: oneOf(CONTRACT_REASONS)(value.required_evidence_reason),
    incomplete_reason: oneOf(OUTPUT_VOCABULARIES.incomplete_reason!)(value.incomplete_reason),
    derived_obligation_state: oneOf(EVIDENCE_CONTRACT_STATES)(value.derived_obligation_state),
    coverage_gap: coverageGap(value.partial_coverage, paths),
    final_settlements: settlementRows(value.final_settlements),
  };
}

function obligations(value: unknown): Json[] {
  const rows = isRec(value) && Array.isArray(value.obligations) ? value.obligations : [];
  return rows.slice(0, MAX_LIST).map((row) => pick(row, {
    id: rowId, source: oneOf(OBLIGATION_SOURCES), status: oneOf(OBLIGATION_STATUSES), row_class: oneOf(ROW_CLASSES),
  }));
}

export interface DiagnosticsContext {
  /** True only when the forge reports the reviewed repository as public. */
  repositoryPublic?: boolean;
  /** Tracked files of the checkout; consulted only for a public repository. */
  trackedFiles?: Iterable<string>;
  repository?: string | undefined;
  prNumber?: string | undefined;
  baseSha?: string | undefined;
  headSha?: string | undefined;
  runId?: string | undefined;
  runAttempt?: string | undefined;
  actionVersion?: string | undefined;
  /** The operator's configured model names; the engine's model must equal one. */
  configuredModels?: ReadonlyArray<string | undefined>;
  /** The action's own step outputs. */
  outputs?: Record<string, string | undefined>;
}

function contextInt(value: string | undefined): number | null {
  return value !== undefined && /^\d{1,15}$/.test(value) ? Number(value) : null;
}

/** `read(name)` returns one run-directory file's text, or null when absent. */
export function buildDiagnostics(read: (name: string) => string | null, context: DiagnosticsContext = {}): { [key: string]: Json } {
  const json = (name: string): unknown => {
    const text = read(name);
    if (text === null) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  };
  const paths = new PublicPaths(context.repositoryPublic === true ? context.trackedFiles ?? [] : []);
  const prObject = json("pr-object.json");
  const head = isRec(prObject) && isRec(prObject.head) ? prObject.head : {};
  const base = isRec(prObject) && isRec(prObject.base) ? prObject.base : {};
  // `model@base-url (format)`: only the model, and only when it is a configured one.
  const engine = (read("analysis_engine.txt") ?? "").trim();
  const models = vocabulary((context.configuredModels ?? []).filter((model): model is string => typeof model === "string" && model !== ""));
  // The existing engine redactor removes the endpoint while keeping the wire
  // family and route annotation. Match the configured model exactly, including
  // aliases containing @, and never export the raw engine string.
  const engineParts = /^(.*?) \(([a-z]+)\)(?: — .*)?$/.exec(publicAnalysisEngine(engine));
  const outputs: { [key: string]: Json } = {};
  for (const [key, allowed] of Object.entries(OUTPUT_VOCABULARIES)) outputs[key] = oneOf(allowed)(context.outputs?.[key]);
  return {
    schema: DIAGNOSTICS_SCHEMA,
    identity: {
      repository: typeof context.repository === "string" && REPOSITORY_RE.test(context.repository) ? context.repository : null,
      repository_public: context.repositoryPublic === true,
      pr_number: contextInt(context.prNumber),
      base_sha: sha(base.sha) ?? sha(context.baseSha),
      head_sha: sha(head.sha) ?? sha(context.headSha),
      model: engine === "" ? null : oneOf(models)(engineParts?.[1] ?? engine.split("@")[0]),
      api_format: oneOf(API_FORMATS)(engineParts?.[2]),
      action_version: typeof context.actionVersion === "string" && VERSION_RE.test(context.actionVersion) ? context.actionVersion : null,
      run_id: contextInt(context.runId),
      run_attempt: contextInt(context.runAttempt),
    },
    outputs,
    final_disposition: finalDisposition(json("final-disposition.json")),
    coverage: coverage(json("review-coverage.json"), paths),
    review_loop: reviewLoop(json("review-loop-outcome.json")),
    obligations: obligations(json("required-evidence-state.json")),
    harness: {
      primary: harnessTrace(json("tool-harness.json"), paths),
      fallback: harnessTrace(json("tool-harness.fallback.json"), paths),
      smart: harnessTrace(json("tool-harness.smart.json"), paths),
    },
  };
}

function main(argv: string[], env: NodeJS.ProcessEnv): void {
  const [runDir, outFile, trackedPathsFile] = argv;
  if (runDir === undefined || outFile === undefined) {
    throw new Error("usage: export-review-diagnostics <run-dir> <out-file> [tracked-paths-file]");
  }
  const read = (name: string): string | null => {
    try {
      return readFileSync(join(runDir, name), "utf8");
    } catch {
      return null;
    }
  };
  // NUL-separated `git ls-files -z` output.
  const trackedFiles = trackedPathsFile === undefined ? [] : readFileSync(trackedPathsFile, "utf8").split("\0");
  const outputs: Record<string, string | undefined> = {};
  for (const key of Object.keys(OUTPUT_VOCABULARIES)) outputs[key] = env[`DIAG_OUTPUT_${key.toUpperCase()}`];
  const trace = buildDiagnostics(read, {
    repositoryPublic: env.DIAG_REPOSITORY_PRIVATE === "false",
    trackedFiles,
    repository: env.DIAG_REPOSITORY,
    prNumber: env.DIAG_PR_NUMBER,
    baseSha: env.DIAG_BASE_SHA,
    headSha: env.DIAG_HEAD_SHA,
    runId: env.DIAG_RUN_ID,
    runAttempt: env.DIAG_RUN_ATTEMPT,
    actionVersion: ACTION_VERSION,
    configuredModels: [env.DIAG_MODEL_PRIMARY, env.DIAG_MODEL_FALLBACK, env.DIAG_MODEL_SMART],
    outputs,
  });
  writeFileSync(outFile, `${JSON.stringify(trace, null, 2)}\n`);
}

if (require.main === module) main(process.argv.slice(2), process.env);
