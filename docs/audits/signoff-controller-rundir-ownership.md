# Audit: run-directory ownership on the self-hosted controller path

Date: 2026-12-14. Scope: `src/controller/`, `src/executor/`, `src/acquisition/`, plus the
queue scheduler and the engine/publication reads it depends on. Read-only audit; the
in-flight worker edits under `src/engine/` and `src/run/` were excluded (the stale-artifact
clear cited below was verified present on HEAD, not only in the working tree).

Question: can two executions, or an execution and a publication, consume the same
`final-disposition.json` (or `pr.diff`, `pr-files.json`) in one run directory?

## Verdict: EXCLUSIVE

On the supported single-controller path, a run directory is created and consumed by exactly
one execution, and publication can only read the directory that the queue record's own
identity re-derives. One deployment-level residual is stated at the end (inferred, not a
tracked-path defect).

## 1. Execution identity

- `jobId` is minted per generation at intake and matches `EXECUTION_ID_RE`
  (`src/executor/types.ts:48`: `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$` — no `/`, so no path
  traversal; scheduler comment "jobIds are hashes", `src/queue/scheduler.ts:919-920`).
- The queue record's `attempt` is incremented at every dispatch:
  `src/queue/scheduler.ts:859` (`attempt: record.attempt + 1`), and the incremented `running`
  record is the one handed to the executor (`scheduler.ts:866`). The request builder reads
  exactly that value (`src/controller/execution.ts:227`).
- `runId = ${jobId}-a${attempt}` (`execution.ts:133-135`); run directory
  `executionRunDir = <runsRoot>/<jobId>/<attempt>` with absolute-root + grammar + lexical
  escape checks (`execution.ts:94-108`). The runId is injectively re-parseable to
  `(jobId, attempt)` because the tail after the split must be an integer (inferred from the
  grammar; every consumer compares recomputed `executionRunId(jobId, attempt)`, never parses).
- `runDir`/`requestPath`/`resultPath` are stamped into the durable request envelope
  (`execution.ts:234-236, 297-299`) and validated (`execution.ts:305` →
  `validateExecutionRequest`: envelope paths must be lexically inside `runDir`,
  `src/executor/types.ts:1134-1149`).
- The worker runs the engine with `runDir: request.runDir`
  (`src/executor/worker-main.ts:581`), so the engine writes `final-disposition.json`
  (incl. `reviewedHeadSha`), `pr.diff`, and `pr-files.json` INTO that executor run directory
  (`src/engine/review.ts:1997, 991, 1037`). The publication artifact `ai-output.json` is
  likewise named inside it (`worker-main.ts:108, 336`).
- The acquired workspace is a separate directory, `<workspacesRoot>/<randomUUID()>`
  (`src/acquisition/workspace.ts:221-222`, root created `0o700` at `:317-323`) — never
  shared between executions.

## 2. Directory allocation

- `runsRoot` is created once by the daemon, controller-owned, `mode 0o700`
  (`src/controller/daemon.ts:1808`).
- The per-attempt run dir is created by the executor at launch:
  `mkdir(runDir, { recursive: true })` (`src/executor/local.ts:452`;
  `src/executor/kubernetes.ts:1026`), followed by on-disk containment proofs
  `ensureContained`/`proveContained` before ANY write or launch — one-component-at-a-time
  parent creation, symlinked/non-regular/hard-linked targets refused, unprovable path =
  `launch_refused` with nothing written (`local.ts:456-476`;
  `src/executor/paths.ts:128-180, 239-258`).
- Modes: single-uid default files `0o600`/dirs `0o700`; the Kubernetes shared claim uses
  group-exchange `0o640` files / `0o2770` setgid dirs applied by explicit `chmod`
  (`paths.ts:46-56, 195-202`; `kubernetes.ts:1027-1033, 1055`).
- The directory NAME is deterministic (`jobId/attempt`), not random — it must be, because the
  durable publisher re-derives it after restart (`execution.ts:16-22`). Uniqueness is not
  provided by the name's entropy but by the queue: no dispatch ever re-issues a
  `(jobId, attempt)` pair (§3–4), so the deterministic name is never reused by a second
  execution.

## 3. Retry behaviour

- Lease expiry requeues with the attempt UNCHANGED because the abandoned attempt was already
  counted at dispatch (`src/queue/store.ts:595-600`; `scheduler.ts:702-728`); the NEXT
  dispatch therefore takes attempt+1 (`scheduler.ts:859`) — a fresh directory.
- Failed-outcome retry requeues with backoff (`scheduler.ts:952-966`); again the next
  dispatch is attempt+1. Supersession retires the generation terminally
  (`scheduler.ts:707-716, 793-802`) and a newer head is a NEW jobId, hence a different
  directory tree.
- Recovery never re-runs an attempt in place: startup reconciliation runs BEFORE
  `recover()` and only settles/cancels/adopts — `resolveRecovered` feeds a settled result
  without dispatch (`scheduler.ts:457-486`; `daemon.ts:2035-2119`), `adoptRecovered` keeps a
  provably-alive worker's lease so the queue cannot make it dispatchable
  (`scheduler.ts:488-518`; `daemon.ts:2097-2111`), and only records no live worker was proven
  for fall through to lease expiry → attempt+1 (`daemon.ts:2121-2123`).
