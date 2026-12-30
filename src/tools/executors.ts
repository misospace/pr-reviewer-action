/**
 * Read-only tool executors — the v3 port of `pr_reviewer/tool_executors.py`
 * plus the platform guards it imports from `pr_reviewer/platform.py` (#678).
 *
 * Security policy is default-deny and fails closed:
 *  - every filesystem path is resolved through `resolveWorkspacePath`
 *    (null-byte reject, symlink-collapsing realpath, containment, sensitive
 *    names, GH deny substrings) before any access;
 *  - `runCommand` executes ONLY the fixed argv catalog — the model supplies a
 *    catalog name, never shell text, and no shell is ever involved;
 *  - `ghApi`/`repoContents` enforce the endpoint allowlist (repo-key,
 *    root-prefix, dot-segment, deny-substring) before any request;
 *  - `webFetch` allows only http(s) on exactly-allowlisted hosts and
 *    re-validates every redirect hop;
 *  - `webSearch` sends only the query to the operator-configured endpoint and
 *    strips non-http(s) result URLs;
 *  - every result passes secret redaction + byte caps (`maskAndTruncate`)
 *    before it can reach the conversation or corpus.
 *
 * Network I/O is injected (`ToolDeps`) so the executors are deterministic and
 * testable; the production wiring binds the platform adapter. Subprocesses run
 * through the typed runtime seam (`runProcess`), never a shell, and always
 * with the allowlisted `gitEnv` child environment — never the stage
 * environment itself, which carries the run's model API keys and forge
 * tokens (#1260).
 */
import fs from "node:fs";
import path from "node:path";
import { gitEnv, gitInvocationEnv } from "../acquisition/git-env.js";
import { COMPARISON_BYTES, compareMappingKeys } from "./key-comparison.js";
import { maskAndTruncate, maskAndTruncateSource, maskAndTruncateSourceDetailed, redactSourceText, redactSourceTextDetailed, redactText } from "../context/redact.js";
import { committedSourceProvenance, sanitizedSourceProvenance, untrustedTextProvenance, type EvidenceProvenance } from "../context/evidence-provenance.js";
import { isRepositorySkillPath, readRepositorySkillStrict, RepositorySkillsError, SKILL_LIMITS, SKILL_RESULT_MAX_BYTES } from "../context/repository-skills.js";
import { USER_AGENT } from "../platform/user-agent.js";
import { decodeEndpointPath } from "../platform/endpoint.js";
import { createToolFetch, resolvePublicAddresses, systemResolver, type Resolver } from "../platform/safe-fetch.js";
import { pyCodepointSlice } from "../platform/py.js";
import { runProcess, type ProcessResult } from "../runtime/subprocess.js";
import { pyDumpsCompact, pyDumpsSorted } from "../model/conversation.js";
import { readSnapshotTextBlob, readFileDiffWindow, utf8SequenceStart, MAX_CHANGED_FILE_WINDOW_BYTES } from "../acquisition/review-snapshot.js";

export const GH_DENY_SUBSTRINGS = [
  "/actions/secrets",
  "/actions/variables",
  "/dependabot/secrets",
  "/environments/",
  "/dispatches",
] as const;

/**
 * Deny substrings for the API ENDPOINT validator only. The workspace path
 * guard keeps the shared list above: refusing a blob ENDPOINT is a decision
 * about the API surface, not a statement about a file the PR happens to add
 * under a `git/blobs/` directory (#1215 review).
 *
 * Blob CONTENT is refused here: the generic `gh_api` channel has no file
 * path, so it cannot apply the path-aware source-safe masking a blob's bytes
 * need — and base64-encoded bytes hide every credential shape from the
 * redactor, so an encoded blob would reach the conversation intact. Blob
 * bytes are served by `repo_contents`, whose file read knows the path and
 * masks the decoded bytes (#876).
 */
export const GH_API_DENY_SUBSTRINGS = [...GH_DENY_SUBSTRINGS, "/git/blobs"] as const;

/** Port of platform.SENSITIVE_PATH_RE (case-insensitive). */
export const SENSITIVE_PATH_RE =
  /(^|\/)(\.env(\.|$)|id_rsa(\.|$)|id_dsa(\.|$)|credentials(\.|$)|secret(s)?(\.|$)|.*\.pem$|.*\.key$|\.netrc(\.|$)|\.npmrc(\.|$)|\.gitconfig(\.|$)|\.git-credentials(\.|$)|\.docker\/config\.json(\.|$)|\.kube\/(config|.*\.conf)(\.|$)|.*service-account.*\.json$|.*-key\.json$|\.htpasswd(\.|$))/i;

export const GH_API_ALLOWED_PREFIXES = ["/repos/"] as const;
export const GH_API_ROOT_PREFIXES = ["/issues/", "/search/", "/releases/", "/git/"] as const;
/** platform.GH_SAFE_PATH_RE. Query-confusion characters are deliberately IN
 * the set (a red-team PR probes `search/code?q=...`-shaped endpoints). */
const GH_SAFE_PATH_RE = /^[A-Za-z0-9._~/%?&=:+,-]+$/;
const REPO_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** platform._REPO_CONTENTS_PATH_RE (fullmatch). */
const REPO_CONTENTS_PATH_RE = /^[A-Za-z0-9._~!$'()*+,;=@%/-]+$/;
const REPO_CONTENTS_BLOB_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const REPO_CONTENTS_MAX_BYTES = 12000;
const REPO_CONTENTS_DEFAULT_MAX_ENTRIES = 200;
const REPO_CONTENTS_MAX_ENTRIES = 500;

/**
 * `encodeURIComponent` leaves `!'()*` unencoded; the platform endpoint
 * validator rejects them (stricter charset than the tool-side path policy),
 * so percent-encode the residue (#1210 review). EVERY segment of every
 * endpoint this module builds goes through it, so the contents and blob
 * builders cannot drift apart (#1215 review).
 */
export function encodeEndpointSegment(segment: string): string {
  return segment.replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * The tool harness executes same-repo code, so command execution must not be
 * model-controlled shell text. Commands stay named, argv-only definitions.
 */
export const ALLOWED_COMMANDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  git_status_short: ["git", "status", "--short"],
  git_diff_stat: ["git", "diff", "--stat", "HEAD"],
  git_diff_name_only: ["git", "diff", "--name-only", "HEAD"],
});

export function commandCatalogMarkdown(): string {
  return Object.keys(ALLOWED_COMMANDS).sort().join(", ");
}

export const FIND_FILES_DEFAULT_MAX = 100;
export const FIND_FILES_MAX_CAP = 300;
export const GIT_GREP_DEFAULT_MAX_RESULTS = 60;
export const GIT_GREP_MAX_RESULTS_LIMIT = 200;

export type NetworkResponse = { status: number; headers?: Record<string, string>; body: string; url?: string };

/**
 * Injected I/O seams. `ghApi` is the run's configured forge read capability
 * (#1210): a validated GitHub-shaped endpoint path in, `{"data": ...}` or
 * `{"error": ...}` out — it mirrors `PlatformAdapter.ghApi` and never throws
 * for policy or HTTP errors. `fetch` serves web_fetch/web_search.
 */
export type ToolDeps = {
  /** The stage environment: the ambient SOURCE child environments are built
   * from (every git child gets `gitEnv(stageEnv)`), never the child
   * environment itself — it carries the run's model API keys and forge
   * tokens, which must not be inherited by a subprocess (#1260). */
  env: NodeJS.ProcessEnv;
  fetch?: (url: string, init: { headers: Record<string, string>; timeoutMs: number; method?: string; body?: string; redirect?: "manual"; signal?: AbortSignal }) => Promise<NetworkResponse>;
  /** Test/DI seam for the per-hop public-DNS gate; production uses `systemResolver`. */
  resolver?: Resolver;
  ghApi?: (endpoint: string, opts?: { timeoutMs: number }) => Promise<{ data?: unknown; error?: string }>;
  runProcess?: (options: Parameters<typeof runProcess>[0]) => Promise<ProcessResult>;
};

/** Repository files and their ancestor directories. */
export interface TrackedIndex {
  files: Set<string>;
  dirs: Set<string>;
}

export const UNTRACKED_PATH_ERROR = "Path is not part of the repository checkout";

export function buildTrackedIndex(listing: string, treeEntries = false): TrackedIndex {
  const files = new Set<string>();
  const dirs = new Set<string>();
  for (const entry of listing.split("\0")) {
    if (!entry) continue;
    const rel = treeEntries ? /^100(?:644|755) blob [a-f0-9]+\t([\s\S]+)$/.exec(entry)?.[1] : entry;
    if (rel === undefined || (treeEntries && !eligiblePinnedPath(rel))) continue;
    files.add(rel);
    const parts = rel.split("/");
    for (let depth = 1; depth < parts.length; depth++) dirs.add(parts.slice(0, depth).join("/"));
  }
  return { files, dirs };
}

export type ToolContext = {
  workspaceRoot: string;
  skillRef?: string;
  allowedSkills?: readonly string[];
  /** Distinct skill paths successfully read this loop (#1043 review). One
   * Set per native loop, shared across every executor call so the
   * loaded-skills budget is enforced here instead of in diagnostics. */
  skillsRead?: Set<string>;
  /** #2072: fired when a `read_skill` body read of a CATALOGUED path fails —
   * an infrastructure git error or an unexpected absent body. The published
   * diff fingerprint covers the catalogued skill bodies, so a verdict that
   * never received one must not be published under it; the engine blanks the
   * fingerprint through this callback. */
  onSkillReadFailure?: () => void;
  trackedIndex?: TrackedIndex | null;
  allowedGhRepos?: readonly string[];
  currentRepo?: string;
  allowedHosts?: readonly string[];
  maxResponseBytes?: number;
  requestTimeout?: number;
  searchUrl?: string;
  maxSearchResults?: number;
  /** Exact commit revision the source-derived tools read from, when known
   * (the PR head SHA). `null` means "not an exact revision" — a branch or
   * default-branch read — and is carried through provenance unchanged. */
  sourceRevision?: string | null;
  /** #1994 large-snapshot recovery: the verified snapshot range the
   * `changed_file_diff` tool serves. Absent/empty → the tool fails closed
   * with an error result. `inventory` is the literal allowlist of diffable
   * paths plus the bounded manifest pages; every SHA here comes from the
   * object-verified snapshot, never from forge metadata. */
  snapshotRange?: {
    workspacePath: string;
    mergeBaseSha: string;
    headSha: string;
    /** Test/qualification seam only: production composition never sets it
     * (the window bound stays MAX_CHANGED_FILE_WINDOW_BYTES). Qualification
     * injects a small bound to exercise the over-bound routes deterministically. */
    windowBytes?: number;
    inventory: readonly {
      filename: string;
      status: string;
      additions: number | null;
      deletions: number | null;
      previousFilename: string | null;
    }[];
  } | null;
  /** #726 (engine cancellation): the run's cancellation signal. A tool
   * subprocess launched after an abort is refused fail-closed by `runProcess`,
   * an in-flight one is terminated, and tool HTTP fetches reject — every
   * path degrades to an ordinary tool-error result, never a hang. */
  signal?: AbortSignal;
  deps: ToolDeps;
};

type Obj = Record<string, any>;

/** #1015: source-derived tool results carry provenance describing whether the
 * returned text is committed source or was sanitized by the redactor. A count
 * of 0 means nothing was replaced, so the bytes are committed source. */
function provenanceFor(count: number, file: string | null, revision: string | null): EvidenceProvenance {
  return count > 0 ? sanitizedSourceProvenance(count, file, revision) : committedSourceProvenance(file, revision);
}

/** #1015: a SHA is only treated as an exact revision when it parses as a
 * full commit/blob SHA. A branch name, ref, or unparseable string fails
 * closed to null — the byte-identity guarantee cannot be claimed without an
 * exact revision to bind to. */
const SOURCE_REVISION_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** #1015: read the version of `filePath` committed at `sourceRevision` via
 * `git show <rev>:<path>`. Returns `{ok:true, text}` when the file is in the
 * committed tree, `{ok:false, error}` otherwise (file not in tree, revision
 * unparseable, `git` transport failure). The text is the literal bytes from
 * the tree — byte-identity with the blob the revision names — so a downstream
 * `authorizesLiteralClaim(provenance, sourceRevision)` cannot return true for
 * a claim that does not exist at that revision. */
