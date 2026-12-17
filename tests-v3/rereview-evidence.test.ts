/** #1516/#1426 re-review evidence: the delta plan enumerates prior→head
 * changes, proves whole-tree identity for rebase-only pushes, and refuses
 * evidence reuse whenever it cannot prove its invalidation coverage — the
 * related-code context that powered impact invalidation and candidate seeding
 * is retired, so every non-tree-unchanged plan degrades to a full re-read
 * (fail closed) and nothing verdict-shaped is ever carried forward. */

import test from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildReReviewEvidenceMd,
  computeReReviewEvidencePlan,
  renderReReviewEvidenceJson,
  type ReReviewEvidencePlan,
} from "../src/context/rereview-evidence.js";
import { computeReReviewDelta, type ReReviewScopeDelta } from "../src/context/rereview-scope.js";

// ---------------------------------------------------------------------------
// Git workspace fixtures
// ---------------------------------------------------------------------------

const GIT = "git -c user.email=test@example.com -c user.name=test";

/** A repository with a prior reviewed head B (changes base.txt over base A)
 * and a follow-up head C (changes README.md only) — the plain follow-up
 * push shape: everything except README.md is byte-identical between B and
 * C. A hostile-named file rides in the base tree for the fence tests. */
function evidenceRepo(): { root: string; shaA: string; shaB: string; shaC: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "v3-rereview-evidence-repo-"));
  const git = (args: string): void => {
    execSync(`${GIT} ${args}`, { cwd: root, stdio: "ignore" });
  };
  git("init -q -b main");
  mkdirSync(join(root, "lib"), { recursive: true });
  mkdirSync(join(root, "docs"), { recursive: true });
  const write = (name: string, content: string): void => {
    writeFileSync(join(root, name), content);
  };
  write("base.txt", "version: 1.0.0\n");
  write("README.md", "hello\n");
  write("lib/util.ts", "export const util = 1;\n");
  write("lib/helper.ts", "export const helper = 2;\n");
  write("docs/guide.md", "guide\n");
  write('back`tick`path "quoted" name.txt', "hostile name, benign bytes\n");
  git("add -A");
  git(`commit -q -m "base A"`);
  const shaA = execSync("git rev-parse HEAD", { cwd: root }).toString().trim();
  git("checkout -q -b feature");
  write("base.txt", "version: 2.2.2\n");
  git("commit -qam " + JSON.stringify("B: prior reviewed head"));
  const shaB = execSync("git rev-parse HEAD", { cwd: root }).toString().trim();
  write("README.md", "hello\nchanged\n");
  git("commit -qam " + JSON.stringify("C: touch README"));
  const shaC = execSync("git rev-parse HEAD", { cwd: root }).toString().trim();
  return { root, shaA, shaB, shaC, cleanup: (): void => rmSync(root, { recursive: true, force: true }) };
}

/** A repository whose delta renames one file and deletes another. */
function renameDeleteRepo(): { root: string; shaPrior: string; shaHead: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "v3-rereview-rename-repo-"));
  const git = (args: string): void => {
    execSync(`${GIT} ${args}`, { cwd: root, stdio: "ignore" });
  };
  git("init -q -b main");
  const write = (name: string, content: string): void => {
    writeFileSync(join(root, name), content);
  };
  write("old.txt", "moves\n");
  write("del.txt", "goes away\n");
  write("keep.txt", "stays\n");
  git("add -A");
  git(`commit -q -m "base"`);
  const shaPrior = execSync("git rev-parse HEAD", { cwd: root }).toString().trim();
  execSync("git mv old.txt new.txt", { cwd: root, stdio: "ignore" });
  rmSync(join(root, "del.txt"));
  git("add -A");
  git(`commit -q -m "rename and delete"`);
  const shaHead = execSync("git rev-parse HEAD", { cwd: root }).toString().trim();
  return { root, shaPrior, shaHead, cleanup: (): void => rmSync(root, { recursive: true, force: true }) };
}

async function planFor(
  repo: { root: string; shaB: string; shaC: string },
  probeOptions: Parameters<typeof computeReReviewEvidencePlan>[2] = {},
): Promise<ReReviewEvidencePlan> {
  const delta = await computeReReviewDelta(repo.root, repo.shaB, repo.shaC);
  return computeReReviewEvidencePlan(repo.root, delta, probeOptions);
}

// ---------------------------------------------------------------------------
// computeReReviewEvidencePlan
// ---------------------------------------------------------------------------

