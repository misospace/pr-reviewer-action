/** Durable control-plane state contracts (#736).
 *
 * The typed records the self-hosted controller persists across restarts:
 * forge installations/profiles (non-secret identity/config references),
 * adopted repositories, runs (the run-level mirror of the #731 job
 * lifecycle), idempotency keys, publication state, and normalized
 * model/tool usage with cost provenance.
 *
 * Like every contract layer before it (#728 events, #731 queue, #733
 * executor), every field is required with an explicit sentinel
 * (`""`/`0`/`false`) — readers never branch on `undefined` — and the
 * module is pure: no I/O, no timers, no clock; callers supply epoch-ms
 * numbers.
 *
 * The validators are the ONE definition of a valid record, shared by
 * every backend (`InMemoryControlPlaneStore` here, the PostgreSQL
 * backend that lands with the daemon) so a persisted record and a
 * freshly built one can never disagree about what a valid identity is.
 * Each validator returns a REBUILT, FROZEN record — unknown extra fields
 * dropped, never the caller's own object — so a loaded snapshot cannot
 * carry a mutable reference to a record whose identity was already
 * validated, and a hostile extra field (e.g. a smuggled `secret` key)
 * cannot ride along into durable state.
 *
 * What is deliberately NOT here (#736 "do not persist"): provider/API
 * secrets, complete prompts/corpora, repository files, model responses
 * beyond the normalized result, and worker filesystem paths that are
 * meaningless after restart. Records carry REFERENCES (config refs,
 * destination ids, credential references) — never material.
 */

import { INSTALLATION_ID_PATTERN } from "../events/normalize.js";
import { containsSecretShapedContent, isCanonicalJsonEncoding } from "../context/redact.js";
import type { JobLifecycleState } from "../queue/types.js";
import { FAILURE_REASON_MAX_CHARS } from "../queue/types.js";
import { isPlainObject } from "../platform/object.js";

/** The platforms the controller knows (mirrors `ReviewJob`). */
export type ControlPlanePlatform = "github" | "forgejo" | "gitlab";

/** The run record's review-kind (mirrors `ReviewJobKind`). */
export type RunKind = "review" | "follow_up";

/** Which lane of model/tool work a usage entry accounts for. */
export type UsageRole = "primary" | "specialist" | "tool" | "evidence" | "judge";

/** Where a cost figure came from. `unknown` is the honest default: a
 * self-hosted/local model with no configured price still records tokens
 * and requests, and its cost stays explicitly unknown — never
 * fabricated. */
export type UsageCostProvenance = "provider-reported" | "configured-estimate" | "unknown";

/** Aggregate-only provenance: a row/totals bucket that mixes entries
 * with different provenances cannot claim any single one of them. */
export type AggregatedCostProvenance = UsageCostProvenance | "mixed";

/** A control character (the C0 range plus DEL): never allowed in a
 * persisted identifier or display-ish field. */
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

/** A git commit SHA: 7–64 lowercase hex chars (the queue store's form). */
const SHA_PATTERN = /^[0-9a-f]{7,64}$/;

/** A non-empty config fingerprint: an 8–64 hex digest (the queue
 * store's form). */
const CONFIG_FINGERPRINT_PATTERN = /^[0-9a-f]{8,64}$/;

/** A nonce / adoption epoch / lease owner: 1–64 chars of
 * `[A-Za-z0-9._-]` (the queue store's form). */
const TOKEN_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/** Maximum length of a free-text-but-single-line persisted field. ONE
 * number with the queue's terminal-reason writer bound
 * (`FAILURE_REASON_MAX_CHARS`, src/queue/types.ts): the writers bound to
 * it, this validator enforces it (#1786 review). */
const REASON_MAX_CHARS = FAILURE_REASON_MAX_CHARS;

/** Maximum length of a publication error / history detail. */
const DETAIL_MAX_CHARS = 2000;

/** Maximum number of history entries a publication record retains;
 * older entries are dropped first. */
export const PUBLICATION_HISTORY_CAP = 32;

/** Maximum length of a publication record's durable result payload.
 * Bounded by the forge write it replays (a GitHub issue comment body is
 * capped at 65536 characters), so a payload the publisher could never
 * send is never persisted. The ONE exception is the self-describing
 * verdict-publication envelope (#1926, `PUBLICATION_ENVELOPE_SCHEMA`):
 * its replay renders through the shared publisher (a native review whose
 * body has its own boundary, #1554), never inside one comment, so the
 * comment ceiling cannot bind it — it gets its own explicit ceiling,
 * bounded so a payload stays an auditable row rather than a blob store. */
export const PUBLICATION_PAYLOAD_MAX_CHARS = 65536;

/** The schema tag of the verdict-publication envelope (#1926) whose payload
 * may use `PUBLICATION_ENVELOPE_MAX_CHARS`. Defined here (next to the rule
 * it unlocks) and re-exported by `src/controller/publication-envelope.ts`,
 * which owns the document. */
export const PUBLICATION_ENVELOPE_SCHEMA = "pr-reviewer-publication/v1";

/** Maximum length of a verdict-publication envelope payload (#1926). */
export const PUBLICATION_ENVELOPE_MAX_CHARS = 262_144;

function isBoundedString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

/** Every persisted numeric field (epoch ms, counters, attempts) must
 * be a safe integer ≥ 0. Every numeric column is BIGINT and the `pg`
 * driver returns bigint/numeric as strings converted through `Number()`
 * — a value beyond `Number.MAX_SAFE_INTEGER` rounds SILENTLY there, so
 * the validator refuses it (and any non-integer) instead of persisting
 * or adopting a value that cannot round-trip exactly. */
function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPlatform(value: unknown): value is ControlPlanePlatform {
  return value === "github" || value === "forgejo" || value === "gitlab";
}

function isRunKind(value: unknown): value is RunKind {
  return value === "review" || value === "follow_up";
}

function isJobLifecycleState(value: unknown): value is JobLifecycleState {
  return (
    value === "queued" ||
    value === "starting" ||
    value === "running" ||
    value === "publishing" ||
    value === "completed" ||
    value === "failed" ||
    value === "cancelled" ||
    value === "superseded"
  );
}

function isUsageRole(value: unknown): value is UsageRole {
  return (
    value === "primary" ||
    value === "specialist" ||
    value === "tool" ||
    value === "evidence" ||
    value === "judge"
  );
}

function isCostProvenance(value: unknown): value is UsageCostProvenance {
  return (
    value === "provider-reported" ||
    value === "configured-estimate" ||
    value === "unknown"
  );
}

function isPublicationState(value: unknown): value is "pending" | "published" | "failed" {
  return value === "pending" || value === "published" || value === "failed";
}

/** A persisted identifier: non-empty, bounded, control-char-free, and
 * already trimmed (the queue store's hardening: a whitespace-padded
 * id is refused, never silently normalized). */
function identifier(value: unknown, max: number): string | null {
  if (!isBoundedString(value, max)) return null;
  if (value !== value.trim()) return null;
  if (CONTROL_CHAR_PATTERN.test(value)) return null;
  return value;
}

/** A persisted optional string: `""` (sentinel) or a bounded
 * control-char-free value. */
function optionalIdentifier(value: unknown, max: number): string | null {
  if (value === "") return "";
  return identifier(value, max);
}

// ── shared field validators (the ONE definition, reused by every
// backend's write path so a store can never persist a value its own
// readers would reject) ────────────────────────────────────────────────

/** The `RunRecord.leaseOwner` rule: non-empty, ≤ 64 chars, trimmed,
 * control-char-free. Used by every claim/heartbeat path — an owner the
 * validator rejects must fail the claim, never half-lease the run. */
