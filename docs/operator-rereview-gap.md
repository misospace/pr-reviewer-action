# The authorized same-head operator re-review (#1927, #2028)

This page records the authorized same-head re-review scenario of the
self-hosted controller: an operator asks for a fresh review of a pull
request whose head has not changed since the last review. #1927 recorded
the scenario and the gap; #2028 implemented it.

## The scenario

An authorized operator asks for a fresh review of a pull request whose
head has not changed since the last review. Every trigger path is
authorized and reaches the controller:

- the `ai-review` label on the pull request, which normalizes to the
  `rereview_label` event kind (`src/events/normalize.ts`) — only for
  provable additions (a top-level changed label); synthesized
  deliveries fail closed, see "Known limitation" below,
- the `/ai-review` comment command through the follow-up lane, which
  the follow-up host projects onto the same `rereview_label` event
  kind (`src/ingress/followup-host.ts`),
- the controller admin API `POST /admin/rereview` (the forced
  rereview, #1772/#1781).

**Expected exact head.** The pull request's current head SHA at request
time. Every path reads it through the configured forge capability — the
daemon's `readPrIdentity` for the admin path, the follow-up adapter's
`resolveHeadSha` for the comment path, the webhook payload for the
label path — and pins it into the generation identity. The exact-head
guarantee itself is intact: the publication gate re-reads the current
head and refuses a result that does not match. The recorded gap was never
in head resolution.

## The implemented behavior

An authorized request mints a FRESH generation of the unchanged head and
carries the re-review intent to the engine:

- **The generation key is the request.** `authorizedRereviewNonce`
  (`src/jobs/generation.ts`) derives the nonce a re-review generation
  carries: a comment-command re-review keys on the canonical comment id
  (the comment IS the request), a label re-review keys on the
  authenticated delivery digest — the sha256 of the RAW signed body the
  ingress verified (`deliveryDigest`, attached by the GitHub, Forgejo/
  Gitea and GitLab intakes). The digest is authenticated request
  identity: a redelivery of the same delivery carries the identical body
  and dedupes, while a distinct action (the same label removed and
  re-added by the same actor on the same unchanged PR) carries a
  different body and mints its own generation. The unsigned delivery
  headers are never used — the HMAC covers the body only, so a header
  can be re-keyed by a replay. Events with no signed body behind them
  (polls, manual projections) fall back to the event material. The label
  path applies the nonce in the daemon's intake
  (`src/controller/daemon.ts`), the comment path in the follow-up host
  (`src/ingress/followup-host.ts`); the admin path keeps its fresh random
  nonce.
- **The comment request dedupes on the REQUEST, not the generation.** The
  follow-up host atomically RESERVES a request claim keyed on the comment
  (`authorizedRereviewRequestClaim`) before any forge read, so concurrent
  deliveries of one comment serialize: the delivery that does not take the
  claim never resolves the head or enqueues, and a redelivery of the same
  comment short-circuits even when the head moved in between or a previously
  failed identity read now succeeds — the generation identity would otherwise
  re-key and schedule a second forced review of an already-fulfilled request,
  and the second enqueue would supersede (cancel) the first. The claim's
  serialization is what the generation ledger alone cannot give this path: a
  comment rereview's identity depends on out-of-band resolved state (head, PR
  identity), so two concurrent deliveries can compute different generation
   ids. Every claim-releasing path (unresolvable head, adoption refusal,
   ignored dispatch, failed handoff or recovery re-enqueue) RELEASES the
   claim, so a redelivery can retry the request; the queue probe +
   idempotent re-enqueue
  keep recovering generations the queue never received. Because the claim's
  horizon can expire while the queue still holds the generation, a REQUEST-
  keyed queue probe (`hasQueuedRereviewRequest`, supplied by the daemon as a
  scan of the queue snapshot by the generation nonce) still dedupes a
  redelivery landing in that window: the nonce is stable per request (the
  comment id, never the head), so the probe dedupes on the REQUEST even when
  the resolved head or hydrated identity changed, instead of re-minting a
  second generation. A `duplicate` dispatch outcome recovers the missing
   handoff when the caller supplies the queue probe: the reservation was taken
   but the job never reached the queue (the daemon died between the claim and
   the handoff), and the re-enqueue is idempotent — the same recovery the
   daemon intake's own duplicate branch performs.