test("#1516: renamed and deleted paths stay classified through the degraded plan", async () => {
  const repo = renameDeleteRepo();
  try {
    const plan = await planFor({ root: repo.root, shaB: repo.shaPrior, shaC: repo.shaHead });
    assert.equal(plan.degradedReason, "related-code-context-unavailable");
    assert.deepEqual(plan.renamed, [{ from: "old.txt", to: "new.txt" }]);
    assert.deepEqual([...plan.deleted], ["del.txt"]);
    assert.deepEqual([...plan.changed], []);
    assert.deepEqual([...plan.seeded], [], "reuse is refused entirely, never seeded");
  } finally { repo.cleanup(); }
});

test("#1516: a non-enumerable delta degrades without seeding", async () => {
  const repo = evidenceRepo();
  try {
    const delta: ReReviewScopeDelta = {
      priorHeadSha: repo.shaB, headSha: repo.shaC,
      enumerated: false, treeUnchanged: false,
      commits: [], commitsTruncated: false, files: [], filesTruncated: false,
    };
    const plan = await computeReReviewEvidencePlan(repo.root, delta);
    assert.equal(plan.enumerated, false);
    assert.equal(plan.degradedReason, "delta-not-enumerable");
    assert.deepEqual([...plan.seeded], []);
    assert.equal(buildReReviewEvidenceMd(plan, { priorHeadSha: repo.shaB, headSha: repo.shaC }), "");
    const json = JSON.parse(renderReReviewEvidenceJson(plan, { priorHeadSha: repo.shaB, headSha: repo.shaC, baseSha: repo.shaA }));
    assert.equal(json.degraded, "delta-not-enumerable");
  } finally { repo.cleanup(); }
});

test("#1516: a delta the plan cannot classify or render fails closed", async () => {
  const repo = evidenceRepo();
  try {
    const delta = await computeReReviewDelta(repo.root, repo.shaB, repo.shaC);
    const unknownStatus = await computeReReviewEvidencePlan(repo.root, delta, { overrideDiffStatus: "X\0mystery.txt\0" });
    assert.equal(unknownStatus.degradedReason, "delta-status-unparsed");
    const controlChar = await computeReReviewEvidencePlan(repo.root, delta, { overrideDiffStatus: "M\0bad\npath.txt\0" });
    assert.equal(controlChar.degradedReason, "unrenderable-delta-path");
  } finally { repo.cleanup(); }
});

test("#1516: a blob digest that contradicts the delta refuses reuse entirely", async () => {
  const repo = evidenceRepo();
  try {
    // The delta probe is overridden to report NO changes while README.md
    // genuinely differs between the two heads: the digest pass must catch
    // the contradiction and refuse reuse, not silently seed a changed file.
    const plan = await planFor(repo, { overrideDiffStatus: "" });
    assert.equal(plan.degradedReason, "blob-digest-mismatch");
    assert.deepEqual([...plan.seeded], []);
    assert.equal(buildReReviewEvidenceMd(plan, { priorHeadSha: repo.shaB, headSha: repo.shaC }), "");
  } finally { repo.cleanup(); }
});

