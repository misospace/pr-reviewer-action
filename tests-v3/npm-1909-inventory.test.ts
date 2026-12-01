import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { inventoryNpmSnapshots } from "../src/classification/npm-inventory.js";

const fixture = (name: string) => readFileSync(`tests/fixtures/npm-pr1909/${name}`, "utf8");

test("#1909 exact snapshots identify Astro without pairing removed packages", () => {
  const result = inventoryNpmSnapshots({
    baseLockfile: fixture("base-lock.json"), headLockfile: fixture("head-lock.json"),
    baseManifest: fixture("base-manifest.json"), headManifest: fixture("head-manifest.json"),
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.directUpdates, [{ name: "astro", from: "7.4.13", to: "7.4.14" }]);
  assert.ok(result.removed.some((item) => item.name === "rolldown" && item.version === "1.2.19"));
  assert.ok(result.retained.some((item) => item.name === "rolldown" && item.version === "1.3.4"));
});
