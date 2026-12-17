/**
 * Trusted fork-authorization gate (`node dist/index.js fork-gate gate|verify`),
 * ported from `scripts/fork_review_gate.py` per `docs/audits/fork-gate-port.md`.
 *
 * Decides exclusively from live forge API state — never event-payload text —
 * and is default-deny: every validation failure is a visible error (exit 1),
 * never a silent proceed. Untrusted PR text (titles, bodies, refs) is parsed
 * and dropped; only static reasons, validated positive integers, and 40-hex
 * SHAs are emitted. Forge reads go through the shared origin-bound transport
 * (redirects refused, token header-only); no subprocess is ever spawned.
 */

import { appendFileSync, readFileSync } from "node:fs";
import { errorText, requestText, type FetchLike } from "../platform/http.js";
import { repoScopedUrl } from "../platform/repo-ref.js";
import { GITHUB_API_BASE, parsePlatformBaseUrl } from "../platform/urls.js";

export class ForkGateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ForkGateError";
  }
}

export interface ForkGateDeps {
  /** Test seam: the same override `GitHubAdapterOptions.fetchImpl` uses. */
  fetchImpl?: FetchLike | undefined;
}

export const FORK_GATE_LABEL_DEFAULT = "ai-review-fork";

// The gate's own strict shapes — deliberately NOT `SHA_RE` from repo-ref.ts
// (a looser ref-name pattern); the gate admits exactly 40-hex SHAs (py:76).
const GATE_SHA_RE = /^[0-9a-f]{40}$/;
const LABEL_RE = /^[A-Za-z0-9_-]{1,50}$/;
const REPOSITORY_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

// Static decision reasons — untrusted text is never interpolated into one.
export const REASON_NOT_PR_RUN = "triggering-workflow-was-not-a-pull-request-run";
export const REASON_UNSUPPORTED_CONCLUSION = "triggering-ci-run-conclusion-not-reviewable";
export const REASON_BAD_HEAD_SHA = "triggering-head-sha-missing-or-malformed";
export const REASON_NOT_AUTHORIZED = "ai-review-fork-label-not-present";
export const REASON_AMBIGUOUS = "multiple-labeled-cross-repository-prs-for-head";
export const REASON_STALE_HEAD = "pr-head-advanced-past-triggering-run";
export const REASON_NOT_FORK = "pr-is-not-cross-repository";
export const REASON_NOT_OPEN = "pr-not-open";
export const REASON_BAD_PR_NUMBER = "pr-number-missing-or-malformed";
// Kept for taxonomy parity with py:86/92/94; intentionally never emitted —
// the emit path uses `saw_other_reason or REASON_NOT_AUTHORIZED`, verify
// prints prose, and a malformed label raises instead.

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Safe-integer positives only: `String()` must stay a plain integer, so a
 * value like 1e21 (an integer, but rendered "1e+21") can never reach a URL
 * or an output line. */
function positiveIntOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function sideRepo(pr: Record<string, unknown>, side: "head" | "base"): Record<string, unknown> {
  const outer = pr[side];
  if (!isRecord(outer)) return {};
  const repo = outer.repo;
  return isRecord(repo) ? repo : {};
}

function repoFullName(repo: Record<string, unknown>): string {
  const value = repo.full_name;
  if (!value) return "";
  return String(value).toLowerCase();
}

/** py:176–189: compare repo ids when both are integers, else full names
 * case-insensitively; an unresolvable name denies (same-repo) — a PR whose
 * head/base repos cannot be resolved can never authorize. */
export function crossRepository(pr: Record<string, unknown>): boolean {
  const headRepo = sideRepo(pr, "head");
  const baseRepo = sideRepo(pr, "base");
  const headId = headRepo.id;
  const baseId = baseRepo.id;
  if (Number.isInteger(headId) && Number.isInteger(baseId)) return headId !== baseId;
  const headName = repoFullName(headRepo);
  const baseName = repoFullName(baseRepo);
  if (headName === "" || baseName === "") return false;
  return headName !== baseName;
}

export function hasLabel(pr: Record<string, unknown>, label: string): boolean {
  const labels = pr.labels;
  if (!Array.isArray(labels)) return false;
  return labels.some((entry) => isRecord(entry) && entry.name === label);
}

