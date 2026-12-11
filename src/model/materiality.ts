/**
 * #1636: the ONE model-facing definition of a material unknown. The closing
 * verdict instruction and the verdict schema embed this constant, and the
 * bundled system prompt carries the same bytes (a test pins it), so the three
 * declaration surfaces cannot state different bars. A leaf module: the schema
 * (`request.ts`) and the verdict turn (`conversation.ts`) both import it.
 */
export const MATERIAL_UNKNOWN_BAR =
  "A question materially bears on the verdict only when the unresolved fact is about the implementation under review and leaves open a specific current-head contract — correctness, security, compatibility, or an applicable mandatory requirement — whose answer could change the merge recommendation: a historical incident that motivated the change is an investigation lead, not an approval prerequisite once the current fix and its acceptance criteria are established; unchanged code you did not inspect is material only when the changed behavior depends on it, crosses its trust boundary, or could invalidate its guarantees; an exhausted tool budget does not make every outstanding question material; and dependency evidence no applicable required check demands — source or revision labels, release notes, an advisory lookup, signature verification — that you looked for and could not obtain is a dependency_coverage gap, material only when it leaves a concrete concern open: a changed publisher, repository or tag, a specific applicable advisory or security policy, or a compatibility requirement the update must meet";

/**
 * #1973: the ONE model-facing verdict contract. #1636 gave the reviewer an
 * explicit place to declare a material unknown but left the verdict binary, so
 * the guidance had to tell it to recommend `approve` AND declare a genuine
 * unknown at once — a model approval arriving with its own semantic veto. The
 * three choices retire that contradiction: `incomplete` IS the abstention the
 * declared unknown used to imply. The closing verdict turn and the verdict
 * schema embed this constant, and the bundled system prompt carries the same
 * bytes (a test pins it), so no surface can restate a conflicting rule. The
 * reviewer still owns semantic judgment; only the final disposition publishes.
 */
export const VERDICT_CHOICES_RULE =
  "Choose exactly one verdict that states your conclusion: approve when no unresolved question meets the bar, request_changes for a supported material defect or an unmet mandatory requirement, or incomplete when a specific unresolved question that meets the bar prevents certification; never emit approve alongside a declared material unknown";
