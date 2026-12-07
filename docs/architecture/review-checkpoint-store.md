# Exact-head review checkpoints (#1854)

Design of the checkpoint codec and operator store: the persistence
foundation for resuming an interrupted review of the SAME head without
re-paying for completed reads. It composes the existing #736 durable
control-plane state — same schema migrations, same transactional
`ControlPlaneStore` seam, same validators-as-the-one-definition rule —
and adds no new database, scheduler, or background service.

**This slice is persistence only.** No resume/retry policy, no engine
integration, and no cross-head evidence reuse live here; the engine
continuation slice is #1855, and cross-head reuse is #1830. Nothing in
the shipped Action reads or writes this state: with no store configured
the standalone Action behaves exactly as before, and the feature stays
off by default.

## What a checkpoint is

`ReviewCheckpointRecord` (`src/state/types.ts`) is one bounded,
sanitized, versioned snapshot of an interrupted investigation:

| field | carries |
|---|---|
| `identity` | forge/repository/PR (platform, installation, repo, PR number), the EXACT head and base SHAs, the effective config fingerprint, the engine-schema fingerprint, the job id, run id, attempt (generation), and the lease owner that wrote it |
| `route` | route/model names and the wire family (`chat-completions` / `messages`) — references only, never credentials |
| `budgets` | model/tool calls consumed and remaining, so a resume inherits the honest remainder instead of resetting |
| `completedReads` | finished immutable reads with provenance: tool name, path/query, the revision observed, a sha256 content digest, representation (`committed_source`/`sanitized_source`/`untrusted_text`), redaction count, and a bounded sanitized summary — never the raw content |
| `outstandingLeads` | what the interrupted run had not read yet; advisory next steps, never verdict authority |
| `sequence` + timestamps | monotonic per-writer write counter, creation/update stamps, and a required expiry |

Deliberately absent: hidden reasoning, raw provider conversation or
opaque session blobs (no provider SDK object is the sole authority for
anything), raw credentials, prompt corpora, and repository file
content. The record describes WHAT was read and where; a resume
re-derives trust from the digest + revision, not from persisted prose.

## The codec

`src/state/checkpoint.ts` owns the durable form. The bytes are always
the canonical JSON encoding (`JSON.stringify` of the rebuilt, validated
record), and `decodeReviewCheckpoint` fails closed: over-cap bytes,
non-JSON, a foreign `schemaVersion`, or anything the record validator
refuses decodes to `null`, which is the "invalidate and run fresh"
signal — never a partially understood checkpoint. `sanitizeCheckpointLine`
gives producers the shared maskers (fold control chars, `redactText`,
trim, cap); the validator still refuses unsanitized text rather than
rewriting it, so a writer that skips the helper fails closed.

## Boundaries (enforced by the validator, so every write path shares them)

- **Size:** the canonical encoding must stay within
  `CHECKPOINT_MAX_ENCODED_BYTES` (64 KiB); reads cap at
  `CHECKPOINT_READS_CAP`, leads at `CHECKPOINT_LEADS_CAP`. The writer
  refuses beyond the caps; nothing is silently truncated.
- **TTL/retention:** `expiresAtMs` is required, must fall strictly after
  creation, and never more than `CHECKPOINT_MAX_TTL_MS` (24 h) ahead.
  An expired checkpoint reads as absent (`getCheckpoint` returns null),
  is treated as absent by the write path, and is physically removed by
  `purgeExpiredCheckpoints(nowMs)` (operator sweep; the same query runs
  on both backends).
- **Redaction:** the whole canonical encoding must be a fixed point of
  the shared content sanitizer (`containsSecretShapedContent`, the same
  durable-content boundary as the publication `resultPayload`) —
  credential shapes are refused, never normalized. Credential-shaped
  PROPERTY NAMES cannot survive the rebuild at all: unknown fields are
  dropped, and the persisted keys are schema-fixed.

## Fenced writes and exact-scope reads

`put-checkpoint` is a `StateMutation` applied through `apply(batch)` —
so it composes atomically with any other control-plane mutation — and
`checkpointWriteFence` (one definition, run inside the write transaction
on both backends) refuses, as `StateConflictError`, any writer whose
authority is not the run row's CURRENT truth:

- the run must exist and be NON-terminal;
- its lease must be live and held by the presenting `leaseOwner`
  (`leaseExpiresAtMs > nowMs`);
- the record's job id, attempt/generation, head SHA, and config
  fingerprint must match the live run row;
- the record's forge scope — platform, installation, repository, PR
  number, and base SHA — must match the live run row, which carries the
  job's scope bound at creation (migration 3 adds the `cp_runs` columns).
  A writer therefore cannot checkpoint under another tenant's scope, and
  a run whose scope, head, base, or config is UNBOUND (a pre-migration
  row, or a webhook-sourced job whose installation id is legitimately
  empty) is refused fail-closed rather than compared.

