# Tool loop

The review runs in a terminal review loop (`src/tools/review-loop.ts`). One
reviewer model investigates the pull request through a bounded, read-only
tool surface, and the loop ends on the first reply that parses as the
terminal verdict. The v4 cutover retired the old planning-corpus loop that swapped
in a separate verdict turn. [Review pipeline](review-pipeline.md) records the cutover.

The loop is corpus-first. The engine assembles one user message that
already carries the reviewed head, the trusted base, the PR title and body,
the changed-file manifest, and the capped diff. Tools are extra evidence
the model may gather, never a prerequisite for a verdict. A model that
never calls a tool can reply with the verdict on its first turn.

`tool-mode` no longer gates the loop. The terminal loop always runs for
non-fork pull requests. `tool-mode: native_loop` (the default) still
validates the declared context windows up front and keeps an explicit
`repository-skill-path` skill out of the corpus addendum. Under `off`, that
skill is rendered as a corpus addendum instead.

## How the loop works

1. The engine sends one system prompt and one user message. The user
   message carries the reviewed head SHA, trusted base and merge base, the
   PR title and body (fenced as untrusted), the changed-file manifest, the
   diff from the verified snapshot, citation-grounding instructions, and
   `TERMINAL_REVIEW_CONTRACT` — the exact terminal JSON shape. Tool schemas
   ride alongside.
