/** The production controller daemon/runtime (#1348): the executable
 * control-plane composition that turns the shipped operator libraries
 * (#727 config/adoption, #728 events/jobs, #730 ingress, #731 queue, #732
 * acquisition, #733 executor, #735 credentials, #736 state) into a
 * long-lived service that receives a forge event, schedules one
 * exact-head generation, executes it, persists the result, and publishes
 * it.
 *
 * COMPOSITION ONLY, by the issue's own rule: there is no second reviewer
 * implementation here and no new policy. Every seam this module binds
 * already exists:
 *
 * - **Startup and durable state** — the operator's instance config arrives
 *   pre-validated (`InstanceConfig`); the #736 migration hook runs BEFORE
 *   the daemon accepts work (`migrate`), the control-plane store and the
 *   queue store are bound (PostgreSQL through the sync-over-async snapshot
 *   adapter, or the durable JSON-file store), and `recover()` restores
 *   queued/running/publishing state. Any uncertain state fails
 *   construction — the daemon never starts on state it cannot validate.
 * - **Forge ingress and adoption** — canonical events enter through ONE
 *   intake (`ingest`): the control plane's idempotency-key layer dedupes
 *   redeliveries, the #727 adoption policy decides whether the repository
 *   is reviewed at all, `dispatchCanonicalEvent` mints the deterministic
 *   #728 generation, and the #731 queue gets it. A failed enqueue releases
 *   the ledger reservation (the dispatch contract). The forge webhook
 *   ingress binds through `createOperatorHost` (which unconditionally
 *   wires the follow-up consumer); missed-webhook reconciliation runs on
 *   a bounded schedule through the injected reconcile pass, which the
 *   daemon hands its CONTEXT to (the ledger, the PER-EVENT identity
 *   resolver the daemon's own intake mints with, and the queue handoff)
 *   so the poll mints the SAME generation the intake mints on EVERY
 *   identity field (#1443). `reconcile.poll` binds that composition in the
 *   daemon itself, so no operator callback can drop the identity (#1446).
 *   The intake is
 *   PLATFORM-AWARE: one daemon instance serves ONE forge platform, and
 *   `webhook.platform` selects the intake it binds — the GitHub App intake
 *   (`X-Hub-Signature-256`, bound here), the native Forgejo intake
 *   (`X-Gitea-Signature`) or the native GitLab intake (#740, #1677). When
 *   the operator binds `forgeIntegration`, the daemon additionally serves ONE
 *   named forge integration: every job its intake mints carries that stable
 *   identity and the envelope's endpoint is resolved by it (#1440).
 * - **Scheduling and execution** — the daemon drives `tick()` on its own
 *   timer, renews worker leases while the executor reports liveness,
 *   prepares exact-head workspaces through #732, resolves ONLY the
 *   selected run-scoped credential references through #735, and selects
 *   the operator-approved #733 executor profile (local reference or #734
 *   Kubernetes). Repository config can never supply infrastructure:
 *   profiles are names, resolved operator-side.
 * - **Result and publication** — the durable publisher persists the
 *   normalized result and usage to the control plane BEFORE any forge
 *   side effect, enforces the exact-head gate, and retries the write from
 *   durable state without rerunning the model (`./publication.ts`).
 * - **Process lifecycle** — startup recovery reconciles abandoned workers
 *   through the #733 `reconcile`/`cancel` seam and feeds settled results
 *   back through the queue's `resolveRecovered` seam (a settled result is
 *   never rerun; a superseded recovered worker is cancelled by identity).
 *   The reconciliation runs BEFORE the queue's own `recover()`: a record
 *   whose worker is provably alive is ADOPTED (its lease is taken over
 *   and kept alive) instead of being requeued into a second dispatch of
 *   the same review, and only the records no live worker was proven for
 *   fall through to the lease-expiry path.
 *   SIGTERM/SIGINT close intake, drain active work for a bounded window,
 *   cancel the remainder, and flush durable state.
 *
 * Every forge read and write travels through the INJECTED forge
 * capability (`ControllerForgeCapability`) — the platform adapters the
 * operator binds — never through a forge-specific CLI. Credential
 * material never appears in durable state, request envelopes, or logs:
 * the daemon plans opaque references and the broker resolves material at
 * the final handoff.
 */

import { createServer, type Server } from "node:http";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import type { CanonicalForgeEvent } from "../events/types.js";
import { decideAdoption } from "../config/adoption.js";
import type { ForgeIntegration, InstanceConfig } from "../config/instance-config.js";
import { forgeFamily } from "../config/instance-config.js";
import {
  checkpointContentEqual,
  CHECKPOINT_MAX_ENCODED_BYTES,
  checkpointScopeKey,
  decodeReviewCheckpoint,
  StateConflictError,
  type ControlPlaneStore,
  type QueueSnapshotStore,
  type ReviewCheckpointRecord,
  type RunTransitionPatch,
  type StateMutation,
} from "../state/index.js";
import {
  isOperatorCancellation,
  JsonFileQueueStore,
  OPERATOR_CANCELLATION_REASON,
  ReviewQueueController,
  type ExecutionOutcome,
  type JobExecutor,
  type QueueStore,
  type SchedulerOptions,
} from "../queue/index.js";
import type { JobRecord } from "../queue/types.js";
import type { BuildJobOptions, ReviewJob } from "../jobs/types.js";
import { FORGE_INTEGRATION_PATTERN, authorizedRereviewNonce } from "../jobs/generation.js";
import {
  dispatchCanonicalEvent,
  type GenerationClaim,
  type GenerationLedger,
} from "../ingress/dispatch.js";
import { reconcileRepositories, type ReconcileReport } from "../ingress/reconcile.js";
import type { ReadResult } from "../ingress/api-client.js";
import type { MirrorCache } from "../acquisition/index.js";
import {
  EXECUTION_ORPHANED_CATEGORY,
  forgeApiUrlProblem,
  validateExecutionRequest,
  validateExecutionResult,
  type ExecutionCheckpointContext,
  type ExecutionProfiles,
  type ExecutionRequest,
  type ExecutionResult,
  type Executor,
} from "../executor/index.js";
import { readBoundedFileNoFollow } from "../executor/paths.js";
import type { CredentialRef } from "../credentials/types.js";
import { createOperatorHost, type OperatorHost } from "../ingress/operator-host.js";
import { ingressWebhookPath } from "../ingress/endpoints.js";
import { forgeEnforcesWebhookRoute } from "../platform/forge-identity.js";

import type { FollowUpConsumerOptions } from "../ingress/followup-host.js";
import {
  createControllerRequestBuilder,
  createExecutorSelector,
  executionCheckpointProgressPath,
  executionRequestPath,
  executionRunId,
  type ControllerRequestBuilder,
  type ExecutorSelector,
} from "./execution.js";
import { createDurablePublisher } from "./publication.js";
import {
  mirrorRunTransition,
  runFailureReason,
  startRunRecord,
} from "./run-lifecycle.js";
import {
  createSnapshotBackedQueueStore,
  type SnapshotBackedQueueStore,
} from "./snapshot-adapter.js";

/** The forge labels THIS daemon can serve at its intake/reconcile boundary.
 * The declared vocabulary is the platform seam's (`isForgeId`, #1682); this
 * is what the controller can COMPOSE today — GitHub, the two Gitea-family
 * identities, and GitLab (its own wire family, #1677). A label the daemon
 * cannot compose is refused by name rather than mapped onto another
 * family. */
function isDaemonServedPlatform(value: unknown): value is "github" | "forgejo" | "gitea" | "gitlab" {
  return value === "github" || value === "forgejo" || value === "gitea" || value === "gitlab";
}

/** The forge reads and writes the daemon performs, bound by the operator
 * to the platform capability layer (`src/platform/`). No forge CLI. */
export interface ControllerForgeCapability {
  /** The mirror cache serving this job's repository (#732), with the
   * clone URL and credentials the operator configured. */
  mirrorFor(job: ReviewJob): Promise<MirrorCache>;
  /** Current PR head on the forge, for the exact-head publication gate. */
  currentHeadSha(job: ReviewJob): Promise<string | null>;
  /** The PR's current identity, read through the platform capability
   *  (#1772): the head sha, the numeric PR id, the base sha, and the
   *  fork derivation. `null` when the forge reports no usable PR.
   *
   *  The `installationId` is the installation the read AUTHENTICATES as
   *  (the App installation a GitHub deployment serves): a private
   *  repository's pull request is invisible to an unauthenticated read,
   *  so the forced rereview would never see the head it must review. The
   *  daemon passes the installation its minted job carries, so the read
   *  and the generation agree on ONE installation. */
  readPrIdentity(input: {
    readonly repoFullName: string;
    readonly prNumber: number;
    readonly installationId: string;
  }): Promise<{
    readonly headSha: string;
    readonly prId: number;
    readonly baseSha: string;
    readonly fork: boolean;
  } | null>;
  /** The durable-result forge write (platform capability, never a CLI).
   * A legacy payload renders as the fenced sticky comment; a
   * verdict-publication envelope (#1926) renders through the shared
   * publisher as a native review bound to `resultHeadSha`. `retry` marks
   * a pass after an earlier pending one, so an ambiguous landed write is
   * probed before a second submission. `nativeUnbound` discloses an
   * ADVISORY review that landed without a verified commit binding — an
   * authoritative verdict never publishes unbound (it settles terminally
   * with disclosure), so the durable record only carries this flag for a
   * COMMENT event whose landing the seam cannot attest. */
  publish(input: {
    readonly job: ReviewJob;
    readonly resultPayload: string;
    readonly resultHeadSha: string;
    readonly retry: boolean;
  }): Promise<{
    readonly publicationId: string;
    readonly nativeUnbound?: true;
  }>;
}

/** Identity resolution for one canonical event: the daemon-bound
 * adoption/effective-config resolution that decides whether (and under
 * what identity) the event schedules a review generation. `null` = the
 * event must not schedule. */
export type EventIdentityResolver = (
  event: CanonicalForgeEvent,
) => Promise<BuildJobOptions | null>;

/** Executor construction the daemon may need to override (tests bind
 * fakes; production binds the cluster seams for kubernetes profiles). */
export interface ExecutorBindings {
  /** REQUIRED when any `kubernetes` profile is configured: constructs the
   * executor from the profile spec plus the daemon-bound cluster seams. */
  readonly kubernetes?: (
    spec: import("../config/instance-config.js").KubernetesExecutorSpec,
    profileName: string,
  ) => Executor;
  /** Test override for `kind: "local"` profiles. */
  readonly local?: (spec: import("../config/instance-config.js").LocalExecutorSpec, profileName: string) => Executor;
}

/** The context the daemon hands the operator's reconciliation pass (#1443).
 *
 * The poll mints its OWN generations (the daemon does not mint them for
 * it), so the identity those generations carry is the operator's business
 * — except for the daemon's bound forge-integration identity, which is
 * INFRASTRUCTURE the daemon owns. The context is the single handoff that
 * carries it: a poll that minted an identity-less job would mint a
 * generation id that never converges with the daemon's own intake (the
 * identity is part of the id), and would buy a SECOND review of the same
 * head. */
export interface ReconcileContext {
  /** The daemon's own durable generation ledger — the poll's dedupe ledger. */
  readonly ledger: GenerationLedger;
  /** The identity the daemon's own intake mints a job with for the SAME
   *  event: the per-repository resolution (config fingerprint, adoption
   *  epoch) plus the bound forge-integration identity. `null` means the
   *  intake mints NOTHING for that repository (the adoption policy
   *  refuses it), so the poll must mint nothing either. */
  resolveBuildOptions(event: CanonicalForgeEvent): Promise<BuildJobOptions | null>;
  /** The queue handoff for the polled generations: resolves TRUE when the
   * daemon accepted the job, and REJECTS with the daemon's refusal (a
   * `RangeError` naming the rule) when it refused it — the daemon
   * RELEASES the durable reservation before the rejection propagates. The
   * poll treats a rejecting handoff as a refusal, RECORDS the reason, and
   * releases the reservation over it (idempotent — the daemon already
   * released it) — so a mis-wired poll is observable (the operator reads
   * the reason) and re-discovered on the next pass, never a silently
   * duplicated review. */
  enqueueJob(job: ReviewJob): Promise<boolean>;
}

/** The poll wiring the daemon composes into a reconciliation pass when the
 * operator binds `reconcile.poll` (#1446).
 *
 * It is the SAME composition an operator `run` writes by hand —
 * `reconcileRepositories` bound to the daemon's context — minus any callback
 * the operator could mis-wire. The daemon supplies the ledger, the PER-EVENT
 * identity resolver, and the queue handoff itself, so the identity the mint
 * site hashes cannot be dropped, replaced with a private copy of the
 * instance config, or handed to the wrong installation: a bound daemon's
 * poll converges with its own intake by construction (#1443's invariant,
 * made un-ignorable). Bind `run` instead when the pass needs anything this
 * shape does not carry. */
export interface ReconcilePollBinding {
  /** The forge lister for the polled platform: the GitHub App capability
   * client and the Forgejo ingress client both expose this shape. It is the
   * operator's injected capability, never a forge CLI. */
  readonly listOpenPullRequests: (repo: string) => Promise<ReadResult<unknown[]>>;
  /** The repositories the pass polls. A discovered entry outside this scope
   * never reserves a generation (#1025). */
  readonly repos: readonly string[];
  /** The installation the lister spoke to, when the platform carries one.
   * It is a minted identity field, not just a listing coordinate: it is
   * hashed into the generation id, so it MUST be the same installation the
   * daemon's intake normalizes its deliveries to — a poll that names another
   * one mints a second generation of the head the webhook already claimed.
   * The daemon cannot read the forge's installation id off a delivery, so it
   * cannot check this for you. */
  readonly installationId?: string | undefined;
  /** What the daemon does with every pass's report (#1446).
   *
   * The composed pass has no operator holding its return value, so WITHOUT
   * this a permanently broken poll — a lister that fails every tick, a
   * handoff that refuses — is indistinguishable from a quiet forge. The
   * daemon hands over the WHOLE report (`discovered`, `skipped`,
   * `handoffRefusals` with the reason each handoff gave, `failedRepositories`) and
   * decides nothing from it: logging, metrics, and alerting stay the
   * operator's. Absent → the pass still runs and its refusals still release
   * their reservations; the operator has simply chosen to see nothing.
   *
   * Called once per pass, after the pass settled; a throwing callback is
   * swallowed, because a broken logger must never stop the reconciliation
   * schedule. */
  onReport?(report: ReconcileReport): void | Promise<void>;
}

