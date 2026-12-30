import { PlatformRequestError } from "../platform/http.js";
import type { PlatformReadAdapter } from "../platform/types.js";
import { ciGatingChecks, type ExternalCheck } from "../platform/normalize.js";
import { ownerMatchesIdentity, type IdentityResolution, type TrustedOwnerIdentity } from "../platform/owner-identity.js";
import { deriveDraftState, deriveIsFork, derivePrState, normalizePrIdentity } from "../platform/pr.js";
import { resolvePlatform } from "../platform/resolve.js";
import type { ManagedComment, ManagedReview, PlatformAdapter } from "../platform/types.js";
import {
  buildMarkerFingerprint,
  collectConfigLines,
  computeConfigHash,
  computeDiffFingerprint,
  fingerprintsMatch,
} from "./fingerprint.js";
import { parseMetadata } from "./metadata.js";
import { decideAuthorityFromPayload } from "./comment-authority.js";
import { isIncompleteReason } from "../publish/outputs.js";
import { isNativeVerdictMode } from "../publish/publish.js";
import { createHash } from "node:crypto";
import { discoverRepositorySkills, RepositorySkillsError, type SkillCatalog } from "../context/repository-skills.js";
import { readStandardsFileAtRef, type StandardsRefResolution } from "../context/standards-file-ref.js";
import { DEFAULT_STANDARDS_FILE_CANDIDATES } from "../context/standards-file.js";
import {
  MAX_REPOSITORY_CONFIG_STRING_LENGTH,
  parseRepositoryConfigText,
  readRepositoryConfigFromRef,
} from "../config/repository-config.js";

/** The action's precheck decision path (#674) — TS port of the decision
 * layers of `scripts/check_review_needed.sh` + `pr_reviewer/precheck.py`.
 *
 * Flow (mirrors the v2 shell, step for step):
 *   1. platform resolution (once)
 *   2. label-driven re-review / unrelated-label no-op
 *   3. diff fetch (an unfetchable diff is treated as empty, never fatal)
 *   4. last managed review body → stored fingerprint marker
 *   5. deep_review=auto: selection signature, conservatively failed
 *   6. the should-review decision (a skip exits without a PR fetch)
 *   7. review path: PR object once → SHAs/fork → superseded guard →
 *      Forgejo permission preflight → proceed */

export type ReviewDecision = "review_needed" | "skip_no_changes" | "skip_already_reviewed";

export interface PrecheckResult {
  decision: ReviewDecision;
  diff_fingerprint: string;
  config_hash: string;
  broad_fingerprint: string;
  reason: string;
}

/** Read a boolean env flag the way the shell compared it (`== true`):
 * only a case-insensitive "true" counts, so a mistyped value degrades to
 * the safe side of each flag. */
export function envFlag(env: Record<string, string>, name: string, defaultValue: boolean): boolean {
  const raw = env[name];
  if (raw === undefined) return defaultValue;
  return raw.trim().toLowerCase() === "true";
}

/** The action's should-review decision over a diff (port of
 * `evaluate_precheck`). The only skip is a marker fingerprint match; an
 * empty diff is NOT a skip — it fingerprints as `empty-diff` so the marker
 * round-trip can skip subsequent runs. In v3 every non-skipped review is a
 * full review of the current PR. */
export function evaluatePrecheck(
  diffContent: string,
  previousFingerprints: readonly string[],
  options: { configHash?: string; forceReview?: boolean; skipIfDiffUnchanged?: boolean } = {},
): PrecheckResult {
  const configHash = options.configHash ?? "";
  const forceReview = options.forceReview ?? false;
  const skipIfDiffUnchanged = options.skipIfDiffUnchanged ?? true;
  const diffFp = computeDiffFingerprint(diffContent);
  const markerFp = diffFp || "empty-diff";
  const broad = buildMarkerFingerprint(markerFp, configHash);
  if (!forceReview && skipIfDiffUnchanged && fingerprintsMatch(broad, previousFingerprints)) {
    return {
      decision: "skip_already_reviewed",
      diff_fingerprint: markerFp,
      config_hash: configHash,
      broad_fingerprint: broad,
      reason: "Diff unchanged since last review",
    };
  }
  return {
    decision: "review_needed",
    diff_fingerprint: markerFp,
    config_hash: configHash,
    broad_fingerprint: broad,
    reason: "New or forced changes detected",
  };
}

/** Fold normalized external checks into one verdict-relevant conclusion
 * (#812): `failure` when any check failed, `pending` when none failed but
 * some are incomplete, `success` when every check passed, `none` when no
 * external check ran. The same states `checkRunState`/`statusState` emit.
 * An independent reviewer's rows (code scanning) are not CI and never enter
 * the fold (`ciGatingChecks`). */
export function externalChecksConclusion(allChecks: readonly ExternalCheck[]): "success" | "failure" | "pending" | "none" {
  const checks = ciGatingChecks(allChecks);
  let sawPending = false;
  let sawSuccess = false;
  for (const check of checks) {
    const state = String(check.state ?? "").toLowerCase();
    if (state === "failure") return "failure";
    if (state === "pending") sawPending = true;
    if (state === "success") sawSuccess = true;
  }
  if (sawPending) return "pending";
  if (sawSuccess) return "success";
  return checks.length === 0 ? "none" : "pending";
}

/** Map a decision to the action's (should_review, skip_reason). */
export function decisionToOutputs(decision: ReviewDecision): { shouldReview: boolean; skipReason: string } {
  if (decision === "skip_already_reviewed") return { shouldReview: false, skipReason: "diff-unchanged" };
  if (decision === "skip_no_changes") return { shouldReview: false, skipReason: "no-changes" };
  return { shouldReview: true, skipReason: "" };
}

/** A `labeled` event's label as GitHub/Forgejo actually send it: an object
 * with a `name` field. A bare string is also accepted (normalized producers
 * such as `readEvent` already resolve to this), but the type itself must
 * not hide the object shape the way a plain `string` field did (#892). */
export type PrecheckEventLabel = string | { name?: string | null } | null | undefined;

/** The `issue_comment` payload's `comment` object, normalized to the flat
 * shape the #914 re-review command consumes. Each sub-field is nullable
 * because a malformed / hostile comment must degrade to fewer fields, never
 * a throw (mirrors `StepEventComment` in `src/run/entrypoints.ts`). */
export interface PrecheckEventComment {
  id?: number | string | null;
  body?: string | null;
  user?: string | null;
}

export interface PrecheckEvent {
  name?: string;
  action?: string;
  label?: PrecheckEventLabel;
  comment?: PrecheckEventComment | null;
}

/** The label a `labeled` event carries, normalized to its name string
 * (GitHub/Forgejo send `{ name, color, ... }`, never a bare string). */
export function eventLabelName(label: PrecheckEventLabel | unknown): string {
  if (typeof label === "string") return label;
  if (label !== null && typeof label === "object" && typeof (label as { name?: unknown }).name === "string") {
    return (label as { name: string }).name;
  }
  return "";
}

