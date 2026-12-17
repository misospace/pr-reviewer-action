# v4 review limits

The single reviewer uses the investigation limits from `c4b2b09f`. Provider recovery continues the same conversation with the remaining time, rounds, and tool calls.

| Limit | Default and override behavior |
|---|---|
| Investigation rounds | `tool-max-rounds` defaults to 4 before doubling and scaling with the tool budget, up to 32 rounds. Explicit values clamp to 1–6 before doubling, up to 12 rounds. |
| Tool calls | 40 on the primary route, scaled by changed files and lines up to 50. `primary-tool-max-requests` takes precedence over `tool-max-requests`. |
| Whole loop | `tool-loop-wall-clock-sec` defaults to 600 seconds and clamps to 10–900. Closing reserves 25% of the total, with a 30-second minimum and a cap of half the total. |
| Model turn | `tool-turn-timeout-sec` defaults to 180 seconds. The remaining wall clock can shorten a turn. |
| Completion | Investigation uses `tool-max-tokens-per-turn`. Closing and its one format repair use `ai-max-tokens`. Both default to 16,384. |
| Conversation watermark | `tool-max-conversation-tokens` defaults to 24,000 without a declared window. With a window, the default derives from 75% of the window, subject to completion, framing, and schema reserves and a ceiling of 250,000. |
| Corpus and tool-result bytes | Defaults are 50,000 and 12,000 bytes without a declared window. A declared window scales these values. Explicit byte settings take precedence. |

Crossing the watermark shortens older tool results. The two newest results stay intact. The watermark does not reject a request or limit cumulative spend. Provider usage remains telemetry.

The production loopback tests cover 30 turns and 40 tool calls with the default settings. They also cover compaction, configured investigation and verdict completion limits, and a large PR that reaches the 50-call ceiling. Large patches use exact-head, read-only retrieval. A no-tool review still refuses incomplete inline source evidence.
