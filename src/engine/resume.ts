/** Engine-side review-checkpoint resume (#1855).

 * The policy seam between the completed native-loop state and the durable
 * `ReviewCheckpointRecord` (#1854): it captures finished IMMUTABLE reads at
 * safe completed-turn boundaries, plans a compatible resume of the SAME
 * exact head/base under the SAME effective config, and rebuilds a replay
 * turn whose content is re-derived from the repository and verified against
 * the persisted digest — a resume re-earns trust from digest + revision,
 * never from persisted prose, and never replays a read it cannot verify.

 * Nothing here talks to a store or a file: the host (the controller worker
 * runner) owns transport, and the loop driver stays I/O-free. With no
 * checkpoint context wired (every standalone Action run), no function in
 * this module runs and the review behaves exactly as before.
 */

import { createHash } from "node:crypto";
import { pyDumpsSorted, type ToolCallRecord } from "../model/conversation.js";
import {
  CHECKPOINT_DETAIL_MAX_CHARS,
  CHECKPOINT_MAX_ENCODED_BYTES,
  CHECKPOINT_MAX_TTL_MS,
  CHECKPOINT_PATH_MAX_CHARS,
  checkpointIdentityMatches,
  sanitizeCheckpointLine,
  validateReviewCheckpoint,
  type CheckpointEvidenceRepresentation,
  type CheckpointLead,
  type CheckpointReadEvidence,
  type ReviewCheckpointRecord,
} from "../state/index.js";

/** The engine-schema fingerprint a checkpoint binds (#1854 read-side half).
 * A resume may only trust a checkpoint written by an engine whose loop
 * transcript shape, ledger mapping, and replay synthesis are identical to
 * this build's — that whole contract is what this digest names. Bump the
 * seed (and land a forward-only story like `CHECKPOINT_SCHEMA_VERSION`)
 * whenever a resumed transcript would no longer be equivalent. */
export const ENGINE_CHECKPOINT_FINGERPRINT = "73c896be8b7daab8";

/** The tools whose successful results are revision-pinned, deterministic
 * re-derivable reads — the only calls a checkpoint may ever claim as a
 * completed read. `gh_api`/`web_fetch`/`web_search`/`run_command`/
 * `read_skill`/`git_log`/`find_files`/`list_tree` are NOT replayable here:
 * mutable, side-effecting, or unprovenanced, so they are never cached
 * evidence and a resume simply re-asks for them. */
const REPLAYABLE_READ_TOOLS: ReadonlySet<string> = new Set([
  "read_file",
  "git_grep",
  "git_blame",
  "repo_contents",
]);

/** The ledger representations a completed read may claim: committed or
 * sanitized repository content only (`untrusted_text` never qualifies). */
const REPLAYABLE_REPRESENTATIONS: ReadonlySet<CheckpointEvidenceRepresentation> = new Set([
  "committed_source",
  "sanitized_source",
]);

/** Trusted current-run state a resume must re-assert before trusting a
 * read checkpoint: the exact scope plus both fingerprints (the store read
 * is scope-keyed; fingerprints can move without either SHA moving). */
export interface ResumeRunContext {
  readonly platform: "github" | "forgejo" | "gitlab";
  readonly installationId: string;
  readonly repoFullName: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly configFingerprint: string;
  readonly engineFingerprint: string;
}

/** Everything the producer needs beyond `ResumeRunContext` to stamp a
 * record whose identity the #1854 write fence will accept. The lease owner
 * is the authority whose live run lease fences the write (the controller
 * daemon's instance id on the mediated path). */
export interface CheckpointProducerContext extends ResumeRunContext {
  readonly jobId: string;
  readonly runId: string;
  readonly attempt: number;
  readonly leaseOwner: string;
  readonly route: string;
  readonly model: string;
  readonly wire: "chat-completions" | "messages";
  /** Requested lifetime; clamped to `CHECKPOINT_MAX_TTL_MS` and required
   * positive (an endless checkpoint is not an option the schema offers). */
  readonly ttlMs: number;
}

