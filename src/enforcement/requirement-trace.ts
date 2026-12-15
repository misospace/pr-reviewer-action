/**
 * Requirement-trace enforcement (#874, narrowed by #1658).
 *
 * PR #854 is the motivating failure: the linked issue required matching a
 * source SHA, the review repeated that requirement, and approved anyway —
 * the cited line existed and even carried the right field name
 * (`sourceSha: ctx.sourceSha,`), but only copied the value; nothing ever
 * compared it. #874 answered with a UNIVERSAL proof shape: every ordinary
 * runtime requirement had to cite an enforcement location AND a regression
 * test, with a lexical predicate at the citation. #1658 narrows that: the
 * demanded proof now matches the requirement's own class, because a proof
 * shape a requirement does not need is not rigor — it is a false
 * `unverifiable` (the #1643 counter-reporting review: implementation and
 * regression tests both cited, no unresolved ordinary check, recommendation
 * to approve — and two rows rejected as
 * `enforcement-location-copies-without-comparing`).
 *
 * The trace is NON-CERTIFYING BY DEFAULT (#1658): a trace row is the
 * reviewer's semantic requirement state plus cited provenance — never an
 * independent approval gate. Row count/completeness does not veto APPROVE,
 * a bare row is not a hidden REQUEST_CHANGES authority, and no
 * all-trace-rows-must-pass fold exists. Deterministic validation is retained
 * ONLY where the requirement itself is mechanically decidable from current
 * state; everything else rests on the reviewer's judgment. The proof
 * classes, derived from the ledger text (never a model field):
 *
 * - `structural_state` — mechanically decidable from current state: a path
 *   containment/existence/content assertion on a named checkout file,
 *   including prohibition-by-absence ("must not contain X") and a pinned
 *   literal ("the lockfile must contain `<sha>`" — the requested-value-
 *   equals-actual-value shape). The validator re-derives the truth from the
 *   exact-head checkout: this is the one place a row is positively
 *   `confirmed` — or deterministically REFUTED (`confirmed_unmet`).
 * - `distributed` — config-declared security seams (base-ref-trusted owner
 *   globs). Citations are provenance, not a certification gate: an
 *   uncovered declared seam leaves the row unresolved for the disposition
 *   layer; no lexical predicate and no per-seam test demand applies.
 * - `external_state` / `documentation` (#1062) — non-code proof domains,
 *   advisory `pending` or positively confirmed from their own source.
 * - `runtime_behavior` / `test_required` — ordinary semantics (rendering,
 *   reporting, wiring a counter, copying configuration). `met` is the
 *   reviewer's semantic judgment; the validator checks only cited
 *   provenance (the cited locations exist at head) and — where the
 *   requirement's own text explicitly demands a test — a test-path-valid
 *   citation. NO lexical predicate rule and NO universal regression-test
 *   demand: the #874 proof-shape system that rejected the #1643
 *   counter-reporting review on `enforcement-location-copies-without-comparing`
 *   is deleted outright, along with its term extraction, code-view
 *   blanking, and binding-linkage machinery.
 *
 * A missing proof shape is never itself a confirmed defect: a row the
 * validator cannot settle is exposed as `unresolved` (with the deterministic
 * note codes) for the final-disposition consumer (#1656) to weigh — only a
 * deterministic refutation re-derived from the head state
 * (`structural-proof-unconfirmed`) is `confirmed_unmet`. #1095 still holds:
 * a model-claimed `unmet` is the reviewer's own gap claim, exposed as
 * `unmet_claimed`, never synthesized into a finding here.
 *
 * Materiality distinction (#1658 review): the deleted lexical rules can no
 * longer make a row material — a valid location without a comparison is
 * `evidenced`. What IS material for an in-scope mandatory requirement:
 * invalid OBJECTIVE provenance (the cited enforcement/test location does
 * not resolve at reviewed head), a malformed/unusable semantic claim, a
 * missing claim, or a deterministic refutation. Environmental
 * unavailability on non-code/external/post-merge criteria stays advisory.
 *
 * #1658 division of authority: this module STOPS being a publication
 * authority. It does not touch `required_checks`, does not synthesize
 * findings, and does not flip the verdict — the final APPROVE /
 * REQUEST_CHANGES / INCOMPLETE / UNAVAILABLE disposition is #1656's, which
 * consumes this artifact's reason-coded rows and summary. The one retained
 * fail-closed guard is `requirement_trace_incomplete`, now set ONLY for
 * confirmed-unmet rows, so the verdict relaxers can never relax past a
 * deterministic refutation.
 *
 * Consumes both claim vocabularies (#1660): the verdict WIRE shape —
 * `status` (`satisfied`|`violated`|`unknown`) + `evidence[]`
 * `{kind, ref, detail}`, the only shape the strict JSON schema can emit —
 * and the additive fields (`enforcement`/`test` arrays of `{file, line}`, a
 * `reason`, and a `disposition` (`met`|`unmet`|`not_applicable`|
 * `unverifiable`) alongside the existing `status`/`evidence` fields
 * `normalizeRequirementCoverage` already reads. A wire claim's location-
 * bearing evidence refs (`file`/`test`/`diff`) become citations validated
 * against the head checkout exactly like additive ones; `tool`/`ci` refs are
 * acquisition disclosure, never citations (#1657). This module reads those
 * claims independently and never mutates `requirement_coverage`
 * normalization — the two folds are siblings over the same untrusted payload.
 *
#1044/#1145/#1503 removal (#1658): the trace-only repair machinery — the
 * standalone repair pass, the in-loop gap probe and its trace-only
 * continuation turn, and the citation-merge helpers — existed to redraw
 * citations until the universal lexical validator accepted them. With the
 * universal validator narrowed to the mechanical classes, that machinery
 * has no honest purpose and is deleted; the only surviving "repair" is the
 * deterministic claim hygiene below (malformed entries dropped, bounded
 * reasons, disposition normalization), which never changes substantive
 * evidence. No trace-only model pass is required to turn an otherwise
 * adequate review into complete.
 *
 * Scope: ledger entries of kind `acceptance` or `normative` only — the
 * explicit MUST/acceptance-criteria items. `invariant`-kind entries
 * (ordering/sequencing text, and #796 harness obligations, which are always
 * injected as `invariant`) are out of scope here; the ledger marks them
 * `verification_required` for the obligations seam. Bounded by the
 * ledger's own MAX_REQUIREMENTS cap; never throws on malformed input.
 *
 * #1062: not every acceptance criterion is a code/test-verifiable obligation.
 * A process or external item — an inventory to record in the PR description,
 * the preservation of external workflows / CI green state, whether an unrelated
 * PR will merge in the future — has no runtime predicate a unit test could
 * exercise, and demanding one falsely withheld approval on PR #1060 (9/11 rows
 * `unverifiable`). `nonCodeProofDomain` classifies such rows deterministically
 * from ledger text (NEVER a model field) into an `external_state` or
 * `documentation` proof kind, dispositioned `pending` (a non-blocking advisory)
 * or, for a documentation obligation whose literal is positively present in
 * that obligation's OWN target source, `met`: the trusted PR body for a
 * PR-description/body obligation, the exact-head checkout's README/CHANGELOG/
 * docs for a checkout-document obligation (never cross-confirmed). This is a
 * proof-domain split, not a waiver: a genuine
 * code obligation, a mandatory test, or any row with a code-action/enforcement
 * verb is vetoed out of the domain and stays on the strict `unverifiable`-blocks
 * path, and the model can never claim `pending` to escape a code proof.
 *
 * #1690 (the organic #1695 re-review): the domain also recognizes EXTERNAL
 * PROJECT-BOOKKEEPING subjects — the state of an issue/umbrella record
 * itself (boxes ticked, a follow-up note, an umbrella reopened) and the
 * recorded release surface (what the release notes claim, document, or
 * omit). These appear in docs/PR context, but they are facts about project
 * management, not runtime predicates of the reviewed diff: they must never
 * become merge-gating material requirements merely because a ledger text
 * names a documentation path. A prose-document reference (including the
 * line-suffixed `README.md:151` ledger shape) is therefore a recording
 * surface, never a named source path; and the tracker/release classes are
 * deterministic subject-shaped signals, never issue-specific. The release
 * class is SUBJECT/PHASE-based, not lexical: a release-record row is
 * advisory only when the record's content/state is the subject and NO
 * implementation agent (renderer, generator, job, publisher, …) is paired
 * with it — behavior of a release-notes generator/renderer/job stays
 * strict runtime territory, and the `ship`/`releas` vetoes keep their
 * original, unweakened strength.
 */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { type ReviewArtifact } from "./artifact.js";
import { workspaceRegularFile, workspaceFsPath, workspacePathExists, workspacePathHasSymlinkComponent } from "../context/workspace-path.js";
import { detectLanguage, isTestPath } from "../context/change-anchors.js";
import { boundedIdListWithTotal, type BoundedIdList } from "../context/id-lists.js";
import { boundedChildRefs } from "../precheck/linked-issues.js";
import { parseCitationLocation } from "./citations.js";

/** The canonical wire evidence kinds (#624): the ONLY kinds evidence entries
 * may carry. An entry with any other kind is dropped — a prompt-only provider
 * is not guaranteed to enforce the schema enum, so an invented kind can never
 * smuggle evidence past this set. */
export const EVIDENCE_KINDS: ReadonlySet<string> = new Set(["file", "test", "tool", "ci", "diff"]);

function isConcreteField(value: unknown): boolean {
  return typeof value === "string" && value.trim() !== "";
}

/**
 * The canonical per-entry CONCRETE-EVIDENCE predicate (#1753 review): the
 * exact rule the satisfied-omission disclosure check applies when it credits
 * an evidence entry — a recognized (lowercased) evidence kind from
 * {@link EVIDENCE_KINDS} AND a concrete (non-empty after trim) `ref` or
 * `detail`. A kind-only shell (`{kind:"tool"}` with no ref and no detail) is
 * NOT evidence, and an unrecognized kind carrying arbitrary text is NOT
 * evidence — a prompt-only provider cannot self-authorize through an
 * invented kind.
 */
export function isConcreteCoverageEvidence(item: unknown): boolean {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const record = item as Record<string, unknown>;
  const kind = record.kind;
  const kindNorm = typeof kind === "string" ? kind.toLowerCase() : null;
  if (kindNorm === null || !EVIDENCE_KINDS.has(kindNorm)) return false;
  return isConcreteField(record.ref) || isConcreteField(record.detail);
}

export const TRACE_DISPOSITIONS: readonly string[] = ["met", "unmet", "not_applicable", "unverifiable"];

/** #1062: a module-derived disposition for an in-scope requirement that lives
 * in a non-code proof domain and is therefore not verifiable from the checkout
 * at head. It is NOT in {@link TRACE_DISPOSITIONS}: the model can never claim
 * `pending`, so it cannot self-authorise out of a mandatory code proof. The
 * validator derives it only after it has independently classified the row's
 * proof domain from ledger text; a well-formed model `unmet` (with reason) on
 * such a row is honoured as a real gap instead. A `pending` row is surfaced to
 * the author as an advisory and never folds into `required_checks=incomplete`. */
export const PENDING_DISPOSITION = "pending";

export const MAX_TRACE_LOCATIONS = 5;
export const MAX_GROUPS_PER_RULE = MAX_TRACE_LOCATIONS - 1;
export const MAX_DECLARED_GROUPS_PER_RULE = 16;
export const MAX_GROUP_NAME_CHARS = 60;
export const MAX_RENDERED_ID_CHARS = 64;
export const MIN_DISTRIBUTED_GROUPS = 2;
export const MAX_DISTRIBUTED_HINTS = 20;
export const MAX_REASON_CHARS = 300;
/** Hard cap on the artifact's `errors` diagnostics, so a hostile payload
 * cannot bloat the persisted artifact with unbounded parser noise. */
export const MAX_ARTIFACT_ERRORS = 8;
const TRUNCATION_MARKER = "…";

export interface TraceLocation {
  file: string;
  line: number;
}

export interface RequirementTraceRow {
  requirement_id: string;
  disposition: string;
  /** #985/#1658: the deterministic proof shape this requirement was validated
    * against — `runtime_behavior` | `structural_state` | `test_required` |
    * `distributed` | `external_state` | `documentation` (#1062), or
    * `not_applicable` for an out-of-scope row.
    * Derived from the ledger requirement text by this module, never from a
    * model field, so it is explainable from the artifact alone. */
  proof: string;
  /** #1658: the reason-coded outcome of THIS row — the consumption surface
   * the final-disposition layer (#1656) reads. `confirmed` = the validator
   * re-derived the requirement's truth from deterministic current-head
   * evidence; `evidenced` = the reviewer cited a location-valid enforcement
   * site and the row's class demands no mechanical re-derivation; a
   * `confirmed_unmet` row is a deterministic refutation; `unmet_claimed` is
   * the reviewer's own well-formed gap claim (#1095); `unresolved` rows carry
   * their specific validator note codes; `not_applicable` and `pending` are
   * the settled advisory shapes. */
  resolution: string;
  /** #1658: the row's RELEVANCE class — `material` when its unresolved state
   * could genuinely withhold certification: a deterministic refutation, the
   * reviewer's own gap claim, a missing claim, invalid objective provenance
   * (the cited enforcement/test location does not resolve at reviewed head),
   * or a malformed/unusable semantic claim — on an in-scope mandatory
   * requirement, whatever its proof class. `advisory` when the row is
   * already settled or its unknown is environmental (non-code/external/
   * post-merge criteria, #1062). The DELETED lexical predicate/test-shape
   * rules can no longer produce materiality: a valid location with no
   * comparison is `evidenced`, clean (#1643). This module EXPOSES the
   * classification; it never decides the final disposition (#1656 does). */
  materiality: string;
  enforcement: TraceLocation[];
  test: TraceLocation[];
  reason: string;
  /** Deterministic downgrade/degradation notes, mirroring the
   * requirement_coverage `notes` convention. */
  notes: string[];
}

/** #1658: the bounded per-class id summary of the artifact — the aggregate
 * consumption surface for the final-disposition layer (#1656). Every list is
 * deduplicated in row order and capped at the shared id cap; `total_rows`
 * counts ALL rows (settled ones included) so a consumer can never mistake a
 * capped list for the whole ledger.
 *
 * Integration contract (#1656 — this module only EXPOSES the classes, it
 * never wires publication policy itself):
 * - `confirmed_unmet` → an objectively proven-unmet mandatory requirement
 *   (REQUEST_CHANGES territory, through the mechanical refutation count);
 * - `unmet_claimed` → a MATERIAL unknown on an in-scope row (withholds
 *   approval as INCOMPLETE, never synthesized into a blocker and never a
 *   refutation); when an ordinary grounded blocker/major finding already
 *   carries the claim, the disposition's fixed precedence yields
 *   REQUEST_CHANGES through the finding path. An OUT-OF-SCOPE claim
 *   (`out-of-scope-reported-unmet` marker) is disclosure-only and must
 *   never independently prevent APPROVE;
 * - `unresolved_material` → a material unknown / INCOMPLETE;
 * - `unresolved_advisory` → diagnostic only. */
export interface RequirementTraceSummary {
  /** Deterministic refutations: the validator re-derived the requirement's
   * truth from current-head evidence and found it absent. */
  confirmed_unmet: string[];
  /** The reviewer's own well-formed gap claims (#1095) — substantive,
   * never dismissed as bookkeeping, never confirmed here. */
  unmet_claimed: string[];
  /** Unresolved rows whose relevance class is material: missing claims,
   * invalid objective provenance (citations that do not resolve at reviewed
   * head, including an explicitly-required test), malformed/unusable
   * semantic claims, and unresolved mechanically decidable rows. */
  unresolved_material: string[];
  /** Unresolved rows whose unknown is environmental — non-code/external/
   * post-merge criteria (#1062). Diagnostic only for the disposition. */
  unresolved_advisory: string[];
  total_rows: number;
}

export interface RequirementTraceArtifact {
  version: number;
  rows: RequirementTraceRow[];
  /** #1658: the bounded aggregate of the rows' reason-coded resolutions
   * (see {@link RequirementTraceSummary}). */
  summary: RequirementTraceSummary;
  /** #1658 (narrowed from #874): true ONLY when at least one row is a
   * deterministic refutation (`confirmed_unmet`) — the validator re-derived
   * the requirement's truth from the head state and found it absent. A
   * missing or mismatched proof shape NEVER sets this: unresolved rows are
   * exposed in `summary` for the final-disposition consumer (#1656), which
   * owns the publication decision. */
  incomplete: boolean;
  /** Bounded, field-naming diagnostics for artifact-level parser/validation
   * problems in the model's `requirement_coverage` claim list — entries that
   * are not objects or lack a string `requirement_id` are skipped here and
   * their requirement falls back to the missing-claim path. Capped at
   * MAX_ARTIFACT_ERRORS with a final truncation note. Diagnostic metadata
   * only; never rendered into the review body. */
  errors: string[];
}

export const ARTIFACT_VERSION = 2;

/** #1575: bounded action-owned final rejection evidence in ordinary job logs.
 * Never include repository text, model reasons, citation paths, or dynamic
 * group names; only fixed validator diagnostic codes and shape-checked IDs. */
export const MAX_TRACE_FINAL_DIAGNOSTIC_ROWS = 8;
const FINAL_TRACE_DIAGNOSTIC_NOTES = new Set([
  "not-traced-by-reviewer", "disposition-invalid", "model-declared-unknown",
  "coverage-status-mapped",
  "missing-reason", "non-code-reported-unmet", "out-of-scope-reported-unmet",
  "distributed-enforcement-group-uncovered",
  "distributed-topology-overflow",
  "downgraded-no-valid-enforcement-location", "downgraded-no-valid-test-location",
  "structural-citation-line-out-of-range", "structural-proof-unconfirmed",
]);

export function finalTraceFailureLog(trace: RequirementTraceArtifact): string {
  // #1702/#1703: post-#1658 a material unresolved claim is withheld by final
  // disposition WITHOUT setting trace.incomplete (reserved for mechanical
  // refutations). Log it too; otherwise the most common partial has no
  // actionable validator reason in Actions logs.
  const unresolved = trace.rows.filter((row) =>
    (row.disposition === "unverifiable" || row.disposition === "unmet")
    && (trace.incomplete || (row.materiality === "material" && row.resolution === "unresolved")));
  if (unresolved.length === 0) return "";
  const detail = unresolved.slice(0, MAX_TRACE_FINAL_DIAGNOSTIC_ROWS).map((row) => {
    const id = /^req-[a-z0-9]{1,64}$/.test(row.requirement_id) ? row.requirement_id : "invalid-id";
    const proof = [
      "runtime_behavior", "structural_state", "test_required",
      "distributed", "external_state", "documentation", "not_applicable",
    ].includes(row.proof) ? row.proof : "unknown-proof";
    const codes = [...new Set(row.notes.map((note) => note.split(":")[0] ?? "")
      .filter((code) => FINAL_TRACE_DIAGNOSTIC_NOTES.has(code)))].slice(0, 4);
    return `${id}:${row.disposition}/${proof}[${codes.join(",") || "no-diagnostic-code"}]`;
  });
  const omitted = unresolved.length - detail.length;
  return `requirement trace: final unresolved=${unresolved.length}/${trace.rows.length}: ${detail.join("; ")}${omitted > 0 ? `; omitted=${omitted}` : ""}`;
}


function capReason(value: unknown): string {
  if (typeof value !== "string") return "";
  // Control characters (newlines included) never survive into a row: a
  // hostile reason must not be able to forge headings or bullets in the
  // rendered trace section (#959 — the boundary the repair payload used to
  // own is now held at the validator itself, #1658).
  const text = value.replace(/[\x00-\x1f\x7f]/g, " ").trim();
  if (text.length > MAX_REASON_CHARS) return text.slice(0, MAX_REASON_CHARS - 1) + TRUNCATION_MARKER;
  return text;
}

/** Reads and caches each cited file's lines once, so a file cited by several
 * requirements (or both an enforcement and a test location) is read once. */
class FileTextCache {
  private readonly linesByFile = new Map<string, string[] | null>();
  constructor(private readonly workspace: string) {}

  private load(file: string): string[] | null {
    if (this.linesByFile.has(file)) return this.linesByFile.get(file) ?? null;
    let lines: string[] | null = null;
    if (workspaceRegularFile(this.workspace, file)) {
      try {
        const text = readFileSync(workspaceFsPath(this.workspace, file), "utf8");
        if (text === "") {
          lines = [];
        } else {
          const raw = text.split("\n");
          // A trailing newline does not add a phantom line.
          lines = text.endsWith("\n") ? raw.slice(0, -1) : raw;
        }
      } catch {
        lines = null;
      }
    }
    this.linesByFile.set(file, lines);
    return lines;
  }

  lineCount(file: string): number | null {
    const lines = this.load(file);
    return lines === null ? null : lines.length;
  }

  /** The file's lines, or `null` when it is not a readable regular file in
   * the checkout. 1-indexed callers convert via `lines[line - 1]`. */
  lines(file: string): string[] | null {
    return this.load(file);
  }

}

/** Parse and bound a claimed location list; each entry must be a
 * `{file, line}` pair with a non-empty string file and a positive integer
 * line. Malformed entries are dropped rather than failing the whole claim. */
function parseLocations(raw: unknown): TraceLocation[] {
  if (!Array.isArray(raw)) return [];
  const locations: TraceLocation[] = [];
  for (const item of raw) {
    if (locations.length >= MAX_TRACE_LOCATIONS) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const file = record.file;
    const line = record.line;
    if (typeof file !== "string" || file.trim() === "") continue;
    if (typeof line !== "number" || !Number.isInteger(line) || line <= 0) continue;
    locations.push({ file, line });
  }
  return locations;
}

/** True when the location exists at head with the claimed line inside the
 * file's line count. */
function locationValid(loc: TraceLocation, cache: FileTextCache): boolean {
  const count = cache.lineCount(loc.file);
  return count !== null && loc.line <= count;
}

/** True when at least one location in the list exists at head with the
 * claimed line inside the file's line count. */
function anyLocationValid(locations: readonly TraceLocation[], cache: FileTextCache): boolean {
  return locations.some((loc) => locationValid(loc, cache));
}

/** True when at least one location both exists at head AND follows the
 * repository's test/fixture path conventions (`isTestPath`, the same
 * classification the related-code and change-anchors layers use) — a
 * "test" citing a production file is not a regression test. */
function anyTestLocationValid(locations: readonly TraceLocation[], cache: FileTextCache): boolean {
  return locations.some((loc) => isTestPath(loc.file) && locationValid(loc, cache));
}

/** The exact-head location validator as a reusable predicate (#1681 r6):
 * thread and human-review settlement ground their cited evidence against
 * the SAME checkout the requirement trace validates, so there is one
 * reviewed-head truth for every provenance channel. */
export function createHeadLocationValidator(workspace: string): (file: string, line: number) => boolean {
  const cache = new FileTextCache(workspace);
  return (file: string, line: number): boolean => locationValid({ file, line }, cache);
}

/** Generic connective/verb words that never name a requirement's subject —
 * filtered out of candidate subject terms by the scope machinery below
 * (#957/#1346). Domain nouns ("source", "target", "branch", …) are
 * deliberately kept: they are exactly the words that compose real
 * requirement subjects like `sourceSha`/`targetBranch`. */
const TERM_STOPWORDS: ReadonlySet<string> = new Set([
  "the", "a", "an", "and", "or", "of", "to", "from", "in", "on", "at", "for",
  "with", "by", "must", "shall", "should", "not", "no", "is", "are", "was",
  "were", "be", "been", "being", "this", "that", "these", "those", "it",
  "its", "as", "when", "then", "if", "else", "also", "plus", "so", "such",
  "than", "into", "onto", "via", "per", "without", "within", "any", "all",
  "resolve", "resolved", "resolving", "resolves", "bind", "binds", "binding",
  "match", "matches", "matching", "check", "checks", "checking", "verify",
  "verifies", "verifying", "validate", "validates", "validating", "ensure",
  "ensures", "ensuring", "compare", "compares", "comparing",
]);

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export type RequirementProofKind =
  | "runtime_behavior"
  | "structural_state"
  | "test_required"
  | "distributed"
  | "external_state"
  | "documentation";

/** #1658: explicit security/trust-boundary vocabulary. Used ONLY as the
 * applicability veto that keeps a linked-issue requirement in scope when the
 * change shows no affected-boundary connection: false positives here are the
 * safe direction (the row stays in scope and its proof obligation is decided
 * by its own proof class), so the net is deliberately wider than the guard
 * classifier. */
const SECURITY_BOUNDARY_RE =
  /\b(authoriz|authenticat|credential|secret|permissions?|privileges?|trust\s+boundar|allow-?list|deny-?list|sanitize|sanitiz|injection|xss|csrf|vulnerab|exploit|containment|redact|untrusted|path\s+traversal|symlink|privilege\s+escalation)\b/i;

/** #1658: true when the requirement text carries explicit security/trust-
 * boundary vocabulary and must never be narrowed out of scope by
 * applicability. */
