import type { DeclaredMaterialUnknown, NormalizedFinding, NormalizedHumanReviewDisposition, NormalizedRequiredCheckDisposition, NormalizedThreadDisposition, ParsedReviewVerdict, RequiredCheckDispositionDrop, RequiredCheckDispositionDropReason, RequiredCheckDispositionReceipt, RequiredCheckStatus, ReviewTriageDecision, VerdictValue } from "./types.js";
import { parseCitationLocation } from "../enforcement/citations.js";
import { resolveReviewTriageDecision } from "./triage.js";
import { normalizeDependencyCoverage } from "./dependency-coverage.js";
import { VerdictParseFailure } from "./types.js";
import { containsKnownSecret, maskDiagnostic } from "../context/redact.js";
import { pyCodepointSlice } from "../platform/py.js";
import { stripRevealedCapNoteTails } from "../confidence/result.js";

/**
 * Port of pr_reviewer/response_parser.py: tolerant model-output parsing and
 * strict verdict validation. Error messages match the v2 strings byte for
 * byte; `tests-v3/verdict.test.ts` pins the error categories derived from them.
 */

const APPROVE_VERDICTS = new Set(["approve", "approved", "approval", "lgtm"]);
const REQUEST_CHANGES_VERDICTS = new Set([
  "request_changes", "request_change", "requestchanges",
  "changes_requested", "change_requested", "needs_changes",
  "needs_change", "reject", "rejected",
]);
// #1973: the abstention choice. A reviewer that cannot certify states it
// here rather than approving while declaring an unknown; the aliases are the
// prose words a model reaches for, and an unrecognized value still fails
// closed to a parse error (never silently coerced to a clean verdict).
const INCOMPLETE_VERDICTS = new Set([
  "incomplete", "abstain", "abstained", "abstention",
  "cannot_certify", "need_more_information", "need_more_info",
  "insufficient_information", "insufficient_evidence",
]);

const SEVERITY_ALIASES: Readonly<Record<string, NormalizedFinding["severity"]>> = {
  blocker: "blocker", critical: "blocker",
  major: "major", high: "major", error: "major",
  minor: "minor", medium: "minor", low: "minor", warning: "minor",
  info: "info", note: "info", nit: "info", suggestion: "info",
};

const FINDING_CATEGORIES = new Set(["bug", "security", "performance", "style", "docs", "tests", "question", "other", "verification"]);

const MAX_FINDINGS = 50;
const MAX_FINDING_MESSAGE_CHARS = 2000;

// #762: optional actionable finding fields. Neither carries verdict
// authority; the caps bound one model answer. The prompt control regex is
// the C0 range minus \n and \t.
const MAX_FINDING_SUGGESTION_CHARS = 4000;
const MAX_FINDING_AGENT_PROMPT_CHARS = 1200;
const FINDING_AGENT_PROMPT_CONTROL = /[\u0000-\u0008\u000B-\u001F]/g;

// #721: bounded reviewer-request reason. Control chars (everything at or
// below SPACE plus DEL) collapse to one space so the reason can never break
// single-line consumers; the cap bounds one model answer. Byte-identical to
// pr_reviewer/response_parser.py's _SMART_REVIEW_REASON_CONTROL_RE +
// _MAX_SMART_REVIEW_REASON_CHARS.
const MAX_SMART_REVIEW_REASON_CHARS = 400;
const SMART_REVIEW_REASON_CONTROL = /[\u0000-\u0020\u007f]+/g;

// #750: bounded required-check dispositions. The same control-char collapse
// applies to check identities and rationales; the caps bound one model
// answer. Byte-identical to pr_reviewer/response_parser.py's
// _MAX_REQUIRED_CHECK_CHARS / _MAX_RATIONALE_CHARS and the shared control RE.
const MAX_REQUIRED_CHECKS = 50;
const MAX_REQUIRED_CHECK_CHARS = 400;
const MAX_RATIONALE_CHARS = 500;

// #750 + #1381: bounded required-check dispositions. `unmet` is a
// confirmed negative — the check was performed and the requirement is NOT
// satisfied — and `failed` is accepted as a prose alias folding to it (the
// thread-disposition alias pattern). Both always need a grounded rationale,
// exactly like `not_applicable`.
const REQUIRED_CHECK_STATUS_ALIASES: Readonly<Record<string, RequiredCheckStatus>> = Object.freeze({
  satisfied: "satisfied",
  not_applicable: "not_applicable",
  unresolved: "unresolved",
  unmet: "unmet",
  failed: "unmet",
});
const THREAD_DISPOSITION_ALIASES: Readonly<Record<string, NormalizedThreadDisposition["disposition"]>> = Object.freeze({
  fixed: "fixed",
  resolved: "fixed",
  addressed: "fixed",
  open: "open",
  still_open: "open",
  "still-open": "open",
  unresolved: "open",
  disputed: "disputed",
  disagree: "disputed",
  rejected: "disputed",
  withdrawn: "withdrawn",
  answered: "withdrawn",
});
const MAX_THREAD_DISPOSITIONS = 100;
const MAX_THREAD_ID_CHARS = 200;
const MAX_THREAD_EVIDENCE_CHARS = 1000;

// Human-review-request dispositions: no alias table — only the two literal
// words survive; anything else is `invalid`.
const HUMAN_REVIEW_DISPOSITION_VALUES = new Set<string>(["addressed", "not_addressed"]);
const MAX_HUMAN_REVIEW_DISPOSITIONS = 100;
const MAX_HUMAN_REVIEW_ID_CHARS = 200;
const MAX_HUMAN_REVIEW_EVIDENCE_CHARS = 1000;

