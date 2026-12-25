/** The production review-worker entrypoint (#733 worker-image contract,
 * #738 Phase A1 self-hosted packaging): the process a worker image (or the
 * local executor) runs to perform ONE review execution from the executor's
 * request envelope.
 *
 * The contract it satisfies is `src/executor/image.ts`'s portable
 * worker-image contract:
 *
 * - The request-envelope path arrives as the FINAL argv element (the
 *   executor appends it after the image's fixed args) or, failing that,
 *   via the request coordination env var. Nothing else in argv is
 *   meaningful: the executor appends ONLY the envelope path, so the last
 *   element IS the envelope whether or not the image carried operator
 *   args before it.
 * - The structured result is written to the envelope's `resultPath` —
 *   never stdout — and validated with the executor's own
 *   `validateExecutionResult` BEFORE it is written, so the worker can
 *   never emit a result its own contract refuses.
 * - SIGTERM (and SIGINT) abort the engine's cancellation signal promptly
 *   and settle a `cancelled` result before exit, so cancellation is
 *   observable through the result-file protocol.
 * - No environment beyond the two coordination variables plus generic
 *   PATH/HOME/TMPDIR keys is required: request/job/repo-derived data
 *   reaches the worker exclusively inside the envelope file — except the
 *   projected model credential variable: when the executor projects the
 *   `model` credential's resolved material (#735), it arrives under the
 *   variable `executionCredentialEnvName("model")` derives, and the worker
 *   reads it (never from `process.env`) as the optional `ai-api-key`
 *   input (#735/#1496).
 *
 * The worker is a DRIVER, not a policy layer: it maps the validated
 * `ExecutionRequest` onto the engine's `ReviewRequest` (the same mapping
 * shape `engine/cli.ts` builds from its request file), runs the real
 * review engine inside the acquired workspace, and reports the terminal
 * outcome through the result-file protocol. It never talks to a forge
 * itself — the engine it drives performs the review's forge reads from the
 * #735-projected ambient credential (#1484) — and it never publishes.
 *
 * Status/failure mapping (agreed with the local executor's classification
 * in `src/executor/local.ts`):
 *
 * - engine completed AND the publication artifact
 *   (`<runDir>/ai-output.json`, the file `src/controller/publication.ts`
 *   consumes via `ExecutionResult.resultArtifactPath`) exists on disk →
 *   `completed`, `resultHeadSha` = the engine's verified reviewed head
 *   (identical to the envelope's head pin when one was carried —
 *   admission guarantees the pin and the verified head agree);
 * - SIGTERM/SIGINT → `cancelled`, diagnostics naming the signal;
 * - deadline expiry → `failed` `deadline`, the same category the local
 *   executor assigns a timed-out worker;
 * - any engine failure → `failed` `worker_error`;
 * - no result file could be produced (unreadable or invalid envelope,
 *   unprovable result path, failed write) → non-zero exit with NO result
 *   file: there is nothing to correlate, and the executor's contract
 *   classifies that absence fail-closed (`no_result`/`worker_error`),
 *   never as a guessed success.
 *
 * An engine run that ends without the publication artifact (e.g. an
 * admission skip writes no `ai-output.json`) is a `failed`
 * `worker_error`, never a `completed` result pointing at a missing file:
 * a completed result whose publication read would always refuse is worse
 * than an honest infrastructure failure.
 *
 * Operator-mode library (like `src/executor/`): wired as the `worker`
 * subcommand of the runtime bundle (`src/index.ts`); the Action pipeline
 * is untouched.
 */

import { statSync } from "node:fs";
import { chmod, rename } from "node:fs/promises";
import { join } from "node:path";
import { runReviewEngine, type RunReviewResult } from "../engine/review.js";
import { ENGINE_CHECKPOINT_FINGERPRINT } from "../engine/resume.js";
import type { ReviewDependencies, ReviewRequest } from "../engine/types.js";
import { EXECUTION_REQUEST_ENV_KEY } from "./local.js";
import { ensureContained, readBoundedFileNoFollow, SHARED_CLAIM_DIR_MODE, SHARED_CLAIM_FILE_MODE, writeFileNoFollow } from "./paths.js";
import { boundedFailureMessage } from "./result-file.js";
import {
  executionCredentialEnvName,
  MAX_EXECUTION_RESULT_FILE_BYTES,
  validateExecutionRequest,
  validateExecutionResult,
  type ExecutionRequest,
  type ExecutionResult,
  type ExecutionFailureCategory,
} from "./types.js";

