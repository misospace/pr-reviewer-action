export type NpmPackage = {
  name: string;
  version: string;
  identity: string;
  resolutionPath: string;
  source: string | null;
  integrity: string | null;
  dependencies: Record<string, string>;
  metadata: Record<string, unknown>;
};

export type NpmInventoryError =
  | "invalid_json"
  | "unsupported_lockfile_version"
  | "invalid_lockfile"
  | "invalid_manifest"
  | "unsupported_dependency_specifier"
  | "unresolved_direct_dependency"
  | "snapshot_too_large"
  | "manifest_lock_mismatch";

export type NpmInventoryResult =
  | {
      ok: true;
      directUpdates: Array<{ name: string; from: string; to: string; importerPath?: string }>;
      directAdded: Array<{ name: string; declared: string; resolved: string }>;
      directRemoved: Array<{ name: string; declared: string; resolved: string }>;
      declarationChanges: Array<{ name: string; from: string; to: string }>;
      staleBaseDeclarations: Array<{ name: string; spec: string }>;
      introduced: NpmPackage[];
      removed: NpmPackage[];
      retained: NpmPackage[];
      sourceChanges: Array<{ resolutionPath: string; name: string; version: string; from: string | null; to: string | null }>;
      integrityChanges: Array<{ resolutionPath: string; name: string; version: string; from: string | null; to: string | null }>;
      dependencyChanges: Array<{ resolutionPath: string; name: string; version: string; from: Record<string, string>; to: Record<string, string> }>;
      metadataChanges: Array<{ resolutionPath: string; name: string; version: string; from: Record<string, unknown>; to: Record<string, unknown> }>;
      samePathTransitions: Array<{ resolutionPath: string; name: string; from: string; to: string }>;
      reviewerContext: string[];
    }
  | { ok: false; error: NpmInventoryError };

type JsonObject = Record<string, unknown>;
type LockPackage = NpmPackage;
type WorkspaceManifest = { path: string; text: string };
type Inventory = { packages: LockPackage[]; roots: Record<string, string>; workspaces: Map<string, Record<string, string>>; links: Map<string, string> };
const MAX_SNAPSHOT_BYTES = 1024 * 1024;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const RANGE_VERSION = /^(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*|[xX*])){0,2}(?:-[0-9A-Za-z.-]+)?$/;
const RANGE_OPERATORS = new Set(["^", "~", ">=", ">", "<=", "<", "="]);

