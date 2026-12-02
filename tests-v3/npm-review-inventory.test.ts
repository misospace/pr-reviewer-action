import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { buildPlanningContext } from "../src/tools/harness.js";
import { candidateRowsToObligations, foldObligationDispositions } from "../src/enforcement/review-obligations.js";
import { evaluateRequiredCheckCoverage } from "../src/enforcement/required-checks.js";
import { npmReviewInventory } from "../src/context/npm-review-inventory.js";
import { registryEncodedName } from "../src/context/npm-package-provenance.js";
import { classificationToArtifact, classifyPr } from "../src/classification/classify.js";
import { buildEvidenceLedger, checkEvidenceTagsFromArtifact, evaluateRowEvidence } from "../src/enforcement/evidence-receipts.js";
import { mustCheckEvidenceTagsToArtifact } from "../src/classification/classify.js";

const env = { ...process.env, GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.invalid" };
function git(root: string, ...args: string[]) { return execFileSync("git", ["-C", root, ...args], { env }).toString().trim(); }
function file(root: string, name: string, contents: string) { const path = join(root, name); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, contents); }
function changed(filename: string) { return { filename, status: "modified", additions: 1, deletions: 1, changes: 2, patch: "" }; }
const fixture = (name: string) => readFileSync(`tests/fixtures/npm-pr1909/${name}`, "utf8");

test("#1909 exact snapshots drive primary evidence rather than removal scope", async () => {
  const root = mkdtempSync(join(tmpdir(), "npm-review-"));
  git(root, "init", "-q");
  file(root, "site/package.json", fixture("base-manifest.json"));
  file(root, "site/package-lock.json", fixture("base-lock.json"));
  git(root, "add", "."); git(root, "commit", "-qm", "base"); const baseSha = git(root, "rev-parse", "HEAD");
  file(root, "site/package.json", fixture("head-manifest.json"));
  file(root, "site/package-lock.json", fixture("head-lock.json"));
  git(root, "add", "."); git(root, "commit", "-qm", "head"); const headSha = git(root, "rev-parse", "HEAD");
  const files = [changed("site/package-lock.json")];
  const result = await npmReviewInventory({ workspace: root, baseSha, headSha, files, total: 1, diffScope: { available: true, entries: [] } });
  assert.ok(result && result.scope.available && result.primaryUpdate);
  const slugs = result.scope.entries.map((entry) => entry.slug);
  assert.ok(slugs.includes("astro"), "the primary Astro update is identified");
  assert.ok(!slugs.includes("rolldown"), "removed-only versions are never invented into a pairing");
  assert.deepEqual(result.comparisons?.find((item) => item.slug === "astro"), { slug: "astro", oldVersion: "7.4.13", newVersion: "7.4.14" });
  const classification = classifyPr({ prFiles: files, authoritativeChangedFiles: 1, diffText: "", dependencyScope: result.scope, npmPrimaryUpdate: result.primaryUpdate });
  const tags = checkEvidenceTagsFromArtifact(mustCheckEvidenceTagsToArtifact(classification.mustCheckEvidence));
  const dependencyTags = tags.filter((tag) => tag.gate === "dependency-evidence");
  assert.equal(dependencyTags.length, 3);
  assert.ok(dependencyTags.every((tag) => evaluateRowEvidence(tag, tag.text, undefined).state === "no-ledger"));
});

test("missing exact revisions cannot certify an empty npm inventory", async () => {
  const result = await npmReviewInventory({ workspace: ".", baseSha: "0".repeat(40), headSha: "1".repeat(40), files: [changed("package-lock.json")], total: 1, diffScope: { available: true, entries: [] } });
  assert.ok(result && !result.scope.available && result.primaryUpdate);
});

