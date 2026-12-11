/**
 * #1636/#1973: the ONE model-facing definition of a merge-critical unknown.
 * The closing verdict instruction and the verdict schema embed this constant,
 * and the bundled system prompt carries the same bytes (a test pins it), so
 * the three declaration surfaces cannot state different bars. #1973: the bar
 * is whole-review criticality — a declared question prevents a defensible
 * judgment about the PR as a whole and commits the verdict to `incomplete`;
 * ordinary question-level uncertainty is advisory prose, never a verdict
 * driver. A leaf module: the schema (`request.ts`) and the verdict turn
 * (`conversation.ts`) both import it.
 */
export const MATERIAL_UNKNOWN_BAR =
  "Declare an unresolved question in `material_unknowns` only when it is merge-critical: after adequate investigation its unresolved answer still prevents a defensible judgment about the pull request as a whole, because a specific current-head contract — correctness, security, compatibility, or an applicable mandatory requirement — stays open and could change the merge recommendation. Declaring such a question commits the verdict to `incomplete`. A question below that bar is advisory: record it in the review's Unknowns or Needs Verification section and decide anyway — an unverified suspicion that is not an established finding, optional missing evidence, a noncritical unchecked path, and budget exhaustion after adequate investigation never drive the verdict alone. A historical incident that motivated the change is an investigation lead, not an approval prerequisite once the current fix and its acceptance criteria are established; unchanged code you did not inspect is merge-critical only when the changed behavior depends on it, crosses its trust boundary, or could invalidate its guarantees; and dependency evidence no applicable required check demands — source or revision labels, release notes, an advisory lookup, signature verification — that you looked for and could not obtain is a dependency_coverage gap, merge-critical only when it leaves a concrete concern open: a changed publisher, repository or tag, a specific applicable advisory or security policy, or a compatibility requirement the update must meet";

/** #1973: the ONE model-facing verdict contract — decisive whole-review
 * judgment by default. The closing verdict turn, verdict schema, and bundled
 * system prompt embed the same bytes so no surface can restate a conflicting
 * rule. `incomplete` is the explicit whole-review abstention: the single
 * semantic withholding decision, never an aggregate of per-question vetoes. */
export const VERDICT_CHOICES_RULE =
  "Decide the merge recommendation for the pull request as a whole: approve when your investigation supports a defensible merge recommendation and no supported material defect is present — ordinary uncertainty, unverified suspicions, and missing optional evidence are advisory and never withhold an approval on their own; request_changes for a supported material defect or an objectively established unmet mandatory requirement, with actionable evidence — do not invent a defect to avoid deciding; incomplete only when a specific unresolved merge-critical risk prevents a defensible whole-review judgment — an exceptional last resort that explains precisely why the available evidence is inadequate, never a coverage grade, disclaimer, or substitute for a code finding";
