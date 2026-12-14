# Signoff F+H — Operations & Configuration inventory

Audit base: `main` @ `e4fc0784916bb7f8c415d259df98e175706d3095` (worktree `signoff/audit-operations`).
Scope per `docs/audits/signoff-operations-task.md`. Status: **F complete**; H closed for queue supersession, checkpoint composition, skip/reuse entry points, configuration/test classification, migration consumers, and the controller presence-vs-deployment distinction (§H.1–H.7). Still open: provider-recovery trace, artifact-diagnostics wiring, per-file demonstrated-failures table (§H.8).

## F. Entry-point map

### F.0 Top-level seams (`src/index.ts`)

Single Node entry dispatches on first argv: default `engineMain` (action path), `tangled` (host-neutral runner), `worker` (`workerMain`, final-argv envelope), `controller` (`controllerMain`, #738, `src/index.ts:121–131`), `CI_GATE_SUBMODE` → `ciGateMain()`, specialists-gate mode, and two fixture dumpers. `src/run/action.ts` is the shipped production action entry per AGENTS.

### F.1 CI barrier (wait + required-check enforcement)

- `src/gates/ci-wait.ts` (621 LOC) — `runCiWait` (L342) polls `PlatformReadAdapter.externalChecks` until all external checks final, a failure appears, or deadline. One absolute deadline (`CI_TIMEOUT_SEC`) shared by the head-SHA lookup (`boundedHeadSha`, L604) and every bounded API attempt (`ciAttemptTimeoutMs` from `platform/bounded`). Exit semantics: 0 final/success, 1 timeout-with-`CI_SKIP_ON_TIMEOUT=true`, 2 fatal or timeout-without-skip. Deliberately does **not** react to a newer push mid-wait — comment at L38 explicitly assigns that to the publish-boundary exact-head guard. #1594 emits bounded CI evidence (`renderCiEvidenceOutput`, L227) only on a FINALIZED wait; caps `MAX_EVIDENCE_CHECKS` / `MAX_EVIDENCE_FIELD_LENGTH` / `MAX_EVIDENCE_RAW_JSON_CHARS`.
- `src/gates/workloads.ts`, `src/gates/index.ts` — gate composition; `src/gates/env.ts` (180 LOC) env wiring; `src/gates/specialist-transport.ts` credential-adjacent.
- `src/enforcement/required-check-ci.ts` (618 LOC) + `src/enforcement/required-checks.ts` — `evaluateRequiredCheckCoverage` (L169), `validateDisposition`, `isMergeAffectingRowClass` (L324), artifact projection `requiredCheckCoverageToArtifact` (L330). `src/enforcement/ci-evidence.ts` is a thin (61 LOC) bridge consumed by `disposition/engine-evidence.ts`, `classification/classify.ts`, `engine/review.ts`, `enforcement/{review-obligations,evidence-receipts,completeness}.ts`.
- `src/config/ci-test-jobs.ts` (666 LOC) — required-check job-name configuration.
- Workflow side: `ai-pr-review.yaml` is a single `review` job (`uses: ./`, L280); CI wait runs inside the action process, not as a separate job. **Concurrency**: L33–34 `group: workflow-{pr|ref}[+label-run_id|-comment_n]`, `cancel-in-progress: true` — a new push cancels the in-flight review at the Actions layer; this is the raw material for the H exact-head concurrency plot.

### F.2 Exact-head native publication

- `src/publish/publish.ts` (3223 LOC) — publication-boundary re-check: re-reads current head and at L2033 refuses when `currentHead !== input.headSha` ("A newer push superseded reviewed commit …; not publishing"). Native review submission carries `commit_id` (L1842–1855); `requestedCommit` falls back to handoff `head_sha` (L1886) and `fellBack` is recorded when the probe shows not head-bound (L1896). Prior-published-head read parses `head_sha` from the managed marker (L1569–1621, #1027). `isProvenHeadSha` gate at L2387 before stamping metadata.
- `src/publish/native-write-probe.ts` (123 LOC) — `probePublishedNativeReview` (L87) post-ambiguous-write probe; `headBound` is the forge-reported commit binding only; absent/different sha is UNBOUND, never silently treated as bound (comment L27).
- `src/platform/publish-api.ts` (2119 LOC) — cross-forge publication API. `currentHeadSha` feeds the #451 boundary re-check (L264); `headUnavailable` carries why when a trustworthy current-head source is missing (#588, L259–260); GitHub-family `commit_id` binding and a Gitea-family equivalent probe (~L996); Link-header pagination sanitizes so a hostile `Link` cannot carry the token to another origin (L477–512).
- Supporting: `src/platform/head-ref.ts`, `src/enforcement/citations.ts` (exact-head citation grammar per AGENTS), `src/publish/{disposition,attestation,handoff,obligations,cleanup,inline-findings,sanitize,outputs,bundle}.ts` (bundle = #1425 `review-bundle/v1`).

### F.3 Credentials

- `src/credentials/` (#735 broker, ~1.5k LOC): `vault.ts` (400, opaque references in durable state), `worker-set.ts` (327, run-scoped worker allowlists), `types.ts` (456), `result-channel.ts` (153, run-binding of result channel), `redact.ts` (87), `index.ts` (78). Docs: `docs/architecture/credential-broker.md`.
- Controller startup: `credentialEnvName` (main.ts:255) and `readSecretFile` (main.ts:292) — secrets via named env/file references; any unresolved startup state raises `StartupRefusal` (L307) — fail closed.
- Ingress/auth modules: `src/ingress/github-app-auth.ts` (#729 App JWT + installation tokens), `src/platform/forgejo-auth.ts`, `src/platform/gitlab-auth.ts`.
- Transport invariant holds at `src/transport/` (http 869 LOC + headers/terminal/sse/timing): API keys travel only in provider auth headers; never argv/URL/body/diagnostics (AGENTS normative; no curl/shell transport).
- Main workflow identity: `actions/create-github-app-token` with `BOT_CLIENT_ID`/`BOT_APP_PRIVATE_KEY` (ai-pr-review.yaml L224–228).

### F.4 Fork control

- Routing split: `ai-pr-review.yaml` L55 admits only same-repo PRs (`head.repo.id == github.repository_id`); fork PRs are handled exclusively by `ai-pr-review-fork.yaml` (287 LOC) — privilege separation per `docs/fork-review.md`.
- Gate: separate `gate` job (if at L59) → review job runs only on `needs.gate.outputs.proceed == 'true'` (L97). Nothing in PR content drives the gate (header comment L26).
- Model policy isolation: primary/smart come **only** from `FORK_*` repo vars + `FORK_LITELLM_API_KEY` (scoped LiteLLM virtual key, L202–242); the workflow explicitly refuses to inherit org-level `PRIMARY_*/SMART_*/FALLBACK_*` and fails loudly on a missing pin (L144). Presence precheck loop inside a shell step because `secrets` is unavailable in step `if:` (L123–137).
- `scripts/fork_review_gate.py` (425 LOC): `_is_cross_repository`, `_validated_head_sha`, `_validated_pr_number`, `_associated_prs` (head sha must map back to an associated PR), label check, `_decide` → `proceed/reason/pr_number/head_sha` outputs; `GateError` fail-closed.

### F.5 Controller entry points

- `src/controller/` 9 files, ~8.7k LOC: `main.ts` (CLI/startup: `resolveStartup` L353, `portFromEnv`, config/secret-file reads, `StartupRefusal`, PR-key parsing L750), `daemon.ts` (#1348 production composition, consumes the credentials broker), `publication.ts` (1135) + `publication-envelope.ts` (766), `execution.ts` (#733 executor boundary), `forge-capability.ts`, `run-lifecycle.ts` (170), `snapshot-adapter.ts` (154), `index.ts`.
- Launch chain: `node dist/index.js controller …` → `deploy/images/Dockerfile` → Helm `deploy/charts/pr-reviewer/templates/controller.yaml` (chart in `deploy/charts/`, instance config `src/config/instance-config.ts`, docs `docs/self-hosted-deployment.md`). **Caveat (from project memory, unverified here): the K8s operator path was code-complete but never deployed/published — H classification of self-hosted contracts must not assume deploy usage.**
- Adjacent operator surfaces: `src/admin/`, `src/operator-mcp/`, `src/ingress/`, `src/queue/`, `src/state/` (migrations), `src/executor/`, `src/gateway/` — each has an architecture doc; not individually traced in F.

### F.6 Active configuration and test groups

- Contracts: `contracts/action-v3.yml` → generated `action.yml` + `docs/inputs.md` (generator `scripts/generate-inputs-doc.mjs`, staleness-gated). Grouping file `scripts/docs/input-groups.json`.
- Workflows (16, 4555 LOC total): dogfood `ai-pr-review.yaml` (372) + `ai-pr-review-fork.yaml` (287); CI `ci.yaml` (281); release `release-please.yaml`/`manual-release.yml`; images/chart `publish-images.yaml` (560), `charts.yaml` (1513), `publish-chart.yaml` (328); eval/harvest `eval-harness.yaml` (229), `harvest-human-findings.yaml` (154); self-hosted qualification `self-hosted-qualification.yaml` (108) + `-parity` (75); `v3-runtime-spike.yml` (55, historical spike — H deletion candidate); `codeql.yml`, `label-sync.yaml`, `pages.yaml`.
- Tests: `tests-v3/` 284 files — dominant prefixes: verdict/verdict-contract (5 files), tools-* (harness, loop, executors, coverage, telemetry-partitions), transport(+timing), worker-main, workflow-inputs, tier-profile-temperature, evidence-receipts, required-check-ci, entrypoints, engine. Python `tests/` covers eval/judge/harvest/fork-gate + structural gates.

## H. Resolution pass (queue, checkpoints, reuse, configuration/test inventory)

All refs are at the audit base `e4fc0784`. Classification stance per the program lead (`docs/audits/signoff-program.md` L39): absence of deployment evidence does not make a self-hosted path unused, and authorization/credential controls stay outside the semantic deletion boundary.

### H.1 Exact-head review concurrency integration plot (was H.1 — closed)

Three cooperating layers, split by mode:

1. **Actions layer (GitHub Actions only)** — `ai-pr-review.yaml` L33–34: `group: workflow-{pr|ref}[…]` + `cancel-in-progress: true`; a new push cancels the in-flight review run. This mode holds **no durable queue state** (the queue is controller-mode only), so a cancelled Actions run cannot strand queue records; forge-side residue (labels, comments) is reconciled by the next run, and the layer-3 guard refuses to publish a stale snapshot regardless.
2. **Durable queue layer (#731, controller mode)** — `src/queue/scheduler.ts`: `enqueue` (L242–329) validates the whole job before any mutation; same-`prKey` older `queued` records settle `superseded` with `failureReason: "superseded-by-newer-head"` and `supersededByJobId` stamped (L282–291); `active` records get `cancelRequested` + executor abort (L292–316), while an operator-cancelled record keeps its attribution — supersession is never reported over operator intent (#1772, L300–311). States: active `queued|running|publishing`, terminal `completed|failed|cancelled|superseded` (`src/queue/types.ts` L19–39). Header invariants (L9–21): the supersession gate is checked before EVERY publish attempt AND again after a publish resolves; a late executor resolution whose lease token no longer matches is revoked, never resurrecting a requeued generation; a supersession-aborted generation retires as `superseded`, never requeued; uncertain state fails closed. Publish seam dispositions `published | refused` (terminal, #1792) `| retry` (L71–90); publish is fire-and-forget with `publishInFlight` so a poison publisher cannot starve `tick()` (L23–32). Operator cancel is the queue's own seam (`cancel`, L331+): settles `cancelled` with `cancelled-by-operator`, never `superseded`.
3. **Result-staleness + publication boundary** — `src/jobs/staleness.ts` (#728): `isResultStale` (L26) fails closed when either head is malformed/empty; `resultMatchesJob` (L36) requires the controller to pass a freshly fetched current head (never trusts the worker); `isExpired` (L49) fails closed on a non-finite clock. Publication side per F.2: `publish.ts` L2033 head re-check; `native-write-probe.ts` `headBound` is forge-reported binding only.

Recovery and dedupe: leases (`src/queue/store.ts`: `leaseOwner` field L97/L420, `reconcileRecoveredSnapshot` L631, renewed-lease helper), `controller.recover()` requeues the records the lease-expiry path owns (daemon.ts ~L2121), startup adoption is best-effort and fails closed to the lease-expiry path (daemon.ts L2100–2118), and `ControlPlaneGenerationLedger` (daemon.ts:586) is the durable redelivery dedupe — claim TTL default 7 days (L552, L1760), in-process fast path for hot redeliveries (L583), and a failed enqueue handoff releases the durable claim **awaited** before the error propagates (L2129–2145, `enqueueGeneration` → `controller.enqueue` L2136). Stranded-state answer: controller-mode stranded claims are bounded by the TTL horizon + lease recovery; Actions mode has no durable layer to strand.

### H.2 Configuration / contract classification (was H.2 — closed)

KEEP / DELETE / CONSOLIDATE / REPLACE rows for the candidates flagged in F.6:

| Artifact | Class | Rationale (at `e4fc0784`) |
|---|---|---|
| `.github/workflows/v3-runtime-spike.yml` (55 LOC) | **KEEP** (rename candidate, not delete) | Dispatch-only runner-level probe of `tests/fixtures/v3-runtime/{native,composite}` (both present, incl. `cli-entry.mjs`): the only end-to-end proof of the local-action kebab-case I/O ABI and success/failure finalization files on a real runner. Structural tests (`action-yml.test.ts`, bundle tests) cannot substitute; zero automatic CI cost. |
| `.github/workflows/pages.yaml` (51) | **KEEP** | Active `site/**` (Astro) validate+deploy pipeline; push/PR/dispatch triggers. The presumed overlap with label-sync is refuted — different domains entirely. |
| `.github/workflows/label-sync.yaml` (39) | **KEEP** | Operational sync of `.github/labels.yaml` (the Dispatch/agent label taxonomy AGENTS.md depends on); manual `dry_run` input; push-triggered on the label file only. |
| `.github/workflows/charts.yaml` (1513) | **KEEP** | Structural gate for the committed Helm chart: renders/lints and kubeconform-checks both example postures on PRs touching `deploy/**`. Validates the chart contract regardless of deployment usage. |
| `.github/workflows/publish-chart.yaml` (328) | **KEEP** — not a consolidation candidate | #1708 release-lifecycle publish of the chart to GHCR OCI; PRs run a credential-free validate job; fails closed unless tag/Chart.yaml/manifest agree; #1971 pins the same Helm v4.3.3 as `charts.yaml`. The two workflows have disjoint triggers/lifecycles (PR gate vs release publish) — merging them would couple validation to release credentials. |
| `src/credentials/`, `src/ingress/*-auth.ts`, transport auth | **KEEP (boundary)** | Explicitly outside the semantic deletion boundary per the program lead. |
| Self-hosted cluster (`src/controller`, `src/queue`, `src/state`, `src/executor`, `src/gateway`, `src/admin`, `src/operator-mcp`, `deploy/`, qualification workflows) | **KEEP — deployment-unproven** | See H.6: library/artifact presence verified; deployment evidence absent. Classification must not presume either usage or disuse. |

No other deletion candidates surfaced in this pass; the v2→v3 migration surface has no runtime code to delete (H.5).

### H.3 Skip / reuse entry points (was H.5 — closed)

- **Precheck skip**: `evaluatePrecheck` (`src/precheck/decide.ts` L58) — the only skip is a broad-fingerprint marker match (diff fingerprint + config hash via `buildMarkerFingerprint`/`fingerprintsMatch`, `src/precheck/fingerprint.ts` L609/L631); an empty diff is NOT a skip — it fingerprints as `empty-diff` so later runs can skip (decide.ts L53–70); `forceReview`/`skipIfDiffUnchanged` options; decision vocabulary L34, outputs L110–111.
- **Re-review scope narrowing**: `computeReReviewDelta` (`src/context/rereview-scope.ts` L150), consumed at engine L1491–1562 — prior head usable only after shape validation and inequality (`SHA_SHAPE` review.ts L362); scope/evidence artifacts `re-review-scope` + evidence md/json.
- **Checkpoint resume** (#1855): reuse of completed turns only under exact identity — H.4.
- **Result staleness** (#728): a stale result is never reused or published — H.1 layer 3.
- **Reuse of valid test results**: a harness convention (AGENTS.md VERIFICATION; program lead's one-local-validation-slot rule), not a source surface — correctly classified as process.
- Not reuse surfaces, for the record: the run-scoped inference governor (review.ts L1000–1016) caps concurrency, and the `cacheHitRatio` marker field (review.ts ~L3718) is transport cache telemetry (untraced).

### H.4 Checkpoint / controller composition (#1854/#1855) (was H.6 — closed)

- **Codec** `src/state/checkpoint.ts` (148 LOC): canonical durable encoding re-validated through the one validator (L35–41); decode fails closed — a foreign/oversized/malformed checkpoint decodes to null, the "invalidate and run fresh" signal, never partial adoption (L48–58); the scope key binds platform/installation/repo/PR **and exact head+base** structurally (L66–72), so cross-head reuse is impossible at the store seam; config+engine fingerprint identity is asserted on read (L91–109); sanitization is refuse-don't-rewrite with a producer-side convergent helper (L119–133); write-time expiry rule (L139–148).
- **Store fence** `src/state/store.ts`: `put-checkpoint` fenced by generation/lease — a stale generation can never overwrite or rewind a checkpoint (L144–150); exact-scope read treats missing as absent (L242–247); expiry cleanup deletes records at/before `nowMs` (L247).
- **Resume plan** `src/engine/resume.ts` (376 LOC): `ENGINE_CHECKPOINT_FINGERPRINT` (L39), completed-read capture (L129), loop-turn capture (L205); `planResume` (L287) refuses `foreign_job`, `identity_mismatch`, `expired` (closed vocabulary L274–278) — only an unexpired, exact-identity checkpoint of THIS job resumes; a different attempt of the same job is the intended retry path.
- **Composition chain (controller mode only)**: `PR_REVIEWER_CHECKPOINTS` parsed strictly at controller startup — any value outside the on/off lexical set is refused, not silently disabled (`src/controller/main.ts` L693–707; startup config L344–346; startup report `checkpointRecovery: { enabled: true }` L1724) → daemon composes the `ExecutionCheckpointContext` (daemon.ts L1969–1978; progress-path helpers `src/controller/execution.ts` L76/L125) → the execution envelope carries the checkpoint context (execution.ts L176–184, L276–301) → `src/executor/worker-main.ts` L562–583 composes `ReviewDependencies.checkpoint` ONLY when the envelope carries the context (absent ⇒ no hook) → the engine tool harness consumes it (`src/tools/harness.ts` L3405, L4236–4242, L4458–4459: emits checkpoints, reads the resume record, attaches the result checkpoint). The standalone Action never enables it (dependency doc `src/engine/types.ts`; default off; chart `controller.checkpoints: true`, `docs/self-hosted-deployment.md` L591, `docs/architecture/review-checkpoint-resume.md` L149).

### H.5 Migration consumers (closed)

- **Control-plane migrations (#736, forward-only)**: `ControlPlaneMigration` / `CONTROL_PLANE_MIGRATIONS` / `pendingMigrations` (`src/state/migrations.ts` L28/L171/L187). Consumers: (1) daemon startup step 1 "schema first — work is accepted only after the durable state is proven usable" (`src/controller/daemon.ts` L1810–1812), with `migrate` composed at `src/controller/main.ts` L1432–1436 (production runs `runControlPlaneMigrations(pool)`; an injected control plane skips it and relies on the store-level path); (2) `PostgresControlPlaneStore` runs pending migrations inside ONE transaction (`src/state/postgres.ts` L98–119). Downstream consumers of the migrated schema: the queue-snapshot store (`PostgresQueueSnapshotStore`, main.ts L1438), usage accounting (`src/state/usage.ts`), and the control-plane run mirror. Re-exported at `src/state/index.ts` L89.
- **v2→v3 migration**: documentation-only (`docs/v3-migration.md`); no runtime consumer in `src/` — only comment references (`src/platform/ip-policy.ts` L12, `src/platform/safe-fetch.ts` L29, `src/enforcement/completeness.ts` L16). Nothing to classify as a deletion candidate here.

### H.6 Controller library presence vs deployment evidence (was H.2 caveat — closed)

- **Presence (verified in source)**: `src/controller/` 9 files ~8.7k LOC (F.5), `src/queue/` 2.6k LOC, `src/state/` (postgres/migrations/checkpoint/usage), `src/executor/`, `src/gateway/`, `src/admin/`, `src/operator-mcp/`; deployment artifacts `deploy/{images,charts,admission}` with a complete chart tree (`Chart.yaml`, `templates/`, `examples/`, `values.schema.json`, `THIRD-PARTY-NOTICES`).
- **Release-lifecycle evidence**: git tags stop at **v3.8.0** while `.release-please-manifest.json` reads **3.11.2** — the manifest is ahead of the tag trail, and `publish-chart.yaml`/`publish-images.yaml` are release-triggered, so recent artifact-publication evidence cannot be inferred from tags alone. GHCR state is external to the repo and out of scope (no network in this audit).
- **Qualification harness**: `self-hosted-qualification.yaml` (108) + `-parity` (75) — dispatch-only, operator-supplied model endpoint credentials, fresh ephemeral container, default-branch checkout, fails closed when the harness is absent. It proves the packaging/qualification flow works; it is not production-deployment evidence (was H.8 — folded in here).
- **Deployment evidence**: none in-repo. Project memory (unverified here) holds the K8s operator path code-complete but never deployed/published. **Classification consequence**: the self-hosted cluster stays KEEP as CI-gated, release-bearing infrastructure, while no H conclusion may assume deployed usage — and equally none may declare it dead.

### H.7 Configuration/test inventory deltas (closed)

Test-group inventory stands as F.6 (284 files under `tests-v3/`, 281 `.test.ts` + shared fixtures — recounted at this pass). Gap-relevant groups: queue/checkpoint surfaces are covered by controller/queue/state test files in the same tree; the observation seam added by the parallel CI package (`tests-v3/signoff-ci-observation.test.ts`) is outside this audit's base and not classified here.

### H.8 Remaining open items (evidence gaps)

1. **Provider recovery detail** (was H.3): fallback routing in `src/routing/` + `src/model/` — files identified in F.5-adjacent surfaces, behavior still untraced; bounded pass stopped before it.
2. **Artifact diagnostics wiring** (was H.4): workflow diagnostics/upload-artifact steps (ai-pr-review.yaml L320–367) + #1028 `reconcileReportDiagnostics` (controller main.ts:233) + onboarding preflight — untraced.
3. **Per-file demonstrated-failures table** (was H.7): LOC captured (F.6); failure evidence requires run-history/issue mining outside this read-only repo scope — remains a gap, not an oversight.
4. **Tag-vs-manifest divergence** (v3.8.0 tags vs 3.11.2 manifest): recorded at H.6; resolving it needs release history (external to repo).

Evidence basis: 14 targeted read/grep calls at `e4fc0784` (F pass) + 16 targeted read/grep calls (this H pass: `src/queue/`, `src/jobs/`, `src/state/{checkpoint,migrations,store,postgres}`, `src/controller/{main,daemon,execution}`, `src/engine/{resume,types}`, `src/tools/harness.ts`, `src/executor/worker-main.ts`, `src/precheck/`, workflow inspection, `deploy/` tree, git tags/manifest). No runtime execution, no npm/build/tests/typecheck, no network or forge writes, no commits.
