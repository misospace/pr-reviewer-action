/** Self-hosted operator-mode consumer host for canonical `follow_up` events
 * (#1294).
 *
 * This host is the operator side of the split in
 * `src/followup/controller.ts`: it feeds the SAME canonical event into the
 * SAME shared planner (`planFollowUp`, through `runFollowUpEvent`) that the
 * Action path uses, so both hosts reach the identical plan — and, for
 * identical fixtures, the byte-identical answer prompt — for an identical
 * event (the action/operator parity guarantee). One `handleEvent` call plans
 * exactly once; this module adds no decision of its own.
 *
 * All forge I/O arrives through the injected {@link FollowUpForgeAdapter} —
 * the configured forge capability (the read-only API client or the GitHub App
 * client bound by the daemon). Nothing here shells out to a forge CLI and
 * nothing here parses a forge payload shape: raw webhook payloads are
 * normalized to `CanonicalForgeEvent` at the ingress boundary before this
 * host ever sees one, so the host is forge-agnostic by construction.
 *
 * Fail-closed posture:
 * - the bot identity probe is injected and caller-cached; a failure or
 *   `null` leaves the identity unproven, and the planner's loop/mention
 *   guards fail closed on that — no model work is ever guessed;
 * - a body-absent (operator-mode) request reads the comment through
 *   `adapter.readComment` by its canonical comment id; an unreadable body
 *   means unknown intent and is ignored;
 * - Q&A answers only open, non-draft PRs (#1298): the planner's PR-state
 *   gate reads through `adapter.readPrState` — the parity-safe capability
 *   read mirroring the shipped `comment-pr-closed` / `comment-pr-draft`
 *   comment-command gates — never a payload sniff; an unproven state fails
 *   closed with no model work and no reply;
 * - a rereview request whose exact head cannot be resolved releases its
 *   request reservation best-effort and reports `unfulfilled` (no partial
 *   generation, no leaked reservation): the cause may be a transient forge
 *   read, so the router fails the delivery and the forge redelivers instead
 *   of ACKing a lost request;
 * - the rereview's build options come from the caller's per-event resolver
 *   when one is supplied (the daemon supplies the intake's adoption-gated
 *   resolution): a clean `null` there is the adoption gate — a terminal
 *   refusal like the intake's `ignored` — while a throw is a transient
 *   resolution failure reported `unfulfilled`, matching the intake, which
 *   lets the same throw fail the delivery;
 * - the authorized request dedupes on the REQUEST, not the generation: a
 *   request claim keyed on the comment is atomically RESERVED before any
 *   forge read, under a bounded LEASE (see REQUEST_CLAIM_LEASE_MS), so
 *   concurrent deliveries of one comment serialize — the delivery that does
 *   not take the claim never resolves the head or enqueues, and a redelivery
 *   short-circuits even when the head moved or a previously failed identity
 *   read now succeeds. Release is best-effort; an uncertain release remains
 *   `unfulfilled` so a redelivery can retry. The LEASE makes an INTERRUPTED owner's claim
 *   re-takeable once it lapses, so the next redelivery recovers the handoff
 *   instead of losing the request until the ledger's multi-day default
 *   horizon. A delivery that loses the claim while the queue probe proves
 *   the request was NOT queued reports `unfulfilled`, so the router fails
 *   the delivery and the forge redelivers (after the lease lapses) instead
 *   of ACKing a request that was never handed off. A request-keyed queue
 *   probe (`hasQueuedRereviewRequest`, keyed on the stable per-request
 *   nonce) still dedupes a fulfilled request whose claim has lapsed while
 *   the queue holds the generation;
 * - a `duplicate` dispatch outcome recovers the missing handoff when the
 *   caller supplies the queue probe: the reservation was taken but the job
 *   never reached the queue, and the re-enqueue is idempotent;
 * - a failed enqueue handoff releases ledger reservations best-effort (the
 *   reservation contract in `./dispatch.js`) and returns `unfulfilled` so a
 *   redelivery can re-mint the review instead of losing it until restart.
 *
 * The rereview path reuses the shipped dispatch path —
 * `dispatchCanonicalEvent` — to mint the exact-head NORMAL review generation
 * and hands it to the queue through the optional `enqueueRereviewJob`: no
 * second reviewer, no model work; the review's own admission, exact-head,
 * enforcement, and publication pipeline owns it.
 */