export function securityBoundaryRequirement(text: string): boolean {
  return typeof text === "string" && SECURITY_BOUNDARY_RE.test(text);
}

/** Behavioural markers: if the requirement describes what the code DOES (when
 * it fails, what it compares, what it loads), its truth is not a property of
 * file content and must never be classified structural. This veto is what
 * stops a subordinate clause ("must fail when `config.yaml` does not contain
 * `api_key`") from being misread as a state assertion about `config.yaml`. */
const BEHAVIORAL_VETO_RE = /\b(when|whenever|if|unless|upon|during|while|fail|fails|failing|reject|rejects|retry|retries|block|blocks|abort|aborts|throw|throws|load|loads|run|runs|execute|executes|handle|handles|process|processes|validate|validates|enforce|enforces|compare|compares|match|matches|check|checks|verify|verifies|ensure|ensures|assert|asserts|detect|detects|prevent|prevents|allow|allows|permit|permits|emit|emits|invoke|invokes|parse|parses|compute|computes|render|renders|send|sends|fetch|fetches|request|requests|respond|responds|return|returns|exit|exits|crash|crashes|timeout|await|awaits)\b/i;

/** Assertion phrases, matched whole rather than parsed: negation scope in
 * prose is not recoverable with a regex, so the shape is pinned by the phrase
 * itself. A text that matches both sets (or neither) is ambiguous and stays
 * on the strict path. */
const CONTENT_VERBS = "contain|contains|include|includes|list|lists|declare|declares|have|has|exclude|excludes|reference|references|mention|mentions|name|names|specify|specifies|define|defines";
const NEGATIVE_CONTENT_VERBS = "omit|omits|remove|removes|drop|drops|strip|strips|delete|deletes|forbid|forbids|ban|bans";

/** Content assertions, checked against the named file's lines. */
const CONTENT_PRESENT_PHRASES: readonly RegExp[] = [
  new RegExp(`\\b(must|shall|should)\\s+(${CONTENT_VERBS})\\b`, "i"),
  new RegExp(`\\b(must|shall|should)\\s+not\\s+(${NEGATIVE_CONTENT_VERBS})\\b`, "i"),
];
const CONTENT_ABSENT_PHRASES: readonly RegExp[] = [
  new RegExp(`\\b(must|shall|should)\\s+not\\s+(${CONTENT_VERBS})\\b`, "i"),
  new RegExp(`\\b(must|shall|should)\\s+(${NEGATIVE_CONTENT_VERBS})\\b`, "i"),
];
/** Existence assertions, checked against the named path itself. */
const EXISTENCE_PRESENT_RE = /\b(must|shall|should)\s+(exist|be\s+present|be\s+defined)\b/i;
const EXISTENCE_ABSENT_RE = /\b(must|shall|should)\s+(not\s+exist|not\s+be\s+present|be\s+absent|be\s+missing)\b/i;
/** Every verb the structural grammar can assert, bound and unbound. */
const ASSERTION_VERB_ALTERNATION = `${CONTENT_VERBS}|${NEGATIVE_CONTENT_VERBS}|exist|exists|be\\s+present|be\\s+absent|be\\s+missing|be\\s+defined`;
const ASSERTION_VERB_RE = new RegExp(`\\b(${ASSERTION_VERB_ALTERNATION})\\b`, "i");
const BOUND_ASSERTION_VERB_RE = new RegExp(`\\b(must|shall|should)\\s+(not\\s+)?(${ASSERTION_VERB_ALTERNATION})\\b`, "gi");
/** A conjunction inside the assertion region introduces a further clause. */
const CONJUNCTION_RE = /[,;]|\b(and|or|nor|plus|but)\b/i;
const CONJUNCTION_GLOBAL_RE = /[,;]|\b(and|or|nor|plus|but)\b/gi;
/** The clause shapes that demand test coverage, stripped to test the tail. */
const TEST_DEMAND_CLAUSE_RE = new RegExp(
  "\\b(?:must|shall|should|needs?\\s+to|has\\s+to|have\\s+to|is|are|requires?|needs?)?\\s*"
  + "(?:also\\s+)?(?:be\\s+)?(?:covered\\s+by|verified\\s+by|validated\\s+by|checked\\s+by|tested|"
  + "have|has|add|adds|include|includes|provide|provides|require|requires|need|needs)?\\s*"
  + "(?:a|an|the)?\\s*(?:dedicated\\s+|new\\s+|regression\\s+|adversarial\\s+|unit\\s+|integration\\s+|end-to-end\\s+|e2e\\s+)*"
  + "(?:tests?|test\\s+coverage|coverage)\\b",
  "gi",
);
/** Connectives, punctuation and whitespace — nothing on their own. */
const TAIL_FILLER_RE = /[\s,;.:!?]+|\b(?:and|or|nor|plus|but)\b/gi;
/** Every assertion phrase, for locating where the assertion starts. */
const ASSERTION_PHRASES: readonly RegExp[] = [
  ...CONTENT_PRESENT_PHRASES,
  ...CONTENT_ABSENT_PHRASES,
  EXISTENCE_PRESENT_RE,
  EXISTENCE_ABSENT_RE,
];

const QUOTED_TOKEN_RE = /`([^`\n]+)`|"([^"\n]+)"|'([^'\n]+)'/g;
const CONFIG_EXT_RE = /\.(json|ya?ml|toml|ini|cfg|conf|lock|txt|md|xml|csv|env|properties|editorconfig)$/i;

/** A checkout-relative path: absolute paths and `..` components are refused,
 * so a structural proof can only ever read repository state — the same rule
 * the #805 checkout guard applies. */
function isRepoRelativePath(token: string): boolean {
  const trimmed = token.trim();
  if (trimmed === "" || trimmed.startsWith("/")) return false;
  return !trimmed.split("/").includes("..");
}

/** Containment-aware existence for a structural claim.
 *
 * A symlinked component — a direct symlink, a dangling one, or an intermediate
 * directory — makes the path resolve into state the containment guard cannot
 * vouch for, so NEITHER existence nor absence can be asserted from it: fail
 * closed. That is what closes `linked -> outside-dir` plus
 * "`linked/missing.json` must be absent", which would otherwise prove absence
 * by looking through a symlink into external filesystem state.
 *
 * Without symlink traversal, "must exist" is simply the presence of the entry
 * and "must be absent" its absence — a dangling symlink is still an entry, so
 * it cannot be called absent. */
function repoPathSatisfies(presence: boolean, workspace: string, path: string): boolean {
  if (workspacePathHasSymlinkComponent(workspace, path)) return false;
  const exists = workspacePathExists(workspace, path);
  return presence ? exists : !exists;
}

/** A path-shaped token: names a file the checkout can be read for. Bare
 * (unquoted) tokens are accepted for the FILE target only — the asserted
 * literal must be a quoted/backticked token from the requirement text, so the
 * classifier can never invent a literal out of prose and mark a vacuous
 * requirement `met`. */
function looksLikePath(token: string): boolean {
  const trimmed = token.trim();
  if (trimmed === "" || /\s/.test(trimmed) || trimmed.length > 200) return false;
  if (trimmed.includes("/")) return true;
  if (trimmed.startsWith(".")) return true;
  return CONFIG_EXT_RE.test(trimmed);
}

/** The requirement text's backticked/quoted spans (candidate literals and
 * file targets) and its bare word-ish tokens (candidate file targets only). */
function verbatimTokens(text: string): { quoted: string[]; bare: string[] } {
  const quoted: string[] = [];
  for (const match of text.matchAll(QUOTED_TOKEN_RE)) {
    const token = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (token !== "") quoted.push(token);
  }
  const bare = (text.match(/[A-Za-z0-9_.@/+-]+/g) ?? [])
    .map((token) => token.replace(/[.,;:]+$/, ""))
    .filter((token) => token !== "");
  return { quoted, bare };
}

export interface StructuralClaim {
  /** The file the requirement names — must equal the cited location's file. */
  file: string;
  /** The asserted content (verbatim from the requirement), or `file` itself
   * for an existence assertion. */
  literal: string;
  /** true: the literal must be present / the path must exist. */
  presence: boolean;
  mode: "content" | "exists";
}

/** Bounds the asserted literal, so a hostile requirement text cannot push an
 * unbounded subject into the pattern-anchored structural check. */
const MAX_STRUCTURAL_LITERAL_CHARS = 200;

/** The index where the requirement's assertion phrase starts, or -1. */
function firstAssertionIndex(text: string): number {
  let first = -1;
  for (const phrase of ASSERTION_PHRASES) {
    const index = text.search(phrase);
    if (index >= 0 && (first < 0 || index < first)) first = index;
  }
  return first;
}

/**
 * The structural grammar represents exactly ONE modal-bound assertion, with no
 * other assertion verb anywhere in the text.
 *
 * "must contain `foo` and omit debug logging" names a second clause the grammar
 * cannot represent; proving `foo` is present must not certify the whole
 * requirement. The same guard rejects "must exist and contain `foo`" (an
 * unbound `contain`) and two modal-bound clauses
 * ("must contain `foo` and must omit `bar`").
 *
 * Quoted spans are ignored, so a backticked literal that happens to name a verb
 * ("must contain the `omit` key") does not trip it.
 *
 * This is a NAMED-VERB net, so it only catches clauses whose verb it knows.
 * `conjunctiveTailIsRepresentable` is the syntactic rule that actually closes
 * the class; this one is a secondary net over the verbs the grammar models.
 */
function hasExactlyOneRepresentableAssertion(text: string): boolean {
  const unquoted = text.replace(QUOTED_TOKEN_RE, " ");
  if ((unquoted.match(BOUND_ASSERTION_VERB_RE) ?? []).length !== 1) return false;
  return !ASSERTION_VERB_RE.test(unquoted.replace(BOUND_ASSERTION_VERB_RE, " "));
}

/**
 * Split the claim core from the one trailing adjunct the grammar models.
 *
 * A conjunction anywhere inside the assertion region introduces a further
 * clause, and the only such clause the grammar represents is an explicit test
 * demand — which asserts no additional state. The tail must be EXACTLY that
 * adjunct, not merely contain one: once every test-demand clause is stripped,
 * nothing but connectives and punctuation may remain. So
 *
 *   `config.json` must contain `foo`
 *   and enable debug logging
 *   and must add a regression test
 *
 * is refused — the `enable debug logging` clause survives the strip — while
 * `must contain \`foo\` and must have a regression test` keeps its claim.
 *
 * This is deliberately not a verb list: `and enable`, `and use`, `and set`,
 * `and disable` are all caught because `and` starts a clause the grammar
 * cannot represent, whatever verb follows it. Leading prose before the
 * assertion is exempt (it is not part of the claim), and a bare trailing noun
 * ("must contain the `omit` key") carries no conjunction, so it stays valid.
 *
 * Returns the claim text with the adjunct removed, or `null` when the tail is
 * unrepresentable.
 */
function claimCoreWithoutAdjunct(text: string): string | null {
  const from = firstAssertionIndex(text);
  const region = from < 0 ? text : text.slice(from);
  const conjunction = region.search(CONJUNCTION_RE);
  if (conjunction < 0) return text;
  const tail = region.slice(conjunction);
  // A second conjunction means a second clause.
  if ((tail.match(CONJUNCTION_GLOBAL_RE) ?? []).length > 1) return null;
  const residual = tail.replace(TEST_DEMAND_CLAUSE_RE, " ").replace(TAIL_FILLER_RE, " ").trim();
  if (residual !== "") return null;
  return text.slice(0, from + conjunction);
}

/**
 * Derive a structural state claim from a requirement, or `null` when the text
 * is not unambiguously one. Everything that fails to parse — behavioural
 * language, no single named config file, no quoted literal, ambiguous
 * polarity, the file appearing only as a locator after the assertion, or any
 * assertion clause the grammar cannot represent — returns `null`, which routes
 * the requirement to the strict runtime path.
 */
export function structuralStateClaim(text: string): StructuralClaim | null {
  if (BEHAVIORAL_VETO_RE.test(text)) return null;
  // Split off the one modeled adjunct first: it asserts no state of its own,
  // so every remaining check runs against the claim core alone.
  const core = claimCoreWithoutAdjunct(text);
  if (core === null) return null;
  // The claim must be representable in full — one modal-bound assertion and
  // nothing else asserted.
  if (!hasExactlyOneRepresentableAssertion(core)) return null;

  const contentPresent = CONTENT_PRESENT_PHRASES.some((re) => re.test(core));
  const contentAbsent = CONTENT_ABSENT_PHRASES.some((re) => re.test(core));
  const present = contentPresent || EXISTENCE_PRESENT_RE.test(core);
  const absent = contentAbsent || EXISTENCE_ABSENT_RE.test(core);
  // Both or neither ⇒ the polarity is not recoverable; stay strict.
  if (present === absent) return null;

  const { quoted, bare } = verbatimTokens(text);
  // `detectLanguage(...) === "non_source"` is the safety gate: a requirement
  // naming executable source (`src/foo.ts`) is behavioural by construction and
  // never structural, and the `unknown` bucket (extensionless scripts,
  // Dockerfile, Makefile) is excluded too — it admits code.
  const candidates = [...new Set([...quoted, ...bare])]
    .filter(looksLikePath)
    // The proof is repository-state proof, so a target that escapes the
    // checkout (`../outside.json`, `/tmp/outside.json`) is never a structural
    // target — otherwise runner filesystem state could satisfy it.
    .filter(isRepoRelativePath)
    // Ignore files are non-source by construction even when the shared
    // extension list does not enumerate them (`.npmignore`, `.eslintignore`).
    .filter((token) => detectLanguage(token) === "non_source" || isIgnoreFile(token));
  // Exactly one named file. Two candidates means one of them would be read as
  // the other's literal ("`a.json` and `b.json` must contain `x`" would check
  // a.json for the string "b.json"), which is how a multi-file requirement
  // turns into a vacuous `met`.
  if (candidates.length !== 1) return null;
  const file = candidates[0] as string;

  // The file must be the SUBJECT of the assertion, not a locator. In
  // "`config.yaml` must contain `x`" the file precedes the assertion; in
  // "error responses must not include `stack_trace` in `sample.json`" it
  // follows it, and the assertion is about runtime behaviour, not that file.
  const fileIndex = text.indexOf(file);
  const assertionIndex = firstAssertionIndex(text);
  if (fileIndex < 0 || assertionIndex < 0 || fileIndex > assertionIndex) return null;

  // The claim must represent the WHOLE assertion. A compound requirement can
  // only be partially re-derived from one literal, so it stays on the strict
  // path rather than certifying a subset of what it asserts.
  const existenceAsserted = EXISTENCE_PRESENT_RE.test(core) || EXISTENCE_ABSENT_RE.test(core);
  const contentVerbPresent = new RegExp(`\\b(${CONTENT_VERBS}|${NEGATIVE_CONTENT_VERBS})\\b`, "i").test(core);
  // "must exist and contain `k`" (no repeated modal) would otherwise collapse
  // to an existence-only proof and drop the containment half.
  if (existenceAsserted && contentVerbPresent) return null;

  // Quoted tokens other than the file are the asserted literals.
  const literals = quoted.filter((token) => token.trim() !== "" && token !== file);

  // Existence mode only when there is no content clause to check as well.
  if (!contentPresent && !contentAbsent) {
    // An existence claim asserts exactly one thing about exactly one path.
    if (literals.length !== 0) return null;
    return { file, literal: file, presence: present, mode: "exists" };
  }

  // A content claim asserts exactly one literal: "must contain `a` and `b`"
  // cannot be certified by proving `a` alone.
  if (literals.length !== 1) return null;
  const literal = literals[0] as string;
  if (literal.length > MAX_STRUCTURAL_LITERAL_CHARS) return null;
  // The literal must not itself be a config file target, or a requirement
  // naming two config files degrades into a file-existence check.
  if (detectLanguage(literal) === "non_source" || isIgnoreFile(literal)) return null;
  return { file, literal, presence: present, mode: "content" };
}

/** Bounds the pattern lines fed to the glob matcher, so a pathological
 * checkout line cannot drive the regex engine into backtracking. Over-long
 * lines are treated as a match instead (see below). */
const MAX_GLOB_PATTERN_CHARS = 500;

/** Ignore-style files — dotfiles whose name ends in `ignore` — whose lines are
 * glob patterns rather than literals. The leading dot is required: an
 * extensionless file that merely ends in `-ignore` is not an ignore file and
 * must not slip past the non-source gate. */
function isIgnoreFile(file: string): boolean {
  const trimmed = file.trim().toLowerCase();
  return /^\.[a-z0-9-]*ignore$/.test(trimmed.slice(trimmed.lastIndexOf("/") + 1));
}

/** A literal occurrence that is not merely part of a longer identifier:
 * `enable_audit_log` must not be satisfied by `enable_audit_logger`. The
 * boundary is only required on the side where the literal itself is
 * identifier-shaped, so a path like `assets/` still matches `foo/assets/bar`. */
function containsLiteralToken(line: string, literal: string): boolean {
  const identifierChar = /[A-Za-z0-9_]/;
  const needsBefore = identifierChar.test(literal.charAt(0));
  const needsAfter = identifierChar.test(literal.charAt(literal.length - 1));
  for (let index = line.indexOf(literal); index >= 0; index = line.indexOf(literal, index + 1)) {
    const before = index === 0 ? "" : (line[index - 1] as string);
    const after = index + literal.length >= line.length ? "" : (line[index + literal.length] as string);
    if ((!needsBefore || !identifierChar.test(before)) && (!needsAfter || !identifierChar.test(after))) return true;
  }
  return false;
}

/**
 * `presence: true` — the literal must genuinely appear, so this is a
 * containment test: a hit is real evidence, and a miss fails closed. Blank,
 * comment and `!`-negation lines assert no content of their own, so they never
 * count, and the match is token-bounded so a key is not satisfied by a longer
 * key that merely begins with it.
 */
function lineMentionsLiteral(line: string, literal: string): boolean {
  const trimmed = line.trim();
  if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith("//") || trimmed.startsWith("!")) return false;
  return containsLiteralToken(line, literal);
}

/**
 * `presence: false` — the literal must genuinely be ABSENT, so this
 * OVER-approximates "mentions": comments and `!`-un-ignore lines cannot
 * exclude anything, a line whose glob metacharacters stripped away names the
 * literal (`dist*` excludes `dist/`), and — in an ignore file, where lines ARE
 * patterns — an unmodellable or over-long pattern counts too.
 * Over-approximating here can only ever cost a fail-closed `unverifiable`,
 * never a wrong `met`.
 */
function lineExcludesLiteral(line: string, literal: string, ignoreFile: boolean): boolean {
  const trimmed = line.trim();
  if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith("!")) return false;
  if (line.includes(literal)) return true;
  const bare = trimmed.replace(/\/+$/, "");
  const target = literal.replace(/\/+$/, "");
  if (bare !== "" && bare === target) return true;
  // `dist*` / `dist**` / `**/dist/` all name the literal once the wildcards go.
  const stripped = trimmed.replace(/[*?]/g, "");
  if (target !== "" && (stripped === target || stripped === `/${target}` || stripped.startsWith(`${target}/`) || stripped.startsWith(`/${target}/`))) {
    return true;
  }
  if (!ignoreFile) return false;
  // A pattern this matcher cannot model could still match — assume it does.
  if (trimmed.includes("[") || trimmed.includes("\\") || trimmed.length > MAX_GLOB_PATTERN_CHARS) return true;
  return target !== "" && (globPatternMatches(trimmed, target) || globPatternMatches(bare, target));
}

/** gitignore-ish glob match: a double star crosses `/`, `*` and `?` do not,
 * a leading double-star slash group is optional, and a leading slash anchors
 * to the root. An approximation used only in the fail-closed direction
 * (`lineExcludesLiteral`). */
function globPatternMatches(pattern: string, target: string): boolean {
  const anchored = pattern.startsWith("/");
  const body = anchored ? pattern.slice(1) : pattern;
  let source = "";
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index] as string;
    if (char === "*") {
      if (body[index + 1] === "*") {
        if (body[index + 2] === "/") { source += "(?:.*/)?"; index += 2; }
        else { source += ".*"; index += 1; }
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += escapeRegExp(char);
    }
  }
  const prefix = anchored ? "^" : "^(?:.*/)?";
  try {
    return new RegExp(`${prefix}${source}(?:/.*)?$`).test(target);
  } catch {
    return false;
  }
}

/**
 * The #985 structural proof: the cited location must be the file the
 * requirement names, and the requirement's assertion must actually hold in the
 * checkout. The model contributes the citation; the truth is re-derived here.
 */
function structuralProofHolds(
  claim: StructuralClaim,
  cache: FileTextCache,
  workspace: string,
): boolean {
  // An existence claim's evidence is the path itself, contained to the
  // checkout.
  if (claim.mode === "exists") return repoPathSatisfies(claim.presence, workspace, claim.file);
  const lines = cache.lines(claim.file);
  if (lines === null) return false;
  const ignoreFile = isIgnoreFile(claim.file);
  const mentioned = lines.some((line) => claim.presence
    ? lineMentionsLiteral(line, claim.literal)
    : lineExcludesLiteral(line, claim.literal, ignoreFile));
  return claim.presence ? mentioned : !mentioned;
}

/** A structural citation names the FILE — the line is not the evidence, so the
 * citation is accepted as file-level provenance. A non-empty file must still
 * have the cited line in range, so a fabricated line number cannot persist on
 * a `met` row; an empty file, and a satisfied "must be absent" (no file to
 * cite), are the deliberate exceptions. */
function structuralCitationLineInRange(cited: TraceLocation, claim: StructuralClaim, cache: FileTextCache): boolean {
  const count = cache.lineCount(claim.file);
  if (count === null) return true;
  return count === 0 || cited.line <= count;
}

