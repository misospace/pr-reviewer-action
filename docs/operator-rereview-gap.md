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
  `rereview_label` event kind (`src/events/normalize.ts`),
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
  (the comment IS the request), a label re-review keys on the labeled
  event's material (platform, source, repository, PR, head/base, label,
  actor). The same delivery redelivered therefore dedupes, while a
  distinct request mints its own generation. The label path applies the
  nonce in the daemon's intake (`src/controller/daemon.ts`), the comment
  path in the follow-up host (`src/ingress/followup-host.ts`); the admin
  path keeps its fresh random nonce.
- **The intent rides the envelope.** The execution request carries an
  optional `forceRereview` flag (`src/executor/types.ts`), the controller
  stamps it onto a re-review generation (`src/controller/execution.ts`),
  and the worker maps it onto the engine's request
  (`src/executor/worker-main.ts`). The engine's admission projects it to
  precheck's `FORCE_REVIEW` gate, which overrides ONLY the
  diff-unchanged skip.
- **The comment command reaches the queue.** The daemon supplies the
  follow-up consumer's queue handoff (`src/controller/daemon.ts`), so a
  minted re-review generation is queued by the daemon itself — without
  it the ledger reservation was the only handoff and the generation
  never ran.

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
  higher permission read; the label path keeps its shipped semantics.
- **Exact head stays pinned and re-verified.** The generation identity
  keeps the head SHA, and the publication gate keeps refusing a result
  that does not match the current head. A forced review does not bypass
  the superseded-head guard: a forced review of a head the build did not
  check out still skips fail closed.
- **Ordinary dedupe keeps working.** Duplicate webhook deliveries and
  reconciliation polls of one head still converge on one generation —
  neither carries a re-review nonce — and the daemon intake's duplicate
  re-enqueue branch keeps recovering generations the queue never
  received (`src/controller/daemon.ts`); only an authorized request may
  mint a fresh review of an unchanged head.
- **The force gate overrides only the diff-unchanged skip.** That is
  the engine's existing contract (`src/engine/admission.ts` projects
  the request's re-review intent onto `FORCE_REVIEW`, which sits
  outside the fingerprint config sweep); the fix does not widen it into
  a bypass of the other admission guards.
