/** ReviewJob generation (#728): the deterministic id and the fail-closed
 * event→job construction.
 *
 * `deriveGenerationId` hashes ONLY the identity fields of a job. Source/
 * trigger and the producing event kind (reason) are deliberately NOT
 * identity fields: a webhook observation and a reconciliation-poll
 * observation of the same head under the same effective config must
 * dedupe to ONE job, and which event kind happened to produce it is
 * routing metadata, not identity.
 */

import { createHash } from "node:crypto";
// The single definitions of the follow-up-reference and installation-id
// forms (event↔job contract): the event normalizers and this builder
// share them, so the two layers can never drift. `events` never
// imports `jobs`, so this runtime import creates no cycle.
import { COMMENT_ID_PATTERN, INSTALLATION_ID_PATTERN } from "../events/normalize.js";
import type { CanonicalForgeEvent, ForgeEventKind } from "../events/types.js";
import type { BuildJobOptions, ReviewJob, ReviewJobKind } from "./types.js";

/** The exact fields the generation id is a function of. */
export interface GenerationIdentity {
  readonly platform: "github" | "forgejo" | "gitlab";
  readonly installationId: string;
  readonly repoFullName: string;
  readonly prNumber: number;
  readonly prId: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly configFingerprint: string;
  readonly kind: ReviewJobKind;
  /** "" except a manual forced rereview; always "" for follow_up jobs. */
  readonly nonce: string;
  /** Operator adoption/config-generation reference layered on the
   * configFingerprint; "" = pre-adoption/absent epoch. */
  readonly adoptionEpoch: string;
  /** The follow-up comment id the follow_up job answers; "" for review
   * jobs (a review's identity never depends on a comment id). */
  readonly eventReference: string;
  /** The instance-config forge integration `name` the intake carried; ""
   * = no integration named (legacy/pre-#1440 or no named integration). */
  readonly forgeIntegration: string;
}

/** Fixed serialization order of the identity fields. The order is part of
 * the id contract: changing it re-keys every job. Appending
 * `adoptionEpoch`/`eventReference`/`forgeIntegration` after `nonce` does
 * exactly that — and that is the POINT of an identity field: two
 * generations of the same head that differ in it MUST be separable
 * generations. The cost of the re-key is one fresh review per open pull
 * request across the change, never a lost one (the durable queue
 * rehydrates a pre-field snapshot with the field's sentinel value). */
const IDENTITY_FIELDS = [
  "platform",
  "installationId",
  "repoFullName",
  "prNumber",
  "prId",
  "headSha",
  "baseSha",
  "configFingerprint",
  "kind",
  "nonce",
  "adoptionEpoch",
  "eventReference",
  "forgeIntegration",
] as const;

/** Canonical identity serialization: a fixed-order `key=value\n` join over
 * the thirteen identity fields, each value stringified with `String()`
 * (total over any field value — including a symbol — where a template
 * literal would throw a TypeError). Unlike `computeConfigHash` — which
 * SORTS its lines — the field order here is fixed by `IDENTITY_FIELDS`
 * and is part of the id contract. The per-line keys make the form
 * unambiguous despite values that may contain `=`. */
function canonicalIdentity(identity: GenerationIdentity): string {
  let out = "";
  for (const field of IDENTITY_FIELDS) {
    const value = String(identity[field]);
    out += `${field}=${value}\n`;
  }
  return out;
}

/** Deterministic generation id: sha256 hex over the canonical identity
 * serialization. Same identity (any source, any producing kind) => same
 * id; any identity-field change (new head, new config, new nonce, new
 * adoption epoch, new follow-up comment id, review vs follow_up) => a new
 * id.
 *
 * Returns `""` (a fail-closed sentinel, not a hash) when ANY of the thirteen
 * identity values, stringified, contains a `\n` or `\r`: in the
 * `key=value\n` join, a newline inside one value can make two DISTINCT
 * identities serialize to the same byte string (e.g. headSha
 * `"x\nbaseSha=b"` + baseSha `""` vs headSha `"x"` + baseSha
 * `"b\nbaseSha="`), which would collide their job ids. `buildReviewJob`
 * refuses to build a job when this returns `""`.
 *
 * Each value is stringified with `String()` for BOTH the newline check
 * and the serialization (`String()` is total over any field value,
 * including a symbol — a template literal would throw a TypeError), so
 * this function never throws for any primitive field value (a hand-built
 * object with a throwing `toString` is outside that promise;
 * `buildReviewJob` type-checks the fields it hashes). */
