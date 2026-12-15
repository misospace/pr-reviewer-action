# Telemetry: the metadata marker and step summary

Every published review (comment or native review) carries an action-owned
HTML comment marker, `<!-- ai-pr-reviewer:{...} -->`, with a compact JSON
object. It is the seam between runs: the precheck reads it to decide whether
a diff-unchanged skip can carry the prior verdict forward, and it's the most
reliable place to pull review telemetry from across many PRs without
re-running anything.

The marker is positional (fixed key order, keys appended at the end as new
fields ship) and model output can never forge it — `stripReservedMarkers`
removes any `ai-pr-review-sha`/`ai-pr-review-fingerprint` marker a model
might emit before the action appends its own.

## Marker fields

Every key below is the literal JSON key in the marker.

| Field | Type | Meaning |
| --- | --- | --- |
| `version` | number | Marker schema version (currently `1`). |
| `head_sha` | string | PR head SHA this review is bound to (`"unknown"` if absent). |
| `base_sha` | string | PR base SHA at review time. |
| `review_result` | string | `clean`, `findings`, `partial`, or `issues` — derived from the same still-open findings and coverage the published review shows. `partial` means the review's own coverage is incomplete (required checks or the tool-loop investigation — see `incomplete_reason` for which); `verdict: approve` with this is **not** an approval — gate merges on both, never on the verdict alone. |
| `required_checks` | string, omitted | `complete` or `incomplete` — present only when required-check validation ran (omitted for `none`). |
| `review_route` | string, omitted | Model route used. Current runs always record `primary`: Signoff removed the escalation routes, and the engine stamps the route itself. Pre-Signoff markers may carry `escalated` (or `smart` from pre-#965 markers); omitted for `legacy`. |
| `escalation_reason` | string array, omitted | Why an escalated route was taken. The key remains for contract compatibility, but current runs never set it: there is no escalation route to explain. Omitted when empty. |
| `cache_hit_ratio` | number, omitted | Prompt-cache hit ratio for this review, `0.0`–`1.0`. As of v3.1.0 this is **cache reads divided by total prompt tokens** for the run (cached prompt tokens over total prompt tokens, rounded to 3 decimals; `0.0` when there were no prompt tokens to divide by). Omitted when unavailable. |
| `coverage` | string, omitted | `"partial"` when the review's coverage is an unconfirmed gap. The terminal review loop records no coverage gap on its own (the engine writes `partial_coverage: null`), so current runs omit this key; the publication boundary still carries it for a run whose publish input reports an unusable execution stop, and pre-Signoff markers may carry loop-budget and `harness-unreadable` (#899) gaps. `"unknown"` is the standalone `publish` CLI's #873/#838 fail-closed value: no run artifact could confirm coverage at all, so no stop reason exists to report. |
| `coverage_stop_reason` | string, omitted | The stop reason behind a `coverage: "partial"` value, from the run's loop outcome (`budget_exhausted`, `deadline_exceeded`, `invalid_format`, or the legacy `harness-unreadable`). `coverage: "unknown"` carries no stop reason. Omitted alongside `coverage`. |
| `incomplete_reason` | string, omitted | Why the review's coverage is incomplete: `execution` (the tool-loop execution was unusable), or `both` with a required-check failure. Omitted when coverage is complete. Current runs record `none` and emit no key; the `requirement_trace` value is legacy — Signoff removed the trace machinery, so no current run can produce it. Pre-Signoff markers may carry it. |
| `ci_state` | string, omitted | Folded external-CI conclusion at the reviewed head (`success`/`failure`/`pending`/`none`). Omitted when CI wasn't read. |
| `tool_budget` | number, omitted | The effective tool-call ceiling for this run, from `resolveToolMaxRequests` (primary tier default 40; `primary-tool-max-requests` and `tool-max-requests` override it). The #1629 low-risk envelope is not wired, and the #810 size scaling is not applied in the review path. See [`docs/tool-loop.md`](tool-loop.md). Omitted when no loop ran. |
| `tool_budget_source` | string, omitted | Which input won the ordinary exploration ceiling. Current runs report `primary-override`, `explicit`, or `tier-default`; `smart-override`, `size-scaled`, and `low-risk-cap` (#1629) are legacy or unwired values that pre-Signoff markers may carry. Omitted alongside `tool_budget`. |
| `tool_calls` | number, omitted | Tool calls the loop actually EXECUTED against that budget (#1597: attempted executions — the same population as the run log's "N tool call(s) executed" line and the `tool_calls` trace; executor errors included). Before #1597 this key carried the successful-only count; that number is now published as `tool_calls_successful`. A budget stop reads `tool_calls == tool_budget`. Omitted alongside `tool_budget`. |
| `tool_calls_issued` | number, omitted | All tool calls the model asked for: executed + refused (#1597; pre-Signoff shapes added a deduplicated partition). Omitted when the loop reported no partition (no loop ran). |
| `tool_calls_successful` | number, omitted | Executed calls whose executor answered `ok` — the historical value of `tool_calls` (#1597). Omitted alongside `tool_calls_issued`. |
| `tool_calls_refused` | number, omitted | Calls the loop refused without executing them: malformed calls, duplicate ids (never dispatched), or over-budget calls (the terminal loop's three-way partition). Omitted alongside `tool_calls_issued`. |
| `tool_calls_deduplicated` | number, omitted | Calls answered with the duplicate-note without running (#1597). Current runs never set the key (the terminal loop reports duplicate-id calls as refused); the marker still accepts it for pre-Signoff markers. Omitted alongside `tool_calls_issued`. |
| `tool_rounds` | number, omitted | Turns the loop actually used. The terminal review loop runs on every review; the key is omitted when the loop reported no round count. |
| `max_rounds` | number, omitted | The resolved round cap the loop ran against for this run (see [`docs/tool-loop.md`](tool-loop.md#round-cap)). Omitted alongside `tool_rounds`. |
| `context_budget` | number, omitted | The loop's conversation budget in approximate tokens: past it, the loop stops as `budget_exhausted` (a hard cap — Signoff removed conversation compaction). Derived from the declared context window (see [Context limits](tool-loop.md)). Omitted when no loop ran. |
| `context_peak` | number, omitted | The largest conversation the loop reached (approximate tokens). Current runs do not set the key; the marker still accepts it for pre-Signoff markers. Omitted alongside `context_budget`. |
| `tool_stop_reason` | string, omitted | The terminal review loop's stop reason: `verdict` when the loop ended on a parseable verdict, or `budget_exhausted`, `invalid_format`, `deadline_exceeded` when it could not produce one (a cancelled run throws before the marker, so it never appears here). Recorded on every loop run, so budget-exhaustion rates are measurable per `tool_budget_source`. Pre-Signoff markers may carry the old loop's values (`model-stopped`, `no-tool-calls`, `max-rounds`, `tool-call-budget-exhausted`, `wall-clock-exceeded`, `wall-clock-verdict-reserve`, `request-error`, `investigation-complete`, `obligations-settled`, `harness-abort`). Omitted when no loop reported one. |

Two more action-owned markers can follow on their own line, outside the
`ai-pr-reviewer:{...}` JSON: `<!-- ai-pr-review-sha:<sha> -->` (the head SHA,
kept for publication traceability) and
`<!-- ai-pr-review-fingerprint:<fp> -->` (the diff+config fingerprint the
skip-on-unchanged check reads).

### Tool-call partitions (#1597)

The loop counts each issued call exactly once, and every published surface
reads that settled snapshot, never a re-derivation: the loop outcome record
(`review-loop-outcome.json`: `tool_calls_issued`,
`tool_calls_executed`, `tool_calls_refused`), the marker keys above, and
the `tool-calls` step output. The current invariant is
`issued = executed + refused` (Signoff removed the deduplicated partition:
duplicate-id calls count as refused) and `successful <= executed`. Counts
are never synthesized from message counts or model claims: a surface missing
a partition omits the key instead of guessing a number.

## Action outputs related to telemetry

| Output | Meaning |
| --- | --- |
| `cache-hit-ratio` | Same value as the marker's `cache_hit_ratio` key — empty when unavailable. |
| `tool-calls` | JSON array of the loop's executed tool calls: lane (`primary` or `fallback`), tool name, and status (`ok` or `error`). |
| `review-result` | Same value as the marker's `review_result`. |
| `incomplete-reason` | Same value as the marker's `incomplete_reason` key (`none` when the run completed with complete coverage; omitted on a carried skip whose marker carries no reason). |
| `review-route` | Same value as the marker's `review_route` key. Current runs stamp `primary`; `legacy` when the marker field is omitted. |
| `escalation-reason` | Same value as the marker's `escalation_reason`, joined. Empty on current runs (no escalation route). |
| `required-checks` | Same value as the marker's `required_checks` key (`none` when omitted from the marker). |

## Step summary

The action writes an `### AI PR Review` table to the job's step summary.
Rows that always appear: Engine, Verdict (with source), Findings (with
blocker count), Required checks, Primary tools, Route (current runs:
`primary (signoff-terminal-loop)`), Budget, Final context, Diff bytes,
Corpus bytes, Prompt tokens, Completion tokens. The Primary tools row is a
legacy surface: the current engine no longer passes a harness into the
summary, so it renders zero counts. The real loop counters live in the run
directory's `review-loop-outcome.json` (see below). Rows that appear only
when relevant: Dependency coverage (when the model answered the
`dependency_coverage` question), Review triage (when triage is enabled),
Reviewer routing (when routing ran), Cache hit ratio (omitted entirely when
unavailable, rather than shown empty). The Requirement coverage, Smart tools,
Native verdict, Tool budget, Deep review, and Fallback tools rows no longer
render on current runs: Signoff removed the coverage fold, the smart tier,
the specialist leads, and the native-verdict harness, and the engine passes
no harness data to the summary.

## Reading a marker

A published review's body starts with the sticky comment marker followed by
the metadata marker, e.g.:

```html
<!-- ai-pr-reviewer -->
<!-- ai-pr-reviewer:{"version":1,"head_sha":"a1b2c3d","base_sha":"9f8e7d6","review_result":"findings","tool_budget":40,"tool_budget_source":"tier-default","tool_calls":11,"tool_rounds":4,"max_rounds":4} -->
<!-- ai-pr-review-sha:a1b2c3d4e5f6... -->
```

(A current run also carries `review_route` right after `review_result` —
always `"primary"` since Signoff removed the escalation routes — plus
`"tool_budget_source"` and `"tool_stop_reason":"verdict"` when the loop ran.)

Reading this marker: the review found open findings (not clean, not
partial — full coverage), and the terminal review loop spent 11 of a
40-call tier-default budget across all 4 allowed turns.

## Grepping markers across PRs

`gh` can pull the marker out of recent review comments or reviews without
cloning anything. For example, to see which recent PRs hit a `partial`
coverage gap:

```bash
gh api "repos/OWNER/REPO/issues/comments?per_page=100" --paginate \
  --jq '.[].body' \
  | grep -oE 'ai-pr-reviewer:\{[^}]*\}' \
  | grep '"coverage":"partial"'
```

Or, to compare tool-budget provenance across a set of PRs (how often an
explicit override wins versus the tier default):

```bash
gh api "repos/OWNER/REPO/issues/comments?per_page=100" --paginate \
  --jq '.[].body' \
  | grep -o '"tool_budget_source":"[a-z-]*"' \
  | sort | uniq -c
```

Or, to compare budget-exhaustion rates by provenance: `tool_stop_reason`
rides every loop run, so budget stops are counted, not just the ones that
leave a `coverage: "partial"` gap:

```bash
gh api "repos/OWNER/REPO/issues/comments?per_page=100" --paginate \
  --jq '.[].body' \
  | grep -oE '"tool_budget_source":"[a-z-]*"[^}]*"tool_stop_reason":"[a-z-]*"' \
  | sort | uniq -c
```

For native PR reviews (`publish-mode: review_comment` /
`publish-mode: review_verdict` / `publish-mode: review_blockers`), use `gh api
repos/OWNER/REPO/pulls/NUMBER/reviews` instead — the marker lives in each
review's `body` field the same way.

## Loop outcome record

The terminal review loop writes one record for the whole run:
`review-loop-outcome.json` in the run directory. It carries:

- `lane` (`primary` or `fallback`) and `stop_reason` (`verdict`,
  `budget_exhausted`, `invalid_format`, or `deadline_exceeded`).
- Turn and tool counters: `turns`, `tool_calls_issued`,
  `tool_calls_executed`, `tool_calls_refused`, `tool_result_bytes`.
- Aggregated `usage`: prompt, completion, and total tokens, plus the cache
  read and write tokens the provider reported.
- The `budget` the loop ran against: `max_turns` and `max_tool_calls`.

The record never carries prompt text, response text, tool arguments, tool
results, or credentials.

Pre-Signoff runs wrote one record per model turn into `tool-harness.json`
(`tool_loop_telemetry.rounds`, plus a closing-verdict record and repair-round
records), with per-turn timing fields (`model_sec`, `ttft_sec`,
`decode_tokens_per_sec`), per-turn tool counts, and the #1687 verdict-retry
records. The terminal loop has no per-turn artifact, and those fields no
longer have a writer. The old shape is preserved in git history.

### Cache accounting on the Anthropic wire

The Anthropic wire format reports the cache counters beside the input
tokens, so the prompt total adds them: `prompt_tokens` is the input tokens
plus the cache reads plus the cache writes. This is the same accounting that
the marker's cache hit ratio uses. The OpenAI wire format already counts the
cached tokens inside `prompt_tokens`, so the total does not add them again.

### Reading the counters off the wire

The two wire formats report their counters differently, so the Action reads
them differently.

On the OpenAI wire the Action adds up the usage counts of every chunk that
carries them. Most OpenAI-compatible providers report the usage once, at
the end of the stream, so the sum is that single report.

On the Anthropic wire the Action reads the counters per field. A streamed
Anthropic answer can report its counters in more than one event. A field
takes the value of its last non-zero report. Anthropic's counters are
cumulative and never decrease, so a zero report that follows a non-zero one
is a placeholder and never replaces the real count. A field that was only
ever reported as zero keeps its zero. A field that was never reported stays
unreported.

The loop therefore never counts one turn twice, and it never keeps a
placeholder count from the first event when a later event reports the real
one.

## Dogfood investigation trace

This repository's own review workflow (`.github/workflows/ai-pr-review.yaml`)
uploads a `review-diagnostics-<run>-<attempt>` artifact after every review
that ran, including failed and incomplete ones, kept for seven days. It is not
part of the action; other repositories get nothing unless they copy the steps.

The artifact is public, and a review can touch text that is not: other
repositories, fetched pages, model output. Pattern-based redaction cannot
clear such text for publication, so `scripts/export-review-diagnostics.ts`
exports no free-form text at all. Every value in `review-diagnostics.json` is
one of:

- a number or boolean the harness produced;
- a member of a closed vocabulary (any other value is written as `other`);
- a path that exactly names a tracked file or directory of this checkout,
  and only when the forge reports the repository public.

Everything else is reduced to its byte size.

| Section | Contents |
| --- | --- |
| `identity` | repository, PR number, base/head SHA, configured model, wire format, action version, run id |
| `outputs` | the action's verdict, review-result, required-checks, incomplete-reason and route tokens |
| `coverage` | coverage gap from `review-coverage.json` |
| `final_disposition` | kind, reason, native event and evidence codes |
| `harness.<lane>.tool_calls` / `.loop` / `.closing_verdict` | ordered calls, budgets, usage, and closing-verdict records — read from `tool-harness.json` and its siblings |

The `harness.*` and `obligations` sections read artifacts the terminal loop
no longer writes (`tool-harness.json`, `tool-harness.smart.json`,
`required-evidence-state.json`), so on current runs they export empty. The
loop's real counters live in `review-loop-outcome.json`, which the export
script does not read yet. Pre-Signoff run directories still export the full
shape.

Tool arguments follow an explicit per-tool table in the script. Local read
paths and numeric ranges and limits are kept. Search patterns, web queries,
URLs, `gh_api` endpoints and another repository's name, path and ref are
withheld with their size, as is any path that is not a tracked one. A
`run_command` name is kept only when it is one of the fixed catalog names.
Arguments of a tool outside the table are counted, not shown.

Never exported: prompts, the corpus, model responses, tool-result contents,
error message text, evidence subjects, obligation text, headers, environment
and the endpoint URL.
