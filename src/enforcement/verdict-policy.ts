/**
 * Verdict policy (#680 port of `pr_reviewer/enforcement.py::apply_verdict_policy`,
 * carrying #772 and the #775 opt-in rework; #811 adds the strict mapping).
 *
 * Monotonic escalation from structured findings: with
 * `findings_severity_gated`, blocker-severity findings escalate an approve to
 * request_changes. When the consumer opts in via the non-blocking category
 * list, blocker/major findings in those categories are first capped at minor
 * (unless the PR carries a security risk flag); when that cap leaves nothing
 * blocking, no required check is unresolved, and the model asked for changes,
 * the verdict is relaxed to approve — the one downgrade this policy makes.
 * Non-blocker findings never downgrade a model request_changes, and when the
 * model produced no findings the model verdict stands.
 *
 * `strict` (the v3 default, #811) is not an escalation on top of the model
 * verdict but a derivation: see `applyStrictVerdictPolicy` below.
 */
import type { ReviewArtifact, ArtifactFinding } from "./artifact.js";
import {
  CI_ONLY_RELAXATION_NOTE,
  GATED_FINDINGS_RELAXATION_NOTE,
  REFUTED_GROUNDING_RELAXATION_NOTE,
  VERIFICATION_ONLY_RELAXATION_NOTE,
} from "./artifact.js";
import type { DeclaredMaterialUnknown, VerdictPolicySource, VerdictValue } from "../model/types.js";
import { citationNamesExplicitLine, parseCitationLocation } from "./citations.js";

/**
 * Categories a consumer may declare non-blocking (`non_blocking_finding_categories`,
 * opt-in, empty by default): under findings_severity_gated their findings are
 * capped at minor so a review cannot keep requesting changes on those asks
 * alone. security is never eligible, and a PR carrying a security risk flag is
 * exempt — a missing test on auth or path handling can still block.
 */
export const NON_BLOCKING_ELIGIBLE: ReadonlySet<string> = new Set([
  "tests", "docs", "style", "question", "performance", "bug", "other",
]);

/**
 * #977: finding categories that can never request changes, under every
 * verdict policy. A `verification` finding asks the author to confirm
 * something the review tools cannot reach (a production metric, a flag, an
 * external service, a value in another repository); it cannot be satisfied
 * by a code change, so it must never block. It stays visible as an open
 * finding — under strict it publishes as an approve carrying findings.
 */
export const ALWAYS_NON_BLOCKING_CATEGORIES: ReadonlySet<string> = new Set(["verification"]);

/** True when a finding's category is unconditionally non-blocking (#977). */
export function isAlwaysNonBlockingCategory(category: unknown): boolean {
  return typeof category === "string" && ALWAYS_NON_BLOCKING_CATEGORIES.has(category);
}

/** The severities that can request changes on their own (#811): blocker and major. */
export function isBlockingSeverity(severity: unknown): boolean {
  return severity === "blocker" || severity === "major";
}

/** A finding that can be counted as blocking: blocker/major and not #977. */
function isBlockingFinding(finding: ArtifactFinding): boolean {
  return isBlockingSeverity(finding.severity) && !isAlwaysNonBlockingCategory(finding.category);
}

export const SECURITY_RISK_FLAGS: ReadonlySet<string> = new Set([
  "auth_changes", "public_route_changes", "file_serving_changes",
  "path_handling_changes", "secret_handling_changes", "db_or_migration_changes",
  "linked_security_issue",
]);

/** Parse the configured category list, intersected with the eligible set. */
export function parseNonBlockingCategories(raw: string | undefined | null): Set<string> {
  const wanted = new Set(
    (raw ?? "")
      .split(",")
      .map((part) => part.trim().toLowerCase())
      .filter((part) => part !== ""),
  );
  return new Set([...wanted].filter((category) => NON_BLOCKING_ELIGIBLE.has(category)));
}

/** True when the classification carried any security risk flag. */
export function securityRiskFlagged(classification: unknown): boolean {
  const flags = (classification as { risk_flags?: unknown } | null | undefined)?.risk_flags;
  return Array.isArray(flags) && flags.some((flag) => SECURITY_RISK_FLAGS.has(flag as string));
}

