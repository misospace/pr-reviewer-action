/**
 * Dogfood-only: project a review run directory into a small, allowlisted
 * investigation trace for upload as a workflow artifact. Not part of the
 * action. Every emitted field is named here; anything else in the run
 * directory (prompts, responses, corpus, tool-result contents) is never read
 * into the output.
 *
 *   node <bundle> <run-dir> <out-file>
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { redactText } from "../src/context/redact.js";
import { ACTION_VERSION } from "../src/version.js";

export const DIAGNOSTICS_SCHEMA = "review-diagnostics/v1";

const MAX_TEXT = 200;
const MAX_CALLS = 400;
const MAX_ROUNDS = 200;
const MAX_LIST = 200;
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_.:+-]{0,79}$/;
const KEY_RE = /^[a-z][a-z0-9_]{0,31}$/;
const REPOSITORY_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9_.:+\/-]{0,119}$/;
const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
// C0/C1 controls, bidi overrides and line/paragraph separators.
const UNSAFE_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/** String arguments worth keeping: where a call looked and what it searched for. */
const TEXT_ARG_KEYS = new Set(["path", "pattern", "query", "ref", "repo", "endpoint", "command", "url"]);

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Rec = Record<string, unknown>;

function isRec(value: unknown): value is Rec {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function bool(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

/** A closed-vocabulary token (status, stop reason, id); anything else is dropped. */
function slug(value: unknown): string | null {
  return typeof value === "string" && SLUG_RE.test(value) ? value : null;
}

function matching(value: unknown, pattern: RegExp): string | null {
  return typeof value === "string" && pattern.test(value) ? value : null;
}

function sha(value: unknown): string | null {
  return typeof value === "string" && SHA_RE.test(value) ? value : null;
}

function byteLength(value: unknown): number {
  if (value === undefined) return 0;
  return Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value) ?? "", "utf8");
}

/** Keeps scheme, host and path only: userinfo, query and fragment carry credentials. */
function stripUrl(text: string): string {
  return text.replace(/\bhttps?:\/\/[^\s"'<>]+/gi, (raw) => {
    try {
      const url = new URL(raw);
      return `${url.protocol}//${url.host}${url.pathname}`;
    } catch {
      return "[url]";
    }
  });
}

/** Free text bounded to one short redacted line. */
export function safeText(value: unknown, max = MAX_TEXT): string | null {
  if (typeof value !== "string") return null;
  const flat = redactText(stripUrl(value)).replace(UNSAFE_CHARS_RE, " ");
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function safeTextList(value: unknown, max = MAX_LIST): string[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, max).map((entry) => safeText(entry)).filter((entry): entry is string => entry !== null);
}

function slugList(value: unknown, max = MAX_LIST): string[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, max).map(slug).filter((entry): entry is string => entry !== null);
}

/** Copies only the named keys, each through its own sanitizer. */
function pick(source: unknown, fields: Record<string, (value: unknown) => Json>): { [key: string]: Json } | null {
  if (!isRec(source)) return null;
  const out: { [key: string]: Json } = {};
  for (const [key, sanitize] of Object.entries(fields)) {
    if (Object.hasOwn(source, key)) out[key] = sanitize(source[key]);
  }
  return out;
}

function sanitizeArgs(args: unknown): { [key: string]: Json } {
  const out: { [key: string]: Json } = {};
  if (!isRec(args)) return out;
  for (const key of Object.keys(args).slice(0, 24)) {
    if (!KEY_RE.test(key)) continue;
    const value = args[key];
    if (typeof value === "number" || typeof value === "boolean") {
      out[key] = num(value) ?? bool(value);
    } else if (typeof value === "string" && TEXT_ARG_KEYS.has(key)) {
      out[key] = safeText(value);
    } else {
      out[key] = { omitted: true, bytes: byteLength(value) };
    }
  }
  return out;
}