function fingerprintIdentifier(value: string, fallback: string, max: number): string {
  // Route/model names are free-form config; the record schema refuses
  // control chars and padding, so fold anything hostile to the fallback.
  const trimmed = sanitizeCheckpointLine(value, max);
  return trimmed === "" ? fallback : trimmed;
}

/** sha256 over the canonical serialization of one executor result dict.
 * The same executor, revision, and args serialize identically, so a resume
 * verifies content by re-deriving this digest — the ledger never stores the
 * content itself. Returns null for an unserializable value (never a
 * guessed digest). */
export function digestCheckpointResultPayload(dict: unknown): string | null {
  let text: string;
  try {
    text = JSON.stringify(dict);
  } catch {
    return null;
  }
  if (typeof text !== "string") return null;
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** One executed call's ledger disposition at the turn boundary.
 * - `replayable`: a completed immutable read, recorded as evidence.
 * - `skip`: a call that can never be replayed evidence (mutable tool,
 *   failed status) — it simply does not appear in the ledger.
 * - `cut`: a revision-pinned read whose exact call CANNOT be faithfully
 *   reconstructed (args do not survive the sanitizer round trip) or whose
 *   result cannot be digested — the ledger must end at this point, because
 *   a resume that silently lacked this entry could not distinguish "never
 *   read" from "read, unrecordable". */
export type TurnCallCapture =
  | { readonly kind: "skip" }
  | { readonly kind: "replayable"; readonly evidence: CheckpointReadEvidence }
  | { readonly kind: "cut" };

export function captureCompletedRead(
  tool: string,
  args: Record<string, unknown>,
  result: Record<string, unknown>,
): TurnCallCapture {
  if (!REPLAYABLE_READ_TOOLS.has(tool)) return { kind: "skip" };
  if (result["status"] !== "ok") return { kind: "skip" };
  const provenance = result["provenance"] as
    | { representation?: unknown; redactionCount?: unknown; revision?: unknown }
    | undefined;
  if (
    provenance === undefined
    || typeof provenance.representation !== "string"
    || !REPLAYABLE_REPRESENTATIONS.has(provenance.representation as CheckpointEvidenceRepresentation)
  ) {
    // A replayable tool whose result lost (or never carried) bound
    // provenance is not vouched content — cut rather than skip, so the
    // ledger can never claim a read it cannot re-derive.
    return { kind: "cut" };
  }
  let argsJson: string;
  try {
    argsJson = pyDumpsSorted(args);
  } catch {
    return { kind: "cut" };
  }
  // The durable `query` IS the replay's argument source: it must be the
  // exact canonical args after sanitization (mask-before-truncate can
  // redact a secret-shaped pattern; the cap can bite) — anything less and
  // the call is unreconstructable, so the ledger ends here.
  if (argsJson.length > CHECKPOINT_DETAIL_MAX_CHARS) return { kind: "cut" };
  if (sanitizeCheckpointLine(argsJson) !== argsJson) return { kind: "cut" };
  const digest = digestCheckpointResultPayload(result);
  if (digest === null) return { kind: "cut" };
  const rawPath = args["path"];
  const path = typeof rawPath === "string" ? sanitizeCheckpointLine(rawPath, CHECKPOINT_PATH_MAX_CHARS) : "";
  const revision = typeof provenance.revision === "string" ? provenance.revision : "";
  const redactionCount =
    typeof provenance.redactionCount === "number" && Number.isSafeInteger(provenance.redactionCount)
      ? Math.max(0, provenance.redactionCount)
      : 0;
  const evidence: CheckpointReadEvidence = {
    tool,
    path,
    query: argsJson,
    revision,
    contentDigest: digest,
    representation: provenance.representation as CheckpointEvidenceRepresentation,
    redactionCount,
    summary: sanitizeCheckpointLine(path === "" ? tool : `${tool} ${path}`),
  };
  return { kind: "replayable", evidence };
}

/** The loop state one completed turn boundary exposes to the checkpoint
 * producer: cumulative executed calls (in call order) and the honest
 * consumed/total counters of the CURRENT budgets. */
export interface LoopTurnSnapshot {
  readonly rounds: number;
  readonly toolCallsConsumed: number;
  readonly maxToolCalls: number;
  readonly maxRounds: number;
  readonly executed: ReadonlyArray<{
    tool: string;
    args: Record<string, unknown>;
    result: Record<string, unknown>;
  }>;
}

/** One monotonic checkpoint write at a completed-turn boundary: fold the
 * loop snapshot into a validated record (sequence +1 over `previous`,
 * creation time carried, TTL clamped into the schema's bounded window).
 * The ledger is the ordered captures cut at the first `cut`. Over-size
 * records shed their OLDEST entries (the schema's keep-the-newest rule)
 * and finally return null rather than a truncated-budget record — budgets
 * are never allowed to be the field that silently overshoots. */
export function captureLoopCheckpoint(
  ctx: CheckpointProducerContext,
  snapshot: LoopTurnSnapshot,
  outstandingLeads: readonly CheckpointLead[],
  previous: ReviewCheckpointRecord | null,
  nowMs: number,
): ReviewCheckpointRecord | null {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) return null;
  const completedReads: CheckpointReadEvidence[] = [];
  for (const call of snapshot.executed) {
    const capture = captureCompletedRead(call.tool, call.args, call.result);
    if (capture.kind === "cut") break;
    if (capture.kind === "replayable") completedReads.push(capture.evidence);
  }
  const ttlMs = Math.max(1, Math.min(Math.floor(ctx.ttlMs), CHECKPOINT_MAX_TTL_MS));
  const createdAtMs = previous !== null ? previous.createdAtMs : nowMs;
  const sequence = previous !== null ? previous.sequence + 1 : 1;
  const expiresAtMs = createdAtMs + ttlMs;
  let reads = completedReads;
  for (;;) {
    const candidate = validateReviewCheckpoint({
      schemaVersion: 1,
      identity: {
        platform: ctx.platform,
        installationId: ctx.installationId,
        repoFullName: ctx.repoFullName,
        prNumber: ctx.prNumber,
        headSha: ctx.headSha,
        baseSha: ctx.baseSha,
        configFingerprint: ctx.configFingerprint,
        engineFingerprint: ctx.engineFingerprint,
        jobId: ctx.jobId,
        runId: ctx.runId,
        attempt: ctx.attempt,
        leaseOwner: ctx.leaseOwner,
      },
      route: {
        route: fingerprintIdentifier(ctx.route, "review", 128),
        model: fingerprintIdentifier(ctx.model, "unknown", 128),
        wire: ctx.wire,
      },
      budgets: {
        modelCallsConsumed: snapshot.rounds,
        modelCallsRemaining: Math.max(0, snapshot.maxRounds - snapshot.rounds),
        toolCallsConsumed: snapshot.toolCallsConsumed,
        toolCallsRemaining: Math.max(0, snapshot.maxToolCalls - snapshot.toolCallsConsumed),
      },
      completedReads: reads,
      outstandingLeads,
      sequence,
      createdAtMs,
      updatedAtMs: nowMs,
      expiresAtMs,
    });
    if (candidate === null) {
      if (reads.length === 0) return null;
      reads = reads.slice(1);
      continue;
    }
    if (Buffer.byteLength(JSON.stringify(candidate), "utf8") <= CHECKPOINT_MAX_ENCODED_BYTES) {
      return candidate;
    }
    if (reads.length === 0) return null;
    reads = reads.slice(1);
  }
}

