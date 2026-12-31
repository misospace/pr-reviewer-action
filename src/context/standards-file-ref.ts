/** Standards-file resolution from the trusted base ref (#885).
 *
 * `standards-file.ts`'s `resolveStandardsFile` walks `$STANDARDS_FILE` /
 * `$STANDARDS_FILE_CANDIDATES` against the checked-out working tree — which,
 * for a review, is the PR HEAD. A PR could therefore edit AGENTS.md (or add a
 * higher-priority candidate such as `.github/ai-review-rules.md`) on its own
 * branch and loosen or remove the rules its own review enforces.
 *
 * This module ports the exact same candidate-order/xargs/glob semantics
 * (`xargsEcho`, `isGlobPattern`, `componentRegex`, imported unchanged from
 * `standards-file.ts` so the two paths can never diverge on pattern
 * matching), but evaluates them against the PR's base ref via bounded,
 * argv-only `git` subprocess calls — `git ls-tree` for existence/listing,
 * `git show` for content — exactly like `repository-config.ts`'s
 * `readRepositoryConfigFromRef`. Nothing here ever reads the working tree.
 *
 * Containment: a git-tree path can never resolve outside its own ref (there
 * is no filesystem to escape onto), so the disk-symlink containment guard in
 * `workspace-path.ts` does not apply here. Instead: a `..` path segment is
 * refused outright (hygiene, not a real escape), and only "regular blob"
 * mode entries (100644/100755) are accepted — a tracked symlink (mode
 * 120000) is skipped, the same way `workspaceRegularFile` refuses a symlink
 * on disk, because its blob content is a link-target string, not the text a
 * standards file should be.
 *
 * An absolute path inside the workspace is a repository path: it is
 * translated to its repo-relative form and resolved at `ref` via git, never
 * read from the checkout (which may hold the PR head). Only an absolute
 * path outside the workspace is operator-owned (not PR content) and, exactly
 * like the workspace-fs path, is read directly from disk — it is never part
 * of the reviewed repository's git history. Repo-configured values are
 * additionally restricted to relative paths by their callers, so a
 * repository cannot name an absolute outside path at all.
 */

import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { compareCodePoints } from "../platform/jq.js";
import { componentRegex, isGlobPattern, xargsEcho } from "./standards-file.js";

const DEFAULT_GIT_TIMEOUT_SEC = 10;
/** Bounds the standards file content this module will ever read from a
 * single `git show`/subprocess call — a DOS guard, independent of the later
 * corpus-assembly truncation cap (`STANDARDS_CAP_DEFAULT` in
 * `corpus/assemble.ts`). */
const MAX_STANDARDS_FILE_BYTES = 8 * 1024 * 1024;

export class StandardsFileRefError extends Error {}

export interface StandardsRefInput {
  /** `$STANDARDS_FILE` as configured (possibly empty). */
  standardsFile: string;
  /** `$STANDARDS_FILE_CANDIDATES` (config default applied by the caller). */
  candidates: string;
  /** The trusted base ref (never the PR head). */
  ref: string;
  /** The checked-out repository — used only as the `git` subprocess `cwd`
   * (to locate the repository), never read from directly for candidate
   * content. */
  workspace: string;
  gitTimeoutSec?: number;
}

export interface StandardsRefResolution {
  /** The trusted base ref the resolution was read at. Carried so a consumer
   * can tell whether a resolution fingerprinted at one ref may be reused for
   * a review running at another (#2071). */
  ref: string;
  /** The resolved path (relative to the ref root, or an operator-owned
   * absolute path), or `null` when nothing matched. */
  resolved: string | null;
  content: Uint8Array | null;
}

interface RefEntry {
  mode: string;
  type: "blob" | "tree" | "commit";
  name: string;
}

