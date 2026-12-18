/** Immutable diff/manifest seam.
 *
 * Given a LOCAL repository directory and pinned base/head SHAs, resolve ONE
 * unambiguous merge base and derive the review diff plus the file manifest
 * from the same committed range. Reads come from the object database, never
 * the working tree, and nothing is fetched or checked out.
 *
 * Invariants:
 * - SHAs are exact (40 or 64 lowercase hex) and object-verified in the
 *   repository before any read; a supplied merge base is validated against
 *   the freshly computed one and never trusted because metadata said so.
 * - Only read-only subcommands run (`cat-file -t`, `merge-base --all`,
 *   `diff`); external-diff and textconv filters are disabled so no
 *   repository configuration can execute anything over the reviewed bytes,
 *   and the child env is the acquisition allowlist with global/system git
 *   config neutralized (`git-env.ts`) — no credentials ever ride in.
 * - `unavailable` and confirmed-empty are distinct results: an available
 *   empty diff PROVES an empty change for that range; a failed, refused, or
 *   over-bound read reports unavailable and must never be read as clean.
 * - Ambiguous merge bases (`merge-base --all` printing more than one) fail
 *   closed; a supplied candidate never rescues ambiguity.
 */

import { runProcess, type ProcessResult } from "../runtime/subprocess.js";
import { gitInvocationEnv } from "./git-env.js";

const EXACT_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SNAPSHOT_GIT_TIMEOUT_MS = 60_000;
const GIT_TERMINATE_GRACE_MS = 5_000;
/** Diff capture bound: over it the diff is `too_large`, never a truncated
 * text silently presented as the change. */
export const MAX_SNAPSHOT_DIFF_BYTES = 8_388_608;
/** Bound for each machine manifest read (`--raw -z`, `--numstat -z`). */
export const MAX_SNAPSHOT_LIST_BYTES = 1_048_576;
/** Bound for the merge-base candidate list (full SHAs only). */
const MAX_MERGE_BASE_OUTPUT_BYTES = 65_536;
/** #1994 large-snapshot recovery: per-file diff bound. One file's patch is
 * bounded independently of the whole-range bound; over it the read reports
 * `too_large`, never a truncated patch silently presented as the change. */
export const MAX_SNAPSHOT_FILE_DIFF_BYTES = 262_144;
export const MAX_SNAPSHOT_TEXT_BLOB_BYTES = 16 * 1024 * 1024;

/** The read-only diff subcommand shape shared by the whole-range and
 * per-file reads: external-diff and textconv filters off so no repository
 * configuration can execute anything over the reviewed bytes. */
const SNAPSHOT_DIFF_ARGS: readonly string[] = [
  "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-relative",
  "--find-renames", "--ignore-submodules=none",
];

export type ReviewSnapshotFailureCode =
  | "invalid_sha"
  | "commit_not_found"
  | "merge_base_unrelated"
  | "merge_base_ambiguous"
  | "merge_base_mismatch"
  | "git_failed";

/** Refusal of the snapshot as a whole: the range could not be anchored to
 * proven commits, so no evidence is returned at all (fail closed). */
export class ReviewSnapshotError extends Error {
  readonly code: ReviewSnapshotFailureCode;

  constructor(code: ReviewSnapshotFailureCode, message: string) {
    super(message);
    this.name = "ReviewSnapshotError";
    this.code = code;
  }
}

export type SnapshotUnavailableReason =
  | "too_large"
  | "read_failed"
  | "parse_failed"
  | "unmerged_path";

export type SnapshotEvidence<T> =
  | { readonly available: true; readonly value: T }
  | { readonly available: false; readonly reason: SnapshotUnavailableReason };

export type SnapshotFileStatus = "added" | "modified" | "deleted" | "renamed" | "copied" | "type_change";

export interface SnapshotFile {
  /** Destination path; for renames/copies the NEW name. */
  readonly filename: string;
  /** Source path for renames/copies, null otherwise. */
  readonly previousFilename: string | null;
  readonly status: SnapshotFileStatus;
  /** Line counts; null for binary files (git's `-` columns). */
  readonly additions: number | null;
  readonly deletions: number | null;
}

