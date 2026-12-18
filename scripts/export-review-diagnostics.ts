/**
 * Dogfood-only: project a review run directory into a small investigation
 * trace for upload as a PUBLIC workflow artifact. Not part of the action.
 *
 * The run handles text that may be confidential (other repositories, model
 * output, fetched pages), and no heuristic redaction can clear such text for
 * publication. So nothing free-form is exported. Every emitted value is one of:
 *   - a number or boolean the runtime produced;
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

export const DIAGNOSTICS_SCHEMA = "review-diagnostics/v3";
export const OTHER = "other";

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

const ROUTES = vocabulary("primary", "smart", "fallback", "legacy");
const LOOP_LANES = vocabulary("primary", "fallback");
const TURN_FAILURES = vocabulary(
  "investigation_deadline", "deadline_exceeded", "context_limit_exceeded", "cancelled",
  "request_timeout", "connect_timeout", "http_status", "provider_in_band_error", "network",
  "response_too_large", "unknown",
);
const TURN_USAGE_FIELDS: Record<string, Sanitizer> = {
  promptTokens: boundedInt, completionTokens: boundedInt, totalTokens: boundedInt,
  cacheReadTokens: boundedInt, cacheWriteTokens: boundedInt, reasoningTokens: boundedInt,
};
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

const OUTPUT_VOCABULARIES: Record<string, ReadonlySet<string>> = {
  // #1994: the verdict set is the three semantic verdicts plus the canonical
  // machine `unavailable` outcome; verdict_source names `none` for it.
  verdict: vocabulary("approve", "request_changes", "incomplete", "unavailable"),
  verdict_source: vocabulary("model", "policy", "carried", "notice", "none"),
  review_result: vocabulary("clean", "findings", "partial", "issues"),
  required_checks: CHECK_STATES,
  incomplete_reason: vocabulary("none", "execution", "requirement_trace", "both"),
  review_route: ROUTES,
};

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

const SETTLEMENT_FIELDS: Record<string, Sanitizer> = {
  id: rowId, kind: oneOf(SETTLEMENT_KINDS), materiality: oneOf(MATERIALITIES), source: oneOf(OBLIGATION_SOURCES),
  evidence_state: oneOf(EVIDENCE_STATES), successful_attempt: bool, admitted_by: rowIdList, successful_by: rowIdList,
  acquisition: oneOf(ACQUISITIONS), semantic: oneOf(SEMANTIC_STATES), fold_covered: bool,
};

function settlementRows(value: unknown): Json {
  return (Array.isArray(value) ? value : []).slice(0, MAX_LIST).map((row) => pick(row, SETTLEMENT_FIELDS));
}

function coverageGap(value: unknown, paths: PublicPaths): Json {
  return pick(value, {
    stop_reason: oneOf(vocabulary("context_limit_exceeded", "budget_exhausted")), changed_files_total: num, leads_total: num,
    unread_files: (entries) => pathList(entries, paths),
    unresolved_leads: (entries) => (Array.isArray(entries) ? entries.length : 0),
  });
}

function turnTelemetry(value: unknown): Json[] {
  const rows = isRec(value) && Array.isArray(value.turn_telemetry) ? value.turn_telemetry : [];
  return rows.slice(0, MAX_LIST).map((row) => pick(row, {
    turn: boundedInt,
    lane: oneOf(LOOP_LANES),
    phase: oneOf(vocabulary("investigation", "closing")),
    duration_ms: boundedInt,
    signed_blocks_received: boundedInt,
    signed_blocks_replayed: boundedInt,
    usage: (usage) => pick(usage, TURN_USAGE_FIELDS),
    failure: oneOf(TURN_FAILURES),
  }));
}

function reviewLoopOutcome(value: unknown): Json {
  if (!isRec(value)) return null;
  return {
    lane: oneOf(LOOP_LANES)(value.lane),
    stop_reason: oneOf(vocabulary("verdict", "budget_exhausted", "invalid_format", "deadline_exceeded", "context_limit_exceeded", "cancelled", "provider_failure"))(value.stop_reason),
    turns: boundedInt(value.turns),
    tool_calls_issued: boundedInt(value.tool_calls_issued),
    tool_calls_executed: boundedInt(value.tool_calls_executed),
    tool_calls_refused: boundedInt(value.tool_calls_refused),
    tool_result_bytes: boundedInt(value.tool_result_bytes),
    usage: pick(value.usage, TURN_USAGE_FIELDS),
    budget: pick(value.budget, { max_turns: boundedInt, max_tool_calls: boundedInt }),
    turn_telemetry: turnTelemetry(value),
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
  const outputs: { [key: string]: Json } = {};
  for (const [key, allowed] of Object.entries(OUTPUT_VOCABULARIES)) outputs[key] = oneOf(allowed)(context.outputs?.[key]);
  const loopOutcome = json("review-loop-outcome.json");
  const lane = isRec(loopOutcome) ? loopOutcome.lane : null;
  if (lane === "primary" || lane === "fallback") outputs.review_route = lane;
  return {
    schema: DIAGNOSTICS_SCHEMA,
    identity: {
      repository: typeof context.repository === "string" && REPOSITORY_RE.test(context.repository) ? context.repository : null,
      repository_public: context.repositoryPublic === true,
      pr_number: contextInt(context.prNumber),
      base_sha: sha(base.sha) ?? sha(context.baseSha),
      head_sha: sha(head.sha) ?? sha(context.headSha),
      model: engine === "" ? null : oneOf(models)(engine.split("@")[0]),
      api_format: oneOf(API_FORMATS)(/\((openai|anthropic)\)(?:$| — )/.exec(engine)?.[1]),
      action_version: typeof context.actionVersion === "string" && VERSION_RE.test(context.actionVersion) ? context.actionVersion : null,
      run_id: contextInt(context.runId),
      run_attempt: contextInt(context.runAttempt),
    },
    outputs,
    final_disposition: finalDisposition(json("final-disposition.json")),
    coverage: coverage(json("review-coverage.json"), paths),
    obligations: obligations(json("required-evidence-state.json")),
    review_loop: reviewLoopOutcome(loopOutcome),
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