export function validateLeaseOwner(value: unknown): string | null {
  return identifier(value, 64);
}

/** The claim/heartbeat clock rule: `nowMs` and `ttlMs` must be safe
 * integers (`ttlMs` positive) whose SUM stays a safe integer. A
 * finite-but-unsafe pair would write a lease/expiry the record
 * validator refuses on EVERY later read — a poisoned, permanently
 * unreadable run — so the write boundary refuses it instead. */
export function validateLeaseWindow(
  nowMs: unknown,
  ttlMs: unknown,
): { readonly nowMs: number; readonly leaseExpiresAtMs: number } | null {
  if (!isSafeNonNegativeInteger(nowMs)) return null;
  if (!isSafeNonNegativeInteger(ttlMs) || ttlMs <= 0) return null;
  const leaseExpiresAtMs = nowMs + ttlMs;
  if (!Number.isSafeInteger(leaseExpiresAtMs)) return null;
  return { nowMs, leaseExpiresAtMs };
}

/** The patch fields a run transition may carry, rebuilt to ONLY the
 * present keys (a `null`/`undefined` field means "carry over").
 * Returns null when any PRESENT field violates its record rule — the
 * same rule `validateRun` enforces on the stored record, so a patch
 * accepted here can never produce a row the reader rejects. */
export interface RunPatchFields {
  readonly resultHeadSha?: string;
  readonly failureReason?: string;
  readonly supersededByJobId?: string;
}

export function validateRunPatch(patch: RunPatchFields | undefined): RunPatchFields | null {
  if (patch === undefined) return {};
  const rebuilt: { resultHeadSha?: string; failureReason?: string; supersededByJobId?: string } = {};
  if (patch.resultHeadSha !== undefined) {
    const value = shaOrEmpty(patch.resultHeadSha);
    if (value === null) return null;
    rebuilt.resultHeadSha = value;
  }
  if (patch.failureReason !== undefined) {
    const value = optionalIdentifier(patch.failureReason, REASON_MAX_CHARS);
    if (value === null) return null;
    rebuilt.failureReason = value;
  }
  if (patch.supersededByJobId !== undefined) {
    const value = optionalIdentifier(patch.supersededByJobId, 256);
    if (value === null) return null;
    rebuilt.supersededByJobId = value;
  }
  return rebuilt;
}

/** A publication history entry rule check for WRITE paths: returns the
 * rebuilt frozen entry or null when malformed. The writer must bound
 * its own detail BEFORE appending — the reader rejects a record whose
 * history the validator cannot rebuild. */
export function validatePublicationHistoryEntry(value: unknown): PublicationHistoryEntry | null {
  if (!isPlainObject(value)) return null;
  const atMs = value["atMs"];
  if (!isSafeNonNegativeInteger(atMs)) return null;
  const outcome = value["outcome"];
  if (outcome !== "attempt" && outcome !== "published" && outcome !== "failed") {
    return null;
  }
  const detail = optionalIdentifier(value["detail"], DETAIL_MAX_CHARS);
  if (detail === null) return null;
  const entry: PublicationHistoryEntry = Object.freeze({ atMs, outcome, detail });
  return entry;
}

/** A persisted SHA-or-sentinel: `""` or 7–64 lowercase hex. */
function shaOrEmpty(value: unknown): string | null {
  if (value === "") return "";
  if (!isString(value) || !SHA_PATTERN.test(value)) return null;
  return value;
}

/** A persisted config-fingerprint-or-sentinel: `""` or 8–64 hex. */
function fingerprintOrEmpty(value: unknown): string | null {
  if (value === "") return "";
  if (!isString(value) || !CONFIG_FINGERPRINT_PATTERN.test(value)) return null;
  return value;
}

// ── InstallationRecord ──────────────────────────────────────────────────

/** One forge installation/profile binding: the non-secret identity and
 * config REFERENCES the controller needs to act on behalf of an
 * installation. The credential itself never appears here — the #735
 * broker holds secrets behind opaque references, and a record whose
 * identity was validated cannot carry one (extra fields are dropped). */
