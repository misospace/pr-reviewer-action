/** Synthetic, provider-free tests for the immutable diff/manifest seam.
 * Each case builds a real local git repo under tmp (global/system git config
 * neutralized via the acquisition gitEnv, identity from env), then reads the
 * snapshot through object-DB-only commands.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "../src/acquisition/git-env.js";
import { MAX_SNAPSHOT_DIFF_BYTES, MAX_SNAPSHOT_TEXT_BLOB_BYTES, readFileDiff, readFileDiffWindow, readReviewSnapshot, readSnapshotTextBlob, ReviewSnapshotError, utf8SequenceStart, type SnapshotFile } from "../src/acquisition/review-snapshot.js";

const FIXTURE_IDENTITY = {
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
} as const;

function gitIn(dir: string, args: string[], input?: string): string {
  return execFileSync("git", args, {
    cwd: dir,
    env: { ...gitEnv(), ...FIXTURE_IDENTITY },
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    ...(input !== undefined ? { input } : {}),
  }) as string;
}

async function initRepo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "snap-repo-"));
  gitIn(root, ["init", "-q", "-b", "main", "."]);
  return root;
}

/** Commit `entries` (content null deletes the path) and return the SHA. */
async function commit(dir: string, entries: Array<[string, string | Buffer | null]>, message: string, extraArgs: readonly string[] = []): Promise<string> {
  for (const [name, content] of entries) {
    if (content === null) await rm(join(dir, name));
    else await writeFile(join(dir, name), content);
  }
  gitIn(dir, ["add", "-A"]);
  gitIn(dir, ["commit", ...extraArgs, "-qm", message]);
  return gitIn(dir, ["rev-parse", "HEAD"]).trim();
}

function byName(files: readonly SnapshotFile[], filename: string): SnapshotFile {
  const found = files.find((file) => file.filename === filename);
  assert.ok(found, `manifest entry for ${filename}`);
  return found;
}

test("snapshot: merge base resolves to base; M/A/D/R manifest with counts", async () => {
  const dir = await initRepo();
  const base = await commit(dir, [["a.txt", "one\n"], ["del.txt", "gone\n"], ["keep.txt", "same\n"]], "base");
  gitIn(dir, ["mv", "keep.txt", "moved.txt"]);
  const head = await commit(dir, [["a.txt", "two\n"], ["del.txt", null], ["new.txt", "fresh\n"]], "head");

  const snap = await readReviewSnapshot({ workspacePath: dir, baseSha: base, headSha: head });
  assert.equal(snap.mergeBaseSha, base);
  assert.ok(snap.diff.available, "diff available");
  assert.match(snap.diff.value, /\+two/);
  assert.match(snap.diff.value, /-gone/);
  assert.ok(snap.files.available, "manifest available");
  assert.equal(byName(snap.files.value, "a.txt").status, "modified");
  assert.deepEqual(
    { additions: byName(snap.files.value, "a.txt").additions, deletions: byName(snap.files.value, "a.txt").deletions },
    { additions: 1, deletions: 1 },
  );
  assert.equal(byName(snap.files.value, "new.txt").status, "added");
  assert.equal(byName(snap.files.value, "del.txt").status, "deleted");
  assert.equal(byName(snap.files.value, "moved.txt").status, "renamed");
  assert.equal(byName(snap.files.value, "moved.txt").previousFilename, "keep.txt");
});

test("snapshot: supplied merge base validated — accepted on match, refused on mismatch", async () => {
  const dir = await initRepo();
  const base = await commit(dir, [["a.txt", "one\n"]], "base");
  const head = await commit(dir, [["a.txt", "two\n"]], "head");

  const ok = await readReviewSnapshot({ workspacePath: dir, baseSha: base, headSha: head, mergeBaseSha: base });
  assert.equal(ok.mergeBaseSha, base);
  await assert.rejects(
    readReviewSnapshot({ workspacePath: dir, baseSha: base, headSha: head, mergeBaseSha: head }),
    (error: unknown) => error instanceof ReviewSnapshotError && error.code === "merge_base_mismatch",
  );
});

