# Signoff E — provider/harness parity audit

Status: durable partial report. Source inspection and artifact analysis only — no builds,
tests, installs, live inference, or GitHub writes were performed for this audit.
Audit base: `e4fc0784` on branch `signoff/audit-provider` (worktree
`/Users/joryirving/orca/workspaces/pr-reviewer-action/signoff-provider`).

Area E question (program brief, "Simplifying Signoff's reviewer architecture"): what is the
actual provider/harness behaviour of Signoff versus the OpenCode V2 setup used historically
for the PR #1982 comparison, with equivalent providers, and what matched offline
qualification would settle parity claims? Findings below separate what is evidenced from
what remains an evidence gap.

---

## 1. Evidence base and provenance

### 1.1 Signoff side

- Source at `e4fc0784`, read directly. Provider stack: `src/model/` + `src/transport/` =
  **8,640 LOC** (conversation 1,662; verdict 1,038; http 869; call 684; transport 719;
  sse 559; request 473; terminal 442; governor 391; headers 313; telemetry 297; timing 144;
  types 436).
- Public provider surface: `contracts/action-v3.yml` (210 inputs), notably `ai-base-url`,
  `ai-api-format` (openai|anthropic), `ai-model`, `ai-api-key`, `ai-max-tokens` (default
  16384), `ai-temperature` (default "0.1"; empty string omits the field),
  `ai-reasoning-effort` (+ per-tier variants), `ai-anthropic-effort-support` (#998 opt-in),
  `ai-anthropic-structured-output-support`, `ai-tokens-param`, `ai-extra-headers`,
  `ai-primary-retries`, `ai-primary-retry-delay-sec`, fallback/primary/smart routing inputs.
- Documented semantics: `docs/telemetry.md`, `docs/models-and-routing.md`,
  `docs/tool-loop.md`.

### 1.2 OpenCode V2 side — version recovered, not guessed

The historical comparison run was located in the local session store
(`~/.local/share/opencode/opencode.db`, read-only):

- Session `ses_d8f2e87e1ffeJx5S8udn0pmDOP`, title "Review PR #1982 commit range",
  **recorded version `2.5.1`** (`session_v2.version`), directory
  `/Users/joryirving/git/pr-reviewer-action`, created 2026-12-13T19:11:45Z.
- Model recorded on the session and on the model-switch event:
  **`litellm-anthropic/MiniMax-M3.1-Flash`, variant `medium`** — exactly the brief's
  requested primary comparison model and effort level.
- The review prompt itself pinned exact heads: base `ebfe17ca…`, head `760b1c06…`
  (PR #1982 commit range).
- The locally installed binary `~/.opencode/bin/opencode` reports `v2.5.1` and has mtime
  2026-12-09, before the run; runtime logs record `version=2.5.1 channel=latest` at the
  run window. The binary embeds readable provider JS, which is the source of the
  wire-behaviour claims in §3. Caveat: no build-hash record ties the Dec 13 run
  byte-identically to the current binary; same version string and pre-run mtime make this
  highly likely but not proven (gap G2).

### 1.3 Recovered baseline numbers for the historical OpenCode run (#1982)

From `session_v2` / `session_message` / `session_part` (authoritative over the brief's
recollection):

| Metric | Value | Source |
|---|---|---|
| Wall time | 141.4 s (≈ brief's "2m21s") | time_created → time_updated |
| Assistant turns (model requests, proxy) | 32 | session_message type=assistant |
| Tool calls | **34** (shell 33, write 1), all completed | session_part |
| Reasoning parts | 24, each with a `native.signature` | session_part |
| Input tokens | 74,752 | session_v2 accounting |
| Output tokens | 5,812 | session_v2 accounting |
| Reasoning tokens | 9,192 | session_v2 accounting |
| Cache read tokens | **996,416** (≈13.3× input) | session_v2 accounting |
| Cache write tokens | 0 | session_v2 accounting |
| First-token latency (first turn) | ≈1.4 s, `streamed` +1.7 s | assistant msg time fields |

Discrepancy note: the program brief recalls "30 tool calls"; the session DB records 34
tool parts. The DB is primary evidence. The brief's pr-reviewer-action side numbers for
#1982 (9m23s, 31 requests, 49,092 completion tokens, 40 tool calls) are taken as reported
from workflow logs and were not re-verified here (no GitHub reads performed).

---

## 2. Signoff provider stack — what the code does

Condensed map with anchors; detail in the cited modules.

- **Request building** — `src/model/request.ts`: `buildModelRequest` per wire family;
  OpenAI strict verdict JSON schema (`OPENAI_VERDICT_JSON_SCHEMA`); reasoning effort sent
  as OpenAI `reasoning_effort` verbatim (`request.ts:471`) vs Anthropic
  `output_config.effort` **only under explicit operator opt-in** `anthropicEffortSupported`
  (`request.ts:425`, #998); Anthropic system cache checkpoint (#1655).
- **Conversation assembly** — `src/model/conversation.ts`: TOOL_SCHEMAS; Anthropic cache
  breakpoints ≤3 total (stable system + last tool + one moving breakpoint, #1220/#263);
  verdict-turn tools dropped on the OpenAI wire but kept on Anthropic (#1790);
  verdict-turn collapse vs `keepFullHistoryOnVerdict` (#1222). **No thinking-block or
  signature replay**: history carries assistant text + tool calls only; reasoning appears
  solely in response diagnostics (`src/model/response-diagnostics.ts` counts
  `thinking_blocks` for observability) — confirmed by grep over `src/model/`.
- **Call loop** — `src/model/call.ts`: tier retry loop with allowance=1 (#1305),
  `TIER_RETRY_MAX_DELAY_SEC=5`, parse-fail cap 2, budget raise 4×/ceiling 32768 (#1047),
  min-one-attempt (#867), terminal classifier (#1080), governor admission (#1515),
  streamed→non-streamed verdict retry (#637).
- **Transport** — `src/transport/transport.ts`: HTTP retry tree for 429/500/502/503/504,
  `HTTP_RETRY_ATTEMPTS=3`, cap 30 s, Retry-After honoured; `max_tokens` clamp (#824);
  structured-output strip (#1047) sharing one strip budget with checkpoint strip (#1655);
  `onWireCall` reporting (#1200/#1466). `src/transport/http.ts`: **whole-body buffering**
  with 32 MiB cap (#745); timing probe stamped from dispatch (`http.ts:685-690`,
  `778-790`); userinfo credential channel (#1428); extra headers (#1037).
- **SSE** — `src/transport/sse.ts`: OpenAI + Anthropic reassembly; per-field zero-rule
  usage accounting (#1466, fixes MiniMax/LiteLLM `prompt=0 cached=-` shapes); quality probe
  (#1628). `src/transport/timing.ts`: `firstEventSec`/`firstSseEventSec`/`firstContentSec`/
  `totalSec`, symbol-attached.
- **Telemetry** — `src/model/telemetry.ts`: format-aware usage normalization (#1199),
  `cacheHitRatio`, governor telemetry. `src/tools/harness.ts`: `accumulateUsage` (#910,
  `harness.ts:562`), per-round `NativeLoopRoundTelemetry` (`harness.ts:3827`), verdict
  record with probe summary and `decode_tokens_per_sec` (`harness.ts:1526-1533`).
- **Discarded-attempt records** — `src/tools/stream-attempt.ts` (#1628): bounded,
  content-free failure enum (`http_status`, `transport_timeout`, `connection_closed`,
  `cancelled`, `sse_malformed`, `provider_error_object`, `empty_completion`, `unknown`)
  with per-attempt elapsed and wire instants; plus `native_loop_verdict_transport_retry`
  (#1687).

---

## 3. OpenCode V2.5.1 wire behaviour — evidenced from the version-matched binary

Extracted from embedded provider JS in `~/.opencode/bin/opencode` (v2.5.1; see G2 caveat):

- **Request body (Anthropic family)**: `{model, system, messages, tools, tool_choice,
  stream: true (always), max_tokens, temperature, top_p, top_k, stop_sequences, thinking,
  output_config, cache_control, container, inference_geo, metadata, service_tier, speed}`.
  Streaming is unconditional on this path.
- **Reasoning replay**: stored reasoning parts are re-sent as
  `{type:"thinking", thinking:<text>, signature:<sig>}`; `redacted_thinking` with `data`
  is supported; empty signature is sent as `""` only where the provider does not require
  one. The historical run's 24 reasoning parts each carry a signature, so the replay path
  was exercised.
- **Effort mapping**: provider-ID family dispatch — anthropic-family →
  `output_config:{effort}` (plus a `thinking` block unless the provider is marked manual);
  `openai.gpt-oss` → `reasoning_effort`; `openai.*`/`xai.*` → `reasoning:{effort}`;
  otherwise `reasoningConfig:{type:"enabled",maxReasoningEffort}`. Thinking params resolve
  to `adaptive` + `display:"summarized"` + `block_binding.prefix_mismatch_behavior:
  "drop_block"`, or `enabled` + `budget_tokens`, or `disabled`.
- **Usage schema**: `input_tokens`, `output_tokens`, `cache_creation_input_tokens`,
  `cache_read_input_tokens`, `output_tokens_details.thinking_tokens` — per message,
  aggregated to session (`TokenUsage.Info {input, output, reasoning, cache:{read,write}}`).
- **Beta headers observed in code**: `interleaved-thinking-2025-05-14`,
  `compact-2026-01-12` (compaction), `mid-conversation-output-config-2026-07-01`,
  `inline-tools-2026-09-15`.
- **Retry/error handling**: typed provider errors carry `status` and `retryAfterMs`
  (parsed from Retry-After); 503/529 classify as `overloaded`; a rate-limiter path gives
  429 responses adaptive feedback. The exact retry budget/backoff policy for the
  LiteLLM-Anthropic route was **not** extracted (gap G1).
- **Local config for the historical run**: compaction auto, keep 20,000 tokens, buffer
  16,384; tool output caps 800 lines / 16 KB. `OPENCODE_CONFIG` env is supported by the
  binary (relevant to §6 Phase 0: a throwaway config can be used without touching user
  config).

---

## 4. Parity by dimension

Verdict key: **parity** (equivalent observable behaviour), **divergence** (different but
both defensible), **gap** (one side unmeasured).

### 4.1 Endpoint / model selection
- Signoff: explicit `ai-base-url` + `ai-api-format` wire selection, tier routing
  (primary/smart/fallback), primary-first policy (#965). OpenCode: provider package per
  provider-ID; model+variant selection.
- Historical match is possible: both ran MiniMax-M3.1-Flash through a LiteLLM-Anthropic
  endpoint. **Verdict: parity achievable; effective settings must be captured, not assumed**
  (see §5).

### 4.2 Reasoning effort
- Signoff: OpenAI wire `reasoning_effort` verbatim; Anthropic wire `output_config.effort`
  **only when `anthropicEffortSupported` opt-in is set** (#998) — default off.
- OpenCode V2: anthropic-family providers get `output_config:{effort}` automatically;
  the historical run used variant `medium` and produced 9,192 reasoning tokens.
- **Verdict: divergence.** Same nominal "medium" can mean effort-on-the-wire in OpenCode
  and effort-omitted in Signoff unless the operator opt-in is set. This is the single
  largest silent behavioural difference for the qualification's primary model. Qualification
  must record the opt-in state as an effective provider setting.

### 4.3 Reasoning replay (thinking blocks / signatures)
- Signoff: reasoning is **discarded from history**; no signature replay anywhere in
  `src/model/conversation.ts`.
- OpenCode V2: replays `thinking` blocks with signatures (and `redacted_thinking`).
- **Verdict: divergence with cost consequences.** Signature replay affects Anthropic-side
  cacheability and model behaviour on subsequent turns; the historical OpenCode run's
  996,416 cache-read tokens (13.3× input) were produced under replay. Signoff's
  breakpoint scheme (#1220/#263, #1655) compensates differently. Do **not** propose a
  replay change without qualification data (§7 P3).

### 4.4 Sampling and caps
- Signoff: temperature default 0.1 (omittable via empty string); `ai-max-tokens` default
  16384 with provider clamp (#824) and parse-fail budget raise 4×/32768 ceiling (#1047);
  structured-output strip when unsupported (#1047).
- OpenCode V2: passes `temperature/top_p/top_k/stop_sequences` through from model config;
  `max_tokens` from model limits; body builder always includes them.
- **Verdict: parity in shape, divergence in defaults.** The historical OpenCode run's
  actual temperature/max_tokens values were not persisted (gap G3).

### 4.5 Streaming
- Signoff: **whole-body buffering** (`src/transport/http.ts`) — the response is fully
  downloaded before SSE reassembly; nothing is consumed incrementally. Streamed→non-streamed
  retry exists (#637) but it is a recovery path, not incremental consumption.
- OpenCode V2: unconditional `stream:true`; per-message `firstToken`/`streamed`/`completed`
  instants show true incremental delivery (first token ≈1.4 s in the baseline run).
- **Verdict: divergence.** This drives the telemetry-semantics finding in §5 and means
  latency/token-rate figures are not comparable across harnesses without correction.

### 4.6 Cache and compaction
- Signoff: Anthropic explicit cache breakpoints ≤3 (stable system + last tool + one moving
  message, #1220/#263; system checkpoint #1655); OpenAI cached tokens are read-only
  accounting; verdict-turn history collapse (#1222) with `keepFullHistoryOnVerdict`.
- OpenCode V2: `cache_control` passthrough in the body builder; automatic compaction
  (keep 20k / buffer 16k in the historical config) plus `compact-2026-01-12` beta.
- **Verdict: divergence in mechanism, parity in intent.** Cache-hit ratios must be
  measured on the same endpoint to compare (§6 metrics).

### 4.7 Tool serialization
- Signoff: TOOL_SCHEMAS; verdict turn drops tools on OpenAI wire, keeps them on Anthropic
  (#1790); tool-result normalisation with sorted JSON args (`conversation.ts:880-897`).
- OpenCode V2: tools mapped per request (`Xl(p.request.tools)`), `tool_choice` honoured,
  provider-executed vs local call distinction in replay.
- **Verdict: parity achievable; the #1790 asymmetry is a deliberate per-family choice that
  qualification should confirm is wire-equivalent for the primary model's endpoint.**

### 4.8 Retries and recovery
- Signoff: layered and heavily instrumented — HTTP 3 retries (429/5xx, cap 30 s,
  Retry-After honoured), tier allowance=1 (#1305), parse-fail cap 2, min-one-attempt
  (#867), terminal classifier (#1080), #637 stream→non-stream, #1687 verdict transport
  retry, #1628 discarded-attempt records (content-free enum + wire instants).
- OpenCode V2: typed errors with status/retryAfterMs, overloaded=503/529, adaptive 429
  feedback; **per-attempt retry accounting is not persisted in the session DB** (the
  baseline run shows 0 error messages, so nothing was lost there, but the artifact cannot
  prove retries didn't happen).
- **Verdict: Signoff is strictly better instrumented here; OpenCode's retry budget is an
  evidence gap (G1), not a parity claim.**

### 4.9 Accounting
- Signoff: format-aware usage normalization (#1199), per-field zero-rule (#1466),
  `cacheHitRatio`, billed sums over all attempts for the verdict record, per-round records
  with `prompt_tokens`/`completion_tokens`/`cached_tokens`/`cache_write_tokens`/
  `uncached_prompt_tokens`.
- OpenCode V2: per-message `TokenUsage` + session aggregation; reasoning tracked as a
  separate channel (output 5,812 vs reasoning 9,192 in the baseline).
- **Verdict: divergence in bookkeeping shape.** Signoff folds reasoning into completion
  accounting differently than OpenCode's split channels; the qualification metric table
  (§6.3) defines the mapping so comparisons are explicit rather than accidental.

---

## 5. Timing semantics — the buffered-output finding (priority item)

`decode_tokens_per_sec` (`src/tools/loop.ts:698-707`) computes
`completionTokens / (totalSec − firstContentSec)`, returning null only when the window is
≤ 0. The timing probe stamps `firstEventSec`/`firstContentSec`/`totalSec` from dispatch
(`src/transport/http.ts:685-690`, `778-790`), but because the body is **fully buffered
before reassembly**, the first-content observation collapses toward `totalSec`. Two
consequences:

1. **Window collapse**: a buffering proxy/gateway or a fast body yields a near-zero
   window and an implausibly high rate. There is **no plausibility floor** in the code.
2. **Doc/code mismatch**: `docs/telemetry.md:179` promises the value is null "when the
   answer did not stream" — but with whole-body buffering every answer is effectively
   non-streamed at consumption time, and the code has no way to know that. The promise is
   not enforceable from the implementation; observed values are either null (window ≤ 0)
   or a rate over a collapsed window.

By contrast, OpenCode V2's streaming path gives a genuine content window (its baseline
run: first token ≈1.4 s into a 141 s session). **Cross-harness tokens/sec comparisons are
invalid unless corrected for buffering.** Signoff's other timing fields are sound:
`model_sec` explicitly includes retries, `attempts`/`wire_calls` are counts-not-
measurements, and timing fields describe the accepted attempt only (`docs/telemetry.md`
verdict-record paragraph, implemented at `harness.ts:1526-1533`). The #1628
discarded-attempt records are the right shape: bounded enums, per-attempt elapsed, wire
instants null when unobserved, content-free by construction.

---

## 6. Effective-wire evidence gaps (explicit)

- **G1 — OpenCode retry budget**: error taxonomy and Retry-After propagation confirmed in
  the binary; the actual retry count/backoff policy for the LiteLLM-Anthropic route was
  not extracted. Do not claim retry parity either way.
- **G2 — build identity**: the Dec 13 run is recorded as version 2.5.1 and the installed
  binary is v2.5.1 with pre-run mtime, but no build hash ties them byte-identically.
- **G3 — historical OpenCode request bodies**: temperature/max_tokens/thinking-binding
  values were not persisted (session DB stores results, not request bodies). The exact
  MiniMax effort binding (adaptive vs enabled+budget_tokens) resolves only at capture.
- **G4 — Signoff's historical #1982 run** (9m23s / 31 requests / 49,092 completion /
  40 tool calls) is brief-reported from workflow logs; not re-verified in this audit.
- **G5 — effective provider settings artifact**: Signoff repairs (max_tokens clamp #824,
  structured-output strip #1047, effort opt-in honouring) happen in transport/request code
  without a durable record in the run artifact. "What was actually sent" is reconstructable
  from code + config, not directly observable from outputs.
- **G6 — request-count proxy asymmetry**: OpenCode's session DB has no per-message request
  count; assistant-message count (32 baseline) is a proxy for model requests, while
  Signoff records `attempts` and `wire_calls` exactly. Comparison must label the OpenCode
  figure a proxy.
- **G7 — repeated-reads extraction**: Signoff has `tools_deduplicated` + dedup notes;
  OpenCode's equivalent requires parsing shell command strings from session parts. The
  qualification protocol defines a shared rule (§7.4) rather than assuming either native
  counter is complete.

---

## 7. Proposed parity/observability changes (small, evidenced only)

- **P1 — decode-rate plausibility guard** (evidenced by §5): add a bounded plausibility
  ceiling to `decodeTokensPerSec` (or emit null when the content window is below a small
  floor), and align `docs/telemetry.md:179` with what the buffered transport can actually
  assert. Cheapest correct fix: treat whole-body-buffered responses as "did not stream"
  for this field, since that is structurally true today.
- **P2 — effective-provider-settings record** (G5): persist one bounded record per run —
  wire family, model id, effort value sent (or "omitted: opt-in off"), tokens-param name,
  clamp/strip repair events with before→after values. Content-free numbers/enums only,
  same discipline as #1628 records. This is what makes the qualification's
  "effective provider settings" metric directly observable instead of reconstructed.
- **P3 — thinking-replay parity: measure first, decide later** (§4.3): no code change
  proposed. The divergence is real and possibly load-bearing (cache-read ratios, repeated
  reads). Qualification P-phase should capture the cost delta before any opt-in is designed.
- **P4 — cache comparability note**: no change; qualification must run both harnesses
  against the same endpoint so `cacheHitRatio` vs OpenCode's `cache.read` (baseline
  996,416) are measured under matched conditions.

Nothing here is a runtime change made in this audit — `src/` is untouched; these are
proposals for separate issues/PRs.

---

## 8. Matched offline qualification protocol

Design constraints honoured: no live cloud inference without authorization; historical
comparisons are **observational** unless variables are controlled; OpenCode is compared,
not adopted as a dependency.

### 8.1 Phase 0 — offline request capture (no inference, localhost only)

Goal: settle G3/G5 by capturing what each harness actually puts on the wire, for the same
input, with zero model cost.

1. Stand up a local mock endpoint (Anthropic `/v1/messages` + OpenAI `/v1/chat/completions`
   shapes) in the approved temp dir
   (`/private/var/folders/jh/4ss4bk3x1zgd8ff7nm_j4r0c0000gn/T/opencode/…`, outside the
   worktree). It records every request body/headers (credentials redacted at capture) and
   returns canned completions.
2. **Signoff**: point `ai-base-url` at the mock with `ai-api-format` both ways; drive the
   runtime against a pinned fixture PR head. Cheapest first: reuse/extend the existing
   request-shape tests (`tests-v3/request.test.ts`, `tests-v3/http-transport.test.ts`)
   rather than a full action run — no new dependencies.
3. **OpenCode V2.5.1**: throwaway config via `OPENCODE_CONFIG` (env confirmed in the
   binary) with provider `baseURL` → mock, memini plugin disabled, read-only tool subset,
   same pinned fixture prompt (base/head SHAs in the prompt, mirroring the historical
   review prompt). Verify `opencode run` non-interactive support with `--help` only
   (lightweight) before scheduling.
4. Diff the captured bodies per dimension: wire family, model id, effort field placement
   (`reasoning_effort` vs `output_config.effort`), thinking block presence/binding, tools
   on final/verdict turn (#1790 asymmetry), cache_control breakpoints vs OpenCode's
   placement, temperature/max_tokens, system prompt structure, tool schema shape.
5. Deliverable: a capture report appended to this doc (or a sibling fixture under
   `tests/fixtures/` if the coordinator wants it durable in-repo).

Phase 0 requires a coordinator slot for any npm/test execution; the protocol above is
written to need only the existing locked toolchain.

### 8.2 Phase 1 — gated live matched replay (requires explicit authorization)

Only after Phase 0 and with cloud-quota authorization:

- **Primary comparison model**: MiniMax-M3.1-Flash at **medium** on both harnesses,
  same LiteLLM-Anthropic endpoint, same window (endpoint state varies; note timestamps).
- **Historical anchors** (observational only — different builds/dates/endpoint states):
  - Workflow URLs from the brief: `runs/49005302644/job/150731362668` (#1982 action run),
    `runs/48906181706/job/150409595335` (#1979),
    `runs/49175324790/job/151275385785` (#1985 organic review; branch exists locally at
    `8cc1193a`, preliminary, not privileged).
  - Recovered OpenCode baseline for #1982: §1.3 table (session
    `ses_d8f2e87e1ffeJx5S8udn0pmDOP`).
- **Controlled replays**: each case run twice per harness where quota allows, to separate
  provider-side variance from harness difference. Variables controlled: model, endpoint,
  effort (opt-in state recorded per P2), head SHA, prompt template.

### 8.3 Case groups (from the program brief)

| Group | Source material | Target behaviour |
|---|---|---|
| False-approval cases | `evals/organic-regressions.json` (5 cases with `claim`/`counterexample`/`verification`), curated additions from historical dogfood | A wrong APPROVE must not recur; both harnesses' verdict quality on identical heads |
| Unnecessary-INCOMPLETE cases | `evals/corpus-real-prs.json` (`real_pr_corpus.vulnerable` groups), `evals/real-pr-fixtures/` | Adequate-evidence PRs must not stall; measures materiality-bar behaviour |
| Genuine unavailable cases | fixtures with missing/unfetchable head evidence | Fail-closed INCOMPLETE, not fabrication; recovery telemetry |
| Simple PRs | small diffs from `real-pr-fixtures/` | Baseline latency/cost parity |
| Complex PRs | large multi-file diffs (e.g. #1982-scale refactor) | Round count, cache behaviour, tool-loop efficiency |
| Dependency updates | corpus entries with pin bumps | `dependency_coverage` rail behaviour, advisory lookups |
| Requirement-heavy PRs | requirement-trace fixtures (`tests-v3/requirement-trace-wire.test.ts` shapes) | Distributed requirement proof under equivalent providers |

### 8.4 Metric table (required items → where each side records it)

| Metric | Signoff artifact | OpenCode V2 artifact | Notes |
|---|---|---|---|
| Exact-head evidence | head SHA in request/prompt + corpus pin | head SHA in prompt + `session_message` | both pinned per case |
| Effective provider settings | **gap G5 → P2 record**; interim: wire capture (Phase 0) | **gap G3 → wire capture (Phase 0)** | never assume |
| Verdict quality | verdict JSON (schema-pinned) | final text verdict (parse APPROVE/REQUEST_CHANGES/INCOMPLETE) | vs case ground truth |
| Material findings | findings artifact | findings in final text | severity-mapped, not verbatim |
| Elapsed time | `model_sec`, wall-clock budget fields | `time_created`→`time_updated` (baseline 141.4 s) | comparable |
| Model requests | `attempts` + `wire_calls` (exact) | assistant-message count (proxy, G6) | label proxy |
| Completion tokens | `completion_tokens` (billed sum over attempts) | `tokens.output` + `tokens.reasoning` (split channels, §4.9) | map explicitly |
| Input tokens | `prompt_tokens`, `uncached_prompt_tokens` | `tokens.input` (baseline 74,752) | |
| Cached tokens | `cached_tokens`, `cache_write_tokens`, `cacheHitRatio` | `cache.read`/`cache.write` (baseline 996,416 / 0) | same endpoint required |
| Tool calls | `tools_requested/executed/refused/deduplicated` | tool parts count + state (baseline 34) | |
| Repeated reads | `tools_deduplicated` + dedup notes | parsed duplicate command/file reads (G7) | shared rule: identical command+args or identical file path across rounds |
| Recovery behaviour | `streamed_fallback`, #1628 stream_failure records, #1687 verdict transport retry, tier telemetry | error messages in session (absent in baseline); retry budget unknown (G1) | Signoff strictly richer |

### 8.5 Reporting rules

- Historical numbers (brief's #1982/#1979 figures) are cited as observational baselines
  with their provenance labelled; they never serve as controlled evidence.
- Every cross-harness number carries the G6/G7 caveat where the counter is a proxy.
- Unavailable metrics are reported unavailable, not estimated (matching the historical
  review prompt's own rule).

---

## 9. Boundaries observed in this audit

No commits; no `src/` edits; no npm/build/test/install; no live inference; no GitHub
writes or reads; user OpenCode config untouched (read-only inspection); session DB opened
read-only; credentials never extracted or reproduced. The only file written is this
document.