2. Each turn the model either issues tool calls or replies with the
   terminal verdict. Calls dispatch to the read-only executors, results
   append as tool-result turns, and the model decides the next call from
   what came back. Multi-hop chains ("read the config → find the version →
   fetch the compatibility matrix") work natively.
3. A reply that pairs verdict-looking text with a nonempty call list does
   not end the loop. The tools execute and the conversation continues.
4. The loop ends when a reply parses as the terminal verdict and passes
   decision-boundary validation against the snapshot. Otherwise it ends
   `unavailable` (see **Stop reasons** below).

The engine grants one bounded format recovery: a single driver-authored
correction note restates the terminal contract. It is spent once per run and
drawn from the same turn allowance. A truncated finish (`length` or
`max_tokens`) is never a verdict.

Call handling:

- A call without a string id and name is refused before dispatch.
- Duplicate call ids in one turn dispatch nothing and enter the
  conversation nowhere.
- Unparseable arguments reach the executor as `{}`, and its validation
  refuses the call with an error result.
- Calls beyond the remaining tool budget enter the transcript with an error
  result, so the model can react.
- Dispatch fan-out is bounded: at most 4 calls in flight, results appended
  in issue order, so the transcript stays deterministic under concurrency.

Turns stream by default (`ai-stream`), so a long thinking-model turn does
not time out behind a short-idle proxy. There is no non-streamed retry: a
failed model turn is a model-turn failure, settled below.

If the primary lane's provider becomes unavailable, the engine relaunches
the same review once on the fallback lane. That is availability recovery,
never a quality escalation. A model-turn failure that fallback cannot
recover settles through the `on-model-failure` policy: a hard run failure,
or a visible unavailable notice (#1994). See
[Verdicts and publishing](verdicts-and-publishing.md).

## Repository skills

When `repository-skills: true`, a catalog of eligible trusted-base skills
is included as lower-priority repository advice. The model may call
`read_skill` for an exact catalog path. Bytes read remain untrusted
guidance and do not add a model call or grant shell/tool permissions. At
most 4 distinct skills can be read per review (enforced at execution;
repeat reads of an already-read skill are allowed), and a read returns the
complete masked body — a skill is never served truncated. Diagnostics list
only successfully read paths and whether a skill was read.
`repository-skill-path` adds one exact trusted-base skill to the corpus as
an addendum when `tool-mode` is not `native_loop`; diagnostics identify
that as operator-selected context, not a tool read. Fork reviews disable
this feature.

## Tools

| Tool | Reads | Gated by |
| --- | --- | --- |
| `read_file` | file in checked-out workspace, optionally line window (`offset`/`limit`). Path traversal, symlink escapes, and sensitive files (`.env`, `.pem`, `credentials`, `id_rsa`, `.kube/config`, …) blocked. Output capped at per-result limit (12 KB by default; [Context limits](#context-limits)). | workspace path guard; tracked-files filter (see below) |
| `find_files` | Repository file paths (not contents) matching glob against relative path or basename, e.g. `*config*`, `*.toml`, `*/route.ts`. Sorted, capped at `max_results` (default 100, max 300). Never descends into `.git` or follows symlinks. | tracked-files filter |
| `list_tree` | Repository entries (`{path, type}`, no contents) bounded by `depth` (default 2, clamped 1..4) and `max_entries` (default 200, max 500). A file path returns one-row listing. | tracked-files filter |
| `git_grep` | Matching lines (`path:lineno:content`) via `git grep -E`, optionally scoped to a `path` subtree, capped at `max_results` (1..200, default 60). An invalid regex retried as fixed string. | workspace path guard; tracked-files filter |
| `git_log` | Recent commit history (hash, date, author, subject), optionally scoped path; no file content. Capped at `max_count` (1..100, default 20). | workspace path guard |
| `git_blame` | Line-level authorship of a tracked file, optionally `start`/`end` range. | workspace path guard; sensitive-file block |
| `run_command` | stdout/stderr of one named command in a fixed allowlist — `git_status_short`, `git_diff_stat`, `git_diff_name_only`. The model supplies only the name; no shell text is ever accepted. | fixed argv catalog |
| `gh_api` | Structured JSON read-only API endpoint (`repos/`, `issues/`, `search/`, `releases/`, `git/` prefixes only; GitHub-REST-shaped paths), allowlisted repo. Calls are served through the run's configured forge capability — the same `PlatformAdapter.ghApi` seam every platform read uses — so GitHub runs honor `github-api-url` and non-GitHub forges serve translated endpoints, refusing unmapped ones in-band. Blob content (`git/blobs`) refused: the channel has no file path, so it cannot apply the path-aware source masking blob bytes need, and base64-encoded bytes hide credential shapes from the redactor. | `tool-allowed-gh-api-repos`; endpoint allowlist; deny-listed paths (`/actions/secrets`, `/actions/variables`, `/dependabot/secrets`, `/environments/`, `/dispatches`, `/git/blobs/`) |
| `repo_contents` | Source files or directory listings of an explicitly allowlisted related GitHub repository (file reads go through the blob API and the masked path-aware source-safe policy, so a credential in a file never reaches the model in clear; directories return sorted name/type rows capped at `max_entries`, default 200, max 500). Unsupported on Forgejo. | same allowlist as `gh_api` |
| `web_fetch` | A URL on an allowlisted host; output capped at ~10 KB decoded text. Redirects followed up to 10 hops, each re-validated against the host allowlist. | `allowed-source-hosts`, `allowed-source-hosts-mode` |
| `web_search` | A ranked `{title, url, snippet}` list from the configured search endpoint — advertised only when `search-url` is set. The model supplies only the query; the host is fixed by input, and the result count is bounded 1..15 (`tool-max-search-results`). | `search-url` |

`tool-allowed-gh-api-repos` is a comma-separated `owner/repo` list (`*`
allows any repo the path allowlist still permits); empty means the current
repo only. Every result — file reads, grep matches, blame, API JSON, web
content — passes secret redaction and the byte cap (`tool-max-response-bytes`)
before it reaches the conversation.

**Tracked-files filter**: inside a git checkout, `read_file`, `find_files`,
`list_tree`, and `git_grep` only see committed files (`git ls-files
--cached`), bound to the pinned reviewed head. The review pipeline writes
its own scratch artifacts into the checkout, and a model that lists or
reads them spends evidence budget on text it already has. Outside a git
checkout the filter is inert.

### MCP servers (removed)

MCP server support is removed. `tool-mcp-servers`, `tool-mcp-token`, and
`tool-mcp-name-prefixes` are gone from the contract. The loop's tool
surface is the fixed read-only executor catalog above — no MCP tools, no
shell.

## Budgets

### Round cap

A round is one model turn. `tool-max-rounds` resolves to 4 when empty (the
default) and clamps to 1..6. The old adaptive round-cap scaling (#895) is
gone: the cap is the configured value, with no budget tracking.

### Tool-call budget

The loop executes tool calls up to the resolved budget. The primary lane
defaults to 40. `primary-tool-max-requests` overrides the route budget,
and `tool-max-requests` overrides when no route-specific value is set.
PR-size scaling (#810) is not applied in the current review path: the
budget is the tier default or the explicit override.

### Wall clock and tool timeouts

- `tool-loop-wall-clock-sec` (default 600, clamped 10..900) bounds the
  whole loop — every model round-trip plus tool execution. The loop checks
  the deadline before each turn and hands the remaining time to every model
  turn.
- `tool-request-timeout-sec` (default 20, clamped 1..300) bounds individual
  tool execution (file read, grep, API call, fetch).

The old per-turn model timeout (`tool-turn-timeout-sec`) and the verdict
wall-clock reserve (#1464) are gone. A slow model turn is bounded by the
remaining wall clock only — no reserve slice is held back for the closing
verdict.

## Context limits

Two limits bound what the loop holds. Without a declared context window
they are fixed; declare one per lane (`primary-model-context-tokens`,
`fallback-model-context-tokens`, or `model-context-tokens` for both) and
they scale with it:

| Limit | No window declared | Window declared (normal range, ceiling) | Input override |
| --- | --- | --- | --- |
| Conversation cap | 24,000 tokens | ~75% of window, up to 250k tokens | `tool-max-conversation-tokens` |
| Each tool result | 12 KB | ~2% of window, up to 64 KB | `tool-max-response-bytes` |

The conversation cap is a hard stop, not a compaction watermark. When the
provider-reported total tokens reach it, the loop ends `unavailable` with
`budget_exhausted`. The old compaction and evidence-digest paths
(`tool-loop-summarize`) are gone: the loop never rewrites conversation
history.

A declared window first reserves `tool-max-tokens-per-turn` (default 400),
2,000 tokens of framing, and 2,300 tokens of advertised tool schemas, so
the conversation, each turn's completion, and the `tools` field always fit.
A window too small for that reserve plus a 4,000-token conversation is
refused at startup with a clear error. Small windows push both limits below
the undeclared defaults.

`tool-max-conversation-tokens` overrides the derived cap directly. It must
be positive and must fit the declared window after the reserves, or the run
is refused rather than silently capped. The byte inputs are operator
overrides: used as-is, even beyond the derived envelope, if they fit the
model's window.

The marker's `context_budget` and `context_peak` show the budget the run
used and how much of it the conversation actually reached (see
[Telemetry](telemetry.md)).

`tool-corpus-max-bytes` has no current consumer. The first-turn corpus is
sized by the review's corpus budgets (the diff and file caps), not by a
loop input.

## Stop reasons

The loop resolves exactly two outcomes: `verdict`, or `unavailable`. A
`verdict` proceeds to the decision boundary and disposition. An
`unavailable` review settles through the `on-model-failure` policy — never
salvaged into a verdict.

`unavailable` carries one reason:

| Reason | Meaning |
| --- | --- |
| `budget_exhausted` | The turn cap (`tool-max-rounds`) or the conversation cap was reached. |
| `invalid_format` | The terminal reply was unparseable or invalid and format recovery was spent or unavailable. Carries an `invalidKind` naming the shape failure. |
| `deadline_exceeded` | `tool-loop-wall-clock-sec` elapsed. |
| `cancelled` | The run was cancelled. The engine raises a cancellation error. |

The `invalidKind` values: `empty_response`, `truncated_finish`, `not_json`,
`not_object`, `missing_decision`, `invalid_decision`, `empty_summary`,
`missing_findings`, `invalid_findings`, `invalid_unknowns`,
`invalid_prior_finding_checks`, `terminal_validation_failed`. No reply text
ever travels in a diagnostic: an unusable verdict is never salvaged.

The marker's `tool_stop_reason` carries the stop reason (`verdict` or the
unavailable reason) on every run where the loop ran.

## Run artifacts

- `review-loop-outcome.json` — lane, stop reason, turn count, tool-call
  counters (issued, executed, refused), tool-result bytes, usage, and the
  budget the run resolved.
- `review-coverage.json` — records that the loop ran (`tool_loop_ran`) and
  records the removed folds: `enforcement_harness` and `partial_coverage`
  are null, `required_checks` and `required_check_fold_status` are
  `"none"`. This slice runs no required-check fold and no obligation fold.
- `final-disposition.json` — the final disposition, bound to the reviewed
  head at the write site.

The old `tool-harness.json` artifact is gone. A standalone `publish` on a
legacy run directory can still read old harness artifacts; on a current run
the publish read-back resolves coverage UNKNOWN (fail closed), never a
silent "clean".

## Fork behavior

The tool loop never runs on cross-repository (fork) pull requests. The fork
lane advertises no tool schemas and dispatches no tools: the trusted-base
checkout is never the fork head's evidence surface, so there is no honest
source for a file tool to read. A hallucinated tool call is refused with an
error result. `tool-enable-for-forks` has no consumer in the current
runtime — setting it does not give a fork PR a tool surface.

The same fail-closed posture covers non-fork runs whose pinned-head
tracked listing fails or truncates: a partial listing cannot prove the
tracked surface, so the run advertises and dispatches no source tools and
logs one bounded reason.

## Removed with the old loop

The v4 cutover retired the old native tool loop (`src/tools/loop.ts`) and the tool
harness. The full inventory lives in
[docs/audits/signoff-legacy-deletion.md](audits/signoff-legacy-deletion.md).
This page no longer describes, and the contract may still carry until the
config lane cuts it:

- The planning corpus with a verdict-turn swap. One user message now
  carries the corpus, and the loop ends on the first parseable verdict.
- The `STOP_*` stop-reason vocabulary and the partial-coverage fold that
  computed unread-file gaps. The engine records coverage as null; there is
  no fold.
- MCP server support (above).
- Adaptive round-cap scaling (#895) and PR-size budget scaling (#810).
- The verdict wall-clock reserve (#1464) and the streamed→non-streamed turn
  retry.
- Context compaction and evidence-digest summarization
  (`tool-loop-summarize*`).
- The per-turn model timeout (`tool-turn-timeout-sec`), the corpus byte
  limit (`tool-corpus-max-bytes`), tool-failure enforcement
  (`tool-failure-enforcement`, `tool-min-successful-requests`), and the
  fork tool opt-in (`tool-enable-for-forks`). These inputs have no
  production consumer. An unavailable review settles through the
  on-model-failure policy instead.
- The corpus-only degradation path. Corpus-first review is now intrinsic:
  the single user message carries the diff, and a model that never calls a
  tool simply returns a verdict.
- The evidence-repair continuation (#1145, removed by #1658).