/** The round each executed call ran in, from the per-round executed counts. */
function roundOfCall(harness: Rec): Array<number | null> {
  const telemetry = isRec(harness.tool_loop_telemetry) ? harness.tool_loop_telemetry : {};
  const rounds = Array.isArray(telemetry.rounds) ? telemetry.rounds : [];
  const owners: Array<number | null> = [];
  for (const round of rounds.slice(0, MAX_ROUNDS)) {
    const record = isRec(round) ? round : {};
    const executed = Math.min(MAX_CALLS, Math.max(0, Math.trunc(num(record.tools_executed) ?? 0)));
    for (let i = 0; i < executed && owners.length < MAX_CALLS; i++) owners.push(num(record.round));
  }
  return owners;
}

function toolCalls(harness: Rec): Json[] {
  const calls = Array.isArray(harness.tool_calls) ? harness.tool_calls : [];
  const results = Array.isArray(harness.tool_results) ? harness.tool_results : [];
  const rounds = roundOfCall(harness);
  return calls.slice(0, MAX_CALLS).map((call, index): Json => {
    const record = isRec(call) ? call : {};
    const result = isRec(results[index]) ? (results[index] as Rec) : {};
    const body = isRec(result.result) ? result.result : {};
    return {
      index: index + 1,
      round: rounds[index] ?? null,
      tool: slug(record.tool),
      status: slug(record.status),
      args: sanitizeArgs(record.args),
      result_bytes: byteLength(result.result),
      result_truncated: bool(body.truncated),
    };
  });
}

const FAILURE_FIELDS = {
  reason: slug, status: num, elapsed_sec: num, first_byte_sec: num, first_sse_event_sec: num,
  first_content_sec: num, retry_elapsed_sec: num, route: slug,
};

const TIMING_FIELDS = {
  model_sec: num, prompt_tokens: num, completion_tokens: num, cached_tokens: num, cache_write_tokens: num,
  uncached_prompt_tokens: num, ttft_sec: num, first_event_sec: num, decode_tokens_per_sec: num,
  attempts: num, wire_calls: num, finish_reason: slug, streamed_fallback: bool,
};

const ROUND_FIELDS = {
  ...TIMING_FIELDS,
  round: num, tools_requested: num, tools_executed: num, tools_refused: num, tools_deduplicated: num,
  tool_elapsed_sec: num, requests_remaining: num, rounds_remaining: num, wall_clock_remaining_sec: num,
  completion_confirmation_requested: bool,
  stream_failure: (value: unknown): Json => pick(value, FAILURE_FIELDS),
};

const SETTLEMENT_FIELDS = {
  id: slug, kind: slug, materiality: slug, source: slug, evidence_state: slug, successful_attempt: bool,
  admitted_by: slugList, successful_by: slugList, acquisition: slug, semantic: slug, fold_covered: bool,
};

const BUDGET_FIELDS = {
  source: slug, effective_max_requests: num, configured_max_requests: num, max_rounds: num, wall_clock_sec: num,
  verdict_reserve_sec: num, max_conversation_tokens: num, declared_window_tokens: num,
  required_evidence_requests_hint: num, required_evidence_refusals: num, required_evidence_required: num,
  required_evidence_attempts: num, required_evidence_released: bool, required_evidence_settled_stop: bool,
  required_evidence_credits: slugList,
  required_evidence_settlements: (value: unknown): Json =>
    (Array.isArray(value) ? value : []).slice(0, MAX_LIST).map((row) => pick(row, SETTLEMENT_FIELDS)),
};

const USAGE_FIELDS = {
  tool_calls_issued: num, tool_calls_executed: num, tool_calls_successful: num, tool_calls_refused: num,
  tool_calls_deduplicated: num, rounds_used: num, requests_remaining_at_stop: num, elapsed_sec: num,
  tool_result_bytes: num, peak_conversation_tokens: num,
};

const COVERAGE_GAP_FIELDS = {
  stop_reason: slug, changed_files_total: num, leads_total: num,
  unread_files: (value: unknown): Json => safeTextList(value),
  unresolved_leads: (value: unknown): Json => (Array.isArray(value) ? value.length : 0),
};

