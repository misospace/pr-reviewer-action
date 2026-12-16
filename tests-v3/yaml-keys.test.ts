import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHECK = ["scripts/check-yaml-keys.mjs"];

function runCheck(args: string[] = []): ReturnType<typeof spawnSync> {
  return spawnSync(process.execPath, [...CHECK, ...args], { encoding: "utf8" });
}

test("duplicate YAML keys fail the check at top level and nested depth", () => {
  const dir = mkdtempSync(join(tmpdir(), "yaml-keys-"));
  try {
    const top = join(dir, "top.yaml");
    writeFileSync(top, "name: one\nname: two\n", "utf8");
    const nested = join(dir, "nested.yml");
    writeFileSync(nested, "jobs:\n  review:\n    timeout-minutes: 5\n    timeout-minutes: 10\n", "utf8");
    for (const file of [top, nested]) {
      const result = runCheck([file]);
      assert.notEqual(result.status, 0, `${file} must fail on duplicate keys`);
      assert.match(String(result.stderr), /Map keys must be unique/);
      assert.ok(String(result.stderr).includes(file));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("valid YAML passes the duplicate-key check", () => {
  const dir = mkdtempSync(join(tmpdir(), "yaml-keys-"));
  try {
    const valid = join(dir, "valid.yaml");
    writeFileSync(valid, "name: one\njobs:\n  review:\n    steps:\n      - run: echo ok\n", "utf8");
    const result = runCheck([valid]);
    assert.equal(result.status, 0, String(result.stderr));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("all repository manifests, workflows and examples pass the duplicate-key check", () => {
  const result = runCheck();
  assert.equal(result.status, 0, String(result.stderr));
});

test("static CI runs the Node duplicate-key check without yamllint", () => {
  const text = readFileSync(".github/workflows/ci.yaml", "utf8");
  assert.match(text, /node scripts\/check-yaml-keys\.mjs/);
  assert.ok(!text.includes("yamllint -d"));
});