/**
 * #976 accepts only an anchored list of pure check-status restatements.
 * The maintainer's invariant is "status-only syntax, not merely status-only vocabulary";
 * false negatives are preferable to deterministic false approvals.
 */
const CI_STATUS_RESTATEMENT_PREDICATES = [
  "failed", "has failed", "is failing", "is still failing", "still failing",
  "keeps failing", "keeps on failing", "has a terminal failure", "is red", "went red",
  "timed out", "was cancelled", "was canceled", "is cancelled", "is canceled",
  "cancelled", "canceled", "did not pass", "has not passed", "was superseded",
  "is broken", "is stuck", "is pending", "is not passing",
] as const;

export function capCiOnlyFindings(
  findings: ArtifactFinding[],
  checkNames: ReadonlySet<string>,
): boolean {
  const names = [...checkNames]
    .filter((name) => name.trim() !== "")
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp);
  if (names.length === 0) return false;

  const nameSlot = `(?<![\\p{L}\\p{N}_])(?:${names.join("|")})(?![\\p{L}\\p{N}_])`;
  const namePhrase = `${nameSlot}(?:\\s*(?:,|\\band\\b|\\bor\\b)\\s*${nameSlot})*`;
  const predicates = CI_STATUS_RESTATEMENT_PREDICATES.map(escapeRegExp).join("|");
  const restatement = new RegExp(
    `^(?:(?:the|a|an)\\s+)?${namePhrase}\\s+(?:again\\s+|still\\s+)?(?:${predicates})(?:\\s+again)?[.!]?$`,
    "iu",
  );

  let capped = false;
  for (const finding of findings) {
    if (
      finding.file !== null
      || !isBlockingSeverity(finding.severity)
      || !restatement.test(finding.message.trim())
    ) continue;

    finding.capped_from = finding.severity;
    finding.severity = "info";
    finding.ci_capped = true;
    capped = true;
  }
  return capped;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function capNonBlockingFindings(
  findings: ArtifactFinding[],
  categories: ReadonlySet<string>,
  securityFlagged: boolean,
): boolean {
  // v2 intersects the configured list with the eligible set inside
  // _cap_non_blocking_findings; keep that defense here so a caller that
  // bypasses parseNonBlockingCategories can never cap `security`.
  const effective = new Set([...categories].filter((c) => NON_BLOCKING_ELIGIBLE.has(c)));
  if (effective.size === 0 || securityFlagged) {
    return false;
  }
  let capped = false;
  for (const finding of findings) {
    if (
      effective.has(finding.category)
      && (finding.severity === "blocker" || finding.severity === "major")
    ) {
      finding.capped_from = finding.severity;
      finding.severity = "minor";
      capped = true;
    }
  }
  return capped;
}

function noBlockingFindings(findings: ArtifactFinding[]): boolean {
  return !findings.some(isBlockingFinding);
}

function canRelaxForCiOnly(artifact: ReviewArtifact, forced: boolean, unmetReviewObligations: readonly string[] = []): boolean {
  // #1505: only UNMET rows (confirmed negatives) gate relaxation. An
  // UNRESOLVED row is a coverage state — the publish boundary withholds the
  // approval instead — so it must not keep a verification-only
  // request_changes blocked (a review that could not gather evidence is not
  // a defect claim).
  return unmetReviewObligations.length === 0
    && !forced
    && !hasUnresolvedRequiredCheck(artifact)
    && artifact.required_checks !== "incomplete"
    && artifact.requirement_trace_incomplete !== true;
}

/**
 * #770 interplay: the MODEL's own structured `unresolved` — and `unmet`
 * (#1381: a performed-and-failed check, a confirmed negative) — dispositions
 * also hold the relaxation gate — a review that left a required check
 * unresolved or failed it does not get relaxed to approve by category
 * capping.
 */
function hasUnresolvedRequiredCheck(artifact: ReviewArtifact): boolean {
  const rows = artifact.required_check_dispositions;
  return Array.isArray(rows)
    && rows.some((row) => {
      const status = (row as { status?: unknown } | null)?.status;
      return status === "unresolved" || status === "unmet";
    });
}