export function deriveGenerationId(identity: GenerationIdentity): string {
  for (const field of IDENTITY_FIELDS) {
    if (/\n|\r/.test(String(identity[field]))) return "";
  }
  return createHash("sha256").update(canonicalIdentity(identity), "utf8").digest("hex");
}

/** The nonce an authorized re-review generation carries (#2028).
 *
 * A re-review of an UNCHANGED head must mint a FRESH generation, so the
 * re-review paths key the generation by the REQUEST that asked for it:
 *
 * - a comment-command re-review keys on the canonical comment id (the
 *   comment IS the request): the same comment redelivered dedupes, a
 *   different comment mints a fresh generation;
 * - a label re-review keys on the labeled delivery itself: the digest of
 *   the RAW signed body the ingress verified (`deliveryDigest`) is
 *   authenticated request identity — a redelivery of the same delivery
 *   carries the identical body and the same digest, while a distinct
 *   action (the same label removed and re-added by the same actor on the
 *   same unchanged PR) carries a different body and a different digest,
 *   and so mints its own generation. The unsigned delivery headers are
 *   never used: the HMAC covers the body only, so a header can be re-keyed
 *   by a replay and must never drive generation identity. Events with no
 *   signed body behind them (polls, manual projections, hand-built
 *   fixtures) fall back to the event material.
 *
 * The result always matches the nonce grammar (`[A-Za-z0-9._-]{1,64}`),
 * is stable for an identical delivery, and never carries a newline. */
export function authorizedRereviewNonce(event: CanonicalForgeEvent): string {
  if (COMMENT_ID_PATTERN.test(event.eventReference)) {
    // Comment IDs are only unique within one forge instance (Forgejo
    // sequences them per instance), so the nonce keys on the instance
    // scope — platform, installation/profile, repository, PR — plus the
    // comment ID. Two instances delivering different comments with the
    // same ID then mint distinct requests instead of colliding on one
    // claim / queue nonce.
    const material = [
      event.platform,
      event.installationId,
      event.repoFullName,
      String(event.prNumber),
      event.eventReference,
      // The authenticated delivery digest, when the ingress signed the
      // body: two instances delivering different comments (including
      // Forgejo instances, which carry no installation identity) carry
      // different bodies and hence different digests, while a redelivery
      // of the same delivery repeats the identical body. Digest-less
      // events (polls, fixtures) fall back to the scope above.
      event.deliveryDigest,
    ].join("\n");
    return `rereview-comment-${createHash("sha256").update(material, "utf8").digest("hex").slice(0, 40)}`;
  }
  const material = [
    event.platform,
    event.source,
    event.repoFullName,
    String(event.prNumber),
    String(event.prId),
    event.headSha,
    event.baseSha,
    event.labelName,
    event.actor,
    // A synthesized label proves presence, not addition: exclude the
    // per-delivery digest so incidental label changes while the trigger
    // label is present converge on ONE generation instead of minting a
    // fresh forced review per delivery (#2028). A real (top-level) label
    // addition keeps the digest, so remove + re-add mints a fresh one.
    event.labelSynthesized === true ? "" : event.deliveryDigest,
  ].join("\n");
  return `rereview-${createHash("sha256").update(material, "utf8").digest("hex").slice(0, 40)}`;
}

/** The ledger claim id an authorized comment re-review REQUEST carries
 * (#2028): stable per comment, independent of the generation the request
 * eventually mints. The follow-up host takes it BEFORE minting so a
 * redelivery of the same comment dedupes on the REQUEST even when the head
 * moved or a previously failed identity read now succeeds (the generation
 * identity would otherwise re-key and schedule a second forced review).
 * The id is namespaced (`rereview-request-`) so it can never collide with
 * a 64-hex generation id; the ledger's own claim-key prefix applies on
 * top. */
export function authorizedRereviewRequestClaim(event: CanonicalForgeEvent): string {
  const nonce = authorizedRereviewNonce(event);
  return `rereview-request-${createHash("sha256").update(nonce, "utf8").digest("hex").slice(0, 40)}`;
}

/** Kinds that never produce a job. Scheduling policy lives in
 * `schedule.ts`; this refusal is defense in depth — a job for a terminal
 * or unreviewable kind would be unreviewable by construction, so
 * `buildReviewJob` must not be able to mint one even if a caller bypasses
 * the scheduler. */