function isRegularFileOnDisk(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function runGit(args: string[], workspace: string, timeoutSec: number): Buffer | null {
  try {
    return execFileSync("git", args, {
      cwd: workspace,
      timeout: timeoutSec * 1000,
      maxBuffer: MAX_STANDARDS_FILE_BYTES * 4,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { code?: string | number | null; status?: number | null; killed?: boolean; signal?: string | null };
    if (typeof err.code === "string" && err.code === "ENOENT") throw new StandardsFileRefError("git executable not found");
    // A numeric status means git ran and exited non-zero (path absent, bad ref); string codes are infrastructure failures.
    if (typeof err.status === "number" && err.status !== 0) return null;
    // Node sets `signal` on ENOBUFS kills too, so string codes precede the signal check; ETIMEDOUT stays a timeout.
    if (typeof err.code === "string" && err.code !== "ETIMEDOUT") throw new StandardsFileRefError(`git ${args[0] ?? ""} failed with code ${err.code}`);
    if (err.killed || err.signal || err.code === "ETIMEDOUT") throw new StandardsFileRefError(`git ${args[0]} timed out after ${timeoutSec}s`);
    throw new StandardsFileRefError(`git ${args[0] ?? ""} failed with unknown error code`);
  }
}

/** Whether `ref` resolves to a real commit in this repository — distinct
 * from "a candidate path is absent at a valid ref". A ref that cannot be
 * resolved (unknown/garbage ref, or `workspace` is not a git repository at
 * all) is a base-ref *read failure* per #885: the caller must degrade with
 * a warning, never silently proceed as "no candidate matched", which would
 * be indistinguishable from an ordinary clean repository with no standards
 * file. `git cat-file -e <ref>^{commit}` is a silent existence check (no
 * stdout) — cheaper than `ls-tree` and unambiguous about what's being
 * tested. */
function verifyRef(ref: string, workspace: string, timeoutSec: number): boolean {
  try {
    execFileSync("git", ["cat-file", "-e", `${ref}^{commit}`], {
      cwd: workspace,
      timeout: timeoutSec * 1000,
      stdio: ["ignore", "ignore", "ignore"],
      windowsHide: true,
    });
    return true;
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { code?: string | number | null; killed?: boolean; signal?: string | null };
    if (typeof err.code === "string" && err.code === "ENOENT") throw new StandardsFileRefError("git executable not found");
    if (err.killed || err.signal) throw new StandardsFileRefError(`git cat-file timed out after ${timeoutSec}s verifying ref ${ref}`);
    return false;
  }
}

/** Parses `git ls-tree -z` output: `-z` NUL-separates entries and disables
 * C-quoting of unusual path bytes, so a path with a tab, newline, or
 * non-ASCII byte is parsed exactly, never re-escaped or split on the wrong
 * character. */
function parseLsTree(stdout: Buffer): RefEntry[] {
  const text = stdout.toString("utf8");
  const entries: RefEntry[] = [];
  for (const record of text.split("\0")) {
    if (record === "") continue;
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const meta = record.slice(0, tab).split(" ");
    const fullPath = record.slice(tab + 1);
    const mode = meta[0] ?? "";
    const type = (meta[1] ?? "") as RefEntry["type"];
    const name = fullPath.includes("/") ? fullPath.slice(fullPath.lastIndexOf("/") + 1) : fullPath;
    entries.push({ mode, type, name });
  }
  return entries;
}

/** The tree entry named exactly `relPath` at `ref` (its own entry, not its
 * children — mirrors `lstatSync`/`statSync` on a single path), or `null`
 * when nothing is there. */
function lsTreeSelf(ref: string, relPath: string, workspace: string, timeoutSec: number): RefEntry | null {
  if (relPath === "") return null;
  const stdout = runGit(["ls-tree", "-z", ref, "--", relPath], workspace, timeoutSec);
  if (stdout === null) return null;
  // An exact (non-glob) pathspec resolves to at most one tree entry.
  return parseLsTree(stdout)[0] ?? null;
}

/** The immediate children of `dirPath` (`""` = repository root) at `ref` —
 * mirrors `readdirSync` (one level, not recursive). */
function lsTreeChildren(ref: string, dirPath: string, workspace: string, timeoutSec: number): RefEntry[] {
  const pathspec = dirPath === "" ? "." : `${dirPath}/`;
  const stdout = runGit(["ls-tree", "-z", ref, "--", pathspec], workspace, timeoutSec);
  if (stdout === null) return [];
  return parseLsTree(stdout);
}

const unescape = (component: string): string => component.replace(/\\(.)/gu, "$1");

/** Base-ref port of `standards-file.ts`'s `expandGlob`: same component-by-
 * component walk and the same `componentRegex`/`isGlobPattern` matching, but
 * listing/checking each component against `git ls-tree` at `ref` instead of
 * `readdirSync`/`lstatSync`. A `..` component, or a path leading with a
 * trailing slash (the original code's "no final component" empty-match
 * case), never matches — there is no filesystem escape to defend against
 * inside a git tree, so this is a hygiene refusal, not a security guard. */
function expandGlobAtRef(word: string, ref: string, workspace: string, timeoutSec: number): string[] {
  if (!isGlobPattern(word)) return [word];
  if (word.startsWith("/")) return [];
  const components = word.split("/").filter((part) => part !== "");
  if (components.length === 0 || word.endsWith("/")) return [];
  if (components.includes("..")) return [];
  let paths: string[] = [""];
  components.forEach((component, index) => {
    const last = index === components.length - 1;
    const next: string[] = [];
    if (!isGlobPattern(component)) {
      const name = unescape(component);
      for (const base of paths) {
        const candidate = base === "" ? name : `${base}/${name}`;
        const entry = lsTreeSelf(ref, candidate, workspace, timeoutSec);
        if (entry === null) continue;
        if (last ? entry.type === "blob" && entry.mode !== "120000" : entry.type === "tree") next.push(candidate);
      }
    } else {
      const pattern = componentRegex(component);
      const explicitDot = component.startsWith(".") || component.startsWith("\\.");
      for (const base of paths) {
        for (const entry of lsTreeChildren(ref, base, workspace, timeoutSec)) {
          if (entry.name === "." || entry.name === "..") continue;
          if (entry.name.startsWith(".") && !explicitDot) continue;
          if (!pattern.test(entry.name)) continue;
          if (!last && entry.type !== "tree") continue;
          if (last && (entry.type !== "blob" || entry.mode === "120000")) continue;
          next.push(base === "" ? entry.name : `${base}/${entry.name}`);
        }
      }
    }
    paths = next;
  });
  return paths.sort(compareCodePoints);
}

/** Repo-relative form of `path` when it names a location inside
 * `workspace` (relative paths as-is, absolute paths translated); `null`
 * for an absolute path outside the workspace. */
function workspaceRelativePath(path: string, workspace: string): string | null {
  if (!isAbsolute(path)) return path;
  if (workspace === "") return null;
  const rel = relative(resolve(workspace), resolve(path));
  if (rel === "" || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel)) return null;
  return rel.split("\\").join("/");
}

/** True when `path` (relative to the ref root) names a regular blob at
 * `ref` — no `..` traversal, no symlink mode. An absolute path inside the
 * workspace is checked at `ref` via its relative form; only an absolute
 * path outside the workspace is operator-owned, accepted when it is a
 * regular file on disk, exactly like `resolveStandardsFile`'s
 * `allowExternal` case. */
function safeAtRef(path: string, ref: string, workspace: string, timeoutSec: number): boolean {
  const relPath = workspaceRelativePath(path, workspace);
  if (relPath === null) return isRegularFileOnDisk(path);
  if (relPath.split("/").includes("..")) return false;
  const entry = lsTreeSelf(ref, relPath, workspace, timeoutSec);
  return entry !== null && entry.type === "blob" && entry.mode !== "120000";
}

/** Base-ref port of `standards-file.ts`'s `resolveStandardsFile`: same
 * algorithm (keep a safe configured value; else walk the candidate list in
 * order, first safe match wins), evaluated entirely against `ref` instead of
 * the working tree. */
export function resolveStandardsFileAtRef(input: StandardsRefInput): string {
  if (input.ref === "") throw new StandardsFileRefError("resolveStandardsFileAtRef requires a non-empty ref");
  const timeoutSec = input.gitTimeoutSec ?? DEFAULT_GIT_TIMEOUT_SEC;
  if (!verifyRef(input.ref, input.workspace, timeoutSec)) {
    throw new StandardsFileRefError(`base ref '${input.ref}' could not be resolved to a commit in ${input.workspace}`);
  }
  const safe = (path: string): boolean => safeAtRef(path, input.ref, input.workspace, timeoutSec);
  // An absolute configured path inside the workspace is canonicalized to
  // its repo-relative form, so the returned resolution is always read at
  // `ref` via git; only an absolute path outside the workspace stays
  // absolute (operator-owned disk read in `readStandardsFileAtRef`).
  const configured = workspaceRelativePath(input.standardsFile, input.workspace) ?? input.standardsFile;
  if (configured !== "" && safe(configured)) return configured;
  const firstLine = input.candidates.split("\n")[0] ?? "";
  const fields = firstLine.split(",");
  if (fields.length > 0 && fields[fields.length - 1] === "") fields.pop();
  for (const field of fields) {
    const candidate = xargsEcho(field);
    if (candidate === "") continue;
    for (const word of candidate.split(/[ \t\n]+/).filter((part) => part !== "")) {
      for (const match of expandGlobAtRef(word, input.ref, input.workspace, timeoutSec)) {
        if (safe(match)) return workspaceRelativePath(match, input.workspace) ?? match;
      }
    }
  }
  if (configured !== "" && !configured.startsWith("/")) {
    const entry = !configured.split("/").includes("..")
      ? lsTreeSelf(input.ref, configured, input.workspace, timeoutSec)
      : null;
    if (entry !== null && entry.type === "blob") return "";
  }
  return configured;
}

/** End-to-end: resolve, then read the content from the same ref (or disk,
 * for an operator-owned absolute path outside the workspace). Never throws for "not found" —
 * only `StandardsFileRefError` for infrastructure failures (git missing,
 * timeout), which the caller degrades on exactly like repository config:
 * warn, no standards, never fall back to the PR head. */
export function readStandardsFileAtRef(input: StandardsRefInput): StandardsRefResolution {
  const timeoutSec = input.gitTimeoutSec ?? DEFAULT_GIT_TIMEOUT_SEC;
  const resolved = resolveStandardsFileAtRef(input);
  if (resolved === "") return { ref: input.ref, resolved: null, content: null };
  if (resolved.startsWith("/")) {
    try {
      return { ref: input.ref, resolved, content: readFileSync(resolved) };
    } catch {
      return { ref: input.ref, resolved, content: null };
    }
  }
  const stdout = runGit(["show", `${input.ref}:${resolved}`], input.workspace, timeoutSec);
  return { ref: input.ref, resolved, content: stdout };
}