/**
 * #977: relax a model-authored request_changes whose ONLY still-open findings
 * are verification asks — the author has nothing to change.
 *
 * Deliberately narrow. It never fires for a zero-finding request_changes, a
 * mixed finding set, or when any independent deterministic gate is in play:
 * a fail-closed enforcement layer, an unresolved required check, incomplete
 * required-check coverage, or an unmet requirement trace. Everywhere else the
 * model pass-through contract is unchanged.
 */
export function relaxVerificationOnlyVerdict(
  artifact: ReviewArtifact,
  options: { forced: boolean; unmetReviewObligations?: readonly string[] },
): boolean {
  if (artifact.verdict !== "request_changes") return false;
  if (!canRelaxForCiOnly(artifact, options.forced, options.unmetReviewObligations)) return false;
  const findings = artifact.findings;
  if (!Array.isArray(findings) || findings.length === 0) return false;
  if (!findings.every((finding) => isAlwaysNonBlockingCategory(finding.category))) return false;
  artifact.review_markdown = (artifact.review_markdown || "") + "\n\n" + VERIFICATION_ONLY_RELAXATION_NOTE;
  artifact.verdict = "approve";
  artifact.verdict_source = "findings";
  return true;
}

/**
 * #976: relax a model-authored request_changes when every open finding is
 * either #977 verification or a CI-only conclusion capped to info. It keeps
 * the same forced/unresolved-check safeguards but is separate from #977's
 * verification-only contract.
 */
export function relaxCiOnlyVerdict(
  artifact: ReviewArtifact,
  options: { forced: boolean; unmetReviewObligations?: readonly string[] },
): boolean {
  if (artifact.verdict !== "request_changes") return false;
  if (!canRelaxForCiOnly(artifact, options.forced, options.unmetReviewObligations)) return false;
  const findings = artifact.findings;
  if (!Array.isArray(findings) || findings.length === 0) return false;
  const allRelaxable = findings.every((finding) =>
    isAlwaysNonBlockingCategory(finding.category)
    || (finding.ci_capped === true && finding.severity === "info"));
  if (!allRelaxable) return false;
  artifact.review_markdown = (artifact.review_markdown || "") + "\n\n" + CI_ONLY_RELAXATION_NOTE;
  artifact.verdict = "approve";
  artifact.verdict_source = "findings";
  return true;
}

/**
 * #1016: a finding whose grounding_status is "refuted" or "unsupported"
 * carries positive evidence the claim is wrong (source contradicted it, or
 * there was no specific violation to verify). A "grounded" finding keeps
 * its severity; an "unverified" finding could not be checked at all.
 *
 * The relaxation below only accepts refuted/unsupported demotions — never
 * unverified ones. Unknown evidence cannot certify a clean review: the
 * verifier did not disprove the claim, it just could not read the source.
 * The review and the publish guard keep `request_changes` for those
 * (strict mapping sees the unverified list via the `forced` signal at its
 * call site; this relaxer refuses to flip a verdict whose only blockers
 * could not be checked).
 */
function isRefutedOrUnsupportedGrounding(finding: ArtifactFinding): boolean {
  const status = (finding as { grounding_status?: unknown }).grounding_status;
  return status === "refuted" || status === "unsupported";
}

function isUnverifiedGrounding(finding: ArtifactFinding): boolean {
  return (finding as { grounding_status?: unknown }).grounding_status === "unverified";
}

/**
 * #1016/#1656: a blocker-level finding the deterministic boundary demoted
 * to minor because its source claim could not be checked — unknown
 * evidence, not a refutation. A demotion's `capped_from` and
 * `grounding_status` are set together only by `applyBlockerVerification`
 * (its recorded "grounded" decision sets the status alone and keeps the
 * severity, so it cannot collide here); the other capping paths set
 * `capped_from` alone and never record a grounding status, so this cannot
 * collide with another capping path's `capped_from: "blocker"`.
 *
 * #1656: this predicate no longer FORCES `request_changes` anywhere — an
 * unverified blocker/major claim is a MATERIAL UNKNOWN (the claim remains
 * current-head relevant but could not be grounded or refuted), published as
 * an abstention (`incomplete`) by the authoritative disposition, never as a
 * fabricated code blocker. The engine builds the disposition's
 * `unverified_blocking_claim` evidence from this exact predicate. #1973
 * round 4 narrowed one case: under the reviewer's OWN completed `approve`
 * the discarded claim is the ADVISORY disclosure instead, because the
 * reviewer already weighed it and finished the review; everywhere else the
 * #1016 fail-closed guarantee holds through the disposition's withheld
 * certification.
 */