- **A terminal refusal is only for policy refusals.** A clean `null` from the
  adoption-gated resolver and a dispatch-level ignore refuse the request and
  release the claim, exactly like the intake's `ignored`. Any outcome where
  fulfillment could not be proven reports `unfulfilled` instead: an
  unresolvable exact head (a failed or lagging forge read), a throwing
  build-options resolver, a claim acquisition failure, or a failed handoff.
  The router then fails the delivery and the forge redelivers, so a transient
  forge or ledger failure never ACKs away an authorized request. A permanently
  unresolvable head simply exhausts the forge's redelivery attempts.
- **The intent rides the envelope.** The execution request carries an
  optional `forceRereview` flag (`src/executor/types.ts`), the controller
  stamps it onto a re-review generation (`src/controller/execution.ts`),
  and the worker maps it onto the engine's request
  (`src/executor/worker-main.ts`). The engine's admission projects it to
  precheck's `FORCE_REVIEW` gate, which overrides ONLY the
  diff-unchanged skip.
- **The comment command reaches the queue through the same gate as the
  intake.** The daemon supplies the follow-up consumer's queue handoff
  (`src/controller/daemon.ts`), so a minted re-review generation is
  queued by the daemon itself — without it the ledger reservation was the
  only handoff and the generation never ran. The daemon also supplies the
  per-event build-options resolver (`resolveBuildOptions`), the SAME
  adoption-gated resolution the intake and the reconciliation poll mint
  with: a comment command on a repository the adoption policy refuses is
  refused with the request reservation released, exactly like a webhook
  delivery — the default handoff only checks the forge identity and must
  never be the only gate.

## What the fix preserves

- **Forge I/O stays on the configured capability seam.** Every forge
  read and write goes through the `src/platform/` adapters and the
  controller's composition (`src/controller/forge-capability.ts`); no
  forge-specific CLI anywhere. The controller composition, the follow-up
  host, and the operator router are forge-agnostic by construction — all
  forge I/O arrives through the injected capability adapter, with no
  shell path to a forge CLI. The structural enforcement is the
  workflow-structure gate (`tests-v3/workflow-structure.test.ts`), which
  rejects forge-CLI invocations and raw forge HTTP use in operational
  tooling.
- **Authorization stays fail closed.** The admin path keeps bearer
  auth and the adoption gate; the comment path keeps the triage-or-
  higher permission read AND the adoption-gated build-options resolver
  (a repository the policy refuses is refused with the request
  reservation released); the label path keeps its shipped semantics plus
  the intake's adoption gate.
- **Exact head stays pinned and re-verified.** The generation identity
  keeps the head SHA, and the publication gate keeps refusing a result
  that does not match the current head. A forced review does not bypass
  the superseded-head guard: a forced review of a head the build did not
  check out still skips fail closed.
- **Ordinary dedupe keeps working.** Duplicate webhook deliveries and
  reconciliation polls of one head still converge on one generation —
  neither carries a re-review nonce — and both duplicate branches keep
  recovering generations the queue never received: the daemon intake's
  own (`src/controller/daemon.ts`) and the follow-up host's
  (`src/ingress/followup-host.ts`, through the queue probe); only an
  authorized request may mint a fresh review of an unchanged head.
- **The force gate overrides only the diff-unchanged skip.** That is
  the engine's existing contract (`src/engine/admission.ts` projects
  the request's re-review intent onto `FORCE_REVIEW`, which sits
  outside the fingerprint config sweep); the fix does not widen it into
  a bypass of the other admission guards.

## Known limitation: ambiguous label deliveries fail closed

Forgejo and Gitea `label_updated` deliveries carry no top-level changed
label (Gitea bodies never do), so the ingress projection synthesizes the
trigger label from the PR's label list. A synthesized delivery proves
the label is **present**, not that it was **added**. Correlating it
with a specific addition through the forge timeline API was investigated
and rejected: the webhook carries no timeline event ID, the timeline
read is not guaranteed to be visible at delivery time, and pagination
bounds would miss older additions — a correlation that picks the wrong
event either over-triggers on incidental label changes or suppresses an
authorized re-add. So the daemon **fails closed** on synthesized label
deliveries (`labelSynthesized` in the canonical event): no generation
is minted. Label deliveries with a top-level changed label are
provable additions and keep the per-delivery digest identity.

Use the explicit paths instead for a fresh review on an unchanged head:

- the `/ai-review` comment command (triage-or-higher), or
- the admin `POST /admin/rereview` endpoint (bearer auth + adoption
  gate).

No new persistent state is kept for this: the synthesized flag rides
the one delivery's canonical event, and the decision is made at ingest.