import type { CanonicalForgeEvent } from "../events/types.js";
import {
  runFollowUpEvent,
  type FollowUpEffects,
  type FollowUpRunOutcome,
} from "../followup/controller.js";
import {
  DEFAULT_FOLLOW_UP_RATE_LIMITS,
  type FollowUpPlanConfig,
  type FollowUpPlanDeps,
  type FollowUpRateLimits,
} from "../followup/plan.js";
import { DurableRateLimitStore } from "../followup/durable-rate-limit.js";
import type { RateLimitStore } from "../followup/rate-limit.js";
import type { AuthorityReading } from "../precheck/comment-authority.js";
import type { PrStateReading } from "../platform/pr.js";
import type { BuildJobOptions, ReviewJob } from "../jobs/types.js";
import { authorizedRereviewNonce, authorizedRereviewRequestClaim } from "../jobs/generation.js";
import {
  dispatchCanonicalEvent,
  type GenerationClaim,
  type GenerationLedger,
} from "./dispatch.js";

/** The REQUEST claim's lease horizon (#2028).
 *
 * The claim is the per-request serialization point: it is RESERVED before
 * any forge read, so concurrent deliveries of one comment cannot resolve
 * different identities and mint competing generations. But an owner that
 * DIES between reserving the claim and handing the job to the queue leaves
 * the claim standing, and a redelivery that arrives under a standing claim
 * dedupes to `duplicate` — without a lease the request would be lost until
 * the ledger's default horizon (days) elapses.
 *
 * The lease bounds that suppression. It is deliberately LONGER than the
 * worst-case rereview handoff (two forge PR reads at their request timeout
 * plus the ledger/queue writes — tens of seconds), so a LIVE owner always
 * finishes (and fulfils the request) before its claim can lapse: concurrent
 * deliveries still serialize on the held claim, never racing a re-take. An
 * INTERRUPTED owner's claim lapses after the lease, and the next redelivery
 * re-takes it and recovers the handoff. Fulfilled requests stay deduped
 * after the lease by the request-keyed queue probe (`hasQueuedRereview-
 * Request`, keyed on the stable per-request nonce) and the generation's own
 * reservation — the lease only ever bounds the UNFULFILLED window. */
export const REQUEST_CLAIM_LEASE_MS = 5 * 60 * 1_000;

/** The forge capability surface one follow-up event needs. Every member is a
 * configured forge API call (read-only client / App client over the typed
 * transport), bound by the daemon — never a forge CLI. */