/** The engine surface the worker consumes. The engine's full
 * `RunReviewResult` satisfies this shape; tests inject a narrower fake. */
export type WorkerEngineOutcome = Pick<RunReviewResult, "reviewedHeadSha">;

/** Injected seams — all optional; the defaults are the production ones.
 * Tests inject a fake review runner instead of invoking the real engine
 * (the worker must not need model calls to be testable). */
export interface WorkerMainDeps {
  /** The review runner. Default: the real `runReviewEngine`. */
  readonly runReview?: (
    request: ReviewRequest,
    dependencies: ReviewDependencies,
  ) => Promise<WorkerEngineOutcome>;
  /** Clock. Default: `Date.now`. */
  readonly nowMs?: () => number;
}

/** The review artifact the publication layer consumes
 * (`src/controller/publication.ts` reads `ExecutionResult.resultArtifactPath`
 * and parses it as the review record the engine persisted there). */
const ENGINE_ARTIFACT_NAME = "ai-output.json";

/** The primary model response's masked envelope in the run directory (the
 * runtime persists it through the same masking pipeline as the verdict
 * artifact). Its numeric `usage` counters are the provider-reported token
 * counts the usage attestation carries — the same surface the run summary
 * reads. */
const PRIMARY_RESPONSE_ARTIFACT_NAME = "ai-response.primary.json";

/** The usage attestation (#736 cost provenance) the controller's
 * publication layer reads from the review artifact (`usage` array). The
 * controller path has no other usage writer — the model gateway is not
 * composed into the runtime — so the worker attests the honest minimum:
 * the primary lane's provider-reported token counts, request count 1,
 * zero cost with `unknown` provenance (never a fabricated figure, never
 * a fabricated cost). An unreadable artifact, an existing `usage` key
 * (engine-owned), or an absent/invalid provider usage block leaves the
 * artifact untouched — an artifact without usage records none, which the
 * publication layer treats as "no spend recorded", never as an error. */
async function attestPrimaryUsage(
  runDir: string,
  modelProfile: string,
): Promise<void> {
  const artifactPath = join(runDir, ENGINE_ARTIFACT_NAME);
  const read = await readBoundedFileNoFollow(artifactPath, MAX_EXECUTION_RESULT_FILE_BYTES);
  if (read.kind !== "ok") return;
  let record: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(read.text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return;
    record = parsed as Record<string, unknown>;
  } catch {
    return;
  }
  if (record["usage"] !== undefined) return;
  const envelope = await readBoundedFileNoFollow(
    join(runDir, PRIMARY_RESPONSE_ARTIFACT_NAME),
    MAX_EXECUTION_RESULT_FILE_BYTES,
  );
  if (envelope.kind !== "ok") return;
  let usageBlock: unknown;
  try {
    usageBlock = (JSON.parse(envelope.text) as Record<string, unknown>)["usage"];
  } catch {
    return;
  }
  if (usageBlock === null || typeof usageBlock !== "object" || Array.isArray(usageBlock)) return;
  const usage = usageBlock as Record<string, unknown>;
  // The persisted response envelope carries camelCase counters
  // (`promptTokens`); some summary projections spell them snake_case.
  // Accept both spellings — the values are the same provider-reported
  // counters either way.
  const promptTokens = usage["promptTokens"] ?? usage["prompt_tokens"];
  const completionTokens = usage["completionTokens"] ?? usage["completion_tokens"];
  const safeCount = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  if (!safeCount(promptTokens) || !safeCount(completionTokens)) return;
  const attestation = [
    {
      route: modelProfile,
      role: "primary",
      requestCount: 1,
      inputTokens: promptTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: completionTokens,
      costMicros: 0,
      costProvenance: "unknown",
    },
  ];
  const updated = `${JSON.stringify({ ...record, usage: attestation }, null, 2)}\n`;
  try {
    await writeFileNoFollow(artifactPath, updated);
  } catch {
    // The artifact stays as the engine wrote it: an attestation that
    // cannot be persisted is a no-spend record, never a failed review.
  }
}

/** The engine's CI-evidence table location, mirroring the standalone
 * `run` orchestrator's default (`src/run/review.ts`). */
const CI_CHECKS_ARTIFACT_NAME = "ci-checks-context.md";