/** #914 v1 scope: a comment body triggers the re-review command iff, after
 * leading whitespace is stripped, the remaining text is the command followed
 * by NOTHING but whitespace. `/ai-review` and `/ai-review\n` match;
 * `/ai-review now`, `/ai-reviewx`, `please /ai-review`, and `/AI-Review` do
 * not. Trailing whitespace (including a trailing newline) is tolerated —
 * documented policy; any trailing non-whitespace text never triggers,
 * because the argument namespace is intentionally reserved for a future
 * release and is not parsed in v1. The comparison is a literal prefix
 * (never a regex), so a command containing regex-special characters is
 * matched verbatim. An empty command never matches (it would match
 * everything). */
export function commentBodyTriggersCommentCommand(body: string, command: string): boolean {
  if (command === "") return false;
  const trimmed = body.replace(/^\s+/, "");
  if (!trimmed.startsWith(command)) return false;
  const rest = trimmed.slice(command.length);
  return rest.trimEnd() === "";
}

export interface PrecheckSpec {
  env: Record<string, string>;
  adapter: PlatformAdapter;
  event?: PrecheckEvent | undefined;
  /** The event's head SHA (EVENT_HEAD_SHA), for the superseded-run guard. */
  eventHeadSha?: string | undefined;
  /** Explicit sink for precheck's legacy stderr diagnostics. Omitted, the
   * lines go to process.stderr exactly as before (the standalone precheck
   * entrypoint); the engine's admission stage injects its error sink so a
   * host-owned output boundary is never bypassed via process streams. */
  diagnostics?: ((line: string) => void) | undefined;
}

export interface PrecheckOutput {
  should_review: string;
  skip_reason: string;
  diff_fingerprint: string;
  head_sha: string;
  base_sha: string;
  is_fork_pr: string;
  resolved_platform: string;
  effective_forgejo_api_url: string;
  verdict?: string;
  verdict_source?: string;
  /** #873: the carried marker's `review_result` state, for the additive
   * `review-result` action output. Undefined when nothing was carried. */
  review_result?: string;
  /** #954: the carried marker's `incomplete_reason`, for the additive
   * `incomplete-reason` action output. Undefined when nothing was carried. */
  incomplete_reason?: string;
  /** #978: carried gate-bypass eligibility, consumed in-process by the gate. */
  degradedGateBypass?: boolean;
  /** #1426: the previous reviewed head — the authenticated managed marker's
   * `head_sha` — carried on the review path so the review context can state
   * the prior-review delta identity explicitly. Empty when there is no
   * authenticated managed body or the marker's head is not SHA-shaped; a
   * diff-unchanged skip never carries it (its `head_sha` is the #975
   * carried-pointer semantics, a different field). */
  prior_head_sha?: string;
  /** #2051: the standards-file resolution the precheck fingerprinted, carried
   * to the review engine so both consume the SAME content. The review engine
   * uses this instead of re-reading the standards file independently, which
   * could fail after the precheck succeeded and leave the review without
   * standards while the published fingerprint still matches on a later run.
   * A clean absence (no candidate matched) is carried too, so the engine
   * consumes the same absence the fingerprint describes. Undefined only
   * when the precheck could not establish the selection (no workspace, no
   * base ref, or a read failure that already forced a fresh review with no
   * reusable fingerprint). */
  standardsResolution?: StandardsRefResolution | undefined;
  /** #2072: the repository-skills catalog the precheck fingerprinted, carried
   * to the review engine so both consume the SAME content. The catalog's
   * `ref` is the base it was discovered at — the engine reuses the catalog
   * only when `ref` matches its own base. Undefined when skills were not
   * fingerprinted or discovery hit an infrastructure failure (which already
   * forced a fresh review with an `unavailable` fingerprint). */
  skillsCatalog?: SkillCatalog | undefined;
}

/** Extract the broad fingerprint from the last published comment body —
 * only the FIRST `<!-- ai-pr-review-fingerprint:... -->` marker line
 * counts (the sha marker is retained for publication traceability and is
 * never read back). */
export function extractStoredFingerprint(body: string): string {
  for (const line of body.split("\n")) {
    const match = /^<!-- ai-pr-review-fingerprint:([^>]*) -->$/.exec(line);
    if (match) return match[1] ?? "";
  }
  return "";
}

/** #970: is a forge-reported author login the run's own authenticated
 * identity? Logins are compared case-insensitively, which is safe on both
 * forges: GitHub and Forgejo enforce case-insensitive username uniqueness,
 * so no second account can differ from the trusted identity only by case.
 * An empty/missing author, or an unproven (null/blank) identity, never
 * matches — uncertain ownership fails closed. */
export function authorMatchesTrustedIdentity(author: string | undefined, trustedIdentity: string | null): boolean {
  return authorMatchesTrustedOwner(author, undefined, trustedIdentity === null ? null : { kind: "login", login: trustedIdentity });
}

/** #1093: is a forge-reported author (login and/or user id) the run's own
 * trusted owner identity? The shared `ownerMatchesIdentity` policy decides:
 * login-kind identities match the trimmed, case-insensitive login; user-id
 * identities (Forgejo Authorized Integration) match ONLY the canonical
 * positive-integer id — the id is authoritative and the login is never
 * compared across kinds. An unproven identity or an unusable author never
 * matches (fail closed). */
export function authorMatchesTrustedOwner(
  author: string | undefined,
  authorId: number | string | undefined,
  trusted: TrustedOwnerIdentity | null,
): boolean {
  return ownerMatchesIdentity({ login: author, id: authorId }, trusted);
}

/** Latest managed comment/review body selection by publish mode: the
 * native-verdict modes read PR reviews, everything else reads issue
 * comments. Selection is latest-by-timestamp among bodies that BOTH carry
 * the marker AND were authored by the run's trusted owner identity
 * (#970/#1093): a contributor can forge the marker, fingerprint, and
 * metadata — all body content — but cannot forge the author the forge
 * reports. */
export function lastManagedBody(
  comments: readonly ManagedComment[],
  reviews: readonly ManagedReview[],
  publishMode: string,
  commentMarker: string,
  trusted: TrustedOwnerIdentity | null,
): string {
  const marker = commentMarker || "<!-- ai-pr-reviewer -->";
  const mode = (publishMode ?? "").toLowerCase();
  if (isNativeVerdictMode(mode)) {
    const matching = reviews.filter((review) => (review.body ?? "").includes(marker) && authorMatchesTrustedOwner(review.author, review.authorId, trusted));
    matching.sort((a, b) => (a.submitted_at ?? "") < (b.submitted_at ?? "") ? -1 : (a.submitted_at ?? "") > (b.submitted_at ?? "") ? 1 : 0);
    return matching.length ? matching[matching.length - 1]!.body : "";
  }
  const matching = comments.filter((comment) => (comment.body ?? "").includes(marker) && authorMatchesTrustedOwner(comment.author, comment.authorId, trusted));
  matching.sort((a, b) => {
    const aKey = a.updated_at ?? a.created_at ?? "";
    const bKey = b.updated_at ?? b.created_at ?? "";
    return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
  });
  return matching.length ? matching[matching.length - 1]!.body : "";
}

