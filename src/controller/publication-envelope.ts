/** The durable verdict-publication envelope (#1926): what a review VERDICT
 * publication needs to survive between the worker's run directory and the
 * controller's forge write.
 *
 * The operator controller's durable publication path persists the worker's
 * review artifact and replays the FORGE WRITE from it — never a rerun of the
 * model. The sticky-comment path replays that artifact verbatim inside a
 * fenced comment. A verdict-bearing publication must instead render through
 * the SHARED publisher (`publishReview`), which consumes more than the review
 * record: the engine's authoritative final disposition (#1656), the #873
 * coverage resolution, the #1449/#1505 gate states, and the #1537 merge-gating
 * members. Those facts exist only in the run directory, which the forge may
 * be retried long after it was garbage-collected — so at first publication
 * read, the controller COMPOSES them into one versioned, canonical JSON
 * envelope and persists that as the durable payload. A replay then re-validates
 * the envelope's members and re-renders; it never re-reads the run directory,
 * and it can never disagree with what the first attempt would have published.
 *
 * ONE derivation, two feeders: the derived members are produced at
 * composition time by the SAME `runDirPublicationFields` the Action's publish
 * entry uses, behind a containment-proving no-follow reader (the run dir was
 * written across the worker boundary). The envelope therefore carries exactly
 * what the Action would have published for the same run directory — the AC's
 * "compare to Action behavior" is this function, not an approximation.
 *
 * Trust rules:
 * - The envelope is data, not authority. It is persisted only through
 *   `validatePublication` (canonical JSON, secret-free fixed point, size
 *   ceiling) and re-parsed strictly here before ANY publication: a schema tag
 *   this runtime does not fully recognize refuses TERMINALLY. A legacy
 *   un-tagged payload is NOT a verdict envelope — it keeps the sticky
 *   behavior and can never be promoted into a native verdict.
 * - The review record rides unmodified: `review` is the engine's artifact
 *   object verbatim, so the sticky projection of an equivalent run stays
 *   byte-identical and the model's raw verdict is only ever TRUSTED through
 *   the carried disposition and the shared publisher's guards — never here.
 * - No credentials, ever: every string member rides a secret-shaped-content
 *   re-check at composition (the same detector the store boundary applies on
 *   persist), and the analysis-engine display line is dropped rather than
 *   risked.
 */

import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseFinalDisposition, type FinalDisposition } from "../disposition/final.js";
import type { PublishPlatformApi } from "../platform/publish-api.js";
import type { PartialCoverage } from "../tools/coverage.js";
import {
  runDirPublicationFields,
  type RunDirArtifactReader,
} from "../run/entrypoints.js";
import { containsSecretShapedContent } from "../context/redact.js";
import { ENUM_INPUTS } from "../config/schema.js";
import { diffPositions, parseInlineFindingsMax, type PositionMap } from "../publish/inline-findings.js";
import {
  publishReview,
  type PublishInput,
  type PublishResult,
} from "../publish/publish.js";
import type { CarriedPriorFindingInput } from "../publish/handoff.js";
import { PUBLICATION_ENVELOPE_MAX_CHARS, PUBLICATION_ENVELOPE_SCHEMA } from "../state/index.js";

// The schema tag lives beside the state-layer ceiling it unlocks
// (`src/state/types.ts`); re-exported here so the document owner presents
// its own vocabulary.
export { PUBLICATION_ENVELOPE_SCHEMA };

/** The run-directory-derived publication members the shared publisher needs
 * beyond the review record and the disposition. The camelCase names mirror
 * `PublishInput`; the wire form is snake_case (persisted data). */
export interface EnvelopePublicationFields {
  readonly requiredChecks: string;
  readonly incompleteReason: string;
  /** The engine's EFFECTIVE verdict policy, read from the run directory's
   * own provenance artifact (`review-request.json`, written by the engine
   * from its resolved stage env). The shared publisher's strict rendering
   * (#811: findings table + the derived review_result) is a function of
   * this value — without it the body silently loses the structured
   * findings on a native surface, where nothing else publishes them. */
  readonly verdictPolicy?: string;
  readonly derivedObligationState?: string;
  readonly requiredEvidenceState?: string;
  readonly partialCoverage?: PartialCoverage;
  readonly coverageUnknown?: true;
  readonly unresolvedRequirementIds?: readonly string[];
  readonly unresolvedRequirementIdsSourceTotal?: number;
  readonly unresolvedRequiredChecks?: readonly string[];
  readonly unresolvedRequiredChecksSourceTotal?: number;
  readonly carriedPriorFindings?: readonly CarriedPriorFindingInput[];
  readonly carriedPriorFindingsSourceTotal?: number;
  readonly carriedPriorEvidenceUnavailable?: boolean;
  readonly carriedPriorEvidenceTruncated?: boolean;
}

/** #1926: the reviewed diff's anchor projection — only the final-file lines
 * the run's findings can anchor to, with their patch-relative positions.
 * Persisted instead of the diff itself so a replay anchors inline findings
 * exactly as the first pass would without carrying a multi-megabyte artifact
 * through the durable payload. */
