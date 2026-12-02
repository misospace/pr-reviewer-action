import { inventoryNpmSnapshots } from "../classification/npm-inventory.js";
import type { DependencyScopeResult } from "../enforcement/evidence-receipts.js";
import type { ChangedFile } from "./types.js";
import { readNpmSnapshots } from "./npm-snapshots.js";

const MAX_SCOPE_ENTRIES = 20;

export interface NpmReviewInventory {
  scope: DependencyScopeResult;
  /** True when the snapshot inventory holds primary facts (a direct update,
   * a direct addition, or a material transitive-only transition). */
  primaryUpdate: boolean;
  /** Exact old→new comparisons for the published-package phase; additions
   * are never compared (no old version exists). */
  comparisons: Array<{ slug: string; oldVersion: string; newVersion: string }> | null;
  context: string;
}

type Comparison = { slug: string; oldVersion: string; newVersion: string };

/** #1595's closed materiality rule for one same-path version replacement:
 * a semver-major difference, a prerelease, or an unstable `0.` major is
 * material; ordinary patch/minor churn is not. */
function materialTransition(from: string, to: string): boolean {
  const oldMajor = from.split(".")[0] ?? "";
  const newMajor = to.split(".")[0] ?? "";
  return oldMajor !== newMajor || oldMajor === "0" || from.includes("-") || to.includes("-");
}

type Entry = { slug: string; versions: string[]; raw_versions: string[]; addition?: true };

/**
 * #1636: the npm scope producer. npm dependency identity comes from the
 * exact merge-base/head snapshot comparison, never from diff hunks.
 *
 * - Primary updates (direct version updates, direct additions, material
 *   same-path transitive-only transitions) become scope entries: additions are
 *   one-version entries carrying the `addition` marker (provenance +
 *   advisory bind; no delta exists to demand), transitions carry both
 *   endpoints.
 * - A refresh with only ordinary same-major churn keeps the #1595 scoped
 *   path: the churn pairs become the advisory row's scope, primaryUpdate
 *   stays false, and materiality judgment stays with the reviewer through
 *   the corpus context (which lists every transition).
 * - Unavailable snapshots, malformed lockfiles, or any unprovable state
 *   return the closed scope — never an empty change inventory.
 * - Non-npm surfaces (charts, images) keep the diff parse; their entries
 *   are merged when both producers succeeded.
 */