export interface ControllerDaemonOptions {
  /** The validated operator instance config (#727). The daemon refuses to
   * start without it — there is no partial policy. */
  readonly instance: InstanceConfig;
  /** The control-plane store (#736): PostgreSQL in production (the host
   * binds the pool), in-memory for tests. */
  readonly controlPlane: ControlPlaneStore;
  /** Schema migrations (#736), run and proven BEFORE the daemon accepts
   * work. Required whenever the control plane is a network database; the
   * host binds `runControlPlaneMigrations` to its pool. */
  readonly migrate?: () => Promise<void>;
  /** The durable state directory: the default queue-snapshot file lives
   * here (created 0700 when missing). */
  readonly durableStateDir: string;
  /** Async snapshot backend (PostgreSQL, #736) wired through the sync
   * adapter. Absent → the durable JSON-file store inside
   * `durableStateDir`. A direct synchronous `queueStore` override (tests)
   * wins over both. */
  readonly queueSnapshotStore?: QueueSnapshotStore;
  readonly queueStore?: QueueStore;
  /** Absolute controller-owned root for per-attempt run directories. */
  readonly runsRoot: string;
  /** Absolute mirror-cache root for #732 acquisition. */
  readonly workspaceCacheRoot: string;
  /** The injected forge capability (platform adapters — never a CLI). */
  readonly forge: ControllerForgeCapability;
  /** Approved profile NAMES per run, resolved operator-side from the
   * effective config (#727). Repository config selects names only. */
  resolveProfiles(job: ReviewJob): Promise<ExecutionProfiles>;
  /** Opaque credential REFERENCES for the run's worker plan (#735). */
  credentialRefs(job: ReviewJob, runId: string): Promise<readonly CredentialRef[]>;
  /** Adoption/effective-config identity resolution per event. The default
   * consults the control plane's adopted-repository records and the
   * instance config's adoption policy (`createAdoptionIdentityResolver`);
   * a custom resolver may replace it. */
  readonly resolveEventIdentity?: EventIdentityResolver;
  /** Executor construction overrides (see `ExecutorBindings`). */
  readonly executors?: ExecutorBindings;
  readonly kubernetesDeploymentDefaults?: import("../config/instance-config.js").KubernetesDeploymentDefaults;
  readonly kubernetesSharedVolumes?: readonly import("../config/instance-config.js").KubernetesVolumeMapping[] | null;
  /** The instance-config forge integration `name` this daemon instance
   * serves (#1440). Infrastructure bound by the operator; never
   * repository- or event-supplied. When bound, every job this daemon's
   * intake mints carries this identity and the execution envelope's
   * `forgeApiUrl` is resolved by it; startup refuses unless exactly one
   * `instance.forges` entry has the name. */
  readonly forgeIntegration?: string;
  /** Workspace-extraction override (tests bind a fake; production uses
   * `createReviewWorkspace` from #732 acquisition). */
  readonly createWorkspace?: import("./execution.js").RequestBuilderDeps["createWorkspace"];
  /** Queue timing (epoch-ms durations; every value is validated). */
  readonly tickIntervalMs?: number;
  readonly settleWindowMs?: number;
  readonly leaseTtlMs?: number;
  readonly maxAttempts?: number;
  readonly retryBaseMs?: number;
  readonly retryMaxMs?: number;
  /** The queue's per-scope sub-limits (#731), forwarded verbatim to the
   * scheduler: `scopeKeyOf` maps an active record to a scope ("" = none)
   * and `scopeLimitOf` caps a scope (0 = unbounded). An executor profile's
   * `max-reviews` becomes live through these (see
   * `executorProfileSchedulerScope`). Absent → no sub-limit. */
  readonly scopeKeyOf?: (record: JobRecord) => string;
  readonly scopeLimitOf?: (scopeKey: string) => number;
  /** Graceful-drain budget for shutdown, in ms. */
  readonly drainMs?: number;
  /** How long a minted generation's dedupe claim stays live (the
   * idempotency horizon for redelivery protection). Default 7 days; it
   * must never be shorter than the deployment's queue-compaction
   * retention (#736: the durable dedupe and the compaction horizon are a
   * coupled pair). */
  readonly generationClaimTtlMs?: number;
  /** Bounded missed-webhook reconciliation schedule. Exactly ONE of `poll`
   * or `run` is bound: `poll` is the canonical composition the daemon drives
   * itself, `run` is a custom pass the operator owns. Neither or both fails
   * construction. */
  readonly reconcile?: {
    readonly intervalMs: number;
    /** The forge platform the poll observes. It is part of the generation
     * identity, so a poll mislabelled as the other FAMILY would mint a
     * generation that never converges with its own webhook delivery. When
     * the daemon serves an intake (`webhook.platform`), the two MUST agree
     * IN FAMILY (`forgeFamily`): a `gitea` instance polls as the `forgejo`
     * family, exactly like its intake mints — a `github` poll against a
     * Gitea-family intake fails construction (fail closed). REQUIRED for
     * `poll` when there is no intake platform to inherit: the daemon mints
     * the poll's generations and must name the forge it polled. */
    readonly platform?: "github" | "forgejo" | "gitea" | "gitlab";
    /** The canonical reconciliation composition (#1446): the daemon runs
     * `reconcileRepositories` itself against its OWN context (ledger,
     * per-event identity resolver, queue handoff), so the identity the mint
     * site hashes cannot be ignored — there is no operator callback between
     * the daemon and the mint. */
    readonly poll?: ReconcilePollBinding;
    /** One reconciliation pass the OPERATOR composes: bind
     * `reconcileRepositories` with `context.ledger`,
     * `context.resolveBuildOptions`, and `context.enqueueJob` (which
     * resolves TRUE when the daemon accepted the job and REJECTS with the
     * refusal reason when it refused it). The daemon hands the pass its
     * context — the ledger, the PER-EVENT identity resolver (so the poll
     * mints the SAME generation the daemon's own intake mints, on every
     * identity field), and the queue handoff. On a BOUND daemon a pass that
     * mints from its own options instead is refused by the handoff, never
     * silently diverged; an UNBOUND daemon keeps its permissive contract (the
     * operator's own build options decide), so there the two mint sites are
     * the operator's to keep in step. Prefer `poll`, where the wiring cannot
     * be mis-stated. */
    run?(context: ReconcileContext): Promise<void>;
  };
  /** The operator's configured GitHub App installation identity (#1723).   * The reconciliation poll mints its events with it (#1624); the GitHub
   * intake uses the SAME value to repair a delivery that omitted
   * `installation.id`, so webhook and poll converge on one identity. When
   * absent/empty the GitHub intake instead REFUSES a job-minting delivery
   * with no installation identity (fail closed, visible in diagnostics).
   * Ignored for non-GitHub platforms. */
  readonly githubInstallationId?: string | undefined;
  /** #1911: the AGPL §13 corresponding-source offer URL, startup-validated
   * (explicit plain http(s) form). Forwarded to the intake host: when
   * non-empty, every intake response carries it as a `Link:
   * <url>; rel="alternate"` header, so the configured offer reaches remote
   * users through the existing HTTP surface even when the admin listener is
   * off. Absent/empty serves no offer. */
  readonly sourceOfferUrl?: string | undefined;
  /** The forge webhook ingress binding. The intake is PLATFORM-AWARE: the
   * daemon serves exactly ONE forge platform per instance (its forge
   * capability is a single per-platform capability), and `platform` selects
   * the intake the daemon binds — `github` the GitHub App intake
   * (`X-Hub-Signature-256`) or `forgejo`/`gitea` the native Gitea-header
   * intake (`X-Gitea-Signature`; #1682: `gitea` names the identity, the
   * family — and the intake implementation — is shared with `forgejo`).
   * When present, the daemon constructs the operator
   * host (which unconditionally binds the follow-up consumer) and serves it
   * on `port`. */
  readonly webhook?: {
    /** The forge platform this daemon instance serves: `github` (the GitHub
      * App intake), `forgejo`/`gitea` (the native Gitea-header intake —
      * `gitea` is the identity selected by a `kind: gitea` instance #1682;
      * the wire intake is the same verified `X-Gitea-Signature` one, and the
      * canonical events/jobs it mints carry the `forgejo` family, so poll
      * and webhook converge) or `gitlab` (the native GitLab intake, #740 —
      * its own verified pipeline, mounted on its own canonical route). */
    readonly platform: "github" | "forgejo" | "gitea" | "gitlab";
    readonly port: number;
    readonly secret: string;
    /** The follow-up consumer configuration; the daemon injects its own
     * generation ledger. Everything else is operator-bound. */
    readonly followUp: Omit<
      FollowUpConsumerOptions,
      "rateLimitStore" | "rateLimitLedgerPath" | "ledger"
    >;
    readonly maxBodyBytes?: number;
    readonly rereviewLabel?: string;
  };
  /** #1855 exact-head review checkpoint recovery. Off unless `enabled`
   * is exactly true: the envelope then carries a checkpoint context for
   * every eligible review execution, the worker's turn-boundary records
   * are forwarded into the #1854 store via `put-checkpoint` under THIS
   * daemon's lease, and the captured record rides the NEXT attempt's
   * envelope for the engine to resume from. `pollMs` is the forwarding
   * interval (floor 1000); `ttlMs` the requested record lifetime. The
   * standalone Action lane never composes this — default off is the
   * byte-identical behavior. */
  readonly checkpointRecovery?: {
    readonly enabled?: boolean;
    readonly pollMs?: number;
    readonly ttlMs?: number;
  };
  /** Injected clock (epoch ms); defaults to the system clock. */
  readonly now?: () => number;
}

/** The running daemon: health introspection plus the graceful stop. */
export interface ControllerDaemon {
  /** Feed one canonical event through adoption → dispatch → queue. */
  ingest(event: CanonicalForgeEvent): Promise<"scheduled" | "duplicate" | "ignored">;
  /** Hand one minted generation to the queue — the reconciliation pass's
   * handoff (the poll mints the generation; the daemon owns the queue).
   * A REFUSED handoff (the daemon's forge-integration identity guard)
   * releases the durable reservation BEFORE the failure propagates, so
   * the head is re-discovered instead of staying suppressed. */
  enqueue(job: ReviewJob): Promise<void>;
  /** Force a review generation for one pull request (#1772): the forge
   *  read of the PR's current identity, the adoption gate, the identity
   *  resolution, the dispatch reservation, and the queue handoff — the
   *  SAME path the intake takes — with a FRESH NONCE, so the forced
   *  generation is never deduped against the head's previous generation. */
  forceRereview(input: { readonly repoFullName: string; readonly prNumber: number }): Promise<
    | { readonly status: "scheduled"; readonly jobId: string }
    | { readonly status: "refused"; readonly reason: string }
  >;
  /** Cancel one run's generation (#1772): the queue owns the
   *  cancellation; the control plane owns the run record. */
  cancelRun(runId: string): Promise<
    | { readonly status: "cancelled" }
    | { readonly status: "refused"; readonly reason: string }
    | { readonly status: "publish-undetermined"; readonly reason: string }
  >;
  /** The generation ledger the operator's ingress/reconciliation binds. */
  readonly ledger: GenerationLedger;
  /** The operator host when `webhook` was configured. */
  readonly operatorHost: OperatorHost | undefined;
  /** The CANONICAL route the served intake answers on (#1682) — the route
   * the ingress seam names for this platform (`/webhooks/gitea` for a Gitea
   * instance, `/webhooks/forgejo` for a Forgejo instance), or "" when the
   * platform has no route in that seam (the GitHub App intake is
   * path-agnostic) or the daemon serves no intake.
   *
   * It is the route an operator points the forge webhook at, so the daemon
   * REPORTS it (the controller's startup summary) instead of leaving the
   * operator to guess. A `gitea` daemon ENFORCES it: a delivery addressed
   * to any other path is refused with a fixed 404 and never reaches the
   * webhook processing. A `forgejo` daemon reports the canonical route but
   * stays path-agnostic — existing webhook URLs keep working (#1683). */
  readonly intakeRoute: string;
  /** "" while every persisted queue mutation is durable; otherwise the
   * latched persistence-failure message (the daemon's health signal). */
  queuePersistenceError(): string;
  /** Intake installation-identity diagnostics (#1723): deliveries whose
   * missing/invalid `installation.id` was REPAIRED from the configured App
   * installation, and job-minting deliveries REFUSED because no identity
   * was resolvable. Exposed through `/admin/diagnostics`, so a misrouted
   * webhook is visible at intake time instead of after the worker's auth
   * retries settle. */
  intakeInstallationDiagnostics(): {
    readonly repairs: number;
    readonly refusals: number;
  };
  /** True once `stop()` closed intake. */
  readonly stopped: boolean;
  /** Graceful stop: intake closed, bounded drain, cancel the remainder,
   * flush durable state, close the webhook server. Idempotent. */
  stop(): Promise<void>;
  /** TEST-ONLY image of a crashed process: stop the timers WITHOUT
   * draining, cancelling, or flushing — leaving durable state exactly as
   * an ungraceful death would. Production recovery never depends on this
   * being called; the restart tests use it to prove that recovery works
   * from the state a crash actually leaves behind. */
  abandon(): void;
}

const DEFAULT_TICK_INTERVAL_MS = 1_000;
const MIN_INTERVAL_MS = 50;
const DEFAULT_DRAIN_MS = 5_000;
const DEFAULT_LEASE_TTL_MS = 30 * 60 * 1_000;
const DEFAULT_SETTLE_WINDOW_MS = 2_000;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_BASE_MS = 1_000;
const DEFAULT_RETRY_MAX_MS = 10 * 60 * 1_000;
const DEFAULT_GENERATION_CLAIM_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const QUEUE_SNAPSHOT_FILENAME = "queue-snapshot.json";
const GENERATION_CLAIM_PREFIX = "generation:";
const GENERATION_CLAIM_BINDING = "review-generation";
/** The epoch the default resolver assigns on first adoption. Adoption
 * epoch management (bumping on disable/re-enable) is the operator API's
 * concern (#737); this composition never invents epochs silently. */
const FIRST_ADOPTION_EPOCH = "1";

/** The durable generation ledger (#1348): the dispatch dedupe key lives
 * in the control plane's idempotency-key layer — the #736 doc names that
 * layer as "the controller's durable dedupe for redeliveries".
 *
 * ACQUIRE/RELEASE CONTRACT. Every reservation carries an OWNER TOKEN: the
 * durable binding is `review-generation#<token>`, so the store's
 * idempotency-key layer answers the only question that matters across a
 * restart — "does somebody else own this generation?".
 *
 * - `addIfAbsent` claims the key under a FRESH token. The store rejects a
 *   claim whose binding differs from the stored one, so a generation that
 *   is already reserved (by this process before a restart, or by another
 *   controller) is a DUPLICATE, never a second mint. A lost
 *   acknowledgement (the write landed, the answer did not) is resolved by
 *   reading the key back: the reservation is ours only when the stored
 *   binding IS our token. An optional per-claim `ttlMs` overrides the
 *   ledger's default horizon for THAT claim only (the follow-up host's
 *   request-claim lease, #2028); an EXPIRED claim is re-takeable by anyone,
 *   so a bounded lease lets an interrupted owner's claim lapse and be
 *   recovered instead of suppressing redeliveries for the full default
 *   horizon. The generation reservation itself keeps the default horizon.
 * - `remove` RELEASES the durable claim (the dispatch contract for a
 *   failed enqueue) instead of only forgetting it in process memory, so a
 *   redelivery re-mints the generation immediately instead of being
 *   suppressed until the claim's horizon expires. Only the owner may
 *   release: a key bound to a different token is refused by the store.
 *
 * The in-process fast path (`memory`) answers a hot redelivery without a
 * database round-trip; it is a cache of the durable truth, never the
 * truth itself. */
export class ControlPlaneGenerationLedger implements GenerationLedger {
  private readonly store: ControlPlaneStore;
  private readonly now: () => number;
  private readonly ttlMs: number;
  /** This process's OWN reservations: jobId → owner token + lease expiry.
   * The expiry is tracked so a lapsed per-claim lease (the rereview
   * request claim) is re-takeable in-process instead of short-circuiting
   * `false` until the process restarts. */
  private readonly claims = new Map<string, { token: string; expiresAtMs: number }>();

  constructor(store: ControlPlaneStore, now: () => number, ttlMs: number) {
    this.store = store;
    this.now = now;
    this.ttlMs = ttlMs;
  }

  private claimKey(jobId: string): string {
    return `${GENERATION_CLAIM_PREFIX}${jobId}`;
  }

  private bindingOf(token: string): string {
    return `${GENERATION_CLAIM_BINDING}#${token}`;
  }

  private claimMutation(
    jobId: string,
    token: string,
    ttlMs: number = this.ttlMs,
  ): { mutation: StateMutation; expiresAtMs: number } {
    const nowMs = this.now();
    const expiresAtMs = nowMs + ttlMs;
    return {
      mutation: {
        kind: "claim-idempotency",
        key: this.claimKey(jobId),
        binding: this.bindingOf(token),
        nowMs,
        expiresAtMs,
      },
      expiresAtMs,
    };
  }

  private isLive(entry: { expiresAtMs: number }): boolean {
    return entry.expiresAtMs === 0 || entry.expiresAtMs > this.now();
  }

  async has(jobId: string): Promise<boolean> {
    const owned = this.claims.get(jobId);
    if (owned !== undefined && this.isLive(owned)) return true;
    const key = await this.store.getIdempotencyKey(this.claimKey(jobId));
    if (key === null) return false;
    // An EXPIRED claim owns nothing: the key is free to be re-claimed.
    return key.expiresAtMs === 0 || key.expiresAtMs > this.now();
  }

  async add(jobId: string): Promise<void> {
    const token = this.claims.get(jobId)?.token ?? randomUUID();
    const { mutation, expiresAtMs } = this.claimMutation(jobId, token);
    try {
      await this.store.apply([mutation]);
    } catch (err) {
      // Already bound (by another owner): the id IS recorded, which is
      // all `add` promises. A transport failure is not swallowed — the
      // caller owns the retry.
      if (err instanceof StateConflictError) return;
      throw err;
    }
    this.claims.set(jobId, { token, expiresAtMs });
  }