export interface InlineAnchorFile {
  readonly path: string;
  readonly lines: readonly { readonly line: number; readonly position: number }[];
}

/** One durable verdict-publication envelope, as parsed from the persisted
 * payload. `finalDisposition === null` records the #1656 refusal (the run
 * directory carried no readable disposition artifact) — the shared
 * publisher's single unreadable-record path abstains, and
 * no legacy scalar approval derivation is reachable from an envelope. */
export interface PublicationEnvelope {
  readonly schema: typeof PUBLICATION_ENVELOPE_SCHEMA;
  /** This review's id (pairs with the head SHA, like the Action's #1518
   * handoff id): stable across every replay of this payload, and what the
   * ambiguous-write duplicate probe looks for in published bodies. */
  readonly reviewId: string;
  /** The engine's review artifact, verbatim. */
  readonly review: Readonly<Record<string, unknown>>;
  /** The engine's authoritative final disposition (#1656), when one was
   * readable at composition. `null` is the refusal signal: the run dir
   * carried no readable disposition record, and the publisher's single
   * unreadable-record path abstains. */
  readonly finalDisposition: FinalDisposition | null;
  /** The engine's analysis-engine display line, when it was readable and
   * secret-free (a display fact only — never a gate). */
  readonly analysisEngine: string;
  readonly fields: EnvelopePublicationFields;
  /** #1926: the inline-anchor projection of the reviewed diff, when the run
   * directory carried one. Absent means no finding could anchor on this
   * replay; the findings table in the body remains their only channel. */
  readonly inlineAnchors?: readonly InlineAnchorFile[];
}

/** Identity/meta a verdict publication binds at publish time (never
 * persisted in the envelope: the durable head lives on the publication
 * record, and fork-ness is a publish-time forge read). */
export interface VerdictPublishTarget {
  readonly prNumber: string;
  readonly baseSha: string;
  readonly headSha: string;
  /** Publish-time fork derivation; null fails closed AS a fork. */
  readonly isForkPr: boolean | null;
  /** Picks the Forgejo inline-position backend; no other platform effect. */
  readonly platform: "github" | "forgejo" | "gitlab";
  /** The managed marker (the same identity the sticky path stamps). */
  readonly commentMarker: string;
}

/** Build a no-follow, size-bounded reader over one controller-owned run
 * directory for `runDirPublicationFields`. The run dir was written ACROSS the
 * worker boundary, so every read opens `O_NOFOLLOW` and proves the opened
 * descriptor is a size-bounded REGULAR file (the `reviewedDiffFromRunDir`
 * discipline, shared): a planted symlink — including one swapped in after a
 * check — is refused by the open itself, never followed. A refused, absent,
 * oversized, or malformed read reports ABSENT, which every caller here
 * already fails closed on. Paths outside `runDir` are refused sight unseen. */
export function createContainedRunDirReader(
  runDir: string,
  maxBytes = 8 * 1024 * 1024,
): RunDirArtifactReader {
  const openRegular = (path: string): { fd: number; size: number } | null => {
    if (!path.startsWith(`${runDir}/`)) return null;
    let fd = -1;
    try {
      fd = openSync(path, constants.O_RDONLY
        | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > maxBytes) return null;
      return { fd, size: stat.size };
    } catch {
      if (fd >= 0) {
        try {
          closeSync(fd);
        } catch {
          // The read already failed; a failed close of a doomed descriptor
          // changes nothing.
        }
      }
      return null;
    }
  };
  const readBounded = (path: string): string | null => {
    const opened = openRegular(path);
    if (opened === null) return null;
    try {
      return readFileSync(opened.fd, "utf8");
    } catch {
      return null;
    } finally {
      closeSync(opened.fd);
    }
  };
  return {
    readJson: (path) => {
      const text = readBounded(path);
      if (text === null) return null;
      try {
        const parsed: unknown = JSON.parse(text);
        return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
          ? parsed as Record<string, unknown>
          : null;
      } catch {
        return null;
      }
    },
    readText: (path) => readBounded(path),
    hasFile: (path) => {
      const opened = openRegular(path);
      if (opened === null) return false;
      closeSync(opened.fd);
      return true;
    },
  };
}

/** A fresh per-publication review id (the same 16-hex shape the Action entry
 * generates; it is frozen into the envelope and replays unchanged). */
export function newPublicationReviewId(): string {
  return randomBytes(8).toString("hex");
}

/** Cap on the analysis-engine display line (the contract's display strings
 * stay bounded; this is display text, never a gate). */
const ANALYSIS_ENGINE_MAX_CHARS = 300;

/** Outcome of composing the envelope from a run directory. `too-large` is
 * terminal (the run's bytes are final — the same #1558 doctrine the durable
 * publisher applies to the sticky ceiling). */
export type ComposedEnvelope =
  | {
    readonly kind: "ok";
    readonly envelope: PublicationEnvelope;
    /** The canonical JSON to persist as the durable `resultPayload`. */
    readonly payload: string;
  }
  | { readonly kind: "too-large" }
  /** A payload this module built but cannot re-read — terminal. */
  | { readonly kind: "invalid" };