/**
 * #750: normalize the model's structured required-check dispositions.
 * Tri-state with key presence: callers distinguish true absence (the legacy
 * coexistence path) from an explicitly emitted null/invalid type
 * (conservatively structured-incomplete, never the fallback).
 *
 * Entries are preserved, never silently collapsed. An entry that cannot be
 * attributed to any check identity (non-object, non-string/empty/oversized
 * check text) is dropped; an attributable but malformed one — unknown
 * status prose alias, `not_applicable` or `unmet` (alias `failed`, which
 * folds to `unmet`) without a usable rationale — is preserved as
 * `{check, status: "invalid", rationale: null}` so the deterministic
 * coverage evaluation invalidates the check (the same fail-conservative
 * precedent as requirement_coverage normalizing unusable claims to
 * `unknown`). Dropping a malformed duplicate must never turn a
 * valid+malformed double answer into a single valid disposition.
 *
 * #1627: every drop is recorded — content-free, bounded — in the returned
 * receipt, and `capReached` is set only when the MAX_REQUIRED_CHECKS
 * truncation actually left entries unprocessed. A preserved `invalid`
 * entry is NOT a drop. Normalization itself is byte-identical to the
 * pre-#1627 behavior: duplicates are still preserved, and the receipt
 * never changes what the dispositions array contains.
 */
function normalizeRequiredCheckDispositions(
  value: unknown,
  present: boolean,
): {
  present: boolean;
  dispositions: NormalizedRequiredCheckDisposition[] | null;
  receipt: RequiredCheckDispositionReceipt | null;
} {
  if (!present) return { present: false, dispositions: null, receipt: null };
  if (!Array.isArray(value)) return { present: true, dispositions: null, receipt: null };
  const dispositions: NormalizedRequiredCheckDisposition[] = [];
  const dropped: RequiredCheckDispositionDrop[] = [];
  let capReached = false;
  // #1627: the receipt list is bounded by the same ceiling as the
  // dispositions array — a pathological answer cannot grow it without
  // bound. Beyond the cap the drop is still a drop, just unrecorded.
  const recordDrop = (reason: RequiredCheckDispositionDropReason): void => {
    if (dropped.length < MAX_REQUIRED_CHECKS) dropped.push({ reason });
  };
  for (let index = 0; index < value.length; index++) {
    const item = value[index];
    if (!isRecord(item)) {
      recordDrop("non-object-entry");
      continue;
    }

    const rawCheck = item.check;
    if (typeof rawCheck !== "string") {
      recordDrop("unattributable-check");
      continue;
    }
    const check = rawCheck.replace(SMART_REVIEW_REASON_CONTROL, " ").trim();
    if (check === "" || check.length > MAX_REQUIRED_CHECK_CHARS) {
      recordDrop("unattributable-check");
      continue;
    }

    const rawStatus = typeof item.status === "string" ? item.status.trim().toLowerCase() : "";
    const status = REQUIRED_CHECK_STATUS_ALIASES[rawStatus];
    if (status === undefined) {
      dispositions.push({ check, status: "invalid", rationale: null });
      if (dispositions.length >= MAX_REQUIRED_CHECKS) {
        capReached = index < value.length - 1;
        break;
      }
      continue;
    }

    let rationale: string | null = null;
    if (typeof item.rationale === "string") {
      rationale = item.rationale.replace(SMART_REVIEW_REASON_CONTROL, " ").trim().slice(0, MAX_RATIONALE_CHARS) || null;
    }
    if ((status === "not_applicable" || status === "unmet") && rationale === null) {
      dispositions.push({ check, status: "invalid", rationale: null });
      if (dispositions.length >= MAX_REQUIRED_CHECKS) {
        capReached = index < value.length - 1;
        break;
      }
      continue;
    }

    dispositions.push({ check, status, rationale });
    if (dispositions.length >= MAX_REQUIRED_CHECKS) {
      capReached = index < value.length - 1;
      break;
    }
  }
  const receipt = dropped.length > 0 || capReached ? { dropped, capReached } : null;
  return { present: true, dispositions, receipt };
}

/** #1835: bounds for the declared materially-relevant unresolved questions.
 * The subject cap matches the disposition evidence seam's own subject bound,
 * so a normalized subject never needs re-bounding downstream. */
const MAX_MATERIAL_UNKNOWNS = 8;
const MAX_MATERIAL_UNKNOWN_CHARS = 200;
/** The fail-closed subject for a declaration the run cannot read. */
const MATERIAL_UNKNOWNS_UNUSABLE = "material_unknowns present but unusable";

/**
 * #1835: normalize the model's declared materially-relevant unresolved
 * questions (the structured counterpart of the Unknowns or Needs
 * Verification section). Key-absence is "no declaration"; an explicit null
 * or empty array is a clean "none". A present but unusable serialization —
 * a non-array, or a non-empty array from which no usable subject survives —
 * fails CLOSED to the one generic bounded subject, following the
 * present-but-malformed-is-structured-incomplete precedent of
 * `required_check_dispositions`: a declaration the run cannot read must
 * still withhold certification, never read as "no unknowns".
 *
 * A usable entry carries `subject` plus the optional `affects` association —
 * the reviewer's own answer to WHICH finding the question undermines, a
 * repository-relative citation parsed by the one canonical grammar. A
 * malformed `affects` drops only the association (the withholding survives;
 * a citation that parses as nothing can never be allowed to accidentally
 * match a finding), never the subject. Bare-string entries are tolerated as
 * subject-only declarations (prompt-only models), never rejected: the
 * material unknown is the reviewer's judgment, not the link's.
 */
