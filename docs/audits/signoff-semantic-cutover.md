# Semantic cutover

The audit records current behavior. This decision record sets the replacement scope. Implement the changes in `signoff-runtime` after the context and provider reports settle the request and replay contracts.

| Disposition | Existing production path | Replacement |
|---|---|---|
| DELETE | `src/claims/`, `src/derived/`, and `src/specialists/`. Remove `runClaimFalsificationPass`, `runDerivedObligationsPass`, `runSpecialistsGate`, and the specialist workload entry. | The reviewer challenges the PR's claims and investigates the affected behavior in its own conversation. |
| DELETE | `src/confidence/` and `runConfidenceScorer`. Remove the post-verdict request, score artifacts, configuration, output fields, and publication text. | Publish the decision and its reasons. Leave quality measurement to offline validation and passive review evidence. |
| DELETE | `reviewerRequestedEscalation`, the smart-only path in `src/engine/review.ts`, and the smart verdict fields. | Keep primary and availability fallback. A valid review never triggers a second opinion. |
| REPLACE | `src/classification/`, `src/risk/`, and classifier-derived `must_check` rows. | Use direct source access and short guidance. Move any proven objective checks to the policy boundary. Preserve authorization at the tool and forge adapters. |
| REPLACE | Required-check coverage, obligation reservations, receipts, settlement, and semantic trace repair in `src/enforcement/` and `src/tools/harness.ts`. | Carry objective observations directly. Validate current-source citations, unresolved applicable gates, and supported prior findings once. |
| CONSOLIDATE | `src/enforcement/verdict-policy.ts`, `src/disposition/engine-evidence.ts`, `src/disposition/final.ts`, and the legacy derivation in `src/publish/disposition.ts`. | Keep a single accepted result for the run. Render that result or refuse publication. Do not reconstruct a verdict from scalar artifacts. |

Do not delete a module until its production and evaluation callers move. Remove settings and artifacts in the same cutover. Record remaining nonsemantic consumers explicitly. Keep platform admission, safe source access, review sanitation, and fresh publication authorization outside this deletion scope.

Remove the specialist subcommand from `src/index.ts` and its wiring in `src/gates/workloads.ts` and `src/gates/index.ts`. Do not remove CI with it. Review confidence consumers in `src/model/verdict.ts`, `src/precheck/fingerprint.ts`, `src/routing/tiers.ts`, `src/run/entrypoints.ts`, `src/publish/outputs.ts`, and `src/publish/publish.ts` before deleting `src/confidence/`. Review classification consumers in `src/tools/harness.ts`, `src/run/entrypoints.ts`, and `src/engine/review.ts` before deleting `src/classification/`. Migrate any remaining objective inputs instead of preserving classifier artifacts for these callers.

Use current-head citation validation for material findings. A reference can establish that source was available and matched the reviewed revision. The model still owns the conclusion. Keep prior finding identity and authorship from the forge. A current supported blocker remains a blocker after unrelated changes. Do not copy an old blocker to a new head without support. Separate an unavailable merge-critical answer from a preference for more evidence.

## Deterministic decision order

| Facts | Result |
|---|---|
| The reviewed revision or publication authority cannot be established. | Refuse the native write. Preserve the reason for operators. |
| The response is missing, malformed, or unusable after bounded recovery. | Mark the review unavailable. Do not salvage an approval from prose. |
| A valid review establishes a grounded material finding, or trusted policy and exact-head facts prove an applicable requirement is unmet. | Request changes. An unrelated unknown does not erase the established failure. |
| The valid reviewer reports a specific merge-critical unknown, or a trusted applicable mandatory requirement cannot be settled. | Mark the review incomplete. Name the unanswered question or required fact. |
| A valid review supports approval and passes the objective guards. | Approve. An optional gap alone does not change the result. |

A material finding needs a citation from the reviewed snapshot and an explanation of what fails and under which condition. A citation alone does not prove a defect. If a result claims an open blocker without usable grounding, reject the inconsistent result for bounded recovery. Do not drop the blocker and retain an approval from the same result.

An objective requirement needs trusted authority, applicability, and a reproducible predicate. Store or pass the predicate result with its source and revision. Distinguish failure from absence. A CI check identity must match the applicable policy and reviewed commit. Arbitrary instructions in the PR description, a tool result, or a changed policy file cannot add a predicate. Semantic acceptance criteria are review evidence for the same reviewer, even when the reviewer needs more evidence to reach a decision.

Keep the set of applicable mandatory requirements separate from their observations. If the only observation is stale, the requirement remains unsettled. A settled prior finding needs a grounded fix, a reasoned dispute, or authoritative settlement. A bare explanation does not prove a fix. Keep the current forge rules for thread authorship and liveness. Conflicting answers must not conceal a supported blocker.

Keep review content validity separate from authority to publish it. A valid REQUEST_CHANGES can exist even when the run is no longer authorized to submit it. The publisher cannot convert a refusal into a write on the current head.