function normalizeRepoPath(path: string): string {
  return path.replace(/^\.\//, "");
}

/** The requirement text explicitly demands a test. Detected independently of
 * the structural classification, so a requirement can be BOTH structural and
 * test-demanding — the state check then replaces the predicate requirement and
 * the test evidence is additionally required. A test *artifact* (such as a
 * CI "test leg") is not itself a demand to author a regression test: treating
 * it as one adds an artificial proof obligation to unrelated runtime code. */
export function explicitlyRequiresTest(text: string): boolean {
  // #1702/#1703 organic review: acceptance bullets also demand tests with
  // the TEST as grammatical subject, not after the modal: "Tests for stale
  // heads..." and "Regression tests must cover ...". Without this arm, the
  // trusted trace plan budgets only an implementation read, so the reviewer
  // can close without reading any tests and then report the test requirement
  // unknown. Match a narrow test-first construction, never generic phrases
  // about a CI "test leg" or tests merely passing.
  if (/^\s*(?:(?:regression|adversarial|unit|integration|end-to-end|e2e)\s+)?tests?\s+for\b/i.test(text)) return true;
  if (/\b(?:(?:regression|adversarial|unit|integration|end-to-end|e2e)\s+)?tests?\s+(?:must|shall|should|need(?:s)?\s+to|are\s+required\s+to)\s+(?:cover|exercise|assert|verify|validate|demonstrate|include|test|prove|capture|replay)\b/i.test(text)) return true;
  const demand = /\b(must|shall|should|required?|needs?|requires?|mandatory|have to|has to)\b/i.test(text);
  if (!demand) return false;
  if (/\btests?\s+coverage\b/i.test(text)) return true;
  if (/\bcovered\s+by\s+(a|an|the)?\s*(regression|adversarial|unit|integration|end-to-end|e2e)?\s*tests?\b/i.test(text)) return true;
  return /\b(must|shall|should|required?|needs?|requires?|have|has|include|includes|add|adds|provide|provides)\b[^.;]{0,60}\b(regression|adversarial|unit|integration|end-to-end|e2e)?\s*tests?\b(?![\s/]*(job|step|fixture|fixtures|data|runner|harness|matrix|legs?|dir|directory|folder))/i.test(text);
}

// ---------------------------------------------------------------------------
// #1062: non-code proof domains — external/future outcomes and PR metadata.
//
// #874/#985 demand that a `met` trace a requirement to a runtime predicate AND
// a regression test. That is exactly right for BEHAVIOURAL requirements, but it
// is the wrong shape for a criterion whose truth is not a property of the code
// at head. PR #1060 is the motivating false block: a Python-test-cleanup PR was
// held at `review_result=partial` with 9/11 rows `unverifiable` because its
// linked-issue acceptance criteria included process and external items — an
// inventory recorded in the PR description, the preservation of external
// workflows / CI green state, and whether an UNRELATED pull request (#1052)
// would merge in the future. None of those has a code predicate a unit test
// could exercise, so each was reported `unverifiable` and folded into
// `required_checks=incomplete`, withholding an approval the code itself earned.
//
// This is a proof-DOMAIN distinction, not a waiver: the classifier reads the
// ledger requirement text (never a model field, so the model cannot authorise
// itself out of a mandatory code proof) and only ever CARVES OUT the two shapes
// below. Everything it cannot place unambiguously falls through to the strict
// runtime path, exactly like `structuralStateClaim`. A genuine implementation
// obligation is never pending: any code-action/enforcement verb, any named
// source/test path, or an explicit test demand vetoes the row out of the
// non-code domain and keeps a hostile/empty/non-enforcing claim blocking.
// ---------------------------------------------------------------------------

export type NonCodeProofDomain = "external_state" | "documentation";

/** Code-action / enforcement verbs that make a requirement an IMPLEMENTATION
 * obligation no matter what process or external words surround it. Two groups:
 * the security/crypto/compare core (#854-adjacent), and the publish/report/ship
 * verbs this product's OWN pipeline performs (it reports status checks, ships
 * releases) — without the second group a real obligation like "publish a green
 * status check on pull request #1000" or "ship the release once CI is green"
 * would ride the external-state signal out of strict proof. The softer verbs
 * (`check`, `run`, `load`, …) are NOT here because they co-occur with the
 * external-system wording this domain recognizes ("CI checks must stay green").
 * The veto is safe in only the fail-closed direction: it can keep a genuinely
 * external criterion strict (it stays blocking, the conservative outcome), never
 * the reverse. */
const NON_CODE_VETO_RE = /\b(implement[sd]?|compar\w+|hash(?:es|ing)?|encod\w+|decod\w+|authenticat\w+|authori[sz]\w+|redact\w*|saniti[sz]\w*|escap\w+|signature|fingerprint|tokens?|secrets?|credentials?|validat\w*|verif\w+|enforce\w+|assert\w*|throw\w*|reject\w*|guard\w*|allow\w*|deny\w*|permit\w*|forbid\w*|prevent[s]?|report[s]?|publish(?:es|ed|ing)?|pos(?:t|ts|ted|ting)|deploy(?:s|ed|ing)?|print(?:s|ed|ing)?|emit(?:s|ted|ting)?|upload(?:s|ed|ing)?|ship(?:s|ped|ping)?|releas\w+|pars(?:e|es|ed|ing))\b/i;

/** #1095: a TEST-EXECUTION OUTCOME demand — the requirement asks whether tests
 * pass (or the suite is green), not that code enforce something. This is the
 * miso-gallery#543 shape: an acceptance criterion reading "tests/... and
 * tests/... pass with only import-path updates" names four test paths as the
 * SUBJECT of a passing outcome; the named-path veto below would otherwise read
 * those subjects as implementation obligations and hold a green run at
 * `unverifiable`. Whether the tests pass is observable only by executing them
 * (the CI gate's exact-head conclusion, surfaced in the advisory's diagnostic
 * notes), never from checkout inspection — so the row is `external_state` and
 * pends as a non-blocking advisory, exactly like the #1062 external-CI rows.
 * Deliberately narrow: the pass/green verb must FOLLOW a tests/suite subject
 * within one clause span, so "tests must exercise the new boundary" (a code
 * demand) and "feature tests must be added" (a test demand, caught upstream)
 * stay strict; phrasal passes ("pass through the proxy") are excluded; and the
 * code-verb veto above still runs first, so any enforcement vocabulary in the
 * row keeps it on the strict path. */
const TEST_EXECUTION_OUTCOME_RE = /\b(?:tests?[\w./-]*|(?:test\s+|full\s+)?suite)\b[^.;]{0,200}?\bpass(?:es|ed|ing)?\b(?!\s*(?:through|along|over|under|across|between)\b)/i;

/** An external system whose state this review cannot own — CI, an external
 * workflow, or an unrelated pull request — but ONLY when the requirement frames
 * it as explicitly external/unrelated. A bare `CI` or `PR #N` mention is not
 * enough: this product's own requirements are full of CI/PR vocabulary, so
 * "make CI green" or "report a status check on PR #1000" must stay on the strict
 * path. Requiring the modifier keeps the carve-out genuinely about a dependency
 * the review does not control (the #1060 case: "external workflows", "unrelated
 * pull request #1052"). */
const EXTERNAL_SUBJECT_RE = /\b(?:external|unrelated|separate|independent|another|upstream|the\s+base)\b(?:[^.]){0,40}?\b(?:CI|continuous integration|workflows?|checks?|pull[\s-]requests?|PR)\b/i;

/** A state/outcome word that turns an external subject into a completed- or
 * future-state claim rather than a passing mention. */
const EXTERNAL_OUTCOME_RE = /\b(green|passing|passed|passes|status|merge[sd]?|merging|land(?:ed|s|ing)?|succes\w+)\b/i;

/** The recording TARGET of a documentation obligation: the place content is
 * asked to be recorded (PR description / body, README, CHANGELOG, docstring,
 * docs). Naming this artifact is what distinguishes "record X in the PR
 * description" (a metadata obligation) from "the audit logger must record the
 * actor" (a runtime logging obligation) — the bare verb alone is never enough.
 *
 * #1062 review follow-up: the target ALSO selects the proof SOURCE. A literal
 * recorded in the PR body proves only a PR-metadata obligation; "README must
 * document X" is satisfied by the README in the exact-head checkout, not by
 * the description mentioning X. The two target groups are therefore matched
 * separately and never cross-confirmed. */
const PR_BODY_TARGET_RE = /\b(PR description|pull[\s-]request description|PR body|pull[\s-]request body)\b/i;
const CHECKOUT_DOC_TARGET_RE = /\b(README|CHANGELOG|docstring|documentation|docs)\b/i;
const DOC_TARGET_RE = /\b(PR description|pull[\s-]request description|PR body|pull[\s-]request body|README|CHANGELOG|docstring|documentation|docs)\b/i;

/** A recording verb, required alongside {@link DOC_TARGET_RE}. */
const DOC_VERB_RE = /\b(document(?:ed|ation|s)?|record(?:ed|s|ing)?|inventor(?:y|ied|ies)|captured?|note(?:d|s)?)\b/i;

/** #1690 (organic #1695 re-review): the two halves of the tracker-bookkeeping
 * subject — a REFERENCE to a tracked record (an issue/umbrella/epic/tracker
 * noun, an acceptance-box/checklist surface) and a BOOKKEEPING-state word
 * (reopened, boxes ticked or unchecked, a follow-up note, umbrella
 * accounting). Both must occur within one bounded clause span, so a runtime
 * obligation that merely mentions a tracker noun in another sentence stays
 * strict; `ticket` is deliberately absent (this product's own forge
 * vocabulary uses it for real entities). */
const TRACKER_NOUN_SRC = String.raw`(?:issues?|umbrellas?|epics?|trackers?|backlog|acceptance\s+(?:boxes?|criteria|checklists?)|check-?boxes?|checklists?|boxes?)`;
const TRACKER_STATE_SRC = String.raw`(?:re-?open\w*|tick(?:ed|s)?|untick\w*|unchecked|checked[- ]?off|follow[- ]?up(?:\s+notes?)?|bookkeep\w*)`;
const TRACKER_BOOKKEEPING_RE = new RegExp(
  `\\b(?:${TRACKER_NOUN_SRC})\\b[^.;]{0,120}?\\b${TRACKER_STATE_SRC}\\b|\\b${TRACKER_STATE_SRC}\\b[^.;]{0,120}?\\b(?:${TRACKER_NOUN_SRC})\\b`,
  "i",
);

/** #1690 (organic #1695 re-review, #1695 round-5 review): the recorded
 * RELEASE surface — "release notes" / "release-notes" — is post-merge
 * project-record state ONLY when the record's CONTENT/STATE is what the
 * requirement governs (what the notes claim, document, omit, contain), and
 * no implementation agent is paired with the record. The three-way shape is
 * subject/phase-based, never a phrase exception:
 * - {@link RELEASE_RECORD_RE} — the record itself is named;
 * - {@link RELEASE_RECORD_CONTENT_RE} — a content/state framing verb, so a
 *   generator demand ("release notes must be generated by the workflow",
 *   no content framing) stays strict;
 * - {@link RELEASE_RECORD_MACHINE_RE} — an implementation agent or verb
 *   (renderer, generator, job, publisher, render/build/upload …) paired
 *   with the record keeps the row STRICT: behavior of a release-notes
 *   generator/renderer/job/publisher is runtime territory, the mirror
 *   image of the bookkeeping bug. `ship` is deliberately NOT in this list:
 *   the record's own name legitimately carries the participle ("release
 *   notes for the version shipping this"), and every actual ship predicate
 *   is already held strict by the UNMODIFIED code-verb veto — so the
 *   machine check never re-reads that participle as an agent, and the veto
 *   keeps its full strength with no phrase-specific escape. */
const RELEASE_RECORD_RE = /\brelease[\s-]+notes?\b/i;
const RELEASE_RECORD_CONTENT_RE = /\b(?:claim\w*|document\w*|record\w*|mention\w*|describ\w*|omitted?|omits?|contain\w*|listed?|listing|states?|stated|declaring?)\b/i;
const RELEASE_RECORD_MACHINE_SRC = String.raw`(?:render\w*|generat\w*|publish\w*|build\w*|upload\w*|deploy\w*|writ\w*|print\w*|emit\w*|assembl\w*|jobs?|workflows?|pipelines?|scripts?|commands?|runners?|bots?|automation|renderer|generator|writer|builder|publisher|updater)`;
const RELEASE_RECORD_MACHINE_RE = new RegExp(
  String.raw`\brelease[\s-]+notes?[^.;]{0,60}?\b` + RELEASE_RECORD_MACHINE_SRC + String.raw`\b|\b`
    + RELEASE_RECORD_MACHINE_SRC + String.raw`\b[^.;]{0,60}?\brelease[\s-]+notes?\b`,
  "i",
);

/**
 * Classify a requirement into a non-code proof domain, or `null` when it is a
 * code/test-verifiable implementation obligation (the strict path). Fail-closed:
 * the only way OUT of strict proof is an affirmative, *explicitly external*,
 * *test-execution-outcome*, or *documenting-into-a-named-artifact* signal — in
 * the presence of NO code verb and NO explicit test demand. The model
 * contributes nothing here.
 */
export function nonCodeProofDomain(text: string): NonCodeProofDomain | null {
  // A mandatory test/regression/security obligation is never non-code.
  if (explicitlyRequiresTest(text)) return null;
  const { quoted, bare } = verbatimTokens(text);
  const namedTokens = [...new Set([...quoted, ...bare])];
  // #1690 (organic #1695 re-review): the recorded RELEASE surface, when the
  // record's CONTENT/STATE is the subject and no implementation agent is
  // paired with it — post-merge project-record state, advisory (`pending`),
  // never merge-gating. Checked BEFORE the code-verb veto because the
  // record's own name ("release notes for the version shipping this")
  // legitimately carries a participle the veto would otherwise read as an
  // action demand — the subject/phase shape above, not a phrase exception
  // in the veto, is what keeps this narrow. A machine pairing (renderer/
  // generator/job + render/generate/ship verbs) or a named source path
  // keeps the row STRICT below.
  if (
    RELEASE_RECORD_RE.test(text)
    && RELEASE_RECORD_CONTENT_RE.test(text)
    && !RELEASE_RECORD_MACHINE_RE.test(text)
  ) {
    return "external_state";
  }
  // Any implementation/enforcement/publish verb (incl. security/crypto terms) is strict.
  if (NON_CODE_VETO_RE.test(text)) return null;
  // Naming real source or a non-test path is an implementation obligation.
  // #1095 review: checked BEFORE the test-execution signal so a compound
  // requirement ("`app.py` must define `X`; the existing tests pass
  // unchanged") cannot ride its tests-pass clause out of strict proof — only
  // requirements whose named paths are ALL test subjects may pend. The path
  // predicate is broader than `looksLikePath` here (any dotted source-style
  // token counts), so a quoted `app.py` is caught even though `.py` is not a
  // config extension; over-counting a prose token as a path only ever fails
  // CLOSED (the row stays strict), never pends.
  const pathish = (token: string): boolean =>
    looksLikePath(token) || (token.includes(".") && detectLanguage(token) !== "non_source");
  const namesSourcePath = namedTokens.some((token) => {
    if (!pathish(token) || isTestPath(token)) return false;
    // #1690 (the organic #1695 re-review): a PROSE-document reference names a
    // recording surface, not an implementation obligation — the same class
    // `isProseDocumentPath` draws for #1600. The line-suffixed ledger shape
    // (`README.md:151`) is the exact organic failure: without stripping the
    // suffix, `detectLanguage` reads the extension as `md:151` ("unknown") and
    // misclassifies the doc reference as a source path, vetoing a
    // bookkeeping criterion into strict proof.
    if (isProseDocumentPath(token.replace(/:\d+$/, ""))) return false;
    return detectLanguage(token) !== "non_source";
  });
  if (namesSourcePath) return null;
  // #1095: a test-execution outcome ("tests/... pass with only import-path
  // updates") is external state — observable only by running the tests — and
  // the four #543 criteria name test paths as the subject of the outcome. See
  // TEST_EXECUTION_OUTCOME_RE for the narrow shape and its exclusions.
  if (TEST_EXECUTION_OUTCOME_RE.test(text)) return "external_state";
  // Naming a test path with no test-execution outcome is a test demand.
  if (namedTokens.some((token) => looksLikePath(token) && isTestPath(token))) return null;
  // #1690 (the organic #1695 re-review): ISSUE/UMBRELLA BOOKKEEPING is
  // external state. The requirement governs the state of a tracked record
  // itself (acceptance boxes ticked, a follow-up note left on the issue, an
  // umbrella reopened) — a fact observable only in the tracker surface,
  // never from the head checkout, so it stays advisory (`pending`) and can
  // never become a merge-gating material unknown merely because the
  // requirement names a documentation path. Deterministic and subject-shaped
  // (a tracker reference near a bookkeeping-state word) — never an issue
  // number or a specific phrase, and the code-verb/test vetoes above still
  // keep a genuine code obligation strict. The RELEASE follow-up class is
  // handled by the pre-veto release-record shape above.
  if (TRACKER_BOOKKEEPING_RE.test(text)) return "external_state";
  // External/future state: an explicitly-external system subject AND a state/outcome word.
  if (EXTERNAL_SUBJECT_RE.test(text) && EXTERNAL_OUTCOME_RE.test(text)) return "external_state";
  // Documentation: a recording verb INTO a named documentation/metadata artifact.
  if (DOC_TARGET_RE.test(text) && DOC_VERB_RE.test(text)) return "documentation";
  return null;
}

/** The single checkable literal a documentation obligation names — a quoted
 * token that is not itself a repository path — or `null` when the requirement
 * asserts no verifiable string (pure prose like "record the inventory"). */
function documentationLiteral(text: string): string | null {
  const { quoted } = verbatimTokens(text);
  const candidates = [...new Set(quoted
    .map((token) => token.trim())
    .filter((token) => token !== "" && !looksLikePath(token) && detectLanguage(token) !== "non_source"))];
  if (candidates.length !== 1) return null;
  const literal = candidates[0] as string;
  return literal.length > MAX_STRUCTURAL_LITERAL_CHARS ? null : literal;
}

/** True when `literal` occurs as a bounded token anywhere in `text` (checked
 * line by line so the token-boundary rule is reused). */
function literalRecordedIn(text: string, literal: string): boolean {
  for (const line of text.split("\n")) {
    if (containsLiteralToken(line, literal)) return true;
  }
  return false;
}

/** Which trusted source a documentation obligation's target names. `pr_body`
 * (PR description/body — the author's own recording surface), `checkout_doc`
 * (a repository artifact read from the exact-head checkout: README, CHANGELOG,
 * docs), or `mixed` when the text names both — an obligation spanning two
 * sources is never confirmable from one, so it stays advisory. */
export type DocumentationProofSource = "pr_body" | "checkout_doc" | "mixed";

export function documentationProofSource(text: string): DocumentationProofSource {
  const prBody = PR_BODY_TARGET_RE.test(text);
  const checkout = CHECKOUT_DOC_TARGET_RE.test(text);
  if (prBody && checkout) return "mixed";
  return prBody ? "pr_body" : "checkout_doc";
}

/* Bounds for the checkout-documentation scan: the search is bounded work over
 * a repository checkout, not a full-tree walk. A requirement whose doc lives
 * beyond these bounds simply stays `pending` (advisory) — the scan can only
 * ever CONFIRM a `met`, never manufacture a block. */
const DOC_SCAN_MAX_ENTRIES = 500;
const DOC_SCAN_MAX_FILES = 64;
const DOC_SCAN_MAX_DEPTH = 4;
/** Unlike model-triggered citations, these reads happen automatically for
 * every documentation row, so each candidate is size-capped: a hostile
 * multi-GB README must not inflate every validation. An oversized (or
 * symlinked) candidate simply drops out and the row stays advisory. */
export const DOC_SCAN_MAX_FILE_BYTES = 512 * 1024;
const DOC_TEXT_EXT_RE = /\.(?:md|markdown|rst|txt|adoc)$/i;

/** `lstat` gate for a scan candidate: regular file (never followed through a
 * link) within the read cap. Containment itself is still enforced per-read by
 * the citation reader's own `workspaceRegularFile` guard. */
function docCandidateReadable(workspace: string, file: string): boolean {
  try {
    const stat = lstatSync(workspaceFsPath(workspace, file));
    return stat.isFile() && stat.size <= DOC_SCAN_MAX_FILE_BYTES;
  } catch {
    return false;
  }
}

/** Deterministic, bounded candidate list of checkout documentation files a
 * requirement's target words name: root-level `README*` / `CHANGELOG*` for
 * those targets, plus root-level docs and the `docs/` tree for a generic
 * documentation/docs target. A docstring-only target has no bounded trusted
 * source (the string lives inside unnamed source), so it yields no candidates
 * and the row stays advisory. Symlinked entries are skipped — the scan never
 * reads through a link, matching the citation reader's own guards. */
function checkoutDocumentationFiles(workspace: string, text: string): string[] {
  const wantsReadme = /\bREADME\b/i.test(text);
  const wantsChangelog = /\bCHANGELOG\b/i.test(text);
  const wantsDocs = /\b(?:documentation|docs)\b/i.test(text);
  if (!wantsReadme && !wantsChangelog && !wantsDocs) return [];
  const out: string[] = [];
  let scanned = 0;
  let root: import("node:fs").Dirent<string>[];
  try {
    root = readdirSync(workspace, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of root) {
    if (scanned >= DOC_SCAN_MAX_ENTRIES || out.length >= DOC_SCAN_MAX_FILES) break;
    scanned += 1;
    if (!entry.isFile()) continue;
    if (wantsReadme && /^readme(\.\w+)?$/i.test(entry.name)) {
      if (docCandidateReadable(workspace, entry.name)) out.push(entry.name);
    } else if (wantsChangelog && /^changelog(\.\w+)?$/i.test(entry.name)) {
      if (docCandidateReadable(workspace, entry.name)) out.push(entry.name);
    } else if (wantsDocs && DOC_TEXT_EXT_RE.test(entry.name)) {
      if (docCandidateReadable(workspace, entry.name)) out.push(entry.name);
    }
  }
  if (wantsDocs && scanned < DOC_SCAN_MAX_ENTRIES && out.length < DOC_SCAN_MAX_FILES
    && !workspacePathHasSymlinkComponent(workspace, "docs")) {
    const walk = (dir: string, prefix: string, depth: number): void => {
      if (scanned >= DOC_SCAN_MAX_ENTRIES || out.length >= DOC_SCAN_MAX_FILES || depth > DOC_SCAN_MAX_DEPTH) return;
      let entries: import("node:fs").Dirent<string>[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (scanned >= DOC_SCAN_MAX_ENTRIES || out.length >= DOC_SCAN_MAX_FILES) return;
        scanned += 1;
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          walk(`${dir}/${entry.name}`, `${prefix}${entry.name}/`, depth + 1);
          continue;
        }
        if (entry.isFile() && DOC_TEXT_EXT_RE.test(entry.name) && docCandidateReadable(workspace, `${prefix}${entry.name}`)) {
          out.push(`${prefix}${entry.name}`);
        }
      }
    };
    walk(`${workspace}/docs`, "docs/", 1);
  }
  return out;
}

/**
 * #1062: resolve the disposition for a requirement in a non-code proof domain.
 *
 * The model NEVER supplies the domain, and a non-code `met` is never a code
 * proof. The rules, in order:
 *
 * - A well-formed `unmet` (a non-empty reason) is the reviewer reporting a real
 *   failing external/documentation condition, so it is honored as a blocking
 *   `unmet` — the domain never launders a reported gap into an advisory.
 * - `documentation` targeting the PR description/body whose single quoted
 *   literal is positively present in the trusted PR body is `met` (the
 *   obligation is literally "record X in the description", so recording X in
 *   the body IS its fulfillment). #1062 review follow-up: a documentation
 *   obligation targeting a checkout artifact (`README must document X`) is
 *   confirmed ONLY from that artifact in the exact-head checkout — the PR body
 *   describing X is not the README containing X, and confirming across sources
 *   would grant positive proof from the wrong source. A target naming both
 *   sources, a docstring target (no bounded trusted source), a missing
 *   literal, and any failed confirmation all stay `pending`, never a
 *   cross-source or fabricated `met`.
 * - Everything else — prose-only documentation with no confirmable literal, and
 *   every external/future outcome — is `pending`: a distinct advisory condition
 *   surfaced to the author that does not fold into `required_checks=incomplete`
 *   and is never rendered as a blocking trace failure.
 *
 * Conservative by construction: nothing here can grant a code-style `met` to an
 * external/future outcome, and a genuine code obligation is vetoes out of the
 * domain upstream (`nonCodeProofDomain`), so it can only ever reach `unverifiable`.
 */
function nonCodeDisposition(
  domain: NonCodeProofDomain,
  text: string,
  modelDisposition: string | null,
  modelReason: string,
  hasValidCitation: boolean,
  prBody: string | null,
  cache: FileTextCache,
  workspace: string,
  notes: string[],
): string {
  // A reported failure is a real gap on ANY domain. Mirror the strict path's
  // fail-closed reason rule: an `unmet` with no reason is not silently advisory —
  // it degrades to `unverifiable`, which blocks, exactly as a bare `unmet` does
  // for a code requirement.
  if (modelDisposition === "unmet") {
    if (modelReason === "") {
      notes.push("missing-reason");
      return "unverifiable";
    }
    notes.push("non-code-reported-unmet");
    return "unmet";
  }
  if (modelDisposition === "not_applicable") {
    if (!hasValidCitation) {
      notes.push("not-applicable-no-valid-citation");
      return "unverifiable";
    }
    if (modelReason === "") {
      notes.push("missing-reason");
      return "unverifiable";
    }
    return "not_applicable";
  }
  if (domain === "documentation") {
    const source = documentationProofSource(text);
    if (source === "mixed") {
      // Names both a PR-metadata and a checkout-document target: one source
      // cannot prove the other's half, so the row stays advisory instead of
      // borrowing confirmation from either.
      notes.push("documentation-pending-mixed-target");
      return PENDING_DISPOSITION;
    }
    const literal = documentationLiteral(text);
    if (source === "pr_body") {
      // The PR body is the author's OWN recording surface for this obligation
      // ("record X in the description"), so its presence is genuine proof — but
      // ONLY for a documentation obligation; a code obligation cannot reach this
      // domain (`nonCodeProofDomain` requires a named doc/metadata target and vetoes
      // every code verb). With no trusted body, or no confirmable literal, it stays
      // a non-blocking `pending`, never a fabricated code `met`.
      if (literal !== null && prBody !== null && literalRecordedIn(prBody, literal)) {
        notes.push("documentation-verified-in-pr-body");
        return "met";
      }
      notes.push("documentation-pending-unconfirmed");
      return PENDING_DISPOSITION;
    }
    // checkout_doc: confirm the literal ONLY from the named artifact class in
    // the exact-head checkout. The PR body is never consulted here — a
    // description claiming "the README documents X" is exactly the wrong-source
    // self-certification this fix exists to refuse. No candidates, unreadable
    // candidates, or a missing literal all stay advisory.
    if (literal !== null) {
      for (const file of checkoutDocumentationFiles(workspace, text)) {
        const lines = cache.lines(file);
        if (lines === null) continue;
        if (literalRecordedIn(lines.join("\n"), literal)) {
          notes.push("documentation-verified-in-checkout");
          return "met";
        }
      }
      notes.push("documentation-pending-checkout-unconfirmed");
      return PENDING_DISPOSITION;
    }
    notes.push("documentation-pending-unconfirmed");
    return PENDING_DISPOSITION;
  }
  notes.push("external-state-pending");
  return PENDING_DISPOSITION;
}

/** Duck-typed in-scope ledger entry: the persisted artifact shape
 * (`requirement-ledger.json`, snake_case) or the internal camelCase form —
 * only `id`/`text`/`kind` are read, so either serialization works. */
export interface TracedLedgerEntry {
  id: string;
  text: string;
  kind: string;
}

/** #1600: how many distinct standards provenance refs a scope decision will
 * consider per requirement — bounded so a hostile ledger cannot grow the
 * out-of-scope reason or the ref-match loop without limit. */
const MAX_STANDARDS_REFS = 8;

/** Read `ledger.requirements` from an untrusted value (the parsed
 * `requirement-ledger.json`, or `null` when it never ran) without assuming
 * either serialization's field casing beyond `id`/`text`/`kind`.
 * Returns every acceptance/normative entry with its provenance sources, plus
 * (#1600) the lowercased `ref` of each `standards`-sourced provenance entry —
 * the trusted boundary-defining document(s) the requirement was extracted
 * from, used to keep a standards row in scope when its own source file is
 * among the changed paths. */
function ledgerTraceCandidates(ledger: unknown): { entry: TracedLedgerEntry; sources: string[] | null; standardsRefs: string[]; linkedRefs: LinkedScopeRef[] }[] {
  const raw = (ledger as { requirements?: unknown } | null | undefined)?.requirements;
  if (!Array.isArray(raw)) return [];
  const out: { entry: TracedLedgerEntry; sources: string[] | null; standardsRefs: string[]; linkedRefs: LinkedScopeRef[] }[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const { id, text, kind } = record;
    if (typeof id !== "string" || typeof text !== "string" || typeof kind !== "string") continue;
    if (kind !== "acceptance" && kind !== "normative") continue;
    const provenance = record.provenance;
    const sources = Array.isArray(provenance) && provenance.length > 0
      ? provenance.map((p) => (p && typeof p === "object" ? String((p as { source?: unknown }).source ?? "") : "")).filter((s) => s !== "")
      : null;
    const standardsRefs: string[] = [];
    // #1749: the linked-issue relationship provenance, re-read under the
    // same bounds the ledger parse applied. `closing` is strict — only an
    // explicit boolean survives; a legacy artifact's missing field is
    // unknown and never reads as "non-closing". #1750: the trusted
    // criterion→child ownership evidence (`childRefs`) re-bounds the same
    // way — an over-count or malformed list drops whole, never truncated
    // (a lost owner could be the very child the PR references).
    const linkedRefs: LinkedScopeRef[] = [];
    // #1750 review rounds 1+2: EXACT-duplicate provenance entries are
    // dropped, and DISTINCT records are never dropped at all. A merged
    // duplicate's provenance can repeat the same linked document once per
    // scanned line; repeats carry identical semantics for the scope
    // predicate (same ref, closing state, label class and ownership
    // evidence), so deduping them is semantics-preserving. Every DISTINCT
    // relationship participates in the semantics — a bound that silently
    // dropped a ninth distinct record could ignore a late closing reference
    // while the umbrella narrowing proceeded. The provenance array is
    // already fully materialized by the ledger parse (no new iteration
    // surface); boundedness is preserved where it matters — the RENDERED
    // reason cites a bounded prefix of the refs and owning children (see
    // MAX_SCOPE_REASON_REFS), while the every/some semantics stay complete.
    const seenLinkedRefs = new Set<string>();
    if (Array.isArray(provenance)) {
      for (const p of provenance) {
        if (!p || typeof p !== "object") continue;
        const rec = p as { source?: unknown; ref?: unknown; closing?: unknown; labels?: unknown; childRefs?: unknown };
        if (standardsRefs.length < MAX_STANDARDS_REFS && rec.source === "standards" && typeof rec.ref === "string" && rec.ref !== "") {
          const ref = rec.ref.toLowerCase();
          if (!standardsRefs.includes(ref)) standardsRefs.push(ref);
        }
        if (rec.source !== "linked_issues") continue;
        const closing = typeof rec.closing === "boolean" ? rec.closing : undefined;
        const umbrella = Array.isArray(rec.labels) && rec.labels
          .slice(0, 8)
          .some((label) => typeof label === "string"
            && UMBRELLA_ISSUE_LABELS.has(label.slice(0, MAX_UMBRELLA_LABEL_MATCH_CHARS).trim().toLowerCase()));
        const childRefs = boundedChildRefs(rec.childRefs) ?? [];
        const identity = `${typeof rec.ref === "string" ? rec.ref : ""}|${closing === undefined ? "?" : closing ? "1" : "0"}|${umbrella ? "1" : "0"}|${childRefs.join(",")}`;
        if (seenLinkedRefs.has(identity)) continue;
        seenLinkedRefs.add(identity);
        linkedRefs.push({
          ref: typeof rec.ref === "string" ? rec.ref : "",
          closing,
          umbrella,
          childRefs,
        });
      }
    }
    out.push({ entry: { id, text, kind }, sources, standardsRefs, linkedRefs });
  }
  return out;
}

function ledgerEntriesInScope(ledger: unknown): TracedLedgerEntry[] {
  return ledgerTraceCandidates(ledger).map((candidate) => candidate.entry);
}

/** #959: the ledger texts for a set of ids (acceptance/normative only, the
 * same set `requirementTraceScope` scopes), so the repair pass can ask the
 * model for exactly the missing entries. */
export function ledgerRequirementsById(ledger: unknown, ids: readonly string[]): TracedLedgerEntry[] {
  const wanted = new Set(ids);
  return ledgerEntriesInScope(ledger).filter((entry) => wanted.has(entry.id));
}

/** #935: the text a change touches: changed file paths plus the added and
 * removed diff lines, lowercased, for the subject test below. */
export function changedSubjectText(diff: string, files: readonly string[]): string {
  const lines = diff.split("\n")
    .filter((line) => (line.startsWith("+") || line.startsWith("-")) && !line.startsWith("+++") && !line.startsWith("---"))
    .map((line) => line.slice(1));
  return [...files, ...lines].join("\n").toLowerCase();
}

/** #1600: added/removed lines attributed to the changed file they came from.
 * Content-based boundary corroboration must never combine a security-document
 * path with matching text from an unrelated file. */
export interface ChangedFileLines {
  path: string;
  lines: string[];
}

/** Upper bound on a diff this parser will attribute. A larger diff returns
 * null so content corroboration is unavailable rather than guessed. */
const MAX_PARSED_DIFF_LINES = 200_000;

/** A diff-header path: `path` when usable, `none` for `/dev/null`, `bad` when
 * the header names a path this parser cannot prove (absolute, escaping, or
 * C-quoted with escapes it does not decode). */
type HeaderPath = { kind: "path"; path: string } | { kind: "none" } | { kind: "bad" };

const NO_HEADER_PATH: HeaderPath = { kind: "none" };
const BAD_HEADER_PATH: HeaderPath = { kind: "bad" };

/** Unquote a git path when the diff header C-quoted it. Only `\"` and `\\`
 * are decoded: git quotes any other special byte as `\NNN`, which this parser
 * does not reconstruct, so such a header is `bad` rather than guessed. */
function unquoteDiffPath(value: string): string | null {
  if (!value.startsWith('"')) return value.includes('"') ? null : value;
  if (value.length < 2 || !value.endsWith('"')) return null;
  const inner = value.slice(1, -1);
  let out = "";
  for (let index = 0; index < inner.length; index += 1) {
    const char = inner[index]!;
    if (char !== "\\") {
      out += char;
      continue;
    }
    const next = inner[index + 1];
    if (next !== "\\" && next !== '"') return null;
    out += next;
    index += 1;
  }
  return out;
}

/** A repository-relative path from a diff header, lowercased, or null when
 * the header is not a usable path (absolute/escaping/unsupported quoting). */
function normalizeDiffPath(value: string): string | null {
  let path = value.trim();
  const tab = path.indexOf("\t");
  if (tab >= 0) path = path.slice(0, tab);
  const unquoted = unquoteDiffPath(path);
  if (unquoted === null) return null;
  path = unquoted;
  if (path.startsWith("a/") || path.startsWith("b/")) path = path.slice(2);
  if (path === "" || path.startsWith("/") || path.includes("\u0000") || path.split("/").includes("..")) return null;
  return path.toLowerCase();
}

/** The new-side path of a `diff --git` header, or null when the header cannot
 * be split into two paths here. A null result is not fatal on its own: the
 * `---`/`+++` pair below is authoritative when present. */
function diffGitHeaderPath(raw: string): string | null {
  const rest = raw.slice("diff --git ".length).trim();
  const quoted = /^("(?:[^"\\]|\\.)*")\s+("(?:[^"\\]|\\.)*")$/.exec(rest);
  if (quoted) {
    const unquoted = unquoteDiffPath(quoted[2]!);
    return unquoted === null ? null : normalizeDiffPath(unquoted);
  }
  // Unquoted git headers separate the two paths at the final ` b/`. A path
  // containing that literal substring is not attributable; return null.
  const index = rest.lastIndexOf(" b/");
  if (index <= 0) return null;
  return normalizeDiffPath(rest.slice(index + 3));
}

/** A `---`/`+++` header payload: `/dev/null`, a usable path, or `bad`. */
function headerPath(value: string): HeaderPath {
  const trimmed = value.trim();
  if (trimmed === "/dev/null") return NO_HEADER_PATH;
  const path = normalizeDiffPath(trimmed);
  return path === null ? BAD_HEADER_PATH : { kind: "path", path };
}

/** Parse raw unified-diff text into changed lines per file. Attribution is
 * per diff section: each section's lines are recorded only under the path its
 * own headers name. Attribution FAILS CLOSED to null (never a partial view)
 * whenever the diff shows text the parser cannot prove a home for:
 * - a changed line inside a section whose header path is unusable (escaping,
 *   absolute, or C-quoted with escapes this parser does not reconstruct —
 *   e.g. git's octal quoting of non-ASCII names): treating that dropped file
 *   as "changed with no lines" would fake a proven absence;
 * - a `--- `/`+++ ` line inside a hunk body naming a DIFFERENT path: in a
 *   well-framed git diff this is a deleted `-- x` line rendered as
 *   `--- x`, but in a plain (headerless) multi-file diff it is the next
 *   file's header — the two are indistinguishable without hunk line counts,
 *   and merging file N+1's lines onto file N is exactly the misattribution
 *   this function exists to prevent;
 * - a whole diff with no attributable section at all, or over the scan bound.
 * A `diff` line of any form (including `diff --cc`) opens a new section, so a
 * combined-diff body can never merge into the previous file. */
export function parseChangedFileLines(diff: string): ChangedFileLines[] | null {
  if (diff.trim() === "") return [];
  const rawLines = diff.split("\n");
  if (rawLines.length > MAX_PARSED_DIFF_LINES) return null;
  const files = new Map<string, string[]>();
  /** Path of the section being read, or null while it is unattributable. */
  let sectionPath: string | null = null;
  let sectionOpen = false;
  let headersDone = false;
  let pending: string[] = [];
  let gitPath: string | null = null;
  let oldPath: HeaderPath = NO_HEADER_PATH;
  let newPath: HeaderPath = NO_HEADER_PATH;
  let sawSection = false;

  const flush = (): void => {
    if (sectionOpen && sectionPath !== null && pending.length > 0) {
      const target = files.get(sectionPath);
      if (target === undefined) files.set(sectionPath, [...pending]);
      else target.push(...pending);
    } else if (sectionOpen && sectionPath !== null && !files.has(sectionPath)) {
      files.set(sectionPath, []);
    }
    pending = [];
  };
  /** Resolve the section path from the headers seen so far. A `bad` header
   * poisons the whole section: its text is never attributed to another path. */
  const resolve = (): void => {
    if (oldPath.kind === "bad" || newPath.kind === "bad") {
      sectionPath = null;
      return;
    }
    if (newPath.kind === "path") sectionPath = newPath.path;
    else if (oldPath.kind === "path") sectionPath = oldPath.path;
    else sectionPath = gitPath;
  };
  const openSection = (): void => {
    flush();
    sectionOpen = true;
    headersDone = false;
    sawSection = true;
    gitPath = null;
    oldPath = NO_HEADER_PATH;
    newPath = NO_HEADER_PATH;
    sectionPath = null;
  };
  /** A `---`/`+++` line seen INSIDE a hunk body. Either a content line whose
   * payload is not a plausible foreign path (recorded, returns true), or an
   * unprovable section boundary (returns false: fail the whole attribution). */
  const bodyOrBoundary = (raw: string): boolean => {
    const candidate = normalizeDiffPath(raw.slice(4));
    if (candidate !== null && candidate !== sectionPath) return false;
    if (sectionPath === null) return false;
    pending.push(raw.slice(1));
    return true;
  };

  for (const raw of rawLines) {
    if (raw.startsWith("diff --")) {
      openSection();
      if (raw.startsWith("diff --git ")) {
        gitPath = diffGitHeaderPath(raw);
        resolve();
      }
      continue;
    }
    if ((raw.startsWith("--- ") || raw.startsWith("+++ ")) && sectionOpen && headersDone) {
      if (!bodyOrBoundary(raw)) return null;
      continue;
    }
    if (raw.startsWith("--- ") || raw.startsWith("+++ ")) {
      if (!sectionOpen) {
        openSection();
        resolve();
      }
      if (raw.startsWith("--- ")) oldPath = headerPath(raw.slice(4));
      else newPath = headerPath(raw.slice(4));
      resolve();
      continue;
    }
    if (!sectionOpen) continue;
    if (!headersDone) {
      if (raw.startsWith("@@")) headersDone = true;
      continue;
    }
    if (raw.startsWith("+") || raw.startsWith("-")) {
      // A changed line whose section path cannot be proven makes the whole
      // attribution untrustworthy: the file IS changed, so callers must not
      // read its silence as "no matching lines".
      if (sectionPath === null) return null;
      pending.push(raw.slice(1));
    }
  }
  flush();
  if (!sawSection || files.size === 0) return null;
  return [...files].map(([path, lines]) => ({ path, lines }));
}

/** A single kept word longer than this cannot be a meaningful requirement
 * concept; it is dropped so untrusted requirement text cannot build a
 * `new RegExp` pattern large enough to throw (the module promises never to
 * throw on malformed input). */
const MAX_SUBJECT_TERM_CHARS = 200;

/** #957: the two ways a requirement's text can establish subject overlap
 * with a change. A *phrase* is an adjacent run of kept words — a multi-token
 * concept like "source SHA" or "trust boundary". A *strong term* is a single
 * kept word shaped like a distinctive identifier: it carries a digit
 * (`sha256`, `utf8`) or an internal capital beyond the first letter
 * (`sourceSha`, `repoDid`, `SQLite`). Plain single words — `docs`, `repo`,
 * `request`, `only`, `never`, … — and bare acronyms (`PR`, `API`, `URLs`),
 * which occur as ordinary prose in almost every diff, name nothing specific
 * enough to establish scope on their own. That generic overlap is what let
 * #956's unrelated standards leak in.
 *
 * #1346 extends the same reasoning to pairs: a phrase counts only when at
 * least one of its words carries some specificity, so a bigram of two pure
 * connectives ("only through", "never appear", "may appear" …) composes no
 * concept and is dropped. See {@link GENERIC_PHRASE_WORDS}. */
interface RequirementSubjectSignals {
  phrases: string[][];
  strongTerms: string[];
}

/** A single word is a strong term when it is identifier-shaped. */
function isStrongTerm(word: string): boolean {
  // A digit-bearing term is identifier-ish, but a one-letter-plus-digit
  // fragment (`v3`, `p0`) is a version/flag token that occurs in ordinary
  // paths (`tests-v3/`); those scope in only via a phrase.
  if (/[0-9]/.test(word)) return word.length >= 3;
  if (!/[A-Z]/.test(word.slice(1))) return false; // plain lowercase, or Capitalized
  if (word === word.toUpperCase()) return false; // pure acronym: HTTP, API, PR, URL
  if (/^[A-Z]{2,}s$/.test(word)) return false; // acronym + plural: URLs, APIs, JSONs
  return true; // identifier: sourceSha, repoDid, SQLite, HTTPServer, GitHub
}

/** #1346: words that carry no subject at all — connective adverbs,
 * subject-less prepositions and particles, modals and quantifiers, and
 * appearance verbs ("appear", "seem", "remain"). They are ordinary English
 * prose: any diff's comments repeat them regardless of what the change
 * touches, so a bigram made of two of them ("only through", "never appear",
 * "may appear") names nothing an enforcing change would reference.
 *
 * The observed leak: PR #1342 (Renovate classifier kinds) scoped the AGENTS.md
 * credential-transport standard in on two generic bigrams of its prose alone —
 * the diff's added comments happened to contain "only through" and "never
 * appear" while touching no credential or transport code — and the review had
 * to disposition a boundary it cannot reach, three rounds running.
 *
 * This set is NOT {@link TERM_STOPWORDS}: those words are removed from the
 * stream entirely (and from the broader enforcement-line term net below);
 * these stay in the stream and in every mixed pair, and only suppress a
 * bigram whose BOTH halves are generic. A pair keeps counting when either
 * word is specific — `data never` (the #957 pinned case), `trust boundary`,
 * `auth headers`. Words that name a domain concept even when they read as
 * verbs here (`cross`, `forge`, `close`, `weaken`) are deliberately excluded:
 * suppressing them would narrow real subject overlap, which the fail-closed
 * direction of scope (#958 owner paths, no-provenance and linked-issue
 * entries) cannot recover. */
const GENERIC_PHRASE_WORDS: ReadonlySet<string> = new Set([
  // connective adverbs / degree words
  "only", "merely", "simply", "just", "even", "still", "ever", "never", "always",
  "often", "rarely", "generally", "typically", "usually", "currently", "previously",
  "eventually", "immediately", "directly", "exactly", "precisely", "respectively",
  "quite", "very", "too", "instead", "rather", "otherwise", "thus", "hence",
  "therefore", "however", "moreover", "furthermore", "further", "more", "most",
  "less", "least", "much", "many", "few", "enough",
  // subject-less prepositions and particles
  "through", "throughout", "across", "along", "around", "above", "below",
  "behind", "beyond", "inside", "outside", "during", "upon", "toward", "towards",
  "out", "off",
  // modals and quantifiers
  "can", "cannot", "could", "would", "may", "might", "will", "both", "either",
  "neither", "other", "others", "another", "same", "own", "some", "every",
  "each", "none", "nothing", "everything", "something", "anything",
  // appearance verbs
  "appear", "appears", "appeared", "appearing", "seem", "seems", "seemed",
  "occur", "occurs", "occurred", "occurring", "happen", "happens", "happened",
  "happening", "remain", "remains", "remained", "stay", "stays", "stayed",
  // adjectives of possibility
  "able", "unable",
]);

/** True when a single word is generic under {@link GENERIC_PHRASE_WORDS}. */
function genericPhraseWord(word: string): boolean {
  return GENERIC_PHRASE_WORDS.has(word.toLowerCase());
}

/** #1000: a code span carrying `-` or `/` is ONE literal compound identifier,
 * not prose. Splitting `x-api-key` into the words "api" and "key" fabricated
 * the phrase "api key", whose joined form `apikey` then matched the generic
 * `apiKey`/`API_KEY` vocabulary of any credentials-adjacent diff — scoping
 * the unrelated credential-transport standard into #997's redaction-only
 * change and driving `required_checks: incomplete`.
 *
 * A qualifying span (at least two non-empty separator-separated segments,
 * at least five chars — a 3-char token like `a-b` would bare-substring-match
 * `a-b-c` in any diff — and within the term-size
 * bounds) is extracted as a single atomic term and replaced in the prose
 * stream by a one-letter placeholder: the placeholder occupies a raw-word
 * index, keeping the words on either side non-adjacent, and is itself
 * dropped from `kept` (length < 2). A span that does not qualify — a
 * trailing-hyphen fragment like `sk-`, an oversized span — passes through
 * unchanged, keeping the pre-#1000 prose behavior byte-for-byte. Spans
 * without a separator (`sourceSha`, `source SHA`) are never touched.
 *
 * Spans are paired by splitting on backticks rather than by a regex that
 * *requires* a separator inside the match: such a regex backtracks across a
 * span boundary and pairs the gap BETWEEN two spans ("` / `") as a span,
 * consuming the next span's opening backtick and leaving its content in the
 * prose stream. An odd backtick count (a stray or lost closing backtick —
 * common in copy-pasted issue text) leaves the final segment unterminated;
 * it is scanned the same way, so "`x-api-key header name MUST not…" cannot
 * resurrect the fabricated phrase through a missing backtick.
 *
 * Within a span body, each whitespace-delimited token is normalized (edge
 * punctuation and edge separators stripped, so `x-api-key,` and
 * `---x-api-key` both yield `x-api-key`) and atomized when it qualifies;
 * tokens that do not qualify pass through byte-identically, keeping the
 * pre-#1000 prose behavior for spans like `sk-` and `source SHA`.
 *
 * Deliberate residual: an UNBACKTICKED hyphenated mention ("the api-key
 * header") still splits into prose words and can form the joined form —
 * tokenizing prose hyphens generally would break kebab identifiers that are
 * legitimately subjects. And `extractRequirementTerms` below still splits
 * spans the old way on purpose: it matches requirement terms against cited
 * enforcement lines (where the broader spelling net is wanted), not against
 * the whole diff for scope. */
const ATOMIC_CODE_SPAN_MIN_LENGTH = 5;
const PROSE_PLACEHOLDER = "\u0000q\u0000";

/** The atomic term a span-body token contributes, or null when it does not
 * qualify: no `-`/`/` separator after edge normalization, shorter than
 * {@link ATOMIC_CODE_SPAN_MIN_LENGTH} (a 3-char token like `a-b` would
 * bare-substring-match `a-b-c` in any diff), over the term-size bound, or
 * fewer than two non-empty separator-separated segments. */
function atomicCodeSpanTerm(raw: string): string | null {
  const token = raw.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "");
  if (!/[-/]/.test(token)) return null;
  if (token.length < ATOMIC_CODE_SPAN_MIN_LENGTH || token.length > MAX_SUBJECT_TERM_CHARS) return null;
  if (token.split(/[-/]/).filter((segment) => segment !== "").length < 2) return null;
  return token.toLowerCase();
}

