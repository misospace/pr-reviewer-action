# Align the terminal review contract

Own `src/tools/review-loop.ts` and `tests-v3/signoff-review-loop.test.ts` in `signoff-context`. Use the current boundary contract in `signoff-runtime/src/disposition/review-boundary.ts` as a reference. Do not edit that file. Read `signoff-engine-task.md` for the interface and integration constraints.

Use one verdict shape. Parse the fields in the loop and leave semantic conflicts to the decision boundary. Carry prior finding answers and full citations. A malformed tool call must not turn a mixed reply into a verdict. Do not dispatch ambiguous duplicate call IDs. Use the existing untrusted-result envelope, redact errors before adding them to history, and keep provider errors out of the model conversation. Respect the run deadline, total context allowance, and bounded tool concurrency. Count the one format recovery against the same turn allowance.

Add focused provider-free cases for the changed behavior. Keep the core small and reuse existing types and helpers. Do not run npm, build, or test commands until assigned the single laptop slot. Stop after saving the patch and reporting the interface. Do not commit, publish, or execute untrusted code.

Use the wire fields `decision`, `summary`, `findings`, `unknowns`, and `priorFindingChecks`. Each finding uses `citation`, `severity`, and `explanation`. An advisory finding can omit its citation; a material finding without usable grounding must never authorize approval. Pass every structurally valid finding to the boundary. Do not introduce a second shape that all callers must translate. If the completed boundary still lacks severity, flag that difference for the integration patch.

Give the loop one terminal validation callback if the boundary needs to request repair. Return a content-free rejection reason to the loop. Do not expose source or policy details in repair diagnostics. Preserve the accepted result so the engine does not rerun the boundary. Keep the default path free of recovery turns.

Remove duplicated decision rules from the loop as part of this change. Use the existing transport and conversation helpers for byte limits and envelope handling where they fit. The first draft adds 567 production lines before replacing any callers. Keep only code the engine will use, and identify the old loop code that the integration will remove.