const NO_JOB_KINDS: ReadonlySet<ForgeEventKind> = new Set<ForgeEventKind>([
  "pr_closed",
  "pr_merged",
  "installation_change",
  "visibility_change",
  "unknown",
]);

/** A git commit SHA: 7–64 hex chars (GitHub/Forgejo send 40). The
 * normalizers enforce this at the adapter boundary; the builder re-checks
 * it as its own fail-closed guard for hand-built events. */
const SHA_PATTERN = /^[0-9a-f]{7,64}$/;

/** A non-empty config fingerprint: an 8–64 hex digest. */
const CONFIG_FINGERPRINT_PATTERN = /^[0-9a-f]{8,64}$/;

/** Trim + lowercase (the builder's own SHA normalization). */
function normalizeSha(sha: string): string {
  return sha.trim().toLowerCase();
}

/** The accepted-type convention (mirrors `normalizeInstallationId` in
 * `src/events/normalize.js`): the value is a string or a number.
 * Anything else (symbol, object, boolean, bigint) is refused, so no
 * untrusted value is ever coerced with `String(...)`. */
function isStringOrNumber(value: unknown): boolean {
  return typeof value === "string" || typeof value === "number";
}

/** Validate one identity member under the accepted-type convention: a
 * string or a number (anything else — symbol, object, boolean, bigint — is
 * refused before any `String(...)` coercion, so a hostile value can never
 * raise); a number must be a safe integer BEFORE pattern/coercion (an
 * unsafe integer coerces to a "different" value — 9007199254740993 ->
 * "9007199254740992" — which would split one identity across two values);
 * and the value must match `pattern`. Returns the stored STRING form, or
 * null when the value is invalid. */
function validatedIdentityMember(raw: unknown, pattern: RegExp): string | null {
  if (!isStringOrNumber(raw)) return null;
  if (typeof raw === "number" && !Number.isSafeInteger(raw)) return null;
  if (!pattern.test(String(raw))) return null;
  return String(raw);
}

/** Validate one OPTIONAL identity member: only the empty string (or
 * undefined/null) is ABSENT — it becomes "" and is not validated. A cast
 * numeric 0 is PROVIDED and validates as "0". A provided-but-invalid value
 * fails (null); it is never silently emptied into the identity. */
function optionalIdentityMember(raw: unknown, pattern: RegExp): string | null {
  if (raw === undefined || raw === null || raw === "") return "";
  return validatedIdentityMember(raw, pattern);
}

/** A run id for the durable payload: trimmed; "" when empty after trim,
 * longer than 128 chars, or containing a control character. Mirrors
 * `sanitizeDisplay` (`src/events/normalize.js`) — kept module-local so
 * the jobs layer does not import the event boundary's display sanitizer.
 * A non-string value is "" (never stringified into the payload). */
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
function sanitizeRunId(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > 128 || CONTROL_CHAR_PATTERN.test(trimmed)) {
    return "";
  }
  return trimmed;
}

/** A provided nonce must be exactly this: 1–64 chars of
 * `[A-Za-z0-9._-]`. Anything else (including a too-long run of valid
 * chars) is invalid. */
const NONCE_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/** A provided adoption epoch (the operator adoption/config-generation
 * reference) must be exactly this: 1–64 chars of `[A-Za-z0-9._-]`.
 * Anything else (including a too-long run of valid chars) is invalid. */
const ADOPTION_EPOCH_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/** A provided forge-integration identity (the instance-config forge
 * integration `name` the intake carried) must be exactly this: 1–64 chars
 * of `[A-Za-z0-9._-]`. Anything else (including a too-long run of valid
 * chars) is invalid.
 *
 * Exported so the daemon's startup screening (#1440) validates a bound
 * integration name with the SAME rule the job builder applies: one
 * definition of a valid identity, no drift between the two. */
