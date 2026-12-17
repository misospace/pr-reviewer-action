import { gitInvocationEnv } from "../acquisition/git-env.js";
import { appendFileSync, readFileSync } from "node:fs";
import { runProcess } from "../runtime/subprocess.js";
import { splitChunks } from "../corpus/diff-priority.js";
import { PlatformReadAdapter } from "../platform/types.js";
import { deriveIsFork } from "../platform/pr.js";
import {
  enforcementView as threadEnforcementView,
  prepareThreads,
  renderResolvedFindingLeads,
  renderReviewThreads,
  type ReviewThread,
} from "../context/review-threads.js";
import { enforcementView as humanEnforcementView, prepareReviews, renderOutstanding } from "../context/human-reviews.js";
import { pythonJsonStringify } from "../precheck/metadata.js";
import { pyJsonDumps } from "../evidence/pyjson.js";
import {
  GOVERNOR_PRIORITY_AUTHORITATIVE,
  GOVERNOR_PRIORITY_RECOVERY,
  GovernorCancelledError,
  inferenceEndpointKey,
  sharedRunInferenceGovernor,
} from "../model/governor.js";
import { RETRYABLE_HTTP_STATUSES, runChatRequest } from "../transport/transport.js";
import { classifyTerminalProviderFailure } from "../transport/terminal.js";
import { describedTransportFailure, endpointUrlCredentialOrEmpty, TransportFailure } from "../transport/http.js";
import { callKnownSecrets } from "../transport/headers.js";
import { NormalizedModelResponse, TransportWirePayload } from "../model/types.js";
import { TierProfile } from "../model/call.js";
import { ContextLimitRefusedError, ReviewLoopTurnRequest } from "../tools/review-loop.js";
import { StageEnv } from "./env.js";
import { RunWorkspace } from "./workspace.js";

/** Small tolerant readers shared by the stage helpers. */

