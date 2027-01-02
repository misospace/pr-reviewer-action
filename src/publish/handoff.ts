/**
 * The published remediation handoff (`review-handoff/v1`) — #1518.
 *
 * The `review-bundle/v1` document is the LOCAL machine surface: it rides the
 * `review-bundle` step output and a run-directory file, so only a workflow
 * inside the same run can read it. An external controller that wants to act
 * on a review needs a surface it can reach with ordinary pull-request reads.
 * This module is that surface: one compact, versioned JSON document that
 * rides the action-owned MANAGED body (the sticky comment or the native
 * review body) inside a fence-safe container. A consumer therefore needs
 * nothing but a comment or review read — no artifact download and no
 * forge-specific API.
 *
 * The serialization contract is forge-neutral: the container rides the body
 * every forge adapter already writes, so no new platform capability is
 * needed.
 *
 * Contract discipline mirrors `src/publish/bundle.ts`:
 * - a strict schema string that fails closed on parse;
 * - one line of JSON with a fixed key order and no `undefined` members;
 * - bounded-and-redacted construction (every text field passes `redactText`
 *   and a codepoint cap BEFORE serialization);
 * - the items are the FINAL post-enforcement findings, never raw model
 *   output;
 * - a byte bound checked on the exact serialized string, with omissions
 *   disclosed (`items_total` / `items_truncated`) rather than hidden;
 * - #1538: the two merge-gating id lists carry the same disclosure — the
 *   byte budget shortens them first, so each list carries its honest count
 *   and a truncation flag and a shortened list is never read as the whole
 *   set.
 *
 * Trust rules (why a consumer may believe the FIRST block it finds):
 * - the action renders the container into the marker preamble, which precedes
 *   every model-authored surface in the published body;
 * - the anchor is reserved against model markdown
 *   (`RESERVED_MARKER_PATTERNS` in `src/metadata/markers.ts`), so model prose
 *   can never emit it;
 * - `parseReviewHandoffBlock` therefore reads the FIRST anchored block only —
 *   a later model-authored copy can never be mistaken for the action's.
 */
import { redactText } from "../context/redact.js";
import { fenceDelimiterFor } from "../context/fence.js";
import { boundedIdList, boundedIdListWithTotal, sourceIdCount, MAX_ID_LIST_CHARS, MAX_ID_LIST_ENTRIES } from "../context/id-lists.js";
import { pyCodepointSlice } from "../platform/py.js";
import { findingIdentity, findingIdentityFromRecord } from "../outcomes/identity.js";
import { safePath } from "../findings/safe-path.js";
import { RESERVED_MARKER_PATTERNS, REVIEW_HANDOFF_ANCHOR } from "../metadata/markers.js";

/** The container anchor. It marks the START of the action-owned block and is
 * reserved against model-authored text on every published surface, so the
 * first occurrence in a published body is always the action's own. It lives
 * in the reserved-grammar home (`src/metadata/markers.ts`) because every
 * model-authored surface strips it from there. */
export { REVIEW_HANDOFF_ANCHOR };

/** The shared bounded id list (the neutral module owns the bound; the
 * publish layer re-exports it so its own callers keep one import site). */
export { boundedIdList, MAX_ID_LIST_CHARS, MAX_ID_LIST_ENTRIES };

/** The schema identifier. A consumer must refuse a document whose `schema`
 * is not byte-identical to this string (the ledger pattern, #1027). */
export const REVIEW_HANDOFF_SCHEMA = "review-handoff/v1";

/** Hard ceiling on the whole serialized document (UTF-8 bytes). The handoff
 * rides a public comment body, so it stays small enough to read and to
 * publish on every forge. */
export const REVIEW_HANDOFF_MAX_BYTES = 8192;

/** Items admitted before the `items_truncated` disclosure fires. */
export const REVIEW_HANDOFF_MAX_ITEMS = 25;

/** Per-field codepoint caps applied AFTER redaction. */
export const REVIEW_HANDOFF_MAX_MESSAGE_CHARS = 400;
/** The suggestion cap. A published replacement is NEVER truncated: a
 * replacement longer than this loses the suggestion and keeps the item, so
 * no consumer ever receives a syntactically invalid patch. */
export const REVIEW_HANDOFF_MAX_SUGGESTION_CHARS = 2000;
export const REVIEW_HANDOFF_MAX_AGENT_PROMPT_CHARS = 400;
export const REVIEW_HANDOFF_MAX_PATH_CHARS = 300;
export const REVIEW_HANDOFF_MAX_EVIDENCE_CHARS = 400;
export const REVIEW_HANDOFF_MAX_CATEGORY_CHARS = 64;
export const REVIEW_HANDOFF_MAX_TOKEN_CHARS = 200;

/** The two id lists are bounded independently of the items: each holds at
 * most this many ids, each id at most this many characters. The bound lives
 * in the neutral `src/context/id-lists.ts` module; these names are the
 * publish layer's aliases of it. */
export const REVIEW_HANDOFF_MAX_IDS = MAX_ID_LIST_ENTRIES;
export const REVIEW_HANDOFF_MAX_ID_CHARS = MAX_ID_LIST_CHARS;

/** The closed severity vocabulary. Anything else is reported as `info`
 * rather than smuggled into the closed set. */
const HANDOFF_SEVERITIES = ["blocker", "major", "minor", "info"] as const;

/**
 * Remove the action-owned marker grammar from text the handoff carries.
 *
 * The handoff's own anchor is action-owned state, and so is every other
 * reserved marker. A model-authored finding message must never be able to
 * carry a second copy of the handoff anchor into the published container: a
 * consumer that counts anchors, or that takes the last one, would then read
 * the wrong block. Only the marker grammar is removed — the text stays a
 * string and the finding is never dropped.
 */
function stripReservedMarkerGrammar(text: string): string {
  let stripped = text;
  for (const pattern of RESERVED_MARKER_PATTERNS) {
    pattern.lastIndex = 0;
    stripped = stripped.replace(pattern, "");
  }
  return stripped;
}

/** Every text field goes through this: the reserved marker grammar first (so
 * no action-owned marker can be forged into the container), then redaction
 * (a secret must not survive into a machine artifact), then the caller's
 * cap.
 */
export function boundedPublishedText(value: unknown, max: number): string {
  const text = typeof value === "string" ? value : value === undefined || value === null ? "" : String(value);
  return pyCodepointSlice(redactText(stripReservedMarkerGrammar(text)), max);
}

/** The codepoint length of a string (never the UTF-16 length: an astral
 * codepoint counts once, exactly like Python's `len`). */
function codepointLength(text: string): number {
  return Array.from(text).length;
}