test("snapshot: confirmed empty is available-empty, distinct from unavailable", async () => {
  const dir = await initRepo();
  const base = await commit(dir, [["a.txt", "one\n"]], "base");
  const head = await commit(dir, [], "empty commit", ["--allow-empty"]);

  const snap = await readReviewSnapshot({ workspacePath: dir, baseSha: base, headSha: head });
  assert.equal(snap.mergeBaseSha, base);
  assert.deepEqual(snap.diff, { available: true, value: "" });
  assert.deepEqual(snap.files, { available: true, value: [] });
});

test("snapshot: unrelated histories fail closed", async () => {
  const dir = await initRepo();
  const base = await commit(dir, [["a.txt", "one\n"]], "base");
  gitIn(dir, ["checkout", "-q", "--orphan", "fresh"]);
  const head = await commit(dir, [["z.txt", "unrelated\n"]], "orphan head");

  await assert.rejects(
    readReviewSnapshot({ workspacePath: dir, baseSha: base, headSha: head }),
    (error: unknown) => error instanceof ReviewSnapshotError && error.code === "merge_base_unrelated",
  );
});

test("snapshot: ambiguous merge base refused even when a candidate is supplied", async () => {
  const dir = await initRepo();
  const treeOf = (name: string, content: string): string => {
    const blob = gitIn(dir, ["hash-object", "-w", "--stdin"], content).trim();
    return gitIn(dir, ["mktree"], `100644 blob ${blob}\t${name}\n`).trim();
  };
  const commitTree = (tree: string, message: string, parents: readonly string[]): string =>
    gitIn(dir, ["commit-tree", tree, ...parents.flatMap((parent) => ["-p", parent]), "-m", message]).trim();

  const empty = gitIn(dir, ["hash-object", "-t", "tree", "/dev/null"]).trim();
  const a = commitTree(empty, "A", []);
  const b = commitTree(treeOf("b.txt", "b\n"), "B", [a]);
  const c = commitTree(treeOf("c.txt", "c\n"), "C", [a]);
  const m1 = commitTree(treeOf("b.txt", "b\n"), "M1", [b, c]);
  const m2 = commitTree(treeOf("c.txt", "c\n"), "M2", [c, b]);
  assert.equal(gitIn(dir, ["merge-base", "--all", m1, m2]).trim().split("\n").length, 2, "fixture really has two merge bases");

  await assert.rejects(
    readReviewSnapshot({ workspacePath: dir, baseSha: m1, headSha: m2 }),
    (error: unknown) => error instanceof ReviewSnapshotError && error.code === "merge_base_ambiguous",
  );
  await assert.rejects(
    readReviewSnapshot({ workspacePath: dir, baseSha: m1, headSha: m2, mergeBaseSha: b }),
    (error: unknown) => error instanceof ReviewSnapshotError && error.code === "merge_base_ambiguous",
  );
});

test("snapshot: exact-SHA inputs only; malformed supplied merge base refused", async () => {
  const dir = await initRepo();
  const base = await commit(dir, [["a.txt", "one\n"]], "base");
  const head = await commit(dir, [["a.txt", "two\n"]], "head");

  for (const bad of ["", "HEAD", "a".repeat(7), "z".repeat(40), `${"a".repeat(39)}z`]) {
    await assert.rejects(
      readReviewSnapshot({ workspacePath: dir, baseSha: bad, headSha: head }),
      (error: unknown) => error instanceof ReviewSnapshotError && error.code === "invalid_sha",
      `baseSha ${JSON.stringify(bad)} refused`,
    );
  }
  await assert.rejects(
    readReviewSnapshot({ workspacePath: dir, baseSha: base, headSha: head, mergeBaseSha: "deadbeef" }),
    (error: unknown) => error instanceof ReviewSnapshotError && error.code === "invalid_sha",
  );
});

