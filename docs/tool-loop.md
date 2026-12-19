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

Kanmon lists tools for each review. Fork reviews and reviews without a verified file listing receive no tools.

| Tool | Reads | Gated by |
| --- | --- | --- |
| `read_skill` | One skill from the trusted base commit. | A trusted base reference and a nonempty skill catalog |
| `changed_file_diff` | A page of changed files, a patch, or source before or after the change. | A verified snapshot range |
| `read_file` | Read a source file, with an optional line window (`offset`/`limit`). The response fits the per-result limit (12 KB by default; [Context limits](#context-limits)). | workspace path guard; tracked-files filter (see below) |
| `find_files` | Repository file paths (not contents) matching glob against relative path or basename, e.g. `*config*`, `*.toml`, `*/route.ts`. Sorted, capped at `max_results` (default 100, max 300). Never descends into `.git` or follows symlinks. | tracked-files filter |
| `list_tree` | Repository entries (`{path, type}`, no contents) bounded by `depth` (default 2, clamped 1..4) and `max_entries` (default 200, max 500). A file path returns one-row listing. | tracked-files filter |
| `git_grep` | Search a file, directory, or the repository with `git grep -E`. Return matching lines or counts by file. The tool retries invalid patterns as fixed strings. | workspace path guard; tracked-files filter |
| `git_log` | Recent commit history (hash, date, author, subject), optionally scoped path; no file content. Capped at `max_count` (1..100, default 20). | workspace path guard |
| `git_blame` | Line-level authorship of a tracked file, optionally `start`/`end` range. | workspace path guard; sensitive-file block |
| `run_command` | stdout/stderr of one named command in a fixed allowlist — `git_status_short`, `git_diff_stat`, `git_diff_name_only`. The model supplies only the name; no shell text is ever accepted. | fixed argv catalog |
| `gh_api` | Structured JSON read-only API endpoint (`repos/`, `issues/`, `search/`, `releases/`, `git/` prefixes only; GitHub-REST-shaped paths), allowlisted repo. Calls are served through the run's configured forge capability — the same `PlatformAdapter.ghApi` seam every platform read uses — so GitHub runs honor `github-api-url` and non-GitHub forges serve translated endpoints, refusing unmapped ones in-band. Blob content (`git/blobs`) refused: the channel has no file path, so it cannot apply the path-aware source masking blob bytes need, and base64-encoded bytes hide credential shapes from the redactor. | `tool-allowed-gh-api-repos`; endpoint allowlist; deny-listed paths (`/actions/secrets`, `/actions/variables`, `/dependabot/secrets`, `/environments/`, `/dispatches`, `/git/blobs/`) |
| `repo_contents` | Source files or directory listings of an explicitly allowlisted related GitHub repository (file reads go through the blob API and the masked path-aware source-safe policy, so a credential in a file never reaches the model in clear; directories return sorted name/type rows capped at `max_entries`, default 200, max 500). Unsupported on Forgejo. | same allowlist as `gh_api` |
| `web_fetch` | A URL on an allowed host. Kanmon checks the host at each redirect and follows up to 10 redirects. | A nonempty host list after Kanmon applies `allowed-source-hosts-mode` to `allowed-source-hosts` |
| `web_search` | Set `search-url` to the final search endpoint. Kanmon sends the query there and rejects redirects. The endpoint returns ranked `{title, url, snippet}` results. `tool-max-search-results` limits the count to 1 through 15. | `search-url` |

`tool-allowed-gh-api-repos` is a comma-separated `owner/repo` list (`*`
allows any repo the path allowlist still permits); empty means the current
repo only. Every result — file reads, grep matches, blame, API JSON, web
content — passes secret redaction and the byte cap (`tool-max-response-bytes`)
before it reaches the conversation.

If a snapshot `read_file` result has `next_offset`, pass it as `offset` to
continue. If `partial_last_line` is true, the response includes only the start
of the final returned line. The next page starts on the following line.

In `changed_file_diff`, set `blob_side` to `base` or `head` to read a
listed file at the merge base or reviewed head. The tool supports regular
UTF-8 files up to 16 MiB. The page cursor refers to the masked text. Use
`next_start_byte` with the same path and side to continue.

In `git_grep`, `mode: "matches"` (default) returns `path:lineno:content`.
`mode: "counts"` returns the number of matching lines per text file.
Counts help locate files and never serve as source evidence.
When present, `total` counts matches in `matches` mode and files in `counts` mode.
Set `literal: true` to search for exact text. Set `exclude_path` to omit one
file from the reviewed snapshot, such as the changed file that defines a name.
A match helps locate related code. It does not prove that the code runs.

`offset` starts at 1. `max_results` limits each page to 1 through 200 entries (default 60).
To continue, pass `next_offset` as `offset` with the same search parameters.
`truncated` means the page omits results, including earlier pages. Even the last page alone cannot prove a complete search.
If `capture_truncated` is true, Git output exceeded the capture limit. Narrow the search to see results beyond that limit.

During a review, `read_file`, `find_files`, `list_tree`, and `git_grep` use
the reviewed commit. They do not depend on which files exist in the local
checkout. The source index excludes sensitive paths, symlinks, and submodules.

### MCP servers (removed)

MCP server support is removed. `tool-mcp-servers`, `tool-mcp-token`, and
`tool-mcp-name-prefixes` are gone from the contract. The loop's tool
surface is the fixed read-only executor catalog above — no MCP tools, no
shell.

## Budgets

### Round cap

A round is one investigation turn. The default round setting is 4 before
scaling with the tool budget, up to 32 investigation turns. An explicit
setting clamps to 1..6 before doubling. The closing turn and one format
repair use the same conversation.

The default tool budget is 40 and scales with changed files and lines up to
50. `primary-tool-max-requests` takes precedence over `tool-max-requests`.

The whole loop uses `tool-loop-wall-clock-sec`. The default is 600 seconds,
and the range is 10..900. The closing turn has a reserved share of that time.
`tool-turn-timeout-sec` limits a model turn and defaults to 180 seconds.
`tool-request-timeout-sec` limits individual tool calls and defaults to 20.

## Context limits

The review conversation is append-only. Once a tool result enters the
conversation, later turns carry it unchanged. Signed thinking blocks stay
with the same provider and are not sent to a fallback provider. If the
provider rejects the request because it exceeds the context window, the
loop ends with `context_limit_exceeded` without dropping evidence.

The default corpus and tool result limits are 50,000 and 12,000 bytes when
no model window is declared. With a declared window, the limits scale with
it. Explicit byte overrides take precedence.

## Stop reasons

The loop resolves exactly two outcomes: `verdict`, or `unavailable`. A
`verdict` proceeds to the decision boundary and disposition. An
`unavailable` review settles through the `on-model-failure` policy — never
salvaged into a verdict.

`unavailable` carries one reason:

| Reason | Meaning |
| --- | --- |
| `budget_exhausted` | The turn allowance ended before a usable verdict. |
| `invalid_format` | The terminal reply was unparseable or invalid and format recovery was spent or unavailable. Carries an `invalidKind` naming the shape failure. |
| `deadline_exceeded` | `tool-loop-wall-clock-sec` elapsed. |
| `cancelled` | The run was cancelled. The engine raises a cancellation error. |

The `invalidKind` values: `empty_response`, `truncated_finish`, `tool_call_during_closing`, `not_json`,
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
- Model-generated evidence summaries (`tool-loop-summarize*`).
- Tool-failure enforcement and fork tool opt-in. The fork trust boundary remains unchanged.
- The corpus-only degradation path. Corpus-first review is now intrinsic:
  the single user message carries the diff, and a model that never calls a
  tool simply returns a verdict.
- The evidence-repair continuation (#1145, removed by #1658).