/** Split a requirement's text into its subject-overlap signals. Adjacency is
 * over the raw word stream, so a stopword between two kept words (as in
 * "compare the source SHA") breaks the phrase rather than gluing its halves
 * together. */
export function requirementSubjectSignals(text: string): RequirementSubjectSignals {
  const atomic = new Set<string>();
  const segments = text.split("`");
  let prose = "";
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    if (index % 2 === 0) {
      prose += segment;
      continue;
    }
    const terminated = index < segments.length - 1;
    let rebuilt = "";
    for (const part of segment.split(/(\s+)/)) {
      if (part === "" || /^\s+$/.test(part)) {
        rebuilt += part;
        continue;
      }
      const term = atomicCodeSpanTerm(part);
      if (term === null) {
        rebuilt += part;
      } else {
        atomic.add(term);
        rebuilt += PROSE_PLACEHOLDER;
      }
    }
    prose += terminated ? `\`${rebuilt}\`` : `\`${rebuilt}`;
  }
  const rawWords = prose.match(/[A-Za-z][A-Za-z0-9]*/g) ?? [];
  const kept: { word: string; index: number }[] = [];
  rawWords.forEach((word, index) => {
    if (word.length < 2) return;
    if (word.length > MAX_SUBJECT_TERM_CHARS) return;
    if (TERM_STOPWORDS.has(word.toLowerCase())) return;
    kept.push({ word, index });
  });
  const phrases: string[][] = [];
  for (let i = 0; i < kept.length - 1; i += 1) {
    if (kept[i + 1]!.index !== kept[i]!.index + 1) continue;
    // #1346: two generic connectives compose no concept — see
    // GENERIC_PHRASE_WORDS. The atomic single-term phrases pushed below are
    // never subject to this test: a code span is one literal identifier.
    if (genericPhraseWord(kept[i]!.word) && genericPhraseWord(kept[i + 1]!.word)) continue;
    phrases.push([kept[i]!.word, kept[i + 1]!.word]);
  }
  for (const term of atomic) phrases.push([term]);
  const strongTerms = kept.filter((entry) => isStrongTerm(entry.word)).map((entry) => entry.word.toLowerCase());
  return { phrases, strongTerms };
}

/** True when the changed text contains a multi-token phrase. The joined
 * spelling (`commitsha`) is a bare substring so it still catches camelCase
 * concatenations like `validateCsrfToken` — with the deliberate trade-off
 * that the same joined form can match inside a longer identifier; the
 * delimited spellings (`commit sha`, `commit_sha`, `commit-sha`,
 * `commit/sha`) are word-boundary anchored, so they cannot match inside a
 * longer word (the pre-#957 rule let `data never` match `metadata never`). */
function phraseMatched(words: readonly string[], changed: string): boolean {
  const lower = words.map((word) => word.toLowerCase());
  if (changed.includes(lower.join(""))) return true;
  return [lower.join(" "), lower.join("_"), lower.join("-"), lower.join("/")].some((variant) => new RegExp(`\\b${escapeRegExp(variant)}\\b`).test(changed));
}

function termWordMatch(term: string, changed: string): boolean {
  return new RegExp(`\\b${escapeRegExp(term)}\\b`).test(changed);
}

/** #958: explicit boundary ownership, supplied by repository config (never
 * hardcoded here). `match` terms identify the requirement — every token must
 * appear (case-insensitively, as a whole word) in its text; `owners` are
 * narrow path globs whose changed files own that requirement. A requirement
 * whose subject prose the diff never repeats stays in scope when a changed
 * file is one of its declared owners. */