test("musebridge #295 resolves the changed workspace importer at exact snapshots", async () => {
  const root = mkdtempSync(join(tmpdir(), "npm-review-workspace-"));
  const f = (name: string) => readFileSync(`tests/fixtures/npm-musebridge-295/${name}`, "utf8");
  git(root, "init", "-q");
  for (const side of ["base", "head"]) {
    file(root, "package-lock.json", f(`${side}-package-lock.json`));
    file(root, "package.json", f(`${side}-package.json`));
    file(root, "services/marketplace/package.json", f(`${side}-marketplace-package.json`));
    git(root, "add", "."); git(root, "commit", "-qm", side);
    if (side === "base") file(root, "base-sha", git(root, "rev-parse", "HEAD"));
  }
  const baseSha = readFileSync(join(root, "base-sha"), "utf8");
  const result = await npmReviewInventory({ workspace: root, baseSha, headSha: git(root, "rev-parse", "HEAD"), files: [changed("package-lock.json"), changed("services/marketplace/package.json")], total: 2, diffScope: { available: true, entries: [] } });
  assert.ok(result && result.scope.available && result.primaryUpdate);
  // The workspace importer's direct playwright update is primary; the
  // same-major playwright-core refresh is routine churn (#1595) — it rides
  // the corpus context, not per-package obligations.
  assert.deepEqual(result.scope.entries, [{ slug: "playwright", versions: ["1.65.1", "1.65.2"], raw_versions: ["1.65.1", "1.65.2"] }]);
  assert.deepEqual(result.comparisons, [
    { slug: "playwright", oldVersion: "1.65.1", newVersion: "1.65.2" },
    { slug: "playwright-core", oldVersion: "1.65.1", newVersion: "1.65.2" },
  ]);
  assert.equal(result.primaryUpdate, true);
});

test("material same-path transitive transitions become primary; ordinary churn keeps the scoped path", async () => {
  const root = mkdtempSync(join(tmpdir(), "npm-review-transitive-"));
  const manifestText = JSON.stringify({ dependencies: { app: "*" } });
  const lock = (version: string) => JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies: { app: "*" } }, "node_modules/app": { name: "app", version: "1.0.0", resolved: "https://registry.npmjs.org/app/-/app-1.0.0.tgz" }, "node_modules/left-pad": { name: "left-pad", version, resolved: `https://registry.npmjs.org/left-pad/-/left-pad-${version}.tgz` } } });
  git(root, "init", "-q");
  for (const [name, version] of [["base", "1.0.0"], ["head", "2.0.0"]] as const) {
    file(root, "package.json", manifestText);
    file(root, "package-lock.json", lock(version));
    git(root, "add", "."); git(root, "commit", "-qm", name);
  }
  const baseSha = git(root, "rev-parse", "HEAD~1");
  const major = await npmReviewInventory({ workspace: root, baseSha, headSha: git(root, "rev-parse", "HEAD"), files: [changed("package-lock.json")], total: 1, diffScope: { available: true, entries: [] } });
  assert.ok(major && major.scope.available && major.primaryUpdate);
  assert.deepEqual(major.scope.entries, [{ slug: "left-pad", versions: ["1.0.0", "2.0.0"], raw_versions: ["1.0.0", "2.0.0"] }]);
  assert.deepEqual(major.comparisons, [{ slug: "left-pad", oldVersion: "1.0.0", newVersion: "2.0.0" }]);
  file(root, "package-lock.json", lock("1.0.1"));
  git(root, "add", "."); git(root, "commit", "-qm", "patch");
  const patchRoot = mkdtempSync(join(tmpdir(), "npm-review-churn-"));
  git(patchRoot, "init", "-q");
  for (const [name, version] of [["base", "1.0.0"], ["head", "1.0.1"]] as const) {
    file(patchRoot, "package.json", manifestText);
    file(patchRoot, "package-lock.json", lock(version));
    git(patchRoot, "add", "."); git(patchRoot, "commit", "-qm", name);
  }
  const patch = await npmReviewInventory({ workspace: patchRoot, baseSha: git(patchRoot, "rev-parse", "HEAD~1"), headSha: git(patchRoot, "rev-parse", "HEAD"), files: [changed("package-lock.json")], total: 1, diffScope: { available: true, entries: [] } });
  assert.ok(patch && patch.scope.available && !patch.primaryUpdate);
  assert.deepEqual(patch.scope.entries, [{ slug: "left-pad", versions: ["1.0.0", "1.0.1"], raw_versions: ["1.0.0", "1.0.1"] }]);
  assert.deepEqual(patch.comparisons, [{ slug: "left-pad", oldVersion: "1.0.0", newVersion: "1.0.1" }]);
});

