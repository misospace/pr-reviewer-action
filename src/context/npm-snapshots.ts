import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const DEFAULT_GIT_TIMEOUT_MS = 10_000;
export const MAX_NPM_SNAPSHOT_BLOB_BYTES = 2 * 1024 * 1024;
const FULL_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu;

export interface NpmSnapshotInput {
  workspace: string;
  baseSha: string;
  headSha: string;
  paths: readonly string[];
  maxBlobBytes?: number;
  gitTimeoutMs?: number;
}

export interface NpmSnapshotsAvailable {
  status: "available";
  mergeBaseSha: string;
  /** Raw blob bytes from the exact merge base and head, keyed by requested path. */
  snapshots: Record<string, { mergeBase: Uint8Array; head: Uint8Array }>;
}

export interface NpmSnapshotsUnavailable {
  status: "unavailable";
  reason: string;
}

export type NpmSnapshotsResult = NpmSnapshotsAvailable | NpmSnapshotsUnavailable;

interface TreeEntry {
  mode: string;
  type: string;
  objectSha: string;
}

type GitOutput = { stdout: Buffer };

function unavailable(reason: string): NpmSnapshotsUnavailable {
  return { status: "unavailable", reason };
}

async function runGit(input: NpmSnapshotInput, args: string[], maxBuffer = 64 * 1024): Promise<GitOutput | null> {
  try {
    const result = await execFileAsync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd: input.workspace,
      timeout: input.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
      maxBuffer,
      encoding: "buffer",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: input.workspace,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.fsmonitor",
        GIT_CONFIG_VALUE_0: "false",
        GIT_NO_REPLACE_OBJECTS: "1",
        GIT_NO_LAZY_FETCH: "1",
        GIT_OPTIONAL_LOCKS: "0",
      },
      windowsHide: true,
    });
    return { stdout: result.stdout as Buffer };
  } catch {
    return null;
  }
}

function validPath(path: string): boolean {
  return path !== "" && !path.startsWith("/") && !path.includes("\\") && !path.includes("\0")
    && path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

async function verifyCommit(input: NpmSnapshotInput, sha: string): Promise<boolean> {
  const output = await runGit(input, ["rev-parse", "--verify", `${sha}^{commit}`]);
  return output !== null && output.stdout.toString("ascii").trim().toLowerCase() === sha.toLowerCase();
}

async function resolveMergeBase(input: NpmSnapshotInput): Promise<string | null> {
  const output = await runGit(input, ["merge-base", "--all", input.baseSha, input.headSha]);
  if (!output) return null;
  const bases = output.stdout.toString("ascii").trim().split(/\s+/u).filter(Boolean).map((sha) => sha.toLowerCase());
  if (bases.length !== 1 || !FULL_SHA_RE.test(bases[0] ?? "")) return null;
  return await verifyCommit(input, bases[0]!) ? bases[0]! : null;
}

async function entryAt(input: NpmSnapshotInput, treeSha: string, path: string): Promise<TreeEntry | null> {
  const output = await runGit(input, ["ls-tree", "-z", treeSha, "--", `:(literal)${path}`]);
  if (!output) return null;
  const record = output.stdout.toString("utf8").split("\0").find((item) => item !== "");
  if (!record) return null;
  const tab = record.indexOf("\t");
  if (tab < 0 || record.slice(tab + 1) !== path) return null;
  const [mode = "", type = "", objectSha = ""] = record.slice(0, tab).split(" ");
  return { mode, type, objectSha };
}

async function readBlob(input: NpmSnapshotInput, treeSha: string, path: string, maxBytes: number): Promise<Buffer | null> {
  const entry = await entryAt(input, treeSha, path);
  if (!entry || entry.type !== "blob" || (entry.mode !== "100644" && entry.mode !== "100755")
    || !FULL_SHA_RE.test(entry.objectSha)) return null;
  const result = await runGit(input, ["cat-file", "blob", entry.objectSha], maxBytes + 1);
  return result !== null && result.stdout.length <= maxBytes ? result.stdout : null;
}

/** Reads requested files at the exact common ancestor and head without checking out either revision. */
export async function readNpmSnapshots(input: NpmSnapshotInput): Promise<NpmSnapshotsResult> {
  if (!input.workspace || !FULL_SHA_RE.test(input.baseSha) || !FULL_SHA_RE.test(input.headSha)) {
    return unavailable("workspace and immutable full base/head commit SHAs are required");
  }
  if (!Array.isArray(input.paths) || input.paths.length === 0 || input.paths.some((path) => !validPath(path))) {
    return unavailable("requested paths must be non-empty safe repository-relative paths");
  }
  const maxBytes = input.maxBlobBytes ?? MAX_NPM_SNAPSHOT_BLOB_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > MAX_NPM_SNAPSHOT_BLOB_BYTES) {
    return unavailable("blob size limit is invalid");
  }
  if (!await verifyCommit(input, input.baseSha) || !await verifyCommit(input, input.headSha)) {
    return unavailable("base or head SHA is not an available exact commit");
  }
  const mergeBaseSha = await resolveMergeBase(input);
  if (!mergeBaseSha) return unavailable("base and head have no unique verifiable merge base");

  const snapshots: Record<string, { mergeBase: Uint8Array; head: Uint8Array }> = {};
  for (const path of input.paths) {
    const mergeBase = await readBlob(input, mergeBaseSha, path, maxBytes);
    const head = await readBlob(input, input.headSha, path, maxBytes);
    if (!mergeBase || !head) return unavailable(`requested file is absent, unsupported, or exceeds the blob limit: ${path}`);
    snapshots[path] = { mergeBase, head };
  }
  return { status: "available", mergeBaseSha, snapshots };
}