export interface RequirementGroup {
  name: string;
  owners: readonly string[];
  tests: readonly string[];
}

export interface RequirementOwnership {
  match: readonly string[];
  owners: readonly string[];
  groups?: readonly RequirementGroup[];
}

/** Compile a requirement's `match` tokens and owner globs once, so a large
 * changed-file list does not recompile a regex per path. */
interface CompiledOwnership {
  match: RegExp[];
  owners: RegExp[];
}

/** Compile one narrow owner glob to a full-path regex. Only `*` (within a
 * path segment) and `?` are wildcards; `**` and absolute/`..` patterns are
 * rejected at config-parse time, so this never sees them. #1519: exported so
 * the trace-plan's slot helpers attribute a repository read to a seam with
 * the SAME glob semantics the validator applies to citations — the loop and
 * the validator must never disagree about what a seam's evidence path is. */
export function ownerPatternRegex(pattern: string): RegExp {
  const source = pattern
    .split("*")
    .map((part) => part.split("?").map((chunk) => escapeRegExp(chunk)).join("[^/]"))
    .join("[^/]*");
  return new RegExp(`^${source}$`);
}

interface DistributedGroupSet {
  groups: RequirementGroup[];
  overflow: boolean;
  excess: string[];
}

function ruleMatchesRequirement(rule: RequirementOwnership, text: string): boolean {
  if (!Array.isArray(rule.match) || rule.match.length === 0) return false;
  const haystack = text.toLowerCase();
  return rule.match.every((token) => {
    if (typeof token !== "string" || token === "") return false;
    try {
      return new RegExp(`\\b${escapeRegExp(token.toLowerCase())}\\b`).test(haystack);
    } catch {
      return false;
    }
  });
}

function distributedGroupsForText(
  text: string,
  ownership: readonly RequirementOwnership[] | undefined,
): DistributedGroupSet {
  const byName = new Map<string, RequirementGroup>();
  for (const rule of ownership ?? []) {
    if (!rule || !ruleMatchesRequirement(rule, text) || !Array.isArray(rule.groups) || rule.groups.length < MIN_DISTRIBUTED_GROUPS) continue;
    for (const group of rule.groups) {
      if (!group || typeof group.name !== "string" || !Array.isArray(group.owners) || !Array.isArray(group.tests)) continue;
      const current = byName.get(group.name);
      byName.set(group.name, current ? {
        name: group.name,
        owners: [...new Set([...current.owners, ...(group.owners as readonly unknown[]).filter((value): value is string => typeof value === "string" && value !== "")])],
        tests: [...new Set([...current.tests, ...(group.tests as readonly unknown[]).filter((value): value is string => typeof value === "string" && value !== "")])],
      } : {
        name: group.name,
        owners: [...new Set((group.owners as readonly unknown[]).filter((value): value is string => typeof value === "string" && value !== ""))],
        tests: [...new Set((group.tests as readonly unknown[]).filter((value): value is string => typeof value === "string" && value !== ""))],
      });
    }
  }
  const sorted = [...byName.values()]
    .filter((group) => group.owners.length > 0)
    .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return {
    groups: sorted.slice(0, MAX_DECLARED_GROUPS_PER_RULE),
    overflow: sorted.length > MAX_GROUPS_PER_RULE,
    excess: sorted.slice(MAX_GROUPS_PER_RULE).map((group) => group.name),
  };
}

/** Resolve trusted distributed topology for the requested ledger ids. #1519:
 * the hints carry the FULL seam objects (name plus the trusted owner/test
 * glob patterns) instead of name-only strings, so the trace plan and the
 * loop's slot attribution can match evidence per seam exactly the way
 * `validateRequirementTrace` does. #1519 (review): a requirement whose
 * topology OVERFLOWS the representable seam cap is NOT dropped here — the
 * validator still classifies it distributed (`isDistributed` is computed
 * before the overflow gate, which then forces the row `unverifiable`), so
 * the plan must classify it distributed too; dropping the hints would make
 * the plan budget runtime-shape attempts the validator's per-seam demand
 * never asked for. */
export function distributedRequirementHints(
  ledger: unknown,
  ownership: readonly RequirementOwnership[] | undefined,
  scopeIds: readonly string[],
): { requirementId: string; groups: { name: string; owners: string[]; tests: string[] }[] }[] {
  const entries = new Map(ledgerEntriesInScope(ledger).map((entry) => [entry.id, entry]));
  const hints: { requirementId: string; groups: { name: string; owners: string[]; tests: string[] }[] }[] = [];
  const seenScopeIds = new Set<string>();
  for (const requirementId of scopeIds) {
    if (seenScopeIds.has(requirementId)) continue;
    seenScopeIds.add(requirementId);
    const entry = entries.get(requirementId);
    if (!entry) continue;
    const { groups } = distributedGroupsForText(entry.text, ownership);
    if (groups.length < MIN_DISTRIBUTED_GROUPS) continue;
    hints.push({
      requirementId,
      groups: groups.map((group) => ({ name: group.name, owners: [...group.owners], tests: [...group.tests] })),
    });
    if (hints.length >= MAX_DISTRIBUTED_HINTS) break;
  }
  return hints;
}

/** Warning diagnostics for effective distributed topology that exceeds the representable cap. */
export function distributedRequirementWarnings(
  ledger: unknown,
  ownership: readonly RequirementOwnership[] | undefined,
  scopeIds: readonly string[],
): string[] {
  const entries = new Map(ledgerEntriesInScope(ledger).map((entry) => [entry.id, entry]));
  const warnings: string[] = [];
  const seenScopeIds = new Set<string>();
  for (const requirementId of scopeIds) {
    if (seenScopeIds.has(requirementId)) continue;
    seenScopeIds.add(requirementId);
    const entry = entries.get(requirementId);
    if (!entry) continue;
    const { overflow, excess } = distributedGroupsForText(entry.text, ownership);
    if (overflow) {
      warnings.push(`requirement '${requirementId}' exceeds ${MAX_GROUPS_PER_RULE} distributed groups; excess: ${excess.join(", ")}.`);
    }
  }
  return warnings;
}

function citationMatchesPatterns(loc: TraceLocation, patterns: readonly string[]): boolean {
  const file = loc.file.toLowerCase();
  return patterns.some((pattern) => {
    try {
      return ownerPatternRegex(pattern).test(file);
    } catch {
      return false;
    }
  });
}

/** Maximum matching, with each concrete file:line citation usable once. */
function matchCitationsToGroups(
  groups: readonly RequirementGroup[],
  citations: readonly TraceLocation[],
  patternsFor: (group: RequirementGroup) => readonly string[],
): Map<string, TraceLocation> {
  const unique = [...new Map(citations.map((location) => [`${location.file}\0${location.line}`, location])).values()];
  const citationToGroup = new Map<number, number>();
  const assign = (groupIndex: number, visited: Set<number>): boolean => {
    const group = groups[groupIndex]!;
    for (let citationIndex = 0; citationIndex < unique.length; citationIndex += 1) {
      if (visited.has(citationIndex) || !citationMatchesPatterns(unique[citationIndex]!, patternsFor(group))) continue;
      visited.add(citationIndex);
      const prior = citationToGroup.get(citationIndex);
      if (prior === undefined || assign(prior, visited)) {
        citationToGroup.set(citationIndex, groupIndex);
        return true;
      }
    }
    return false;
  };
  for (let index = 0; index < groups.length; index += 1) assign(index, new Set());
  const groupToCitation = new Map<string, TraceLocation>();
  for (const [citationIndex, groupIndex] of citationToGroup) {
    groupToCitation.set(groups[groupIndex]!.name, unique[citationIndex]!);
  }
  return groupToCitation;
}

function compileOwnership(ownership: readonly RequirementOwnership[]): CompiledOwnership[] {
  const compiled: CompiledOwnership[] = [];
  for (const rule of ownership) {
    if (!Array.isArray(rule.match) || !Array.isArray(rule.owners)) continue;
    const match = rule.match
      .filter((token) => typeof token === "string" && token !== "")
      .map((token) => new RegExp(`\\b${escapeRegExp(token.toLowerCase())}\\b`));
    const owners = rule.owners.filter((pattern) => typeof pattern === "string" && pattern !== "").map(ownerPatternRegex);
    if (match.length === 0 || owners.length === 0) continue;
    compiled.push({ match, owners });
  }
  return compiled;
}

/** True when a changed file path is a declared owner of the requirement: every
 * `match` token appears as a whole word in the requirement text, and at least
 * one of the rule's owner globs matches a changed path. */
function ownershipTouched(compiled: readonly CompiledOwnership[], text: string, paths: readonly string[]): boolean {
  const haystack = text.toLowerCase();
  for (const rule of compiled) {
    if (rule.match.length === 0 || !rule.match.every((pattern) => pattern.test(haystack))) continue;
    if (rule.owners.some((pattern) => paths.some((path) => pattern.test(path)))) return true;
  }
  return false;
}

/** A requirement's subject is touched when the changed text contains one of
 * its multi-word phrases (in any spelling) or one of its distinctive
 * identifier-shaped terms. Two plain words like `docs` and `repo` are
 * deliberately NOT enough — see `requirementSubjectSignals`. Neither are two
 * generic connectives like `only through` (#1346). Bounded heuristic, like
 * `enforcementPredicateFound`. */
function subjectTouched(text: string, changed: string): boolean {
  const { phrases, strongTerms } = requirementSubjectSignals(text);
  if (phrases.some((words) => phraseMatched(words, changed))) return true;
  return strongTerms.some((term) => termWordMatch(term, changed));
}

// ── #1600: standards scope needs a connection to its affected boundary ───

/** #1600: extensions whose files are prose documents. A prose-document path
 * is decided by extension alone — never by directory — so nothing about the
 * file's location can exempt or condemn it: `AGENTS.md` at the repo root and
 * `docs/architecture/code-map.md` are the same class. The class only decides
 * which content-level boundary signals apply; it is never a blanket
 * exemption of Markdown or docs directories. */
const PROSE_DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  ".md", ".markdown", ".mdx", ".rst", ".adoc", ".asciidoc", ".txt",
]);

/** True when the path names a prose document: its final path segment carries
 * one of the prose extensions above (case-insensitive; production callers
 * pass lowercased paths, tests and future callers may not). A file with no
 * extension (`README`, `Makefile`) is NOT a prose document. */
function isProseDocumentPath(path: string): boolean {
  const lower = path.toLowerCase();
  const dot = lower.lastIndexOf(".");
  const slash = lower.lastIndexOf("/");
  if (dot <= slash) return false; // no extension in the final segment
  return PROSE_DOCUMENT_EXTENSIONS.has(lower.slice(dot));
}

/** #1600: path words that mark a prose document as security/operational
 * policy rather than a descriptive document. This is a semantic class, not
 * an extension gate: a security runbook stays material wherever it lives,
 * while a code-map or architecture note does not become boundary evidence
 * merely by quoting a standard. The class alone never scopes a requirement
 * in — {@link securityDocumentTouched} always requires this requirement's
 * own subject or an instruction about it. */
const SECURITY_DOCUMENT_WORDS: ReadonlySet<string> = new Set([
  "security", "threat", "threats", "policy", "policies", "runbook", "runbooks",
  "operations", "operational", "ops", "incident", "incidents", "deploy",
  "deployment", "deployments", "auth", "authentication", "authorization",
  "credential", "credentials", "secret", "secrets", "trust", "sandbox",
  "isolation", "hardening", "compliance", "guardrail", "guardrails",
  "privilege", "privileges", "privileged", "boundary", "boundaries",
]);

function pathWords(path: string): string[] {
  return path.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word !== "");
}

function isSecurityDocumentPath(path: string): boolean {
  return pathWords(path).some((word) => SECURITY_DOCUMENT_WORDS.has(word));
}

/** #1600: a non-prose executable example or operational-script directory —
 * the material-change class the issue names ("executable examples or
 * scripts"). Directory-segment shaped and narrow: the changed script itself
 * must repeat this requirement's subject (or its path must name it) before it
 * counts, and a source tree that merely shares a path word with a standard is
 * not in this class. Nothing here restores a generic "any non-prose
 * implementation file" signal: `src/`, `.github/workflows/` and every other
 * implementation directory stay outside it. */
const EXECUTABLE_EXAMPLE_SEGMENTS: ReadonlySet<string> = new Set([
  "example", "examples", "sample", "samples", "demo", "demos",
  "snippet", "snippets", "cookbook",
  "script", "scripts",
]);

function isExecutableExamplePath(path: string): boolean {
  if (isProseDocumentPath(path) || isTestPath(path)) return false;
  const directories = path.toLowerCase().split("/").slice(0, -1);
  return directories.some((segment) => EXECUTABLE_EXAMPLE_SEGMENTS.has(segment));
}

/** #1600: the base-ref-trusted boundary/trace configuration itself. An edit
 * to the owner map is a security-policy change even when the diff repeats
 * none of a standard's prose, so it scopes the standards rows in (#1600
 * positive control). */
const TRUSTED_POLICY_PATHS: ReadonlySet<string> = new Set([
  ".github/pr-reviewer-owners.yml",
  ".pr-reviewer-owners.yml",
]);

function trustedPolicyTouched(paths: readonly string[]): boolean {
  return paths.some((path) => TRUSTED_POLICY_PATHS.has(path.toLowerCase()));
}

/** Normalize a requirement's path token for exact changed-path comparison:
 * repository-relative, case-insensitive, no trailing punctuation or
 * `:line`/`#anchor` suffix. Returns null for prose tokens and escaping
 * paths, so a requirement cannot name a location outside the checkout. */
