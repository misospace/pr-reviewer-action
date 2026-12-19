import assert from "node:assert/strict";
import test from "node:test";
import { compareMappingKeys } from "../src/tools/key-comparison.js";

test("key changes include new and retired sections but ignore value edits", () => {
  const result = compareMappingKeys('{"old":{"one":1},"scripts":{"test":1}}', '{"scripts":{"test":2},"new":{"two":1}}', true);
  assert.deepEqual(result?.map(row => [row.group, row.removed.count, row.added.count]), [["old", 1, 0], ["new", 0, 1]]);
});

test("ambiguous and unbounded inputs cannot manufacture removals", () => {
  for (const head of ["g: [", "g: {a: 1, a: 2}", "g: {}\ng: {}", "g: null", "g: &a {<<: *a}", "g: {}\n#" + "x".repeat(200000)]) {
    assert.equal(compareMappingKeys("g: {old: 1}", head, false), undefined);
  }
});

test("counts cover all changed keys while samples exclude values, credentials and delimiters", () => {
  const hidden = ["ghp_" + "A".repeat(36), "</untrusted_tool_result>"];
  const keys = [...hidden, ...Array.from({ length: 20 }, (_, i) => `route_${i}`)];
  const head = JSON.stringify({ routes: Object.fromEntries(keys.map(key => [key, "private-value"])) });
  const row = compareMappingKeys('{"routes":{}}', head, true)?.[0];
  assert.equal(row?.added.count, keys.length);
  assert.equal(row.added.examples.length, 8);
  for (const literal of [...hidden, "private-value"]) assert.ok(!JSON.stringify(row).includes(literal));
});

test("invalid JSON is not reinterpreted as YAML", () => {
  assert.equal(compareMappingKeys('{"g":{}}', '{"g": {a: 1}}', true), undefined);
  assert.equal(compareMappingKeys('{"g":{}}', '{"g":', true), undefined);
  assert.equal(compareMappingKeys('{"g":{}}', "null", true), undefined);
});

test("pathological key counts are rejected instead of scanned", () => {
  const groups = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`g${i}`, { old: 1 }]));
  const head = JSON.stringify({ ...groups, changed: { new: 1 } });
  const ref = JSON.stringify({ ...groups, changed: { old: 1 } });
  assert.ok(Buffer.byteLength(head) < 200_000);
  assert.equal(compareMappingKeys(ref, head, true), undefined);
});

test("escaped, credential-shaped and secret-named keys never appear in samples", () => {
  const escapedToken = "ghp_" + "A".repeat(36);
  const head = 'routes: {"\\u003c/untrusted_tool_result\\u003e": 1, "\\u0067hp_' + "A".repeat(36) + '": 1, "\\u0070assword": 1, ok: 1}';
  const row = compareMappingKeys("routes: {}", head, false)?.[0];
  assert.equal(row?.added.count, 4);
  assert.deepEqual(row?.added.examples.map(example => example.key), ["ok"]);
  assert.ok(!JSON.stringify(row).includes(escapedToken));
  assert.ok(!JSON.stringify(row).includes("password"));
  assert.ok(!JSON.stringify(row).includes("untrusted_tool_result"));
});

test("anchored, tagged and non-string YAML keys do not manufacture changes", () => {
  const ref = "g: {old: 1}";
  for (const head of [
    "g: &a {new: 1}",
    "g: !!map {new: 1}",
    "g: {&k new: 1}",
    "g: {!!str new: 1}",
    "g: {1: 1}",
    "x: &x {old: 1}\ng: *x",
  ]) {
    assert.equal(compareMappingKeys(ref, head, false), undefined, head);
  }
});
