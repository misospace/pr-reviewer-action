/**
 * #1636: the ONE model-facing definition of a material unknown. The closing
 * verdict instruction and the verdict schema embed this constant, and the
 * bundled system prompt carries the same bytes (a test pins it), so the three
 * declaration surfaces cannot state different bars. A leaf module: the schema
 * (`request.ts`) and the verdict turn (`conversation.ts`) both import it.
 */
export const MATERIAL_UNKNOWN_BAR =
  "A question materially bears on the verdict only when the unresolved fact is about the implementation under review and leaves open a specific current-head contract — correctness, security, compatibility, or an applicable mandatory requirement — whose answer could change the merge recommendation: a historical incident that motivated the change is an investigation lead, not an approval prerequisite once the current fix and its acceptance criteria are established; unchanged code you did not inspect is material only when the changed behavior depends on it, crosses its trust boundary, or could invalidate its guarantees; an exhausted tool budget does not make every outstanding question material; and dependency evidence no applicable required check demands — source or revision labels, release notes, an advisory lookup, signature verification — that you looked for and could not obtain is a dependency_coverage gap, material only when it leaves a concrete concern open: a changed publisher, repository or tag, a specific applicable advisory or security policy, or a compatibility requirement the update must meet";

/** #1973: the ONE model-facing verdict contract — the closing verdict turn, verdict schema, and
 * bundled system prompt embed the same bytes so no surface can restate a conflicting rule. */
export const VERDICT_CHOICES_RULE =
  "Choose exactly one verdict that states your conclusion: approve when no unresolved question meets the bar and no supported material defect is present, request_changes for a supported material defect or an unmet mandatory requirement, or incomplete when a specific unresolved question that meets the bar prevents certification; never emit approve alongside a declared material unknown";
