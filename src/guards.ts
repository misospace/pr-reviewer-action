/**
 * Canonical primitive value guards, shared across modules.
 *
 * Each guard here has exactly one implementation, so per-file private
 * copies cannot drift. The module is deliberately dependency-free and
 * side-effect-free, so any module can import it without import-cycle risk.
 *
 * Deliberately DISTINCT from the two `isPlainObject` semantics:
 * `src/platform/object.ts` guards the prototype-strict plain objects the
 * durable-contract validators require, and `src/platform/jq.ts` guards
 * the jq mapping projection (see their doc comments). `isRecord` is the
 * loose wire-format guard: any non-null, non-array object.
 */

/** Loose record guard: any non-null, non-array object. The wire-format
 * counterpart to the prototype-strict `isPlainObject` in
 * `src/platform/object.ts`. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The same loose record guard as `isRecord`, as a projection: `undefined`
 * instead of a type predicate, for call sites that chain or compare. */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? (value as Record<string, unknown>) : undefined;
}

/** A `number` that is a safe, non-negative integer — the shape every
 * count, index, and limit crossing a persistence or wire boundary must
 * have. */
export function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