function loopTelemetry(harness: Rec): Json {
  const telemetry = isRec(harness.tool_loop_telemetry) ? harness.tool_loop_telemetry : {};
  const rounds = Array.isArray(telemetry.rounds) ? telemetry.rounds : [];
  return {
    phase: slug(telemetry.phase),
    route: slug(telemetry.route),
    stop_reason: slug(telemetry.stop_reason ?? harness.stop_reason),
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
    status: slug(harness.native_loop_verdict_status),
    reason: slug(harness.native_loop_verdict_reason),
    attempts: num(harness.native_loop_verdict_attempts),
    retried: bool(harness.native_loop_verdict_retried),
    retry_kind: slug(harness.native_loop_verdict_retry_kind),
    transport: slug(harness.native_loop_verdict_transport),
    error_recorded: typeof harness.native_loop_verdict_error === "string" && harness.native_loop_verdict_error !== "",
    timing: pick(telemetry.verdict, TIMING_FIELDS),
    stream_failure: pick(harness.native_loop_verdict_stream_failure, FAILURE_FIELDS),
    failed_attempts: failed.slice(0, 8).map((entry) => pick(entry, FAILURE_FIELDS)),
  };
}

function harnessTrace(harness: unknown): Json {
  if (!isRec(harness)) return null;
  return {
    mode: slug(harness.mode),
    tier: slug(harness.tool_budget_tier ?? harness.tier),
    stop_reason: slug(harness.stop_reason),
    rounds: num(harness.rounds),
    counts: pick(harness, {
      planned_request_count: num, executed_request_count: num, successful_request_count: num,
      refused_request_count: num, deduplicated_request_count: num,
    }),
    loop_error_recorded: ["native_loop_error", "loop_error", "planning_error", "error"]
      .some((key) => typeof harness[key] === "string" && harness[key] !== ""),
    coverage_gap: pick(harness.partial_coverage, COVERAGE_GAP_FIELDS),
    corpus_diff_covered_files: safeTextList(harness.corpus_diff_covered_files),
    tool_calls: toolCalls(harness),
    loop: loopTelemetry(harness),
    closing_verdict: closingVerdict(harness),
  };
}

/** A reviewer-ruled subject is model prose, so only its size is kept. */
function dispositionEvidence(value: unknown): Json[] {
  return (Array.isArray(value) ? value : []).slice(0, 50).map((entry): Json => {
    const record = isRec(entry) ? entry : {};
    const deterministic = record.ruledBy === "deterministic";
    return {
      code: slug(record.code),
      ruled_by: slug(record.ruledBy),
      materiality: slug(record.materiality),
      subject: deterministic ? safeText(record.subject) : null,
      subject_bytes: byteLength(record.subject),
    };
  });
}

function finalDisposition(value: unknown): Json {
  if (!isRec(value)) return null;
  return {
    kind: slug(value.kind),
    reason: slug(value.reason),
    native_event: slug(value.nativeEvent),
    blocker_proven: bool(value.blockerProven),
    approval_certified: bool(value.approvalCertified),
    material_unknowns: dispositionEvidence(value.materialUnknowns),
    advisory_diagnostics: dispositionEvidence(value.advisoryDiagnostics),
  };
}

function coverage(value: unknown): Json {
  if (!isRec(value)) return null;
  const settlements = Array.isArray(value.final_settlements) ? value.final_settlements : [];
  return {
    tool_loop_ran: bool(value.tool_loop_ran),
    route: slug(value.route),
    required_checks: slug(value.required_checks),
    required_check_fold_status: slug(value.required_check_fold_status),
    required_evidence_state: slug(value.required_evidence_state),
    required_evidence_reason: slug(value.required_evidence_reason),
    incomplete_reason: slug(value.incomplete_reason),
    derived_obligation_state: slug(value.derived_obligation_state),
    derived_obligation_reason: slug(value.derived_obligation_reason),
    coverage_gap: pick(value.partial_coverage, COVERAGE_GAP_FIELDS),
    final_settlements: settlements.slice(0, MAX_LIST).map((row) => pick(row, SETTLEMENT_FIELDS)),
  };
}