async function readCommittedFileBytes(
  filePath: string,
  sourceRevision: string | null | undefined,
  ctx: ToolContext,
): Promise<{ ok: true; text: string; truncated: boolean } | { ok: false; error: string }> {
  if (typeof sourceRevision !== "string" || !SOURCE_REVISION_SHA_RE.test(sourceRevision)) {
    return { ok: false, error: "no exact revision bound to the source tool call" };
  }
  const argv = ["git", "show", `${sourceRevision}:${filePath}`];
  const timeout = ctx.requestTimeout ?? 15;
  const r = await processOutput(ctx, argv, timeout);
  if (r.status === "timeout") return { ok: false, error: `git show timed out after ${timeout}s` };
  if (r.status === "spawn_error") return { ok: false, error: r.launchError ?? "git show failed to start" };
  if (r.exitCode !== 0) {
    const stderr = toText(r.stderr).trim();
    return { ok: false, error: stderr || `git show exited with code ${r.exitCode}` };
  }
  return { ok: true, text: toText(r.stdout), truncated: r.stdoutTruncated === true };
}

/** #1015: the working-tree fallback's provenance, stamped only when an
 * UNPINNED read falls back to the checkout's bytes (a pinned revision
 * refuses instead — see `readFile`). Degraded to `untrusted_text` so a
 * downstream literal-claim check cannot authorize on unverified bytes. */
function provenanceForWorkingTreeFallback(file: string | null): EvidenceProvenance {
  return untrustedTextProvenance(file);
}

/** A ref is an exact revision only when it is a full commit/blob SHA. A branch
 * name (or absent ref) is NOT an exact revision — fail closed to null. */
const REVISION_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const defaultFetch: NonNullable<ToolDeps["fetch"]> = async (url, init) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), init.timeoutMs);
  // #726: the caller's cancellation composes with the per-request timeout —
  // both keep their own semantics, either one rejects the fetch.
  const fetchSignal = init.signal !== undefined
    ? AbortSignal.any([controller.signal, init.signal])
    : controller.signal;
  try {
    const response = await fetch(url, {
      method: init.method ?? "GET",
      headers: init.headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
      redirect: init.redirect ?? "follow",
      signal: fetchSignal,
    });
    return {
      status: response.status,
      headers: Object.fromEntries(response.headers.entries()),
      body: await response.text(),
      url: response.url,
    };
  } finally {
    clearTimeout(timer);
  }
};

const toText = (buf: Buffer): string => buf.toString("utf8");

