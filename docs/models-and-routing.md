# Models and routing

Endpoint setup recipes, then fallback routing.

## Endpoint setup recipes

### OpenAI-compatible (cloud subscription)

Any OpenAI-compatible endpoint — including a cloud subscription key — works with the default `ai-api-format: openai`:

```yaml
name: AI PR Review

on:
  pull_request:
    types: [opened, reopened, synchronize, ready_for_review]

permissions:
  contents: read
  pull-requests: write

jobs:
  review:
    if: ${{ !github.event.pull_request.draft }}
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
          ref: ${{ github.event.pull_request.head.sha }}

      - uses: misospace/pr-reviewer-action@v3
        with:
          github-token: ${{ secrets.GITHUB_TOKEN }}
          ai-base-url: https://api.openai.com/v1
          ai-model: gpt-4.1
          ai-api-key: ${{ secrets.OPENAI_API_KEY }}
          standards-file: CLAUDE.md
```

### Anthropic-compatible via `ai-api-format`

Set `ai-api-format: anthropic` to post to `/messages` instead of `/chat/completions`. The action sends the `x-api-key` and `anthropic-version` headers, and parses only `content[]` blocks where `type == "text"` — non-text blocks such as `thinking` are ignored, so private reasoning is never copied into PR comments.

```yaml
- uses: misospace/pr-reviewer-action@v3
  with:
    github-token: ${{ secrets.GITHUB_TOKEN }}
    ai-base-url: https://api.anthropic.com/v1
    ai-api-format: anthropic
    ai-model: claude-sonnet-4-5
    ai-api-key: ${{ secrets.ANTHROPIC_API_KEY }}
    ai-max-tokens: "8192"
```

`ai-api-format` has a matching sibling for every model slot: `ai-fallback-api-format` and `ai-primary-api-format`. Each defaults to blank and inherits the primary `ai-api-format` unless that lane is configured with its own format — so a model on a different provider format must set its own.

The `ai-api-format`, `ai-primary-api-format`, and `ai-fallback-api-format` inputs accept only `openai` or `anthropic`. A value outside that list stops the run, and the error names the input to fix. The action never guesses the format, because a wrong guess sends the request in a format the endpoint does not read.

### Endpoint URL credentials

An endpoint URL may carry the credential in its userinfo, for example `https://user:pass@proxy.example/v1`. The action sends that credential as `Authorization: Basic base64(user:pass)` (RFC 7617), for both API formats. The request URL keeps the endpoint's identity — scheme, host, port, path — and loses the userinfo, so the credential never rides the request URL.

Set `ai-api-key` OR a URL userinfo, never both on one lane. Both at once are two channels for one request, so the run refuses the configuration instead of picking one. An `ai-api-key` alone is unchanged: it travels as `Authorization: Bearer …` for the OpenAI format and as `x-api-key` for the Anthropic format.

### Fallback model

`ai-fallback-*` configures an availability fallback, not a quality-escalation target — it only catches the primary model's endpoint being unreachable or erroring out, and the run then publishes the fallback review:

```yaml
- uses: misospace/pr-reviewer-action@v3
  with:
    github-token: ${{ secrets.GITHUB_TOKEN }}
    ai-base-url: http://llama-server.internal:8080/v1
    ai-model: qwen3-32b
    ai-fallback-base-url: https://api.openai.com/v1
    ai-fallback-api-format: openai
    ai-fallback-model: gpt-4.1-mini
    ai-fallback-api-key: ${{ secrets.OPENAI_API_KEY }}
```

`ai-fallback-base-url`/`ai-fallback-api-format`/`ai-fallback-api-key` each default to the primary `ai-*` value when left blank; only `ai-fallback-model` has no default (an empty value means no fallback is configured).

### Dependency primary

`ai-dependency-primary-*` configures an alternate primary for routine dependency updates — the same review loop, evidence, and publication rules, on a different model. It applies only when all of these hold: `ai-dependency-primary-enabled: true`, a configured `ai-dependency-primary-model`, and the deterministic lower-cost eligibility proof (#2036) for the exact head. The selection is made once, before inference; when disabled, unconfigured, or the pull request is ineligible, the ordinary primary reviews. These inputs are operator-only — a repository config file cannot enable or select the lane.

```yaml
- uses: misospace/pr-reviewer-action@v3
  with:
    github-token: ${{ secrets.GITHUB_TOKEN }}
    ai-base-url: https://api.example.invalid/v1
    ai-model: main-reviewer
    ai-dependency-primary-enabled: true
    ai-dependency-primary-model: dependency-reviewer
    ai-dependency-primary-base-url: https://api.example.invalid/v1
```

`ai-dependency-primary-base-url`/`-api-format`/`-api-key` default through the primary lane to `ai-base-url`/`ai-api-format`/`ai-api-key`; retries, streaming, and timeouts are the primary lane's. `ai-dependency-primary-model-context-tokens` caps the shared corpus and diff budgets when the dependency model has a smaller window. If the dependency primary cannot finish, the existing `ai-fallback-*` availability policy applies — a completed dependency-primary review never triggers a second reviewer.

## Routing

The v4 cutover removed the smart lane, the specialist profiles, and
`review-routing-mode`. One reviewer lane runs the review: the primary model
configured by `ai-base-url` / `ai-model`, with the `ai-fallback-*` lane as
availability recovery only. There is no post-primary escalation and no
deterministic route to a second model.

The `review-route` output still exists and reports the model route used for
the review. It remains part of the step summary and the managed metadata
marker.