/** Compose the durable envelope from the worker's run directory.
 *
 * `review` is the already-read, already-sanitization-checked review artifact
 * object (the caller persisted nothing yet). Every run-dir read goes through
 * `runDirPublicationFields` — the Action's own derivation — behind the
 * containment reader; the disposition is re-parsed strictly. Absent
 * artifacts resolve the SAME way the Action's standalone `publish` CLI
 * resolves them against the same run dir (coverage unknown, gating lists
 * absent), never guessed. */
export async function composePublicationEnvelope(input: {
  readonly runDir: string;
  readonly review: Record<string, unknown>;
  readonly reviewId: string;
}): Promise<ComposedEnvelope> {
  const { runDir, review, reviewId } = input;
  const reader = createContainedRunDirReader(runDir);
  const derived = runDirPublicationFields({ PR_REVIEWER_RUN_DIR: runDir }, reader);
  const { finalDisposition, ...fields } = derived;
  // The engine records its EFFECTIVE verdict policy in its own provenance
  // artifact (folded with repository config, before any model call). An
  // unreadable or off-vocabulary value stays undisclosed — the publisher
  // then uses the v3 contract default (see `buildVerdictPublishInput`),
  // never a guessed legacy opt-out.
  const provenance = reader.readJson(join(runDir, "review-request.json"));
  const reportedPolicy = provenance?.verdict_policy;
  const verdictPolicy = typeof reportedPolicy === "string"
    && (ENUM_INPUTS["verdict-policy"] as readonly string[]).includes(reportedPolicy)
    ? reportedPolicy
    : undefined;
  const carriedFields: { -readonly [K in keyof EnvelopePublicationFields]: EnvelopePublicationFields[K] } = {
    requiredChecks: fields.requiredChecks,
    incompleteReason: fields.incompleteReason,
  };
  if (verdictPolicy !== undefined) carriedFields.verdictPolicy = verdictPolicy;
  if (typeof fields.derivedObligationState === "string") {
    carriedFields.derivedObligationState = fields.derivedObligationState;
  }
  if (typeof fields.requiredEvidenceState === "string") {
    carriedFields.requiredEvidenceState = fields.requiredEvidenceState;
  }
  if (fields.partialCoverage !== undefined) carriedFields.partialCoverage = fields.partialCoverage;
  if (fields.coverageUnknown === true) carriedFields.coverageUnknown = true;
  if (fields.unresolvedRequirementIds !== undefined) {
    carriedFields.unresolvedRequirementIds = fields.unresolvedRequirementIds;
  }
  if (fields.unresolvedRequirementIdsSourceTotal !== undefined) {
    carriedFields.unresolvedRequirementIdsSourceTotal = fields.unresolvedRequirementIdsSourceTotal;
  }
  if (fields.unresolvedRequiredChecks !== undefined) {
    carriedFields.unresolvedRequiredChecks = fields.unresolvedRequiredChecks;
  }
  if (fields.unresolvedRequiredChecksSourceTotal !== undefined) {
    carriedFields.unresolvedRequiredChecksSourceTotal = fields.unresolvedRequiredChecksSourceTotal;
  }
  if (fields.carriedPriorFindings !== undefined) {
    carriedFields.carriedPriorFindings = fields.carriedPriorFindings;
  }
  if (fields.carriedPriorFindingsSourceTotal !== undefined) {
    carriedFields.carriedPriorFindingsSourceTotal = fields.carriedPriorFindingsSourceTotal;
  }
  if (fields.carriedPriorEvidenceUnavailable !== undefined) {
    carriedFields.carriedPriorEvidenceUnavailable = fields.carriedPriorEvidenceUnavailable;
  }
  if (fields.carriedPriorEvidenceTruncated !== undefined) {
    carriedFields.carriedPriorEvidenceTruncated = fields.carriedPriorEvidenceTruncated;
  }

  // The disposition comes from `derived` — the Action's OWN merge-gating
  // read already decided it: parsed object (authoritative), `refused: true`
  // (run dir present, disposition artifact unreadable → #1656 abstention),
  // or NEITHER for a model-unavailable notice run / unreadable engine record
  // (the Action keeps its pre-#1656 derivation there too). Re-deciding it
  // here from the raw file would let the two feeders diverge.
  const engineText = reader.readText(join(runDir, "analysis_engine.txt"));
  const engine = engineText !== null && engineText.trim() !== ""
    ? engineText.trim().slice(0, ANALYSIS_ENGINE_MAX_CHARS)
    : "";
  // The display line is the only member built from prose the store's
  // payload-wide secret scan will ALSO see; dropping it on any suspicion is
  // cheaper than refusing the whole publication.
  const analysisEngine = engine !== "" && !containsSecretShapedContent(engine) ? engine : "";

  let dispositionMember: Record<string, unknown>;
  if (finalDisposition !== undefined) {
    dispositionMember = { final_disposition: finalDisposition };
  } else {
    dispositionMember = {};
  }
  const inlineAnchors = inlineAnchorsFromRunDir(reader, runDir, review);
  const envelopeBody: Record<string, unknown> = {
    schema: PUBLICATION_ENVELOPE_SCHEMA,
    review_id: reviewId,
    review,
    ...dispositionMember,
    analysis_engine: analysisEngine,
    fields: envelopeFieldsToWire(carriedFields),
    ...(inlineAnchors.length > 0
      ? { inline_anchors: inlineAnchors.map((file) => ({ path: file.path, lines: file.lines.map(({ line, position }) => [line, position]) })) }
      : {}),
  };
  // Canonical form is the payload contract; the envelope ceiling is measured
  // on the exact bytes that will be persisted and replayed.
  const canonical = JSON.stringify(envelopeBody);
  if (canonical.length > PUBLICATION_ENVELOPE_MAX_CHARS) {
    return { kind: "too-large" };
  }
  const envelope = parsePublicationEnvelope(JSON.parse(canonical));
  if (envelope === null) {
    // Unreachable by construction (the writer re-parses exactly what it
    // built); if it ever fired, refusing the publication beats publishing a
    // payload the replay path cannot parse. Terminal like `too-large`.
    return { kind: "invalid" };
  }
  return { kind: "ok", envelope, payload: canonical };
}

