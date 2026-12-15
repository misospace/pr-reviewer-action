# Migrating from v2 to v3

> **Note.** The later v4 cutover removed several v3 subsystems (the
> specialist/confidence lanes, smart escalation, claims, derived/risk lanes,
> and the old tool harness and loop). See [`docs/review-pipeline.md`](review-pipeline.md).

The v3 public Action API uses kebab-case IDs. The canonical, machine-readable
contract is [`../contracts/action-v3.yml`](../contracts/action-v3.yml), and
the root `action.yml` shipped to consumers is generated from it (`npm run
build` / `scripts/generate-action-yml.mjs`) — the live action already is the
v3 contract; there is no separate pre-cutover snake_case metadata left in
this repository.

## Upgrading from v2

This section is for a consumer updating an existing workflow from v2 to v3,
in the order to do it. Everything it references is documented in full below;
follow the links for the complete tables and rationale.

### 1. Prerequisites

v3 is a JavaScript action (`runs.using: node24`, `main: dist/index.js`):

- **GitHub-hosted runners** need nothing installed — the runner provides
  Node.
- **Forgejo** runners need **runner 9 or newer** with a job image that has
  **Node 22+** and `git` (Forgejo executes `node24`-declared actions with the
  job image's own Node; runners 6.3.1, 7 and 8 fail to load the action at
  all). See [Platform support](../README.md#-platform-support) in the
  README for the full platform support matrix.

### 2. Point the workflow at v3

Change `@v2` to `@v3` (or pin an exact `vX.Y.Z` tag/SHA — see
[Versioning](#8-versioning-floating-vs-pinned) below).

### 3. Rename inputs and outputs to kebab-case

Every v2 `snake_case` input and output that is *retained* in v3 has a
`kebab-case` counterpart with the same semantics and type. Rename these per
the [Retained inputs](#retained-inputs) and [Retained outputs](#retained-outputs)
tables. Two kinds of field are not a straight rename: fields with no v3
equivalent at all ([step 4](#4-drop-removed-inputs-and-outputs)), and
retained fields whose *default* changed on purpose
([step 6](#6-review-the-defaults-that-changed-on-purpose)) — the input or
output itself is still renamed the same way, only its default differs.

### 4. Drop removed inputs and outputs

A small set of v2 fields have no v3 equivalent — mostly incremental-review
state (see [#614 below](#5-the-full-review-only-change-614)) and inputs that
were already dead in v2. Remove them; see
[Removed fields](#removed-fields) for the complete list and the
migration action for each one.

### 5. The full-review-only change (#614)

v3 removes incremental PR review as a concept (#614/#615-#619). v2 could
review just the range since the last push (`review_scope:
auto|incremental|full`, with carried findings, `needs_full_review`, and
dirty-baseline escalation); v3 has exactly one review path: **an unchanged
diff/config still skips the model call for zero tokens, and anything changed
gets a full review of the current PR.**

Concretely:

- Remove `review_scope` — there is no replacement input; every changed
  review is a full review.
- Remove `escalate_on_dirty_baseline` — dirty-baseline escalation no longer
  exists.
- Stop reading `effective_review_scope`, `previous_head_sha`,
  `previous_base_sha`, and `baseline_clean` — none of this incremental
  baseline state is exposed anymore.
- Keep `skip-if-diff-unchanged` (v2: `skip_if_diff_unchanged`) for the
  zero-token unchanged-diff skip; it still carries the prior overall verdict
  forward. The `ai-review` label and `force-review: "true"` still force a
  fresh full review.
- Previous findings and evidence are not carried into a new review — a
  changed PR always gets a fresh, fully-informed review rather than a
  patched-together incremental one.

### 6. Review the defaults that changed on purpose

Most v3 defaults are unchanged from v2. A handful changed because the v3
recommended setup is meant to be a better out-of-the-box experience; set the
input explicitly to keep the old behavior. See
[Runtime and recommended defaults](#runtime-and-recommended-defaults-706)
for the full table, and [the strict verdict default](#the-strict-verdict-default-811)
for the most consequential one:

- **`verdict-policy`** defaults to `strict` (v2: `model`) — the published
  verdict becomes a deterministic function of the still-open findings and
  required-check coverage, instead of a passthrough of the model's own
  verdict. Set `verdict-policy: model` to keep v2's passthrough behavior.
- **`publish-mode`** defaults to `review_comment` (v2: `comment`) — reviews
  publish as a native GitHub review by default instead of a sticky issue
  comment.
- **`tool-mode`** defaults to `native_loop` (v2: `off`) — the model can use
  read-only tools during review by default.
- **`deep-review`** defaults to `auto` (v2: `false`) — specialist review
  passes run automatically for PRs the deterministic classifier flags as
  worth it.
- **`ci-status-check`** defaults to `true` (v2: `false`) — the review waits
  for CI by default; grant the workflow `checks: read`.
- **`on-model-failure`** defaults to `notice` (v2: `fail`) — a model failure
  posts a notice instead of failing the job.
- **`inline-findings`** defaults to `true` (v2: `false`) — findings get
  line-anchored inline comments by default.

Set any of these explicitly to reproduce v2 behavior exactly; the
`config-default-resolution` snapshots pin each v3 default.

### 7. Before/after example

```yaml
# v2
- uses: misospace/pr-reviewer-action@v2
  with:
    github_token: ${{ secrets.GITHUB_TOKEN }}
    ai_base_url: ${{ vars.LITELLM_URL }}
    review_routing_mode: smart
```

```yaml
# v3
- uses: misospace/pr-reviewer-action@v3
  with:
    github-token: ${{ secrets.GITHUB_TOKEN }}
    ai-base-url: ${{ vars.LITELLM_URL }}
    review-routing-mode: smart
```

Reading an output the same way, only the ID changed (hyphens are valid in
GitHub expression property dereferences):

```yaml
# v2
- if: steps.review.outputs.verdict == 'request_changes'
  env:
    REVIEW_MARKDOWN: ${{ steps.review.outputs.review_markdown }}
```

```yaml
# v3
- if: steps.review.outputs.verdict == 'request_changes'
  env:
    REVIEW_MARKDOWN: ${{ steps.review.outputs.review-markdown }}
```

### 8. Versioning: floating vs pinned

`@v3` is a floating major tag that always points at the latest `v3.Y.Z`
release; it is a convenient shorthand but not reproducible across time.
Production workflows should pin to a specific release tag (`@v3.0.0`) or a
commit SHA instead. See
[Version pinning and releases](../README.md#-version-pinning-and-releases)
in the README for the full versioning policy (what counts as a patch, minor,
or major bump) and how to subscribe to new releases.

## Runtime and recommended defaults (#706)

v3 is a JavaScript action (`runs.using: node24`, `main: dist/index.js`): GitHub-hosted runners need nothing installed, and the whole review runs in one process (precheck, review, publish). On Forgejo, use runner 9 or newer with a job image that has Node 22+ and `git`.

The defaults are the recommended setup, so a drop-in workflow sets only `ai-base-url`, `ai-api-key` and `ai-model`:

| Input | v2 default | v3 default |
| --- | --- | --- |
| `github-token` | required | the job token (`${{ github.token }}`) |
| `tool-mode` | `off` | `native_loop` |
| `tool-max-tokens-per-turn` | `400` | `16384` |
| `tool-turn-timeout-sec` | `60` | `180` |
| `deep-review` | `false` | `auto` |
| `ci-status-check` | `false` | `true` (grant `checks: read`) |
| `on-model-failure` | `fail` | `notice` |
| `ai-max-tokens` | `8192` | `16384` |
| `publish-mode` | `comment` | `review_comment` |
| `inline-findings` | `false` | `true` |

Set any of them explicitly to keep the v2 behavior; the `config-default-resolution` snapshots pin each v3 default.

## Retained inputs

| v2 input | v3 input |
| --- | --- |
| `github_token` | `github-token` |
| `repo` | `repo` |
| `pr_number` | `pr-number` |
| `ai_base_url` | `ai-base-url` |
| `ai_api_format` | `ai-api-format` |
| `ai_model` | `ai-model` |
| `ai_api_key` | `ai-api-key` |
| `ai_max_tokens` | `ai-max-tokens` |
| `ai_temperature` | `ai-temperature` |
| `ai_response_format` | `ai-response-format` |
| `ai_tokens_param` | `ai-tokens-param` |
| `anthropic_version` | `anthropic-version` |
| `ai_fallback_base_url` | `ai-fallback-base-url` |
| `ai_fallback_api_format` | `ai-fallback-api-format` |
| `ai_fallback_model` | `ai-fallback-model` |
| `ai_fallback_api_key` | `ai-fallback-api-key` |
| `ai_primary_retries` | `ai-primary-retries` |
| `ai_primary_retry_delay_sec` | `ai-primary-retry-delay-sec` |
| `on_model_failure` | `on-model-failure` |
| `fail_on_request_changes` | `fail-on-request-changes` |
| `fail_on_degraded_review` | `fail-on-degraded-review` |
| `verdict_policy` | `verdict-policy` |
| `non_blocking_finding_categories` | `non-blocking-finding-categories` |
| `inline_findings` | `inline-findings` |
| `inline_findings_max` | `inline-findings-max` |
| `validate_required_checks` | `validate-required-checks` |
| `required_check_validation_mode` | `required-check-validation-mode` |
| `review_routing_mode` | `review-routing-mode` |
| `ai_primary_model` | `ai-primary-model` |
| `ai_primary_base_url` | `ai-primary-base-url` |
| `ai_primary_api_format` | `ai-primary-api-format` |
| `ai_primary_api_key` | `ai-primary-api-key` |
| `ai_smart_model` | `ai-smart-model` |
| `ai_smart_base_url` | `ai-smart-base-url` |
| `ai_smart_api_format` | `ai-smart-api-format` |
| `ai_smart_api_key` | `ai-smart-api-key` |
| `ai_stream` | `ai-stream` |
| `ai_fallback_stream` | `ai-fallback-stream` |
| `allowed_source_hosts` | `allowed-source-hosts` |
| `related_code_context` | `related-code-context` |
| `related_code_max_bytes` | `related-code-max-bytes` |
| `linear_api_key` | `linear-api-key` |
| `linear_issue_prefixes` | `linear-issue-prefixes` |
| `linear_issue_timeout_sec` | `linear-issue-timeout-sec` |
| `linear_enable_for_forks` | `linear-enable-for-forks` |
| `system_prompt` | `system-prompt` |
| `system_prompt_file` | `system-prompt-file` |
| `system_prompt_mode` | `system-prompt-mode` |
| `review_verbosity` | `review-verbosity` |
| `standards_file` | `standards-file` |
| `standards_file_candidates` | `standards-file-candidates` |
| `publish_review_comment` | `publish-review-comment` |
| `publish_mode` | `publish-mode` |
| `allow_approve` | `allow-approve` |
| `allow_repo_policy_overrides` | `allow-repo-policy-overrides` |
| `approve_forks` | `approve-forks` |
| `cleanup_previous_native_reviews` | `cleanup-previous-native-reviews` |
| `upstream_link_mode` | `upstream-link-mode` |
| `context_limit_mode` | `context-limit-mode` |
| `model_context_tokens` | `model-context-tokens` |
| `primary_model_context_tokens` | `primary-model-context-tokens` |
| `smart_model_context_tokens` | `smart-model-context-tokens` |
| `primary_request_shape` | `primary-request-shape` |
| `smart_request_shape` | `smart-request-shape` |
| `repo_map_context` | `repo-map-context` |
| `repo_map_max_bytes` | `repo-map-max-bytes` |
| `pr_thread_context` | `pr-thread-context` |
| `pr_thread_max_bytes` | `pr-thread-max-bytes` |
| `review_threads_context` | `review-threads-context` |
| `review_threads_max_bytes` | `review-threads-max-bytes` |
| `deep_review` | `deep-review` |
| `deep_review_timeout_sec` | `deep-review-timeout-sec` |
| `deep_review_max_tokens` | `deep-review-max-tokens` |
| `deep_review_corpus_max_bytes` | `deep-review-corpus-max-bytes` |
| `enrichment_budget_sec` | `enrichment-budget-sec` |
| `image_digest_budget_sec` | `image-digest-budget-sec` |
| `evidence_providers_file` | `evidence-providers-file` |
| `sarif_files` | `sarif-files` |
| `sarif_max_findings` | `sarif-max-findings` |
| `evidence_provider_timeout_sec` | `evidence-provider-timeout-sec` |
| `evidence_provider_max_output_bytes` | `evidence-provider-max-output-bytes` |
| `evidence_provider_parallelism` | `evidence-provider-parallelism` |
| `evidence_blocker_enforcement` | `evidence-blocker-enforcement` |
| `evidence_enable_for_forks` | `evidence-enable-for-forks` |
| `tool_mode` | `tool-mode` |
| `tool_loop_wall_clock_sec` | `tool-loop-wall-clock-sec` |
| `tool_loop_summarize` | `tool-loop-summarize` |
| `tool_loop_summarize_max_tokens` | `tool-loop-summarize-max-tokens` |
| `tool_max_requests` | `tool-max-requests` |
| `primary_tool_max_requests` | `primary-tool-max-requests` |
| `smart_tool_max_requests` | `smart-tool-max-requests` |
| `tool_max_rounds` | `tool-max-rounds` |
| `tool_turn_timeout_sec` | `tool-turn-timeout-sec` |
| `tool_corpus_max_bytes` | `tool-corpus-max-bytes` |
| `tool_max_tokens_per_turn` | `tool-max-tokens-per-turn` |
| `tool_max_response_bytes` | `tool-max-response-bytes` |
| `tool_allowed_gh_api_repos` | `tool-allowed-gh-api-repos` |
| `tool_request_timeout_sec` | `tool-request-timeout-sec` |
| `search_url` | `search-url` |
| `tool_max_search_results` | `tool-max-search-results` |
| `tool_failure_enforcement` | `tool-failure-enforcement` |
| `tool_min_successful_requests` | `tool-min-successful-requests` |
| `tool_enable_for_forks` | `tool-enable-for-forks` |
| `tool_mcp_servers` | `tool-mcp-servers` |
| `tool_mcp_token` | `tool-mcp-token` |
| `tool_mcp_name_prefixes` | `tool-mcp-name-prefixes` |
| `ai_request_timeout_sec` | `ai-request-timeout-sec` |
| `ai_connect_timeout_sec` | `ai-connect-timeout-sec` |
| `ai_fallback_request_timeout_sec` | `ai-fallback-request-timeout-sec` |
| `ai_fallback_connect_timeout_sec` | `ai-fallback-connect-timeout-sec` |
| `platform` | `platform` |
| `forgejo_api_url` | `forgejo-api-url` |
| `forgejo_token` | `forgejo-token` |
| `forgejo_auth_method` | `forgejo-auth-method` |
| `forgejo_authorized_integration_audience` | `forgejo-authorized-integration-audience` |
| `forgejo_skip_permission_preflight` | `forgejo-skip-permission-preflight` |
| `skip_if_diff_unchanged` | `skip-if-diff-unchanged` |
| `force_review` | `force-review` |
| `rereview_label` | `rereview-label` |
| `comment_marker` | `comment-marker` |
| `ci_status_check` | `ci-status-check` |
| `ci_timeout_sec` | `ci-timeout-sec` |
| `ci_interval_sec` | `ci-interval-sec` |
| `ci_skip_on_timeout` | `ci-skip-on-timeout` |

One default differs on purpose: v2's `verdict_policy` defaults to `model`;
v3's `verdict-policy` defaults to `strict` (#811, below). Set
`verdict-policy: model` to keep the v2 passthrough.

`allow_approve` → `allow-approve` is still a retained input, but it is
deprecated and ignored — see
[Publish modes and approvals](#publish-modes-and-approvals) below.

`publish_review_comment` → `publish-review-comment` is also still a retained
input, but it is deprecated and ignored (#1158): see the sticky-comment
paragraph in [Publish modes and approvals](#publish-modes-and-approvals).

### Publish modes and approvals

`publish-mode: review_verdict` publishes the final verdict natively: an
`approve` verdict becomes a native approval for same-repository PRs (a
cross-repository PR additionally needs `approve-forks: true`), and a
`request_changes` verdict becomes a native blocking request. No
`allow-approve` opt-in is needed to publish the verdict.

`allow-approve` is **deprecated and ignored**. It is still accepted, so
existing workflows keep loading, but it gates nothing: absent, `false` and
`true` all produce the same published event, and setting it to anything
other than the default logs a deprecation warning. A v2 workflow that set
`allow-approve: "true"` to publish the verdict can simply drop the input.

`publish-review-comment` is **deprecated and ignored** (#1158). It is still
accepted so existing workflows keep loading, but the publish mode alone
decides publication in both the action entry and the `publish` CLI:
`publish-mode: comment` publishes and updates the sticky PR comment with no
legacy flag involved, and setting the input to anything other than the
default logs a deprecation warning. A v2 workflow that toggled the sticky
comment with `publish_review_comment: "true"` can drop the input and set
`publish-mode: comment` instead — with the mode alone, the sticky comment
now publishes where the unset flag left it silent.

> **Upgrading warning — native approvals are no longer opt-in.**
> Under v2, `publish-mode: review_verdict` published a native `APPROVE`
> only when `allow-approve: "true"` was set; the default was "no
> approval". In v3, `review_verdict` publishes the verdict — an `approve`
> verdict becomes a native approval on every same-repository PR — and no
> opt-in remains for that. A workflow that relied on the v2 default must
> select `publish-mode: review_blockers` (request changes on blockers,
> never approve) or `publish-mode: review_comment` (advisory only) to keep
> approvals off.

`publish-mode: review_blockers` is the new blockers-only mode: a review whose
verdict is `request_changes` publishes a native `REQUEST_CHANGES`, a review
whose verdict is `approve` publishes an advisory native `COMMENT`, and the
mode never publishes an approval. A workflow that wanted "request changes on
blockers, never approve" should select it instead of relying on
`allow-approve`.

`approve-forks` is unchanged: the separate, explicit cross-repository
approval opt-in, default `false`.

### Tier-aware tool request budget (#701)

`tool_max_requests` defaults to **empty** on both sides. The empty value is
resolved at tool-harness time into a tier-aware budget — primary ~24 in v3
(v2: ~16), smart route ~32, escalated (deep) up to 40, hard ceiling 50 —
instead of one undifferentiated ceiling. Explicit values override every tier (bounded to
1..50); `SMART_TOOL_MAX_REQUESTS` overrides on smart/escalated runs.
Precedence: `SMART_TOOL_MAX_REQUESTS` (smart/escalated) > `tool_max_requests`
> tier default. The v3 native tool loop must reproduce this resolution and
the exhaustion-aware behavior (remaining-budget notes on later loop turns,
low-budget pivot to blocker hypotheses, `tool-call-budget-exhausted` kept as
a distinct stop reason); the contract description for `tool-max-requests`
carries the same semantics.

While the port was in flight, the behavior was pinned by the
`tool-request-budget` snapshot boundary (#673): its recorded fixtures pinned
the (route, budget) each tier resolved to, and a mismatch failed the parity
harness. That boundary is history, not a live contract — the snapshot
fixtures and the harness were retired in #974. Today the resolution lives in
`src/tools/budget.ts` and is pinned by the focused v3 suites:
`tests-v3/budget.test.ts` (tier defaults, explicit values, and
`PRIMARY_TOOL_MAX_REQUESTS`/`SMART_TOOL_MAX_REQUESTS` override precedence)
and the harness tests in `tests-v3/tools-harness.test.ts` (the native loop's
exhaustion-aware behavior and its distinct stop reasons), so #678 cannot
regress to a single undifferentiated request ceiling.

### Size-scaled default and honest partial coverage (#810)

When no explicit override wins, the v3 default is **size-scaled**: it is
derived from the PR's changed-file count, changed lines (additions +
deletions, pr.json totals with the `pr-files.json` manifest as fallback),
and the number of specialist leads across the `specialist-{role}.json`
artifacts — `ceil(files/4) + ceil(lines/400) + 2*leads` — floored at the
route's tier default and capped at the hard ceiling (50). The floor keeps a
small PR's budget byte-identical to the pre-#810 tier default, and the
existing wall-clock and per-round budgets still bind. Precedence is
unchanged: `SMART_TOOL_MAX_REQUESTS` (smart/escalated) >
`PRIMARY_TOOL_MAX_REQUESTS` (primary) > `tool_max_requests` > the
size-scaled default. The derivation reads only diff sizes and lead counts —
provider, model, and forge never enter it. When the scaled derivation does
not exceed the tier default, the #702 provenance `source` stays
`tier-default`; when it does, it reports `size-scaled` (a new
`tool_budget_size` artifact field records the exact signal either way).

The scaling is v3-only by design: the v2 resolver stayed at the flat tier
default through #681. During the migration, the retired `tool-request-budget`
snapshot fixtures (#673) pinned the shared range — their cases carried env
only (no workspace artifacts), so tier defaults, explicit values, and
override precedence resolved identically — but that boundary is history, not
a live contract: the harness was retired in #974. Both the shared range and
the scaling itself are pinned today by v3-only tests (`tests-v3/budget.test.ts`,
the harness tests in `tests-v3/tools-harness.test.ts`). Per #810's acceptance, the
default is to be measured on `evals/corpus-human-findings.json` (3 runs per
arm) before shipping; that measurement is part of the #681 release qualification (the scaled default only reaches consumers at the v3 release).

When the native loop stops on ANY budget — `tool-call-budget-exhausted`,
`max-rounds`, or `wall-clock-exceeded` — the harness now also records a
deterministic `partial_coverage` artifact field, folded from the loop's own
executed-call log against the changed-file manifest and the specialist lead
artifacts (never from the model): which changed files no successful
workspace-content read covered (`read_file`/`git_blame` by exact path,
`git_grep` by a file-scoped path or a match line — discovery, API, and web
calls never count), and which specialist leads were never resolved (a lead
resolves when its file was read; a lead without a file path reports as
unresolved on a budget stop). A budget stop that left nothing unread
records nothing. The publish layer renders this as a short, deterministic
"Partial Coverage Notice" section near the top of the published body
(inserted after sanitization, so it is action-owned and cannot be stripped
or forged), and the metadata marker records it additively: two new keys,
`coverage: "partial"` and `coverage_stop_reason`, appended at the END of
the marker's fixed insertion order. Runs with complete coverage serialize
byte-identically to the pre-#810 marker; the #680 `metadata-markers` parity
fixtures need no divergence because they never set coverage. Presentation
beyond the notice (e.g. demoting clean approves) is #811's.

### Measuring the tool budget (#847)

#810's size-scaled default cannot be A/B'd from the human-findings corpus
alone: the specialist-lead count that decides whether size scaling actually
exceeds the tier floor is only known at run time, not from a PR's diff shape
(see #847). Instead, every review now records the #702 budget provenance
plus size and stop-reason telemetry, so the source/exhaustion/coverage
relationship can be measured directly from production reviews:

- **`tool-harness.json` / `tool-harness.smart.json`** (workspace artifacts):
  `tool_budget_tier` (route), `tool_request_budget` (effective budget),
  `tool_budget_source` (provenance: `primary-override` | `smart-override` |
  `explicit` | `tier-default` | `size-scaled`), `tool_budget_configured`
  (the winning explicit integer, `null` for derived defaults),
  `tool_budget_size` (`{changed_files, changed_lines, specialist_leads}`,
  omitted when every component was zero), `stop_reason`, and
  `executed_request_count` (tool calls actually executed against the
  budget). The embedded `tool_loop_telemetry.budget` object carries the same
  source/effective/configured/size fields plus `usage.tool_calls_executed`
  and `usage.rounds_used`.
- **The published review's metadata marker** (`<!-- ai-pr-reviewer:{...}
  --> `, no artifacts needed): `tool_budget` (the effective budget),
  `tool_budget_source`, `tool_calls` (calls executed), and `tool_stop_reason`
  (the loop's own stop reason, recorded on every harness run), appended
  additively at the end of the marker's fixed key order — a run with no tool
  harness (`tool_mode=off`, or an abort before the budget was resolved)
  omits them and serializes byte-identically to the pre-#847 marker.

To tally recent reviews by budget source without touching artifacts, pull
the managed comments off recent PRs and grep the marker (`<owner>/<repo>`,
replace with the target repo):

```bash
gh api "repos/<owner>/<repo>/issues/comments?per_page=100" \
  --jq '.[].body' \
  | grep -o '<!-- ai-pr-reviewer:{[^>]*} -->' \
  | grep -o '"tool_budget_source":"[a-z-]*"' \
  | sort | uniq -c
```

Cross-reference `tool_budget_source":"size-scaled"` runs against
`tool_stop_reason` on the same marker line to compare budget-exhaustion
rates versus `tier-default` runs, per #847's proposal. `tool_stop_reason`
lands on every harness run, so a budget stop whose coverage the #921
corpus-diff credit completed is counted too — `coverage":"partial"` /
`coverage_stop_reason` alone miss those (they record only confirmed gaps).
The observational comparison stays confounded by PR size and lead count
(the variables that select the budget source), so read it alongside #681's
treatment/control measurement, not as its replacement.

## New inputs

Inputs with no v2 implementation.

| v3 input | Default |
| --- | --- |
| `harness-obligations` | `false` |
| `requirement-trace` | `false` |
| `claim-falsification` | `false` |
| `equivalent-paths` | `false` |
| `equivalent-paths-max-bytes` | `6000` |
| `fallback-model-context-tokens` | empty |
| `rereview-command` | `/ai-review` |
| `review-triage` | `false` |
| `review-triage-routing-mode` | `off` |

## New outputs

Outputs with no v2 implementation.

| v3 output | Description |
| --- | --- |
| `review-result` | The metadata marker's `review_result` state (`clean`/`findings`/`partial`/`issues`), additive alongside `verdict` (#873). `verdict: approve` with `review-result: partial` is not an approval; gate merges on both, never on `verdict` alone. |
| `incomplete-reason` | Why coverage is incomplete: `execution` / `requirement_trace` / `both` / `none` (#954). Distinguishes a finished review with an unverified requirement from a review that stopped early; `review-result` stays `partial` for both. |
| `review-triage-decision` | Opt-in human-review triage answer (#1003): `not_required` / `required` / `unknown`, or empty when `review-triage` is disabled. Fail-closed: a missing or malformed answer, or a `not_required` with no usable supporting reason, is `unknown` — never a confident negative. Advisory only — it never changes the verdict, the findings, or any tool/evidence/fork access. |
| `review-triage-reason` | The evidence behind `review-triage-decision` (#1003), possibly empty, or empty when `review-triage` is disabled. Redacted before publication. |
| `review-triage-routing` | Deterministic reviewer-routing status (#1005) when `review-triage-routing-mode` ran: `not_required` / `no_targets` / `invalid` / `advisory` / `request` / `fork_blocked`. Empty when triage or routing is off. The review-step output reports the intent; the published review additionally reports the publish-time outcome (`requested` / `request_failed`). |

`review-triage` (#1003) is operator-only (repository config can never switch a
review behaviour on) and review-only: it asks the reviewer one extra question
and grants nothing, so it has no `*-enable-for-forks` sibling. Disabled, both
outputs stay empty ("did not run"), the assembled prompt is byte-identical to
pre-#1003, and the published review gains no section — a disabled run is
distinguishable from one that ran and answered `unknown`.

`review-triage-routing-mode` (#1005) is an operator-only layer on top of
`review-triage`: `off` (default), `advisory`, or `request`. The model may select
only the LOGICAL routing targets declared in the trusted base-ref file
`.github/pr-reviewer-routing.yml` (`.pr-reviewer-routing.yml` as a root-dotfile
fallback); deterministic action code maps those ids to concrete GitHub
users/teams. The model can never name a GitHub identity, and an unknown or
unconfigured target, or any uncertain state, causes no mutation. Requests are
idempotent and additive only (existing reviewers are never removed), `advisory`
dogfoods the plan without mutating, and fork pull requests never mutate. It has
no `*-enable-for-forks` sibling and no `repo-configurable` key.

`requirement-trace` depends on a bundled prompt fragment that asks the model to
emit the trace fields. With `system-prompt-mode=replace` that fragment is
suppressed, so a replacement prompt that does not emit the trace fields fails
closed: rows become `unverifiable` and coverage `incomplete` — safe but
surprising.

## Retained outputs

| v2 output | v3 output |
| --- | --- |
| `verdict` | `verdict` |
| `verdict_source` | `verdict-source` |
| `required_checks` | `required-checks` |
| `review_route` | `review-route` |
| `escalation_reason` | `escalation-reason` |
| `findings` | `findings` |
| `review_markdown` | `review-markdown` |
| `analysis_engine` | `analysis-engine` |
| `should_review` | `should-review` |
| `skip_reason` | `skip-reason` |
| `diff_fingerprint` | `diff-fingerprint` |
| `ci_status_skipped` | `ci-status-skipped` |
| `ci_status_final` | `ci-status-final` |
| `cache_hit_ratio` | `cache-hit-ratio` |
| `tool_calls` | `tool-calls` |

Hyphenated Action output IDs are referenced with normal property syntax, for
example `${{ steps.review.outputs.review-markdown }}`. GitHub Actions property
deref names allow hyphens; #670's runner test also exercised kebab-case output
IDs through native and composite actions.

## Removed fields

These v2 fields have no v3 ID or compatibility alias:

| v2 field | Kind | Migration |
| --- | --- | --- |
| `review_scope` | Input | Remove it. Every changed review uses the full current PR; use `skip_if_diff_unchanged` for the unchanged-diff skip. |
| `escalate_on_dirty_baseline` | Input | Remove it. Dirty-baseline escalation no longer exists. |
| `effective_review_scope` | Output | Stop consuming it. No replacement; reviews use the full current PR. |
| `previous_head_sha` | Output | Stop consuming it. Incremental baseline state is no longer exposed. |
| `previous_base_sha` | Output | Stop consuming it. Incremental baseline state is no longer exposed. |
| `baseline_clean` | Output | Stop consuming it. Dirty-baseline state is no longer exposed. |
| `tool_planning_timeout_sec` | Input | Remove it and use `tool_turn_timeout_sec`. |
| `tool_planning_max_context_bytes` | Input | Remove it and use `tool_corpus_max_bytes`. |
| `tool_planning_max_tokens` | Input | Remove it and use `tool_max_tokens_per_turn`. |
| `escalate_on_incomplete_required_checks` | Input | Remove it. Deprecated since #721; no longer affects escalation. |
| `escalate_on_fast_request_changes` | Input | Remove it. Deprecated since #721; no longer affects escalation. |
| `escalate_on_fast_low_confidence` | Input | Remove it. Deprecated since #721; no longer affects escalation. |
| `escalate_on_tool_or_evidence_blockers` | Input | Remove it. Deprecated since #721; no longer affects escalation (deterministic evidence/tool enforcement is unaffected). |
| `escalate_on_tool_planning_failure` | Input | Remove it. Deprecated since #721; no longer affects escalation. |
| `escalate_on_risk_flags` | Input | Remove it. Removed in v3 by #965: deterministic direct-smart pre-routing contradicted the primary-first policy. `review-routing-mode: auto` now always starts on the primary model; the smart model is reached only via the reviewer-requested post-primary path (#721). `route_signals` remain available for specialist role selection, required checks, and telemetry. |

The `tool_planning_*` inputs are currently deprecated fallback inputs in v2
and are removed in v3. They are intentionally not copied into the v3 contract.
Since #1255 the v3 runtime no longer honors the legacy `TOOL_PLANNING_*` env
names either: set the replacement inputs (`tool_turn_timeout_sec`,
`tool_corpus_max_bytes`, `tool_max_tokens_per_turn`) instead — a stale env
variable is silently ignored.

The `escalate_on_*` inputs above are also currently deprecated in v2
(accepted for backward compatibility since #721 but already inert — they no
longer trigger escalation, which is reviewer-requested only via the
structured `smart_review_requested` verdict field). #777's moderate input
trim drops this dead weight from the v3 contract too; they are not copied
forward under any name. #965 completes that arc: `escalate_on_risk_flags`
— the one `escalate_on_*` input v3 still carried as a live pre-routing
control — is removed as well, and `review-routing-mode: auto` means
primary-first (the initial review always runs on the primary model; smart
is reachable only through the reviewer-requested post-primary path).

## Repository config (#727, adopted for the Action by #777)

The v3.0.0 Action reads an optional repository-owned config file — same
schema and trust rules as the #727 self-hosted operator design — instead of
requiring every knob to be a workflow input. See
[`docs/repository-config.md`](repository-config.md) for the file locations,
the precedence rule, and the full list of keys a repository may set.

As part of the same change, these rarely tuned byte caps are
`repo-configurable: true` in the v3 contract: a repository config file may
narrow them below the operator's workflow-level ceiling (their explicit
value, or the contract default when unset). They remain ordinary workflow
`with:` inputs — the operator's workflow input is always the ceiling, and
repository config can only narrow it, never replace or exceed it: `related_code_max_bytes`,
`repo_map_max_bytes`, `pr_thread_max_bytes`, `review_threads_max_bytes`,
`deep_review_corpus_max_bytes`, `tool_max_response_bytes`.

`primary_tool_max_requests` and `smart_tool_max_requests` are deliberately
**not** repo-configurable: their default is an empty string on purpose (a
tier-aware budget resolved at harness time), so there is no config-time
ceiling to narrow against — see `docs/repository-config.md` for why falling
back to the type's hard range would be unsafe.

## The strict verdict default (#811)

Under the v3 default `verdict-policy: strict`, the published verdict is a
deterministic function of the normalized still-open findings and the
required-check coverage. The model's verdict is an input to that mapping,
not the final answer:

| Highest open severity | Coverage | Published verdict | Marker `review_result` |
| --- | --- | --- | --- |
| blocker or major present | any | `request_changes` | `issues` |
| none, minor or info only | incomplete | `approve` | `partial` |
| none, minor or info only | complete | `approve` | `findings` when any open finding exists, else `clean` |

`review_result: partial` means the review's own coverage is incomplete —
either `required_checks: incomplete` or a #810 tool-loop coverage gap — and
that state (#873) can never publish as a native `APPROVE`, under any
`verdict-policy` and any `publish-mode`: the `verdict`/`review_result`
fields above are the deterministic artifact, but `publish-mode:
review_verdict` downgrades an `approve` with `review_result: partial` to a
`COMMENT` event (never `REQUEST_CHANGES`, which stays reserved for blocking
findings or a fail-closed enforcement layer), `publish-mode: review_blockers`
never publishes an approval at all, and `comment` mode swaps its "APPROVE"
recommendation header for an "INCOMPLETE" one so the rendered body can never
contradict the actual review outcome.

The `review-result` action output (#873, additive — see "New outputs" above)
carries this same marker state, since the `verdict` output's value set
stays `approve`/`request_changes` unchanged: **`verdict: approve` with
`review-result: partial` is not an approval; gate merges on both, never on
`verdict` alone.**

- Minor and info findings can never request changes on their own; a model
  `request_changes` backed only by them publishes as the non-blocking state
  (the regression row of the verdict table in
  `tests-v3/strict-verdict.test.ts`).
- Enforcement overlays (evidence blockers, tool-harness failure,
  min-successful, `required_check_validation_mode=fail`) run after the
  coverage pass and still force `request_changes`; the mapping never
  relaxes a forced verdict.
- The mapping runs last in the enforcement pipeline, so the findings it
  decides on are the final still-open set — the same normalized array the
  publish step renders and the `findings` output carries, including threads
  the #770 settlement pass re-emitted. "Still-open" is that one set; there
  is no second open-findings state to reconcile (#792). #812 (separate
  change) fixes the stale-carried-verdict fingerprint; this change only
  consumes the resolved set.
- When the mapping overrides the model's verdict, the review says so in one
  line — `_Verdict set from open findings (verdict_policy=strict): …_` —
  exactly as `findings_severity_gated` discloses its own overrides. The
  `verdict-source` output stays in the existing `model`/`findings`
  vocabulary.
- The published review renders the coverage gap and the still-open findings
  near the top of the body — severity counts on the verdict line in comment
  mode, a `### Findings (…)` table with one row per finding — so an approve
  with findings never reads as clean (#752). Messages are redacted,
  upstream-neutralized and table-escaped; the table caps at 50 rows with a
  visible "N more" line.
- The metadata marker's `review_result` distinguishes `clean`, `findings`
  and `partial` beside the v2 `issues`. The unchanged-diff carry-forward
  consumes the new values: `findings` and `partial` carry an `approve`,
  like `clean`.

`verdict_source` under strict remains `model` when the published verdict
equals the model's and `findings` when the mapping overrode it.

### Opting out

Consumers that gate merges on the model's own verdict set:

```yaml
verdict-policy: model
```

Under `model` (and under `findings_severity_gated`), v3 keeps today's
behavior: the binary `clean`/`issues` marker, no findings section, no
coverage-gap notice, and the model verdict passthrough (with
`findings_severity_gated`'s existing blocker escalation). The `verdict`
output remains `approve` | `request_changes` under every policy.

The default change is pinned by `tests-v3/config.test.ts`.
The publish-side rendering and marker states are v3-only behavior covered by
`tests-v3/strict-verdict.test.ts`; the enforcement-pipeline boundary exercises
the unchanged policies.

## Contributor notes: migration history

Everything below this point is contributor-facing history of the v2 → v3
TypeScript port itself (parity boundaries, port-by-port notes, the removed
shadow-comparison tooling, and the teardown sequencing). It is not needed to
upgrade a workflow — see [Upgrading from v2](#upgrading-from-v2) above for
that. It is kept for anyone auditing how a specific behavior was proven
equivalent, or bisecting a regression back to its port. The v2 scripts,
`tests/parity_runners/` files, and the snapshot harness it names were removed
in the #706 teardown and #974; the v3 sources and the focused `tests-v3/`
suites are what remain.

## Boundary fixtures (historical; harness retired in #974)

The v2→v3 boundary fixtures under `tests/fixtures/parity/` and the snapshot
harness that compared them (`tests/parity_harness.py`) were retired in #974.
The per-boundary notes below record what each boundary proved while the port
was in flight; they are history, not a live contract. Current behavior is
pinned by the focused `tests-v3/` suites.

The `config-default-resolution` fixtures resolve v2 `action.yml` env-block
expressions (plain `inputs.x`, `a || b` chains, the `x != '' && x || y`
legacy-fallback idiom; `github.*` context terms come from the fixture's
`ambient` map; unmodelable expressions are skipped and reported as
`unresolved_bindings`). Inputs the v2 pipeline never transports through the
resolved environment are mechanically scoped out of this boundary and
reported as `excluded_keys`. The v2 `github_token` binding is read through
`GH_TOKEN` (config.sh's `GH_TOKEN:-${GITHUB_TOKEN:-}` fallback). Secret
values are redacted in the snapshots.

### The `precheck-decision` boundary (#674)

Compares the full precheck decision path: the v2 production stack
(`scripts/check_review_needed.sh` + `pr_reviewer.precheck` +
`scripts/build_selection_fingerprint.py`, with platform I/O served through
the real platform seam stubs) versus the v3 TypeScript modules under
`src/platform/` and `src/precheck/` (`node dist/index.js precheck-fixture`).
Fixtures under `tests/fixtures/parity/precheck/` cover unchanged and changed
fingerprints, changed linked-issue labels, changed Linear priority/labels,
failed metadata lookups, fork-disabled private lookups, forced rereview,
unrelated-label no-ops, superseded heads, and GitHub vs Forgejo — each
compared over the exact `$GITHUB_OUTPUT` key/value surface.

The selection-signature hash is determinate when metadata is available.
When a fixture declares `"selection": "unavailable"`, the conservative
per-run-unique sentinel makes the config-hash half nondeterministic by
design: it must never match a stored marker, while the diff half and
forced-review decision remain meaningful. Fixtures also cover missing input,
unsupported platforms, and Forgejo permission refusal modes.

### The #812 consistent re-reviews change

v3 fixes the stale carried verdict: when the diff/config fingerprint matches
(`skip_if_diff_unchanged`) and the carried verdict is `request_changes`, the
precheck re-reads the external-CI conclusion through the platform adapter's
`externalChecks` seam and compares it with the `ci_state` recorded in the
managed marker. A changed conclusion, a transient/unknown read, or a
pre-#812 marker without a stored state forces a fresh review (fail closed) —
CI turning green can no longer leave a stale CHANGES_REQUESTED stuck until
the next push. A carried `approve` is never re-checked (the CI check itself
gates merges), and adapters without the read seam (the parity fixture
surface) keep the exact v2 skip, so the `precheck-decision` boundary is
unchanged. The marker gains an optional trailing `ci_state`
("success" | "failure" | "pending" | "none") written by the publish path;
markers without it serialize byte-identically to before. #792's
resolved-blocker gate needs no code change in v3 — the incremental
carry-forward it lived in was removed with #619, and the thread-settlement
path already prunes `fixed` threads from the open findings (pinned by
regression tests).

### The #812 thread-severity and superseded-discussion change

Two consistency fixes complete #812 (the CI-aware skip and the post-CI
metadata refresh above were the first half):

- **Thread settlement runs, and re-emission keeps the original severity.**
  The v3 pipeline used to read `review-threads.json` /
  `human-reviews.json` with an object-only reader, so the #770/#774
  settlements never received their input and never ran. They run now. A
  re-emitted finding carries the thread's original severity — the severity
  the enforcement view parsed from the managed finding comment the bot
  posted (`**Minor (tests):**`, `**⚠️ Major:**`, `**🛑 Blocker …**`) —
  defaulting to minor when it cannot be determined and never escalating.
  Under `strict`, Minor/Info-only re-emissions therefore leave an approve
  standing (`review_result: findings`); only still-open major/blocker
  threads can drive `request_changes`. Under
  `findings_severity_gated` the settlement's blocker escalation is
  unchanged (v2 parity).
- **Current PR metadata outranks earlier discussion.** The corpus places
  `# Linked Issue Context` before every discussion section (PR
  conversation, review threads, human reviews), immediately after the PR
  metadata that carries the body. Each metadata pass consumes ONE atomic
  body snapshot from the platform seam's optional `getPrBodyRevision`: on
  GitHub a single GraphQL document carries `body` and `lastEditedAt` (the
  body's own edit instant — it moves only on description edits, is null
  when the body was never edited; the REST `updated_at` moves on every
  push or comment and is deliberately NOT used). The snapshot's body is
  the authoritative description the corpus presents, and the same
  `editedAt` is the only cutoff both discussion renderers of that pass
  label with: comments older than it read "earlier discussion (may be
  superseded by the current description)" and the section header states
  that the current description and linked issues are authoritative. A
  backend without the snapshot seam — or a failed or malformed read —
  presents the REST-fetched body and labels nothing: a cutoff is never
  paired with a body it does not describe, so generic activity can never
  make a blocking claim look superseded. A v3-only prompt rule tells the
  reviewer that a claim in earlier discussion which the current
  description or a linked issue overrides is not a blocker; the rule is
  (idempotently) reapplied after the post-CI metadata refresh, which
  fetches a fresh atomic snapshot the same way, so discussion that
  appeared while CI ran is covered too. The snapshot and the rule are
  consumed only by the v3 run pipeline, so the v2-shared rendering and
  every parity boundary stay byte-identical.

### The `conversation-rendering` boundary (#678)

Pins the v3 `Conversation` port (`src/model/conversation.ts`) against
`pr_reviewer.conversation`. Fixtures are declarative op scripts
(`add_user` / `add_assistant_text` / `add_assistant_tool_calls` /
`add_tool_result` / `add_system_note` / `add_turn_note` /
`truncate_oldest_tool_results` / `summarize_oldest_tool_results`) with
`emit` (per-API `toRequestPayload` options) and `introspect` (turns, open
tool-call ids, approx tokens). Both sides (`tests/parity_runners/v2_conversation.py`
and `node dist/index.js conversation-fixture`) replay the identical script
and dump one JSON: payloads, introspection, and — when the fixture carries
`dedup` — the `dedupe_verdict_corpus` result (byte-duplicate drop, partial
overlap non-drop, Related Code continuation headers, headerless blobs).
Everything is deterministic; nothing is scrubbed.

### The `escalation-decision` boundary (#678)

Compares the v2 `pr_reviewer.escalation` (run over temp-file artifacts,
exactly as production invokes it) against the v3 in-memory ports in
`src/routing/escalation.ts`. Each fixture carries the four production dicts
(`output` / `classification` / `evidence` / `harness`) plus the five
telemetry flags, and both sides emit `requested` / `reason` / `escalate` /
`reasons` / `low_confidence`. Covers the #721 strict-boolean contract
(string `"true"`, `1`, and prose never request), reason kept vs dropped,
each telemetry reason firing in isolation, the #750 structured-coverage
path (grounded `not_applicable` is not incomplete; `unresolved` is), the
legacy keyword fallback, environmental-only vs substantive Unknowns, stub
reviews, evidence blockers, all-failed tool results, and planning failure.

### The `tool-loop` boundary (#678)

Drives the v2 `pr_reviewer.tool_loop.drive_tool_loop` and the v3
`driveToolLoop` over the same scripted transcript: a queue of raw model
responses (including a `{"raise": ...}` transport-error form), per-call
executor results, an optional summarizer queue, and an explicit `clock`
array replacing `time.monotonic` so wall-clock stops are deterministic.
Both sides print the same `{outcome, messages, payload_last}` JSON;
`elapsed_sec` is intentionally not emitted. Fixtures cover no-tool-call
degradation, model-stop after calls, max-rounds exhaustion, mid-round
budget exhaustion, duplicate-call dedup, malformed arguments, mixed
error/dup/exec rounds, wall-clock stop, request error, compaction
(truncate path, summarize path, summarize-fail → truncate fallback),
Anthropic `tool_use` extraction, and OpenAI nested function form.

### What #678 removed from the required Python runtime surface

With the routing/escalation/conversation/tool-loop ports, the entire
native-loop review runtime now exists in TypeScript (`src/routing/`,
`src/model/conversation.ts`, `src/tools/`): tier profiles, direct smart
routing, the #721 reviewer-requested escalation contract, the fallback
availability path, the conversation state machine, the read-only executor
catalogue with its guards, the MCP client, the loop driver, the planning
context, the in-conversation verdict turn, and the #702 telemetry object.
During the migration, the Python side of these modules served as the
comparison implementation for the boundaries above; the #681 orchestrator
cutover replaced the v2 production wiring. Remaining Python-only runtime
after #678 (the #680/#706 backlog) was the v2 publish/precheck shell pipeline
and the platform `gh` subprocess seams behind `scripts/platform_api.sh`.

### The deep-review specialist runtime (#776)

`src/specialists/` is a byte/behavior-exact port of the deep-review
specialist runtime: `pr_reviewer/specialists.py` (normalize/parse contract,
fence-safe markdown rendering, the #758 adversarial-correctness contract),
`pr_reviewer/specialist_corpus.py` (the bounded #632 corpus builder and its
#758 author-blinded `adversarial_correctness` variant), and the concurrent
runner half of `scripts/run_specialists.py` (per-role payload construction,
the three #635 execution shapes, the completion-overrun retry, request
metering). The port is transport/filesystem-agnostic by design — the caller
supplies a `requestFn` and receives artifacts to persist, matching the
#678 routing/tool-loop modules — so the orchestrator can wire its workspace
writer and the `gates.ts` `specialists` branch. `src/tools/harness.ts`'s `renderSpecialistLeads` seam is wired
to the real `renderSpecialistLeadsSection` port. The migration's retired comparison boundaries were `specialist-corpus`,
`specialist-payload`, and `specialist-normalize`; those parity fixtures and
runners were removed with the historical harness.

### The `enforcement-pipeline` boundary (#680)

Compares the full deterministic enforcement pipeline: the v2 production
composition (`apply_verdict_policy` → `apply_required_check_validation` →
`apply_all_enforcement`, over cwd-relative artifacts exactly as
`scripts/sections/config.sh::apply_all_enforcement_wrapper` invokes them)
versus the v3 ports in `src/enforcement/` (`node dist/index.js
enforcement-fixture`). The retired parity fixture set carried the parsed
`ai-output.json` artifact plus the optional evidence,
tool-harness, review-thread, human-review, and classification inputs, and
both sides emit the resulting artifact, the `completeness.json` result, the
required-checks status, and the applied-enforcement count (canonicalized
with sorted keys). Covers the model-policy no-op, #773-era blocker
escalation, #775 opt-in non-blocking category capping (with the
security-flag exemption and the unresolved-check relaxation gate), evidence
blockers, tool-harness failure and min-successful overlays, #770 thread
settlement (downgrades, re-emitted `thread_id` findings, blocker
escalation), #774 human change-request settlement, malformed/missing
structured coverage, and the enforced banner normalization.

The #680 contract change is that when the model emits no structured
required-check dispositions, v2 fell back to the legacy shallow keyword
match; v3 is structured-authoritative and treats key absence as
conservatively unresolved (`key-absence-legacy-bridge`).

### The `requirement-coverage` boundary (#680)

Pins the #624 requirement-coverage fold (`pr_reviewer.requirement_coverage`
versus `src/enforcement/requirement-coverage.ts`) over the tolerant ledger
load: evidence-gated credit, `not_applicable` downgrades, invariant
verification kinds, duplicate/out-of-ledger/invalid-kind errors, and the
visible caps.

### The publication boundaries (#680)

Three boundaries pin the publish path:

- `review-sanitize` — reserved-marker stripping, upstream-link
  neutralization (`inert`/`togithub`) with inline-code-span preservation,
  and fence-aware empty-conditional-section stripping (`src/publish/sanitize.ts`
  versus the three production scripts).
- `inline-findings` — `scripts/build_review_comments.py` versus
  `src/publish/inline-findings.ts`: diff-position mapping for both the
  GitHub (`line`/`side`) and Forgejo (`new_position`) backends, anchor
  validation, `thread_id` dedup, caps, redaction, and body sanitization.
- `metadata-markers` — marker serialization (fixed key order, conditional
  fields, `escalation_reason` array, numeric `cache_hit_ratio`), preamble
  emission, managed-body detection by content prefix, and reserved-marker
  stripping that keeps model output from forging action-owned markers.

The publish *orchestration* (mode dispatch, head re-check, approval
guardrails, cleanup sequencing, output writing) is covered by `tests-v3/publish.test.ts`
and `tests-v3/outputs.test.ts` over a mock platform seam rather than a
bash-vs-TS boundary: the v2 side was a shell dispatcher whose observable
behavior depended on `gh`/`forgejo` subprocess stubs.

### The `platform-normalization` boundary (#706)

Historically pinned the platform read seams: raw GitHub REST/GraphQL and
Forgejo `/api/v1` responses from the retired route-table fixtures were served
to the real v2
seam — `scripts/platform_api.sh`, `forgejo_backend.py` via `_forgejo_py`,
`gh_api_call`, and the `pr-files.json` jq projection read from
`scripts/sections/context.sh` — through stub `gh`/`curl` binaries, and to
the v3 adapters through an injected fetch (`node dist/index.js
platform-normalization-fixture`). Both sides emit each read's `{ok, data}`
as order-preserving ASCII JSON, the byte-significant artifacts (the
`pr-files.json` line, the external-checks line, the raw diff), and the
request log. Each fixture also recorded its expected output, pinned against
the v2 side by the since-removed `tests/test_platform_normalization_goldens.py`.

v2 quirks retained by v3: a failed Forgejo issue fetch is a successful
read of `null`; a failed Forgejo file, comment or review listing is an empty
list; a failed or unparseable commit-status read folds to `[]` ("no external
CI") rather than to the empty transient signal; and the Forgejo
conversation branch is newest-first while GitHub's is oldest-first.

### Tangled resolution and the experimental backend (#583–#592)

`platform` resolution accepts `tangled` on the v3 seam
(`src/platform/resolve.ts::resolvePlatform`) with the semantics the v2
seams had: an explicit `tangled` requires a non-empty `TANGLED_REPO_DID`
(the repository *owner* DID; descriptive failure when missing), and `auto`
checks `TANGLED_REPO_DID` first so a Spindle runner is never misclassified
as Forgejo merely because its server URL is non-GitHub. The
unsupported-value diagnostic reads
`unsupported PLATFORM '…' (expected github|forgejo|tangled|auto)`.

The v2 resolver seams (`pr_reviewer/platform.py::resolve_platform`,
`scripts/platform_api.sh::platform_resolve`) were deleted in the v2
teardown (#706). This section records their semantics as history, not as a
live dependency.

A resolved `tangled` started as an identity, not a backend (#583):
`ResolvedPlatform` included `"tangled"`, while every adapter and publish
type (`PlatformAdapter`, `PlatformReadAdapter`, `PublishPlatformApi`) stayed
`"github" | "forgejo"`, and `requireImplementedBackend` in
`src/platform/tangled.ts` was an assertion guard every adapter-construction
boundary ran, so no code path could construct a GitHub URL or adapter for a
Tangled environment. The v2 seam mirrored this fail-loud guard
(`TANGLED_NOT_IMPLEMENTED`, `_platform_tangled_guard`).

That guard now applies to the GitHub and Forgejo paths only. The platform
seam selects the Tangled capabilities itself: the Tangled read adapter
(#585) and the Tangled publish adapter (#588), and `PublishPlatformApi`
accepts `tangled`. The fail-loud precheck guard was removed with the
host-neutral runner (#590), which pins the platform to `tangled` and refuses
a GitHub or Forgejo platform instead of falling back to another forge.

The Spindle runtime context normalization lives in
`src/platform/tangled.ts` (`TangledContext`). The Tangled boundary grew
the Bobbin pull resolver (#584), the AT-Proto record client (#837), the
managed top-level review record (#588) and the host-neutral runner (#590).
Tangled support is experimental. Since #1690 a run completes end-to-end on
the stock adapter on the current record model (org.tangled.track.ticket +
immutable org.tangled.review.patch, resolved from the repository account on
the knot), and publication stays fail-closed unless the trustworthy
current-head read (#1165) proves the pull did not advance.
[`docs/tangled.md`](tangled.md) holds the support matrix, the setup and the
guardrails.

### The `prompt-assembly` boundary (#706)

Pins the prompt and message layer (`src/prompt/`): the v2 runner
(`tests/parity_runners/v2_prompt_assembly.py`) slices the real
`resolve_system_prompt`, `apply_system_prompt_fragments` and
`apply_specialist_leads_fragment` out of `scripts/sections/config.sh`, and
`build_user_message`, `handle_model_failure` and `annotate_analysis_engine`
out of `review.sh`, with config.sh's own defaults for the variables they
read, and runs them under `set -euo pipefail` in a scratch workspace seeded
with the fixture's presence files, `classification.json` and custom prompt
file. `node dist/index.js prompt-assembly-fixture` runs the v3 port over the
same workspace. Both sides emit the resolved, assembled and final system
prompt, the user message (each with a sha256 of the exact bytes), the
failure notices (`ai-output.json` bytes) and the engine annotations.
`tests/test_prompt_assembly_fixtures.py` pins the corpus coverage (every
gated fragment on and off, replace vs append, the error outcomes) by
fragment text rather than golden prompts, so wording edits never force
fixture regeneration.

**Prompt assets are embedded at build time.** `scripts/generate-v3-contract.mjs`
writes `default_system_prompt.txt` and every `prompt_fragments/*.txt` into
`.v3-generated/prompt-assets.generated.ts`, exactly as it embeds the
contract, so `dist/index.js` never reads `scripts/` (at runtime the cwd is
the consumer's checkout). The files stay the single source of truth for both
runtimes; `tests-v3/prompt-assembly.test.ts` asserts the embedded texts are
byte-identical to them. The specialist loader (`src/specialists/prompts.ts`)
still reads `scripts/prompt_fragments/` relative to the cwd and should move
to the embedded map when the orchestrator wires it.

v2 semantics retained in v3: the three `pr_kind` placeholders are stripped
(first occurrence) from a replace-mode operator prompt too; the kind is read
with jq (a leading BOM is skipped and a multi-document file still gates)
while the user message parses with Python `json.load` (either shape falls
back to the base message); an operator prompt file loses its trailing
newlines and NUL bytes; and a classification shape the embedded Python would
raise on aborts the review (`UserMessageBuildError`). Fragments must not
contain `&` or `\`: v2 inserts them with an unquoted `${var/pattern/$frag}`,
which bash >= 5.2 expands.

### The `linked-sources` boundary (#706)

Pins `render_linked_sources` and its SSRF-safe fetch. The real v2 render
(`fetch_url`'s urllib opener and allowlist redirect handler, the
`host_allowed` public-DNS gate, `strip_source_text.py`, `gh_api_call`, the
Forgejo enrich reads, the #509 repo gate and `BudgetTracker`) runs with only
its transport seams fixture-routed: `enrichment.socket.getaddrinfo`,
urllib's `http(s)_open`, stub `gh`/`curl` binaries, and the budget clock
(`tests/parity_runners/v2_linked_sources.py`). The v3 side
(`node dist/index.js linked-sources-fixture`) injects the same data at the
resolver, the `Exchange` transport, the enrich clients' fetch, and the
`BudgetTracker` clock. Both emit the rendered `linked-sources.md`, the
sorted request log, and the budget-warning count;
The since-removed `tests/test_linked_sources_goldens.py` pinned each fixture's
recorded v2 output.

The v3 fetch (`src/platform/safe-fetch.ts`) resolves each hop once, requires
every address to be public (`src/platform/ip-policy.ts`, CPython 3.14's
`ipaddress` classification), and pins the socket to those addresses through
its `lookup` hook, closing the rebinding window in the former urllib path.
TLS SNI and `Host` keep the hostname.

Deliberate v3 differences (all fail closed):

- `100.64.0.0/10` (CGNAT) and `fec0::/10` (site-local) are blocked; CPython
  classifies neither as private or reserved.
- Raw source bodies are capped at 5 MiB (fixture `oversize-over-cap`) and
  Forgejo enrich API responses at 32 MiB (pinned in
  `tests-v3/safe-fetch.test.ts`); v2 read both unbounded.
- Raw fetching honors `ALLOWED_SOURCE_HOSTS` as the input documents
  (maintainer-approved fix). v2's `_fetch_sections` never passed it to
  `fetch_url`, which re-checked against its built-in
  `{github.com, gitlab.com, registry.terraform.io, artifacthub.io}`, so an
  operator-added host always rendered "Failed to fetch". Every SSRF gate
  still applies to it.
- Every redirect hop must stay inside `ALLOWED_SOURCE_HOSTS`; v2 checked hops
  only against `fetch_url`'s built-in list.
- Redirect hops go only to http/https (urllib also followed `ftp://`), and
  proxy environment variables are not honored.
- A URL whose Python hostname and connection target disagree (userinfo,
  backslash tricks, non-ASCII request targets) fails instead of connecting.
- A URL `urlparse` rejects, or an API entry v2's shaping would raise on
  (`.get` on a non-dict, slicing `None`, `.lower()` on a non-string), no
  longer aborts the whole render: v3 drops just that URL (listed as
  `unparseable URL` in the skipped-hosts summary) or entry. Fixtures whose v3
  output differs from v2 record it as `v3_golden`, pinned by
  `tests-v3/linked-sources.test.ts`.
- Fetched text is fenced with more backticks than any run it contains (the
  related-code `_fenced` approach), so a page cannot close the fence and turn
  the rest of the corpus into code.

v2 behavior kept: github.com is never fetched raw (its release/compare
metadata comes from the API), and gitlab.com/bitbucket.org are skipped as
known non-Forgejo hosts whose pages are client-rendered. JSON goes
through `JSON.parse`, so integer-valued floats, integers beyond 2^53 and
integer-like object keys do not round-trip byte for byte (fixture
`json-number-precision`).

### The `context-producers` boundary (#706)

Pins the deterministic corpus producers that existed only as v2 shell:
the changed-manifest block (`src/context/manifest-context.ts`), the repo
impact/history scan (`repo-impact.ts`), the linked-issue fetch loop with the
Linear adapter, label merge-back and `linked-metadata-status.json`
(`linked-issue-context.ts`), `resolve_standards_file` (`standards-file.ts`),
the requirement-ledger presence signal and MAX_CORPUS fit predicate
(`src/requirements/presence.ts`), and the fence-safe related-code clip
(`clipMarkdown` in `related-context.ts`). The v2 runner
(`tests/parity_runners/v2_context_producers.py`) slices each block verbatim
out of `scripts/sections/` and runs it under `set -euo pipefail` in a
harness-prepared worktree (`repo_fixture.py`, now with deterministic
`commits` for `git log`); only external seams are stubbed at their call
sites (`platform_issue_get`, `urlopen` inside the real `linear_context.py`,
the ledger/anchor/related-context builders). Every artifact is compared
byte for byte (`file:<name>`, strict UTF-8 or `!b64:`).

Checkout containment (#805) is a production fix in both runtimes, so the
two sides agreed. A repository path
(changed manifests, standards-file candidates and a relative or in-checkout
`standards_file`) is read only when it names a regular file reachable
without following any symlink and without `..`
(`workspace_regular_file` in `scripts/sections/common.sh`,
`workspaceRegularFile` in `src/context/workspace-path.ts`). A refused
manifest renders a "not embedded" notice. A refused `standards_file` that
still reads as a file is cleared, because the corpus and ledger readers only
test `-f`. An absolute `standards_file` or candidate outside the checkout is
operator-owned and keeps working; a relative `../` escape no longer
resolves, so operators give an absolute path instead. Adversarial fixtures
put runner content behind file and directory symlinks and fail the run if
it reaches either side's output (`forbidden_output`).

The repo-impact scan streams: grep rows are attributed as they arrive,
each term keeps only what can reach its capped section, the grep stops once
every term is full, and each `git log` keeps cap + 1 bytes. v3 therefore
materializes only the capped `repo-impact.truncated.md` and
`repo-history.truncated.md` (the files the corpus reads); v2's untruncated
intermediates are not compared. The Linear timeout follows CPython 3.14
(`argparse` plus `int()`: Unicode digits, whitespace, underscores, then
`max(1, t)`), although config already limits the input to `^[0-9]+$` >= 1.

The runner pins the production runner environment: `LC_ALL=C` (the byte
collation C.UTF-8 gives `sort -u` and bash globs here) and GNU `wc`'s
unpadded count. Semantics that follow GNU tools rather than the macOS ones
(`xargs` running `echo` before an unterminated-quote error, `tr` lowercasing
ASCII only) are not exercised by fixtures, because a macOS oracle would
disagree with production. Not modeled: NUL bytes in a PR title or body (GNU
`grep` switches to binary-file mode), issue numbers beyond 2^53, and
Linear payload shapes that crash the Python adapter (a non-dict `state`,
`labels` or `data`); v3 treats those as absent fields.

### The `ci-gate` and `specialists-gate` boundaries (#706 PR 6)

`ci-gate` runs the real `scripts/wait_for_ci.sh` against stub
`gh`/`curl`/`date`/`sleep` binaries that share a virtual clock (only the poll
loop's own `sleep` advances it; the `_gh_api_bounded` watchdog sleeps for
real), and the v3 `gate-ci` workload over an injected fetch and the same
clock. Fixtures serve per-route response sequences and compare exit code,
`$GITHUB_OUTPUT`, the `ci-checks-context.md` bytes, leftover temp files, the
request log, elapsed virtual time and the log lines.

A deliberate v3 difference is the commit-status quirk above: the v3 CI gate
reads with `transientAsUnknown`, so no response, HTTP 429/5xx, or a non-JSON
body on either read is "unknown, retry" instead of `[]`. v2 could finalize
`none` (or a partial list) while CI was still running. It is pinned for the
GitHub and Forgejo `transient-status-read` fixtures. The head SHA stays
pinned once for the whole wait, as in v2; a head that moves mid-wait is the
publish boundary's exact-head guard's problem, not the CI gate's.

The second (`hostile-check-names`): v2 wrote check names raw into the
evidence table, so a name with `|`, a newline plus a forged `## heading`, or
control characters split rows. v3 escapes every cell (`escapeTableCell`):
control runs become one space, `\` `|` and backticks are backslash-escaped,
and `&` `<` `>` become entities, so the table keeps one row per check.

`specialists-gate` runs `scripts/run_specialists.py` (curl transport) and the
v3 `gate-specialists` workload (v3 model transport) against local mock model
endpoints serving the same per-role responses, and compares every artifact
byte for byte. Only `elapsed_sec` values and the mock port are normalized.
Porting the glue surfaced three runner fixes, now matching v2: skipped
aggregate entries carry v2's exact keys, `request_bytes` measures Python's
`json.dumps` (ASCII-escaped, space-separated), and the contract's float fields
serialize as Python floats (`0.0`, `1.0`). Float coercion is scoped by exact
path per artifact (`temperature` in a request, `aggregate_elapsed_sec` and
`roles[].elapsed_sec` in `specialists.json`), never by bare key name: raw
provider response bodies are written as v2's `json.dumps(json.loads(body))`,
so a same-named integer field in them stays an integer
(`raw-response-integer-fields`). Later fixes, also
matching v2: a role's request artifact is recorded before its first attempt,
so a role reaped at the phase deadline still leaves it (`phase-deadline-reap`);
a failed combined scout leaves `specialist-scout.request.json` and no
response artifact (`combined-scout-failed`); timeout failures carry the
`timeout:` message in the role and response artifacts; and an error-body
message quotes the error as Python `str()` does, redacted.

### The `evidence-providers` and `sarif` boundaries (#706)

Both run the real v2 evidence phase — the fork-gate block sliced from
`scripts/sections/classification.sh`, `run_evidence_providers.py` under a
frozen monotonic clock, and `harvest_advisory_phases` with its fallback —
against `node dist/index.js evidence-providers-fixture` over identical
throwaway workspaces with real provider processes, and compare the
`evidence-providers.json` / `.md` bytes (plus `normalize_sarif` artifacts
for SARIF fixtures).

Deliberate v3 differences, none visible in the fixtures: the provider env is
the explicit allowlist, not v2's scrubbed `os.environ`; output capture is
bounded at `4 * max_output_bytes + 64 KiB` (v2 read unbounded), and an
overflowing capture is cut back to its last whitespace before masking so a
split credential cannot survive, then always marked truncated; timeouts kill
the process tree. v2 quirks retained in v3: an argv provider whose program
cannot be spawned, an `int(inf)` override, or a JSON integer over 4300 digits
aborts the whole phase into the fallback artifacts, as does a lone surrogate
that cannot be written.

The `image-provenance` boundary gained transport fixtures: the real v2
`http_json` over a stub `curl`, versus `image-transport.ts` over an injected
fetch, comparing the document and the request log. They caught a #675 port
bug: `parse.quote(..., safe=":")` percent-encodes `/` in the registry token
scope (`repository:o%2Fapp:pull`). The transport refuses anything outside the
endpoints the renderer builds (hostile config digests or revision labels).
Every hop, the first and each redirect, goes through #808's `safeFetchLike`
(http(s) only, no userinfo, public-only DNS/IP, the socket pinned to the
validated addresses), redirect hops must be https, and responses are capped
at 32 MiB. Public registry/CDN redirects still work (fixture
`transport-redirect-cdn`). v2's curl followed redirects to any address;
refusing the internal hops is a deliberate v3 security difference (fixture
`transport-redirect-ssrf`: link-local metadata and an RFC1918 hostname).

## What #680 removed from the Python runtime surface

`src/enforcement/`, `src/publish/`, and `src/metadata/` now own the
deterministic enforcement, managed metadata, publication, and output
boundaries in TypeScript; the Python/bash side of these modules served as
the comparison implementation until the #681 orchestrator cutover. Two
deliberate contract changes shipped with the port:

- the legacy keyword-completeness bridge was removed; structured
  dispositions are authoritative;
- the managed metadata marker serializes with insertion-order keys
  (`json.dumps(..., separators=(',', ':'))` / jq object order), which the
  earlier precheck-side port had canonicalized with sorted keys.

## The final v2 keyword-policy deletion (#1252)

After the #680/#750 cutover made structured dispositions authoritative, the
v2 keyword tables survived only as test-pinned reference code with no
production callers. #1252 deleted them outright:

- `src/enforcement/completeness.ts`: `CHECK_CONCEPTS`,
  `fallbackKeywords`, `isAddressed`, and `validateReview` (the v2
  `is_addressed`/`validate_review` keyword oracle). The live path
  (`structuredCoverage` → `evaluateRequiredCheckCoverage`) is unchanged;
  key absence still means every check is conservatively unresolved.
- `src/routing/escalation.ts`: the `CONCEPTS` keyword table,
  `legacyCheckAddressed`, and the telemetry-only `shouldEscalate`
  heuristic (whose onIncomplete branch was the last consumer of the
  keyword fallback). The live v3 surface is unchanged:
  `reviewerRequestedEscalation` remains the sole post-primary smart-call
  trigger (#721), and the `isLowConfidence`/`loadJsonRecord`/
  `STUB_REVIEW_MIN_CHARS` Unknowns heuristics stay for artifact triage.

The historical keyword table itself survives only in git history (the v2
sources were already retired); it is no longer mirrored in the TypeScript
runtime or its fixtures.

Python-only runtime remaining after #680 was the deep-review specialist
runner/corpus (`scripts/run_specialists.py`, `pr_reviewer/specialist_corpus.py`
— the #706 backlog) and the v2 shell orchestration (`scripts/run_review.sh`
and the composite action steps), replaced by the #681 cutover.

## The v3 run entry (#809)

`node dist/index.js run` is the end-to-end TypeScript review orchestrator: it
executes the full review in the order `scripts/run_review.sh` uses today —
config, context, enrichment, classification/routing, gates, corpus, native
tool harness, review call with fallback and reviewer-requested escalation,
deterministic enforcement, requirement-coverage fold, and the kebab-case step
outputs — with typed in-memory state between stages and a write-through
workspace (`src/run/workspace.ts`) persisting the established artifact names
(`ai-output.json`, `review-corpus.truncated.md`, `classification.json`, ...)
under `PR_REVIEWER_RUN_DIR` for outputs, evals and diagnostics. No Python or
shell runs anywhere in the path; the CI gate launches as its least-privilege
subprocess (`gate-ci`), while the specialist phase runs in-process against
the v3 transport.

The entry never publishes; the #706 cutover made it the shipped production
path. It reads the kebab-case contract inputs as `INPUT_*` environment
variables plus the ambient runner context
(`PR_HEAD_SHA`, `IS_FORK_PR`, `PLATFORM`, ...).

### Shadow mode (#809) — historical, removed

During the migration the dogfood workflow ran the v3 entry beside v2 on
every same-repo PR and diffed their outputs (`scripts/v3_shadow_run.mjs`)
to catch behavior drift before cutover. The comparison is no longer part of
the repository; the script and its test were deleted in the #706 wave-1
teardown. See [`docs/v3-teardown-audit.md`](v3-teardown-audit.md) for the
disposition record.

## The verification ledger (#796)

The requirement ledger gains harness-authored verification obligations:
`src/requirements/obligations.ts` derives deterministic review questions from
the related-code layer (edited functions with callers, changed keys with
consumers, port/counterpart pairs, upper-snake literals with dispatch
sites), capped most-connected-first (hard cap 12 before the ledger's own
48-entry cap) and injected after the extracted standards/linked-issue/PR
sources as ordinary `invariant` entries with `source: "harness"` provenance.
The ledger sha covers them (they are ledger entries like any other), the
strict requirement-coverage fold and evidence-gated normalizer are unchanged,
and the verdict remains the reviewer's. The requirement-ledger prompt
fragment adds one rule: a `violated` obligation must come with a finding.
The injection is opt-in (`harness-obligations: true`, default `false`). On
the 37 human-findings PRs where an obligation names the defect file (3 runs
per PR per arm, one model, findings adjudicated blind), it showed no recall
gain and no false-positive improvement: the human defect was caught in 21.6%
of runs on vs 24.3% off (paired delta -2.7pp, 95% CI -12.6 to +7.2), with
0.42 vs 0.39 blocker/major false positives per run. Evidence:
`evals/reports/harness-obligations/`.

## Historical: the repository's own v2 → v3 cutover and teardown

These notes describe how this repository migrated *itself* onto v3 — its own
dogfood workflow and the retirement of the v2 runtime. They predate the
cutover and are kept only for that history; a consumer upgrading a workflow
needs [Upgrading from v2](#upgrading-from-v2) above, not this section.

Kebab-case renaming (the retained-input map above) and the root `action.yml`
regeneration from `contracts/action-v3.yml` both landed as part of the
cutover (#815/#829/#830). Kebab-case is limited to the project-owned public
Action API: internal TypeScript properties use camelCase; external payloads,
environment variables, and existing versioned machine schemas keep their
established names.

Teardown then proceeded in waves per
[`docs/v3-teardown-audit.md`](v3-teardown-audit.md): wave 0 re-pointed
`scripts/eval_harness.py` and the Forgejo E2E smoke at the v3 runtime; wave 1
deleted the v2 production runtime and its tests; wave 2 froze the parity
boundaries on recorded goldens and deleted the remaining v2 code. All three
waves are complete — the per-boundary sections above describe what was proven
equivalent before each deletion, not a live v2 runtime. The snapshot harness
and its goldens were themselves retired later (#974); current behavior is
pinned by the focused `tests-v3/` suites.