function normalizeMaterialUnknowns(
  value: unknown,
  present: boolean,
): { present: boolean; unknowns: DeclaredMaterialUnknown[] } {
  if (!present) return { present: false, unknowns: [] };
  if (value === null) return { present: true, unknowns: [] };
  if (!Array.isArray(value)) {
    return { present: true, unknowns: [{ subject: MATERIAL_UNKNOWNS_UNUSABLE, affects: null }] };
  }
  const unknowns: DeclaredMaterialUnknown[] = [];
  for (const item of value) {
    const rawSubject = typeof item === "string"
      ? item
      : isRecord(item) && typeof item.subject === "string" ? item.subject : undefined;
    if (typeof rawSubject !== "string") continue;
    const subject = rawSubject.replace(SMART_REVIEW_REASON_CONTROL, " ").trim().slice(0, MAX_MATERIAL_UNKNOWN_CHARS);
    if (subject === "") continue;
    let affects: string | null = null;
    if (isRecord(item) && typeof item.affects === "string") {
      const cleaned = item.affects.replace(SMART_REVIEW_REASON_CONTROL, " ").trim();
      affects = cleaned !== "" && cleaned.length <= MAX_MATERIAL_UNKNOWN_CHARS && parseCitationLocation(cleaned) !== null
        ? cleaned
        : null;
    }
    unknowns.push({ subject, affects });
    if (unknowns.length >= MAX_MATERIAL_UNKNOWNS) break;
  }
  if (value.length > 0 && unknowns.length === 0) {
    return { present: true, unknowns: [{ subject: MATERIAL_UNKNOWNS_UNUSABLE, affects: null }] };
  }
  return { present: true, unknowns };
}

function codepointLength(text: string): number {
  return Array.from(text).length;
}

/** #766: port of `_normalize_thread_dispositions` — tri-state by key
 * presence, entries without a usable thread id dropped, unknown
 * disposition words preserved as `invalid`. */
function normalizeThreadDispositions(
  value: unknown,
  present: boolean,
): { present: boolean; dispositions: NormalizedThreadDisposition[] | null } {
  if (!present) return { present: false, dispositions: null };
  if (!Array.isArray(value)) return { present: true, dispositions: null };
  const dispositions: NormalizedThreadDisposition[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const rawId = item.thread_id;
    if (typeof rawId !== "string") continue;
    const threadId = rawId.replace(SMART_REVIEW_REASON_CONTROL, " ").trim();
    if (threadId === "" || codepointLength(threadId) > MAX_THREAD_ID_CHARS) continue;
    const key = typeof item.disposition === "string" ? item.disposition.trim().toLowerCase() : "";
    const disposition = THREAD_DISPOSITION_ALIASES[key] ?? "invalid";
    let evidence: string | null = null;
    if (typeof item.evidence === "string") {
      evidence = pyCodepointSlice(item.evidence.replace(SMART_REVIEW_REASON_CONTROL, " ").trim(), MAX_THREAD_EVIDENCE_CHARS) || null;
    }
    dispositions.push({ threadId, disposition, evidence });
    if (dispositions.length >= MAX_THREAD_DISPOSITIONS) break;
  }
  return { present: true, dispositions };
}

/** Port of `_normalize_human_review_dispositions` — tri-state by key
 * presence, entries without a usable review id dropped, unknown
 * disposition words preserved as `invalid`. No alias table: only the two
 * literal words survive. */
function normalizeHumanReviewDispositions(
  value: unknown,
  present: boolean,
): { present: boolean; dispositions: NormalizedHumanReviewDisposition[] | null } {
  if (!present) return { present: false, dispositions: null };
  if (!Array.isArray(value)) return { present: true, dispositions: null };
  const dispositions: NormalizedHumanReviewDisposition[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const rawId = item.review_id;
    if (typeof rawId !== "string") continue;
    const reviewId = rawId.replace(SMART_REVIEW_REASON_CONTROL, " ").trim();
    if (reviewId === "" || codepointLength(reviewId) > MAX_HUMAN_REVIEW_ID_CHARS) continue;
    const key = typeof item.disposition === "string" ? item.disposition.trim().toLowerCase() : "";
    const disposition = HUMAN_REVIEW_DISPOSITION_VALUES.has(key)
      ? (key as NormalizedHumanReviewDisposition["disposition"])
      : "invalid";
    let evidence: string | null = null;
    if (typeof item.evidence === "string") {
      evidence = pyCodepointSlice(item.evidence.replace(SMART_REVIEW_REASON_CONTROL, " ").trim(), MAX_HUMAN_REVIEW_EVIDENCE_CHARS) || null;
    }
    dispositions.push({ reviewId, disposition, evidence });
    if (dispositions.length >= MAX_HUMAN_REVIEW_DISPOSITIONS) break;
  }
  return { present: true, dispositions };
}

/**
 * #721: normalize the reviewer's structured smart-review request.
 * `smart_review_requested` is true only for the JSON boolean `true`; every
 * other value (absent, false, `"true"`, 1, null) is malformed or absent and
 * is coerced to false — malformed output is never an escalation request.
 * The reason is kept only for a genuine request and only as a bounded,
 * control-char-free single-line string; otherwise null.
 */
