# v4 runtime integration: limits and evidence

Scoped reference for the v4 native-loop integration package (PR #1994). One
table of what bounds a run, the evidence that each bound is enforced on the
production path, and the next replay proposal. Live replay stays paused; this
is not a replay-approval request.

## Bounds on one review run

| Control | Input | Default | Bound | Enforcement point |
|---|---|---|---|---|
| Model turns | `tool-max-rounds` | 12 | clamp 1..40 | loop turn counter; recovery turns share the allowance |
| Request admission | `tool-max-conversation-tokens` | window-derived (75%, cap 250000; 24000 with no declared window) | per rendered request | payload seam (`src/run/stages.ts`), BEFORE any wire attempt |
| Completion reserve | `ai-max-tokens` | 16384 (the on-wire `max_tokens`) | reserved from the window before admission | window derivation (`src/tools/loop-limits.ts`) |
| Tool dispatches | `tool-max-requests` | 40 primary tier | explicit override; hard ceiling 50 | loop dispatch counter |
| Tool-result bytes | `tool-max-response-bytes` | 12000 (no declared window) | per result | dispatcher |
| Corpus bytes | `tool-corpus-max-bytes` | 50000 (no declared window) | first-turn corpus | corpus assembly |
| Wall clock | `tool-loop-wall-clock-sec` | 600 | clamp 10..900 | loop deadline checks |
| Transport retries | — | 3 attempts on {429,500,502,503,504}, backoff 1s→2s | client-side POST bound only | transport |

Turn allowance history: the pre-v4 legacy clamp capped effective turns at 6
(default 4; an explicit `TOOL_MAX_ROUNDS=10` clamped to 6). The current default
is 12 and the ceiling is 40, so allowances past 32 model turns are reachable
without an adaptive multiplier — one configured number, honored verbatim.

Admission semantics: the payload seam renders messages, system prompt,
advertised tool schemas, and request config into the wire body, then estimates
size with a conservative ~3-chars-per-token heuristic (not tokenizer parity)
and refuses past the budget with a typed `ContextLimitRefusedError` before
anything is sent. The loop maps that to an explicit `context_limit_exceeded`
unavailable ending: no provider retry, no fallback relaunch, and the
conversation evidence rides back untouched (no silent deletion). Tool schemas
and framing are counted exactly once because they ride inside the rendered
estimate; the completion reserve is subtracted upstream. Provider usage and
cache reporting stay independent telemetry and never bind the loop.

## Spend: derived bound, not a hard cap

Worst-case client-side spend is derivable from the controls above:
turn allowance × per-turn completion cap = 40 × 16384 = 655,360 completion
tokens, plus prompt tokens bounded by the admission estimate × client POSTs
(≤ 40 turns × 3 transport attempts). The earlier 150k-spend figure was a
planning estimate, not a control: there is no admission or trusted
provider-budget mechanism that enforces a cumulative spend cap, and none is
claimed here.

Client POST bounds do NOT bound server-internal retries or router-level
fallback. On the deployed LiteLLM topology those internals are unprovable
(`/server/settings` returns 404), so a single client POST may fan out into
unknown provider-side calls. That is an open verification gap, not a
demonstrated harmless property.

## Evidence (loopback scripted responses, no live provider calls)

| Acceptance item | Test |
|---|---|
| Near-window rendered request reaches the server and settles | `engine-terminal-loop.test.ts` — "a near-window rendered request reaches the loopback server within the admission envelope and settles" |
| Transcript-grown oversized request never reaches the server, with tiny/absent provider usage | `engine-terminal-loop.test.ts` — "a transcript-grown oversized request never reaches the server, even with tiny provider usage" |
| Local refusal: no provider retry, no fallback, one turn spent | `review-loop.test.ts` — "a local context refusal ends the run explicitly — no recovery, no second turn" |
| Usage is telemetry, never a gate | `review-loop.test.ts` — "usage is recorded as telemetry and never gates the loop" |
| Exact dispatch-allowance exhaustion cues the closing on the very next request; next-turn verdict accepted | `engine-terminal-loop.test.ts` — "exact tool-allowance exhaustion cues the closing immediately…" |
| In-band availability failure recovers with the transcript and shared turn allowance | `engine-terminal-loop.test.ts` — "classified quota exhaustion retires the primary lane; the fallback recovers with the transcript and the same allowances" |
| Cancellation aborts a real in-flight transport request fail-closed | `engine-terminal-loop.test.ts` — "cancelling the request signal aborts the run fail-closed on the real transport path" |
| Anthropic wire: tool dispatch, usage normalization, honest replay boundary (no thinking-block replay — effort is the supported continuity mechanism) | `engine-terminal-loop.test.ts` — "anthropic wire dispatches tool_use…" |
| Disposition / exact-head publication handoff on accepted and fail-closed paths | `engine-terminal-loop.test.ts` — sustained test (`ai-output.json` verdict + `finalDisposition`) and overshoot test (`reviewedHeadSha` preserved on unavailable) |
| Turn allowance past 32 reachable, ceiling clamps | `loop-turn-allowance.test.ts` — 33 honored, 41 clamps to 40 |

## Next replay proposal (not executed)

- `tool-max-rounds=40`, `ai-max-tokens=16384`, deployed MiniMax window 1M;
  admission budget derives to 250000 (cap) minus nothing — window-derived,
  reserve 16384.
- Expected client POSTs: one per turn, worst case 40 × 3 transport attempts;
  the prior live run bound was 9 POSTs / 43.6s at a turn cap.
- Derived completion bound 655,360 tokens; prompt bound = admission estimate
  × POSTs. Neither is a hard cap (see above).
- Keep the live-replay guard: any provider-side spend beyond the derived
  client bound is evidence of server-internal fan-out, which the replay
  should record rather than assume away.