export function isUnverifiedBlockingGrounding(finding: ArtifactFinding): boolean {
  const status = (finding as { grounding_status?: unknown }).grounding_status;
  if (status !== "unverified") return false;
  const original = finding.capped_from;
  if (original === "blocker" || original === "major") return true;
  return original === undefined && (finding.severity === "blocker" || finding.severity === "major");
}

/**
 * #1835: a blocker/major finding the deterministic verification boundary
 * never decided. Since #1835 the boundary records EVERY classified claim's
 * decision on the finding (`grounding_status` includes "grounded"), so a
 * missing status on an open blocker/major finding means no claim kind was
 * classified: the finding's establishment rests on the reviewer's
 * unqualified assertion alone. A deterministic capping path's decision
 * (`capped_from`/`ci_capped`) counts as attested, so this is exactly the
 * complement of the boundary's reach. Never true for non-blocking
 * severities or always-non-blocking categories — those cannot carry a
 * verdict, and the authority question is moot for them.
 */
export function isUnattestedBlockingFinding(finding: ArtifactFinding): boolean {
  if (finding.severity !== "blocker" && finding.severity !== "major") return false;
  if (isAlwaysNonBlockingCategory(finding.category)) return false;
  if (finding.capped_from !== undefined || finding.ci_capped === true) return false;
  return finding.grounding_status === undefined;
}

/** The open blocker/major finding predicate behind `hasBlockingOpenFinding`
 * (#811): blocker/major severity, in a category that can carry a verdict. */
export function isBlockingOpenFinding(finding: ArtifactFinding): boolean {
  return (finding.severity === "blocker" || finding.severity === "major")
    && !isAlwaysNonBlockingCategory(finding.category);
}

/**
 * #1835 round 2: the indexes of open blocker/major findings a reviewer's
 * OWN declared association undermines. The association is the declaration's
 * `affects` citation — the reviewer's answer to WHICH finding the unresolved
 * question contradicts — matched structurally by the one canonical citation
 * grammar. No subject-text comparison ever runs. A deterministically
 * attested finding (the boundary's recorded "grounded" decision, or a
 * capping path) is immune: the witness beats the reviewer's self-doubt. A
 * declaration whose citation parses as nothing associates with nothing — it
 * withholds certification on its own and can never reach a finding by
 * accident.
 *
 * Round 3: an association suppresses only when it resolves to EXACTLY ONE
 * suppressible candidate. A bare path over a file with several undecided
 * majors, or a line shared by several independent findings, is AMBIGUOUS —
 * it cannot identify the finding it contradicts, so it suppresses nothing
 * and every candidate keeps its standing authority (the fail-safe side: a
 * lost suppression costs accuracy of the event, a wrongful suppression
 * manufactures a block). An explicit line likewise never reaches a
 * line-less finding — a location the reviewer pinned cannot name a finding
 * that pins none.
 */