function normalizeSmartReviewRequest(parsed: Record<string, unknown>): {
  requested: boolean;
  reason: string | null;
} {
  const requested = parsed.smart_review_requested === true;
  let reason: string | null = null;
  if (requested && typeof parsed.smart_review_reason === "string") {
    reason =
      parsed.smart_review_reason
        .replace(SMART_REVIEW_REASON_CONTROL, " ")
        .trim()
        .slice(0, MAX_SMART_REVIEW_REASON_CHARS) || null;
  }
  return { requested, reason };
}

/**
 * #1003: normalize the opt-in human-review triage answer. Exact-literal match
 * only; every other shape (absent, null, non-string, a near-miss like
 * "required " or "Required", an unknown word) is uncertainty and becomes
 * `unknown` — triage must never read a malformed answer as "not required",
 * which would turn a parser failure into a silent pass. An unsubstantiated
 * `not_required` (no usable reason) fails closed to `unknown` too, so the
 * positive claim can never rest on a parser gap. The reason is kept as a
 * bounded, control-char-free single line ("" when absent or blank).
 *
 * #1269: the triage reason NEVER carries an action-owned cap note (only the
 * confidence reason does), so the confidence module's reveal strip runs
 * UNCONDITIONALLY here — a stored reason never ends in a model-authored
 * `[deterministic cap: …]` look-alike, complete or cut into an unterminated
 * fragment by this bound. The strip feeds decision resolution, so a
 * `not_required` substantiated only by a look-alike note fails closed.
 */
function normalizeReviewTriage(parsed: Record<string, unknown>): {
  decision: ReviewTriageDecision;
  reason: string;
} {
  const reason = typeof parsed.review_triage_reason === "string"
    ? stripRevealedCapNoteTails(parsed.review_triage_reason.replace(SMART_REVIEW_REASON_CONTROL, " ").trim().slice(0, MAX_REVIEW_TRIAGE_REASON_CHARS))
    : "";
  const decision = resolveReviewTriageDecision(parsed.review_triage_decision, reason);
  return { decision, reason };
}

/**
 * #1005: normalize the model's `review_triage_targets` — the logical routing
 * target IDs it selected. The model can only ever name a LOGICAL id here; the
 * deterministic resolver validates every id against trusted configuration
 * before any reviewer request, so this pass only bounds and cleans the list:
 * non-arrays become `[]`, non-string entries are dropped, each id is
 * control-char-collapsed and trimmed (lowercased for comparison), empty or
 * oversized ids are dropped, duplicates collapse, and the list is capped.
 * It never interprets an id as a concrete GitHub identity.
 */
function normalizeReviewTriageTargets(parsed: Record<string, unknown>): string[] {
  const raw = parsed.review_triage_targets;
  if (!Array.isArray(raw)) return [];
  const targets: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const target = item.replace(SMART_REVIEW_REASON_CONTROL, " ").trim().toLowerCase();
    if (target === "" || target.length > MAX_REVIEW_TRIAGE_TARGET_CHARS) continue;
    if (seen.has(target)) continue;
    seen.add(target);
    targets.push(target);
    if (targets.length >= MAX_REVIEW_TRIAGE_TARGETS) break;
  }
  return targets;
}

const TRUNCATION_REASONS = new Set(["length", "max_tokens", "max_output_tokens"]);

// #1003: the parser-side bound on the model-authored reason. The published
// surfaces render a shorter, 300-char cap (see src/publish/outputs.ts).
// Decision resolution — including the unsubstantiated-`not_required`
// fail-closed rule — lives in ./triage.ts, shared with every downstream
// boundary.
const MAX_REVIEW_TRIAGE_REASON_CHARS = 400;

// #1005: bounds on the model's logical routing-target selection. One model
// answer; a configured logical id is a short slug.
const MAX_REVIEW_TRIAGE_TARGETS = 32;
const MAX_REVIEW_TRIAGE_TARGET_CHARS = 64;

const TRUNC_SUFFIX = " (model output appears truncated at the token limit; increase ai_max_tokens)";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Python str() for the values that can reach a message (no repr quotes). */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "number") return String(value);
  return JSON.stringify(value);
}

/** Python-style repr() for the finish-reason values that can reach a message. */
function pyRepr(value: string | null): string {
  if (value === null) return "None";
  return `'${value}'`;
}

/** Python type() name for a decoded JSON value, for parse-failure messages. */
function pyTypeName(value: unknown): string {
  if (value === null || value === undefined) return "NoneType";
  if (Array.isArray(value)) return "list";
  if (typeof value === "string") return "str";
  if (typeof value === "boolean") return "bool";
  if (typeof value === "number") return Number.isInteger(value) ? "int" : "float";
  if (isRecord(value)) return "dict";
  return "object";
}

export function normalizeVerdict(value: unknown): VerdictValue | null {
  if (typeof value !== "string") return null;
  const collapsed = value.trim().toLowerCase().split(/\s+/).join("_").replaceAll("-", "_");
  if (APPROVE_VERDICTS.has(collapsed)) return "approve";
  if (REQUEST_CHANGES_VERDICTS.has(collapsed)) return "request_changes";
  if (INCOMPLETE_VERDICTS.has(collapsed)) return "incomplete";
  return null;
}

/** The content-extraction mirror of `parseVerdictResponseUnmasked`: the same
 * `extractContent` branch order, joined the same way, so the fail-closed gate
 * evaluates exactly the text the parse accepted (a string or content-part
 * array the parser would join). Metadata (`system_fingerprint`, `id`, `model`,
 * ...) is deliberately out of scope here — those surfaces are handled by the
 * response-side masking and the native-loop envelope projection. */
