# Controller daemon/runtime (#1348)

The production controller composition: `src/controller/` assembles the
already-landed operator libraries into the long-lived service that receives
a forge event, schedules one exact-head generation, executes it, persists
the result, and publishes it. **Composition only** — there is no second
reviewer implementation here; workers run the shared review engine, the
Action runtime is untouched, and every forge read/write travels through the
injected forge capability (the platform adapters the operator binds), never
a forge-specific CLI.

## Modules

| module | owns |
|---|---|
| `daemon.ts` | startup composition: options validation (fail closed), the #736 migration hook (work is accepted only after durable state is proven), queue-store binding, recovered-worker reconciliation (it runs before `recover()`), `recover()`, intake (`ingest`), the operator's forced rereview (`forceRereview`) and run cancellation (`cancelRun`), tick loop, lease renewal, adopted-worker reconciliation and termination, graceful stop |
| `run-lifecycle.ts` | the control-plane run mirror: the `RunRecord` lifecycle (`queued` → `starting` → `running` → `publishing` → `completed`/`failed`/`cancelled`/`superseded`) over the queue's own transition table, and the attempt bookkeeping (create + lease under the daemon's instance id) |
| `snapshot-adapter.ts` | the sync-over-async bridge the #736 doc named: `QueueStore` (sync, #731) over `QueueSnapshotStore` (async, PostgreSQL). Cache == durable truth: a failed persist rolls the cache back to the last snapshot the backend accepted; failures latch and are reported (`persistenceError`/`flush`) until the next successful save clears them |
| `execution.ts` | the host-side `QueueRequestBuilder` (#733's division of labor): deterministic per-attempt run-dir layout (`<runsRoot>/<jobId>/<attempt>/request.json` + `result.json` — the layout the publisher re-derives, so it is a contract), workspace extraction (#732), operator-approved profile names, opaque credential references (#735); plus the profile→`Executor` selector (local + #734 Kubernetes; `oci` refuses until an implementation ships) |
| `publication.ts` | the durable `JobPublisher`: reads the worker's review artifact (the `resultArtifactPath` the validated execution result names, never the `result.json` wrapper), persists the canonical payload + usage to the control plane BEFORE any forge side effect, enforces the exact-head gate, retries the write from the durable `PublicationRecord` (never the model), usage ids are replay-idempotent; stale/expired results settle terminally instead of retrying forever, and so do provably permanent execution-envelope refusals (#1560) — I/O-class envelope failures stay retry-later but bounded (`MAX_ENVELOPE_READ_ATTEMPTS` consecutive reads, then terminal) |

## Composition decisions (and their limits)

- **Intake is read-only over adoption.** The default event-identity
  resolver consults the control plane's adopted-repository records and the
  #727 policy, and schedules only what the policy granted — it never
  mints adoption records from webhook deliveries (a hostile repository
  must not be able to drive adoption state). Discovery and epoch
  management belong to the reconciler and the operator API (#737).
- **The current policy re-gates a stored adoption.** A stored record is
  the operator's past decision, not a permanent permission. The resolver
  runs the current `instance.adoption` policy over the record before it
  schedules anything. The operator denylist is the hard-off layer, so a
  repository the operator denylisted stops scheduling at once. The stored
  epoch and fingerprint are used only after the gate passes.
- **One forge platform per daemon instance.** The daemon's forge
  capability is a single per-platform capability, so the intake it binds
  is platform-aware: `webhook.platform` selects the GitHub App intake
  (`X-Hub-Signature-256`, `X-GitHub-Event`) or the native Forgejo intake
  (`X-Gitea-Signature`, `X-Gitea-Event`) — the `gitea` identity (#1682)
  selects that same native intake with the Gitea projection, and its
  events mint the canonical `forgejo`-family identity, so poll and
  webhook converge. Both are
  served by the same
  operator host — one router, one follow-up consumer, one durable Q&A
  budget — so only the handler differs.
- **The intake has one canonical route, and the daemon reports it.**
  The route comes from the ingress seam (`ingressWebhookPath`):
  `/webhooks/gitea` for a Gitea instance, `/webhooks/forgejo` for a
  Forgejo instance, and none for GitHub (the App intake is
  path-agnostic). The controller's startup summary carries the route, so
  the operator never has to guess where a delivery lands. Enforcement is
  per-identity: a `gitea` daemon mounts the intake on that EXACT path and a
  request addressed anywhere else gets a fixed 404 before the webhook
  processing, so a URL the operator never mounted cannot drive a review. A
  `forgejo` daemon REPORTS its canonical route but stays path-agnostic
  exactly as before Gitea joined the family — an existing Forgejo
  deployment's webhook URL never breaks (#1683).
- **The durable generation dedupe lives in the idempotency-key layer**
  (#736), with an in-process fast path. The claim horizon (default 7
  days) must never be shorter than the deployment's compaction retention
  (#736's coupled-pair rule).
- **The generation claim is an acquire/release contract, not a flag.**
  Every reservation carries an owner token (the durable binding is
  `review-generation#<token>`), so the store answers the only question
  that matters across a restart: *does somebody else own this
  generation?* `addIfAbsent` claims under a fresh token (a generation
  already reserved by this process before a restart, or by another
  controller, is a duplicate — never a second mint), and `remove`
  RELEASES the durable claim, so a failed enqueue re-mints on the next
  delivery instead of staying suppressed until the horizon expires. Only
  the owner may release: a claim bound to a different token is refused by
  the store. A failed queue handoff waits for the release to commit
  before it reports the failure. A claim left behind would suppress the
  redelivery until the horizon expires.
- **Lease renewal is liveness-based.** The per-dispatch renewal loop
  renews the queue lease and the run lease only while the executor
  reports a non-terminal phase; a hung worker's lease still lapses into
  the queue's own lease-expiry path, and the job deadline bounds the rest.
  Jobs minted without a deadline rely on the operator's queue policy —
  set deadlines in production.
- **Restart recovery reconciles before it requeues.** The daemon reads
  the durable queue snapshot and reconciles every active record before it
  calls the queue's `recover()`. The order matters: `recover()` requeues
  every active record whose lease is gone or expired, and a redispatch of
  a live worker runs the same review twice. The recovery pass reaches the
  executor that ran the attempt. It builds that executor from the
  profile the recovered request names, because a fresh daemon has no
  cached executor yet.
- **A live recovered worker is adopted, never redispatched.** When the
  executor reports that the worker is still alive, the daemon takes over
  the record's lease through the queue's `adoptRecovered` seam. The
  daemon renews that lease and reconciles the worker on every tick. A
  worker that settles routes into the publish path through the queue's
  `resolveRecovered` seam, so no review is recomputed. A worker whose
  generation was superseded is cancelled by identity and settled
  `cancelled`. The graceful stop drains an adopted worker and then
  terminates it, so the daemon never orphans a worker it took over.
- **An orphaned settle is swept before it settles.** A recovered record
  that reconciles to a settled `orphaned` outcome (the recorded worker
  can no longer execute and produced no terminal state) first runs the
  executor's cancellation seam as a compensating sweep: a
  killed-but-unreaped zombie leader still owns its process group, whose
  members can outlive it, and only the tree termination's group kill
  removes them. The sweep is best-effort and never changes the settle
  decision — the orphaned proof belongs to `reconcile`, and a failed
  sweep means the death was not confirmed (the group may already have
  been signalled). The daemon never signals anything itself, so the
  executor's guards keep holding (pid 1 and the controller's own pid are
  refused outright, a pid that names no process short-circuits without a
  signal, and every signal sits behind the process-identity proof). The
  sweep cannot race another controller instance: a worker that can still
  execute answers `running` and takes the adoption path, so an orphaned
  settle proves the worker the recorded attempt ran cannot execute, and
  the sweep signals only that dead worker's process group. What the
  sweep cannot fix is a run whose recorded pid is absent (the pre-spawn
  window) or unprovable (no identity token, or a mismatch): those fail
  closed and signal nothing, so their groups can still leak.
- **A record with no readable envelope is safe to requeue.** The
  executor writes the request envelope before it launches the worker. A
  missing envelope therefore proves that no worker ever started, and the
  lease-expiry path owns the record.
- **The published content is the review artifact.** The executor's result
  contract names the review artifact in `resultArtifactPath`. The
  publisher reads and validates that file, then publishes its canonical
  JSON. The `result.json` file beside it is the execution wrapper, and
  the publisher never publishes it. A payload that is not canonical JSON,
  or that carries a secret shape, is refused.
- **Verdict delivery is a durable, self-describing payload (#1926).** When
  the instance config selects `review-delivery-mode: review_verdict` (a
  GitLab instance refuses the mode at configuration validation: its native
  review adapter ignores `commit_id`, so exact-head integrity is not
  guaranteed there — #1941), the execution request envelope carries that
  mode AND the minting event's fork
  derivation; the worker gives the engine `publish-mode: review_verdict` so
  the run directory holds a verdict-bearing disposition, and the publisher
  composes a `pr-reviewer-publication/v1` envelope (review artifact + the
  Action's own `runDirPublicationFields` derivation read through a
  containment-proving no-follow reader + strict disposition + a frozen
  review id). The payload is self-describing: the capability renders a
  tagged envelope through the shared publisher as a native review bound to
  the exact head, and an untagged legacy payload keeps the sticky comment
  exactly as before (including its comment-ceiling rules — the envelope
  ceiling in `validatePublication` unlocks ONLY for the top-level schema
  tag). A tagged payload that fails strict parsing is a terminal refusal,
  never a re-guess; a retry of a pending record first probes the PR's
  reviews, adopting one only when its PARSED handoff names this envelope
  (review id + head sha) AND the forge attributes it to the authenticated
  publisher identity — an unreadable listing or an unproven identity is
  UNKNOWN and defers the pass (throw, retry-later) instead of resubmitting
  into a possible duplicate. A PERMANENT unknown — the seam structurally
  cannot project the review bodies the handoff matches on, so no later
  attempt can ever adopt or disprove the write (GitLab) — throws a typed
  terminal error the durable publisher settles TERMINALLY with the existing
  refused semantics instead of spinning on an unresolvable outcome; an
  ambiguous native write is NEVER resubmitted blind on either path. A
  superseded head throws so the gate settles it
  terminally on the next pass. The envelope carries the engine's effective
  `verdict_policy` (from its `review-request.json` provenance), so the
  replay renders under the policy the run ran under and the body keeps the
  findings table that is the findings' only channel without inline comments.
- **The durable-result comment never exceeds the forge comment ceiling
  (#1558).** The forge-capability renderer wraps the payload in the sticky
  marker and a fence, and the forge REFUSES (never trims) a body over its
  65,536-byte ceiling — so a payload at its own ceiling would lose the
  whole publication. The publisher measures the exact assembled body and
  refuses a payload that does not fit the room the marker and fences
  leave, before it persists a record or reaches the forge; the renderer
  itself is the fail-closed backstop and renders nothing over the bound.
  The refusal is TERMINAL — a `publishing`-with-result queue record is
  exempt from expiry settlement and publication retries have no attempt
  cap, so the publisher settles the queue record and closes the run's
  durable account as failed with the bounded reason instead of retrying
  an unchanged artifact forever.
- **A persisted record the CURRENT validator refuses settles terminally
  (#1561).** A pre-fix `PublicationRecord` can carry a `resultPayload`
  that passed its write-time validation but fails a rule added since (the
  canonical-encoding or secret-shape checks). The boundary refuses such a
  payload on every replay, so no mutation routed through the validator can
  ever succeed on the record — the attempt-recording mutation throws, and
  before the typed `StateRecordValidationError` the publisher let that
  throw propagate into the scheduler's retry-later catch, stranding the
  expiry-exempt record in `publishing` forever. The publisher now
  revalidates the replayed record under the current validator (and
  recognizes the typed read-time refusal from the PostgreSQL backend's row
  mapper) and settles terminally: the queue record completes, the run's
  account closes as failed with the bounded reason, and no attempt is
  recorded — the refused record stays as the durable evidence.
- **Run bookkeeping mirrors the attempt, not the generation.** The
  control-plane `RunRecord` is created before the worker launches and
  moves through the queue's own state machine (`starting` when the
  worker is launched, `running` when it executes, `publishing` when its
  result is durable, and a terminal state once the publication path
  settles it). Every move is a CAS against the run's current state, so
  late bookkeeping for an abandoned attempt is a no-op, never a crash —
  and a run whose intermediate step was lost still reaches its terminal
  state through the legal hops instead of being stranded.
- **The queue retires the attempt; the run follows.** The tick reconciles
  the control-plane runs against the queue’s records: an attempt the
  queue retired without the daemon’s own bookkeeping (superseded
  before publication, a recovered worker abandoned by a crash, an attempt
  whose lease died and was requeued) settles terminally instead of
  staying in a non-terminal state forever. The reconciliation never
  contradicts the executor or the publisher: a run that is already
  terminal is left alone, so whoever settled it first owns it.
- **Reconciliation is platform-agnostic.** `reconcileRepositories`
  (`src/ingress/reconcile.ts`) polls through the same
  `listOpenPullRequests` lister the GitHub App client and the Forgejo
  client expose; the caller declares the platform it polls, because the
  platform is part of the generation identity (a poll mislabelled as the
  other forge would mint a different generation than the webhook of the
  same head, and the two would never converge). The daemon refuses to
  start when the poll’s declared platform disagrees with the intake’s
  (fail closed), and the poll’s queue handoff goes through the
  `context.enqueueJob` handoff the daemon hands it — which resolves
  `true` when the daemon accepted the job and REJECTS with the refusal
  reason when it refused it, and which releases the durable reservation
  on a refusal, so a refused handoff is re-discovered on the next pass
  instead of staying suppressed.
- **The operator's two seams reuse the intake's own path (#1772).** A
  forced rereview (`forceRereview`) reads the pull request's current
  identity through the forge capability, applies the SAME adoption gate
  the intake applies, and dispatches with a FRESH nonce — so the forced
  generation is never deduped against the head's previous generation, and
  a repository the policy did not grant still schedules nothing. A
  cancellation (`cancelRun`) is the QUEUE's own seam: the queue aborts the
  live attempt and settles the record `cancelled` with the operator's
  attribution (`cancelled-by-operator`), never `superseded` — the
  operator's intent must never be reported as "a newer head replaced it".
  Both refuse with a bounded reason, and neither guesses: an unreadable
  pull request, an ambiguous platform, or a missing App installation
  refuses instead of minting.
- **The poll mints the same generation the intake mints.** The daemon
  hands the poll its `ReconcileContext`: the ledger it must dedupe
  against, the PER-REPOSITORY identity resolver (`resolveBuildOptions`),
  and the queue handoff. The resolver runs the daemon’s OWN intake
  resolution for the repository — the per-repository config fingerprint
  and adoption epoch, plus the daemon’s bound forge-integration identity
  — so the poll and the intake agree on every identity field the
  resolver contributes. The poll’s installation id stays the
  operator’s own declaration and must match the webhook’s, as the poll
  always required. A static options object could not do that: the
  fingerprint is per-repository, so a poll minting from one static value
  would mint a SECOND generation of the same head and buy a second
  review. A resolver that answers `null` means the intake mints nothing
  for that repository (the adoption policy refuses it), so the poll mints
  nothing either — the entry is skipped, with no job and no reservation.
  A bound daemon REFUSES an identity-less job at the enqueue seam,
  before the queue is mutated, and the refusal’s reason reaches the
  operator through the poll’s `handoffRefusals` report entry. #1445 runs
  that untrusted diagnostic through the shared `maskDiagnostic` seam
  (single-line, secret-shaped material redacted, length-capped). A refused handoff releases the
  durable reservation BEFORE the failure propagates, so the head is
  re-discovered instead of staying suppressed for the claim’s horizon.
- **`reconcile.poll` binds that composition in the daemon (#1446).** The
  schedule takes exactly one pass: `poll` (the lister, the repositories, and
  the optional listing installation id) or `run` (the operator’s own pass).
  With `poll` the daemon calls `reconcileRepositories` itself against the
  context above, so there is no callback between the daemon and the mint
  site that could drop the identity, use a private copy of the instance
  config, or hand the job to another installation — the invariant is
  un-ignorable rather than merely available. `poll.onReport` is the pass’s
  only audience: the composed pass has no operator holding its return value,
  so without it a lister that fails every tick looks exactly like a quiet
  forge. The daemon hands over the whole report (counts, per-repository
  failures, and each refused handoff with its reason) and decides nothing
  from it; a reporter that throws cannot stop the schedule. Construction
  refuses a schedule
  binding both or neither, and a `poll` with no platform of its own when
  there is no `webhook.platform` to inherit: generations that cannot name
  the forge they were polled against converge with nothing.

## Testing posture

- `tests-v3/controller-snapshot-adapter.test.ts` — fail-closed
  construction, rollback, latch + recovery, ordering, hostile snapshots.
- `tests-v3/controller-execution.test.ts` — layout determinism, request
  composition, grammar/hostile refusals (#252), selector bindings.
- `tests-v3/controller-publication.test.ts` — persist-before-side-effect
  ordering, retry-without-rerun, gate outcomes, idempotency, the review
  artifact as the published content, hostile artifacts (duplicate-key,
  symlink, foreign correlation, artifact outside the run directory).
- `tests-v3/queue-recovery-settle.test.ts` — the `resolveRecovered` and
  `adoptRecovered` seams.
- `tests-v3/controller-daemon.test.ts` — the end-to-end composition:
  intake → adoption → queue → execution → durable result → publication;
  restart recovery without rerun; a recovered worker that is adopted
  instead of redispatched; a superseded recovered worker cancelled by
  identity; graceful shutdown; fail-closed startup; the DURABLE
  generation claim (restart dedupe, failed-enqueue release) and the
  mirrored run lifecycle; the current adoption policy re-gating a stored
  record; the platform-aware GitHub App intake; the operator's forced
  rereview and run cancellation (#1772).

## Out of scope (per #1348)

Controller/admin HTTP API and metrics (#737), OCI images and Helm
packaging (#738), the end-to-end qualification harness (see
[Self-hosted qualification](../self-hosted-qualification.md)),
onboarding/doctor UX (#1028 — its surface is decided in
[Operator onboarding and diagnostics](operator-onboarding-diagnostics.md)),
the dashboard (#742). Those consume this
runtime.
