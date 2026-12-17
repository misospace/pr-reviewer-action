# v4 review limits

The single reviewer uses the investigation limits from `c4b2b09f`. Provider recovery continues the same conversation with the remaining time, rounds, and tool calls.

| Limit | Default and override behavior |
|---|---|
| Investigation rounds | `tool-max-rounds` defaults to 4 before doubling and scaling with the tool budget, up to 32 rounds. Explicit values clamp to 1–6 before doubling, up to 12 rounds. |
| Tool calls | 40 on the primary route, scaled by changed files and lines up to 50. `primary-tool-max-requests` takes precedence over `tool-max-requests`. |
| Whole loop | `tool-loop-wall-clock-sec` defaults to 600 seconds and clamps to 10–900. Closing reserves 25% of the total, with a 30-second minimum and a cap of half the total. |
| Model turn | `tool-turn-timeout-sec` defaults to 180 seconds. The remaining wall clock can shorten a turn. |
| Completion | Investigation uses `tool-max-tokens-per-turn`. Closing and its one format repair use `ai-max-tokens`. Both default to 16,384. |
| Corpus and tool-result bytes | Defaults are 50,000 and 12,000 bytes without a declared window. A declared window scales these values. Explicit byte settings take precedence. |

The loop does not shorten earlier tool results to fit more turns. A provider context refusal ends the loop with `context_limit_exceeded`. Cumulative provider usage is telemetry, not a context limit.

The production loopback tests cover 30 turns and 40 tool calls with the default settings. Other tests cover evidence retention, provider context refusal, configured completion limits, and the 50-call ceiling. Large patches use exact-head, read-only retrieval. A no-tool review still refuses incomplete inline source evidence.