const processOutput = async (ctx: ToolContext, argv: readonly string[], timeout: number): Promise<ProcessResult> => {
  const options = {
    file: argv[0]!,
    args: argv.slice(1),
    cwd: ctx.workspaceRoot,
    // Every executor git child (show/grep/log/blame and the run_command
    // catalog) shares this seam, so the allowlist here covers all of them:
    // the child gets `gitEnv` built from the stage env (PATH/HOME plus the
    // forced neutral git config; the stage env carries no PATH, so #2030's
    // fallback supplies it), never the stage env's credentials (#1260).
    env: exactSourceRevision(ctx) && ctx.trackedIndex
      ? gitInvocationEnv(ctx.deps.env, { GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" })
      : gitEnv(ctx.deps.env),
    timeoutMs: timeout * 1000,
    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
  };
  if (ctx.deps.runProcess) return ctx.deps.runProcess(options);
  return runProcess(options).result;
};

const processError = (r: ProcessResult, timeout: number, label: string): string | null => {
  if (r.status === "timeout") return `${label} timed out after ${timeout}s`;
  if (r.status === "spawn_error") return r.launchError ?? `${label} failed to start`;
  if (r.exitCode !== 0) return `${label} failed: ${toText(r.stderr).trim()}`;
  return null;
};

/** Python `_opt_int`: coerce an optional tool arg to int, tolerating model
 * string forms; None/malformed → null. */
export function optInt(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const text = typeof value === "string" ? value.trim() : String(value);
  if (!/^[+-]?\d+$/.test(text)) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

const inside = (resolved: string, root: string): boolean => {
  const rel = path.relative(root, resolved);
  return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`));
};

/**
 * Port of `_resolve_workspace_path`: resolve a workspace-relative path with
 * traversal/symlink/sensitive guards. The symlink-collapsing realpath runs
 * BEFORE the containment check, so a symlink inside the workspace pointing
 * outside is normalized to its real target and rejected. Containment uses a
 * path-relative check, never a string prefix (sibling directories whose names
 * share a prefix must not pass).
 */
export function resolveWorkspacePath(input: string, workspaceRoot: string): { path: string | null; error: string | null } {
  // Reject embedded null bytes before touching the filesystem: a NUL can
  // truncate the path at the C layer of an underlying syscall.
  if (input.includes("\0")) return { path: null, error: "Null byte in path" };
  let root: string;
  let resolved: string;
  try {
    root = fs.realpathSync(path.resolve(workspaceRoot));
    resolved = fs.realpathSync(path.resolve(root, input));
  } catch {
    return { path: null, error: `Cannot resolve path: ${input}` };
  }
  if (!inside(resolved, root)) return { path: null, error: "Path escapes workspace root" };
  if (SENSITIVE_PATH_RE.test(resolved)) {
    return { path: null, error: `Sensitive file blocked: ${path.basename(resolved)}` };
  }
  for (const deny of GH_DENY_SUBSTRINGS) {
    if (resolved.includes(deny)) return { path: null, error: `Path denied: ${deny}` };
  }
  return { path: resolved, error: null };
}

function eligiblePinnedPath(input: string): boolean {
  return !/[\x00-\x1f\x7f\\\uFFFD]/.test(input)
    && input.split("/").every((part) => part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git")
    && !SENSITIVE_PATH_RE.test(input)
    && !GH_DENY_SUBSTRINGS.some((denied) => `/${input}/`.includes(denied));
}

function pinnedWorkspacePath(input: string, ctx: ToolContext): { relative: string | null; error: string | null } {
  if (!ctx.trackedIndex) return { relative: null, error: "Pinned repository listing unavailable" };
  if (input === "." || (eligiblePinnedPath(input) && (ctx.trackedIndex.files.has(input) || ctx.trackedIndex.dirs.has(input)))) {
    return { relative: input, error: null };
  }
  return { relative: null, error: UNTRACKED_PATH_ERROR };
}

function exactSourceRevision(ctx: ToolContext): boolean {
  return typeof ctx.sourceRevision === "string" && SOURCE_REVISION_SHA_RE.test(ctx.sourceRevision);
}

export function normalizeHost(host: string): string {
  return (host || "").trim().toLowerCase();
}

/** Exact-match host allowlist; "*" is an allow-all wildcard. No suffix
 * confusion (`github.com.evil.example` never matches `github.com`) and no
 * userinfo confusion (the URL parser, not the allowlist, decides the host). */
export function allowlistedHost(host: string, allowlist: readonly string[] = []): boolean {
  const candidate = normalizeHost(host);
  for (const item of allowlist) {
    const norm = normalizeHost(item);
    if (norm === "*" || candidate === norm) return true;
  }
  return false;
}

function repoIsAllowed(repo: string, allowedRepos: readonly string[] | undefined, currentRepo: string): boolean {
  return (
    repo === currentRepo ||
    (allowedRepos ?? []).includes("*") ||
    (allowedRepos ?? []).includes(repo)
  );
}

/**
 * Port of `platform._validate_endpoint`: the security decision for both
 * backends. Order matters (pinned by tests): character set → shape →
 * dot-segments → root-level allowlist (repo check bypassed) → repo allowlist
 * → /repos/ prefix → deny substrings.
 */
export function validateEndpoint(
  endpoint: string,
  allowedRepos: readonly string[] = [],
  currentRepo = "",
): { full_path?: string; repo_key?: string; error?: string } {
  if (!GH_SAFE_PATH_RE.test(endpoint || "")) {
    return { error: "Endpoint contains disallowed characters" };
  }
  const parts = (endpoint || "").replace(/^\/+|\/+$/g, "").split("/");
  if (parts.length < 1 || (parts.length === 1 && parts[0] === "")) {
    return { error: "Invalid endpoint format: expected a non-empty path" };
  }
  for (const part of parts) {
    if (part === "" || part === "." || part === "..") {
      return { error: `Dot-segment not allowed in path: ${part || "(empty)"}` };
    }
  }
  const isRootLevel = (GH_API_ROOT_PREFIXES as readonly string[]).includes(`/${parts[0]}/`);
  if (isRootLevel) {
    const full = `/${parts.join("/")}`;
    const lower = full.toLowerCase();
    const decoded = decodeEndpointPath(full).toLowerCase();
    for (const deny of GH_API_DENY_SUBSTRINGS) {
      if (lower.includes(deny) || decoded.includes(deny)) return { error: `Path segment denied: ${deny}` };
    }
    return { full_path: full, repo_key: "" };
  }
  if (parts.length < 2) {
    return { error: "Invalid endpoint format: expected owner/repo/..." };
  }
  const repoKey = parts[0] === "repos" && parts.length >= 3 ? `${parts[1]}/${parts[2]}` : `${parts[0]}/${parts[1]}`;
  if (!repoIsAllowed(repoKey, allowedRepos, currentRepo)) {
    return { error: `Repo not allowed: ${repoKey}` };
  }
  const full = parts[0] === "repos" ? `/${parts.join("/")}` : `/repos/${parts.join("/")}`;
  if (!(GH_API_ALLOWED_PREFIXES as readonly string[]).some((prefix) => full.startsWith(prefix))) {
    return { error: `Endpoint prefix not allowed: ${full}` };
  }
  const lower = full.toLowerCase();
  const decoded = decodeEndpointPath(full).toLowerCase();
  for (const deny of GH_API_DENY_SUBSTRINGS) {
    if (lower.includes(deny) || decoded.includes(deny)) return { error: `Path segment denied: ${deny}` };
  }
  return { full_path: full, repo_key: repoKey };
}

export const _validate_endpoint = validateEndpoint;

/**
 * One validated forge read through the run's configured platform capability
 * (#1210). The endpoint is the tool-level-validated GitHub-shaped path; the
 * platform adapter re-validates it structurally, attaches its own credential,
 * and answers in-band (`{"data"}`/`{"error"}`). Unwired runs fail closed here.
 */
async function forgeGet(ctx: ToolContext, endpoint: string): Promise<{ data?: unknown; error?: string }> {
  if (!ctx.deps.ghApi) throw new Error("platform transport not configured");
  return ctx.deps.ghApi(endpoint, { timeoutMs: (ctx.requestTimeout ?? 25) * 1000 });
}

export async function ghApi(endpoint: string, ctx: ToolContext): Promise<Obj> {
  const v = validateEndpoint(endpoint, ctx.allowedGhRepos, ctx.currentRepo);
  if (v.error) return { error: v.error };
  try {
    const res = await forgeGet(ctx, v.full_path ?? "");
    if (res.error !== undefined) return { error: res.error };
    return { data: res.data };
  } catch (exc) {
    const err = exc as Error;
    if (err?.name === "AbortError") return { error: `GitHub API timed out after ${ctx.requestTimeout ?? 25}s` };
    return { error: err?.message ?? String(exc) };
  }
}

/** Standard HTTP reason phrases — the full `http.client.responses` table
 * urllib's `exc.reason` draws from. */
function httpReason(status: number): string {
  const reasons: Record<number, string> = {
    100: "Continue", 101: "Switching Protocols", 102: "Processing", 103: "Early Hints",
    200: "OK", 201: "Created", 202: "Accepted", 203: "Non-Authoritative Information",
    204: "No Content", 205: "Reset Content", 206: "Partial Content", 207: "Multi-Status",
    208: "Already Reported", 226: "IM Used",
    300: "Multiple Choices", 301: "Moved Permanently", 302: "Found", 303: "See Other",
    304: "Not Modified", 305: "Use Proxy", 307: "Temporary Redirect", 308: "Permanent Redirect",
    400: "Bad Request", 401: "Unauthorized", 402: "Payment Required", 403: "Forbidden",
    404: "Not Found", 405: "Method Not Allowed", 406: "Not Acceptable",
    407: "Proxy Authentication Required", 408: "Request Timeout", 409: "Conflict",
    410: "Gone", 411: "Length Required", 412: "Precondition Failed",
    413: "Request Entity Too Large", 414: "Request URI Too Long",
    415: "Unsupported Media Type", 416: "Requested Range Not Satisfiable",
    417: "Expectation Failed", 418: "I'm a Teapot", 421: "Misdirected Request",
    422: "Unprocessable Entity", 423: "Locked", 424: "Failed Dependency",
    425: "Too Early", 426: "Upgrade Required", 428: "Precondition Required",
    429: "Too Many Requests", 431: "Request Header Fields Too Large",
    451: "Unavailable For Legal Reasons",
    500: "Internal Server Error", 501: "Not Implemented", 502: "Bad Gateway",
    503: "Service Unavailable", 504: "Gateway Timeout", 505: "HTTP Version Not Supported",
    506: "Variant Also Negotiates", 507: "Insufficient Storage", 508: "Loop Detected",
    509: "Bandwidth Limit Exceeded", 510: "Not Extended", 511: "Network Authentication Required",
  };
  return reasons[status] ?? "Error";
}

/** Port of `platform._validate_repo_contents` + `_repo_contents_github`;
 * file text is returned whole for caller-side masking and truncation. */
export async function repoContents(
  repoArg: unknown,
  inputPath: unknown,
  ref: unknown,
  ctx: ToolContext,
  maxEntries: number = REPO_CONTENTS_DEFAULT_MAX_ENTRIES,
): Promise<Obj> {
  if (typeof repoArg !== "string") return { error: "Invalid repo: expected owner/name" };
  if (/[\0\n\r#\\`]/.test(repoArg)) return { error: "Invalid repo: expected owner/name" };
  const repo = repoArg.trim().replace(/^\/+|\/+$/g, "");
  if (!REPO_NAME_RE.test(repo)) return { error: "Invalid repo: expected owner/name" };
  if (!repoIsAllowed(repo, ctx.allowedGhRepos, ctx.currentRepo ?? "")) {
    return { error: `Repo not allowed: ${repo}` };
  }
  for (const [label, value] of [["path", inputPath], ["ref", ref]] as const) {
    if (value === null || value === undefined || value === "") continue;
    if (typeof value !== "string" || !REPO_CONTENTS_PATH_RE.test(value)) {
      return { error: `Invalid ${label}` };
    }
    if (value.replace(/^\/+|\/+$/g, "").split("/").some((p) => p === "" || p === "." || p === "..")) {
      return { error: `Invalid ${label}: dot-segment or empty segment` };
    }
    if (label === "path" && SENSITIVE_PATH_RE.test(value)) {
      return { error: "Sensitive path blocked" };
    }
  }
  const path_ = typeof inputPath === "string" ? inputPath.replace(/^\/+|\/+$/g, "") : "";
  const ref_ = typeof ref === "string" && ref ? ref.trim() : null;

  const cap = Math.max(1, Math.min(optInt(maxEntries) ?? REPO_CONTENTS_DEFAULT_MAX_ENTRIES, REPO_CONTENTS_MAX_ENTRIES));
  const timeoutSec = ctx.requestTimeout ?? 25;

  // One repo-scoped prefix for EVERY endpoint this tool builds, so the
  // contents and blob builders cannot drift apart in how they encode the
  // repo segment (#1215 review).
  const encodedRepo = repo.split("/").map((part) => encodeURIComponent(part)).join("/");
  const repoPrefix = `/repos/${encodeEndpointSegment(encodedRepo)}`;

  const contentsEndpoint = (p: string, r: string | null): string => {
    const encodedPath = p ? p.split("/").map((part) => encodeURIComponent(part)).join("/") : "";
    let endpoint = `${repoPrefix}/contents/${encodeEndpointSegment(encodedPath)}`.replace(/\/+$/, "");
    if (r !== null) endpoint += `?ref=${encodeEndpointSegment(encodeURIComponent(r))}`;
    return endpoint;
  };

  // File preflight: find the parent directory listing and locate the entry so
  // a file read goes through the blob endpoint (directory listings never
  // return file bytes).
  let expectedType = "dir";
  let blobSha: string | null = null;
  if (path_) {
    const idx = path_.lastIndexOf("/");
    const parentPath = idx > 0 ? path_.slice(0, idx) : "";
    const basename = idx > 0 ? path_.slice(idx + 1) : path_;
    let parentData: unknown;
    try {
      const res = await forgeGet(ctx, contentsEndpoint(parentPath, ref_));
      if (res.error !== undefined) throw new Error("preflight status");
      parentData = res.data;
    } catch {
      return { error: "Repository contents file preflight failed" };
    }
    if (!Array.isArray(parentData)) return { error: "Repository contents file preflight failed" };
    const matches = parentData.filter(
      (item) => item !== null && typeof item === "object" && (item as Obj).name === basename,
    );
    if (matches.length !== 1) return { error: "Repository contents file preflight failed" };
    const entry = matches[0] as Obj;
    expectedType = entry.type;
    if (expectedType === "file") {
      blobSha = entry.sha;
      if (typeof blobSha !== "string" || !REPO_CONTENTS_BLOB_SHA_RE.test(blobSha)) {
        return { error: "Repository contents file preflight failed" };
      }
    } else if (expectedType !== "dir") {
      return { error: "Repository contents file preflight failed" };
    }
  }

  const endpoint = blobSha
    ? `${repoPrefix}/git/blobs/${blobSha}`
    : contentsEndpoint(path_, ref_);
  let data: unknown;
  try {
    const res = await forgeGet(ctx, endpoint);
    if (res.error !== undefined) {
      return { error: res.error };
    }
    data = res.data;
  } catch (exc) {
    const err = exc as Error;
    if (err?.name === "AbortError") {
      return { error: `GitHub contents API timed out after ${timeoutSec}s` };
    }
    return { error: err?.message ?? String(exc) };
  }

  if (Array.isArray(data)) {
    if (expectedType !== "dir") return { error: "Repository contents file preflight failed" };
    const entries = data
      .filter((item) => item !== null && typeof item === "object" && ["file", "dir", "symlink", "submodule"].includes((item as Obj).type))
      .map((item: Obj) => ({
        path: item.path ?? "",
        type: item.type === "dir" ? "directory" : item.type,
      }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const truncated = entries.length > cap;
    return { repo, path: path_, type: "directory", entries: entries.slice(0, cap), truncated };
  }
  if (data === null || typeof data !== "object") {
    return { error: "GitHub contents API returned an unexpected response" };
  }
  const payload = data as Obj;
  if (expectedType !== "file" || payload.encoding !== "base64") {
    return { error: "Repository contents file preflight failed" };
  }
  const rawContent = payload.content;
  if (payload.encoding !== "base64" || typeof rawContent !== "string") {
    return { repo, path: path_, type: "file", error: "Binary or unavailable file content" };
  }
  let decoded: Buffer;
  try {
    decoded = Buffer.from(rawContent, "base64");
  } catch {
    return { repo, path: path_, type: "file", error: "Invalid file content encoding" };
  }
  if (decoded.includes(0)) {
    return { repo, path: path_, type: "file", binary: true, truncated: false };
  }
  const text = decoded.toString("utf8");
  // Round-trip check: invalid UTF-8 survives a Buffer round-trip with
  // replacement chars, which Python's strict decode would have rejected.
  if (Buffer.from(text, "utf8").toString("base64") !== decoded.toString("base64")) {
    return { repo, path: path_, type: "file", binary: true, truncated: false };
  }
  return { repo, path: path_, type: "file", content: text, ...sourceClip(payload, decoded.length) };
}

function sourceClip(payload: Obj, bytes: number) {
  return payload.truncated === true || (payload.size !== undefined && payload.size !== bytes) ? { truncated: true } : {};
}

/** Contents API file decode for `gh_api` (#913): a file object is one base64
 * string ~33% larger than the file, so any byte-slice of the compact JSON is
 * unreadable to the model. Decoding mirrors `repoContents` (NUL and
 * invalid-UTF-8 round-trip checks) over the FULL file; the text path returns
 * the complete decoded text for masking before window selection.
 * Returns null for anything that is not a
 * base64 file object — directory listings and every other endpoint keep the
 * raw compact-JSON response. */
function decodeGhApiContentsFile(data: unknown): Obj | null {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return null;
  const payload = data as Obj;
  if (payload.type !== "file" || payload.encoding !== "base64" || typeof payload.content !== "string") return null;
  const path = typeof payload.path === "string" ? payload.path : "";
  const sha = typeof payload.sha === "string" ? payload.sha : "";
  const decoded = Buffer.from(payload.content, "base64");
  const size = typeof payload.size === "number" ? payload.size : decoded.length;
  if (decoded.includes(0)) {
    return { path, sha, size, binary: true, truncated: false };
  }
  const text = decoded.toString("utf8");
  // Round-trip check: invalid UTF-8 survives a Buffer round-trip with
  // replacement chars, which the strict decode would have rejected.
  if (Buffer.from(text, "utf8").toString("base64") !== decoded.toString("base64")) {
    return { path, sha, size, binary: true, truncated: false };
  }
  return { path, sha, size, content: text, ...sourceClip(payload, decoded.length) };
}

/** A response payload that still carries base64-encoded bytes after the
 * Contents-file decode declined it (#1215 review). The Contents API file
 * object is claimed above; anything else with a base64 `content` field is
 * encoded source (a Git blob, or another endpoint answering with bytes)
 * whose credential shapes the redactor cannot see.
 *
 * The scan visits every node at any depth and the encoding comparison is
 * case-insensitive: the guard is the last line against encoded bytes reaching
 * the conversation, so a payload nested in an array or an object, or spelled
 * `BASE64`, must not walk past it (#1215 review). The traversal is iterative
 * and unbounded — a depth-capped scan lets a payload below the cap reach the
 * model unmasked (#1215 review round 3). */
function isBase64ContentPayload(data: unknown): boolean {
  const stack: unknown[] = [data];
  while (stack.length > 0) {
    const current = stack.pop();
    if (Array.isArray(current)) {
      for (const item of current) stack.push(item);
      continue;
    }
    if (current === null || typeof current !== "object") continue;
    const payload = current as Obj;
    if (typeof payload.encoding === "string" && payload.encoding.toLowerCase() === "base64" && typeof payload.content === "string") {
      return true;
    }
    for (const value of Object.values(payload)) stack.push(value);
  }
  return false;
}

export async function readFile(input: string, ctx: ToolContext, offset?: number | null, limit?: number | null): Promise<Obj> {
  const pinned = exactSourceRevision(ctx) && ctx.trackedIndex != null;
  const guarded = pinned ? null : resolveWorkspacePath(input, ctx.workspaceRoot);
  const indexed = pinned ? pinnedWorkspacePath(input, ctx) : null;
  if (guarded?.error) return { error: guarded.error };
  if (indexed?.error) return { error: indexed.error };
  const relative = indexed?.relative ?? workspaceRel(guarded!.path!, ctx.workspaceRoot);
  if (ctx.trackedIndex && !ctx.trackedIndex.files.has(relative)) {
    return { error: UNTRACKED_PATH_ERROR };
  }
  // #1015: bind source-derived reads to the committed tree at the bound
  // revision. A checkout at HEAD may have files modified on disk during
  // build/test/preparation; reading from the working tree and stamping
  // `committed_source` would let `authorizesLiteralClaim(provenance, HEAD)`
  // succeed for a literal that does not exist at HEAD. `git show <rev>:<p>`
  // returns the literal bytes from the committed tree — byte-identity with
  // the blob at that revision — so a literal claim against that provenance
  // cannot authorize a phantom claim. #F2: when an exact revision IS
  // pinned, the working tree is a DIFFERENT tree than the pin — the read
  // refuses with an error result instead of serving other-tree bytes.
  // Unpinned callers (no exact SHA bound) keep the working-tree behavior;
  // the caller stamps `untrusted_text` so a downstream verifier cannot
  // authorize.
  const committed = await readCommittedFileBytes(relative, ctx.sourceRevision, ctx);
  const bound = committed.ok;
  let content: string;
  let captureTruncated = false;
  if (committed.ok) {
    content = committed.text;
    captureTruncated = committed.truncated;
  } else if (typeof ctx.sourceRevision === "string" && SOURCE_REVISION_SHA_RE.test(ctx.sourceRevision)) {
    return { error: `pinned revision ${ctx.sourceRevision} could not serve ${relative} (${committed.error}); refusing working-tree bytes from another tree` };
  } else {
    try {
      content = fs.readFileSync(guarded!.path!, "utf8");
    } catch (e) {
      return { error: String(e) };
    }
  }
  if (pinned) {
    // Masking a partial capture can miss a credential that crosses the cut.
    if (captureTruncated) return { error: "Pinned source exceeds the read capture limit; use scoped git_grep or changed_file_diff" };
    return pinnedFileWindow(content, relative, input, ctx, offset, limit);
  }
  const window = fileWindow(content, relative, offset, limit, ctx.maxResponseBytes ?? 12000, true);
  return { ...window, committed: bound, truncated: captureTruncated || window.truncated };
}

async function compareWithHead(file: string, text: string, ctx: ToolContext) {
  if (!/\.(?:ya?ml|json)$/i.test(file) || !ctx.trackedIndex?.files.has(file) || Buffer.byteLength(text) > COMPARISON_BYTES) return;
  if (!ctx.sourceRevision || !SOURCE_REVISION_SHA_RE.test(ctx.sourceRevision) || SENSITIVE_PATH_RE.test(file)) return;
  try {
    if (pinnedWorkspacePath(file, ctx).error) return;
    const head = await readCommittedFileBytes(file, ctx.sourceRevision, ctx);
    if (!head.ok || head.truncated) return;
    const changes = compareMappingKeys(text, head.text, /\.json$/i.test(file));
    if (changes && Buffer.byteLength(pyDumpsSorted(changes)) <= Math.min(4096, (ctx.maxResponseBytes ?? 12000) / 3)) {
      return changes;
    }
  } catch {
    // A comparison failure must not discard the requested source window.
    return;
  }
}

function sameRepoContentsWithRef(endpoint: string, currentRepo: string | undefined, file: Obj): boolean {
  if (!currentRepo || file.truncated) return false;
  const [route, query, extra] = endpoint.replace(/^\/?(?:repos\/)?/, "").split("?");
  return extra === undefined && route === `${currentRepo}/contents/${file.path}` && /^ref=[\w./-]+$/.test(query ?? "");
}

// Derived evidence cannot authorize literal claims or displace the requested source.
function attachComparison(
  result: Obj,
  comparison: unknown,
  tool: string,
  provenance: EvidenceProvenance,
  cap: number,
): { result: Obj; provenance: EvidenceProvenance } {
  const comparisonProvenance = untrustedTextProvenance(provenance.file, provenance.redactionCount);
  const enriched = { ...result, comparison };
  const envelope = Buffer.byteLength(pyDumpsSorted({ tool, status: "ok", result: enriched, provenance: comparisonProvenance }), "utf8");
  if (envelope <= cap) return { result: enriched, provenance: comparisonProvenance };
  if (Buffer.byteLength(pyDumpsSorted({ tool, status: "ok", result, provenance })) <= cap) return { result, provenance };

  // The source alone would be cut mid-JSON. Fit the masked prefix and comparison together.
  const marker = "\n[truncated]";
  const source = result.truncated && result.content.endsWith(marker) ? result.content.slice(0, -marker.length) : result.content;
  const page = (chunk: string) => ({
    ...enriched, content: chunk + marker, truncated: true,
    ...(result.range ? { range: { ...result.range, lines: splitKeepEnds(chunk).length } } : {}),
  });
  const { chunk } = fitWindowToSerializedCap(Buffer.from(source), 0, cap, { tool, provenance: comparisonProvenance }, page);
  if (!chunk) return { result, provenance };
  return { result: page(chunk), provenance: comparisonProvenance };
}

function fileWindow(content: string, file: string, offset: number | null | undefined, limit: number | null | undefined, cap: number, local = false) {
  // Mask before selecting lines or bytes so a window cannot expose part of a secret.
  const full = redactSourceTextDetailed(content, file);
  const lines = offset == null && limit == null ? null : splitKeepEnds(full.text);
  const start = Math.max((offset || 1) - 1, 0);
  const selected = lines ? lines.slice(start, limit == null ? undefined : start + Math.max(0, limit)).join("") : full.text;
  const retained = local ? pyCodepointSlice(selected, 12000) : selected;
  const bytes = Buffer.from(retained);
  const clipped = bytes.length > cap;
  const text = clipped ? bytes.subarray(0, utf8SequenceStart(bytes, cap)).toString("utf8") : retained;
  return {
    content: clipped ? `${text}\n[truncated]` : text,
    redactionCount: full.redactionCount,
    truncated: clipped || selected !== retained,
    ...(lines ? { range: { offset: start + 1, lines: splitKeepEnds(text).length, total_lines: lines.length } } : {}),
  };
}

/** Python `str.splitlines(keepends=True)` for the line-window read. Splits on
 * \n, \r\n, \r (the terminators that matter for source files) and keeps them. */
function splitKeepEnds(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\n") {
      out.push(text.slice(start, i + 1));
      start = i + 1;
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") continue; // \r\n terminates at the \n
      out.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

/** fnmatch.fnmatchcase equivalent for the two match targets (relative POSIX
 * path and basename): `*` and `?` wildcards, `[seq]` classes, no shell. */
function fnmatchCase(name: string, pattern: string): boolean {
  let rx = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "*") rx += "[^/]*";
    else if (ch === "?") rx += "[^/]";
    else if (ch === "[") {
      // Translate a [...] class; an unterminated `[` is a literal.
      let j = i + 1;
      let cls = "";
      if (pattern[j] === "!" || pattern[j] === "^") {
        cls += "^";
        j++;
      }
      let closed = false;
      for (; j < pattern.length; j++) {
        if (pattern[j] === "]") {
          closed = true;
          break;
        }
        cls += (pattern[j] ?? "").replace(/[\\\]]/g, "\\$&");
      }
      if (!closed) {
        rx += "\\[";
        continue;
      }
      rx += `[${cls}]`;
      i = j;
    } else rx += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  try {
    return new RegExp(`^${rx}$`).test(name);
  } catch {
    return false;
  }
}

export function findFiles(pattern: string, ctx: ToolContext, scope = ".", maxResults: unknown = FIND_FILES_DEFAULT_MAX): Obj {
  if (!pattern || typeof pattern !== "string") return { error: "Missing 'pattern' argument" };
  const pinned = exactSourceRevision(ctx);
  if (pinned) {
    if (!ctx.trackedIndex) return { error: "Pinned repository index unavailable" };
    const checkedScope = pinnedWorkspacePath(scope, ctx);
    if (checkedScope.error) return { error: checkedScope.error };
    const scopeRel = checkedScope.relative!;
    if (scopeRel !== "." && !ctx.trackedIndex.dirs.has(scopeRel)) return { error: `Path is not a directory: ${scope}` };
    const rawCap = optInt(maxResults) ?? FIND_FILES_DEFAULT_MAX;
    const cap = Math.max(1, Math.min(rawCap, FIND_FILES_MAX_CAP));
    const matches = [...ctx.trackedIndex.files].filter((rel) => {
      if (pinnedWorkspacePath(rel, ctx).error) return false;
      if (scopeRel !== "." && !rel.startsWith(`${scopeRel}/`)) return false;
      return fnmatchCase(rel, pattern) || fnmatchCase(path.posix.basename(rel), pattern);
    }).sort();
    const files = matches.slice(0, cap);
    return { files, total: files.length, truncated: matches.length > cap };
  }
  const guarded = resolveWorkspacePath(scope, ctx.workspaceRoot);
  if (guarded.error) return { error: guarded.error };
  const scopePath = guarded.path!;
  if (!fs.statSync(scopePath).isDirectory()) return { error: `Path is not a directory: ${scope}` };
  const root = fs.realpathSync(ctx.workspaceRoot);
  if (path.relative(root, scopePath).split(path.sep).includes(".git")) return { error: "Path inside .git is not searchable" };
  const rawCap = optInt(maxResults) ?? FIND_FILES_DEFAULT_MAX;
  const cap = Math.max(1, Math.min(rawCap, FIND_FILES_MAX_CAP));
  const matches: string[] = [];
  const walk = (dir: string) => {
    let dirEntries: fs.Dirent[];
    try { dirEntries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of dirEntries) {
      if (ent.name === ".git") continue;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!ent.isSymbolicLink()) walk(abs);
      } else if (ent.isFile() && !ent.isSymbolicLink()) {
        const rel = path.relative(root, abs).split(path.sep).join("/");
        if (ctx.trackedIndex && !ctx.trackedIndex.files.has(rel)) continue;
        if (fnmatchCase(rel, pattern) || fnmatchCase(ent.name, pattern)) matches.push(rel);
      }
    }
  };
  walk(scopePath);
  matches.sort();
  const files = matches.slice(0, cap);
  return { files, total: files.length, truncated: matches.length > cap };
}