/** #1926: derive the findings-relevant anchor projection from the reviewed
 * diff (`pr.diff`) through the same walk the publish step uses. Only the
 * lines each finding can anchor to are carried — the full position map is
 * not persisted, and a line the diff does not carry is simply absent, so
 * anchor validation behaves exactly as it would against the full diff. */
function inlineAnchorsFromRunDir(
  reader: RunDirArtifactReader,
  runDir: string,
  review: Readonly<Record<string, unknown>>,
): InlineAnchorFile[] {
  const diffText = reader.readText(join(runDir, "pr.diff"));
  if (diffText === null || diffText === "") return [];
  const positions = diffPositions(diffText);
  const findings = Array.isArray(review.findings) ? review.findings : [];
  const neededByPath = new Map<string, Set<number>>();
  for (const finding of findings) {
    if (!isPlainRecord(finding)) continue;
    const path = finding.file;
    const line = finding.line;
    if (typeof path !== "string" || typeof line !== "number" || !Number.isInteger(line) || line <= 0) continue;
    const pathPositions = positions.get(path);
    if (pathPositions === undefined) continue;
    let needed = neededByPath.get(path);
    if (needed === undefined) neededByPath.set(path, (needed = new Set()));
    needed.add(line);
    const endLine = finding.end_line;
    if (typeof endLine === "number" && Number.isInteger(endLine) && endLine >= line) {
      // Bounded by the diff's own line map, never by the model-provided
      // `end_line`: a hostile range cannot turn anchor projection into an
      // unbounded loop.
      for (const candidate of pathPositions.keys()) {
        if (candidate >= line && candidate <= endLine) needed.add(candidate);
      }
    }
  }
  const files: InlineAnchorFile[] = [];
  for (const path of [...neededByPath.keys()].sort()) {
    const pathPositions = positions.get(path);
    if (pathPositions === undefined) continue;
    const lines = [...neededByPath.get(path)!]
      .filter((line) => pathPositions.has(line))
      .sort((a, b) => a - b)
      .map((line) => ({ line, position: pathPositions.get(line)! }));
    if (lines.length > 0) files.push({ path, lines });
  }
  return files;
}

/** #1926: the persisted anchor projection back in the publisher's map shape;
 * undefined when the envelope carries none. */
export function envelopeAnchorPositions(envelope: PublicationEnvelope): PositionMap | undefined {
  if (envelope.inlineAnchors === undefined || envelope.inlineAnchors.length === 0) return undefined;
  const positions: PositionMap = new Map();
  for (const file of envelope.inlineAnchors) {
    positions.set(file.path, new Map(file.lines.map(({ line, position }) => [line, position])));
  }
  return positions;
}

/** The canonical JSON of one envelope — the durable `resultPayload`. */
export function serializePublicationEnvelope(envelope: PublicationEnvelope): string {
  return JSON.stringify(envelopeToWire(envelope));
}