function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function parseJson(value: string): unknown {
  try { return JSON.parse(value) as unknown; } catch { return null; }
}
function stringMap(value: unknown): Record<string, string> | null {
  if (value === undefined) return {};
  if (!object(value)) return null;
  const result: Record<string, string> = {};
  for (const [name, version] of Object.entries(value)) {
    if (!validPackageName(name) || typeof version !== "string" || !validRange(version)) return null;
    result[name] = version;
  }
  return result;
}
function validPackageName(name: string): boolean {
  return /^(?:@[a-z0-9._~-]+\/[a-z0-9._~-]+|[a-z0-9._~-]+)$/i.test(name) && !name.includes("..") && !name.endsWith(".");
}
function validRange(value: string): boolean {
  if (value.length > 1024 || /^(?:npm:|file:|link:|workspace:|git\+|https?:|github:|\.)/i.test(value)) return false;
  const alternatives = value.split("||");
  if (alternatives.length > 16) return false;
  return alternatives.every((part) => {
    const tokens = part.trim().split(/\s+/);
    for (let i = 0; i < tokens.length; i++) {
      let token = tokens[i]!;
      if (i + 2 < tokens.length && tokens[i + 1] === "-" && RANGE_VERSION.test(token) && RANGE_VERSION.test(tokens[i + 2]!)) {
        i += 2;
        continue;
      }
      if (RANGE_OPERATORS.has(token)) token = tokens[++i] ?? "";
      else if (token.startsWith(">=") || token.startsWith("<=")) token = token.slice(2);
      else if (RANGE_OPERATORS.has(token[0] ?? "")) token = token.slice(1);
      if (token !== "*" && !RANGE_VERSION.test(token)) return false;
    }
    return true;
  });
}
function packageNameFromPath(path: string): string | null {
  const parts = path.split("/");
  if (!path.startsWith("node_modules/") || parts.some((part) => !part || part === "." || part === "..")) return null;
  let index = 0;
  while (index < parts.length) {
    if (parts[index] !== "node_modules" || index + 1 >= parts.length) return null;
    const first = parts[index + 1]!;
    const scoped = first.startsWith("@");
    const name = scoped ? `${first}/${parts[index + 2] ?? ""}` : first;
    if (!validPackageName(name) || (scoped && index + 2 >= parts.length)) return null;
    const after = index + (scoped ? 3 : 2);
    if (after === parts.length) return name;
    if (parts[after] !== "node_modules") return null;
    index = after;
  }
  return null;
}
function validSource(source: unknown): source is string | undefined {
  if (source === undefined) return true;
  if (typeof source !== "string") return false;
  try {
    const url = new URL(source);
    return url.protocol === "https:" && !url.username && !url.password && !url.hash;
  } catch { return false; }
}
function inventory(lockText: string): Inventory | NpmInventoryError {
  const lock = parseJson(lockText);
  if (!object(lock)) return "invalid_json";
  if (lock.lockfileVersion !== 2 && lock.lockfileVersion !== 3) return "unsupported_lockfile_version";
  if (!object(lock.packages) || !object(lock.packages[""])) return "invalid_lockfile";
  const root: Record<string, string> = {};
  const workspaces = new Map<string, Record<string, string>>();
  const links = new Map<string, string>();
  const rootEntry = lock.packages[""];
  if (!object(rootEntry)) return "invalid_lockfile";
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    const deps = stringMap(rootEntry[field]);
    if (!deps) return "invalid_lockfile";
    for (const [name, spec] of Object.entries(deps)) {
      if (root[name] !== undefined && root[name] !== spec) return "invalid_lockfile";
      root[name] = spec;
    }
  }
  const packages: LockPackage[] = [];
  for (const [path, raw] of Object.entries(lock.packages)) {
    if (!path) continue;
    if (!object(raw)) return "invalid_lockfile";
    if (!path.startsWith("node_modules/")) {
      if (!/^(?:[a-zA-Z0-9._-]+\/)*[a-zA-Z0-9._-]+$/.test(path) || path.split("/").some((part) => part === "." || part === "..") || raw.link === true) return "invalid_lockfile";
      const workspaceName = raw.name;
      const workspaceVersion = raw.version;
      if (typeof workspaceName !== "string" || !validPackageName(workspaceName) || typeof workspaceVersion !== "string" || !SEMVER.test(workspaceVersion)) return "invalid_lockfile";
      const workspaceDependencies: Record<string, string> = {};
      for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
        const values = stringMap(raw[field]);
        if (!values) return "invalid_lockfile";
        for (const [name, spec] of Object.entries(values)) {
          if (workspaceDependencies[name] !== undefined && workspaceDependencies[name] !== spec) return "invalid_lockfile";
          workspaceDependencies[name] = spec;
        }
      }
      workspaces.set(path, workspaceDependencies);
      continue;
    }
    if (raw.link === true) {
      const target = raw.resolved;
      if (typeof target !== "string" || !/^(?:[a-zA-Z0-9._-]+\/)*[a-zA-Z0-9._-]+$/.test(target) || target.split("/").some((part) => part === "." || part === "..")) return "invalid_lockfile";
      links.set(path, target);
      continue;
    }
    const name = packageNameFromPath(path);
    const version = raw.version;
    const dependencies = stringMap(raw.dependencies);
    const optional = stringMap(raw.optionalDependencies);
    if (!name || (raw.name !== undefined && raw.name !== name) || typeof version !== "string" || !SEMVER.test(version) || !dependencies || !optional || !validSource(raw.resolved)) return "invalid_lockfile";
    if (raw.integrity !== undefined && (typeof raw.integrity !== "string" || !/^sha(?:1|256|384|512)-[A-Za-z0-9+/]+={0,2}$/.test(raw.integrity))) return "invalid_lockfile";
    const metadata: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (["name", "version", "resolved", "integrity", "dependencies", "optionalDependencies"].includes(key)) continue;
      metadata[key] = value;
    }
    packages.push({
      name, version, identity: `${name}@${version}`, resolutionPath: path,
      source: typeof raw.resolved === "string" ? raw.resolved : null,
      integrity: typeof raw.integrity === "string" ? raw.integrity : null,
      dependencies: { ...dependencies, ...optional }, metadata,
    });
  }
  for (const [linkPath, target] of links) {
    if (!/^node_modules\/[a-zA-Z0-9._@/-]+$/.test(linkPath) || target.startsWith("/") || target.split("/").some((part) => part === ".." || part === ".")) return "invalid_lockfile";
    const workspacePath = target;
    if (!/^([a-zA-Z0-9._-]+\/)*[a-zA-Z0-9._-]+$/.test(workspacePath)) return "invalid_lockfile";
    const key = workspacePath;
    const entry = lock.packages[key];
    if (!object(entry) || entry.link === true || !validPackageName(String(entry.name ?? ""))) return "invalid_lockfile";
    const name = String(entry.name);
    if (packageNameFromPath(linkPath) !== name) return "invalid_lockfile";
    const fields = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
    const deps: Record<string, string> = {};
    for (const field of fields) {
      const values = stringMap(entry[field]);
      if (!values) return "invalid_lockfile";
      for (const [dep, spec] of Object.entries(values)) deps[dep] = spec;
    }
    workspaces.set(workspacePath, deps);
  }
  return { packages, roots: root, workspaces, links };
}
function directDeclarations(manifestText: string): Map<string, string> | NpmInventoryError {
  const manifest = parseJson(manifestText);
  if (!object(manifest)) return "invalid_json";
  const declarations = new Map<string, string>();
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    const deps = stringMap(manifest[field]);
    if (!deps) return "invalid_manifest";
    for (const [name, spec] of Object.entries(deps)) {
      if (declarations.has(name) && declarations.get(name) !== spec) return "invalid_manifest";
      declarations.set(name, spec);
    }
  }
  return declarations;
}
function optionalPeerNames(manifestText: string): Set<string> | null {
  const manifest = parseJson(manifestText);
  if (!object(manifest)) return null;
  const peers = stringMap(manifest.peerDependencies);
  if (!peers) return null;
  const meta = manifest.peerDependenciesMeta;
  if (meta === undefined) return new Set();
  if (!object(meta)) return null;
  const optional = new Set<string>();
  for (const [name, value] of Object.entries(meta)) {
    if (!object(value) || (value.optional !== undefined && typeof value.optional !== "boolean")) return null;
    if (value.optional === true && peers[name] !== undefined) optional.add(name);
  }
  // A dependency declared in an installable section is still required.
  for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
    const deps = stringMap(manifest[field]);
    if (!deps) return null;
    for (const name of Object.keys(deps)) optional.delete(name);
  }
  return optional;
}
function matchingPackages(items: LockPackage[], name: string, importer = ""): LockPackage[] {
  const segments = importer ? importer.split("/") : [];
  const candidates: string[] = [];
  for (let length = segments.length; length >= 0; length--) candidates.push(`${segments.slice(0, length).join("/")}${length ? "/" : ""}node_modules/${name}`);
  return items.filter((item) => candidates.includes(item.resolutionPath)).sort((a, b) => candidates.indexOf(a.resolutionPath) - candidates.indexOf(b.resolutionPath)).slice(0, 1);
}
function workspaceManifests(inv: Inventory, input: WorkspaceManifest[] | undefined, rootManifest: JsonObject): Map<string, Map<string, string>> | NpmInventoryError {
  const linksByTarget = new Map<string, string>();
  for (const [link, target] of inv.links) {
    if (!link.startsWith("node_modules/") || link.slice("node_modules/".length).includes("/")) return "invalid_lockfile";
    if (linksByTarget.has(target)) return "invalid_lockfile";
    linksByTarget.set(target, link.slice("node_modules/".length));
  }
  if (linksByTarget.size === 0) return (input?.length ?? 0) === 0 ? new Map() : "manifest_lock_mismatch";
  if (!Array.isArray(input) || input.length !== linksByTarget.size) return "manifest_lock_mismatch";
  const patterns = rootManifest.workspaces;
  const workspacePatterns = Array.isArray(patterns) ? patterns : object(patterns) && Array.isArray(patterns.packages) ? patterns.packages : null;
  if (!workspacePatterns || workspacePatterns.some((pattern) => typeof pattern !== "string" || pattern.startsWith("!") || pattern.includes(".."))) return "manifest_lock_mismatch";
  const manifests = new Map<string, Map<string, string>>();
  for (const workspace of input) {
    if (!/^(?:[a-zA-Z0-9._-]+\/)*[a-zA-Z0-9._-]+$/.test(workspace.path) || !linksByTarget.has(workspace.path) || manifests.has(workspace.path)) return "manifest_lock_mismatch";
    if (!workspacePatterns.some((pattern) => typeof pattern === "string" && (pattern.endsWith("/*") ? workspace.path.startsWith(pattern.slice(0, -1)) && !workspace.path.slice(pattern.length - 1).includes("/") : pattern === workspace.path))) return "manifest_lock_mismatch";
    const parsed = parseJson(workspace.text);
    if (!object(parsed) || typeof parsed.name !== "string" || parsed.name !== linksByTarget.get(workspace.path)) return "manifest_lock_mismatch";
    const deps = directDeclarations(workspace.text);
    if (typeof deps === "string") return deps;
    const locked = inv.workspaces.get(workspace.path);
    if (!locked || Object.keys(locked).length !== deps.size || [...deps].some(([name, spec]) => locked[name] !== spec)) return "manifest_lock_mismatch";
    manifests.set(workspace.path, deps);
  }
  return manifests;
}

