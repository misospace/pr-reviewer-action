import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readNpmSnapshots } from "../src/context/npm-snapshots.js";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { env: GIT_ENV }).toString("utf8").trim();
}

function initRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "npm-snapshot-test-"));
  execFileSync("git", ["-c", "init.defaultBranch=main", "init", "-q", root], { env: GIT_ENV });
  return root;
}

function write(root: string, path: string, contents: string): void {
  const target = join(root, path);
  mkdirSync(join(target, ".."), { recursive: true });
  writeFileSync(target, contents);
}

function commit(root: string, message: string): string {
  git(root, "add", "-A");
  git(root, "-c", "commit.gpgsign=false", "commit", "-q", "-m", message);
  return git(root, "rev-parse", "HEAD");
}

function snapshot(root: string, baseSha: string, headSha: string, paths = ["package.json", "package-lock.json"]) {
  return readNpmSnapshots({ workspace: root, baseSha, headSha, paths });
}

test("reads requested manifests at the exact merge base and head without relying on the worktree", async () => {
  const root = initRepo();
  write(root, "package.json", '{"version":"base"}\n');
  write(root, "package-lock.json", '{"lockfileVersion":3,"name":"base"}\n');
  const ancestor = commit(root, "ancestor");

  git(root, "checkout", "-q", "-b", "base-side");
  write(root, "package.json", '{"version":"base-side"}\n');
  const baseSha = commit(root, "base side");

  git(root, "checkout", "-q", "-");
  write(root, "package.json", '{"version":"head"}\n');
  write(root, "package-lock.json", '{"lockfileVersion":3,"name":"head"}\n');
  const headSha = commit(root, "head side");
  write(root, "package.json", "dirty worktree must be ignored\n");

  const result = await snapshot(root, baseSha, headSha);
  assert.equal(result.status, "available");
  if (result.status !== "available") return;
  assert.equal(result.mergeBaseSha, ancestor);
  assert.equal(Buffer.from(result.snapshots["package.json"]!.mergeBase).toString(), '{"version":"base"}\n');
  assert.equal(Buffer.from(result.snapshots["package.json"]!.head).toString(), '{"version":"head"}\n');
  assert.equal(Buffer.from(result.snapshots["package-lock.json"]!.head).toString(), '{"lockfileVersion":3,"name":"head"}\n');
});

test("repository replace refs and hostile local config cannot alter snapshot reads", async () => {
  const root = initRepo();
  write(root, "package.json", '{"version":"original"}\n');
  const baseSha = commit(root, "base");
  write(root, "package.json", '{"version":"head"}\n');
  const headSha = commit(root, "head");
  write(root, "package.json", '{"version":"replacement"}\n');
  const replacementSha = commit(root, "replacement");
  git(root, "update-ref", `refs/replace/${headSha}`, replacementSha);
  git(root, "config", "core.fsmonitor", "touch /tmp/npm-snapshot-fsmonitor-ran");

  const result = await snapshot(root, baseSha, headSha, ["package.json"]);
  assert.equal(result.status, "available");
  if (result.status === "available") {
    assert.equal(Buffer.from(result.snapshots["package.json"]!.head).toString(), '{"version":"head"}\n');
  }
});

test("unknown commit SHAs yield unavailable rather than an empty snapshot", async () => {
  const root = initRepo();
  write(root, "package.json", "{}\n");
  const headSha = commit(root, "head");
  const result = await snapshot(root, "0".repeat(headSha.length), headSha, ["package.json"]);
  assert.equal(result.status, "unavailable");
});

test("unrelated histories without a merge base yield unavailable", async () => {
  const root = initRepo();
  write(root, "package.json", "{}\n");
  const first = commit(root, "first root");
  git(root, "checkout", "--orphan", "unrelated");
  git(root, "rm", "-rf", ".");
  write(root, "package.json", "{}\n");
  const second = commit(root, "unrelated root");
  assert.notEqual(first, second);
  assert.equal((await snapshot(root, first, second, ["package.json"])).status, "unavailable");
});

test("a tracked symlink is unsupported, not returned as link-target text", async () => {
  const root = initRepo();
  write(root, "package.json", "{}\n");
  const baseSha = commit(root, "base");
  try {
    symlinkSync("package.json", join(root, "package-lock.json"));
  } catch {
    return;
  }
  const headSha = commit(root, "head symlink");
  assert.equal((await snapshot(root, baseSha, headSha, ["package-lock.json"])).status, "unavailable");
});

test("oversized blobs and unsafe paths are unavailable", async () => {
  const root = initRepo();
  write(root, "package.json", "123456789\n");
  const baseSha = commit(root, "base");
  write(root, "package.json", "1234567890\n");
  const headSha = commit(root, "head");
  assert.equal((await readNpmSnapshots({
    workspace: root,
    baseSha,
    headSha,
    paths: ["package.json"],
    maxBlobBytes: 8,
  })).status, "unavailable");
  assert.equal((await snapshot(root, baseSha, headSha, ["../package.json"])).status, "unavailable");
});

test("a requested file absent from either revision is unavailable rather than empty", async () => {
  const root = initRepo();
  write(root, "package.json", "{}\n");
  const baseSha = commit(root, "base");
  git(root, "rm", "package.json");
  const headSha = commit(root, "remove manifest");
  assert.equal((await snapshot(root, baseSha, headSha, ["package.json"])).status, "unavailable");
});
