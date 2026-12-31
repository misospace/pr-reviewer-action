# Migrating from v3 to v4

> The product is becoming Kanmon. The 4.0.0 release continues to use
> `misospace/pr-reviewer-action`, so no path change is required for v4. A
> future move to `misospace/kanmon` will require updating the `uses:`
> references in your workflows, including SHA pins. GitHub does not
> redirect Action calls after a repository rename. See the [repository
> rename docs](https://docs.github.com/en/repositories/creating-and-managing-repositories/renaming-a-repository).
> No date or replacement SHA has been announced.

The v4 cutover replaces the multi-lane review with one native tool-loop
review. This guide is the operator-facing upgrade path: what was removed,
what changed in behavior, and what to do before and after upgrading. The
pipeline architecture itself is documented in
[docs/review-pipeline.md](review-pipeline.md); this page covers the
migration only.

## Before you upgrade

1. Remove the 65 retired inputs and six retired outputs from workflows and downstream consumers. The counts come from comparing the published `v3.11.2` action metadata with v4. See the [generated reference](inputs.md) for the current contract.
2. Make sure that the checkout has the exact base and head commits. Use `fetch-depth: 0` as shown in the quick start. If either commit is unavailable, the review refuses the snapshot.
3. Run a fresh review before publishing from old artifacts. v4 requires an authoritative disposition tied to the reviewed commit. The selection signature also changes on upgrade, so an unchanged diff can receive a fresh review.

## Removed inputs

| Group | Ids |
|---|---|
| Specialist lane | `ai-specialist-model`, `ai-specialist-correctness-model`, `ai-specialist-security-model`, `ai-specialist-tests-model`, `ai-specialist-api-key`, `ai-specialist-base-url`, `ai-specialist-api-format`, `ai-specialist-reasoning-effort`, `ai-specialist-anthropic-effort-support` |
| Confidence lane | `ai-confidence-model`, `ai-confidence-api-key`, `ai-confidence-base-url`, `ai-confidence-api-format`, `ai-confidence-max-tokens`, `ai-confidence-model-context-tokens`, `ai-confidence-prompt-tokens`, `ai-confidence-reasoning-effort`, `ai-confidence-timeout-sec`, `ai-confidence-tokens-param`, `ai-confidence-structured-output-support`, `ai-confidence-anthropic-effort-support`, `ai-confidence-enable-for-forks`, `ai-confidence-isolation` |
| Smart escalation | `ai-smart-model`, `ai-smart-api-key`, `ai-smart-base-url`, `ai-smart-api-format`, `ai-smart-reasoning-effort`, `ai-smart-response-format`, `ai-smart-anthropic-effort-support`, `ai-smart-anthropic-structured-output-support`, `smart-model-context-tokens`, `smart-request-shape`, `smart-tool-loop-wall-clock-sec`, `smart-tool-max-requests`, `smart-tool-max-rounds`, `review-routing-mode` |
| Deep review | `deep-review`, `deep-review-corpus-max-bytes`, `deep-review-max-tokens`, `deep-review-timeout-sec` |
| Tool harness | `tool-mode`, `tool-mcp-servers`, `tool-mcp-token`, `tool-mcp-name-prefixes`, `tool-min-successful-requests`, `tool-enable-for-forks`, `tool-failure-enforcement`, `tool-loop-summarize`, `tool-loop-summarize-max-tokens` |
| Evidence providers | `evidence-providers-file`, `evidence-enable-for-forks`, `evidence-provider-max-output-bytes`, `evidence-provider-parallelism`, `evidence-provider-timeout-sec`, `evidence-blocker-enforcement` |
| SARIF / budgets | `sarif-files`, `sarif-max-findings`, `npm-package-budget-sec`, `image-digest-budget-sec` |

## Other removed inputs

Remove `claim-falsification`, `derived-obligations`, `risk-obligations`,
`requirement-trace`, `non-blocking-finding-categories`, and
`tool-max-conversation-tokens` from workflow inputs.

## Added inputs

v4 adds one input and no outputs: `allowed-source-hosts-mode` decides how a
configured `allowed-source-hosts` list combines with the hosts the action
ships by default. `overwrite` (the default) replaces the shipped list;
`append` keeps it and adds to it. Any other value fails the run when the
configuration loads. See the [generated reference](inputs.md) for the full
contract.

## Removed outputs

`confidence-model`, `confidence-reason`, `confidence-risk`,
`confidence-score`, `confidence-status`, and `escalation-reason`. Downstream
consumers of these fields (dashboards, badges, gates) must stop reading
them; the review result is now carried by the disposition and the
verdict alone.

## Behavior changes that can affect your run

- **One review loop, no lanes.** Specialist inference, confidence
  scoring, and smart escalation are gone; the fallback model
  (`ai-fallback-*`) remains availability recovery only. There is no
  post-primary escalation lane.
- **Standards file restored to the initial prompt (#2051).** The resolved
  standards file (`standards-file` / `standards-file-candidates`) is read
  from the trusted base ref only — never the PR head — capped at 16,000
  bytes, redacted and fenced, and reserved first from the corpus budget.
  A base-ref read failure (unresolvable ref, git timeout) warns and the
  review continues without standards; the precheck fingerprint covers the
  base-ref resolution so a standards-only change forces a fresh review.
  The fingerprint covers the SAME effective ref the review consumes — an
  explicit request base-ref pin when present, else the PR base — and an
  unknown selection (repository-config read failure, standards read
  failure, unavailable base ref) forces a fresh review on every affected
  run and carries no fingerprint or resolution, so a stored marker can
  never match and skip a verdict made under different rules (#2071).
- **Resource limits.** The single reviewer retains v3 investigation budget
  scaling, completion limits, and the wall-clock reserve for closing. The
  conversation keeps collected evidence unchanged. A provider context refusal
  ends the review without a verdict. See [runtime limits](v4-integration-limits.md).
- **MCP tool servers are gone.** `tool-mcp-*` inputs no longer exist; the
  loop's tool catalog is fixed and read-only.
- **GitLab native verdicts are refused.** An instance declaring
  `review-delivery-mode: review_verdict` fails configuration validation;
  `sticky_comment` remains the GitLab delivery mode
  ([docs/gitlab.md](gitlab.md)).
- **Canonical unavailable outcome (#1994).** A run that produces no review
  at all — source authority withheld before any model call, or the model lane
  failed — publishes one canonical machine outcome: the `verdict` output reads
  `unavailable`, the `verdict-source` output reads `none`, there are no
  findings, nothing is certified, and the run never becomes a native
  approve/change-request. The `fail-on-request-changes` gate never blocks on
  it. **Machine-contract breaking change:** consumers reading the `verdict`
  output must accept `unavailable` as a fourth value and `verdict-source`
  `none`, and must treat both as "no review exists" — never as an approval and
  never as code findings. The final disposition and the review attestation
  carry the closed reason that classifies why: `source_unavailable`
  (acquisition refused before any model call), `provider_unavailable` (a real
  provider/transport outage — the only code that attributes the run to the
  provider and attests `model_unavailable`), `context_limit` (the provider context window ended the run), and `no_verdict`
  (the loop ran but produced no usable verdict). Only the real outage advises
  reaching the provider; the other codes never do.

## Runtime and release requirements

The GitHub Action still uses Node 24. For self-hosted runner requirements,
see the [quick start](../README.md). Python is no longer needed for
repository checks or release tools.

Release Please keeps a standing `release: X.Y.Z` pull request open and
creates no tag or GitHub Release before you merge it. Merging that release
PR is the release decision: the push to `main` triggers the
[Release Please workflow](../.github/workflows/release-please.yaml), which
builds `dist/` in a separate job, runs the AGPL compliance gate, and then
commits the bundle on top of the release commit as a separate packaging
commit, off `main`. The workflow smokes the bundle, points `vX.Y.Z` and
`vX` at the packaging commit, and creates the GitHub Release. A stable
release advances the floating major tag; a pre-release never does. Because
`vX.Y.Z` lives off `main`, release-please tracks a `source-vX.Y.Z` anchor
tag on the release commit instead (#906).

The version tag points at the packaging commit, which carries `dist/`. The
source release commit and the `source-vX.Y.Z` anchor do not, so never pin
to them. Before you update a consumer pin, make sure the tagged commit
contains the bundle. Do not add `dist/` to `main`. The
[Manual Release workflow](../.github/workflows/manual-release.yml) stays as
the dispatch path for repairs; it requires a version that matches
`.release-please-manifest.json`.

The release workflow no longer depends on a pinned Python interpreter:
`scripts/forge_cli.py` is gone, and its steps run through the built action
(`node dist/index.js forge ...`) instead. Operators do not configure this,
but fork maintainers reviewing the release workflow see the change.

## After you upgrade

- Point your workflow at the release you want per the README's versioning
  policy; the floating major tag keeps tracking the current major.
- If a run ends `unavailable`, check the step summary for the reason
  (`context_limit_exceeded`, `budget_exhausted`, `deadline_exceeded`,
  `cancelled`) — the loop never publishes a verdict it does not hold. The
  machine outcome is `verdict=unavailable` / `verdict-source=none`; the final
  disposition and review attestation carry the closed reason that classifies
  it (`source_unavailable`, `provider_unavailable`, `context_limit`, `no_verdict`).
  See the behavior-change note above before treating `unavailable` as a new
  verdict value downstream.
- The historical v2 → v3 mapping lives in
  [docs/v3-migration.md](v3-migration.md); it describes that migration,
  not the current review contract.