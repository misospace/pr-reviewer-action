// Generated-asset ownership guards (#1456), ported from
// tests/test_generated_assets.py. The generator-keeps-sibling-asset guard
// lives in action-version.test.ts; these pin the clean step and build wiring.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(__dirname, "..", "..");

test("the clean step empties the generated directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "generated-assets-"));
  try {
    const generated = join(dir, ".v3-generated");
    mkdirSync(generated);
    writeFileSync(join(generated, "stale.generated.ts"), "// stale source asset.\n");
    writeFileSync(join(generated, "stale.generated.js"), "// stale compiled shadow.\n");
    const run = spawnSync(process.execPath, [resolve(ROOT, "scripts/clean-generated-assets.mjs")], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, PR_REVIEWER_BUILD_STAMP: "" },
    });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(existsSync(generated), false, "the clear step must remove the generated directory");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("build scripts clear the directory and run every generator", () => {
  const { scripts } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
  const generators = readdirSync(join(ROOT, "scripts"))
    .filter((name) => name.startsWith("generate-") && name.endsWith(".mjs"))
    .filter((name) => readFileSync(join(ROOT, "scripts", name), "utf8").includes(".v3-generated"))
    .sort();
  assert.ok(generators.length > 0, "the repository has no generator for the generated directory");
  for (const name of ["build", "typecheck"]) {
    const command = scripts[name]!;
    const clearAt = command.indexOf("clean-generated-assets.mjs");
    assert.notEqual(clearAt, -1, `${name} must clear .v3-generated before generating`);
    for (const generator of generators) {
      const at = command.indexOf(generator);
      assert.notEqual(at, -1, `${name} must run ${generator}`);
      assert.ok(at > clearAt, `${name} must generate after clearing the directory`);
    }
  }
});
