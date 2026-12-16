/**
 * Thin forge CLI adapter (`node dist/index.js forge <subcommand>`), ported
 * from `scripts/forge_cli.py` per the Python retirement audit.
 *
 * Reuses the shared origin-bound transport: token only in the Authorization
 * header, redirects refused, non-loopback plaintext refused, fixed
 * credential-free errors. Every printed value is checked against the
 * configured credential before reaching stdout.
 */

import { readFileSync } from "node:fs";
import { errorText, requestText, PlatformRequestError, type FetchLike } from "./http.js";
import { GITHUB_API_BASE, parsePlatformBaseUrl } from "./urls.js";

const EXIT_OK = 0;
const EXIT_ABSENT = 1;
const EXIT_ERROR = 2;

const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const REF_RE = /^[A-Za-z0-9._/-]+$/;
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const NUMBER_RE = /^[0-9]{1,18}$/;
const ERR_UNUSABLE_PAYLOAD = "unusable forge response";
const LOOPBACK_HOSTNAMES = new Set(["localhost", "ip6-localhost", "ip6-loopback"]);

class ForgeCliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ForgeCliError";
  }
}

class ForgeRequestError extends Error {
  readonly status: number | null;
  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = "ForgeRequestError";
    this.status = status;
  }
}

export interface ForgeCliDeps {
  fetchImpl?: FetchLike | undefined;
}

interface ForgeConfig {
  base: string;
  origin: string;
  token: string;
  authorization: string | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLoopbackHost(hostname: string): boolean {
  const lowered = hostname.trim().toLowerCase();
  if (LOOPBACK_HOSTNAMES.has(lowered) || lowered === "::1") return true;
  const inner = lowered.startsWith("[") && lowered.endsWith("]") ? lowered.slice(1, -1) : lowered;
  if (inner === "::1") return true;
  const parts = inner.split(".");
  return parts.length === 4 && parts.every((part) => /^[0-9]+$/.test(part)) && Number(parts[0]) === 127;
}

function resolveForgeConfig(env: NodeJS.ProcessEnv): ForgeConfig {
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
      throw new ForgeCliError(errorText(error));
    }
    const target = new URL(parsed.origin);
    if (target.protocol === "http:" && !isLoopbackHost(target.hostname)) {
      throw new ForgeCliError("invalid GITHUB_API_URL: non-loopback HTTP is not permitted");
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
  return { base, origin, token, authorization: token === "" ? undefined : `Bearer ${token}` };
}

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function requireObject(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new ForgeCliError(ERR_UNUSABLE_PAYLOAD);
  return value;
}

function requireArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new ForgeCliError(ERR_UNUSABLE_PAYLOAD);
  return value;
}

function rejectCredential(token: string, value: unknown): string {
  const text = String(value);
  if (token !== "" && text.includes(token)) throw new ForgeCliError(ERR_UNUSABLE_PAYLOAD);
  return text;
}

function printValue(token: string, value: unknown): void {
  process.stdout.write(`${rejectCredential(token, value)}\n`);
}