export const FORGE_INTEGRATION_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/** Build the immutable job a canonical event spawns, or `null` when the
 * event produces no job. Returns a frozen object.
 *
 * Rules:
 * - `follow_up` events become `follow_up` jobs; the nonce is IGNORED for
 *   them (a valid nonce is dropped, an invalid one does not fail) so
 *   Q&A can never bump a review generation.
 * - `pr_closed` / `pr_merged` / `installation_change` /
 *   `visibility_change` / `unknown` produce no job (see
 *   `NO_JOB_KINDS`).
 * - headSha/baseSha are normalized (trim + lowercase) and any
 *   non-empty one must match `SHA_PATTERN`; the job carries the
 *   normalized values. review jobs additionally require a non-empty
 *   `headSha` (fail closed). The normalizers already enforce the SHA
 *   form at the adapter boundary; this is the builder's own fail-closed
 *   guard for hand-built events.
 * - the builder never throws: every option/event value is type-checked
 *   before it is tested or stored. `headSha`/`baseSha` must be strings;
 *   a provided `nonce`/`adoptionEpoch`/`forgeIntegration`/
 *   `configFingerprint` and a `follow_up` `eventReference` must be a
 *   string or a number. Anything else (symbol, object, boolean, bigint)
 *   is refused with `null` before any `String(...)` coercion, so a
 *   hostile value can never raise.
 * - the scoping identity fields are well-formed (the builder's own
 *   fail-closed guard for hand-built events): `platform` is exactly
 *   "github", "forgejo" or "gitlab"; `installationId` is a string and, when
 *   non-empty, matches `INSTALLATION_ID_PATTERN` (the shared canonical
 *   installation-id form imported from the event boundary);
 *   `repoFullName` is a non-empty string; `prNumber` is a safe integer
 *   > 0; `prId` is a safe integer >= 0; `fork` is a boolean. A
 *   cast-away `undefined` in any of them would otherwise serialize as
 *   the literal text "undefined" in the identity and hash identically
 *   to a real value of that text (the same "two distinct tuples, one
 *   id" class the \n/\r guard prevents), so the build fails.
 * - a provided nonce for a review job must match `NONCE_PATTERN`, else
 *   the build fails (a provided-but-invalid value is never silently
 *   emptied into the identity); only the EMPTY string (or absent) is
 *   ABSENT (not validated) — a cast numeric 0 is PROVIDED and
 *   validates as "0"; a number must be a safe integer BEFORE
 *   pattern/coercion (the same rule the event boundary applies); a
 *   non-string value is stored as `String(...)` after validation, so a
 *   type-cast number can never land in the string field / persisted
 *   payload.
 * - a provided `adoptionEpoch` (any job kind) must match
 *   `ADOPTION_EPOCH_PATTERN`, else the build fails (a
 *   provided-but-invalid value is never silently emptied into the
 *   identity); only the EMPTY string (or absent) is ABSENT (not
 *   validated, becomes "") — a cast numeric 0 is PROVIDED; a number
 *   must be a safe integer BEFORE pattern/coercion (the same rule the
 *   event boundary applies).
 * - a provided `forgeIntegration` (any job kind) must match
 *   `FORGE_INTEGRATION_PATTERN`, else the build fails (a
 *   provided-but-invalid value is never silently emptied into the
 *   identity); only the EMPTY string (or absent) is ABSENT (not
 *   validated, becomes "") — a cast numeric 0 is PROVIDED; a number
 *   must be a safe integer BEFORE pattern/coercion (the same rule the
 *   event boundary applies).
 * - for a `follow_up` job the identity's `eventReference` is the
 *   event's `eventReference`, which must be non-empty and match
 *   `COMMENT_ID_PATTERN` (the shared canonical form, imported from
 *   `src/events/normalize.js`), else the build fails (an
 *   unidentifiable follow-up cannot be safely deduped); for a `review`
 *   job it is forced "" (a review's identity must not depend on a
 *   comment id, even if a stray event carries one). A number must be a
 *   safe integer BEFORE pattern/coercion (the same rule the event
 *   boundary applies); a non-string value is stored as `String(...)`
 *   after validation, so a type-cast number can never land in the
 *   string field / persisted payload.
 * - a non-empty `configFingerprint` must match
 *   `CONFIG_FINGERPRINT_PATTERN`; a number must be a safe integer
 *   BEFORE pattern/coercion (the same rule the event boundary applies).
 * - a provided `deadlineAtMs` must be a safe integer >= 0.
 * - the `runId` is sanitized (trim; "" when empty after trim, longer
 *   than 128 chars, or containing a control character — mirroring
 *   `sanitizeDisplay` at the adapter boundary; a non-string value is
 *   "") so the durable payload carries a clean reference.
 * - the build fails when `deriveGenerationId` returns `""` (an identity
 *   value containing a `\n`/`\r`).
 */