/** Why a read checkpoint was not adopted for resume. Closed set (the
 * diagnostic vocabulary; `absent` is simply "no checkpoint exists"). */
export type ResumeInvalidationReason =
  | "identity_mismatch"
  | "expired"
  | "foreign_job";

export type ResumeDecision =
  | { readonly mode: "resume" }
  | { readonly mode: "invalidated"; readonly reason: ResumeInvalidationReason };

/** The read-side assertion: only an exact-identity, unexpired checkpoint of
 * THIS job's scope+fingerprints may be resumed. A different attempt within
 * the SAME job is the intended path (that is what a retry is); a checkpoint
 * from any other job is refused even if its scope happens to match. */
export function planResume(
  record: ReviewCheckpointRecord,
  current: ResumeRunContext & { readonly jobId: string },
  nowMs: number,
): ResumeDecision {
  if (record.identity.jobId !== current.jobId) return { mode: "invalidated", reason: "foreign_job" };
  if (!checkpointIdentityMatches(record, current)) {
    return { mode: "invalidated", reason: "identity_mismatch" };
  }
  if (record.expiresAtMs <= nowMs) return { mode: "invalidated", reason: "expired" };
  return { mode: "resume" };
}

/** One synthesized replay turn: assistant tool calls in ledger order with
 * the re-derived result dicts. `arguments` carries the exact canonical
 * args JSON recorded in `query`. */