/** The closed severity vocabulary, defaulting anything else (including
 * non-strings) to `info`. Shared by the new-item and carried-item
 * projections, which must normalize severity identically. */
function normalizeSeverity(value: unknown): string {
  return typeof value === "string" && (HANDOFF_SEVERITIES as readonly string[]).includes(value)
    ? value
    : "info";
}

/** A finite number truncated toward zero, or null for anything else.
 * Shared by every line-anchor coercion in the item projections. */
function finiteTrunc(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : null;
}

/** Drop one entry from the longer of the two id lists (requirements first
 * on a tie). Both byte-budget shrink loops use this exact rule. */
function dropOneFromLongerList(
  requirementIds: string[],
  checkIds: string[],
): [string[], string[]] {
  if (requirementIds.length >= checkIds.length && requirementIds.length > 0) {
    return [requirementIds.slice(0, -1), checkIds];
  }
  return [requirementIds, checkIds.slice(0, -1)];
}

/** Validate an optional non-negative-integer disclosure counter: absent
 * (`undefined`) and explicit `null` both mean unknown (`null`); any other
 * non-integer or negative value is invalid, reported as `undefined`. */
function optionalNonNegativeInt(
  value: unknown,
): number | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return value;
  }
  return undefined;
}

/** Validate an optional boolean disclosure counter: absent (`undefined`)
 * and explicit `null` both mean unknown (`null`); any other non-boolean
 * value is invalid, reported as `undefined`. */
function optionalBoolean(value: unknown): boolean | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value;
  return undefined;
}

/** Validate an optional derived-obligation state: absent (`undefined`) and
 * explicit `null` both mean unknown (`null`); a string outside the closed
 * vocabulary is invalid, reported as `undefined`. */
function optionalDerivedState(
  value: unknown,
): PublishedDerivedObligationState | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" && (DERIVED_OBLIGATION_STATES as readonly string[]).includes(value)) {
    return value as PublishedDerivedObligationState;
  }
  return undefined;
}

export interface ReviewHandoffItem {
  /** Stable cross-run identity (the #1027 finding identity digest) when the
   * record can prove one; null when it cannot. Never a positional index —
   * those drift between reruns. */
  id: string | null;
  severity: string;
  category: string;
  path: string | null;
  line: number | null;
  end_line?: number;
  message: string;
  /** Present ONLY when THIS run published that exact replacement as a
   * review comment (see `publishedPrescriptions`). */
  suggestion?: string;
  agent_prompt?: string;
  /** #2069: current-head recheck evidence inherited from carried record(s)
   * this item superseded, so dedup cannot drop the only copy of why the
   * blocker still applies. Absent when none of them carried evidence. */
  evidence?: string;
  /** #2069: identity and both anchors of each carried record this item
   * superseded, in carried-set order. The inherited `evidence` was grounded
   * at these records' current-head citations, which can differ from this
   * item's own anchor because #1027 identity is line-independent. */
  carried_from?: HandoffCarriedFrom[];
}

/** #2069: one carried record a deduplicated item supersedes, under the
 * `carried_items[]` anchor names: `path`/`line`/`end_line` are the record's
 * current-head recheck citation, `prior_path`/`prior_line` the original
 * thread anchor. */
export interface HandoffCarriedFrom {
  id: string;
  path: string | null;
  line: number | null;
  end_line?: number;
  prior_path: string | null;
  prior_line: number | null;
}

/** #2068: one carried prior finding as the engine artifact hands it over —
 * `path`/`line` are the CURRENT-HEAD citation, `priorPath`/`priorLine` the
 * original thread anchor. */
export interface CarriedPriorFindingInput {
  id: string;
  severity: string;
  category?: string;
  message: string;
  priorPath?: string;
  priorLine?: number;
  path: string;
  line: number;
  endLine?: number | null;
  evidence?: string;
}

/** #2068: one carried prior finding as published. `path`/`line` are the
 * current-head anchor; `prior_path`/`prior_line` the original thread anchor. */
export interface CarriedHandoffItem {
  id: string;
  severity: string;
  category: string;
  path: string | null;
  line: number | null;
  end_line?: number;
  message: string;
  evidence?: string;
  prior_path: string | null;
  prior_line: number | null;
}

/** #1521: the run's derived-obligation state (#1449's closed vocabulary).
 * `null` means the state is UNKNOWN — the feature was off, or the run could
 * not prove it. An unknown state is never read as `complete`, so the
 * disclosure stays conservative. Exported so the local bundle validates the
 * SAME vocabulary. */
export const DERIVED_OBLIGATION_STATES = ["complete", "unresolved", "unavailable"] as const;
export type PublishedDerivedObligationState = (typeof DERIVED_OBLIGATION_STATES)[number];

/** #1521: the derived-obligation state as published — the closed vocabulary
 * or null (unknown). Anything outside the vocabulary is unknown, never
 * `complete`. Exported so the local bundle publishes the SAME state. */
export function publishedDerivedObligationState(value: unknown): PublishedDerivedObligationState | null {
  return typeof value === "string" && (DERIVED_OBLIGATION_STATES as readonly string[]).includes(value)
    ? value as PublishedDerivedObligationState
    : null;
}

export interface ReviewHandoff {
  schema: typeof REVIEW_HANDOFF_SCHEMA;
  review_id: string;
  head_sha: string;
  verdict: string;
  review_result: string;
  required_checks: string;
  items: ReviewHandoffItem[];
  items_total: number;
  items_truncated: boolean;
  /** #2068: carried prior findings (current-head anchors), admitted before
   * `items`. Absent on pre-#2068 documents; parsed as `[]`. */
  carried_items: CarriedHandoffItem[];
  carried_items_total: number | null;
  carried_items_truncated: boolean | null;
  /** #2068: whether prior evidence was unavailable for the carried set, so
   * it cannot be read as a complete settlement of prior blockers. True when
   * the prior threads could not be listed in full, or when the reviewer's
   * recheck left a prior finding unresolved (a reviewer evidence gap, never
   * implementation work). `null` when the document discloses nothing
   * (pre-#2068, or no carried input was supplied). */
  carried_prior_evidence_unavailable: boolean | null;
  /** #2068: whether carried evidence was shortened (producer cap or shrink,
   * or a candidate over the evidence bound); `null` when unknown, never
   * read as `false`. Present in every built document. */
  carried_prior_evidence_truncated: boolean | null;
  unresolved_requirement_ids: string[];
  /** #1538: the number of merge-gating requirement ids this document could
   * carry BEFORE the byte budget shortened the list. `null` when the
   * document discloses no count (a handoff published before #1538): an
   * unknown count is never read as "the list is the whole set". */
  unresolved_requirement_ids_total: number | null;
  /** #1538: whether the byte budget dropped a requirement id. `false` means
   * the list is the whole set; `null` means the document discloses nothing
   * (a handoff published before #1538) and is never read as `false`. */
  unresolved_requirement_ids_truncated: boolean | null;
  unresolved_required_checks: string[];
  /** #1538: the same honest count for the required-check ids. */
  unresolved_required_checks_total: number | null;
  /** #1538: the same truncation flag for the required-check ids. */
  unresolved_required_checks_truncated: boolean | null;
  /** #1541: the number of DISTINCT merge-gating requirement ids the
   * deterministic enforcement pass produced, BEFORE the shared 20-entry id
   * cap shortened the list. A count larger than the listed length means the
   * shared cap dropped ids. `null` when the document discloses no count (a
   * handoff published before #1541): an unknown count is never read as zero
   * and never read as "the list is the whole set". */
  unresolved_requirement_ids_source_total: number | null;
  /** #1541: the same honest count for the required-check ids. */
  unresolved_required_checks_source_total: number | null;
  /** #1521: the run's derived-obligation state (#1449), null when unknown.
   * ALWAYS present, so the document's key set stays fixed. */
  derived_obligation_state: PublishedDerivedObligationState | null;
}

