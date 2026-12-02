/**
 * Deterministic partial-coverage accounting for the native tool loop (#810).
 *
 * When the loop stops on ANY budget — request ceiling, rounds, or wall clock
 * — or on a provider request error (#1338), the published review must not
 * read as if the investigation were complete. This module computes, from the
 * loop's own call log and the workspace artifacts the harness can already see (the changed-file manifest
 * and the per-role specialist lead artifacts), which changed files were
 * never read and which specialist leads were never resolved. The model is
 * never asked about its own coverage: the computation is a pure fold over
 * the executed-call records and the manifests.
 *
 * "Read" is deliberately narrow so the notice errs toward honesty: only a
 * successful workspace-content read marks a file covered (`read_file` and
 * `git_blame` by exact path, `git_grep` when the file is matched directly —
 * by a path-scoped grep at the file itself or a match line naming it).
 * Discovery calls (`find_files`, `list_tree`, `git_log`), API reads of
 * related repositories, and web fetches never mark a changed file covered.
 *
 * One second path to coverage exists (#921): a changed file whose complete,
 * untruncated diff is already in the assembled review corpus needs no tool
 * read — the reviewer has every changed line in context. The rule is
 * verified against assembler-owned structure, never inferred from the
 * rendered corpus: the corpus assembler certifies the diff-section bytes it
 * actually retained (one exact byte sequence at a recorded body offset,
 * re-verified after the body truncation — `corpusDiffPayload` in
 * corpus/assemble.ts, persisted as `pr.diff.corpus-section.txt`), and the
 * file's full per-file chunk from the RAW `pr.diff` must appear byte-exact
 * inside that certified payload. A diff the corpus budget truncated or
 * omitted never earns the credit and keeps the strict tool-read rule (see
 * `corpusDiffCoveredFiles`). Deleted files ride the credit rule too — their
 * removal chunk — but stay excluded from `unread_files` (#810: the loop can
 * never read a file the PR deletes), so a deleted file appears in the
 * coverage accounting only through the credit audit.
 *
 * The credit audit lives on the harness result itself
 * (`corpus_diff_covered_files`), not inside the `partial_coverage` gap
 * record: a budget stop whose every gap the corpus credit resolves is
 * complete coverage and emits no gap record, and the audit must survive
 * that.
 *
 * A specialist lead is resolved when its own file (if it names one) was
 * read by the rules above. No-file leads remain advisory, not file-coverage gaps.
 */

import { SPECIALIST_ROLES_ORDER } from "../specialists/types.js";
import { escapeCodeSpan } from "../context/fence.js";
import { splitChunks } from "../corpus/diff-priority.js";
import { STOP_BUDGET, STOP_MAX_ROUNDS, STOP_REQUEST_ERROR, STOP_WALL_CLOCK, STOP_WALL_CLOCK_RESERVE, type LoopOutcome } from "./loop.js";

/** The loop stopped on one of its budgets rather than by choice or failure. */
export function isBudgetStopReason(stopReason: string): boolean {
  return stopReason === STOP_BUDGET || stopReason === STOP_MAX_ROUNDS || stopReason === STOP_WALL_CLOCK;
}

/**
 * The loop ended without the model choosing to stop: one of the budgets, or a
 * provider request error (#1338) — including a wall-clock deadline surfacing
 * through the transport seam as a request error before the harness
 * reclassifies it. Coverage honesty applies to every such stop; the fold below
 * still leaves a stop whose every gap is resolved as complete coverage, so a
 * timeout after all required evidence was collected stays clean-eligible.
 */
export function isIncompleteInvestigationStopReason(stopReason: string): boolean {
  // #1464: a `wall-clock-verdict-reserve` stop is a budget stop too — the loop
  // stopped early to hold wall clock for the verdict, so the investigation
  // did not run to the model's own choice.
  // Legacy obligations-settled results remain non-budget stops.
  return isBudgetStopReason(stopReason) || stopReason === STOP_REQUEST_ERROR || stopReason === STOP_WALL_CLOCK_RESERVE;
}

/** The gap record `resolvePartialCoverage` synthesizes when the loop ran but
 * its artifact cannot be read back. */
export const STOP_HARNESS_UNREADABLE = "harness-unreadable";

/**
 * A coverage gap whose stop withholds approval by itself (#1636). Only the
 * KNOWN budget stops are disclosure — the reviewer still reached its own
 * verdict over what it gathered and was shown the gap, so what it left
 * materially open is the reviewer's `material_unknowns` and the objective
 * folds' call. Everything else fails closed: a provider request error, an
 * unreadable harness artifact, and any stop reason this runtime does not
 * recognize.
 */