function contentHasKnownSecret(response: unknown, secrets: readonly (string | null | undefined)[]): boolean {
  if (secrets.length === 0 || !isRecord(response)) return false;
  const raw = extractContent(response);
  const text = Array.isArray(raw) ? raw.join("") : typeof raw === "string" ? raw : "";
  return containsKnownSecret(text, secrets);
}

/**
 * #1678 hardening: the bounded completion TEXT a verdict response carries,
 * in the same shape the verdict parser consumes it. The verdict-contract
 * correction turn echoes the invalid serialization back as an assistant
 * message so the model repairs the exact object it emitted; the echo is
 * length-capped because it rides a request, not an artifact.
 */
export function verdictCompletionText(response: unknown, maxChars = 8000): string {
  if (!isRecord(response)) return "";
  const raw = extractContent(response);
  const text = Array.isArray(raw) ? raw.join("") : typeof raw === "string" ? raw : "";
  return text.length > maxChars ? text.slice(0, maxChars) : text;
}

function extractContent(response: Record<string, unknown>): string | string[] | null {
  const choices = response.choices;
  if (Array.isArray(choices) && choices.length > 0) {
    const first = choices[0];
    const message = isRecord(first) && isRecord(first.message) ? first.message : {};
    const content = message.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      const parts: string[] = [];
      for (const item of content) {
        if (typeof item === "string") parts.push(item);
        else if (isRecord(item) && (item.type === undefined || item.type === null || item.type === "text")) {
          if (typeof item.text === "string") parts.push(item.text);
        }
      }
      return parts;
    }
    return content === undefined ? null : content as string | string[];
  }

  const content = response.content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (isRecord(item) && item.type === "text" && typeof item.text === "string") parts.push(item.text);
    }
    return parts.length > 0 ? parts : null;
  }
  if (typeof content === "string") return content;
  return null;
}

/** Remove surrounding triple-backtick fences if the text starts with one. */
function stripMarkdownCodeBlock(text: string): string {
  const stripped = text.trim();
  if (!stripped.startsWith("```")) return stripped;
  const lines = stripped.split("\n").map((line) => line.replace(/\r$/, ""));
  lines.shift(); // skip opening fence (with optional language tag)
  if (lines.length > 0 && lines[lines.length - 1]!.trim() === "```") lines.pop();
  return lines.join("\n").trim();
}

/** Escape literal newlines inside JSON string values (invalid control chars). */
function escapeRawNewlinesInStrings(text: string): string {
  let result = "";
  let inString = false;
  let escapeNext = false;
  for (const ch of text) {
    if (escapeNext) {
      result += ch;
      escapeNext = false;
      continue;
    }
    if (ch === "\\") {
      result += ch;
      escapeNext = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      result += ch;
      continue;
    }
    if (inString && ch === "\n") {
      result += "\\n";
      continue;
    }
    result += ch;
  }
  return result;
}

/**
 * Decode one JSON value starting exactly at `start` (the analog of
 * json.JSONDecoder.raw_decode on source[start:]). Returns the value and the
 * number of characters consumed, or null when no value decodes there.
 */
function decodeAt(source: string, start: number): { value: unknown; consumed: number } | null {
  const open = source[start];
  if (open !== "{" && open !== "[") return null;
  let depth = 0;
  let inString = false;
  let escapeNext = false;
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      if (escapeNext) escapeNext = false;
      else if (ch === "\\") escapeNext = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") {
      depth--;
      if (depth === 0) {
        const slice = source.slice(start, i + 1);
        try {
          return { value: JSON.parse(slice), consumed: i + 1 - start };
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/**
 * Collect every top-level JSON value in the text (advancing past each
 * decoded value so the interior of an array is never re-scanned), then prefer
 * the most verdict-like candidate: the last complete verdict dict (both
 * required keys), then the last partial draft, then the first dict, then the
 * first list.
 */
function scanJsonValues(text: string): unknown {
  const candidates: unknown[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch !== "{" && ch !== "[") {
      i++;
      continue;
    }
    const decoded = decodeAt(text, i);
    if (decoded === null) {
      i++;
      continue;
    }
    candidates.push(decoded.value);
    i += decoded.consumed;
  }
  if (candidates.length === 0) return null;
  const complete: Record<string, unknown>[] = [];
  const partial: Record<string, unknown>[] = [];
  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue;
    const hasVerdict = "verdict" in candidate;
    const hasMarkdown = "review_markdown" in candidate;
    if (hasVerdict && hasMarkdown) complete.push(candidate);
    else if (hasVerdict || hasMarkdown) partial.push(candidate);
  }
  if (complete.length > 0) return complete[complete.length - 1];
  if (partial.length > 0) return partial[partial.length - 1];
  for (const candidate of candidates) {
    if (isRecord(candidate)) return candidate;
  }
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate;
  }
  return null;
}

/** Double a backslash that starts no valid JSON escape inside a string
 * (port of `_escape_invalid_backslashes`): a model's `\\_` or `\\*` breaks
 * the outer object and the scanner would harvest nested findings instead. */
function escapeInvalidBackslashes(text: string): string {
  let result = "";
  let inString = false;
  let i = 0;
  const length = text.length;
  const isHex = (s: string): boolean => s.length === 4 && /^[0-9a-fA-F]{4}$/.test(s);
  while (i < length) {
    const ch = text[i]!;
    if (inString && ch === "\\") {
      const nxt = i + 1 < length ? text[i + 1]! : "";
      if (nxt && '"\\/bfnrt'.includes(nxt)) {
        result += ch + nxt;
        i += 2;
        continue;
      }
      if (nxt === "u" && isHex(text.slice(i + 2, i + 6))) {
        result += text.slice(i, i + 6);
        i += 6;
        continue;
      }
      result += "\\\\";
      i += 1;
      continue;
    }
    if (ch === '"') inString = !inString;
    result += ch;
    i += 1;
  }
  return result;
}