export interface ReviewHandoffInput {
  /** The run's own review id; it pairs with `headSha` to name THIS review
   * of THIS head across reruns. */
  reviewId?: string | undefined;
  headSha: string;
  verdict: string;
  reviewResult: string;
  /** #1596/#1656: the review's authoritative disposition — pre-#1656 the
   * publish-boundary `computeReviewDisposition` object, now the engine's
   * authoritative `FinalDisposition` (only `blockerProven` is read). When
   * it proves a blocking defect, the handoff's `verdict` and
   * `review_result` publish the AUTHORITATIVE semantics ("request_changes"
   * and "issues", the marker word both verdict policies give a proven
   * blocking defect), never the raw model verdict the native event
   * overrode: without this, the native review could publish
   * REQUEST_CHANGES while this document told a controller `approve`/`clean`.
   * Absent, or a disposition that proves no blocker, leaves both fields at
   * the run's own values — every other disposition kind is DERIVED from that
   * raw pair, so the pair already agrees with it. */
  disposition?: { blockerProven: boolean } | undefined;
  requiredChecks: string;
  /** The FINAL post-enforcement findings (the artifact's findings), never
   * raw model output. */
  findings: unknown;
  unresolvedRequirementIds?: readonly string[] | undefined;
  unresolvedRequiredChecks?: readonly string[] | undefined;
  /** #1521: the run's derived-obligation state ("complete" | "unresolved" |
   * "unavailable"). Anything else is published as null (unknown). */
  derivedObligationState?: string | undefined;
  /** #1541: the number of DISTINCT requirement ids the enforcement pass
   * produced before the shared id cap shortened the list. The producers
   * carry it here; without it the document discloses nothing about that
   * bound, and an absent count is unknown — never zero. */
  unresolvedRequirementIdsSourceTotal?: number | undefined;
  /** #1541: the same honest count for the required-check ids. */
  unresolvedRequiredChecksSourceTotal?: number | undefined;
  /** The replacements THIS run published as review comments, keyed by the
   * finding's stable identity digest. A suggestion rides an item only when
   * the action itself published that exact replacement, so the handoff can
   * never propose anything the action did not publish (a rejected or
   * unpublishable replacement never rides it). */
  publishedPrescriptions?: ReadonlyMap<string, string> | undefined;
  /** #2068: carried prior findings from the engine artifact. Absent means
   * unknown (no boundary decision), never an empty carried set. */
  carriedPriorFindings?: readonly CarriedPriorFindingInput[] | undefined;
  /** #2068: number of carried records the engine artifact held before its
   * 64 KiB bound dropped any; absent means unknown. Only read when
   * `carriedPriorFindings` is provided. */
  carriedPriorFindingsSourceTotal?: number | undefined;
  /** #2068: whether prior evidence was unavailable for the carried set:
   * the prior threads could not be listed in full, or a recheck left a
   * prior finding unresolved. Only read when `carriedPriorFindings` is
   * provided. */
  carriedPriorEvidenceUnavailable?: boolean | undefined;
  /** #2068: whether the producer shortened carried evidence. Only read
   * when `carriedPriorFindings` is provided; absent/non-boolean is unknown. */
  carriedPriorEvidenceTruncated?: boolean | undefined;
}

function findingsArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "string" && value !== "") {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * The suggestion this item may carry, or null when it may not.
 *
 * A suggestion rides the handoff ONLY when this run published that exact
 * replacement as a review comment: the published map is the proof. A
 * replacement the action suppressed (a trusted 👎, #762) or never published
 * (no anchor, no diff, a hostile replacement) has no entry, so it never
 * rides the handoff. The published replacement is never truncated: a
 * replacement longer than the suggestion cap loses the suggestion and keeps
 * the item, because a cut-off patch is worse than no patch.
 */
function publishedSuggestion(
  id: string | null,
  published: ReadonlyMap<string, string> | undefined,
): string | null {
  if (id === null || published === undefined) return null;
  const replacement = published.get(id);
  if (replacement === undefined) return null;
  const text = redactText(stripReservedMarkerGrammar(replacement));
  if (codepointLength(text) > REVIEW_HANDOFF_MAX_SUGGESTION_CHARS) return null;
  return text;
}

/** Project one final finding record into the handoff's normalized item. The
 * key order is fixed by construction (the optional members are spread in
 * place), and every text field is redacted and capped. */
function handoffItem(
  record: Record<string, unknown>,
  published: ReadonlyMap<string, string> | undefined,
): ReviewHandoffItem {
  const severity = normalizeSeverity(record.severity);
  // #1518: the path rides a PUBLIC document, so it must pass the same
  // `safePath` bar every other untrusted-path surface applies (#1163): an
  // absolute, traversing, or NUL-bearing path proves no anchor and is
  // dropped (`null`), never serialized.
  const path = safePath(record.file)
    ? boundedPublishedText(record.file, REVIEW_HANDOFF_MAX_PATH_CHARS)
    : null;
  const line = finiteTrunc(record.line);
  const endLine = finiteTrunc(record.end_line);
  const id = findingIdentityFromRecord(record);
  const suggestion = publishedSuggestion(id, published);
  const agentPrompt = typeof record.agent_prompt === "string" && record.agent_prompt !== ""
    ? boundedPublishedText(record.agent_prompt, REVIEW_HANDOFF_MAX_AGENT_PROMPT_CHARS)
    : null;
  return {
    id,
    severity,
    category: boundedPublishedText(record.category ?? "", REVIEW_HANDOFF_MAX_CATEGORY_CHARS),
    path,
    line,
    ...(endLine !== null ? { end_line: endLine } : {}),
    message: boundedPublishedText(record.message ?? "", REVIEW_HANDOFF_MAX_MESSAGE_CHARS),
    ...(suggestion !== null ? { suggestion } : {}),
    ...(agentPrompt !== null ? { agent_prompt: agentPrompt } : {}),
  };
}

/** #2068: project one carried prior finding. `path`/`line` keep the
 * current-head citation; `prior_path`/`prior_line` keep the original anchor,
 * failing closed to null when either proves no anchor. */
function carriedHandoffItem(input: CarriedPriorFindingInput): CarriedHandoffItem {
  const severity = normalizeSeverity(input.severity);
  const path = safePath(input.path)
    ? boundedPublishedText(input.path, REVIEW_HANDOFF_MAX_PATH_CHARS)
    : null;
  const line = finiteTrunc(input.line);
  const endLine = finiteTrunc(input.endLine);
  const priorPath = typeof input.priorPath === "string" && safePath(input.priorPath)
    ? boundedPublishedText(input.priorPath, REVIEW_HANDOFF_MAX_PATH_CHARS)
    : null;
  const priorLine = finiteTrunc(input.priorLine);
  return {
    id: boundedPublishedText(input.id, REVIEW_HANDOFF_MAX_TOKEN_CHARS),
    severity,
    category: boundedPublishedText(input.category ?? "", REVIEW_HANDOFF_MAX_CATEGORY_CHARS),
    path,
    line,
    ...(endLine !== null ? { end_line: endLine } : {}),
    message: boundedPublishedText(input.message, REVIEW_HANDOFF_MAX_MESSAGE_CHARS),
    ...(typeof input.evidence === "string" && input.evidence !== ""
      ? { evidence: boundedPublishedText(input.evidence, REVIEW_HANDOFF_MAX_EVIDENCE_CHARS) }
      : {}),
    prior_path: priorPath,
    prior_line: priorLine,
  };
}

/** #2069: the #1027 identity of a carried record's RAW values — the same
 * 500-codepoint bound and normalization the contract applies everywhere, not
 * the published projection's shorter caps. Null when the record cannot prove
 * an identity. */
function rawCarriedIdentity(value: Record<string, unknown>): string | null {
  if (!safePath(value.path) || typeof value.message !== "string" || value.message.trim() === "") return null;
  const severity = typeof value.severity === "string" && value.severity.trim() !== "" ? value.severity : "info";
  const category = typeof value.category === "string" ? value.category : "";
  return findingIdentity({ path: value.path, severity, category, message: value.message });
}

/** #2069: an admitted item that supersedes carried record(s) inherits their
 * recheck evidence and prior identity. The item keeps the NEW finding's
 * anchor, so each entry keeps the record's own current-head anchor: the
 * evidence is grounded there, and #1027 identity being line-independent
 * means the two anchors can differ. Joined evidence is bounded like a
 * carried record's; `evidenceCut` reports that the bound shortened the join
 * so the document can disclose it. */
function withCarriedProvenance(
  item: ReviewHandoffItem,
  superseded: readonly CarriedHandoffItem[],
): { item: ReviewHandoffItem; evidenceCut: boolean } {
  if (superseded.length === 0) return { item, evidenceCut: false };
  const joined = superseded
    .map((record) => record.evidence ?? "")
    .filter((text) => text !== "")
    .join("\n\n");
  const evidenceCut = joined !== "" && Array.from(joined).length > REVIEW_HANDOFF_MAX_EVIDENCE_CHARS;
  return {
    item: {
      ...item,
      ...(joined !== ""
        ? { evidence: boundedPublishedText(joined, REVIEW_HANDOFF_MAX_EVIDENCE_CHARS) }
        : {}),
      carried_from: superseded.map((record) => ({
        id: record.id,
        path: record.path,
        line: record.line,
        ...(record.end_line !== undefined ? { end_line: record.end_line } : {}),
        prior_path: record.prior_path,
        prior_line: record.prior_line,
      })),
    },
    evidenceCut,
  };
}

/**
 * Serialize the document so it is inert in every context the published body
 * can be rendered in.
 *
 * The HTML-significant characters are written as JSON unicode escapes: the
 * document stays valid JSON (a consumer's `JSON.parse` returns the original
 * characters), but the RAW body can never carry an HTML tag or an HTML
 * comment out of the payload. The JavaScript line separators are escaped for
 * the same reason (they are line terminators in a script context).
 */
function serializeHandoff(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * Build the deterministic `review-handoff/v1` document (one line of JSON).
 *
 * The byte bound is checked on the EXACT serialized string: the disclosure
 * segment (the item counters) is reserved up front, and items are admitted
 * one at a time only while the whole document still fits. An omission is
 * disclosed through `items_total` / `items_truncated`, so a truncated set is
 * never passed off as the whole set.
 *
 * #1538: the two merge-gating id lists carry the SAME disclosure. They are
 * the first thing the byte budget gives way, so each one publishes the
 * count it was shortened FROM (`*_total`) and whether it was shortened at
 * all (`*_truncated`) — a consumer can never read a shortened list as the
 * whole set. The counters ride the base, so they are reserved in the byte
 * budget exactly like the item counters are.
 *
 * #1541: the shared 20-entry id cap is a SECOND bound, and it happens
 * upstream — the producers hand over an already-bounded list, so the byte
 * budget's count can never disclose it. Each list therefore also publishes
 * `*_source_total`: the number of distinct ids the enforcement pass produced
 * BEFORE the shared cap shortened the list. A count larger than the listed
 * length means the shared cap dropped ids; an absent count is unknown.
 */
export function buildReviewHandoff(input: ReviewHandoffInput): string {
  const candidates = findingsArray(input.findings).filter(
    (value): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value),
  );
  const incomingRequirements = boundedIdListWithTotal(input.unresolvedRequirementIds);
  const incomingChecks = boundedIdListWithTotal(input.unresolvedRequiredChecks);
  const requirementIds = incomingRequirements.ids;
  const checkIds = incomingChecks.ids;
  // #1538: the honest count of the ids each list could carry BEFORE the byte
  // budget shortens it. The lists arrive already bounded by their producers,
  // so the received length IS the whole set this document knows about; the
  // byte budget is the only thing that shortens it here.
  const requirementTotal = requirementIds.length;
  const checkTotal = checkIds.length;
  // #1541: the count the enforcement pass produced BEFORE the shared cap
  // shortened the list. It arrives from the producers; without it the
  // document would disclose nothing about that bound, and a consumer would
  // read the bounded list as the whole set.
  const requirementSourceTotal = sourceIdCount(input.unresolvedRequirementIdsSourceTotal, incomingRequirements);
  const checkSourceTotal = sourceIdCount(input.unresolvedRequiredChecksSourceTotal, incomingChecks);
  const derivedState = publishedDerivedObligationState(input.derivedObligationState);
  // #1596: the authoritative disposition owns the handoff's verdict-level
  // words when it proves a blocking defect. The native review event and the
  // published recommendation line already follow the disposition (an open
  // blocker/major finding under a non-strict approve publishes
  // REQUEST_CHANGES); these two fields must follow it too, or the
  // machine-readable handoff would tell a controller `approve`/`clean`
  // beside a blocking request. "issues" is the marker word BOTH verdict
  // policies give a proven blocking defect (`strictReviewResult` and the
  // non-strict `markerReviewResult` both map a `request_changes` verdict to
  // it), so the handoff states exactly what the marker states for the
  // disposition it carries. Every other disposition kind is DERIVED FROM the
  // raw verdict and review_result (the kind precedence cannot reach
  // `incomplete`/`approve`/`unavailable` without them), so for those the raw
  // pair already agrees and is published unchanged.
  const blockerOwned = input.disposition?.blockerProven === true;
  // #2068: carried prior findings. Dedup against new items happens only
  // AFTER admission, on the #1027 identity of the projected items: a new
  // item supersedes a carried one only when it represents the same finding
  // (same path/severity/category/message, line-independent) and is actually
  // admitted. A different defect at the same line, or a duplicate that the
  // byte budget refuses, leaves the carried record in place.
  const carriedProvided = Array.isArray(input.carriedPriorFindings);
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  // `carriedHandoffItem` bounds evidence silently; record oversized
  // originals here so the bound is disclosed, not hidden.
  let carriedEvidenceOversized = false;
  // #2069: dedup identity per projected record, computed from the RAW input
  // (see `rawCarriedIdentity`) — never from the published projection.
  const carriedIdentity = new Map<CarriedHandoffItem, string | null>();
  const carriedCandidates: CarriedHandoffItem[] = carriedProvided
    ? (input.carriedPriorFindings as readonly unknown[])
        .filter((value): value is Record<string, unknown> => isRecord(value)
          && typeof value.id === "string" && typeof value.path === "string" && typeof value.message === "string"
          && typeof value.line === "number" && Number.isFinite(value.line))
        .map((value) => {
          if (typeof value.evidence === "string"
            && Array.from(value.evidence).length > REVIEW_HANDOFF_MAX_EVIDENCE_CHARS) {
            carriedEvidenceOversized = true;
          }
          const item = carriedHandoffItem({
            id: value.id as string,
            severity: typeof value.severity === "string" ? value.severity : "info",
            ...(typeof value.category === "string" ? { category: value.category } : {}),
            message: value.message as string,
            ...(typeof value.priorPath === "string" ? { priorPath: value.priorPath } : {}),
            ...(typeof value.priorLine === "number" && Number.isFinite(value.priorLine) ? { priorLine: value.priorLine } : {}),
            path: value.path as string,
            line: value.line as number,
            ...(typeof value.endLine === "number" && Number.isFinite(value.endLine) ? { endLine: value.endLine } : value.endLine === null ? { endLine: null } : {}),
            ...(typeof value.evidence === "string" ? { evidence: value.evidence } : {}),
          });
          carriedIdentity.set(item, rawCarriedIdentity(value));
          return item;
        })
    : [];
  // Producer-dropped records (the engine's 64 KiB bound) are counted in the
  // total but have no identity here, so no admitted item can supersede them.
  // An invalid count is UNKNOWN (same rule as sourceIdCount): it discloses
  // nothing, and a count below the candidate list clamps to zero dropped —
  // the conservative truth, since the bound can only drop records.
  const carriedSourceTotal = typeof input.carriedPriorFindingsSourceTotal === "number"
    && Number.isSafeInteger(input.carriedPriorFindingsSourceTotal)
    && input.carriedPriorFindingsSourceTotal >= 0
    ? input.carriedPriorFindingsSourceTotal
    : undefined;
  const producerDropped = carriedProvided && carriedSourceTotal !== undefined
    ? Math.max(0, carriedSourceTotal - carriedCandidates.length)
    : 0;
  // Absent input is UNKNOWN, never a proven empty set (same rule as the
  // other disclosure counters): the builder publishes null, not 0/false.
  // Provisional until admission settles which carried records an admitted
  // new item supersedes; the final serialize below re-reads this binding.
  let carriedTotal: number | null = carriedProvided ? carriedCandidates.length + producerDropped : null;
  const carriedUnavailable: boolean | null = carriedProvided ? (input.carriedPriorEvidenceUnavailable ?? false) : null;
  // Absent/non-boolean input is unknown (null), never false; an oversized
  // candidate proves shortening even without a producer flag. A dedup join
  // cut by the evidence bound also proves it, so admission can flip this.
  let carriedEvidenceTruncated: boolean | null = !carriedProvided ? null
    : typeof input.carriedPriorEvidenceTruncated === "boolean"
      ? input.carriedPriorEvidenceTruncated || carriedEvidenceOversized
      : carriedEvidenceOversized ? true : null;
  const serialize = (
    items: ReviewHandoffItem[],
    reqIds: string[],
    chkIds: string[],
    carriedItems: CarriedHandoffItem[],
  ): string => serializeHandoff({
    schema: REVIEW_HANDOFF_SCHEMA,
    review_id: boundedPublishedText(input.reviewId ?? "", REVIEW_HANDOFF_MAX_TOKEN_CHARS),
    head_sha: boundedPublishedText(input.headSha, REVIEW_HANDOFF_MAX_TOKEN_CHARS),
    verdict: boundedPublishedText(blockerOwned ? "request_changes" : input.verdict, REVIEW_HANDOFF_MAX_TOKEN_CHARS),
    review_result: boundedPublishedText(blockerOwned ? "issues" : input.reviewResult, REVIEW_HANDOFF_MAX_TOKEN_CHARS),
    required_checks: boundedPublishedText(input.requiredChecks, REVIEW_HANDOFF_MAX_TOKEN_CHARS),
    items,
    items_total: candidates.length,
    items_truncated: items.length < candidates.length,
    carried_items: carriedItems,
    carried_items_total: carriedTotal,
    carried_items_truncated: carriedTotal === null ? null : carriedItems.length < carriedTotal,
    carried_prior_evidence_unavailable: carriedUnavailable,
    carried_prior_evidence_truncated: carriedEvidenceTruncated,
    unresolved_requirement_ids: reqIds,
    unresolved_requirement_ids_total: requirementTotal,
    unresolved_requirement_ids_truncated: reqIds.length < requirementTotal,
    ...(requirementSourceTotal !== null ? { unresolved_requirement_ids_source_total: requirementSourceTotal } : {}),
    unresolved_required_checks: chkIds,
    unresolved_required_checks_total: checkTotal,
    unresolved_required_checks_truncated: chkIds.length < checkTotal,
    ...(checkSourceTotal !== null ? { unresolved_required_checks_source_total: checkSourceTotal } : {}),
    derived_obligation_state: derivedState,
  });

  // The document without any item is the base the disclosure rides on. The
  // bounded id lists alone can still exceed the cap (twenty four-byte
  // codepoint ids per list), so the base itself is shrunk before any item is
  // admitted: the LAST ids of the LONGER list are dropped one at a time
  // (requirements first on a tie) until the zero-item document fits. The
  // empty-list base is far below the cap, so the loop always terminates —
  // and the cap holds on the exact serialized string in every input.
  //
  // #1538: the shrink is DISCLOSED, never silent. Each list publishes the
  // count it was shortened from (`*_total`) and whether it was shortened
  // (`*_truncated`), and both counters ride the base — so they are measured
  // in the very byte budget that shortens the lists, and the shortened
  // document still fits the cap.
  let baseRequirementIds = requirementIds;
  let baseCheckIds = checkIds;
  while (Buffer.byteLength(serialize([], baseRequirementIds, baseCheckIds, []), "utf8") > REVIEW_HANDOFF_MAX_BYTES
    && (baseRequirementIds.length > 0 || baseCheckIds.length > 0)) {
    [baseRequirementIds, baseCheckIds] = dropOneFromLongerList(baseRequirementIds, baseCheckIds);
  }

  // #2069: carried items are admitted first; the shared item cap bounds
  // both lists together.
  const carriedIncluded: CarriedHandoffItem[] = [];
  const included: ReviewHandoffItem[] = [];
  // Per admitted item, the carried records it superseded — so a final-shrink
  // pop can restore their count in `carriedTotal` instead of hiding them.
  const includedSuperseded: CarriedHandoffItem[][] = [];
  // Records actually removed from the published carried set — the ONLY
  // candidates the final total may subtract.
  const supersededRecords = new Set<CarriedHandoffItem>();
  if (Buffer.byteLength(serialize(included, baseRequirementIds, baseCheckIds, carriedIncluded), "utf8") <= REVIEW_HANDOFF_MAX_BYTES) {
    for (const item of carriedCandidates) {
      if (carriedIncluded.length >= REVIEW_HANDOFF_MAX_ITEMS) break;
      const next = serialize(included, baseRequirementIds, baseCheckIds, [...carriedIncluded, item]);
      if (Buffer.byteLength(next, "utf8") > REVIEW_HANDOFF_MAX_BYTES) break;
      carriedIncluded.push(item);
    }
    const remaining = REVIEW_HANDOFF_MAX_ITEMS - carriedIncluded.length;
    for (const candidate of candidates.slice(0, remaining)) {
      const item = handoffItem(candidate, input.publishedPrescriptions);
      // Supersession is decided before the byte check so the carried
      // evidence rides INSIDE the measured item: a decorated item that no
      // longer fits is refused whole, and a refused candidate leaves every
      // carried record untouched. Identity is the item's own #1027 digest
      // (computed from the raw record) against the carried record's raw
      // identity — never the 400-codepoint published projections.
      const superseded = item.id !== null
        ? carriedIncluded.filter((record) => carriedIdentity.get(record) === item.id)
        : [];
      const decorated = withCarriedProvenance(item, superseded);
      if (decorated.evidenceCut) carriedEvidenceTruncated = true;
      const next = serialize([...included, decorated.item], baseRequirementIds, baseCheckIds, carriedIncluded);
      if (Buffer.byteLength(next, "utf8") > REVIEW_HANDOFF_MAX_BYTES) break;
      included.push(decorated.item);
      includedSuperseded.push(superseded);
      // Only an admitted item superseding an ADMITTED carried record drops
      // it: its evidence and prior identity ride the item. A record the
      // budget never admitted cannot be superseded — it stays counted, and
      // the list-length gap discloses it.
      for (const record of superseded) {
        const index = carriedIncluded.indexOf(record);
        if (index >= 0) {
          carriedIncluded.splice(index, 1);
          supersededRecords.add(record);
        }
      }
    }
  }
  // The honest carried count is every candidate not actually dropped from
  // the published set, plus the producer-dropped records (their identity is
  // unknown, so they can never be superseded). A candidate the byte budget
  // never admitted stays counted even when an admitted item shares its
  // identity — it appears nowhere else, and the list-length gap discloses it.
  if (carriedProvided) {
    carriedTotal = carriedCandidates.filter((item) => !supersededRecords.has(item)).length + producerDropped;
  }
  let final = serialize(included, baseRequirementIds, baseCheckIds, carriedIncluded);
  // Admission measured the provisional total; the settled total can only
  // shrink, but `truncated` can flip to `false` (one byte longer), so the
  // settled document can exceed the cap even when every admission fit.
  // Shrink until it fits, carried items first, then the id lists, then new
  // items. Every pop is disclosed by its own counter: a popped carried or
  // id entry leaves its total untouched, and popping a superseding item
  // restores its records to the carried total.
  while (Buffer.byteLength(final, "utf8") > REVIEW_HANDOFF_MAX_BYTES) {
    if (carriedIncluded.length > 0) {
      carriedIncluded.pop();
    } else if (baseRequirementIds.length > 0 || baseCheckIds.length > 0) {
      [baseRequirementIds, baseCheckIds] = dropOneFromLongerList(baseRequirementIds, baseCheckIds);
    } else if (included.length > 0) {
      for (const record of includedSuperseded.pop() ?? []) supersededRecords.delete(record);
      included.pop();
      if (carriedProvided) {
        carriedTotal = carriedCandidates.filter((item) => !supersededRecords.has(item)).length + producerDropped;
      }
    } else {
      break;
    }
    final = serialize(included, baseRequirementIds, baseCheckIds, carriedIncluded);
  }
  return final;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function parseHandoffItem(value: unknown): ReviewHandoffItem | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!(record.id === null || typeof record.id === "string")) return null;
  if (typeof record.severity !== "string") return null;
  if (typeof record.category !== "string") return null;
  if (!(record.path === null || typeof record.path === "string")) return null;
  if (!(record.line === null || (typeof record.line === "number" && Number.isInteger(record.line)))) return null;
  if (record.end_line !== undefined && !(typeof record.end_line === "number" && Number.isInteger(record.end_line))) return null;
  if (typeof record.message !== "string") return null;
  if (record.suggestion !== undefined && typeof record.suggestion !== "string") return null;
  if (record.agent_prompt !== undefined && typeof record.agent_prompt !== "string") return null;
  if (record.evidence !== undefined && typeof record.evidence !== "string") return null;
  if (record.carried_from !== undefined) {
    if (!Array.isArray(record.carried_from)) return null;
    for (const entry of record.carried_from) {
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return null;
      const from = entry as Record<string, unknown>;
      if (typeof from.id !== "string") return null;
      if (!(from.path === null || typeof from.path === "string")) return null;
      if (!(from.line === null || (typeof from.line === "number" && Number.isInteger(from.line)))) return null;
      if (from.end_line !== undefined && !(typeof from.end_line === "number" && Number.isInteger(from.end_line))) return null;
      if (!(from.prior_path === null || typeof from.prior_path === "string")) return null;
      if (!(from.prior_line === null
        || (typeof from.prior_line === "number" && Number.isInteger(from.prior_line)))) return null;
    }
  }
  const item: ReviewHandoffItem = {
    id: record.id as string | null,
    severity: record.severity,
    category: record.category,
    path: record.path as string | null,
    line: record.line as number | null,
    message: record.message,
  };
  if (typeof record.end_line === "number") item.end_line = record.end_line;
  if (typeof record.suggestion === "string") item.suggestion = record.suggestion;
  if (typeof record.agent_prompt === "string") item.agent_prompt = record.agent_prompt;
  if (typeof record.evidence === "string") item.evidence = record.evidence;
  if (Array.isArray(record.carried_from)) {
    item.carried_from = (record.carried_from as Record<string, unknown>[]).map((from) => ({
      id: from.id as string,
      path: from.path as string | null,
      line: from.line as number | null,
      ...(typeof from.end_line === "number" ? { end_line: from.end_line } : {}),
      prior_path: from.prior_path as string | null,
      prior_line: from.prior_line as number | null,
    }));
  }
  return item;
}

function parseCarriedItem(value: unknown): CarriedHandoffItem | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string") return null;
  if (typeof record.severity !== "string") return null;
  if (typeof record.category !== "string") return null;
  if (!(record.path === null || typeof record.path === "string")) return null;
  if (!(record.line === null || (typeof record.line === "number" && Number.isInteger(record.line)))) return null;
  if (record.end_line !== undefined && !(typeof record.end_line === "number" && Number.isInteger(record.end_line))) return null;
  if (typeof record.message !== "string") return null;
  if (record.evidence !== undefined && typeof record.evidence !== "string") return null;
  if (!(record.prior_path === null || typeof record.prior_path === "string")) return null;
  if (!(record.prior_line === null || (typeof record.prior_line === "number" && Number.isInteger(record.prior_line)))) return null;
  return {
    id: record.id,
    severity: record.severity,
    category: record.category,
    path: record.path as string | null,
    line: record.line as number | null,
    ...(typeof record.end_line === "number" ? { end_line: record.end_line } : {}),
    message: record.message,
    ...(typeof record.evidence === "string" ? { evidence: record.evidence } : {}),
    prior_path: record.prior_path as string | null,
    prior_line: record.prior_line as number | null,
  };
}

