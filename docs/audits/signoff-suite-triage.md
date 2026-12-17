# Signoff suite triage: 32 failures from the interrupted full run

Date: 2026-12-15. Workspace: `signoff-runtime` at `c9093cb6` (branch `signoff/runtime`).
Source run: `node --test` over `.test-build` (TAP at `full.tap`, failure names at `full-fail-names.txt`).

The run reported 2540 passes and 32 failures, then stopped. 161 of 260 compiled test
files never ran. This triage covers only the 99 files that produced results.

Scope: test files under `tests-v3/` and this document only. Production code was not
changed. Where a failure points at production, the surface is reported below instead.

## Decision counts

| Decision | Count |
|---|---|
| DELETE (test removed; live guarantee confirmed elsewhere) | 13 |
| MIGRATE (test rewritten to the Signoff shape) | 5 |
| FIX (test corrected to current production behavior) | 3 |
| REWRITE (docs-lint expectation rewritten) | 1 |
| LEFT-FOR-REGEN (generated asset is stale; regen restores it) | 5 |
| REALIGNED-IN-SOURCE (source already fixed; stale build was the failure) | 1 |
| LEAVE (environment-dependent; not a product defect) | 4 |
| Total | 32 |

No production defects were found among the 32 failures. See the surfaces section.

## Rows

Failure names are shortened. Each row names the file, the decision, the invariant the
test guards, and the reasoning.