function quoteLabel(label: string): string {
  return encodeURIComponent(label).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

class ForgeHttpClient {
  constructor(
    private readonly config: ForgeConfig,
    private readonly fetchImpl: FetchLike | undefined,
  ) {}

  async request(
    method: "GET" | "POST" | "DELETE",
    path: string,
    options: { query?: string; body?: unknown } = {},
  ): Promise<unknown> {
    const query = options.query ? `?${options.query}` : "";
    const url = `${this.config.base}${path}${query}`;
    let status: number;
    let text: string;
    try {
      const result = await requestText(url, {
        allowedOrigin: this.config.origin,
        accept: "application/vnd.github+json",
        token: this.config.authorization,
        method,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        contentType: options.body === undefined ? undefined : "application/json",
        fetchImpl: this.fetchImpl,
      });
      status = result.status;
      text = result.text;
    } catch (error) {
      if (error instanceof PlatformRequestError && error.kind === "redirect-blocked") {
        throw new ForgeRequestError("forge redirected; refusing to follow");
      }
      throw new ForgeRequestError(`forge ${method} ${path} unreachable`);
    }
    if (status < 200 || status >= 300) {
      throw new ForgeRequestError(`forge ${method} ${path} returned HTTP ${status}`, status);
    }
    if (text === "") return null;
    try {
      return JSON.parse(text);
    } catch {
      throw new ForgeRequestError("forge returned invalid JSON");
    }
  }
}

interface CommandSpec {
  required: string[];
  optional?: string[];
  booleans?: string[];
  multi?: string[];
}

const COMMANDS: Record<string, CommandSpec> = {
  "pr-number-for-commit": { required: ["--repo", "--sha"] },
  "issue-labels": { required: ["--repo", "--number"] },
  "set-issue-labels": { required: ["--repo", "--number"], multi: ["--add", "--remove"] },
  "release-exists": { required: ["--repo", "--tag"] },
  "release-create": {
    required: ["--repo", "--tag"],
    optional: ["--title", "--notes-file"],
    booleans: ["--generate-notes", "--prerelease", "--verify-tag"],
  },
  "pr-number-for-branch": { required: ["--repo", "--branch"] },
  "pr-details": { required: ["--repo", "--number"] },
  "pr-create": { required: ["--repo", "--head", "--base", "--title", "--body"] },
  "tag-ref-sha": { required: ["--repo", "--tag"] },
  "commit-parent-sha": { required: ["--repo", "--sha"] },
};

interface ParsedArgs {
  command: string;
  values: Map<string, string>;
  multi: Map<string, string[]>;
  booleans: Set<string>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const command = argv[0];
  if (command === undefined) throw new ForgeCliError("invalid arguments");
  const spec = COMMANDS[command];
  if (spec === undefined) throw new ForgeCliError("invalid arguments");
  const allowed = new Set([
    ...spec.required,
    ...(spec.optional ?? []),
    ...(spec.booleans ?? []),
    ...(spec.multi ?? []),
  ]);
  const booleansAllowed = new Set(spec.booleans ?? []);
  const multiAllowed = new Set(spec.multi ?? []);
  const values = new Map<string, string>();
  const multi = new Map<string, string[]>();
  const booleans = new Set<string>();

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) throw new ForgeCliError("invalid arguments");
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (!allowed.has(name)) throw new ForgeCliError("invalid arguments");
    if (booleansAllowed.has(name)) {
      if (eq !== -1) throw new ForgeCliError("invalid arguments");
      booleans.add(name);
      continue;
    }
    let value: string | undefined = eq === -1 ? undefined : arg.slice(eq + 1);
    if (value === undefined) {
      value = argv[i + 1];
      if (value === undefined) throw new ForgeCliError("invalid arguments");
      i += 1;
    }
    if (multiAllowed.has(name)) {
      const list = multi.get(name) ?? [];
      list.push(value);
      multi.set(name, list);
    } else {
      values.set(name, value);
    }
  }

  for (const required of spec.required) {
    if (!values.has(required)) throw new ForgeCliError("invalid arguments");
  }
  return { command, values, multi, booleans };
}