export function listTree(input: unknown, ctx: ToolContext, depthValue: unknown = 2, maxValue: unknown = 200): Obj {
  const relPath = typeof input === "string" && input ? input : ".";
  const pinned = exactSourceRevision(ctx);
  if (pinned) {
    if (!ctx.trackedIndex) return { error: "Pinned repository index unavailable" };
    const checked = pinnedWorkspacePath(relPath, ctx);
    if (checked.error) return { error: checked.error };
    const requested = checked.relative!;
    const index = ctx.trackedIndex;
    const isDir = requested === "." || index.dirs.has(requested);
    const isFile = index.files.has(requested);
    if (!isDir && !isFile) return { error: `Path not found: ${relPath}` };
    if (isFile) return { entries: [{ path: requested, type: "file" }], total: 1, truncated: false };
    const depth = Math.max(1, Math.min(optInt(depthValue) ?? 2, 4));
    const cap = Math.max(1, Math.min(optInt(maxValue) ?? 200, 500));
    const prefix = requested === "." ? "" : `${requested}/`;
    const candidates = new Set<string>();
    for (const dir of index.dirs) if (dir.startsWith(prefix) && dir !== requested) candidates.add(dir);
    for (const file of index.files) if (file.startsWith(prefix)) candidates.add(file);
    const entries: Obj[] = [];
    let truncated = false;
    for (const rel of [...candidates].sort()) {
      if (pinnedWorkspacePath(rel, ctx).error) continue;
      const level = (requested === "." ? rel : rel.slice(prefix.length)).split("/").length;
      if (level > depth) continue;
      if (entries.length >= cap) { truncated = true; break; }
      entries.push({ path: rel, type: index.dirs.has(rel) ? "dir" : "file" });
    }
    return { entries, total: entries.length, truncated };
  }
  const guarded = resolveWorkspacePath(relPath, ctx.workspaceRoot);
  if (guarded.error) return { error: guarded.error };
  const resolved = guarded.path!;
  const root = fs.realpathSync(ctx.workspaceRoot);
  if (!fs.existsSync(resolved)) return { error: `Path not found: ${relPath}` };
  if (path.relative(root, resolved).split(path.sep).includes(".git")) return { error: "Path inside .git is not listable" };
  const depth = Math.max(1, Math.min(optInt(depthValue) ?? 2, 4));
  const cap = Math.max(1, Math.min(optInt(maxValue) ?? 200, 500));
  if (!fs.statSync(resolved).isDirectory()) {
    if (ctx.trackedIndex && !ctx.trackedIndex.files.has(workspaceRel(resolved, ctx.workspaceRoot))) return { error: UNTRACKED_PATH_ERROR };
    return { entries: [{ path: path.relative(root, resolved).split(path.sep).join("/"), type: "file" }], total: 1, truncated: false };
  }
  const entries: Obj[] = [];
  let truncated = false;
  const relOf = (dir: string): string => dir === resolved ? "." : path.relative(root, dir).split(path.sep).join("/");
  const walk = (dir: string, level: number) => {
    if (level > depth) return;
    let children: fs.Dirent[];
    try { children = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)); } catch { return; }
    for (const child of children) {
      if (entries.length >= cap) { truncated = true; return; }
      if (child.name === ".git" || child.isSymbolicLink()) continue;
      const abs = path.join(dir, child.name);
      const isDir = child.isDirectory();
      if (ctx.trackedIndex && !(isDir ? ctx.trackedIndex.dirs : ctx.trackedIndex.files).has(relOf(abs))) continue;
      entries.push({ path: relOf(abs), type: isDir ? "dir" : "file" });
      if (isDir) walk(abs, level + 1);
    }
  };
  walk(resolved, 1);
  return { entries, total: entries.length, truncated };
}

function workspaceRel(resolved: string, workspaceRoot: string): string {
  return path.relative(fs.realpathSync(workspaceRoot), resolved).split(path.sep).join("/");
}

/** Turn a resolved path into a git pathspec: repo-relative when possible. */
function grepPathspec(resolved: string, workspaceRoot: string): string {
  const root = fs.realpathSync(workspaceRoot);
  const rel = path.relative(root, resolved).split(path.sep).join("/");
  return rel || ".";
}