function isCompleteVerdict(value: unknown): boolean {
  return isRecord(value) && "verdict" in value && "review_markdown" in value;
}

function tryDecodeJson(text: string): unknown {
  // Each repair pass runs only when the previous one found no complete
  // verdict: a partial or nested candidate must not pre-empt a complete
  // object that a repair would recover.
  const first = scanJsonValues(text);
  if (isCompleteVerdict(first)) return first;
  const unwrapped = escapeRawNewlinesInStrings(text);
  const second = scanJsonValues(unwrapped);
  if (isCompleteVerdict(second)) return second;
  const third = scanJsonValues(escapeInvalidBackslashes(unwrapped));
  if (isCompleteVerdict(third)) return third;
  for (const candidate of [first, second, third]) {
    if (candidate !== null) return candidate;
  }
  return null;
}

function finishReasonOf(response: Record<string, unknown>): string | null {
  const choices = response.choices;
  if (Array.isArray(choices) && choices.length > 0 && isRecord(choices[0])) {
    const fr = choices[0].finish_reason;
    if (typeof fr === "string") return fr;
  }
  const sr = response.stop_reason;
  if (typeof sr === "string") return sr;
  return null;
}

function completionTokens(response: Record<string, unknown>): number | null {
  const usage = response.usage;
  if (!isRecord(usage)) return null;
  for (const key of ["completion_tokens", "output_tokens"]) {
    const value = usage[key];
    if (typeof value === "number" && Number.isInteger(value)) return value;
  }
  return null;
}

/**
 * A 200 reply whose body carries an error object (`{"error": ...}`, common
 * on OpenAI-compatible proxies and mid-stream SSE failures). Builds the raw,
 * unmasked message — `parseVerdictResponse`'s outer boundary masks every
 * `VerdictParseFailure` it throws (this one included) before it can reach a
 * caller, so there is no masking to do here.
 */
function surfaceStreamError(response: Record<string, unknown>): void {
  const err = response.error;
  if (!err) return;
  let msg: string;
  if (isRecord(err)) msg = typeof err.message === "string" && err.message !== "" ? err.message : JSON.stringify(err);
  else if (typeof err === "string") msg = err;
  else msg = JSON.stringify(err) ?? String(err);
  throw new VerdictParseFailure("endpoint_error", `Model endpoint returned an error: ${msg}`);
}

/** #762: normalize a finding's optional one-click `suggestion`. CRLF/CR
 * newlines are normalized first; then, when the whole value is wrapped in a
 * single fenced code block (first non-blank line opens a run of 3+ backticks
 * and the last non-blank line is a fence run), those fence lines are
 * dropped, info string on the opening line included. The value is kept only
 * if no line still begins with a run of 3+ backticks or 3+ tildes (a hostile
 * fence could close the publish boundary's own code fence), it is non-empty,
 * and it is within the cap — an over-cap value is rejected to absent, never
 * truncated. Never verdict authority. */
