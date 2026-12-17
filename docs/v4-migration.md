# Migrating from v3 to v4

The v4 cutover replaces the multi-lane review with one native tool-loop
review. This guide is the operator-facing upgrade path: what was removed,
what changed in behavior, and what to do before and after upgrading. The
pipeline architecture itself is documented in
[docs/review-pipeline.md](review-pipeline.md); this page covers the
migration only.

## Before you upgrade

1. Remove the 66 retired inputs and six retired outputs from workflows and downstream consumers. See the [generated reference](inputs.md) for the current contract.
2. Make sure that the checkout has the exact base and head commits. Use `fetch-depth: 0` as shown in the quick start. If either commit is unavailable, the review refuses the snapshot.
3. Run a fresh review before publishing from old artifacts. v4 requires an authoritative disposition tied to the reviewed commit. The selection signature also changes on upgrade, so an unchanged diff can receive a fresh review.

## Removed inputs

| Group | Ids |
|---|---|
| Specialist lane | `ai-specialist-model`, `ai-specialist-correctness-model`, `ai-specialist-security-model`, `ai-specialist-tests-model`, `ai-specialist-api-key`, `ai-specialist-base-url`, `ai-specialist-api-format`, `ai-specialist-reasoning-effort`, `ai-specialist-anthropic-effort-support` |
| Confidence lane | `ai-confidence-model`, `ai-confidence-api-key`, `ai-confidence-base-url`, `ai-confidence-api-format`, `ai-confidence-max-tokens`, `ai-confidence-model-context-tokens`, `ai-confidence-prompt-tokens`, `ai-confidence-reasoning-effort`, `ai-confidence-timeout-sec`, `ai-confidence-tokens-param`, `ai-confidence-structured-output-support`, `ai-confidence-anthropic-effort-support`, `ai-confidence-enable-for-forks`, `ai-confidence-isolation` |
| Smart escalation | `ai-smart-model`, `ai-smart-api-key`, `ai-smart-base-url`, `ai-smart-api-format`, `ai-smart-reasoning-effort`, `ai-smart-response-format`, `ai-smart-anthropic-effort-support`, `ai-smart-anthropic-structured-output-support`, `smart-model-context-tokens`, `smart-request-shape`, `smart-tool-loop-wall-clock-sec`, `smart-tool-max-requests`, `smart-tool-max-rounds`, `review-routing-mode` |
| Deep review | `deep-review`, `deep-review-corpus-max-bytes`, `deep-review-max-tokens`, `deep-review-timeout-sec` |
| Tool harness | `tool-mode`, `tool-mcp-servers`, `tool-mcp-token`, `tool-mcp-name-prefixes`, `tool-turn-timeout-sec`, `tool-min-successful-requests`, `tool-enable-for-forks`, `tool-failure-enforcement`, `tool-loop-summarize`, `tool-loop-summarize-max-tokens` |
| Evidence providers | `evidence-providers-file`, `evidence-enable-for-forks`, `evidence-provider-max-output-bytes`, `evidence-provider-parallelism`, `evidence-provider-timeout-sec`, `evidence-blocker-enforcement` |
| SARIF / budgets | `sarif-files`, `sarif-max-findings`, `npm-package-budget-sec`, `image-digest-budget-sec` |

## Other removed inputs

Remove `claim-falsification`, `derived-obligations`, `risk-obligations`,
`requirement-trace`, and `non-blocking-finding-categories` from workflow inputs.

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
- **Request-size admission.** The rendered request (messages, system
  prompt, tool schemas, config) is estimated before sending against the
  per-request admission budget (`tool-max-conversation-tokens`,
  window-derived by default). An over-budget request ends the run with an
  explicit `context_limit_exceeded` unavailable outcome — no provider
  retry, no fallback relaunch, and the evidence is not dropped. Bounds and
  evidence: [docs/v4-integration-limits.md](v4-integration-limits.md).
- **Turn allowance.** `tool-max-rounds` resolves to 12 by default and
  clamps to 1..40; investigation, the verdict, the one format repair, and
  recovery-lane turns all draw from the same allowance. The pre-v4 legacy
  clamp capped effective turns at 6.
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
  provider and attests `model_unavailable`), `context_limit` (request-size
  admission or the provider context window ended the run), and `no_verdict`
  (the loop ran but produced no usable verdict). Only the real outage advises
  reaching the provider; the other codes never do.

## Runtime and release requirements

The GitHub Action still uses Node 24. For self-hosted runner requirements, see the [quick start](../README.md). Python is no longer needed for the repository checks or release tools.

After merge and green CI on `main`, use the [Manual Release workflow](../.github/workflows/manual-release.yml) for the major release. The workflow builds and smokes `dist/` before packaging it on the release tag commit. Do not add `dist/` to `main`.

The release workflow no longer depends on a pinned Python interpreter:
`scripts/forge_cli.py` steps run through the built action
(`node dist/index.js forge ...`) instead. Operators do not configure
this, but fork maintainers reviewing the release workflow will see the
change.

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