function validLabel(label: string): boolean {
  if (label.length === 0) return false;
  for (const ch of label) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

function validRepo(repo: string): boolean {
  if (!REPO_RE.test(repo)) return false;
  return repo.split("/").every((segment) => segment !== "." && segment !== "..");
}

function validRef(value: string): boolean {
  if (!REF_RE.test(value)) return false;
  return value.split("/").every((segment) => segment !== "." && segment !== "..");
}

function invalid(field: string): ForgeCliError {
  return new ForgeCliError(`invalid ${field}`);
}

interface ValidatedArgs {
  repo: string;
  number?: number | undefined;
  sha?: string | undefined;
  tag?: string | undefined;
  branch?: string | undefined;
  head?: string | undefined;
  base?: string | undefined;
  title?: string | undefined;
  body?: string | undefined;
  notesFile?: string | undefined;
  generateNotes: boolean;
  prerelease: boolean;
  verifyTag: boolean;
  add: string[];
  remove: string[];
}

function validateArgs(parsed: ParsedArgs): ValidatedArgs {
  const repo = parsed.values.get("--repo")!;
  if (!validRepo(repo)) throw invalid("--repo");
  const numberText = parsed.values.get("--number");
  let number: number | undefined;
  if (numberText !== undefined) {
    if (!NUMBER_RE.test(numberText) || Number(numberText) <= 0) throw invalid("--number");
    number = Number(numberText);
  }
  const sha = parsed.values.get("--sha");
  if (sha !== undefined && !SHA_RE.test(sha)) throw invalid("--sha");
  const tag = parsed.values.get("--tag");
  if (tag !== undefined && !validRef(tag)) throw invalid("--tag");
  const branch = parsed.values.get("--branch");
  if (branch !== undefined && !validRef(branch)) throw invalid("--branch");
  for (const field of ["head", "base"] as const) {
    const value = parsed.values.get(`--${field}`);
    if (value !== undefined && !validRef(value)) throw invalid(`--${field}`);
  }
  const add = parsed.multi.get("--add") ?? [];
  const remove = parsed.multi.get("--remove") ?? [];
  for (const label of add) if (!validLabel(label)) throw invalid("--add label");
  for (const label of remove) if (!validLabel(label)) throw invalid("--remove label");
  return {
    repo,
    number,
    sha,
    tag,
    branch,
    head: parsed.values.get("--head"),
    base: parsed.values.get("--base"),
    title: parsed.values.get("--title"),
    body: parsed.values.get("--body"),
    notesFile: parsed.values.get("--notes-file"),
    generateNotes: parsed.booleans.has("--generate-notes"),
    prerelease: parsed.booleans.has("--prerelease"),
    verifyTag: parsed.booleans.has("--verify-tag"),
    add,
    remove,
  };
}

function isNotFound(error: unknown): boolean {
  return error instanceof ForgeRequestError && error.status === 404;
}

async function prNumberForCommit(client: ForgeHttpClient, config: ForgeConfig, args: ValidatedArgs): Promise<number> {
  const pulls = requireArray(await client.request("GET", `/repos/${args.repo}/commits/${args.sha}/pulls`));
  if (pulls.length === 0) return EXIT_ABSENT;
  const number = positiveInt(requireObject(pulls[0]).number);
  if (number === null) throw new ForgeCliError(ERR_UNUSABLE_PAYLOAD);
  printValue(config.token, number);
  return EXIT_OK;
}

async function issueLabels(client: ForgeHttpClient, config: ForgeConfig, args: ValidatedArgs): Promise<number> {
  const labels = requireArray(await client.request("GET", `/repos/${args.repo}/issues/${args.number}/labels`));
  for (const entry of labels) {
    const name = requireObject(entry).name;
    if (typeof name !== "string" || !validLabel(name)) throw new ForgeCliError(ERR_UNUSABLE_PAYLOAD);
    printValue(config.token, name);
  }
  return EXIT_OK;
}

async function setIssueLabels(client: ForgeHttpClient, config: ForgeConfig, args: ValidatedArgs): Promise<number> {
  for (const label of args.remove) {
    try {
      await client.request("DELETE", `/repos/${args.repo}/issues/${args.number}/labels/${quoteLabel(label)}`);
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }
  if (args.add.length > 0) {
    await client.request("POST", `/repos/${args.repo}/issues/${args.number}/labels`, {
      body: { labels: args.add },
    });
  }
  return EXIT_OK;
}

async function releaseExists(client: ForgeHttpClient, args: ValidatedArgs): Promise<number> {
  try {
    await client.request("GET", `/repos/${args.repo}/releases/tags/${args.tag}`);
  } catch (error) {
    if (isNotFound(error)) return EXIT_ABSENT;
    throw error;
  }
  return EXIT_OK;
}

async function releaseCreate(client: ForgeHttpClient, args: ValidatedArgs): Promise<number> {
  if (args.verifyTag) {
    try {
      await client.request("GET", `/repos/${args.repo}/git/ref/tags/${args.tag}`);
    } catch (error) {
      if (isNotFound(error)) throw new ForgeCliError("the release tag does not exist");
      throw error;
    }
  }
  let body = "";
  if (args.notesFile !== undefined && args.notesFile !== "") {
    try {
      body = readFileSync(args.notesFile, "utf8");
    } catch {
      throw new ForgeCliError("cannot read the release notes file");
    }
  }
  const payload = {
    tag_name: args.tag,
    name: args.title || args.tag,
    body,
    prerelease: args.prerelease,
    generate_release_notes: args.generateNotes,
  };
  requireObject(await client.request("POST", `/repos/${args.repo}/releases`, { body: payload }));
  return EXIT_OK;
}

async function prNumberForBranch(client: ForgeHttpClient, config: ForgeConfig, args: ValidatedArgs): Promise<number> {
  const owner = args.repo!.split("/", 1)[0]!;
  const query = new URLSearchParams({ state: "open", head: `${owner}:${args.branch}` }).toString();
  const pulls = requireArray(await client.request("GET", `/repos/${args.repo}/pulls`, { query }));
  if (pulls.length === 0) return EXIT_ABSENT;
  const number = positiveInt(requireObject(pulls[0]).number);
  if (number === null) throw new ForgeCliError(ERR_UNUSABLE_PAYLOAD);
  printValue(config.token, number);
  return EXIT_OK;
}

async function prDetails(client: ForgeHttpClient, config: ForgeConfig, args: ValidatedArgs): Promise<number> {
  let payload: Record<string, unknown>;
  try {
    payload = requireObject(await client.request("GET", `/repos/${args.repo}/pulls/${args.number}`));
  } catch (error) {
    if (isNotFound(error)) return EXIT_ABSENT;
    throw error;
  }
  const head = requireObject(payload.head);
  const sha = head.sha;
  if (typeof sha !== "string" || !SHA_RE.test(sha)) throw new ForgeCliError(ERR_UNUSABLE_PAYLOAD);
  const headRepo = requireObject(head.repo);
  const repoId = positiveInt(headRepo.id);
  if (repoId === null) throw new ForgeCliError(ERR_UNUSABLE_PAYLOAD);
  const draft = payload.draft;
  if (typeof draft !== "boolean") throw new ForgeCliError(ERR_UNUSABLE_PAYLOAD);
  const lines = [
    rejectCredential(config.token, `head_sha=${sha}`),
    rejectCredential(config.token, `head_repo_id=${repoId}`),
    rejectCredential(config.token, `is_draft=${draft ? "true" : "false"}`),
  ];
  for (const line of lines) printValue(config.token, line);
  return EXIT_OK;
}

async function prCreate(client: ForgeHttpClient, config: ForgeConfig, args: ValidatedArgs): Promise<number> {
  const payload = { title: args.title, head: args.head, base: args.base, body: args.body };
  const created = requireObject(await client.request("POST", `/repos/${args.repo}/pulls`, { body: payload }));
  const number = positiveInt(created.number);
  if (number === null) throw new ForgeCliError(ERR_UNUSABLE_PAYLOAD);
  printValue(config.token, number);
  return EXIT_OK;
}

async function tagRefSha(client: ForgeHttpClient, config: ForgeConfig, args: ValidatedArgs): Promise<number> {
  let payload: Record<string, unknown>;
  try {
    payload = requireObject(await client.request("GET", `/repos/${args.repo}/git/ref/tags/${args.tag}`));
  } catch (error) {
    if (isNotFound(error)) return EXIT_ABSENT;
    throw error;
  }
  const obj = payload.object;
  if (!isRecord(obj)) throw new ForgeCliError(ERR_UNUSABLE_PAYLOAD);
  const sha = obj.sha;
  if (typeof sha !== "string" || !SHA_RE.test(sha)) throw new ForgeCliError(ERR_UNUSABLE_PAYLOAD);
  printValue(config.token, sha);
  return EXIT_OK;
}

async function commitParentSha(client: ForgeHttpClient, config: ForgeConfig, args: ValidatedArgs): Promise<number> {
  const payload = requireObject(await client.request("GET", `/repos/${args.repo}/git/commits/${args.sha}`));
  const parents = payload.parents;
  if (!Array.isArray(parents)) throw new ForgeCliError(ERR_UNUSABLE_PAYLOAD);
  if (parents.length === 0) return EXIT_OK;
  const sha = requireObject(parents[0]).sha;
  if (typeof sha !== "string" || !SHA_RE.test(sha)) throw new ForgeCliError(ERR_UNUSABLE_PAYLOAD);
  printValue(config.token, sha);
  return EXIT_OK;
}

export async function forgeMain(
  argv: string[],
  env: NodeJS.ProcessEnv,
  deps: ForgeCliDeps = {},
): Promise<number> {
  try {
    const parsed = parseArgs(argv);
    const args = validateArgs(parsed);
    const config = resolveForgeConfig(env);
    const client = new ForgeHttpClient(config, deps.fetchImpl);
    switch (parsed.command) {
      case "pr-number-for-commit":
        return await prNumberForCommit(client, config, args);
      case "issue-labels":
        return await issueLabels(client, config, args);
      case "set-issue-labels":
        return await setIssueLabels(client, config, args);
      case "release-exists":
        return await releaseExists(client, args);
      case "release-create":
        return await releaseCreate(client, args);
      case "pr-number-for-branch":
        return await prNumberForBranch(client, config, args);
      case "pr-details":
        return await prDetails(client, config, args);
      case "pr-create":
        return await prCreate(client, config, args);
      case "tag-ref-sha":
        return await tagRefSha(client, config, args);
      case "commit-parent-sha":
        return await commitParentSha(client, config, args);
      default:
        throw new ForgeCliError("invalid arguments");
    }
  } catch (error) {
    if (error instanceof ForgeCliError || error instanceof ForgeRequestError) {
      process.stderr.write(`forge_cli: ${error.message}\n`);
    } else {
      process.stderr.write("forge_cli: forge operation failed\n");
    }
    return EXIT_ERROR;
  }
}
