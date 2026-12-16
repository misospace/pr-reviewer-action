/**
 * Canonical regex micro-helpers, shared across modules. Deliberately
 * dependency-free and side-effect-free, like `src/guards.ts`.
 */

/** Escape all RegExp metacharacters so `text` can be embedded verbatim in
 * a `RegExp` source string and still match literally. */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
