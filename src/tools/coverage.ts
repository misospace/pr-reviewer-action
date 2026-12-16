/**
 * The partial-coverage artifact surface of the review run (#810/#921).
 *
 * The coverage FOLD itself was retired with the native tool loop; what
 * remains is what the publisher, the engine, and the evidence enforcement
 * still read:
 *
 * - `PartialCoverage` — the persisted `partial_coverage` gap record
 *   (snake_case: it rides the harness JSON artifact and the publish input
 *   verbatim), `renderCoverageGapLines` (the ONE renderer for the published
 *   notice and the closing verdict context, #1636), and
 *   `isUnusableExecutionStopReason` (which stops disclose a gap instead of
 *   failing closed, #1636).
 * - `corpusDiffCoveredFiles` (#921) — a changed file whose complete,
 *   untruncated diff is already in the assembled review corpus needs no tool
 *   read. The rule verifies assembler-owned structure, never rendered corpus
 *   text: the assembler certifies the diff-section bytes it retained
 *   (`corpusDiffPayload` in corpus/assemble.ts, persisted as
 *   `pr.diff(.smart).corpus-section.txt`), and the file's full per-file
 *   chunk from the RAW `pr.diff` must appear byte-exact inside that payload.
 *   A truncated or omitted diff never earns the credit. (The certified-payload
 *   producer was retired with the corpus assembler; the rule itself stays for
 *   the persisted-artifact readers.) Repository-controlled
 *   sections can forge a `# PR Diff` heading with a planted copy of any
 *   file's diff, so only the certified payload is searched (#252
 *   trust-boundary class).
 *
 * The budget-stop wire vocabulary of the retired loop stays because
 * persisted artifacts still carry those stop reasons.
 */

import { escapeCodeSpan } from "../context/fence.js";
import { splitChunks } from "../corpus/diff-priority.js";

/** The retired native loop's budget-stop wire vocabulary (#810/#1464).
 * Persisted artifacts still carry these stop reasons, so artifact readers
 * keep classifying them even though no live loop emits them. */
const BUDGET_STOP_WIRE_REASONS: ReadonlySet<string> = new Set([
  "tool-call-budget-exhausted", "max-rounds", "wall-clock-exceeded",
]);

/** The loop stopped on one of its budgets rather than by choice or failure. */
function isBudgetStopReason(stopReason: string): boolean {
  return BUDGET_STOP_WIRE_REASONS.has(stopReason);
}

/** The gap record `resolvePartialCoverage` synthesizes when the loop ran but
 * its artifact cannot be read back. */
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
  return !isBudgetStopReason(stopReason) && stopReason !== "wall-clock-verdict-reserve";
}

/** One specialist lead, identified by role plus its own fields. */
export interface CoverageLeadRef {
  role: string;
  file: string | null;
  /** Bounded single-line message excerpt that disambiguates same-file leads. */
  excerpt: string;
}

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