function validatedHeadSha(pr: Record<string, unknown>): string {
  const head = pr.head;
  const sha = isRecord(head) ? head.sha : undefined;
  if (typeof sha !== "string" || !GATE_SHA_RE.test(sha)) {
    throw new ForkGateError("PR head SHA missing or malformed; refusing to proceed");
  }
  return sha;
}

function validatedPrNumber(pr: Record<string, unknown>): number {
  const number = positiveIntOrNull(pr.number);
  if (number === null) {
    throw new ForkGateError("PR number missing or malformed; refusing to proceed");
  }
  return number;
}

export interface ForkGateDecision {
  proceed: boolean;
  reason: string;
  prNumber: number;
  headSha: string;
}

function deny(reason: string): ForkGateDecision {
  return { proceed: false, reason, prNumber: 0, headSha: "" };
}

/** The shared decision core (py:227–239). SHA/number malformation raises —
 * it is an error, not a deny. */
export function decide(pr: Record<string, unknown>, label: string, expectedHeadSha: string | null): ForkGateDecision {
  if (pr.state !== "open") return deny(REASON_NOT_OPEN);
  if (!crossRepository(pr)) return deny(REASON_NOT_FORK);
  if (!hasLabel(pr, label)) return deny(REASON_NOT_AUTHORIZED);
  const headSha = validatedHeadSha(pr);
  const prNumber = validatedPrNumber(pr);
  if (expectedHeadSha !== null && headSha !== expectedHeadSha) return deny(REASON_STALE_HEAD);
  return { proceed: true, reason: "", prNumber, headSha };
}

// ---------------------------------------------------------------- forge

interface GateForgeConfig {
  /** Validated base (origin + optional path prefix), no trailing slash. */
  base: string;
  origin: string;
  /** Pre-formatted `Authorization` value; undefined when no token is set. */
  authorization: string | undefined;
}

const LOOPBACK_HOSTNAMES = new Set(["localhost", "ip6-localhost", "ip6-loopback"]);

/** Mirrors `pr_reviewer/forge.py:_is_loopback_host` — the only hosts a
 * cleartext `http://` base URL may name. */
function isLoopbackHost(hostname: string): boolean {
  const lowered = hostname.trim().toLowerCase();
  if (LOOPBACK_HOSTNAMES.has(lowered) || lowered === "::1") return true;
  const inner = lowered.startsWith("[") && lowered.endsWith("]") ? lowered.slice(1, -1) : lowered;
  if (inner === "::1") return true;
  const parts = inner.split(".");
  if (parts.length === 4 && parts.every((part) => /^[0-9]+$/.test(part))) {
    return Number(parts[0]) === 127;
  }
  return false;
}

/** Resolved lazily at the first read, so deny-before-API paths never touch
 * an invalid `GITHUB_API_URL` (py: parity with `_get_forge()` inside
 * `gh_api`). The token rides only the Authorization header. */
function resolveGateForge(env: NodeJS.ProcessEnv): GateForgeConfig {
  const raw = (env.GITHUB_API_URL ?? "").trim();
  let base: string;
  let origin: string;
  if (raw === "") {
    base = GITHUB_API_BASE;
    origin = new URL(base).origin;
  } else {
    let parsed;
    try {
      parsed = parsePlatformBaseUrl(raw, "GITHUB_API_URL");
    } catch (error) {
      throw new ForkGateError(errorText(error));
    }
    const target = new URL(parsed.origin);
    if (target.protocol === "http:" && !isLoopbackHost(target.hostname)) {
      throw new ForkGateError("invalid GITHUB_API_URL: non-loopback HTTP is not permitted");
    }
    base = parsed.base;
    origin = parsed.origin;
  }
  let token = "";
  for (const name of ["GITHUB_TOKEN", "GH_TOKEN"]) {
    const value = env[name] ?? "";
    if (value !== "") {
      token = value;
      break;
    }
  }
  return { base, origin, authorization: token === "" ? undefined : `Bearer ${token}` };
}

/** One repo-scoped JSON read. `endpoint` is the error-facing label and only
 * ever carries regex-validated components. Error texts stay token-free and
 * fixed-shape: no response body, no JSON.parse snippet, no redirect target. */
