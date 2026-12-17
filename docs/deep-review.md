# Deep review (removed)

The specialist deep-review lane was removed by the v4 cutover. The
page below is kept only as a record of what the lane did. See
[docs/review-pipeline.md](review-pipeline.md) for the current review model.

The v4 cutover deleted the specialist inference lane (`src/specialists/`), the
specialist gates, the specialist transport, and the role selection that
picked the `correctness`, `security`, and `tests` roles. The review no
longer runs advisory specialist passes, no longer writes `specialists.json`
or specialist lead artifacts, and no longer renders a specialist leads
corpus section. The final reviewer's verdict is settled by the deterministic
review boundary (`src/disposition/review-boundary.ts`) with mandatory
requirement evidence (`src/disposition/review-evidence.ts`).

The `deep-review`, `deep-review-timeout-sec`, `deep-review-max-tokens`, and
`deep-review-corpus-max-bytes` inputs still exist in the action contract and
still take part in the configuration fingerprint, but they no longer run any
specialist work. Removing them from a workflow is safe.

## Historical behavior (before the v4 cutover)

Deep review used to run up to three fixed specialist passes — `correctness`,
`security`, and `tests` — as a bounded advisory layer alongside the final
review. Each role worked a small, deterministic corpus built once per review
and returned structured leads; the final reviewer verified each lead against
PR and repository evidence before adopting it, and a lead never set the
verdict by itself.

`deep-review` took three values (case-insensitive): `auto` (the v3 default),
`true`, and `false`.

- In `auto` mode, role selection was a pure lookup over classification data
  (`pr_kind`, `risk_flags`, and the changed-file list), with no model call
  and no network. The selection logic lived in
  `src/classification/role-selection.ts`, which the v4 cutover deleted.
- `true` ran all three roles unconditionally; `false` disabled the phase.
- Specialist passes ran concurrently with the CI wait, so wall clock was
  closer to `max(CI, specialists)` than to their sum.
- Leads were advisory only: the final reviewer kept sole ownership of the
  verdict, findings schema, and enforcement policy, and specialist severity
  was capped below `blocker`.
- Each run recorded mode and per-role reasoning in `specialists.json`, and
  the step summary showed selected and skipped counts.

The classification signals themselves (`pr_kind`, risk flags) still exist and
still serve the classifier and required-check paths; only the specialist
selection built on them was removed.