  async addIfAbsent(jobId: string, ttlMs?: number): Promise<boolean> {
    return (await this.addIfAbsentWithClaim(jobId, ttlMs)) !== null;
  }

  async addIfAbsentWithClaim(jobId: string, ttlMs?: number): Promise<GenerationClaim | null> {
    const owned = this.claims.get(jobId);
    // A LIVE owned claim serializes duplicates; a LAPSED one must not —
    // fall through so the store re-takes it (it overwrites expired keys
    // regardless of binding), recovering an interrupted owner in-process.
    if (owned !== undefined && this.isLive(owned)) return null;
    const token = randomUUID();
    const claim = { jobId, token };
    const { mutation, expiresAtMs } = this.claimMutation(jobId, token, ttlMs);
    try {
      await this.store.apply([mutation]);
    } catch (err) {
      if (err instanceof StateConflictError) {
        // Somebody else owns the generation: a duplicate delivery, never
        // a second mint.
        if (this.claims.get(jobId) === owned) this.claims.delete(jobId);
        return null;
      }
      // The write may have landed even though the answer was lost. Prove
      // it before deciding: the reservation is OURS only when the stored
      // binding is our token.
      const stored = await this.store
        .getIdempotencyKey(this.claimKey(jobId))
        .catch(() => null);
      if (stored === null) throw err;
      if (stored.binding !== this.bindingOf(token)) {
        if (this.claims.get(jobId) === owned) this.claims.delete(jobId);
        return null;
      }
      this.claims.set(jobId, { token, expiresAtMs: stored.expiresAtMs });
      return claim;
    }
    this.claims.set(jobId, { token, expiresAtMs });
    return claim;
  }

  async remove(jobId: string): Promise<void> {
    const owned = this.claims.get(jobId);
    if (owned === undefined) return;
    await this.removeClaim({ jobId, token: owned.token });
  }

  async removeClaim(claim: GenerationClaim): Promise<void> {
    const token = claim.token;
    try {
      await this.store.apply([
        {
          kind: "release-idempotency",
          key: this.claimKey(claim.jobId),
          binding: this.bindingOf(token),
          nowMs: this.now(),
        },
      ]);
    } catch (err) {
      // Somebody else owns the claim now: releasing it is not ours to do.
      if (err instanceof StateConflictError) {
        if (this.claims.get(claim.jobId)?.token === token) this.claims.delete(claim.jobId);
        return;
      }
      // A transport failure keeps the OWNERSHIP TOKEN: the reservation is
      // still ours, and a later release attempt must be able to retry it.
      // Dropping the token here would make the release unretryable and
      // leave the durable claim suppressing the redelivery.
      throw err;
    }
    // The durable claim is gone: the token is spent.
    if (this.claims.get(claim.jobId)?.token === token) this.claims.delete(claim.jobId);
  }
}

/** The default event-identity resolver: the #727 adoption policy plus the
 * control plane's adopted-repository records, read-only. Fail closed: an
 * event for a repository the policy did not grant never schedules. An
 * adopted record's config fingerprint and adoption epoch become the
 * generation's config identity; a repository with no record yet is
 * scheduled under the policy's own grant (epoch `1`, fingerprint unset —
 * the fingerprint is resolved from the trusted base tree at workspace
 * time). Intake deliberately does NOT mutate adoption state: discovery
 * and the adoption ladder's writes are the controller reconciler's and
 * the operator API's concern (#727/#737), and an intake that minted
 * adoption records from webhook deliveries could be driven by hostile
 * repository events.
 *
 * THE CURRENT POLICY RE-GATES AN EXISTING RECORD. A stored adoption is
 * the operator's own past act, not a permanent licence: #727 makes the
 * operator denylist the hard-off layer that beats everything else, so a
 * repository adopted BEFORE a policy change stops scheduling once the
 * operator denylists it (or once the mode gate no longer makes it
 * eligible). The stored epoch and fingerprint are carried ONLY after the
 * gate passes — a refused repository contributes no generation identity
 * at all. */
export function createAdoptionIdentityResolver(options: {
  readonly instance: InstanceConfig;
  readonly controlPlane: ControlPlaneStore;
  readonly now: () => number;
}): EventIdentityResolver {
  return async (event) => {
    const identity = event.repoFullName;
    if (identity === "") return null;
    const existing = await options.controlPlane.getAdoptedRepository(
      event.platform,
      event.installationId,
      identity,
    );
    if (existing !== null) {
      if (!existing.enabled) return null;
      const gate = decideAdoption(options.instance.adoption, {
        identity,
        // The stored record IS the operator's own adoption act (the intake
        // never mints adoption records), so the explicit opt-in is present.
        operatorOptedIn: true,
        operatorOptedOut: false,
        // Repository-config narrowing is not an intake input: it is
        // resolved from the trusted base tree at workspace time.
        repositoryConfigEnabled: null,
      });
      // `disabled` is the denylist's hard off; `discovered` means the
      // current mode gate no longer makes the repository eligible.
      // `eligible`/`enabled` keep the stored adoption (the "skip" default
      // for NEWLY discovered repositories does not un-adopt one).
      if (gate.state === "disabled" || gate.state === "discovered") return null;
      const buildOptions: BuildJobOptions = {
        ...(existing.configFingerprint !== ""
          ? { configFingerprint: existing.configFingerprint }
          : {}),
        ...(existing.adoptionEpoch !== "" ? { adoptionEpoch: existing.adoptionEpoch } : {}),
      };
      return buildOptions;
    }
    const decision = decideAdoption(options.instance.adoption, {
      identity,
      operatorOptedIn: false,
      operatorOptedOut: false,
      repositoryConfigEnabled: null,
    });
    if (decision.state !== "adopted" && decision.state !== "enabled") return null;
    return { adoptionEpoch: FIRST_ADOPTION_EPOCH };
  };
}

/** The outcome→failure mapping the queue seam uses (`toQueueJobExecutor`'s
 * own rule): an error message becomes the failure category. */
function failedOutcome(err: unknown): ExecutionOutcome {
  const message = err instanceof Error ? err.message : "";
  return Object.freeze({
    status: "failed" as const,
    resultHeadSha: "",
    failureCategory: message !== "" ? message : "executor-error",
  });
}

interface DaemonRuntime {
  readonly controller: ReviewQueueController;
  readonly store: ControlPlaneStore;
  readonly builder: ControllerRequestBuilder;
  readonly selector: ExecutorSelector;
  readonly instanceConfig: InstanceConfig;
  readonly runsRoot: string;
  readonly now: () => number;
  readonly instanceId: string;
  readonly leaseTtlMs: number;
  /** Renewal timers of in-flight executions; cleared on stop/abandon so
   * no per-dispatch interval outlives the daemon. */
  readonly renewalTimers: Set<NodeJS.Timeout>;
  /** The run ids already reconciled against the queue's records, so the
   * reconciliation pass does not re-read a settled run on every tick. */
  readonly settledRuns: Set<string>;
  /** #1855: checkpoint recovery switches (off by default). */
  readonly checkpointEnabled: boolean;
  readonly checkpointPollMs: number;
  readonly checkpointTtlMs: number;
  /** The cross-attempt checkpoint handoff: the newest record observed
   * for each job (forwarded live or captured before a terminal purge),
   * injected into the next attempt of the SAME job. Insertion-ordered,
   * capped; a record the queue can no longer use is discarded, never
   * resurrected. */
  readonly checkpointHandoff: Map<string, ReviewCheckpointRecord>;
  /** Scopes probed against the store and found empty (or holding nothing
   * this job could resume): the pre-tick retiring scan probes each scope
   * at most once per daemon lifetime instead of re-reading the store on
   * every tick. Cleared the moment a record is actually remembered. */
  readonly checkpointProbedEmpty: Set<string>;
}

/** A recovered worker this daemon ADOPTED: the executor seam proved the
 * worker is still alive, so the daemon took over the record's lease
 * instead of letting the queue redispatch it. The daemon keeps the lease
 * alive and re-reconciles the worker on every tick until it settles —
 * the settled outcome then travels through the recovery seam, never
 * through a new dispatch. */
interface AdoptedRecoveredWorker {
  readonly jobId: string;
  readonly request: ExecutionRequest;
  /** The executors the recovery pass may ask about this correlation
   * identity (the executor the request names, plus the backends the
   * daemon already constructed). */
  readonly executors: readonly Executor[];
  /** The lease owner token this daemon holds the record under. */
  readonly owner: string;
}

/** Mirror the control-plane runs whose attempt the queue has retired.
 *
 * The queue owns the ATTEMPT's lifecycle; the run record is the durable
 * account of it. The two can diverge in ONE direction only: the queue
 * retires an attempt the daemon's own bookkeeping never reached — a
 * generation superseded before its publication, a recovered worker
 * abandoned by a crash, an attempt whose lease expired and was requeued.
 * Without this pass such a run would stay in a non-terminal state
 * forever, and the control plane's answer to "what did this run do"
 * would never settle.
 *
 * The mirror is a no-op for a run that is already terminal (the
 * executor and the publisher settle their own attempts), so the pass
 * never contradicts them: whoever wrote the terminal state first
 * owns it. */
async function reconcileRunRecords(runtime: DaemonRuntime): Promise<void> {
  for (const record of runtime.controller.snapshot().records) {
    // A record that never started an attempt has no run record.
    if (record.attempt === 0) continue;
    // Every attempt BEFORE the current one was retired by the queue: its
    // worker lease died (the record was requeued for a new attempt) or it
    // was superseded. Its run must be terminal — an abandoned attempt is
    // an attempt that produced nothing.
    for (let attempt = 1; attempt < record.attempt; attempt += 1) {
      const abandoned = executionRunId(record.job.jobId, attempt);
      if (runtime.settledRuns.has(abandoned)) continue;
      // #1855: the terminal mirror purges the run's checkpoint — capture
      // it for the next attempt of the same job first.
      await captureCheckpointBeforeTerminal(runtime, record.job);
      await mirrorRunTransition(runtime.store, abandoned, "failed", {
        nowMs: runtime.now(),
        patch: { failureReason: "attempt-abandoned" },
      });
      runtime.settledRuns.add(abandoned);
    }
    // The CURRENT attempt: while the record is in flight its run is too;
    // once the queue retires the record, the run must follow it.
    const runId = executionRunId(record.job.jobId, record.attempt);
    if (runtime.settledRuns.has(runId)) continue;
    const target = retiredRunState(record);
    if (target === null) continue; // still in flight
    await captureCheckpointBeforeTerminal(runtime, record.job);
    await mirrorRunTransition(runtime.store, runId, target.state, {
      nowMs: runtime.now(),
      patch: target.patch,
    });
    runtime.settledRuns.add(runId);
  }
}

/** The terminal run state a retired queue record implies, or `null` when
 * the record is still in flight. A requeued record (`queued` with an
 * attempt already spent) means the attempt was abandoned: its worker
 * lease died and the queue handed the generation to a new attempt.
 *
 * The record — not just its state — is the input, because the
 * ATTRIBUTION depends on how the record ended (#1772): an operator's
 * cancellation is reported as such, never as a supersession or a
 * shutdown, whichever mirror reaches the run first. */
function retiredRunState(record: JobRecord):
  | {
      readonly state: "completed" | "failed" | "cancelled" | "superseded";
      readonly patch?: RunTransitionPatch;
    }
  | null {
  const state = record.state;
  if (state === "completed") return { state: "completed" };
  if (state === "failed") return { state: "failed", patch: { failureReason: "attempt-failed" } };
  if (state === "cancelled") {
    return isOperatorCancellation(record)
      ? { state: "cancelled", patch: { failureReason: OPERATOR_CANCELLATION_REASON } }
      : { state: "cancelled", patch: { failureReason: "attempt-cancelled" } };
  }
  if (state === "superseded") {
    return { state: "superseded", patch: { failureReason: "superseded-by-newer-head" } };
  }
  if (state === "queued") {
    // The attempt was abandoned (its lease died and the queue requeued
    // the generation for a new attempt).
    return { state: "failed", patch: { failureReason: "attempt-abandoned" } };
  }
  return null;
}

/** Control-plane run bookkeeping for one attempt: the run record is
 * created (persisted) BEFORE the worker launches, and the terminal
 * outcome is mirrored so a restarted controller can account for what each
 * abandoned attempt did (#736 lifecycle recovery). Conflicts — a late
 * bookkeeping write for an attempt the queue already retired — are
 * no-ops, never crashes. */
async function trackRunStart(
  runtime: DaemonRuntime,
  record: JobRecord,
  request: ExecutionRequest,
): Promise<void> {
  await startRunRecord(
    runtime.store,
    {
      runId: request.runId,
      jobId: record.job.jobId,
      kind: record.job.kind,
      executorIdentity: executorIdentityOf(runtime, request.profiles.executor),
      headSha: record.job.headSha,
      configFingerprint: record.job.configFingerprint,
      platform: record.job.platform,
      installationId: record.job.installationId,
      repoFullName: record.job.repoFullName,
      prNumber: record.job.prNumber,
      baseSha: record.job.baseSha,
      attempt: record.attempt,
    },
    {
      nowMs: runtime.now(),
      leaseOwner: runtime.instanceId,
      leaseTtlMs: runtime.leaseTtlMs,
    },
  );
}

function executorIdentityOf(runtime: DaemonRuntime, profileName: string): string {
  const configured = runtime.instanceConfig.executorProfiles.find(
    (entry) => entry.name === profileName,
  );
  if (configured === undefined) return "";
  return configured.kind === "kubernetes"
    ? `kubernetes:${configured.kubernetes?.namespace ?? ""}`
    : configured.kind;
}

/** The message of a thrown value ("" when it carries none). */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : "";
}

// ── #1855 exact-head review checkpoint recovery ─────────────────────────

/** The checkpoint progress file is read with a hard cap: the schema's
 * own encoded-record bound plus slack, so a hostile worker can never
 * make the daemon parse an unbounded file. */
const CHECKPOINT_PROGRESS_READ_CAP = CHECKPOINT_MAX_ENCODED_BYTES + 4_096;

/** The handoff map is capped: the newest entries replace the oldest
 * insertion-order ones (a run that outlived 64 newer captures is not
 * coming back to use its checkpoint anyway). */
const CHECKPOINT_HANDOFF_MAX_ENTRIES = 64;

/** The bounded consecutive store failures tolerated before forwarding
 * gives up on a run (a persistently failing control plane must not
 * produce a log line per tick). */
const CHECKPOINT_MAX_CONSECUTIVE_FORWARD_ERRORS = 5;

/** Cap on the negative probe cache (#1855): scopes confirmed to hold no
 * resumable checkpoint. FIFO, generous for any realistic adoption. */
const CHECKPOINT_PROBED_EMPTY_MAX_ENTRIES = 512;

const CHECKPOINT_FINGERPRINT_SHAPE = /^[0-9a-f]{8,64}$/;
const CHECKPOINT_INSTALLATION_SHAPE = /^[1-9]\d{0,31}$/;

/** Which runs may checkpoint at all: only a NON-FORK plain review with
 * the FULL checkpoint scope (the store fence refuses any record whose
 * scope the run row cannot vouch for, so an incomplete job could never
 * have its write accepted — the envelope is not composed for one
 * either). Fork jobs are carved out: checkpoint capture/replay is a
 * fork feature flag and stays off by default for fork runs. */
function checkpointScopeEligible(job: ReviewJob): boolean {
  return (
    job.kind === "review" &&
    !job.fork &&
    CHECKPOINT_FINGERPRINT_SHAPE.test(job.configFingerprint) &&
    CHECKPOINT_INSTALLATION_SHAPE.test(job.installationId) &&
    job.headSha !== "" &&
    job.baseSha !== ""
  );
}

/** Bounded single-line daemon diagnostic (stderr is diagnostics, never
 * the result protocol). */
function checkpointDiagnostic(message: string): void {
  process.stderr.write(`controller: checkpoint recovery: ${message}\n`);
}