export async function npmReviewInventory(input: {
  workspace: string; baseSha: string; headSha: string;
  files: readonly ChangedFile[]; total: number;
  diffScope: DependencyScopeResult;
}): Promise<NpmReviewInventory | null> {
  const lockfiles = input.files.filter((file) => /(^|\/)(?:package-lock\.json|npm-shrinkwrap\.json)$/.test(file.filename));
  const manifests = input.files.filter((file) => /(^|\/)package\.json$/.test(file.filename));
  if (lockfiles.length === 0 && manifests.length === 0) return null;
  // A manifest-only PR changes no installed package set; the diff parse of
  // the manifest sections stays its identity producer.
  if (lockfiles.length === 0) return null;
  const failClosed: NpmReviewInventory = {
    scope: { available: false }, primaryUpdate: true, comparisons: null,
    context: "Exact npm snapshot inventory unavailable; the dependency change inventory could not be proven and fails closed.",
  };
  // #1636: the diff parse also owns the non-npm surfaces; when it refused
  // (an unattributable chart/image hunk), the combined scope fails closed —
  // an unprovable surface must not escape the objective lane behind a
  // healthy npm inventory.
  if (!input.diffScope.available) return failClosed;
  // A second package manager's lockfile is not ours to judge.
  if (input.files.some((file) => /(^|\/)(?:yarn\.lock|pnpm-lock\.ya?ml|go\.(?:mod|sum)|Cargo\.(?:toml|lock)|requirements[^/]*\.txt|pyproject\.toml|Gemfile(?:\.lock)?|composer\.(?:json|lock))$/i.test(file.filename))) return failClosed;
  if (input.files.length !== input.total || lockfiles.length !== 1) return failClosed;
  const lock = lockfiles[0]!.filename;
  const directory = lock.slice(0, lock.lastIndexOf("/") + 1);
  const root = `${directory}package.json`;
  const initial = await readNpmSnapshots({ workspace: input.workspace, baseSha: input.baseSha, headSha: input.headSha, paths: [lock, root] });
  if (initial.status !== "available") return failClosed;
  const text = (bytes: Uint8Array) => Buffer.from(bytes).toString("utf8");
  const lockPair = initial.snapshots[lock]!;
  const rootPair = initial.snapshots[root]!;
  const workspacePaths = new Set<string>();
  try {
    for (const bytes of [lockPair.mergeBase, lockPair.head]) {
      const parsed = JSON.parse(text(bytes)) as { packages?: Record<string, { link?: unknown; resolved?: unknown }> };
      if (!parsed.packages || typeof parsed.packages !== "object") return failClosed;
      for (const value of Object.values(parsed.packages)) {
        if (value?.link === true) {
          if (typeof value.resolved !== "string" || !/^(?:[a-zA-Z0-9._-]+\/)*[a-zA-Z0-9._-]+$/.test(value.resolved) || value.resolved.split("/").some((part) => part === "." || part === "..")) return failClosed;
          workspacePaths.add(value.resolved);
        }
      }
    }
  } catch { return failClosed; }
  if (workspacePaths.size > 100) return failClosed;
  const manifestPaths = [...workspacePaths].map((path) => `${directory}${path}/package.json`);
  if (manifests.some((file) => file.filename !== root && !manifestPaths.includes(file.filename))) return failClosed;
  const workspaceSnapshots = manifestPaths.length === 0 ? null : await readNpmSnapshots({ workspace: input.workspace, baseSha: input.baseSha, headSha: input.headSha, paths: manifestPaths });
  if (workspaceSnapshots?.status === "unavailable" || (workspaceSnapshots && workspaceSnapshots.mergeBaseSha !== initial.mergeBaseSha)) return failClosed;
  const workspaceManifest = (side: "mergeBase" | "head") => [...workspacePaths].map((path) => ({ path, text: text(workspaceSnapshots!.snapshots[`${directory}${path}/package.json`]![side]) }));
  const inventory = inventoryNpmSnapshots({
    baseLockfile: text(lockPair.mergeBase), headLockfile: text(lockPair.head),
    baseManifest: text(rootPair.mergeBase), headManifest: text(rootPair.head),
    baseWorkspaces: workspaceManifest("mergeBase"), headWorkspaces: workspaceManifest("head"),
  });
  if (!inventory.ok) return { ...failClosed, context: `${failClosed.context} Inventory error: ${inventory.error}.` };
  const context = JSON.stringify({
    directUpdates: inventory.directUpdates, directAdded: inventory.directAdded, directRemoved: inventory.directRemoved,
    declarationChanges: inventory.declarationChanges, staleBaseDeclarations: inventory.staleBaseDeclarations, samePathTransitions: inventory.samePathTransitions,
    sourceChanges: inventory.sourceChanges, integrityChanges: inventory.integrityChanges,
    dependencyChanges: inventory.dependencyChanges, metadataChanges: inventory.metadataChanges,
    introduced: inventory.introduced.map((item) => item.identity), removed: inventory.removed.map((item) => item.identity),
    retainedCount: inventory.retained.length,
  });
  // npm publishes case-sensitively (#1825): a non-lowercase identity cannot
  // bind receipts and fails closed instead of being folded.
  const additions = new Map<string, string>();
  for (const added of inventory.directAdded) {
    const name = added.name.includes(":") ? added.name.slice(added.name.indexOf(":") + 1) : added.name;
    if (name !== name.toLowerCase() || added.resolved !== added.resolved.toLowerCase()) return failClosed;
    const slug = name.startsWith("@") ? name.slice(1) : name;
    const previous = additions.get(slug);
    if (previous !== undefined && previous !== added.resolved) return failClosed;
    additions.set(slug, added.resolved);
  }
  // Direct updates are always primary (#1379); a material same-path
  // transitive-only transition is primary too (#1636). Ordinary same-major churn
  // keeps the #1595 scoped path as unioned per-slug version facts.
  const primaryTransitions = new Map<string, { from: string; to: string }>();
  const churnVersions = new Map<string, Set<string>>();
  for (const update of inventory.directUpdates) {
    if (update.name !== update.name.toLowerCase() || update.from !== update.from.toLowerCase() || update.to !== update.to.toLowerCase()) return failClosed;
    const slug = update.name.startsWith("@") ? update.name.slice(1) : update.name;
    if (additions.has(slug)) return failClosed;
    // Two importers updating the same package: one entry could never assert
    // both pairings — conflicting facts fail closed, identical ones dedupe.
    const previous = primaryTransitions.get(slug);
    if (previous !== undefined && (previous.from !== update.from || previous.to !== update.to)) return failClosed;
    primaryTransitions.set(slug, { from: update.from, to: update.to });
  }
  for (const transition of inventory.samePathTransitions) {
    if (transition.name !== transition.name.toLowerCase() || transition.from !== transition.from.toLowerCase() || transition.to !== transition.to.toLowerCase()) return failClosed;
    const slug = transition.name.startsWith("@") ? transition.name.slice(1) : transition.name;
    if (additions.has(slug)) return failClosed;
    const direct = primaryTransitions.get(slug);
    if (direct !== undefined) {
      // The direct declaration's own resolution path: identical pair → the
      // same fact; a different material pair at another location cannot
      // share the entry; an unknown-material pairing is never invented.
      if (direct.from === transition.from && direct.to === transition.to) continue;
      if (materialTransition(transition.from, transition.to)) return failClosed;
      // A second importer's ordinary refresh at a different pair is churn:
      // it rides the comparisons/context, never a manufactured entry.
      const otherChurn = churnVersions.get(slug);
      if (otherChurn === undefined) churnVersions.set(slug, new Set());
      churnVersions.get(slug)!.add(transition.from);
      churnVersions.get(slug)!.add(transition.to);
      continue;
    }
    const churn = churnVersions.get(slug);
    if (inventory.directUpdates.length === 0 && additions.size === 0 && materialTransition(transition.from, transition.to)) {
      if (churn !== undefined) return failClosed;
      primaryTransitions.set(slug, { from: transition.from, to: transition.to });
      continue;
    }
    if (churn === undefined) churnVersions.set(slug, new Set());
    churnVersions.get(slug)!.add(transition.from);
    churnVersions.get(slug)!.add(transition.to);
  }
  // A churn identity with three-plus distinct versions cannot assert which
  // pairing this PR changed; an ambiguous version set fails closed.
  if ([...churnVersions.values()].some((versions) => versions.size > 2)) return failClosed;
  const nonNpm = input.diffScope.entries.filter((entry) => entry.kind !== undefined);
  const scope = (entries: Entry[]): DependencyScopeResult => {
    if (entries.length + nonNpm.length > MAX_SCOPE_ENTRIES) return { available: false };
    const merged = [...entries, ...nonNpm];
    return merged.length > 0 ? { available: true, entries: merged } : { available: false };
  };
  const primaryEntries: Entry[] = [
    ...[...additions].map(([slug, version]) => ({ slug, versions: [version], raw_versions: [version], addition: true as const })),
    ...[...primaryTransitions].map(([slug, transition]) => ({ slug, versions: [transition.from, transition.to], raw_versions: [transition.from, transition.to] })),
  ];
  const churnEntries: Entry[] = [...churnVersions].map(([slug, versions]) => ({ slug, versions: [...versions], raw_versions: [...versions] }));
  const primary = primaryEntries.length > 0;
  const comparisons: Comparison[] = [
    ...[...primaryTransitions].map(([slug, transition]) => ({ slug, oldVersion: transition.from, newVersion: transition.to })),
    ...[...churnVersions].filter(([, versions]) => versions.size === 2).map(([slug, versions]) => ({ slug, oldVersion: [...versions][0]!, newVersion: [...versions][1]! })),
  ];
  if (!primary && churnEntries.length === 0 && nonNpm.length === 0) return { ...failClosed, primaryUpdate: false };
  if (!primary) {
    return { scope: scope(churnEntries), primaryUpdate: false, comparisons: comparisons.length > 0 ? comparisons : null, context };
  }
  return { scope: scope(primaryEntries), primaryUpdate: true, comparisons: comparisons.length > 0 ? comparisons : null, context };
}