export function underminedBlockingFindingIndexes(
  findings: unknown,
  declared: ReadonlyArray<DeclaredMaterialUnknown>,
): Set<number> {
  const undermined = new Set<number>();
  if (!Array.isArray(findings) || declared.length === 0) return undermined;
  const candidates: Array<{ index: number; record: ArtifactFinding }> = [];
  findings.forEach((finding, index) => {
    const record = (finding ?? {}) as ArtifactFinding;
    if (!isBlockingOpenFinding(record)) return;
    if (record.grounding_status === "grounded" || record.capped_from !== undefined || record.ci_capped === true) return;
    candidates.push({ index, record });
  });
  if (candidates.length === 0) return undermined;
  for (const unknown of declared) {
    if (unknown.affects === null) continue;
    const loc = parseCitationLocation(unknown.affects);
    if (loc === null) continue;
    // `path:LINE` (or the range/diff-anchor spelling) names a line; a bare
    // `path` names the file. The distinction is the canonical grammar's own
    // answer (parseCitationLocation defaults a bare path to line 1), never
    // an ad-hoc probe — the `path:+LINE-END` anchor's colon is followed by
    // `+`, which a digit probe misreads as file-level.
    const explicitLine = citationNamesExplicitLine(unknown.affects);
    const matches = candidates.filter(({ record }) => {
      if (record.file !== loc.file) return false;
      return explicitLine ? record.line === loc.line : true;
    });
    if (matches.length === 1) undermined.add(matches[0]!.index);
  }
  return undermined;
}

/**
 * #1835 round 2: whether any open blocker/major finding still carries the
 * categorical authority to drive `request_changes` — every finding a
 * reviewer-declared association undermines is excluded (per finding, never
 * review-wide), computed over the same final findings array the
 * disposition's `blockingFindingOpen` input reads.
 */
export function hasUnunderminedBlockingFinding(
  findings: unknown,
  declared: ReadonlyArray<DeclaredMaterialUnknown>,
): boolean {
  if (!Array.isArray(findings)) return false;
  const undermined = underminedBlockingFindingIndexes(findings, declared);
  return findings.some((finding, index) => isBlockingOpenFinding((finding ?? {}) as ArtifactFinding) && !undermined.has(index));
}

/**
 * #1016: a blocker-level finding the deterministic boundary demoted to minor
 * because its source claim could not be checked. `capped_from` and
 * `grounding_status` are set together only by `applyBlockerVerification` —
 * the other capping paths (non-blocking category #775, CI evidence #976) set
 * `capped_from` alone and never record a grounding status — so this cannot
 * collide with another capping path's `capped_from: "blocker"`.
 */

/**
 * #1016: relax a model-authored request_changes whose every still-open finding
 * is non-blocking because the deterministic blocker-verification boundary
 * positively refuted it (grounding_status refuted/unsupported) — alongside
 * #977 verification and #976 CI-only findings. Same forced/unresolved-check
 * safeguards as #977; never fires for zero findings, a mixed finding set, any
 * independent deterministic gate, or when any demoted grounding is
 * "unverified" (unknown evidence, not a refutation).
 */
export function relaxUnverifiedBlockerVerdict(
  artifact: ReviewArtifact,
  options: { forced: boolean; unmetReviewObligations?: readonly string[] },
): boolean {
  if (artifact.verdict !== "request_changes") return false;
  if (!canRelaxForCiOnly(artifact, options.forced, options.unmetReviewObligations)) return false;
  const findings = artifact.findings;
  if (!Array.isArray(findings) || findings.length === 0) return false;
  // Unknown evidence must never certify a clean review: refuse the relaxer
  // outright when any open finding has grounding_status="unverified". The
  // authoritative disposition answers unknown evidence with the
  // `unverified_blocking_claim` material unknown (#1656), so an approve
  // reached here can never silently certify it either.
  if (findings.some(isUnverifiedGrounding)) return false;
  const allRelaxable = findings.every((finding) =>
    isAlwaysNonBlockingCategory(finding.category)
    || isRefutedOrUnsupportedGrounding(finding)
    || (finding.ci_capped === true && finding.severity === "info"));
  if (!allRelaxable) return false;
  if (!findings.some(isRefutedOrUnsupportedGrounding)) return false;
  artifact.review_markdown = (artifact.review_markdown || "") + "\n\n" + REFUTED_GROUNDING_RELAXATION_NOTE;
  artifact.verdict = "approve";
  artifact.verdict_source = "findings";
  return true;
}

export interface VerdictPolicyResult {
  /** The applied verdict source: "findings" when the strict mapping overrode
   * the model verdict from the open-findings rule, "enforcement" when a
   * fail-closed layer forced a verdict the model did not produce, "model"
   * otherwise. The runtime owns the vocabulary, so a provenance it gains
   * reaches this layer without a hand edit here. */
  source: VerdictPolicySource;
}