test("snapshot: commits absent from the local repository fail closed", async () => {
  const dir = await initRepo();
  const base = await commit(dir, [["a.txt", "one\n"]], "base");
  const absent = "f".repeat(40);

  await assert.rejects(
    readReviewSnapshot({ workspacePath: dir, baseSha: base, headSha: absent }),
    (error: unknown) => error instanceof ReviewSnapshotError && error.code === "commit_not_found",
  );
  // A supplied SHA that is not an object here is refused even when it would
  // never be compared.
  await assert.rejects(
    readReviewSnapshot({ workspacePath: dir, baseSha: base, headSha: base, mergeBaseSha: absent }),
    (error: unknown) => error instanceof ReviewSnapshotError && error.code === "commit_not_found",
  );
});

test("snapshot: committed range is immune to a dirty working tree", async () => {
  const dir = await initRepo();
  const base = await commit(dir, [["a.txt", "one\n"]], "base");
  const head = await commit(dir, [["a.txt", "two\n"]], "head");

  const clean = await readReviewSnapshot({ workspacePath: dir, baseSha: base, headSha: head });
  await writeFile(join(dir, "a.txt"), "uncommitted mutation\n");
  await writeFile(join(dir, "untracked.txt"), "untracked payload\n".repeat(3));
  const dirty = await readReviewSnapshot({ workspacePath: dir, baseSha: base, headSha: head });

  assert.deepEqual(dirty, clean);
  assert.ok(clean.diff.available && !clean.diff.value.includes("uncommitted"));
});

test("snapshot: replacement objects do not change the reviewed commit", async (t) => {
  const dir = await initRepo();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const base = await commit(dir, [["a.txt", "one\n"]], "base");
  const head = await commit(dir, [["a.txt", "two\n"]], "head");
  const replacement = await commit(dir, [["a.txt", "three\n"]], "replacement");
  const request = { workspacePath: dir, baseSha: base, headSha: head };
  const expected = await readReviewSnapshot(request);
  gitIn(dir, ["replace", head, replacement]);
  assert.deepEqual(await readReviewSnapshot(request), expected);
});

test("snapshot: an annotated tag object SHA is not a commit SHA", async (t) => {
  const dir = await initRepo();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const base = await commit(dir, [["a.txt", "one\n"]], "base");
  gitIn(dir, ["tag", "-a", "fixture", "-m", "fixture"]);
  const headSha = gitIn(dir, ["rev-parse", "refs/tags/fixture"]).trim();
  await assert.rejects(
    readReviewSnapshot({ workspacePath: dir, baseSha: base, headSha }),
    (error: unknown) => error instanceof ReviewSnapshotError && error.code === "commit_not_found",
  );
});

test("snapshot: over-bound diff reports too_large while the manifest stays available", async () => {
  const dir = await initRepo();
  const base = await commit(dir, [["big.txt", "seed\n"]], "base");
  const head = await commit(dir, [["big.txt", "x\n".repeat(MAX_SNAPSHOT_DIFF_BYTES / 2 + 8)]], "huge");

  const snap = await readReviewSnapshot({ workspacePath: dir, baseSha: base, headSha: head });
  assert.deepEqual(snap.diff, { available: false, reason: "too_large" });
  assert.ok(snap.files.available, "manifest survives an over-bound diff");
  assert.equal(byName(snap.files.value, "big.txt").status, "modified");
});

test("snapshot: binary files carry null line counts", async () => {
  const dir = await initRepo();
  const base = await commit(dir, [["blob.bin", Buffer.from([1, 2, 3])]], "base");
  const head = await commit(dir, [["blob.bin", Buffer.from([0, 0, 255, 7, 0, 0, 0, 1, 0, 2, 0, 3, 0, 0, 0, 0])]], "binary head");

  const snap = await readReviewSnapshot({ workspacePath: dir, baseSha: base, headSha: head });
  assert.ok(snap.files.available);
  const entry = byName(snap.files.value, "blob.bin");
  assert.equal(entry.status, "modified");
  assert.equal(entry.additions, null);
  assert.equal(entry.deletions, null);
});