A supported current-head defect outranks a historical resolution. A trusted resolution can settle the old record, but it cannot refute newly grounded evidence. Keep the evidence that supports carried findings in the accepted result. The publication body must explain the defect, not just list an old finding ID.

## Engine integration order

The deletion candidates at `e4fc0784` include 1,317 lines in `src/claims/`, 632 in `src/derived/`, 3,371 in `src/specialists/`, and 1,681 in `src/confidence/`. The old harness and loop total 7,739 lines before callers. These are baseline footprints, not achieved reductions. Remeasure after deleting the old paths, and count any retained code that moves to another module.

## Action contract migration

The baseline contract lists 14 smart routing inputs, nine specialist inputs, 14 confidence inputs, and four inputs for semantic orchestration. It also lists five confidence outputs. These counts identify migration candidates, not completed removals. Audit remaining consumers for each field, including workflow variables, controller configuration, credential projection, fingerprints, and historical result readers. Remove settings that exist only for deleted stages. Preserve any separate contract that supports availability, authorization, or required merge gates.

Update `contracts/action-v3.yml` and `scripts/docs/input-groups.json` at the source. Generate `action.yml` and `docs/inputs.md` with the repository commands. Move workflow and example callers at the same time. Treat removals of public inputs and outputs as a breaking contract change. Keep historical readers separate from runtime authority. Reading an old diagnostic does not qualify its verdict for publication.

## Production cutover order

1. Reuse admission and exact-head source acquisition. Build the initial message from `pr`, the file manifest, bounded diff, and prior concerns. Keep the source adapter responsible for unavailable or truncated reads. Do not derive the reviewed head from model output.
2. Route the new loop through the existing provider transport and read-only executor. Keep provider serialization outside the loop. Carry any provider-required continuation data through successive requests without presenting it as instructions. Add no second model route beyond availability recovery.
3. Supply one exact-head CI observation to the objective boundary. Record the authority and snapshot for mandatory facts. Treat a failed tool call as missing data, not a negative finding. Run the provider-free CI concurrency test before removing the waiter's engine call.
4. Map the accepted result to the existing published result and final disposition until the coordinated publication migration. Do not call the old policy relaxers on the accepted result. An unavailable terminal result must still reach the normal run-completion and cancellation paths.
5. Delete the old engine paths and their artifact consumers in the same production cutover. Move tests from implementation-specific snapshots to the normal action and controller entry points. The new loop and boundary are not a complete feature until these callers use them.

## Transport and evidence constraints

Keep endpoint selection, credential redaction, and provider error classification in the existing transport. The loop can continue a conversation only when the destination supports its replay format. If an availability failure requires a cross-format fallback, start from the same authorized snapshot. Reuse only safe evidence that the fallback can represent. Carry the original resource limits forward. Do not treat missing replay data as successful evidence.

Preserve provider usage channels as reported. Measure request elapsed time and time to the first content received by the client. Do not report server decode throughput from buffered delivery. A denominator threshold cannot tell buffered delivery from real streaming, so omit that metric when timing provenance is absent.

Keep the changed-file manifest distinct from the diff body. The manifest says what changed. The diff says which edits the reviewer saw. When a body is capped, expose the cap and provide an exact-head read path. An unsupported or unavailable merge-critical source can prevent approval. Its absence does not establish a defect. Do not read untrusted source through a privileged workspace that belongs to another revision.

## Historical regression cases

Use `signoff-history.md` for the incident evidence and its limits. Carry these cases into the shared engine and publication tests before removing the old callers:

| Case | Behavior to preserve |
|---|---|
| #1976, #1979: the reviewer notices a defect but emits an approval | A supported material finding prevents approval. A missing optional answer does not prevent a defensible approval. |
| #1553, #1559: review prose exceeds the publication budget | Keep every accepted blocker visible or disclose missing content. Do not treat an omitted blocker as resolved. |
| #1792: the forge refuses publication | The durable queue and run record agree that publication failed. A completed model turn does not prove publication. |
| #1915: dependency facts come from the wrong snapshot | Read the old and new dependency records at the exact merge base and head. Keep unavailable source distinct from a proven empty change. |
| #1935: an explicitly empty host list becomes permissive | Enforce deny-all at the source access point, including prefetch. Do not reuse a review produced under different access rules. |
| #1949, #1976: a resolved thread drops out of context | Let the reviewer recheck relevant historical concerns without inheriting the old severity. A supported current defect survives cleanup of the old thread. |
| #1965, #1966: CI cannot associate the commit with a PR | A missing association does not authorize a review. A supported recovery must independently confirm the live PR, head, and authorization. |
| #1567, #1935: the primary provider exhausts quota | Recovery serves the same snapshot under the same run limits. If no usable review results, report unavailable. |

The #1966 recovery is not in the audited baseline. Do not claim that Signoff fixed the association failure merely by preserving the existing fork gate. Keep #1563 and #1636 open and use their organic evidence rules separately from offline qualification.
