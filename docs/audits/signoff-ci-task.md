# CI evidence cutover brief

This package depends on the context and enforcement audits. Own CI observations and the engine call sites that start or consume them. Coordinate ownership of `src/engine/review.ts` with the reviewer package before editing. Do not introduce another classifier or model request.

The first review request must run while CI is pending. Replace the unconditional join in `runReviewStages` and the resulting CI-triggered corpus rebuild. Read checks for the exact reviewed head through the existing forge adapter. Make the observation available to the reviewer on demand. Use the same observation for objective checks at the deterministic boundary. Keep the configured guard on known failing CI. Do not turn a pending unrelated job into an abstention. A mandatory exact-head check that cannot be settled prevents approval without establishing a defect.

Keep cancellation bounded by the run deadline. Avoid starting another waiter when tool or publication code needs the result. Preserve `ci-status-final` until the action contract migration decides its fate. The public output and the internal `ci_checks_evidence` carrier serve different callers. Remove the carrier with the old engine join if no production caller still needs it. Do not alter workflows that enforce independent merge gates.

Use a deferred CI fixture to prove that primary inference starts before CI finishes. Test pending, terminal, stale-head, and failed results separately. Test cleanup when the review ends before optional CI. Use provider-free tests and synthetic snapshots. Report the changed call sites, deleted modules and artifacts, and the tests that replace their guarantees.

Supply the applicable requirement IDs separately from the check observations. The boundary must distinguish a required check with no current observation from a check that does not apply. Use trusted check identity, including its origin where needed to disambiguate duplicate names. A result from a previous head must never settle a requirement.