test("#1516: a head-only file the delta failed to report refuses reuse entirely", async () => {
  const root = mkdtempSync(join(tmpdir(), "v3-rereview-evidence-add-"));
  const git = (args: string): void => { execSync(`${GIT} ${args}`, { cwd: root, stdio: "ignore" }); };
  try {
    git("init -q -b main");
    writeFileSync(join(root, "kept.txt"), "same\n");
    git("add -A");
    git(`commit -q -m "prior"`);
    const shaPrior = execSync("git rev-parse HEAD", { cwd: root }).toString().trim();
    writeFileSync(join(root, "kept.txt"), "same\n");
    writeFileSync(join(root, "added.txt"), "new file\n");
    git("add -A");
    git(`commit -q -m "adds a file"`);
    const shaHead = execSync("git rev-parse HEAD", { cwd: root }).toString().trim();
    // The overridden delta claims only kept.txt changed, hiding added.txt —
    // an addition the delta failed to report is a contradiction too.
    const delta = await computeReReviewDelta(root, shaPrior, shaHead);
    const plan = await computeReReviewEvidencePlan(
      root, delta, { overrideDiffStatus: "M\0kept.txt\0" },
    );
    assert.equal(plan.degradedReason, "blob-digest-mismatch");
    assert.deepEqual([...plan.seeded], []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("#1516: a symlink-to-regular typechange the delta failed to report refuses reuse entirely", async () => {
  const root = mkdtempSync(join(tmpdir(), "v3-rereview-evidence-typechange-"));
  const git = (args: string): void => { execSync(`${GIT} ${args}`, { cwd: root, stdio: "ignore" }); };
  try {
    git("init -q -b main");
    writeFileSync(join(root, "target.txt"), "same\n");
    symlinkSync("target.txt", join(root, "link"));
    git("add -A");
    git(`commit -q -m "prior"`);
    const shaPrior = execSync("git rev-parse HEAD", { cwd: root }).toString().trim();
    rmSync(join(root, "link"));
    // The replacement regular file's bytes are exactly the target pathname —
    // the same bytes the symlink's blob stored — so its blob OID is identical
    // to the symlink's at the prior head. Pre-fix this seeded as
    // "byte-identical"; the kind check must refuse it instead.
    writeFileSync(join(root, "link"), "target.txt");
    git("add -A");
    git(`commit -q -m "typechange"`);
    const shaHead = execSync("git rev-parse HEAD", { cwd: root }).toString().trim();
    // The overridden delta claims nothing changed, hiding the typechange:
    // a path that is a symlink at one head and a regular blob at the other
    // is a contradiction — reuse is refused, never narrowed.
    const delta = await computeReReviewDelta(root, shaPrior, shaHead);
    const plan = await computeReReviewEvidencePlan(
      root, delta, { overrideDiffStatus: "" },
    );
    assert.equal(plan.degradedReason, "blob-digest-mismatch");
    assert.deepEqual([...plan.seeded], []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("#1516: a mode-only change the delta failed to report refuses reuse entirely", async () => {
  const root = mkdtempSync(join(tmpdir(), "v3-rereview-evidence-mode-"));
  const git = (args: string): void => { execSync(`${GIT} ${args}`, { cwd: root, stdio: "ignore" }); };
  try {
    git("init -q -b main");
    writeFileSync(join(root, "script.sh"), "echo hi\n");
    writeFileSync(join(root, "keep.txt"), "same\n");
    git("add -A");
    git(`commit -q -m "prior"`);
    const shaPrior = execSync("git rev-parse HEAD", { cwd: root }).toString().trim();
    execSync("chmod +x script.sh", { cwd: root, stdio: "ignore" });
    git("add -A");
    git(`commit -q -m "make script executable"`);
    const shaHead = execSync("git rev-parse HEAD", { cwd: root }).toString().trim();
    // The overridden delta claims nothing changed, hiding the 100644→100755
    // mode flip: the contents are byte-identical but the tree entries
    // differ, so the digest pass must refuse, not silently seed.
    const delta = await computeReReviewDelta(root, shaPrior, shaHead);
    const plan = await computeReReviewEvidencePlan(
      root, delta, { overrideDiffStatus: "" },
    );
    assert.equal(plan.degradedReason, "blob-digest-mismatch");
    assert.deepEqual([...plan.seeded], []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("#1516: a capped tree enumeration and a failing digest call degrade", async () => {
  const repo = evidenceRepo();
  try {
    const truncated = await planFor(repo, { overrideDiffStatus: "", maxGitOutputBytes: 8 });
    assert.equal(truncated.degradedReason, "tree-enumeration-truncated");
    assert.deepEqual([...truncated.seeded], []);

    const failed = await planFor(repo, { forceDigestFailure: true });
    assert.equal(failed.degradedReason, "digest-verification-failed");
    assert.deepEqual([...failed.seeded], []);
  } finally { repo.cleanup(); }
});

test("#1516: a rebase-only push proves whole-tree identity without a digest pass", async () => {
  const repo = evidenceRepo();
  try {
    execSync(`${GIT} checkout -q -b rebased ${repo.shaB}`, { cwd: repo.root, stdio: "ignore" });
    execSync(`${GIT} commit -q --allow-empty -m rebase`, { cwd: repo.root, stdio: "ignore" });
    const shaE = execSync("git rev-parse HEAD", { cwd: repo.root }).toString().trim();
    const delta = await computeReReviewDelta(repo.root, repo.shaB, shaE);
    const plan = await computeReReviewEvidencePlan(repo.root, delta);
    assert.equal(plan.treeUnchanged, true);
    assert.equal(plan.degradedReason, null);
    assert.deepEqual([...plan.seeded], []);
    assert.deepEqual([...plan.changed], []);
    assert.equal(plan.verifiedBlobs, 0);
    const section = buildReReviewEvidenceMd(plan, { priorHeadSha: repo.shaB, headSha: shaE });
    assert.match(section, /byte-identical to the prior reviewed head/);
    assert.ok(!section.includes("```"), "the whole-tree case lists no paths");
  } finally { repo.cleanup(); }
});

test("#1516: a truncated delta never proves whole-tree identity without digest verification", async () => {
  const repo = evidenceRepo();
  try {
    // A capped capture can discard its only partial path and still report
    // zero files: `treeUnchanged: true` then carries no proof at all. The
    // plan must refuse the shortcut and re-derive the real paths itself.
    const cappedDelta: ReReviewScopeDelta = {
      priorHeadSha: repo.shaB,
      headSha: repo.shaC,
      enumerated: true,
      treeUnchanged: true,
      commits: [],
      commitsTruncated: false,
      files: [],
      filesTruncated: true,
    };
    const plan = await computeReReviewEvidencePlan(repo.root, cappedDelta);
    assert.equal(plan.degradedReason, "related-code-context-unavailable");
    assert.equal(plan.treeUnchanged, false, "the whole-tree shortcut is never taken on a truncated delta");
    assert.ok(plan.changed.includes("README.md"), "the real change is still forced fresh");
    assert.ok(plan.verifiedBlobs > 0, "the digest pass actually ran");
  } finally { repo.cleanup(); }
});

// ---------------------------------------------------------------------------
// buildReReviewEvidenceMd
// ---------------------------------------------------------------------------

function syntheticPlan(overrides: Partial<ReReviewEvidencePlan> = {}): ReReviewEvidencePlan {
  return {
    priorHeadSha: "b".repeat(40),
    headSha: "c".repeat(40),
    enumerated: true,
    treeUnchanged: false,
    seeded: ["keep.ts"],
    seededTruncated: false,
    changed: ["changed.ts"],
    renamed: [],
    deleted: [],
    impactInvalidated: [],
    relatedAvailable: true,
    degradedReason: null,
    verifiedBlobs: 1,
    ...overrides,
  };
}

test("#1516: the section names both heads, the reuse provenance, and the rules", () => {
  const section = buildReReviewEvidenceMd(syntheticPlan(), { priorHeadSha: "b".repeat(40), headSha: "c".repeat(40) });
  assert.match(section, /^# Re-Review Evidence\n/);
  assert.match(section, /b{40}/);
  assert.match(section, /c{40}/);
  assert.match(section, /computed in this run against the current checkout/);
  assert.match(section, /nothing was imported from the prior run's artifacts/);
  assert.match(section, /Unresolved prior findings are always reconsidered at the current head/);
  assert.match(section, /reuse never bypasses merge gating/);
  assert.match(section, /never carried into this review/);
  assert.match(section, /a hint, not a current finding/);
  assert.match(section, /keep\.ts/);
  assert.match(section, /changed\.ts/);
});

test("#1516: there is nothing to say when the plan carries no reuse and no forced reads", () => {
  const empty = syntheticPlan({ seeded: [], changed: [], verifiedBlobs: 0 });
  assert.equal(buildReReviewEvidenceMd(empty, { priorHeadSha: "b".repeat(40), headSha: "c".repeat(40) }), "");
  assert.equal(buildReReviewEvidenceMd(null, { priorHeadSha: "b".repeat(40), headSha: "c".repeat(40) }), "");
  assert.equal(
    buildReReviewEvidenceMd(syntheticPlan({ degradedReason: "related-code-context-unavailable" }), { priorHeadSha: "b".repeat(40), headSha: "c".repeat(40) }),
    "",
  );
});

test("#1516: hostile path bytes stay inside a fence they cannot close", () => {
  const hostile = syntheticPlan({
    seeded: ['back`tick`path "quoted" name.txt'],
    changed: ["```evil```.txt"],
  });
  const section = buildReReviewEvidenceMd(hostile, { priorHeadSha: "b".repeat(40), headSha: "c".repeat(40) });
  assert.ok(section.includes('back`tick`path "quoted" name.txt'), "the seeded path survives verbatim");
  assert.ok(section.includes("```evil```.txt"), "the changed path survives verbatim");
  const lines = section.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const opener = /^(`{3,})$/.exec(lines[index] ?? "");
    if (!opener) continue;
    const openerLength = opener[1]!.length;
    let closerAt = -1;
    for (let scan = index + 1; scan < lines.length; scan += 1) {
      const candidate = /^(`{3,})$/.exec(lines[scan] ?? "");
      if (candidate && candidate[1]!.length >= openerLength) {
        closerAt = scan;
        break;
      }
    }
    assert.ok(closerAt > index, "each fence opens with a matching closer");
    for (let interior = index + 1; interior < closerAt; interior += 1) {
      const interiorRun = /^(`+)$/.exec(lines[interior] ?? "");
      assert.ok(!interiorRun || interiorRun[1]!.length < openerLength, "no interior run can close the fence early");
    }
    index = closerAt;
  }
});

test("#1516: an oversized section shrinks by dropping list entries, never mid-fence", () => {
  const section = buildReReviewEvidenceMd(
    syntheticPlan({
      seeded: Array.from({ length: 120 }, (_, index) => `very-long-descriptive-path-${index}-padding-padding-padding.txt`),
      seededTruncated: true,
      changed: Array.from({ length: 120 }, (_, index) => `changed-${index}-padding-padding-padding-padding.txt`),
    }),
    { priorHeadSha: "b".repeat(40), headSha: "c".repeat(40) },
  );
  assert.ok(Buffer.byteLength(section, "utf8") <= 4096, "the cap holds exactly");
  assert.match(section, /(truncated|omitted for size)/);
  const lines = section.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const opener = /^(`{3,})$/.exec(lines[index] ?? "");
    if (!opener) continue;
    let closerAt = -1;
    for (let scan = index + 1; scan < lines.length; scan += 1) {
      const candidate = /^(`{3,})$/.exec(lines[scan] ?? "");
      if (candidate && candidate[1]!.length >= opener[1]!.length) {
        closerAt = scan;
        break;
      }
    }
    assert.ok(closerAt > index, "every capped variant still closes its fences");
    index = closerAt;
  }
});

// ---------------------------------------------------------------------------
// renderReReviewEvidenceJson
// ---------------------------------------------------------------------------

test("#1516: the telemetry artifact carries counts and the current-head proof — and no verdict", async () => {
  const repo = evidenceRepo();
  try {
    const plan = await planFor(repo);
    const json = JSON.parse(renderReReviewEvidenceJson(plan, { priorHeadSha: repo.shaB, headSha: repo.shaC, baseSha: repo.shaA }));
    assert.equal(json.schema_version, "1");
    assert.equal(json.prior_head_sha, repo.shaB);
    assert.equal(json.head_sha, repo.shaC);
    assert.equal(json.base_sha, repo.shaA);
    assert.equal(json.enumerated, true);
    assert.equal(json.tree_unchanged, false);
    assert.equal(json.related_context_available, false);
    assert.equal(json.reused, 0);
    assert.equal(json.invalidated, 0);
    assert.equal(json.reusable_candidates, 0);
    assert.ok(json.verified_blobs > 0, "the digest pass still ran and proved its counts");
    assert.equal(json.seeded_truncated, false);
    assert.equal(json.degraded, "related-code-context-unavailable");
    assert.deepEqual(json.forced_fresh.changed, ["README.md"]);
    assert.deepEqual(json.forced_fresh.impact_invalidated, []);
    assert.deepEqual(json.forced_fresh.renamed, []);
    assert.deepEqual(json.forced_fresh.deleted, []);
    assert.equal(json.proof.current_head, repo.shaC);
    assert.match(json.proof.method, /git diff --name-status/);
    // The old verdict is never copied: no verdict-shaped key anywhere.
    const keys: string[] = [];
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) { for (const item of value) walk(item); return; }
      if (value !== null && typeof value === "object") {
        for (const [key, entry] of Object.entries(value)) {
          keys.push(key.toLowerCase());
          walk(entry);
        }
      }
    };
    walk(json);
    for (const key of keys) {
      assert.ok(!/verdict|approve|recommend/.test(key), `no verdict-shaped key: ${key}`);
    }
  } finally { repo.cleanup(); }
});

test("#1516: hostile path bytes survive the telemetry artifact as data", () => {
  const plan = syntheticPlan({
    changed: ['bad "quoted" \\path.txt'],
    renamed: [{ from: "old\tname.txt", to: "new\x1fname.txt" }],
    impactInvalidated: [],
    seeded: [],
    degradedReason: null,
    enumerated: true,
  });
  const json = JSON.parse(renderReReviewEvidenceJson(plan, { priorHeadSha: "b".repeat(40), headSha: "c".repeat(40), baseSha: "a".repeat(40) }));
  assert.deepEqual(json.forced_fresh.changed, ['bad "quoted" \\path.txt']);
  assert.deepEqual(json.forced_fresh.renamed, [{ from: "old\tname.txt", to: "new\x1fname.txt" }]);
  assert.ok(!json.forced_fresh.changed[0].includes("\\\""), "the escape stays inside the JSON encoding, not doubled into the value");
});

