# Verdicts and publishing

How the final verdict is decided, what gets published, and how re-reviews work.

## Verdict policy

The published verdict is no longer derived by a policy layer. The v4 cutover moved
the decision to two deterministic pieces: the review boundary
(`src/disposition/review-boundary.ts`) and the authoritative final
disposition (`src/disposition/final.ts`).

- The boundary accepts or rejects the parsed review against the exact-head
  snapshot and objective facts, and returns one closed verdict: `approve`,
  `request_changes`, or `incomplete`. A material finding needs a grounded
  citation plus its failure condition and effect. The boundary never drops a
  claimed blocker to preserve an approval, and a verdict it cannot ground
  never certifies anything.
- The final disposition maps that verdict plus objective inputs (exact head,
  grounded blocking findings, proven-unmet mandatory requirements, material
  unknowns) to the published conclusion and the native review event. See
  [final disposition](architecture/final-disposition.md) and
  [Review pipeline](review-pipeline.md).

The `verdict-policy` input still exists, but no policy relaxer runs on the
accepted result (the cutover rule). Its one remaining effect is on the
marker's `review_result` output: under `strict` (the default), a completed
review with open blocker/major findings reads `findings`; under any other
policy the v2 binary vocabulary holds, and the disposition decides
`issues`/`partial` either way.

What the v4 cutover removed from this layer: the `strict` verdict mapping
(deriving the verdict from open findings and required-check coverage), the
`findings_severity_gated` escalation, the `non-blocking-finding-categories`
cap, and the fail-closed enforcement chain (evidence blocker, tool-harness
failure, `min-successful-requests`, `required-check-validation-mode: fail`).
A tool-harness failure was already non-forcing before the cutover (#1656: a
capability failure answers with an abstention, never a fabricated blocker),
and the current run records no harness artifact for the enforcement readers
to consult. The mandatory-requirement escalation survives inside the
disposition: a proven-unmet mandatory requirement — assembled from trusted
CI test-job configuration, see [Review pipeline](review-pipeline.md) — makes the
disposition `request_changes`.

## `review-result` states

The metadata marker's `review-result` output distinguishes four states, in precedence order:

| State | Meaning |
| --- | --- |
| `issues` | Blocking — at least one open finding is blocker/major (verdict is `request_changes`). |
| `partial` | Coverage gap, no blocking findings: required-check validation reported `incomplete`, the reviewer declared a material unknown, or the review execution was unusable. A budget stop that left changed files unread is disclosed but is not `partial` by itself (see [Tool loop](tool-loop.md#stop-reasons-and-partial-coverage)). |
| `findings` | Open minor/info findings only; coverage is otherwise complete. |
| `clean` | Nothing open, coverage complete. |

`verdict: approve` with `review-result: partial` is **not an approval**. Under #1447 the two outputs remain independent facts, but `review_verdict` certifies a native `APPROVE` only when deterministic review coverage is complete and known. A partial approve candidate keeps `verdict: approve` as the review conclusion while publishing a non-blocking `COMMENT` abstention with an explicit approval-withheld reason. `clean`/`issues` keep their v2 meaning because unchanged-diff carry-forward reads them; `findings` may approve when coverage is complete, while `partial` never certifies approval.

The published review body renders from the settled result: a review summary, the findings (each marked grounded or not by the boundary), any unresolved questions, and any evidence gaps. There is no policy override note — the cutover runs no verdict mapping.

## Trusted-review attestation (#1576)

A green AI workflow and an `approve` in model prose are not a trusted approval. A run whose primary provider returned HTTP 429, whose fallback produced an advisory `approve` with zero tool-loop investigation, and whose `review-result` is `partial` can still exit 0 (#1565). The `review-attestation` output is the one machine-readable conclusion per run, so downstream merge automation never has to guess what green meant.

The action writes a `review-attestation` step output: single-line JSON with `conclusion`, `reason_code`, and `head_sha`. The same object rides inside the `review-bundle` document as `attestation` (#1425). Every run that reaches an output boundary writes both, including skipped and failed runs. The conclusion is computed deterministically from signals the run already records: `verdict`, `verdict-source`, `required-checks`, `review-result`, `incomplete-reason`, the degraded gate bypass, the publication status, and the verdict-bearing native review submission result. No model call is involved.

`conclusion` is exactly one of:

| Conclusion | Meaning |
| --- | --- |
| `approved` | A commit-bound native APPROVE review actually submitted for the exact head, with complete coverage, required checks complete or unconfigured, and no degraded bypass. This is the ONLY conclusion that certifies a trusted approval. |
| `blocked` | The final non-degraded verdict is `request_changes` and a native REQUEST_CHANGES review provably landed on the pull request — the same positive proof `approved` requires of a native APPROVE. When no native REQUEST_CHANGES review landed, the run attests the cause instead: a failed publication reads `unavailable` (`native_submission_failed` when the API rejected that submission, `publication_failed` when the failure left no native record), and publication that was never attempted, was withheld at the head re-check (a newer push), or landed only advisory (comment mode, no native surface) reads `incomplete` (`not_published`, `superseded_head`, `advisory_only`). |
| `incomplete` | A review ran, but its conclusion does not certify anything on this head: an approve review whose approval was withheld, whose APPROVE landed through the body-only fallback without a `commit_id` (unbound to the reviewed head), whose coverage was partial, or whose publication was never attempted, superseded by a newer push, or advisory-only — and symmetrically a `request_changes` verdict whose native block never landed for any of those same causes (`not_published`, `superseded_head`, `advisory_only`). |
| `unavailable` | The review capability itself failed: a crash, the model-unavailable notice, a degraded zero-evidence fallback, no verdict, a failed native submission, or a failed publication that landed no native REQUEST_CHANGES review. |
| `skipped` | No review ran (precheck skip, follow-up consumption, plain no-op). A carried verdict belongs to the earlier run's attestation and never promotes a skip. |

`reason_code` names the deterministic cause from a closed vocabulary (for example `native_approval_submitted`, `request_changes`, `approval_withheld`, `native_approval_unbound`, `coverage_incomplete`, `degraded_no_evidence`, `model_unavailable`, `native_approval_failed`, `native_submission_failed`, `publication_failed`, `superseded_head`, `skipped`). `head_sha` is the exact commit the conclusion binds. It is empty when the run could not prove the head, and an empty head never carries `approved`.

Downstream merge automation must:

1. Read `steps.<review-step>.outputs.review-attestation` and parse it as JSON. A missing or unparseable value means no attestation. Never read it as approval. The attestation parser is fail-closed: `head_sha` must be a full 40/64-hex git object id for `approved` (or empty for a non-approved conclusion), and the `conclusion`/`reason_code` pair must be one the decision table can emit — a valid reason code under an unrelated conclusion is refused.
2. Treat the review as a trusted approval only when `conclusion` is `approved` and `head_sha` equals the current PR head.
3. Stop on `blocked` (a landed native block). Read `incomplete`, `unavailable`, and `skipped` as "no approval" — and, for `blocked`'s demoted causes, "no landed block either" — not as defects: each names its cause through `reason_code`. `unavailable` is never a merge signal, even when the review's own verdict was a block whose publication failed.

Signal decision (#1576): the attestation is deliberately a step output plus a bundle field, not a new check-run or commit status. A new status check would surprise branch protection the moment an operator marks checks required, and a failing check with file annotations would read as a fake code defect. The job-level signal is unchanged: the step exit code plus the opt-in `fail-on-request-changes` gate. The attestation adds the distinction a green job alone can never make.

## Publish modes

`publish-mode` controls what the action actually posts to the PR:

| Mode | Behavior | Branch protection impact |
| --- | --- | --- |
| `comment` | Sticky PR comment with `<!-- ai-pr-reviewer -->` markers, edited in place. Opt-in. | None — advisory only. |
| `review_comment` (default) | Non-blocking native PR review via `gh pr review --comment`. | None — review comments don't affect status checks. |
| `review_verdict` | Publishes the final verdict natively: an `approve` verdict becomes a native `APPROVE` review, a `request_changes` verdict a native `REQUEST_CHANGES` review. Cross-repository (fork) PRs additionally need `approve-forks: true`. | Counts as a real review against branch protection. |
| `review_blockers` | Blocks on the verdict only: a `request_changes` verdict becomes a native `REQUEST_CHANGES` review; an `approve` verdict is published as an advisory native `COMMENT` review; never publishes an approval. | A blocking request holds the merge — but the mode never approves. |

### Permissions per mode

| Mode | Required permissions |
| --- | --- |
| `comment` | `contents: read`, `pull-requests: write` |
| `review_comment` | `contents: read`, `pull-requests: write` |
| `review_verdict` | `contents: read`, `pull-requests: write`, plus the repo/org setting **Allow GitHub Actions to create and approve pull requests** for approvals to succeed |
| `review_blockers` | `contents: read`, `pull-requests: write` — the mode never publishes an approval, so the **Allow GitHub Actions to create and approve pull requests** setting is not needed |

## Native review verdicts, `allow-approve`, and `approve-forks`

With `publish-mode: review_verdict`, `request_changes` publishes a native `REQUEST_CHANGES`. An `approve` verdict publishes a native `APPROVE` only when the deterministic trusted-approval state is complete; otherwise the action abstains with a non-blocking `COMMENT` and an explicit approval-withheld reason. No second model/verifier is required for this decision.

- `allow-approve` is **deprecated and ignored**. It is still accepted — existing workflows keep loading — but it gates nothing: absent, `false` and `true` all produce the same published event. Setting it to anything other than the default logs a deprecation warning pointing at `publish-mode: review_verdict` / `publish-mode: review_blockers`. (The runner merges the contract default into every input, so an input explicitly set to `false` is indistinguishable from an unset one — the same limitation the repository-config narrowing has.) This restores the documented `review_verdict` contract; a workflow that wanted blockers-only behavior (request changes on blockers, never approve) should select `publish-mode: review_blockers` instead.
- `approve-forks` defaults to `false` — cross-repository (fork) PRs are never approved unless this is explicitly `true`. It is the separate, explicit cross-repository approval opt-in. Fork-ness that cannot be determined is treated as a fork (fail closed). When the scope policy withholds the approval, the review says **"Approval withheld by scope policy"** and publishes as an advisory `COMMENT` review.
- A disposition of `request_changes` — a proven defect or a proven-unmet mandatory requirement — always blocks approval. The old enforcement layers that could force the verdict no longer run.
- The review body must be non-empty for an approval to publish — an empty model body fails verdict parsing, so there is no approval to publish.
- **Trusted APPROVE is fail-closed (#1447, carried by the disposition).** A valid final `approve` is necessary but not sufficient for a native `APPROVE`: the disposition certifies approval only on the exact reviewed head, with materially adequate investigation, no grounded blocker/major finding, no material unknown, and the objective approval gates satisfied (fork scope, publication head binding). A shortfall publishes a non-blocking `COMMENT` abstention naming the withheld reason. `REQUEST_CHANGES` remains reserved for a proven defect or a proven-unmet mandatory requirement.
- **Proven-unmet mandatory requirements make the disposition `request_changes`.** The v4 cutover replaced the requirement-trace validator with a trusted evidence feed (`src/disposition/review-evidence.ts`): applicable requirements come only from trusted CI test-job configuration, and every applicable requirement must settle at the exact reviewed head. A missing, stale, or non-pass/fail observation is an unsettled absence — it never drops the requirement and never invents a negative finding. A model-*claimed* `unmet` with no deterministic proof stays disclosure-only. The old trace-layer synthesis (the #1145/#985/#1095 machinery and its evidence-repair continuation) was removed.
The v4 cutover removed the #854 `enforcement-location-copies-without-comparing` note along with the requirement-trace layer. Its historical rationale (the predicate proved only that the cited locations contained no comparison, never that the requirement was unenforced anywhere) is preserved in git history.
- A valid `approve` publishes as a non-blocking `COMMENT` whenever the disposition cannot certify approval: a material unknown (an unsettled applicable mandatory requirement or prior material finding, or a merge-critical question), a fork PR without `approve-forks: true`, or unknown fork-ness. (`allow-approve` is deprecated and inert.) Withholding is an abstention and never turns itself into a blocking `request_changes`.
- A run that reaches `review_verdict` publication with **no valid final verdict** fails the action explicitly — `COMMENTED` is not an alternate failure state for verdict mode. In the blockers-only mode, where the published output is an advisory comment by design, a missing or invalid verdict publishes neither `APPROVE` nor `REQUEST_CHANGES`: the review says "No review verdict" and publishes as an advisory `COMMENT`.

`publish-mode: review_blockers` is the blockers-only mode: a review whose verdict is `request_changes` publishes a native `REQUEST_CHANGES` review, and a review whose verdict is `approve` publishes an advisory native `COMMENT` review. It never publishes an approval — under any verdict, input, or pull-request scope.

When a clean verdict is withheld by policy, the action submits a non-blocking `COMMENT` review with an explanation — it never turns a withheld approval into a blocking `request_changes`. A genuine `request_changes` from the model is still a real blocking review. A true approval failure (e.g. the 403 from a disabled "Allow GitHub Actions to create and approve pull requests" setting) fails the step loudly.

```yaml
- uses: misospace/pr-reviewer-action@v3
  with:
    github-token: ${{ secrets.GITHUB_TOKEN }}
    ai-base-url: https://api.openai.com/v1
    ai-model: gpt-4.1
    ai-api-key: ${{ secrets.OPENAI_API_KEY }}
    publish-mode: review_verdict
```

## Non-blocking comments and cleanup of superseded reviews

`publish-mode: review_comment` submits a native `COMMENT` review — visible in the PR conversation, but it never affects branch protection or status checks.

When `publish-mode` is `review_comment`, `review_verdict` or `review_blockers`, `cleanup-previous-native-reviews` (default `auto`) keeps the timeline readable:

- `auto`: cleanup runs for `review_comment`/`review_verdict`/`review_blockers` (which each create a new review per run); disabled for `comment` (which already edits one sticky comment in place).
- `true`: always clean up, regardless of mode.
- `false`: never clean up.

Cleanup identifies previous managed reviews by the configured marker, dismisses stale verdicts where permissions allow, and resolves eligible GitHub threads. Each forge's review states are normalized into one vocabulary at the publish seam, so the cleanup layer decides on the same states everywhere; the read seam keeps its v2-parity projection unchanged. After any newer managed publication is verified at the current head, every older managed review from the trusted identity stops being visible (#1144): bodies are hidden (GitHub minimization) and stale `APPROVED`/`CHANGES_REQUESTED` verdicts dismissed — even when the replacement run was partial, requirement-trace-incomplete, or used the fallback submission path — so the newest published managed review is the only visible one; on Forgejo, which has no GraphQL, review bodies cannot be hidden and that part of the cleanup degrades with an explicit log note, while stale verdicts are still dismissed over REST where permissions allow; human-authored and foreign-owned reviews are never touched, and an unproven owner, enumeration, checkpoint, ordering, or head leaves prior reviews untouched. Individual inline comments are considered only after a substantive replacement publishes successfully at the expected head; incomplete/notice runs and head races preserve old findings. Cleanup snapshots previous reviews before publication and retires only older inline comments after complete replacement coverage, an unchanged PR head, and verification that no newer managed review has superseded the run. A complete clean `review_comment` re-review creates an empty managed COMMENT review as its ordering anchor when previous managed reviews exist. GitHub comment deletion requires `pull-requests: write`; roots with any enumerated replies are retained rather than relying on deletion cascade behavior. Forgejo v11-v16 exposes `GET /repos/{owner}/{repo}/pulls/{index}/reviews/{id}/comments` and `DELETE` on the same route with `/{comment}` (204 success; 403/404 possible). Forgejo authorization allows the comment poster or a write-capable repository role, so the action verifies authenticated identity and preserves every comment in a review if any comment has a foreign or unknown author. Forgejo stores human replies as sibling review comments without a parent link; the conservative whole-review guard prevents deleting a mixed discussion. Review resolution changes thread state, GitHub minimization hides supported review objects, and deletion removes an individual comment; these are not interchangeable. Incomplete enumeration, unsupported API versions, and permission failures skip or stop cleanup safely. Enumeration is capped at 10 GitHub comment pages or 25 Forgejo reviews/1,000 comments, and each run attempts at most 100 unique deletions. Discussion and head/latest-review state are revalidated before each deletion; APIs do not provide an atomic compare-and-delete, so a narrow concurrent interaction window remains. When authenticated identity cannot be established (including repository-scoped Forgejo integration tokens without `/user` access), destructive inline cleanup is skipped with a warning; use a token with identity access for this capability. See the [Forgejo v1 API](https://codeberg.org/forgejo/forgejo/src/branch/v16.0/templates/swagger/v1_json.tmpl) and [review comment handlers](https://codeberg.org/forgejo/forgejo/src/branch/v16.0/routers/api/v1/repo/pull_review.go).

When the incomplete-path hide (#1144) runs on a forge that cannot minimize a review body, #1176 closes the remaining gap where a forge offers author-side review deletion: on Forgejo, `DELETE /repos/{owner}/{repo}/pulls/{index}/reviews/{id}` is allowed to the review's own author without repo admin, and it deletes the review together with all of its code comments. Superseded managed reviews from the trusted identity that provably carry no inline findings are deleted there, so a Forgejo PR's visible managed reviews shrink to the newest one except where history must be preserved. Deletion is refused fail-closed when the review carries inline findings (the historical inline comments must survive an incomplete run per #1144) or when the inline-comment enumeration is incomplete, unsupported, or throws; a 404 answer is treated as a failure, not an idempotent success, so a forge version without the endpoint falls back to the stale-verdict dismissal instead of logging a deletion that never happened. Like every destructive mutation, the supersession re-check runs again immediately before the DELETE (the enumerate-then-delete window is not atomic). The complete-coverage path keeps dismissal plus per-comment retirement and never deletes whole reviews: deleting one would destroy reply threads and foreign-authored comments the per-comment guard deliberately preserves. GitHub does not use deletion: GraphQL minimization hides the body without destroying anything. Upstream `models/issues.DeleteReview` refuses only `ReviewTypeRequest` — the review-request pseudo-entry, which is distinct from a `CHANGES_REQUESTED` verdict (the Forgejo API maps that event to `ReviewTypeReject`, a deletable type); managed reviews are always submitted authored reviews — the action never creates review requests and a bodyless review-request entry fails the eligibility filter anyway — so the upstream refusal never applies to a cleanup target. #1181 narrows deletion further, to non-verdict rows that provably cannot reactivate a stale verdict: deletion is attempted only when the review's state is `COMMENTED`/`DISMISSED` (verdict states `APPROVED`/`CHANGES_REQUESTED` are NEVER deleted — they keep the dismissal path) and the forge-reported `official` flag is proven `false` on the row (true, absent, and unknown all fail closed). The rationale is the upstream restore side effect: `models/issues/review.go` `DeleteReview` ends with `if r.Official { restoreLatestOfficialReview(ctx, r.IssueID, r.ReviewerID) }`, and `restoreLatestOfficialReview` re-officials the LATEST remaining review of types {Approve, Reject, Request} by the same reviewer (`Desc("id")`) WITHOUT filtering on `Dismissed` — and because a dismissed review keeps its original state token (the API flags `dismissed` separately), a `DISMISSED` row's underlying type can be an official Approve/Reject. Deleting such a row would re-official an older `APPROVED` review from the same reviewer, silently reactivating a stale merge-gate verdict; whole-review deletion must never be able to exploit that. A non-verdict row whose `official` flag is not proven false is refused with an explicit bounded NOTE (deletion refused, body stays visible) rather than silently dropped, and a failed DELETE on a non-verdict row is a bounded failure — no dismissal fallback applies to non-verdict rows (dismissal is the verdict-state path).

## Inline findings

With `inline-findings: "true"` (default) and a native publish mode, findings that anchor to a `file` + `line` in the PR diff are attached as line-anchored review comments, capped by `inline-findings-max` (default `20`):

- `review_verdict` — the verdict review itself carries the inline comments; if GitHub rejects the payload (e.g. the diff moved under it), the action falls back to a plain review rather than failing to publish.
- `review_blockers` — the verdict review itself carries the inline comments, with the same plain-review fallback.
- `review_comment` — the sticky summary comment posts as usual, plus a separate `COMMENT` review carrying the inline comments (carrying the managed marker, so cleanup can supersede it next run).
- `comment` — ignored.

Findings that can't be anchored to a diff line stay in the review body only.

```yaml
- uses: misospace/pr-reviewer-action@v3
  with:
    github-token: ${{ secrets.GITHUB_TOKEN }}
    ai-base-url: http://llama-server.internal:8080/v1
    ai-model: qwen3-32b
    publish-mode: review_verdict
    inline-findings: "true"
```

## `fail-on-request-changes` without a GitHub App

`fail-on-request-changes` (default `false`) fails the action step when the run's final disposition is `request_changes`, so a plain `GITHUB_TOKEN` workflow can use the step's own exit code as a merge gate without standing up a GitHub App for native approvals. Only a `request_changes` disposition blocks: an `incomplete` or `unavailable` review never fails the step merely because the model's verdict said so. The carried-skip path (no disposition exists) keeps the verdict-based reading.

- Runs **after** publishing — the review comment and inline findings still land on the PR either way.
- Reads the final disposition (`final-disposition.json`), not the model's raw verdict and not any policy mapping: the disposition's kind is the gate's authority.
- `on-model-failure: notice` still passes the step: a model outage settles the `unavailable` verdict and must never wedge merges.
- A **degraded** review warns and passes when it came from the fallback model with no evidence. A `request_changes` disposition built on a grounded blocker or a proven-unmet mandatory requirement always fails the step — degradation never outranks a proven defect. Set `fail-on-degraded-review: "true"` to fail degraded reviews as well.

## Re-reviews

### The `ai-review` label

Add the `rereview-label` (default `ai-review`) to a PR and the action re-reviews it in full, even if the diff hasn't changed. To enable it, add `labeled` to the workflow's `pull_request` event types:

```yaml
on:
  pull_request:
    types: [opened, reopened, synchronize, ready_for_review, labeled]
```

On a `labeled` event, the action reviews only if the added label matches `rereview-label`; any other label is ignored. After a label-triggered run, the action **removes the label**, so adding it again re-triggers a fresh review. The trigger is self-authorizing — only users with write/triage permission can apply a label — and it rides the normal `pull_request` event, so there's no privileged-checkout exposure.

If your workflow uses `concurrency` with `cancel-in-progress: true`, give `labeled` events and `issue_comment` re-reviews their own groups — otherwise an auto-applied label (e.g. Renovate labeling a PR at creation) can spawn a `labeled` run that cancels the in-flight `opened` review, and a comment can cancel an in-flight push/label review of the same PR (and vice versa):

```yaml
concurrency:
  group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}${{ github.event.action == 'labeled' && format('-label-{0}', github.run_id) || '' }}${{ github.event_name == 'issue_comment' && format('-comment-{0}', github.event.issue.number) || '' }}
  cancel-in-progress: true
```

The `-comment-<issue number>` suffix keys comment runs to the issue, so they get their own group and can never cancel an in-flight push review.

For non-interactive callers, `force-review: "true"` bypasses the unchanged-diff guard directly; a `workflow_dispatch`/`repository_dispatch` event only sets it when the consuming workflow explicitly maps its input or payload to `force-review`.

### Comment command

Post a comment on a PR whose body is exactly `rereview-command` (default `/ai-review`) and the action re-reviews it in full, even if the diff hasn't changed — the same fresh full review the label triggers, for users who don't have label permissions. To enable it, add `issue_comment` to the workflow's events:

```yaml
on:
  issue_comment:
    types: [created]
```

The comment body must be exactly the command (leading/trailing whitespace is ignored; v1 takes no arguments, so trailing text never triggers); anything else is ignored. A comment is not self-authorizing the way a label is — the action checks the commenter's repository permission through the forge API, requiring the label bar (triage-or-higher), and fails closed on lookup errors: GitHub's endpoint reports `write`/`admin` directly but collapses a `triage` user into `permission: "read"` with the role only in `role_name`, so the action reads both fields, and an unrecognized or custom role never authorizes. The lookup runs with the action's token, so that token must be able to read repository collaborators. When a run picks up the comment, the action reacts 👀 to it as the acknowledgement. Same-repository comment runs check out the PR head (the `pr-gate`-resolved head sha, pinned at gate time) so the review covers the current PR. Comments on a **closed** PR are a silent no-op.

Fork PRs never get a review from this path: the action replies to the comment pointing at the `ai-review-fork` label workflow (see [Fork reviews](fork-review.md)) and stops. Comment runs on **draft** PRs are skipped before the action runs (matching how draft PRs are never reviewed), so a draft fork PR gets no reply either.

Set `rereview-command` to an empty string to disable comment-triggered re-reviews. v1 scope is the bare command only — it takes no arguments.

> **SECURITY:** Comment-triggered runs carry base-repo secrets, and the `issue_comment` payload has no head SHA. Resolve the PR through the configured forge capability *before* the PR-head checkout — the dogfood workflow's `pr-gate` step (`.github/workflows/ai-pr-review.yaml`) is the pattern to mirror — and never check out or build a fork PR's head in such a run: compare the PR head's repository id against `github.repository_id` and route fork comments to a base-repo checkout. The capability is repo code, so the dogfood workflow checks out the base repository's own default-branch tip first (never the PR head, and with `persist-credentials: false`) and reads the PR through `scripts/forge_cli.py`, so the token rides only the `Authorization` header and never a raw HTTP client.

### The unchanged-diff skip

`skip-if-diff-unchanged` (default `true`) skips the LLM review entirely when the current PR patch plus config fingerprint matches the last managed review, and carries the prior verdict forward (`verdict-source: carry_forward`) — zero model calls spent on a PR nobody touched. Any new push, force-push, rebase, or config change busts the fingerprint and triggers a fresh full review; there is no incremental/delta mode, every review is a full review of the current PR. That claim governs **verdict authority** and stands unchanged: a re-review that does run never adopts the prior review's verdict. The #1516 evidence-reuse seam is advisory context, not a delta mode — files whose blob digests are provably identical to the prior reviewed head may be seeded as prior evidence candidates in the corpus, fresh reads are forced for changed/renamed/deleted/impact-affected paths, unresolved prior findings are always reconsidered at the current head, and merge gating always revalidates the current head exactly as in any review (see [rereview-evidence-reuse.md](architecture/rereview-evidence-reuse.md)).

## Dependency-upgrade coverage accounting (#1337)

Dependency-upgrade PRs (classification kinds `dependency_upgrade`, `k8s_manifest`, `renovate_chart_update`, `renovate_image_update`, plus the #1379 vendor-agnostic kinds `image_update`, `chart_update`, `platform_version_update`, `action_update`) carried a bounded, deterministic accounting surface — coverage **accounting**, never a vulnerability-scan verdict. The v4 cutover removed most of that surface; what remains:

- The structured `dependency_coverage` answer is still parsed if a run emits one — one object per aspect (`source_mapping`, `release_notes`, `advisories`, `signature_verification`, `relevance`), each with a closed-vocabulary `status` (`checked_no_match`, `finding_present`, `unavailable`, `not_checked`, `skipped`) and an optional bounded note. Normalization is fail-closed: an unknown status word is preserved as `invalid` and the rollup counts it as not checked; an aspect the answer never mentions renders as `not_checked`, so silence can never read as a completed negative check.
- A deterministic rollup (`complete` / `partial` / `unavailable`) over the five aspects is written to the review artifact as `dependency_coverage_status` when an answer was emitted, and the metadata marker carries `dependency_coverage` on the same rule.

What the v4 cutover removed: the deterministic `# Dependency Upgrade Coverage Accounting` corpus section that stated per aspect what the harness established (it is no longer part of the review message), the coverage-accounting prompt guidance that solicited the answer (its presence gate is a file the current engine never writes), and the appended accounting section in the published review body. Nothing asks the current reviewer for a `dependency_coverage` answer; a volunteered one is recorded, never required.

The accounting stays purely informational where it exists: an evidence gap never creates a finding, never changes the verdict, and provenance or signature claims are never fabricated from unrelated release metadata.

## Declared material unknowns (#1835/#1973)

The verdict contract carries an optional `material_unknowns` array — the structured counterpart of the review body's *Unknowns or Needs Verification* section. #1973: the declaration surface carries merge-critical questions — ones whose unresolved answer prevents a defensible judgment about the pull request as a whole — and declaring one commits the verdict to `incomplete`; ordinary question-level uncertainty belongs in the *Unknowns or Needs Verification* prose and never drives the verdict alone. Each entry is one object: `subject` (a bounded one-sentence identity of the unresolved question) and `affects` — an optional repository-relative citation (`path` or `path:LINE`, the one canonical citation grammar) naming the location whose finding the question undermines, or null when the question ties to no specific location.

Normalization is fail-closed in the same direction as every model-authored structured key: key absence is "no declaration", an explicit null or empty array is a clean "none", and a present-but-unusable serialization collapses to one generic bounded subject — never to "no unknowns". A malformed `affects` citation drops only the association, never the subject.

The authoritative final disposition consumes the declarations as `reviewer_declared_unknown` evidence ruled by the reviewer. #1973 narrowed the review-wide veto: a genuine declaration under a completed verdict rides the ADVISORY projection — the question stays observable and never withholds or certifies on its own, because the model's explicit whole-review `incomplete` verdict is the semantic withholding decision (the disposition synthesizes one material abstention entry for it, and the published abstention still names each declared question). Only the fail-closed sentinel — a declaration the run cannot read — stays a MATERIAL entry. Round 4's enforcement-relaxation reading (an `approve` that enforcement relaxed out of the reviewer's `request_changes` staying MATERIAL) no longer applies: the v4 review architecture runs no enforcement relaxation, and every accepted review's verdict is the reviewer's own. A declaration whose `affects` names the location of an open blocker/major finding that the review boundary never grounded against the exact-head snapshot undermines **that finding's** categorical authority — the disposition withholds as `incomplete`/COMMENT instead of `request_changes`, the finding keeps its severity and stays listed, and the matching finding is disclosed as `unverified_blocking_claim`. The undermining is per finding: an unrelated declared unknown never touches another finding's standing authority, and a declaration without an association never touches any finding. An association must resolve to exactly one suppressible candidate — a bare path over several undecided majors in one file, or a line shared by several findings, is ambiguous and suppresses nothing (every candidate keeps its standing authority; the fail-safe side is the surviving authority, never a wrongful block), and an explicit line never reaches a line-less finding. No subject-text matching exists anywhere in this path — the association is the reviewer's own structured answer, matched structurally by file and line.

Current wiring note: the engine does not feed these declarations into the disposition's evidence seam on the review path. The reviewer's explicit `incomplete` verdict remains the whole-review abstention (the disposition synthesizes one material `reviewer_declared_unknown` entry for it), and the material unknowns the disposition actually carries come from the boundary's unsettled mandatory requirements and prior findings. The ADVISORY projection and the `affects`-undermines wiring live in `src/disposition/engine-evidence.ts` but have no production caller on current runs.

## Unverified blocking claims (#1973, rewired by the boundary)

The review boundary grounds every blocker/major claim against the exact-head snapshot: a canonical citation-grammar parse plus the injected snapshot validator vouching that the cited location exists at the reviewed head (`src/disposition/review-boundary.ts`). A claim the snapshot cannot ground never reads as established: the boundary rejects the inconsistent review (`review_inconsistent`) and the loop performs bounded recovery, and the boundary never drops a claimed blocker to preserve an approval. Accepted findings carry a `grounded` flag, and the disposition counts only grounded findings as proven defects.

The old deterministic source-verification pass (#1973's `capped_from` / `grounding_status` demotion of an unverifiable claim to minor) was removed with the policy layer. The `unverified_blocking_claim` evidence code survives in a narrower form:

- Carried prior findings the current review does not support with a grounded current-head citation ride the code as a material unknown (#1663).
- A reviewer-declared question whose `affects` citation names an open blocker/major finding discloses that finding as an unverified blocking claim (see the section above; the engine-side wiring is currently dormant).
- A `request_changes` verdict with no grounded defect behind it synthesizes one material `unverified_blocking_claim` entry and settles INCOMPLETE/COMMENT — never a fabricated block, never a silent approve.

Objective floors are unchanged: a carried bot thread never reassessed (#1663), an unresolved mandatory requirement, failing exact-head CI, and unusable execution all stay material.

## On model failure

`on-model-failure` controls what happens when a run produces no review: both model lanes fail, or the source cannot be acquired before any model call.

- `notice` (default): publishes a visible notice explaining the review could not run. The run settles the canonical unavailable outcome (#1994): the `verdict` output is `unavailable`, the `verdict-source` output is `none`, and the artifact carries no findings. The notice never auto-approves, never becomes a native approve or change-request, and does not trigger `fail-on-request-changes` alone. Set `fail-on-degraded-review: "true"` as well to fail the step. The final disposition and the review attestation record the cause: `source_unavailable` for an acquisition refusal, `provider_unavailable` for a provider outage (`model_unavailable` in the attestation).
- `fail`: fails the action step instead.
