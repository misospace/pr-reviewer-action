/** Pinned-head blob evidence index (signoff runtime).
 *
 * Citation grounding binds to the reviewed head's COMMITTED objects —
 * never the working tree, which can be dirty, sit at a merge ref, or
 * (for a fork) be the trusted base checkout. This index reads the line
 * counts of cited files from a local object database the snapshot
 * authority gate has already proven holds the reviewed head.
 *
 * Every read is a bounded, blob-checked object-DB read: `ls-tree` proves
 * the entry's type and mode at head, then `cat-file blob` reads the
 * content by object id. Only regular files (100644/100755) at the head
 * can be grounded — symlinks, subtrees, gitlinks, missing paths, and
 * oversized blobs record `null`, so the claim stays ungrounded. Nothing
 * here converts a failed source read into clean: a refused read and a
 * proven-absent file are both "not grounded", never "verified".
 */

import { runProcess, type ProcessResult } from "../runtime/subprocess.js";
import { gitInvocationEnv } from "../acquisition/git-env.js";

/** Per-blob read bound (the snapshot diff cap): a source file this large
 * is outside what a citation can meaningfully span, and an oversized read
 * records null (ungrounded), never a partial line count. */
const BLOB_MAX_BYTES = 8_388_608;
const LS_TREE_TIMEOUT_MS = 30_000;
const BLOB_TIMEOUT_MS = 60_000;
const GIT_TERMINATE_GRACE_MS = 5_000;
/** The git file modes a citation may name: regular files only. */
const REGULAR_FILE_MODES = new Set(["100644", "100755"]);

export interface HeadBlobIndex {
  /** Synchronous grounding lookup for the boundary's settle: the line
   * count of `file` at the reviewed head, `null` when a read proved the
   * file is not a regular blob there, `undefined` when never read.
   * Consumers treat both as ungrounded — fail closed. */
  lookup(file: string): number | null | undefined;
  /** Read every file not yet in the index, sequentially and bounded.
   * Failed reads record `null`; a cancelled read surfaces as the runtime's
   * cancellation rejection, never as a grounding. */
  read(files: readonly string[]): Promise<void>;
}

/** Line count of a blob's bytes: newline-delimited records, plus a final
 * unterminated line. An empty blob is zero lines — no citation names it. */
function countBlobLines(stdout: Buffer): number {
  let lines = 0;
  for (const byte of stdout) {
    if (byte === 0x0a) lines += 1;
  }
  if (stdout.length > 0 && stdout[stdout.length - 1] !== 0x0a) lines += 1;
  return lines;
}

/** Build the index for one repository directory and one pinned head. The
 * caller owns proving the head commit exists there (the snapshot gate does
 * exactly that before the loop starts). */
export function createHeadBlobIndex(
  gitBinary: string,
  repoPath: string,
  headSha: string,
  signal?: AbortSignal | undefined,
): HeadBlobIndex {
  const counts = new Map<string, number | null>();

  const runGit = async (args: readonly string[], timeoutMs: number): Promise<ProcessResult> => {
    const handle = runProcess({
      file: gitBinary,
      args: [...args],
      cwd: repoPath,
      // The snapshot posture: acquisition allowlist (no credentials ride
      // along), global/system config neutralized, and object replacement
      // plus lazy fetching off — the read answers from local objects only.
      env: gitInvocationEnv(process.env, { GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" }),
      timeoutMs,
      ...(signal !== undefined ? { signal } : {}),
      maxOutputBytes: BLOB_MAX_BYTES,
      terminateGraceMs: GIT_TERMINATE_GRACE_MS,
    });
    return handle.result;
  };

  /** The single ls-tree record naming `file` exactly, or null when the
   * listing is unusable, ambiguous, or the path is not a regular blob at
   * head. The pathspec rides after `--`, so no path form (leading dash,
   * glob character, colon) becomes a flag; the exact-path filter rejects
   * wildcard-adjacent records. */
  const regularBlobRecord = async (file: string): Promise<{ oid: string } | null> => {
    const tree = await runGit(["ls-tree", "-z", headSha, "--", file], LS_TREE_TIMEOUT_MS);
    if (tree.status !== "exited" || tree.exitCode !== 0 || tree.stdoutTruncated) return null;
    let record: { mode: string; type: string; oid: string } | null = null;
    for (const chunk of tree.stdout.toString("utf8").split("\0")) {
      if (chunk === "") continue;
      const tab = chunk.indexOf("\t");
      if (tab === -1) continue;
      if (chunk.slice(tab + 1) !== file) continue;
      const meta = chunk.slice(0, tab).split(" ");
      if (meta.length !== 3) return null;
      if (record !== null) return null; // two records for one path: refuse
      record = { mode: meta[0] as string, type: meta[1] as string, oid: meta[2] as string };
    }
    if (record === null) return null;
    if (record.type !== "blob" || !REGULAR_FILE_MODES.has(record.mode)) return null;
    return { oid: record.oid };
  };

  return {
    lookup: (file) => counts.get(file),
    read: async (files) => {
      for (const file of files) {
        if (counts.has(file)) continue;
        const blob = await regularBlobRecord(file);
        if (blob === null) {
          counts.set(file, null);
          continue;
        }
        // The object id came from ls-tree's own output: a hex-safe argv
        // element, never caller text.
        const content = await runGit(["cat-file", "blob", blob.oid], BLOB_TIMEOUT_MS);
        if (content.status !== "exited" || content.exitCode !== 0 || content.stdoutTruncated) {
          counts.set(file, null);
          continue;
        }
        counts.set(file, countBlobLines(content.stdout));
      }
    },
  };
}