function rememberCheckpointHandoff(
  runtime: DaemonRuntime,
  jobId: string,
  record: ReviewCheckpointRecord,
): void {
  const handoff = runtime.checkpointHandoff;
  handoff.delete(jobId);
  handoff.set(jobId, record);
  // A real record for this scope supersedes any earlier "nothing here"
  // probe: the next capture must see it.
  runtime.checkpointProbedEmpty.delete(checkpointScopeKey(record.identity));
  while (handoff.size > CHECKPOINT_HANDOFF_MAX_ENTRIES) {
    const oldest = handoff.keys().next();
    if (oldest.done === true) break;
    handoff.delete(oldest.value);
  }
}

/** Cache for "this scope probed empty (or held nothing resumable)".
 * Capped FIFO: a probe miss costs one keyed store read per scope per
 * daemon lifetime, never one per tick. */
function rememberCheckpointProbedEmpty(runtime: DaemonRuntime, scopeKey: string): void {
  const probed = runtime.checkpointProbedEmpty;
  probed.add(scopeKey);
  while (probed.size > CHECKPOINT_PROBED_EMPTY_MAX_ENTRIES) {
    const oldest = probed.values().next();
    if (oldest.done === true) break;
    probed.delete(oldest.value);
  }
}

/** The handoff record the NEXT attempt of this job may resume from:
 * the same generation, the same exact scope and config fingerprint, and
 * still unexpired. Anything else is discarded — a resume checkpoint is
 * an optimization, and a discarded one is a fresh review, never a
 * poisoned one. */
function pickCheckpointResume(
  runtime: DaemonRuntime,
  job: ReviewJob,
): ReviewCheckpointRecord | undefined {
  const entry = runtime.checkpointHandoff.get(job.jobId);
  if (entry === undefined) return undefined;
  const identity = entry.identity;
  const matches =
    identity.jobId === job.jobId &&
    identity.platform === job.platform &&
    identity.installationId === job.installationId &&
    identity.repoFullName === job.repoFullName &&
    identity.prNumber === job.prNumber &&
    identity.headSha === job.headSha &&
    identity.baseSha === job.baseSha &&
    identity.configFingerprint === job.configFingerprint &&
    entry.expiresAtMs > runtime.now();
  if (!matches) {
    runtime.checkpointHandoff.delete(job.jobId);
    return undefined;
  }
  return entry;
}

/** The resume record for a fresh attempt of `job`: the handoff if it
 * still describes the job's exact scope, else (after a daemon restart,
 * or when the handoff was discarded) the store copy read lazily at
 * envelope-build time — before any terminal purge can reach it on this
 * path, the queue dispatches the next attempt only after the previous
 * one already settled, and a still-live store copy is by definition
 * resumable state for the same job. */
async function resolveCheckpointResume(
  runtime: DaemonRuntime,
  job: ReviewJob,
): Promise<ReviewCheckpointRecord | undefined> {
  const fromHandoff = pickCheckpointResume(runtime, job);
  if (fromHandoff !== undefined) return fromHandoff;
  await captureCheckpointBeforeTerminal(runtime, job);
  return pickCheckpointResume(runtime, job);
}

/** Capture the store's checkpoint for a job BEFORE its run mirrors to a
 * terminal state (the terminal transition purges the store copy) and
 * before the next attempt's envelope is composed. Idempotent and
 * best-effort: an existing handoff entry, a previously probed-empty
 * scope, or any store problem ends the attempt, never the mirror or the
 * build. Store ERRORS are never negative-cached (a blip must retry next
 * tick); only a read that genuinely found nothing resumable is cached. */
async function captureCheckpointBeforeTerminal(
  runtime: DaemonRuntime,
  job: ReviewJob,
): Promise<void> {
  if (!runtime.checkpointEnabled) return;
  if (runtime.checkpointHandoff.has(job.jobId)) return;
  const scope = {
    platform: job.platform,
    installationId: job.installationId,
    repoFullName: job.repoFullName,
    prNumber: job.prNumber,
    headSha: job.headSha,
    baseSha: job.baseSha,
  };
  let scopeKey: string;
  try {
    scopeKey = checkpointScopeKey(scope);
  } catch {
    return; // a scope the store can never key is not resumable state
  }
  if (runtime.checkpointProbedEmpty.has(scopeKey)) return;
  let record: ReviewCheckpointRecord | null;
  try {
    record = await runtime.store.getCheckpoint(scope, runtime.now());
  } catch {
    return; // a store problem is transient: never a negative-cache entry
  }
  if (record === null) {
    rememberCheckpointProbedEmpty(runtime, scopeKey);
    return;
  }
  if (record.identity.jobId !== job.jobId || record.identity.configFingerprint !== job.configFingerprint) {
    rememberCheckpointProbedEmpty(runtime, scopeKey);
    return;
  }
  rememberCheckpointHandoff(runtime, job.jobId, record);
}

/** One run's forwarding state machine: read the worker's bounded
 * progress file, adopt only records that describe THIS execution, and
 * present the durable write under this daemon's own lease (the #1854
 * fence then refuses anything a live run could not vouch for). Every
 * stop condition is permanent for the run: a file that turns hostile,
 * a foreign identity, or a fence conflict says "this execution stops
 * forwarding", never "retry until the store believes the lie". */
function createCheckpointForwarder(
  runtime: DaemonRuntime,
  request: ExecutionRequest,
): { readonly poll: () => Promise<void> } {
  let lastForwarded: ReviewCheckpointRecord | null = null;
  let decodedOnce = false;
  let stopped = false;
  let loggedConflict = false;
  let consecutiveErrors = 0;
  const poll = async (): Promise<void> => {
    if (stopped) return;
    const ctx = request.checkpoint;
    if (ctx === undefined) {
      stopped = true;
      return;
    }
    const text = await readBoundedCheckpointProgress(ctx.progressPath);
    if (text === null) return; // absent (the worker has not published yet)
    const record = decodeReviewCheckpoint(text);
    if (record === null) {
      if (decodedOnce) {
        stopped = true;
        checkpointDiagnostic(`run ${request.runId} progress file turned undecodable; forwarding stopped`);
      }
      return;
    }
    decodedOnce = true;
    if (
      record.identity.jobId !== request.jobId
      || record.identity.runId !== request.runId
      // A record stamped for a different lease cannot pass this daemon's
      // fence either; stop at once instead of feeding the fence rejections.
      || record.identity.leaseOwner !== ctx.leaseOwner
    ) {
      stopped = true;
      checkpointDiagnostic(`run ${request.runId} progress file names a foreign execution; forwarding stopped`);
      return;
    }
    if (record.expiresAtMs <= runtime.now()) return; // expired: skip silently
    if (
      lastForwarded !== null &&
      record.sequence <= lastForwarded.sequence &&
      checkpointContentEqual(record, lastForwarded)
    ) {
      return;
    }
    try {
      await runtime.store.apply([
        {
          kind: "put-checkpoint",
          record,
          leaseOwner: runtime.instanceId,
          nowMs: runtime.now(),
        },
      ]);
      lastForwarded = record;
      consecutiveErrors = 0;
      rememberCheckpointHandoff(runtime, request.jobId, record);
    } catch (err) {
      if (err instanceof StateConflictError) {
        if (!loggedConflict) {
          loggedConflict = true;
          checkpointDiagnostic(`run ${request.runId} checkpoint write refused by the lease fence; forwarding stopped`);
        }
        stopped = true;
        return;
      }
      consecutiveErrors += 1;
      if (consecutiveErrors >= CHECKPOINT_MAX_CONSECUTIVE_FORWARD_ERRORS) {
        stopped = true;
        checkpointDiagnostic(`run ${request.runId} checkpoint forwarding failed ${consecutiveErrors} times; forwarding stopped`);
      }
    }
  };
  return { poll };
}

/** Capture about-to-be-purged checkpoints BEFORE `controller.tick()`:
 * the same tick dispatches a retired job's next attempt, and after a
 * daemon restart this read is the only source for that attempt's
 * resume. Cheap by construction — jobs with a handoff entry short-
 * circuit, and eligible-but-empty scopes are a single keyed read. */
async function captureCheckpointsForRetiringRuns(runtime: DaemonRuntime): Promise<void> {
  if (!runtime.checkpointEnabled) return;
  for (const record of runtime.controller.snapshot().records) {
    if (record.attempt === 0) continue;
    if (runtime.checkpointHandoff.has(record.job.jobId)) continue;
    let retiring = false;
    for (let attempt = 1; attempt < record.attempt && !retiring; attempt += 1) {
      retiring = !runtime.settledRuns.has(executionRunId(record.job.jobId, attempt));
    }
    if (!retiring) {
      const runId = executionRunId(record.job.jobId, record.attempt);
      retiring = !runtime.settledRuns.has(runId) && retiredRunState(record) !== null;
    }
    if (retiring) await captureCheckpointBeforeTerminal(runtime, record.job);
  }
}

/** The progress file read: the shared executor no-follow reader —
 * `O_NOFOLLOW` (a symlink planted at the worker-controlled path is
 * refused, never followed) plus `O_NONBLOCK` (a planted FIFO cannot hang
 * the poll) with the size check on the SAME descriptor the read uses.
 * Returns the text, or null when the file is absent, refused, or
 * oversized (a present-but-unparseable regular file returns its text so
 * the caller can tell "first bad read" from "turned bad"). */
async function readBoundedCheckpointProgress(path: string): Promise<string | null> {
  const read = await readBoundedFileNoFollow(path, CHECKPOINT_PROGRESS_READ_CAP);
  return read.kind === "ok" ? read.text : null;
}

/** Mirror the run's terminal state for one attempt outcome.
 *
 * The attribution follows the queue's OWN settle rules, so the durable
 * run and the queue record never disagree about why an attempt ended:
 *
 * - `completed` does NOT settle the run: the work is done and its
 *   result is durable, so the run is `publishing` until the durable
 *   publication path settles it (published → `completed`, refused →
 *   `failed`);
 * - a failure of a SUPERSEDED generation is retired as `superseded`,
 *   not as a plain failure;
 * - a cancellation is `cancelled`, with the queue's own reason — and an
 *   OPERATOR's cancellation says so (#1772): the admin surface must
 *   never show a supersession or a shutdown where the operator
 *   stopped the run. The operator's cancellation outranks the attempt's
 *   own outcome, exactly as it does in the queue's settle path: the run
 *   settles `cancelled` even when the worker reported a failure, so the
 *   two records never disagree about the same attempt. */
async function settleRunForOutcome(
  runtime: DaemonRuntime,
  record: JobRecord,
  request: ExecutionRequest,
  outcome: {
    readonly status: "completed" | "failed" | "cancelled";
    readonly resultHeadSha: string;
    readonly failureCategory: string;
  },
): Promise<void> {
  const nowMs = runtime.now();
  // #1855: every mirror below except `publishing` is terminal, and a
  // terminal transition purges the run's stored checkpoint — capture it
  // for the job's next attempt first (a no-op once the live forwarding
  // already holds it).
  if (outcome.status !== "completed") {
    await captureCheckpointBeforeTerminal(runtime, record.job);
  }
  const current = runtime.controller.recordFor(record.job.jobId);
  const supersededByJobId =
    current !== null && current.cancelRequested ? current.supersededByJobId : "";
  if (current !== null && isOperatorCancellation(current)) {
    await mirrorRunTransition(runtime.store, request.runId, "cancelled", {
      nowMs,
      patch: { failureReason: OPERATOR_CANCELLATION_REASON },
    });
    return;
  }
  if (outcome.status === "completed") {
    await mirrorRunTransition(runtime.store, request.runId, "publishing", { nowMs });
    return;
  }
  if (outcome.status === "failed") {
    if (supersededByJobId !== "") {
      await mirrorRunTransition(runtime.store, request.runId, "superseded", {
        nowMs,
        patch: {
          supersededByJobId,
          failureReason: "superseded-by-newer-head",
        },
      });
      return;
    }
    await mirrorRunTransition(runtime.store, request.runId, "failed", {
      nowMs,
      patch: { failureReason: runFailureReason(outcome.failureCategory, "execution-failed") },
    });
    return;
  }
  await mirrorRunTransition(runtime.store, request.runId, "cancelled", {
    nowMs,
    patch: {
      failureReason:
        current !== null && current.cancelRequested
          ? "cancelled-by-supersession"
          : "cancelled-shutdown",
    },
  });
}
/** The daemon's `JobExecutor`: request building, control-plane run
 * bookkeeping, executor selection by approved profile name, lease
 * renewal while the worker is provably alive, and the workspace-release
 * obligation (#732) the daemon retains after every attempt settles. */
function createDaemonJobExecutor(
  runtime: DaemonRuntime,
  selector: ExecutorSelector,
  inFlight: Set<string>,
): JobExecutor {
  return {
    start: async (record: JobRecord, signal: AbortSignal): Promise<ExecutionOutcome> => {
      const jobId = record.job.jobId;
      inFlight.add(jobId);
      try {
        // 1. Compose the request (workspace + profiles + credential
        //    references). A builder rejection is the failed-outcome path,
        //    never a crash.
        let request: ExecutionRequest;
        try {
          request = await runtime.builder.build(record);
        } catch (err) {
          return failedOutcome(err);
        }
        // 2. Persist the run record BEFORE the worker launches.
        await trackRunStart(runtime, record, request);
        // 2b. Mirror the run lifecycle: the attempt leaves `queued` — the
        //     worker is about to launch.
        await mirrorRunTransition(runtime.store, request.runId, "starting", {
          nowMs: runtime.now(),
        });
        // 3. Select the operator-approved executor and launch.
        let handle: Awaited<ReturnType<Executor["start"]>>;
        try {
          handle = await selector.forProfile(request.profiles.executor).start(request, signal);
        } catch (err) {
          // The launch itself failed: the run never started working.
          await mirrorRunTransition(runtime.store, request.runId, "failed", {
            nowMs: runtime.now(),
            patch: { failureReason: runFailureReason(errorMessage(err), "executor-launch-failed") },
          });
          return failedOutcome(err);
        }
        // 3b. The worker exists and is executing: the run is `running`.
        await mirrorRunTransition(runtime.store, request.runId, "running", {
          nowMs: runtime.now(),
        });
        // 4. Renew leases while the worker is provably alive: the queue
        //    lease (the scheduler's own expiry requeues anything the
        //    daemon stopped renewing) and the control-plane run lease.
        let renewing = true;
        const renewMs = Math.max(1_000, Math.floor(runtime.leaseTtlMs / 3));
        const renewTimer = setInterval(() => {
          if (!renewing) return;
          void (async () => {
            const report = await handle.observe();
            if (report.phase === "terminal") {
              renewing = false;
              return;
            }
            const current = runtime.controller.recordFor(jobId);
            if (current !== null && current.leaseOwner !== "") {
              runtime.controller.heartbeat(jobId, current.leaseOwner);
            }
            await runtime.store
              .heartbeatRun(request.runId, runtime.instanceId, runtime.now(), runtime.leaseTtlMs)
              .catch(() => undefined);
          })().catch(() => {
            renewing = false;
          });
        }, renewMs);
        runtime.renewalTimers.add(renewTimer);
        // #1855: forward the worker's turn-boundary checkpoint records
        // while the run is live. Its own interval (the daemon may want
        // a different cadence than the lease renewal); it shares the
        // renewal timers' cleanup so no per-dispatch interval outlives
        // the attempt.
        let checkpointTimer: NodeJS.Timeout | null = null;
        if (runtime.checkpointEnabled && request.checkpoint !== undefined) {
          const forwarder = createCheckpointForwarder(runtime, request);
          checkpointTimer = setInterval(() => {
            forwarder.poll().catch(() => undefined);
          }, runtime.checkpointPollMs);
          runtime.renewalTimers.add(checkpointTimer);
        }
        // Cancellation fallback: the executors bind the signal themselves;
        // the explicit handle cancel is the contract's belt and braces.
        const onCancel = (): void => {
          void handle.cancel().catch(() => undefined);
        };
        signal.addEventListener("abort", onCancel, { once: true });
        try {
          const collected = await handle.collect();
          // The result channel is untrusted at this seam (the same rule
          // `toQueueJobExecutor` enforces): re-validate the shape, then
          // prove the correlation identity against the request the
          // daemon itself built. The run directory is the validation
          // scope: the artifact the result names must live INSIDE it
          // (the publication reads that artifact, so a path that
          // escapes the run directory is refused here, never followed).
          let validated: ExecutionResult;
          try {
            validated = validateExecutionResult(collected, { runDir: request.runDir });
          } catch (err) {
            // An unusable result is a FAILED attempt: the run says so
            // instead of staying `running` for a worker that is already
            // gone.
            const category = runFailureReason(errorMessage(err), "invalid-result");
            await settleRunForOutcome(runtime, record, request, {
              status: "failed",
              resultHeadSha: "",
              failureCategory: category,
            });
            return Object.freeze({
              status: "failed" as const,
              resultHeadSha: "",
              failureCategory: category,
            });
          }
          if (validated.runId !== request.runId || validated.jobId !== request.jobId) {
            await settleRunForOutcome(runtime, record, request, {
              status: "failed",
              resultHeadSha: "",
              failureCategory: "stale_result",
            });
            return Object.freeze({
              status: "failed" as const,
              resultHeadSha: "",
              failureCategory: "stale_result",
            });
          }
          const outcome = Object.freeze({
            status: validated.status,
            resultHeadSha: validated.status === "completed" ? validated.resultHeadSha : "",
            failureCategory:
              validated.failureCategory === "" ? "executor-error" : validated.failureCategory,
          });
          await settleRunForOutcome(runtime, record, request, outcome);
          return outcome;
        } catch (err) {
          // The worker channel failed outright: the attempt is over, and
          // the run is accounted for before the failure propagates to the
          // queue's own settle path.
          await settleRunForOutcome(runtime, record, request, {
            status: "failed",
            resultHeadSha: "",
            failureCategory: runFailureReason(errorMessage(err), "executor-error"),
          });
          throw err;
        } finally {
          renewing = false;
          clearInterval(renewTimer);
          runtime.renewalTimers.delete(renewTimer);
          if (checkpointTimer !== null) {
            clearInterval(checkpointTimer);
            runtime.renewalTimers.delete(checkpointTimer);
          }
          signal.removeEventListener("abort", onCancel);
        }
      } finally {
        await runtime.builder.releaseWorkspace(jobId, record.attempt);
        inFlight.delete(jobId);
      }
    },
  };
}