test("snapshot: repo-local textconv/external-diff config never executes", async () => {
  const dir = await initRepo();
  const tools = await mkdtemp(join(tmpdir(), "snap-tools-"));
  const markerTextconv = join(tools, "marker-textconv");
  const markerExt = join(tools, "marker-ext");
  const scriptTextconv = join(tools, "textconv.sh");
  const scriptExt = join(tools, "extdiff.sh");
  await writeFile(scriptTextconv, `#!/bin/sh\n: > "${markerTextconv}"\ncat "$1" 2>/dev/null\n`);
  await writeFile(scriptExt, `#!/bin/sh\n: > "${markerExt}"\nexit 0\n`);
  await chmod(scriptTextconv, 0o755);
  await chmod(scriptExt, 0o755);

  await commit(dir, [[".gitattributes", "*.txt diff=txt\n"], ["a.txt", "one\n"]], "base");
  const head = await commit(dir, [["a.txt", "two\n"]], "head");
  const base = gitIn(dir, ["rev-parse", "HEAD~1"]).trim();
  gitIn(dir, ["config", "diff.txt.textconv", scriptTextconv]);
  gitIn(dir, ["config", "diff.external", scriptExt]);

  const snap = await readReviewSnapshot({ workspacePath: dir, baseSha: base, headSha: head });
  assert.ok(snap.diff.available, "diff still readable with filters disabled");
  assert.match(snap.diff.value, /\+two/);
  await assert.rejects(lstat(markerTextconv), "textconv driver must not run");
  await assert.rejects(lstat(markerExt), "external diff driver must not run");
});

// ---------------------------------------------------------------------------
// #1994 large-snapshot recovery: the bounded per-file diff seam.
// ---------------------------------------------------------------------------

test("readFileDiff: one file's patch over the verified range, other files absent", async () => {
  const dir = await initRepo();
  const base = await commit(dir, [["a.txt", "one\n"], ["b.txt", "keep\n"]], "base");
  const head = await commit(dir, [["a.txt", "two\n"], ["c.txt", "fresh\n"]], "head");
  const ev = await readFileDiff(dir, base, head, "a.txt");
  assert.ok(ev.available, "per-file diff available");
  if (!ev.available) return;
  assert.match(ev.value, /-one/);
  assert.match(ev.value, /\+two/);
  assert.ok(!ev.value.includes("b.txt"), "the per-file diff carries only the requested path");
  assert.ok(!ev.value.includes("c.txt"), "added files outside the path do not ride along");
});

test("readFileDiff: a deleted file serves its base-side content (deletion evidence)", async () => {
  const dir = await initRepo();
  const base = await commit(dir, [["gone.txt", "farewell\n"]], "base");
  const head = await commit(dir, [["gone.txt", null]], "head");
  const ev = await readFileDiff(dir, base, head, "gone.txt");
  assert.ok(ev.available, "deletion diff available");
  if (!ev.available) return;
  assert.match(ev.value, /-farewell/, "the base-side line is visible as a removal");
});

test("readFileDiff: an unchanged path is confirmed-empty, distinct from unavailable", async () => {
  const dir = await initRepo();
  const base = await commit(dir, [["a.txt", "one\n"]], "base");
  const head = await commit(dir, [["a.txt", "one\n"], ["b.txt", "new\n"]], "head");
  const ev = await readFileDiff(dir, base, head, "a.txt");
  assert.deepEqual(ev, { available: true, value: "" }, "empty available diff proves no change for the path");
});

test("readFileDiff: over the per-file bound reports too_large, never a truncated patch", async () => {
  const dir = await initRepo();
  const base = await commit(dir, [["big.txt", "x\n".repeat(500)]], "base");
  const head = await commit(dir, [["big.txt", "y\n".repeat(500)]], "head");
  const ev = await readFileDiff(dir, base, head, "big.txt", { maxBytes: 64 });
  assert.deepEqual(ev, { available: false, reason: "too_large" });
});

test("readFileDiff: dash-prefixed and traversal paths are refused before git runs", async () => {
  const dir = await initRepo();
  const base = await commit(dir, [["a.txt", "one\n"]], "base");
  const head = await commit(dir, [["a.txt", "two\n"]], "head");
  for (const bad of ["-rf", "--output=/tmp/x", "../escape", "a/../../escape"]) {
    const ev = await readFileDiff(dir, base, head, bad);
    assert.deepEqual(ev, { available: false, reason: "read_failed" }, `path ${bad} refused`);
  }
});