function envelopeFieldsToWire(fields: EnvelopePublicationFields): Record<string, unknown> {
  return {
    required_checks: fields.requiredChecks,
    incomplete_reason: fields.incompleteReason,
    ...(fields.verdictPolicy !== undefined ? { verdict_policy: fields.verdictPolicy } : {}),
    ...(fields.derivedObligationState !== undefined
      ? { derived_obligation_state: fields.derivedObligationState } : {}),
    ...(fields.requiredEvidenceState !== undefined
      ? { required_evidence_state: fields.requiredEvidenceState } : {}),
    ...(fields.partialCoverage !== undefined ? { partial_coverage: fields.partialCoverage } : {}),
    ...(fields.coverageUnknown === true ? { coverage_unknown: true } : {}),
    ...(fields.unresolvedRequirementIds !== undefined
      ? { unresolved_requirement_ids: fields.unresolvedRequirementIds } : {}),
    ...(fields.unresolvedRequirementIdsSourceTotal !== undefined
      ? { unresolved_requirement_ids_source_total: fields.unresolvedRequirementIdsSourceTotal } : {}),
    ...(fields.unresolvedRequiredChecks !== undefined
      ? { unresolved_required_checks: fields.unresolvedRequiredChecks } : {}),
    ...(fields.unresolvedRequiredChecksSourceTotal !== undefined
      ? { unresolved_required_checks_source_total: fields.unresolvedRequiredChecksSourceTotal } : {}),
    ...(fields.carriedPriorFindings !== undefined
      ? { carried_prior_findings: fields.carriedPriorFindings.map((finding) => ({
          id: finding.id,
          severity: finding.severity,
          ...(finding.category !== undefined ? { category: finding.category } : {}),
          message: finding.message,
          ...(finding.priorPath !== undefined ? { prior_path: finding.priorPath } : {}),
          ...(finding.priorLine !== undefined ? { prior_line: finding.priorLine } : {}),
          path: finding.path,
          line: finding.line,
          ...(finding.endLine !== undefined ? { end_line: finding.endLine } : {}),
          ...(finding.evidence !== undefined ? { evidence: finding.evidence } : {}),
        })) }
      : {}),
    ...(fields.carriedPriorFindingsSourceTotal !== undefined
      ? { carried_prior_findings_source_total: fields.carriedPriorFindingsSourceTotal } : {}),
    ...(fields.carriedPriorEvidenceUnavailable !== undefined
      ? { carried_prior_evidence_unavailable: fields.carriedPriorEvidenceUnavailable } : {}),
    ...(fields.carriedPriorEvidenceTruncated !== undefined
      ? { carried_prior_evidence_truncated: fields.carriedPriorEvidenceTruncated } : {}),
  };
}

function envelopeToWire(envelope: PublicationEnvelope): Record<string, unknown> {
  return {
    schema: envelope.schema,
    review_id: envelope.reviewId,
    review: envelope.review,
    ...(envelope.finalDisposition !== null
      ? { final_disposition: envelope.finalDisposition }
      : {}),
    analysis_engine: envelope.analysisEngine,
    fields: envelopeFieldsToWire(envelope.fields),
    ...(envelope.inlineAnchors === undefined || envelope.inlineAnchors.length === 0
      ? {}
      : {
        inline_anchors: envelope.inlineAnchors.map((file) => ({
          path: file.path,
          lines: file.lines.map(({ line, position }) => [line, position]),
        })),
      }),
  };
}