export interface FollowUpForgeAdapter {
  /** The actor's repository-collaborator permission as the shared authority
   * reading; `null` when it proves nothing. A throw is tolerated by the
   * planner, which fails closed on both. */
  readPermission(repoFullName: string, login: string): Promise<AuthorityReading | null>;
  /** The body of one follow-up comment, by canonical comment id. Throwing or
   * returning empty means unknown intent — the planner fails closed
   * (`source-unavailable`). */
  readComment(repoFullName: string, commentId: string): Promise<string>;
  /** Recent PR conversation comments (raw platform shapes) for the answer
   * context. Only fetched for a question, never for a re-review. */
  fetchThreadComments(repoFullName: string, prNumber: number): Promise<readonly unknown[]>;
  /** The PR's open/closed + draft state as the parity-safe
   * {@link PrStateReading} (#1298), derived at the daemon binding from the
   * forge's own PR read (GitHub pulls shape; the Forgejo client's
   * `getPullRequest` normalizes to it) — never a webhook-payload sniff.
   * REQUIRED: the planner's closed/draft gate is policy; a throw or an
   * `unknown` half fails closed (`pr-state-unknown` for the state,
   * `pr-draft-unknown` for the draft — #1310). */
  readPrState(repoFullName: string, prNumber: number): Promise<PrStateReading>;
  /** The latest managed review body (for the answer context), if any;
   * optional capability — absent means the prompt degrades without it. */
  latestManagedReview?(repoFullName: string, prNumber: number): Promise<string>;
  /** The PR description's last-edit instant (superseded-discussion labeling);
   * optional capability — absent means no superseded labeling. */
  prLastEditedAt?(repoFullName: string, prNumber: number): Promise<string | null>;
  /** Post an already-rendered comment body verbatim through the configured
   * forge capability; `false` when the write failed or the forge refuses
   * plain comment posts. */
  postComment(repoFullName: string, prNumber: number, body: string): Promise<boolean>;
  /** The PR's current head commit SHA; `null` when it cannot be read (the
   * rereview path fails closed on `null`). */
  resolveHeadSha(repoFullName: string, prNumber: number): Promise<string | null>;
  /** The PR's stable identity (`prId`, base SHA) for the rereview projection;
   * optional best-effort capability. Comment payloads normalize with
   * `prId: 0`/`baseSha: ""` (the `issue.pull_request` link carries no PR
   * object), and both are generation-IDENTITY fields — hydrating them lets a
   * comment-command rereview dedupe against a label/push generation of the
   * same head. A failed or absent read only loses that cross-trigger dedupe
   * (the projection stays a valid single generation); it never refuses the
   * rereview. */
  resolvePrIdentity?(repoFullName: string, prNumber: number): Promise<{ prId: number; baseSha: string } | null>;
}

/** Host configuration for {@link createFollowUpConsumer}. */
export interface FollowUpConsumerOptions {
  /** The configured forge capability; the ONLY forge I/O seam of this host. */
  adapter: FollowUpForgeAdapter;
  /** The reviewer's own authenticated identity probe. The caller caches it;
   * `null` means unproven identity and fails closed in the planner's guards. */
  botLogin: () => Promise<string | null>;
  /** Deterministic clock (epoch ms) for the follow-up rate budget. */
  clock: () => number;
  /** The follow-up rate budget store, shared per process. EITHER this OR
   * `rateLimitLedgerPath` must be provided (never both): an explicit store is
   * used as-is, while a ledger path makes this construction build and inject
   * the durable cross-restart backend (`DurableRateLimitStore`, #1295) —
   * that construction IS the production wiring of the durable budget. */
  rateLimitStore?: RateLimitStore;
  /** Path of the durable Q&A-budget ledger file; when set (and
   * `rateLimitStore` is absent) the operator composition constructs
   * `DurableRateLimitStore` over it, so the budget survives daemon restarts
   * and is shared across controller processes (#1295). */
  rateLimitLedgerPath?: string;
  /** Explicit re-review command (e.g. `/ai-review`); "" disables it. */
  rereviewCommand: string;
  /** Handles a question must address to reach the reviewer. */
  mentionHandles: readonly string[];
  /** The Q&A rate budget; defaults to `DEFAULT_FOLLOW_UP_RATE_LIMITS`. */
  rateLimit?: FollowUpRateLimits;
  /** One-shot model executor for answer prompts (`createFollowUpAnswerExecutor`
   * bound by the daemon). Runs only after the planner's authority gate and
   * Q&A budget allowed a question. */
  answer: (prompt: string) => Promise<string>;
  /** The process-shared generation ledger for review dedupe. */
  ledger: GenerationLedger;
  /** Static job build options (config fingerprint, adoption epoch, …) for
   * the rereview generation; forwarded to the dispatch path unchanged.
   * IGNORED when `resolveBuildOptions` is present — the per-event resolver
   * is authoritative, because a static value cannot mirror a
   * per-repository fingerprint (the reconcile context's rule). */
  buildOptions?: BuildJobOptions;
  /** PER-EVENT build-options resolver for the rereview generation — the
   * adoption-gated identity resolution the daemon's intake and
   * reconciliation poll share (`resolveIntakeBuildOptions`). When present
   * it is AUTHORITATIVE: `null` means the policy refused the repository
   * and the rereview is refused with the request reservation released,
   * exactly like the intake's gate. A throw is a transient resolution
   * failure: the reservation is released best-effort and the outcome is
   * `unfulfilled`, matching the intake, which lets the throw fail the
   * delivery. */
  resolveBuildOptions?(event: CanonicalForgeEvent): Promise<BuildJobOptions | null>;
  /** Hand the minted review generation to the queue. `false` (or a throw)
   * means the enqueue failed: reservations are released best-effort and the
   * outcome is `unfulfilled` so the delivery can be retried. Absent means the
   * ledger reservation is the handoff the daemon drains. */
  enqueueRereviewJob?(job: ReviewJob): Promise<boolean>;
  /** Queue probe for the duplicate-branch recovery (#2028): true when the
   * queue still knows the generation. On a `duplicate` dispatch outcome the
   * host re-enqueues through `enqueueRereviewJob` when the probe says the
   * queue does NOT know the job — the durable reservation was taken but the
   * job never reached the queue (the daemon died between the claim and the
   * handoff) — mirroring the daemon intake's duplicate recovery. The
   * re-enqueue is idempotent (the queue dedupes by jobId). Absent → no
   * recovery, the outcome stays `duplicate`. */
  hasQueuedRereviewJob?(jobId: string): Promise<boolean>;
  /** Request-keyed queue probe for the claim-horizon window (#2028): true
   * when the queue already holds a generation carrying `nonce`. The REQUEST
   * claim is reserved atomically up front, but its horizon can expire while
   * the queue still holds the generation; a redelivery landing in that
   * window would otherwise re-mint a SECOND generation whenever the resolved
   * identity changed (the head moved, or a previously failed identity read
   * now succeeds) — the generation identity re-keys and an already-fulfilled
   * request runs twice. This probe keys on the stable per-request nonce (the
   * comment id, never the head), so it dedupes on the REQUEST even when the
   * identity moved. A throw is treated as "not queued" (the normal path
   * continues). Absent → no window recovery. */
  hasQueuedRereviewRequest?(nonce: string): Promise<boolean>;
}