/** The scheduler scope for a host whose `resolveProfiles` is STATIC — it
 * returns the instance's default executor profile for every job (the
 * production host composes exactly this). Every active execution then
 * belongs to that profile's scope, so the profile's `max-reviews` is the
 * scheduler's sub-limit on its concurrent reviews; a profile without one
 * bounds nothing. A host whose `resolveProfiles` can return other profiles
 * must derive its own keys: keying every job to the default profile would
 * apply the wrong cap. */
export function executorProfileSchedulerScope(instance: InstanceConfig): {
  scopeKeyOf: (record: JobRecord) => string;
  scopeLimitOf: (scopeKey: string) => number;
} {
  const profileName = instance.defaultExecutorProfile ?? "";
  const maxReviews =
    instance.executorProfiles.find((entry) => entry.name === profileName)?.maxReviews ?? null;
  return Object.freeze({
    scopeKeyOf: (): string => profileName,
    scopeLimitOf: (scopeKey: string): number => (scopeKey === profileName ? (maxReviews ?? 0) : 0),
  });
}

/** The daemon's forge-integration identity guard: the ONE rule every
 * queue handoff runs BEFORE it mutates the queue.
 *
 * A bound daemon serves exactly ONE installation, and the bound identity
 * is part of the generation id. A job that carries NO identity (the
 * "no integration named" sentinel) is therefore not a job of this
 * daemon's generation: it resolves its envelope endpoint by platform
 * KIND — ambiguous when several integrations share the kind, and (with
 * exactly one) a SECOND generation of the same head. Both break the
 * webhook/poll convergence invariant, so the handoff refuses it.
 *
 * An UNBOUND daemon keeps the permissive behavior: the operator's own
 * build options decide which identity (if any) a job carries, and the
 * daemon does not police them.
 *
 * The refusal names the RULE and the bound integration — never a
 * configured endpoint or a credential reference. */
function assertJobForgeIdentity(job: ReviewJob, bound: string | undefined): void {
  if (bound === undefined) return;
  // A MISSING field means "no identity named" — the same convention the
  // queue's rehydration uses — never the string "undefined".
  const named = job.forgeIntegration ?? "";
  if (named === "") {
    throw new RangeError(
      `job carries no forge integration identity but this daemon serves '${bound}': resolve the poll's identity through the daemon's reconcile context (context.resolveBuildOptions)`,
    );
  }
  // A MALFORMED identity is a contract violation, and its value is
  // never echoed: the refusal names the rule, not the value.
  if (!FORGE_INTEGRATION_PATTERN.test(named)) {
    throw new RangeError(
      `job names a malformed forge integration: the identity must match ${FORGE_INTEGRATION_PATTERN.source}`,
    );
  }
  // A job minted for a DIFFERENT integration must not be scheduled
  // through this daemon: its envelope would resolve to the wrong
  // installation's API base (fail closed, before any queue mutation).
  if (named !== bound) {
    throw new RangeError(
      `job names forge integration '${named}' but this daemon serves '${bound}'`,
    );
  }
}

/** The CANONICAL route the daemon's intake answers on (#1682).
 *
 * The route is named by the INGRESS SEAM (`ingressWebhookPath`, the same
 * route `selectIngressEndpoints` names), never by a literal here: the
 * operator's webhook URL and the daemon's own surface can never disagree
 * about where a Gitea delivery lands.
 *
 * - GitHub has no route in that seam (the App intake is path-agnostic), so
 *   the daemon serves its whole webhook port, as it always did.
 * - A Gitea-family intake routes by the identity it was configured with
 *   (`gitea` → `/webhooks/gitea`, `forgejo` → `/webhooks/forgejo`): that
 *   label is what selects the intake's own projection, so the route and the
 *   projection always agree.
 *
 * The route is the DOCUMENTED canonical mount. It is ENFORCED only for the
 * newly introduced `gitea` identity (#1683 final ruling): a Gitea daemon
 * answers the intake ONLY on `/webhooks/gitea`, and a request addressed
 * anywhere else gets a fixed 404 before the handler reads a byte — a
 * correctly signed payload can never drive a review through a path the
 * operator never mounted. A `forgejo` daemon REPORTS its canonical route
 * but stays path-agnostic exactly as it was before Gitea joined the family:
 * an existing Forgejo deployment's webhook URL never breaks, and narrowing
 * it is out of #1682's scope. The low-level handler stays path-agnostic for
 * every identity (the mount point belongs to the daemon boundary, and the
 * reusable intake stays composable wherever its embedder mounts it).
 */
function canonicalIntakeRoute(options: ControllerDaemonOptions): string {
  const platform = options.webhook?.platform;
  if (platform === undefined || platform === "github") return "";
  return ingressWebhookPath(platform);
}

/** The CANONICAL forge platform this daemon serves (#1772).
 *
 * The daemon serves ONE platform: the BOUND integration's kind when the
 * operator bound one, else the kind of the configured integration(s).
 * The kind is mapped to its canonical FAMILY (`forgeFamily` — a `gitea`
 * instance serves the `forgejo` family), because the canonical event
 * carries a family, never an identity.
 *
 * `null` when the platform cannot be determined UNAMBIGUOUSLY: several
 * integrations of different families, no integration at all, or a family
 * this daemon cannot serve. An ambiguous platform is never guessed: a
 * forced rereview minted under the wrong family would schedule a generation
 * that no intake of this daemon could ever converge with. */
function servedPlatform(options: ControllerDaemonOptions): "github" | "forgejo" | "gitlab" | null {
  let kind: ForgeIntegration["kind"] | null = null;
  if (options.forgeIntegration !== undefined) {
    const named = options.instance.forges.filter(
      (entry) => entry.name === options.forgeIntegration,
    );
    if (named.length !== 1) return null;
    kind = named[0]!.kind;
  } else {
    const families = new Set(
      options.instance.forges.map((entry) => forgeFamily(entry.kind)),
    );
    if (families.size !== 1) return null;
    kind = options.instance.forges[0]!.kind;
  }
  const family = forgeFamily(kind);
  if (family === "github") return "github";
  if (family === "forgejo") return "forgejo";
  // #1677: GitLab is a wire family of its own — it is served by the GitLab
  // capability composition, never by another family's adapters.
  if (family === "gitlab") return "gitlab";
  return null;
}

/** Start the controller daemon. Fails closed: every option is validated
 * before anything binds, migrations run before work is accepted, and
 * queue/state recovery happens before the first tick. */