async function getJson(
  endpoint: string,
  url: string,
  config: GateForgeConfig,
  fetchImpl: FetchLike | undefined,
): Promise<unknown> {
  let status: number;
  let text: string;
  try {
    const result = await requestText(url, {
      allowedOrigin: config.origin,
      accept: "application/vnd.github+json",
      token: config.authorization,
      fetchImpl,
    });
    status = result.status;
    text = result.text;
  } catch (error) {
    throw new ForkGateError(`forge read ${endpoint} failed: ${errorText(error)}`);
  }
  if (status < 200 || status >= 300) {
    throw new ForkGateError(`forge read ${endpoint} failed: HTTP ${status}`);
  }
  // Empty body is Python's `None` case; invalid JSON must not interpolate
  // the SyntaxError text, which can quote response bytes.
  if (text === "") throw new ForkGateError(`forge read ${endpoint} returned non-JSON`);
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new ForkGateError(`forge read ${endpoint} failed: invalid JSON`);
  }
  if (!isRecord(data) && !Array.isArray(data)) {
    throw new ForkGateError(`forge read ${endpoint} returned non-JSON`);
  }
  return data;
}

interface GateReader {
  pull(repo: string, prNumber: number): Promise<Record<string, unknown>>;
  commitPulls(repo: string, headSha: string): Promise<number[]>;
}

function createGateReader(env: NodeJS.ProcessEnv, deps: ForkGateDeps): GateReader {
  let config: GateForgeConfig | null = null;
  const forge = (): GateForgeConfig => {
    if (config === null) config = resolveGateForge(env);
    return config;
  };
  return {
    async pull(repo: string, prNumber: number): Promise<Record<string, unknown>> {
      const resolved = forge();
      const endpoint = `repos/${repo}/pulls/${prNumber}`;
      const url = repoScopedUrl(resolved.base, repo, "/pulls/", String(prNumber));
      if (url === null) throw new ForkGateError(`forge read ${endpoint} failed: endpoint refused`);
      const data = await getJson(endpoint, url, resolved, deps.fetchImpl);
      if (!isRecord(data)) throw new ForkGateError("PR lookup returned a non-object payload");
      return data;
    },
    async commitPulls(repo: string, headSha: string): Promise<number[]> {
      const resolved = forge();
      const endpoint = `repos/${repo}/commits/${headSha}/pulls`;
      const url = repoScopedUrl(resolved.base, repo, "/commits/", `${headSha}/pulls`);
      if (url === null) throw new ForkGateError(`forge read ${endpoint} failed: endpoint refused`);
      const data = await getJson(endpoint, url, resolved, deps.fetchImpl);
      if (!Array.isArray(data)) {
        // Verbatim py:223 parity — the `{sha}` placeholder is literal text.
        throw new ForkGateError("commits/{sha}/pulls returned a non-array payload");
      }
      const numbers: number[] = [];
      for (const entry of data) {
        if (!isRecord(entry)) continue;
        const number = positiveIntOrNull(entry.number);
        if (number !== null) numbers.push(number);
      }
      return numbers;
    },
  };
}

// ---------------------------------------------------------------- outputs

/** The four gate output lines (py:242–256): appended to `GITHUB_OUTPUT` when
 * set, always printed. Non-proceeding runs emit empty pr_number/head_sha. */
function writeGateOutputs(env: NodeJS.ProcessEnv, decision: ForkGateDecision): void {
  const lines = [
    `proceed=${decision.proceed ? "true" : "false"}`,
    `reason=${decision.reason}`,
    `pr_number=${decision.proceed ? String(decision.prNumber) : ""}`,
    `head_sha=${decision.proceed ? decision.headSha : ""}`,
  ];
  const outputPath = env.GITHUB_OUTPUT;
  if (outputPath) appendFileSync(outputPath, `${lines.join("\n")}\n`, "utf8");
  for (const line of lines) process.stdout.write(`${line}\n`);
}

/** Static decision text only — untrusted PR content never reaches this. */
function notice(reason: string): void {
  const messages: Record<string, string> = {
    [REASON_NOT_AUTHORIZED]: "A maintainer must add the fork-review label to request a review.",
    [REASON_AMBIGUOUS]: "More than one pull request matched this commit. Request a review from the intended pull request.",
    [REASON_STALE_HEAD]: "A newer commit replaced the one selected for review.",
  };
  process.stderr.write(`Fork review skipped: ${reason}\n`);
  if (Object.hasOwn(messages, reason)) process.stderr.write(`::notice title=Fork review skipped::${messages[reason]}\n`);
}

