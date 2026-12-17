# Exact-head review recovery (#1855)

> **Note.** The v4 cutover removed the engine-side checkpoint-resume wiring (the
> `engine-checkpoint-resume` integration is deleted), so this resume policy
> is a historical record. The #1854 checkpoint store remains as the
> persistence foundation. See [`docs/review-pipeline.md`](../review-pipeline.md).

A controller-mode review that dies mid-investigation can resume from where it
stopped instead of paying for the same file reads again. This page is the
resume policy: what gets persisted at a turn boundary, what a resume may
trust, and how the worker, the daemon, and the #1854 checkpoint store compose
without giving the worker store access. The codec, record shape, write fence,
expiry, and terminal cleanup are specified in
[`review-checkpoint-store.md`](review-checkpoint-store.md); nothing here
repeats them.

The feature is off by default. The standalone GitHub Action never touches
any of it (no store, no envelope, no behavior change), and with the daemon
flag unset the controller behaves exactly as before: no envelope field, no
progress file, no checkpoint table traffic.

## One paragraph of mechanism

The native tool loop records what it has finished reading at every completed
turn boundary. The worker publishes each record to a bounded progress file in
its own run directory. The daemon forwards the file into the control-plane
store under its own live run lease (the #1854 fence refuses anything a live
run could not vouch for). When the attempt fails and the job re-runs, the
daemon hands the captured record to the new attempt through the execution
envelope. The new engine re-reads every recorded file from the repository
and checks every digest before using it. A resume trusts reproduced content,
never persisted prose.

## What is checkpointed, and when

Capture happens at one kind of point: a completed turn boundary — every tool
call the model issued in the round has its result applied and the round's
telemetry is emitted. The budget-stop round counts; an errored round does
not.

The durable ledger holds only finished IMMUTABLE reads: `read_file`,
`git_grep`, `git_blame`, and `repo_contents` at an exact SHA, whose executor
result carries bound (`committed_source`/`sanitized_source`) provenance.
Every other tool — `gh_api`, `web_fetch`, `web_search`, `run_command`,
`read_skill`, `git_log`, failed calls, and any bound read whose exact call
arguments cannot survive the sanitizer round trip — ends or skips its ledger
entry; through the first unrecordable bound read the ledger is a faithful
prefix. A record over the 64 KiB cap sheds its oldest entries first, so the
stored ledger can be the newest suffix of that prefix; replay digest-checks
every entry it receives regardless. Mutable evidence (CI status, PR threads,
issue state, advisories, publication state) is deliberately never cached:
the resumed run re-derives it from the forge exactly like any other attempt,
and the existing exact-head publication gate stays the only publication
guard.

Budgets carry forward. The record names consumed and remaining model calls
and tool calls, and the resumed loop starts with those counters seeded: a
resume inherits the honest remainder, so repeated crashes can never launder
a fresh budget. The carry does not depend on replay reusing a read: even
when the ledger is empty or nothing re-derives, the resumed loop seeds the
consumed counters and can spend at most the stored remaining. A resume that
carries the tool budget already exhausted (the checkpoint's last recorded
boundary was the budget-stop round) takes the ordinary
`tool-call-budget-exhausted` stop at the loop entry instead of paying for one
exploratory request whose every call would then be refused. Wall clock
does NOT carry — every attempt gets its own configured loop envelope, which
is today's retry behavior.

## What a resume may trust

Before replaying anything, the engine re-asserts, fail closed:

- the checkpoint identity matches the current run field-for-field — forge
  scope, EXACT head and base, effective-config fingerprint, engine-schema
  fingerprint (`ENGINE_CHECKPOINT_FINGERPRINT`), and the same job id;
- the record has not expired;
- every recorded read reproduces byte-identically NOW: the loop's own
  read-only executor re-runs the call and the sha256 of the result must
  equal the recorded digest.

Replay stops at the first entry that fails verification and keeps the
verified prefix. Zero verified reads means no replay turn: the attempt
reports `resumed` with `saved_reads: 0` and reason `replay_empty`, carrying
the spend but reusing no evidence. The replayed entries become one
synthesized assistant tool-calls turn in the fresh conversation, with the
same dedup keys, evidence-row receipts, and `call-<n>` bookkeeping a live
round would have produced, so the model that resumes simply continues where
the interrupted one stopped. A checkpoint whose head, base, config, or
engine schema moved cannot be adopted at all — cross-head reuse is
structurally impossible at the store seam and asserted again here.

## Composing with the lease and retry machinery

The worker never opens the control-plane store. The daemon owns the run
lease, so the daemon is the only writer, and the record's identity names the
daemon's lease as the fencing owner (the envelope context carries it; the
worker stamps it and the store's `checkpointWriteFence` accepts only the
live lease it matches). Consequences that fall out of that composition:

- **Crash before the daemon forwards:** the store has nothing newer; the
  retry runs fresh. Losing at most one poll interval of ledger is the cost
  of a store-less worker, and it costs correctness nothing.