// ── #1636 review fixes: closed-scope propagation, conflicts, bounds ──

const pkg = (name: string, version: string) => ({ name, version, resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz` });

test("a refused diff parse fails the combined scope closed even with healthy snapshots", async () => {
  const root = mkdtempSync(join(tmpdir(), "npm-review-refused-"));
  const lock = (version: string) => JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies: { app: "*" } }, "node_modules/app": { name: "app", version, resolved: `https://registry.npmjs.org/app/-/app-${version}.tgz` } } });
  git(root, "init", "-q");
  for (const [name, version] of [["base", "1.0.0"], ["head", "2.0.0"]] as const) {
    file(root, "package.json", JSON.stringify({ dependencies: { app: "*" } }));
    file(root, "package-lock.json", lock(version));
    git(root, "add", "."); git(root, "commit", "-qm", name);
  }
  const result = await npmReviewInventory({ workspace: root, baseSha: git(root, "rev-parse", "HEAD~1"), headSha: git(root, "rev-parse", "HEAD"), files: [changed("package-lock.json"), changed("kustomization.yaml")], total: 2, diffScope: { available: false } });
  assert.ok(result && !result.scope.available && result.primaryUpdate);
});

test("a direct update keeps an ordinary transitive refresh as churn context", async () => {
  // left-pad: declared, hoisted, material direct update (primary). app:
  // undeclared transitive copy, same-major refresh (churn context).
  const root = mkdtempSync(join(tmpdir(), "npm-review-mixed-"));
  const lock = (leftPad: string, app: string) => JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies: { "left-pad": "^1.0.0" } }, "node_modules/left-pad": pkg("left-pad", leftPad), "node_modules/app": pkg("app", app) } });
  git(root, "init", "-q");
  for (const which of ["base", "head"] as const) {
    file(root, "package.json", JSON.stringify({ dependencies: { "left-pad": "^1.0.0" } }));
    file(root, "package-lock.json", lock(which === "base" ? "1.0.0" : "2.0.0", which === "base" ? "1.0.0" : "1.0.1"));
    git(root, "add", "."); git(root, "commit", "-qm", which);
  }
  const result = await npmReviewInventory({ workspace: root, baseSha: git(root, "rev-parse", "HEAD~1"), headSha: git(root, "rev-parse", "HEAD"), files: [changed("package-lock.json")], total: 1, diffScope: { available: true, entries: [] } });
  assert.ok(result && result.scope.available && result.primaryUpdate);
  assert.deepEqual(result.scope.entries, [{ slug: "left-pad", versions: ["1.0.0", "2.0.0"], raw_versions: ["1.0.0", "2.0.0"] }]);
  assert.deepEqual(result.comparisons, [
    { slug: "left-pad", oldVersion: "1.0.0", newVersion: "2.0.0" },
    { slug: "app", oldVersion: "1.0.0", newVersion: "1.0.1" },
  ]);
});

