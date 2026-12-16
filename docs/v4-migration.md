# Migrating from v3 to v4

The v4 cutover replaces the multi-lane review with one native tool-loop
review. This guide is the operator-facing upgrade path: what was removed,
what changed in behavior, and what to do before and after upgrading. The
pipeline architecture itself is documented in
[docs/review-pipeline.md](review-pipeline.md); this page covers the
migration only.

## Before you upgrade

1. **Remove dead inputs from your workflow.** The action no longer reads
   72 contract ids (inputs and outputs combined; 210 → 138). A leftover
   reference has no effect on a review — the action ignores unknown keys —
   but remove them so your workflow reflects the real surface. The full
   inventory below is the source of truth; `contracts/action-v3.yml` and
   the generated [docs/inputs.md](inputs.md) are authoritative.
2. **Use a full-history checkout.** A `fetch-depth: 1` checkout fails the
   run with `commit_not_found` instead of reviewing an unanchored range;
   the quick start shows `fetch-depth: 0`.
3. **Expect one fresh review per installation.** The selection-signature
   fingerprint key lists changed, so every cached selection signature
   rotates once: the first push after upgrading gets one fresh review even
   when the diff did not change. This is deliberate and one-time.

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

## Removed outputs and verdict fields

`confidence-model`, `confidence-reason`, `confidence-risk`,
`confidence-score`, `confidence-status`, `escalation-reason`,
`claim-falsification`, `derived-obligations`, `risk-obligations`,
`requirement-trace`, `non-blocking-finding-categories`. Downstream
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

## Release tooling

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
  `cancelled`) — the loop never publishes a verdict it does not hold.
- The historical v2 → v3 mapping lives in
  [docs/v3-migration.md](v3-migration.md); it describes that migration,
  not the current review contract.