export interface ReviewSnapshotRequest {
  /** Local git repository directory (the controller-created workspace). */
  readonly workspacePath: string;
  /** Trusted-base commit SHA (exact). */
  readonly baseSha: string;
  /** Reviewed head commit SHA (exact). */
  readonly headSha: string;
  /** Supplied merge base; validated before use, never trusted on sight. */
  readonly mergeBaseSha?: string | undefined;
  readonly gitBinary?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface ReviewSnapshot {
  readonly headSha: string;
  readonly baseSha: string;
  /** The uniquely resolved, object-verified merge base the evidence range is
   * `mergeBaseSha → headSha`. */
  readonly mergeBaseSha: string;
  /** Available empty string = confirmed empty change for the range. */
  readonly diff: SnapshotEvidence<string>;
  /** Available empty list = confirmed empty change for the range. */
  readonly files: SnapshotEvidence<readonly SnapshotFile[]>;
}

function normalizeExactSha(raw: string, what: string): string {
  const value = raw.trim().toLowerCase();
  if (!EXACT_SHA_RE.test(value)) {
    throw new ReviewSnapshotError("invalid_sha", `${what} is not an exact commit SHA`);
  }
  return value;
}

async function runGit(
  gitBinary: string,
  cwd: string,
  args: readonly string[],
  label: string,
  maxOutputBytes: number,
  signal: AbortSignal | undefined,
): Promise<ProcessResult> {
  const handle = runProcess({
    file: gitBinary,
    args: [...args],
    cwd,
    env: gitInvocationEnv(process.env, {
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_NO_LAZY_FETCH: "1",
      GIT_LITERAL_PATHSPECS: "1",
    }),
    timeoutMs: SNAPSHOT_GIT_TIMEOUT_MS,
    ...(signal !== undefined ? { signal } : {}),
    maxOutputBytes,
    terminateGraceMs: GIT_TERMINATE_GRACE_MS,
  });
  // Diagnostics name the subcommand and outcome only — never argv content or
  // stderr — matching the acquisition-layer rule.
  return handle.result;
}

async function requireCommit(
  gitBinary: string,
  workspacePath: string,
  sha: string,
  kind: "base" | "head",
  signal: AbortSignal | undefined,
): Promise<void> {
  const result = await runGit(gitBinary, workspacePath, ["cat-file", "-t", sha], "cat-file", MAX_MERGE_BASE_OUTPUT_BYTES, signal);
  if (result.status !== "exited") {
    throw new ReviewSnapshotError("git_failed", `git cat-file: ${result.status}`);
  }
  if (result.exitCode !== 0 || result.stdoutTruncated || result.stdout.toString("utf8").trim() !== "commit") {
    throw new ReviewSnapshotError("commit_not_found", `${kind} commit ${sha} not present in the local repository`);
  }
}

/** Compute every best merge base; accept exactly one. A supplied value is
 * only honored after it equals the computed unique result. */
async function resolveMergeBase(
  gitBinary: string,
  workspacePath: string,
  baseSha: string,
  headSha: string,
  supplied: string | null,
  signal: AbortSignal | undefined,
): Promise<string> {
  const result = await runGit(gitBinary, workspacePath, ["merge-base", "--all", baseSha, headSha], "merge-base", MAX_MERGE_BASE_OUTPUT_BYTES, signal);
  if (result.status !== "exited") {
    throw new ReviewSnapshotError("git_failed", `git merge-base: ${result.status}`);
  }
  if (result.exitCode === 1) {
    throw new ReviewSnapshotError("merge_base_unrelated", "base and head have no common ancestor");
  }
  if (result.exitCode !== 0) {
    throw new ReviewSnapshotError("git_failed", `git merge-base: exited ${result.exitCode}`);
  }
  const candidates = result.stdout.toString("utf8").split("\n").filter((line) => line !== "");
  // A capped candidate list cannot prove uniqueness; malformed output cannot
  // be trusted either.
  if (result.stdoutTruncated || candidates.length === 0 || !candidates.every((sha) => EXACT_SHA_RE.test(sha))) {
    throw new ReviewSnapshotError("git_failed", "git merge-base: unusable output");
  }
  if (candidates.length > 1) {
    throw new ReviewSnapshotError("merge_base_ambiguous", "base and head have more than one merge base");
  }
  const unique = candidates[0]!;
  if (supplied !== null && supplied !== unique) {
    throw new ReviewSnapshotError("merge_base_mismatch", "supplied merge base does not match the computed merge base");
  }
  return unique;
}

const RAW_STATUS: Readonly<Record<string, SnapshotFileStatus>> = {
  A: "added",
  M: "modified",
  D: "deleted",
  R: "renamed",
  C: "copied",
  T: "type_change",
};

type Parsed<T> = { ok: true; value: T } | { ok: false; reason: SnapshotUnavailableReason };

function parseFail(reason: SnapshotUnavailableReason): Parsed<never> {
  return { ok: false, reason };
}

function renameKey(source: string, destination: string): string {
  return `${source}\u0000${destination}`;
}

/** `git diff --raw -z` records: `:old new osha nsha STATUS\0path\0` with a
 * second NUL-separated path for rename/copy statuses. */
function parseRawRecords(stdout: Buffer): Parsed<Array<{ key: string; file: Omit<SnapshotFile, "additions" | "deletions"> }>> {
  const tokens = stdout.toString("utf8").split("\0");
  if (tokens.length > 0 && tokens[tokens.length - 1] === "") tokens.pop();
  const entries: Array<{ key: string; file: Omit<SnapshotFile, "additions" | "deletions"> }> = [];
  let i = 0;
  while (i < tokens.length) {
    const header = tokens[i]!;
    if (!header.startsWith(":")) return parseFail("parse_failed");
    const fields = header.slice(1).split(" ");
    if (fields.length !== 5 || fields[4] === undefined || fields[4] === "") return parseFail("parse_failed");
    const status = fields[4]![0]!;
    const mapped = RAW_STATUS[status];
    if (mapped === undefined) return parseFail(status === "U" ? "unmerged_path" : "parse_failed");
    if (status === "R" || status === "C") {
      const source = tokens[i + 1];
      const destination = tokens[i + 2];
      if (source === undefined || destination === undefined) return parseFail("parse_failed");
      entries.push({ key: renameKey(source, destination), file: { filename: destination, previousFilename: source, status: mapped } });
      i += 3;
    } else {
      const path = tokens[i + 1];
      if (path === undefined) return parseFail("parse_failed");
      entries.push({ key: path, file: { filename: path, previousFilename: null, status: mapped } });
      i += 2;
    }
  }
  return { ok: true, value: entries };
}

/** `git diff --numstat -z` records: `added\tdeleted\tpath\0`; rename/copy
 * records carry an empty third field followed by the source and destination
 * paths as separate NUL-terminated tokens. */
function parseNumstatCounts(stdout: Buffer): Parsed<Map<string, { additions: number | null; deletions: number | null }>> {
  const tokens = stdout.toString("utf8").split("\0");
  if (tokens.length > 0 && tokens[tokens.length - 1] === "") tokens.pop();
  const counts = new Map<string, { additions: number | null; deletions: number | null }>();
  let i = 0;
  while (i < tokens.length) {
    const record = tokens[i]!;
    const first = record.indexOf("\t");
    const second = first === -1 ? -1 : record.indexOf("\t", first + 1);
    if (first === -1 || second === -1) return parseFail("parse_failed");
    const added = record.slice(0, first);
    const deleted = record.slice(first + 1, second);
    const rest = record.slice(second + 1);
    const cell = (value: string): number | null => (/^\d+$/.test(value) ? Number(value) : value === "-" ? null : Number.NaN);
    const additions = cell(added);
    const deletions = cell(deleted);
    if (Number.isNaN(additions) || Number.isNaN(deletions)) return parseFail("parse_failed");
    if (rest === "") {
      const source = tokens[i + 1];
      const destination = tokens[i + 2];
      if (source === undefined || destination === undefined) return parseFail("parse_failed");
      counts.set(renameKey(source, destination), { additions, deletions });
      i += 3;
    } else {
      counts.set(rest, { additions, deletions });
      i += 1;
    }
  }
  return { ok: true, value: counts };
}

/** Derive the review diff and manifest for one committed range from the
 * local object database. Throws `ReviewSnapshotError` when the range cannot
 * be anchored to proven, unambiguous commits; per-item read degradation is
 * reported through the `unavailable` arms. */
export async function readReviewSnapshot(request: ReviewSnapshotRequest): Promise<ReviewSnapshot> {
  const gitBinary = request.gitBinary ?? "git";
  const signal = request.signal;
  const baseSha = normalizeExactSha(request.baseSha, "baseSha");
  const headSha = normalizeExactSha(request.headSha, "headSha");
  const supplied =
    request.mergeBaseSha === undefined || request.mergeBaseSha === ""
      ? null
      : normalizeExactSha(request.mergeBaseSha, "mergeBaseSha");

  await requireCommit(gitBinary, request.workspacePath, headSha, "head", signal);
  await requireCommit(gitBinary, request.workspacePath, baseSha, "base", signal);
  if (supplied !== null) {
    // Existence check before the cheap equality rule: a supplied SHA that is
    // not even an object here must not be "validated" against nothing.
    await requireCommit(gitBinary, request.workspacePath, supplied, "base", signal);
  }
  const mergeBaseSha = await resolveMergeBase(gitBinary, request.workspacePath, baseSha, headSha, supplied, signal);

  const range = [mergeBaseSha, headSha] as const;
  const [diffResult, rawResult, numstatResult] = await Promise.all([
    runGit(gitBinary, request.workspacePath, [...SNAPSHOT_DIFF_ARGS, "--patch", ...range, "--"], "diff", MAX_SNAPSHOT_DIFF_BYTES, signal),
    runGit(gitBinary, request.workspacePath, [...SNAPSHOT_DIFF_ARGS, "--raw", "-z", ...range, "--"], "diff raw", MAX_SNAPSHOT_LIST_BYTES, signal),
    runGit(gitBinary, request.workspacePath, [...SNAPSHOT_DIFF_ARGS, "--numstat", "-z", ...range, "--"], "diff numstat", MAX_SNAPSHOT_LIST_BYTES, signal),
  ]);

  let diff: SnapshotEvidence<string>;
  if (diffResult.status !== "exited" || diffResult.exitCode !== 0) {
    diff = { available: false, reason: "read_failed" };
  } else if (diffResult.stdoutTruncated) {
    diff = { available: false, reason: "too_large" };
  } else {
    diff = { available: true, value: diffResult.stdout.toString("utf8") };
  }

  let files: SnapshotEvidence<readonly SnapshotFile[]>;
  if (rawResult.status !== "exited" || rawResult.exitCode !== 0 || numstatResult.status !== "exited" || numstatResult.exitCode !== 0) {
    files = { available: false, reason: "read_failed" };
  } else if (rawResult.stdoutTruncated || numstatResult.stdoutTruncated) {
    files = { available: false, reason: "too_large" };
  } else {
    const raw = parseRawRecords(rawResult.stdout);
    const numstat = parseNumstatCounts(numstatResult.stdout);
    if (!raw.ok) {
      files = { available: false, reason: raw.reason };
    } else if (!numstat.ok) {
      files = { available: false, reason: numstat.reason };
    } else {
      // Raw is the status authority; numstat only decorates counts. A raw
      // entry missing from numstat yields null counts rather than a guess.
      files = {
        available: true,
        value: raw.value.map((entry) => {
          const counts = numstat.value.get(entry.key);
          return { ...entry.file, additions: counts?.additions ?? null, deletions: counts?.deletions ?? null };
        }),
      };
    }
  }

  return { headSha, baseSha, mergeBaseSha, diff, files };
}

/** #1994 large-snapshot recovery: the bounded per-file diff of one verified
 * range, read from the same object database with the same security envelope
 * as `readReviewSnapshot` (read-only subcommands, allowlisted child env, no
 * working-tree read). Callers pass the snapshot's resolved, object-verified
 * `mergeBaseSha`/`headSha`; `filename` must be a literal inventory entry —
 * a dash prefix or a `..` segment is refused before git runs, so the name
 * can never become an argument. `unavailable` stays distinct from
 * confirmed-empty: an available empty diff proves that path did not change
 * over the range; `too_large` means the single-file patch exceeded
 * `maxBytes` and must never be read as the whole change for that path. */
export async function readFileDiff(
  workspacePath: string,
  baseSha: string,
  headSha: string,
  filename: string,
  options: { gitBinary?: string; maxBytes?: number; signal?: AbortSignal } = {},
): Promise<SnapshotEvidence<string>> {
  const gitBinary = options.gitBinary ?? "git";
  const maxBytes = options.maxBytes ?? MAX_SNAPSHOT_FILE_DIFF_BYTES;
  if (filename === "" || filename.startsWith("-") || filename.split("/").includes("..")) {
    return { available: false, reason: "read_failed" };
  }
  try {
    const result = await runGit(
      gitBinary,
      workspacePath,
      [...SNAPSHOT_DIFF_ARGS, "--patch", baseSha, headSha, "--", filename],
      "file diff",
      maxBytes,
      options.signal,
    );
    if (result.status !== "exited" || result.exitCode !== 0) {
      return { available: false, reason: "read_failed" };
    }
    if (result.stdoutTruncated) {
      return { available: false, reason: "too_large" };
    }
    return { available: true, value: result.stdout.toString("utf8") };
  } catch {
    return { available: false, reason: "read_failed" };
  }
}

/** Window bound for the tool-served per-file diff: one windowed read captures
 * the FIRST `windowBytes` bytes of the patch, and byte-window continuation
 * pages within that range. Past the bound the read reports the known lower
 * bound plus the bound — never an estimated size. The bound matches the
 * whole-range snapshot capture bound so no single tool read can outgrow the
 * evidence surface it serves. */
export const MAX_CHANGED_FILE_WINDOW_BYTES = 8_388_608;

export interface FileDiffWindowCapture {
  readonly ok: true;
  /** The first `windowBytes` bytes of the patch as a raw buffer. When
   * `captureTruncated` is true this is a PREFIX of the patch, not the whole
   * change — callers must never present it as complete. */
  readonly captured: Buffer;
  /** Exact total patch byte count, present only when the capture is
   * complete (not truncated). */
  readonly exactTotalBytes: number | null;
  /** When the capture is truncated, the total EXCEEDS this value: the
   * capture bound plus one byte is the known lower bound. */
  readonly lowerBoundBytes: number | null;
  readonly captureTruncated: boolean;
}

/** #1994 review correction: the windowed per-file diff read. Same security
 * envelope as `readFileDiff` (read-only subcommands, allowlisted child env,
 * object-verified range, literal pathspec refusal before git runs), but the
 * capture stops at `windowBytes` and the truncated prefix is RETURNED instead
 * of refused — continuation paging serves windows inside the capture, so a
 * single file larger than the per-file excerpt bound is never categorically
 * unavailable. Over the window bound the caller reports lower bound + bound. */
export async function readFileDiffWindow(
  workspacePath: string,
  baseSha: string,
  headSha: string,
  filename: string,
  options: { windowBytes?: number; previousFilename?: string; gitBinary?: string; signal?: AbortSignal } = {},
): Promise<FileDiffWindowCapture | { ok: false; reason: "invalid_path" | "read_failed" }> {
  const windowBytes = options.windowBytes ?? MAX_CHANGED_FILE_WINDOW_BYTES;
  if (filename === "" || filename.startsWith("-") || filename.split("/").includes("..")) {
    return { ok: false, reason: "invalid_path" };
  }
  try {
    const result = await runGit(
      options.gitBinary ?? "git",
      workspacePath,
      [...SNAPSHOT_DIFF_ARGS, "--patch", baseSha, headSha, "--", filename, ...(options.previousFilename ? [options.previousFilename] : [])],
      "file diff window",
      windowBytes,
      options.signal,
    );
    if (result.status !== "exited" || result.exitCode !== 0) {
      return { ok: false, reason: "read_failed" };
    }
    if (result.stdoutTruncated) {
      return {
        ok: true,
        captured: result.stdout,
        exactTotalBytes: null,
        lowerBoundBytes: windowBytes + 1,
        captureTruncated: true,
      };
    }
    return {
      ok: true,
      captured: result.stdout,
      exactTotalBytes: result.stdout.length,
      lowerBoundBytes: null,
      captureTruncated: false,
    };
  } catch {
    return { ok: false, reason: "read_failed" };
  }
}

/** Snap a byte offset to a UTF-8 sequence boundary: an offset landing inside
 * a multi-byte sequence snaps BACK to the sequence's leading byte, so a
 * window never starts with a continuation fragment. */
export function utf8SequenceStart(buffer: Buffer, offset: number): number {
  if (offset <= 0) return 0;
  if (offset >= buffer.length) return buffer.length;
  let start = offset;
  // Walk back at most 3 bytes (the longest UTF-8 sequence lead-in).
  while (start > 0 && start > offset - 4 && (buffer[start]! & 0xc0) === 0x80) start -= 1;
  return start;
}

export async function readSnapshotTextBlob(
  workspacePath: string,
  revision: string,
  filename: string,
  options: { signal?: AbortSignal },
): Promise<{ ok: true; text: string } | { ok: false; reason: "unavailable" | "too_large" | "not_text" }> {
  if (!EXACT_SHA_RE.test(revision) || !filename || filename.split("/").includes("..")) {
    return { ok: false, reason: "unavailable" };
  }
  const tree = await runGit("git", workspacePath, ["ls-tree", "-z", "--full-tree", revision, "--", filename], "blob entry", 8192, options.signal);
  const record = /^100(?:644|755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t([^\0]+)\0$/.exec(tree.stdout.toString("utf8"));
  if (tree.status !== "exited" || tree.exitCode !== 0 || tree.stdoutTruncated || !record || record[2] !== filename) {
    return { ok: false, reason: "unavailable" };
  }
  const result = await runGit("git", workspacePath, ["cat-file", "blob", record[1]!], "text blob", MAX_SNAPSHOT_TEXT_BLOB_BYTES, options.signal);
  if (result.status !== "exited" || result.exitCode !== 0) return { ok: false, reason: "unavailable" };
  if (result.stdoutTruncated) return { ok: false, reason: "too_large" };
  const text = result.stdout.toString("utf8");
  if (text.includes("\0") || !result.stdout.equals(Buffer.from(text, "utf8"))) return { ok: false, reason: "not_text" };
  return { ok: true, text };
}