// ---------------------------------------------------------------- inputs

function readEventPayload(eventFile: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(eventFile, "utf8");
  } catch (error) {
    // Local file state (path/syscall), not PR text.
    throw new ForkGateError(`cannot read event payload: ${errorText(error)}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new ForkGateError("cannot read event payload: invalid JSON");
  }
  if (!isRecord(data)) throw new ForkGateError("event payload is not a JSON object");
  return data;
}

function requireRepo(env: NodeJS.ProcessEnv): string {
  const repo = env.GITHUB_REPOSITORY ?? "";
  if (!REPOSITORY_RE.test(repo)) throw new ForkGateError("GITHUB_REPOSITORY missing or malformed");
  return repo;
}

function requireLabel(label: string): string {
  if (!LABEL_RE.test(label)) throw new ForkGateError("label name malformed");
  return label;
}

// ---------------------------------------------------------------- gate

function denyGate(env: NodeJS.ProcessEnv, reason: string): number {
  notice(reason);
  writeGateOutputs(env, deny(reason));
  return 0;
}

async function runGate(env: NodeJS.ProcessEnv, eventFile: string, label: string, reader: GateReader): Promise<number> {
  const event = readEventPayload(eventFile);
  const repo = requireRepo(env);

  const workflowRun = event.workflow_run;
  if (isRecord(workflowRun)) {
    if (workflowRun.event !== "pull_request") return denyGate(env, REASON_NOT_PR_RUN);
    if (workflowRun.conclusion !== "success" && workflowRun.conclusion !== "failure") {
      return denyGate(env, REASON_UNSUPPORTED_CONCLUSION);
    }
    const headSha = workflowRun.head_sha;
    if (typeof headSha !== "string" || !GATE_SHA_RE.test(headSha)) return denyGate(env, REASON_BAD_HEAD_SHA);

    const candidates = await reader.commitPulls(repo, headSha);
    const authorized: ForkGateDecision[] = [];
    let sawOtherReason = "";
    for (const number of candidates) {
      const decision = decide(await reader.pull(repo, number), label, headSha);
      if (decision.proceed) {
        authorized.push(decision);
      } else if (decision.reason !== REASON_NOT_AUTHORIZED) {
        // The candidate exists but is not reviewable (superseded/closed/
        // same-repo); a specific reason outranks the generic label one.
        sawOtherReason = decision.reason;
      }
    }
    if (authorized.length === 0) return denyGate(env, sawOtherReason || REASON_NOT_AUTHORIZED);
    const sole = authorized.length === 1 ? authorized[0] : undefined;
    if (sole === undefined) return denyGate(env, REASON_AMBIGUOUS);
    writeGateOutputs(env, { proceed: true, reason: "", prNumber: sole.prNumber, headSha: sole.headSha });
    return 0;
  }

  const pullRequest = event.pull_request;
  if (isRecord(pullRequest)) {
    const eventLabel = event.label;
    const labelName = isRecord(eventLabel) ? eventLabel.name : undefined;
    if (event.action !== "labeled" || labelName !== label) return denyGate(env, REASON_NOT_AUTHORIZED);
    const number = positiveIntOrNull(pullRequest.number);
    if (number === null) return denyGate(env, REASON_BAD_PR_NUMBER);
    // Authorization always comes from fresh API state, never the payload.
    const decision = decide(await reader.pull(repo, number), label, null);
    if (!decision.proceed) return denyGate(env, decision.reason);
    writeGateOutputs(env, decision);
    return 0;
  }

  throw new ForkGateError("event payload carries neither workflow_run nor pull_request");
}

// ---------------------------------------------------------------- verify

async function runVerify(
  env: NodeJS.ProcessEnv,
  prNumber: number,
  expectedSha: string,
  label: string,
  reader: GateReader,
): Promise<number> {
  const repo = requireRepo(env);
  let pr: Record<string, unknown>;
  try {
    pr = await reader.pull(repo, prNumber);
  } catch (error) {
    if (!(error instanceof ForkGateError)) throw error;
    process.stderr.write("ERROR: could not re-fetch the PR before spending model compute; refusing to proceed.\n");
    return 2;
  }
  if (pr.state !== "open") {
    process.stderr.write("ERROR: PR is no longer open; refusing to proceed.\n");
    return 3;
  }
  if (!crossRepository(pr)) {
    process.stderr.write("ERROR: PR is no longer cross-repository; refusing to proceed.\n");
    return 3;
  }
  if (!hasLabel(pr, label)) {
    // Interpolates the CLI-validated label constant, never PR text.
    process.stderr.write(`ERROR: the '${label}' label is no longer present; refusing to proceed.\n`);
    return 3;
  }
  const head = pr.head;
  const currentSha = isRecord(head) ? head.sha : undefined;
  if (typeof currentSha !== "string" || !GATE_SHA_RE.test(currentSha)) {
    process.stderr.write("ERROR: current head SHA unusable; refusing to proceed.\n");
    return 2;
  }
  if (currentSha !== expectedSha) {
    // Interpolates the CLI-validated 40-hex value only.
    process.stderr.write(`ERROR: PR head advanced past reviewed commit ${expectedSha}; not reviewing a superseded head.\n`);
    return 3;
  }
  return 0;
}

// ---------------------------------------------------------------- argv

/** Hand-rolled: no framework, and every field is validated before the first
 * network call. `--flag value` and `--flag=value` both parse; unknown or
 * unexpected tokens are refused with fixed texts (argv is never echoed). */
function parseFlags(allowed: ReadonlySet<string>, command: string, rest: string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === undefined || !arg.startsWith("--")) {
      throw new ForkGateError(`unexpected argument for '${command}'`);
    }
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (!allowed.has(name)) throw new ForkGateError(`unknown argument for '${command}'`);
    let value = eq === -1 ? undefined : arg.slice(eq + 1);
    if (value === undefined) {
      value = rest[i + 1];
      if (value === undefined) throw new ForkGateError(`${name} requires a value`);
      i++;
    }
    flags.set(name, value);
  }
  return flags;
}

/** argv after `fork-gate`. Returns the process exit code; throws
 * `ForkGateError` (printed `ERROR: <msg>`, exit 1) for every expected
 * failure. `verify` maps unusable/superseded PRs to exits 2/3 itself. */
export async function forkGateMain(argv: string[], env: NodeJS.ProcessEnv, deps: ForkGateDeps = {}): Promise<number> {
  const reader = createGateReader(env, deps);
  const [command, ...rest] = argv;

  if (command === "gate") {
    const flags = parseFlags(new Set(["--event-file", "--label"]), "gate", rest);
    const eventFile = flags.get("--event-file") ?? env.GITHUB_EVENT_PATH ?? "";
    if (eventFile === "") {
      throw new ForkGateError("no event payload available (--event-file or GITHUB_EVENT_PATH)");
    }
    const label = requireLabel(flags.get("--label") ?? FORK_GATE_LABEL_DEFAULT);
    return runGate(env, eventFile, label, reader);
  }

  if (command === "verify") {
    const flags = parseFlags(new Set(["--pr-number", "--expected-sha", "--label"]), "verify", rest);
    const prNumberText = flags.get("--pr-number");
    if (prNumberText === undefined) throw new ForkGateError("--pr-number is required");
    if (!/^[+-]?[0-9]+$/.test(prNumberText)) throw new ForkGateError("--pr-number must be an integer");
    const prNumber = Number(prNumberText);
    if (!Number.isSafeInteger(prNumber)) throw new ForkGateError("--pr-number must be an integer");
    const expectedSha = flags.get("--expected-sha");
    if (expectedSha === undefined) throw new ForkGateError("--expected-sha is required");
    if (!GATE_SHA_RE.test(expectedSha)) throw new ForkGateError("--expected-sha must be a 40-hex commit SHA");
    const label = requireLabel(flags.get("--label") ?? FORK_GATE_LABEL_DEFAULT);
    return runVerify(env, prNumber, expectedSha, label, reader);
  }

  throw new ForkGateError("usage: fork-gate <gate|verify> [flags]");
}