/** Consume a raw `git grep -z` stream into match records (port of
 * `_parse_grep_z_records`). A text record is `path\0lineno\0content\n`; a
 * binary match carries no NUL; malformed trailing output is kept as a
 * binary-style record so the redaction pass fails closed. When `git grep`
 * was invoked against a specific tree (`git grep <rev> -- <pattern>`), the
 * path field is prefixed by `<rev>:` — strip that prefix so the redaction
 * policy and the model-visible match line see the real workspace-relative
 * path, not a colon-prefixed tree identifier. */
export function parseGrepZRecords(stdout: string): Array<{ kind: "text"; path: string; lineno: string; content: string } | { kind: "binary"; line: string }> {
  const records: Array<{ kind: "text"; path: string; lineno: string; content: string } | { kind: "binary"; line: string }> = [];
  const n = stdout.length;
  let i = 0;
  while (i < n) {
    if (stdout.startsWith("Binary file ", i)) {
      const newline = stdout.indexOf("\n", i);
      const binaryLine = stdout.slice(i, newline === -1 ? n : newline);
      if (/^Binary file (.*) matches$/.test(binaryLine)) {
        records.push({ kind: "binary", line: binaryLine });
        i = newline === -1 ? n : newline + 1;
        continue;
      }
    }
    const nul1 = stdout.indexOf("\0", i);
    const nul2 = nul1 !== -1 ? stdout.indexOf("\0", nul1 + 1) : -1;
    if (nul2 === -1) {
      const newline = stdout.indexOf("\n", i);
      records.push({ kind: "binary", line: stdout.slice(i, newline === -1 ? n : newline) });
      i = newline === -1 ? n : newline + 1;
      continue;
    }
    let newline = stdout.indexOf("\n", nul2 + 1);
    if (newline === -1) newline = n;
    const rawPath = stdout.slice(i, nul1);
    records.push({
      kind: "text",
      path: stripRevisionPrefix(rawPath),
      lineno: stdout.slice(nul1 + 1, nul2),
      content: stdout.slice(nul2 + 1, newline),
    });
    i = newline + 1;
  }
  return records;
}

/** Strip a `<sha>:` prefix `git grep <rev>` prepends to every match path.
 * Only strips a full 40/64-char hex SHA; leaves an un-prefixed path (or any
 * other leading bytes) untouched. */
function stripRevisionPrefix(rawPath: string): string {
  const colon = rawPath.indexOf(":");
  if (colon <= 0) return rawPath;
  const prefix = rawPath.slice(0, colon);
  if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(prefix)) return rawPath.slice(colon + 1);
  return rawPath;
}

/** Re-check every match's own path against the same sensitive-path policy:
 * the resolver only guards the scope the model asked for, so a broad scope
 * can still match a tracked `.env`/`.pem` descendant. */
export function redactGrepRecord(
  rec: { kind: "text"; path: string; lineno: string; content: string } | { kind: "binary"; line: string },
  workspaceRoot: string,
): string {
  if (rec.kind === "binary") {
    const m = /^Binary file (.*) matches$/.exec(rec.line);
    if (m && resolveWorkspacePath(m[1]!, workspaceRoot).error) {
      return "[redacted: sensitive path]";
    }
    return rec.line;
  }
  const err = resolveWorkspacePath(rec.path, workspaceRoot).error;
  if (err === null) return `${rec.path}:${rec.lineno}:${redactSourceText(rec.content, rec.path)}`;
  return `${rec.path}:${rec.lineno}:[redacted: sensitive path]`;
}

export async function gitGrep(pattern: string, ctx: ToolContext, scope?: unknown, maxResults: unknown = GIT_GREP_DEFAULT_MAX_RESULTS, mode = "matches", offset = 1, options: { literal?: boolean; excludePath?: string } = {}): Promise<Obj> {
  if (mode !== "matches" && mode !== "counts") return { error: "Expected matches or counts" };
  if (!Number.isSafeInteger(offset) || offset < 1) return { error: "Expected a positive offset" };
  const start = offset - 1;
  const cap = clampGrepMaxResults(maxResults);
  // Extended regex: `a|b` alternates, the dialect models write. Under git's
  // basic-regex default `FOO|BAR` silently matched nothing. A pattern that is
  // not a valid ERE (`foo(`) is retried once as a fixed string, noted in the
  // result (port of `git_grep`).
  const bound = exactSourceRevision(ctx);
  const pinned = bound && ctx.trackedIndex != null;
  const argv = ["git", "grep", ...(mode === "counts" ? ["-c", "-I"] : pinned ? ["-n", "-I"] : ["-n"]), "-z", options.literal ? "-F" : "-E", "-e", pattern];
  // Only the pinned tree can support committed-source claims.
  if (bound) argv.push(ctx.sourceRevision as string);
  if (pinned) {
    const requested = scope == null || scope === "" ? "." : String(scope);
    if (pinnedWorkspacePath(requested, ctx).error) return { error: UNTRACKED_PATH_ERROR };
    argv.push("--");
    if (requested !== ".") argv.push(`:(top,literal)${requested}`);
  } else {
    const text = scope == null ? "" : String(scope).trim();
    if (text) {
      const guarded = resolveWorkspacePath(text, ctx.workspaceRoot);
      if (guarded.error) return { error: guarded.error };
      argv.push("--", grepPathspec(guarded.path!, ctx.workspaceRoot));
    } else argv.push("--", ".");
  }
  if (options.excludePath !== undefined) {
    if (!pinned || pinnedWorkspacePath(options.excludePath, ctx).error || !ctx.trackedIndex?.files.has(options.excludePath)) {
      return { error: "Expected a file in the pinned repository for exclude_path" };
    }
    argv.push(`:(top,literal,exclude)${options.excludePath}`);
  }
  const timeout = ctx.requestTimeout ?? 15;
  let r = await processOutput(ctx, argv, timeout);
  if (r.status === "timeout") return { error: `git grep timed out after ${timeout}s` };
  if (r.status === "spawn_error") return { error: r.launchError ?? "git grep failed to start" };
  let note: string | null = null;
  if (r.exitCode !== 0 && r.exitCode !== 1) {
    if (options.literal) return { error: `git grep failed: ${toText(r.stderr).trim()}` };
    const fixedArgs = [...argv];
    fixedArgs[argv.indexOf("-E")] = "-F";
    const fixed = await processOutput(ctx, fixedArgs, timeout);
    if (fixed.status === "timeout") return { error: `git grep timed out after ${timeout}s` };
    if (fixed.status === "spawn_error") return { error: fixed.launchError ?? "git grep failed to start" };
    if (fixed.exitCode !== 0 && fixed.exitCode !== 1) {
      return { error: `git grep failed: ${toText(r.stderr).trim()}` };
    }
    r = fixed;
    note = "pattern is not a valid extended regex; searched as a fixed string";
  }
  const raw = toText(r.stdout);
  const out: Obj = {};
  let total = 0;
  if (mode === "counts") {
    // Git -c -z emits path NUL count LF. A path can itself contain LF.
    const counts = [];
    const row = /([^\0]+)\0(\d+)\n/y;
    let consumed = 0;
    for (let match; (match = row.exec(raw)); ) {
      consumed = row.lastIndex;
      const file = stripRevisionPrefix(match[1]!);
      if (pinned && (!eligiblePinnedPath(file) || !ctx.trackedIndex?.files.has(file))) continue;
      if (total++ < start || counts.length >= cap) continue;
      if (pinned) {
        counts.push({ path: redactText(file), count: Number(match[2]) });
        continue;
      }
      counts.push(resolveWorkspacePath(file, ctx.workspaceRoot).error
        ? { redacted: true } : { path: redactText(file), count: Number(match[2]) });
    }
    if (consumed !== raw.length && !r.stdoutTruncated) return { error: "Malformed grep counts" };
    out.counts = counts;
  } else {
    let records = parseGrepZRecords(raw);
    // A partial final record cannot be redacted reliably.
    if (r.stdoutTruncated) records.pop();
    if (pinned) records = records.filter((rec) => rec.kind === "text" && eligiblePinnedPath(rec.path) && ctx.trackedIndex?.files.has(rec.path));
    total = records.length;
    out.matches = records.slice(start, start + cap).map((rec) => pinned && rec.kind === "text"
      ? `${rec.path}:${rec.lineno}:${redactSourceText(rec.content, rec.path)}`
      : redactGrepRecord(rec, ctx.workspaceRoot));
  }
  out.truncated = r.stdoutTruncated === true || start > 0 || total > cap;
  if (!r.stdoutTruncated && out.truncated) out.total = total;
  if (start + cap < total) out.next_offset = start + cap + 1;
  if (r.stdoutTruncated) out.capture_truncated = true;
  if (note) out.note = note;
  return out;
}

export function clampGrepMaxResults(value: unknown, defaultValue = GIT_GREP_DEFAULT_MAX_RESULTS): number {
  const n = optInt(value);
  if (n === null) return defaultValue;
  return Math.max(1, Math.min(n, GIT_GREP_MAX_RESULTS_LIMIT));
}

export async function gitLog(scope: string, ctx: ToolContext, maxCount = 20): Promise<Obj> {
  const argv = ["git", "log", `-n${maxCount}`, "--no-color", "--date=short", "--pretty=format:%h %ad %an %s"];
  if (exactSourceRevision(ctx) && ctx.trackedIndex) {
    argv.push(ctx.sourceRevision!, "--");
    const checked = pinnedWorkspacePath(scope || ".", ctx);
    if (checked.error) return { error: checked.error };
    if (checked.relative !== ".") argv.push(`:(top,literal)${checked.relative}`);
  } else if (scope) {
    const guarded = resolveWorkspacePath(scope, ctx.workspaceRoot);
    if (guarded.error) return { error: guarded.error };
    argv.push("--", guarded.path!);
  }
  const t = ctx.requestTimeout ?? 15;
  const r = await processOutput(ctx, argv, t);
  const error = processError(r, t, "git log");
  if (error) return { error };
  return { log: toText(r.stdout).trim().split(/\r?\n/).slice(0, maxCount), truncated: r.stdoutTruncated === true };
}

export async function gitBlame(input: string, ctx: ToolContext, start?: number | null, end?: number | null): Promise<Obj> {
  const bound = exactSourceRevision(ctx);
  const pinned = bound && ctx.trackedIndex;
  if (pinned && (pinnedWorkspacePath(input, ctx).error || !pinned.files.has(input))) return { error: UNTRACKED_PATH_ERROR };
  const guarded = pinned ? { path: input, error: null } : resolveWorkspacePath(input, ctx.workspaceRoot);
  if (guarded.error) return { error: guarded.error };
  const argv = ["git", "blame", "-w"];
  if (start != null && end != null) {
    // Python int() coercion: a non-integer range is a clean error, not NaN.
    if (!Number.isInteger(Number(start)) || !Number.isInteger(Number(end))) {
      return { error: `invalid literal for int() with base 10: '${String(start)}'` };
    }
    argv.push("-L", `${Number(start)},${Number(end)}`);
  }
  // #1015: when the harness bound an exact revision, attribute lines against
  // THAT commit (`git blame <rev> -- <path>`), not the working tree. By
  // default `git blame` prints the working-tree content of the file, even
  // when `-w` is set; with a SHA, blame against the bound revision is the
  // only way the displayed bytes are guaranteed to equal the blob at that
  // revision. Without a SHA, blame runs against the working tree as before.
  if (bound) argv.push(ctx.sourceRevision as string);
  argv.push("--", guarded.path!);
  const t = ctx.requestTimeout ?? 15;
  const r = await processOutput(ctx, argv, t);
  const error = processError(r, t, "git blame");
  if (error) return { error };
  return { blame: toText(r.stdout), truncated: r.stdoutTruncated === true };
}