export interface InstallationRecord {
  readonly installationId: string;
  readonly platform: ControlPlanePlatform;
  /** The operator-approved profile name this installation acts through
   * (executor/model/evidence profile selection is operator config; a
   * repository selects names only). */
  readonly profileName: string;
  /** Display-ish forge account/org login; "" when not yet observed. */
  readonly accountLogin: string;
  /** Opaque reference to the operator-side config describing this
   * installation (never the config material itself, never a secret). */
  readonly configRef: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

/** Validate an unknown value as an `InstallationRecord`; returns a
 * rebuilt, frozen record (extras dropped) or null when malformed. */
export function validateInstallation(value: unknown): InstallationRecord | null {
  if (!isPlainObject(value)) return null;
  const installationId = value["installationId"];
  if (!isString(installationId) || !INSTALLATION_ID_PATTERN.test(installationId)) {
    return null;
  }
  const platform = value["platform"];
  if (!isPlatform(platform)) return null;
  const profileName = identifier(value["profileName"], 128);
  if (profileName === null) return null;
  const accountLogin = optionalIdentifier(value["accountLogin"], 128);
  if (accountLogin === null) return null;
  const configRef = optionalIdentifier(value["configRef"], 256);
  if (configRef === null) return null;
  const createdAtMs = value["createdAtMs"];
  if (!isSafeNonNegativeInteger(createdAtMs)) return null;
  const updatedAtMs = value["updatedAtMs"];
  if (!isSafeNonNegativeInteger(updatedAtMs)) return null;
  const record: InstallationRecord = Object.freeze({
    installationId,
    platform,
    profileName,
    accountLogin,
    configRef,
    createdAtMs,
    updatedAtMs,
  });
  return record;
}

// ── AdoptedRepositoryRecord ─────────────────────────────────────────────

/** One adopted repository: the controller only reviews repositories an
 * operator adopted (#727); the adoption is durable state, not process
 * memory. */
export interface AdoptedRepositoryRecord {
  readonly platform: ControlPlanePlatform;
  readonly installationId: string;
  readonly repoFullName: string;
  /** The adoption epoch active when the repository was adopted/changed
   * (the #727 config fingerprint's adoption component). */
  readonly adoptionEpoch: string;
  /** The effective reviewer-config fingerprint at adoption time. */
  readonly configFingerprint: string;
  /** The last head fingerprint the controller observed for the
   * repository default branch; "" = unknown. */
  readonly headFingerprint: string;
  readonly enabled: boolean;
  readonly adoptedAtMs: number;
  readonly updatedAtMs: number;
}

/** Validate an unknown value as an `AdoptedRepositoryRecord`; returns a
 * rebuilt, frozen record (extras dropped) or null when malformed. */
export function validateAdoptedRepository(value: unknown): AdoptedRepositoryRecord | null {
  if (!isPlainObject(value)) return null;
  const platform = value["platform"];
  if (!isPlatform(platform)) return null;
  const installationId = value["installationId"];
  if (!isString(installationId) || !INSTALLATION_ID_PATTERN.test(installationId)) {
    return null;
  }
  const repoFullName = identifier(value["repoFullName"], 256);
  if (repoFullName === null) return null;
  const adoptionEpoch = value["adoptionEpoch"];
  if (!isString(adoptionEpoch) || !TOKEN_PATTERN.test(adoptionEpoch)) return null;
  const configFingerprint = value["configFingerprint"];
  if (!isString(configFingerprint) || !CONFIG_FINGERPRINT_PATTERN.test(configFingerprint)) {
    return null;
  }
  const headFingerprint = shaOrEmpty(value["headFingerprint"]);
  if (headFingerprint === null) return null;
  const enabled = value["enabled"];
  if (!isBoolean(enabled)) return null;
  const adoptedAtMs = value["adoptedAtMs"];
  if (!isSafeNonNegativeInteger(adoptedAtMs)) return null;
  const updatedAtMs = value["updatedAtMs"];
  if (!isSafeNonNegativeInteger(updatedAtMs)) return null;
  const record: AdoptedRepositoryRecord = Object.freeze({
    platform,
    installationId,
    repoFullName,
    adoptionEpoch,
    configFingerprint,
    headFingerprint,
    enabled,
    adoptedAtMs,
    updatedAtMs,
  });
  return record;
}

// ── RunRecord ───────────────────────────────────────────────────────────

/** One run: the run-level mirror of a #731 job generation. The queue's
 * `JobRecord` remains the scheduling truth for dispatch; the run record
 * is the durable control-plane account of the WORK — executor identity,
 * worker lease/heartbeat, fingerprints, and lifecycle timestamps — that
 * must survive a controller restart and answer "what did this run do".
 *
 * The state mirrors the queue's eight lifecycle states (same table,
 * enforced via `canTransition` from `../queue/types.js` — one
 * definition, no drift). */
export interface RunRecord {
  readonly runId: string;
  readonly jobId: string;
  readonly kind: RunKind;
  readonly state: JobLifecycleState;
  /** The executor backend identity that owns/produced this run
   * (e.g. "local:v1"); a reference, never host paths. */
  readonly executorIdentity: string;
  /** Attempts started so far (>= 0) — mirrors `JobRecord.attempt`. */
  readonly attempt: number;
  /** The head SHA this run reviews; "" for follow-ups without a head. */
  readonly headSha: string;
  /** The effective reviewer-config fingerprint the run used; "" when
   * not yet computed. */
  readonly configFingerprint: string;
  /** Worker lease holder; "" = unleased. */
  readonly leaseOwner: string;
  /** Worker lease expiry epoch ms; 0 = unleased. A restarted
   * controller treats an expired lease as an abandoned worker. */
  readonly leaseExpiresAtMs: number;
  /** Head SHA of the durable structured result; "" until completed. */
  readonly resultHeadSha: string;
  /** Terminal explanation; "" unless terminal. */
  readonly failureReason: string;
  /** jobId of the generation that superseded this run; "" unless
   * superseded (mirrors `JobRecord.supersededByJobId`). */
  readonly supersededByJobId: string;
  /** Forge scope this run is bound to (#1854): the checkpoint write fence
   * trusts these, not the writer's claims, so a lease can never
   * checkpoint under another tenant's scope. `""`/`0` is the unbound
   * sentinel of a pre-#1854 row, which the fence refuses fail-closed. */
  readonly platform: ControlPlanePlatform | "";
  readonly installationId: string;
  readonly repoFullName: string;
  readonly prNumber: number;
  /** The review's base/merge-base SHA; "" is legitimate for follow_up
   * runs, so an empty base is refused by the fence like any unbound field. */
  readonly baseSha: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  /** First dispatch epoch ms; 0 = never started. */
  readonly startedAtMs: number;
  /** Terminal-transition epoch ms; 0 = not terminal. */
  readonly finishedAtMs: number;
}

/** Validate an unknown value as a `RunRecord`; returns a rebuilt,
 * frozen record (extras dropped) or null when malformed. */
export function validateRun(value: unknown): RunRecord | null {
  if (!isPlainObject(value)) return null;
  const runId = identifier(value["runId"], 128);
  if (runId === null) return null;
  const jobId = identifier(value["jobId"], 256);
  if (jobId === null) return null;
  const kind = value["kind"];
  if (!isRunKind(kind)) return null;
  const state = value["state"];
  if (!isJobLifecycleState(state)) return null;
  const executorIdentity = identifier(value["executorIdentity"], 128);
  if (executorIdentity === null) return null;
  const attempt = value["attempt"];
  if (!isSafeNonNegativeInteger(attempt)) return null;
  const headSha = shaOrEmpty(value["headSha"]);
  if (headSha === null) return null;
  const configFingerprint = fingerprintOrEmpty(value["configFingerprint"]);
  if (configFingerprint === null) return null;
  const leaseOwner = optionalIdentifier(value["leaseOwner"], 64);
  if (leaseOwner === null) return null;
  const leaseExpiresAtMs = value["leaseExpiresAtMs"];
  if (!isSafeNonNegativeInteger(leaseExpiresAtMs)) return null;
  const resultHeadSha = shaOrEmpty(value["resultHeadSha"]);
  if (resultHeadSha === null) return null;
  const failureReason = optionalIdentifier(value["failureReason"], REASON_MAX_CHARS);
  if (failureReason === null) return null;
  const supersededByJobId = optionalIdentifier(value["supersededByJobId"], 256);
  if (supersededByJobId === null) return null;
  // #1854 forge scope: absent (a legacy row or export) maps to the unbound
  // sentinel, which the checkpoint write fence refuses fail-closed.
  const platform = value["platform"] ?? "";
  if (platform !== "" && !isPlatform(platform)) return null;
  const installationId = value["installationId"] ?? "";
  if (
    installationId !== "" &&
    !(isString(installationId) && INSTALLATION_ID_PATTERN.test(installationId))
  ) {
    return null;
  }
  const repoFullName = optionalIdentifier(value["repoFullName"] ?? "", 256);
  if (repoFullName === null) return null;
  const prNumber = value["prNumber"] ?? 0;
  if (!isSafeNonNegativeInteger(prNumber)) return null;
  const baseSha = shaOrEmpty(value["baseSha"] ?? "");
  if (baseSha === null) return null;
  const createdAtMs = value["createdAtMs"];
  if (!isSafeNonNegativeInteger(createdAtMs)) return null;
  const updatedAtMs = value["updatedAtMs"];
  if (!isSafeNonNegativeInteger(updatedAtMs)) return null;
  const startedAtMs = value["startedAtMs"];
  if (!isSafeNonNegativeInteger(startedAtMs)) return null;
  const finishedAtMs = value["finishedAtMs"];
  if (!isSafeNonNegativeInteger(finishedAtMs)) return null;
  const record: RunRecord = Object.freeze({
    runId,
    jobId,
    kind,
    state,
    executorIdentity,
    attempt,
    headSha,
    configFingerprint,
    leaseOwner,
    leaseExpiresAtMs,
    resultHeadSha,
    failureReason,
    supersededByJobId,
    platform,
    installationId,
    repoFullName,
    prNumber,
    baseSha,
    createdAtMs,
    updatedAtMs,
    startedAtMs,
    finishedAtMs,
  });
  return record;
}

/** Build a fresh `RunRecord` with sentinels everywhere and `createdAtMs
 * = updatedAtMs = nowMs`. Throws RangeError on a non-finite nowMs
 * (fail closed).
 *
 * `attempt` mirrors the queue's attempt counter for the run (the attempt
 * that is about to start); it defaults to 0 when the caller does not
 * know it yet. */
export function newRunRecord(
  input: {
    readonly runId: string;
    readonly jobId: string;
    readonly kind: RunKind;
    readonly executorIdentity: string;
    readonly headSha: string;
    readonly configFingerprint: string;
    readonly platform: ControlPlanePlatform;
    readonly installationId: string;
    readonly repoFullName: string;
    readonly prNumber: number;
    readonly baseSha: string;
    readonly attempt?: number;
  },
  nowMs: number,
): RunRecord {
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) {
    throw new RangeError(`nowMs must be a finite number, got ${String(nowMs)}`);
  }
  const attempt = input.attempt ?? 0;
  if (!isSafeNonNegativeInteger(attempt)) {
    throw new RangeError(`attempt must be a safe non-negative integer, got ${String(attempt)}`);
  }
  // A production run is always born from a ReviewJob, so its forge scope is
  // known at creation and must be bound (baseSha may legitimately be "" for
  // a follow_up); an unbound scope only ever comes from a legacy row.
  // `installationId` is the one dimension a webhook-sourced job may
  // legitimately omit: such a run stays unbound there and the checkpoint
  // write fence refuses it fail-closed.
  if (
    !isPlatform(input.platform) ||
    !(
      input.installationId === "" ||
      (typeof input.installationId === "string" &&
        INSTALLATION_ID_PATTERN.test(input.installationId))
    ) ||
    identifier(input.repoFullName, 256) === null ||
    !isSafeNonNegativeInteger(input.prNumber) ||
    input.prNumber < 1
  ) {
    throw new RangeError("newRunRecord: forge scope must be bound on a new run");
  }
  const seeded = validateRun({
    runId: input.runId,
    jobId: input.jobId,
    kind: input.kind,
    state: "queued",
    executorIdentity: input.executorIdentity,
    attempt,
    headSha: input.headSha,
    configFingerprint: input.configFingerprint,
    leaseOwner: "",
    leaseExpiresAtMs: 0,
    resultHeadSha: "",
    failureReason: "",
    supersededByJobId: "",
    platform: input.platform,
    installationId: input.installationId,
    repoFullName: input.repoFullName,
    prNumber: input.prNumber,
    baseSha: input.baseSha,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
    startedAtMs: 0,
    finishedAtMs: 0,
  });
  if (seeded === null) {
    throw new RangeError("newRunRecord: input failed record validation");
  }
  return seeded;
}

