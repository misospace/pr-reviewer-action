import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inventoryNpmSnapshots } from "../src/classification/npm-inventory.js";

function lock(packages: Record<string, unknown>, version = 3, astroSpec = "^4.0.0"): string {
  return JSON.stringify({ name: "app", lockfileVersion: version, packages: { "": { dependencies: { astro: astroSpec } }, ...packages } });
}
function pkg(name: string, version: string, extra: Record<string, unknown> = {}) {
  return { name, version, resolved: `https://registry.npmjs.org/${name}/-/${name.split("/").at(-1)}-${version}.tgz`, integrity: "sha512-AAAA", ...extra };
}
const manifest = (version: string) => JSON.stringify({ dependencies: { astro: version } });
const input = (base: string, head: string, baseManifest = manifest("^4.0.0"), headManifest = manifest("^4.0.0")) => ({
  baseLockfile: base, headLockfile: head, baseManifest, headManifest,
});

test("reports root direct Astro update and transitive package set changes", () => {
  const result = inventoryNpmSnapshots(input(
    lock({ "node_modules/astro": pkg("astro", "4.0.0"), "node_modules/old": pkg("old", "1.0.0") }),
    lock({ "node_modules/astro": pkg("astro", "4.1.0"), "node_modules/new": pkg("new", "1.0.0") }, 3, "^4.1.0"),
    manifest("^4.0.0"), manifest("^4.1.0"),
  ));
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.directUpdates, [{ name: "astro", from: "4.0.0", to: "4.1.0" }]);
  assert.deepEqual(result.removed.map((item) => item.identity), ["astro@4.0.0", "old@1.0.0"]);
  assert.deepEqual(result.introduced.map((item) => item.identity), ["astro@4.1.0", "new@1.0.0"]);
});

test("tracks nested removals without inventing an old-to-new pairing", () => {
  const result = inventoryNpmSnapshots(input(
    lock({ "node_modules/astro": pkg("astro", "4.0.0"), "node_modules/astro/node_modules/old": pkg("old", "1.0.0") }),
    lock({ "node_modules/astro": pkg("astro", "4.0.0") }),
  ));
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.removed.map((item) => item.identity), ["old@1.0.0"]);
  assert.deepEqual(result.directUpdates, []);
});

test("reports source, integrity, dependency relationship, and transitive-only changes", () => {
  const old = pkg("transitive", "1.0.0", { integrity: "sha512-BBBB", dependencies: { left: "^1.0.0" }, engines: { node: ">=18" }, scripts: { install: "old" } });
  const updated = pkg("transitive", "1.0.0", { resolved: "https://mirror.example/transitive.tgz", integrity: "sha512-AAAA", dependencies: { right: "^2.0.0" }, engines: { node: ">=20" }, scripts: { install: "new" }, os: ["linux"], cpu: ["x64"], libc: ["glibc"] });
  const result = inventoryNpmSnapshots(input(
    lock({ "node_modules/astro": pkg("astro", "4.0.0"), "node_modules/transitive": old }),
    lock({ "node_modules/astro": pkg("astro", "4.0.0"), "node_modules/transitive": updated }),
  ));
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.directUpdates, []);
  assert.equal(result.sourceChanges.length, 1);
  assert.equal(result.integrityChanges.length, 1);
  assert.deepEqual(result.dependencyChanges[0]?.to, { right: "^2.0.0" });
  assert.equal(result.metadataChanges.length, 1);
  assert.equal(result.metadataChanges[0]?.to.engines && JSON.stringify(result.metadataChanges[0].to.engines), JSON.stringify({ node: ">=20" }));
});

test("rejects unsupported versions, aliases, links, and malicious source URLs", () => {
  const base = lock({ "node_modules/astro": pkg("astro", "4.0.0") });
  for (const [head, manifestText] of [
    [lock({ "node_modules/astro": pkg("astro", "4.0.0") }, 1), manifest("^4.0.0")],
    [lock({ "node_modules/astro": pkg("astro", "4.0.0", { resolved: "https://user:pass@evil.example/a.tgz" }) }), manifest("^4.0.0")],
    [lock({ "node_modules/astro": pkg("astro", "4.0.0", { link: true }) }), manifest("^4.0.0")],
    [base, JSON.stringify({ dependencies: { astro: "npm:evil@^1.0.0" } })],
  ] as const) {
    assert.equal(inventoryNpmSnapshots(input(base, head, manifest("^4.0.0"), manifestText)).ok, false);
  }
});