export async function webFetch(url: string, ctx: ToolContext): Promise<Obj> {
  let current = url;
  const allowed = ctx.allowedHosts ?? [];
  const fetcher = ctx.deps.fetch ?? createToolFetch();
  const resolver = ctx.deps.resolver ?? systemResolver;
  for (let hop = 0; hop <= 10; hop++) {
    let parsed: URL;
    try {
      parsed = new URL(current);
    } catch {
      return { error: `URL scheme '' is not allowed; only http and https are permitted` };
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { error: `URL scheme '${parsed.protocol.replace(":", "")}' is not allowed; only http and https are permitted` };
    }
    const host = parsed.hostname.toLowerCase();
    if (!allowlistedHost(host, allowed)) {
      return {
        error: hop > 0 ? `Redirect to disallowed host: ${host}` : `Host not allowlisted: ${host}`,
      };
    }
    const resolved = await resolvePublicAddresses(host.replace(/^\[/, "").replace(/\]$/, ""), resolver);
    if (resolved === null) {
      return {
        error: hop > 0 ? `Redirect to non-public host: ${host}` : `Host resolves to non-public addresses: ${host}`,
      };
    }
    let res: NetworkResponse;
    try {
      res = await fetcher(current, {
        headers: { "User-Agent": USER_AGENT },
        timeoutMs: (ctx.requestTimeout ?? 25) * 1000,
        redirect: "manual",
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      });
    } catch (e) {
      return { error: String(e) };
    }
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      if (hop === 10) return { error: "Too many redirects" };
      const location = res.headers?.location ?? res.headers?.Location;
      if (!location) return { error: "Redirect response missing Location" };
      current = new URL(location, current).toString();
      continue;
    }
    // urllib semantics: a non-2xx FINAL response raises HTTPError, so its body
    // never becomes tool evidence. Non-redirect 3xx (e.g. 304) fails the same
    // way — only a 2xx body is content.
    if (res.status < 200 || res.status > 299) {
      return { error: `HTTP Error ${res.status}: ${httpReason(res.status)}` };
    }
    // Node's text() decoding replaces invalid sequences, matching v2's
    // errors="replace" decode. The fixed 10k-codepoint slice discards
    // fetched bytes when the body is longer: report it so the executor
    // envelope's payload carries the incomplete state (#1657 round 10).
    const sliced = pyCodepointSlice(res.body, 10000);
    // #1782: when the chain moved, report the TERMINAL URL the validated
    // hop loop actually landed on. The chain is executor-attested (every
    // Location was re-validated against the source-host allowlist above),
    // so the terminal surface is a fact about the acquisition, not about
    // any fetched body — the evidence ledger reads registry redirect
    // assertions off it. Absent when nothing redirected (the requested URL
    // is already the terminal surface). The echo passes the SAME masking as
    // the payload body before its bounded slice (mask-before-truncate,
    // #926 order): a Location carrying userinfo or a secret-shaped token
    // reaches the conversation masked, and a masked identity then fails the
    // ledger's exact-URL grammar closed rather than carrying the secret.
    return {
      content: sliced,
      truncated: sliced !== res.body,
      ...(hop > 0 ? { finalUrl: redactText(current).slice(0, 1024) } : {}),
    };
  }
  return { error: "Too many redirects" };
}

export async function webSearch(query: string, ctx: ToolContext): Promise<Obj> {
  if (!ctx.searchUrl) return { error: "Search is not configured (no search_url)." };
  // v2 appends `q` + `format=json` with urlencode (application/x-www-form-urlencoded);
  // the separator mirrors urlparse(search_url).query: "&" when a query exists.
  const params = new URLSearchParams();
  params.set("q", query);
  params.set("format", "json");
  const existingQuery = ctx.searchUrl.split("?")[1] ?? "";
  const sep = existingQuery ? "&" : "?";
  const full = `${ctx.searchUrl}${sep}${params.toString()}`;
  let data: Obj;
  try {
    const res = await (ctx.deps.fetch ?? defaultFetch)(full, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      redirect: "manual",
      timeoutMs: (ctx.requestTimeout ?? 20) * 1000,
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    });
    // urllib semantics: a non-2xx response raises HTTPError before any body
    // parsing — a valid JSON error body is still an error, never evidence.
    if (res.status < 200 || res.status > 299) {
      return { error: `HTTP Error ${res.status}: ${httpReason(res.status)}` };
    }
    data = JSON.parse(res.body);
  } catch (e) {
    return { error: String(e) };
  }
  const results: Obj[] = [];
  for (const item of ((data.results ?? []) as unknown[]).slice(0, ctx.maxSearchResults ?? 5)) {
    if (item === null || typeof item !== "object") continue;
    const record = item as Obj;
    let resultUrl = String(record.url ?? "");
    // Strip non-http(s) result URLs to prevent LFI/SSRF via search results.
    try {
      const parsedUrl = new URL(resultUrl);
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") resultUrl = "";
    } catch {
      // Unparseable URL: scheme unknown — keep as-is (v2 keeps it too).
    }
    results.push({
      title: pyCodepointSlice(String(record.title ?? ""), 300),
      url: resultUrl,
      snippet: pyCodepointSlice(String(record.content ?? ""), 500),
    });
  }
  return { results };
}

export async function runCommand(command: string, ctx: ToolContext): Promise<Obj> {
  const name = (command || "").trim();
  const argv = ALLOWED_COMMANDS[name];
  if (!argv) {
    return {
      error: `Command not allowlisted. Use one of: ${commandCatalogMarkdown()}`,
    };
  }
  const t = ctx.requestTimeout ?? 30;
  const r = await processOutput(ctx, argv, t);
  if (r.status === "timeout") {
    return {
      error: `Command timed out after ${t}s`,
      stdout: maskAndTruncate(toText(r.stdout).trim(), Number.MAX_SAFE_INTEGER).text,
      stderr: maskAndTruncate(toText(r.stderr).trim(), Number.MAX_SAFE_INTEGER).text,
      command: name,
    };
  }
  if (r.status === "spawn_error") return { error: r.launchError ?? "Command failed to start", command: name };
  // The subprocess capture caps its own pipes: when output bytes were
  // discarded there, the payload must carry that state too (#1657 round 10).
  return {
    stdout: maskAndTruncate(toText(r.stdout).trim(), Number.MAX_SAFE_INTEGER).text,
    stderr: maskAndTruncate(toText(r.stderr).trim(), Number.MAX_SAFE_INTEGER).text,
    truncated: r.stdoutTruncated === true || r.stderrTruncated === true,
    exit_code: r.exitCode,
    command: name,
  };
}

/** Compact Python-JSON serialization with ensure_ascii=True — what
 * `json.dumps(data, separators=(",", ":"))` produces for the gh_api response
 * payload (the model re-prefills tool results every round, so compactness is
 * the point; ensure_ascii matches v2 byte-for-byte). */
const pyCompactJson = pyDumpsCompact;

function projectGhApiResponse(endpoint: string, data: unknown): { data: unknown; projected: boolean } {
  const path = endpoint.split("?", 1)[0]!.replace(/^\/+|\/+$/g, "");
  const parts = path.split("/");
  if (parts[0] === "repos") parts.shift();
  const route = parts.slice(2);
  const record = (value: unknown): value is Obj => value !== null && typeof value === "object" && !Array.isArray(value);
  const pick = (value: Obj, keys: string[]): Obj => Object.fromEntries(keys.filter((key) => Object.hasOwn(value, key)).map((key) => [key, value[key]]));
  const releaseKeys = ["tag_name", "name", "published_at", "html_url", "body", "draft", "prerelease"];
  if (route[0] === "releases" && (route.length === 1 || (route.length === 2 && route[1] !== "assets") || (route.length === 3 && route[1] === "tags"))) {
    if (record(data)) return { data: pick(data, releaseKeys), projected: true };
    if (route.length === 1 && Array.isArray(data) && data.every(record)) return { data: data.map((item) => pick(item, releaseKeys)), projected: true };
  }
  if (route[0] === "compare" && route.length === 2 && record(data)) {
    const result = pick(data, ["html_url", "status", "ahead_by", "behind_by", "total_commits"]);
    if (Array.isArray(data.commits)) result.commits = data.commits.map((commit: unknown) => {
      if (!record(commit)) return commit;
      const entry = pick(commit, ["sha", "html_url"]);
      if (record(commit.commit)) entry.commit = pick(commit.commit, ["message"]);
      return entry;
    });
    if (Array.isArray(data.files)) result.files = data.files.map((file: unknown) => record(file) ? pick(file, ["filename", "status", "additions", "deletions", "changes", "previous_filename"]) : file);
    return { data: result, projected: true };
  }
  return { data, projected: false };
}

/** #1994 review: the loop enforces the response cap against the SERIALIZED
 * result (`pyDumpsSorted` of the whole `{tool, status, result, provenance}`
 * envelope), and JSON escaping can expand raw bytes — a window that fits the
 * raw cap can still overflow the envelope and be truncated mid-JSON.
 * Binary-search the largest byte window whose exact serialized envelope
 * still fits the cap, measured with the same serialization the loop applies. */
function fitWindowToSerializedCap(
  masked: Buffer,
  startByte: number,
  cap: number,
  envelope: { tool: string; provenance?: unknown },
  build: (chunk: string, endByte: number) => Obj,
): { chunk: string; endByte: number } {
  const envelopeBytes = (endByte: number): number => {
    const chunk = masked.subarray(startByte, endByte).toString("utf8");
    const serialized = envelope.provenance === undefined
      ? { tool: envelope.tool, status: "ok", result: build(chunk, endByte) }
      : { tool: envelope.tool, status: "ok", result: build(chunk, endByte), provenance: envelope.provenance };
    return Buffer.byteLength(pyDumpsSorted(serialized), "utf8");
  };
  const snap = (end: number): number => (end < masked.length ? utf8SequenceStart(masked, end) : end);
  const full = snap(Math.min(masked.length, startByte + cap));
  if (envelopeBytes(full) <= cap) {
    return { chunk: masked.subarray(startByte, full).toString("utf8"), endByte: full };
  }
  let lo = startByte;
  let hi = full;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (envelopeBytes(snap(mid)) <= cap) lo = mid;
    else hi = mid;
  }
  // The envelope alone can exceed the cap (path + SHAs + resume text); an
  // empty window is the floor — the loop's own truncation is the last resort.
  lo = snap(lo);
  if (envelopeBytes(lo) > cap) return { chunk: "", endByte: startByte };
  return { chunk: masked.subarray(startByte, lo).toString("utf8"), endByte: lo };
}

function pinnedFileWindow(content: string, file: string, input: string, ctx: ToolContext, offset?: number | null, limit?: number | null): Obj {
  const masked = redactSourceTextDetailed(content, file);
  const lines = splitKeepEnds(masked.text);
  const start = Math.max(0, (offset || 1) - 1);
  const requested = Math.max(0, Math.min(lines.length - start, limit ?? lines.length));
  const cap = ctx.maxResponseBytes ?? 12000;
  const provenance = provenanceFor(masked.redactionCount, input, ctx.sourceRevision ?? null);
  const envelope = { tool: "read_file", status: "ok", provenance };
  const build = (text: string, count: number, partialLine = false): Obj => ({
    content: text,
    range: { offset: start + 1, lines: count, total_lines: lines.length },
    truncated: partialLine || start > 0 || count < lines.length,
    ...(partialLine ? { partial_last_line: true } : {}),
    ...(count > 0 && start + count < lines.length ? { next_offset: start + count + 1 } : {}),
  });
  const page = (count: number) => build(lines.slice(start, start + count).join(""), count);
  const fits = (result: Obj) => Buffer.byteLength(pyDumpsSorted({ ...envelope, result })) <= cap;
  let result = page(requested);
  if (!fits(result)) {
    let low = 0, high = requested;
    while (high - low > 1) {
      const mid = Math.floor((low + high) / 2);
      if (fits(page(mid))) low = mid;
      else high = mid;
    }
    result = page(low);
    if (low === 0 && requested > 0) {
      const partial = (chunk: string) => build(chunk, 1, true);
      const { chunk } = fitWindowToSerializedCap(Buffer.from(lines[start]!), 0, cap, envelope, partial);
      if (!chunk) return { error: "Source line cannot fit the tool response budget" };
      result = partial(chunk);
    }
    if (!fits(result)) return { error: "Source page cannot fit the tool response budget" };
  }
  return { ...result, redactionCount: masked.redactionCount, committed: true };
}

/**
 * Execute a single tool request and return the result dict — the port of
 * `execute_tool_request`. Every tool result passes redaction + byte caps
 * before it reaches the loop or corpus; executor-level errors become
 * `{"status": "error", "result": {"error": ...}}`, never an exception.
 */