// ── IdempotencyKeyRecord ────────────────────────────────────────────────

/** One idempotency key: the durable "this request already happened"
 * marker. A webhook delivery and a reconciliation poll that observe the
 * same head converge because both claim the same key; a redelivery
 * after a controller crash replays against the stored binding instead
 * of doing the work twice. */
export interface IdempotencyKeyRecord {
  readonly key: string;
  /** The work the key is bound to (e.g. the generation/job id). */
  readonly binding: string;
  readonly createdAtMs: number;
  /** Expiry epoch ms; 0 = never expires. An expired key may be
   * re-claimed by different work. */
  readonly expiresAtMs: number;
}

/** Validate an unknown value as an `IdempotencyKeyRecord`; returns a
 * rebuilt, frozen record (extras dropped) or null when malformed. */
export function validateIdempotencyKey(value: unknown): IdempotencyKeyRecord | null {
  if (!isPlainObject(value)) return null;
  const key = identifier(value["key"], 256);
  if (key === null) return null;
  const binding = identifier(value["binding"], 256);
  if (binding === null) return null;
  const createdAtMs = value["createdAtMs"];
  if (!isSafeNonNegativeInteger(createdAtMs)) return null;
  const expiresAtMs = value["expiresAtMs"];
  if (!isSafeNonNegativeInteger(expiresAtMs)) return null;
  const record: IdempotencyKeyRecord = Object.freeze({
    key,
    binding,
    createdAtMs,
    expiresAtMs,
  });
  return record;
}

// ── PublicationRecord ───────────────────────────────────────────────────

/** One entry of a publication record's retry history. */
export interface PublicationHistoryEntry {
  readonly atMs: number;
  readonly outcome: "attempt" | "published" | "failed";
  /** Single-line detail (error text, destination note); "" = none. */
  readonly detail: string;
}

/** One publication: the durable forge-write state that lets a
 * restarted controller RETRY the forge write without rerunning the
 * model. The record carries the forge destination reference, the
 * DURABLE result content itself (`resultPayload` — the publisher's
 * canonical JSON encoding of the normalized review result; required,
 * because metadata alone cannot be republished), and the publication
 * id once confirmed. */
