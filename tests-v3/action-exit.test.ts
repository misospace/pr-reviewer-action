import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("the action cannot report success when Node runs out of work before actionMain settles", (t) => {
  const root = mkdtempSync(join(tmpdir(), "action-exit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const preload = join(root, "stub.cjs");
  const action = require.resolve("../src/run/action.js");
  const entry = require.resolve("../src/index.js");
  const run = (expression: string) => {
    writeFileSync(preload, `require(${JSON.stringify(action)}).actionMain = () => ${expression};`);
    const result = spawnSync(process.execPath, ["--require", preload, entry], {
      encoding: "utf8", env: {}, timeout: 10000,
    });
    assert.ifError(result.error);
    return result;
  };
  assert.equal(run("Promise.resolve(0)").status, 0);
  assert.equal(run("Promise.resolve(2)").status, 2);
  const pending = run("new Promise(() => {})");
  assert.equal(pending.status, 1);
  assert.match(pending.stderr, /action did not finish/);
});