function obligations(value: unknown): Json[] {
  const rows = isRec(value) && Array.isArray(value.obligations) ? value.obligations : [];
  return rows.slice(0, MAX_LIST).map((row) => pick(row, { id: slug, source: slug, status: slug, cause: slug, row_class: slug }));
}

export interface DiagnosticsIdentity {
  repository?: string | undefined;
  prNumber?: string | undefined;
  baseSha?: string | undefined;
  headSha?: string | undefined;
  runId?: string | undefined;
  runAttempt?: string | undefined;
  actionVersion?: string | undefined;
  /** The action's own step outputs: closed-vocabulary tokens only. */
  outputs?: Record<string, string | undefined>;
}

const OUTPUT_KEYS = ["verdict", "verdict_source", "review_result", "required_checks", "incomplete_reason", "review_route"];

/** `read(name)` returns one run-directory file's text, or null when absent. */
export function buildDiagnostics(read: (name: string) => string | null, identity: DiagnosticsIdentity = {}): { [key: string]: Json } {
  const json = (name: string): unknown => {
    const text = read(name);
    if (text === null) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  };
  const prObject = json("pr-object.json");
  const head = isRec(prObject) && isRec(prObject.head) ? prObject.head : {};
  const base = isRec(prObject) && isRec(prObject.base) ? prObject.base : {};
  const engine = (read("analysis_engine.txt") ?? "").trim();
  const outputs: { [key: string]: Json } = {};
  for (const key of OUTPUT_KEYS) outputs[key] = slug(identity.outputs?.[key]);
  return {
    schema: DIAGNOSTICS_SCHEMA,
    identity: {
      repository: matching(identity.repository, REPOSITORY_RE),
      pr_number: num(Number(identity.prNumber ?? NaN)),
      base_sha: sha(base.sha) ?? sha(identity.baseSha),
      head_sha: sha(head.sha) ?? sha(identity.headSha),
      // `model@base-url (format)`: the endpoint is deployment detail and is dropped.
      model: matching(engine.split("@")[0], MODEL_RE),
      api_format: slug(/\(([a-z]+)\)\s*$/.exec(engine)?.[1]),
      action_version: slug(identity.actionVersion),
      run_id: num(Number(identity.runId ?? NaN)),
      run_attempt: num(Number(identity.runAttempt ?? NaN)),
    },
    outputs,
    final_disposition: finalDisposition(json("final-disposition.json")),
    coverage: coverage(json("review-coverage.json")),
    obligations: obligations(json("required-evidence-state.json")),
    harness: {
      primary: harnessTrace(json("tool-harness.json")),
      fallback: harnessTrace(json("tool-harness.fallback.json")),
      smart: harnessTrace(json("tool-harness.smart.json")),
    },
  };
}

function main(argv: string[], env: NodeJS.ProcessEnv): void {
  const [runDir, outFile] = argv;
  if (runDir === undefined || outFile === undefined) throw new Error("usage: export-review-diagnostics <run-dir> <out-file>");
  const read = (name: string): string | null => {
    try {
      return readFileSync(join(runDir, name), "utf8");
    } catch {
      return null;
    }
  };
  const outputs: Record<string, string | undefined> = {};
  for (const key of OUTPUT_KEYS) outputs[key] = env[`DIAG_OUTPUT_${key.toUpperCase()}`];
  const trace = buildDiagnostics(read, {
    repository: env.DIAG_REPOSITORY,
    prNumber: env.DIAG_PR_NUMBER,
    baseSha: env.DIAG_BASE_SHA,
    headSha: env.DIAG_HEAD_SHA,
    runId: env.DIAG_RUN_ID,
    runAttempt: env.DIAG_RUN_ATTEMPT,
    actionVersion: ACTION_VERSION,
    outputs,
  });
  writeFileSync(outFile, `${JSON.stringify(trace, null, 2)}\n`);
}

if (require.main === module) main(process.argv.slice(2), process.env);