/** The envelope is the controller-written correlation source of truth,
 * but it is still read with the subsystem's bounded no-follow semantics:
 * an oversized or non-regular file at the path is refused, never parsed. */
const MAX_ENVELOPE_FILE_BYTES = MAX_EXECUTION_RESULT_FILE_BYTES;

/** Diagnostics tail bound: at most this many characters of the engine's
 * log/error stream survive into a result. */
const DIAGNOSTIC_TAIL_CHARS = 2_000;

/** Bounded single-line stderr diagnostic: the worker's own diagnostics are
 * operator-facing stderr text, never the result protocol. */
const MAX_DIAGNOSTIC_LINE_CHARS = 2_000;

function boundedLine(message: string): string {
  if (message.length <= MAX_DIAGNOSTIC_LINE_CHARS) return message;
  return `${message.slice(0, MAX_DIAGNOSTIC_LINE_CHARS - 1)}…`;
}

/** Make an engine-written file group-readable for the shared-claim
 * exchange (#1631): `chmod` to `SHARED_CLAIM_FILE_MODE`. Returns whether
 * the file is now group-readable. */
async function makeGroupReadable(path: string): Promise<boolean> {
  try {
    await chmod(path, SHARED_CLAIM_FILE_MODE);
    return true;
  } catch {
    return false;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Snapshot identity: re-check the envelope's acquisition workspace
 * and hand the engine the commit triple of the LOCAL checkout. The envelope
 * validator guarantees shape only — it never cross-checks the workspace
 * against the run's reviewed head — so a mismatched workspace could
 * otherwise make another commit's diff/manifest authoritative. Fail closed
 * at the seam (refuse the identity): an absent field means "no verified
 * local snapshot", which the engine handles explicitly; nothing here
 * invents or repairs a triple. The engine independently re-verifies every
 * commit and merge-base with `readReviewSnapshot` before trusting it. The
 * SHA rule is written independently of `review-snapshot.ts` so the two
 * checks cannot drift into a false sense of agreement. */
function workerSnapshotIdentity(request: ExecutionRequest): { baseSha: string; headSha: string; mergeBaseSha: string } | null {
  const exactSha = (value: string): boolean => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
  const workspaceHead = request.workspace.headSha.trim().toLowerCase();
  if (!exactSha(workspaceHead)) return null;
  // The workspace must BE the reviewed head's checkout; "" (a headless job
  // kind) can never name an exact head either.
  const reviewedHead = request.headSha.trim().toLowerCase();
  if (reviewedHead === "" || reviewedHead !== workspaceHead) return null;
  // An empty or malformed merge base is an UNPROVEN diff base (the workspace
  // seam records "" for no-base and for unrelated histories); the snapshot
  // refuses ambiguity independently, but a proven triple is what crosses
  // this seam.
  if (!exactSha(request.workspace.mergeBaseSha)) return null;
  return { baseSha: request.baseSha.trim().toLowerCase(), headSha: workspaceHead, mergeBaseSha: request.workspace.mergeBaseSha };
}

/** The engine's log/error stream, tail-bounded behind a one-line summary —
 * stderr is diagnostics, never the result protocol. */
function diagnosticsWith(summary: string, tail: readonly string[]): string {
  const text = tail.join("\n");
  const trimmed = text.length > DIAGNOSTIC_TAIL_CHARS ? text.slice(-DIAGNOSTIC_TAIL_CHARS) : text;
  return trimmed.trim() === "" ? summary : `${summary}\n${trimmed}`;
}

/** The terminal-shaped fields every result shares: the correlation
 * identity echoed from the envelope, bounded diagnostics, the measured
 * wall time, and the settle timestamp. */
interface TerminalContext {
  readonly request: ExecutionRequest;
  readonly startedAtMs: number;
  readonly nowMs: () => number;
  readonly summary: string;
  readonly tail: readonly string[];
}

function terminalBase(context: TerminalContext): {
  runId: string;
  jobId: string;
  diagnostics: string;
  artifactPaths: readonly string[];
  resourceMs: number;
  observedAtMs: number;
} {
  return {
    runId: context.request.runId,
    jobId: context.request.jobId,
    diagnostics: diagnosticsWith(context.summary, context.tail),
    artifactPaths: Object.freeze([]) as readonly string[],
    resourceMs: Math.max(0, context.nowMs() - context.startedAtMs),
    observedAtMs: context.nowMs(),
  };
}

/** The cancelled outcome: correlation echoed, no head, no artifact. */
function cancelledResult(context: TerminalContext): ExecutionResult {
  return Object.freeze({
    ...terminalBase(context),
    status: "cancelled" as const,
    resultHeadSha: "" as const,
    failureCategory: "" as const,
    failureMessage: "" as const,
    resultArtifactPath: "" as const,
  });
}

/** A failed outcome with an explicit `ExecutionFailureCategory`. */
function failedResult(
  context: TerminalContext,
  failureCategory: ExecutionFailureCategory,
  failureMessage: string,
): ExecutionResult {
  return Object.freeze({
    ...terminalBase(context),
    status: "failed" as const,
    resultHeadSha: "" as const,
    failureCategory,
    failureMessage: boundedFailureMessage(failureMessage),
    resultArtifactPath: "" as const,
  });
}

/** The completed outcome: the publication artifact the engine persisted
 * in the run directory. A completed result is only ever built for a run
 * that left that artifact on disk (the caller checks); a completed result
 * pointing at a missing file would be refused by publication forever.
 *
 * `resultHeadSha` is the engine's verified reviewed head, VERBATIM — never
 * the envelope's head pin. An engine outcome that names no verified head
 * (`reviewedHeadSha === ""`) builds a completed candidate the executor's
 * own contract refuses (`validateExecutionResult` requires a non-empty
 * `resultHeadSha` when completed), so `settleResult` fails the run closed
 * as a `worker_error` instead of publishing a "verified at head X" claim
 * the engine never made (#1500). */
function completedResult(context: TerminalContext, reviewedHeadSha: string): ExecutionResult {
  return Object.freeze({
    ...terminalBase(context),
    status: "completed" as const,
    resultHeadSha: reviewedHeadSha,
    failureCategory: "" as const,
    failureMessage: "" as const,
    resultArtifactPath: join(context.request.runDir, ENGINE_ARTIFACT_NAME),
  });
}

/** Validate the candidate result against the executor's own contract
 * BEFORE writing it; a candidate that cannot validate (possible only when
 * the engine violates its own contract — e.g. completing without
 * reporting a verified reviewed head, #1500) fails closed to a
 * `worker_error` failure instead of writing a result the executor would
 * refuse. Returns null only when even the fallback cannot validate, in
 * which case no result file is written at all. */
function settleResult(context: TerminalContext, candidate: ExecutionResult): ExecutionResult | null {
  try {
    return validateExecutionResult(candidate, { runDir: context.request.runDir });
  } catch (error) {
    const fallback = failedResult(
      context,
      "worker_error",
      `the worker's own result violated the execution-result contract: ${errorMessage(error)}`,
    );
    try {
      return validateExecutionResult(fallback, { runDir: context.request.runDir });
    } catch {
      return null;
    }
  }
}

/** The production worker entrypoint. Returns the process exit code:
 * 0 whenever a result file was written (any status), non-zero only when
 * no result could be written. */
export async function workerMain(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  deps: WorkerMainDeps = {},
): Promise<number> {
  const nowMs = deps.nowMs ?? ((): number => Date.now());
  const startedAtMs = nowMs();

  // ── Envelope resolution: the FINAL argv element, else the coordination
  // env var. The executor appends only the envelope path, so the last
  // element is the envelope whether the image carried operator args or
  // none at all.
  const finalArg = argv.length > 0 ? argv[argv.length - 1] ?? "" : "";
  const requestPath = finalArg !== "" ? finalArg : (env[EXECUTION_REQUEST_ENV_KEY] ?? "");
  if (requestPath === "") {
    process.stderr.write(
      `worker: no request envelope path (expected the final argv element or ${EXECUTION_REQUEST_ENV_KEY})\n`,
    );
    return 2;
  }
  const read = await readBoundedFileNoFollow(requestPath, MAX_ENVELOPE_FILE_BYTES);
  if (read.kind !== "ok") {
    process.stderr.write(
      `${boundedLine(`worker: the request envelope ${requestPath} could not be read (missing or not a bounded regular file)`)}\n`,
    );
    return 2;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(read.text);
  } catch {
    process.stderr.write(`worker: the request envelope ${requestPath} is not JSON\n`);
    return 2;
  }
  let request: ExecutionRequest;
  try {
    request = validateExecutionRequest(raw);
  } catch (error) {
    process.stderr.write(
      `${boundedLine(`worker: the request envelope is not a valid execution request: ${errorMessage(error)}`)}\n`,
    );
    return 2;
  }

  // ── Cancellation lifecycle, exactly `engine/cli.ts`'s: SIGINT/SIGTERM
  // abort the engine's cancellation signal instead of killing the process
  // mid-write; the handlers are removed again once the run settles.
  const controller = new AbortController();
  const abortHandlers: Array<[NodeJS.Signals, () => void]> = [];
  let abortReason = "";
  for (const signalName of ["SIGINT", "SIGTERM"] as const) {
    const handler = (): void => {
      abortReason = signalName;
      controller.abort(signalName);
    };
    process.on(signalName, handler);
    abortHandlers.push([signalName, handler]);
  }

  // ── Deadline backstop: the executor turns the deadline into the
  // worker's whole-process timeout and terminates the tree itself; this
  // timer makes the deadline observable THROUGH the result protocol too
  // (an OCI/container executor may not enforce the kill), aborting the
  // engine and settling a `deadline` failure like the executor would. A
  // deadline that already expired never runs the engine at all.
  let deadlineFired = request.deadlineAtMs !== 0 && request.deadlineAtMs - nowMs() <= 0;
  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  if (!deadlineFired && request.deadlineAtMs !== 0) {
    deadlineTimer = setTimeout(() => {
      deadlineFired = true;
      abortReason = "the execution deadline";
      controller.abort("deadline");
    }, request.deadlineAtMs - nowMs());
  }

  // ── The shared-claim ownership model rides the envelope (#1631): a
  // request carrying a shared group id exchanges files across a uid
  // boundary, so every file this worker hands back (the result and the
  // engine's publication artifact) is made group-readable, and any
  // directory it creates is group-accessible.
  const shared = request.sharedGroupId !== undefined;

  // ── The engine request, mapped the way `engine/cli.ts` maps its request
  // file's fields onto the engine's contract.
  const tail: string[] = [];

  // #1496: the operator's model selection rides the envelope — the worker
  // container has no ambient model environment, so the non-secret
  // coordinates the engine needs to start a model call cannot be resolved
  // from anything outside the envelope. The credential itself NEVER rides
  // the envelope: it stays on the #735 broker path and the worker reads
  // the executor-projected material from the derived environment variable
  // (read from the `env` parameter handed in, never `process.env`). It is
  // secret material: it is only ever placed into the engine inputs object
  // below and must never reach a log line, stderr, diagnostics, or the
  // result file (the `log`/`error` sinks push into `tail`, which lands in
  // the result's diagnostics — so the value must not appear in any string
  // passed to them either).
  const engineInputs: Record<string, string> = {
    "ai-base-url": request.modelSelection.baseUrl,
    "ai-model": request.modelSelection.modelId,
    "ai-api-format": request.modelSelection.apiFormat,
  };
  // #1997: the profile's declared context window (the instance config's
  // `context-tokens`) reaches the engine as the same `model-context-tokens`
  // input the Action path reads from the workflow. Absent means the
  // operator declared no window: the engine applies its default window
  // mode, byte-identical to pre-#1997 runs.
  if (request.modelSelection.contextTokens !== undefined) {
    engineInputs["model-context-tokens"] = String(request.modelSelection.contextTokens);
  }
  // The credential input is optional: a self-hosted endpoint may be
  // unauthenticated, in which case nothing is projected and the key is
  // absent entirely (never an empty string).
  const modelCredentialMaterial = env[executionCredentialEnvName("model")] ?? "";
  if (modelCredentialMaterial !== "") {
    engineInputs["ai-api-key"] = modelCredentialMaterial;
  }
  // #1926: a verdict-delivery request makes the engine compute the
  // verdict-bearing final disposition (head-bound publication, native
  // event, certification) for the controller's publication envelope to
  // carry. Like the model selection above, the decision travels on the
  // durable envelope — publication re-reads the same request file, so a
  // config flip can never split one run's engine half from its publish
  // half. Sticky mode sets nothing: the engine default IS the sticky
  // scalar behavior. The worker still never publishes (that stays
  // controller-side); the mode only changes WHAT the run-dir artifacts
  // prove.
  if (request.reviewDeliveryMode === "review_verdict") {
    engineInputs["publish-mode"] = "review_verdict";
  }

  // The forge-read ambient (#1484): the engine performs the review's forge
  // READS (admission-stage env validation, the authentication and
  // permission preflights, PR context), so the executor-projected
  // publish-purpose material moves into the engine's ambient environment.
  // The material's only channel is the #735 projection (purpose
  // `forge-publish`, the derived `PR_REVIEWER_CREDENTIAL_FORGE_PUBLISH`
  // variable) — never the envelope — and like the model credential above it
  // is placed only into the engine request object, never a log line,
  // stderr, diagnostics, or the result file. The keys are exactly the ones
  // the engine's admission resolves (`admissionStageEnv` reads
  // `GITHUB_TOKEN || GH_TOKEN` for github, `FORGEJO_TOKEN` for forgejo and
  // `GITLAB_TOKEN` for gitlab; `forgejoTokenFromEnv` agrees), and the worker
  // still never publishes — publication stays controller-side. Absent
  // material leaves the ambient object without a token (never an empty-string
  // one).
  const ambient: Record<string, string | undefined> = {};
  if (request.platform === "gitlab") {
    // #1677: the GitLab endpoint is a non-secret coordinate, so it rides
    // the ambient whether or not a credential was projected. It is the
    // instance WEB BASE — the platform seam appends `/api/v4` itself.
    ambient.GITLAB_API_URL = request.forgeApiUrl;
  }
  const forgePublishMaterial = env[executionCredentialEnvName("forge-publish")] ?? "";
  if (forgePublishMaterial !== "") {
    if (request.platform === "gitlab") {
      // #1677: GitLab is its own credential family — the RAW token (the
      // platform seam attaches it as the `PRIVATE-TOKEN` header) and the
      // instance web base. `GH_TOKEN`/`GITHUB_TOKEN` stay absent: a GitLab
      // token must never satisfy a GitHub-shaped guard.
      ambient.GITLAB_TOKEN = forgePublishMaterial;
    } else if (request.platform === "forgejo") {
      // The engine's token ABI is GH_TOKEN (the unified forge-read token,
      // `validateStageEnv` requires it for every non-tangled platform); the
      // forgejo admission additionally resolves FORGEJO_TOKEN
      // (`admissionStageEnv` reads it for forgejo). Both get the projected
      // material; the Action adapter agrees (actionStageEnv binds
      // GH_TOKEN and FORGEJO_TOKEN from the same forge token).
      ambient.FORGEJO_TOKEN = forgePublishMaterial;
      ambient.GH_TOKEN = forgePublishMaterial;
    } else {
      ambient.GH_TOKEN = forgePublishMaterial;
      ambient.GITHUB_TOKEN = forgePublishMaterial;
    }
  }

  const snapshotIdentity = workerSnapshotIdentity(request);
  const engineRequest: ReviewRequest = {
    signal: controller.signal,
    repository: request.repoFullName,
    prNumber: String(request.prNumber),
    headSha: request.headSha,
    baseRef: request.baseSha,
    // #1926: the envelope's fork derivation reaches the engine's own
    // ambient here (the Action supplies it as `IS_FORK_PR` from the event;
    // the worker has no forge ambient). Absent fails closed AS a fork
    // inside the engine — a review can then never certify a cross-
    // repository approval, which is the conservative answer.
    isForkPr: request.forkPr === undefined ? "" : request.forkPr ? "true" : "false",
    platform: request.platform,
    // The envelope carries the non-secret forge API base (#1433/#1348): "" is
    // the GitHub default and the engine's admission applies `||`, so the
    // value passes through verbatim (never `??`, which never fires on "").
    // #1677: for a GitLab run this coordinate is the instance WEB BASE,
    // which the engine's admission projects as `GITLAB_API_URL` (the seam
    // appends `/api/v4` itself).
    forgejoApiUrl: request.forgeApiUrl,
    ciChecksFile: join(request.runDir, CI_CHECKS_ARTIFACT_NAME),
    // #1496: the envelope carries the operator's model selection — unlike
    // the pre-#1496 empty input set, the worker has no ambient model
    // environment to fall back to, so the endpoint/model/format
    // coordinates ride the envelope (and the optional credential material
    // rides the #735 projected environment variable, never the envelope).
    // Repository config is still resolved by the engine from the trusted
    // base ref (`baseRef` above).
    inputs: engineInputs,
    // The worker environment is the executor's generic allowlist, never
    // forge context — EXCEPT the #735-projected forge-read material above:
    // downstream adapters resolve what they can from the platform and
    // repository identity in the envelope, and the preflights authenticate
    // from exactly this ambient object (nothing else leaks in).
    ambient,
    triggerReason: request.kind,
    // The envelope's re-review intent (#2028): an authorized same-head
    // re-review generation carries it, and the engine's admission projects
    // it to precheck's FORCE_REVIEW gate (the force overrides ONLY the
    // diff-unchanged skip). Absent means no intent.
    forceRereview: request.forceRereview === true,
  };
  const engineDependencies: ReviewDependencies = {
    workspace: request.workspace.rootPath,
    // Snapshot identity: absent unless the envelope's workspace is
    // provably this run's reviewed head with a proven merge base — see
    // `workerSnapshotIdentity`.
    ...(snapshotIdentity !== null ? { snapshotIdentity } : {}),
    runDir: request.runDir,
    outputsSink: "/dev/null",
    log: (line) => {
      tail.push(line);
      process.stderr.write(`[v3] ${line}\n`);
    },
    error: (line) => {
      tail.push(`ERROR: ${line}`);
      process.stderr.write(`[v3] ERROR: ${line}\n`);
    },
    annotate: (line) => process.stdout.write(`${line}\n`),
  };

  // #1855 checkpoint recovery: composed ONLY when the daemon put a
  // checkpoint context on the envelope (absent ⇒ no hook, the engine
  // behaves byte-identically). The worker stamps every turn-boundary
  // record from the envelope context + its own scope; the durable write
  // stays the daemon's (it fences with its live lease). The progress
  // exchange is best-effort by design: a failed write is a lost
  // resume-point, never a failed review.
  let pendingCheckpointWrites: Promise<void> = Promise.resolve();
  if (request.checkpoint !== undefined) {
    const checkpointCtx = request.checkpoint;
    const progressTmpPath = `${checkpointCtx.progressPath}.tmp`;
    const checkpointMode = shared ? SHARED_CLAIM_FILE_MODE : 0o600;
    const resumeRecord = checkpointCtx.resumeCheckpoint;
    engineDependencies.checkpoint = {
      context: {
        platform: request.platform,
        installationId: checkpointCtx.installationId,
        repoFullName: request.repoFullName,
        prNumber: request.prNumber,
        headSha: request.headSha,
        baseSha: request.baseSha,
        configFingerprint: checkpointCtx.configFingerprint,
        engineFingerprint: ENGINE_CHECKPOINT_FINGERPRINT,
        jobId: request.jobId,
        runId: request.runId,
        attempt: request.attempt,
        leaseOwner: checkpointCtx.leaseOwner,
        route: "review",
        model: request.modelSelection.modelId,
        wire: request.modelSelection.apiFormat === "anthropic" ? "messages" : "chat-completions",
        ttlMs: checkpointCtx.ttlMs,
      },
      // An expired resume record is dropped here (the envelope
      // validator deliberately did not expiry-check): the review runs
      // fresh rather than trusting a stale ledger.
      resume: resumeRecord !== undefined && resumeRecord.expiresAtMs > nowMs() ? resumeRecord : null,
      onCheckpoint: (record) => {
        if (controller.signal.aborted) return;
        // Serialized no-follow publish: the run directory is the only
        // place a checkpoint file may be created (a planted symlink at
        // the predictable temp name is REFUSED, never followed), and
        // each write waits for the previous one so the daemon never
        // observes a torn or out-of-order record.
        pendingCheckpointWrites = pendingCheckpointWrites
          .then(async () => {
            const proof = await ensureContained(request.runDir, progressTmpPath);
            if (!proof.contained) {
              throw new Error(proof.problem || "the progress temp path is not contained in the run directory");
            }
            // The write mode is umask-filtered; writeFileNoFollow's fchmod
            // makes the shared-claim group read deterministic (mirrors
            // the result-file write below).
            await writeFileNoFollow(progressTmpPath, JSON.stringify(record), { mode: checkpointMode });
            await rename(progressTmpPath, checkpointCtx.progressPath);
          })
          .catch((error: unknown) => {
            tail.push(`checkpoint progress write failed: ${errorMessage(error)}`);
          });
      },
    };
  }

  const context = (summary: string): TerminalContext => ({
    request,
    startedAtMs,
    nowMs,
    summary,
    tail,
  });
  const DEADLINE_SUMMARY = "the worker exceeded the execution deadline";
  const cancelledSummary = (): string => `cancelled by ${abortReason || "an abort"}`;

  let candidate: ExecutionResult;
  try {
    if (deadlineFired) {
      candidate = failedResult(context(DEADLINE_SUMMARY), "deadline", DEADLINE_SUMMARY);
    } else {
      try {
        const outcome = await (deps.runReview ?? runReviewEngine)(engineRequest, engineDependencies);
        if (deadlineFired) {
          candidate = failedResult(context(DEADLINE_SUMMARY), "deadline", DEADLINE_SUMMARY);
        } else if (controller.signal.aborted) {
          candidate = cancelledResult(context(cancelledSummary()));
        } else {
          const artifactInfo = statSync(join(request.runDir, ENGINE_ARTIFACT_NAME), {
            throwIfNoEntry: false,
          });
          if (artifactInfo === undefined || !artifactInfo.isFile()) {
            candidate = failedResult(
              context("the engine run left no publication artifact"),
              "worker_error",
              `the engine run left no ${ENGINE_ARTIFACT_NAME} artifact in the run directory`,
            );
          } else if (
            shared &&
            !(await makeGroupReadable(join(request.runDir, ENGINE_ARTIFACT_NAME)))
          ) {
            // The publication artifact is the controller's read target; under
            // the shared model it must be group-readable whatever umask the
            // engine inherited (the engine's own writes are umask-dependent).
            candidate = failedResult(
              context("the publication artifact could not be made group-readable"),
              "worker_error",
              `the ${ENGINE_ARTIFACT_NAME} artifact could not be made group-readable for the shared claim`,
            );
          } else {
            await attestPrimaryUsage(request.runDir, request.profiles.model);
            candidate = completedResult(context("the engine run completed"), outcome.reviewedHeadSha);
          }
        }
      } catch (error) {
        if (deadlineFired) {
          candidate = failedResult(context(DEADLINE_SUMMARY), "deadline", DEADLINE_SUMMARY);
        } else if (controller.signal.aborted) {
          candidate = cancelledResult(context(cancelledSummary()));
        } else {
          candidate = failedResult(
            context("the engine run failed"),
            "worker_error",
            errorMessage(error),
          );
        }
      }
    }
  } finally {
    // A finished run never keeps the process's signal handlers (and a
    // stale controller or deadline timer) alive: repeated in-process
    // invocations must not accumulate listeners or abort each other's
    // controllers.
    if (deadlineTimer !== null) clearTimeout(deadlineTimer);
    for (const [signalName, handler] of abortHandlers) process.removeListener(signalName, handler);
  }

  // A last-turn checkpoint must reach the progress file before the
  // process terminalizes: the daemon's pre-purge capture reads that file
  // only while this worker is still alive.
  await pendingCheckpointWrites;

  // The summary here lands only in the fallback's diagnostics (a candidate
  // that fails its own contract validation), so it states what the run
  // actually settled to — never a blanket failure claim.
  const settled = settleResult(
    context(candidate.status === "completed" ? "the engine run completed" : `the engine run settled as ${candidate.status}`),
    candidate,
  );
  if (settled === null) {
    process.stderr.write("worker: no contract-valid result could be built; exiting without a result file\n");
    return 1;
  }

  // The result file is written with the subsystem's own fail-closed care:
  // the parent path is proven contained in the run directory on disk (a
  // planted symlink is refused, never followed) and the write itself is
  // no-follow. Nothing outside the controller-owned run directory is ever
  // created. When the envelope names a shared group (#1631) the exchange
  // crosses a uid boundary, so the result is written group-readable
  // (0o640) and any created directories are setgid group-rwx (0o2770) —
  // otherwise the single-uid defaults apply.
  const proof = await ensureContained(
    request.runDir,
    request.resultPath,
    shared ? { dirMode: SHARED_CLAIM_DIR_MODE } : {},
  );
  if (!proof.contained) {
    process.stderr.write(
      `${boundedLine(`worker: the result path is not contained in the run directory: ${proof.problem}`)}\n`,
    );
    return 1;
  }
  try {
    await writeFileNoFollow(
      request.resultPath,
      JSON.stringify(settled, null, 2),
      shared ? { mode: SHARED_CLAIM_FILE_MODE } : {},
    );
  } catch (error) {
    process.stderr.write(
      `${boundedLine(`worker: the result file ${request.resultPath} could not be written: ${errorMessage(error)}`)}\n`,
    );
    return 1;
  }
  return 0;
}
