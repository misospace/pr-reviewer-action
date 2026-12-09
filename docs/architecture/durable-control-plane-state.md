# Durable control-plane state (#736)

Design of `src/state/`: the durable run state, usage accounting, and
publication persistence the self-hosted controller needs, behind a
typed storage interface. Like the event/job (#728), queue (#731),
acquisition (#732), executor (#733), and credential (#735) layers
before it, it is consumed live by the controller daemon (#1348):
`src/controller/main.ts` binds `PostgresControlPlaneStore` and runs
migrations before any work is accepted.

The initial production backend is **PostgreSQL**
(`src/state/postgres.ts`, driver `pg`). A lightweight
`InMemoryControlPlaneStore` (tests/dev) ships beside it and passes the
SAME conformance battery, so a PostgreSQL-only regression cannot hide
behind a missing DSN and an in-memory drift cannot hide behind a skip.
Production scheduling correctness never depends on process memory:
the in-memory backend is for tests/dev only. Driver compatibility:
node-postgres documents support for every PostgreSQL version from 8.x
to the most recent — current `pg` 8.23.1 against the PostgreSQL 19
service container CI provisions (and runs the full conformance battery
against) covers the deployed matrix.

## What is persisted (and what is not)

`src/state/types.ts` is the typed record layer; every field is
required with an explicit sentinel (`""`/`0`/`false`), every validator
returns a REBUILT, FROZEN record (unknown fields dropped), and the
validators are the one definition of a valid record for EVERY backend.

| record | carries |
|---|---|
| `InstallationRecord` | forge installation/profile bindings — non-secret identity/config REFERENCES (`configRef`), never material |
| `AdoptedRepositoryRecord` | adopted repositories (#727): identity triple, adoption epoch, config fingerprint, head fingerprint, enabled |
| `RunRecord` | run state mirroring the #731 lifecycle (same 8 states, same transition table via `canTransition`), executor identity, worker lease/heartbeat, head/config fingerprints, result head SHA, lifecycle timestamps |
| `IdempotencyKeyRecord` | webhook/poll/manual convergence and redelivery protection (binding + expiry) |
| `PublicationRecord` | forge-write state: destination reference, publication id, the REQUIRED durable `resultPayload` (canonical JSON of the normalized review result, bounded at the forge comment cap) so a retry replays the write WITHOUT rerunning the model, retry attempt + bounded 32-entry history |
| `UsageRecord` | normalized usage per (route, role): request counts, input/cache-read/cache-write/output tokens, cost in micros + provenance |
| `InvestigationEvidenceRecord` | (#1871) what an investigation read, per run: source (`tool`/`provider`/`web`/`context`) + its name, repo-relative path, what was read, the exact revision, a sha256 digest of the sanitized content, and the #1015 representation + redaction count. NO content — the digest stands in for it |

**Never persisted** (normative, enforced structurally — a test scans
both the record surfaces and the migration DDL for secret-shaped
columns, and the rebuilt-frozen validators drop any smuggled extra
field): provider/API secrets; complete prompts/corpora; repository
files; model responses beyond the normalized result; worker filesystem
paths that are meaningless after restart. Credentials exist only behind
the #735 broker's opaque references. The `resultPayload` boundary makes
the same invariant hold for CONTENT: it must parse as a JSON object whose
bytes are EXACTLY the canonical encoding of that object (the encoding the
publisher replays), and `validatePublication` refuses — never normalizes —
a payload that is not a fixed point of the producer's own verdict-content
sanitizer (the shared redactor applied exactly as the completion projection
applies it: per-leaf value shapes, key names left alone). Already-sanitized
payloads and reference-shaped values (`${VAR}`) pass unchanged, so the
upstream sanitizer's own output stays publishable; a credential-NAMED JSON
KEY is the render layer's schema contract, not this boundary's. The
canonical-encoding requirement is what makes the content check total: a
JSON parse is lossy for duplicate keys (it keeps the LAST occurrence), so
without it a payload such as `{"x":"ghp_…","x":"ok"}` would parse to a
value with no credential shape while the credential stayed in the persisted
bytes. A credential-SHAPED property NAME (`ghp_…`/`AKIA…`/`sk-…` used as
a key) is refused for the same reason — the verdict-content sanitizer
leaves key names alone, so the fixed-point comparison cannot see it.
Documented bounds: JSON nesting deeper than the redactor's depth cap is
refused even when benign, and encoded (base64/hex) secret echoes are out
of shape-detection scope.

## Cost provenance is never fabricated

A self-hosted/local model with no configured price records its tokens
and requests normally while cost stays explicitly
`costProvenance: "unknown"` / `costMicros: 0` — the validator REJECTS
an `unknown` entry carrying a nonzero cost, so a fabricated figure can
never enter durable state. A caller with a real basis labels it
`provider-reported` or `configured-estimate`; aggregated scopes that
mix sources report `"mixed"` rather than claiming any single
provenance. Usage accounting is durable product state, not raw prompt
retention: aggregation is queryable over counts alone.

## The investigation-evidence ledger (#1871)

`InvestigationEvidenceRecord` says what an investigation read: where the
evidence came from, the path it was about, the revision it was seen at, a
digest of the sanitized bytes, and the #1015 marker saying whether those
bytes were committed source, sanitized source, or untrusted text. The
content itself is never stored.

This child only persists the record. Nothing reads it back to decide
anything, and it is never resume or verdict authority — #1872 surfaces it
later.

Four rules are worth stating because they differ from the checkpoint
next door:

- **Idempotent by id, not fenced by lease.** `evidenceId` is the caller's
  idempotency identity (like `usageId`), so a retry replays instead of
  duplicating. A checkpoint write is fenced against the writer's live run
  lease because a resume will trust it; a provenance ledger entry carries
  no such trust, so it follows the usage precedent.
- **No TTL, and it survives the run.** A checkpoint is dropped the moment
  its run turns terminal — nothing resumable should outlive a generation.
  Evidence is the opposite case: it matters most after the run ended,
  including an interrupted one. Removal is operator-requested
  (`purgeInvestigationEvidence`), by run or by age. A filter that names
  neither selector is refused, so there is no unscoped purge.
- **The path must be repository-relative.** The record claims a repository
  path, so the validator enforces the same grammar the checkout guard and
  the negative-evidence rules use: no absolute path, no drive prefix, no
  backslash, no `.` or `..` segment. A hostile read argument naming
  `/etc/passwd` is refused rather than stored as a repository path.

- **A name is a name.** `sourceId` names a tool, provider, or host, so a
  URL carrying userinfo (`https://user:pass@host`) is refused — that is
  where a credential hides when a field is documented as a host. A record
  with an unpaired surrogate is refused too: the database rewrites it, so
  the row would not be the record that was validated.

The representation and redaction count must agree: `committed_source`
claims zero redactions, `sanitized_source` claims at least one. A record
that breaks that is a contradiction about provenance, so the validator
refuses it instead of picking a side.

## Transactional semantics

Every mutation is a typed `StateMutation` applied through
`apply(batch)` — all mutations of a batch land in one transaction or
the whole batch is rejected (`StateConflictError`) with the store
unchanged:

- **CAS run transitions** (`transition-run`): the UPDATE carries
  `state = $from`; a stale caller — a lost race, a superseded
  generation's late completion — matches zero rows and rolls back.
  The transition TABLE is the queue's own (`canTransition`), so the
  run layer cannot drift from the scheduler's state machine.
- **Idempotency claims**: first claim binds; a redelivery with the
  SAME binding replays as a no-op; a different binding on a live key
  conflicts; an expired key re-claims.
- **Usage idempotency**: entries carry a caller-supplied `usageId`
  (e.g. `<runId>:<seq>`); an identical replay is a no-op, a divergent
  one conflicts — controller restarts and publication retries replay
  their accounting without double-counting.
- **Leases/heartbeats** on runs: a live lease held by another owner
  cannot be stolen; an expired lease is claimable (how a restarted
  controller identifies abandoned workers); a lost lease can never be
  heartbeated back by its previous owner; a TERMINAL transition clears
  the lease and terminal runs accept no heartbeat (a finished run
  holds no worker). Owners are validated with the same rule the
  `leaseOwner` field enforces — an unleaseable owner fails the claim
  instead of half-leasing the run.

The in-memory backend implements this honestly: mutations are staged
against a copy-on-write clone of the tables and committed only when
every precondition held — the race tests exercise real semantics, not
a trivial pass.

## Queue snapshot persistence and compaction

The #731 `QueueStore` seam is synchronous (its shipped backends are
in-memory and local-file). A network database cannot be synchronous,
so the PostgreSQL queue backend lives behind the async
`QueueSnapshotStore` seam (`src/state/queue-snapshot.ts`):
`PostgresQueueSnapshotStore` stores the whole snapshot as one JSONB
row, serializes concurrent savers on the row lock, and loads through
the SAME fail-closed parser (`parseQueueSnapshot`) — a controller
restart never loses queue/run truth, and a snapshot it cannot validate
throws instead of being adopted. Saves are last-committed-wins under
the row lock (the same guarantee class as the atomic-file backend's
whole-snapshot replace); the deployment contract is a single active
controller, so multi-controller split-brain is prevented above this
seam, not papered over in it.

Terminal records used to accumulate in the snapshot until "compaction
lands with #736" — `compactQueueSnapshot` (`src/queue/compaction.ts`)
is that pass: a pure, validated-input pass that drops terminal
records past a retention horizon and a terminal-record cap (oldest
first), protecting only the terminal records whose `prKey` still has a
non-terminal (active) generation — the supersession gate reads only
non-terminal siblings, so dropping settled terminal history cannot
change a publish decision. The durable last-good result lives in the
run/publication layer, not in the queue snapshot. **Coupling to keep
honest:** the queue's jobId coalescing only holds while a generation's
record exists — a compacted-away terminal record means a redelivery of
the same head+config can enqueue as a NEW generation. The controller's
durable dedupe for redeliveries is the control plane's idempotency-key
layer, so a deployment's compaction retention must never be shorter
than its idempotency-key horizon.

**The idempotency-key layer is an acquire/release contract, not a
flag.** A claim carries a BINDING, and the binding is the reservation's
owner: the controller's generation claim binds `review-generation#<token>`
with a fresh token per reservation, so `claim-idempotency` answers the
only question that matters across a restart — *does somebody else own
this key?* A claim whose binding differs from the stored one is refused
(`StateConflictError`), which is what makes a redelivery after a restart
a duplicate instead of a second mint. `release-idempotency` is the
matching release: it frees the key ONLY for the binding the caller owns
(a key bound to different work is refused; an expired key owns nothing
and may be released by anyone; an absent key is a successful no-op), so
a failed enqueue releases the durable claim instead of suppressing the
redelivery until the horizon expires.

## Migrations

`src/state/migrations.ts` embeds the schema as versioned data
(forward-only, contiguous from 1; no down migrations — rollback is a
restore from backup, not reverse-DDL). `runControlPlaneMigrations`
ensures the `cp_schema_migrations` ledger, takes an advisory lock, and
applies pending migrations in ONE transaction: two controllers booting
against an empty database serialize, and the schema either fully
reaches version N or stays put. `pendingMigrations` is the pure
planner and fails closed: an applied version unknown to this build
(database ahead of binary) and a non-prefix applied set (broken
history) both refuse to run.

The PostgreSQL backend stores epoch-ms integers end to end and
converts the driver's string-typed bigints through the validators —
every numeric validator requires a safe integer, so a value beyond
`Number.MAX_SAFE_INTEGER` (which `Number()` would round silently)
fails closed instead of corrupting state. Publication history is the
only nested structure (JSONB, bounded by the validator).

## Lifecycle recovery (with #731)

Recovery composes the two layers: the queue snapshot's
`reconcileRecoveredSnapshot` requeues lease-expired active jobs (and
keeps a `publishing` record holding its durable result on the publish
path so a restart retries the forge write, never the model); the
control plane's run records carry the matching lifecycle timestamps
and executor identity so the restarted controller can account for what
each abandoned attempt did. The battery covers: restart mid-run,
lease expiry, duplicate idempotency key, stale-generation completion,
publication retry from the stored record, cancellation/supersession,
and usage aggregation surviving restart + retry without double
counting.

## Testing posture

- `tests-v3/state-*.test.ts`, `tests-v3/queue-compaction.test.ts` run
  always (in-memory backend + pure layers + migration planner +
  schema/DDL secret scan).
- `tests-v3/state-postgres.test.ts` runs the same conformance battery
  against PostgreSQL whenever `PR_REVIEWER_TEST_PG_DSN` is set (it must
  point at a disposable database — the suite truncates the `cp_`
  tables). The CI `validate-typescript` job provisions a disposable
  PostgreSQL service container and sets the DSN, so the transaction,
  CAS, and race semantics run in CI; without a DSN (plain local runs)
  those tests SKIP — a local convenience, never a pass.

## Out of scope

Wiring any of this into the running action pipeline (it stays a
library until the controller daemon lands), per-record queue rows (the
snapshot row matches the #731 whole-snapshot contract), and
diagnostics storage with retention policy (explicitly deferred by
#736).