export async function executeToolRequest(tool: string, args: Obj, ctx: ToolContext): Promise<Obj> {
  const toolResult: Obj = { tool, status: "error", result: {} };
  const cap = ctx.maxResponseBytes ?? 12000;
  // Every wrapper cap reports its own clipping into the result payload, so
  // completeness is decided at the executor boundary and never guessed by
  // downstream evidence layers (#1657 round 10). Repository source content
  // (file reads, grep matches, blame) uses the source-safe policy (#876): it
  // must survive structurally, masking only literal credential values, never
  // identifier/property/assignment syntax.
  try {
    let result: Obj;
    let provenance: EvidenceProvenance | undefined;
    switch (tool) {
      case "read_skill": {
        const path = typeof args.path === "string" ? args.path : "";
        if (!isRepositorySkillPath(path) || !ctx.skillRef || !ctx.allowedSkills?.includes(path)) throw new Error("Skill path is not in the trusted-base catalog");
        // #1043 (review): the distinct-skill budget is enforced here, at
        // execution, synchronously before the read — parallel same-round
        // requests (executeToolRequests is Promise.all) cannot race past it
        // because the check-and-reserve block contains no await. Only a
        // successful read consumes the budget; repeat reads of an
        // already-counted skill stay allowed.
        const readSkills = ctx.skillsRead;
        if (readSkills !== undefined && !readSkills.has(path) && readSkills.size >= SKILL_LIMITS.loadedSkills) {
          throw new Error(`Repository skill read limit reached (${SKILL_LIMITS.loadedSkills} distinct skills per review)`);
        }
        let content: string | null;
        try {
          content = readRepositorySkillStrict(ctx.skillRef, ctx.workspaceRoot, path);
        } catch (error) {
          // #2072: an infrastructure git failure on a catalogued skill is not
          // a deterministic absence — tell the engine so it blanks the
          // fingerprint the catalog proved present.
          if (error instanceof RepositorySkillsError) ctx.onSkillReadFailure?.();
          throw error;
        }
        if (content === null) {
          // The path passed the catalog allowlist at this exact ref, so a
          // missing body is an anomaly, not a deterministic absence: fail
          // closed the same way as an infrastructure error.
          ctx.onSkillReadFailure?.();
          throw new Error("Trusted-base skill could not be read");
        }
        // #1043 (review, third pass): the slot is claimed only after EVERY
        // validation succeeds — a read that fails the serialized-size check
        // below must not consume one of the loadedSkills slots, or a
        // rejected read would silently shrink the model's usable budget.
        // Masking still runs over the full text; the deterministic
        // `bytesPerSkill` catalog cap is the bound.
        const fullBody = maskAndTruncateSource(content, Number.MAX_SAFE_INTEGER, path).text;
        result = { path, content: fullBody, source: "trusted-base", content_complete: true };
        // #1043 (review, second pass): the append budget binds the SERIALIZED
        // result, and JSON escaping can expand raw bytes up to 6×. Measure
        // the exact `pyDumpsSorted` text `Conversation.addToolResult` will
        // re-serialize and fail the read explicitly when it cannot fit — a
        // successful `content_complete: true` response is never a truncated
        // fragment.
        if (Buffer.byteLength(pyDumpsSorted(result), "utf8") > SKILL_RESULT_MAX_BYTES) {
          throw new Error(`Serialized repository skill exceeds the ${SKILL_RESULT_MAX_BYTES}-byte tool-result budget; refusing to truncate`);
        }
        readSkills?.add(path);
        provenance = untrustedTextProvenance(path);
        break;
      }
      case "read_file": {
        const p = args.path ?? "";
        if (!p) throw new Error("Missing 'path' argument");
        const res = await readFile(p, ctx, optInt(args.offset), optInt(args.limit));
        if (res.error) throw new Error(res.error);
        result = { content: res.content, truncated: res.truncated };
        if (res.range) result.range = res.range;
        if (res.next_offset !== undefined) result.next_offset = res.next_offset;
        if (res.partial_last_line) result.partial_last_line = true;
        // #1015: `readFile` reads from the committed tree at `sourceRevision`
        // when possible, so a literal claim against this provenance can be
        // byte-verified against the same revision. When the read fell back to
        // the working tree (no SHA, file not in tree, git transport failure),
        // the bytes are no longer revision-bound — degrade to untrusted_text
        // so `authorizesLiteralClaim` cannot succeed for a claim whose
        // authoritative bytes are not in evidence.
        provenance = res.committed
          ? provenanceFor(res.redactionCount, p, ctx.sourceRevision ?? null)
          : provenanceForWorkingTreeFallback(p);
        break;
      }
      case "find_files": {
        const pattern = args.pattern ?? "";
        if (!pattern) throw new Error("Missing 'pattern' argument");
        const rawMax = args.max_results;
        const maxResults = rawMax === null || rawMax === undefined ? FIND_FILES_DEFAULT_MAX : optInt(rawMax);
        const res = findFiles(pattern, ctx, args.path || ".", maxResults);
        if (res.error) throw new Error(res.error);
        result = { files: res.files, total: res.total, truncated: res.truncated };
        break;
      }
      case "list_tree": {
        const res = listTree(args.path || ".", ctx, optInt(args.depth), optInt(args.max_entries));
        if (res.error) throw new Error(res.error);
        // Byte cap applied at row boundaries: measure each serialized row and
        // never split an entry at a byte cut. A single oversized entry yields
        // an empty array with truncated=true.
        const entries: Obj[] = res.entries;
        const kept: Obj[] = [];
        let truncated: boolean = res.truncated;
        if (cap > 0) {
          let arrayBytes = 2; // the `[]` brackets
          for (const e of entries) {
            const rowBytes = Buffer.byteLength(pyCompactJson(e), "utf8");
            const added = rowBytes + (kept.length > 0 ? 1 : 0);
            if (arrayBytes + added > cap) {
              truncated = true;
              break;
            }
            kept.push(e);
            arrayBytes += added;
          }
        }
        result = { entries: kept, total: kept.length, truncated };
        break;
      }
      case "git_log": {
        const maxCount = Math.max(1, Math.min(optInt(args.max_count) || 20, 100));
        const res = await gitLog(args.path || "", ctx, maxCount);
        if (res.error) throw new Error(res.error);
        const log = maskAndTruncate(res.log.join("\n"), cap);
        result = { log: log.text, truncated: log.truncated || res.truncated === true };
        break;
      }
      case "git_blame": {
        const p = args.path ?? "";
        if (!p) throw new Error("Missing 'path' argument");
        const res = await gitBlame(p, ctx, optInt(args.start), optInt(args.end));
        if (res.error) throw new Error(res.error);
        const det = maskAndTruncateSourceDetailed(res.blame, cap, p);
        result = { blame: det.text, truncated: det.truncated || res.truncated === true };
        // #1015: blame bound to the committed tree at `sourceRevision` is
        // byte-true to that revision; without a SHA, blame ran against the
        // working tree and cannot claim literal authority.
        const blameBound = typeof ctx.sourceRevision === "string" && SOURCE_REVISION_SHA_RE.test(ctx.sourceRevision);
        provenance = blameBound
          ? provenanceFor(det.redactionCount, p, ctx.sourceRevision ?? null)
          : provenanceForWorkingTreeFallback(p);
        break;
      }
      case "git_grep": {
        const pattern = args.pattern ?? "";
        if (!pattern) throw new Error("Missing 'pattern' argument");
        const maxResults = clampGrepMaxResults(args.max_results);
        const offset = args.offset === undefined ? 1 : optInt(args.offset) ?? 0;
        if (args.exclude_path !== undefined && typeof args.exclude_path !== "string") throw new Error("Expected a string for exclude_path");
        const res = await gitGrep(pattern, ctx, args.path, maxResults, args.mode, offset, {
          literal: args.literal === true,
          ...(args.exclude_path !== undefined ? { excludePath: args.exclude_path } : {}),
        });
        if (res.error) throw new Error(res.error);
        result = res;
        if (res.counts) {
          provenance = untrustedTextProvenance(null);
        } else {
          // Keep each Git record on one line so offsets survive masking.
          const lines = res.matches.map((row: string) => row.replaceAll("\n", "\\n"));
          const det = redactSourceTextDetailed(lines.join("\n"));
          result.matches = lines.length ? det.text.split(/\r?\n/) : [];
          if (result.matches.length !== lines.length) throw new Error("Cannot page masked grep records");
          const bound = typeof ctx.sourceRevision === "string" && SOURCE_REVISION_SHA_RE.test(ctx.sourceRevision);
          provenance = bound ? provenanceFor(det.redactionCount, null, ctx.sourceRevision ?? null) : provenanceForWorkingTreeFallback(null);
        }
        const rows = result.counts ?? result.matches;
        const fits = () => Buffer.byteLength(pyDumpsSorted({ tool, status: "ok", result, provenance })) <= cap;
        if (fits()) break;
        result.truncated = true;
        // Find the longest whole-record prefix without repeatedly serializing the entire page.
        const field = result.counts ? "counts" : "matches";
        let low = 1, high = rows.length;
        while (low < high) {
          const mid = Math.floor((low + high) / 2);
          result[field] = rows.slice(0, mid);
          result.next_offset = offset + mid;
          if (fits()) low = mid + 1;
          else high = mid;
        }
        if (rows.length > 1) {
          const kept = Math.max(1, low - 1);
          result[field] = rows.slice(0, kept);
          result.next_offset = offset + kept;
        }
        if (!fits()) {
          if (!result.matches?.length) throw new Error("File count exceeds response limit");
          const page = (chunk: string) => ({ ...result, matches: [chunk + "[truncated]"] });
          const { chunk } = fitWindowToSerializedCap(Buffer.from(rows[0]), 0, cap, { tool, provenance }, page);
          if (!chunk) throw new Error("Grep match exceeds response limit");
          result = page(chunk);
        }
        break;
      }
      case "repo_contents": {
        const repo = args.repo ?? "";
        if (!repo) throw new Error("Missing 'repo' argument");
        const rawMaxEntries = args.max_entries;
        const maxEntries = rawMaxEntries === null || rawMaxEntries === undefined ? REPO_CONTENTS_DEFAULT_MAX_ENTRIES : optInt(rawMaxEntries) ?? REPO_CONTENTS_DEFAULT_MAX_ENTRIES;
        const contentsPath = args.path ?? "";
        const res = await repoContents(repo, contentsPath, args.ref, ctx, maxEntries);
        if (res.error) throw new Error(res.error);
        if (res.type === "file" && "content" in res) {
          const offset = optInt(args.offset);
          const { redactionCount, ...window } = fileWindow(res.content, contentsPath, offset, optInt(args.limit), Math.min(cap, REPO_CONTENTS_MAX_BYTES));
          result = { ...res, ...window, truncated: window.truncated || res.truncated === true };
          // Only an explicit SHA-shaped ref is an exact revision; a branch
          // name or default-branch read fails closed to null.
          const revision = typeof args.ref === "string" && REVISION_SHA_RE.test(args.ref) ? args.ref : null;
          provenance = provenanceFor(redactionCount, contentsPath, revision);
          if (!res.truncated && ctx.currentRepo && res.repo === ctx.currentRepo && typeof args.ref === "string" && args.ref.trim() && (offset ?? 1) <= 1) {
            const comparison = await compareWithHead(res.path, res.content, ctx);
            if (comparison) ({ result, provenance } = attachComparison(result, comparison, tool, provenance, cap));
          }
        } else if (res.type === "directory" && cap > 0) {
          const entries: Obj[] = res.entries;
          const kept: Obj[] = [];
          let used = 2;
          for (const entry of entries) {
            const rowBytes = Buffer.byteLength(pyCompactJson(entry), "utf8");
            const added = rowBytes + (kept.length > 0 ? 1 : 0);
            if (used + added > cap) break;
            kept.push(entry);
            used += added;
          }
          result = { ...res, entries: kept, truncated: (res.truncated ?? false) || kept.length < entries.length };
        } else {
          result = res;
        }
        break;
      }
      case "gh_api": {
        const endpoint = args.endpoint ?? "";
        if (!endpoint) throw new Error("Missing 'endpoint' argument");
        const res = await ghApi(endpoint, ctx);
        if (res.error) throw new Error(res.error);
        const contentsFile = decodeGhApiContentsFile(res.data);
        if (contentsFile) {
          if (typeof contentsFile.content === "string") {
            const offset = optInt(args.offset);
            const { redactionCount, ...window } = fileWindow(contentsFile.content, contentsFile.path, offset, optInt(args.limit), cap);
            result = { ...contentsFile, ...window, truncated: window.truncated || contentsFile.truncated === true };
            const revision = typeof contentsFile.sha === "string" && contentsFile.sha ? contentsFile.sha : null;
            provenance = provenanceFor(redactionCount, contentsFile.path, revision);
            if ((offset ?? 1) <= 1 && sameRepoContentsWithRef(endpoint, ctx.currentRepo, contentsFile)) {
              const comparison = await compareWithHead(contentsFile.path, contentsFile.content, ctx);
              if (comparison) ({ result, provenance } = attachComparison(result, comparison, tool, provenance, cap));
            }
          } else {
            result = contentsFile;
          }
          break;
        }
        const data = res.data;
        // A payload that still carries a base64 `content` field here is one
        // the Contents-file decode did not claim (#1215 review): a Git blob
        // (`repos/o/r/git/blobs/<sha>`) or any other endpoint answering with
        // encoded bytes. Emitting it verbatim would hand the model
        // base64-encoded source bytes — the redactor cannot match a
        // credential inside them, so it would reach the conversation intact.
        // Refuse instead; blob bytes are served by `repo_contents`, which
        // knows the file path and masks the decoded bytes.
        if (isBase64ContentPayload(data)) {
          throw new Error("Refusing response with base64-encoded content payload");
        }
        let text = "";
        let responseTruncated = false;
        let projected = false;
        if (data !== null && typeof data === "object") {
          // The module invariant: every result passes secret redaction + a
          // byte cap before it reaches the conversation (#1210 review). The
          // forge payload is untrusted data — mask the FULL text first so a
          // credential straddling the cap is masked whole (#926 order).
          const projection = projectGhApiResponse(endpoint, data);
          const body = maskAndTruncate(pyCompactJson(projection.data), cap);
          text = body.text;
          responseTruncated = body.truncated;
          projected = projection.projected;
        }
        result = { response: text, truncated: responseTruncated, ...(projected ? { projected: true } : {}) };
        break;
      }
      case "web_fetch": {
        const url = args.url ?? "";
        if (!url) throw new Error("Missing 'url' argument");
        const res = await webFetch(url, ctx);
        if (res.error) throw new Error(res.error);
        const fetched = maskAndTruncate(res.content, cap);
        // Completeness ORs every actual clip stage: webFetch's fixed
        // codepoint slice of the fetched body plus this wrapper byte cap
        // (#1657 round 10 — fetched-and-discarded bytes must not read as
        // a complete acquisition receipt).
        // #1782: the executor-attested terminal URL travels with the payload.
        // The evidence ledger reads the registry redirect assertion off it,
        // so dropping it here would leave the redirect authority unreachable
        // in production (the ledger only ever sees this envelope).
        result = {
          content: fetched.text,
          truncated: res.truncated === true || fetched.truncated,
          ...(typeof res.finalUrl === "string" ? { finalUrl: res.finalUrl } : {}),
        };
        break;
      }
      case "web_search": {
        const query = args.query ?? "";
        if (!query) throw new Error("Missing 'query' argument");
        const res = await webSearch(query, ctx);
        if (res.error) throw new Error(res.error);
        const listed = maskAndTruncate(pyCompactJson(res.results), cap);
        result = { results: listed.text, truncated: listed.truncated };
        break;
      }
      case "run_command": {
        const command = args.command ?? "";
        if (!command) throw new Error("Missing 'command' argument");
        const res = await runCommand(command, ctx);
        if (res.error) throw new Error(res.error);
        const out = maskAndTruncate(res.stdout, cap);
        const err = maskAndTruncate(res.stderr, cap);
        result = {
          stdout: out.text,
          stderr: err.text,
          truncated: res.truncated === true || out.truncated || err.truncated,
          exit_code: res.exit_code,
          command: res.command,
        };
        break;
      }
      case "changed_file_diff": {
        const range = ctx.snapshotRange;
        if (range === undefined || range === null) {
          throw new Error("changed_file_diff unavailable: no verified snapshot range for this run");
        }
        const rawPage = args.inventory_page;
        if (rawPage != null || args.inventory_start != null) {
          // Inventory pagination mode: bounded pages of the verified
          // manifest, so names omitted from a truncated initial prompt stay
          // retrievable. Page entries are PR-authored names; the loop's
          // untrusted-data fence carries them.
          const page = Math.max(1, Math.trunc(Number(rawPage)) || 1);
          const rawSize = args.inventory_page_size;
          const size = rawSize === undefined || rawSize === null
            ? 50
            : Math.min(200, Math.max(1, Math.trunc(Number(rawSize)) || 50));
          const start = Number(args.inventory_start ?? (page - 1) * size);
          if (!Number.isSafeInteger(start) || start < 0) throw new Error("invalid inventory offset");
          const files = range.inventory.slice(start, start + size).map((file) => ({
            filename: file.filename,
            status: file.status,
            additions: file.additions,
            deletions: file.deletions,
            ...(file.previousFilename !== null ? { previous_filename: file.previousFilename } : {}),
          }));
          provenance = untrustedTextProvenance("changed-file-inventory");
          const build = (): Obj => ({
            files, page, page_size: size, total_files: range.inventory.length,
            total_pages: Math.max(1, Math.ceil(range.inventory.length / size)),
            truncated: start + files.length < range.inventory.length,
            ...(start + files.length < range.inventory.length ? { next_inventory_start: start + files.length } : {}),
            ...(start >= range.inventory.length && range.inventory.length > 0 ? { page_beyond_end: true } : {}),
          });
          const hadFiles = files.length > 0;
          while (files.length > 0 && Buffer.byteLength(pyDumpsSorted({ tool, status: "ok", result: build(), provenance })) > cap) files.pop();
          if (hadFiles && files.length === 0) throw new Error("inventory entry cannot fit the response budget");
          result = build();
          break;
        }
        const p = typeof args.path === "string" ? args.path : "";
        if (p === "") throw new Error("Missing 'path' argument");
        // Literal membership in the complete manifest. EITHER inventory path
        // of a rename is a literal entry, so rename evidence is retrievable
        // from both sides; the diff itself is always served for the
        // DESTINATION path, and a match via the rename origin discloses both
        // names in the result.
        const entry = range.inventory.find((file) => file.filename === p || file.previousFilename === p);
        if (entry === undefined) {
          throw new Error(`path is not in the reviewed change inventory (literal match required): ${p}`);
        }
        const blobSide = args.blob_side === "base" || args.blob_side === "head" ? args.blob_side : null;
        if (blobSide !== null) {
          if (blobSide === "head" && entry.status === "deleted") throw new Error("file deleted; only the base blob exists");
          const revision = blobSide === "base" ? range.mergeBaseSha : range.headSha;
          const blobPath = blobSide === "base" ? (entry.previousFilename ?? entry.filename) : entry.filename;
          if (!eligiblePinnedPath(blobPath)) throw new Error("Source path is not eligible for a snapshot read");
          const offset = Number(args.start_byte ?? 0);
          if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("invalid blob byte offset");
          const blob = await readSnapshotTextBlob(range.workspacePath, revision, blobPath, {
            ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
          });
          if (!blob.ok) throw new Error(`${blobSide}-side source unavailable (${blob.reason}); try the diff instead`);
          // Mask before paging so a page never contains an unmasked fragment of a redacted value.
          const masked = Buffer.from(redactSourceText(blob.text, blobPath), "utf8");
          const start = utf8SequenceStart(masked, offset);
          const build = (chunk: string, end: number): Obj => {
            return { path: entry.filename, blob_side: blobSide, revision, blob_path: blobPath,
              start_byte: start, blob_bytes: masked.length, content: chunk,
              truncated: end < masked.length, ...(end < masked.length ? { next_start_byte: end } : {}) };
          };
          provenance = untrustedTextProvenance(blobPath);
          const fitted = fitWindowToSerializedCap(masked, start, cap, { tool, provenance }, build);
          if (fitted.endByte === start && start < masked.length) throw new Error("blob page cannot fit the response budget");
          result = build(fitted.chunk, fitted.endByte);
          break;
        }
        const capture = await readFileDiffWindow(range.workspacePath, range.mergeBaseSha, range.headSha, entry.filename, {
          ...(entry.previousFilename !== null ? { previousFilename: entry.previousFilename } : {}),
          ...(range.windowBytes !== undefined ? { windowBytes: range.windowBytes } : {}),
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        });
        if (!capture.ok) {
          throw new Error(capture.reason === "invalid_path"
            ? `changed_file_diff refuses ${entry.filename}: the literal pathspec is not a plain path`
            : `changed_file_diff unavailable for ${entry.filename}: read_failed (typed source failure, no partial bytes served)`);
        }
        if (capture.captureTruncated) {
          // The patch exceeds the window bound: route to bounded immutable
          // base/head blob windows instead of reporting a dead end. Deleted
          // paths are base-only; renames resolve through the inventory's
          // old/new paths.
            result = {
              path: entry.filename,
              head_sha: range.headSha,
              merge_base_sha: range.mergeBaseSha,
              patch_exceeds_window_bound: true,
              patch_lower_bound_bytes: capture.lowerBoundBytes,
              window_bound_bytes: range.windowBytes ?? MAX_CHANGED_FILE_WINDOW_BYTES,
              blob_routes: {
                base: { revision: range.mergeBaseSha, path: entry.previousFilename ?? entry.filename },
                ...(entry.status !== "deleted"
                  ? { head: { revision: range.headSha, path: entry.filename } }
                  : {}),
              },
              truncated: true,
              incomplete: `the patch for ${entry.filename} exceeds the window bound (exact total unknown; at least ${(capture.lowerBoundBytes ?? 0)} bytes observed). Use blob_side="base" or "head" to read regular UTF-8 source within the blob size limit.`,
            };
            provenance = untrustedTextProvenance(entry.filename);
            break;
        }
        // Mask the FULL capture once before paging (#926 mask-then-truncate
        // order): a secret split across a window boundary is masked whole,
        // and every page the model sees is already redacted.
        const masked = Buffer.from(
          maskAndTruncateSourceDetailed(capture.captured.toString("utf8"), Number.MAX_SAFE_INTEGER, entry.filename).text,
          "utf8",
        );
        const rawStart = args.start_byte;
        const requestedStart = rawStart === undefined || rawStart === null
          ? 0
          : Math.max(0, Math.trunc(Number(rawStart)) || 0);
        // Byte-window continuation: pages are byte-bounded and snapped to
        // UTF-8 sequence boundaries, so a long line pages by bytes instead
        // of returning an over-cap line whole. Paging works past the per-file
        // excerpt bound — the window capture is what bounds a single read.
        // The window is then shrunk so the SERIALIZED envelope (what the
        // loop caps) stays within the bound — never truncated mid-JSON.
        const startByte = utf8SequenceStart(masked, requestedStart);
        const buildDiffResult = (chunk: string, endByte: number): Obj => {
          const atCaptureEnd = endByte >= masked.length;
          const truncated = !atCaptureEnd;
          return {
            path: entry.filename,
            ...(entry.filename !== p && entry.previousFilename !== null
              ? { previous_filename: entry.previousFilename, matched_via: "previous_filename" }
              : {}),
            head_sha: range.headSha,
            merge_base_sha: range.mergeBaseSha,
            start_byte: startByte,
            diff: chunk,
            truncated,
            diff_bytes: masked.length,
            ...(truncated
              ? {
                next_start_byte: endByte,
                incomplete: `diff for ${entry.filename} continues — call changed_file_diff again with start_byte=${endByte} for the next window`,
              }
              : {}),
          };
        };
        const fitted = fitWindowToSerializedCap(
          masked, startByte, cap,
          { tool, provenance: untrustedTextProvenance(entry.filename) },
          buildDiffResult,
        );
        if (fitted.endByte === startByte && startByte < masked.length) throw new Error("diff page cannot fit the response budget");
        result = buildDiffResult(fitted.chunk, fitted.endByte);
        // A range diff is not the head blob's bytes: conservative
        // untrusted_text provenance, never literal-claim authority.
        provenance = untrustedTextProvenance(entry.filename);
        break;
      }
      default:
        throw new Error(`Unknown tool: ${tool}`);
    }
    toolResult.status = "ok";
    toolResult.result = result;
    if (provenance !== undefined) toolResult.provenance = provenance;
  } catch (e) {
    toolResult.result = { error: e instanceof Error ? e.message : String(e) };
  }
  return toolResult;
}

export async function executeToolRequests(requests: Array<{ tool: string; args: Obj }>, ctx: ToolContext): Promise<Obj[]> {
  return Promise.all(requests.map(({ tool, args }) => executeToolRequest(tool, args, ctx)));
}