- Stale records: a failed attempt's `final-disposition.json` survives in ITS OWN directory,
  but no later consumer reads it. The periodic mirror marks every retired attempt's run
  terminal, `attempt-abandoned` (`daemon.ts:829-877`); publication always reads
  `record.attempt` (`publication.ts:384, 445, 510, 653`), which is the attempt that settled
  the result, never an earlier one. There is no transition that returns a `publishing`
  record to `queued` (`scheduler.ts:689-691, 747-749, 777-778`), so no new execution is ever
  dispatched into a directory a publication is reading.
- Engine backstop: even a reused directory cannot carry authority forward — the engine
  removes `final-disposition.json`, `pr.diff`, `pr-files.json`, `finding-outcomes.json` at
  run start before admission or any model call ("a reused run dir must not carry the
  PREVIOUS run's authority", `src/engine/review.ts:810-817`, verified on HEAD, independent
  of the in-flight worker edits).

## 4. Concurrent execution

- One active attempt per generation, period: `dispatchEligible` skips any prKey with an
  active record (`scheduler.ts:838-848`, `hasActiveFor` `scheduler.ts:644-659`), and only one
  dispatch per prKey per pass (`dispatchedPrKeys`).
- Two generations of the same PR/head coexist only as superseded-oldest: different jobIds →
  different trees; the supersession gate is re-checked before every publish so a retired
  generation never publishes (`scheduler.ts:783-803, 1011-1013, 1267`).
- Same `runId` twice on one executor: refused synchronously before the first await
  (`local.ts:405-409, 410-432`; `kubernetes.ts:904`). Across controller processes, the
  Kubernetes backend is still safe: the Job name is the runId's sha256 (`prv-…`,
  `kubernetes.ts:244-252`) — "two controller attempts of one RUN collide on purpose — the
  create conflict is how duplicate launches are prevented"; the loser adopts the existing
  Job (`kubernetes.ts:14-17, 1189-1202`).
- Cross-run result confusion is refused even if bytes appeared: `readWorkerResultFile`
  correlation-checks `runId`/`jobId` FIRST (`src/executor/result-file.ts:46-79`,
  `stale_result`); the local recovery record's foreign identity is likewise never collected
  (`local.ts:808-815`).

## 5. Publication ownership

Publication takes its coordinates ONLY from the durable queue record — nothing the worker
returns can redirect it:

- `jobId = record.job.jobId` and directory/attempt re-derived via `executionRunDir`
  (`src/controller/publication.ts:805, 384-385, 445-446, 510`).
- `result.json` envelope: containment-proven, no-follow, bounded read; validated by the
  executor's own contract; `runId` must equal `executionRunId(jobId, attempt)` and `jobId`
  must match (`publication.ts:379-422`, esp. 415-417); status must be `completed` (418-420);
  `resultHeadSha` must equal the queue record's durable head (671-673).
- `request.json` envelope: same treatment, and its `jobId`/`runId` must match the record
  (`publication.ts:436-485`, esp. 481-483); a missing request file with a readable result is
  a TERMINAL refusal (`:452-461`).
- The review artifact path comes from the validated envelope and must be lexically inside
  `runDir` (`validateExecutionResult` `opts.runDir`, `src/executor/types.ts:1282-1294`),
  then proven contained on disk and read no-follow/bounded (`publication.ts:500-522`).
- `final-disposition.json` and `pr.diff` are read from that same `runDir` through the
  containment reader (path-prefix + `O_NOFOLLOW` + same-fd size bound,
  `src/controller/publication-envelope.ts:154-211`; disposition read
  `src/run/entrypoints.ts:738-753` via `composePublicationEnvelope`
  `publication-envelope.ts:246-253, 301, 354`), and the composed envelope is persisted, so
  replay never re-reads the directory (`publication-envelope.ts:11-17`).
- Forge-side freshness is gated separately against the current head
  (`gateJobPublication`, `publication.ts:1025-1053`).

So publication of generation `jobId`/attempt `N` can read only
`<runsRoot>/<jobId>/<N>`, and the only execution that ever writes that directory is the one
whose envelope carries `runId = jobId-aN` — a foreign execution's records in that directory
are refused (`stale_result` / "belongs to another run"), and a foreign execution cannot
legally obtain that `(jobId, attempt)` at all (§3–4).

## Residual (inferred, deployment-level — not a defect in the traced path)

`JsonFileQueueStore` (`daemon.ts:1815-1825`) has no cross-process lock, and the Helm chart
defines no `replicas` key or strategy pin (`deploy/charts/pr-reviewer/` — none found). TWO
actively dispatching controller processes sharing one `durableStateDir` + `runsRoot` could
each increment the same record to the same attempt+1 in their private in-memory schedulers
and both launch LOCAL workers into the same directory; nothing in `LocalExecutor` guards
cross-process (its `runs` map is in-memory, `local.ts:376`). The Kubernetes backend is
immune by the deterministic Job-name collision (`kubernetes.ts:244-252`). I mark this
INFERRED: no code path declares multi-daemon support, the queue lease is designed as the
mutual-exclusion mechanism for crashes (not split-brain), and the chart defaults to one
replica — but the single-controller assumption is nowhere enforced in code. If enforcement
were wanted, the smallest fix reusing existing identity is a per-`runsRoot` single-writer
convention already expressible by the existing local executor refusing a pre-existing run
directory (`O_EXCL`-style mkdir at `local.ts:452` instead of `recursive: true`); nothing in
the tracked path requires it.