function requirementPathToken(token: string): string | null {
  let value = token.trim().replace(/^\.\//, "").replace(/[),.;]+$/, "");
  const hash = value.indexOf("#");
  if (hash > 0) value = value.slice(0, hash);
  const colon = value.lastIndexOf(":");
  if (colon > 0 && /^\d+$/.test(value.slice(colon + 1))) value = value.slice(0, colon);
  if (value === "" || value.startsWith("/") || /\s/.test(value) || value.split("/").includes("..")) return null;
  return value.toLowerCase();
}

/** #1600: true when a changed path is named by this requirement. Both
 * backticked and bare path-shaped tokens are considered; a token containing
 * `/` must equal the full changed path (a directory such as
 * `src/transport/` is not itself a changed file), while a bare filename may
 * match the changed path's final segment. This is the per-requirement
 * replacement for the former global "any implementation file" signal: a
 * runbook the standard names is boundary evidence even though it is
 * Markdown, and an unrelated source file is not. */
function requirementNamedPathTouched(text: string, paths: readonly string[]): boolean {
  if (paths.length === 0) return false;
  const lowerPaths = paths.map((path) => path.toLowerCase());
  const { quoted, bare } = verbatimTokens(text);
  for (const token of [...quoted, ...bare]) {
    if (!looksLikePath(token)) continue;
    const candidate = requirementPathToken(token);
    if (candidate === null) continue;
    if (candidate.includes("/")) {
      if (lowerPaths.includes(candidate)) return true;
    } else if (lowerPaths.some((path) => path.split("/").pop() === candidate)) {
      return true;
    }
  }
  return false;
}

/** #1600: true when one of the requirement's own standards provenance refs —
 * the trusted boundary-defining document it was extracted from — is among the
 * changed paths (by full path or by final segment, case-insensitively; the
 * ledger records the standards file's basename). Editing the standard's own
 * source is the trusted security-policy change class: the requirement stays
 * in scope regardless of the `.md` extension, because the boundary's
 * defining text is exactly what the diff rewrites. Final-segment matching is
 * deliberately over-inclusive (a same-named file anywhere counts): the
 * fail-open direction here is in-scope, never out. */
function standardsSourceTouched(standardsRefs: readonly string[], paths: readonly string[]): boolean {
  for (const ref of standardsRefs) {
    for (const path of paths) {
      const lower = path.toLowerCase();
      if (lower === ref || lower.split("/").pop() === ref) return true;
    }
  }
  return false;
}

/** #1600: normative/operational instruction shape. A descriptive quotation
 * ("fence-safe renderers …", "the trust boundary must not be weakened" in a
 * code map) is not enough unless the document itself is a security/runbook
 * document; the path class and subject match below keep this bounded. */
const SECURITY_INSTRUCTION_RE = /\b(?:must|shall|never|required|forbidden|prohibited|deny|denied|reject|refuse|ensure|avoid|allowed|disallowed|do not|don't|fail[- ]closed)\b/;

function isSecurityInstructionLine(line: string): boolean {
  return SECURITY_INSTRUCTION_RE.test(line.toLowerCase());
}

/** #1600: a changed prose document is boundary evidence for this requirement
 * when the requirement names it or its path names the requirement's subject.
 * A security/operational document additionally stays in scope when a line
 * belonging to THAT document carries an instruction about this requirement.
 * The `docs/fork-review.md` positive control is covered by the first two; a
 * generic `SECURITY.md`/runbook edit stays in scope through the instruction
 * signal. A code-map/docs-only diff that merely quotes the vocabulary matches
 * none of them. */
function securityDocumentTouched(
  text: string,
  proseDocuments: readonly string[],
  securityDocuments: readonly string[],
  fileLines: ReadonlyMap<string, readonly string[]>,
): boolean {
  if (proseDocuments.some((path) => requirementNamedPathTouched(text, [path]) || subjectTouched(text, path))) return true;
  for (const path of securityDocuments) {
    const lines = fileLines.get(path.toLowerCase());
    if (lines === undefined) continue;
    if (lines.some((line) => {
      const lower = line.toLowerCase();
      return isSecurityInstructionLine(lower) && subjectTouched(text, lower);
    })) return true;
  }
  return false;
}

/** #1600: an executable example or operational script is a reachable
 * demonstration of the boundary when its path names the requirement or a line
 * belonging to THAT same file repeats the requirement's subject. The class is
 * narrow (examples/samples/demos/scripts directories), and another file's
 * matching line is never attribution for this example or script. */
function executableExampleTouched(
  text: string,
  examples: readonly string[],
  fileLines: ReadonlyMap<string, readonly string[]>,
): boolean {
  if (examples.some((path) => requirementNamedPathTouched(text, [path]) || subjectTouched(text, path))) return true;
  for (const path of examples) {
    const lines = fileLines.get(path.toLowerCase());
    if (lines === undefined) continue;
    if (lines.some((line) => subjectTouched(text, line.toLowerCase()))) return true;
  }
  return false;
}

export interface RequirementTraceScope {
  inScope: TracedLedgerEntry[];
  outOfScope: { entry: TracedLedgerEntry; reason: string; /** #1749: the machine-readable scope class of the decision, when it is a relationship decision rather than a change-evidence one. */ note?: string }[];
}

/** #1749: the bounded relationship provenance of one `linked_issues`
 * provenance entry, re-read from the persisted ledger artifact. `closing`
 * is three-state: `true`/`false` when the intake-rendered relationship line
 * said so, `undefined` when the artifact predates the metadata (unknown —
 * the scope predicate fails closed on it). #1750: `childRefs` carries the
 * trusted criterion→child ownership evidence parsed from the linked
 * umbrella's own decomposition — canonical `repo#N` identities, empty when
 * no well-formed association exists (the fail-closed reading). */
interface LinkedScopeRef {
  ref: string;
  closing: boolean | undefined;
  umbrella: boolean;
  childRefs: string[];
}

/** #1749: the bounded forge-label vocabulary that marks a linked issue as a
 * parent/umbrella tracker — an issue whose acceptance set is decomposed
 * into separately owned child work rather than being one PR's merge
 * contract. Exact, casefolded match on the forge label (a label merely
 * containing the vocabulary is not the vocabulary), consumed only as the
 * narrowest of narrowings: a NON-CLOSING link, on an entry whose every
 * provenance source is the linked issue, whose text carries no explicit
 * security/trust-boundary vocabulary. */
const UMBRELLA_ISSUE_LABELS: ReadonlySet<string> = new Set(["umbrella", "epic"]);

/** #1749: the row note marking an out-of-scope decision made on the
 * umbrella relationship (as opposed to the change-evidence narrowing), so
 * the artifact alone explains why a valid parent criterion is not this
 * increment's merge contract. */
export const UMBRELLA_PARENT_OUT_OF_SCOPE_NOTE = "out-of-scope-umbrella-parent";

/** #1750 review round 2: bound on the refs the rendered out-of-scope REASON
 * cites. The scope SEMANTICS never drop a distinct linked record (see
 * ledgerTraceCandidates); only the human-readable citation is truncated
 * (bounded prefix + a visible `(+N more)` count), so a hostile artifact
 * cannot grow the reason string without limit while the decision itself
 * stays complete. */
const MAX_SCOPE_REASON_REFS = 8;
/** Bound on a single label's matched length, so a hostile label string
 * cannot grow the vocabulary match's work. */
const MAX_UMBRELLA_LABEL_MATCH_CHARS = 256;

/** #935/#958: which requirements the trace demands. A linked-issue
 * requirement (what the PR was asked to deliver, #874), an entry without
 * provenance, any requirement whose subject the change touches, and any
 * requirement whose declared owner path the change modifies are in scope; a
 * standards / PR-body / harness requirement the change never touches is out
 * of scope and is dispositioned `not_applicable` with a reason. Without
 * changed text every entry stays in scope (fail closed). #957 tightened the
 * subject test: only a multi-word phrase or an identifier-shaped single term
 * counts, so unrelated standards can no longer ride in on generic vocabulary
 * shared with every diff. #1346 tightened it one step further: a phrase counts
 * only when at least one of its words is specific, so a generic connective
 * bigram in ordinary prose ("only through", "never appear") is no scope
 * evidence. #958 adds explicit `ownership` (from repository
 * config) so a change to a boundary's own file scopes its requirement in
 * even when the diff repeats none of its prose.
 *
 * #1600 narrows the remaining dimension for pure standards-sourced
 * requirements (every provenance source is `standards`): there, a lexical
 * subject match alone is no longer trace-required — the change must also
 * reach an affected boundary **of that requirement**, evidenced by any of:
 * (a) a declared owner path among the changed files (base-ref-trusted
 * `.github/pr-reviewer-owners.yml` globs), (b) the requirement's own
 * standards source document among the changed files (a trusted
 * security-policy edit — extension irrelevant), (c) a changed path the
 * requirement names (a path token in its text, exact file match), (d) the
 * base-ref-trusted owner/trace policy file itself, (e) a changed
 * security/operational document that names the requirement, whose path names
 * its subject, or whose changed text carries an instruction about it, or
 * (f) an executable example or script (examples/samples/demos/scripts
 * directories) whose path or changed text repeats its subject. Signals (e)
 * and (f) are file-attributed: the matching text must be an added/removed
 * line of the very document or example whose path provides
 * the class, because a global diff's lines can come from anywhere. When the
 * diff cannot be attributed per file, those two content classes contribute
 * nothing and the lexical match keeps its weight (fail closed) — attribution
 * is never inferred. The former global "any implementation file" signal is
 * deliberately gone: an unrelated source, workflow or config change that
 * merely quotes the vocabulary is not boundary evidence. Prose-document and
 * test classes are decided by path shape only — Markdown/YAML/docs directories
 * are never blanket-exempted: a security runbook stays material without being
 * the exact standards source or a declared owner, and a requirement-named
 * runbook stays in scope through (c). #1658: linked-issue requirements no
 * longer sit unconditionally in scope on provenance alone — with attributable
 * change evidence they narrow out exactly like standards rows (subject terms,
 * declared owner, requirement-named path, trusted policy file), except when
 * their text carries explicit security/trust-boundary vocabulary
 * (`securityBoundaryRequirement`), which never narrows away. Entries without
 * provenance are untouched (always in scope — fail closed). The narrowing
 * also needs changed-path evidence: when `paths` is missing or empty the
 * lexical match keeps its full weight (fail closed).
 *
 * #1749 adds a relationship-based narrowing that is independent of change
 * evidence, for the failure shape the #1658 boundary rule cannot represent:
 * a NON-CLOSING parent/umbrella link whose acceptance criterion shares the
 * child PR's vocabulary by construction (a scoped increment touches the
 * same subsystem the umbrella criterion names), so the criterion rides the
 * boundary signal into scope and its known-unmet state forces a false
 * INCOMPLETE on an otherwise approvable increment. When EVERY provenance
 * source of an entry is `linked_issues`, EVERY linked reference is
 * explicitly non-closing (the PR's own refs — a `Closes/Fixes/Resolves`
 * claim, any non-linked provenance, or a legacy artifact with unknown
 * relationship state keeps the entry mandatory, fail closed), EVERY linked
 * issue carries an umbrella label ({@link UMBRELLA_ISSUE_LABELS}, bounded
 * forge metadata), and the text carries no explicit security/trust-boundary
 * vocabulary, the umbrella's acceptance set is not this increment's merge
 * contract: the entry is scoped out with a reason naming the relationship
 * (`out-of-scope-umbrella-parent`), never silently dropped — the row stays
 * in the artifact, and a semantic `unmet` claim on it rides the trusted
 * out-of-scope disclosure marker. Narrowing on the closing side is
 * impossible by construction: any closing reference, any non-linked
 * provenance source, and any security vocabulary each independently keep
 * the entry in scope.
 *
 * #1750 (operator CR on the first #1749 cut) tightens that narrowing with a
 * trusted OWNERSHIP requirement: the umbrella label + non-closing-ref shape
 * alone does not prove that the SPECIFIC criterion belongs to separately
 * decomposed child work — it only proves the parent holds several pieces of
 * work, one of which may be this very PR's responsibility — yet the machine
 * reason claimed child ownership anyway, so a touched, correctly-reported-
 * unmet parent criterion was scoped out and the disposition could reach
 * APPROVE. The narrowing now additionally requires evidence from the
 * bounded forge-metadata channel built for it: the linked umbrella's OWN
 * body decomposition (task-list items referencing child issues, parsed
 * conservatively at intake and carried through the ledger provenance as
 * canonical child identities — see `src/precheck/linked-issues.ts` and
 * `src/requirements/requirement-id.ts`). The criterion scopes out only when
 * a well-formed association names child work for it AND the current PR
 * (its `prLinkedRefs`, canonical identities from the recognized
 * CONTRACT-relationship grammar intake used — closing keyword,
 * `Implements`/`Part of`/`Addresses`, or the title `(#N)` convention)
 * references NONE of the owning children — a plain `Refs`/`Ref` context
 * link, a bare `#N` prose mention, or an issue URL naming the owning child
 * is NOT an implementation claim, so it does not void the evidence; only a
 * contract relationship does, since a PR contractually referencing the
 * owning child may be that child's implementer. Without the association the criterion stays
 * in scope and NO out-of-scope reason is emitted at all; with it, the
 * reason cites the owning child. Umbrella label + non-closing ref alone is
 * NEVER ownership evidence, and neither is model prose or PR text.
 *
 * Proof validation, blocker classification, and the approval/attestation
 * gates are unchanged; the out-of-scope reason records which boundary
 * signals the change missed, so the `not_applicable` row is explainable from
 * the artifact alone. */
export function requirementTraceScope(
  ledger: unknown,
  changed?: string,
  context: {
    ownership?: readonly RequirementOwnership[] | undefined;
    paths?: readonly string[] | undefined;
    /** #1600: added/removed diff lines attributed to each changed file. When
     * omitted (the diff could not be attributed), content-based boundary
     * corroboration is unavailable and is never inferred from the flattened
     * `changed` text — so the lexical match keeps full weight (fail closed)
     * rather than dropping a requirement on unproven attribution. */
    fileLines?: readonly ChangedFileLines[] | undefined;
    /** #1750: the current PR's own CONTRACT issue references, as canonical
     * casefolded `repo#N` identities (the engine derives them with the
     * recognized-relationship grammar intake used: closing keywords,
     * `Implements`/`Part of`/`Addresses`, and the title `(#N)` convention).
     * Consumed ONLY by the umbrella-parent ownership boundary: a criterion
     * whose trusted decomposition names an owning child the PR itself
     * contractually references stays mandatory, because the PR may be
     * that child's implementer. A plain `Refs`/`Ref` context link, a bare
     * `#N` prose mention, or an issue URL is NOT a contract relationship
     * and never voids the evidence. Non-canonical entries are dropped (never
     * matched), so an unparseable identity can never silently count as "not
     * referenced". */
    prLinkedRefs?: readonly string[] | undefined;
  } = {},
): RequirementTraceScope {
  const ownership = context.ownership ?? [];
  const paths = context.paths ?? [];
  const compiledOwnership = ownership.length > 0 && paths.length > 0 ? compileOwnership(ownership) : [];
  // #1750: canonical identity set of the refs the current PR itself uses —
  // casefolded before the shape test, since identity comparison is
  // casefolded on the repo (the same convention extractLinkedIssueRefs
  // dedupes by), and matching MORE is the safe direction here: a matched
  // owning child keeps the criterion mandatory.
  const prLinkedRefSet = new Set(
    (context.prLinkedRefs ?? [])
      .filter((ref) => typeof ref === "string")
      .map((ref) => (ref as string).toLowerCase())
      .filter((ref) => /^(?:[a-z0-9_.-]+\/[a-z0-9_.-]+)?#[0-9]+$/.test(ref)),
  );
  // #1600 content/path classes are computed from the same bounded change
  // evidence for every standards row. The document/example lists are path
  // classifications only; whether one is relevant to a requirement is decided
  // per entry below.
  const proseDocuments = paths.filter((path) => isProseDocumentPath(path) && !isTestPath(path));
  const securityDocuments = proseDocuments.filter((path) => isSecurityDocumentPath(path));
  const executableExamples = paths.filter((path) => isExecutableExamplePath(path));
  const fileLines = new Map<string, readonly string[]>();
  for (const file of context.fileLines ?? []) {
    if (!file || typeof file.path !== "string" || !Array.isArray(file.lines)) continue;
    fileLines.set(file.path.toLowerCase(), file.lines);
  }
  // #1600: content classes are only assessable when the diff was attributed
  // per file. Without that evidence the narrowing cannot prove the absence of
  // a same-file connection, so it does not run (the lexical match keeps full
  // weight — fail closed), and unrelated lines are never borrowed.
  const attributed = Array.isArray(context.fileLines);
  const scope: RequirementTraceScope = { inScope: [], outOfScope: [] };
  for (const { entry, sources, standardsRefs, linkedRefs } of ledgerTraceCandidates(ledger)) {
    const owned = compiledOwnership.length > 0 && ownershipTouched(compiledOwnership, entry.text, paths);
    let touched = changed !== undefined && subjectTouched(entry.text, changed);
    // #1600: for a pure standards-sourced requirement, corroborate the lexical
    // match with a connection to an affected boundary of THIS requirement (see
    // the doc comment). Only the lexical signal is narrowed; declared owners,
    // linked issues, unknown provenance and mixed provenance keep their
    // existing weight. (a), (b), (c), (d) are independent per-requirement
    // signals: editing the standard's source or a path it names, or the
    // trusted owner policy, is material even when the diff repeats none of its
    // prose.
    const standardsOnly = sources !== null && sources.length > 0 && sources.every((source) => source === "standards");
    const hasPathEvidence = standardsOnly && paths.length > 0;
    const sourceTouched = hasPathEvidence && standardsSourceTouched(standardsRefs, paths);
    const namedPathTouched = hasPathEvidence && requirementNamedPathTouched(entry.text, paths);
    const policyTouched = hasPathEvidence && trustedPolicyTouched(paths);
    let boundaryNarrowed = false;
    if (
      touched && standardsOnly && hasPathEvidence && attributed
      && !owned && !sourceTouched && !namedPathTouched && !policyTouched
    ) {
      // Content corroboration reads only the lines attributed to the very
      // document/example path that supplies the class; a file with no
      // attributed lines contributes nothing and another file's matching text
      // is never borrowed.
      const securityDocument = securityDocumentTouched(entry.text, proseDocuments, securityDocuments, fileLines);
      const executableExample = executableExampleTouched(entry.text, executableExamples, fileLines);
      if (!securityDocument && !executableExample) {
        touched = false;
        boundaryNarrowed = true;
      }
    }
    // #1658: linked-issue provenance alone no longer pins every acceptance
    // sentence to a mandatory current-change proof obligation. A linked row
    // (including a mixed-provenance one) narrows out of scope only when the
    // change evidence is attributable AND the change shows no affected-
    // boundary connection for THIS requirement (subject terms in changed
    // lines, a declared owner path, a requirement-named path, or the trusted
    // policy file) AND the text carries no explicit security/trust-boundary
    // vocabulary. Without attributable evidence the row stays in scope —
    // fail closed. Non-linked rows keep the #1600 rule unchanged.
    const linked = sources !== null && sources.includes("linked_issues");
    const boundarySignals = touched || owned || sourceTouched || namedPathTouched || policyTouched;
    // #1749: the umbrella-parent relationship decision — see the doc
    // comment. Every condition is fail-closed: one closing ref, one
    // non-linked provenance source, one unknown relationship state, one
    // missing umbrella label, or one security-vocabulary token keeps the
    // entry on its existing (mandatory) path.
    // #1750 (operator CR): the umbrella label + non-closing ref shape alone
    // is NO LONGER sufficient — that shape does not prove the SPECIFIC
    // criterion belongs to separately decomposed child work, yet the machine
    // reason claimed exactly that. The narrowing now additionally requires
    // trusted ownership evidence: the linked umbrella's own body
    // decomposition (task-list items referencing child issues, parsed
    // conservatively at intake and carried through the ledger provenance as
    // canonical child identities) must associate THIS criterion with child
    // work. Without that association the criterion stays in scope — the
    // unsafe case (the PR is actually responsible for one of the parent's
    // criteria, the reviewer correctly reports it unmet, and the row was
    // scoped out anyway) cannot recur. The evidence is also void when the
    // current PR CONTRACTUALLY references an owning child — a recognized
    // relationship form (closing keyword, `Implements`/`Part of`/
    // `Addresses`, or the title `(#N)` convention), because such a PR may be
    // that child's implementer. A plain `Refs`/`Ref` context link, a bare
    // `#N` prose mention, or an issue URL only DISCUSSES the child and keeps
    // the narrowing intact. Model prose and PR text claiming "deferred"/"not my
    // scope" never reach this decision — only the deterministic channel does.
    const allLinked = sources !== null && sources.length > 0 && sources.every((source) => source === "linked_issues");
    const owningChildren = [...new Set(linkedRefs.flatMap((ref) => ref.childRefs))];
    const umbrellaParent = allLinked
      && linkedRefs.length > 0
      && linkedRefs.every((ref) => ref.closing === false && ref.umbrella)
      && owningChildren.length > 0
      && !owningChildren.some((child) => prLinkedRefSet.has(child))
      && !securityBoundaryRequirement(entry.text);
    const citeList = (items: readonly string[]): string =>
      items.length <= MAX_SCOPE_REASON_REFS
        ? items.join(", ")
        : `${items.slice(0, MAX_SCOPE_REASON_REFS).join(", ")} (+${items.length - MAX_SCOPE_REASON_REFS} more)`;
    const umbrellaRefs = citeList([...new Set(linkedRefs.map((ref) => ref.ref.slice(0, 64)).filter((ref) => ref !== ""))]);
    const owningChildrenCited = citeList(owningChildren);
    let entryInScope: boolean;
    if (umbrellaParent) {
      entryInScope = false;
    } else if (changed === undefined || sources === null) {
      entryInScope = true;
    } else if (linked) {
      entryInScope = boundarySignals
        || !attributed
        || paths.length === 0
        || securityBoundaryRequirement(entry.text);
    } else {
      entryInScope = boundarySignals;
    }
    if (entryInScope) {
      scope.inScope.push(entry);
    } else {
      scope.outOfScope.push({
        entry,
        reason: umbrellaParent
          ? `out of scope: parent umbrella criterion from ${umbrellaRefs} — the umbrella's own trusted decomposition associates this criterion with separately tracked child work (${owningChildrenCited}) and the current PR does not claim parent closure (linked only by non-closing refs) nor reference the owning child, so the umbrella's acceptance set is not this increment's merge contract`
          : linked
            ? `out of scope: from ${[...new Set(sources)].join("/")}, but the change carries no affected-boundary connection for this requirement (its subject terms appear in no changed line, no declared owner path, no requirement-named path, and the trusted policy file is untouched) and its text carries no explicit security/trust-boundary requirement`
            : boundaryNarrowed
              ? `out of scope: from ${[...new Set(sources)].join("/")}; its subject terms appear only as quoted vocabulary with no affected-boundary connection for this requirement (no declared owner path, no standards-source or trusted-policy edit, no requirement-named path, and no requirement-relevant security runbook or executable example/script among the changed files)`
              : `out of scope: from ${[...new Set(sources)].join("/")}, and neither its subject terms nor any declared owner path appear in the changed files or lines`,
        ...(umbrellaParent ? { note: UMBRELLA_PARENT_OUT_OF_SCOPE_NOTE } : {}),
      });
    }
  }
  return scope;
}

interface RawClaim {
  requirement_id?: unknown;
  disposition?: unknown;
  enforcement?: unknown;
  test?: unknown;
  reason?: unknown;
  // #1660: the #624 wire shape the verdict schema actually emits.
  status?: unknown;
  evidence?: unknown;
}

/**
 * #1660: the verdict wire contract for one ledger row is the #624 shape —
 * `status` (`satisfied` | `violated` | `unknown`) plus an `evidence[]` list
 * of `{kind, ref, detail}` — and the strict JSON schema
 * (`additionalProperties: false`) makes the additive #1658 fields
 * (`disposition`/`enforcement`/`test`/`reason`) impossible for the model to
 * emit. Reading only the additive fields turned EVERY wire-valid answer into
 * a `disposition-invalid`/`missing-reason` or an absent claim, so an
 * adequately investigated clean review was mechanically `unresolved_material`
 * on every in-scope row and could never reach native APPROVE (#1676: 6/6
 * unresolved under verdict approve + required_checks complete). The fold
 * consumes the producer's vocabulary instead: the status maps onto the
 * closed disposition ladder, and a location-bearing evidence ref (kind
 * `file`/`test`/`diff`) becomes the same citation that is validated against
 * the head checkout below. `kind: tool`/`ci` refs are acquisition
 * disclosure, never location citations (#1657: a receipt proves what the
 * loop fetched, never a semantic conclusion). Authority is unchanged: the
 * reviewer's `status` is the semantic answer; the deterministic layer still
 * validates only the objective provenance of the cited locations, and
 * `unknown`/`violated` stay the reviewer's own gap claims (material).
 */
const COVERAGE_STATUS_DISPOSITION: ReadonlyMap<string, string> = new Map([
  ["satisfied", "met"],
  ["violated", "unmet"],
  ["unknown", "unverifiable"],
  ["not_applicable", "not_applicable"],
]);

/** Map the wire `status` enum onto the fold's closed dispositions. Returns
 * null when the claim carries no recognizable status — the claim then keeps
 * the `disposition-invalid` degradation path. */
function coverageStatusDisposition(claim: RawClaim): string | null {
  if (typeof claim.status !== "string") return null;
  return COVERAGE_STATUS_DISPOSITION.get(claim.status.trim().toLowerCase()) ?? null;
}

/** One evidence ref as a head-citable location, per the ONE canonical
 * citation grammar (`src/enforcement/citations.ts`): `path`, `path:line`
 * (a `line-end` range suffix — or a diff anchor `path:+line-end[:index]`
 * as the corpus PR-Diff section renders it — takes the FIRST head-side
 * line). Anything that is not a path ref (`call-7`, a URL, free prose)
 * yields null — it names no location the checkout validator can resolve.
 * Parsing accepts; only `locationValid` below vouches a location exists at
 * the reviewed head. */
function coverageRefLocation(ref: unknown): TraceLocation | null {
  return parseCitationLocation(ref);
}

interface CoverageClaimEvidence {
  enforcement: TraceLocation[];
  test: TraceLocation[];
  details: string[];
  citedEvidence: Array<{ location: TraceLocation; detail: string }>;
}

/** Parse the #624 `evidence[]` list into citable locations and disclosure
 * details. `kind: test` citations join BOTH lists (a real test file is a
 * location at head AND the test evidence a test-demanding row requires);
 * `file`/`diff` citations join enforcement only. `tool`/`ci` citations are
 * disclosure details, never locations. Bounded by the shared location cap. */
function coverageClaimEvidence(claim: RawClaim): CoverageClaimEvidence {
  const enforcement: TraceLocation[] = [];
  const test: TraceLocation[] = [];
  const details: string[] = [];
  const citedEvidence: Array<{ location: TraceLocation; detail: string }> = [];
  if (!Array.isArray(claim.evidence)) return { enforcement, test, details, citedEvidence };
  for (const item of claim.evidence) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const entry = item as { kind?: unknown; ref?: unknown; detail?: unknown };
    const kind = typeof entry.kind === "string" ? entry.kind.trim().toLowerCase() : "";
    const loc = coverageRefLocation(entry.ref);
    const detail = typeof entry.detail === "string"
      ? entry.detail.replace(/[\x00-\x1f\x7f]/g, " ").trim()
      : "";
    const locationKind = kind === "file" || kind === "diff" || kind === "test";
    if (kind === "test" && loc !== null && enforcement.length < MAX_TRACE_LOCATIONS) {
      test.push(loc);
      if (enforcement.length < MAX_TRACE_LOCATIONS) enforcement.push(loc);
    } else if ((kind === "file" || kind === "diff") && loc !== null && enforcement.length < MAX_TRACE_LOCATIONS) {
      enforcement.push(loc);
    }
    if (detail !== "" && details.length < MAX_TRACE_LOCATIONS) details.push(detail);
    if (locationKind && loc !== null && detail !== "" && citedEvidence.length < MAX_TRACE_LOCATIONS) citedEvidence.push({ location: loc, detail });
  }
  return { enforcement, test, details, citedEvidence };
}

/**
 * #1753 (review): does the receipt-kind ref name something the run's own
 * record vouches for — an acquired receipt id exactly (`call-<n>`,
 * `ci:<check>`, `corpus-diff:<path>`), or an acquired head-bound subject
 * path with an optional `:line`/`-range` suffix (citation-suffix noise; the
 * path prefix is what the record vouches for)? Matching is exact against
 * the bounded token set; nothing is inferred.
 */
function receiptTokenMatch(ref: string, tokens: ReadonlySet<string>): boolean {
  const trimmed = ref.trim();
  if (tokens.has(trimmed)) return true;
  const suffix = trimmed.lastIndexOf(":");
  if (suffix <= 0 || suffix === trimmed.length - 1) return false;
  if (!/^\d+(-\d+)?$/.test(trimmed.slice(suffix + 1))) return false;
  return tokens.has(trimmed.slice(0, suffix));
}

/**
 * #1753 (review round 2): the satisfied row's evidence-list classification,
 * for the enforcement-citation omission split. Deterministic questions over
 * the wire `evidence[]` entries, all gated on the CANONICAL concrete-evidence
 * boundary (`isConcreteCoverageEvidence` — the exact predicate
 * `normalizeEvidence` applies when it credits evidence and flags a row
 * `downgraded-no-concrete-evidence`): a recognized evidence kind
 * (`file`/`test`/`tool`/`ci`/`diff`) AND a concrete `ref` or `detail`.
 *
 * - `disclosesEvidence` — at least one RECEIPT-kind entry (`tool`/`ci`, the
 *   #1657 disclosure kinds) whose concrete ref the run's OWN receipt
 *   vocabulary vouches for: an acquired receipt id, or an acquired
 *   head-bound subject path (with an optional `:line`/range suffix). The
 *   reviewer disclosed evidence the run's record proves it actually
 *   acquired; only the citation SHAPE is missing.
 * - `unbackedReceiptEvidence` — receipt-kind concrete evidence whose ref
 *   names NOTHING in the run's acquisition record (a fabricated
 *   `call-<n>`, an unacquired receipt), or a detail-only prose claim with
 *   nothing to cross-check, or any receipt-kind claim when the record
 *   refuses or never existed. Material — a satisfied conclusion can never
 *   ride self-declared acquisition.
 * - `malformedLocationAttempt` — at least one LOCATION-kind entry
 *   (`file`/`test`/`diff` — the kinds the wire contract declares as
 *   citations) carries a concrete ref the ONE citation grammar refuses
 *   (prose, URL, traversal, absolute, control bytes, reversed ranges). At
 *   the omission question every location-kind ref is necessarily
 *   grammar-refused (a parsed one would already be in `enforcement`). That
 *   is invalid provenance, never a polite omission — the parse-door
 *   fabrication guards keep their material path (#252), and one malformed
 *   attempt is enough to fail the whole row closed.
 *
 * A ref that PARSES but does not resolve at head never reaches here as an
 * omission question — it is already a validated-and-refuted citation
 * (`downgraded-no-valid-enforcement-location`, material). The additive
 * `reason` is prose, not evidence, and never satisfies any check: model
 * prose alone can never certify an approval.
 */
function satisfiedEvidenceClassification(
  claim: RawClaim,
  receiptTokens: ReadonlySet<string>,
): { disclosesEvidence: boolean; malformedLocationAttempt: boolean; unbackedReceiptEvidence: boolean } {
  let disclosesEvidence = false;
  let malformedLocationAttempt = false;
  let unbackedReceiptEvidence = false;
  if (Array.isArray(claim.evidence)) {
    for (const item of claim.evidence) {
      if (!isConcreteCoverageEvidence(item)) continue;
      const entry = item as { kind?: unknown; ref?: unknown };
      const kind = entry && typeof entry.kind === "string" ? entry.kind.toLowerCase() : "";
      const ref = entry && typeof entry.ref === "string" ? entry.ref : "";
      if (kind === "tool" || kind === "ci") {
        // #1753 (review): receipt-kind evidence is credited ONLY against the
        // run's own acquisition record — never on the model's declaration.
        if (ref.trim() !== "" && receiptTokenMatch(ref, receiptTokens)) {
          disclosesEvidence = true;
        } else {
          unbackedReceiptEvidence = true;
        }
      } else if (ref.trim() !== "" && coverageRefLocation(ref) === null) {
        malformedLocationAttempt = true;
      }
    }
  }
  return { disclosesEvidence, malformedLocationAttempt, unbackedReceiptEvidence };
}

/** Records an artifact-level parser/validation diagnostic. The final slot of
 * `errors` is reserved for the truncation note, so the array is bounded at
 * MAX_ARTIFACT_ERRORS even when a hostile payload is entirely malformed;
 * returns false once the cap is reached. */
function recordArtifactError(errors: string[], message: string): boolean {
  if (errors.length >= MAX_ARTIFACT_ERRORS - 1) return false;
  errors.push(message);
  return true;
}

/**
 * #1724: the deterministic missing-reason floor for unresolved rows.
 *
 * The organic #1720 failure: the reviewer's wire decision answered `unknown`
 * on a material linked-issue requirement with an enforcement citation but no
 * evidence detail, so the fold produced `unverifiable` with the notes
 * `coverage-status-mapped,model-declared-unknown,missing-reason` and an EMPTY
 * reason — the disposition layer correctly withheld approval, and the
 * published trace gave nobody anything actionable ("why did the ledger refuse
 * to disposition it" — because there was nothing in the claim to disposition:
 * no status conclusion and no explanation). The #1736 reproductions added the
 * second shape: `met` claims whose citations do not resolve, rendering the
 * generic "no valid enforcement location" phrase with no explanation on an
 * otherwise clean investigated head.
 *
 * The floor composes a BOUNDED, DETERMINISTIC explanation from facts the
 * validator already established — what the reviewer reported (unknown /
 * unusable row / unresolvable citations), what proof this row's shape demands,
 * whether the cited locations resolve at the reviewed head, and the next
 * check — so a material unknown can never exit the trace without surfacing
 * what was not verified. It never overrides a model-supplied reason, never
 * upgrades the disposition (the row stays `unverifiable` and unresolved —
 * absent evidence cannot turn into approval), and never fabricates a semantic
 * conclusion: it explains the ABSENCE of one.
 */
function missingReasonFloor(
  notes: readonly string[],
  proof: RequirementProofKind,
  enforcement: readonly TraceLocation[],
  test: readonly TraceLocation[],
  cache: FileTextCache,
): string {
  const parts: string[] = [];
  // Part 1 — WHY the row is unresolved. A DETERMINISTIC validator failure
  // states the validator's own outcome: there the reviewer did supply a
  // decision, and the gap is the checkout state / declared topology, never a
  // missing explanation (r1 review: the generic wording must never blame the
  // reviewer for a failure the validator produced). The reviewer-shape
  // wordings apply only when the fold has no deterministic diagnosis, and a
  // row can miss several independent proof dimensions at once — every
  // established gap is composed (r1 review: a `test_required` row can fail
  // both the enforcement and the test citation check).
  const structuralFailed = notes.includes("structural-proof-unconfirmed");
  const structuralRange = notes.includes("structural-citation-line-out-of-range");
  const topologyOverflow = notes.includes("distributed-topology-overflow");
  const seamUncovered = notes.some((note) => note.startsWith("distributed-enforcement-group-uncovered:"));
  const enforcementGap = notes.includes("downgraded-no-valid-enforcement-location");
  // #1753: the serialization-omission gap — no citation was EMITTED at all,
  // so the wording must not claim the reviewer "cited" something unusable.
  // It composes with the test gap exactly like the emitted-but-unresolvable
  // enforcement gap (#1724's additive-gap rule).
  const omissionGap = notes.includes(SATISFIED_NO_ENFORCEMENT_CITATION_NOTE);
  // #1753 (review): the receipt-unbacked cause — the reviewer's receipt
  // evidence names nothing in the run's own acquisition record. Its own
  // primary wording; when it co-occurs with a demanded test gap, the test
  // gap composes additively after it.
  const unbackedReceipt = notes.includes(SATISFIED_UNBACKED_RECEIPT_EVIDENCE_NOTE);
  const testGap = notes.includes("downgraded-no-valid-test-location");
  const deterministicFailure = structuralFailed || structuralRange || topologyOverflow || seamUncovered;
  if (structuralFailed) {
    parts.push("validator re-derived the required checkout state at the cited file and it does not hold at reviewed head");
  } else if (structuralRange) {
    parts.push("validator rejected the citation: the cited line is outside the cited file at reviewed head");
  } else if (topologyOverflow) {
    parts.push("the declared seam topology exceeds the representable bound, so no citation set can validate this row");
  } else if (seamUncovered) {
    parts.push("the reviewer's citations left declared enforcement seam(s) without a resolvable location");
  } else if (notes.includes("model-declared-unknown")) {
    parts.push("reviewer reported unknown without naming what was not verified");
  } else if (notes.includes("disposition-invalid")) {
    parts.push("reviewer decision row carried no usable status or explanation");
  } else if (unbackedReceipt) {
    parts.push("reviewer reported satisfied but its receipt evidence does not resolve to the run's own acquisition record");
  } else if (enforcementGap || omissionGap || testGap) {
    // #1724's composition, #1753's second verb class: the citation-refusal
    // gaps keep their legacy "cited …" phrasing byte-for-byte, and the
    // serialization omission says "emitted" — nothing was ever cited.
    const cited: string[] = [];
    if (enforcementGap) cited.push("no resolvable enforcement location");
    if (testGap) cited.push("no resolvable regression-test location");
    const emitted: string[] = [];
    if (omissionGap) emitted.push("no enforcement-location citation");
    const segments: string[] = [];
    if (cited.length > 0) segments.push(`cited ${cited.join(" and ")}`);
    if (emitted.length > 0) segments.push(`emitted ${emitted.join(" and ")}`);
    parts.push(`reviewer reported satisfied but ${segments.join(" and ")}`);
  } else {
    parts.push("reviewer decision carried no explanation");
  }
  // Part 1b — ORTHOGONAL citation gaps. A deterministic primary diagnosis
  // does not consume independent proof gaps: `explicitlyRequiresTest` is
  // independent of the structural classification (the proof-shape contract:
  // a structural requirement that also demands tests needs both), so a
  // structural+test row can fail the state re-derivation AND the required
  // test evidence in the same fold. Any citation-gap note that still applies
  // is surfaced additively after the primary diagnosis (r2 review: the floor
  // must be additive across deterministic diagnoses and orthogonal proof
  // gaps, never choose only one). #1753 (review): the receipt-unbacked
  // primary composes the same way.
  if ((deterministicFailure || unbackedReceipt) && (enforcementGap || omissionGap || testGap)) {
    // Legacy noun-phrase template (the #1724 r2 pin): "additionally, no
    // resolvable regression-test location" — no verb, the primary diagnosis
    // already carries it.
    const gaps: string[] = [];
    if (enforcementGap) gaps.push("no resolvable enforcement location");
    if (testGap) gaps.push("no resolvable regression-test location");
    if (omissionGap) gaps.push("no emitted enforcement-location citation");
    parts.push(`additionally, ${gaps.join(" and ")}`);
  }
  // Part 2 — what evidence the row carries or demands. The deterministic and
  // citation-gap wordings above already state the citation outcome, so the
  // generic resolution-state clause applies only to the reviewer-shape paths
  // where it adds information.
  if (enforcement.length === 0 && test.length === 0) {
    parts.push(PROOF_DEMAND_TEXT[proof] ?? "the proof this row demands was not established");
  } else if (!deterministicFailure && !enforcementGap && !testGap) {
    if (anyLocationValid(enforcement, cache) || anyTestLocationValid(test, cache)) {
      parts.push("the cited locations resolve at reviewed head but carry no stated conclusion");
    } else {
      parts.push("the cited locations do not resolve at reviewed head");
    }
  }
  parts.push("next check: answer satisfied or violated from evidence actually read at the reviewed head, use not_applicable only with a substantive cited explanation that does not override refuted structural state, or keep unknown naming the exact unverified behavior");
  return capReason(parts.join("; "));
}

/** The proof each proof kind demands, for the floor's no-citation clause. */
const PROOF_DEMAND_TEXT: Readonly<Record<string, string>> = {
  runtime_behavior: "the proof this row demands is a resolvable enforcement citation at reviewed head",
  test_required: "the proof this row demands is resolvable enforcement and regression-test citations",
  structural_state: "the proof this row demands is the named checkout state re-derived at head",
  distributed: "the proof this row demands is an enforcement citation in each declared seam",
  documentation: "the proof this row demands is confirmation from the row's own documentation source",
  external_state: "the proof this row demands is confirmation from the row's own external source",
};

/**
 * Validate the model's per-requirement trace claims (read from the same
 * untrusted `requirement_coverage` payload `normalizeRequirementCoverage`
 * consumes) against the ledger's in-scope requirements and the checkout at
 * head. Never throws; every degradation is recorded in `notes`/`errors`.
 */
export function validateRequirementTrace(
  coveragePayload: unknown,
  ledger: unknown,
  workspace: string,
  changed?: string,
  context: {
    ownership?: readonly RequirementOwnership[] | undefined;
    paths?: readonly string[] | undefined;
    /** #1600: added/removed lines attributed to each changed file, so
     * content-based scope evidence can never combine one path with another
     * file's text. */
    fileLines?: readonly ChangedFileLines[] | undefined;
    /** #1750: the current PR's own linked-issue references, as canonical
     * casefolded `repo#N` identities — consumed ONLY by the umbrella-parent
     * ownership boundary (see {@link requirementTraceScope}). */
    prLinkedRefs?: readonly string[] | undefined;
    /** #1062: the trusted PR description (title + body) at head, used ONLY as
     * the positive-confirmation source for a `documentation`-domain obligation
     * that names a single literal. `null` (the default) means no trusted body is
     * available, so a documentation row is never `met` from a body it cannot see
     * and falls to `pending`. */
    prBody?: string | null | undefined;
    /** #1062 review follow-up: the exact-head CI conclusion this run observed
     * through the CI gate, if any (e.g. `success`/`failure`/`none`). It is
     * diagnostic-only: an `external_state` advisory row reports it (or its
     * unavailability) so the author sees what the review could and could not
     * observe; it never changes a disposition. */
    ciState?: string | null | undefined;
    /** #1753 (review): the run's own #1657 receipt vocabulary, prepared by
     * `receiptVocabularyForTrace` from the evidence-receipt ledger — the
     * acquired receipt ids plus head-bound acquired subject paths, with the
     * ledger state. The satisfied-omission disclosure check credits
     * receipt-kind evidence (`kind: tool`/`ci`) ONLY against this set:
     * `valid` credits exactly the tokens, `refused` and `unavailable` credit
     * nothing (fail closed — a receipt claim on a lane with no acquisition
     * record names an acquisition that never happened). ALWAYS supplied by
     * the engine; absent (direct/unit callers) reads as `unavailable` —
     * default-deny, per the module's fail-closed doctrine. */
    evidenceReceipts?: { state: "unavailable" | "refused" | "valid"; tokens: readonly string[] } | undefined;
  } = {},
): RequirementTraceArtifact {
  const { inScope, outOfScope } = requirementTraceScope(ledger, changed, context);
  if (inScope.length === 0 && outOfScope.length === 0) {
    return {
      version: ARTIFACT_VERSION,
      rows: [],
      summary: { confirmed_unmet: [], unmet_claimed: [], unresolved_material: [], unresolved_advisory: [], total_rows: 0 },
      incomplete: false,
      errors: [],
    };
  }

  // #1753 (review): the receipt-backed token set the omission disclosure
  // check may credit. Absent context (direct/unit callers) reads as
  // `unavailable` — nothing is receipt-backed: default-deny, per the
  // module's fail-closed doctrine. Only a `valid` ledger credits its
  // bounded token set; `refused` and `unavailable` credit nothing.
  const receiptTokens: ReadonlySet<string> = new Set(
    context.evidenceReceipts && context.evidenceReceipts.state === "valid"
      ? context.evidenceReceipts.tokens.filter((token) => typeof token === "string" && token !== "")
      : [],
  );

  // #1062 review follow-up: provenance lookup so a pending advisory can state
  // WHERE its requirement came from (linked issues / PR body / standards / …).
  // The scope decision itself stays owned by `requirementTraceScope`; this map
  // only labels rows that are already dispositioned.
  const sourcesById = new Map<string, string>();
  for (const { entry, sources } of ledgerTraceCandidates(ledger)) {
    if (sources !== null && sources.length > 0) sourcesById.set(entry.id, [...new Set(sources)].join("/").slice(0, 96));
  }

  const cache = new FileTextCache(workspace);
  const claimsById = new Map<string, RawClaim>();
  const errors: string[] = [];
  let errorsTruncated = false;
  if (Array.isArray(coveragePayload)) {
    for (const [index, claim] of coveragePayload.entries()) {
      if (!claim || typeof claim !== "object" || Array.isArray(claim)) {
        if (!recordArtifactError(errors, `requirement_trace[${index}]: entry is not an object; skipped`)) {
          errorsTruncated = true;
        }
        continue;
      }
      const record = claim as RawClaim;
      const rid = record.requirement_id;
      if (typeof rid !== "string") {
        if (!recordArtifactError(errors, `requirement_trace[${index}]: missing or non-string requirement_id; skipped`)) {
          errorsTruncated = true;
        }
        continue;
      }
      if (!claimsById.has(rid)) claimsById.set(rid, record);
    }
    if (errorsTruncated) {
      errors.push(`requirement_trace: additional malformed entries omitted (diagnostics capped at ${MAX_ARTIFACT_ERRORS})`);
    }
  }

  const rows: RequirementTraceRow[] = [];
  let incomplete = false;
  const confirmedUnmetIds: string[] = [];
  const unmetClaimedIds: string[] = [];
  const unresolvedMaterialIds: string[] = [];
  const unresolvedAdvisoryIds: string[] = [];

  for (const entry of inScope) {
    const claim = claimsById.get(entry.id);
    const notes: string[] = [];
    const distributedSet = distributedGroupsForText(entry.text, context.ownership);
    const distributedGroups = distributedSet.groups;
    const isDistributed = distributedGroups.length >= MIN_DISTRIBUTED_GROUPS;
    // #985/#1658: the deterministic proof shape for this requirement, derived
    // from its text (never from a model field) — recorded on the row so the
    // decision is explainable from the artifact alone. The narrow mechanical
    // classes (identity comparison, guard) keep the #854 anti-copy predicate
    // check; ordinary runtime behavior does not (#1658).
    const structural = structuralStateClaim(entry.text);
    const requiresTest = explicitlyRequiresTest(entry.text);
    // #1062: a non-code proof domain only when the row is NOT a distributed
    // seam and NOT a structural-state claim — those carry their own precise
    // checkout proof and keep precedence. The classifier reads ledger text only.
    const nonCode = structural === null && !isDistributed ? nonCodeProofDomain(entry.text) : null;
    const proof: RequirementProofKind = isDistributed
      ? "distributed"
      : structural !== null
        ? "structural_state"
        : nonCode !== null
          ? nonCode
          : requiresTest
            ? "test_required"
            : "runtime_behavior";
    // #1658: the mechanically DECIDABLE classes — the requirement's truth is
    // re-derived from current state or from trusted declaration. Unresolved
    // rows in these classes are material-relevant; unresolved ordinary
    // runtime rows are advisory-relevant. `documentation` is decidable too
    // (a literal positively present in the obligation's own trusted source).
    const mechanicalProof = proof === "structural_state" || proof === "distributed"
      || proof === "documentation";
    let disposition: string;
    let enforcement: TraceLocation[];
    let test: TraceLocation[];
    let reason: string;

    if (nonCode !== null) {
      // #1062: the row lives in a non-code proof domain. Its disposition is
      // decided by the deterministic domain rules, NOT by the code/test trace
      // path — there is no code predicate or regression test to demand. The
      // model contributes only its (optional) disposition and reason; a
      // well-formed `unmet` stays blocking, a positively-recorded documentation
      // literal in the trusted PR body is `met`, and anything not confirmable
      // from the domain's own source becomes a non-blocking `pending` advisory.
      // #1660: the wire vocabulary is accepted here too: a `violated` claim
      // is the reviewer's real gap on a non-code row (mirrors the additive
      // `unmet`), `unknown`/`satisfied` stay non-forcing — a non-code row's
      // positive confirmation remains the domain's own trusted source.
      const wireModel = claim !== undefined ? coverageStatusDisposition(claim) : null;
      const wireDetails = claim !== undefined ? coverageClaimEvidence(claim).details : [];
      // An additive `disposition` outranks the wire status only when it is a
      // valid ladder value — an invalid additive string must not silently
      // shadow the reviewer's wire gap claim (#1660 review: same precedence
      // rule as the in-scope branch).
      const additiveModel = claim !== undefined && typeof claim.disposition === "string"
        && TRACE_DISPOSITIONS.includes(claim.disposition.toLowerCase())
        ? claim.disposition.toLowerCase() : null;
      const modelDisposition = additiveModel ?? wireModel;
      const modelReason = claim !== undefined ? (capReason(claim.reason) !== "" ? capReason(claim.reason) : capReason(wireDetails.join("; "))) : "";
      enforcement = claim !== undefined ? parseLocations(claim.enforcement) : [];
      test = claim !== undefined ? parseLocations(claim.test) : [];
      reason = modelReason;
      const citedEvidence = claim !== undefined ? coverageClaimEvidence(claim).citedEvidence : [];
      const naEvidence = citedEvidence.find((item) => locationValid(item.location, cache));
      disposition = nonCodeDisposition(nonCode, entry.text, modelDisposition, modelReason, naEvidence !== undefined, context.prBody ?? null, cache, workspace, notes);
      if (modelDisposition === "not_applicable" && disposition === "unverifiable") {
        notes.push("not-applicable-claim-unresolved");
      }
      if (disposition === "not_applicable") reason = naEvidence?.detail ?? "";
      if (claim === undefined) notes.push("non-code-not-traced");
      // #1062 review follow-up: the advisory must be explainable from the
      // artifact alone — where the requirement came from, and (for an
      // external-state row) what the review could actually observe about CI
      // at head. Diagnostic labels only; neither note can change a disposition.
      const provenance = sourcesById.get(entry.id);
      notes.push(`provenance:${provenance ?? "unknown"}`);
      if (nonCode === "external_state") {
        const ci = typeof context.ciState === "string" ? context.ciState.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 32) : "";
        notes.push(ci === "" ? "external-state-ci-unavailable" : `external-state-ci:${ci}`);
      }
    } else if (claim === undefined) {
      disposition = "unverifiable";
      enforcement = [];
      test = [];
      reason = "";
      notes.push("not-traced-by-reviewer");
    } else {
      const rawDisposition = typeof claim.disposition === "string" ? claim.disposition.toLowerCase() : null;
      const additiveValid = rawDisposition !== null && TRACE_DISPOSITIONS.includes(rawDisposition);
      // #1660: a claim in the verdict's wire vocabulary (`status` +
      // `evidence[]`) is a valid answer, not a malformed one. The additive
      // fields stay accepted (tolerated shape, unchanged precedence); a
      // wire-shaped claim maps here and its evidence refs flow into the SAME
      // provenance validation below — an unevidenced or unresolvable
      // `satisfied` still degrades exactly like an additive one.
      const wireDisposition = additiveValid ? null : coverageStatusDisposition(claim);
      disposition = additiveValid ? rawDisposition : wireDisposition !== null ? wireDisposition : "unverifiable";
      if (wireDisposition !== null) notes.push("coverage-status-mapped");
      if (disposition === "unverifiable" && (additiveValid || wireDisposition === "unverifiable")) {
        notes.push("model-declared-unknown");
      }
      if (!additiveValid && wireDisposition === null) notes.push("disposition-invalid");
      const coverage = wireDisposition !== null ? coverageClaimEvidence(claim) : null;
      enforcement = parseLocations(claim.enforcement);
      test = parseLocations(claim.test);
      if (coverage !== null) {
        if (enforcement.length === 0) enforcement = coverage.enforcement;
        if (test.length === 0) test = coverage.test;
      }
      reason = capReason(claim.reason);
      if (reason === "" && coverage !== null && coverage.details.length > 0) reason = capReason(coverage.details.join("; "));
      if (disposition === "not_applicable") {
        const cited = coverageClaimEvidence(claim).citedEvidence.find((item) => locationValid(item.location, cache));
        reason = cited === undefined ? "" : capReason(cited.detail);
      }

      if (disposition === "not_applicable" || disposition === "unmet" || disposition === "unverifiable") {
        if (reason === "") {
          disposition = "unverifiable";
          notes.push("missing-reason");
        }
        if (disposition === "not_applicable" && !anyLocationValid(enforcement, cache)) {
          disposition = "unverifiable";
          notes.push("not-applicable-no-valid-citation");
        }
        // A semantic waiver cannot overrule a structural fact the checkout
        // can directly refute.
        if (disposition === "not_applicable" && structural !== null) {
          const structuralCitation = enforcement.find((loc) => normalizeRepoPath(loc.file) === normalizeRepoPath(structural.file)
            && structuralCitationLineInRange(loc, structural, cache));
          if (structuralCitation === undefined) {
            disposition = "unverifiable";
            notes.push("not-applicable-no-structural-citation");
          } else if (!structuralProofHolds(structural, cache, workspace)) {
            disposition = "unverifiable";
            notes.push("structural-proof-unconfirmed");
          }
        }
      } else if (disposition === "met") {
        if (isDistributed && !distributedSet.overflow) {
          // #1658: seam citations are PROVENANCE, not a certification gate —
          // an uncovered declared seam leaves the row unresolved (exposed to
          // the final-disposition layer, never a synthesized finding or a
          // verdict flip). The universal per-seam regression-test demand and
          // the lexical predicate check are gone with the proof-shape system.
          const validEnforcementLocations = enforcement.filter((loc) => locationValid(loc, cache));
          const enforcementMatches = matchCitationsToGroups(distributedGroups, validEnforcementLocations, (group) => group.owners);
          const uncoveredEnforcement = distributedGroups.filter((group) => !enforcementMatches.has(group.name));
          for (const group of uncoveredEnforcement) {
            notes.push(`distributed-enforcement-group-uncovered:${group.name}`);
          }
          if (uncoveredEnforcement.length > 0) {
            disposition = "unverifiable";
          }
        } else if (!isDistributed) {
          if (structural !== null) {
            // #985: a state requirement's truth is a property of the checkout,
            // so the proof is the cited state itself — re-derived here, not
            // asserted by the model — and a dedicated regression test is not
            // required. A requirement that ALSO demands test coverage gets it.
            const cited = enforcement.find((loc) => normalizeRepoPath(loc.file) === normalizeRepoPath(structural.file));
            if (cited === undefined) {
              disposition = "unverifiable";
              notes.push("downgraded-no-valid-enforcement-location");
            } else if (!structuralCitationLineInRange(cited, structural, cache)) {
              disposition = "unverifiable";
              notes.push("structural-citation-line-out-of-range");
            } else if (!structuralProofHolds(structural, cache, workspace)) {
              disposition = "unverifiable";
              notes.push("structural-proof-unconfirmed");
            }
            if (requiresTest && !anyTestLocationValid(test, cache)) {
              disposition = "unverifiable";
              notes.push("downgraded-no-valid-test-location");
            }
          } else {
            // #1658: ordinary runtime behavior — the proof is the
            // location-valid enforcement citation itself. The universal
            // lexical-predicate demand and the universal test citation
            // demand are REMOVED: rendering/reporting/wiring/counter/
            // config-copy behavior is adequately evidenced by a real
            // citation, and demanding an artificial comparison predicate
            // fabricated false incompletes (#1643). A test citation is
            // demanded only when the requirement's own text explicitly
            // demands one (`test_required`).
            //
            // #1753: WHY the satisfied row lacks a valid enforcement
            // citation decides the materiality — never the bare fact. A
            // citation that WAS emitted but does not resolve at reviewed
            // head (fabricated, stale, out of range) is an objective
            // provenance failure the satisfied claim cannot ride: material,
            // unchanged — and so is a LOCATION-kind evidence ref the one
            // citation grammar refuses at the parse door (the #252
            // fabrication guards). A row that emitted NO citation-shaped
            // evidence at all while still disclosing CONCRETE evidence
            // under the canonical boundary (`isConcreteCoverageEvidence` —
            // a recognized kind plus a non-empty ref or detail: an
            // acquisition receipt, a detail-only entry) is a proof-shape
            // SERIALIZATION omission: the reviewer owns the semantic
            // conclusion, there is no objective provenance left to validate
            // or refute, and a missing validator-shaped field must never
            // prove the requirement materially unresolved by itself (the
            // machinery-created INCOMPLETE #1747 reproduced) — advisory
            // bookkeeping via `satisfied-no-enforcement-citation`. A bare
            // `satisfied` with NO concrete evidence disclosure keeps the
            // material path: an assertion with nothing to read is as
            // unusable as no trace at all (#1724), and model prose alone
            // can never certify an approval.
            if (!anyLocationValid(enforcement, cache)) {
              disposition = "unverifiable";
              const evidenceShape = satisfiedEvidenceClassification(claim, receiptTokens);
              if (enforcement.length > 0 || evidenceShape.malformedLocationAttempt) {
                notes.push("downgraded-no-valid-enforcement-location");
              } else if (evidenceShape.disclosesEvidence) {
                notes.push(SATISFIED_NO_ENFORCEMENT_CITATION_NOTE);
              } else if (evidenceShape.unbackedReceiptEvidence) {
                // #1753 (review): the receipt evidence names nothing in the
                // run's own acquisition record — a fabricated call id, an
                // unacquired receipt, a detail-only prose claim, or any
                // receipt-kind claim on a lane whose record refused or never
                // existed. Material: a satisfied conclusion can never ride
                // self-declared acquisition.
                notes.push(SATISFIED_UNBACKED_RECEIPT_EVIDENCE_NOTE);
              } else {
                notes.push("downgraded-no-valid-enforcement-location");
              }
            }
            // The explicit test demand is the requirement's OWN text, not
            // validator choreography — the #1753 omission split does not
            // weaken it: a demanded test citation that does not resolve or
            // was never emitted stays a material unknown (any material
            // cause on the row outranks the advisory enforcement omission).
            if (requiresTest && !anyTestLocationValid(test, cache)) {
              disposition = "unverifiable";
              notes.push("downgraded-no-valid-test-location");
            }
          }
        }
      }
    }

    if (distributedSet.overflow && isDistributed) {
      disposition = "unverifiable";
      notes.push("distributed-topology-overflow");
    }

    // #1724: the missing-reason floor. An unresolved row with no explanation
    // — an unexplained wire `unknown` (#1720), an unusable decision row, or a
    // degraded `met` whose citations do not resolve (#1736) — never exits the
    // trace with an empty reason again. A row the reviewer never traced
    // (`not-traced-by-reviewer`) keeps its own distinct rendering (#959); a
    // row whose reason the model supplied is untouched. The disposition is
    // unchanged: the row stays `unverifiable` and unresolved, so absent
    // evidence can never turn into approval.
    if (disposition === "unverifiable" && reason === "" && !notes.includes("not-traced-by-reviewer")) {
      reason = missingReasonFloor(notes, proof, enforcement, test, cache);
    }

    // #1658: the reason-coded resolution and the relevance class — the
    // exposure the final-disposition layer (#1656) consumes. A missing or
    // mismatched proof shape is NEVER a confirmed defect: only the
    // deterministic head-state refutation (`structural-proof-unconfirmed`,
    // the CONFIRMED_UNMET_REFUTATION_NOTES set) is `confirmed_unmet`, and
    // only that sets `incomplete`. A model-claimed `unmet` is the reviewer's
    // own gap claim (#1095) — exposed as material, never confirmed here.
    // An untraced in-scope requirement is a genuinely unresolved mandatory
    // obligation, exposed as material; an unresolved ordinary runtime row
    // whose claim was present but proof-shape/citation-form failed is
    // advisory-relevant bookkeeping (#1656: "predicate/test-shape mismatch
    // where the underlying behavior was adequately assessed" is never a
    // material unknown by itself).
    let resolution: string;
    let materiality: string;
    if (disposition === "met") {
      resolution = mechanicalProof ? "confirmed" : "evidenced";
      materiality = "advisory";
    } else if (disposition === "unmet") {
      resolution = "unmet_claimed";
      materiality = "material";
      unmetClaimedIds.push(entry.id);
    } else if (disposition === "not_applicable") {
      resolution = "not_applicable";
      materiality = "advisory";
    } else if (disposition === PENDING_DISPOSITION) {
      resolution = "pending";
      materiality = "advisory";
    } else if (notes.includes("structural-proof-unconfirmed")) {
      resolution = "confirmed_unmet";
      materiality = "material";
      confirmedUnmetIds.push(entry.id);
      incomplete = true;
    } else if (notes.includes("not-traced-by-reviewer")) {
      resolution = "unresolved";
      materiality = "material";
      unresolvedMaterialIds.push(entry.id);
    } else if (mechanicalProof || notes.includes("not-applicable-claim-unresolved")) {
      resolution = "unresolved";
      materiality = "material";
      unresolvedMaterialIds.push(entry.id);
    } else if (notes.includes(SATISFIED_NO_ENFORCEMENT_CITATION_NOTE)
      && !notes.includes("downgraded-no-valid-enforcement-location")
      && !notes.includes("downgraded-no-valid-test-location")
      && !notes.includes(SATISFIED_UNBACKED_RECEIPT_EVIDENCE_NOTE)) {
      // #1753: a satisfied ordinary runtime row that emitted no
      // enforcement-location citation but disclosed its evidence — the
      // proof-shape serialization omission is advisory bookkeeping
      // (#1656's reserved non-material class), never a material unknown by
      // itself. The row stays exposed: `unverifiable`, rendered in the
      // trace, named in the handoff's unresolved ids, and surfaced to the
      // disposition as the reserved ADVISORY `proof_shape_mismatch`
      // diagnostic — observable, never vetoing. The guards keep ANY
      // material cause (an emitted-but-unresolvable citation, an unresolved
      // explicitly-demanded test citation) on the material ladder below.
      resolution = "unresolved";
      materiality = "advisory";
      unresolvedAdvisoryIds.push(entry.id);
    } else if (proof === "runtime_behavior" || proof === "test_required") {
      // #1658 review: invalid OBJECTIVE provenance on an in-scope mandatory
      // ordinary row is a material unknown, not advisory bookkeeping. Every
      // claimed-but-unverifiable state left on these proofs is one of: the
      // enforcement citation does not resolve at reviewed head
      // (`downgraded-no-valid-enforcement-location`), an explicitly-required
      // test citation does not resolve (`downgraded-no-valid-test-location`),
      // or the semantic disposition itself is malformed/unusable
      // (`disposition-invalid` / `missing-reason`). The deleted lexical
      // predicate/test-shape rules never reach this ladder, so a valid
      // location with no comparison is `evidenced` long before here.
      resolution = "unresolved";
      materiality = "material";
      unresolvedMaterialIds.push(entry.id);
    } else {
      // Non-code/external/post-merge rows: environmental unavailability is
      // advisory by design (#1062); the criterion stays pending/advisory.
      resolution = "unresolved";
      materiality = "advisory";
      unresolvedAdvisoryIds.push(entry.id);
    }

    rows.push({ requirement_id: entry.id, disposition, proof, resolution, materiality, enforcement, test, reason, notes });
  }

  // #935: an out-of-scope requirement is grounded not_applicable and never
  // makes coverage incomplete. #1658: a well-formed model `unmet` on an
  // out-of-scope row is still the reviewer's own gap claim — exposed as
  // `unmet_claimed`/material, but it no longer sets `incomplete` (only a
  // deterministic refutation does; the final-disposition layer weighs the
  // claim). #1749: the umbrella-relationship decisions carry their own
  // machine-readable note alongside the scope class, so the artifact alone
  // explains why a valid parent criterion is not this increment's contract.
  for (const { entry, reason, note } of outOfScope) {
    const claim = claimsById.get(entry.id);
    const claimReason = claim !== undefined
      ? (capReason(claim.reason) !== "" ? capReason(claim.reason) : capReason(coverageClaimEvidence(claim).details.join("; ")))
      : "";
    // #1095/#1660: the reviewer's own gap claim, with a usable reason
    // (additive `reason` or the wire evidence details). #1660 review: the
    // SAME precedence rule as the in-scope and non-code branches — a VALID
    // additive `disposition` answers the claim exclusively (an additive
    // `met` is not overridden by a stray wire `violated`), and only a
    // missing/malformed additive falls to the wire `status`.
    const additiveClaim = typeof claim?.disposition === "string" && TRACE_DISPOSITIONS.includes(claim.disposition.toLowerCase())
      ? claim.disposition.toLowerCase()
      : null;
    const claimedUnmet = claimReason !== "" && (additiveClaim !== null
      ? additiveClaim === "unmet"
      : claim !== undefined && coverageStatusDisposition(claim) === "unmet");
    if (claimedUnmet) {
      unmetClaimedIds.push(entry.id);
      rows.push({ requirement_id: entry.id, disposition: "unmet", proof: "not_applicable", resolution: "unmet_claimed", materiality: "material", enforcement: parseLocations(claim!.enforcement), test: parseLocations(claim!.test), reason: claimReason, notes: [...(note !== undefined ? [note] : []), "out-of-scope-reported-unmet"] });
    } else {
      rows.push({ requirement_id: entry.id, disposition: "not_applicable", proof: "not_applicable", resolution: "not_applicable", materiality: "advisory", enforcement: [], test: [], reason, notes: [...(note !== undefined ? [note] : []), "out-of-scope"] });
    }
  }

  return {
    version: ARTIFACT_VERSION,
    rows,
    summary: {
      confirmed_unmet: boundedIdListWithTotal(confirmedUnmetIds).ids,
      unmet_claimed: boundedIdListWithTotal(unmetClaimedIds).ids,
      unresolved_material: boundedIdListWithTotal(unresolvedMaterialIds).ids,
      unresolved_advisory: boundedIdListWithTotal(unresolvedAdvisoryIds).ids,
      total_rows: rows.length,
    },
    incomplete,
    errors,
  };
}

const MAX_RENDERED_ROWS = 20;
/** Collapse the rendered section behind `<details>` once the ledger has
 * more than this many in-scope requirements — the issue's "do not dump an
 * enormous matrix into the public review" ask. */
const COLLAPSE_THRESHOLD = 5;

/**
 * #1518: the requirement ids the trace could not discharge — every row whose
 * disposition is `unmet` or `unverifiable`. #1658: these are the rows the
 * published markdown reports as notable; they are no longer (all) the rows
 * that set `incomplete` — only deterministic refutations do — but they name
 * exactly the obligations the reviewer was told about, which is the handoff
 * contract this list feeds.
 *
 * The list is deduplicated, keeps the trace's order, and is bounded by the
 * shared id cap, so a large ledger cannot flood the published handoff.
 *
 * #1541: the returned count is the number of distinct ids the trace produced
 * BEFORE the shared id cap shortened the list, so a publisher can disclose
 * that the cap dropped ids instead of passing a shortened list off as the
 * whole set.
 */
export function unresolvedTraceRequirementIds(trace: RequirementTraceArtifact): BoundedIdList {
  if (trace === null || typeof trace !== "object" || !Array.isArray(trace.rows)) return { ids: [], total: 0 };
  const ids: string[] = [];
  for (const row of trace.rows) {
    if (row.disposition !== "unmet" && row.disposition !== "unverifiable") continue;
    if (typeof row.requirement_id !== "string" || row.requirement_id === "") continue;
    ids.push(row.requirement_id);
  }
  return boundedIdListWithTotal(ids);
}

/**
 * Render the published-body "Requirement trace" section: only the
 * not-fully-verified rows (`unmet`/`unverifiable`) — a fully `met`/
 * `not_applicable` ledger has nothing to add to the review the coverage
 * fold and the verdict itself don't already say. Returns `""` when there is
 * nothing to render (the common case), so callers can append unconditionally.
 *
 * #959: a row whose claim was missing entirely (the `not-traced-by-reviewer`
 * note) says so, rather than borrowing the "no valid enforcement location"
 * wording that belongs to a claim whose cited location is genuinely unusable —
 * the two are different failures and an author must be able to tell them
 * apart.
 */
export function renderRequirementTraceMarkdown(trace: RequirementTraceArtifact): string {
  const notable = trace.rows.filter((row) => row.disposition === "unmet" || row.disposition === "unverifiable");
  // #1062: `pending` rows are advisory-only and never appear in `notable`, but
  // they still need to render, so the empty-check must consider both.
  const anyPending = trace.rows.some((row) => row.disposition === PENDING_DISPOSITION);
  if (notable.length === 0 && !anyPending) return "";
  const cleanSeam = (name: string): string => name.replace(/[\x00-\x1f\x7f`]/g, "").slice(0, MAX_GROUP_NAME_CHARS);
  const cleanRequirementId = (id: string): string => id.replace(/[\x00-\x1f\x7f`]/g, "").slice(0, MAX_RENDERED_ID_CHARS);
  const seamNames = (row: RequirementTraceRow, prefix: string): string[] => [...new Set(
    row.notes.filter((note) => note.startsWith(prefix)).map((note) => cleanSeam(note.slice(prefix.length))).filter(Boolean),
  )].slice(0, MAX_GROUPS_PER_RULE);
  const lines = notable.slice(0, MAX_RENDERED_ROWS).map((row) => {
    const enforcementMisses = seamNames(row, "distributed-enforcement-group-uncovered:");
    const loc = row.enforcement[0]
      ? `\`${row.enforcement[0].file}:${row.enforcement[0].line}\``
      : row.notes.includes("not-traced-by-reviewer")
        ? "the reviewer reported no trace for this requirement"
        : row.notes.includes(SATISFIED_NO_ENFORCEMENT_CITATION_NOTE)
          ? // #1753: nothing was emitted — say so, rather than the "no valid
            // enforcement location" wording that belongs to a citation that
            // failed validation (#959's distinct-failures rule).
            "the reviewer emitted no enforcement-location citation"
          : row.notes.includes(SATISFIED_UNBACKED_RECEIPT_EVIDENCE_NOTE)
            ? // #1753 (review): the receipt evidence names nothing in the
              // run's own acquisition record — distinct from a citation
              // that failed validation and from an omission (#959).
              "the receipt evidence is not backed by the run's acquisition record"
            : "no valid enforcement location";
    const details: string[] = [];
    if (row.notes.includes("distributed-topology-overflow")) {
      details.push(`distributed topology exceeds the ${MAX_GROUPS_PER_RULE} representable seams`);
    } else {
      if (enforcementMisses.length > 0) {
        if (row.enforcement.length > 0) details.push(loc);
        details.push(`uncovered enforcement seams: ${enforcementMisses.map((name) => `\`${name}\``).join(", ")}`);
      } else {
        details.push(loc);
      }
    }
    // #985: a structural row whose state check failed is otherwise
    // indistinguishable from a missing citation at the rendered level.
    if (row.notes.includes("structural-proof-unconfirmed")) {
      details.push("the cited state does not satisfy the requirement");
    }
    if (row.notes.includes("structural-citation-line-out-of-range")) {
      details.push("the cited line is outside the cited file");
    }
    // #1724: a cited-but-unresolvable location must not render as if it were
    // live provenance — the row's own citation shown above FAILED validation
    // at the reviewed head, and the reader must be able to tell that from a
    // citation that was accepted.
    if (row.notes.includes("downgraded-no-valid-enforcement-location") && row.enforcement.length > 0) {
      details.push("the cited location does not resolve at reviewed head");
    }
    const reason = row.reason !== "" ? `: ${row.reason}` : "";
    // #1658: the row's relevance class is rendered so a reader can tell a
    // material unresolved obligation from advisory proof-shape bookkeeping.
    return `- \`${cleanRequirementId(row.requirement_id)}\` — **${row.disposition}** [${row.materiality}] (${details.join("; ")})${reason}`;
  });
  if (notable.length > MAX_RENDERED_ROWS) lines.push(`- …and ${notable.length - MAX_RENDERED_ROWS} more`);
  // #1062: `pending` (non-code) rows are neither blockers nor code/test-verifiable,
  // so they must not inflate the unresolved denominator — otherwise a ledger
  // with 9 pending criteria and 1 real gap reads as "1 unresolved of 10",
  // implying the non-code rows were trace failures.
  const codeRows = trace.rows.length - trace.rows.filter((row) => row.disposition === PENDING_DISPOSITION).length;
  const summary = `${notable.length} of ${codeRows} in-scope requirement(s) not fully resolved against their requirement-appropriate proof:`;
  const blockingSection = notable.length === 0
    ? ""
    : (() => {
        const body = `${summary}\n\n${lines.join("\n")}`;
        if (codeRows <= COLLAPSE_THRESHOLD) return `### Requirement trace\n${body}`;
        return `<details>\n<summary>Requirement trace (${notable.length} unresolved of ${codeRows})</summary>\n\n${body}\n\n</details>`;
      })();

  // #1062: a `pending` row is a non-code criterion (an external/future outcome,
  // or a documentation obligation with no confirmable literal) that is surfaced
  // for the author's awareness but deliberately does NOT fold into
  // `required_checks=incomplete` and does not withhold approval. It is rendered
  // in its own advisory section so it can never be mistaken for a trace failure
  // on the published review, and each row names its proof domain so the reader
  // sees why no code/test predicate was required of it.
  const pending = trace.rows.filter((row) => row.disposition === PENDING_DISPOSITION);
  const pendingSection = pending.length === 0
    ? ""
    : (() => {
        const cleanSource = (value: string): string => value.replace(/[\x00-\x1f\x7f`*[\]()]/g, "").slice(0, 96);
        const pendingDomain = (row: RequirementTraceRow): string => {
          if (row.proof === "external_state") return "external/future outcome";
          if (row.notes.includes("documentation-pending-checkout-unconfirmed")) return "checkout documentation";
          if (row.notes.includes("documentation-pending-mixed-target")) return "documentation (PR metadata + checkout docs)";
          return "documentation / PR metadata";
        };
        const pendingLine = (row: RequirementTraceRow): string => {
          const parts: string[] = [];
          if (row.notes.includes("documentation-pending-unconfirmed")) {
            parts.push("not confirmable from the PR description");
          } else if (row.notes.includes("documentation-pending-checkout-unconfirmed")) {
            parts.push("the literal was not found in the checkout documentation at head");
          } else if (row.notes.includes("documentation-pending-mixed-target")) {
            parts.push("names both PR metadata and a checkout document; neither source alone confirms it");
          } else {
            parts.push("no code/test predicate can observe it at head");
            if (row.notes.includes("external-state-ci-unavailable")) {
              parts.push("exact-head CI state was not observed during this review");
            } else {
              const ci = row.notes.find((note) => note.startsWith("external-state-ci:"));
              if (ci !== undefined) parts.push(`known exact-head CI state: \`${cleanSource(ci.slice("external-state-ci:".length))}\``);
            }
          }
          const provenance = row.notes.find((note) => note.startsWith("provenance:"));
          if (provenance !== undefined) {
            const source = cleanSource(provenance.slice("provenance:".length));
            parts.push(source === "linked_issues" ? "from the linked issue, unconditionally in scope" : `from ${source}`);
          }
          const why = row.reason !== "" ? `: ${row.reason}` : "";
          return `- \`${cleanRequirementId(row.requirement_id)}\` — ${pendingDomain(row)} (${parts.join("; ")})${why}`;
        };
        const items = pending.slice(0, MAX_RENDERED_ROWS).map(pendingLine);
        if (pending.length > MAX_RENDERED_ROWS) items.push(`- …and ${pending.length - MAX_RENDERED_ROWS} more`);
        return `### Non-code criteria (advisory — not blocking)\nThese ${pending.length} requirement(s) are outside the code/test proof domain, so they are reported for awareness and do not withhold approval:\n\n${items.join("\n")}`;
      })();

  const combined = [blockingSection, pendingSection].filter((section) => section !== "").join("\n\n");
  if (combined === "") return "";
  return `\n\n${combined}`;
}