test("a snapshot churn verdict keeps the #1595 scoped lane even when the hunk triage would call it material", async () => {
  // app declared and unchanged; the undeclared transitive left-pad refresh
  // is ordinary churn — the producer's verdict must own the lane decision,
  // not the retired hunk pairing over this diff.
  const root = mkdtempSync(join(tmpdir(), "npm-review-churnlane-"));
  const lock = (leftPad: string) => JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies: { app: "*" } }, "node_modules/app": pkg("app", "1.0.0"), "node_modules/left-pad": pkg("left-pad", leftPad) } });
  git(root, "init", "-q");
  for (const which of ["base", "head"] as const) {
    file(root, "package.json", JSON.stringify({ dependencies: { app: "*" } }));
    file(root, "package-lock.json", lock(which === "base" ? "1.0.0" : "1.0.1"));
    git(root, "add", "."); git(root, "commit", "-qm", which);
  }
  const result = await npmReviewInventory({ workspace: root, baseSha: git(root, "rev-parse", "HEAD~1"), headSha: git(root, "rev-parse", "HEAD"), files: [changed("package-lock.json")], total: 1, diffScope: { available: true, entries: [] } });
  assert.ok(result && result.scope.available && !result.primaryUpdate);
  // The hunk shows a version replacement the retired pairing cannot
  // attribute; the producer's churn verdict must own the lane decision.
  const materialHunk = "diff --git a/package-lock.json b/package-lock.json\n@@ -20,4 +20,4 @@\n   \"node_modules/left-pad\": {\n-    \"version\": \"1.0.0\",\n+    \"version\": \"2.0.0\",\n   }\n";
  const classification = classifyPr({ prFiles: [changed("package-lock.json")], authoritativeChangedFiles: 1, diffText: materialHunk, dependencyScope: result.scope, npmPrimaryUpdate: false });
  const tags = checkEvidenceTagsFromArtifact(mustCheckEvidenceTagsToArtifact(classification.mustCheckEvidence));
  const dependencyTags = tags.filter((tag) => tag.gate === "dependency-evidence");
  assert.equal(dependencyTags.length, 1, "only the #1595 scoped advisory row rides an all-churn inventory");
  assert.deepEqual(dependencyTags[0]!.obligations, ["security_advisory"]);
  assert.deepEqual(dependencyTags[0]!.dependencyScope, [{ slug: "left-pad", versions: ["1.0.0", "1.0.1"], raw_versions: ["1.0.0", "1.0.1"] }]);
});

