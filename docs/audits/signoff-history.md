# Signoff G — review-reliability history audit

Audit of the review-reliability failure history recorded in issues #1563 and #1636 and in PRs #1553, #1559, #1792 (fixed by #1876), #1915, #1935, #1949, #1965 (fix PR #1966, open), #1976 and #1979.

Baseline: `main` at `e4fc0784` (2026-12-13). Method: read-only GitHub queries (issue/PR bodies, #1563 comment log) plus local source spot-checks in this worktree. No tests, builds, or live inference were run for this audit. Claims below that come from the #1563 log or PR bodies are attributed to those sources. This document owns no runtime behavior.

The term "Signoff G" does not appear in any repository document. The scope of this audit comes from the task file `docs/audits/signoff-history-task.md` only.

## 1. False approval (semantic miss and materiality underweighting)

Symptoms observed in organic traffic, from the #1563 log:

- 2026-11-21: courier#882 @ `e0cdc972`, dispatch#1688 @ `ec10cc8`, and courier#879 @ `9cec7d2` each received native APPROVE. Independent reviews returned REQUEST_CHANGES for linked-issue scope authority, lifecycle and browser trust boundaries, and credential capability respectively. (#1563 comment 2026-11-21T19:32:10Z.)
- musebridge#260 @ `4144f64` (2026-11-21): the reviewer found the unbounded error-body buffering defect, rated it info, and approved anyway. A second pass at the same head lost the finding entirely. (#1563 comment 2026-11-21T20:32:29Z.)
- Issue #1636 records three earlier shapes: #1586 (native APPROVE missed adoption defaults), #1612 (prose said approve while the ledger kept a major and native was REQUEST_CHANGES), #1623 (prose claimed five checks investigated, the obligation fold credited 0/5).
- 2026-12-08 sweep: dispatch#1792 (an issue-level one-shot demotion stranded sibling ESCALATED rows, rated minor) and dispatch#1796 (token-only URL userinfo not masked) were candidate false approvals. The 2026-12-07 backfill adds courier#1003 and dispatch#1778 as candidate false approvals with materiality underweighting.

Fix and state on main:

- Issue #1974 ("Prioritize acceptance-contract falsification and unresolved prior findings before approval") drove PR #1976, merged 2026-12-11. It adds bounded investigation leads from resolved threads and requires acceptance-criteria falsification before approval. The shipped prompt (checked in `scripts/default_system_prompt.txt`) carries the merge-contract order: linked acceptance criteria first, then stated purpose, then security and lifecycle invariants, then author non-goals.
- Issue #1973 drove PR #1979, merged 2026-12-12 (commit `7a12cd75`). It ties disposition to the reviewer's own verdict provenance, so a demoted unverified blocking claim under the reviewer's own approve stays advisory instead of forcing INCOMPLETE, and proven defects still outrank all uncertainty.
- The single-final-state contract from #1636 section D landed earlier through #1664 (the #1656 ledger row in #1636).

Smallest preventive invariant: the native approval comes only from the post-validation final disposition, never from the model verdict directly, and a discovered defect must be mapped to merge materiality from demonstrated consequence before it can be filed as info.

Provider-free regression: `tests-v3/tools-harness.test.ts` production-assembly regression for the resolved-but-unfixed shape plus controls, `tests-v3/review-threads.test.ts` for lead selection (PR #1976 body), and the `verdict-abstention.test.ts` fold-path controls (PR #1979 body). Not rerun for this audit.

## 2. Unnecessary INCOMPLETE (machinery-created partials)

Symptoms observed in organic traffic, from the #1563 log:

- #1720 @ `e059b3a` (2026-11-18): model approved, native COMMENT after two tool calls, because one material requirement unknown carried no reason.
- #1721 (Renovate Astro bump, same day): 40 tool calls, fold read 5 obligations with 0 satisfied, while the prose claimed the checks were examined. This reproduced the #1623 shape.
- home-ops#12375 @ `bb3adf0` (2026-11-21): a one-line OCI Helm chart bump. The fallback review established publisher, delta, rendered impact, tests, and advisory state, yet the fold withheld approval on `receipt-absent=3`. The log classifies this as a chart variant of #1763, not a semantic miss.
- courier#878 @ `163fd5c` (2026-11-22): two historical bot-major threads stayed physically open, the model omitted auxiliary dispositions, enforcement turned each omission into `unreassessed`, and the final state became INCOMPLETE. Caveat: the observer posted a correction to this classification the same night. This audit does not use courier#878 as a clean control. Issue #1777 tracked the bounded fix.
- #1660 re-groom (2026-11-15, in #1636): PR #1676 head `2af000c` had two native COMMENT reviews with model approve and required checks complete. Thread bookkeeping alone did not explain them.
- 2026-11-27 license review: a reviewer-declared unknown withheld the review. The log calls it an apparent materiality or applicability regression in the new #1835 declaration route, with run artifacts unavailable, so the exact trigger stays unknown.
- PR #1949 dogfood review (2026-12-07): native COMMENT/INCOMPLETE with model approve, zero unresolved rows, and a declared unknown that was an unidentified grep match. The log classifies it as "unnecessary INCOMPLETE / materiality misclassification". This observation is part of the evidence that drove #1973.
- courier#1011 (2026-12-08): partial via reviewer-declared material unknown. The independent review found substantive defects, so the withhold was arguably right, but the unknown alone was not the reason.

Fix and state on main:

- The #1656–#1659 and #1660 contract work merged per the #1636 ledger (PRs #1664, #1665, #1666, #1669).
- PR #1979 (merged 2026-12-12) is the decisive fix for this class. It reserves `incomplete` for genuine inability to judge the PR as a whole. Declared questions ride an advisory `reviewer_declared_unknown` projection instead of a review-wide veto. Only merge-critical questions stay material, and a declared merge-critical question still commits the verdict to incomplete. The fail-closed sentinel `MATERIAL_UNKNOWNS_UNUSABLE` stays material. The merged prompt text was checked in this worktree.
- PR #1949 (merged 2026-12-07) compressed the core system prompt and made superseded-discussion labeling consistent, which reduces the prompt-bloat pressure behind some over-cautious declarations.

Smallest preventive invariant: emit INCOMPLETE only when a merge-critical unresolved question prevents a defensible whole-review judgment, and keep ordinary uncertainty in the review's Unknowns section as advisory prose.

Provider-free regression: `verdict-abstention.test.ts` walks parse → artifact → `buildDispositionEvidence` → `computeFinalDisposition` → publish for adequate review with caveat, budget stop, prose-only uncertainty, genuine inability, and the #1636/#1835/#1859 controls (PR #1979 body). The three declaration surfaces are byte-pinned in `prompt-assembly.test.ts`. Not rerun for this audit.

## 3. Genuine unavailability (provider and execution failure)

Symptoms observed in organic traffic, from the #1563 log:

- PR #1567 (2026-11-09): the primary MiniMax-M3.1-Flash tool loop got HTTP 429 from LiteLLM, upstream message "The Token Plan usage limit been reached". The loop stopped with `request-error`, zero tool calls, zero tool rounds. The verdict retry exhausted transport failures. Fallback `glm-5.3-flash` completed an advisory review. The log classifies this as provider quota exhaustion plus degraded fallback, not a validator defect.
- courier#1004 @ `e7bc4a1d` and dispatch#1779 @ `001ebb60` (2026-12-06, same minute): COMMENT/partial with NO VERDICT, 0/0 calls, `request-error`, `degraded_gate_bypass=true`, fallback model failed. The log notes the two may share one provider incident.
- PR #1935 head `951e5299` (2026-12-07): Saffron published REVIEW UNAVAILABLE. Specialist and primary investigation hit terminal 429 `quota_exhausted`. The fallback qwen3.8-flash-next streaming call timed out at 180s with first content at 46.8s. The non-stream retry got HTTP 500 connection error. The standard corpus-only fallback then succeeded with zero tool calls. The log classifies the refusal to certify as justified: this is provider and execution unavailability, not a semantic disagreement and not an unnecessary INCOMPLETE. (#1563 comment 2026-12-07.)

Fix and state on main:

- There is no single fix PR for this class. The handling rules live in the disposition contract: #1636 requires "review/provider failure becomes UNAVAILABLE or a real fallback review, not a fabricated blocker", and #1598/#1305 carry the availability-recovery work. The 2026-11-12 reliability audit records that the evidence-loop failover (#1585/#1598) closed the #1563 root cause, because fallback now runs the same evidence loop on the same budget instead of failing over the verdict alone.
- PR #1979 keeps the fail-closed side: an unusable execution stays a material unknown, degraded no-evidence output publishes as unavailable, and a degraded review never certifies approval.
- The degraded route stays labeled (`degraded_gate_bypass=true` in the published metadata above).

Smallest preventive invariant: provider death never masquerades as a code defect, and a degraded review with no acquired evidence never certifies approval.

Provider-free regression: the #1979 controls cover "unusable execution" and "degraded no-evidence unavailable" through the real production fold path (PR #1979 body). Live quota behavior is not testable provider-free. The telemetry separation between eligible fully-serviced reviews and quota-starved reviews is tracked as measurement work (#1801, #1602) and stayed open at this baseline.

## 4. Missing source (dependency and upstream evidence)

Symptoms observed in organic traffic and issues:

- #1721 and the #1763 family: dependency-evidence receipts came back absent because npm registry access was restricted and CI job names did not match the trusted identities. Issue #1636 records the job-name mismatch and the npm allowlist restriction as confirmed causes.
- Issue #1909 (astro 7.4.13 → 7.4.14): npm dependency identity derived from PR-head diff hunk pairing misattributed scope, which PR #1915 replaced.
- dispatch#1776 (2026-12-05): the advisory API was unavailable, so the review correctly declined to certify the advisory check. dispatch#1795 (2026-12-08): exact tarball and advisory verification was never established for a Renovate bump. The log explicitly says: do not call this a proven validator defect.
- The 2026-11-27 license review involved refetching canonical license text to reconfirm the historical #712 incident. Run artifacts were unavailable, so the exact declaration trigger stayed unknown.

Fix and state on main:

- PR #1915 (merged 2026-12-02): npm dependency identity now comes from bounded exact merge-base/head snapshot comparison. It uses argv-only git reads in the reviewed workspace, no PR-revision checkout, a unique merge base, a per-`resolutionPath` inventory, and fails closed on any unprovable state. Missing snapshots, malformed lockfiles, mixed package managers, conflicting facts, and refused diff parses yield closed-scope full objective rows, never an empty inventory and never a silent skip. Known fail-closed limitations (workspace-linked direct deps, multi-lockfile PRs, `workspace:` specifiers, manifest-constraint-only edits) are documented as always-non-blocking unresolved rows.
- Issue #1821 (default npm registry access and exact published-version delta acquisition without Git tags) landed per the #1636 "Organic #1819 follow-up" section.

Smallest preventive invariant: dependency identity comes only from a bounded exact merge-base/head snapshot comparison, and any unprovable state fails closed with full objective rows.

Provider-free regression: fixtures pin the exact #1909 and musebridge#295 base/head revisions (PR #1915 body). Not rerun for this audit.

## 5. Mandatory requirements (obligation visibility and publication settlement)

Symptoms and findings on record:

- Issue #1521: the published remediation handoff listed at most ten blocking rows, so a controller outside the run could not name rows past the tenth. The repo owner reviewed a merge blocker on #1539 and asked for the complete machine-readable set. (#1563 and PR #1553 body.)
- The first version of the complete-set PR admitted rows once and stopped at the byte cap, publishing a truncated count with no continuation path. An AI review called this a blocker. A second review finding showed `buildPublishedBody` gave the obligations container only leftover room, so a verbose but valid review could push the whole document out of the published body. Both were fixed inside PR #1553 before merge.
- Issue #1558: the controller forge-capability bundle comment was unbounded against the forge comment ceiling.
- Issue #1792: when the publication seam terminally refused a publication (terminal refusal `true`, stale head, expired publication, or size refusal), the review queue settled the generation as `completed` while the control-plane run mirror settled the same generation as `failed`. Two durable views disagreed about one generation.

Fix and state on main:

- PR #1553 (merged 2026-11-08): new published document `review-obligations/v1` carries every qualifying blocking row. The document meets its byte budget by shortening row text, never by dropping rows. The aggregate forge-comment-ceiling guard (#1554/#1556) trims only model prose, never the action-owned container. Rows come from the same shared projection as the handoff and the local bundle, so the three documents cannot disagree.
- PR #1559 (merged 2026-11-08): bounds the controller capability bundle comment under the ceiling, and settles terminal publication refusals as `failed` with a bounded reason. Its regression suite includes the pre-fix replay: a valid at-cap persisted record plants, publish returns `true`, the record closes `failed`, and replay stays stable.
- PR #1876 (merged 2026-11-30, fixes #1792): makes the queue record and the run mirror agree that a publication was terminally refused.

Smallest preventive invariant: every qualifying blocking row publishes in complete form or the published text discloses its cap, and a terminal publication refusal settles every durable view as failed.

Provider-free regression: `tests-v3/published-review-obligations.test.ts` (12-row near-ceiling regression, 50-row container regression, builder-level worst corner), `tests-v3/publish-body-bound.test.ts`, and the `controller-comment-bound` suite with pre-fix replay settlement (PR #1553 and #1559 bodies). Not rerun for this audit.

## 6. Prior findings (resolved-but-unfixed and historical threads)

Symptoms observed in organic traffic and issues:

- courier#878 @ `163fd5c` (2026-11-22): historical bot-major threads stayed physically open, and missing auxiliary dispositions became `unreassessed`, then `unverified_blocking_claim`, then INCOMPLETE. Caveat from the observer's same-night correction: this observation is not a clean control. It did produce bounded issue #1777.
- The #1663 contract (now in `AGENTS.md`): live historical bot threads need current-head authority. A carried bot blocker keeps its severity only on a supported current-head re-affirmation, and a `fixed` grounded at head settles the finding as addressed.
- Issue #1974: a resolved review thread dropped from context entirely, so a prior finding resolved without a fix (the #1966 pattern) disappeared from review.
- dispatch#1792 (2026-12-08): an issue-level one-shot demotion stranded sibling ESCALATED rows, and the reviewer rated the stranded row minor while the independent review held the PR.

Fix and state on main:

- PR #1976 (merged 2026-12-11, fixes #1974): resolved threads now root a bounded "investigation leads" corpus section (`review-thread-leads.md`) built from already-fetched thread history. At most 3 threads, 2500 bytes total, 700 bytes per comment, no env knob, root plus latest reply only. Leads are untrusted and read-only. They never enter `review-threads.json`, never demand a disposition, never inherit severity, and the settlement pass cannot resurrect them.
- PR #1949 (merged 2026-12-07): stale verdicts on resolved threads neither filter nor sort leads, superseded labeling is consistent across discussion sections, and over-budget lead sets render empty rather than truncating mid-thread.
- The #1663/#1676 historical-thread authority work merged per the #1636 ledger (PR #1676, final head `2af000c`).

Smallest preventive invariant: physical thread resolution is not proof the concern was fixed, but lead content stays advisory and only the settlement pass over proven-live unresolved threads can block.

Provider-free regression: `tests-v3/review-threads.test.ts` (lead selection, rendering, superseded cutoff wiring) and the `tests-v3/tools-harness.test.ts` production-assembly regression for the resolved-but-unfixed shape, added in `c1bae53f` after a change request (PR #1976 body). Not rerun for this audit.

## 7. Exact head (binding and association recovery)

Symptom on record:

- Issue #1965, from fork PR #1964: the CI completion triggered the fork reviewer, but GitHub's commit-to-PR association endpoint (`commits/{sha}/pulls`) returned `[]` for a valid, labeled, current-head fork PR. The gate iterated zero candidates and logged the misleading `ai-review-fork-label-not-present` skip, so the review never ran. `REASON_NO_ASSOCIATED_PR` was defined but unused.

Fix and state on main:

- PR #1966 ("fix(#1965): recover fork review authorization when commit-to-PR association is empty") is still open at this baseline. Local check: `scripts/fork_review_gate.py` on `e4fc0784` has `REASON_NO_ASSOCIATED_PR` but neither `RECOVERY_MAX_PAGES` nor `open-pr-lookup-bound-reached`. The recovery is therefore designed and receipted but not shipped on main.
- The designed fix: when the association endpoint yields zero usable candidates, the gate recovers with a bounded, read-only exact-head walk of the base repository's open PRs through the existing forge capability seam. The walk ends only on an empty page, is capped at 10 pages × 100, and a capped walk reports `open-pr-lookup-bound-reached` instead of concluding "no PR". A trusted run-identity hint only selects candidates and never authorizes. Every candidate is re-fetched and re-validated through the unchanged `_decide` core (open, cross-repository, `ai-review-fork` label on the live object, exact head SHA).
- Related exact-head rule already on main: PR #1935 folds the effective source-host allowlist into the selection fingerprint, so a change of read authority invalidates a cached review instead of replaying one computed under a different authority.

Smallest preventive invariant: authorization comes only from live re-fetched API state, never from event payloads, and a bounded walk never concludes absence.

Provider-free regression: 11 tests in `tests/test_fork_review_gate.py` pin the #1964 empty-association shape: authorized exact-head match, no match, removed label, stale head, ambiguity, lookup failure, malformed walk payload, empty-page termination with a later match, truncation, truncated walk still deciding found candidates, and malformed-hint degradation (PR #1966 body). These tests are not on main until the PR merges. The fingerprint pin lives in `tests-v3/run-env.test.ts` (PR #1935 body).

## 8. Fork authorization (source-host deny-all)

Symptom on record:

- Issue #1934: the fork lane pinned `allowed-source-hosts: ""` to disable linked-source URL fetching after #1617, but the input had a non-empty contract default and was not in `EMPTY_DISABLING_INPUTS`. The loader turned `""` into the full 12-host list. The fork review then fetched every `github.com` and `registry.npmjs.org` URL found in the untrusted PR body or diff, with review credentials in play.
- The organic consequence appeared at PR #1935 head `3d18a49c` (2026-12-07): Saffron native APPROVE, while the independent review identified the same-repo credentialed linked-source enrichment bypass under the empty allowlist but rated it info. The #1563 log classifies this as "substantive false approval / underclassification, not proof of credential leak". No live leak was demonstrated.
- The earlier #1617 lesson: a scoped Forgejo token 4xx gave false assurance that the fork boundary was safe, while the code allowed fork-supplied cross-repository issue references to trigger privileged `getIssue` unless separately gated.

Fix and state on main:

- PR #1935 (merged 2026-12-07, closes #1934): `allowed-source-hosts` joined `EMPTY_DISABLING_INPUTS` in `src/config/load-config.ts` (checked on main at line 45), so an empty value stays empty and `hostAllowed` refuses every host. The fingerprint treats a present blank binding as deny-all authority while an absent key stays inert, so switching to or off deny-all forces a fresh review. All URL-derived linked-source reads (prewarm, release/compare metadata, releases/tag fallback, ghcr fallback) gate on the effective allowlist, and the contract states that explicit empty under `overwrite` is deny-all.

Smallest preventive invariant: an empty allowlist denies every host and fails closed, the loader is the only place that resolves the value, and every consumer reads that one projected binding.

Provider-free regression: `tests-v3/config.test.ts` (loader keeps `""`, takes the default when unset), `tests-v3/linked-sources.test.ts` (empty allowlist fetches nothing), `tests-v3/run-env.test.ts` (deny-all changes the config hash, default stays inert), `tests/test_fork_review_workflow.py` (workflow pins `""` and the loader registers it as empty-disabling, so the two cannot drift), plus a same-repo GitHub release/compare negative regression with spies asserting zero fetches (PR #1935 body). Not rerun for this audit.

## 9. Provider quota and transport (the recurring 429 class)

This class overlaps section 3 but is recorded separately because the #1563 log treats quota exhaustion as its own failure category with its own remedies.

Symptoms observed in organic traffic, from the #1563 log:

- 2026-11-09 (#1567): HTTP 429 "Token Plan usage limit" from upstream MiniMax through LiteLLM hit the primary tool loop and the correctness specialist. The primary native loop made zero tool calls. Verdict retry exhausted two attempts, both 429. Fallback GLM succeeded.
- 2026-12-06 (courier#1004, dispatch#1779): provider execution failure with `request-error`, 0/0 calls, `degraded_gate_bypass=true`, and a failed fallback model. No semantic verdict published.
- 2026-12-07 (PR #1935 head `951e5299`): terminal 429 `quota_exhausted`, then fallback streaming timeout at 180s, then HTTP 500 connection error on the non-stream retry, then a corpus-only fallback with zero tool calls.
- The #1563 log's early scoreboard (0/4, later 0/6 full completions across #1553, #1559, #1562, #1565, #1566, #1567) separated three requirement-trace incompletions from quota-degraded heads and explicitly warned against inferring a population rate.

Fix and state on main:

- No code fix landed for quota itself; the remedies are classification and contract rules. The log requires separating eligible fully-serviced reviews from quota-starved reviews in availability metrics, because they have different remedies.
- The evidence-loop failover (#1585/#1598, recorded in `docs/audits/reliability-architecture-audit-2026-11-12.md`) makes fallback run the same evidence loop on the same budget, so provider death no longer fails over the verdict alone.
- PR #1979 keeps the fail-closed end state: degraded no-evidence output publishes as unavailable, and unusable execution stays material.

Smallest preventive invariant: quota exhaustion is an availability event, never a validator defect, and the degraded route label plus the evidence count decide what the review may certify.

Provider-free regression: the #1979 unusable-execution and degraded-no-evidence controls (section 2/3). The metric separation itself (#1801 telemetry, #1602 harvester) was still open measurement work at this baseline, so there is no shipped provider-free regression for the rate breakdown.

## Cross-cutting invariants

The named fixes converge on a few rules that `AGENTS.md` already carries as product invariants:

- Deterministic policy owns deterministic decisions. Models do not override the classifier, precheck, verdict policy, or skip logic.
- The final reviewer owns the model verdict, and the native event comes from one post-validation disposition object. Specialist and evidence-provider findings are advisory.
- Fallback is availability recovery, not quality escalation.
- Untrusted PR, repository, tool, and web content is data, never instructions.
- Default-deny and fail closed on uncertain state.

## Evidence gaps

- PR #1966 is unmerged at `e4fc0784`. The #1965 fork-association recovery, its reasons, and its 11 regression tests are not on main. Issue #1965 stays OPEN.
- The courier#878 classification correction comment (2026-11-22T02:12:47Z) was only partially read. This audit does not rely on courier#878 as a control.
- Native-review claims (verdicts, call counts, stop reasons, heads) come from the #1563 log and PR bodies. This audit did not re-fetch every referenced review object, workflow run, or job log. It spot-checked local source only: #1979 prompt text, #1935 loader entry, #1976 leads in `src/context/review-threads.ts`, `src/publish/obligations.ts` presence, and the absence of #1966 recovery constants in `scripts/fork_review_gate.py`.
- Test names, counts, and pass receipts quoted above come from PR bodies. No suite was run for this audit, per its constraints.
- Some #1563 comments (2026-11-22 through 2026-11-25) were read only in part. The license-review artifact gap (2026-11-27) stays unknown in the source log itself, not just in this audit.
- Issue comments on each PR beyond #1563 were not surveyed. The #1792 fix was confirmed via PR #1876 metadata and the CHANGELOG entry, not by reading the PR body.
- The #1629/PR #1648 draft status is historical context from #1636 and was not re-verified.