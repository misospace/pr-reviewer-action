/** The checkpoint codec (#1854).
 *
 * The versioned encode/decode boundary for `ReviewCheckpointRecord`:
 * durable bytes are ALWAYS the canonical JSON encoding of a rebuilt,
 * validated record, and decoding fails closed (a checkpoint this build
 * cannot name is a missing checkpoint — the safe fresh-review path —
 * never a partially understood one).
 *
 * Sanitization is refuse-don't-rewrite (the #736 publication boundary):
 * the validator rejects content the shared content sanitizer would have
 * masked rather than silently rewriting producer text. The producer-side
 * helper `sanitizeCheckpointLine` applies the SAME shared maskers so a
 * well-behaved writer converges on accepted input by construction, and
 * `assertFreshCheckpoint` pins the write-time clock rule the store
 * fence cannot re-derive from the record alone.
 */

import { redactText } from "../context/redact.js";
import {
  CHECKPOINT_DETAIL_MAX_CHARS,
  CHECKPOINT_MAX_ENCODED_BYTES,
  validateCheckpointScope,
  validateReviewCheckpoint,
  type CheckpointIdentity,
  type CheckpointScope,
  type ReviewCheckpointRecord,
} from "./types.js";

/** Canonical durable encoding of a validated checkpoint record. Re-
 * validates through the one validator (a caller cannot smuggle an
 * unvalidated object into durable bytes), then serializes the REBUILT
 * record, so the output is canonical for a fixed schema and byte-stable
 * across a decode/encode round trip. Throws RangeError on a malformed
 * record (programmer error, like `newRunRecord`). */
export function encodeReviewCheckpoint(record: ReviewCheckpointRecord): string {
  const validated = validateReviewCheckpoint(record);
  if (validated === null) {
    throw new RangeError("encodeReviewCheckpoint: record failed validation");
  }
  return JSON.stringify(validated);
}

/** Decode durable bytes into a validated record, or null when they are
 * not a checkpoint this build accepts: non-string input, an encoding
 * over the byte cap (refused BEFORE parsing), non-JSON bytes, a foreign
 * schema version, or content the record validator refuses. A null here
 * is the "invalidate and run fresh" signal, never a partial adoption. */
export function decodeReviewCheckpoint(text: unknown): ReviewCheckpointRecord | null {
  if (typeof text !== "string") return null;
  if (Buffer.byteLength(text, "utf8") > CHECKPOINT_MAX_ENCODED_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return validateReviewCheckpoint(parsed);
}

/** The exact-match storage key of one scope. The key INCLUDES the exact
 * head and base, so a lookup for any other pair cannot return this
 * checkpoint — cross-head/cross-base reuse is structurally impossible
 * at the store seam, not a policy a caller must remember. The key does
 * NOT carry the config/engine fingerprints: a reader asserts those
 * against the read record with `checkpointIdentityMatches`. */
export function checkpointScopeKey(scope: CheckpointScope): string {
  const validated = validateCheckpointScope(scope);
  if (validated === null) {
    throw new RangeError("checkpointScopeKey: malformed checkpoint scope");
  }
  return `${validated.platform}/${validated.installationId}/${validated.repoFullName}#${validated.prNumber}@${validated.headSha}/${validated.baseSha}`;
}

/** The lookup scope one checkpoint identity claims. */
export function checkpointScopeOf(identity: CheckpointIdentity): CheckpointScope {
  const validated = validateCheckpointScope(identity);
  if (validated === null) {
    throw new RangeError("checkpointScopeOf: malformed checkpoint identity");
  }
  return validated;
}

/** What a resume must re-assert before trusting a read checkpoint. The
 * scope key binds forge/repo/PR and the exact head/base structurally,
 * but the effective config and engine-schema fingerprints can change
 * WITHOUT either SHA moving, so the store read stays scope-keyed and
 * the consumer asserts identity field-for-field here (the write fence
 * already refuses writers whose config claim drifts from the live run;
 * this is the read-side half of the same rule). A malformed `expected`
 * matches nothing. */
export function checkpointIdentityMatches(
  record: ReviewCheckpointRecord,
  expected: CheckpointScope &
    Pick<CheckpointIdentity, "configFingerprint" | "engineFingerprint">,
): boolean {
  const scope = validateCheckpointScope(expected);
  if (scope === null) return false;
  const identity = record.identity;
  return (
    identity.platform === scope.platform &&
    identity.installationId === scope.installationId &&
    identity.repoFullName === scope.repoFullName &&
    identity.prNumber === scope.prNumber &&
    identity.headSha === scope.headSha &&
    identity.baseSha === scope.baseSha &&
    identity.configFingerprint === expected.configFingerprint &&
    identity.engineFingerprint === expected.engineFingerprint
  );
}

/** Fold arbitrary text into the bounded, single-line, sanitizer-fixed
 * shape the checkpoint schema accepts: C0/DEL runs collapse to spaces
 * (a persisted field is control-char-free), THEN the shared content
 * maskers run (mask-before-truncate, so a credential split across the
 * cap is never partially kept), then trim and cap to `maxChars`. This
 * is the producer-side convenience; the validator still REFUSES (never
 * re-sanitizes) whatever reaches it, so a writer that skips this helper
 * fails closed instead of storing raw text. */
export function sanitizeCheckpointLine(
  text: string,
  maxChars = CHECKPOINT_DETAIL_MAX_CHARS,
): string {
  const folded = text.replace(/[\u0000-\u001f\u007f]+/g, " ");
  const redacted = redactText(folded);
  const trimmed = redacted.trim();
  if (trimmed.length <= maxChars) return trimmed;
  // Cap in UTF-16 units, the same counting the schema's string bounds
  // use (a code-point cap lets astral characters overshoot); drop a
  // trailing high surrogate so no pair is ever split.
  const lead = trimmed.charCodeAt(maxChars - 1);
  const end = lead >= 0xd800 && lead <= 0xdbff ? maxChars - 1 : maxChars;
  return trimmed.slice(0, end);
}

/** Write-time clock rule a store fence checks alongside the lease fence
 * (the record itself cannot know "now"): a checkpoint whose expiry has
 * already passed is never (re)written. Throws RangeError on an expired
 * record or a non-finite `nowMs`. */
export function assertFreshCheckpoint(record: ReviewCheckpointRecord, nowMs: number): void {
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) {
    throw new RangeError(`put-checkpoint: nowMs must be finite, got ${String(nowMs)}`);
  }
  if (record.expiresAtMs <= nowMs) {
    throw new RangeError(
      `put-checkpoint: checkpoint expires at ${record.expiresAtMs} which is not after now (${nowMs})`,
    );
  }
}