// ---------------------------------------------------------------------------
// #1994 review correction: the windowed per-file diff read serves continuation
// paging past the per-file excerpt bound; over the window bound it reports the
// known lower bound plus the bound — never an estimated size.
// ---------------------------------------------------------------------------

test("readFileDiffWindow: complete capture reports the exact total, no lower bound", async () => {
  const dir = await initRepo();
  const base = await commit(dir, [["a.txt", "x\n".repeat(1000)]], "base");
  const head = await commit(dir, [["a.txt", "y\n".repeat(1000)]], "head");
  const full = await readFileDiffWindow(dir, base, head, "a.txt");
  assert.ok(full.ok, "windowed read available");
  if (!full.ok) return;
  assert.equal(full.captureTruncated, false);
  assert.equal(full.exactTotalBytes, full.captured.length);
  assert.equal(full.lowerBoundBytes, null, "a complete capture carries no lower bound");
});

test("readFileDiffWindow: a truncated capture reports lower bound + bound, never an estimate", async () => {
  const dir = await initRepo();
  const base = await commit(dir, [["a.txt", "x\n".repeat(1000)]], "base");
  const head = await commit(dir, [["a.txt", "y\n".repeat(1000)]], "head");
  const win = await readFileDiffWindow(dir, base, head, "a.txt", { windowBytes: 64 });
  assert.ok(win.ok, "the truncated prefix is returned, not refused");
  if (!win.ok) return;
  assert.equal(win.captureTruncated, true);
  assert.equal(win.captured.length, 64, "the capture stops exactly at the window bound");
  assert.equal(win.lowerBoundBytes, 65, "the known lower bound is bound+1");
  assert.equal(win.exactTotalBytes, null, "the exact total stays unknown — never estimated");
});

test("readFileDiffWindow: invalid paths are refused before git runs", async () => {
  const dir = await initRepo();
  const base = await commit(dir, [["a.txt", "one\n"]], "base");
  const head = await commit(dir, [["a.txt", "two\n"]], "head");
  for (const bad of ["-rf", "../escape", "a/../../escape"]) {
    const res = await readFileDiffWindow(dir, base, head, bad);
    assert.deepEqual(res, { ok: false, reason: "invalid_path" }, `path ${bad} refused`);
  }
});

test("snapshot source reads refuse binary, oversized and nonregular files", async () => {
  const dir = await initRepo();
  try {
    const head = await commit(dir, [
      ["binary.txt", Buffer.from([0, 1, 2])],
      ["large.txt", Buffer.alloc(MAX_SNAPSHOT_TEXT_BLOB_BYTES + 1, 97)],
    ], "source boundaries");
    assert.deepEqual(await readSnapshotTextBlob(dir, head, "binary.txt", {}), { ok: false, reason: "not_text" });
    assert.deepEqual(await readSnapshotTextBlob(dir, head, "large.txt", {}), { ok: false, reason: "too_large" });
    await symlink("binary.txt", join(dir, "link.txt"));
    const withLink = await commit(dir, [], "link");
    assert.deepEqual(await readSnapshotTextBlob(dir, withLink, "link.txt", {}), { ok: false, reason: "unavailable" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("utf8SequenceStart snaps continuation offsets back to the leading byte", () => {
  // a@0, é@1-2 (2 bytes), €@3-5 (3 bytes), b@6
  const buf = Buffer.from("aé€b", "utf8");
  assert.equal(utf8SequenceStart(buf, 2), 1, "mid-sequence snaps back to the lead byte");
  assert.equal(utf8SequenceStart(buf, 5), 3, "mid-sequence snaps back across a 3-byte lead-in");
  assert.equal(utf8SequenceStart(buf, 3), 3, "a lead byte is already a boundary");
  assert.equal(utf8SequenceStart(buf, 0), 0);
  assert.equal(utf8SequenceStart(buf, 99), buf.length, "past the end clamps to the end");
});