export function buildReviewJob(
  event: CanonicalForgeEvent,
  options: BuildJobOptions = {},
): ReviewJob | null {
  const kind: ReviewJobKind = event.kind === "follow_up" ? "follow_up" : "review";

  if (event.kind !== "follow_up" && NO_JOB_KINDS.has(event.kind)) return null;

  // The nonce is IGNORED for follow_up jobs (a valid nonce is dropped, an
  // invalid one does not fail) so Q&A can never bump a review generation.
  const nonce = kind === "review" ? optionalIdentityMember(options.nonce, NONCE_PATTERN) : "";
  if (nonce === null) return null;

  // Unlike the nonce (ignored for follow_up), the adoption epoch is an
  // identity field of every job kind.
  const adoptionEpoch = optionalIdentityMember(options.adoptionEpoch, ADOPTION_EPOCH_PATTERN);
  if (adoptionEpoch === null) return null;

  // Like the adoption epoch, the forge-integration identity is an
  // identity field of every job kind (the stable coordinate the
  // execution envelope's endpoint is resolved by).
  // Like the adoption epoch, the forge-integration identity is an
  // identity field of every job kind (the stable coordinate the
  // execution envelope's endpoint is resolved by).
  const forgeIntegration = optionalIdentityMember(options.forgeIntegration, FORGE_INTEGRATION_PATTERN);
  if (forgeIntegration === null) return null;

  // A follow_up's identity IS the comment it answers: an unidentifiable
  // one cannot be deduped safely. A review job's identity never depends
  // on a comment id.
  let eventReference = "";
  if (kind === "follow_up") {
    const reference = validatedIdentityMember(event.eventReference, COMMENT_ID_PATTERN);
    if (reference === null) return null;
    eventReference = reference;
  }

  // Fail-closed SHA handling for hand-built (non-normalizer) events.
  // A SHA is a string by contract: a cast-away non-string (undefined,
  // a number, a symbol) would make normalizeSha's .trim() throw, so it
  // is refused before normalization.
  if (typeof event.headSha !== "string" || typeof event.baseSha !== "string") {
    return null;
  }
  const headSha = normalizeSha(event.headSha);
  const baseSha = normalizeSha(event.baseSha);
  if (headSha !== "" && !SHA_PATTERN.test(headSha)) return null;
  if (baseSha !== "" && !SHA_PATTERN.test(baseSha)) return null;
  if (kind === "review" && headSha === "") return null;

  // Fail-closed scoping-identity handling for hand-built (non-normalizer)
  // events: a cast-away `undefined` in any of these would serialize as
  // the literal text "undefined" in the identity and hash identically to
  // a real value of that text (the same "two distinct tuples, one id"
  // class the \n/\r guard prevents), so the build must not hash them.
  if (event.platform !== "github" && event.platform !== "forgejo" && event.platform !== "gitlab") {
    return null;
  }
  if (typeof event.installationId !== "string") return null;
  if (event.installationId !== "" && !INSTALLATION_ID_PATTERN.test(event.installationId)) {
    return null;
  }
  if (typeof event.repoFullName !== "string" || event.repoFullName === "") return null;
  if (!Number.isSafeInteger(event.prNumber) || event.prNumber <= 0) return null;
  if (!Number.isSafeInteger(event.prId) || event.prId < 0) return null;
  if (typeof event.fork !== "boolean") return null;

  const configFingerprint = optionalIdentityMember(options.configFingerprint, CONFIG_FINGERPRINT_PATTERN);
  if (configFingerprint === null) return null;

  const deadlineAtMs = options.deadlineAtMs ?? 0;
  if (
    options.deadlineAtMs !== undefined &&
    (!Number.isSafeInteger(deadlineAtMs) || deadlineAtMs < 0)
  ) {
    return null;
  }

  const jobId = deriveGenerationId({
    platform: event.platform,
    installationId: event.installationId,
    repoFullName: event.repoFullName,
    prNumber: event.prNumber,
    prId: event.prId,
    headSha,
    baseSha,
    configFingerprint,
    kind,
    nonce,
    adoptionEpoch,
    eventReference,
    forgeIntegration,
  });
  if (jobId === "") return null;

  return Object.freeze({
    jobId,
    kind,
    trigger: event.source,
    reason: event.kind,
    platform: event.platform,
    installationId: event.installationId,
    repoFullName: event.repoFullName,
    prNumber: event.prNumber,
    prId: event.prId,
    headSha,
    baseSha,
    configFingerprint,
    nonce,
    adoptionEpoch,
    eventReference,
    forgeIntegration,
    fork: event.fork,
    deadlineAtMs,
    runId: sanitizeRunId(options.runId),
  });
}