/** #970/#1093: select the last managed body whose author is the run's own
 * trusted owner identity. Only such a body may supply the stored skip
 * fingerprint or a carried verdict. When a marker-bearing body exists but
 * the identity cannot be proven (a failed identity read, a token that posts
 * as nobody, an unusable payload, or — in Forgejo Authorized Integration
 * mode — an audience without a parseable owner id), or when no body was
 * authored by it, the result is empty — the run then re-reviews rather than
 * trusting an unauthenticated marker. The identity is only resolved when a
 * candidate exists, so a fresh PR costs no extra API call. */
async function selectAuthenticatedManagedBody(
  adapter: PlatformAdapter,
  comments: readonly ManagedComment[],
  reviews: readonly ManagedReview[],
  publishMode: string,
  commentMarker: string,
  diagnostics: (line: string) => void,
): Promise<string> {
  const marker = commentMarker || "<!-- ai-pr-reviewer -->";
  const mode = (publishMode ?? "").toLowerCase();
  const candidates: readonly { body?: string | undefined }[] = isNativeVerdictMode(mode) ? reviews : comments;
  if (!candidates.some((entry) => (entry.body ?? "").includes(marker))) return "";
  let resolution: IdentityResolution;
  if (typeof adapter.resolveTrustedOwner === "function") {
    try {
      resolution = await adapter.resolveTrustedOwner();
    } catch {
      resolution = { identity: null, reason: "unavailable" };
    }
  } else {
    let identity: string | null = null;
    try {
      identity = await adapter.authenticatedIdentity();
    } catch {
      identity = null;
    }
    resolution = identity === null || identity.trim() === ""
      ? { identity: null, reason: "unavailable" }
      : { identity: { kind: "login", login: identity }, reason: "user-login" };
  }
  if (resolution.identity === null || (resolution.identity.kind === "login" && resolution.identity.login.trim() === "")) {
    diagnostics(
      `warning: could not authenticate the action's own forge identity on ${adapter.platform} (reason: ${resolution.reason}); refusing to skip or carry a verdict from an unauthenticated managed body (fail closed)\n`,
    );
    return "";
  }
  return lastManagedBody(comments, reviews, publishMode, commentMarker, resolution.identity);
}

/** Carry the previous review's verdict forward on a diff-unchanged skip so
 * a downstream gate cannot flip red→green on re-run: parsed from the last
 * managed comment's metadata marker (no new API call). No marker or an
 * unparseable marker → verdict stays empty. #811's strict-policy marker
 * values (`findings` / `partial`) are non-blocking states and carry an
 * approve, exactly like `clean`. */
export function carriedVerdict(lastCommentBody: string): { verdict: string; verdictSource: string; reviewResult: string; degradedGateBypass: boolean; incompleteReason?: string } | null {
  const data = parseMetadata(lastCommentBody);
  if (!data) return null;
  const result = String(data.review_result ?? "").toLowerCase();
  const degradedGateBypass = data.degraded_gate_bypass === true;
  // #954: the marker is untrusted comment content — only a known enum value is
  // ever carried into the `incomplete-reason` output; anything else is dropped.
  const incompleteRaw = String(data.incomplete_reason ?? "");
  const incomplete = isIncompleteReason(incompleteRaw) && incompleteRaw !== "none" ? incompleteRaw : "";
  if (result === "issues") return {
    verdict: "request_changes",
    verdictSource: "carry_forward",
    reviewResult: result,
    degradedGateBypass,
    ...(incomplete !== "" ? { incompleteReason: incomplete } : {}),
  };
  if (result === "clean" || result === "findings" || result === "partial") {
    // #873: the carried `review-result` output stays honest across a
    // diff-unchanged skip too — a previously-partial review must not
    // silently read as `clean` just because nothing changed.
    return {
      verdict: "approve",
      verdictSource: "carry_forward",
      reviewResult: result,
      degradedGateBypass,
      ...(incomplete !== "" ? { incompleteReason: incomplete } : {}),
    };
  }
  return null;
}

function platformOutputs(base: Partial<PrecheckOutput>, resolvedPlatform: string, forgejoUrl: string): PrecheckOutput {
  return {
    should_review: "",
    skip_reason: "",
    diff_fingerprint: "",
    head_sha: "",
    base_sha: "",
    is_fork_pr: "",
    prior_head_sha: "",
    resolved_platform: resolvedPlatform,
    effective_forgejo_api_url: forgejoUrl,
    ...base,
  } as PrecheckOutput;
}

interface BaseFingerprintResolution {
  standardsResolution: StandardsRefResolution | undefined;
  skillsCatalog?: SkillCatalog | undefined;
  /** The base-derived selection is unknown (a read failed); no reusable
   * fingerprint may be emitted for this ref. */
  selectionUnknown: boolean;
}

type FingerprintRebind = (effectiveBase: string) =>
  { broadFingerprint: string; standardsResolution: StandardsRefResolution | undefined; skillsCatalog?: SkillCatalog | undefined } | null;

/** Fingerprint base-derived content (skills + standards) at `baseRef`,
 * mutating `configEnv` with the corresponding fingerprint lines. Returns
 * `selectionUnknown` instead of forcing a review so callers log the
 * consequence (#2071). */