export interface RequirementTraceEnforcementResult {
  applied: boolean;
  trace: RequirementTraceArtifact;
}

/**
 * Apply requirement-trace enforcement to the artifact in place: validate the
 * trace, record the reason-coded rows and summary on the returned artifact,
 * and append the advisory trace sections to the review markdown. #1658: this
 * pass is NOT a publication authority — it never mutates `required_checks`,
 * never synthesizes findings, and never flips the verdict; the final
 * disposition is the final-disposition layer's (#1656), which consumes the
 * artifact's rows/summary. The one retained fail-closed guard: when the
 * validator deterministically REFUTED a requirement from the head state
 * (`confirmed_unmet`), `requirement_trace_incomplete` is set so the verdict
 * relaxers can never relax past a refutation. No-op when disabled or the
 * ledger has no in-scope requirements.
 *
 * #1095 still holds: this pass never SYNTHESIZES findings. A `unmet` row is
 * the model's own violation claim, exposed as `unmet_claimed`; the model's
 * prompt contract obliges it to file the matching finding itself, and a
 * blocking review must rest on a substantiated implementation violation, not
 * on ledger text promoted out of a process/risk note (miso-gallery#543,
 * review 5549785027). */
export function applyRequirementTraceEnforcement(
  artifact: ReviewArtifact,
  options: {
    enabled: boolean;
    ledger: unknown;
    workspace: string;
    changed?: string | undefined;
    /** #958 explicit boundary ownership (repository config). */
    ownership?: readonly RequirementOwnership[] | undefined;
    /** Changed file paths, for owner-glob matching. */
    paths?: readonly string[] | undefined;
    /** #1600: added/removed lines attributed to each changed file, for
     * content-based scope evidence. */
    fileLines?: readonly ChangedFileLines[] | undefined;
    /** #1750: the current PR's own linked-issue references, as canonical
     * casefolded `repo#N` identities — consumed ONLY by the umbrella-parent
     * ownership boundary (see {@link requirementTraceScope}). */
    prLinkedRefs?: readonly string[] | undefined;
    /** #1062 trusted PR description (title + body) at head — the only source a
     * `documentation`-domain row may be positively confirmed against. */
    prBody?: string | null | undefined;
    /** #1062 review follow-up: the CI gate's exact-head conclusion, if this run
     * observed one — diagnostic-only text surfaced in the non-code advisory. */
    ciState?: string | null | undefined;
    /** #1753 (review): the run's own #1657 receipt vocabulary
     * (`receiptVocabularyForTrace` over the evidence-receipt ledger) — the
     * satisfied-omission disclosure check credits receipt-kind evidence ONLY
     * against it. Absent reads as `unavailable` (default-deny). */
    evidenceReceipts?: { state: "unavailable" | "refused" | "valid"; tokens: readonly string[] } | undefined;
  },
): RequirementTraceEnforcementResult {
  if (!options.enabled) {
    return {
      applied: false,
      trace: {
        version: ARTIFACT_VERSION,
        rows: [],
        summary: { confirmed_unmet: [], unmet_claimed: [], unresolved_material: [], unresolved_advisory: [], total_rows: 0 },
        incomplete: false,
        errors: [],
      },
    };
  }
  const trace = validateRequirementTrace(artifact.requirement_coverage, options.ledger, options.workspace, options.changed, {
    ownership: options.ownership,
    paths: options.paths,
    fileLines: options.fileLines,
    prLinkedRefs: options.prLinkedRefs,
    prBody: options.prBody,
    ciState: options.ciState,
    evidenceReceipts: options.evidenceReceipts,
  });
  if (trace.rows.length === 0) {
    return { applied: false, trace };
  }
  // #1658: the trace is no longer a publication authority — it does not
  // touch `required_checks`, does not synthesize findings, and does not flip
  // the verdict. The one retained fail-closed guard: `incomplete` is true
  // ONLY for confirmed-unmet rows (a deterministic head-state refutation),
  // and the flag keeps the verdict relaxers from relaxing past it. Every
  // other unresolved state is exposed on the artifact for the
  // final-disposition layer (#1656).
  if (trace.incomplete) artifact.requirement_trace_incomplete = true;
  const rendered = renderRequirementTraceMarkdown(trace);
  if (rendered !== "") {
    artifact.review_markdown = `${String(artifact.review_markdown ?? "")}${rendered}`;
  }
  return { applied: true, trace };
}