function normalizeFindingSuggestion(value: string): string | null {
  const normalized = value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  let first = -1;
  let last = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.trim() !== "") {
      first = i;
      break;
    }
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i]!.trim() !== "") {
      last = i;
      break;
    }
  }
  let candidate = normalized;
  if (first !== -1 && last > first && /^`{3,}/.test(lines[first]!.trim()) && /^`{3,}$/.test(lines[last]!.trim())) {
    candidate = lines
      .filter((line, index) => index !== first && index !== last)
      .join("\n")
      .trim();
  }
  if (candidate === "") return null;
  if (candidate.split("\n").some((line) => /^(`{3,}|~{3,})/.test(line.trim()))) return null;
  if (candidate.length > MAX_FINDING_SUGGESTION_CHARS) return null;
  return candidate;
}

const SEVERITY_RANK: Record<string, number> = { blocker: 0, major: 1, minor: 2, info: 3 };

function normalizeFindings(value: unknown): NormalizedFinding[] {
  if (!Array.isArray(value)) return [];
  const findings: NormalizedFinding[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;

    const message = item.message ?? item.summary ?? item.title;
    if (typeof message !== "string" || message.trim() === "") continue;
    const trimmedMessage = message.trim().slice(0, MAX_FINDING_MESSAGE_CHARS);

    let severity: NormalizedFinding["severity"] = "info";
    if (typeof item.severity === "string") {
      severity = SEVERITY_ALIASES[item.severity.trim().toLowerCase()] ?? "info";
    }

    let category = "other";
    if (typeof item.category === "string") {
      const candidate = item.category.trim().toLowerCase();
      if (FINDING_CATEGORIES.has(candidate)) category = candidate;
    }

    const rawFile = item.file ?? item.path;
    let file: string | null = null;
    if (typeof rawFile === "string") {
      let filePath = rawFile.trim();
      while (filePath.startsWith("./")) filePath = filePath.slice(2);
      file = filePath === "" ? null : filePath;
    }

    const rawLine = item.line;
    let line: number | null = null;
    if (typeof rawLine === "boolean") line = null;
    else if (typeof rawLine === "number") line = Number.isInteger(rawLine) && rawLine > 0 ? rawLine : null;
    else if (typeof rawLine === "string" && /^\d+$/.test(rawLine.trim())) {
      const parsedLine = Number.parseInt(rawLine.trim(), 10);
      line = parsedLine > 0 ? parsedLine : null;
    }

    const finding: NormalizedFinding = { severity, category, file, line, message: trimmedMessage };
    if (typeof item.preliminary_finding === "number" && Number.isInteger(item.preliminary_finding)) {
      finding.preliminaryFinding = item.preliminary_finding;
    }
    // #762: optional actionable fields. None of them carries verdict
    // authority; they are passed through untouched for the publish boundary
    // to validate and render.
    if (typeof item.end_line === "number" && Number.isInteger(item.end_line) && item.end_line >= 1) {
      finding.endLine = item.end_line;
    }
    if (typeof item.suggestion === "string") {
      const suggestion = normalizeFindingSuggestion(item.suggestion);
      if (suggestion !== null) finding.suggestion = suggestion;
    }
    if (typeof item.agent_prompt === "string") {
      const agentPrompt = item.agent_prompt.replace(FINDING_AGENT_PROMPT_CONTROL, "").trim();
      if (agentPrompt !== "" && agentPrompt.length <= MAX_FINDING_AGENT_PROMPT_CHARS) finding.agentPrompt = agentPrompt;
    }

    findings.push(finding);
    if (findings.length >= MAX_FINDINGS) break;
  }
  // Most decisive first (port of the v2 sort); Array.prototype.sort is stable,
  // so the model's own order survives within a severity.
  return findings.sort((a, b) => (SEVERITY_RANK[a.severity] ?? 3) - (SEVERITY_RANK[b.severity] ?? 3));
}


export interface ParsedResponse {
  verdict: ParsedReviewVerdict;
  /** Extra model keys passed through untouched (v2 behavior). */
  extra: Record<string, unknown>;
}

/**
 * Parse a raw model response (already deserialized JSON) into a validated
 * review verdict. Throws VerdictParseFailure on any validation failure, with
 * v2-identical messages — before masking (see `parseVerdictResponse` below,
 * the exported entry point, which is the ONE place every such message gets
 * masked before a caller ever sees it).
 */
function parseVerdictResponseUnmasked(response: unknown): ParsedReviewVerdict {
  if (!isRecord(response)) {
    throw new VerdictParseFailure("not_object", `Expected JSON object but got ${pyTypeName(response)}`);
  }
  surfaceStreamError(response);

  const raw = extractContent(response);
  const text = Array.isArray(raw)
    ? raw.join("").trim()
    : typeof raw === "string" ? raw.trim() : "";

  const stripped = stripMarkdownCodeBlock(text);
  let parsed: unknown = tryDecodeJson(stripped);

  // Wrap single-item lists: [{"verdict": ...}] → {"verdict": ...}
  if (Array.isArray(parsed) && parsed.length === 1 && isRecord(parsed[0])) parsed = parsed[0];

  const finish = finishReasonOf(response);
  const trunc = finish !== null && TRUNCATION_REASONS.has(finish) ? TRUNC_SUFFIX : "";

  // An empty body with zero completion tokens is the upstream accepting the
  // prompt and generating nothing — not a malformed answer. Distinct failure
  // kind so the caller skips retrying (v2 exit code 3).
  if (text === "" && completionTokens(response) === 0) {
    throw new VerdictParseFailure(
      "empty_completion",
      `Model returned an empty completion (0 completion tokens, finish_reason=${pyRepr(finish)}). Nothing to parse.`,
    );
  }

  if (!isRecord(parsed)) {
    throw new VerdictParseFailure("not_object", `Expected JSON object but got ${pyTypeName(parsed)}${trunc}`, { truncated: trunc !== "" });
  }

  if (!("verdict" in parsed)) {
    throw new VerdictParseFailure("missing_verdict_key", `Parsed JSON missing required key 'verdict'${trunc}`, { truncated: trunc !== "" });
  }
  if (!("review_markdown" in parsed)) {
    throw new VerdictParseFailure("missing_review_markdown_key", `Parsed JSON missing required key 'review_markdown'${trunc}`, { truncated: trunc !== "" });
  }

  const verdict = normalizeVerdict(parsed.verdict);
  if (verdict === null) {
    throw new VerdictParseFailure(
      "invalid_verdict",
      `Expected verdict to be 'approve', 'request_changes', or 'incomplete', got '${pyStr(parsed.verdict)}'`,
    );
  }

  const markdown = parsed.review_markdown;
  if (typeof markdown !== "string" || markdown.trim() === "") {
    throw new VerdictParseFailure("empty_markdown", `Parsed JSON has empty or missing 'review_markdown'${trunc}`, { truncated: trunc !== "" });
  }

  if (!markdown.includes("\n") && (markdown.match(/## /g)?.length ?? 0) >= 2) {
    throw new VerdictParseFailure(
      "flattened_markdown",
      "Parsed JSON 'review_markdown' appears flattened: contains multiple '## ' heading markers but no newlines. "
        + "This is a known artefact of grammar-constrained decoding under "
        + "ai_response_format: json_schema (e.g., Fireworks). Retry "
        + "with ai_response_format: json_object or increase "
        + `ai_max_tokens.${trunc}`,
    { truncated: trunc !== "" },
    );
  }

  const extra: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (
      key !== "verdict" && key !== "review_markdown" && key !== "findings"
      && key !== "requirement_coverage"
      && key !== "smart_review_requested" && key !== "smart_review_reason"
      // #1003: known structured fields, not model extras — a triage answer is
      // read by the parser (fail-closed), never passed through unparsed.
      && key !== "review_triage_decision" && key !== "review_triage_reason"
      && key !== "review_triage_targets"
      && key !== "required_check_dispositions"
      && key !== "thread_dispositions"
      && key !== "human_review_dispositions"
      // #1337: known structured field, not a model extra — the coverage
      // answer is read by the parser (fail-closed), never passed through
      // unparsed.
      && key !== "dependency_coverage"
      // #1835: known structured field, not a model extra — the declared
      // materially-relevant unresolved questions are read by the parser
      // (fail-closed), never passed through unparsed.
      && key !== "material_unknowns"
    ) {
      extra[key] = value;
    }
  }
  const smartRequest = normalizeSmartReviewRequest(parsed);
  const triage = normalizeReviewTriage(parsed);
  const dispositions = normalizeRequiredCheckDispositions(
    parsed.required_check_dispositions,
    "required_check_dispositions" in parsed,
  );
  const threadDispositions = normalizeThreadDispositions(
    parsed.thread_dispositions,
    "thread_dispositions" in parsed,
  );
  const humanReviewDispositions = normalizeHumanReviewDispositions(
    parsed.human_review_dispositions,
    "human_review_dispositions" in parsed,
  );
  // #1337: structured dependency-upgrade coverage accounting (fail-closed).
  const dependencyCoverage = normalizeDependencyCoverage(
    parsed.dependency_coverage,
    "dependency_coverage" in parsed,
  );
  // #1835: the declared materially-relevant unresolved questions (fail-closed).
  const materialUnknowns = normalizeMaterialUnknowns(
    parsed.material_unknowns,
    "material_unknowns" in parsed,
  );
  return {
    verdict,
    reviewMarkdown: markdown,
    findings: normalizeFindings(parsed.findings),
    requirementCoverage: parsed.requirement_coverage,
    requiredCheckDispositions: dispositions.dispositions,
    requiredCheckDispositionsEmitted: dispositions.present,
    // #1627: content-free drop receipt — absent (null) for a clean answer,
    // so nothing about the artifact changes for well-formed output.
    requiredCheckDispositionReceipt: dispositions.receipt,
    threadDispositions: threadDispositions.dispositions,
    threadDispositionsEmitted: threadDispositions.present,
    humanReviewDispositions: humanReviewDispositions.dispositions,
    humanReviewDispositionsEmitted: humanReviewDispositions.present,
    smartReviewRequested: smartRequest.requested,
    smartReviewReason: smartRequest.reason,
    reviewTriageDecision: triage.decision,
    reviewTriageReason: triage.reason,
    reviewTriageTargets: normalizeReviewTriageTargets(parsed),
    dependencyCoverage: dependencyCoverage.aspects,
    dependencyCoverageEmitted: dependencyCoverage.present,
    materialUnknowns: materialUnknowns.unknowns,
    materialUnknownsEmitted: materialUnknowns.present,
    extra,
  };
}

/**
 * Parse a raw model response (already deserialized JSON) into a validated
 * review verdict — the exported entry point, and the ONE masking boundary
 * for every failure kind `parseVerdictResponseUnmasked` can throw (#868):
 * an in-body error (`endpoint_error`), but just as much an `invalid_verdict`
 * ("got '<model-controlled value>'"), a flattened-markdown notice, or any
 * other kind whose v2-parity message embeds text the parser itself has no
 * control over. `secrets` (the operator-configured model API key(s) for
 * this call, if known to the caller) is masked into the message via
 * `maskDiagnostic` — `kind`/`truncated` (and the `emptyCompletion` it
 * derives) are preserved so every caller's failure-kind branching is
 * unaffected. Callers with no key in scope may omit `secrets`; the
 * v2-identical message text is untouched in that case.
 */
export function parseVerdictResponse(response: unknown, secrets: readonly (string | null | undefined)[] = []): ParsedReviewVerdict {
  try {
    const parsed = parseVerdictResponseUnmasked(response);
    // #1094 review round 3 (blocker): the completion CONTENT is the one
    // provider-controlled field that reaches the published artifacts verbatim
    // (`ai-output.json`'s review_markdown/findings, the native-loop
    // `ai-response.<tier>.json` envelope content, specialist lead prose). A
    // gateway that has access to the configured header can echo its VALUE into
    // that content instead of metadata — no envelope projection or masking
    // boundary downstream can remove it without corrupting the verdict. So the
    // acceptance boundary itself FAILS CLOSED: a content that embeds a
    // configured secret is refused as a parse failure (retry budget applies;
    // on exhaustion the response artifact is replaced with the masked error
    // and nothing is published), never masked into a corrupted verdict and
    // never published. Same variant set as `maskKnownSecrets`, with the
    // documented content-gate length floor (`MIN_KNOWN_SECRET_CONTENT_LEN`)
    // — masking surfaces keep the any-length rule, so a short configured key
    // is still scrubbed from every non-content surface, while content is
    // never refused over prose-indistinguishable values. The thrown message is
    // static prose — it names no secret and no header — and `maskDiagnostic`
    // in the catch below masks it again anyway.
    if (contentHasKnownSecret(response, secrets)) {
      throw new VerdictParseFailure(
        "known_secret_in_content",
        "Model completion content embeds a configured credential; the response is refused rather than published.",
      );
    }
    return parsed;
  } catch (error) {
    if (error instanceof VerdictParseFailure) {
      throw new VerdictParseFailure(error.kind, maskDiagnostic(error.message, secrets), { truncated: error.truncated });
    }
    throw error;
  }
}