/** One operator-mode follow-up consumer; call `handleEvent` per canonical
 * event. Total over its effects; a store contract violation out of the
 * planner (a `record` that refuses an unpersistable charge) rejects, and the
 * webhook handler's boundary catch degrades it. */
export interface FollowUpConsumer {
  handleEvent(event: CanonicalForgeEvent, body?: string): Promise<FollowUpRunOutcome>;
}

/** Create the operator-mode follow-up consumer. See the module header for the
 * parity and fail-closed guarantees. Exactly one budget backend must be
 * configured: an explicit `rateLimitStore`, or a `rateLimitLedgerPath` whose
 * construction of the durable store is the production wiring. */
export function createFollowUpConsumer(options: FollowUpConsumerOptions): FollowUpConsumer {
  const { adapter } = options;
  // Resolve the budget backend ONCE, at construction — never per event.
  if (options.rateLimitStore !== undefined && options.rateLimitLedgerPath !== undefined) {
    throw new TypeError("FollowUpConsumerOptions: provide either rateLimitStore or rateLimitLedgerPath, not both");
  }
  if (options.rateLimitStore === undefined && options.rateLimitLedgerPath === undefined) {
    throw new TypeError("FollowUpConsumerOptions: one of rateLimitStore or rateLimitLedgerPath is required");
  }
  const rateLimitStore =
    options.rateLimitStore ??
    new DurableRateLimitStore({ filePath: options.rateLimitLedgerPath! });
  return {
    async handleEvent(event, body) {
      const repoFullName = event.repoFullName;
      const prNumber = event.prNumber;

      // The identity probe is caller-cached; a failure or `null` leaves the
      // bot identity unproven — the planner's loop/mention guards fail
      // closed on that, they never guess.
      let botLogin: string | null;
      try {
        botLogin = await options.botLogin();
      } catch {
        botLogin = null;
      }

      const deps: FollowUpPlanDeps = {
        clock: options.clock,
        botLogin,
        // Forwarded as-is: the planner catches a throwing probe and fails
        // closed (null reading).
        readPermission: (login) => adapter.readPermission(repoFullName, login),
        rateLimitStore,
        // Forwarded as-is: the planner catches a throwing thread read and
        // degrades to a smaller prompt.
        fetchThreadComments: () => adapter.fetchThreadComments(repoFullName, prNumber),
        // Forwarded as-is: the planner catches a throwing state read and
        // fails closed (`pr-state-unknown` for the state, `pr-draft-unknown`
        // for the draft — #1310) — no model work, no reply.
        readPrState: () => adapter.readPrState(repoFullName, prNumber),
        // Operator mode: the caller does not already hold the comment body,
        // so the planner reads it by its canonical comment id. Action mode
        // passes the body on the request and omits this.
        ...(body === undefined
          ? { readComment: (commentId: string) => adapter.readComment(repoFullName, commentId) }
          : {}),
        ...(adapter.latestManagedReview !== undefined
          ? { latestManagedReview: () => adapter.latestManagedReview!(repoFullName, prNumber) }
          : {}),
        ...(adapter.prLastEditedAt !== undefined
          ? { prLastEditedAt: () => adapter.prLastEditedAt!(repoFullName, prNumber) }
          : {}),
      };

      const config: FollowUpPlanConfig = {
        rereviewCommand: options.rereviewCommand,
        mentionHandles: options.mentionHandles,
        rateLimit: options.rateLimit ?? DEFAULT_FOLLOW_UP_RATE_LIMITS,
      };

      const effects: FollowUpEffects = {
        answer: options.answer,
        // The rendered body is the only thing this write seam ever sees
        // (the consumer renders it); the adapter posts it verbatim.
        postComment: (commentBody) => adapter.postComment(repoFullName, prNumber, commentBody),
        rereview: async (rereviewEvent) => {
          // The REQUEST claim (#2028): atomically RESERVED before any forge
          // read, under the bounded LEASE documented at REQUEST_CLAIM_LEASE_MS.
          // It is the only stable per-request serialization point: a delivery
          // that does not take it returns duplicate without resolving or
          // enqueueing, and every unfulfilled path below RELEASES it so a
          // redelivery can retry. The lease keeps an INTERRUPTED owner from
          // losing the request — a lapsed claim is re-takeable by the next
          // redelivery — while staying longer than the worst-case handoff, so a
          // live owner always fulfils before its claim can lapse.
          const requestClaim = authorizedRereviewRequestClaim(rereviewEvent);
          let requestOwner: GenerationClaim | null = null;
          let requestClaimAcquired = false;
          try {
            if (
              options.ledger.addIfAbsentWithClaim !== undefined &&
              options.ledger.removeClaim !== undefined
            ) {
              requestOwner = await options.ledger.addIfAbsentWithClaim(
                requestClaim,
                REQUEST_CLAIM_LEASE_MS,
              );
              requestClaimAcquired = requestOwner !== null;
            } else {
              requestClaimAcquired = await options.ledger.addIfAbsent(
                requestClaim,
                REQUEST_CLAIM_LEASE_MS,
              );
            }
          } catch {
            return "unfulfilled";
          }
          if (!requestClaimAcquired) {
            // Another delivery holds the request claim. A `duplicate` here
            // would be ACKED by the webhook handler and the forge would
            // never redeliver — so when the queue probe proves the request
            // was NOT fulfilled, report `unfulfilled` and let the router
            // surface a 500: the forge redelivers, and after the owner's
            // lease lapses the redelivery re-takes the claim and recovers
            // the handoff. A live owner that has already queued is still a
            // plain duplicate; an unavailable probe keeps the old ack.
            if (options.hasQueuedRereviewRequest !== undefined) {
              let queuedRequest: boolean;
              try {
                queuedRequest = await options.hasQueuedRereviewRequest(
                  authorizedRereviewNonce(rereviewEvent),
                );
              } catch {
                return "duplicate";
              }
              if (!queuedRequest) return "unfulfilled";
            }
            return "duplicate";
          }
          const releaseRequestClaim = async (): Promise<boolean> => {
            try {
              if (requestOwner !== null && options.ledger.removeClaim !== undefined) {
                await options.ledger.removeClaim(requestOwner);
              } else {
                await options.ledger.remove(requestClaim);
              }
              return true;
            } catch {
              return false;
            }
          };
          const refuseRequest = async (): Promise<"refused" | "unfulfilled"> =>
            (await releaseRequestClaim()) ? "refused" : "unfulfilled";

          // The request-keyed dedupe (#2028): once the REQUEST claim's LEASE
          // lapses (an interrupted owner, or a fulfilled request whose claim
          // has aged out), the claim no longer suppresses a redelivery — so
          // the REQUEST must still be deduped on something stable. This queue
          // probe keys on the per-request nonce (the comment id, never the
          // head), so a redelivery landing after the lease still dedupes on
          // the REQUEST even when the resolved identity changed (the head
          // moved, or a previously failed identity read now succeeds) and
          // would otherwise re-mint a SECOND generation of an already-
          // fulfilled request. A throw reads as "not queued" — the normal
          // path continues (the dispatch dedupe still applies).
          if (options.hasQueuedRereviewRequest !== undefined) {
            let queuedRequest: boolean;
            try {
              queuedRequest = await options.hasQueuedRereviewRequest(
                authorizedRereviewNonce(rereviewEvent),
              );
            } catch {
              queuedRequest = false;
            }
            if (queuedRequest) return "duplicate";
          }

          // The exact head the rereview generation is about. Comment
          // payloads normalize with headSha "" (the platform adapter has not
          // hydrated them), so resolve the current head through the
          // configured forge capability.
          let headSha: string | null = rereviewEvent.headSha;
          if (headSha === "") {
            try {
              headSha = await adapter.resolveHeadSha(repoFullName, prNumber);
            } catch {
              headSha = null;
            }
          }
          // Unprovable exact head: no generation can be minted, but the
          // cause may be transient (a failed or lagging forge read) — so
          // release the request reservation best-effort and report
          // `unfulfilled`: the router fails the delivery and the forge
          // redelivers instead of ACKing a request that was never queued.
          if (headSha === null || headSha === "") {
            await releaseRequestClaim();
            return "unfulfilled";
          }
          // Hydrate the identity fields a comment payload cannot carry
          // (`prId: 0`/`baseSha: ""` — the url-only `issue.pull_request`
          // link). Both are generation IDENTITY fields, so hydration is what
          // makes a comment-command rereview dedupe against a label/push
          // generation of the same head. Best-effort: a missing or
          // failed read (or an unusable value) only loses that CROSS-TRIGGER
          // dedupe — the projected generation is still exactly one valid
          // review — while comment-vs-comment dedupe always holds (the
          // request claim above keys on the comment, not the identity).
          let prId = rereviewEvent.prId;
          let baseSha = rereviewEvent.baseSha;
          if (prId === 0 || baseSha === "") {
            // try/catch (not `.catch`) so a non-compliant adapter that throws
            // SYNCHRONOUSLY is absorbed exactly like a rejection — a failed
            // read must only lose the cross-trigger dedupe, never refuse.
            let identity: { prId: number; baseSha: string } | null | undefined;
            try {
              identity = await adapter.resolvePrIdentity?.(repoFullName, prNumber);
            } catch {
              identity = null;
            }
            if (identity !== null && identity !== undefined) {
              if (prId === 0 && Number.isSafeInteger(identity.prId) && identity.prId >= 0) prId = identity.prId;
              const hydratedBase = identity.baseSha.trim().toLowerCase();
              if (baseSha === "" && /^[0-9a-f]{7,64}$/.test(hydratedBase)) baseSha = hydratedBase;
            }
          }
          // Project the follow-up onto the NORMAL rereview generation and
          // reuse the shipped dispatch path — no second reviewer, no model
          // work. The projection is safe because the generation identity
          // deliberately excludes the producing event kind (reason is
          // routing metadata, `src/jobs/generation.ts`) and a `review` job's
          // identity forces `eventReference` "" (a review's identity never
          // depends on a comment id, even if a stray event carries one).
          // The re-review nonce (#2028) is what separates an authorized
          // same-head re-review from the head's previous generation: the
          // comment IS the request, so the SAME comment redelivered
          // dedupes while a DIFFERENT comment mints a fresh generation.
          const projected: CanonicalForgeEvent = {
            ...rereviewEvent,
            kind: "rereview_label",
            headSha,
            prId,
            baseSha,
          };
          // The adoption-gated build options (#2028): the resolver is
          // authoritative. A clean `null` is the adoption gate — a terminal
          // policy refusal, exactly like the daemon intake's `ignored`.
          // A THROW is a transient resolution failure (the intake lets the
          // same throw fail the delivery): release the request reservation
          // best-effort and report `unfulfilled` so the forge redelivers.
          // Without a resolver the static build options apply as before.
          let buildOptions = options.buildOptions;
          if (options.resolveBuildOptions !== undefined) {
            let resolved: BuildJobOptions | null;
            try {
              resolved = await options.resolveBuildOptions(projected);
            } catch {
              await releaseRequestClaim();
              return "unfulfilled";
            }
            if (resolved === null) {
              return refuseRequest();
            }
            buildOptions = resolved;
          }
          let outcome: Awaited<ReturnType<typeof dispatchCanonicalEvent>>;
          try {
            outcome = await dispatchCanonicalEvent(projected, {
              ledger: options.ledger,
              buildOptions: {
                ...buildOptions,
                nonce: authorizedRereviewNonce(projected),
              },
            });
          } catch {
            await releaseRequestClaim();
            return "unfulfilled";
          }
          if (outcome.status === "ignored") {
            return refuseRequest();
          }
          if (outcome.status === "duplicate") {
            // The generation is held by an earlier delivery that may have
            // died between the reservation and the queue handoff (#2028):
            // mirror the daemon intake's duplicate recovery and re-enqueue
            // when the queue does not know the job (the queue's jobId dedupe
            // makes the handoff idempotent; a claim this delivery does not
            // own is never released). A failed re-enqueue releases THIS
            // delivery's request reservation so a redelivery can retry.
            if (
              options.hasQueuedRereviewJob !== undefined &&
              options.enqueueRereviewJob !== undefined
            ) {
              let queued: boolean;
              try {
                queued = await options.hasQueuedRereviewJob(outcome.job.jobId);
              } catch {
                queued = true;
              }
              if (!queued) {
                let enqueued: boolean;
                try {
                  enqueued = await options.enqueueRereviewJob(outcome.job);
                } catch {
                  enqueued = false;
                }
                if (!enqueued) await releaseRequestClaim();
                // A failed recovery handoff is transient: report
                // `unfulfilled` (not a terminal refusal) so the router
                // fails the delivery and the forge redelivers, rather
                // than ACKing a request that never reached the queue.
                return enqueued ? "enqueued" : "unfulfilled";
              }
            }
            return "duplicate";
          }
          // "scheduled" means the generation is RESERVED in the ledger, not
          // enqueued (the reservation contract in ./dispatch.js). A failed
          // handoff releases the reservation so a redelivery can re-mint
          // the review; without an enqueue seam the reservation itself is
          // the handoff the daemon drains.
          if (options.enqueueRereviewJob !== undefined) {
            let enqueued: boolean;
            try {
              enqueued = await options.enqueueRereviewJob(outcome.job);
            } catch {
              enqueued = false;
            }
            if (!enqueued) {
              try {
                await options.ledger.remove(outcome.job.jobId);
              } catch {}
              await releaseRequestClaim();
              // Transient handoff failure: `unfulfilled`, not a terminal
              // refusal — the reservations are released, and the router
              // failing the delivery makes the forge redeliver so the
              // request is retried instead of silently lost.
              return "unfulfilled";
            }
          }
          // The request is fulfilled and the REQUEST claim (reserved at the
          // top of this effect) stands: a redelivery short-circuits there.
          return "enqueued";
        },
      };

      // One plan per event through the shared planner; the effects above are
      // the only place this host acts.
      const request = body === undefined ? { event } : { event, body };
      return runFollowUpEvent(request, deps, config, effects);
    },
  };
}