function resolveBaseFingerprints(
  env: Record<string, string>,
  configEnv: Record<string, string>,
  baseRef: string,
  workspace: string,
  skillsNeeded: boolean,
  diagnostics: (line: string) => void,
): BaseFingerprintResolution {
  let standardsResolution: StandardsRefResolution | undefined;
  let skillsCatalog: SkillCatalog | undefined;
  let selectionUnknown = false;
  if (skillsNeeded) {
    if (baseRef === "") {
      configEnv.REPOSITORY_SKILLS_FINGERPRINT = "unavailable";
      diagnostics("[precheck] WARNING: trusted base revision unavailable; repository skills disabled\n");
    } else {
      try {
        const skills = discoverRepositorySkills(baseRef, workspace || process.cwd());
        configEnv.REPOSITORY_SKILLS_FINGERPRINT = skills.contentFingerprint || "unavailable";
        if (skills.warnings.length > 0) {
          diagnostics(`[precheck] WARNING: ${skills.warnings.join("; ")}\n`);
        }
        skillsCatalog = skills;
      } catch (cause) {
        if (!(cause instanceof RepositorySkillsError)) throw cause;
        // #2072: an infrastructure discovery failure is an unknown selection,
        // not a proven absence — force a fresh review and publish no reusable
        // fingerprint for the skills selection.
        selectionUnknown = true;
        configEnv.REPOSITORY_SKILLS_FINGERPRINT = "unavailable";
        diagnostics(`[precheck] WARNING: repository skills fingerprint unavailable (${cause.message}); forcing a fresh review\n`);
      }
    }
  }
  // #2051: the standards section rides the first user message, so a
  // base-only standards change with an unchanged diff must invalidate the
  // cached review. Fingerprint the base-ref resolution (resolved path +
  // content), never the head checkout. `standards-file` is repo-configurable
  // and only narrows when the operator did not explicitly set it, so apply
  // the same narrowing the review engine applies at the same ref.
  //
  // A repo-config or standards read failure means the selection is unknown:
  // the engine may succeed where the precheck failed and select a different
  // file. No fingerprint or resolution is emitted for that ref (see the
  // callers' consequence), so no stored marker can match a verdict made
  // under the wrong rules. Absent or malformed config is deterministic at
  // a given ref and both sides ignore it identically.
  if (workspace !== "" && baseRef !== "") {
    let effectiveStandardsFile = env.STANDARDS_FILE ?? "";
    let repoConfigUnknown = false;
    if (effectiveStandardsFile === "") {
      try {
        const repoConfigFile = readRepositoryConfigFromRef(baseRef, workspace);
        if (repoConfigFile !== undefined) {
          const parsed = parseRepositoryConfigText(repoConfigFile.text, repoConfigFile.path);
          if (!("malformed" in parsed)) {
            const candidate = parsed.values["standards-file"];
            if (typeof candidate === "string" && candidate !== ""
              && Buffer.byteLength(candidate, "utf8") <= MAX_REPOSITORY_CONFIG_STRING_LENGTH) {
              // Repo-configured paths must stay in the trusted base tree:
              // an absolute value would be read from the runner's disk
              // (or the PR head checkout), never from the base ref.
              if (candidate.startsWith("/")) {
                diagnostics(`[precheck] WARNING: repository config sets an absolute standards-file; ignoring it\n`);
              } else {
                effectiveStandardsFile = candidate;
              }
            }
          }
        }
      } catch {
        repoConfigUnknown = true;
      }
    }
    if (repoConfigUnknown) {
      selectionUnknown = true;
      diagnostics(`[precheck] WARNING: repository config unreadable at the trusted base ref; standards selection unknown\n`);
    } else {
      try {
        const standards = readStandardsFileAtRef({
          standardsFile: effectiveStandardsFile,
          candidates: env.STANDARDS_FILE_CANDIDATES ?? DEFAULT_STANDARDS_FILE_CANDIDATES,
          ref: baseRef,
          workspace,
        });
        if (standards.resolved !== null && standards.content !== null) {
          const digest = createHash("sha256")
            .update(standards.resolved)
            .update("\0")
            .update(standards.content)
            .digest("hex");
          configEnv.STANDARDS_FINGERPRINT = digest;
          // #2051: carry the resolution so both sides consume the SAME
          // content the fingerprint covers instead of re-reading independently.
          standardsResolution = standards;
        } else if (standards.resolved !== null) {
          selectionUnknown = true;
          diagnostics(`[precheck] WARNING: standards content unreadable at ${standards.resolved}\n`);
        } else {
          // #2071 review: a clean absence (no candidate matched) is a known
          // selection, not an unknown one — carry it so the engine consumes
          // the SAME absence instead of re-resolving independently, where an
          // operator-owned absolute candidate could appear on disk between
          // the two reads. The fingerprint carries no standards line,
          // exactly matching a verdict consumed with no standards.
          standardsResolution = standards;
        }
      } catch (cause) {
        selectionUnknown = true;
        diagnostics(`[precheck] WARNING: standards fingerprint unavailable (${cause instanceof Error ? cause.message : String(cause)})\n`);
      }
    }
  }
  return { standardsResolution, skillsCatalog, selectionUnknown };
}

/** Run the full precheck decision path. Returns the GITHUB_OUTPUT key/value
 * surface, or throws where the v2 shell exits nonzero (missing inputs,
 * unsupported platform, Forgejo permission refusal). */
