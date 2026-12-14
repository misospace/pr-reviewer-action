import type { RawInputs } from "../config/load-config.js";
import type { FetchLike } from "../platform/http.js";
import type { PlatformReadAdapter } from "../platform/types.js";
import type { ToolDeps } from "../tools/executors.js";
import type { ciGateBranch } from "../gates/workloads.js";
import type { PrecheckEvent, PrecheckOutput } from "../precheck/decide.js";
import type { CheckpointProducerContext } from "./resume.js";
import type { ReviewCheckpointRecord } from "../state/index.js";
import type { RunReviewResult } from "./review.js";

/** #726: canonical review intent/state. Forge-agnostic: no GITHUB_* / INPUT_*
 * environment keys — identity arrives as fields, ambient forge context via
 * `ambient` (the keys `buildStageEnv` projects, e.g. GITHUB_SERVER_URL). */
export interface ReviewRequest {
  /** Forge/repository identity, "owner/name" or the forge equivalent. */
  repository: string;
  prNumber: string;
  /** Reviewed head commit-ish ("" = unset; adapter path fills from event). */
  headSha: string;
  /** Trusted base commit-ish for repository config + standards ("" = unset). */
  baseRef: string;
  /** "" | "true" | "false" — the cross-repository PR flag as the stages ABI carries it. */
  isForkPr: string;
  /** Platform hint ("" = auto-resolve downstream). */
  platform: string;
  forgejoApiUrl: string;
  /** Where the CI-wait evidence table was written (v2: $runner.temp). */
  ciChecksFile: string;
  /** Resolved contract inputs (unresolved raw inputs; the ENGINE resolves
   * repository config from `baseRef` — effective config is request state). */
  inputs: RawInputs;
  /** Forge/runner ambient context keys (see AMBIENT_KEYS in src/run/env.ts).
   * Adapters pass their whole environment; engine callers pass only what
   * they need. Never a path to process.env. */
  ambient: Record<string, string | undefined>;
  /** Why this review runs ("push", "label", "comment-command", "manual", ...). */
  triggerReason: string;
  /** Explicit re-review intent (the `ai-review` label semantics): projected
   * to precheck's FORCE_REVIEW gate, which overrides only the diff-unchanged
   * fingerprint skip — the draft, fork, stale-head and label/comment gates
   * are untouched. */
  forceRereview: boolean;
  /** The forge event the host already RECEIVED (#726: event reception stays
   * host-owned; the request carries the received event summary so the
   * ENGINE-owned admission stage can decide). The exact `PrecheckEvent`
   * shape `runPrecheck` consumes — no second event type. */
  event?: PrecheckEvent;
  /** The event's head SHA (EVENT_HEAD_SHA), for admission's superseded guard. */
  eventHeadSha?: string;
  /** Cancellation: when provided and aborted, the engine aborts its internal
   * v3 cancellation scope (src/runtime/signals.ts) and refuses to start when
   * already aborted. An abort at any later point also throws — a cancelled run
   * never resolves with a result. Provenance-only field: `triggerReason` is
   * recorded, never consulted; `forceRereview` is projected to precheck's
   * FORCE_REVIEW gate (rerun admission is the engine's first stage — see
   * docs/architecture/engine-boundary.md). */
  signal?: AbortSignal;
}

/** #726: external capabilities injected by the host. Kept OUTSIDE the engine:
 * webhook/event reception, installation auth, durable queue/state, repository
 * clone/cache lifecycle, executor scheduling, and final forge publication. */