const REVIEW_ID_RE = /^[0-9a-f]{8,32}$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringArray(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string")
    ? value as string[]
    : undefined;
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

/** Strict parse of an unknown payload's parsed JSON. Returns null when the
 * value is not a tagged envelope this runtime fully recognizes (an un-tagged
 * legacy payload — null means "sticky payload, not a verdict envelope") —
 * see `parseVerdictEnvelope` for the tagged-but-invalid distinction. */
export function parsePublicationEnvelope(parsed: unknown): PublicationEnvelope | null {
  if (!isPlainRecord(parsed) || parsed.schema !== PUBLICATION_ENVELOPE_SCHEMA) return null;
  return parseVerdictEnvelope(parsed);
}

/** True when the payload text carries the envelope schema tag (cheap string
 * pre-check used by the sticky/native branch BEFORE a full parse). */
export function hasPublicationEnvelopeTag(payload: string): boolean {
  return payload.includes(`"schema":"${PUBLICATION_ENVELOPE_SCHEMA}"`);
}

/** Parse a payload already known (or hoped) to be an envelope.
 * `kind: "legacy"` is the un-tagged sticky shape; `kind: "invalid"` is a
 * tagged payload this runtime refuses TERMINALLY (a corrupt or future-schema
 * envelope must never reach the forge with a guessed interpretation). */
export type PayloadDisposition =
  | { readonly kind: "legacy" }
  | { readonly kind: "envelope"; readonly envelope: PublicationEnvelope }
  | { readonly kind: "invalid" };

export function classifyPublicationPayload(payload: string): PayloadDisposition {
  if (!hasPublicationEnvelopeTag(payload)) return { kind: "legacy" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return { kind: "invalid" };
  }
  if (!isPlainRecord(parsed) || parsed.schema !== PUBLICATION_ENVELOPE_SCHEMA) {
    // Tag substring inside some other document: an un-tagged payload keeps
    // the sticky path (the tag is not at the schema position).
    return { kind: "legacy" };
  }
  const envelope = parseVerdictEnvelope(parsed);
  return envelope === null ? { kind: "invalid" } : { kind: "envelope", envelope };
}

function parseVerdictEnvelope(parsed: Record<string, unknown>): PublicationEnvelope | null {
  for (const key of Object.keys(parsed)) {
    if (key !== "schema" && key !== "review_id" && key !== "review"
      && key !== "final_disposition" && key !== "final_disposition_refused"
      && key !== "analysis_engine" && key !== "fields" && key !== "inline_anchors") return null;
  }
  if (typeof parsed.review_id !== "string" || !REVIEW_ID_RE.test(parsed.review_id)) return null;
  if (!isPlainRecord(parsed.review)) return null;
  // Legacy tolerance: older envelopes carried a `final_disposition_refused`
  // marker. The field is gone — a null `finalDisposition` IS the refusal
  // signal now (the publisher's single unreadable-record path covers both
  // missing and unreadable) — but the key stays accepted so a persisted
  // envelope from before the removal still parses, with the marker's
  // consistency rules unchanged.
  const refused = parsed.final_disposition_refused;
  if (refused !== undefined && refused !== true) return null;
  if (parsed.final_disposition !== undefined && refused === true) return null;
  let disposition: FinalDisposition | null = null;
  if (parsed.final_disposition !== undefined) {
    disposition = parseFinalDisposition(parsed.final_disposition);
    if (disposition === null) return null;
  }
  if (typeof parsed.analysis_engine !== "string"
    || parsed.analysis_engine.length > ANALYSIS_ENGINE_MAX_CHARS) return null;
  if (!isPlainRecord(parsed.fields)) return null;
  const fields = parseEnvelopeFields(parsed.fields);
  if (fields === null) return null;
  let inlineAnchors: readonly InlineAnchorFile[] | undefined;
  if (parsed.inline_anchors !== undefined) {
    const parsedAnchors = parseInlineAnchors(parsed.inline_anchors);
    if (parsedAnchors === null) return null;
    inlineAnchors = parsedAnchors;
  }
  const envelope: PublicationEnvelope = Object.freeze({
    schema: PUBLICATION_ENVELOPE_SCHEMA,
    reviewId: parsed.review_id,
    review: parsed.review,
    finalDisposition: disposition,
    analysisEngine: parsed.analysis_engine,
    fields,
    ...(inlineAnchors === undefined ? {} : { inlineAnchors }),
  });
  return envelope;
}

/** #1926: strict parse of the persisted anchor projection. Only the shape the
 * writer produces is accepted — sorted, unique, positive lines/positions —
 * so a forged payload cannot smuggle an unbounded or ambiguous map into the
 * publisher. */
function parseInlineAnchors(value: unknown): readonly InlineAnchorFile[] | null {
  if (!Array.isArray(value)) return null;
  const files: InlineAnchorFile[] = [];
  const seenPaths = new Set<string>();
  for (const entry of value) {
    if (!isPlainRecord(entry)) return null;
    for (const key of Object.keys(entry)) {
      if (key !== "path" && key !== "lines") return null;
    }
    if (typeof entry.path !== "string" || entry.path === "" || entry.path.length > 4096) return null;
    if (seenPaths.has(entry.path)) return null;
    seenPaths.add(entry.path);
    if (!Array.isArray(entry.lines) || entry.lines.length === 0) return null;
    const lines: { line: number; position: number }[] = [];
    let lastLine = 0;
    for (const row of entry.lines) {
      if (!Array.isArray(row) || row.length !== 2) return null;
      const [line, position] = row as [unknown, unknown];
      if (typeof line !== "number" || !Number.isSafeInteger(line) || line <= lastLine) return null;
      if (typeof position !== "number" || !Number.isSafeInteger(position) || position <= 0) return null;
      lastLine = line;
      lines.push({ line, position });
    }
    files.push({ path: entry.path, lines });
  }
  return files;
}

function parseEnvelopeFields(value: Record<string, unknown>): EnvelopePublicationFields | null {
  for (const key of Object.keys(value)) {
    if (![
      "required_checks", "incomplete_reason", "verdict_policy", "derived_obligation_state",
      "required_evidence_state", "partial_coverage", "coverage_unknown",
      "unresolved_requirement_ids", "unresolved_requirement_ids_source_total",
      "unresolved_required_checks", "unresolved_required_checks_source_total",
      "carried_prior_findings", "carried_prior_findings_source_total", "carried_prior_evidence_unavailable",
      "carried_prior_evidence_truncated",
    ].includes(key)) return null;
  }
  if (typeof value.required_checks !== "string") return null;
  if (typeof value.incomplete_reason !== "string") return null;
  // The policy is a closed vocabulary: a member outside the contract's enum
  // is a corrupt (or forgeable) payload, refused like every other incoherent
  // envelope member — never published with a guessed interpretation.
  if (value.verdict_policy !== undefined
    && (typeof value.verdict_policy !== "string"
      || !(ENUM_INPUTS["verdict-policy"] as readonly string[]).includes(value.verdict_policy))) {
    return null;
  }
  for (const key of ["derived_obligation_state", "required_evidence_state"] as const) {
    if (value[key] !== undefined && typeof value[key] !== "string") return null;
  }
  if (value.coverage_unknown !== undefined && value.coverage_unknown !== true) return null;
  const fields: { -readonly [K in keyof EnvelopePublicationFields]: EnvelopePublicationFields[K] } = {
    requiredChecks: value.required_checks,
    incompleteReason: value.incomplete_reason,
  };
  if (value.verdict_policy !== undefined) fields.verdictPolicy = value.verdict_policy as string;
  if (value.derived_obligation_state !== undefined) {
    fields.derivedObligationState = value.derived_obligation_state as string;
  }
  if (value.required_evidence_state !== undefined) {
    fields.requiredEvidenceState = value.required_evidence_state as string;
  }
  if (value.partial_coverage !== undefined) {
    // The same shape gate `parsePartialCoverageField` applies on the Action
    // side: an object with a string stop_reason, never a bare string.
    const gap = value.partial_coverage;
    if (!isPlainRecord(gap) || typeof gap.stop_reason !== "string") return null;
    fields.partialCoverage = gap as unknown as PartialCoverage;
  }
  if (value.coverage_unknown === true) fields.coverageUnknown = true;
  const requirementIds = stringArray(value.unresolved_requirement_ids);
  if (value.unresolved_requirement_ids !== undefined && requirementIds === undefined) return null;
  if (requirementIds !== undefined) fields.unresolvedRequirementIds = requirementIds;
  const requirementTotal = nonNegativeInteger(value.unresolved_requirement_ids_source_total);
  if (value.unresolved_requirement_ids_source_total !== undefined
    && requirementTotal === undefined) return null;
  if (requirementTotal !== undefined) fields.unresolvedRequirementIdsSourceTotal = requirementTotal;
  const checkIds = stringArray(value.unresolved_required_checks);
  if (value.unresolved_required_checks !== undefined && checkIds === undefined) return null;
  if (checkIds !== undefined) fields.unresolvedRequiredChecks = checkIds;
  const checkTotal = nonNegativeInteger(value.unresolved_required_checks_source_total);
  if (value.unresolved_required_checks_source_total !== undefined
    && checkTotal === undefined) return null;
  if (checkTotal !== undefined) fields.unresolvedRequiredChecksSourceTotal = checkTotal;
  if (value.carried_prior_findings !== undefined) {
    const parsedCarried = parseCarriedPriorFindings(value.carried_prior_findings);
    if (parsedCarried === undefined) return null;
    fields.carriedPriorFindings = parsedCarried;
  }
  const carriedSourceTotal = nonNegativeInteger(value.carried_prior_findings_source_total);
  if (value.carried_prior_findings_source_total !== undefined && carriedSourceTotal === undefined) return null;
  if (carriedSourceTotal !== undefined && fields.carriedPriorFindings !== undefined
    && carriedSourceTotal < fields.carriedPriorFindings.length) return null;
  if (carriedSourceTotal !== undefined) fields.carriedPriorFindingsSourceTotal = carriedSourceTotal;
  if (value.carried_prior_evidence_unavailable !== undefined) {
    if (typeof value.carried_prior_evidence_unavailable !== "boolean") return null;
    fields.carriedPriorEvidenceUnavailable = value.carried_prior_evidence_unavailable;
  }
  if (value.carried_prior_evidence_truncated !== undefined) {
    if (typeof value.carried_prior_evidence_truncated !== "boolean") return null;
    fields.carriedPriorEvidenceTruncated = value.carried_prior_evidence_truncated;
  }
  return fields;
}

function parseCarriedPriorFindings(value: unknown): readonly CarriedPriorFindingInput[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const carried: CarriedPriorFindingInput[] = [];
  for (const raw of value) {
    if (!isPlainRecord(raw)) return undefined;
    if (typeof raw.id !== "string" || typeof raw.severity !== "string" || typeof raw.message !== "string"
      || typeof raw.path !== "string" || typeof raw.line !== "number" || !Number.isFinite(raw.line)) return undefined;
    if ((raw.category !== undefined && typeof raw.category !== "string")
      || (raw.prior_path !== undefined && raw.prior_path !== null && typeof raw.prior_path !== "string")
      || (raw.prior_line !== undefined && raw.prior_line !== null && (typeof raw.prior_line !== "number" || !Number.isFinite(raw.prior_line)))
      || (raw.end_line !== undefined && raw.end_line !== null && (typeof raw.end_line !== "number" || !Number.isFinite(raw.end_line)))
      || (raw.evidence !== undefined && typeof raw.evidence !== "string")) return undefined;
    carried.push({
      id: raw.id,
      severity: raw.severity,
      message: raw.message,
      ...(typeof raw.category === "string" ? { category: raw.category } : {}),
      ...(typeof raw.prior_path === "string" ? { priorPath: raw.prior_path } : {}),
      ...(typeof raw.prior_line === "number" ? { priorLine: raw.prior_line } : {}),
      path: raw.path,
      line: raw.line,
      ...(raw.end_line !== undefined ? { endLine: raw.end_line as number | null } : {}),
      ...(typeof raw.evidence === "string" ? { evidence: raw.evidence } : {}),
    });
  }
  return carried;
}

/** Map a parsed envelope plus publish-time identity onto the shared
 * publisher's input for `review_verdict` mode.
 *
 * What this deliberately does NOT carry: the deprecated inert flags (never
 * set — the publisher only warns about them), reviewer routing and triage /
 * confidence sections (feature-default-off disclosures the envelope does not
 * transport), and `rerunLabel` (the label lifecycle is not part of verdict
 * publication). Inline anchors ARE carried: the envelope persists the
 * reviewed diff's findings-relevant anchor projection (#1926 acceptance) and
 * `publishVerdictThroughSharedPath` feeds it back to the same comment
 * builder the Action uses, so the findings reach inline review comments
 * exactly as they would on the Action path. Fork policy is FAIL CLOSED here:
 * `approveForks: false` always — the operator route never opts into
 * cross-repository approval, and an unknown fork state reads as a fork. */
export function buildVerdictPublishInput(
  envelope: PublicationEnvelope,
  target: VerdictPublishTarget,
): PublishInput {
  const reviewMarkdown = typeof envelope.review.review_markdown === "string"
    ? envelope.review.review_markdown
    : "";
  const verdict = typeof envelope.review.verdict === "string" ? envelope.review.verdict : "";
  const findings = Array.isArray(envelope.review.findings) ? envelope.review.findings : [];
  const { fields } = envelope;
  return {
    mode: "review_verdict",
    reviewMarkdown,
    verdict,
    // The policy the RUN resolved (engine provenance), or the v3 contract
    // default when the run directory could not disclose it. This route has
    // no input channel that could steer the engine to a different policy —
    // the execution request carries no override and the worker's stage env
    // resolves to this same shipped default — so an undisclosed policy can
    // only mean the default, never a legacy opt-out that would drop the
    // findings table this body is the findings' only channel through.
    verdictPolicy: fields.verdictPolicy ?? "strict",
    analysisEngine: envelope.analysisEngine,
    baseSha: target.baseSha,
    headSha: target.headSha,
    prNumber: target.prNumber,
    commentMarker: target.commentMarker,
    reviewRoute: "",
    cacheHitRatio: "",
    // #1926: inline anchors ARE delivered — the envelope persists the
    // findings-relevant anchor projection (see `inlineAnchorsFromRunDir`),
    // and `publishVerdictThroughSharedPath` feeds it to the shared builder.
    // An envelope with no projection still publishes every finding through
    // the body's structured table, never a dropped comment.
    inlineFindings: true,
    inlineFindingsMax: parseInlineFindingsMax(undefined),
    findings,
    cleanupPreviousNativeReviews: "auto",
    approveForks: false,
    isForkPr: target.isForkPr,
    upstreamLinkMode: "inert",
    conditionalPresence: {
      linkedIssue: false,
      evidenceProvider: false,
      standards: false,
      toolHarnessFindings: false,
      toolHarnessResults: false,
    },
    requiredChecks: fields.requiredChecks,
    incompleteReason: fields.incompleteReason,
    ...(fields.derivedObligationState !== undefined
      ? { derivedObligationState: fields.derivedObligationState } : {}),
    ...(fields.requiredEvidenceState !== undefined
      ? { requiredEvidenceState: fields.requiredEvidenceState } : {}),
    ...(fields.partialCoverage !== undefined ? { partialCoverage: fields.partialCoverage } : {}),
    ...(fields.coverageUnknown === true ? { coverageUnknown: true } : {}),
    ...(fields.unresolvedRequirementIds !== undefined
      ? { unresolvedRequirementIds: fields.unresolvedRequirementIds } : {}),
    ...(fields.unresolvedRequirementIdsSourceTotal !== undefined
      ? { unresolvedRequirementIdsSourceTotal: fields.unresolvedRequirementIdsSourceTotal } : {}),
    ...(fields.unresolvedRequiredChecks !== undefined
      ? { unresolvedRequiredChecks: fields.unresolvedRequiredChecks } : {}),
    ...(fields.unresolvedRequiredChecksSourceTotal !== undefined
      ? { unresolvedRequiredChecksSourceTotal: fields.unresolvedRequiredChecksSourceTotal } : {}),
    ...(fields.carriedPriorFindings !== undefined
      ? { carriedPriorFindings: fields.carriedPriorFindings } : {}),
    ...(fields.carriedPriorFindingsSourceTotal !== undefined
      ? { carriedPriorFindingsSourceTotal: fields.carriedPriorFindingsSourceTotal } : {}),
    ...(fields.carriedPriorEvidenceUnavailable !== undefined
      ? { carriedPriorEvidenceUnavailable: fields.carriedPriorEvidenceUnavailable } : {}),
    ...(fields.carriedPriorEvidenceTruncated !== undefined
      ? { carriedPriorEvidenceTruncated: fields.carriedPriorEvidenceTruncated } : {}),
    ...(envelope.finalDisposition !== null
      ? { finalDisposition: envelope.finalDisposition }
      : {}),
    reviewId: envelope.reviewId,
    forgejoPositions: target.platform === "forgejo",
  };
}

/** One verdict publication through the SHARED publisher. The capability owns
 * building the platform `PublishPlatformApi` and mapping the result onto the
 * durable publication record; this owns only the call. The reviewed diff does
 * not ride the payload — the envelope's persisted anchor projection (#1926)
 * is the anchor source, so a replay anchors exactly as the first pass. */
export async function publishVerdictThroughSharedPath(
  envelope: PublicationEnvelope,
  target: VerdictPublishTarget,
  api: PublishPlatformApi,
): Promise<PublishResult> {
  const anchorPositions = envelopeAnchorPositions(envelope);
  return publishReview(buildVerdictPublishInput(envelope, target), api, {
    diffText: "",
    ...(anchorPositions === undefined ? {} : { anchorPositions }),
  });
}