test("a direct addition carries the addition marker", async () => {
  const root = mkdtempSync(join(tmpdir(), "npm-review-addition-"));
  git(root, "init", "-q");
  file(root, "package.json", JSON.stringify({ dependencies: { app: "*" } }));
  file(root, "package-lock.json", JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies: { app: "*" } }, "node_modules/app": pkg("app", "1.0.0") } }));
  git(root, "add", "."); git(root, "commit", "-qm", "base");
  file(root, "package.json", JSON.stringify({ dependencies: { app: "*", "new-dep": "^1.0.0" } }));
  file(root, "package-lock.json", JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies: { app: "*", "new-dep": "^1.0.0" } }, "node_modules/app": pkg("app", "1.0.0"), "node_modules/new-dep": pkg("new-dep", "1.0.0") } }));
  git(root, "add", "."); git(root, "commit", "-qm", "head");
  const result = await npmReviewInventory({ workspace: root, baseSha: git(root, "rev-parse", "HEAD~1"), headSha: git(root, "rev-parse", "HEAD"), files: [changed("package.json"), changed("package-lock.json")], total: 2, diffScope: { available: true, entries: [] } });
  assert.ok(result && result.scope.available && result.primaryUpdate);
  assert.deepEqual(result.scope.entries, [{ slug: "new-dep", versions: ["1.0.0"], raw_versions: ["1.0.0"], addition: true }]);
  assert.equal(result.comparisons, null);
  const classified = classifyPr({ prFiles: [changed("package.json"), changed("package-lock.json")], authoritativeChangedFiles: 2, diffText: "", dependencyScope: result.scope, npmPrimaryUpdate: result.primaryUpdate });
  const artifact = JSON.parse(JSON.stringify(classificationToArtifact(classified))) as Record<string, unknown>;
  const tags = checkEvidenceTagsFromArtifact(artifact.must_check_evidence).filter((tag) => tag.gate === "dependency-evidence");
  assert.equal(tags.length, 3);
  assert.ok(tags.every((tag) => tag.dependencyScope[0]?.addition === true));
  const ledger = buildEvidenceLedger({
    toolCalls: [
      { tool: "web_fetch", args: { url: "https://registry.npmjs.org/new-dep" }, status: "ok" },
      { tool: "web_search", args: { query: "new-dep 1.0.0 security advisory CVE" }, status: "ok" },
    ],
    toolResults: [
      { status: "ok", result: { content: '{"name":"new-dep"}', truncated: false } },
      { status: "ok", result: { results: '[{"title":"new-dep 1.0.0 security advisory CVE"}]', truncated: false } },
    ],
  });
  for (const tag of tags) assert.equal(evaluateRowEvidence(tag, tag.text, ledger).state, "receipt-backed", tag.text);
  const written = new Map<string, string>();
  buildPlanningContext(60000, {
    readText: (name) => name === "classification.json" ? JSON.stringify(artifact) : name === "review-corpus.truncated.md" ? "# PR Diff\n+ change\n" : null,
    env: {},
    writeArtifact: (name, body) => { written.set(name, body); },
  }, "review-corpus.truncated.md");
  const candidates = JSON.parse(written.get("review-obligations-candidates.json")!) as { injected: boolean; obligations: unknown[] };
  assert.equal(candidates.injected, true);
  const obligations = candidateRowsToObligations(candidates.obligations, []);
  const deltaObligation = obligations.find((row) => row.obligations?.includes("release_delta"));
  assert.ok(deltaObligation);
  assert.equal(deltaObligation.dependencyScope?.[0]?.addition, true);
  const deltaTag = tags.find((tag) => tag.obligations.includes("release_delta"))!;
  const dispositions = [{ check: deltaTag.text, status: "satisfied" as const, rationale: "No previous version exists for this addition." }];
  const required = evaluateRequiredCheckCoverage([deltaTag.text], dispositions, ledger, tags);
  assert.equal(required.checks[0]?.status, "satisfied");
  assert.equal(required.checks[0]?.evidence?.state, "receipt-backed");
  const folded = foldObligationDispositions(obligations, dispositions, ledger);
  const foldedDelta = folded.find((row) => row.id === deltaObligation.id);
  assert.equal(foldedDelta?.status, "satisfied");
  assert.equal(foldedDelta?.evidence?.state, "receipt-backed");

  const delta = tags.find((tag) => tag.obligations.includes("release_delta"))!;
  const update = { slug: "other", versions: ["1.0.0", "2.0.0"], raw_versions: ["1.0.0", "2.0.0"] };
  const mixed = { ...delta, dependencyScope: [...delta.dependencyScope, update] };
  const mixedResult = evaluateRowEvidence(mixed, delta.text, ledger);
  assert.notEqual(mixedResult.state, "receipt-backed");
  assert.deepEqual(mixedResult.uncoveredCells, ["release_delta:other"]);
  const noAdvisory = buildEvidenceLedger({ toolCalls: [{ tool: "web_fetch", args: { url: "https://registry.npmjs.org/new-dep" }, status: "ok" }], toolResults: [{ status: "ok", result: { content: '{"name":"new-dep"}', truncated: false } }] });
  const advisory = tags.find((tag) => tag.obligations.includes("security_advisory"))!;
  assert.notEqual(evaluateRowEvidence(advisory, advisory.text, noAdvisory).state, "receipt-backed");
  const provenance = tags.find((tag) => tag.obligations.includes("provenance"))!;
  const noProvenance = buildEvidenceLedger({ toolCalls: [{ tool: "web_search", args: { query: "new-dep 1.0.0 security advisory CVE" }, status: "ok" }], toolResults: [{ status: "ok", result: { results: '[]', truncated: false } }] });
  assert.notEqual(evaluateRowEvidence(provenance, provenance.text, noProvenance).state, "receipt-backed");
});