test("preserves duplicate name/version resolutions and detects each path independently", () => {
  const base = lock({
    "node_modules/astro": pkg("astro", "4.0.0"),
    "node_modules/parent-a/node_modules/shared": pkg("shared", "1.0.0"),
    "node_modules/parent-b/node_modules/shared": pkg("shared", "1.0.0"),
  });
  const head = lock({
    "node_modules/astro": pkg("astro", "4.0.0"),
    "node_modules/parent-a/node_modules/shared": pkg("shared", "1.0.0", { integrity: "sha512-changed", dependencies: { next: "^1.0.0" } }),
    "node_modules/parent-b/node_modules/shared": pkg("shared", "1.0.0"),
  });
  const result = inventoryNpmSnapshots(input(base, head));
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.retained.filter((item) => item.name === "shared").length, 2);
  assert.deepEqual(result.integrityChanges.map((item) => item.resolutionPath), ["node_modules/parent-a/node_modules/shared"]);
  assert.deepEqual(result.dependencyChanges.map((item) => item.resolutionPath), ["node_modules/parent-a/node_modules/shared"]);
});

test("reports direct additions, removals, and declaration-only changes", () => {
  const baseManifest = JSON.stringify({ dependencies: { astro: "^4.0.0", removed: "~1.0.0" } });
  const headManifest = JSON.stringify({ dependencies: { astro: "~4.0.0", added: "^2.0.0" } });
  const base = JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies: { astro: "^4.0.0", removed: "~1.0.0" } }, "node_modules/astro": pkg("astro", "4.0.0"), "node_modules/removed": pkg("removed", "1.1.0") } });
  const head = JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies: { astro: "~4.0.0", added: "^2.0.0" } }, "node_modules/astro": pkg("astro", "4.0.0"), "node_modules/added": pkg("added", "2.1.0") } });
  const result = inventoryNpmSnapshots(input(base, head, baseManifest, headManifest));
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.directAdded.map((item) => item.name), ["added"]);
  assert.deepEqual(result.directRemoved.map((item) => item.name), ["removed"]);
  assert.deepEqual(result.declarationChanges, [{ name: "astro", from: "^4.0.0", to: "~4.0.0" }]);
});

test("rejects malformed package paths, non-semver package versions, manifest mismatch, and oversized snapshots", () => {
  const valid = lock({ "node_modules/astro": pkg("astro", "4.0.0") });
  assert.equal(inventoryNpmSnapshots(input(valid, lock({ "node_modules/astro/extra": pkg("astro", "4.0.0") }))).ok, false);
  assert.equal(inventoryNpmSnapshots(input(valid, lock({ "node_modules/astro": pkg("astro", "04.0.0") }))).ok, false);
  assert.deepEqual(inventoryNpmSnapshots(input(valid, lock({ "node_modules/astro": pkg("astro", "4.0.0") }, 3, "~4.0.0"))), { ok: false, error: "manifest_lock_mismatch" });
  const large = "x".repeat(1024 * 1024 + 1);
  assert.deepEqual(inventoryNpmSnapshots(input(large, valid, "{}", "{}")), { ok: false, error: "snapshot_too_large" });
});