/**
 * Apply the verdict policy to the artifact in place. `policy` is the
 * `verdict_policy` config value ("model" default). `nonBlockingCategories`
 * is the parsed #775 opt-in list; `securityFlagged` the classification
 * risk-flag exemption. Returns (and records as `verdict_source`) the source
 * applied. Enforcement overlays run after this and can still force
 * request_changes.
 */
export function applyVerdictPolicy(
  artifact: ReviewArtifact,
  policy: string,
  options: { nonBlockingCategories: ReadonlySet<string>; securityFlagged: boolean },
): VerdictPolicyResult {
  const findings = artifact.findings;
  let source: VerdictPolicySource = "model";

  if (policy === "findings_severity_gated" && Array.isArray(findings)) {
    if (
      capNonBlockingFindings(findings, options.nonBlockingCategories, options.securityFlagged)
      && noBlockingFindings(findings)
      && artifact.verdict === "request_changes"
      && !hasUnresolvedRequiredCheck(artifact)
    ) {
      artifact.review_markdown += "\n\n" + GATED_FINDINGS_RELAXATION_NOTE;
      artifact.verdict = "approve";
      source = "findings";
    }
    // #1656: the boundary's demotion of an originally-blocker finding hides
    // it from the severity gate — after the demotion there are zero `blocker`
    // findings, so a model `approve` would survive even though the exact-head
    // source was never read. The #1016 fail-closed answer is now the
    // authoritative disposition's: an unverified blocker/major demotion is
    // `unverified_blocking_claim` MATERIAL evidence, so the review publishes
    // as an abstention (kind `incomplete`, native COMMENT, no certified
    // approval) instead of a fabricated code blocker. Only LIVE blocker
    // findings escalate here.
    const blockers = findings.filter((finding) => finding.severity === "blocker" && !isAlwaysNonBlockingCategory(finding.category));
    if (blockers.length > 0 && artifact.verdict !== "request_changes") {
      const detail = `${blockers.length} blocker finding(s) out of ${findings.length}`;
      artifact.review_markdown += (
        "\n\n_Verdict escalated from structured findings "
        + `(verdict_policy=findings_severity_gated): ${detail}; model verdict was '${artifact.verdict}'._`
      );
      artifact.verdict = "request_changes";
      source = "findings";
    }
  }

  artifact.verdict_source = source;
  return { source };
}

// ---------------------------------------------------------------------------
// #811: the strict verdict — the published verdict is a deterministic
// function of the normalized still-open findings and required-check
// coverage; the model's verdict is an input, not the final answer.
// ---------------------------------------------------------------------------

/**
 * The published review state under `verdict_policy=strict`, recorded in the
 * metadata marker's `review_result`: `issues` (blocking), `partial`
 * (coverage gap), `findings` (open non-blocking findings), `clean` (nothing
 * open, coverage complete). Precedence is blocking > partial > findings >
 * clean. `clean`/`issues` keep their v2 meaning because the unchanged-diff
 * carry-forward reads them; `findings`/`partial` carry an approve.
 */
export type StrictReviewResult = "issues" | "partial" | "findings" | "clean";

/** The open finding severities that can request changes (#811): blocker and
 * major only. Minor and info can never request changes on their own. */
export function hasBlockingOpenFinding(findings: unknown): boolean {
  return Array.isArray(findings) && findings.some((finding) => isBlockingOpenFinding((finding ?? {}) as ArtifactFinding));
}

/**
 * The strict state rule, shared by the enforcement mapping (which decides
 * the verdict from these inputs) and the publish step (which labels the
 * marker from the same inputs), so the two cannot drift. `requiredChecks`
 * is the completeness pass status; `none` (validation off or nothing to
 * check) is not a gap. #810's tool-loop partial coverage joins this once
 * implemented.
 */
export function strictReviewResult(
  verdict: string,
  findings: unknown,
  requiredChecks: unknown,
): StrictReviewResult {
  if (verdict === "request_changes") return "issues";
  // #1973: the explicit abstention projects `partial` — never a `clean`/`findings` approve.
  if (verdict === "incomplete") return "partial";
  if (requiredChecks === "incomplete") return "partial";
  if (Array.isArray(findings) && findings.length > 0) return "findings";
  return "clean";
}