/**
 * #1538 / #1547: the disclosure counters must agree with the list they
 * describe — the items list and both id lists alike, one rule for all three.
 *
 * A count below the listed length, a count that disagrees with the list
 * while the document claims no truncation, and a truncation claim whose count
 * matches the list exactly are all contradictions, and a contradictory
 * document is refused. An UNKNOWN counter (`null` — a handoff published
 * before #1538) is never a contradiction: the document simply discloses
 * nothing, and nothing is read from it.
 */
export function countersAgreeWithList(listLength: number, total: number | null, truncated: boolean | null): boolean {
  if (total !== null && total < listLength) return false;
  if (truncated === false && total !== null && total !== listLength) return false;
  if (truncated === true && total !== null && total === listLength) return false;
  return true;
}

/**
 * Fail-closed parse of a handoff document: the exact schema string and the
 * exact member types, or null. A consumer must treat anything this refuses
 * as absent.
 *
 * The counters are cross-checked, not just typed: a document that claims
 * fewer items than it lists, that claims no truncation while its total
 * disagrees with the list it carries, or that claims a truncation while its
 * total matches the list exactly (#1547), is contradictory and refused. An
 * empty `review_id` is refused too — a handoff that cannot name its review
 * names nothing (the bundle's parser refuses the same).
 *
 * #1538: the two id lists carry the same disclosure, and the same
 * cross-check. Their counters are OPTIONAL on parse — a handoff published
 * before #1538 carries none of them and stays parseable — but an absent
 * counter is UNKNOWN (`null`), never read as "the list is the whole set":
 * the byte budget could have shortened that list without saying so.
 *
 * #1541: the shared-cap counters are OPTIONAL and cross-checked the same
 * way. An absent counter is UNKNOWN (`null`) — never read as zero, and
 * never read as "the list is the whole set": the shared 20-entry id cap
 * could have shortened that list without saying so.
 */