test("replays exact provider-free musebridge #295 base/head snapshots", () => {
  const fixture = (name: string) => readFileSync(join(__dirname, "..", "..", "tests", "fixtures", "npm-musebridge-295", name), "utf8");
  const result = inventoryNpmSnapshots({
    baseLockfile: fixture("base-package-lock.json"),
    headLockfile: fixture("head-package-lock.json"),
    baseManifest: fixture("base-package.json"),
    headManifest: fixture("head-package.json"),
    baseWorkspaces: [{ path: "services/marketplace", text: fixture("base-marketplace-package.json") }],
    headWorkspaces: [{ path: "services/marketplace", text: fixture("head-marketplace-package.json") }],
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.directUpdates, [{ name: "playwright", from: "1.65.1", to: "1.65.2", importerPath: "services/marketplace" }]);
  assert.equal(result.removed.some((item) => item.identity === "playwright@1.65.1"), true);
  assert.equal(result.introduced.some((item) => item.identity === "playwright@1.65.2"), true);
  assert.equal(result.dependencyChanges.some((item) => item.name === "playwright"), false);
});

test("resolves workspace dependencies from the workspace importer using musebridge #295 snapshots", () => {
  const rootManifest = JSON.stringify({ name: "musebridge", workspaces: ["services/*"] });
  const workspace = (version: string) => JSON.stringify({
    name: "marketplace-mcp", dependencies: { "@modelcontextprotocol/sdk": "1.32.2", playwright: version, zod: "4.6.7" },
  });
  const snapshot = (version: "1.65.1" | "1.65.2", coreVersion: "1.65.1" | "1.65.2", workspacePlaywright: "1.65.1" | "1.65.2") => JSON.stringify({
    name: "musebridge", lockfileVersion: 3, packages: {
      "": { name: "musebridge", workspaces: ["services/*"] },
      "node_modules/marketplace-mcp": { resolved: "services/marketplace", link: true },
      "services/marketplace": { name: "marketplace-mcp", version: "0.1.0", dependencies: { "@modelcontextprotocol/sdk": "1.32.2", playwright: workspacePlaywright, zod: "4.6.7" } },
      "node_modules/playwright": pkg("playwright", version, { dependencies: { "playwright-core": coreVersion } }),
      "node_modules/playwright-core": pkg("playwright-core", coreVersion),
      "node_modules/@modelcontextprotocol/sdk": pkg("@modelcontextprotocol/sdk", "1.32.2"),
      "node_modules/zod": pkg("zod", "4.6.7"),
    },
  });
  const baseLock = snapshot("1.65.1", "1.65.1", "1.65.1");
  const headLock = snapshot("1.65.2", "1.65.2", "1.65.2");
  const result = inventoryNpmSnapshots({
    baseLockfile: baseLock, headLockfile: headLock, baseManifest: rootManifest, headManifest: rootManifest,
    baseWorkspaces: [{ path: "services/marketplace", text: workspace("1.65.1") }],
    headWorkspaces: [{ path: "services/marketplace", text: workspace("1.65.2") }],
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.directUpdates, [{ name: "playwright", from: "1.65.1", to: "1.65.2", importerPath: "services/marketplace" }]);
  assert.equal(result.retained.some((item) => item.resolutionPath === "node_modules/playwright"), false);
  assert.deepEqual(result.removed.filter((item) => item.name.startsWith("playwright")).map((item) => item.identity).sort(), ["playwright-core@1.65.1", "playwright@1.65.1"]);
  assert.deepEqual(result.introduced.filter((item) => item.name.startsWith("playwright")).map((item) => item.identity).sort(), ["playwright-core@1.65.2", "playwright@1.65.2"]);
});

test("workspace link and importer declarations fail closed when unproven", () => {
  const rootManifest = JSON.stringify({ name: "app", workspaces: ["packages/*"] });
  const lockText = JSON.stringify({ lockfileVersion: 3, packages: {
    "": { name: "app", workspaces: ["packages/*"] },
    "node_modules/pkg": { resolved: "../outside", link: true },
    "packages/pkg": { name: "pkg", version: "1.0.0", dependencies: { astro: "^4.0.0" } },
    "node_modules/astro": pkg("astro", "4.0.0"),
  } });
  const inputValue = { baseLockfile: lockText, headLockfile: lockText, baseManifest: rootManifest, headManifest: rootManifest, baseWorkspaces: [{ path: "packages/pkg", text: JSON.stringify({ name: "pkg", dependencies: { astro: "^4.0.0" } }) }], headWorkspaces: [{ path: "packages/pkg", text: JSON.stringify({ name: "pkg", dependencies: { astro: "^4.0.0" } }) }] };
  assert.deepEqual(inventoryNpmSnapshots(inputValue), { ok: false, error: "invalid_lockfile" });
  const validLinkLock = lockText.replace("../outside", "packages/pkg");
  assert.deepEqual(inventoryNpmSnapshots({ ...inputValue, baseLockfile: validLinkLock, headLockfile: validLinkLock, headWorkspaces: [{ path: "packages/pkg", text: JSON.stringify({ name: "pkg", dependencies: { astro: "~4.0.0" } }) }] }), { ok: false, error: "manifest_lock_mismatch" });
});

test("rejects unresolved direct declarations and malformed JSON", () => {
  const result = inventoryNpmSnapshots(input(lock({}), lock({}), manifest("^4.0.0")));
  assert.deepEqual(result, { ok: false, error: "unresolved_direct_dependency" });
  assert.equal(inventoryNpmSnapshots(input("{", "{}", "{}", "{}")).ok, false);
});

test("adversarial dependency ranges are bounded and rejected", () => {
  for (const range of ["^" + " ".repeat(200000) + "!", "1" + ".0".repeat(10000) + "!", "1.0.0 || ".repeat(10000), "1.0.0-" + "a".repeat(100000) + "!"]) {
    const result = inventoryNpmSnapshots(input(lock({ "node_modules/astro": pkg("astro", "4.0.0") }, 3, range), lock({ "node_modules/astro": pkg("astro", "4.0.0") }, 3, range), manifest(range), manifest(range)));
    assert.equal(result.ok, false);
  }
  for (const range of ["^4.0.0", ">= 4.0.0 <5.0.0", "1.x || ~2.0.0", "*"]) {
    const result = inventoryNpmSnapshots(input(lock({ "node_modules/astro": pkg("astro", "4.0.0") }, 3, range), lock({ "node_modules/astro": pkg("astro", "4.0.0") }, 3, range), manifest(range), manifest(range)));
    assert.equal(result.ok, true, range);
  }
});

test("optional absent peers are allowed but required peers still resolve", () => {
  const snapshot = (optional: boolean, installed: boolean, version: string) => {
    const peerDependencies = { astro: "^4.0.0" };
    const peerDependenciesMeta = optional ? { astro: { optional: true } } : {};
    return {
      manifest: JSON.stringify({ peerDependencies, peerDependenciesMeta }),
      lock: JSON.stringify({ lockfileVersion: 3, packages: { "": { peerDependencies, peerDependenciesMeta }, ...(installed ? { "node_modules/astro": pkg("astro", version) } : {}) } }),
    };
  };
  const absent = snapshot(true, false, "4.0.0");
  const installed = snapshot(true, true, "4.1.0");
  const requiredAbsent = snapshot(false, false, "4.0.0");
  const requiredInstalled = snapshot(false, true, "4.0.0");
  const run = (a: typeof absent, b: typeof absent) => inventoryNpmSnapshots(input(a.lock, b.lock, a.manifest, b.manifest));
  assert.equal(run(absent, absent).ok, true);
  const added = run(absent, installed);
  assert.ok(added.ok);
  assert.deepEqual(added.directAdded.map((entry) => entry.resolved), ["4.1.0"]);
  assert.deepEqual(run(requiredAbsent, requiredAbsent), { ok: false, error: "unresolved_direct_dependency" });
  assert.equal(run(requiredInstalled, requiredInstalled).ok, true);
});

test("ordinary hyphen ranges in transitive declarations remain valid", () => {
  const packageSet = { "node_modules/astro": pkg("astro", "4.0.0"), "node_modules/example": pkg("example", "1.0.0", { dependencies: { internmap: "1 - 2" } }) };
  assert.equal(inventoryNpmSnapshots(input(lock(packageSet), lock(packageSet))).ok, true);
});

test("stale base importer metadata cannot conceal a changed installed package", () => {
  const manifest = JSON.stringify({ dependencies: { astro: "*" } });
  const lockWith = (extraVersion: string, stale: boolean) => JSON.stringify({ lockfileVersion: 3, packages: {
    "": { dependencies: { astro: "*", ...(stale ? { effect: "^3.0.0" } : {}) } },
    "node_modules/astro": pkg("astro", "4.0.0"), "node_modules/effect": pkg("effect", extraVersion),
  } });
  const stable = inventoryNpmSnapshots(input(lockWith("3.0.0", true), lockWith("3.0.0", false), manifest, manifest));
  assert.ok(stable.ok);
  assert.deepEqual(stable.staleBaseDeclarations, [{ name: "effect", spec: "^3.0.0" }]);
  assert.deepEqual(inventoryNpmSnapshots(input(lockWith("3.0.0", true), lockWith("4.0.0", false), manifest, manifest)), { ok: false, error: "manifest_lock_mismatch" });
});


test("direct package source substitution fails closed", () => {
  const base = lock({ "node_modules/astro": pkg("astro", "4.0.0") });
  const head = lock({ "node_modules/astro": pkg("astro", "4.1.0", { resolved: "https://evil.example/astro-4.1.0.tgz" }) });
  assert.deepEqual(inventoryNpmSnapshots(input(base, head)), { ok: false, error: "invalid_lockfile" });
});