export interface ReviewDependencies {
  /** The reviewed checkout (repo map, standards file, related-code context). */
  workspace: string;
  /** Explicit artifact run dir — required; no env/global default (#838). */
  runDir: string;
  /** The platform read API injected by the host. Optional only because the
   * Action adapter path builds the same default adapter the pipeline always
   * built from the RESOLVED stage state (config + this request) — stage ABI,
   * never process env; direct engine callers inject it. */
  adapter?: PlatformReadAdapter;
  /** Step-output sink path (the GITHUB_OUTPUT equivalent; "/dev/null" = discard). */
  outputsSink: string;
  /** Step-summary sink path; "" = none. */
  stepSummaryPath?: string;
  fetchImpl?: FetchLike;
  /** Disk mirror of the artifact bus (default true). */
  persistArtifacts?: boolean;
  now?: () => number;
  sleep?: (seconds: number) => Promise<void>;
  log: (line: string) => void;
  error: (line: string) => void;
  annotate: (line: string) => void;
  quiet?: boolean;
  /** CI-gate override for tests; explicit null disables the gate. */
  ciGate?: ReturnType<typeof ciGateBranch> | null;
  /** Explicit bundle entry the CI subprocess re-enters (adapter computes it
   * from its environment; engine callers without a bundle omit it). */
  ciGateEntry?: string;
  /** #726: invoked after a PASSING engine admission, before any review
   * stage, so the host can run between-stage side effects (the Action
   * adapter supplies the #914 ack-reaction behavior here). Awaited when it
   * returns a promise. Never invoked on a skipped admission. */
  onAdmission?: (admission: PrecheckOutput) => void | Promise<void>;
  /** #1240 TEST SEAM ONLY: replay the stamped-build revision-scoping path
   * with a given release stamp. Production callers never set it — the
   * engine takes the executing identity from the bundle's own build stamp
   * (src/version.ts), the only stamp a running build can vouch for. */
  executingActionVersion?: string;
  /** #1748 TEST SEAM ONLY: the tool fetch/resolver DI pair the native loop's
   * executors accept (`ToolDeps.fetch` serves web_fetch/web_search;
   * `ToolDeps.resolver` backs the per-hop public-DNS gate). Production
   * callers never set it — the executors fall back to their own stack
   * byte-for-byte. Tests inject it so a loop fixture can serve an
   * authoritative-registry document to web_fetch without real network I/O. */
  toolIo?: Pick<ToolDeps, "fetch" | "resolver">;
  /** #F2 TEST SEAM ONLY: the pinned head-listing result the engine would
   * get from `git ls-tree` over the workspace. `{ ok: false }` reproduces
   * a failed/truncated listing — the run then advertises and dispatches no
   * source tools (the fork-lane posture). Production callers never set
   * it; the engine always runs the real listing. */
  pinnedListing?: { readonly ok: boolean };
  /** #1855: optional exact-head review checkpoint hooks, composed ONLY by
   * the controller's worker runner when checkpoint recovery is enabled for
   * this execution (never by the standalone Action, which stays
   * byte-identical). `context` is the identity a checkpoint record must
   * carry (validated against the run's own live lease by the #1854 write
   * fence downstream); `resume` is a durable record the host re-read and
   * the engine independently re-asserts before trusting; `onCheckpoint`
   * receives every monotonic turn-boundary record for the host to forward
   * — the engine never touches the store or filesystem for this itself. */
  checkpoint?: {
    readonly context: CheckpointProducerContext;
    readonly resume?: ReviewCheckpointRecord | null;
    onCheckpoint: (record: ReviewCheckpointRecord) => void;
  };
  /** Signoff snapshot identity: the commit triple of the LOCAL object
   * store the engine reads snapshot evidence from. When present, composed
   * ONLY by the controller's worker runner from its validated execution
   * envelope's acquisition workspace (the controller-created exact-head
   * extraction #732, re-checked by the worker seam before this field
   * exists at all). Absent, the engine composes its own identity from the
   * trusted admission identities: same-repo runs read the host workspace's
   * object database, and fork runs acquire the reviewed head into an
   * engine-owned bare object store (fetch only — never a checkout). Either
   * way the engine treats the identity as the READ TARGET for
   * revision-addressed diff/manifest evidence — never as proof:
   * `readReviewSnapshot` independently re-verifies every commit object,
   * re-computes the merge base, and refuses ambiguity; a shallow or
   * foreign store refuses rather than degrades. Nothing here substitutes a
   * forge read for it. */
  snapshotIdentity?: {
    readonly baseSha: string;
    readonly headSha: string;
    readonly mergeBaseSha: string;
  };
}

export type { RunReviewResult as EngineRunResult };