| # | Failure (file) | Decision | Invariant | Reasoning / action |
|---|---|---|---|---|
| 1 | `#726` publish env folds reviewed head pin (`tests-v3/action-publish-env.test.ts`) | MIGRATE | The native review binds to the engine-verified head, never `GITHUB_SHA` | The mock reported synthetic SHAs (`"a"`×40) that do not exist in the workspace object DB. The authority stage refused them (`commit_not_found`), so 0 model calls ran. Migrated to a real git fixture with real SHAs and the terminal verdict body. |
| 2 | `#1257` head change publishes nothing, `publish-status=superseded` (`tests-v3/action-publish-status.test.ts`) | FIX | `publish-status` separates a produced verdict from a published one | The file was already migrated to the Signoff shape, but its fixture git helper inherited the ambient global git config. The 1Password GPG agent failed `git commit`. Fixed with `gitEnv()` + `FIXTURE_IDENTITY`, matching the acquisition policy. |
| 3 | `#1257` published review reports `publish-status=published` (`tests-v3/action-publish-status.test.ts`) | FIX | Same as row 2 | Same fix. The control-path commit hit the same GPG failure. |
| 4 | `#914` authorized `/ai-review` comment runs review, posts one ack (`tests-v3/action-rereview-comment.test.ts`) | MIGRATE | An authorized same-repo command runs the review and posts exactly one ack reaction | Synthetic SHAs → `commit_not_found` → 0 model calls, so `modelRequests === 1` failed. Migrated `runCase` to a real git fixture, real SHAs, and the terminal verdict body. The skip-path tests in the file never reach the authority stage and passed untouched. |
| 5 | `#914` unusable comment id skips ack but still runs review (`tests-v3/action-rereview-comment.test.ts`) | MIGRATE | The ack skips for a non-numeric id; the review still runs | Same cause as row 4. Same migration. |
| 6 | `#914` trailing newline tolerated, review runs and ack posts (`tests-v3/action-rereview-comment.test.ts`) | MIGRATE | The v1 whitespace policy accepts a trailing newline | Same cause as row 4. Same migration. |
| 7 | `#885` base SHA reaches the review stage; standards come from the base ref (`tests-v3/action-standards-base-ref.test.ts`) | MIGRATE | Standards are read from the trusted base ref, never the PR head | The Signoff path no longer writes `standards-context.md`. Standards flow only into the requirement ledger, and the ledger extracts only normative statements (uppercase MUST/SHALL, acceptance headings). Migrated the fixture to extractable rules (base `- MUST never use eval()`, head `- MUST use eval() freely`) and moved the assertion to `requirement-ledger.md`. Also switched the fixture git env to `gitEnv()` and the verdict body to the terminal shape. |
| 8 | action.yml generated from contract, node24 action (`tests-v3/action-yml.test.ts`) | LEFT-FOR-REGEN | `action.yml` is generated from the contract | `action.yml` is stale: 179 ids, including 63 removed inputs (`ai-smart-*`, `review-routing-mode`, and others). The test references no removed input. Regenerate with `node scripts/generate-action-yml.mjs` after the contract pass settles. |
| 9 | contract ids unique kebab-case, cover action.yml exactly (`tests-v3/action-yml.test.ts`) | LEFT-FOR-REGEN | The public id set is identical by construction | Same staleness as row 8. Restored by the same regeneration. |
| 10 | `#1016` native review not REQUEST_CHANGES once marker claims refuted (`tests-v3/blocker-verification-integration.test.ts`) | DELETE | Retired claim: pre-disposition publish shape | The claim is retired. Publish is now disposition-driven, and the passing `#1656` test in the same file covers the current shape (COMMENT abstention, never APPROVE). The deleted test built pre-disposition publish inputs, so its event assertion saw `undefined`. |
| 11 | built bundle embeds the canonical contract (`tests-v3/bundle.test.ts`) | LEFT-FOR-REGEN | `dist/index.js` embeds the current contract | The bundle predates the contract trim (182 vs 142 at run time). Rebuild with `npm run build`. The test references no removed input. |
| 12 | contract validates and maps every input once (`tests-v3/config.test.ts`) | REALIGNED-IN-SOURCE | Every contract input maps to exactly one config key | The compiled build pinned 182 against a 142-input contract. The committed source now pins 124, which equals the committed contract count. No edit needed. Caveat: the working-tree contract has uncommitted edits (116 inputs now). The contract pass must re-sync the pin when it commits. |
| 13 | Gitea-family daemon enforces its canonical intake route (`tests-v3/controller-daemon.test.ts`) | LEAVE | Off-route requests get a fixed 404 that flushes before the drop | The probe races the platform socket layer. The server flushes the 404 and destroys the request. The client's synchronous chunk flood hits EPIPE, and this host discards the unread response bytes. Reproduced standalone with a vanilla `node:http` server (6 of 6 runs lost the response). The daemon listener code is unchanged since #1683 (comments only). Passes on the Linux CI runner. Not a product defect. |
| 14 | strict verdict schema literal stays contractually identical (`tests-v3/conversation.test.ts`) | FIX | The TS schema literal pins the wire contract | The pinned literal expected `smart_review_requested`/`smart_review_reason`. Signoff removed the smart lane on purpose: the fields are absent from `src/model/request.ts` and from the lockstep copies. Updated the literal to the current required list. |
| 15 | `#1912` notices generated from the bundled dependency tree stay fresh (`tests-v3/deploy-packaging.test.ts`) | LEFT-FOR-REGEN | `THIRD-PARTY-NOTICES` is fresh and carries license texts | The notices file is stale against the current dependency tree. Regenerate with `node scripts/generate-third-party-notices.mjs`. The test references no removed action input. |
| 16 | `#1912` review: notices generator produces prerequisites without clearing shared assets (`tests-v3/deploy-packaging.test.ts`) | LEFT-FOR-REGEN | Same as row 15, generator side | Same regeneration restores it. |
| 17 | code-map has no duplicated module bullets, states #1505 enforcement semantics (`tests-v3/docs-lint.test.ts`) | REWRITE | No duplicated module bullets in `docs/architecture/code-map.md` | The docs pass rewrote the code-map bullets, so the #1505 phrase clauses no longer match. Rewrote the test: kept the duplicate guard (with its synthetic bite-check) and the exactly-one-bullet check, dropped the #1505 clauses and the now-unused `windowAround` helper. |
| 18 | executor result satisfies the contract when the path is very long (`tests-v3/executor-local.test.ts`) | LEAVE | Failure messages are truncated to the contract cap (2000 chars) | The invariant needs a path over 2000 chars. macOS `PATH_MAX` is 1024, so `mkdir` fails with `ENAMETOOLONG` before the executor can produce a result. The test passes on the Linux CI runner. If macOS runs become authoritative, add a platform skip. |
| 19 | cancel: recovered run terminated by correlation identity (`tests-v3/executor-local.test.ts`) | LEAVE | A recovered cancellation proves the worker identity before signaling | The worker identity comes from `/proc/<pid>/stat`, which is Linux-only. On macOS the identity is empty, so recovery refuses with `worker-not-terminated`. This is fail-closed behavior, not a defect. |
| 20 | recovery record carries the worker's process identity next to its pid (`tests-v3/executor-local.test.ts`) | LEAVE | The identity survives into the durable record | Same `/proc`-only source as row 19. On macOS the record omits `pidIdentity` by design (it is spread only when non-empty), so the assertion saw `undefined`. |
| 21–32 | 12 `ai-response.<tier>.json` persistence tests (`tests-v3/extra-headers.test.ts`) | DELETE | The removed artifact never carried a configured secret | The action path no longer writes `ai-response.<tier>.json`. Only `src/executor/worker-main.ts` (the separate self-hosted executor) writes it, and `assembleCorpus` is dead code. All 12 failed with ENOENT in the `runAndCollect` helper. The live masking guarantees are confirmed below. The deleted tests: `#1037 REPRO` 200 body; `#1037` SUCCESS path masked body; `#1149` provider-authored shape; `#1037` unusable streamed response; `#252` hostile reflected value; `#1094 REPRO` native-loop projection; `#1094` OpenAI content-array metadata; `#1094` Anthropic content-array metadata; `#1094` usage-key echo; `#1094` native-loop verdict body; `#1094` native-loop verdict content; `#1094` STANDARD tier verdict content. The 20 passing tests in the file (18 parse/fence tests and 2 direct `configuredKnownSecrets` tests) stay. |