- **Crash after forwarding:** the retry resumes from the forwarded record.
- **Terminal transitions purge the store copy** (#1854), so the daemon
  captures the checkpoint into a small in-memory handoff (64 jobs, newest
  wins) BEFORE mirroring any terminal state — on the live settle path and,
  after a daemon restart, by reading the store once per retiring run in the
  reconcile mirror. The next attempt of the same job gets the record in its
  envelope only if it still describes that job's exact scope, config, and
  expiry; otherwise it is discarded. A discarded resume is a fresh review,
  never a poisoned one.
- **A stale worker cannot publish checkpoints:** its records name a run or
  lease that no live run vouches for, and the fence refuses them. The
  forwarder itself treats a progress file that names a foreign execution,
  turns undecodable, or hits a fence conflict as "stop forwarding this run"
  (once, logged) — never "retry until the store believes the lie".
- **Retry scheduling is unchanged.** Only genuinely retryable failures
  requeue, with the queue's existing bounded exponential backoff; no 429
  loops, no indefinite parking, and no new scheduler were added. Checkpoint
  recovery only makes the allowed retry cheaper.

Eligibility is everything the store fence needs to vouch for: a plain,
NON-fork `review` job whose scope is fully bound (head + base SHAs, an
installation id, and a config fingerprint). Fork jobs are carved out
unconditionally — checkpointing is a fork feature flag and stays off for
fork runs whatever the instance switch says. A job without one simply
never gets a checkpoint context.

## Bounded by construction

Record 64 KiB (oldest ledger entries shed before writing, never budgets);
progress file read capped at ~68 KiB before parse; TTL default 6 h, schema
cap 24 h; terminal cleanup + expiry sweep remove state on both backends;
handoff map capped at 64 entries; the forwarder stops permanently per run on
hostile input and after 5 consecutive store failures. Checkpointing is
best-effort at every hop: a failed progress write, a refused forward, or an
unreachable store costs a resume point, never a review.

## Diagnostics

The harness artifact gains one `checkpoint` block when ( and only when ) the
hooks are wired: `outcome` is exactly `resumed`, `fresh`, or `invalidated`;
plus `reason` (the invalidation vocabulary, plus `replay_empty` on a
spend-only resume), `saved_reads` (replayed ledger entries the model does not
re-issue), and `stopped_at` when replay stopped early. One
`native_loop: checkpoint …` log line per attempt says the same
on stdout, and the daemon writes `controller: checkpoint recovery: …`
diagnostics for forwards and stops. APPROVE/INCOMPLETE/UNAVAILABLE verdict
semantics, calls per uninterrupted review, and proof machinery are
untouched: a run without checkpoint wiring produces byte-identical output.

## Enabling it

Controller env `PR_REVIEWER_CHECKPOINTS=1` (the chart's
`controller.checkpoints: true`), which needs nothing beyond the
control-plane PostgreSQL the daemon already requires. Operators can watch
the `checkpoint` artifact block and the daemon diagnostics; roll back by
clearing the flag (in-flight records age out through TTL and terminal
cleanup).

## Testing posture

- `tests-v3/engine-checkpoint-resume.test.ts` (provider-free, real
  executors, temp git repos): the two-attempt acceptance story — scripted
  model reads files, capture records through the hooks, a resumed attempt
  replays the verified reads without re-issuing them, in fewer model
  requests, and produces its verdict; an interrupted attempt (a scripted
  transport failure after completed turns) leaves the checkpoint its retry
  replays; head moved → honest zero-verified cut with the spend still
  carried; an empty ledger (attempt 1 spent only on
  calls that can never be ledger entries) → no replay turn and no fresh
  budget; budgets carry so the resumed loop refuses at the carried total
  and clamps to the stored remaining even when the retry's configured
  envelope is wider; identity mismatch and expiry → `invalidated`; capture
  dispositions (secret-shaped args cut the ledger, unbound tools skip).
- `tests-v3/tools-loop.test.ts`: replay seeds dedup/rows/budgets exactly
  once; a resume carrying a fully-spent tool budget stops at the budget
  without issuing a transport call; the turn-boundary hook fires per
  completed round (including the budget stop), never on the transport-error
  stop, and a throwing consumer cannot break the loop.
- `tests-v3/executor-checkpoint-context.test.ts`: the optional envelope
  context is fail-closed (grammars, path-inside-runDir, nested unknown
  fields, record validation).
- `tests-v3/worker-main.test.ts`: envelope-to-hooks mapping, expiry drop,
  shared-claim modes, and that a failed progress write never fails the run.
- `tests-v3/controller-daemon-checkpoints.test.ts`: forward under the live
  lease, retry envelope carries the resume, terminal purge + restart
  capture-before-terminal, disabled-by-default inertness (a forged progress
  file changes nothing), foreign-identity refusal.
- `tests-v3/deploy-packaging.test.ts`: the chart knob defaults off and
  renders only the accepted ON spelling.