export async function startControllerDaemon(
  options: ControllerDaemonOptions,
): Promise<ControllerDaemon> {
  if (options === null || typeof options !== "object") {
    throw new TypeError("ControllerDaemonOptions must be an object");
  }
  if (options.instance === null || typeof options.instance !== "object") {
    throw new TypeError("ControllerDaemonOptions.instance must be an InstanceConfig");
  }
  if (options.controlPlane === null || typeof options.controlPlane !== "object") {
    throw new TypeError("ControllerDaemonOptions.controlPlane must be a ControlPlaneStore");
  }
  if (
    typeof options.forge?.mirrorFor !== "function" ||
    typeof options.forge?.currentHeadSha !== "function" ||
    typeof options.forge?.readPrIdentity !== "function" ||
    typeof options.forge?.publish !== "function"
  ) {
    throw new TypeError(
      "ControllerDaemonOptions.forge must provide mirrorFor, currentHeadSha, readPrIdentity and publish",
    );
  }
  if (typeof options.resolveProfiles !== "function" || typeof options.credentialRefs !== "function") {
    throw new TypeError("ControllerDaemonOptions.resolveProfiles and credentialRefs are required");
  }
  // The forge API bases ride EVERY request envelope this daemon composes
  // (#1433): refuse a configured endpoint that could never pass envelope
  // validation at startup, instead of failing every job of that platform
  // later with an opaque builder rejection. EVERY configured integration is
  // screened, not only the one the served platform resolves to: an
  // endpoint nobody composes today is still an endpoint the operator
  // configured, and a credential-shaped path in it is refused the same
  // way — fail closed on the configuration, not on its current use.
  //
  // The envelope's endpoint is resolved by the JOB's `forgeIntegration`
  // identity (#1440): a job minted with an integration name resolves its
  // `forgeApiUrl` from that named integration (a `gitea`-kind integration
  // serves the `forgejo`-family job that names it — #1682). A job with NO
  // identity ("" — legacy/pre-#1440) resolves by platform family only when
  // exactly one integration of that family exists; when several share the
  // family the request is refused at build time, never guessed. Same-family
  // integrations are therefore allowed here: instance config already
  // enforces unique integration NAMES.
  for (const forge of options.instance.forges) {
    const problem = forgeApiUrlProblem(forge.endpoint);
    if (problem !== "") {
      throw new TypeError(
        `instance forge integration '${forge.name}' endpoint ${problem}: every execution envelope for that platform would be refused`,
      );
    }
  }
  // The platform labels are a CLOSED set (#1682), owned by the PLATFORM SEAM
  // (`isForgeId` — the one membership test every boundary that accepts a
  // declared forge id from an untyped caller uses; the controller keeps no
  // second vocabulary). `forgeFamily` maps every non-github label to the
  // forgejo family, so an unrecognized label (only reachable past the types,
  // from a JS caller of this exported seam) must not silently join that
  // family and mint generations under it. BOTH labels are validated here,
  // BEFORE the family comparisons below, so an unknown label surfaces as an
  // unknown label instead of a misleading family-mismatch message against a
  // correctly labelled integration.
  if (options.webhook !== undefined && !isDaemonServedPlatform(options.webhook.platform)) {
    throw new TypeError(
      "ControllerDaemonOptions.webhook.platform must be 'github', 'forgejo', 'gitea', or 'gitlab'",
    );
  }
  if (
    options.reconcile?.platform !== undefined &&
    !isDaemonServedPlatform(options.reconcile.platform)
  ) {
    throw new TypeError(
      "ControllerDaemonOptions.reconcile.platform must be 'github', 'forgejo', 'gitea', or 'gitlab'",
    );
  }
  // When the daemon binds an integration name, the name must name exactly
  // one configured integration, and that integration's platform kind must
  // agree with the intake(s) this daemon serves — the identity the intake
  // stamps and the capability that serves the envelopes must be the same
  // installation (fail closed at construction, not at the first job).
  if (options.forgeIntegration !== undefined) {
    // The bound name is an identity the job builder hashes into every
    // generation id, so a name the builder would REFUSE must never be
    // bound here: the daemon would start, stamp an unusable identity on
    // every job it mints, and silently mint NOTHING (the build fails
    // closed) — a silent drop instead of a startup refusal. The rule is
    // the builder's own (`FORGE_INTEGRATION_PATTERN`), one definition.
    // The rejected value is NOT echoed: a bound name is operator input,
    // and a hostile one (control characters) must not reach a log line.
    if (options.forgeIntegration === "") {
      throw new TypeError(
        "ControllerDaemonOptions.forgeIntegration must name an instance forge integration (omit the option for a daemon that serves no installation)",
      );
    }
    if (!FORGE_INTEGRATION_PATTERN.test(options.forgeIntegration)) {
      throw new TypeError(
        `ControllerDaemonOptions.forgeIntegration must match ${FORGE_INTEGRATION_PATTERN.source}`,
      );
    }
    const named = options.instance.forges.filter(
      (entry) => entry.name === options.forgeIntegration,
    );
    if (named.length !== 1) {
      throw new TypeError(
        `ControllerDaemonOptions.forgeIntegration '${options.forgeIntegration}' must name exactly one instance forge integration`,
      );
    }
    const boundKind = named[0]!.kind;
    // FAMILY comparison (#1682): a bound integration of kind `gitea` and an
    // intake/poll of kind `gitea` or `forgejo` are the SAME installation
    // family (the Gitea wire family — the intakes and canonical identities
    // coincide); any cross-family binding (github against the Gitea family,
    // either direction) still refuses startup.
    if (
      (options.webhook !== undefined && forgeFamily(options.webhook.platform) !== forgeFamily(boundKind)) ||
      (options.reconcile?.platform !== undefined && forgeFamily(options.reconcile.platform) !== forgeFamily(boundKind))
    ) {
      throw new TypeError(
        `ControllerDaemonOptions.forgeIntegration '${options.forgeIntegration}' serves kind '${boundKind}', which does not match the bound intake platform`,
      );
    }
  }
  const durableStateDir = options.durableStateDir;
  if (typeof durableStateDir !== "string" || durableStateDir === "" || durableStateDir.includes("\u0000")) {
    throw new TypeError("ControllerDaemonOptions.durableStateDir must be a non-empty path");
  }
  const now = options.now ?? (() => Date.now());
  const tickIntervalMs = options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS;
  if (!Number.isFinite(tickIntervalMs) || tickIntervalMs < MIN_INTERVAL_MS) {
    throw new RangeError(`ControllerDaemonOptions.tickIntervalMs must be >= ${MIN_INTERVAL_MS}`);
  }
  const drainMs = options.drainMs ?? DEFAULT_DRAIN_MS;
  const claimTtlMs = options.generationClaimTtlMs ?? DEFAULT_GENERATION_CLAIM_TTL_MS;
  // The poll's platform must agree with the intake's platform IN FAMILY
  // (#1682): the canonical platform is part of the generation identity, and
  // `gitea`/`forgejo` mint the SAME `forgejo`-family identity, so a Gitea
  // intake and either Gitea-family poll label converge. A poll that names
  // the OTHER family would mint generations that never converge with the
  // webhook deliveries of the same head (a duplicate review). Fail
  // closed at construction rather than at the first poll.
  if (
    options.reconcile?.platform !== undefined &&
    options.webhook !== undefined &&
    forgeFamily(options.reconcile.platform) !== forgeFamily(options.webhook.platform)
  ) {
    throw new TypeError(
      "ControllerDaemonOptions.reconcile.platform must match the intake platform (webhook.platform)",
    );
  }
  // The reconciliation schedule binds EXACTLY ONE pass: the canonical `poll`
  // the daemon composes itself, or the operator's own `run`. Neither is a
  // schedule the operator believes is polling while nothing polls; both is
  // two owners of one head's mint site. Fail closed at construction.
  if (options.reconcile !== undefined) {
    const passBindingAmbiguous =
      (options.reconcile.poll === undefined) === (options.reconcile.run === undefined);
    if (passBindingAmbiguous) {
      throw new TypeError(
        "ControllerDaemonOptions.reconcile must bind exactly one of poll (the daemon-composed pass) or run (the operator's own pass)",
      );
    }
  }
  // The platform the canonical poll mints with: its own declaration, or the
  // intake's when the operator declared none. `poll` REQUIRES one — the
  // daemon mints the discovered heads' generations, and one that cannot name
  // the forge it observed converges with nothing — so the omission refuses
  // startup instead of surfacing on the first pass. For a custom `run` the
  // platform stays what it always was: the consistency assertion above.
  const reconcilePollPlatform = options.reconcile?.platform ?? options.webhook?.platform;
  if (options.reconcile?.poll !== undefined && reconcilePollPlatform === undefined) {
    throw new TypeError(
      "ControllerDaemonOptions.reconcile.platform is required when reconcile.poll is bound and no intake platform can be inherited from webhook.platform",
    );
  }

  // The durable directories the daemon owns are prepared (private mode)
  // BEFORE anything binds — a location that cannot hold state is a
  // startup failure, not a mid-run surprise.
  mkdirSync(durableStateDir, { recursive: true, mode: 0o700 });
  mkdirSync(options.runsRoot, { recursive: true, mode: 0o700 });
  mkdirSync(options.workspaceCacheRoot, { recursive: true, mode: 0o700 });

  // 1. Schema first: work is accepted only after the durable state is
  //    proven usable (#736 forward-only migrations).
  if (options.migrate !== undefined) await options.migrate();

  // 2. Bind the queue store: the async #736 snapshot through the sync
  //    adapter, the durable JSON file, or the caller's direct override.
  let snapshotStore: SnapshotBackedQueueStore | null = null;
  let queueStore: QueueStore;
  if (options.queueStore !== undefined) {
    queueStore = options.queueStore;
  } else if (options.queueSnapshotStore !== undefined) {
    snapshotStore = await createSnapshotBackedQueueStore(options.queueSnapshotStore);
    queueStore = snapshotStore;
  } else {
    queueStore = new JsonFileQueueStore(join(durableStateDir, QUEUE_SNAPSHOT_FILENAME));
  }

  // 3. Execution composition: profile selection, the daemon's job
  //    executor, and the durable publication path.
  // #1855: checkpoint recovery switches (off unless explicitly enabled).
  const checkpointEnabled = options.checkpointRecovery?.enabled === true;
  const checkpointPollMs = Math.max(1_000, options.checkpointRecovery?.pollMs ?? 15_000);
  const checkpointTtlMs = options.checkpointRecovery?.ttlMs ?? 21_600_000;
  const selector = createExecutorSelector({
    instance: options.instance,
    ...(options.kubernetesDeploymentDefaults !== undefined
      ? { kubernetesDeploymentDefaults: options.kubernetesDeploymentDefaults }
      : {}),
    ...(options.kubernetesSharedVolumes !== undefined
      ? { kubernetesSharedVolumes: options.kubernetesSharedVolumes }
      : {}),
    ...(options.executors?.kubernetes !== undefined
      ? { kubernetes: options.executors.kubernetes }
      : {}),
    ...(options.executors?.local !== undefined ? { local: options.executors.local } : {}),
  });
  // The instance identity is needed by the request builder below: the
  // #1855 checkpoint context names THIS daemon's lease as the write
  // fence's lease owner (the worker stamps it from the envelope, the
  // daemon presents it when forwarding).
  const instanceId = randomUUID();
  const builder = createControllerRequestBuilder({
    runsRoot: options.runsRoot,
    mirrorFor: (job) => options.forge.mirrorFor(job),
    resolveProfiles: (job) => options.resolveProfiles(job),
    // The non-secret forge API base travels in the envelope (#1433),
    // resolved by the job's forge-integration identity FIRST (#1440): a
    // job minted for a named integration reads and writes through THAT
    // installation's endpoint, and an unresolvable identity refuses the
    // request (the builder's build() rejects → the scheduler's
    // failed-outcome path) rather than guessing. An identity-less job
    // ("") falls back to the platform kind only when exactly one
    // integration of that kind exists: zero stays "" (GitHub's adapter
    // defaults to api.github.com; Forgejo still fails
    // `validateExecutionRequest`), more than one is ambiguous and
    // refused — never the first of several. Resolution reads the
    // operator's instance config only: never repository config, never
    // event content. The resolved endpoint belongs to the installation
    // whose capability serves the job; composing that capability from
    // the bound integration is the single-platform entrypoint's job
    // (#738): it composes one capability from that one integration.
    resolveForgeApiUrl: async (job) => {
      if (job.forgeIntegration !== "") {
        const named = options.instance.forges.filter(
          (entry) => entry.name === job.forgeIntegration,
        );
        if (named.length === 0) {
          throw new RangeError(
            `job names unresolvable forge integration '${job.forgeIntegration}': no instance forge integration has that name`,
          );
        }
        // An AMBIGUOUS name (several configured integrations share it)
        // is unresolvable state, not a license to take the first: the
        // parsed instance config refuses duplicate names, but the daemon
        // must not depend on that — an unvalidated config would resolve
        // to whichever entry happens to come first, i.e. guess.
        if (named.length > 1) {
          throw new RangeError(
            `job names forge integration '${job.forgeIntegration}' which ${named.length} instance forge integrations share: the envelope endpoint cannot be resolved without guessing`,
          );
        }
        // A named integration whose kind is in a different FAMILY than the
        // job's platform is a corrupted/misrouted identity (e.g. a
        // rehydrated snapshot record that never passed this daemon's enqueue
        // guard): resolving it would stamp the other installation's endpoint
        // into the envelope. A `gitea` integration serving a `forgejo`-family
        // job is the SAME installation (#1682) and resolves. Refuse the
        // request — fail closed on uncertain state.
        if (forgeFamily(named[0]!.kind) !== job.platform) {
          throw new RangeError(
            `job names forge integration '${job.forgeIntegration}' of kind '${named[0]!.kind}' but the job's platform is '${job.platform}': the identity does not match the job's platform`,
          );
        }
        return named[0]!.endpoint;
      }
      // An identity-less job resolves by platform FAMILY (#1682): a lone
      // `gitea` integration serves a `forgejo`-family job; a `gitea` and a
      // `forgejo` integration sharing the family is ambiguous for an
      // identity-less job and refuses — the same no-guessing rule, now over
      // the family the job actually carries.
      const sameKind = options.instance.forges.filter(
        (entry) => forgeFamily(entry.kind) === job.platform,
      );
      if (sameKind.length > 1) {
        throw new RangeError(
          `job carries no forge integration identity but ${sameKind.length} instance forge integrations share platform family '${job.platform}': the envelope endpoint cannot be resolved without guessing`,
        );
      }
      return sameKind[0]?.endpoint ?? "";
    },
    // The operator's model selection (#1496), resolved the same
    // operator-side way as the forge API base: the run's approved model
    // PROFILE NAME (from the host's effective-config resolution — names
    // only) keys the instance config's model-profiles entry, and its
    // endpoint / wire model id / API format ride the envelope. Every
    // unresolved step REFUSES the request (the builder's build() rejects
    // → the scheduler's failed-outcome path) rather than launching a
    // worker that can never reach the model: an unknown profile name is
    // corrupted routing state, and a profile without a wire model id is
    // the exact #1496 gap — "discover it at model-call time" is what this
    // guard forbids. The profile CREDENTIAL never appears here: it stays
    // an opaque #735 reference in `credentials`, and its projected
    // material reaches the worker only through the executor's credential
    // handoff.
    resolveModelSelection: async (job, profiles) => {
      const profile = options.instance.modelProfiles.find(
        (entry) => entry.name === profiles.model,
      );
      if (profile === undefined) {
        throw new RangeError(
          `job's approved model profile '${profiles.model}' is not defined in the instance config: the envelope model selection cannot be resolved without guessing`,
        );
      }
      if (profile.model === "") {
        throw new RangeError(
          `model profile '${profiles.model}' defines no model id on the wire: a worker-driven review cannot reach the model without one (set 'model' on the profile)`,
        );
      }
      return Object.freeze({
        baseUrl: profile.endpoint,
        modelId: profile.model,
        apiFormat: profile.apiFormat,
        // #1997: the profile's declared context window rides the envelope
        // (the worker maps it to the engine's `model-context-tokens`
        // input). `null` means the operator declared no window: the
        // envelope carries no field and the engine keeps its default
        // window mode, byte-identical to pre-#1997 runs.
        ...(profile.contextTokens === null ? {} : { contextTokens: profile.contextTokens }),
      });
    },
    credentialRefs: (job, runId) => options.credentialRefs(job, runId),
    // #1926: the instance's delivery mode is stamped on the durable
    // request envelope; the publication half re-reads THAT, never the
    // live config, so a flip only affects generations built after it.
    reviewDeliveryMode: options.instance.reviewDeliveryMode,
    ...(options.createWorkspace !== undefined ? { createWorkspace: options.createWorkspace } : {}),
    // #1855: the resume-context resolver. Off ⇒ no callback ⇒ no
    // envelope field. The eligibility gate mirrors what the store's
    // write fence can vouch for; the resume record must additionally
    // still describe THIS job's exact scope and be unexpired (else it
    // is discarded from the handoff).
    ...(checkpointEnabled
      ? {
          checkpointContext: async (
            record: JobRecord,
          ): Promise<ExecutionCheckpointContext | undefined> => {
            const job = record.job;
            if (!checkpointScopeEligible(job)) return undefined;
            const resume = await resolveCheckpointResume(runtime, job);
            return Object.freeze({
              leaseOwner: instanceId,
              configFingerprint: job.configFingerprint,
              installationId: job.installationId,
              ttlMs: checkpointTtlMs,
              progressPath: executionCheckpointProgressPath(
                options.runsRoot,
                job.jobId,
                record.attempt,
              ),
              ...(resume === undefined ? {} : { resumeCheckpoint: resume }),
            });
          },
        }
      : {}),
  });
  const leaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
  const renewalTimers = new Set<NodeJS.Timeout>();
  const runtime: DaemonRuntime = {
    controller: null as never, // wired below (the executor needs it first)
    store: options.controlPlane,
    builder,
    selector,
    instanceConfig: options.instance,
    runsRoot: options.runsRoot,
    now,
    instanceId,
    leaseTtlMs,
    renewalTimers,
    settledRuns: new Set<string>(),
    checkpointEnabled,
    checkpointPollMs,
    checkpointTtlMs,
    checkpointHandoff: new Map<string, ReviewCheckpointRecord>(),
    checkpointProbedEmpty: new Set<string>(),
  };
  const inFlight = new Set<string>();
  const jobExecutor = createDaemonJobExecutor(runtime, selector, inFlight);

  // 4. The queue controller, over recovered state.
  const schedulerOptions: SchedulerOptions = {
    maxConcurrent: options.instance.queue.maxConcurrentReviews ?? 4,
    settleWindowMs: options.settleWindowMs ?? DEFAULT_SETTLE_WINDOW_MS,
    leaseTtlMs,
    maxAttempts: options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
    retryBaseMs: options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS,
    retryMaxMs: options.retryMaxMs ?? DEFAULT_RETRY_MAX_MS,
    ...(options.scopeKeyOf !== undefined ? { scopeKeyOf: options.scopeKeyOf } : {}),
    ...(options.scopeLimitOf !== undefined ? { scopeLimitOf: options.scopeLimitOf } : {}),
    executor: jobExecutor,
    publisher: createDurablePublisher({
      store: options.controlPlane,
      forge: options.forge,
      currentHeadSha: (job) => options.forge.currentHeadSha(job),
      runsRoot: options.runsRoot,
      now,
    }),
  };
  const controller = new ReviewQueueController(queueStore, schedulerOptions, now);
  (runtime as { controller: ReviewQueueController }).controller = controller;

  // 5. Recovered live-lease workers: ask the executor seam what became of
  //    them (the envelope on disk is the correlation record) and feed a
  //    settled result back through the recovery seam — a settled result is
  //    never rerun (#733). A recovered worker whose generation was
  //    superseded/cancelled while the daemon was down is cancelled by
  //    identity (`Executor.cancel`).
  //
  //    THE RECONCILIATION RUNS BEFORE `recover()`. `recover()` requeues
  //    every active record whose lease is absent or expired, which makes
  //    the record dispatchable again — and a redispatch of a record whose
  //    worker is still alive runs the same review TWICE (duplicate model
  //    spend). Reconciling first proves what became of the orphaned
  //    worker while the record is still active, so only the records no
  //    live worker was proven for fall through to the lease-expiry path.
  const adoptedWorkers = new Map<string, AdoptedRecoveredWorker>();
  const recovered = controller
    .snapshot()
    .records.filter((record) => record.state === "starting" || record.state === "running");
  for (const record of recovered) {
    const requestPath = executionRequestPath(options.runsRoot, record.job.jobId, record.attempt);
    let envelope: unknown;
    try {
      envelope = JSON.parse(readFileSync(requestPath, "utf8"));
    } catch {
      // No provable envelope: the executor writes the request envelope
      // BEFORE it launches the worker, so its absence PROVES that no
      // worker was ever launched for this attempt — a redispatch cannot
      // duplicate work, and the lease-expiry path owns the record.
      continue;
    }
    let request: ExecutionRequest;
    try {
      request = validateExecutionRequest(envelope);
    } catch {
      continue; // an unprovable envelope is never acted on
    }
    // The executor that ran the attempt: a fresh daemon's selector cache
    // is empty until a profile is selected, so the fan-out over the
    // already-constructed backends alone could never reach the orphaned
    // worker.
    const { executors, named } = recoveryExecutors(selector, request);
    try {
      if (record.cancelRequested) {
        const cancel = await cancelRecoveredWorker(executors, request);
        if (cancel.kind === "terminated") {
          await controller.resolveRecovered(record.job.jobId, {
            status: "cancelled",
            resultHeadSha: "",
            failureCategory: "",
          });
        }
        // `failed` (the termination could not be confirmed): the record
        // stays active — the lease-expiry path remains the backstop.
        continue;
      }
      const answer = await reconcileRecoveredWorker(executors, request);
      if (answer.kind === "settled") {
        // A settled worker is NEVER rerun: the result is routed through
        // the recovery seam instead of being recomputed.
        await settleRecoveredWorker(controller, record.job.jobId, answer, executors, request);
        continue;
      }
      if (answer.kind === "running" && named !== null) {
        // The worker is PROVABLY alive: the daemon ADOPTS the record's
        // lease so the queue cannot make it dispatchable again. The
        // daemon keeps the lease alive and re-reconciles the worker on
        // every tick until it settles.
        const owner = recoveryLeaseOwner(instanceId, record.job.jobId);
        if (controller.adoptRecovered(record.job.jobId, owner)) {
          adoptedWorkers.set(record.job.jobId, {
            jobId: record.job.jobId,
            request,
            executors,
            owner,
          });
        }
        continue;
      }
      // `none`, or an answer from a backend that is NOT the executor the
      // request names: the lease-expiry path owns the record.
    } catch {
      // Startup reconciliation is best-effort: an uncertain executor
      // answer leaves the record to the lease-expiry path (fail closed).
    }
  }

  // 6. The queue's own crash recovery: requeue the records the
  //    lease-expiry path owns (the ones no live worker was proven for).
  controller.recover();

  // 7. Intake: ledger, adoption resolver, dispatch → enqueue.
  const ledger = new ControlPlaneGenerationLedger(options.controlPlane, now, claimTtlMs);
  /** Hand one minted generation to the queue. A failed handoff releases
   * the DURABLE reservation (the dispatch contract): the release is
   * AWAITED before the failure propagates, because a claim left behind
   * suppresses the redelivery until its horizon expires — with a network
   * store the process could otherwise return (or die) before
   * `release-idempotency` commits. The handoff failure is the error the
   * caller owns; a failed release never masks it (the ledger keeps the
   * ownership token, so a later release attempt can retry it). */
  const enqueueGeneration = async (job: ReviewJob): Promise<void> => {
    try {
      controller.enqueue(job);
    } catch (err) {
      try {
        await ledger.remove(job.jobId);
      } catch {
        // The release itself failed: the durable claim may still be
        // standing, but the handoff error is the caller's error and is
        // never masked by it.
      }
      throw err;
    }
  };
  const resolveEventIdentity =
    options.resolveEventIdentity ??
    createAdoptionIdentityResolver({
      instance: options.instance,
      controlPlane: options.controlPlane,
      now,
    });

  /** The identity the daemon's OWN intake mints a job with for one event.
   *
   * ONE resolver, ONE answer: the intake's adoption/effective-config
   * resolution (per repository — the config fingerprint and the adoption
   * epoch) plus the daemon's bound forge-integration identity (the
   * operator infrastructure, which OVERRIDES whatever the resolver
   * returned: a resolver never supplies infrastructure).
   *
   * The intake AND the reconciliation poll share this function, so the two
   * converge on EVERY identity field — a static value could not mirror a
   * per-repository fingerprint, and the two would mint different
   * generations of the same head (#1443). */
  const resolveIntakeBuildOptions = async (
    event: CanonicalForgeEvent,
  ): Promise<BuildJobOptions | null> => {
    const resolved = await resolveEventIdentity(event);
    if (resolved === null) return null;
    return options.forgeIntegration !== undefined
      ? { ...resolved, forgeIntegration: options.forgeIntegration }
      : resolved;
  };

  /** Hand one minted generation to the queue — the ONE handoff seam the
   * OPERATOR's paths use (the `daemon.enqueue` seam and the
   * reconciliation poll's `context.enqueueJob`). The daemon's own intake
   * mints its jobs with the bound identity, so it never needs the guard.
   *
   * The forge-integration identity guard runs BEFORE any queue mutation: a
   * job this daemon must not schedule (a foreign installation's, a
   * malformed identity, or — on a bound daemon — no identity at all) never
   * reaches the queue.
   *
   * A REFUSED handoff releases the DURABLE reservation BEFORE the failure
   * propagates (the dispatch contract): a claim left behind suppresses the
   * redelivery until its horizon expires (7 days by default). The release
   * only ever touches a claim THIS process owns (`ledger.remove` refuses a
   * foreign one), so it is safe to attempt. */
  const handOffGeneration = async (job: ReviewJob): Promise<void> => {
    try {
      assertJobForgeIdentity(job, options.forgeIntegration);
    } catch (err) {
      await Promise.resolve(ledger.remove(job.jobId)).catch(() => undefined);
      throw err;
    }
    await enqueueGeneration(job);
  };

  // 8. Timers, ingress server, lifecycle.
  let timer: NodeJS.Timeout | null = null;
  let reconcileTimer: NodeJS.Timeout | null = null;
  let server: Server | null = null;
  let stopped = false;
  let ticking = false;
  // The webhook dispatch closure binds the daemon through this holder: a
  // delivery that lands between listen() and full construction is refused
  // (fail closed) instead of dereferencing an unassigned binding.
  let daemonRef: ControllerDaemon | null = null;

  const runTick = async (): Promise<void> => {
    if (ticking || stopped) return;
    ticking = true;
    try {
      // #1855: capture checkpoints the run-retirement mirror is about
      // to purge BEFORE the queue tick (which may dispatch the next
      // attempt of the same job on this very tick).
      await captureCheckpointsForRetiringRuns(runtime);
      // The ADOPTED workers keep their lease BEFORE the queue's own expiry
      // pass runs: a record whose worker is provably alive must never fall
      // back to the lease-expiry path — a redispatch would run the same
      // review twice (duplicate model spend).
      for (const adopted of [...adoptedWorkers.values()]) {
        const record = controller.recordFor(adopted.jobId);
        if (record === null || (record.state !== "starting" && record.state !== "running")) {
          // The record stopped being active (it settled, or the queue
          // retired it): the daemon stops tracking it.
          adoptedWorkers.delete(adopted.jobId);
          continue;
        }
        if (!controller.heartbeat(adopted.jobId, adopted.owner)) {
          // The lease lapsed between two ticks: re-claim it before the
          // expiry pass, so the live worker is never redispatched.
          if (!controller.adoptRecovered(adopted.jobId, adopted.owner)) {
            adoptedWorkers.delete(adopted.jobId);
          }
        }
      }
      await controller.tick();
      // Re-reconcile the adopted workers: one that settled since the last
      // pass is settled through the recovery seam (never rerun).
      for (const adopted of [...adoptedWorkers.values()]) {
        try {
          const answer = await reconcileRecoveredWorker(adopted.executors, adopted.request);
          if (answer.kind !== "settled") continue;
          await settleRecoveredWorker(
            controller,
            adopted.jobId,
            answer,
            adopted.executors,
            adopted.request,
          );
          adoptedWorkers.delete(adopted.jobId);
        } catch {
          // best-effort; retried on the next tick
        }
      }
      // A recovered (or superseded) running record with no in-process
      // dispatch cannot be aborted through the scheduler's controller
      // map — the daemon cancels its worker by identity and settles it.
      for (const record of controller.snapshot().records) {
        if (stopped) break;
        if (!record.cancelRequested) continue;
        if (record.state !== "running" && record.state !== "starting") continue;
        if (inFlight.has(record.job.jobId)) continue;
        const requestPath = executionRequestPath(options.runsRoot, record.job.jobId, record.attempt);
        let request: ExecutionRequest;
        try {
          request = validateExecutionRequest(JSON.parse(readFileSync(requestPath, "utf8")));
        } catch {
          continue;
        }
        try {
          const { executors } = recoveryExecutors(selector, request);
          const cancel = await cancelRecoveredWorker(executors, request);
          if (cancel.kind === "terminated") {
            await controller.resolveRecovered(record.job.jobId, {
              status: "cancelled",
              resultHeadSha: "",
              failureCategory: "",
            });
          }
          // `failed` (worker-not-terminated): keep treating the run as
          // possibly alive — the lease-expiry path remains the backstop.
        } catch {
          // best-effort; retried on the next tick
        }
      }
      // The control-plane runs follow the queue's own retirement of an
      // attempt (supersession, an abandoned attempt, a recovered worker):
      // a run the daemon's own bookkeeping never reached must not stay in
      // a non-terminal state forever.
      await reconcileRunRecords(runtime);
    } finally {
      ticking = false;
    }
  };

  /** Drain the ADOPTED workers (live foreign processes this daemon took
   * over after a restart) inside the shutdown budget.
   *
   * An adopted worker must never be ORPHANED by the daemon's own
   * shutdown: a worker that settles inside the window publishes through
   * the recovery seam (never rerun), and a worker that is still running
   * when the window closes is terminated by correlation identity — the
   * same rule the tick's cancellation path follows. The queue's own
   * shutdown then retires the records (`failureReason` "shutdown").
   *
   * The drain drives bounded passes and flushes microtasks (NO real
   * sleeping), like the queue's own shutdown drain. */
  const drainAdoptedWorkers = async (budgetMs: number): Promise<void> => {
    if (adoptedWorkers.size === 0) return;
    const deadline = now() + Math.max(0, budgetMs);
    for (let pass = 0; pass < 32 && adoptedWorkers.size > 0; pass += 1) {
      for (const adopted of [...adoptedWorkers.values()]) {
        try {
          const answer = await reconcileRecoveredWorker(adopted.executors, adopted.request);
          if (answer.kind !== "settled") continue;
          await settleRecoveredWorker(
            controller,
            adopted.jobId,
            answer,
            adopted.executors,
            adopted.request,
          );
          adoptedWorkers.delete(adopted.jobId);
        } catch {
          // best-effort: retried on the next pass
        }
      }
      if (adoptedWorkers.size === 0) return;
      if (now() >= deadline) break;
      // Flush the microtasks the reconcile/publish resolutions schedule.
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    }
    // The window closed: terminate whatever is still running, so no
    // adopted worker is left behind.
    for (const adopted of [...adoptedWorkers.values()]) {
      try {
        await cancelRecoveredWorker(adopted.executors, adopted.request);
      } catch {
        // best-effort: the queue's shutdown retires the record either
        // way, and the next daemon's recovery reconciles the worker.
      }
      adoptedWorkers.delete(adopted.jobId);
    }
  };

  let operatorHost: OperatorHost | undefined;
  // #1723 intake identity observability: bounded counters, never content.
  let intakeInstallationRepairs = 0;
  let intakeMissingInstallationRefusals = 0;
  if (options.webhook !== undefined) {
    operatorHost = createOperatorHost({
      // The intake the platform selects: the GitHub App intake
      // (`X-Hub-Signature-256`) or the native Forgejo intake
      // (`X-Gitea-Signature`). ONE platform per daemon instance.
      platform: options.webhook.platform,
      secret: options.webhook.secret,
      durableStateDir,
      // #1911: the configured §13 source offer rides every intake response.
      sourceOfferUrl: options.sourceOfferUrl ?? "",
      // #1723: the GitHub App intake repairs a delivery that omitted its
      // installation identity from the operator's configured App
      // installation — the SAME identity the poll mints with (#1624) — and
      // refuses one it cannot resolve rather than minting a job that
      // cannot authenticate. Both outcomes are counted for diagnostics.
      ...(options.githubInstallationId !== undefined
        ? { installationId: options.githubInstallationId }
        : {}),
      onInstallationRepair: () => {
        intakeInstallationRepairs += 1;
      },
      onMissingInstallation: () => {
        intakeMissingInstallationRefusals += 1;
      },
      ...(options.webhook.maxBodyBytes !== undefined
        ? { maxBodyBytes: options.webhook.maxBodyBytes }
        : {}),
      ...(options.webhook.rereviewLabel !== undefined
        ? { rereviewLabel: options.webhook.rereviewLabel }
        : {}),
      followUp: {
        ...options.webhook.followUp,
        ledger,
        // The production handoff of a minted re-review generation (#2028):
        // the daemon's OWN queue. Without it the follow-up host's ledger
        // reservation is the only handoff and the generation never runs.
        // An operator-supplied handoff wins.
        ...(options.webhook.followUp.enqueueRereviewJob === undefined
          ? {
              enqueueRereviewJob: async (job: ReviewJob): Promise<boolean> => {
                const bound = daemonRef;
                if (bound === null) return false;
                try {
                  await bound.enqueue(job);
                  return true;
                } catch {
                  return false;
                }
              },
            }
          : {}),
        // The adoption-gated build options of the comment-command rereview
        // (#2028): the SAME per-event resolution the intake and the
        // reconciliation poll mint with (`resolveIntakeBuildOptions`), so a
        // comment command can never schedule a review for a repository the
        // adoption policy would refuse through normal intake — the resolver
        // returns null and the host refuses with the request reservation
        // released.
        // It also carries the bound forge-integration identity
        // (`resolveIntakeBuildOptions` overrides it), so the static
        // build-options stamping below is no longer needed: on this
        // daemon-wired consumer the resolver is authoritative and any static
        // `buildOptions` the operator spread in are ignored.
        resolveBuildOptions: (event: CanonicalForgeEvent) => resolveIntakeBuildOptions(event),
        // The queue probe the follow-up host's duplicate-branch recovery
        // needs (#2028): when the durable reservation was taken but the job
        // never reached the queue (the daemon died between the claim and
        // the handoff), the host re-enqueues through the handoff above —
        // the same recovery the daemon intake's own duplicate branch
        // performs. The queue's jobId dedupe makes the re-enqueue
        // idempotent.
        hasQueuedRereviewJob: (jobId: string) =>
          Promise.resolve(controller.recordFor(jobId) !== null),
        // The request-keyed probe the follow-up host's claim-horizon window
        // needs (#2028): the REQUEST claim is reserved atomically up front,
        // but its horizon can expire while the queue still holds the
        // generation; a redelivery landing in that window would otherwise
        // re-mint a second generation when the resolved identity changed.
        // The probe keys on the stable per-request nonce (the comment id,
        // never the head), so the window dedupes on the REQUEST. The queue
        // snapshot is the durable record of what the queue holds; a
        // generation carrying the nonce — active or settled — means the
        // request was fulfilled.
        hasQueuedRereviewRequest: (nonce: string) =>
          Promise.resolve(
            controller.snapshot().records.some((record) => record.job.nonce === nonce),
          ),
      },
      dispatch: (event) => {
        const bound = daemonRef;
        if (bound === null) throw new Error("the daemon is still starting");
        return bound.ingest(event).then(() => undefined);
      },
    });
  }

  const daemon: ControllerDaemon = {
    ledger,
    operatorHost,
    // The route an operator points the forge webhook at (#1682): named by
    // the ingress seam, reported in the controller's startup summary.
    intakeRoute: canonicalIntakeRoute(options),
    queuePersistenceError: () => (snapshotStore !== null ? snapshotStore.persistenceError() : ""),
    intakeInstallationDiagnostics: () => ({
      repairs: intakeInstallationRepairs,
      refusals: intakeMissingInstallationRefusals,
    }),
    get stopped(): boolean {
      return stopped;
    },
    async ingest(event) {
      if (stopped) throw new Error("intake closed");
      // A SYNTHESIZED label trigger (#2028) proves the trigger label is
      // present, not that it was added: the payload carries no changed
      // label, and a timeline read cannot reliably correlate it with a
      // specific addition (no event ID in the webhook, eventual
      // consistency, pagination). Fail closed: no generation is minted
      // for an ambiguous label delivery. The explicit paths remain:
      // `/ai-review` comment and the admin rereview endpoint.
      if (event.kind === "rereview_label" && event.labelSynthesized === true) {
        return "ignored";
      }
      // Adoption/effective-config resolution is a GATE, not decoration: a
      // repository the policy did not grant never schedules (fail closed).
      // The SAME resolution the poll uses (`resolveIntakeBuildOptions`),
      // so the two converge on every identity field.
      const buildOptions = await resolveIntakeBuildOptions(event);
      if (buildOptions === null) return "ignored";
      // An authorized same-head re-review (#2028) mints a FRESH generation:
      // the re-review request keys the generation by the request itself, so
      // the head's previous generation never suppresses it. Every other
      // delivery keeps its no-nonce identity — the poll converges with the
      // intake on it, and a duplicate delivery still dedupes.
      const dispatchOptions = event.kind === "rereview_label"
        && (buildOptions.nonce === undefined || buildOptions.nonce === "")
        ? { ...buildOptions, nonce: authorizedRereviewNonce(event) }
        : buildOptions;
      const dispatched = await dispatchCanonicalEvent(event, {
        ledger,
        buildOptions: dispatchOptions,
      });
      if (dispatched.status === "ignored") return "ignored";
      if (dispatched.status === "duplicate") {
        // A duplicate whose generation the queue does NOT know: the durable
        // reservation was taken but the job never reached the queue (the
        // daemon died between the claim and the enqueue). The reservation
        // still dedupes other deliveries, but the REVIEW must not be lost:
        // the queue's own jobId dedupe makes this handoff idempotent, so
        // the job is enqueued anyway and the generation runs.
        if (controller.recordFor(dispatched.job.jobId) === null) {
          await enqueueGeneration(dispatched.job);
          return "scheduled";
        }
        return "duplicate";
      }
      const job = dispatched.job;
      await enqueueGeneration(job);
      return "scheduled";
    },
    async enqueue(job) {
      // The identity guard runs BEFORE any queue mutation, and a refusal
      // releases the durable reservation before the failure propagates.
      await handOffGeneration(job);
    },
    async forceRereview(input) {
      // A closed intake dispatches nothing: a forced rereview minted now
      // would sit in the queue forever.
      if (stopped) {
        return { status: "refused", reason: "the controller intake is closed" };
      }
      const platform = servedPlatform(options);
      if (platform === null) {
        return { status: "refused", reason: "this daemon serves no unambiguous forge platform" };
      }
      // The installation the read authenticates as AND the minted job
      // carries — ONE identity for both, so the generation and the read
      // never disagree about which installation they belong to.
      const installationId = options.githubInstallationId ?? "";
      if (platform === "github" && installationId === "") {
        // A GitHub deployment without a configured App installation has
        // NO credential to read with: an unauthenticated read cannot see
        // a private repository's pull request, so the forced rereview
        // would refuse on exactly the repositories that matter. Fail
        // closed with a bounded reason instead of reading anonymously.
        return { status: "refused", reason: "this daemon has no configured GitHub App installation" };
      }
      // The forge read is the operator's own capability seam: a failed or
      // empty read is a refusal with a bounded reason, never a crash and
      // never a guess about the head.
      let identity: Awaited<ReturnType<ControllerForgeCapability["readPrIdentity"]>>;
      try {
        identity = await options.forge.readPrIdentity({
          repoFullName: input.repoFullName,
          prNumber: input.prNumber,
          installationId,
        });
      } catch {
        return { status: "refused", reason: "the pull request could not be read from the forge" };
      }
      if (identity === null) {
        return { status: "refused", reason: "the pull request could not be read from the forge" };
      }
      if (typeof identity.headSha !== "string" || identity.headSha === "") {
        return { status: "refused", reason: "the pull request head could not be resolved" };
      }
      if (
        !Number.isSafeInteger(identity.prId) ||
        identity.prId < 0 ||
        typeof identity.baseSha !== "string" ||
        typeof identity.fork !== "boolean"
      ) {
        return { status: "refused", reason: "the pull request identity could not be resolved" };
      }
      // The canonical event the intake would have produced for this head.
      // `manual` is the canonical manual source and `rereview_label` the
      // canonical re-review kind, so the forced generation is scheduled
      // by exactly the same policy every other generation is.
      const forced: CanonicalForgeEvent = {
        platform,
        source: "manual",
        kind: "rereview_label",
        installationId,
        repoFullName: input.repoFullName,
        prNumber: input.prNumber,
        prId: identity.prId,
        headSha: identity.headSha,
        baseSha: identity.baseSha,
        draft: false,
        fork: identity.fork,
        labelName: "",
        actor: "",
        eventReference: "",
        deliveryDigest: "",
      };
      // The SAME adoption gate the intake applies: a repository the
      // policy did not grant never schedules — not for an operator's
      // button either.
      const buildOptions = await resolveIntakeBuildOptions(forced);
      if (buildOptions === null) {
        return { status: "refused", reason: "the repository is not adopted for review" };
      }
      const dispatched = await dispatchCanonicalEvent(forced, {
        ledger,
        // A FRESH nonce: the operator asked for a NEW review of this
        // head, so the forced generation must never dedupe against the
        // head's previous generation.
        buildOptions: { ...buildOptions, nonce: randomUUID() },
      });
      if (dispatched.status === "ignored") {
        return { status: "refused", reason: "the forced rereview does not schedule a review generation" };
      }
      if (dispatched.status === "duplicate") {
        // Defensive: a fresh nonce makes this practically impossible.
        return { status: "refused", reason: "the forced rereview was already scheduled" };
      }
      // The daemon's own queue handoff: a refused handoff releases the
      // durable reservation before the failure propagates (the dispatch
      // contract), so the head is re-discoverable instead of staying
      // suppressed.
      await enqueueGeneration(dispatched.job);
      return { status: "scheduled", jobId: dispatched.job.jobId };
    },
    async cancelRun(runId) {
      const run = await runtime.store.getRun(runId);
      if (run === null) {
        return { status: "refused", reason: "no run with that id" };
      }
      const record = runtime.controller.recordFor(run.jobId);
      if (record === null) {
        return { status: "refused", reason: "the run has no queued generation" };
      }
      // The queue owns the cancellation: it aborts the live attempt and
      // settles the record with the operator's attribution.
      const outcome = runtime.controller.cancel(run.jobId);
      if (outcome === "cancelled" || outcome === "cancel-requested") {
        return { status: "cancelled" };
      }
      if (outcome === "publish-undetermined") {
        // The publication attempt was FIRED and its outcome is not
        // determined here: the operator's cancellation is REGISTERED,
        // but the forge side effect may already have landed and it
        // cannot be undone, so the terminal state is the publication's
        // outcome and the caller must not report an applied
        // cancellation (#1772).
        return {
          status: "publish-undetermined",
          reason: "the publication was already attempted and its outcome is not determined here: a publication that already succeeded cannot be undone",
        };
      }
      if (outcome === "terminal") {
        return { status: "refused", reason: "the run already settled" };
      }
      return { status: "refused", reason: "the run has no queued generation" };
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      if (timer !== null) clearInterval(timer);
      if (reconcileTimer !== null) clearInterval(reconcileTimer);
      for (const renewal of renewalTimers) clearInterval(renewal);
      renewalTimers.clear();
      if (server !== null) {
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      // The ADOPTED workers (live foreign processes this daemon took
      // over after a restart) are drained BEFORE the queue's own
      // shutdown: an adopted worker must never be ORPHANED by the
      // daemon's own shutdown.
      await drainAdoptedWorkers(drainMs);
      await controller.shutdown(drainMs);
      if (snapshotStore !== null) await snapshotStore.flush();
    },
    abandon() {
      stopped = true;
      if (timer !== null) clearInterval(timer);
      if (reconcileTimer !== null) clearInterval(reconcileTimer);
      for (const renewal of renewalTimers) clearInterval(renewal);
      renewalTimers.clear();
      if (server !== null) server.close();
    },
  };
  daemonRef = daemon;

  // The reconciliation context (#1443): the daemon hands the operator's
  // poll the ledger it must dedupe against, the PER-EVENT identity
  // resolver it must mint its jobs with, and the queue handoff for what
  // it mints.
  //
  // THE DAEMON'S OWN INTAKE IS THE SINGLE SOURCE. The poll resolves the
  // identity through the SAME function the intake mints with
  // (`resolveIntakeBuildOptions`), so the two agree on EVERY identity
  // field: the per-repository config fingerprint and adoption epoch, and
  // the daemon's bound forge-integration identity. A static operator value
  // could not mirror a per-repository fingerprint — the two would mint
  // different generations of the same head and buy a SECOND review of it.
  const reconcileContext: ReconcileContext = {
    ledger,
    // The resolver the poll calls PER DISCOVERED EVENT. `null` means the
    // intake mints nothing for that repository (the adoption policy
    // refuses it): the poll mints nothing either.
    resolveBuildOptions: (event: CanonicalForgeEvent) => resolveIntakeBuildOptions(event),
    // The handoff REJECTS with the daemon's refusal: the poll records the
    // reason (an actionable diagnostic — WHICH rule the job broke) and
    // releases its reservation over it. A refusal that resolved FALSE
    // instead would reach the operator as a bare counter with no reason
    // attached, which is exactly the failure this handoff exists to make
    // visible.
    enqueueJob: async (job: ReviewJob): Promise<boolean> => {
      await handOffGeneration(job);
      return true;
    },
  };

  if (operatorHost !== undefined) {
    // Whether the configured intake enforces its canonical route is the
    // PLATFORM SEAM's product decision (#1683) — never a product branch in
    // controller policy: a gitea intake answers only on the route the
    // ingress seam names for it (every other path is a fixed 404 that never
    // reaches the webhook processing), while forgejo keeps its historical
    // path-agnostic port (canonical route REPORTED, not enforced) and
    // GitHub keeps its path-agnostic App intake.
    const enforcedRoute = forgeEnforcesWebhookRoute(options.webhook!.platform)
      ? canonicalIntakeRoute(options)
      : "";
    server = createServer(
      enforcedRoute === ""
        ? operatorHost.handler
        : (req, res) => {
            const path = (req.url ?? "").split(/[?#]/, 1)[0];
            if (path !== enforcedRoute) {
              res.statusCode = 404;
              res.setHeader("content-type", "application/json");
              res.end('{"status":"not found"}');
              // The off-route body is NEVER consumed: once the fixed
              // refusal has flushed, the connection drops. (A bare
              // req.resume() would drain unbounded off-route garbage —
              // the handler's 1 MiB cap protected this port before the
              // mount existed, and the mount replaces it on this path.)
              // An aborted upload must not crash the listener.
              res.once("finish", () => req.destroy());
              req.on("error", () => undefined);
              return;
            }
            operatorHost.handler(req, res);
          },
    );
    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(options.webhook!.port, () => resolve());
    });
  }

  timer = setInterval(() => {
    void runTick().catch(() => undefined);
  }, tickIntervalMs);
  if (options.reconcile !== undefined) {
    const interval = options.reconcile.intervalMs;
    if (!Number.isFinite(interval) || interval < MIN_INTERVAL_MS) {
      throw new RangeError(`reconcile.intervalMs must be >= ${MIN_INTERVAL_MS}`);
    }
    reconcileTimer = setInterval(() => {
      if (stopped) return;
      // The canonical composition (#1446): the daemon runs the SAME pass an
      // operator would bind, against its own context, so the per-event
      // identity (bound integration, config fingerprint, adoption epoch) is
      // in the build options before `buildReviewJob` hashes the generation,
      // and there is no operator callback that could drop it.
      const poll = options.reconcile!.poll;
      if (poll !== undefined) {
        // The canonical composition (#1446): the daemon runs the SAME pass an
        // operator would bind, against its own context, so the per-event
        // identity (bound integration, config fingerprint, adoption epoch) is
        // in the build options before `buildReviewJob` hashes the generation,
        // and there is no operator callback that could drop it.
        void reconcileRepositories({
          // The canonical identity the mint hashes is the FAMILY (#1682): a
          // `gitea` poll mints `forgejo`-family generations, exactly what its
          // own intake mints from a delivery of the same head.
          platform: forgeFamily(reconcilePollPlatform!),
          listOpenPullRequests: poll.listOpenPullRequests,
          repos: poll.repos,
          ...(poll.installationId !== undefined ? { installationId: poll.installationId } : {}),
          ledger: reconcileContext.ledger,
          resolveBuildOptions: reconcileContext.resolveBuildOptions,
          // A refusal REJECTS, and `reconcileRepositories` releases the
          // reservation over it (idempotent — the handoff already released
          // it) and records the reason, so the head is re-discovered on the
          // next pass instead of staying suppressed until the claim's
          // horizon expires.
          enqueueJob: reconcileContext.enqueueJob,
        })
          .then((report) => {
            // The pass has no operator holding its return value: the report
            // is the ONLY way a broken poll becomes visible, so it goes to
            // whoever bound `onReport`. A callback that throws must not stop
            // the schedule — the next tick reconciles again either way.
            try {
              const reported = poll.onReport?.(report);
              if (reported !== undefined) void Promise.resolve(reported).catch(() => undefined);
            } catch {
              // observability only: never fatal, and never a reason to skip
              // the next pass.
            }
          })
          .catch(() => undefined);
        return;
      }
      void options.reconcile!.run!(reconcileContext).catch(() => undefined);
    }, interval);
  }

  return daemon;
}

/** The answer one recovery pass got about a recovered execution. The
 * three states are kept apart on purpose: `none` (nothing was ever
 * found — the lease-expiry path owns the record), `running` (the worker
 * is provably alive — the record must not become dispatchable again),
 * and `settled` (the result exists and MUST NOT be rerun). */
type RecoveredWorkerAnswer =
  | { readonly kind: "none" }
  | { readonly kind: "running" }
  | { readonly kind: "settled"; readonly outcome: ExecutionOutcome };

/** The lease owner token the daemon claims a recovered record under.
 * Unique per daemon process (like the scheduler's own dispatch tokens):
 * a late resolution from an abandoned attempt can never match it. */
function recoveryLeaseOwner(instanceId: string, jobId: string): string {
  return `recovery-${jobId.slice(0, 8)}-${instanceId}`;
}

/** The executors a recovery pass may ask about one correlation identity.
 *
 * The FIRST entry is the executor the recovered request names
 * (`profiles.executor`): a fresh daemon's selector cache is EMPTY until
 * a profile is selected, so the fan-out over the already-constructed
 * backends alone could never reach the worker that ran the attempt — the
 * restarted controller would redispatch work that is still running. The
 * named executor is therefore constructed on demand (`forProfile` caches
 * it), and the already-constructed backends follow it.
 *
 * `named` is `null` when the profile cannot be resolved (an unknown or
 * unwired profile): the daemon must not crash on it, and whatever the
 * remaining backends answer is UNPROVABLE (the executor that ran the
 * attempt is unreachable), so such a record stays with the lease-expiry
 * path. */
function recoveryExecutors(
  selector: ExecutorSelector,
  request: ExecutionRequest,
): { readonly executors: readonly Executor[]; readonly named: Executor | null } {
  let named: Executor | null = null;
  try {
    named = selector.forProfile(request.profiles.executor);
  } catch {
    named = null;
  }
  const executors: Executor[] = [];
  if (named !== null) executors.push(named);
  for (const executor of selector.all()) {
    if (executors.includes(executor)) continue;
    executors.push(executor);
  }
  return { executors, named };
}

/** Reconcile one recovered execution across the recovery executors: the
 * first non-`none` answer wins (a backend with nothing to say never
 * overrides one that found the worker). */
async function reconcileRecoveredWorker(
  executors: readonly Executor[],
  request: ExecutionRequest,
): Promise<RecoveredWorkerAnswer> {
  for (const executor of executors) {
    const outcome = await executor.reconcile(request);
    if (outcome.kind === "settled") {
      const result = outcome.result;
      return {
        kind: "settled",
        outcome: Object.freeze({
          status: result.status,
          resultHeadSha: result.status === "completed" ? result.resultHeadSha : "",
          failureCategory:
            result.failureCategory === "" ? "executor-error" : result.failureCategory,
        }),
      };
    }
    if (outcome.kind === "running") return { kind: "running" };
  }
  return { kind: "none" };
}

/** Cancel one recovered execution by correlation identity across the
 * recovery executors. `terminated` means the worker is provably gone.
 *
 * An EMPTY executor set proves nothing: there was no backend to ask, so
 * the termination CANNOT be confirmed — the answer is `failed` (the
 * worker may still be running), never a vacuous `terminated`. */
async function cancelRecoveredWorker(
  executors: readonly Executor[],
  request: ExecutionRequest,
): Promise<{ kind: "terminated" } | { kind: "failed" }> {
  if (executors.length === 0) return { kind: "failed" };
  let failed = false;
  for (const executor of executors) {
    const outcome = await executor.cancel(request);
    if (outcome.kind === "terminated") return { kind: "terminated" };
    if (outcome.kind === "failed") failed = true;
  }
  return failed ? { kind: "failed" } : { kind: "terminated" };
}

/** Settle a recovered record whose worker reconciled to a terminal
 * result. An `orphaned` settle first runs the compensating sweep through
 * the executor's cancellation seam.
 *
 * Why: the executor's `reconcile` proved that the recorded worker can no
 * longer execute and produced no terminal state, so the record must not
 * be adopted — but a killed-but-unreaped zombie leader still OWNS its
 * process group, and the group's members (the worker's orphaned
 * descendants) can outlive it. Only the tree termination's group kill
 * removes them, so the sweep routes through the cancellation seam instead
 * of settling silently. The daemon never signals anything itself and
 * cannot bypass the executor's guards: a pid that names no process at all
 * short-circuits to `terminated` without a signal, a present-but-cannot-
 * execute pid goes through the process-identity proof and the tree
 * termination, and an unprovable pid (no identity token, a mismatch,
 * pid 1, the controller's own pid) fails closed and signals nothing.
 *
 * The sweep is best-effort and NEVER changes the settle decision: the
 * orphaned proof belongs to `reconcile`, and a failed sweep means the
 * death was not confirmed — the group may already have been signalled, so
 * the record still settles whatever the sweep answered.
 *
 * The sweep cannot race a live worker owned by another controller
 * instance: a worker that can still execute answers `running` from
 * `reconcile` and takes the adoption path instead, so by the time a
 * record reconciles to `orphaned`, the backend that owns the recorded
 * attempt has proven its worker cannot execute — the sweep signals only
 * that dead worker's process group. What the sweep cannot fix is a run
 * whose recorded pid is absent (the pre-spawn window) or unprovable (no
 * identity token, or a mismatch): those fail closed and signal nothing,
 * so their groups can still leak. */
async function settleRecoveredWorker(
  controller: ReviewQueueController,
  jobId: string,
  answer: Extract<RecoveredWorkerAnswer, { kind: "settled" }>,
  executors: readonly Executor[],
  request: ExecutionRequest,
): Promise<void> {
  if (answer.outcome.failureCategory === EXECUTION_ORPHANED_CATEGORY) {
    try {
      await cancelRecoveredWorker(executors, request);
    } catch {
      // Best-effort sweep: a thrown error never blocks the settle the
      // orphaned proof already decided.
    }
  }
  await controller.resolveRecovered(jobId, answer.outcome);
}