A stale worker — lost lease, expired lease, superseded generation, head
moved — can therefore never overwrite or rewind the checkpoint of a
newer generation. Within one writer generation, `sequence` is monotonic:
an identical replay of the same sequence is a successful no-op, a
divergent same-sequence replay is a conflict, and an older sequence is
refused. A newly fenced generation may replace the scope wholesale
(the fence just proved it holds the current lease). The binding is a
property of the WRITE path: a checkpoint persisted before scope binding
existed (an export seed or a migrated row) is not re-checked against its
run at adoption time — such rows age out through the required TTL and
terminal cleanup, and #1855's resume must still assert
`checkpointIdentityMatches` against trusted current-run state.

`getCheckpoint(scope, nowMs)` keys on a scope that INCLUDES the exact
head and base SHAs, so a lookup for any other head or base cannot
return this checkpoint: cross-head/cross-base reuse is structurally
impossible at this seam, and tenant isolation (platform + installation
+ repository + PR) is part of the same key. `checkpointScopeKey` builds
the key from a `validateCheckpointScope`-validated scope. The key does
NOT carry the config/engine fingerprints (they can change without
either SHA moving); a resume asserts them against the read record with
`checkpointIdentityMatches(record, scope + fingerprints)` before
trusting it.

## Terminal cleanup

The `transition-run` mutation that carries a run into a terminal state
(completed/failed/cancelled/superseded) deletes that run's checkpoints
in the same transaction — on both backends. A rejected transition
(stale `from`) leaves them; cleanup of one run never touches another
run's scope. Together with the required TTL, no resumable state
outlives the generation it describes.

## Schema and backends

Migration 2 (forward-only, same planner) adds ONE table,
`cp_review_checkpoints`: the JSONB `checkpoint` plus a projection
(`scope_key` primary key, `run_id`, `job_id`, `attempt`, `seq`,
timestamps) used only for fencing and the expiry sweep — reads and
fence decisions rebuild the record itself. Reads refuse a row whose
record fails the CURRENT validator with a typed
`StateRecordValidationError` (#1561 rule), while for the WRITE fence
any such live row — like an expired one — is replaceable, never
comparable, so a pre-rule row can never block a freshly fenced writer.
No
column is credential/secret-shaped (the DDL scan test enforces that).

`InMemoryControlPlaneStore` (tests/dev) implements the semantics
transactionally by construction; `PostgresControlPlaneStore` runs the
SAME conformance battery against a real PostgreSQL whenever
`PR_REVIEWER_TEST_PG_DSN` is set (CI), and skips — not passes — locally
without a DSN. `exportState` carries checkpoints so the in-memory
restart story round-trips them; `parseStateExport` treats the field as
optional (absent = empty, a present array validates fail-closed with
unique scope keys).

## Testing posture

- `tests-v3/state-checkpoint.test.ts` (always, provider-free): codec
  roundtrip and canonical stability; schema/identity rejection; the
  redaction boundary fed the boundary tokens themselves (#252);
  size/TTL caps; fenced writes and batch atomicity; stale
  lease/generation refusal; scope-forgery refusal (same live lease,
  forged platform/installation/repo/PR/base/config) and unbound-scope
  refusal, in the shared conformance battery that runs on both backends;
  idempotent replay vs divergent replay;
  tenant isolation per scope field; expiry read/purge; terminal cleanup
  across all four terminal states; export/seed round-trip.
- `tests-v3/state-postgres.test.ts`: the same checkpoint scenarios
  against PostgreSQL (DSN-gated), covering fence, expiry, purge,
  terminal clear, replay, and export; the upgrade path is also run
  against a FROZEN verbatim copy of the shipped v1 schema with a
  genuine v1 row (ledger at version 1), asserting the real runner
  applies 2+3 and lands on the exact fresh-install shape, with the
  legacy row loading unbound and refusing checkpoint writes
  fail-closed — production-schema compatibility, not replay-against-
  itself.
- `tests-v3/state-migrations.test.ts`: migration 2's shape plus the
  retained schema secret-scan.

## Out of scope (deliberate)

Resume/retry policy, checkpoint-write scheduling, engine plumbing, and
diagnostics surfaces shipped with #1855 — see
[`review-checkpoint-resume.md`](review-checkpoint-resume.md); cross-head
evidence reuse remains out of scope (#1830). No new model calls, budget
changes, proof gates, or Dispatch/Courier dependencies. The standalone
Action without a store is unchanged, and nothing here is enabled by default.