export function parseReviewHandoff(text: string): ReviewHandoff | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.schema !== REVIEW_HANDOFF_SCHEMA) return null;
  if (typeof record.review_id !== "string" || record.review_id === "") return null;
  if (typeof record.head_sha !== "string") return null;
  if (typeof record.verdict !== "string") return null;
  if (typeof record.review_result !== "string") return null;
  if (typeof record.required_checks !== "string") return null;
  if (!Array.isArray(record.items)) return null;
  if (typeof record.items_total !== "number" || !Number.isInteger(record.items_total)) return null;
  if (typeof record.items_truncated !== "boolean") return null;
  if (!isStringArray(record.unresolved_requirement_ids)) return null;
  if (!isStringArray(record.unresolved_required_checks)) return null;
  // #1538: the id-list disclosure counters — absent means unknown, never
  // "not truncated".
  const requirementTotal = optionalNonNegativeInt(record.unresolved_requirement_ids_total);
  if (requirementTotal === undefined) return null;
  const requirementTruncated = optionalBoolean(record.unresolved_requirement_ids_truncated);
  if (requirementTruncated === undefined) return null;
  const checkTotal = optionalNonNegativeInt(record.unresolved_required_checks_total);
  if (checkTotal === undefined) return null;
  const checkTruncated = optionalBoolean(record.unresolved_required_checks_truncated);
  if (checkTruncated === undefined) return null;
  // #1521: the derived-obligation state is OPTIONAL on parse — a handoff
  // published before #1521 carries none, and it must stay parseable. An
  // absent state parses as null (unknown).
  const derivedState = optionalDerivedState(record.derived_obligation_state);
  if (derivedState === undefined) return null;
  const items: ReviewHandoffItem[] = [];
  // #1541: the shared-bound disclosure counters — absent means unknown,
  // never "the list is the whole set".
  const requirementSourceTotal = optionalNonNegativeInt(record.unresolved_requirement_ids_source_total);
  if (requirementSourceTotal === undefined) return null;
  const checkSourceTotal = optionalNonNegativeInt(record.unresolved_required_checks_source_total);
  if (checkSourceTotal === undefined) return null;
  for (const raw of record.items) {
    const item = parseHandoffItem(raw);
    if (item === null) return null;
    items.push(item);
  }
  // #2068: carried fields are OPTIONAL on parse (pre-#2068 documents carry
  // none). Absent means [] / unknown counters, never a proven empty set.
  const carriedItems: CarriedHandoffItem[] = [];
  if (record.carried_items !== undefined) {
    if (!Array.isArray(record.carried_items)) return null;
    for (const raw of record.carried_items) {
      const item = parseCarriedItem(raw);
      if (item === null) return null;
      carriedItems.push(item);
    }
  }
  const carriedTotal = optionalNonNegativeInt(record.carried_items_total);
  if (carriedTotal === undefined) return null;
  const carriedTruncated = optionalBoolean(record.carried_items_truncated);
  if (carriedTruncated === undefined) return null;
  const carriedUnavailable = optionalBoolean(record.carried_prior_evidence_unavailable);
  if (carriedUnavailable === undefined) return null;
  const carriedEvidenceTruncated = optionalBoolean(record.carried_prior_evidence_truncated);
  if (carriedEvidenceTruncated === undefined) return null;
  // The counters must agree with the list. A document that lists more items
  // than it counts, or that claims no truncation while its total disagrees
  // with the list, contradicts itself — and so does one that claims a
  // truncation whose total matches the list exactly (#1547): it says it
  // dropped an item and proves it dropped none.
  if (!countersAgreeWithList(items.length, record.items_total, record.items_truncated)) return null;
  if (!countersAgreeWithList(carriedItems.length, carriedTotal, carriedTruncated)) return null;
  // #1538: the same cross-check for the two id lists.
  if (!countersAgreeWithList(record.unresolved_requirement_ids.length, requirementTotal, requirementTruncated)) return null;
  if (!countersAgreeWithList(record.unresolved_required_checks.length, checkTotal, checkTruncated)) return null;
  // #1541: the shared-bound counters are cross-checked the same way. A
  // count below the list it describes (or below the count the byte budget
  // measured) contradicts itself: the shared cap only drops ids, so the
  // count can never be smaller than the list. An UNKNOWN counter (`null` —
  // a handoff published before #1541) is never a contradiction.
  if (requirementSourceTotal !== null && requirementSourceTotal < record.unresolved_requirement_ids.length) return null;
  if (requirementSourceTotal !== null && requirementTotal !== null && requirementSourceTotal < requirementTotal) return null;
  if (checkSourceTotal !== null && checkSourceTotal < record.unresolved_required_checks.length) return null;
  if (checkSourceTotal !== null && checkTotal !== null && checkSourceTotal < checkTotal) return null;
  return {
    schema: REVIEW_HANDOFF_SCHEMA,
    review_id: record.review_id,
    head_sha: record.head_sha,
    verdict: record.verdict,
    review_result: record.review_result,
    required_checks: record.required_checks,
    items,
    items_total: record.items_total,
    items_truncated: record.items_truncated,
    carried_items: carriedItems,
    carried_items_total: carriedTotal,
    carried_items_truncated: carriedTruncated,
    carried_prior_evidence_unavailable: carriedUnavailable,
    carried_prior_evidence_truncated: carriedEvidenceTruncated,
    unresolved_requirement_ids: [...record.unresolved_requirement_ids],
    unresolved_requirement_ids_total: requirementTotal,
    unresolved_requirement_ids_truncated: requirementTruncated,
    unresolved_requirement_ids_source_total: requirementSourceTotal,
    unresolved_required_checks: [...record.unresolved_required_checks],
    unresolved_required_checks_total: checkTotal,
    unresolved_required_checks_truncated: checkTruncated,
    unresolved_required_checks_source_total: checkSourceTotal,
    derived_obligation_state: derivedState as PublishedDerivedObligationState | null,
  };
}