export interface CheckpointReplayTurn {
  readonly calls: ToolCallRecord[];
  readonly results: ReadonlyArray<Record<string, unknown>>;
}

export type ReplayStopReason = "" | "bad_args" | "refetch_failed" | "digest_mismatch";

export interface ReplayPlan {
  readonly turn: CheckpointReplayTurn;
  readonly savedReads: number;
  /** Why replay stopped early; "" when the whole ledger replayed. */
  readonly stoppedReason: ReplayStopReason;
  /** Index of the entry where replay stopped; -1 when it did not. */
  readonly stoppedAtIndex: number;
}

/** Re-derive the ledger's reads NOW from the repository and verify every
 * one against its digest. Replay stops at the FIRST entry that cannot be
 * re-read identically (content moved, ref vanished, args unparseable):
 * everything verified up to that point is sound evidence to place into the
 * conversation; everything after it is not trusted. The caller executes
 * the fetches with its own bounded, read-only executor. */
export async function buildReplayPlan(
  record: ReviewCheckpointRecord,
  execute: (tool: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>,
): Promise<ReplayPlan> {
  const calls: ToolCallRecord[] = [];
  const results: Record<string, unknown>[] = [];
  let stoppedReason: ReplayStopReason = "";
  let stoppedAtIndex = -1;
  for (let index = 0; index < record.completedReads.length; index++) {
    const entry = record.completedReads[index]!;
    let args: unknown;
    try {
      args = entry.query === "" ? {} : JSON.parse(entry.query);
    } catch {
      stoppedReason = "bad_args";
      stoppedAtIndex = index;
      break;
    }
    if (args === null || typeof args !== "object" || Array.isArray(args)) {
      stoppedReason = "bad_args";
      stoppedAtIndex = index;
      break;
    }
    let refetched: Record<string, unknown>;
    try {
      refetched = await execute(entry.tool, args as Record<string, unknown>);
    } catch {
      stoppedReason = "refetch_failed";
      stoppedAtIndex = index;
      break;
    }
    if (refetched["status"] !== "ok") {
      stoppedReason = "refetch_failed";
      stoppedAtIndex = index;
      break;
    }
    const digest = digestCheckpointResultPayload(refetched);
    if (digest === null || digest !== entry.contentDigest) {
      stoppedReason = "digest_mismatch";
      stoppedAtIndex = index;
      break;
    }
    calls.push({ id: `resume-${calls.length + 1}`, name: entry.tool, arguments: entry.query });
    results.push(refetched);
  }
  return {
    turn: { calls, results },
    savedReads: results.length,
    stoppedReason,
    stoppedAtIndex,
  };
}