export function safeJson(bytes: Uint8Array | null | undefined): Record<string, unknown> | null {
  if (bytes === null || bytes === undefined || bytes.length === 0) return null;
  try {
    const value: unknown = JSON.parse(Buffer.from(bytes).toString("utf8"));
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Array-valued companion to `safeJson`: the enforcement views
 * (`review-threads.json`, `human-reviews.json`) are JSON arrays, and the
 * object-only reader above nulls them — which silently disabled the #680
 * settlements in the v3 pipeline (#812). Null/absent/undecodable reads
 * return null, exactly like `safeJson`. */
export function safeJsonArray(bytes: Uint8Array | null | undefined): unknown[] | null {
  if (bytes === null || bytes === undefined || bytes.length === 0) return null;
  try {
    const value: unknown = JSON.parse(Buffer.from(bytes).toString("utf8"));
    return Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// context.sh: pr.json / pr-files.json projections
// ---------------------------------------------------------------------------

/** The context.sh pr.json projection: review-relevant fields with the same
 * jq `//` fallbacks. Key names are the v2 artifact's (the corpus projection
 * and the producers read THIS shape, not the canonical camelCase one). */
export function projectPr(prObject: unknown, prNumber: string): Record<string, unknown> {
  const record = (typeof prObject === "object" && prObject !== null ? prObject : {}) as Record<string, unknown>;
  const head = (typeof record.head === "object" && record.head !== null ? record.head : {}) as Record<string, unknown>;
  const base = (typeof record.base === "object" && record.base !== null ? record.base : {}) as Record<string, unknown>;
  const user = (typeof record.user === "object" && record.user !== null ? record.user : {}) as Record<string, unknown>;
  const author = typeof user.login === "string" && user.login !== "" ? user.login : (typeof record.author === "string" ? record.author : "");
  return {
    // JSON has no `NaN`: a non-numeric pull locator (a Tangled pull is
    // DID/branch-addressed and carries no number, #590) coerced with `Number()`
    // yields `NaN`, which `pyJsonDumps` writes as the bare `NaN` token that the
    // corpus metadata projection's `JSON.parse` then rejects. A finite numeric
    // number is preserved (GitHub unchanged); any non-numeric locator becomes
    // the `0` sentinel rather than poisoning the persisted projection.
    number:
      typeof record.number === "number" && Number.isFinite(record.number)
        ? record.number
        : Number.isFinite(Number(prNumber))
          ? Number(prNumber)
          : 0,
    title: typeof record.title === "string" ? record.title : "",
    body: typeof record.body === "string" ? record.body : "",
    headRefOid: typeof head.sha === "string" ? head.sha : "",
    baseRefName: typeof base.ref === "string" ? base.ref : "",
    headRefName: typeof head.ref === "string" ? head.ref : "",
    author: { login: author },
    changedFiles: typeof record.changed_files === "number" ? record.changed_files : 0,
    additions: typeof record.additions === "number" ? record.additions : 0,
    deletions: typeof record.deletions === "number" ? record.deletions : 0,
    url: typeof record.html_url === "string" ? record.html_url : "",
  };
}

/** The pr-files.json projection (`jq -c '[.[] | {filename,...}] + note'`):
 * `patch` is intentionally dropped — it duplicates the raw diff. Key order
 * matches the jq projection because JSON.stringify preserves insertion
 * order. */
export function filesProjection(files: readonly unknown[], totalChangedFiles: number): string {
  const projected: Array<Record<string, unknown>> = files.map((raw) => {
    const record = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
    return {
      filename: record.filename ?? null,
      status: record.status ?? null,
      additions: record.additions ?? null,
      deletions: record.deletions ?? null,
      changes: record.changes ?? null,
      previous_filename: record.previous_filename ?? null,
    };
  });
  if (totalChangedFiles > 100) {
    projected.push({ note: `file list truncated to first 100 of ${totalChangedFiles} changed files` });
  }
  return JSON.stringify(projected);
}

/** Size totals for a seeded ``pr-files.seed.json`` file list (#833): the
 * pinned-replay counterpart of the live PR's `changed_files`/`additions`/
 * `deletions`, summed from the same diff the file list came from so a size-
 * scaled budget reads consistent numbers. Missing/non-numeric per-file
 * counts contribute 0. */
export function seededFileTotals(files: readonly unknown[]): { changedFiles: number; additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const raw of files) {
    const record = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
    additions += typeof record.additions === "number" ? record.additions : 0;
    deletions += typeof record.deletions === "number" ? record.deletions : 0;
  }
  return { changedFiles: files.length, additions, deletions };
}

/** `derive_is_fork_pr` (fail-closed): an unusable PR object conservatively
 * derives a fork. */
export function deriveFork(prObject: unknown): string {
  try {
    return deriveIsFork(prObject) ? "true" : "false";
  } catch {
    return "true";
  }
}

/** `linguist-generated` attribute paths for the diff's chunks (v2
 * prioritize_diff.py): computed only when the raw diff exceeds its budget,
 * via `git check-attr --stdin -z` in the reviewed checkout. */
export async function generatedAttributePaths(workspace: string, diffText: string | readonly string[], budget: number, revision?: string): Promise<ReadonlySet<string>> {
  if (typeof diffText === "string" && Buffer.byteLength(diffText, "utf8") <= budget) return new Set();
  const paths = typeof diffText === "string"
    ? splitChunks(Buffer.from(diffText, "utf8"))[1].map(chunk => Buffer.from(chunk[0]).toString("utf8")).filter(Boolean)
    : diffText;
  if (paths.length === 0) return new Set();
  try {
    const generated = new Set<string>();
    for (let start = 0; start < paths.length; start += 32) {
      const handle = runProcess({
        file: "git",
        args: ["check-attr", ...(revision ? [`--source=${revision}`] : []), "-z", "linguist-generated", "--", ...paths.slice(start, start + 32)],
        cwd: workspace,
        env: gitInvocationEnv(process.env, { GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" }),
        timeoutMs: 5000,
      });
      const result = await handle.result;
      if (result.status !== "exited" || result.exitCode !== 0) return new Set();
      const fields = result.stdout.toString("utf8").split("\0");
      for (let index = 0; index + 2 < fields.length; index += 3) {
        if (fields[index + 2] === "set" || fields[index + 2] === "true") generated.add(fields[index]!);
      }
    }
    return generated;
  } catch {
    return new Set();
  }
}

// ---------------------------------------------------------------------------
// context.sh: review threads + human reviews sections
// ---------------------------------------------------------------------------

/** Thread-read posture: `threads` null means no parsed thread corpus was
 * produced (read failed or context disabled); `complete` false means the
 * listing itself was truncated/uncertain, so threads NOT present are not
 * proven absent (review evidence reads both). */
export interface ReviewThreadsSectionResult {
  readonly threads: ReviewThread[] | null;
  readonly complete: boolean;
}

export async function buildReviewThreadsSection(ws: RunWorkspace, adapter: PlatformReadAdapter, env: StageEnv, supersededCutoff: string | null): Promise<ReviewThreadsSectionResult> {
  ws.write("review-threads.raw.json", "");
  ws.write("review-threads.md", "");
  ws.write("review-thread-leads.md", "");
  ws.write("review-threads.json", "");
  ws.write("review-threads-present.txt", "");
  if ((env.REVIEW_THREADS_CONTEXT ?? "true").toLowerCase() !== "true") return { threads: null, complete: false };
  let maxBytes = Number(env.REVIEW_THREADS_MAX_BYTES ?? "8000");
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 200000) maxBytes = 8000;
  const fetched = await adapter.listReviewThreads();
  if (!fetched.ok) return { threads: null, complete: false };
  ws.write("review-threads.raw.json", pyJsonDumps(fetched.data));
  try {
    // #1663: thread origin is decided from the forge's authorship metadata,
    // never from comment-body wording. The forge's actor type (`Bot` from
    // GitHub's `author { __typename }`, `user.type` where a Forgejo
    // deployment reports one) decides everything: only an AUTOMATION-typed
    // author under this run's authenticated login is the action's own
    // finding, another automation identity stays a bot finding (a rotated
    // publisher never becomes a human minor), a `User`-typed root with no
    // action publication metadata is human even under the run's own shared
    // PAT identity, and a marker-bearing root on a human-typed or untyped
    // account is ambiguous provenance — dismissible by no bot disposition,
    // never re-emitting a blocking severity, the gap riding the material
    // `unverified_blocking_claim` instead (#1663 review).
    let botIdentity: string | null = null;
    try {
      const resolved = await adapter.authenticatedIdentity();
      // A forge that answers with something other than a usable login is
      // unproven, exactly like a failed read (#1663 review).
      botIdentity = typeof resolved === "string" && resolved.trim() !== "" ? resolved : null;
    } catch {
      botIdentity = null;
    }
    const threads = prepareThreads(fetched.data, undefined, botIdentity);
    const [markdown, rendered] = renderReviewThreads(threads, undefined, maxBytes, supersededCutoff);
    ws.write("review-threads.md", markdown);
    // #1974: resolved threads carrying prior findings ride the corpus as
    // investigation leads on the SAME fetched history — a resolve without a
    // fix is not evidence the concern closed. Leads never enter
    // review-threads.json, so no disposition is ever demanded for them.
    ws.write("review-thread-leads.md", renderResolvedFindingLeads(threads, undefined, supersededCutoff));
    ws.write("review-threads.json", rendered.length > 0 ? `${pythonJsonStringify(threadEnforcementView(rendered))}\n` : "");
    ws.write("review-threads-present.txt", rendered.length > 0 ? `${rendered.length}\n` : "");
    // The platform contract (#1645/#1654): only an EXPLICIT `complete:
    // false` declares a partial listing; an omitted flag is the adapter's
    // proven-complete walk.
    return { threads, complete: fetched.complete !== false };
  } catch {
    ws.write("review-threads.md", "");
    ws.write("review-thread-leads.md", "");
    ws.write("review-threads.json", "");
    ws.write("review-threads-present.txt", "");
    return { threads: null, complete: false };
  }
}

export async function buildHumanReviewsSection(ws: RunWorkspace, adapter: PlatformReadAdapter, headSha: string, env: StageEnv): Promise<void> {
  ws.write("human-reviews.raw.json", "");
  ws.write("human-reviews.md", "");
  ws.write("human-reviews.json", "");
  ws.write("human-reviews-present.txt", "");
  if ((env.HUMAN_REVIEWS_CONTEXT ?? "true").toLowerCase() !== "true") return;
  const fetched = await adapter.listPrReviewsPaginated();
  if (!fetched.ok) return;
  ws.write("human-reviews.raw.json", pyJsonDumps(fetched.data));
  try {
    const reviews = prepareReviews(fetched.data);
    const [markdown, rendered] = renderOutstanding(reviews, headSha === "" ? null : headSha);
    ws.write("human-reviews.md", markdown);
    ws.write("human-reviews.json", rendered.length > 0 ? `${pythonJsonStringify(humanEnforcementView(rendered))}\n` : "");
    ws.write("human-reviews-present.txt", rendered.length > 0 ? `${rendered.length}\n` : "");
  } catch {
    ws.write("human-reviews.md", "");
    ws.write("human-reviews.json", "");
    ws.write("human-reviews-present.txt", "");
  }
}

/** The atomic body snapshot the #812 metadata pass consumes: the body the
 * corpus presents as the authoritative description, and the one cutoff its
 * discussion renderers may label with. */
export interface PrBodyRevision {
  body: string;
  editedAt: string | null;
}

/** #812: the platform's atomic body snapshot (`getPrBodyRevision`; on
 * GitHub one GraphQL document carries `body` and `lastEditedAt`). Null when
 * the backend does not provide the seam, the read fails, or the payload is
 * malformed — the REST-fetched body is then presented and the discussion
 * renderers label nothing: a cutoff is never paired with a body it does
 * not describe. */
export async function authoritativeBodyRevision(adapter: PlatformReadAdapter): Promise<PrBodyRevision | null> {
  try {
    const revision = await adapter.getPrBodyRevision?.();
    if (revision === null || revision === undefined || typeof revision.body !== "string") return null;
    const editedAt = typeof revision.editedAt === "string" && revision.editedAt !== "" ? revision.editedAt : null;
    return { body: revision.body, editedAt };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// The terminal review loop's model turn
// ---------------------------------------------------------------------------

export function providerUnavailable(cause: unknown): boolean {
  if (!(cause instanceof TransportFailure)) return false;
  if (cause.kind === "http_status") {
    return cause.terminalProviderReason !== undefined || (cause.status !== undefined && RETRYABLE_HTTP_STATUSES.has(cause.status));
  }
  // In-band provider error: the wire answered and the BODY declared a
  // provider error — an availability condition the recovery lane exists for,
  // terminal-marked or not (the fallback lane carries its own endpoint and
  // credential, so the primary lane's terminal evidence never gates it).
  if (cause.kind === "provider_in_band_error") return true;
  return cause.kind === "connect_timeout" || cause.kind === "request_timeout" || cause.kind === "network";
}

// Include schemas and JSON framing in the request bound, even without provider usage.
const MAX_REVIEW_WIRE_BYTES = 1024 * 1024;

/** Render one model turn and admit its bounded transport attempts. */
export function reviewModelTurn(
  env: StageEnv,
  profile: TierProfile,
  priority: "authoritative" | "recovery",
  signal?: AbortSignal,
  admissionTokens?: number,
): (request: ReviewLoopTurnRequest) => Promise<NormalizedModelResponse> {
  const secrets = callKnownSecrets(profile.apiKey, profile.extraHeaders, endpointUrlCredentialOrEmpty(profile.baseUrl));
  return async (request: ReviewLoopTurnRequest): Promise<NormalizedModelResponse> => {
    const wireFormat = profile.apiFormat === "anthropic" ? "anthropic" : "openai";
    const deadline = request.deadlineAtMs;
    const remainingSeconds = deadline === undefined
      ? undefined
      : () => (deadline - Date.now()) / 1000;
    const payload = request.conversation.toRequestPayload(profile.apiFormat, profile.model, {
      stream: profile.stream,
      maxTokens: profile.maxTokens,
      temperature: profile.temperature === "" ? null : profile.temperature,
      tokensParam: profile.tokensParam,
      // #998: the lane's resolved effort rides every turn, verbatim.
      reasoningEffort: profile.reasoningEffort,
      anthropicEffortSupported: profile.anthropicEffortSupported,
    });
    const renderedBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
    if (renderedBytes > MAX_REVIEW_WIRE_BYTES) {
      throw new RangeError("Review request exceeds the serialized byte limit");
    }
    if (admissionTokens !== undefined) {
      // Conservative pre-send admission: ~3 chars per token is an upper-bound
      // heuristic (real tokenizers vary; this is NOT a claim of tokenizer
      // parity). The rendered payload already carries messages, system, tool
      // schemas, and request config, so schemas/framing are counted exactly
      // once here; the completion headroom was reserved from the budget
      // upstream. Transport retry reshaping (max_tokens clamp / structured-
      // output strip) only shrinks or preserves the body, so admission covers
      // the rendered superset. A refusal throws BEFORE any wire attempt: the
      // loop ends the run explicitly, never via provider retry or fallback.
      const estimatedTokens = Math.ceil(renderedBytes / 3);
      if (estimatedTokens > admissionTokens) {
        throw new ContextLimitRefusedError(estimatedTokens, admissionTokens);
      }
    }
    const outcome = await sharedRunInferenceGovernor().admit(
      {
        priority: priority === "recovery" ? GOVERNOR_PRIORITY_RECOVERY : GOVERNOR_PRIORITY_AUTHORITATIVE,
        endpointKey: inferenceEndpointKey({ baseUrl: profile.baseUrl, apiFormat: wireFormat, model: profile.model }),
        ...(signal !== undefined ? { signal } : {}),
      },
      () => {
        if (remainingSeconds !== undefined && remainingSeconds() <= 0) {
          throw new TransportFailure("request_timeout", "The review deadline elapsed before the model request started");
        }
        return runChatRequest({
          baseUrl: profile.baseUrl,
          apiFormat: wireFormat,
          payload: {
            endpointPath: wireFormat === "anthropic" ? "/messages" : "/chat/completions",
            body: payload as unknown as TransportWirePayload["body"],
          },
          apiKey: profile.apiKey,
          anthropicVersion: profile.anthropicVersion,
          requestTimeoutSec: Math.max(1, Math.trunc(profile.requestTimeoutSec)),
          connectTimeoutSec: Number(env.AI_CONNECT_TIMEOUT_SEC ?? "30") || 30,
          ...(profile.extraHeaders !== undefined ? { extraHeaders: profile.extraHeaders } : {}),
          ...(signal !== undefined ? { signal } : {}),
          ...(remainingSeconds !== undefined ? { attemptBudgetSec: remainingSeconds } : {}),
        });
      },
    ).catch((cause: unknown) => {
      // A queued cancel becomes one plain thrown Error like any other
      // transport failure; #1628: the typed `cancelled` kind lets the
      // classifier say "cancelled" instead of "unknown".
      if (cause instanceof GovernorCancelledError) throw new TransportFailure("cancelled", cause.message);
      throw cause;
    });
    // #846/#1628: HTTP failures carry status + redacted excerpt and the
    // terminal-provider classification; the configured key and extra-header
    // VALUES join the secret list (provider error bodies can quote them
    // back). No body ever crosses the seam unredacted.
    if (outcome.status === "failure") {
      const failure = describedTransportFailure(outcome.failure, {
        secrets,
      });
      const terminal = classifyTerminalProviderFailure(outcome.failure);
      if (terminal !== null) failure.markTerminalProviderFailure(terminal.reason);
      throw failure;
    }
    // Tool-call id/name/arguments are NOT masked here: a short configured
    // key can collide with a legitimate call id, and masking at the seam
    // would corrupt the id before the loop ever sees it. The review loop
    // applies its `sanitizeReplayText` hook to every call it adds to the
    // conversation instead — the ≥8-char filter lives in that hook's secret
    // list, not here.
    return outcome.response;
  };
}

// ---------------------------------------------------------------------------
// review.sh tail: outputs
// ---------------------------------------------------------------------------

export function persistOutputs(outputFilePath: string, formatted: string): void {
  if (outputFilePath === "" || outputFilePath === "/dev/null" || formatted === "") return;
  // CodeQL js/http-to-file-access: the formatted assignments carry the
  // review's step outputs (verdict, model-controlled review_markdown behind
  // a random delimiter). $GITHUB_OUTPUT is the sanctioned Actions channel
  // for exactly this data; the random-delimiter heredoc form is what keeps
  // model text from forging additional output keys.
  appendFileSync(outputFilePath, formatted);
}