/** Compare bounded exact base/head npm snapshots. No resolution or network access occurs. */
export function inventoryNpmSnapshots(input: {
  baseLockfile: string;
  headLockfile: string;
  baseManifest: string;
  headManifest: string;
  baseWorkspaces?: WorkspaceManifest[];
  headWorkspaces?: WorkspaceManifest[];
}): NpmInventoryResult {
  if ([input.baseLockfile, input.headLockfile, input.baseManifest, input.headManifest].some((text) => Buffer.byteLength(text, "utf8") > MAX_SNAPSHOT_BYTES)) return { ok: false, error: "snapshot_too_large" };
  const base = inventory(input.baseLockfile);
  const head = inventory(input.headLockfile);
  if (typeof base === "string") return { ok: false, error: base };
  if (typeof head === "string") return { ok: false, error: head };
  const baseDirect = directDeclarations(input.baseManifest);
  const headDirect = directDeclarations(input.headManifest);
  if (typeof baseDirect === "string") return { ok: false, error: baseDirect };
  if (typeof headDirect === "string") return { ok: false, error: headDirect };
  const consistent = (inv: Inventory, declarations: Map<string, string>) => {
    const roots = new Map(Object.entries(inv.roots));
    return roots.size === declarations.size && [...declarations].every(([name, spec]) => roots.get(name) === spec);
  };
  if (!consistent(head, headDirect)) return { ok: false, error: "manifest_lock_mismatch" };
  const staleBaseDeclarations = Object.entries(base.roots)
    .filter(([name]) => !baseDirect.has(name))
    .map(([name, spec]) => ({ name, spec }));
  if ([...baseDirect].some(([name, spec]) => base.roots[name] !== spec)) return { ok: false, error: "manifest_lock_mismatch" };
  // A stale declaration must not conceal a changed installed package.
  for (const { name } of staleBaseDeclarations) {
    const oldPkg = matchingPackages(base.packages, name);
    const newPkg = matchingPackages(head.packages, name);
    if (oldPkg.length !== newPkg.length || oldPkg.some((item, i) => item.identity !== newPkg[i]?.identity || item.source !== newPkg[i]?.source || item.integrity !== newPkg[i]?.integrity)) return { ok: false, error: "manifest_lock_mismatch" };
  }
  const baseManifestParsed = parseJson(input.baseManifest), headManifestParsed = parseJson(input.headManifest);
  if (!object(baseManifestParsed) || !object(headManifestParsed)) return { ok: false, error: "invalid_manifest" };
  const baseWorkspaceDirect = workspaceManifests(base, input.baseWorkspaces, baseManifestParsed);
  const headWorkspaceDirect = workspaceManifests(head, input.headWorkspaces, headManifestParsed);
  if (typeof baseWorkspaceDirect === "string") return { ok: false, error: baseWorkspaceDirect };
  if (typeof headWorkspaceDirect === "string") return { ok: false, error: headWorkspaceDirect };

  // A direct update must retain the same registry source authority.
  for (const [name] of baseDirect) {
    if (!headDirect.has(name)) continue;
    const oldPkg = matchingPackages(base.packages, name)[0];
    const newPkg = matchingPackages(head.packages, name)[0];
    if (!oldPkg || !newPkg || oldPkg.version === newPkg.version) continue;
    const canonicalSource = (item: LockPackage) => {
      if (item.source === null) return null;
      try {
        const url = new URL(item.source);
        if (url.protocol !== "https:") return null;
        if (url.hostname === "registry.npmjs.org" && !decodeURIComponent(url.pathname).startsWith(`/${item.name}/-/`)) return null;
        return url.origin;
      } catch { return null; }
    };
    if (oldPkg.source !== null || newPkg.source !== null) {
      if (canonicalSource(oldPkg) === null || canonicalSource(oldPkg) !== canonicalSource(newPkg)) return { ok: false, error: "invalid_lockfile" };
    }
  }
  const before = new Map(base.packages.map((item) => [item.resolutionPath, item]));
  const after = new Map(head.packages.map((item) => [item.resolutionPath, item]));
  const introduced = [...after].filter(([path, item]) => !before.has(path) || before.get(path)!.identity !== item.identity).map(([, item]) => item);
  const removed = [...before].filter(([path, item]) => !after.has(path) || after.get(path)!.identity !== item.identity).map(([, item]) => item);
  const retained = [...after].filter(([path, item]) => before.get(path)?.identity === item.identity).map(([, item]) => item);
  const changes = (field: "source" | "integrity") => retained.flatMap((item) => {
    const previous = before.get(item.resolutionPath)!;
    return previous[field] === item[field] ? [] : [{ resolutionPath: item.resolutionPath, name: item.name, version: item.version, from: previous[field], to: item[field] }];
  });
  const dependencyChanges = retained.flatMap((item) => {
    const previous = before.get(item.resolutionPath)!;
    return JSON.stringify(previous.dependencies) === JSON.stringify(item.dependencies) ? [] : [{ resolutionPath: item.resolutionPath, name: item.name, version: item.version, from: previous.dependencies, to: item.dependencies }];
  });
  const metadataChanges = retained.flatMap((item) => {
    const previous = before.get(item.resolutionPath)!;
    return JSON.stringify(previous.metadata) === JSON.stringify(item.metadata) ? [] : [{ resolutionPath: item.resolutionPath, name: item.name, version: item.version, from: previous.metadata, to: item.metadata }];
  });
  const directUpdates: Array<{ name: string; from: string; to: string }> = [];
  const directAdded: Array<{ name: string; declared: string; resolved: string }> = [];
  const directRemoved: Array<{ name: string; declared: string; resolved: string }> = [];
  const declarationChanges: Array<{ name: string; from: string; to: string }> = [];
  const compareImporter = (importer: string, oldDeps: Map<string, string>, newDeps: Map<string, string>, oldOptional: Set<string>, newOptional: Set<string>) => {
    for (const name of new Set([...oldDeps.keys(), ...newDeps.keys()])) {
      const old = oldDeps.get(name), next = newDeps.get(name);
      const oldPkg = matchingPackages(base.packages, name, importer), newPkg = matchingPackages(head.packages, name, importer);
      if (old !== undefined && oldPkg.length !== 1 && !oldOptional.has(name) || next !== undefined && newPkg.length !== 1 && !newOptional.has(name)) return false;
      if (old !== undefined && next !== undefined && old !== next) declarationChanges.push({ name: importer ? `${importer}:${name}` : name, from: old, to: next });
      if (oldPkg.length === 0 && newPkg.length === 0) continue;
      if (old === undefined || oldPkg.length === 0) {
        if (next !== undefined && newPkg.length > 0) directAdded.push({ name: importer ? `${importer}:${name}` : name, declared: next, resolved: newPkg[0]!.version });
        continue;
      }
      if (next === undefined || newPkg.length === 0) {
        directRemoved.push({ name: importer ? `${importer}:${name}` : name, declared: old, resolved: oldPkg[0]!.version });
        continue;
      }
      if (oldPkg[0]!.version !== newPkg[0]!.version) directUpdates.push({ name, from: oldPkg[0]!.version, to: newPkg[0]!.version, ...(importer ? { importerPath: importer } : {}) });
    }
    return true;
  };
  const baseOptional = optionalPeerNames(input.baseManifest), headOptional = optionalPeerNames(input.headManifest);
  if (!baseOptional || !headOptional) return { ok: false, error: "invalid_manifest" };
  if (!compareImporter("", baseDirect, headDirect, baseOptional, headOptional)) return { ok: false, error: "unresolved_direct_dependency" };
  for (const importer of new Set([...baseWorkspaceDirect.keys(), ...headWorkspaceDirect.keys()])) {
    const oldDeps = baseWorkspaceDirect.get(importer) ?? new Map();
    const newDeps = headWorkspaceDirect.get(importer) ?? new Map();
    const oldManifest = input.baseWorkspaces?.find((item) => item.path === importer);
    const newManifest = input.headWorkspaces?.find((item) => item.path === importer);
    const oldOptional = oldManifest ? optionalPeerNames(oldManifest.text) : new Set<string>();
    const newOptional = newManifest ? optionalPeerNames(newManifest.text) : new Set<string>();
    if (!oldOptional || !newOptional) return { ok: false, error: "invalid_manifest" };
    if (!compareImporter(importer, oldDeps, newDeps, oldOptional, newOptional)) return { ok: false, error: "unresolved_direct_dependency" };
  }
  const samePathTransitions = [...before].flatMap(([path, previous]) => {
    const current = after.get(path);
    return current !== undefined && current.identity !== previous.identity
      ? [{ resolutionPath: path, name: current.name, from: previous.version, to: current.version }]
      : [];
  });
  const reviewerContext = [
    ...directUpdates.map((item) => `Direct dependency update: ${item.name} ${item.from} -> ${item.to}.`),
    ...directAdded.map((item) => `Direct dependency added: ${item.name} ${item.resolved} (${item.declared}).`),
    ...directRemoved.map((item) => `Direct dependency removed: ${item.name} ${item.resolved} (${item.declared}).`),
    ...declarationChanges.map((item) => `Direct dependency declaration changed: ${item.name} ${item.from} -> ${item.to}.`),
    ...introduced.map((item) => `Introduced package: ${item.identity} at ${item.resolutionPath}.`),
    ...removed.map((item) => `Removed package: ${item.identity} at ${item.resolutionPath}.`),
    ...changes("source").map((item) => `Package source changed: ${item.name}@${item.version} at ${item.resolutionPath}.`),
    ...changes("integrity").map((item) => `Package integrity changed: ${item.name}@${item.version} at ${item.resolutionPath}.`),
    ...dependencyChanges.map((item) => `Package dependencies changed: ${item.name}@${item.version} at ${item.resolutionPath}.`),
    ...metadataChanges.map((item) => `Package metadata changed: ${item.name}@${item.version} at ${item.resolutionPath}.`),
  ];
  return { ok: true, directUpdates, directAdded, directRemoved, declarationChanges, staleBaseDeclarations, introduced, removed, retained, sourceChanges: changes("source"), integrityChanges: changes("integrity"), dependencyChanges, metadataChanges, samePathTransitions, reviewerContext };
}