export function isUnusableExecutionStopReason(stopReason: string): boolean {
  return !isBudgetStopReason(stopReason) && stopReason !== STOP_WALL_CLOCK_RESERVE;
}

/** One specialist lead, identified by role plus its own fields. */
export interface CoverageLeadRef {
  role: string;
  file: string | null;
  /** Bounded single-line message excerpt that disambiguates same-file leads. */
  excerpt: string;
}

/** Maximum message characters kept in a lead excerpt. */
export const COVERAGE_LEAD_EXCERPT_CHARS = 120;

/**
 * Persisted partial-coverage record (snake_case: it rides the harness JSON
 * artifact and the publish input verbatim). Absent from the artifact when
 * the loop did not stop on a budget or left nothing unread.
 */
export interface PartialCoverage {
  stop_reason: string;
  changed_files_total: number;
  unread_files: string[];
  leads_total: number;
  unresolved_leads: CoverageLeadRef[];
}

/** Bounded notice size: beyond this many entries the section lists a count
 * instead of every path (deterministic cap, never model-chosen). */
export const COVERAGE_NOTICE_MAX_ITEMS = 20;

/**
 * The gap record's two list lines — unread changed files and unresolved
 * file-bound specialist leads — capped and code-span escaped. ONE renderer
 * for the published notice and the closing verdict context (#1636), so the
 * reviewer judges exactly the gap the reader is shown.
 */
export function renderCoverageGapLines(coverage: PartialCoverage): string[] {
  const lines: string[] = [];
  if (coverage.unread_files.length > 0) {
    const listed = coverage.unread_files.slice(0, COVERAGE_NOTICE_MAX_ITEMS);
    const more = coverage.unread_files.length - listed.length;
    lines.push(
      `Changed files never read (${coverage.unread_files.length} of ` +
        `${coverage.changed_files_total}): ` +
        listed.map((path) => `\`${escapeCodeSpan(path, 200)}\``).join(", ") +
        (more > 0 ? `, … and ${more} more` : ""),
    );
  }
  if (coverage.unresolved_leads.length > 0) {
    const listed = coverage.unresolved_leads.slice(0, COVERAGE_NOTICE_MAX_ITEMS);
    const more = coverage.unresolved_leads.length - listed.length;
    const items = listed.map((lead) =>
      `\`${escapeCodeSpan(lead.role, 60)}\`` +
      (lead.file ? ` (\`${escapeCodeSpan(lead.file, 200)}\`)` : " (no file path)") +
      (lead.excerpt ? `: ${escapeCodeSpan(lead.excerpt, 120)}` : ""),
    );
    lines.push(
      `Specialist leads never resolved (${coverage.unresolved_leads.length} of ` +
        `${coverage.leads_total}): ` +
        items.join("; ") +
        (more > 0 ? `; … and ${more} more` : ""),
    );
  }
  return lines;
}

function normalizeRelPath(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.trim().replace(/^\.\//, "").replace(/\/+$/, "");
}

function excerptOf(message: unknown): string {
  const text = typeof message === "string" ? message : "";
  const singleLine = text.replace(/\s+/g, " ").trim();
  return singleLine.length > COVERAGE_LEAD_EXCERPT_CHARS
    ? singleLine.slice(0, COVERAGE_LEAD_EXCERPT_CHARS) + "…"
    : singleLine;
}

/** One parsed view of the changed-file manifest: the tool-read surface
 * (`files` — deleted files excluded, #810) and the removed paths, which the
 * #921 corpus-diff credit rule still accounts for. */
interface ChangedManifest {
  files: string[];
  removed: string[];
}

function parseChangedManifest(body: string | null): ChangedManifest {
  const empty: ChangedManifest = { files: [], removed: [] };
  if (body === null || body.trim() === "") return empty;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body) as unknown;
  } catch {
    return empty;
  }
  const entries = Array.isArray(parsed)
    ? parsed
    : parsed !== null && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).files)
      ? (parsed as Record<string, unknown>).files as unknown[]
      : [];
  const manifest: ChangedManifest = { files: [], removed: [] };
  for (const entry of entries) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const path = normalizeRelPath(record.filename);
    if (path === "" || record.note !== undefined) continue;
    if (typeof record.status === "string" && record.status === "removed") {
      manifest.removed.push(path);
      continue;
    }
    manifest.files.push(path);
  }
  return manifest;
}

/**
 * Changed-file paths from the harness workspace manifest (pr-files.json —
 * the same artifact the corpus renders). Files the PR deletes are skipped:
 * they no longer exist in the reviewed checkout, so the loop can never read
 * them and listing them would be noise. Tolerant: an absent or unparsable
 * manifest yields an empty list (and with it, no file-coverage claims).
 */