export async function runPrecheck(spec: PrecheckSpec): Promise<PrecheckOutput> {
  const diagnostics = spec.diagnostics ?? ((line: string): void => { process.stderr.write(line); });
  const env = spec.env;
  const repo = env.REPO ?? "";
  const prNumber = env.PR_NUMBER ?? "";
  if (!repo || !prNumber) {
    throw new Error("Missing REPO or PR_NUMBER for review precheck");
  }

  const resolvedPlatform = resolvePlatform(env.PLATFORM, env.FORGEJO_API_URL ?? "", env.GITHUB_SERVER_URL ?? "", env.TANGLED_REPO_DID ?? "");
  // #590: a resolved `tangled` platform no longer fails loudly here. The read
  // capability IS now Tangled-aware — the platform seam (`buildPlatformReadAdapter`)
  // builds a `TangledAdapter` for a DID-resolved environment and never a
  // GitHub or Forgejo client — so precheck reads whatever `spec.adapter` the
  // caller configured, exactly as for GitHub and Forgejo. The invariant the
  // old `requireImplementedBackend` throw protected (a Tangled run must never
  // drive a GitHub/Forgejo backend) is now enforced at the factory: the only
  // forge-specific write below (the Forgejo permission preflight) is gated on
  // `resolvedPlatform === "forgejo"`, and no GitHub URL or client is ever
  // assembled here. Every adapter method Tangled has not implemented yet
  // (`getPrDiff`, comment/review reads, …) still fails closed inside the
  // adapter — routing through the capability weakens none of them. GitHub and
  // Forgejo resolution are untouched: the guard only ever threw for `tangled`.
  const effectiveForgejoApiUrl = resolvedPlatform === "forgejo" ? env.FORGEJO_API_URL ?? "" : "";

  // ── Label-driven re-review (#231) ─────────────────────────────────────
  const rereviewLabel = env.REREVIEW_LABEL || "ai-review";
  let forceReview = envFlag(env, "FORCE_REVIEW", false);
  const event = spec.event;
  if (event && event.name === "pull_request" && event.action === "labeled") {
    if (eventLabelName(event.label) === rereviewLabel) {
      forceReview = true;
    } else {
      return platformOutputs(
        { should_review: "false", skip_reason: "unrelated-label" },
        resolvedPlatform,
        effectiveForgejoApiUrl,
      );
    }
  }

  // ── Comment-command re-review (#914) ──────────────────────────────────
  // The PR object fetched for the fork gate, threaded to the review path
  // below so an accepted comment does not re-fetch it.
  let commentPrObject: unknown | undefined;
  // True only on the accepted comment-command fall-through: the review path
  // then keeps the legacy `comment-pr-closed` state read (#1301 review)
  // instead of the shared path's fail-closed one.
  let commentCommandPath = false;
  // A `created` `issue_comment` on a PR carrying the re-review command
  // forces a fresh review. The commenter is authorized through the forge
  // API (triage-or-higher), failing closed on any lookup uncertainty — a
  // comment is NOT self-authorizing the way a label is. Fork PRs are left
  // to the fork workflow (action.ts owns the reply); we stay side-effect-free.
  if (event && event.name === "issue_comment" && event.action === "created") {
    const command = (env.REREVIEW_COMMAND ?? "").trim();
    if (command === "") {
      return platformOutputs(
        { should_review: "false", skip_reason: "comment-disabled" },
        resolvedPlatform,
        effectiveForgejoApiUrl,
      );
    }
    const commentBody = event.comment?.body;
    if (typeof commentBody !== "string" || !commentBodyTriggersCommentCommand(commentBody, command)) {
      return platformOutputs(
        { should_review: "false", skip_reason: "unrelated-comment" },
        resolvedPlatform,
        effectiveForgejoApiUrl,
      );
    }
    const commenter = event.comment?.user;
    if (typeof commenter !== "string" || commenter === "") {
      return platformOutputs(
        { should_review: "false", skip_reason: "comment-permission-unknown" },
        resolvedPlatform,
        effectiveForgejoApiUrl,
      );
    }
    // Fail closed: the commenter's permission is verified through the forge
    // API. A lookup error, a missing / non-string permission, or an
    // unrecognized value is never self-authorizing. The action's token must
    // therefore carry repository-collaborators read (GitHub App installation
    // token or GITHUB_TOKEN with `members`/repo read); without it every
    // lookup 403/404s and the command skips fail-closed, never approves.
    const permissionResult = await spec.adapter.ghApi(
      `repos/${repo}/collaborators/${encodeURIComponent(commenter)}/permission`,
    );
    if (permissionResult.error) {
      return platformOutputs(
        { should_review: "false", skip_reason: "comment-permission-unknown" },
        resolvedPlatform,
        effectiveForgejoApiUrl,
      );
    }
    // Parse the collaborator-permission payload and apply the shared
    // triage-or-higher authority rule (#914) through the ONE predicate the
    // conversational follow-up planner (#763) also uses, so the two
    // comment-driven review paths can never drift. A missing/non-string
    // permission, a subject naming someone other than the commenter (e.g. an
    // echo of the caller's own permission), an unusable subject, or an
    // unrecognized permission value all read as `unknown` and fail closed;
    // only a proven read/none reads as `unauthorized`.
    const authority = decideAuthorityFromPayload(permissionResult.data, commenter);
    if (authority === "unauthorized") {
      return platformOutputs(
        { should_review: "false", skip_reason: "comment-unauthorized" },
        resolvedPlatform,
        effectiveForgejoApiUrl,
      );
    }
    if (authority !== "authorized") {
      return platformOutputs(
        { should_review: "false", skip_reason: "comment-permission-unknown" },
        resolvedPlatform,
        effectiveForgejoApiUrl,
      );
    }
    // Fork gate: a null PR (lookup failed) fails closed; a fork PR is
    // deferred to the fork workflow's reply.
    const prObject = await spec.adapter.getPr();
    commentPrObject = prObject ?? undefined;
    if (prObject === null) {
      return platformOutputs(
        { should_review: "false", skip_reason: "comment-pr-lookup-failed" },
        resolvedPlatform,
        effectiveForgejoApiUrl,
      );
    }
    if (deriveIsFork(prObject)) {
      return platformOutputs(
        { should_review: "false", skip_reason: "comment-fork-pr" },
        resolvedPlatform,
        effectiveForgejoApiUrl,
      );
    }
    // A closed PR is not reviewable: publishing a fresh verdict onto it is
    // meaningless (and the command is spam-able). A payload without a state
    // field is treated as open — the pulls API always supplies one. The
    // #1301 shared-path gate reads the same value through `derivePrState`
    // but fails closed on an unprovable state, unlike this legacy read.
    if (derivePrState(prObject) === "closed") {
      return platformOutputs(
        { should_review: "false", skip_reason: "comment-pr-closed" },
        resolvedPlatform,
        effectiveForgejoApiUrl,
      );
    }
    // #961/#1312: a draft PR is never reviewed — the command cannot pull a
    // draft into review any more than it could a closed one. Only an explicit
    // boolean draft value is authoritative. A readable PR whose draft bit is
    // unproven gets its own capability-degradation reason; a failed lookup
    // never reaches this check (comment-pr-lookup-failed above).
    const commentDraftState = deriveDraftState(prObject);
    if (commentDraftState !== "not-draft") {
      return platformOutputs(
        {
          should_review: "false",
          skip_reason: commentDraftState === "draft" ? "comment-pr-draft" : "comment-pr-draft-unknown",
        },
        resolvedPlatform,
        effectiveForgejoApiUrl,
      );
    }
    // #914 review: the workflow's pr-gate pinned the head sha it checked out
    // and built. If the PR head moved since, this run's built code and the
    // head the diff is fetched for disagree — skip fail-closed. The raced
    // push fires its own synchronize review, so nothing is lost; an unset or
    // blank pin (runners without the gate) leaves behavior unchanged. The
    // guard outranks an explicit `force-review`/accepted command on purpose:
    // a forced review of a head this build did not check out is exactly what
    // the pin exists to prevent, and the raced push's own `synchronize`
    // event re-reviews.
    const gateHeadSha = (env.PR_REVIEWER_GATE_HEAD_SHA ?? "").trim();
    const commentHeadSha = (prObject as { head?: { sha?: unknown } }).head?.sha;
    if (
      gateHeadSha !== "" &&
      typeof commentHeadSha === "string" &&
      commentHeadSha !== "" &&
      gateHeadSha.toLowerCase() !== commentHeadSha.toLowerCase()
    ) {
      return platformOutputs(
        { should_review: "false", skip_reason: "superseded-head" },
        resolvedPlatform,
        effectiveForgejoApiUrl,
      );
    }
    forceReview = true;
    commentCommandPath = true;
    diagnostics(
      `[precheck] ${command} comment command accepted from ${JSON.stringify(commenter)}: forcing a fresh review\n`,
    );
  }

  // ── Diff content ──────────────────────────────────────────────────────
  const diffContent = await spec.adapter.getPrDiff().catch((error: unknown) => {
    if (error instanceof PlatformRequestError && error.kind === "too-large") return "";
    throw error;
  });

  // ── Last managed review body lookup ───────────────────────────────────
  // #970: only a body whose author is the run's forge-authenticated identity
  // may supply the stored fingerprint or a carried verdict. A forged marker
  // cannot authorize a skip (see selectAuthenticatedManagedBody).
  const publishMode = env.PUBLISH_MODE || "comment";
  const commentMarker = env.COMMENT_MARKER || "<!-- ai-pr-reviewer -->";
  const [comments, reviews] = await Promise.all([
    spec.adapter.listIssueComments(),
    spec.adapter.listPrReviews(),
  ]);
  const lastCommentBody = await selectAuthenticatedManagedBody(spec.adapter, comments, reviews, publishMode, commentMarker, diagnostics);
  const storedFingerprint = extractStoredFingerprint(lastCommentBody);
  const previousFingerprints = storedFingerprint ? [storedFingerprint] : [];
  // #1426: one marker parse for both readers — the skip branch's #812/#975
  // consumers below and the review path's prior-reviewed-head identity. Only
  // the authenticated managed body ever reaches here, so the head it names is
  // as trustworthy as the fingerprints and carried verdict already read from
  // it; the SHA-shape guard keeps a malformed marker from ever becoming a
  // delta identity.
  const managedMarker = parseMetadata(lastCommentBody);
  const managedMarkerHead = typeof managedMarker?.head_sha === "string" ? managedMarker.head_sha : "";
  const priorHeadSha = /^[0-9a-f]{7,64}$/i.test(managedMarkerHead) ? managedMarkerHead : "";

  const configEnv: Record<string, string> = { ...env };

  // ── The should-review decision ────────────────────────────────────────
  // One PR fetch supplies the trusted base ref for both the skills catalog
  // and the base-ref standards fingerprint; the review path reuses it.
  const skillsNeeded = (configEnv.REPOSITORY_SKILLS ?? "").toLowerCase() === "true" || (configEnv.REPOSITORY_SKILL_PATH ?? "") !== "";
  const workspace = (env.GITHUB_WORKSPACE ?? "").trim();
  let precheckPr: unknown | undefined = commentPrObject;
  if (precheckPr === undefined && (skillsNeeded || workspace !== "")) {
    precheckPr = await spec.adapter.getPr();
  }
  const rawBase = precheckPr !== null && typeof precheckPr === "object"
    ? (precheckPr as { base?: unknown }).base
    : null;
  const baseRef = rawBase !== null && typeof rawBase === "object"
    && typeof (rawBase as { sha?: unknown }).sha === "string"
    ? String((rawBase as { sha: string }).sha)
    : "";
  // #2071: the review engine folds an explicit request base ref over the
  // admission-resolved PR base (src/engine/review.ts) and consumes repository
  // config, repository skills and the standards file from THAT ref. The
  // precheck must fingerprint the same effective ref — the caller's pin when
  // present (the engine's admission stage projects it into this env as
  // PR_REVIEWER_BASE_REF; the Action path already carries it through the
  // ambient), else the PR base — or a verdict made under one ref's rules
  // could be skipped against the other ref's fingerprint.
  const standardsBaseRef = (env.PR_REVIEWER_BASE_REF ?? "") || baseRef;
  const baseFingerprint = resolveBaseFingerprints(env, configEnv, standardsBaseRef, workspace, skillsNeeded, diagnostics);
  const standardsResolution = baseFingerprint.standardsResolution;
  const skillsCatalog = baseFingerprint.skillsCatalog;
  if (baseFingerprint.selectionUnknown) {
    forceReview = true;
    diagnostics(`[precheck] WARNING: base-derived fingerprint selection unknown at ${standardsBaseRef}; forcing a fresh review\n`);
  }
  if (standardsBaseRef === "" && precheckPr !== undefined) {
    // No usable base ref at all — neither the caller's pin nor a PR read
    // that yielded one (the object lacks one or the lookup failed/null) —
    // so the trusted base is unavailable and the standards selection is
    // unknown: force a fresh review on every affected run rather than
    // letting a fingerprint that omits the standards selection match a
    // stored marker and skip. A null lookup then re-reads in the review
    // path and fails closed there (#1312), never succeeding as a skip. (No
    // PR read at all — the fetch condition above was false — keeps its
    // established behavior.)
    forceReview = true;
    diagnostics(`[precheck] WARNING: trusted base revision unavailable; standards selection unknown; forcing a fresh review\n`);
  }
  const configLines = collectConfigLines(configEnv);
  const configHash = computeConfigHash(configLines);
  const skipIfDiffUnchanged = envFlag(env, "SKIP_IF_DIFF_UNCHANGED", true);
  const result = evaluatePrecheck(diffContent, previousFingerprints, {
    configHash,
    forceReview,
    skipIfDiffUnchanged,
  });
  const { shouldReview, skipReason } = decisionToOutputs(result.decision);
  // #2071: an unknown initial selection already forces a fresh review, but
  // the engine may still read standards independently and consume them. A
  // fingerprint without a standards line could then match a later run that
  // genuinely resolves no standards file and skip a verdict made under
  // different rules. Publish no reusable fingerprint, exactly like the
  // rebind failure path in reviewPathOutputs. The missing-base branch needs
  // no blanking: a shared PR object leaves the engine at an empty base ref
  // with no standards read, and a null PR object is re-fetched and rebound
  // in reviewPathOutputs.
  const broadFingerprint = baseFingerprint.selectionUnknown ? "" : result.broad_fingerprint;
  // #2071: a re-entry re-fetch may report a different base than the one
  // fingerprinted above; recompute the base-derived fingerprint there so
  // the published marker covers the base the review actually runs at.
  const rebindFingerprints: FingerprintRebind = (effectiveBase) => {
    const nextConfigEnv: Record<string, string> = { ...configEnv };
    delete nextConfigEnv.STANDARDS_FINGERPRINT;
    delete nextConfigEnv.REPOSITORY_SKILLS_FINGERPRINT;
    const rebound = resolveBaseFingerprints(env, nextConfigEnv, effectiveBase, workspace, skillsNeeded, diagnostics);
    if (rebound.selectionUnknown) return null;
    const markerFp = computeDiffFingerprint(diffContent) || "empty-diff";
    const configHash = computeConfigHash(collectConfigLines(nextConfigEnv));
    return { broadFingerprint: buildMarkerFingerprint(markerFp, configHash), standardsResolution: rebound.standardsResolution, skillsCatalog: rebound.skillsCatalog };
  };

  if (!shouldReview) {
    if (skipReason === "diff-unchanged" && diffContent.trim() === "") {
      // #1994: an empty forge diff is "unavailable", never proof of "no
      // change". The unchanged skip is trusted only when the PR itself
      // reports zero changed files; a missing or over-limit diff fetch can
      // then never silently skip a changed PR (fail closed to a fresh
      // review). The extra read happens only on this rare path.
      let reportedChangedFiles: number | null = null;
      try {
        const skipPr = await spec.adapter.getPr();
        if (skipPr !== null && typeof skipPr === "object") {
          const raw = skipPr as { changed_files?: unknown; changedFiles?: unknown };
          if (typeof raw.changed_files === "number") reportedChangedFiles = raw.changed_files;
          else if (typeof raw.changedFiles === "number") reportedChangedFiles = raw.changedFiles;
        }
      } catch {
        reportedChangedFiles = null;
      }
      if (reportedChangedFiles !== 0) {
        diagnostics(
          "[precheck] diff content empty/unavailable and the PR does not report zero changed files; diff-unchanged skip not trusted — forcing a fresh review (fail closed)\n",
        );
        return await reviewPathOutputs(spec, env, resolvedPlatform, effectiveForgejoApiUrl, broadFingerprint, "diff-content-unavailable", undefined, false, priorHeadSha, standardsResolution, standardsBaseRef, rebindFingerprints, skillsCatalog);
      }
    }
    if (skipReason === "diff-unchanged") {
      const carried = carriedVerdict(lastCommentBody);
      // One marker parse for both readers below: the #812 CI-stale
      // re-check and the #975 head acceptance. (The parse itself moved to
      // the main flow above — #1426 — so the skip branch reuses it.)
      const carriedMarker = managedMarker;
      // ── #812: the stale carried verdict ──────────────────────────────
      // A carried request_changes binds to the external-CI conclusion the
      // review saw (required-check coverage is not recomputed here). When
      // the forge exposes the
      // external-checks read seam, re-read it on the skip: a changed or
      // unknown conclusion forces a fresh review (fail closed), so CI
      // turning green — or a transient API failure — can never leave a
      // stale CHANGES_REQUESTED stuck until the next push. Adapters
      // without the seam (including FixtureAdapter and the base
      // PlatformAdapter) keep the exact v2 skip behavior; a carried
      // approve is never re-checked (the CI check itself gates merges).
      if (carried?.verdict === "request_changes") {
        const readAdapter = spec.adapter as Partial<PlatformReadAdapter>;
        if (typeof readAdapter.externalChecks === "function") {
          const storedCiState = typeof carriedMarker?.ci_state === "string" ? carriedMarker.ci_state : "";
          const headSha = typeof carriedMarker?.head_sha === "string" ? carriedMarker.head_sha : "";
          // Fail closed: a marker without a usable head binding (or without
          // a stored state) cannot PROVE the verdict-relevant inputs
          // unchanged — "none" is a real recorded conclusion too, and
          // none→success/failure/pending is exactly the transition that
          // must re-open the review.
          if (headSha === "" || storedCiState === "") {
            diagnostics(
              "warning: carried request_changes marker lacks " + (headSha === "" ? "head_sha" : "ci_state") + "; forcing a fresh review (fail closed)\n",
            );
            return await reviewPathOutputs(spec, env, resolvedPlatform, effectiveForgejoApiUrl, broadFingerprint, "ci-stale-carried-verdict", undefined, false, priorHeadSha, standardsResolution, standardsBaseRef, rebindFingerprints, skillsCatalog);
          }
          const checks = await readAdapter.externalChecks(headSha).catch(() => null);
          const live = checks === null ? null : externalChecksConclusion(checks);
          // Transient/unknown read or a changed conclusion: the
          // verdict-relevant input cannot be proven unchanged — review
          // afresh.
          if (live === null || live !== storedCiState) {
            diagnostics(
              "warning: carried request_changes is CI-stale (stored: " + storedCiState + ", live: " + (live ?? "unknown") + "); forcing a fresh review\n",
            );
            return await reviewPathOutputs(spec, env, resolvedPlatform, effectiveForgejoApiUrl, broadFingerprint, "ci-stale-carried-verdict", undefined, false, priorHeadSha, standardsResolution, standardsBaseRef, rebindFingerprints, skillsCatalog);
          }
        }
      }
      const output = platformOutputs(
        { should_review: "false", skip_reason: skipReason, diff_fingerprint: broadFingerprint },
        resolvedPlatform,
        effectiveForgejoApiUrl,
      );
      if (carried) {
        output.verdict = carried.verdict;
        output.verdict_source = carried.verdictSource;
        output.review_result = carried.reviewResult;
        output.degradedGateBypass = carried.degradedGateBypass;
        if (carried.incompleteReason !== undefined) output.incomplete_reason = carried.incompleteReason;
        // #975: name the head whose review recorded the carried findings,
        // for the carried-pointer line downstream. The marker's head_sha is
        // untrusted comment content: only a commit-sha-shaped value (7-64
        // hex digits, case-insensitive) is ever accepted; anything else
        // leaves `head_sha` empty and the pointer says `<unknown>`.
        const markerHead = typeof carriedMarker?.head_sha === "string" ? carriedMarker.head_sha : "";
        if (/^[0-9a-f]{7,64}$/i.test(markerHead)) {
          output.head_sha = markerHead;
        }
      }
      return output;
    }
    return platformOutputs(
      { should_review: "false", skip_reason: skipReason, diff_fingerprint: broadFingerprint },
      resolvedPlatform,
      effectiveForgejoApiUrl,
    );
  }

  // ── Review path (shared by the fall-through and the #812 stale-skip
  // re-entry): PR object once → SHAs/fork → superseded guard → Forgejo
  // preflight → proceed. `skip_reason` is non-empty only for the re-entry,
  // where it documents WHY the skip was refused (still should_review=true).
  // The authorized comment branch already fetched the PR for its fork gate;
  // reuse it rather than re-fetching (the PR object is identical by then).
  return await reviewPathOutputs(spec, env, resolvedPlatform, effectiveForgejoApiUrl, broadFingerprint, "", precheckPr, commentCommandPath, priorHeadSha, standardsResolution, standardsBaseRef, rebindFingerprints, skillsCatalog);
}