export interface StrictVerdictOutcome {
  verdict: VerdictValue;
  reviewResult: StrictReviewResult;
  /** "model" when the published verdict equals the model's, "findings" when
   * the strict mapping overrode it (same vocabulary as applyVerdictPolicy). */
  source: VerdictPolicySource;
  /** True when the strict mapping's verdict differs from the model's own. */
  overridden: boolean;
}

function severityCounts(findings: ArtifactFinding[]): { blocking: number; total: number } {
  let blocking = 0;
  for (const finding of findings) {
    if (isBlockingFinding(finding)) blocking += 1;
  }
  return { blocking, total: findings.length };
}

function appendStrictNote(artifact: ReviewArtifact, detail: string, modelVerdict: string): void {
  artifact.review_markdown = (artifact.review_markdown || "")
    + `\n\n_Verdict set from open findings (verdict_policy=strict): ${detail}; `
    + `model verdict was '${modelVerdict}'._`;
}

/**
 * Build the strict-mapping attribution note for an override to
 * `request_changes`. Names every contributing safety signal so the reader
 * can see exactly why the verdict is what it is: a blocker count when
 * open blockers exist, and an enforcement-forced note when a fail-closed
 * layer fired. Multiple signals compose with `;` so the override line
 * stays one attribution note rather than two.
 */
function strictRequestChangesDetail(input: {
  counts: { blocking: number; total: number };
  forced: boolean;
  obligations?: readonly string[];
}): string {
  const parts: string[] = [];
  if (input.counts.blocking > 0) {
    parts.push(`${input.counts.blocking} blocker/major finding(s) out of ${input.counts.total} open`);
  }
  if (input.forced) {
    parts.push("a fail-closed enforcement layer forced request_changes");
  }
  if (input.obligations && input.obligations.length > 0) {
    parts.push(`required review evidence unresolved: ${input.obligations.join(", ")} (#1381)`);
  }
  if (parts.length === 0) {
    // No findings, no forced — the reviewer would be a request_changes with
    // nothing to attribute to. This branch is unreachable in practice: the
    // caller already established that at least one signal fires when this
    // helper runs.
    return "request_changes";
  }
  return parts.join("; ");
}

/**
 * Apply the strict verdict mapping (#811) to the artifact in place. Runs
 * LAST in the enforcement pipeline — after the completeness pass (which
 * records `required_checks`) and after the enforcement overlays — so it
 * sees the final still-open findings set: the normalized findings array
 * including any threads the settlement pass re-emitted. That array is the
 * single source of truth ("still-open" = after carry-forward resolution,
 * #792); there is no other open-findings set to reconcile with.
 *
 * Mapping: request_changes only when at least one open finding is blocker
 * or major; otherwise approve. `forced` is the caller's fail-closed signal
 * — a PROVEN-result forcing layer (an evidence-provider blocker or the
 * `required_check_validation_mode=fail` flip) fired for these inputs.
 *
 * #1656: the former #1016 unknown-evidence forcing is REMOVED from the
 * mapping. An unverified blocker/major demotion (the verifier could not
 * check the claim — it did not disprove it) is a MATERIAL UNKNOWN, not a
 * defect: the authoritative disposition publishes it as an abstention
 * (`unverified_blocking_claim` evidence, kind `incomplete`, native COMMENT
 * with no certified approval), preserving #1016's guarantee that an approve
 * can never silently certify a claim the verifier never confirmed — without
 * manufacturing a code blocker the reviewer did not prove. The engine
 * builds that evidence from `isUnverifiedBlockingGrounding` over the same
 * final findings set this mapping reads. #1973 round 4: the provenance this
 * mapping records is what decides the claim's materiality there — a
 * reviewer-owned `approve` discloses it as advisory, and an `approve` this
 * mapping derived from a `request_changes` keeps it material, so a
 * relaxation never certifies the review the reviewer declined to approve.
 *
 * When an override flips the model verdict, the attribution note names
 * EVERY contributing safety signal — blocker counts and forced
 * enforcement — so the review markdown discloses the full authority model.
 * Provenance (`verdict_source`) reflects the dominant authority per branch
 * ("findings" for blocker count, "enforcement" for forced).
 * When the mapping overrides the model verdict the review says so in one
 * line, as findings_severity_gated does.
 */