export function loadChangedFilePaths(read: (name: string) => string | null): string[] {
  return parseChangedManifest(read("pr-files.json")).files;
}

/**
 * The paths the PR deletes, from the same manifest. #810 keeps them out of
 * `unread_files` (they can never be tool-read); #921 still runs them
 * through the corpus-diff credit rule, so a deleted file whose complete
 * removal diff is in the certified payload is credited and audited like any
 * other changed file.
 */
export function loadRemovedFilePaths(read: (name: string) => string | null): string[] {
  return parseChangedManifest(read("pr-files.json")).removed;
}

/**
 * Specialist leads from the per-role artifacts (the same artifacts the
 * planning context renders leads from). Roles without an artifact (or with
 * an unparsable one) contribute nothing.
 */
export function loadSpecialistLeadRefs(read: (name: string) => string | null): CoverageLeadRef[] {
  const leads: CoverageLeadRef[] = [];
  for (const role of SPECIALIST_ROLES_ORDER) {
    const body = read(`specialist-${role}.json`);
    if (body === null || body.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(body) as unknown;
    } catch {
      continue;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const list = (parsed as Record<string, unknown>).leads;
    if (!Array.isArray(list)) continue;
    for (const lead of list) {
      if (lead === null || typeof lead !== "object" || Array.isArray(lead)) continue;
      const record = lead as Record<string, unknown>;
      const file = typeof record.file === "string" && record.file.trim() !== "" ? normalizeRelPath(record.file) : null;
      leads.push({ role, file, excerpt: excerptOf(record.message) });
    }
  }
  return leads;
}

// ---------------------------------------------------------------------------
// #921: the corpus-diff coverage rule
// ---------------------------------------------------------------------------

/** Per-file diff chunks keyed by their b/-side path, straight from the RAW
 * `pr.diff` (the authoritative source the corpus prioritizer slices). The
 * last chunk wins for a repeated path, matching git's one-chunk-per-file
 * output. */
function rawDiffChunks(rawDiff: string): Map<string, string> {
  const chunks = new Map<string, string>();
  if (rawDiff === "") return chunks;
  const [, list] = splitChunks(Buffer.from(rawDiff, "utf8"));
  for (const [pathBytes, data] of list) {
    const path = normalizeRelPath(Buffer.from(pathBytes).toString("utf8"));
    if (path !== "") chunks.set(path, Buffer.from(data).toString("utf8"));
  }
  return chunks;
}

/**
 * Changed files whose complete, untruncated diff is in the assembled review
 * corpus (#921). The first argument is the assembler-certified diff-section
 * payload (`corpusDiffPayload` from corpus/assemble.ts, persisted as
 * `pr.diff(.smart).corpus-section.txt`) — the exact bytes the corpus's diff
 * section carries, identified by assembler-owned structure. A file
 * qualifies only when its full per-file chunk from the RAW `pr.diff`
 * appears byte-exact inside that payload: the prioritizer emits whole
 * chunks verbatim and marks clipped chunks with an inline note and dropped
 * chunks in an omitted-file manifest, so any truncation or omission inside
 * the chunk breaks the exact match and the file keeps the strict tool-read
 * rule. New files, deleted files (their removal chunk), renames, and
 * mode-only changes all ride the same byte-exact rule.
 *
 * Deliberately narrow so the credit errs toward honesty: a missing
 * `pr.diff`, an empty or absent payload (the body truncation cut the diff
 * section, or no corpus was assembled) credits nothing. The payload — not
 * the rendered corpus document — is the only thing searched, because
 * sections assembled before the diff (changed manifests) are
 * repository-controlled and can forge a `# PR Diff` heading
 * with a planted copy of any file's diff; trusting rendered headings would
 * let untrusted content erase a coverage gap (#252 trust-boundary class).
 * Chunk boundaries anchor at real `diff --git` line starts in both the raw
 * diff and the payload, so a planted mid-line header cannot forge a chunk
 * either.
 */
export function corpusDiffCoveredFiles(
  corpusDiffPayload: string,
  rawDiff: string | null,
  changedFiles: readonly string[],
): Set<string> {
  const covered = new Set<string>();
  if (rawDiff === null || rawDiff === "" || corpusDiffPayload === "") return covered;
  const chunks = rawDiffChunks(rawDiff);
  for (const path of changedFiles) {
    const chunk = chunks.get(path);
    if (chunk !== undefined && chunk !== "" && corpusDiffPayload.includes(chunk)) covered.add(path);
  }
  return covered;
}

/** The path arg of the workspace-content tools that address one file. */
const FILE_READ_TOOLS = new Set(["read_file", "git_blame"]);

/** git_grep match lines are `path:lineno:content`; a path may itself
 * contain a colon, so the line number anchor is matched instead. */
const GREP_MATCH_LINE = /^(.+?):[0-9]+:/;

function pathsTouchedByLoop(outcome: LoopOutcome): Set<string> {
  return readPathsFromToolLog(
    outcome.executed.map((call) => ({ tool: call.tool, args: call.args })),
    outcome.executed.map((call) => call.result),
  );
}

/**
 * The read-receipt rules over one executed-call log — the SAME narrow
 * definition of "read" the module header pins (`read_file` and `git_blame`
 * by exact path, `git_grep` when the file is matched directly), applied to
 * the persisted shape the harness result carries (`tool_calls` entries with
 * their `tool`/`args`, index-aligned with the `tool_results` entries whose
 * `status` is the executor's structural vocabulary). The #1577 risk-evidence
 * receipt in the engine reads the run's own log through this ONE
 * implementation, so the in-process fold and the persisted artifact can
 * never drift apart on what a read is.
 *
 * Tolerant of shape drift (a non-object entry, a missing result): the call
 * falls back to its own `status` field, and a result without matches simply
 * contributes no grep credit. Never throws.
 */
export function readPathsFromToolLog(calls: readonly unknown[], results: readonly unknown[]): Set<string> {
  const touched = new Set<string>();
  for (let index = 0; index < calls.length; index++) {
    const call = calls[index];
    if (call === null || typeof call !== "object" || Array.isArray(call)) continue;
    const record = call as Record<string, unknown>;
    const tool = typeof record.tool === "string" ? record.tool : "";
    const args = record.args;
    const path = args !== null && typeof args === "object" && !Array.isArray(args)
      ? normalizeRelPath((args as Record<string, unknown>).path)
      : "";
    const result = results[index];
    const ok = result !== null && typeof result === "object" && !Array.isArray(result)
      ? (result as Record<string, unknown>).status === "ok"
      : record.status === "ok";
    if (!ok) continue;
    if (FILE_READ_TOOLS.has(tool) && path !== "") {
      touched.add(path);
      continue;
    }
    if (tool === "git_grep") {
      // A grep scoped to the file itself reads its matching lines; a
      // directory-scoped grep does not mark its subtree covered.
      if (path !== "") touched.add(path);
      const inner = result !== null && typeof result === "object"
        ? (result as Record<string, unknown>).result
        : undefined;
      const matches = inner !== null && typeof inner === "object"
        ? (inner as Record<string, unknown>).matches
        : undefined;
      if (Array.isArray(matches)) {
        for (const line of matches) {
          if (typeof line !== "string") continue;
          const match = GREP_MATCH_LINE.exec(line);
          if (match) {
            const matched = normalizeRelPath(match[1]);
            if (matched !== "") touched.add(matched);
          }
        }
      }
    }
  }
  return touched;
}

/**
 * Fold the loop's call log against the changed-file manifest and the
 * specialist leads. Returns null unless the loop stopped on a budget AND
 * something was left unread/unresolved — a budget stop that left no
 * observable gap is complete coverage, and claiming otherwise would be its
 * own dishonesty.
 */
export function computePartialCoverage(
  outcome: LoopOutcome,
  inputs: {
    changedFiles: string[];
    leads: CoverageLeadRef[];
    /** #921: files whose complete diff is already in the assembled review
     * corpus (see corpusDiffCoveredFiles). Covered without a tool read; an
     * absent set means no corpus credit, which errs toward listing files. */
    corpusDiffCoveredFiles?: ReadonlySet<string>;
  },
): PartialCoverage | null {
  if (!isIncompleteInvestigationStopReason(outcome.stopReason)) return null;
  return coverageGaps(outcome, inputs);
}

export function coverageGaps(
  outcome: LoopOutcome,
  inputs: { changedFiles: string[]; leads: CoverageLeadRef[]; corpusDiffCoveredFiles?: ReadonlySet<string> },
): PartialCoverage | null {
  const touched = pathsTouchedByLoop(outcome);
  const corpus = inputs.corpusDiffCoveredFiles ?? new Set<string>();
  const unreadFiles = inputs.changedFiles.filter((path) => !touched.has(path) && !corpus.has(path));
  const unresolvedLeads = inputs.leads.filter(
    (lead) => lead.file !== null && !touched.has(lead.file) && !corpus.has(lead.file),
  );
  if (unreadFiles.length === 0 && unresolvedLeads.length === 0) return null;
  return {
    stop_reason: outcome.stopReason,
    changed_files_total: inputs.changedFiles.length,
    unread_files: unreadFiles,
    leads_total: inputs.leads.length,
    unresolved_leads: unresolvedLeads,
  };
}