/**
 * Render the published container: the anchor line, then the fence, then the
 * single-line JSON payload, then the closing fence.
 *
 * The fence delimiter is longer than any backtick run inside the payload
 * (`fenceDelimiterFor`), so no payload byte can close the block. The payload
 * itself is a single line (`JSON.stringify` escapes the newlines), so it
 * cannot break out of the fence either.
 */
export function renderReviewHandoffBlock(handoffJson: string): string {
  const delimiter = fenceDelimiterFor(handoffJson);
  return `${REVIEW_HANDOFF_ANCHOR}\n${delimiter}json\n${handoffJson}\n${delimiter}`;
}

/**
 * The CONSUMER-side parser: find the FIRST anchored block in a published
 * body and parse it.
 *
 * FIRST is the trust rule. The action renders the container in the
 * action-owned marker preamble, which precedes every model-authored surface
 * in the body, and the anchor is reserved against model markdown — so the
 * first occurrence is the action's own. A later model-authored copy can
 * never be mistaken for it. A body without an anchor has no handoff.
 *
 * The caller must additionally select the body by the FORGE-REPORTED AUTHOR
 * (the action's own posting identity) and the managed marker: a content
 * prefix alone is forgeable, because any reader of the repository can post
 * a look-alike comment.
 */
export function parseReviewHandoffBlock(body: string): ReviewHandoff | null {
  if (typeof body !== "string") return null;
  const anchorAt = body.indexOf(REVIEW_HANDOFF_ANCHOR);
  if (anchorAt === -1) return null;
  const lines = body.slice(anchorAt + REVIEW_HANDOFF_ANCHOR.length).split(/\r\n|\n|\r/);
  // The anchor must end its line, then the fence opens, then the payload
  // sits on one line, then the closing fence is exactly the opener.
  if (lines[0] !== "") return null;
  const fence = /^(`{3,})json$/.exec(lines[1] ?? "");
  if (fence === null) return null;
  const delimiter = fence[1]!;
  if (lines[3] !== delimiter) return null;
  const payload = lines[2];
  if (payload === undefined) return null;
  return parseReviewHandoff(payload);
}

/**
 * Whether this handoff speaks about the given head. A handoff that cannot
 * name its head matches nothing — the fail-closed direction, because a
 * consumer that acts on a stale or unknown head changes the wrong code.
 */
export function handoffMatchesHead(handoff: ReviewHandoff, headSha: string): boolean {
  if (handoff.head_sha === "") return false;
  return handoff.head_sha === headSha;
}
