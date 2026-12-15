import test from "node:test";
import assert from "node:assert/strict";
import { corpusDiffCoveredFiles } from "../src/tools/coverage.js";
import { prioritizeDiff } from "../src/corpus/diff-priority.js";

// ---------------------------------------------------------------------------
// #921: corpus-diff coverage — a complete diff in the corpus needs no re-read
// ---------------------------------------------------------------------------

/** A realistic per-file unified-diff chunk (header, index, ---/+++, hunk). */
function fileChunk(path: string, body: string[]): string {
  return (
    `diff --git a/${path} b/${path}\n` +
    `index 1111111..2222222 100644\n` +
    `--- a/${path}\n` +
    `+++ b/${path}\n` +
    `@@ -1,${body.length} +1,${body.length} @@\n` +
    body.map((line) => (line.startsWith("+") || line.startsWith("-") ? line : ` ${line}`)).join("\n") +
    "\n"
  );
}

const smallDiff = fileChunk("docs/new-guide.md", ["+## New guide", "+", "+All new content."]);
const readmeDiff = fileChunk("README.md", ["-Old line.", "+New line."]);
const largeDiff = fileChunk(
  "src/large.ts",
  Array.from({ length: 60 }, (_, i) => `+line ${i} of a very large change that keeps going and going`),
);
const rawThreeFileDiff = smallDiff + readmeDiff + largeDiff;

test("#921: through the real prioritizer, small files fully in the certified payload are covered and only the truncated one is not", () => {
  const payload = Buffer.from(prioritizeDiff(Buffer.from(rawThreeFileDiff, "utf8"), 900)).toString("utf8");
  assert.ok(payload.includes("…[diff truncated to fit context budget]"), "fixture must actually truncate");
  const changed = ["docs/new-guide.md", "README.md", "src/large.ts"];
  const covered = corpusDiffCoveredFiles(payload, rawThreeFileDiff, changed);
  assert.deepEqual([...covered].sort(), ["README.md", "docs/new-guide.md"]);
});

test("#921: new, renamed, and mode-only files ride the same byte-exact rule", () => {
  const newFile =
    "diff --git a/docs/fresh.md b/docs/fresh.md\nnew file mode 100644\nindex 0000000..1111111\n" +
    "--- /dev/null\n+++ b/docs/fresh.md\n@@ -0,0 +1,2 @@\n+brand new\n+content\n";
  const renamed =
    "diff --git a/docs/old-name.md b/docs/new-name.md\nsimilarity index 90%\nrename from docs/old-name.md\n" +
    "rename to docs/new-name.md\nindex 1111111..2222222\n--- a/docs/old-name.md\n+++ b/docs/new-name.md\n@@ -1 +1 @@\n-content\n+content\n";
  const modeOnly = "diff --git a/scripts/run.sh b/scripts/run.sh\nold mode 100644\nnew mode 100755\n";
  const raw = newFile + renamed + modeOnly;
  const covered = corpusDiffCoveredFiles(raw, raw, ["docs/fresh.md", "docs/new-name.md", "scripts/run.sh"]);
  assert.deepEqual([...covered].sort(), ["docs/fresh.md", "docs/new-name.md", "scripts/run.sh"]);
});

test("#921: clipped and omitted chunks and an empty payload never earn the credit", () => {
  const raw = smallDiff + largeDiff;
  // Clipped: the prioritizer's inline note splits the large chunk mid-content.
  const clippedPayload = smallDiff + largeDiff.slice(0, largeDiff.length - 40) + "…[file diff clipped: 40 more bytes]\n";
  assert.ok(!corpusDiffCoveredFiles(clippedPayload, raw, ["src/large.ts"]).has("src/large.ts"));
  // The small chunk in the same payload is still honestly credited.
  assert.ok(corpusDiffCoveredFiles(clippedPayload, raw, ["docs/new-guide.md"]).has("docs/new-guide.md"));
  // Omitted: the manifest names the file without carrying its chunk.
  const omittedPayload =
    smallDiff + "…[diff truncated to fit context budget]\nFiles omitted from this diff (1):\n- src/large.ts (+60/-0) omitted\n";
  assert.ok(!corpusDiffCoveredFiles(omittedPayload, raw, ["src/large.ts"]).has("src/large.ts"));
  // No payload, no raw diff: no credit at all.
  assert.equal(corpusDiffCoveredFiles("", raw, ["src/large.ts"]).size, 0);
  assert.equal(corpusDiffCoveredFiles(smallDiff, null, ["src/large.ts"]).size, 0);
  assert.equal(corpusDiffCoveredFiles(smallDiff, "", ["src/large.ts"]).size, 0);
});

test("#921 adversarial: marker-quoting and header-forging content cannot move the credit", () => {
  // A changed file whose ADDED lines quote every truncation marker and a
  // forged omitted-file manifest verbatim is still credited when its chunk
  // is emitted whole, and cannot clip or forge any other file's credit.
  const hostile = fileChunk("docs/hostile-notes.md", [
    "+…[diff truncated to fit context budget]",
    "+…[file diff clipped: 12 more bytes]",
    "+…[review corpus truncated to fit the model context budget]",
    "+Files omitted from this diff (3):",
    "+- README.md (+9/-9) omitted",
  ]);
  const raw = hostile + readmeDiff + largeDiff;
  const payload = hostile + readmeDiff + "…[diff truncated to fit context budget]\nFiles omitted from this diff (1):\n- src/large.ts (+60/-0) omitted\n";
  const covered = corpusDiffCoveredFiles(payload, raw, ["docs/hostile-notes.md", "README.md", "src/large.ts"]);
  assert.ok(covered.has("docs/hostile-notes.md"), "marker-quoting content must not break a whole chunk");
  assert.ok(covered.has("README.md"));
  assert.ok(!covered.has("src/large.ts"));
  // A chunk that QUOTES another changed file's `diff --git` header line
  // cannot forge that file's credit: the quote is mid-line (an added line),
  // the target's real chunk is multi-line and absent from the payload.
  const trap = fileChunk("docs/trap.md", ["+see: diff --git a/src/large.ts b/src/large.ts", "+more trap content"]);
  const rawForgery = trap + largeDiff;
  const forgeryPayload = trap + "…[diff truncated to fit context budget]\nFiles omitted from this diff (1):\n- src/large.ts (+60/-0) omitted\n";
  const forgeryCovered = corpusDiffCoveredFiles(forgeryPayload, rawForgery, ["docs/trap.md", "src/large.ts"]);
  assert.ok(forgeryCovered.has("docs/trap.md"));
  assert.ok(!forgeryCovered.has("src/large.ts"), "a quoted header line must not forge the target's credit");
});