export function applyStrictVerdictPolicy(
  artifact: ReviewArtifact,
  options: {
    modelVerdict: string;
    forced: boolean;
    /** #1505: the ids of UNMET (forcing) obligation rows — confirmed
     * negatives that force `request_changes`. UNRESOLVED rows are
     * deliberately absent: they are a coverage state (the evidence was
     * never gathered), they never manufacture a blocking request here, and
     * they withhold the trusted approval through the disposition's
     * material-unknown evidence instead. */
    unmetReviewObligations?: readonly string[];
  },
): StrictVerdictOutcome {
  const findings = Array.isArray(artifact.findings) ? artifact.findings : [];
  const modelVerdict = options.modelVerdict;
  const counts = severityCounts(findings);
  const unmetObligations = options.unmetReviewObligations ?? [];
  const detail = (): string => strictRequestChangesDetail({
    counts,
    forced: options.forced,
    obligations: unmetObligations,
  });

  let verdict: VerdictValue;
  let overridden: boolean;
  let source: VerdictPolicySource;
  if (counts.blocking > 0) {
    verdict = "request_changes";
    overridden = modelVerdict !== "request_changes";
    source = overridden ? "findings" : "model";
    if (overridden) {
      appendStrictNote(
        artifact,
        detail(),
        modelVerdict,
      );
    }
  } else if (options.forced) {
    // A fail-closed enforcement layer decided this verdict. When the model
    // did not produce it, attributing the verdict to "model" would lie
    // about provenance — the deciding authority is the enforcement layer
    // ("enforcement"); the layer's own section discloses the forcing.
    verdict = "request_changes";
    overridden = modelVerdict !== "request_changes";
    source = overridden ? "enforcement" : "model";
    if (overridden) {
      appendStrictNote(
        artifact,
        detail(),
        modelVerdict,
      );
    }
  } else if (unmetObligations.length > 0) {
    // #1505 (was #1381's anti-relax half): only a confirmed negative — an
    // UNMET row, the check performed and the requirement not holding —
    // forces `request_changes` in this mapping, with the attribution note
    // naming the rows. An UNRESOLVED row is a coverage state: the evidence
    // was never gathered, the review is partial, and the trusted approval is
    // withheld at the publish boundary — it never manufactures a blocking
    // request here (#1447: preserve the found-defect vs review-incomplete
    // distinction). In the engine composition an unmet row already rides
    // `failClosedEnforcementFired`, so the forced branch above owns it; this
    // branch is the standalone guarantee for direct callers of the mapping.
    //
    // #1449: the `derived` source is deliberately NOT in this branch. An
    // undischarged derived obligation is missing coverage, not a defect
    // (#1447), so it never demotes an approve into a blocking
    // `request_changes` here; it withholds the trusted approval at the
    // publish boundary instead.
    verdict = "request_changes";
    overridden = modelVerdict !== "request_changes";
    source = overridden ? "enforcement" : "model";
    appendStrictNote(
      artifact,
      detail(),
      modelVerdict,
    );
  } else if (modelVerdict === "incomplete") {
    // #1973: the abstention publishes as-is, never a silent approve — a proven
    // defect above would already have taken `request_changes`.
    verdict = "incomplete";
    overridden = false;
    source = "model";
  } else {
    verdict = "approve";
    overridden = modelVerdict !== "approve";
    source = overridden ? "findings" : "model";
    if (overridden) {
      appendStrictNote(
        artifact,
        counts.total > 0
          ? `no blocker or major finding out of ${counts.total} open`
          : "no open findings",
        modelVerdict,
      );
    }
  }

  const reviewResult = strictReviewResult(verdict, findings, artifact.required_checks);
  artifact.verdict = verdict;
  artifact.verdict_source = source;
  return { verdict, reviewResult, source, overridden };
}