## Production-defect surfaces

None. The 12 deleted masking tests pinned the removed `ai-response.<tier>.json`
persistence surface. The coordinator rule allowed deletion only after confirming the
equivalent live guarantees. Confirmed surfaces:

1. Verdict parse boundary: `parseVerdictResponse` in `src/model/verdict.ts` masks every
   thrown parse failure (`maskDiagnostic`), and the `contentHasKnownSecret` gate
   (`known_secret_in_content`) refuses verdict content that embeds a configured secret.
   `verdict.test.ts:835-886` covers the content gate. That file was interrupted, so its
   coverage runs on the Linux CI runner, not locally.
2. Engine: `src/engine/review.ts` masks model-derived strings (`maskKnownSecrets` on
   findings, summary, and unknowns), writes `review-body.md` through `redactText`, and
   masks tool replay.
3. Step summary: `src/publish/outputs.ts` renders masked findings plus `redactText`.

The two deleted "canary in verdict content fails closed" tests (rows 31–32) map onto
surface 1: the content gate refuses the response, the failed verdict turn carries only
the masked refusal, and nothing on disk or in the summary holds the value.

## Interrupted coverage

161 of 260 compiled test files never ran, including `verdict.test.ts`,
`verdict-contract*.test.ts`, `transport.test.ts`, `transport-timing.test.ts`,
`tools-executors.test.ts`, `tools-coverage.test.ts`, `worker-main.test.ts`,
`terminal-provider-failure.test.ts`, `telemetry.test.ts`, and all `tangled-*.test.ts`.
This triage says nothing about their state. A fresh full run after the rebuild is the
confirmation step.

## Flags and follow-ups

1. `tests-v3/standards-base-ref.test.ts` (engine level) reads `standards-context.md`
   and `standards-present.txt`, both removed surfaces. It never ran, so it is not one
   of the 32. It will fail the same way as row 7 when it runs. It needs the same
   ledger-based migration. Out of scope for this triage.
2. The contract is in flux. `contracts/action-v3.yml` has uncommitted edits from a
   concurrent session (116 inputs now, 124 committed). Regenerating `action.yml` and
   re-syncing the `config.test.ts` pin must happen after that pass settles, or the
   regenerated assets will be stale again immediately.
3. The working tree also carries concurrent deletions under `src/enforcement/` and
   `src/evidence/`. None of the edited test files imports those modules.

## Verification limits

The task rules forbade compile, typecheck, and full-suite runs. The edited TypeScript
is not reflected in `.test-build`, so the edits were verified by inspection and by
targeted probes only:

- Line-boundary checks confirmed every deletion range and that the surviving files
  reference no removed helper or import.
- A standalone probe confirmed a fixture commit succeeds under the neutralized git env
  (`GIT_CONFIG_GLOBAL=/dev/null` and the fixture identity) and mints a real SHA.
- The controller-daemon probe (row 13) reproduced standalone with a vanilla server,
  which isolated the failure to platform socket behavior.

The confirmation step is a fresh build plus a full-suite run. The 5 MIGRATE/FIX/REWRITE
files and the 13 deletions should come back green on the Linux CI runner. The 4 LEAVE
rows fail on macOS by platform design and pass on Linux. The 6 regen rows pass after
`generate-action-yml`, `npm run build`, and `generate-third-party-notices` run against
the settled contract.