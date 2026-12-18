# Operator re-review gap: the authorized same-head re-review (#1927)

This page records the one confirmed operator re-review scenario the
v4 controller does not handle, as #1927 asks. It is a record, not an
implementation: #1927 holds that no implementation enters the queue
without a confirmed case, and this record is that confirmed case. The
implementation is queued as separate work under the #725 umbrella.

## The scenario

An authorized operator asks for a fresh review of a pull request whose
head has not changed since the last review. Every trigger path is
authorized and reaches the controller:

- the `ai-review` label (`rereview-label`) on the pull request,
- the `/ai-review` comment command (`rereview-command`) through the
  follow-up lane,
- the controller admin API `POST /admin/rereview` (the forced
  rereview, #1772/#1781).

**Expected exact head.** The pull request's current head SHA at request
time. Every path reads it through the configured forge capability — the
daemon's `readPrIdentity` for the admin path, the follow-up adapter's
`resolveHeadSha` for the comment path, the webhook payload for the
label path — and pins it into the generation identity. The exact-head
guarantee itself is intact: the publication gate re-reads the current
head and refuses a result that does not match. The failure is not in
head resolution.

## Current behavior

The authorized request produces no fresh review. Two suppressions
stand in the way, one per class of trigger:

1. **Generation-claim dedupe (label and comment paths).** The
   generation identity deliberately excludes the producing event kind
   (`src/jobs/generation.ts`), so a label or comment projection of an
   unchanged head mints the SAME generation id as the head's existing
   review. The durable generation claim (seven-day default TTL,
   released only on a failed handoff) then suppresses the projection as
   a `duplicate` (`src/ingress/dispatch.ts`). Nothing is scheduled.
2. **Engine diff-unchanged skip (admin path).** The forced rereview
   carries a fresh nonce, so a NEW generation is scheduled and a worker
   runs. But the execution envelope has no re-review-intent field
   (`REQUEST_KEYS` in `src/executor/types.ts` rejects unknown fields),
   and the worker maps the request with `forceRereview: false`
   hard-coded (`src/executor/worker-main.ts`). The engine's admission
   precheck therefore runs without the `FORCE_REVIEW` gate and without
   an event: the label and comment force gates are inert, and the diff
   fingerprint matches the fingerprint stored in the last managed
   review, so the run skips `diff-unchanged` (`src/precheck/decide.ts`).
   The skip writes no publication artifact, so the worker reports a
   `worker_error` failure, and the queue's bounded retries re-dispatch
   the same generation and fail the same way.

In both classes the operator's authorized request silently does
nothing: no new review, no refreshed verdict on the pull request.

## Why this is not the dedupe working as designed

Ordinary duplicate deliveries and reconciliation polls must keep
deduping — that is what the event-kind-free generation identity is
for. The gap is that an authorized same-head re-review request has no
channel to say "review again": neither the generation ledger nor the
engine admission can tell a deliberate re-review from a duplicate
delivery, and the worker cannot express force intent even when the
controller scheduled the generation deliberately.

## What any fix must preserve

- **Forge I/O stays on the configured capability seam.** Every forge
  read and write goes through the `src/platform/` adapters and the
  controller's composition (`src/controller/forge-capability.ts`); no
  forge-specific CLI anywhere. The existing guards enforce this: the
  controller composition, the follow-up host, and the operator router
  all refuse to shell out to a forge CLI, and the workflow-structure
  gate rejects forge-CLI and raw forge HTTP use in operational
  tooling.
- **Authorization stays fail closed.** The admin path keeps bearer
  auth and the adoption gate; the comment path keeps the triage-or-
  higher permission read; the label path keeps its shipped semantics.
- **Exact head stays pinned and re-verified.** The generation identity
  keeps the head SHA, and the publication gate keeps refusing a result
  that does not match the current head. A fix must not let a forced
  review bypass the superseded-head guard: a forced review of a head
  the build did not check out still skips fail closed.
- **Ordinary dedupe keeps working.** Duplicate webhook deliveries and
  reconciliation polls of one head still converge on one generation;
  only an authorized request may mint a fresh review of an unchanged
  head.
- **The force gate overrides only the diff-unchanged skip.** That is
  the engine's existing contract (`src/engine/admission.ts` projects
  the request's re-review intent onto `FORCE_REVIEW`, which sits
  outside the fingerprint config sweep); a fix must not widen it into
  a bypass of the other admission guards.
