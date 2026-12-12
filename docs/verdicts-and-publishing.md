# Verdicts and publishing

How the final verdict is decided, what gets published, and how re-reviews work.

## Verdict policy

`verdict-policy` controls how the model's raw verdict becomes the published one.

| Policy | Behavior |
| --- | --- |
| `strict` (default, v3) | Deterministic: the published verdict is derived from the still-open findings and required-check coverage, not just copied from the model. |
| `model` | v2 passthrough — the model's own `approve`/`request_changes` stands as-is. |
| `findings_severity_gated` | One-way escalation on top of the model's verdict: `request_changes` is preserved; `approve` escalates to `request_changes` when any blocker-severity finding exists. Non-blocker findings never weaken a model rejection. |

Enforcement settings (`evidence-blocker-enforcement`, tool-failure enforcement) run after whichever policy applies and can still force `request_changes`.

### `strict` in detail

Under `strict`, the model's verdict is an input, not the final answer. The rule:

- `request_changes` only when at least one still-open finding is `blocker` or `major` severity.
- `approve` otherwise.

"Still-open" means after carry-forward resolution of any findings the settlement pass re-emitted — it's the one open-findings set, not something reconciled separately. When the mapping overrides the model's own verdict, the published review adds a one-line note explaining why (e.g. `N blocker/major finding(s) out of M open`), and `verdict-source` records how.

A fail-closed enforcement layer (evidence blocker, tool-harness failure, `required-check-validation-mode: fail`, `min-successful-requests`) can still force `request_changes` even with zero open blocking findings; that forced verdict is never relaxed back to `approve`, even if the model also asked for changes independently.

The tool-harness failure overlay covers three states. The harness fails to plan its tool calls. The harness reports an error. Or the harness runs tool calls and every call fails. The overlay reads two counters in the harness artifact. `executed_request_count` counts the calls that reached the executor. `successful_request_count` counts the calls that succeeded. A run that dispatches no call to an executor is not a failed run. The `min-successful-requests` overlay covers that case. A call that failed only because the tool loop's own deadline stopped it is not a failed call either (#1464): the shared marker predicate decides it for the fallback trigger and for the every-call-failed state of this overlay, and an artifact without the per-call error trace keeps the fail-closed counter reading. The `min-successful-requests` threshold is separate: it asks how much evidence the run gathered, and a deadline-clamped run gathered none, so a configured threshold still applies to it.

### `findings_severity_gated` and non-blocking categories

`non-blocking-finding-categories` (comma-separated: `tests`, `docs`, `style`, `question`, `performance`, `bug`, `other` — `security` is never eligible) lets a repo declare categories that can't request changes on their own. Under `findings_severity_gated`:

- Blocker/major findings in those categories are capped to `minor` (recorded with their original severity for audit).
- If capping leaves nothing blocking, no required check is unresolved, and the model itself asked for `request_changes`, the verdict is relaxed to `approve` — the only downgrade this policy makes.
- A PR carrying a security risk flag (`auth_changes`, `public_route_changes`, `file_serving_changes`, `path_handling_changes`, `secret_handling_changes`, `db_or_migration_changes`, `linked_security_issue`) is exempt from capping, even in a nominally non-blocking category.

```yaml
- uses: misospace/pr-reviewer-action@v3
  with:
    github-token: ${{ secrets.GITHUB_TOKEN }}
    ai-base-url: http://llama-server.internal:8080/v1
    ai-model: qwen3-32b
    verdict-policy: findings_severity_gated
    non-blocking-finding-categories: tests,docs,style
```

## `review-result` states

The metadata marker's `review-result` output distinguishes four states, in precedence order:

| State | Meaning |
| --- | --- |
| `issues` | Blocking — at least one open finding is blocker/major (verdict is `request_changes`). |
| `partial` | Coverage gap, no blocking findings: required-check validation reported `incomplete`, the reviewer declared a material unknown, or the review execution was unusable. A budget stop that left changed files unread is disclosed but is not `partial` by itself (see [Tool loop](tool-loop.md#stop-reasons-and-partial-coverage)). |
| `findings` | Open minor/info findings only; coverage is otherwise complete. |
| `clean` | Nothing open, coverage complete. |

`verdict: approve` with `review-result: partial` is **not an approval**. Under #1447 the two outputs remain independent facts, but `review_verdict` certifies a native `APPROVE` only when deterministic review coverage is complete and known. A partial approve candidate keeps `verdict: approve` as the review conclusion while publishing a non-blocking `COMMENT` abstention with an explicit approval-withheld reason. `clean`/`issues` keep their v2 meaning because unchanged-diff carry-forward reads them; `findings` may approve when coverage is complete, while `partial` never certifies approval.

The published review surfaces the same inputs: open findings and any coverage gap render at the top of the review body, and an override note (`_Verdict set from open findings (verdict-policy=strict): ..._`) explains any mismatch with the model's own verdict.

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
- Evidence-provider or tool-failure enforcement that forced `request_changes` always blocks approval.
- The review body must be non-empty for an approval to publish — an empty model body fails verdict parsing, so there is no approval to publish.
- **Trusted APPROVE is fail-closed on review completeness (#1447).** A valid final `approve` is necessary but not sufficient for a native `APPROVE`: the review must also have complete, known execution/required-check/requirement-trace coverage, no degraded bypass, and no existing scope/derived-obligation guardrail. A shortfall keeps `verdict: approve` as the review's conclusion but publishes a non-blocking `COMMENT` with `review-result: partial` and an explicit "Approval withheld by incomplete review coverage" note. `REQUEST_CHANGES` remains reserved for concrete blocker/major findings or an enforcement layer that actually forces that verdict.
- **Confirmed-unmet requirements escalate to `request_changes` (#1145).** Where the requirement-trace validator positively refutes an in-scope requirement by re-deriving the requirement's truth from the checkout at head — the #985 `structural-proof-unconfirmed` case — the action synthesizes a concrete blocker finding per refuted requirement (capped) and escalates the final verdict to `request_changes` (recorded as `verdict-source: enforcement` under the non-strict policies; under `strict` the mapping derives the same `request_changes` from the synthesized open blockers, so the source reads as findings-derived). This is the only synthesis the trace layer performs: a model-*claimed* `unmet` with no deterministic refutation stays disclosure-only (#1095), an unproven gap goes to the bounded evidence-repair continuation first ([Tool loop](tool-loop.md#evidence-repair-continuation-1145)), and a genuinely unverifiable row never forces a verdict — it just keeps the run from reading as clean.
- **The #854 `enforcement-location-copies-without-comparing` note is NOT a confirmed-unmet refutation.** Its predicate searched only the locations the reviewer cited, so it proves that *those* locations contain no comparison — it cannot prove the requirement is unenforced anywhere else in the implementation. A reviewer who cited the copy/assignment while the real comparison lives in another implementation location would otherwise be blocked on a false premise. The row therefore stays a repairable coverage gap: it keeps the trace incomplete (the run never reads as clean) and is offered to the bounded evidence-repair continuation ([Tool loop](tool-loop.md#evidence-repair-continuation-1145)) when that continuation runs — native tool loop, primary tier, default prompt, requirement-trace with a non-empty scope, budget left over; otherwise the gap stays disclosed as partial coverage. It never synthesizes a blocker and never flips the verdict.
- A valid `approve` publishes as a non-blocking `COMMENT` whenever trusted approval cannot be certified: incomplete/unknown review coverage, an unresolved/unavailable derived obligation, a fork PR without `approve-forks: true`, or unknown fork-ness. (`allow-approve` is deprecated and inert.) Withholding is an abstention and never turns itself into a blocking `request_changes`.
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
    verdict-policy: findings_severity_gated
    inline-findings: "true"
```

## `fail-on-request-changes` without a GitHub App

`fail-on-request-changes` (default `false`) fails the action step itself when the final verdict is `request_changes`, so a plain `GITHUB_TOKEN` workflow can use the step's own exit code as a merge gate without standing up a GitHub App for native approvals.

- Runs **after** publishing — the review comment and inline findings still land on the PR either way.
- Reads the same final verdict the `verdict` output reports: post-`verdict-policy`, post-evidence-blocker and tool-failure enforcement — not the model's raw verdict.
- `on-model-failure: notice` still passes the step: a model outage produces no verdict and must never wedge merges.
- A **degraded** review warns and passes — but only in two narrow cases: the verdict is the `on-model-failure: notice`, or the review ran on the **fallback** model with no evidence gathered and its own verdict was `request_changes`. A **primary** review that gathered no evidence still fails, and a `request_changes` forced by a deterministic layer (evidence blocker, tool-failure enforcement, required-check `mode: fail`, an incomplete requirement trace, or a verdict-policy escalation) always fails — degradation never outranks fail-closed policy. Set `fail-on-degraded-review: "true"` to fail on the two degraded cases as well.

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

Dependency-upgrade PRs (classification kinds `dependency_upgrade`, `k8s_manifest`, `renovate_chart_update`, `renovate_image_update`, plus the #1379 vendor-agnostic kinds `image_update`, `chart_update`, `platform_version_update`, `action_update`) whose diff carries detected dependency changes (image digest changes or plain tag/version bumps) get two bounded, deterministic surfaces — coverage **accounting**, never a vulnerability-scan verdict:

- A deterministic corpus section, `# Dependency Upgrade Coverage Accounting`, states per aspect what the harness itself established versus what is explicitly not checked. A missing advisory lookup is `not_checked`, never "no known vulnerabilities"; signature verification is never grounded in a successful image pull or a cosign example in release notes (especially one naming a different image than the one deployed).
- The reviewer answers with a structured `dependency_coverage` array — one object per aspect (`source_mapping`, `release_notes`, `advisories`, `signature_verification`, `relevance`), each with a closed-vocabulary `status` (`checked_no_match`, `finding_present`, `unavailable`, `not_checked`, `skipped`) and an optional bounded note. Normalization is fail-closed: an unknown status word is preserved as `invalid` and the rollup counts it as not checked; an aspect the answer never mentions renders as `not_checked`, so silence can never read as a completed negative check.

A deterministic rollup (`complete` / `partial` / `unavailable`) over the five aspects is written to the review artifact as `dependency_coverage_status`, carried in the published metadata marker (`dependency_coverage`, present only when the answer was emitted), the step-summary table, and an appended "Dependency Upgrade Coverage Accounting" section in the published review body. The accounting is purely informational: an evidence gap never creates a finding, never changes the verdict, and provenance or signature claims are never fabricated from unrelated release metadata.

## Declared material unknowns (#1835/#1973)

The verdict contract carries an optional `material_unknowns` array — the structured counterpart of the review body's *Unknowns or Needs Verification* section. #1973: the declaration surface carries merge-critical questions — ones whose unresolved answer prevents a defensible judgment about the pull request as a whole — and declaring one commits the verdict to `incomplete`; ordinary question-level uncertainty belongs in the *Unknowns or Needs Verification* prose and never drives the verdict alone. Each entry is one object: `subject` (a bounded one-sentence identity of the unresolved question) and `affects` — an optional repository-relative citation (`path` or `path:LINE`, the one canonical citation grammar) naming the location whose finding the question undermines, or null when the question ties to no specific location.

Normalization is fail-closed in the same direction as every model-authored structured key: key absence is "no declaration", an explicit null or empty array is a clean "none", and a present-but-unusable serialization collapses to one generic bounded subject — never to "no unknowns". A malformed `affects` citation drops only the association, never the subject.

The authoritative final disposition consumes the declarations as `reviewer_declared_unknown` evidence ruled by the reviewer. #1973 narrowed the review-wide veto: a genuine declaration under a completed verdict rides the ADVISORY projection — the question stays observable and never withholds or certifies on its own, because the model's explicit whole-review `incomplete` verdict is the semantic withholding decision (the disposition synthesizes one material abstention entry for it, and the published abstention still names each declared question). Only the fail-closed sentinel — a declaration the run cannot read — stays a MATERIAL entry. Round 4 adds one more: when enforcement relaxes the reviewer's `request_changes` into an `approve` (no defect survived), that approval is not the reviewer's completed decision, so their declared question stays MATERIAL and the relaxed review publishes INCOMPLETE/COMMENT. A relaxation with nothing declared still certifies. A declaration whose `affects` names the location of an open blocker/major finding that the deterministic verification boundary never positively grounded (`grounding_status` recorded per classified claim since #1835; "grounded", a capping path, or an evidence-provider signal is immune) undermines **that finding's** categorical authority — the disposition withholds as `incomplete`/COMMENT instead of `request_changes`, the finding keeps its severity and stays listed, and the matching finding is disclosed as `unverified_blocking_claim`. The undermining is per finding: an unrelated declared unknown never touches another finding's standing authority, and a declaration without an association never touches any finding. An association must resolve to exactly one suppressible candidate — a bare path over several undecided majors in one file, or a line shared by several findings, is ambiguous and suppresses nothing (every candidate keeps its standing authority; the fail-safe side is the surviving authority, never a wrongful block), and an explicit line never reaches a line-less finding. No subject-text matching exists anywhere in this path — the association is the reviewer's own structured answer, matched structurally by file and line.

## Demoted unverified claims (#1973)
The deterministic blocker-verification boundary checks each blocker/major claim against the source at the reviewed head. When it cannot check a claim (the file is unreadable, the read budget runs out, the cited evidence sits outside the window), it demotes the finding to minor and records `capped_from` with `grounding_status: unverified`. That status means "could not check", not "wrong".
The authoritative disposition reads the claim together with the reviewer's own verdict:
- The reviewer approved on their own: the claim is an ADVISORY `unverified_blocking_claim` disclosure beside the demoted finding. A discarded suspicion cannot veto a review the reviewer finished.
- Any other reviewer verdict, or a run whose provenance is missing: the claim stays a MATERIAL unknown and the review publishes INCOMPLETE/COMMENT, so an approve never certifies a claim the verifier never confirmed (#1016 through #1656).
- Enforcement relaxed the reviewer's `request_changes` into an `approve`: still MATERIAL — the relaxation is not the reviewer's decision.
Objective floors are unchanged: an open blocker/major the reviewer's own declaration leaves unresolved, a carried bot thread never reassessed (#1663), an unresolved mandatory requirement, unread material paths, failing exact-head CI, and unusable execution all stay material.

## On model failure

`on-model-failure` controls what happens when both the primary and fallback models fail to return a usable review:

- `notice` (default): publishes a visible `request_changes` notice explaining the review could not run. It never auto-approves and the `verdict` output is `request_changes`, but the notice counts as a degraded review, so `fail-on-request-changes: "true"` warns and passes it (set `fail-on-degraded-review: "true"` to fail instead). A gate of your own on the `verdict` output still sees `request_changes`.
- `fail`: fails the action step instead.
