/** The shared repository-identity canonicalizers (#1783).
 *
 * Both grammars live in the platform seam — not in the event-normalization
 * module — because both sides of the identity comparison consume them:
 * `src/events/` canonicalizes inbound forge event payloads, `src/config/`
 * canonicalizes the operator's adoption allowlist/denylist entries at the
 * validation boundary so a stored entry compares equal to the lowercased
 * event identity, and the reconciliation poll adapter
 * (`src/ingress/reconcile.ts`) rejects a polled target whose normalized
 * identity disagrees with the configured repository using the SAME definition
 * the normalizer applies — raw or ad-hoc string comparisons would let
 * malformed envelopes slip past the boundary (#1025). Pure leaf helpers with
 * no imports keep the config↔events dependency one-way and obvious.
 *
 * `normalizeRepoFullName` grammar (unchanged from its events/normalize.ts
 * origin): trim, lowercase, and require exactly one "/" with both halves
 * non-empty. */
export function normalizeRepoFullName(fullName: string): string {
  const trimmed = fullName.trim().toLowerCase();
  if (trimmed === "") return "";
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1 || trimmed.indexOf("/", slash + 1) !== -1) {
    return "";
  }
  return trimmed;
}

/** GitLab project identity is a NESTED namespace path (#740):
 * `group/subgroup/project` — two or more non-empty segments, one or more
 * slashes. Trim + lowercase, then every segment must be non-empty (a leading,
 * trailing or doubled slash is rejected, not collapsed). Deliberately NOT the
 * GitHub/Forgejo grammar: {@link normalizeRepoFullName} stays exactly one
 * slash for those platforms, and this wider form is applied ONLY to GitLab
 * state, so a hostile GitHub/Forgejo-shaped payload can never smuggle a
 * nested name past the boundary.
 *
 * It agrees with {@link normalizeRepoFullName} on every valid two-segment
 * identity, which is what lets the adoption validation boundary canonicalize
 * GitHub/Forgejo and GitLab entries through this one function (#1810). */
export function normalizeGitLabProjectPath(fullPath: string): string {
  const trimmed = fullPath.trim().toLowerCase();
  if (trimmed === "") return "";
  const segments = trimmed.split("/");
  if (segments.length < 2) return "";
  return segments.every((segment) => segment !== "") ? trimmed : "";
}