export interface PublicationRecord {
  readonly jobId: string;
  readonly publicationState: "pending" | "published" | "failed";
  /** Opaque forge write reference (e.g. "github-comment:<id>");
   * identifies WHERE the write goes, never a credential. */
  readonly destination: string;
  /** The forge-confirmed publication id; "" until the write lands. */
  readonly publicationId: string;
  /** Publication attempts so far (0 = never attempted). */
  readonly attempt: number;
  /** Last error text (single-line, bounded); "" when none. */
  readonly lastError: string;
  /** The head the durable result belongs to (staleness anchor). */
  readonly resultHeadSha: string;
  /** The durable content to write — canonical `JSON.stringify` of the
   * normalized review result, so it is single-line and control-char
   * free. Required non-empty: a publication record exists precisely to
   * make the write resumable, and one without its payload could only
   * be retried by rerunning the model. */
  readonly resultPayload: string;
  /** Bounded retry history (oldest dropped first beyond the cap). */
  readonly history: readonly PublicationHistoryEntry[];
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

/** Validate an unknown value as a `PublicationRecord`; returns a
 * rebuilt, frozen record (extras dropped, history capped) or null when
 * malformed. */
export function validatePublication(value: unknown): PublicationRecord | null {
  if (!isPlainObject(value)) return null;
  const jobId = identifier(value["jobId"], 256);
  if (jobId === null) return null;
  const publicationState = value["publicationState"];
  if (!isPublicationState(publicationState)) return null;
  const destination = identifier(value["destination"], 256);
  if (destination === null) return null;
  const publicationId = optionalIdentifier(value["publicationId"], 256);
  if (publicationId === null) return null;
  const attempt = value["attempt"];
  if (!isSafeNonNegativeInteger(attempt)) return null;
  const lastError = optionalIdentifier(value["lastError"], DETAIL_MAX_CHARS);
  if (lastError === null) return null;
  const resultHeadSha = shaOrEmpty(value["resultHeadSha"]);
  if (resultHeadSha === null) return null;
  const resultPayload = identifier(value["resultPayload"], PUBLICATION_ENVELOPE_MAX_CHARS);
  if (resultPayload === null) return null;
  // The payload is the CANONICAL JSON encoding of the normalized review
  // result — parseability is part of the contract, not an optimization, and
  // it is what makes the secret-shape check below total: a hostile payload
  // cannot escape it by not being JSON. (It also pins what "arbitrary text
  // is accepted" used to leave open: a payload that is not the encoding the
  // publisher replays is malformed, whatever it contains.)
  let parsedPayload: unknown;
  try {
    parsedPayload = JSON.parse(resultPayload);
  } catch {
    return null;
  }
  if (!isPlainObject(parsedPayload)) return null;
  // #1926: the ceiling is decided on the PARSED schema tag, not on the raw
  // length: only the self-describing verdict-publication envelope (whose
  // replay renders through the shared publisher, never as one fenced
  // comment) may exceed the comment ceiling. Everything else — including a
  // document that merely mentions the tag — keeps `PUBLICATION_PAYLOAD_MAX_CHARS`
  // exactly as before, so a sticky-replay payload can never grow past the
  // comment the publisher renders around it.
  if (parsedPayload["schema"] !== PUBLICATION_ENVELOPE_SCHEMA
    && resultPayload.length > PUBLICATION_PAYLOAD_MAX_CHARS) {
    return null;
  }
  // Canonical-encoding requirement (structural): the durable bytes must be
  // EXACTLY the canonical JSON encoding of the object parsed from them (the
  // one definition shared with the secret-shape detector). The parse is lossy
  // otherwise — duplicate keys keep only the LAST occurrence — so a payload
  // like `{"x":"ghp_…","x":"ok"}` parses to a value with no credential shape
  // while the credential stays in the bytes this record persists and the
  // publisher replays. Refused, never normalized: the payload contract IS the
  // canonical encoding, so bytes that are not canonical are malformed
  // whatever they contain.
  if (!isCanonicalJsonEncoding(resultPayload, parsedPayload)) return null;
  // Secret-free durable boundary: the payload is the content the publisher
  // replays verbatim to the forge, so a credential shape here would be both
  // persisted and re-published. The upstream render pipeline redacts before
  // a payload ever reaches a writer; this check refuses (never normalizes)
  // when that invariant was not upheld. The detector is the producer's own
  // sanitizer re-applied (fixed-point test), so an already-sanitized payload
  // — including redaction markers and reference-shaped values — passes
  // unchanged, and legitimate verdict-content keys (e.g. the
  // `secret_handling_changes` category) are never refused. Documented
  // bounds: JSON nesting deeper than the redactor's depth cap is refused
  // even when benign, and encoded (base64/hex) secret echoes are out of
  // shape-detection scope.
  if (containsSecretShapedContent(resultPayload)) return null;
  const rawHistory = value["history"];
  if (!Array.isArray(rawHistory)) return null;
  const history: PublicationHistoryEntry[] = [];
  for (const element of rawHistory) {
    const entry = validatePublicationHistoryEntry(element);
    if (entry === null) return null;
    history.push(entry);
  }
  const createdAtMs = value["createdAtMs"];
  if (!isSafeNonNegativeInteger(createdAtMs)) return null;
  const updatedAtMs = value["updatedAtMs"];
  if (!isSafeNonNegativeInteger(updatedAtMs)) return null;
  // The cap is enforced by the validator too: a persisted record beyond
  // the cap is malformed (the writer, not the reader, drops oldest).
  if (history.length > PUBLICATION_HISTORY_CAP) return null;
  const record: PublicationRecord = Object.freeze({
    jobId,
    publicationState,
    destination,
    publicationId,
    attempt,
    lastError,
    resultHeadSha,
    resultPayload,
    history: Object.freeze(history),
    createdAtMs,
    updatedAtMs,
  });
  return record;
}

// ── ReviewCheckpointRecord (#1854) ──────────────────────────────────────

/** Version tag of the checkpoint schema. A codec reader refuses ANY other
 * value (never best-effort adopts a schema it cannot name); a schema
 * change bumps this number and lands a new decode path, forward-only. */
export const CHECKPOINT_SCHEMA_VERSION = 1;

/** Hard cap on the canonical JSON encoding of one checkpoint record, in
 * UTF-8 bytes. A checkpoint is bounded investigation state, not a second
 * prompt corpus: the cap keeps a durable row far below anything the
 * review pipeline would treat as content, and makes the size bound
 * testable at every write path (the validator, not only the store). */
export const CHECKPOINT_MAX_ENCODED_BYTES = 65_536;

/** Maximum number of completed-read evidence entries; the writer keeps
 * the most recent and REFUSES beyond the cap (never silently truncates
 * evidence a resume would trust). */
export const CHECKPOINT_READS_CAP = 128;

/** Maximum number of outstanding-lead entries. */
export const CHECKPOINT_LEADS_CAP = 32;

/** Maximum checkpoint lifetime: `expiresAtMs - createdAtMs` may not
 * exceed this. Sanitized evidence is durable state with a retention
 * policy; an unbounded TTL is not an option the schema offers. */
export const CHECKPOINT_MAX_TTL_MS = 86_400_000;

/** Maximum length of a checkpoint detail/summary/query string. */
export const CHECKPOINT_DETAIL_MAX_CHARS = 512;

/** Maximum length of a persisted checkpoint path (repo-relative read
 * target). Generous for deep trees, bounded nonetheless. */
export const CHECKPOINT_PATH_MAX_CHARS = 1024;

/** A content digest: a lowercase sha256 hex digest of the (sanitized)
 * read content, so a resume can verify what a checkpoint claims. */
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;

/** The provenance vocabulary a completed read may claim — the SAME
 * representation enum the source-evidence provenance layer (#1015)
 * defines; a checkpoint never invents a stronger claim than
 * `committed_source`, and never stores the material itself, only its
 * digest + bounded summary. */
export type CheckpointEvidenceRepresentation =
  | "committed_source"
  | "sanitized_source"
  | "untrusted_text";

function isCheckpointEvidenceRepresentation(value: unknown): value is CheckpointEvidenceRepresentation {
  return (
    value === "committed_source" || value === "sanitized_source" || value === "untrusted_text"
  );
}

/** The exact-match lookup scope of one checkpoint: forge/repository/PR
 * identity plus the EXACT head and base the investigation covered. One
 * checkpoint exists per scope (the newest fenced write replaces the
 * previous one), so a lookup for a different head or base can never
 * return a checkpoint written against another — cross-head reuse is
 * structurally impossible at this seam. */
export interface CheckpointScope {
  readonly platform: ControlPlanePlatform;
  readonly installationId: string;
  readonly repoFullName: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
}

/** Validate an unknown value as a `CheckpointScope` (the read-path
 * boundary: a malformed scope throws at the store call, never silently
 * matches nothing the caller meant). */
export function validateCheckpointScope(value: unknown): CheckpointScope | null {
  if (!isPlainObject(value)) return null;
  const platform = value["platform"];
  if (!isPlatform(platform)) return null;
  const installationId = value["installationId"];
  if (!isString(installationId) || !INSTALLATION_ID_PATTERN.test(installationId)) {
    return null;
  }
  const repoFullName = identifier(value["repoFullName"], 256);
  if (repoFullName === null) return null;
  const prNumber = value["prNumber"];
  if (!isSafeNonNegativeInteger(prNumber) || prNumber < 1) return null;
  const headSha = value["headSha"];
  if (!isString(headSha) || !SHA_PATTERN.test(headSha)) return null;
  const baseSha = value["baseSha"];
  if (!isString(baseSha) || !SHA_PATTERN.test(baseSha)) return null;
  return Object.freeze({ platform, installationId, repoFullName, prNumber, headSha, baseSha });
}

/** The full identity a checkpoint binds: forge/repository/PR, the exact
 * head/base, the effective config fingerprint and engine-schema
 * fingerprint, and the job generation + lease whose worker wrote it. A
 * resume may only trust a checkpoint whose identity equals the CURRENT
 * run's identity field-for-field; the store's write fence additionally
 * validates the generation/lease claims against the live run row. */
export interface CheckpointIdentity {
  readonly platform: ControlPlanePlatform;
  readonly installationId: string;
  readonly repoFullName: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly configFingerprint: string;
  readonly engineFingerprint: string;
  readonly jobId: string;
  readonly runId: string;
  /** The run's attempt counter when this checkpoint was written (the
   * job generation, mirroring `RunRecord.attempt`). */
  readonly attempt: number;
  /** The lease owner whose worker wrote this checkpoint; the write
   * fence is exactly this lease's live authority over `runId`. */
  readonly leaseOwner: string;
}

function validateCheckpointIdentity(value: unknown): CheckpointIdentity | null {
  if (!isPlainObject(value)) return null;
  const scope = validateCheckpointScope({
    platform: value["platform"],
    installationId: value["installationId"],
    repoFullName: value["repoFullName"],
    prNumber: value["prNumber"],
    headSha: value["headSha"],
    baseSha: value["baseSha"],
  });
  if (scope === null) return null;
  const configFingerprint = value["configFingerprint"];
  if (!isString(configFingerprint) || !CONFIG_FINGERPRINT_PATTERN.test(configFingerprint)) {
    return null;
  }
  const engineFingerprint = value["engineFingerprint"];
  if (!isString(engineFingerprint) || !CONFIG_FINGERPRINT_PATTERN.test(engineFingerprint)) {
    return null;
  }
  const jobId = identifier(value["jobId"], 256);
  if (jobId === null) return null;
  const runId = identifier(value["runId"], 128);
  if (runId === null) return null;
  const attempt = value["attempt"];
  if (!isSafeNonNegativeInteger(attempt)) return null;
  const leaseOwner = value["leaseOwner"];
  if (!isString(leaseOwner) || !TOKEN_PATTERN.test(leaseOwner)) return null;
  return Object.freeze({
    platform: scope.platform,
    installationId: scope.installationId,
    repoFullName: scope.repoFullName,
    prNumber: scope.prNumber,
    headSha: scope.headSha,
    baseSha: scope.baseSha,
    configFingerprint,
    engineFingerprint,
    jobId,
    runId,
    attempt,
    leaseOwner,
  });
}

/** Route metadata: which model/tool route and wire the investigation ran
 * on. Reference-shaped identity only (profile/route/model NAMES);
 * credentials live behind the #735 broker and never appear here. */
export interface CheckpointRoute {
  readonly route: string;
  readonly model: string;
  readonly wire: "chat-completions" | "messages";
}

function validateCheckpointRoute(value: unknown): CheckpointRoute | null {
  if (!isPlainObject(value)) return null;
  const route = identifier(value["route"], 128);
  if (route === null) return null;
  const model = identifier(value["model"], 128);
  if (model === null) return null;
  const wire = value["wire"];
  if (wire !== "chat-completions" && wire !== "messages") return null;
  return Object.freeze({ route, model, wire });
}

/** Bounded remaining/consumed budgets. The point of persisting budgets
 * is that a resume must NOT reset them: consumption carries forward and
 * what remains is the honest remainder, so "resume forever" cannot
 * launder an exhausted budget. */
export interface CheckpointBudgets {
  readonly modelCallsConsumed: number;
  readonly modelCallsRemaining: number;
  readonly toolCallsConsumed: number;
  readonly toolCallsRemaining: number;
}

function validateCheckpointBudgets(value: unknown): CheckpointBudgets | null {
  if (!isPlainObject(value)) return null;
  const fields = [
    "modelCallsConsumed",
    "modelCallsRemaining",
    "toolCallsConsumed",
    "toolCallsRemaining",
  ] as const;
  for (const field of fields) {
    if (!isSafeNonNegativeInteger(value[field])) return null;
  }
  return Object.freeze({
    modelCallsConsumed: value["modelCallsConsumed"] as number,
    modelCallsRemaining: value["modelCallsRemaining"] as number,
    toolCallsConsumed: value["toolCallsConsumed"] as number,
    toolCallsRemaining: value["toolCallsRemaining"] as number,
  });
}

/** One completed, immutable read the investigation already paid for.
 * Carries provenance + the exact revision and a content digest — the
 * resume re-verifies against the digest instead of trusting prose, and
 * NO raw content is persisted (a digest and a bounded sanitized summary
 * are the whole footprint). */
export interface CheckpointReadEvidence {
  readonly tool: string;
  /** Repo-relative path the read targeted; "" when the tool has no path
   * (a query-shaped read). */
  readonly path: string;
  /** Sanitized single-line query/args summary; "" when none. */
  readonly query: string;
  /** The commit SHA the read observed; "" only when the tool result is
   * revision-independent. */
  readonly revision: string;
  readonly contentDigest: string;
  readonly representation: CheckpointEvidenceRepresentation;
  readonly redactionCount: number;
  /** Sanitized single-line summary of what the read established;
   * "" when none. */
  readonly summary: string;
}

function validateCheckpointReadEvidence(value: unknown): CheckpointReadEvidence | null {
  if (!isPlainObject(value)) return null;
  const tool = identifier(value["tool"], 64);
  if (tool === null) return null;
  const path = optionalIdentifier(value["path"], CHECKPOINT_PATH_MAX_CHARS);
  if (path === null) return null;
  const query = optionalIdentifier(value["query"], CHECKPOINT_DETAIL_MAX_CHARS);
  if (query === null) return null;
  const revision = shaOrEmpty(value["revision"]);
  if (revision === null) return null;
  const contentDigest = value["contentDigest"];
  if (!isString(contentDigest) || !DIGEST_PATTERN.test(contentDigest)) return null;
  const representation = value["representation"];
  if (!isCheckpointEvidenceRepresentation(representation)) return null;
  const redactionCount = value["redactionCount"];
  if (!isSafeNonNegativeInteger(redactionCount)) return null;
  const summary = optionalIdentifier(value["summary"], CHECKPOINT_DETAIL_MAX_CHARS);
  if (summary === null) return null;
  return Object.freeze({
    tool,
    path,
    query,
    revision,
    contentDigest,
    representation,
    redactionCount,
    summary,
  });
}

/** One outstanding investigation lead: what the interrupted review had
 * not yet read. Leads are advisory next-steps, never verdict authority. */
export interface CheckpointLead {
  readonly kind: string;
  readonly detail: string;
}

function validateCheckpointLead(value: unknown): CheckpointLead | null {
  if (!isPlainObject(value)) return null;
  const kind = identifier(value["kind"], 64);
  if (kind === null) return null;
  const detail = optionalIdentifier(value["detail"], CHECKPOINT_DETAIL_MAX_CHARS);
  if (detail === null) return null;
  return Object.freeze({ kind, detail });
}

/** One durable investigation checkpoint (#1854): the bounded, sanitized,
 * versioned state that lets a future engine slice (#1855) resume an
 * interrupted SAME-head review without re-paying for completed reads.
 *
 * This is the persistence foundation only — NO resume/retry policy lives
 * here. What the record guarantees:
 *
 *   - exact identity binding (forge/repo/PR, head/base, effective config
 *     + engine schema, job generation + lease);
 *   - only necessary completed immutable read evidence with provenance
 *     (digest + sanitized summary, never raw content), bounded budgets,
 *     outstanding leads, and route metadata;
 *   - NO hidden reasoning, raw credentials, or opaque provider-session
 *     blobs: every string field is a bounded control-char-free value, the
 *     whole canonical encoding must be a fixed point of the shared
 *     content sanitizer (`containsSecretShapedContent` refuses rather
 *     than normalizes), and unknown fields are dropped on rebuild.
 */
export interface ReviewCheckpointRecord {
  readonly schemaVersion: 1;
  readonly identity: CheckpointIdentity;
  readonly route: CheckpointRoute;
  readonly budgets: CheckpointBudgets;
  readonly completedReads: readonly CheckpointReadEvidence[];
  readonly outstandingLeads: readonly CheckpointLead[];
  /** Monotonic per-writer write counter (>= 1): a same-generation
   * replay of an identical record is a no-op, a divergent same-sequence
   * replay is a conflict, and an older sequence can never rewind a
   * newer checkpoint. */
  readonly sequence: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly expiresAtMs: number;
}

/** Validate an unknown value as a `ReviewCheckpointRecord`; returns a
 * rebuilt, frozen record (extras dropped) or null when malformed. The
 * whole-record secret-shape and byte-size boundaries are enforced HERE,
 * so every write path shares them and none can persist past them. */
export function validateReviewCheckpoint(value: unknown): ReviewCheckpointRecord | null {
  if (!isPlainObject(value)) return null;
  if (value["schemaVersion"] !== CHECKPOINT_SCHEMA_VERSION) return null;
  const identity = validateCheckpointIdentity(value["identity"]);
  if (identity === null) return null;
  const route = validateCheckpointRoute(value["route"]);
  if (route === null) return null;
  const budgets = validateCheckpointBudgets(value["budgets"]);
  if (budgets === null) return null;
  const rawReads = value["completedReads"];
  if (!Array.isArray(rawReads)) return null;
  if (rawReads.length > CHECKPOINT_READS_CAP) return null;
  const completedReads: CheckpointReadEvidence[] = [];
  for (const element of rawReads) {
    const entry = validateCheckpointReadEvidence(element);
    if (entry === null) return null;
    completedReads.push(entry);
  }
  const rawLeads = value["outstandingLeads"];
  if (!Array.isArray(rawLeads)) return null;
  if (rawLeads.length > CHECKPOINT_LEADS_CAP) return null;
  const outstandingLeads: CheckpointLead[] = [];
  for (const element of rawLeads) {
    const entry = validateCheckpointLead(element);
    if (entry === null) return null;
    outstandingLeads.push(entry);
  }
  const sequence = value["sequence"];
  if (!isSafeNonNegativeInteger(sequence) || sequence < 1) return null;
  const createdAtMs = value["createdAtMs"];
  if (!isSafeNonNegativeInteger(createdAtMs)) return null;
  const updatedAtMs = value["updatedAtMs"];
  if (!isSafeNonNegativeInteger(updatedAtMs)) return null;
  const expiresAtMs = value["expiresAtMs"];
  if (!isSafeNonNegativeInteger(expiresAtMs)) return null;
  // TTL bounds are structural, not operator-configurable: a checkpoint
  // must expire, must expire strictly after creation, and never lives
  // beyond the retention cap.
  if (expiresAtMs <= createdAtMs) return null;
  if (expiresAtMs - createdAtMs > CHECKPOINT_MAX_TTL_MS) return null;
  const record: ReviewCheckpointRecord = Object.freeze({
    schemaVersion: CHECKPOINT_SCHEMA_VERSION,
    identity,
    route,
    budgets,
    completedReads: Object.freeze(completedReads),
    outstandingLeads: Object.freeze(outstandingLeads),
    sequence,
    createdAtMs,
    updatedAtMs,
    expiresAtMs,
  });
  // Byte bound on the canonical encoding (what every backend persists),
  // then the shared durable-content boundary: the canonical bytes must
  // be a fixed point of the content sanitizer and free of
  // credential-shaped property names — refuse, never normalize. The
  // rebuilt record's keys are schema-fixed, so the only unsanitized
  // surface is string VALUES, exactly what the fixed point judges.
  const encoded = JSON.stringify(record);
  if (Buffer.byteLength(encoded, "utf8") > CHECKPOINT_MAX_ENCODED_BYTES) return null;
  if (containsSecretShapedContent(encoded)) return null;
  return record;
}

// ── UsageRecord ─────────────────────────────────────────────────────────

/** One normalized usage entry: durable product state for run-level
 * token/request/cost accounting — NOT raw prompt retention. The
 * `usageId` is the caller-supplied idempotency identity (e.g.
 * `<runId>:<seq>`): re-recording an identical entry is a no-op, so a
 * controller restart or publication retry can replay the accounting
 * without double-counting. */
export interface UsageRecord {
  readonly usageId: string;
  readonly runId: string;
  /** The model/tool route the usage belongs to (e.g. a profile name or
   * route id). */
  readonly route: string;
  readonly role: UsageRole;
  /** Model/tool requests issued (>= 1). */
  readonly requestCount: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  /** Cost in micros of the provider's currency unit; 0 = none
   * reported/computed. */
  readonly costMicros: number;
  readonly costProvenance: UsageCostProvenance;
  readonly recordedAtMs: number;
}

/** Validate an unknown value as a `UsageRecord`; returns a rebuilt,
 * frozen record (extras dropped) or null when malformed. The cost
 * invariant is enforced here: `unknown` provenance means NO cost basis,
 * so the cost must be exactly 0 — a fabricated cost can never enter
 * durable state dressed as unknown. */
export function validateUsage(value: unknown): UsageRecord | null {
  if (!isPlainObject(value)) return null;
  const usageId = identifier(value["usageId"], 256);
  if (usageId === null) return null;
  const runId = identifier(value["runId"], 128);
  if (runId === null) return null;
  const route = identifier(value["route"], 128);
  if (route === null) return null;
  const role = value["role"];
  if (!isUsageRole(role)) return null;
  const requestCount = value["requestCount"];
  if (!isSafeNonNegativeInteger(requestCount) || requestCount < 1) return null;
  const inputTokens = value["inputTokens"];
  if (!isSafeNonNegativeInteger(inputTokens)) return null;
  const cacheReadTokens = value["cacheReadTokens"];
  if (!isSafeNonNegativeInteger(cacheReadTokens)) return null;
  const cacheWriteTokens = value["cacheWriteTokens"];
  if (!isSafeNonNegativeInteger(cacheWriteTokens)) return null;
  const outputTokens = value["outputTokens"];
  if (!isSafeNonNegativeInteger(outputTokens)) return null;
  const costMicros = value["costMicros"];
  if (!isSafeNonNegativeInteger(costMicros)) return null;
  const costProvenance = value["costProvenance"];
  if (!isCostProvenance(costProvenance)) return null;
  if (costProvenance === "unknown" && costMicros !== 0) return null;
  const recordedAtMs = value["recordedAtMs"];
  if (!isSafeNonNegativeInteger(recordedAtMs)) return null;
  const record: UsageRecord = Object.freeze({
    usageId,
    runId,
    route,
    role,
    requestCount,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    costMicros,
    costProvenance,
    recordedAtMs,
  });
  return record;
}

// ── InvestigationEvidenceRecord ─────────────────────────────────────────

/** Maximum length of an evidence record's summary/query string. */
export const INVESTIGATION_EVIDENCE_DETAIL_MAX_CHARS = 512;

/** Maximum length of an evidence record's persisted path. */
export const INVESTIGATION_EVIDENCE_PATH_MAX_CHARS = 1024;

/** Where a piece of investigation evidence came from. A closed vocabulary
 * of the product's actual read paths; `sourceId` names the thing within
 * it (the tool name, provider id, fetch host, or context stage). */
export type InvestigationEvidenceSource = "tool" | "provider" | "web" | "context";

function isInvestigationEvidenceSource(value: unknown): value is InvestigationEvidenceSource {
  return value === "tool" || value === "provider" || value === "web" || value === "context";
}

/** One entry in a run's evidence provenance ledger: WHAT was read, WHERE
 * it came from, the exact revision it was observed at, and a digest of
 * the sanitized content.
 *
 * This is the persistence foundation only — no resume, retry, or
 * verdict-authority semantics live here (#1872 owns surfacing it). What
 * the record guarantees:
 *
 *   - `evidenceId` is the caller-supplied idempotency identity (e.g.
 *     `<runId>:<seq>`), so a restart or retry replays the same entry
 *     without duplicating it, exactly like `UsageRecord.usageId`;
 *   - NO content: a sha256 digest of the sanitized bytes plus bounded
 *     single-line summaries, and the #1015 representation marker saying
 *     whether those bytes were committed source, sanitized source, or
 *     untrusted text;
 *   - the representation/redaction coupling the #1015 producers promise
 *     is enforced HERE rather than repaired later: `committed_source`
 *     claims zero redactions, `sanitized_source` claims at least one;
 *   - `path` is a repository-relative path claim, so the traversal and
 *     absolute-path grammar the checkout guard and negative-evidence
 *     rules enforce is enforced here too — a hostile read argument
 *     naming `/etc/passwd` or `../../secret` never becomes durable state
 *     dressed as a repository path;
 *   - the canonical encoding is scanned by the shared durable-content
 *     boundary (`containsSecretShapedContent` refuses rather than
 *     normalizes), no field may hold an unpaired surrogate the database
 *     would rewrite, and unknown fields are dropped on rebuild.
 *
 * Unlike a checkpoint, evidence deliberately carries NO TTL and is NOT
 * dropped when its run turns terminal: it is the durable account of what
 * the investigation read, which is most useful precisely after the run
 * ended (including an interrupted one). Removal is operator-requested
 * (`InvestigationEvidencePurgeFilter`), never automatic. There is also no
 * whole-record byte cap: a record is flat, so the per-field caps above
 * bound it absolutely — a cap no input could reach would only imply the
 * record has an unbounded surface it does not have.
 */
export interface InvestigationEvidenceRecord {
  readonly evidenceId: string;
  /** The run whose investigation produced this evidence. */
  readonly runId: string;
  readonly source: InvestigationEvidenceSource;
  /** The tool name / provider id / fetch host / stage name. */
  readonly sourceId: string;
  /** Repo-relative path the evidence is about; "" when it has no path. */
  readonly path: string;
  /** Sanitized single-line description of what was read; "" when none. */
  readonly query: string;
  /** The commit SHA the evidence observed; "" only when the source is
   * revision-independent. */
  readonly revision: string;
  /** sha256 hex digest of the sanitized content. */
  readonly contentDigest: string;
  /** The #1015 provenance marker for the digested content. */
  readonly representation: CheckpointEvidenceRepresentation;
  readonly redactionCount: number;
  /** Sanitized single-line summary of what the evidence established;
   * "" when none. */
  readonly summary: string;
  readonly recordedAtMs: number;
}

/** A URL carrying userinfo (`scheme://user:pass@host`). The shape a
 * credential hides in inside a field that is supposed to be a NAME. */
const URL_WITH_USER_INFO_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*@/;

/** An unpaired surrogate. PostgreSQL normalizes one to U+FFFD when it
 * stores the text, so a record containing one cannot round-trip exactly —
 * the same reason the numeric validators refuse an unsafe integer. */
const LONE_SURROGATE_PATTERN =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** A persisted repo-relative path or the `""` sentinel. The same grammar
 * `validRulePath` (evidence providers) and the checkout containment guard
 * enforce: no absolute path, no Windows drive prefix, no backslash, no
 * NUL, no control characters, no `.`/`..` segment. One trailing `/` is
 * the directory form. */
function repoPathOrEmpty(value: unknown, max: number): string | null {
  if (value === "") return "";
  if (!isBoundedString(value, max)) return null;
  if (value !== value.trim()) return null;
  if (CONTROL_CHAR_PATTERN.test(value)) return null;
  if (value.startsWith("/") || value.includes("\\")) return null;
  if (/^[A-Za-z]:/.test(value)) return null;
  const trimmed = value.endsWith("/") && value.length > 1 ? value.slice(0, -1) : value;
  if (trimmed === "") return null;
  for (const segment of trimmed.split("/")) {
    if (segment === "" || segment === "." || segment === "..") return null;
  }
  return value;
}

/** Validate an unknown value as an `InvestigationEvidenceRecord`; returns
 * a rebuilt, frozen record (extras dropped) or null when malformed. The
 * field bounds, the provenance coupling, and the whole-record
 * secret-shape boundary are enforced HERE, so every write path shares them
 * and none can persist past them. */
export function validateInvestigationEvidence(
  value: unknown,
): InvestigationEvidenceRecord | null {
  if (!isPlainObject(value)) return null;
  const evidenceId = identifier(value["evidenceId"], 256);
  if (evidenceId === null) return null;
  const runId = identifier(value["runId"], 128);
  if (runId === null) return null;
  const source = value["source"];
  if (!isInvestigationEvidenceSource(source)) return null;
  const sourceId = identifier(value["sourceId"], 128);
  if (sourceId === null) return null;
  // `sourceId` names a thing (a tool, a provider, a fetch host); a URL
  // carrying userinfo is the shape an operator's credential hides in, and
  // a name has no reason to contain one.
  if (URL_WITH_USER_INFO_PATTERN.test(sourceId)) return null;
  const path = repoPathOrEmpty(value["path"], INVESTIGATION_EVIDENCE_PATH_MAX_CHARS);
  if (path === null) return null;
  const query = optionalIdentifier(value["query"], INVESTIGATION_EVIDENCE_DETAIL_MAX_CHARS);
  if (query === null) return null;
  const revision = shaOrEmpty(value["revision"]);
  if (revision === null) return null;
  const contentDigest = value["contentDigest"];
  if (!isString(contentDigest) || !DIGEST_PATTERN.test(contentDigest)) return null;
  const representation = value["representation"];
  if (!isCheckpointEvidenceRepresentation(representation)) return null;
  const redactionCount = value["redactionCount"];
  if (!isSafeNonNegativeInteger(redactionCount)) return null;
  // The producers' coupling is a claim about provenance, so a record that
  // breaks it is a contradiction, not something to coerce: committed
  // bytes were not redacted, and bytes claiming to be sanitized had to
  // have something masked.
  if (representation === "committed_source" && redactionCount !== 0) return null;
  if (representation === "sanitized_source" && redactionCount === 0) return null;
  const summary = optionalIdentifier(value["summary"], INVESTIGATION_EVIDENCE_DETAIL_MAX_CHARS);
  if (summary === null) return null;
  const recordedAtMs = value["recordedAtMs"];
  if (!isSafeNonNegativeInteger(recordedAtMs)) return null;
  const record: InvestigationEvidenceRecord = Object.freeze({
    evidenceId,
    runId,
    source,
    sourceId,
    path,
    query,
    revision,
    contentDigest,
    representation,
    redactionCount,
    summary,
    recordedAtMs,
  });
  const encoded = JSON.stringify(record);
  if (containsSecretShapedContent(encoded)) return null;
  // PostgreSQL normalizes an unpaired surrogate to U+FFFD on store, so a
  // record carrying one would read back as a DIFFERENT record and turn an
  // identical replay into a spurious conflict. Checked per field: the
  // canonical encoding escapes a lone surrogate, so a scan of the
  // encoding alone would miss it.
  for (const field of Object.values(record)) {
    if (typeof field === "string" && LONE_SURROGATE_PATTERN.test(field)) return null;
  }
  return record;
}

/** How an operator asks for evidence removal (#1871): the exact run, or
 * everything recorded at or before a horizon. There is deliberately no
 * "everything" member — a caller must name WHICH work it is forgetting.
 * A horizon far enough forward is of course still a full sweep, because
 * that is literally what an age-based purge asks for. */
export type InvestigationEvidencePurgeFilter =
  | { readonly runId: string }
  | { readonly beforeMs: number };

/** Validate an unknown purge filter; returns a rebuilt frozen filter or
 * null. Fails closed on an object carrying neither selector (or both), so
 * a caller bug cannot silently widen a purge past what it named. */
export function validateInvestigationEvidencePurgeFilter(
  value: unknown,
): InvestigationEvidencePurgeFilter | null {
  if (!isPlainObject(value)) return null;
  const runId = value["runId"];
  const beforeMs = value["beforeMs"];
  if (runId !== undefined && beforeMs !== undefined) return null;
  if (runId !== undefined) {
    const validated = identifier(runId, 128);
    return validated === null ? null : { runId: validated };
  }
  if (beforeMs !== undefined) {
    if (!isSafeNonNegativeInteger(beforeMs)) return null;
    return { beforeMs };
  }
  return null;
}