/**
 * #1145: the exact note set that marks a confirmed-unmet row. A note lands
 * here only when a DETERMINISTIC PROOF PREDICATE RE-DERIVED THE REQUIREMENT'S
 * TRUTH FROM THE CHECKOUT AT HEAD AND FOUND IT ABSENT — the validator itself
 * refutes the requirement, so reading more code cannot change the outcome
 * (contrast with the coverage-gap notes, where the reviewer can still
 * re-cite a valid location):
 *
 * - `structural-proof-unconfirmed` (#985): the requirement's structural-state
 *   claim was re-derived from the cited file at head and the predicate did
 *   not hold (the state the requirement demands is not the state at head).
 *
 * Deliberately EXCLUDED (repair-territory coverage gaps, never refutations):
 * `not-traced-by-reviewer` / `trace-repair-ran-no-claims` (no claim at all),
 * `disposition-invalid` / `missing-reason` (malformed claim),
 * `downgraded-no-valid-enforcement-location` /
 * `downgraded-no-valid-test-location` / `structural-citation-line-out-of-range`
 * (the citation itself failed validation — a different location may be valid),
 * `distributed-enforcement-group-uncovered:*` /
 * `distributed-test-group-uncovered:*` / `distributed-test-location-uncovered`
 * (a seam went unmapped), `distributed-topology-overflow` (config shape).
 *
Rows outside `unverifiable` are excluded by the disposition filter:
 * `met`/`not_applicable` are settled, `pending` is the non-code advisory
 * (#1062), and a model-claimed `unmet` is a known gap the reviewer must
 * substantiate with its own finding (#1095) — it is never escalated from the
 * ledger text alone, even though the validator could not refute it.
 */
export const CONFIRMED_UNMET_REFUTATION_NOTES: readonly string[] = [
  "structural-proof-unconfirmed",
];

export function confirmedUnmetRows(trace: RequirementTraceArtifact): RequirementTraceRow[] {
  return trace.rows.filter((row) =>
    row.disposition === "unverifiable"
    && row.notes.some((note) => CONFIRMED_UNMET_REFUTATION_NOTES.includes(note)),
  );
}

/** The trusted out-of-scope marker on an out-of-scope row that still
 * disclosed a well-formed model `unmet` claim (#935/#1658). The claim
 * rides the artifact for disclosure only — it names a requirement the
 * applicability scope (#1600) already settled, so it must never gate
 * certification the way an in-scope claim does. */
export const OUT_OF_SCOPE_UNMET_NOTE = "out-of-scope-reported-unmet";

/**
 * #1753: the proof-shape serialization-omission note. A satisfied ordinary
 * runtime row whose claim emitted NO enforcement-location citation at all
 * (no parseable `enforcement` field and no location-shaped wire evidence
 * ref) while the claim still disclosed CONCRETE evidence under the
 * canonical boundary (`isConcreteCoverageEvidence` above:
 * a recognized evidence kind plus a non-empty
 * `ref` or `detail` — an acquisition receipt, a detail-only entry) degrades
 * to `unverifiable` under this note with ADVISORY materiality. The reviewer
 * owns the semantic conclusion (#1656/#1658); with no citation emitted
 * there is no objective provenance left to validate or refute, so the
 * missing validator-shaped field is bookkeeping and must never prove the
 * requirement materially unresolved by itself (the machinery-created
 * INCOMPLETE the PR #1747 organic run reproduced). A kind-only evidence
 * shell, an unrecognized evidence kind with arbitrary text, a bare
 * `satisfied` claim with no concrete evidence, and any refused location
 * attempt all keep the `downgraded-no-valid-enforcement-location` material
 * path, and the disposition seam surfaces this note as the reserved
 * ADVISORY `proof_shape_mismatch` diagnostic.
 */
export const SATISFIED_NO_ENFORCEMENT_CITATION_NOTE = "satisfied-no-enforcement-citation";

/**
 * #1753 (review): the receipt-unbacked note — a satisfied ordinary runtime
 * row whose receipt-kind evidence (`kind: tool`/`ci`) names NOTHING in the
 * run's own #1657 acquisition record: a fabricated `call-<n>`, a recorded-
 * but-unacquired receipt, a detail-only prose claim with nothing to
 * cross-check, or any receipt-kind claim on a lane whose record refused or
 * never existed (there is no acquisition to cite). This is the fail-closed
 * MATERIAL path — a satisfied conclusion can never ride self-declared
 * acquisition — distinct from the advisory `satisfied-no-enforcement-
 * citation` class, which requires a receipt the record actually vouches
 * for. The row keeps `downgraded-no-valid-*`'s material ladder rung via
 * this note's absence from the advisory guards.
 */
export const SATISFIED_UNBACKED_RECEIPT_EVIDENCE_NOTE = "satisfied-unbacked-receipt-evidence";

/** #1658 review: the in-scope `unmet_claimed` rows — the reviewer's own
 * well-formed gap claims (#1095) on requirements the applicability scope
 * kept in scope. These are the claims the final-disposition layer weighs
 * as MATERIAL unknowns (withholding certification as INCOMPLETE, never a
 * synthesized blocker and never a refutation); an out-of-scope claim
 * (`OUT_OF_SCOPE_UNMET_NOTE`) stays disclosure-only so it can never
 * independently prevent APPROVE. */
export function traceUnmetClaimedInScopeRows(trace: RequirementTraceArtifact): RequirementTraceRow[] {
  return trace.rows.filter((row) =>
    row.resolution === "unmet_claimed"
    && !row.notes.includes(OUT_OF_SCOPE_UNMET_NOTE),
  );
}