async function reviewPathOutputs(
  spec: PrecheckSpec,
  env: Record<string, string>,
  resolvedPlatform: string,
  effectiveForgejoApiUrl: string,
  broadFingerprint: string,
  staleReason: string,
  preFetchedPr?: unknown,
  commentCommandPath = false,
  priorHeadSha = "",
  standardsResolution?: StandardsRefResolution | undefined,
  fingerprintBaseRef = "",
  rebindFingerprints?: FingerprintRebind,
  skillsCatalog?: SkillCatalog | undefined,
): Promise<PrecheckOutput> {
  const diagnostics = spec.diagnostics ?? ((line: string): void => { process.stderr.write(line); });
  const repo = env.REPO ?? "";
  const prObject = preFetchedPr ?? await spec.adapter.getPr();

  // #1312: absence of a PR object is an operational read failure, not a fact
  // about PR state. The ordinary shared admission path must fail the job
  // rather than converting a forge/API outage into a successful no-review
  // result. The human-triggered comment-command path keeps its earlier
  // fail-soft comment-pr-lookup-failed return before it reaches this seam.
  if (prObject === null || prObject === undefined) {
    // #1341: name the cause class when the adapter recorded one. A cause
    // whose kind is the HTTP-status class reports the failing status; any
    // other kind reports the kind itself — a cause may carry a status
    // that is NOT the failure (an invalid-json/too-large cause over a 200
    // response), so the status is only shown when it IS the cause. Only
    // `status`/`kind` are ever formatted, never the error message, so the
    // admission error cannot carry response-body content or credential
    // material even if an underlying transport message did.
    const cause = spec.adapter.prReadFailure?.() ?? null;
    const causeText = cause === null
      ? ""
      : cause.kind === "http-status" && typeof cause.status === "number"
        ? ` (read failed: HTTP ${cause.status})`
        : ` (read failed: ${cause.kind})`;
    throw new Error(
      `ERROR: Could not read pull request ${env.PR_NUMBER ?? ""} for ${repo}${causeText}; refusing to treat a forge/API lookup failure as a successful review skip.`,
    );
  }
  const identity = normalizePrIdentity(prObject);

  // ── #1301 closed/merged gate (fail closed) ─────────────────────────────
  // A terminal PR (closed or merged) is never reviewed on ANY path, not
  // only by the comment command: a queued self-hosted re-review generation
  // of a long-merged PR must fail closed at job admission (engine admission
  // is this function) instead of reaching the model. And a PR whose state
  // CANNOT BE PROVEN OPEN is not reviewable either: a malformed/partial
  // forge PR read (missing or unrecognized `state`) must refuse
  // deterministically rather than proceed on `draft:false` alone — the same
  // "reviewability must be proven" doctrine the #961 draft gate applies.
  // Only an exact `open` proceeds; `closed` (which covers merged: GitHub
  // and the Forgejo adapter's GitHub-shaped normalization both report a
  // merged PR as `closed`) skips as `pr-closed`, anything else as
  // `pr-state-unknown`. This gate outranks the #961 draft gate, matching
  // the comment-command order (closed outranks draft). State is read
  // through the configured forge capability. #1312: a failed lookup is no
  // longer state uncertainty at all — it throws above and fails the run.
  // The accepted comment-command path keeps the legacy
  // `comment-pr-closed` read where a missing/non-string state reads open;
  // that path already ran its own closed gate and a fail-closed draft check
  // upstream.
  const prState = derivePrState(prObject);
  if (prState !== "open"
    && !(commentCommandPath && prState === "unknown")) {
    return platformOutputs(
      {
        should_review: "false",
        skip_reason: prState === "closed" ? "pr-closed" : "pr-state-unknown",
        diff_fingerprint: broadFingerprint,
        head_sha: identity.headSha,
        base_sha: identity.baseSha,
        is_fork_pr: String(deriveIsFork(prObject ?? {})),
      },
      resolvedPlatform,
      effectiveForgejoApiUrl,
    );
  }

  // ── #961 draft gate ──────────────────────────────────────────────────
  // A draft PR is never reviewed, deterministically: a consumer whose
  // workflow forgot the `if: !github.event.pull_request.draft` guard no
  // longer gets a draft reviewed. Checked with the PR object already in
  // hand (no extra fetch). Only an explicit boolean draft value is
  // authoritative. #1312 separates a proven draft from a readable PR whose
  // draft bit is unproven: both fail closed, but only the former may claim
  // `pr-draft`; the latter reports `pr-draft-unknown`. A failed PR lookup
  // is an operational failure and already threw above. The gate outranks
  // even a forced re-review (the #231 label, an accepted #914 command) on
  // purpose — marking the PR ready for review is what re-opens it, and
  // the ready transition fires its own review.
  const draftState = deriveDraftState(prObject);
  if (draftState !== "not-draft") {
    return platformOutputs(
      {
        should_review: "false",
        skip_reason: draftState === "draft" ? "pr-draft" : "pr-draft-unknown",
        diff_fingerprint: broadFingerprint,
        head_sha: identity.headSha,
        base_sha: identity.baseSha,
        is_fork_pr: String(deriveIsFork(prObject ?? {})),
      },
      resolvedPlatform,
      effectiveForgejoApiUrl,
    );
  }

  if (spec.eventHeadSha && identity.headSha && spec.eventHeadSha !== identity.headSha) {
    return platformOutputs(
      {
        should_review: "false",
        skip_reason: "superseded-head",
        diff_fingerprint: broadFingerprint,
        head_sha: identity.headSha,
        base_sha: identity.baseSha,
        is_fork_pr: String(deriveIsFork(prObject ?? {})),
      },
      resolvedPlatform,
      effectiveForgejoApiUrl,
    );
  }

  // ── Forgejo permission preflight (#453, #539) ─────────────────────────
  if (resolvedPlatform === "forgejo") {
    const permission = await spec.adapter.repoPermission().catch(() => null);
    if (permission === "write" || permission === "admin") {
      // token can publish, proceed
    } else if (permission === "unknown") {
      if (envFlag(env, "FORGEJO_SKIP_PERMISSION_PREFLIGHT", false)) {
        // explicit operator opt-in
      } else {
        throw new Error(
          `ERROR: Could not determine Forgejo permission for ${repo} (server returned 200 but no recognizable permissions field). To proceed anyway, set the 'forgejo_skip_permission_preflight' action input (or the FORGEJO_SKIP_PERMISSION_PREFLIGHT=true env var) to true after verifying the token can publish reviews. Otherwise the model output would be lost.`,
        );
      }
    } else {
      throw new Error(
        `ERROR: Review token lacks Forgejo write permission for ${repo} (got '${permission ?? "none"}'); refusing to invoke a model whose review could not be published.`,
      );
    }
  }

  // #2071: mirror the engine's effective-base fold (pin over the
  // re-fetched PR base). A moved base must rebind the fingerprint to
  // the reviewed base, or a verdict made under the new base's rules
  // could be skipped against the old base's published marker.
  const pinRef = (env.PR_REVIEWER_BASE_REF ?? "");
  const effectiveBase = pinRef !== "" ? pinRef : identity.baseSha;
  if (rebindFingerprints !== undefined && effectiveBase !== fingerprintBaseRef) {
    const rebound = rebindFingerprints(effectiveBase);
    if (rebound === null) {
      // Selection unknown at the effective base: publish no reusable
      // fingerprint (falsy values suppress the marker line) so no
      // later run can match and skip this verdict.
      broadFingerprint = "";
      standardsResolution = undefined;
      skillsCatalog = undefined;
      diagnostics(`[precheck] WARNING: PR base ${effectiveBase} differs from the fingerprinted base ${fingerprintBaseRef} and the standards selection there is unknown; publishing no reusable fingerprint\n`);
    } else {
      broadFingerprint = rebound.broadFingerprint;
      standardsResolution = rebound.standardsResolution;
      skillsCatalog = rebound.skillsCatalog;
      diagnostics(`[precheck] PR base ${effectiveBase} differs from the fingerprinted base ${fingerprintBaseRef}; rebinding the fingerprint to the reviewed base\n`);
    }
  }

  return platformOutputs(
    {
      should_review: "true",
      skip_reason: staleReason,
      diff_fingerprint: broadFingerprint,
      head_sha: identity.headSha,
      base_sha: identity.baseSha,
      is_fork_pr: String(deriveIsFork(prObject ?? {})),
      // #1426: the previous reviewed head, for the review context's explicit
      // full-PR vs delta scope split. Only the review path carries it.
      prior_head_sha: priorHeadSha,
      // #2051: carry the fingerprinted standards resolution so the review
      // engine consumes the SAME content instead of re-reading independently.
      standardsResolution,
      // #2072: carry the fingerprinted skills catalog so the review engine
      // consumes the SAME content instead of re-discovering independently.
      // Its `ref` names the discovery base; the engine validates it against
      // its own base and blanks the fingerprint on a mismatch.
      skillsCatalog,
    },
    resolvedPlatform,
    effectiveForgejoApiUrl,
  );
}