test("a merged inventory overflowing the entry cap fails closed", async () => {
  const root = mkdtempSync(join(tmpdir(), "npm-review-cap-"));
  git(root, "init", "-q");
  for (const [name, version] of [["base", "1.0.0"], ["head", "2.0.0"]] as const) {
    file(root, "package.json", JSON.stringify({ dependencies: { app: "*" } }));
    file(root, "package-lock.json", JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies: { app: "*" } }, "node_modules/app": { name: "app", version, resolved: `https://registry.npmjs.org/app/-/app-${version}.tgz` } } }));
    git(root, "add", "."); git(root, "commit", "-qm", name);
  }
  const surfaceEntries = Array.from({ length: 21 }, (_, index) => ({ slug: `ghcr.io/org/chart-${index}`, versions: ["1.0.0"], kind: "chart" as const }));
  const result = await npmReviewInventory({ workspace: root, baseSha: git(root, "rev-parse", "HEAD~1"), headSha: git(root, "rev-parse", "HEAD"), files: [changed("package-lock.json")], total: 1, diffScope: { available: true, entries: surfaceEntries } });
  assert.ok(result && !result.scope.available && result.primaryUpdate);
});

test("scoped npm updates settle through the canonical producer identity", async () => {
  const root = mkdtempSync(join(tmpdir(), "npm-review-scoped-"));
  git(root, "init", "-q");
  for (const [side, version] of [["base", "1.0.0"], ["head", "1.1.0"]] as const) {
    const dependencies = { "@types/node": `^${version}` };
    file(root, "package.json", JSON.stringify({ dependencies }));
    file(root, "package-lock.json", JSON.stringify({ lockfileVersion: 3, packages: {
      "": { dependencies },
      "node_modules/@types/node": { version, resolved: `https://registry.npmjs.org/@types/node/-/node-${version}.tgz` },
    } }));
    git(root, "add", "."); git(root, "commit", "-qm", side);
  }
  const files = [changed("package.json"), changed("package-lock.json")];
  const result = await npmReviewInventory({ workspace: root, baseSha: git(root, "rev-parse", "HEAD~1"), headSha: git(root, "rev-parse", "HEAD"), files, total: 2, diffScope: { available: true, entries: [] } });
  assert.ok(result && result.scope.available && result.primaryUpdate);
  assert.deepEqual(result.scope.entries, [{ slug: "types/node", versions: ["1.0.0", "1.1.0"], raw_versions: ["1.0.0", "1.1.0"] }]);
  assert.deepEqual(result.comparisons, [{ slug: "types/node", oldVersion: "1.0.0", newVersion: "1.1.0" }]);
  assert.equal(registryEncodedName(result.comparisons![0]!.slug), "@types%2Fnode");
  const classification = classifyPr({ prFiles: files, authoritativeChangedFiles: 2, diffText: "", dependencyScope: result.scope, npmPrimaryUpdate: true });
  const artifact = JSON.parse(JSON.stringify(classificationToArtifact(classification))) as Record<string, unknown>;
  const tags = checkEvidenceTagsFromArtifact(artifact.must_check_evidence).filter((tag) => tag.gate === "dependency-evidence");
  assert.equal(tags.length, 3);
  const ledger = buildEvidenceLedger({
    toolCalls: [
      { tool: "web_fetch", args: { url: "https://registry.npmjs.org/@types%2Fnode" }, status: "ok" },
      { tool: "web_fetch", args: { url: "https://github.com/types/node/compare/v1.0.0...v1.1.0" }, status: "ok" },
      { tool: "web_search", args: { query: "types/node 1.0.0 1.1.0 security advisory CVE" }, status: "ok" },
    ],
    toolResults: [
      { status: "ok", result: { content: '{"name":"@types/node"}', truncated: false } },
      { status: "ok", result: { content: "compare", truncated: false } },
      { status: "ok", result: { results: '[]', truncated: false } },
    ],
  });
  for (const tag of tags) assert.equal(evaluateRowEvidence(tag, tag.text, ledger).state, "receipt-backed", tag.text);
});
