import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import {
  ALLOWED_COMMANDS, UNTRACKED_PATH_ERROR, allowlistedHost, buildTrackedIndex, encodeEndpointSegment, executeToolRequest, findFiles, ghApi, gitBlame, gitGrep,
  listTree, readFile, resolveWorkspacePath, runCommand, validateEndpoint,
  webFetch, webSearch, type NetworkResponse, type ToolContext,
} from "../src/tools/executors.js";
import { USER_AGENT } from "../src/platform/user-agent.js";
import { GitHubAdapter } from "../src/platform/github.js";
import { ForgejoAdapter } from "../src/platform/forgejo.js";
import { REDACTED_SOURCE } from "../src/context/redact.js";
import { pyDumpsSorted } from "../src/model/conversation.js";
import { gitEnv } from "../src/acquisition/git-env.js";

function fixture(fn: (root: string, outside: string) => Promise<void> | void): Promise<void> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "tools-test-")), root = path.join(base, "x"), outside = path.join(base, "xy");
  fs.mkdirSync(root); fs.mkdirSync(outside);
  try { return Promise.resolve(fn(root, outside)).finally(() => fs.rmSync(base, { recursive: true, force: true })); }
  catch (e) { fs.rmSync(base, { recursive: true, force: true }); throw e; }
}
const deps = () => ({ env: {}, runProcess: async (options: any) => ({ status: "exited", exitCode: 0, signal: null, stdout: Buffer.from(" ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456 AKIA1234567890ABCDEF "), stderr: Buffer.from(""), stdoutTruncated: false, stderrTruncated: false, durationMs: 1, termination: null }) as any });
const ctx = (root: string, extra: Partial<ToolContext> = {}): ToolContext => ({ workspaceRoot: root, deps: deps(), ...extra });

/** Test seam for the #1015 bound read: when the executor routes a workspace
 * read through `git show <rev>:<path>` to bind the bytes to a committed
 * revision, mock that call to read the actual file content from disk. The
 * test never relies on the unverified fallback path here — every
 * `sourceRevision`-bearing assertion below installs this mock so committed
 * bytes are byte-identical to the bytes the masker sees. */
function trackingRunProcess(cwd: string) {
  const argvs: string[][] = [];
  const runProcess = async (options: any) => {
    argvs.push([options.file, ...(options.args ?? [])]);
    const file = options.file;
    const args: string[] = options.args ?? [];
    if (file === "git" && args[0] === "show") {
      const revPath = args[1] ?? "";
      const colon = revPath.indexOf(":");
      if (colon > 0) {
        const rel = revPath.slice(colon + 1);
        const full = path.resolve(cwd, rel);
        if (full.startsWith(path.resolve(cwd) + path.sep) && fs.existsSync(full)) {
          try {
            return { status: "exited", exitCode: 0, signal: null, stdout: fs.readFileSync(full), stderr: Buffer.from(""), stdoutTruncated: false, stderrTruncated: false, durationMs: 1, termination: null } as any;
          } catch (e) {
            return { status: "exited", exitCode: 1, signal: null, stdout: Buffer.from(""), stderr: Buffer.from(String(e)), stdoutTruncated: false, stderrTruncated: false, durationMs: 1, termination: null } as any;
          }
        }
      }
      return { status: "exited", exitCode: 1, signal: null, stdout: Buffer.from(""), stderr: Buffer.from("git show: unknown revision or path not in the working tree"), stdoutTruncated: false, stderrTruncated: false, durationMs: 1, termination: null } as any;
    }
    return { status: "exited", exitCode: 0, signal: null, stdout: Buffer.from(" ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456 AKIA1234567890ABCDEF "), stderr: Buffer.from(""), stdoutTruncated: false, stderrTruncated: false, durationMs: 1, termination: null } as any;
  };
  return { argvs, deps: { env: {}, runProcess } as any };
}
const trackingCtx = (root: string, extra: Partial<ToolContext> = {}): { ctx: ToolContext; argvs: string[][] } => {
  const t = trackingRunProcess(root);
  return { ctx: { workspaceRoot: root, deps: t.deps, ...extra }, argvs: t.argvs };
};

test("workspace path guards reject traversal, absolute paths, NUL, symlink escape, secrets, denied names and sibling prefixes", async () => fixture((root, outside) => {
  fs.writeFileSync(path.join(root, "ok.txt"), "ok"); fs.writeFileSync(path.join(outside, "secret.txt"), "outside");
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "out-link")); fs.symlinkSync(path.join(root, "ok.txt"), path.join(root, "in-link"));
  for (const p of ["../etc/passwd", "/etc/passwd"]) assert.ok(resolveWorkspacePath(p, root).error);
  assert.equal(resolveWorkspacePath("bad\0path", root).error, "Null byte in path");
  assert.equal(resolveWorkspacePath("out-link", root).error, "Path escapes workspace root");
  assert.equal(resolveWorkspacePath("in-link", root).error, null);
  assert.equal(resolveWorkspacePath(path.join("..", "xy", "secret.txt"), root).error, "Path escapes workspace root");
  for (const name of [".env", "thing.pem", "id_rsa", "credentials.json", "secrets.yaml", ".npmrc", ".git-credentials", "service-account.json", "foo-key.json", ".htpasswd"]) {
    fs.writeFileSync(path.join(root, name), "secret"); assert.match(resolveWorkspacePath(name, root).error ?? "", /Sensitive file blocked/);
  }
  for (const denied of ["dispatches", "environments/x"]) {
    const dir = path.join(root, denied); fs.mkdirSync(dir, { recursive: true });
    assert.match(resolveWorkspacePath(denied, root).error ?? "", /Path denied/);
  }
}));

test("file discovery skips symlinks and tree clamps and sorts", async () => fixture((root, outside) => {
  fs.mkdirSync(path.join(root, "b")); fs.writeFileSync(path.join(root, "z.txt"), "z"); fs.writeFileSync(path.join(root, "b", "a.txt"), "a");
  fs.writeFileSync(path.join(outside, "evil.txt"), "x"); fs.symlinkSync(path.join(outside, "evil.txt"), path.join(root, "evil.txt"));
  assert.deepEqual(findFiles("*.txt", ctx(root)).files, ["b/a.txt", "z.txt"]);
  assert.deepEqual(listTree("z.txt", ctx(root)).entries, [{ path: "z.txt", type: "file" }]);
  assert.deepEqual(listTree(".", ctx(root), 0, 0).entries.length, 1);
}));

test("run_command accepts only exact catalog names and never constructs shell input", async () => fixture(async (root) => {
  let invoked: string[] = []; const context = ctx(root, { deps: { ...deps(), runProcess: (async (o: any) => { invoked = [o.file, ...o.args]; return { status: "exited", exitCode: 0, stdout: Buffer.from("ok"), stderr: Buffer.from(""), termination: null }; }) as any } });
  for (const [name, argv] of Object.entries(ALLOWED_COMMANDS)) { const res = await runCommand(name, context); assert.equal(res.command, name); assert.deepEqual(invoked, argv); }
  const exact = "Command not allowlisted. Use one of: git_diff_name_only, git_diff_stat, git_status_short";
  for (const bad of ["cat /etc/passwd", "git_status_short; rm -rf /", "git status", "Git_Status_Short", ""]) assert.equal((await runCommand(bad, context)).error, exact);
}));

test("git children inherit the allowlisted gitEnv, never the stage environment (#1260)", async () => fixture(async (root) => {
  // The boundary this test feeds is the stage environment itself: it carries
  // the run's model API key and forge token plus an ordinary ambient runner
  // variable, and none of those may reach a git child. The injected
  // runProcess captures the exact spawn options, so the assertions see what
  // a real launch would inherit.
  fs.writeFileSync(path.join(root, "src.ts"), "const X = 1;\n");
  const captured: Array<{ file: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
  const context: ToolContext = {
    workspaceRoot: root,
    deps: {
      env: {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        HOME: "/home/runner",
        OPENAI_API_KEY: "sk-test-stage-model-key",
        GITHUB_TOKEN: "ghp-test-stage-forge-token",
        RUNNER_TRACKING_ID: "ambient-runner-noise",
      },
      runProcess: (async (options: any) => {
        captured.push({ file: options.file, args: options.args ?? [], env: options.env });
        return { status: "exited", exitCode: 0, signal: null, stdout: Buffer.from(""), stderr: Buffer.from(""), stdoutTruncated: false, stderrTruncated: false, durationMs: 1, termination: null };
      }) as any,
    },
  };
  const res = await executeToolRequest("run_command", { command: "git_status_short" }, context);
  assert.equal(res.status, "ok");
  assert.equal(captured.length, 1);
  const commandCapture = captured[0]!;
  // The fixed catalog argv is unchanged — only the environment is minimized.
  assert.deepEqual([commandCapture.file, ...commandCapture.args], ALLOWED_COMMANDS.git_status_short);
  for (const key of ["OPENAI_API_KEY", "GITHUB_TOKEN", "RUNNER_TRACKING_ID"]) {
    assert.equal(commandCapture.env[key], undefined, `${key} must not reach the git child`);
  }
  // The allowlist inherits exactly PATH and HOME from the stage env and
  // forces the neutral git config (#732 policy): no global/system config can
  // be read, terminal prompting is off, and the XDG git-config path cannot
  // exist.
  assert.deepEqual(
    Object.keys(commandCapture.env).sort(),
    ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_SYSTEM", "GIT_TERMINAL_PROMPT", "HOME", "PATH", "XDG_CONFIG_HOME"],
  );
  assert.equal(commandCapture.env.PATH, "/usr/local/bin:/usr/bin:/bin");
  assert.equal(commandCapture.env.HOME, "/home/runner");
  assert.equal(commandCapture.env.GIT_CONFIG_GLOBAL, "/dev/null");
  assert.equal(commandCapture.env.GIT_CONFIG_SYSTEM, "/dev/null");
  assert.equal(commandCapture.env.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(commandCapture.env.GIT_TERMINAL_PROMPT, "0");
  // The seam is shared by every executor git child: the bound read_file path
  // (`git show <rev>:<path>`) must hand its child the identical environment.
  const sha = "a".repeat(40);
  const readRes = await executeToolRequest("read_file", { path: "src.ts" }, { ...context, sourceRevision: sha });
  assert.equal(readRes.status, "ok");
  assert.equal(captured.length, 2);
  const showCapture = captured[1]!;
  assert.deepEqual(showCapture.args, ["show", `${sha}:src.ts`]);
  assert.deepEqual(Object.keys(showCapture.env).sort(), Object.keys(commandCapture.env).sort());
  for (const key of ["OPENAI_API_KEY", "GITHUB_TOKEN", "RUNNER_TRACKING_ID"]) {
    assert.equal(showCapture.env[key], undefined);
  }
}));

test("gh endpoint guard applies repo and denied-path policy on repo and root routes", async () => {
  assert.match(validateEndpoint("users/o/r", []).error!, /Repo not allowed/);
  assert.match(validateEndpoint("repos/nope/repo/pulls", [], "o/r").error!, /Repo not allowed/);
  assert.equal(validateEndpoint("repos/o/r/pulls", [], "o/r").repo_key, "o/r");
  assert.equal(validateEndpoint("o/r/pulls", ["o/r"]).full_path, "/repos/o/r/pulls");
  assert.equal(validateEndpoint("repos/other/r/pulls", ["*"]).repo_key, "other/r");
  assert.equal(validateEndpoint("search/code?q=foo", []).repo_key, "");
  for (const route of ["repos/o/r/actions/secrets", "issues/actions/secrets", "search/actions/secrets"]) assert.match(validateEndpoint(route, ["o/r"]).error!, /Path segment denied/);
  // The blob endpoint is refused on the API surface (#1215 review).
  assert.match(validateEndpoint("repos/o/r/git/blobs/abc", ["o/r"]).error!, /Path segment denied/);
  assert.match(validateEndpoint("file:///etc/passwd", []).error!, /Dot-segment not allowed/);
  const bad = await ghApi("repos/o/r/actions/secrets", ctx("/tmp", { allowedGhRepos: ["o/r"], deps: { ...deps(), ghApi: async () => { throw Error("must not call"); } } })); assert.match(bad.error, /Path segment denied/);
});

test("both forge tools compare full mappings against the pinned file even for a single-line read", async () => fixture(async (root) => {
  const file = "routes.yaml";
  const ref = "routes:\n  old: 1\n  keep: 2\n";
  fs.writeFileSync(path.join(root, file), "routes:\n  keep: 3\n  new: 4\n");
  const entry = { path: file, name: file, type: "file", sha: "b".repeat(40) };
  const { ctx: context, argvs } = trackingCtx(root, {
    currentRepo: "o/r", allowedGhRepos: ["o/r", "other/r"], sourceRevision: "a".repeat(40), trackedIndex: buildTrackedIndex(file),
  });
  context.deps.ghApi = async endpoint => endpoint === "/repos/o/r/contents?ref=v1"
    ? { data: [entry] } : { data: { ...entry, encoding: "base64", content: Buffer.from(ref).toString("base64") } };
  const page = { offset: 1, limit: 1 };
  const endpoint = `repos/o/r/contents/${file}?ref=v1`;
  for (const read of [
    await executeToolRequest("gh_api", { endpoint, ...page }, context),
    await executeToolRequest("repo_contents", { repo: "o/r", path: file, ref: "v1", ...page }, context),
  ]) {
    assert.equal(read.result.content, "routes:\n");
    assert.equal(read.provenance.representation, "untrusted_text");
    assert.deepEqual(read.result.comparison, [{ group: "routes", refCount: 2, headCount: 2,
      removed: { count: 1, examples: [{ key: "old", line: 2 }] }, added: { count: 1, examples: [{ key: "new", line: 3 }] } }]);
  }
  assert.deepEqual(argvs, Array(2).fill(["git", "show", `${context.sourceRevision}:${file}`]));
  for (const url of [endpoint.replace("o/r", "other/r"), endpoint.split("?")[0], endpoint.replace(file, "different.yaml")]) {
    const read = await executeToolRequest("gh_api", { endpoint: url }, context);
    assert.equal(read.result.comparison, undefined);
  }
  assert.equal(argvs.length, 2);
  const partial = await executeToolRequest("gh_api", { endpoint }, { ...context, deps: { ...context.deps,
    runProcess: async options => ({ ...await context.deps.runProcess!(options), stdoutTruncated: true }),
  } });
  assert.equal(partial.result.content, ref);
  assert.equal(partial.result.comparison, undefined);
}));

test("comparison enrichment stays on page 1 of the same repo/ref read and never overflows the cap", async () => fixture(async (root) => {
  const file = "routes.yaml";
  const note = `note: "${"A".repeat(400)}"\n`;
  const ref = `routes:\n  old: 1\n${note}`;
  fs.writeFileSync(path.join(root, file), `routes:\n  keep: 2\n  new: 3\n${note}`);
  const entry = { path: file, name: file, type: "file", sha: "b".repeat(40) };
  const { ctx: context, argvs } = trackingCtx(root, {
    currentRepo: "o/r", allowedGhRepos: ["o/r", "other/r"], sourceRevision: "a".repeat(40), trackedIndex: buildTrackedIndex(file),
  });
  const fileData = (size = Buffer.byteLength(ref)) => ({ ...entry, encoding: "base64", content: Buffer.from(ref).toString("base64"), size });
  context.deps.ghApi = async endpoint => /^\/repos\/(?:o|other)\/r\/contents(?:\?ref=v1)?$/.test(endpoint) ? { data: [entry] } : { data: fileData() };
  const page1 = { offset: 1, limit: 1 };
  const endpoint = `repos/o/r/contents/${file}?ref=v1`;
  const later = await executeToolRequest("gh_api", { endpoint, ...page1, offset: 2 }, context);
  assert.equal(later.result.comparison, undefined);
  assert.equal(argvs.length, 0);
  const paged = await executeToolRequest("gh_api", { endpoint, ...page1 }, context);
  assert.ok(paged.result.comparison);
  assert.equal(argvs.length, 1);
  const clipped = { ...context, deps: { ...context.deps, ghApi: async (url: string) => ({
    data: url.endsWith("/contents?ref=v1") ? [entry] : { ...fileData(), truncated: true },
  }) } };
  for (const read of [
    await executeToolRequest("gh_api", { endpoint }, clipped),
    await executeToolRequest("repo_contents", { repo: "o/r", path: file, ref: "v1" }, clipped),
  ]) {
    assert.equal(read.result.truncated, true);
    assert.equal(read.result.comparison, undefined);
  }
  for (const read of [
    await executeToolRequest("gh_api", { endpoint: `${endpoint}&per_page=1`, ...page1 }, context),
    await executeToolRequest("gh_api", { endpoint: `${endpoint}?ref=v2`, ...page1 }, context),
    await executeToolRequest("gh_api", { endpoint: endpoint.replace("o/r", "other/r"), ...page1 }, context),
    await executeToolRequest("gh_api", { endpoint: `repos/o/r/contents/${file}`, ...page1 }, context),
    await executeToolRequest("gh_api", { endpoint }, { ...context, deps: { ...context.deps, ghApi: async () => ({ data: fileData(Buffer.byteLength(ref) + 1) }) } }),
    await executeToolRequest("repo_contents", { repo: "o/r", path: file }, context),
    await executeToolRequest("repo_contents", { repo: "other/r", path: file, ref: "v1" }, context),
  ]) {
    assert.equal(read.result.comparison, undefined);
  }
  assert.equal(argvs.length, 1);
  // Enrichment must not push an otherwise-fitting result over the cap.
  const envelope = (read: any) =>
    Buffer.byteLength(pyDumpsSorted({ tool: read.tool, status: read.status, result: read.result, provenance: read.provenance }), "utf8");
  const roomy = await executeToolRequest("gh_api", { endpoint }, { ...context, maxResponseBytes: 6000 });
  assert.ok(roomy.result.comparison);
  const used = envelope(roomy);
  assert.ok(used <= 6000);
  const tight = await executeToolRequest("gh_api", { endpoint }, { ...context, maxResponseBytes: used - 1 });
  assert.equal(tight.result.comparison, undefined);
  assert.equal(tight.result.content, ref);
  assert.equal(tight.result.truncated, false);
  assert.equal(tight.provenance.representation, "committed_source");
  // A large tagged file still compares its full text even when the source window truncates.
  const largeRef = `routes:\n  old: 1\n  keep: 2\nnote: "${"A".repeat(12000)}"\n`;
  fs.writeFileSync(path.join(root, file), `routes:\n  keep: 2\n  new: 3\nnote: "${"A".repeat(12000)}"\n`);
  const { ctx: largeContext } = trackingCtx(root, {
    currentRepo: "o/r", allowedGhRepos: ["o/r", "other/r"], sourceRevision: "a".repeat(40), trackedIndex: buildTrackedIndex(file),
  });
  largeContext.deps.ghApi = async url => url === "/repos/o/r/contents?ref=v1"
    ? { data: [entry] } : { data: { ...entry, encoding: "base64", content: Buffer.from(largeRef).toString("base64") } };
  const largeCtx = { ...largeContext, maxResponseBytes: 12000 };
  for (const read of [
    await executeToolRequest("gh_api", { endpoint, offset: 1 }, largeCtx),
    await executeToolRequest("repo_contents", { repo: "o/r", path: file, ref: "v1", offset: 1 }, largeCtx),
  ]) {
    assert.equal(read.result.truncated, true);
    assert.ok(read.result.content.startsWith("routes:\n  old: 1\n  keep: 2\nnote: \"AAA"));
    assert.ok(read.result.content.endsWith("\n[truncated]"));
    assert.deepEqual(read.result.comparison, [{ group: "routes", refCount: 2, headCount: 2,
      removed: { count: 1, examples: [{ key: "old", line: 2 }] }, added: { count: 1, examples: [{ key: "new", line: 3 }] } }]);
    assert.equal(read.provenance.representation, "untrusted_text");
    assert.equal(read.provenance.revision, null);
    assert.deepEqual(read.result.range, { offset: 1, lines: 4, total_lines: 4 });
    assert.ok(envelope(read) <= 12000);
  }
}));

test("gh_api decodes Contents API file objects instead of slicing base64 (#913)", async () => {
  const call = (payload: unknown, window = {}) =>
    executeToolRequest("gh_api", { endpoint: "repos/o/r/contents/action.yml", ...window },
      ctx("/tmp", { allowedGhRepos: ["o/r"], deps: { ...deps(), ghApi: async () => ({ data: payload }) } }));
  const fileObj = (path: string, bytes: Buffer, shaSeed: string) => ({
    type: "file", encoding: "base64", path, sha: shaSeed.repeat(40), size: bytes.length,
    content: bytes.toString("base64").replace(/(.{60})/g, "$1\n"),
  });

  // The regression: a large action.yml read through gh_api arrives readable
  // and flagged, not as an unreadable slice of base64.
  const fileText = "name: CI\non: pull_request\n" + "  run: echo verify-inputs\n".repeat(1200);
  const decoded = await call(fileObj("action.yml", Buffer.from(fileText, "utf8"), "a"));
  assert.equal(decoded.status, "ok");
  assert.equal(decoded.result.path, "action.yml");
  assert.equal(decoded.result.sha, "a".repeat(40));
  assert.equal(decoded.result.size, Buffer.byteLength(fileText));
  assert.match(decoded.result.content, /^name: CI\non: pull_request\n/);
  assert.equal(decoded.result.truncated, true);
  assert.equal(decoded.result.content, fileText.slice(0, 12000) + "\n[truncated]");
  assert.equal(decoded.result.response, undefined);
  const tail = await call(fileObj("action.yml", Buffer.from(fileText + "last\n"), "a"), { offset: 1203, limit: 1 });
  assert.equal(tail.result.content, "last\n");
  assert.deepEqual(tail.result.range, { offset: 1203, lines: 1, total_lines: 1203 });

  // A small file is complete and untruncated.
  const smallText = "name: Small\njobs: {}\n";
  const small = await call(fileObj("small.yml", Buffer.from(smallText, "utf8"), "b"));
  assert.equal(small.result.content, smallText);
  assert.equal(small.result.truncated, false);

  // Decoded file text is repository source content: source-safe masking (#876).
  const secretText = "token: ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456\n";
  const secret = await call(fileObj("cfg.yml", Buffer.from(secretText, "utf8"), "c"));
  assert.match(secret.result.content, /redacted:credential/);
  assert.doesNotMatch(secret.result.content, /ghp_/);

  // A credential straddling the cap boundary is masked whole (#926): the
  // masker sees the full decoded text before any truncation. In a code file
  // with no secret-named key, a partial ghp_ token (27 visible chars here)
  // matches no masker pattern, so a decode-then-truncate order would leak
  // the fragment; the token starts at byte 11969 and ends at 12008.
  const straddleText = "x".repeat(11957) + "\n" + 'const v = "ghp_' + "A".repeat(36) + '";\n' + "tail();\n".repeat(10);
  const straddle = await call(fileObj("src/app.ts", Buffer.from(straddleText, "utf8"), "f"));
  assert.match(straddle.result.content, /redacted:credential/);
  assert.doesNotMatch(straddle.result.content, /ghp_/);
  assert.equal(straddle.result.truncated, true);

  // Binary and invalid-UTF-8 payloads return safe metadata without bytes.
  const binary = await call(fileObj("img.png", Buffer.from([0x89, 0x00, 0x50, 0x4e]), "d"));
  assert.deepEqual(binary.result, { path: "img.png", sha: "d".repeat(40), size: 4, binary: true, truncated: false });
  const badUtf8 = await call(fileObj("bin.dat", Buffer.from([0xff, 0x28]), "e"));
  assert.equal(badUtf8.result.binary, true);

  // Directory listings and non-file objects keep the raw compact-JSON response.
  const dir = await call([{ type: "dir", path: "src" }, { type: "file", path: "src/a.ts" }]);
  assert.equal(dir.result.content, undefined);
  assert.match(dir.result.response, /^\[\{"type":"dir","path":"src"\}/);
  const meta = await call({ number: 913, title: "x" });
  assert.equal(meta.result.response, '{"number":913,"title":"x"}');
});

test("gh_api projects release and compare evidence before the response cap (#1838)", async () => {
  const call = (endpoint: string, payload: unknown, maxResponseBytes = 12000) =>
    executeToolRequest("gh_api", { endpoint }, ctx("/tmp", {
      allowedGhRepos: ["o/r"], maxResponseBytes,
      deps: { ...deps(), ghApi: async () => ({ data: payload }) },
    }));
  const release = { tag_name: "v2", assets: [{ uploader: "x".repeat(15000) }], body: "Important release notes", html_url: "https://example.test/v2" };
  const result = await call("repos/o/r/releases/tags/v2?per_page=1", release);
  assert.equal(result.result.projected, true);
  assert.equal(result.result.truncated, false);
  assert.equal(JSON.parse(result.result.response).body, release.body);
  assert.equal(JSON.parse(result.result.response).assets, undefined);
  const listed = await call("o/r/releases", [release]);
  assert.equal(JSON.parse(listed.result.response)[0].body, release.body);

  const compare = { base_commit: { noise: "x".repeat(15000) }, status: "ahead", total_commits: 1,
    commits: [{ sha: "abc", author: { noise: "x".repeat(15000) }, commit: { message: "Fix regression", tree: { sha: "tree" } } }],
    files: [{ filename: "a.ts", status: "modified", patch: "x".repeat(15000) }] };
  const delta = await call("/repos/o/r/compare/v1...v2", compare);
  assert.equal(delta.result.truncated, false);
  assert.equal(delta.result.projected, true);
  const parsed = JSON.parse(delta.result.response);
  assert.equal(parsed.commits[0].commit.message, "Fix regression");
  assert.equal(parsed.files[0].filename, "a.ts");
  assert.equal(parsed.base_commit, undefined);
  const clipped = await call("repos/o/r/releases/tags/v2", { ...release, body: "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456 " + "release notes ".repeat(200) }, 100);
  assert.equal(clipped.result.truncated, true);
  assert.doesNotMatch(clipped.result.response, /ghp_/);
  const unrelated = await call("repos/o/r/releases/1/assets", { body: "notes", assets: [1] });
  assert.equal(unrelated.result.projected, undefined);
  assert.deepEqual(JSON.parse(unrelated.result.response), { body: "notes", assets: [1] });
});

test("gh_api and repo_contents fail closed without a wired forge capability (#1210)", async () => {
  const unwired = ctx("/tmp", { allowedGhRepos: ["o/r"], deps: deps() });
  const api = await executeToolRequest("gh_api", { endpoint: "repos/o/r/pulls/1" }, unwired);
  assert.equal(api.status, "error");
  assert.equal(api.result.error, "platform transport not configured");
  // Without a `path` the dir read reaches the seam call directly.
  const noPath = await executeToolRequest("repo_contents", { repo: "o/r" }, unwired);
  assert.equal(noPath.status, "error");
  assert.equal(noPath.result.error, "platform transport not configured");
  // With a `path` the preflight masks any seam failure first.
  const withPath = await executeToolRequest("repo_contents", { repo: "o/r", path: "README.md" }, unwired);
  assert.equal(withPath.status, "error");
  assert.equal(withPath.result.error, "Repository contents file preflight failed");
});

test("gh_api and repo_contents route validated endpoints through the forge capability (#1210)", async () => {
  const endpoints: string[] = [];
  const timeouts: number[] = [];
  const wired = ctx("/tmp", {
    allowedGhRepos: ["o/r"],
    requestTimeout: 7,
    deps: {
      ...deps(),
      ghApi: async (endpoint: string, opts?: { timeoutMs: number }) => {
        endpoints.push(endpoint);
        timeouts.push(opts?.timeoutMs ?? -1);
        if (endpoint.startsWith("/repos/o/r/contents/src")) {
          return { data: [{ name: "app.ts", type: "file", path: "src/app.ts", sha: "f".repeat(40) }] };
        }
        if (endpoint === `/repos/o/r/git/blobs/${"f".repeat(40)}`) {
          return { data: { encoding: "base64", content: Buffer.from("const x = 1;\n", "utf8").toString("base64") } };
        }
        return { data: { number: 1 } };
      },
    },
  });
  const api = await executeToolRequest("gh_api", { endpoint: "repos/o/r/pulls/1" }, wired);
  assert.equal(api.status, "ok");
  assert.equal(api.result.response, '{"number":1}');
  const contents = await executeToolRequest("repo_contents", { repo: "o/r", path: "src/app.ts", ref: "main" }, wired);
  assert.equal(contents.status, "ok");
  assert.equal(contents.result.content, "const x = 1;\n");
  // The validated GitHub-shaped paths (allowlist, deny-substring and
  // dot-segment policy applied tool-side BEFORE the seam) and the loop's
  // configured request bound reach the capability.
  assert.deepEqual(endpoints, ["/repos/o/r/pulls/1", "/repos/o/r/contents/src?ref=main", `/repos/o/r/git/blobs/${"f".repeat(40)}`]);
  assert.deepEqual(timeouts, [7000, 7000, 7000]);
});

test("repo_contents reads a bounded window past the first page of a tagged file", async () => {
  const text = "header\r\n".repeat(2000) + "[truncated]\nlast\n";
  const wired = ctx("/tmp", { allowedGhRepos: ["o/r"], deps: { ...deps(), ghApi: async (endpoint: string) => {
    if (endpoint === "/repos/o/r/contents?ref=v1") return { data: [{ name: "a.txt", path: "a.txt", type: "file", sha: "a".repeat(40) }] };
    if (endpoint === `/repos/o/r/git/blobs/${"a".repeat(40)}`) return { data: { encoding: "base64", content: Buffer.from(text).toString("base64") } };
    throw new Error("unexpected read");
  } } });
  const args = { repo: "o/r", path: "a.txt", ref: "v1" };
  assert.equal((await executeToolRequest("repo_contents", args, wired)).result.truncated, true);
  const page = await executeToolRequest("repo_contents", { ...args, offset: 2000, limit: 5 }, wired);
  assert.equal(page.result.content, "header\r\n[truncated]\nlast\n");
  assert.deepEqual(page.result.range, { offset: 2000, lines: 3, total_lines: 2002 });
  assert.equal(page.result.truncated, false);
});

test("forge-capability errors surface in-band from the executors (#1210)", async () => {
  const refusal = `Endpoint not supported on PLATFORM=forgejo: /repos/o/r/contents/src`;
  const wired = ctx("/tmp", {
    allowedGhRepos: ["o/r"],
    deps: {
      ...deps(),
      ghApi: async (endpoint: string) => endpoint.startsWith("/repos/o/r/contents")
        ? { error: refusal }
        : { error: "Forgejo API error: 404" },
    },
  });
  // gh_api: the adapter's curated in-band error passes through verbatim.
  const api = await executeToolRequest("gh_api", { endpoint: "repos/o/r/pulls/9" }, wired);
  assert.equal(api.status, "error");
  assert.equal(api.result.error, "Forgejo API error: 404");
  // repo_contents without a path: the final read's error surfaces.
  const dir = await executeToolRequest("repo_contents", { repo: "o/r" }, wired);
  assert.equal(dir.status, "error");
  assert.equal(dir.result.error, refusal);
  // repo_contents with a path: the preflight keeps its generic masking.
  const file = await executeToolRequest("repo_contents", { repo: "o/r", path: "src/app.ts" }, wired);
  assert.equal(file.status, "error");
  assert.equal(file.result.error, "Repository contents file preflight failed");
});

test("gh_api JSON responses are secret-redacted before reaching the conversation (#1210 review)", async () => {
  const res = await executeToolRequest("gh_api", { endpoint: "repos/o/r/pulls/1" },
    ctx("/tmp", { allowedGhRepos: ["o/r"], deps: { ...deps(), ghApi: async () => ({ data: { body: "token: ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456" } }) } }));
  assert.equal(res.status, "ok");
  assert.match(res.result.response, /\[REDACTED\]/);
  assert.doesNotMatch(res.result.response, /ghp_/);
});

test("gh_api refuses blob content endpoints: encoded source bytes never reach the model (#1215 review)", async () => {
  const secret = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456";
  const encoded = Buffer.from(`token: ${secret}\n`, "utf8").toString("base64");
  const seen: string[] = [];
  const wired = ctx("/tmp", {
    allowedGhRepos: ["o/r"],
    deps: {
      ...deps(),
      ghApi: async (endpoint: string) => {
        seen.push(endpoint);
        return { data: { content: encoded, encoding: "base64", sha: "a".repeat(40), url: "https://api.github.com/repos/o/r/git/blobs/x" } };
      },
    },
  });
  const blob = await executeToolRequest("gh_api", { endpoint: `repos/o/r/git/blobs/${"a".repeat(40)}` }, wired);
  assert.equal(blob.status, "error");
  assert.match(String(blob.result.error), /Path segment denied/);
  // The blob endpoint never reaches the forge capability at all.
  assert.deepEqual(seen, []);
  // Neither the credential nor any encoding of it is in the model-facing result.
  const surfaced = JSON.stringify(blob.result);
  assert.doesNotMatch(surfaced, /ghp_/);
  assert.doesNotMatch(surfaced, /ABCDEFGHIJKLMNOPQRSTUVWXYZ123456/);
  assert.doesNotMatch(surfaced, new RegExp(Buffer.from(secret, "utf8").toString("base64")));
  assert.doesNotMatch(surfaced, new RegExp(encoded.slice(0, 24)));
});

test("gh_api refuses an undecoded base64 content payload (#1215 review)", async () => {
  const secret = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456";
  const encoded = Buffer.from(`token: ${secret}\n`, "utf8").toString("base64");
  const res = await executeToolRequest("gh_api", { endpoint: "repos/o/r/pulls/1" },
    ctx("/tmp", { allowedGhRepos: ["o/r"], deps: { ...deps(), ghApi: async () => ({ data: { content: encoded, encoding: "base64" } }) } }));
  // A base64 payload no decoder claimed is encoded source bytes: emitting it
  // verbatim would hand the model bytes the redactor cannot match.
  assert.equal(res.status, "error");
  assert.match(String(res.result.error), /base64/);
  const surfaced = JSON.stringify(res.result);
  assert.doesNotMatch(surfaced, /ghp_/);
  assert.doesNotMatch(surfaced, new RegExp(encoded.slice(0, 24)));
});

test("a nested or oddly spelled base64 payload is still refused (#1215 review)", async () => {
  const secret = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456";
  const encoded = Buffer.from(`token: ${secret}\n`, "utf8").toString("base64");
  // Deeply nested payloads must not walk past the guard: a depth-capped scan
  // let the payload below the cap reach the model unmasked (#1215 review
  // round 3).
  const nest = (depth: number): object => {
    let node: Record<string, unknown> = { content: encoded, encoding: "base64" };
    for (let i = 0; i < depth; i += 1) node = { child: node };
    return node;
  };
  const payloads = [
    { items: [{ content: encoded, encoding: "base64" }] },
    { blob: { content: encoded, encoding: "BASE64" } },
    [{ content: encoded, encoding: "base64" }],
    nest(5),
    nest(6),
    nest(64),
    nest(1024),
  ];
  for (const data of payloads) {
    const res = await executeToolRequest("gh_api", { endpoint: "repos/o/r/pulls/1" },
      ctx("/tmp", { allowedGhRepos: ["o/r"], deps: { ...deps(), ghApi: async () => ({ data }) } }));
    assert.equal(res.status, "error");
    assert.match(String(res.result.error), /base64/);
    assert.doesNotMatch(JSON.stringify(res.result), /ghp_/);
  }
});

test("the blob endpoint refusal survives percent-encoding (#1215 review)", async () => {
  const seen: string[] = [];
  const wired = ctx("/tmp", {
    allowedGhRepos: ["o/r"],
    deps: { ...deps(), ghApi: async (endpoint: string) => { seen.push(endpoint); return { data: { number: 1 } }; } },
  });
  // `/git/blobs%2F<sha>` and `/%67it/blobs/<sha>` are the same request once
  // the server decodes them: the refusal must not depend on the spelling.
  for (const endpoint of [`repos/o/r/git/blobs%2F${"a".repeat(40)}`, `repos/o/r/%67it/blobs/${"a".repeat(40)}`]) {
    const res = await executeToolRequest("gh_api", { endpoint }, wired);
    assert.equal(res.status, "error");
    assert.match(String(res.result.error), /Path segment denied/);
  }
  assert.deepEqual(seen, []);
  // The same spelling outside the blob endpoint is unaffected.
  const ok = await executeToolRequest("gh_api", { endpoint: "repos/o/r/pulls/1" }, wired);
  assert.equal(ok.status, "ok");
});

test("blob bytes reach the model only through repo_contents, and masked (#1215 review)", async () => {
  const secret = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456";
  const encoded = Buffer.from(`token: ${secret}\n`, "utf8").toString("base64");
  const res = await executeToolRequest("repo_contents", { repo: "o/r", path: "src/app.ts" },
    ctx("/tmp", {
      allowedGhRepos: ["o/r"],
      deps: {
        ...deps(),
        ghApi: async (endpoint: string) => {
          if (endpoint === "/repos/o/r/contents/src") {
            return { data: [{ name: "app.ts", type: "file", path: "src/app.ts", sha: "f".repeat(40) }] };
          }
          if (endpoint === `/repos/o/r/git/blobs/${"f".repeat(40)}`) {
            return { data: { encoding: "base64", content: encoded } };
          }
          throw new Error(`Unexpected endpoint: ${endpoint}`);
        },
      },
    }));
  // The file-read channel serves the blob's bytes, masked with the
  // path-aware source-safe policy.
  assert.equal(res.status, "ok");
  assert.match(res.result.content, /redacted:credential/);
  assert.doesNotMatch(res.result.content, /ghp_/);
  assert.doesNotMatch(res.result.content, /ABCDEFGHIJKLMNOPQRSTUVWXYZ123456/);
});

test("the endpoint builders residue-encode every segment and share one repo prefix (#1215 review)", async () => {
  // `encodeURIComponent` leaves `!'()*` unencoded and the platform endpoint
  // validator rejects them, so every segment this module builds is
  // residue-encoded — through ONE encoder, so the two builders cannot drift.
  assert.equal(encodeEndpointSegment("o'!r(x)*"), "o%27%21r%28x%29%2A");
  assert.equal(encodeEndpointSegment("plain-path"), "plain-path");
  const endpoints: string[] = [];
  const wired = ctx("/tmp", {
    allowedGhRepos: ["o/r"],
    deps: {
      ...deps(),
      ghApi: async (endpoint: string) => {
        endpoints.push(endpoint);
        if (endpoint.includes("/contents/")) {
          return { data: [{ name: "app.ts", type: "file", path: "src/app.ts", sha: "f".repeat(40) }] };
        }
        return { data: { encoding: "base64", content: Buffer.from("const x = 1;\n", "utf8").toString("base64") } };
      },
    },
  });
  // A path carrying the residue characters reaches the seam percent-encoded —
  // the reachable case the platform endpoint validator would reject raw.
  const res = await executeToolRequest("repo_contents", { repo: "o/r", path: "dir'!(1)/app.ts" }, wired);
  assert.equal(res.status, "ok");
  const contents = endpoints.find((e) => e.includes("/contents/"))!;
  assert.match(contents, /%27%21%281%29/);
  assert.doesNotMatch(contents, /[!'()*]/);
  // The preflight (contents) endpoint and the blob endpoint share the same
  // repo-scoped prefix — one builder, one encoding.
  const blob = endpoints.find((e) => e.includes("/git/blobs/"))!;
  assert.equal(contents.split("/contents/")[0], blob.split("/git/blobs/")[0]);
});

test("the blob endpoint refusal does not touch workspace paths (#1215 review)", async () => {
  // The refusal is an API-surface decision: a file the PR adds under a
  // `git/blobs/` directory is still readable in the workspace.
  await fixture(async (root) => {
    fs.mkdirSync(path.join(root, "git", "blobs"), { recursive: true });
    const file = path.join(root, "git", "blobs", "note.txt");
    fs.writeFileSync(file, "hello\n");
    const guarded = resolveWorkspacePath("git/blobs/note.txt", root);
    assert.equal(guarded.error, null);
    assert.equal(guarded.path, fs.realpathSync(file));
  });
});

test("the tool-level gates run before the real adapter bound as the seam (#1210)", async () => {
  const seen: Array<{ url: string; auth: string | null }> = [];
  const adapter = new GitHubAdapter({
    repo: "o/r",
    prNumber: "1",
    token: "Bearer t",
    fetchImpl: (async (input: string | URL, init?: RequestInit) => {
      seen.push({ url: String(input), auth: (init?.headers as Record<string, string> | undefined)?.Authorization ?? null });
      return new Response(JSON.stringify({ number: 1 }), { status: 200, headers: { "content-type": "application/json" } });
    }) as never,
  });
  const wired = ctx("/tmp", { allowedGhRepos: ["o/r"], deps: { ...deps(), ghApi: adapter.ghApi.bind(adapter) } });
  const ok = await executeToolRequest("gh_api", { endpoint: "repos/o/r/pulls/1" }, wired);
  assert.equal(ok.status, "ok");
  // The validated endpoint path joins the adapter's own validated base, and
  // the adapter's credential — not the tool context env — rides the request.
  assert.equal(seen[0]!.url, "https://api.github.com/repos/o/r/pulls/1");
  assert.equal(seen[0]!.auth, "Bearer t");

  // A query-string endpoint passes through the validator unchanged.
  seen.length = 0;
  const q = await executeToolRequest("gh_api", { endpoint: "repos/o/r/issues?state=open" }, wired);
  assert.equal(q.status, "ok");
  assert.equal(seen[0]!.url, "https://api.github.com/repos/o/r/issues?state=open");

  // A repo outside the tool allowlist never reaches the adapter's fetch.
  seen.length = 0;
  const notAllowed = await executeToolRequest("gh_api", { endpoint: "repos/other/r/pulls/1" }, wired);
  assert.match(String(notAllowed.result.error), /Repo not allowed/);
  assert.deepEqual(seen, []);

  // Secret variables are deny-listed, not merely "read-only".
  const denied = await executeToolRequest("gh_api", { endpoint: "repos/o/r/actions/variables/TOKEN" }, wired);
  assert.match(String(denied.result.error), /Path segment denied/);
  assert.deepEqual(seen, []);
});

test("repo_contents through the real Forgejo adapter fails closed in-band (#1210)", async () => {
  const adapter = new ForgejoAdapter({
    repo: "o/r",
    prNumber: "1",
    baseUrl: "https://git.example",
    token: "t",
    fetchImpl: (async () => { throw new Error("must not fetch"); }) as never,
  });
  const wired = ctx("/tmp", { allowedGhRepos: ["o/r"], deps: { ...deps(), ghApi: adapter.ghApi.bind(adapter) } });
  const dir = await executeToolRequest("repo_contents", { repo: "o/r" }, wired);
  assert.equal(dir.status, "error");
  assert.match(String(dir.result.error), /Endpoint not supported on PLATFORM=forgejo/);
});

test("repo_contents masks credentials before truncating decoded files (#927)", async () => {
  const call = (bytes: Buffer | string) => executeToolRequest("repo_contents", { repo: "o/r", path: "src/app.ts" },
    ctx("tmp", { allowedGhRepos: ["o/r"], deps: { ...deps(), ghApi: async (endpoint: string) => {
      if (endpoint === "/repos/o/r/contents/src") {
        return { data: [{ name: "app.ts", type: "file", path: "src/app.ts", sha: "f".repeat(40) }] };
      }
      if (endpoint === `/repos/o/r/git/blobs/${"f".repeat(40)}`) {
        const encoded = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, "utf8");
        return { data: { encoding: "base64", content: encoded.toString("base64") } };
      }
      throw new Error(`Unexpected endpoint: ${endpoint}`);
    } } }));

  const straddleText = "x".repeat(11957) + "\n" + 'const v = "ghp_' + "A".repeat(36) + '";\n' + "tail();\n".repeat(10);
  const straddle = await call(straddleText);
  assert.match(straddle.result.content, /redacted:credential/);
  assert.doesNotMatch(straddle.result.content, /ghp_/);
  assert.equal(straddle.result.truncated, true);

  const smallText = "const x = 1;\n";
  const small = await call(smallText);
  assert.equal(small.result.content, smallText);
  assert.equal(small.result.truncated, false);

  // Binary and invalid-UTF-8 files still return metadata without bytes, so no
  // content key reaches the masker (same guardrails as the gh_api test).
  const binary = await call(Buffer.from([0x89, 0x00, 0x50, 0x4e]));
  assert.deepEqual(binary.result, { repo: "o/r", path: "src/app.ts", type: "file", binary: true, truncated: false });
  const badUtf8 = await call(Buffer.from([0xff, 0x28]));
  assert.equal(badUtf8.result.binary, true);
});

test("web fetch checks exact hosts and every redirect; search sanitizes result schemes", async () => {
  assert.equal(allowlistedHost("github.com.evil.example", ["github.com"]), false);
  assert.equal(allowlistedHost("evil.example", ["*"]), true);
  assert.equal(allowlistedHost(new URL("https://github.com@evil.example/").hostname, ["github.com"]), false);
  const context = ctx("/tmp", { allowedHosts: ["github.com"], deps: { ...deps(), fetch: async () => ({ status: 302, headers: { location: "https://evil.example/" }, body: "" }), resolver: async () => ["93.184.216.34"] } });
  assert.match((await webFetch("https://github.com/", context)).error!, /Redirect to disallowed host/);
  assert.match((await webFetch("file:///etc/passwd", context)).error!, /scheme/);
  let called = "";
  const search = ctx("/tmp", { searchUrl: "https://search.test/search", deps: { ...deps(), fetch: async (url: string) => { called = url; return { status: 200, body: JSON.stringify({ results: [{ title: "x", url: "javascript:alert(1)", content: "y" }, { url: "file:///etc/passwd" }] }) }; } } });
  const res = await webSearch("x&host=evil", search); assert.equal(new URL(called).hostname, "search.test"); assert.deepEqual(res.results.map((x: any) => x.url), ["", ""]);
});

test("web_search keeps queries on the configured endpoint", async () => {
  const result = await webSearch("query", ctx("/tmp", {
    searchUrl: "https://search.test/search",
    deps: { ...deps(), fetch: async (_url, init) => {
      assert.equal(init.redirect, "manual");
      return { status: 302, headers: { location: "https://other.test/" }, body: "" };
    } },
  }));
  assert.match(result.error, /HTTP Error 302/);
});

test("outbound tool fetches carry the non-default reviewer User-Agent (#221/#252)", async () => {
  // Cloudflare bot-fight fronting self-hosted forges blocks the default
  // fetch/curl agents: every outbound tool request must identify itself.
  const seen: Array<Record<string, unknown> | undefined> = [];
  const fetchDep = async (_url: string, init?: { headers?: Record<string, string> }) => {
    seen.push(init?.headers);
    return { status: 200, body: JSON.stringify({ results: [] }) };
  };
  const fetched = await webFetch("https://github.com/", ctx("/tmp", { allowedHosts: ["github.com"], deps: { ...deps(), fetch: fetchDep, resolver: async () => ["93.184.216.34"] } }));
  assert.equal(fetched.error, undefined);
  const searched = await webSearch("q", ctx("/tmp", { searchUrl: "https://search.test/search", deps: { ...deps(), fetch: fetchDep } }));
  assert.equal(searched.error, undefined);
  assert.ok(seen.length >= 2, "both tool fetches must have issued a request");
  for (const headers of seen) {
    assert.equal(headers?.["User-Agent"], USER_AGENT);
    assert.notEqual(headers?.["User-Agent"], "undici");
  }
});

test("read_file masks a credential across the internal character cap", async () => fixture(async (root) => {
  fs.writeFileSync(path.join(root, "src.ts"), "x".repeat(11980) + "\nghp_" + "A".repeat(36));
  const read = await executeToolRequest("read_file", { path: "src.ts" }, ctx(root));
  assert.equal(read.status, "ok");
  assert.doesNotMatch(read.result.content, /ghp_/);
  assert.equal(read.result.truncated, true);
}));

test("pinned read_file stays within the wire budget and can resume at the next line", async () => fixture(async (root) => {
  const rows = Array.from({ length: 235 }, (_, i) => `${i + 1}: ${'"quoted text" '.repeat(7)}\n`);
  rows.push("236: later evidence\n");
  fs.writeFileSync(path.join(root, "source.txt"), rows.join(""));
  const cap = 12000;
  const { ctx: context } = trackingCtx(root, {
    sourceRevision: "a".repeat(40), trackedIndex: buildTrackedIndex("source.txt\0"), maxResponseBytes: cap,
  });
  let offset = 1;
  for (let page = 0; page < 4; page++) {
    const response = await executeToolRequest("read_file", { path: "source.txt", offset }, context);
    assert.equal(response.status, "ok");
    assert.ok(Buffer.byteLength(pyDumpsSorted(response)) <= cap);
    assert.equal(response.provenance.revision, context.sourceRevision);
    const { content, range, next_offset: nextOffset } = response.result;
    assert.ok(range.lines > 0);
    assert.equal(content, rows.slice(offset - 1, offset - 1 + range.lines).join(""));
    assert.equal(response.result.truncated, offset !== 1 || nextOffset !== undefined);
    if (nextOffset === undefined) {
      assert.equal(offset + range.lines, rows.length + 1);
      return;
    }
    assert.equal(nextOffset, offset + range.lines);
    offset = nextOffset;
  }
  assert.fail("the pinned read did not reach the last page");
}));

test("pinned read_file marks an oversized line and resumes on the following line", async () => fixture(async (root) => {
  const first = '"quoted" '.repeat(300);
  fs.writeFileSync(path.join(root, "source.txt"), `${first}\nlater evidence\n`);
  const cap = 512;
  const { ctx: context } = trackingCtx(root, {
    sourceRevision: "a".repeat(40), trackedIndex: buildTrackedIndex("source.txt\0"), maxResponseBytes: cap,
  });
  const page = await executeToolRequest("read_file", { path: "source.txt", limit: 1 }, context);
  assert.equal(page.status, "ok");
  assert.ok(Buffer.byteLength(pyDumpsSorted(page)) <= cap);
  assert.equal(page.result.partial_last_line, true);
  assert.equal(page.result.truncated, true);
  assert.ok(page.result.content.length > 0 && first.startsWith(page.result.content));
  assert.equal(page.result.next_offset, 2);
  const next = await executeToolRequest("read_file", { path: "source.txt", offset: page.result.next_offset }, context);
  assert.equal(next.result.content, "later evidence\n");
  assert.equal(next.result.next_offset, undefined);
}));

test("pinned read_file refuses a partial capture before masking", async () => fixture(async (root) => {
  fs.writeFileSync(path.join(root, "source.txt"), "capture-boundary-canary");
  const { ctx: context } = trackingCtx(root, {
    sourceRevision: "a".repeat(40), trackedIndex: buildTrackedIndex("source.txt\0"),
  });
  const response = await executeToolRequest("read_file", { path: "source.txt" }, {
    ...context,
    deps: {
      ...context.deps,
      runProcess: async options => ({ ...await context.deps.runProcess!(options), stdoutTruncated: true }),
    },
  });
  assert.equal(response.status, "error");
  assert.match(response.result.error, /exceeds the read capture limit/);
  assert.doesNotMatch(pyDumpsSorted(response), /capture-boundary-canary/);
}));

test("tool wrapper applies byte truncation and redaction", async () => fixture(async (root) => {
  const p = path.join(root, "sample.txt"); fs.writeFileSync(p, "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456 AKIA1234567890ABCDEF");
  const result = await executeToolRequest("read_file", { path: "sample.txt" }, ctx(root, { maxResponseBytes: 12000 }));
  assert.equal(result.status, "ok"); assert.match(result.result.content, /redacted:credential/); assert.doesNotMatch(result.result.content, /ghp_|AKIA/);
  assert.equal(result.result.truncated, false);
  const clipped = await executeToolRequest("web_fetch", { url: "https://github.com/" }, ctx(root, { maxResponseBytes: 5, allowedHosts: ["github.com"], deps: { ...deps(), fetch: async () => ({ status: 200, body: "abcdefgh" }), resolver: async () => ["93.184.216.34"] } }));
  assert.match(clipped.result.content, /\[truncated\]/);
  // The wrapper byte cap reports its own clip INTO the payload (#1657 round
  // 10): completeness is decided at the executor boundary, never guessed by
  // receipt or conversation layers from output size.
  assert.equal(clipped.result.truncated, true);
}));

test("executor payloads carry clip state from every stage: wrapper cap, fetch slice, transport capture (#1657 round 10)", async () => fixture(async (root) => {
  fs.writeFileSync(path.join(root, "big.txt"), "y".repeat(500));
  const wrapper = await executeToolRequest("read_file", { path: "big.txt" }, ctx(root, { maxResponseBytes: 64 }));
  assert.equal(wrapper.status, "ok");
  assert.equal(wrapper.result.truncated, true);
  assert.match(wrapper.result.content, /\[truncated\]$/);
  const whole = await executeToolRequest("read_file", { path: "big.txt" }, ctx(root));
  assert.equal(whole.result.truncated, false);
  // #1657 round 11: a DEFAULT whole-file read whose 12k-codepoint window
  // actually discards bytes is a clipped observation and says so — the
  // receipt layer carries only the path, no window identity, so an
  // unflagged slice would credit complete whole-path acquisition the
  // reviewer never saw. 12000 kept ASCII chars never trip the
  // 12000-byte wrapper cap, so this flag comes purely from the internal
  // slice — the executor cannot wait for a downstream layer to guess it.
  fs.writeFileSync(path.join(root, "huge.txt"), "z".repeat(50000));
  const sliceOnly = await executeToolRequest("read_file", { path: "huge.txt" }, ctx(root));
  assert.equal(sliceOnly.status, "ok");
  assert.equal(sliceOnly.result.truncated, true);
  assert.equal((sliceOnly.result.content as string).length, 12000);
  // A bounded request can still lose part of the requested window.
  const ranged = await executeToolRequest("read_file", { path: "huge.txt", offset: 1, limit: 1 }, ctx(root));
  assert.equal(ranged.status, "ok");
  assert.equal((ranged.result.content as string).length, 12000);
  assert.equal(ranged.result.truncated, true);
  const short = await executeToolRequest("read_file", { path: "big.txt", offset: 1, limit: 100 }, ctx(root));
  assert.deepEqual(short.result.range, { offset: 1, lines: 1, total_lines: 1 });
  assert.equal(short.result.truncated, false);
  // web_fetch: the fixed 10k-codepoint slice alone reports — an ASCII body
  // of 10000 kept chars never trips the default 12000-byte wrapper cap, so
  // a `truncated: false` here would hide fetched-and-discarded bytes behind
  // a "complete" acquisition receipt.
  const sliced = await executeToolRequest("web_fetch", { url: "https://github.com/" }, ctx(root, {
    allowedHosts: ["github.com"],
    deps: { ...deps(), fetch: async () => ({ status: 200, body: "x".repeat(10500) }), resolver: async () => ["93.184.216.34"] },
  }));
  assert.equal(sliced.status, "ok");
  assert.equal(sliced.result.truncated, true);
  // Neither stage clips ⇒ the acquisition stays complete (pin 9).
  const clean = await executeToolRequest("web_fetch", { url: "https://github.com/" }, ctx(root, {
    allowedHosts: ["github.com"],
    deps: { ...deps(), fetch: async () => ({ status: 200, body: "short body" }), resolver: async () => ["93.184.216.34"] },
  }));
  assert.equal(clean.result.truncated, false);
  // #1782: with no redirect there is no terminal-URL fact — the envelope
  // stays byte-identical to the pre-#1782 payload, with NO `finalUrl` key.
  assert.deepEqual(Object.keys(clean.result).sort(), ["content", "truncated"]);
  // Process-runner capture loss reaches the payload even when the wrapper
  // cap never fired on the (short) captured remainder.
  const captureDeps = {
    env: {},
    runProcess: async () => ({
      status: "exited", exitCode: 0, signal: null, stdout: Buffer.from(" M big.txt"), stderr: Buffer.from(""),
      stdoutTruncated: true, stderrTruncated: false, durationMs: 1, termination: null,
    }),
  } as any;
  const capture = await executeToolRequest("run_command", { command: "git_status_short" }, ctx(root, { deps: captureDeps }));
  assert.equal(capture.status, "ok");
  assert.equal(capture.result.truncated, true);
  const cleanCapture = await executeToolRequest("run_command", { command: "git_status_short" }, ctx(root));
  assert.equal(cleanCapture.result.truncated, false);
  // gh_api non-Contents JSON response cap.
  const api = await executeToolRequest("gh_api", { endpoint: "repos/o/r/pulls/1" },
    ctx(root, { maxResponseBytes: 32, allowedGhRepos: ["o/r"], deps: { ...deps(), ghApi: async () => ({ data: { note: "z".repeat(400) } }) } }));
  assert.equal(api.status, "ok");
  assert.equal(api.result.truncated, true);
  const cleanApi = await executeToolRequest("gh_api", { endpoint: "repos/o/r/pulls/1" },
    ctx(root, { allowedGhRepos: ["o/r"], deps: { ...deps(), ghApi: async () => ({ data: { number: 1 } }) } }));
  assert.equal(cleanApi.result.truncated, false);
  // web_search serialization cap.
  const search = await executeToolRequest("web_search", { query: "example-pkg 1.2.3 security advisory CVE" },
    ctx(root, { maxResponseBytes: 64, searchUrl: "https://search.test/search", deps: { ...deps(), fetch: async () => ({ status: 200, body: JSON.stringify({ results: [{ title: "t", url: "https://a.test/x", content: "s".repeat(400) }] }) }) } }));
  assert.equal(search.status, "ok");
  assert.equal(search.result.truncated, true);
}));

test("web_fetch treats non-2xx final responses as errors, never evidence", async () => {
  const context = (status: number, body: string) => ctx("/tmp", {
    allowedHosts: ["github.com"],
    deps: { ...deps(), fetch: async () => ({ status, body }), resolver: async () => ["93.184.216.34"] },
  });
  const notFound = await webFetch("https://github.com/missing", context(404, '{"message":"Not Found"}'));
  assert.equal(notFound.error, "HTTP Error 404: Not Found");
  assert.equal(notFound.content, undefined);
  const serverError = await webFetch("https://github.com/boom", context(500, "explode"));
  assert.equal(serverError.error, "HTTP Error 500: Internal Server Error");
  // A JSON error body must not leak through as content.
  assert.equal(serverError.content, undefined);
  // A 200 body is still evidence.
  const ok = await webFetch("https://github.com/ok", context(200, "release notes"));
  assert.deepEqual(ok, { content: "release notes", truncated: false });
  // 3xx that is not a redirect (e.g. 304 Not Modified) fails like urllib.
  const notModified = await webFetch("https://github.com/etag", context(304, ""));
  assert.equal(notModified.error, "HTTP Error 304: Not Modified");
});

test("web_fetch preserves success across an allowed redirect and fail-closes on a disallowed one", async () => {
  let called = 0;
  const allowed = ctx("/tmp", {
    allowedHosts: ["github.com", "api.github.com"],
    deps: {
      ...deps(),
      resolver: async () => ["93.184.216.34"],
      fetch: async (url: string) => {
        called++;
        if (called === 1) return { status: 302, headers: { location: "https://api.github.com/real" }, body: "" };
        assert.equal(url, "https://api.github.com/real");
        return { status: 200, body: "final body" };
      },
    },
  });
  // #1782: a redirected fetch reports the executor-attested terminal URL.
  assert.deepEqual(await webFetch("https://github.com/start", allowed), {
    content: "final body", truncated: false, finalUrl: "https://api.github.com/real",
  });
  const disallowed = ctx("/tmp", {
    allowedHosts: ["github.com"],
    deps: { ...deps(), fetch: async () => ({ status: 302, headers: { location: "https://evil.example/" }, body: "" }), resolver: async () => ["93.184.216.34"] },
  });
  assert.match((await webFetch("https://github.com/pivot", disallowed)).error!, /Redirect to disallowed host: evil\.example/);
});

test("web_fetch refuses a link-local literal host before any transport call", async () => {
  let called = 0;
  const res = await webFetch("http://169.254.169.254/latest/meta-data/", ctx("/tmp", {
    allowedHosts: ["169.254.169.254"],
    deps: { ...deps(), fetch: async () => { called++; return { status: 200, body: "secret" }; } },
  }));
  assert.match(String(res.error), /non-public/);
  assert.equal(called, 0);
});

test("web_fetch refuses a private DNS answer for an allowlisted host before any transport call", async () => {
  let called = 0;
  const res = await webFetch("https://github.com/", ctx("/tmp", {
    allowedHosts: ["github.com"],
    deps: { ...deps(), fetch: async () => { called++; return { status: 200, body: "x" }; }, resolver: async () => ["10.0.0.5"] },
  }));
  assert.match(String(res.error), /Host resolves to non-public addresses: github\.com/);
  assert.equal(called, 0);
});

test("web_fetch fails closed on a mixed public+private DNS answer", async () => {
  let called = 0;
  const res = await webFetch("https://github.com/", ctx("/tmp", {
    allowedHosts: ["github.com"],
    deps: { ...deps(), fetch: async () => { called++; return { status: 200, body: "x" }; }, resolver: async () => ["93.184.216.34", "10.0.0.9"] },
  }));
  assert.match(String(res.error), /Host resolves to non-public addresses: github\.com/);
  assert.equal(called, 0);
});

test("web_fetch fails closed when the resolver throws", async () => {
  let called = 0;
  const res = await webFetch("https://github.com/", ctx("/tmp", {
    allowedHosts: ["github.com"],
    deps: { ...deps(), fetch: async () => { called++; return { status: 200, body: "x" }; }, resolver: async () => { throw new Error("resolver down"); } },
  }));
  assert.match(String(res.error), /Host resolves to non-public addresses: github\.com/);
  assert.equal(called, 0);
});

test("web_fetch refuses a redirect to a non-public host after one gated public hop", async () => {
  let called = 0;
  const seen: string[] = [];
  const res = await webFetch("https://github.com/start", ctx("/tmp", {
    allowedHosts: ["github.com", "169.254.169.254"],
    deps: {
      ...deps(),
      resolver: async () => ["93.184.216.34"],
      fetch: async (url: string) => {
        called++;
        seen.push(url);
        if (called === 1) return { status: 302, headers: { location: "http://169.254.169.254/x" }, body: "" };
        return { status: 200, body: "should not be reached" };
      },
    },
  }));
  assert.match(String(res.error), /Redirect to non-public host: 169\.254\.169\.254/);
  assert.equal(called, 1);
  assert.deepEqual(seen, ["https://github.com/start"]);
});

test("web_fetch still succeeds end-to-end when every hop resolves public", async () => {
  let called = 0;
  const res = await webFetch("https://github.com/start", ctx("/tmp", {
    allowedHosts: ["github.com", "api.github.com"],
    deps: {
      ...deps(),
      resolver: async () => ["93.184.216.34"],
      fetch: async (url: string) => {
        called++;
        if (called === 1) return { status: 302, headers: { location: "https://api.github.com/real" }, body: "" };
        assert.equal(url, "https://api.github.com/real");
        return { status: 200, body: "final body" };
      },
    },
  }));
  assert.deepEqual(res, { content: "final body", truncated: false, finalUrl: "https://api.github.com/real" });
  assert.equal(called, 2);
});

test("#1782: web_fetch reports the terminal URL of an organic GHCR package redirect chain", async () => {
  // The REAL chain captured against ghcr.io 2026-11-22: the registry 303s
  // the package path to GitHub's repository-independent package URL, which
  // resolves to the pkgs page OF the associated repository. The executor
  // re-validates every hop against the allowlist and reports the terminal
  // URL — the fact `registryRedirectSourceMapping` reads the artifact→
  // source mapping off. A direct fetch (no hop) stays byte-identical to the
  // pre-#1782 payload: NO `finalUrl` key.
  const html = "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<title>Package unifi-network-mcp · GitHub</title>";
  const hops = new Map<string, NetworkResponse>([
    ["https://ghcr.io/sirkirby/unifi-network-mcp", { status: 303, headers: { location: "https://github.com/-/sirkirby/packages/container/package/unifi-network-mcp" }, body: "" }],
    ["https://github.com/-/sirkirby/packages/container/package/unifi-network-mcp", { status: 302, headers: { location: "https://github.com/sirkirby/unifi-mcp/pkgs/container/unifi-network-mcp" }, body: "" }],
    ["https://github.com/sirkirby/unifi-mcp/pkgs/container/unifi-network-mcp", { status: 200, body: html }],
  ]);
  const context = ctx("/tmp", {
    allowedHosts: ["ghcr.io", "github.com"],
    deps: {
      ...deps(),
      resolver: async () => ["140.82.112.22"],
      fetch: async (url: string) => hops.get(url) ?? { status: 404, body: "" },
    },
  });
  const res = await webFetch("https://ghcr.io/sirkirby/unifi-network-mcp", context);
  assert.equal(res.error, undefined);
  assert.equal(res.content, html);
  assert.equal(res.truncated, false);
  assert.equal(res.finalUrl, "https://github.com/sirkirby/unifi-mcp/pkgs/container/unifi-network-mcp");
  // The production wiring, not just the unit: the ledger consumes the
  // EXECUTOR ENVELOPE payload, so the terminal URL must survive the
  // executeToolRequest wrapper (mask + byte cap) unchanged (#1782 review).
  const envelope = await executeToolRequest("web_fetch", { url: "https://ghcr.io/sirkirby/unifi-network-mcp" }, context);
  assert.equal(envelope.status, "ok");
  assert.deepEqual(envelope.result, {
    content: html, truncated: false, finalUrl: "https://github.com/sirkirby/unifi-mcp/pkgs/container/unifi-network-mcp",
  });
});

test("#252: a hostile redirect terminal is echoed bounded and never widens past the allowlist", async () => {
  // The terminal URL passes the SAME redactor as the payload body before its
  // bounded slice (#1782 review round: the echo must not carry a credential
  // past the masker), so the boundary itself is pinned: a Location carrying
  // userinfo, a secret-shaped token, or an over-long path survives only as a
  // bounded, redacted echo of an allowlisted, resolver-gated host — never a
  // second fetch, never an un-allowlisted surface, and never a credential
  // the tool itself holds (those travel only in auth headers).
  const long = "a".repeat(2000);
  const hops = new Map<string, NetworkResponse>([
    ["https://ghcr.io/o/x", { status: 303, headers: { location: `https://tok@github.com/${long}` }, body: "" }],
    [`https://tok@github.com/${long}`, { status: 200, body: "body" }],
  ]);
  const res = await webFetch("https://ghcr.io/o/x", ctx("/tmp", {
    allowedHosts: ["ghcr.io", "github.com"],
    deps: {
      ...deps(),
      resolver: async () => ["140.82.112.22"],
      fetch: async (url: string) => hops.get(url) ?? { status: 404, body: "" },
    },
  }));
  assert.equal(res.error, undefined);
  assert.equal(res.finalUrl, `https://tok@github.com/${long}`.slice(0, 1024));
  assert.equal((res.finalUrl as string).length, 1024);
  // The redactor's own boundary token, echoed through both the unit and the
  // production envelope: a Location query carrying a credential-shaped value
  // reaches the conversation ONLY as the `[REDACTED]` echo — and the masked
  // terminal then fails the ledger's exact-URL grammar closed, it can never
  // launder the unmasked URL back into an acquisition fact.
  const poisoned = new Map<string, NetworkResponse>([
    ["https://ghcr.io/o/x", { status: 303, headers: { location: "https://github.com/o/r/pkgs?token=ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456" }, body: "" }],
    ["https://github.com/o/r/pkgs?token=ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456", { status: 200, body: "body" }],
  ]);
  const poisonedContext = ctx("/tmp", {
    allowedHosts: ["ghcr.io", "github.com"],
    deps: {
      ...deps(),
      resolver: async () => ["140.82.112.22"],
      fetch: async (url: string) => poisoned.get(url) ?? { status: 404, body: "" },
    },
  });
  const masked = await webFetch("https://ghcr.io/o/x", poisonedContext);
  assert.equal(masked.error, undefined);
  assert.equal(masked.finalUrl, "https://github.com/o/r/pkgs?[REDACTED]");
  const poisonedEnvelope = await executeToolRequest("web_fetch", { url: "https://ghcr.io/o/x" }, poisonedContext);
  assert.equal(poisonedEnvelope.status, "ok");
  assert.equal((poisonedEnvelope.result as { finalUrl?: string }).finalUrl, "https://github.com/o/r/pkgs?[REDACTED]");
  // A pivot host the allowlist refuses still fails closed with no body.
  const hostile = await webFetch("https://ghcr.io/o/x", ctx("/tmp", {
    allowedHosts: ["ghcr.io"],
    deps: {
      ...deps(),
      resolver: async (host: string) => (host === "evil.example" ? ["93.184.216.34"] : ["140.82.112.22"]),
      fetch: async () => ({ status: 302, headers: { location: "https://evil.example/steal" }, body: "" }),
    },
  }));
  assert.match(String(hostile.error), /Redirect to disallowed host: evil\.example/);
  assert.equal(hostile.finalUrl, undefined);
});

test("web_search treats non-2xx as errors even when the body is a valid JSON error object", async () => {
  const context = (status: number, body: string) => ctx("/tmp", {
    searchUrl: "https://search.test/search",
    deps: { ...deps(), fetch: async () => ({ status, body }) },
  });
  const notFound = await webSearch("x", context(404, JSON.stringify({ error: "not found" })));
  assert.equal(notFound.error, "HTTP Error 404: Not Found");
  assert.equal(notFound.results, undefined);
  const serverError = await webSearch("x", context(500, JSON.stringify({ results: [{ title: "poison" }] })));
  assert.equal(serverError.error, "HTTP Error 500: Internal Server Error");
  assert.equal(serverError.results, undefined);
  // 2xx JSON results still parse and sanitize.
  const ok = await webSearch("x", context(200, JSON.stringify({ results: [{ title: "t", url: "https://a.test/x", content: "s" }] })));
  assert.deepEqual(ok, { results: [{ title: "t", url: "https://a.test/x", snippet: "s" }] });
});

function scriptedProcess(exitCodes: number[], stdout = "") {
  const argvs: string[][] = [];
  const runProcess = async (options: any) => {
    argvs.push([options.file, ...options.args]);
    const exitCode = exitCodes[Math.min(argvs.length, exitCodes.length) - 1]!;
    return { status: "exited", exitCode, signal: null, stdout: Buffer.from(exitCode === 0 ? stdout : ""), stderr: Buffer.from(exitCode > 1 ? "fatal: Unmatched (" : ""), stdoutTruncated: false, stderrTruncated: false, durationMs: 1, termination: null } as any;
  };
  return { argvs, deps: { env: {}, runProcess } as any };
}

test("grep pages use one-based record offsets and keep sensitive file counts private", async () => fixture(async root => {
  const file = "a\nb.ts";
  fs.writeFileSync(path.join(root, file), "foo\nfoo\n");
  fs.writeFileSync(path.join(root, ".env"), "foo\n");
  const grep = (stdout: string, args: object) => executeToolRequest("git_grep", { pattern: "foo", ...args },
    { workspaceRoot: root, deps: scriptedProcess([0], stdout).deps });
  const raw = `.env\u00001\n${file}\u00002\n`;
  const counts = await grep(raw, { mode: "counts" });
  assert.equal(counts.provenance.representation, "untrusted_text");
  assert.deepEqual(counts.result.counts, [{ redacted: true }, { path: file, count: 2 }]);
  assert.deepEqual((await grep(raw, { mode: "counts", offset: 2 })).result,
    { counts: [{ path: file, count: 2 }], truncated: true, total: 2 });
  assert.deepEqual((await grep("a.ts\u00001\u0000foo\na.ts\u00002\u0000foo\n", { offset: 2 })).result,
    { matches: ["a.ts:2:[redacted: sensitive path]"], truncated: true, total: 2 });
  assert.equal((await grep(raw, { offset: 0 })).status, "error");
  const rows = `${file}\u00002\n`.repeat(60);
  const page = await executeToolRequest("git_grep", { pattern: "foo", mode: "counts", offset: 3 },
    { workspaceRoot: root, maxResponseBytes: 512, deps: scriptedProcess([0], rows).deps });
  assert.ok(page.result.counts.length > 0 && page.result.counts.length < 58);
  assert.equal(page.result.next_offset, 3 + page.result.counts.length);
  assert.ok(Buffer.byteLength(pyDumpsSorted(page)) <= 512);
}));

test("git_grep byte-capped pages advance across quoted and oversized matches", async () => fixture(async (root) => {
  const records = [
    ...Array.from({ length: 5 }, (_, i) => {
      const file = `quoted-${i}.txt`;
      fs.writeFileSync(path.join(root, file), `needle "${String(i).repeat(220)}"\n`);
      return `${file}\0${i + 1}\0needle "${String(i).repeat(220)}"\n`;
    }),
    (() => {
      fs.writeFileSync(path.join(root, "oversized.txt"), `needle "${"x".repeat(1800)}"\n`);
      return `oversized.txt\0${7}\0needle "${"x".repeat(1800)}"\n`;
    })(),
    (() => {
      fs.writeFileSync(path.join(root, "after.txt"), 'needle "after"\n');
      return `after.txt\0${8}\0needle "after"\n`;
    })(),
  ];
  const stdout = records.join("");
  const cap = 900;
  let offset = 1;
  const returned: string[] = [];
  for (let pageNo = 0; pageNo < records.length; pageNo += 1) {
    const page = await executeToolRequest("git_grep", { pattern: "needle", offset }, {
      workspaceRoot: root, maxResponseBytes: cap, deps: scriptedProcess([0], stdout).deps,
    });
    assert.equal(page.status, "ok");
    assert.equal(page.result.truncated, true, "paged or byte-clipped results must remain marked incomplete");
    assert.ok(Buffer.byteLength(pyDumpsSorted(page), "utf8") <= cap);
    assert.ok(Array.isArray(page.result.matches));
    returned.push(...page.result.matches);
    if (page.result.next_offset === undefined) break;
    assert.ok(page.result.next_offset > offset, "pagination cursor must advance, including after an oversized line");
    offset = page.result.next_offset;
  }
  assert.equal(returned.length, records.length);
  for (let i = 0; i < records.length; i += 1) {
    const expectedPrefix = i === 5 ? "oversized.txt:7:needle" : i === 6 ? 'after.txt:8:needle "after"' : `quoted-${i}.txt:${i + 1}:needle`;
    assert.ok(returned[i]?.startsWith(expectedPrefix), `record ${i} should appear once in order`);
  }
  assert.equal(returned.filter((line) => line.startsWith("oversized.txt:7:")).length, 1);
  assert.equal(returned.filter((line) => line.startsWith("after.txt:8:")).length, 1);
}));

test("git grep distinguishes an empty result from a clipped match set", async () => fixture(async (root) => {
  fs.writeFileSync(path.join(root, "a.py"), "foo\nfoo\n");
  const grep = (stdout: string) => executeToolRequest("git_grep", { pattern: "foo", max_results: 1 },
    { workspaceRoot: root, deps: scriptedProcess([stdout ? 0 : 1], stdout).deps });
  const line = "a.py\0" + "1\0foo\n";
  assert.deepEqual((await grep("")).result, { matches: [], truncated: false });
  assert.deepEqual((await grep(line)).result, { matches: ["a.py:1:foo"], truncated: false });
  assert.deepEqual((await grep(line + line)).result, { matches: ["a.py:1:foo"], truncated: true, total: 2, next_offset: 2 });
}));

test("git grep uses extended regex and retries an invalid pattern as a fixed string", async () => fixture(async (root) => {
  fs.mkdirSync(path.join(root, "sub"));
  fs.writeFileSync(path.join(root, "a.sh"), "apply() {\n"); fs.writeFileSync(path.join(root, "a.py"), "x = foo(1)\n");
  const ok = scriptedProcess([0], "a.sh\0" + "1\0" + "apply() {\n");
  const res = await gitGrep("A|B", { workspaceRoot: root, deps: ok.deps });
  assert.deepEqual(res, { matches: ["a.sh:1:apply() {"], truncated: false });
  assert.deepEqual(ok.argvs, [["git", "grep", "-n", "-z", "-E", "-e", "A|B", "--", "."]]);
  const retry = scriptedProcess([128, 0], "a.py\0" + "1\0" + "x = foo(1)\n");
  const scoped = await gitGrep("foo(", { workspaceRoot: root, deps: retry.deps }, "sub");
  assert.equal(retry.argvs.length, 2);
  assert.deepEqual(retry.argvs[0]!.slice(0, 7), ["git", "grep", "-n", "-z", "-E", "-e", "foo("]);
  assert.deepEqual(retry.argvs[1], retry.argvs[0]!.map((a) => (a === "-E" ? "-F" : a)));
  assert.equal(retry.argvs[1]![7], "--");
  assert.deepEqual(scoped, { matches: ["a.py:1:x = foo(1)"], truncated: false, note: "pattern is not a valid extended regex; searched as a fixed string" });
  const dispatched = await executeToolRequest("git_grep", { pattern: "foo(" }, { workspaceRoot: root, deps: scriptedProcess([128, 0], "a.py\0" + "1\0" + "x = foo(1)\n").deps });
  assert.equal(dispatched.result.note, "pattern is not a valid extended regex; searched as a fixed string");
  const failed = await gitGrep("foo(", { workspaceRoot: root, deps: scriptedProcess([128, 128]).deps });
  assert.match(failed.error, /git grep failed: fatal: Unmatched/);
}));

test("workspace tools expose only the committed tree when a tracked index is present", async () => fixture(async (root) => {
  fs.mkdirSync(path.join(root, "src")); fs.mkdirSync(path.join(root, "scratch"));
  fs.writeFileSync(path.join(root, "src", "app.py"), "x = 1\n");
  fs.writeFileSync(path.join(root, "pr.json"), "{}\n");
  fs.writeFileSync(path.join(root, "scratch", "review-corpus.md"), "x\n");
  const trackedIndex = buildTrackedIndex("src/app.py\0");
  assert.deepEqual([...trackedIndex.dirs], ["src"]);
  const tracked = ctx(root, { trackedIndex });
  assert.deepEqual(listTree(".", tracked).entries, [{ path: "src", type: "dir" }, { path: "src/app.py", type: "file" }]);
  assert.deepEqual(findFiles("*", tracked).files, ["src/app.py"]);
  assert.equal(listTree("pr.json", tracked).error, UNTRACKED_PATH_ERROR);
  assert.equal((await readFile("pr.json", tracked)).error, UNTRACKED_PATH_ERROR);
  assert.equal((await readFile("src/app.py", tracked)).content, "x = 1\n");
  const unfiltered = ctx(root);
  assert.deepEqual(findFiles("*.json", unfiltered).files, ["pr.json"]);
  assert.equal((await readFile("pr.json", unfiltered)).content, "{}\n");
}));

test("pinned file discovery uses the committed index without walking the checkout", async () => fixture((root) => {
  fs.mkdirSync(path.join(root, "local-only"));
  fs.writeFileSync(path.join(root, "local-only", "noise.ts"), "local");
  const trackedIndex = buildTrackedIndex("committed/absent.ts\0nested/keep.json\0");
  const pinned = ctx(root, { sourceRevision: "a".repeat(40), trackedIndex });
  assert.deepEqual(findFiles("*", pinned).files, ["committed/absent.ts", "nested/keep.json"]);
  assert.deepEqual(findFiles("*.json", pinned, "nested").files, ["nested/keep.json"]);
  assert.equal(findFiles("*", ctx(root, { sourceRevision: "a".repeat(40) })).error, "Pinned repository index unavailable");
  assert.equal(listTree(".", ctx(root, { sourceRevision: "a".repeat(40) })).error, "Pinned repository index unavailable");
  assert.deepEqual(listTree(".", pinned).entries, [
    { path: "committed", type: "dir" },
    { path: "committed/absent.ts", type: "file" },
    { path: "nested", type: "dir" },
    { path: "nested/keep.json", type: "file" },
  ]);
  assert.equal(listTree("committed/absent.ts", pinned).entries[0].path, "committed/absent.ts");
  assert.equal(findFiles("*", pinned, "../").error, UNTRACKED_PATH_ERROR);
  assert.equal(listTree("../", pinned).error, UNTRACKED_PATH_ERROR);
  const oid = "b".repeat(40);
  const tree = [
    ...[".env", "folder/secret.pem", "dispatches/file", ".git/config", "safe/readme"].map((name) => `100644 blob ${oid}\t${name}`),
    `120000 blob ${oid}\tsafe/link`, `160000 commit ${oid}\tsafe/submodule`, "",
  ].join("\0");
  const guarded = ctx(root, { sourceRevision: "a".repeat(40), trackedIndex: buildTrackedIndex(tree, true) });
  assert.deepEqual(findFiles("*", guarded).files, ["safe/readme"]);
  assert.deepEqual(listTree(".", guarded).entries, [{ path: "safe", type: "dir" }, { path: "safe/readme", type: "file" }]);
}));

test("source-derived tools attach evidence provenance (#1015)", async () => fixture(async (root) => {
  const revision = "a".repeat(40);

  // A real credential in committed source is sanitized; provenance says so.
  fs.writeFileSync(path.join(root, "creds.ts"), 'const k = "ghp_' + "A".repeat(36) + '";\n');
  const sanitizedCtx = trackingCtx(root, { sourceRevision: revision });
  const sanitized = await executeToolRequest("read_file", { path: "creds.ts" }, sanitizedCtx.ctx);
  assert.equal(sanitized.status, "ok");
  assert.doesNotMatch(sanitized.result.content, /ghp_/);
  assert.ok(sanitized.result.content.includes(REDACTED_SOURCE));
  assert.equal(sanitized.provenance.representation, "sanitized_source");
  assert.equal(sanitized.provenance.synthesized, true);
  assert.ok(sanitized.provenance.redactionCount >= 1);
  assert.equal(sanitized.provenance.file, "creds.ts");
  assert.equal(sanitized.provenance.revision, revision);
  // The bound read routes through `git show <rev>:<path>` — committed bytes
  // are byte-identical to the disk content the masker saw.
  assert.ok(sanitizedCtx.argvs.some((argv) => argv[0] === "git" && argv[1] === "show"));

  // A secret-named key assigned a code expression is NOT a credential (#876):
  // committed source, zero redactions.
  fs.writeFileSync(path.join(root, "config.ts"), "apiKey: config.apiKey\n");
  const committedCtx = trackingCtx(root, { sourceRevision: revision });
  const committed = await executeToolRequest("read_file", { path: "config.ts" }, committedCtx.ctx);
  assert.equal(committed.result.content, "apiKey: config.apiKey\n");
  assert.equal(committed.provenance.representation, "committed_source");
  assert.equal(committed.provenance.redactionCount, 0);
  assert.equal(committed.provenance.synthesized, false);

  // A literal `[REDACTED]` in committed source is distinguishable from a
  // sanitizer-inserted marker: it stays committed source with count 0.
  fs.writeFileSync(path.join(root, "literal.ts"), 'const m = "[REDACTED]";\n');
  const literalCtx = trackingCtx(root, { sourceRevision: revision });
  const literal = await executeToolRequest("read_file", { path: "literal.ts" }, literalCtx.ctx);
  assert.equal(literal.result.content, 'const m = "[REDACTED]";\n');
  assert.equal(literal.provenance.representation, "committed_source");
  assert.equal(literal.provenance.redactionCount, 0);
}));

test("gh_api Contents provenance records the blob sha as the revision (#1015)", async () => {
  const sha = "b".repeat(40);
  const secretText = "token: ghp_" + "A".repeat(36) + "\n";
  const payload = {
    type: "file", encoding: "base64", path: "cfg.yml", sha, size: Buffer.byteLength(secretText),
    content: Buffer.from(secretText, "utf8").toString("base64"),
  };
  const res = await executeToolRequest("gh_api", { endpoint: "repos/o/r/contents/cfg.yml" },
    ctx("/tmp", {
      allowedGhRepos: ["o/r"],
      sourceRevision: "c".repeat(40),
      deps: { ...deps(), ghApi: async () => ({ data: payload }) },
    }));
  assert.equal(res.status, "ok");
  assert.match(res.result.content, /redacted:credential/);
  assert.equal(res.provenance.representation, "sanitized_source");
  assert.equal(res.provenance.file, "cfg.yml");
  assert.equal(res.provenance.revision, sha);
});

test("non-source tools carry no provenance (#1015)", async () => fixture(async (root) => {
  fs.writeFileSync(path.join(root, "a.txt"), "x");
  const res = await executeToolRequest("find_files", { pattern: "*" }, ctx(root, { sourceRevision: "a".repeat(40), trackedIndex: buildTrackedIndex("a.txt\0") }));
  assert.equal(res.status, "ok");
  assert.equal(res.provenance, undefined);
}));

test("source reads bind to the committed tree, never the working tree (#1015 regression)", async () => {
  // The blocker this test exists to keep fixed: a checkout at HEAD may have
  // tracked files modified on disk during build/test/preparation. The
  // provenance the model sees MUST be byte-true to the revision it claims;
  // otherwise `authorizesLiteralClaim(provenance, HEAD)` could succeed for a
  // literal that does not exist at HEAD. This regression test stands up a
  // real git repo, commits a tracked file, mutates the file on disk, and
  // asserts that the returned bytes equal the committed blob and that the
  // provenance is `committed_source` for the bound revision. It is the only
  // regression test that does not mock `git show` — the assertion is that
  // `git show <rev>:<path>` is what reaches the masker.
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "bound-read-"));
  const root = path.join(base, "r");
  fs.mkdirSync(root);
  const cp = require("node:child_process") as typeof import("node:child_process");
  const runGit = (args: string[]): { status: number; out: string; err: string } => {
    const r = cp.spawnSync(
      "git",
      // `-c commit.gpgsign=false`: the fixture commit is local and
      // unsigned by contract — the operator's global signing setup (SSH
      // signing through a hardware agent) must never reach into a
      // fixture, and the agent's refusal must not fail the regression.
      ["-c", "commit.gpgsign=false", ...args],
      {
        cwd: root,
        env: { ...process.env, GIT_AUTHOR_NAME: "x", GIT_AUTHOR_EMAIL: "x@x", GIT_COMMITTER_NAME: "x", GIT_COMMITTER_EMAIL: "x@x" },
        encoding: "buffer",
      },
    );
    return { status: r.status ?? 0, out: r.stdout?.toString("utf8") ?? "", err: r.stderr?.toString("utf8") ?? "" };
  };
  // Direct subprocess wrapper that bypasses the pgrep preflight (which
  // refuses to launch under test sandboxes) so the regression test runs the
  // same `git show <rev>:<path>` / `git grep <rev>` the production code path
  // calls. The wrapper is byte-exact in args/cwd, so the bytes the masker
  // sees are the literal bytes of the committed tree.
  const directRunProcess = async (options: any): Promise<any> => {
    // The caller's env is the tool env (empty in these fixtures), not the
    // process environment. Production never merges process.env at spawn —
    // PATH arrives via the buildChildEnv allowlist — so this fixture merge
    // stands in for "the allowlisted env would have contained PATH".
    const r = cp.spawnSync(options.file, options.args ?? [], { cwd: options.cwd, env: { ...process.env, ...options.env }, encoding: "buffer" });
    return {
      status: r.error ? "spawn_error" : "exited",
      exitCode: r.status ?? null,
      signal: r.signal ?? null,
      stdout: r.stdout ?? Buffer.from(""),
      stderr: r.stderr ?? Buffer.from(""),
      stdoutTruncated: false,
      stderrTruncated: false,
      durationMs: 1,
      termination: null,
      launchError: r.error?.message,
    };
  };
  try {
    runGit(["init", "-q"]);
    runGit(["config", "user.email", "x@x"]);
    runGit(["config", "user.name", "x"]);
    const committed = "const COMMITTED = 'alpha';\n";
    fs.writeFileSync(path.join(root, "src.ts"), committed);
    fs.writeFileSync(path.join(root, ".gitignore"), "");
    runGit(["add", "src.ts"]);
    runGit(["commit", "-q", "-m", "init"]);
    const head = runGit(["rev-parse", "HEAD"]).out.trim();
    assert.match(head, /^[0-9a-f]{40}$/, "git rev-parse HEAD must return a full SHA");

    // Working-tree mutation that is NOT in HEAD's tree. The review pipeline
    // must never see these bytes stamped as committed_source @ HEAD.
    const mutated = "const WORKING_TREE_LITERAL = 'phantom';\nconst COMMITTED = 'alpha';\n";
    fs.writeFileSync(path.join(root, "src.ts"), mutated);

    const tracked = buildTrackedIndex("src.ts\0");
    const context: ToolContext = { workspaceRoot: root, trackedIndex: tracked, sourceRevision: head, deps: { env: {}, runProcess: directRunProcess } };
    const res = await readFile("src.ts", context);
    assert.equal(res.error, undefined);
    assert.equal(res.committed, true, "bound read must route through git show");
    assert.equal(res.content, committed, "read_file must return the committed blob, not the working-tree mutation");
    const toolRes = await executeToolRequest("read_file", { path: "src.ts" }, context);
    assert.equal(toolRes.status, "ok");
    assert.equal(toolRes.provenance.representation, "committed_source");
    assert.equal(toolRes.provenance.file, "src.ts");
    assert.equal(toolRes.provenance.revision, head);
    assert.equal(toolRes.provenance.synthesized, false);

    // The downstream verifier contract: a literal that exists ONLY in the
    // working tree (the mutation) must NOT authorize against the bound
    // provenance, because the bytes the masker saw are the committed bytes
    // — the mutation was never seen. A literal that DOES exist at HEAD must
    // authorize. (We mirror the policy primitives here; the contract is
    // what matters, not the specific helper.)
    const committedLiteral = "alpha";
    const phantomLiteral = "phantom";
    assert.ok(res.content.includes(committedLiteral));
    assert.ok(!res.content.includes(phantomLiteral), "the working-tree mutation must not reach the model");
    assert.equal(
      toolRes.provenance.representation === "committed_source"
        && !toolRes.provenance.synthesized
        && toolRes.provenance.revision === head,
      true,
      "provenance must satisfy the literal-claim contract",
    );

    // Untouched tracked file still binds correctly.
    fs.writeFileSync(path.join(root, "untouched.ts"), "untouched bytes\n");
    runGit(["add", "untouched.ts"]);
    runGit(["commit", "-q", "-m", "untouched"]);
    const head2 = runGit(["rev-parse", "HEAD"]).out.trim();
    const tracked2 = buildTrackedIndex("src.ts\0untouched.ts\0");
    const ctx2: ToolContext = { workspaceRoot: root, trackedIndex: tracked2, sourceRevision: head2, deps: { env: {}, runProcess: directRunProcess } };
    const unt = await readFile("untouched.ts", ctx2);
    assert.equal(unt.error, undefined);
    assert.equal(unt.content, "untouched bytes\n");
    assert.equal(unt.committed, true);

    // Untracked file: the existing UNTRACKED_PATH_ERROR check fires before
    // the bound read runs (the trackedIndex membership is the gate); the
    // bound read must not relax that.
    fs.writeFileSync(path.join(root, "loose.ts"), "loose");
    const looseRes = await executeToolRequest("read_file", { path: "loose.ts" }, ctx2);
    assert.equal(looseRes.result.error, UNTRACKED_PATH_ERROR);

    // File removed in a later revision: a read against the new HEAD where
    // the file no longer exists in the tree must NEVER serve working-tree
    // bytes as if they were that revision's. A PINNED revision that cannot
    // serve the file refuses outright — the checkout is another tree's
    // bytes. The degraded working-tree fallback exists only for UNPINNED
    // reads, where no revision is claimed; even there the provenance is
    // `untrusted_text` and `authorizesLiteralClaim` cannot succeed against it.
    fs.writeFileSync(path.join(root, "outdated.ts"), "canonical\n");
    runGit(["add", "outdated.ts"]);
    runGit(["commit", "-q", "-m", "add outdated"]);
    fs.rmSync(path.join(root, "outdated.ts"));
    runGit(["add", "-A"]);
    runGit(["commit", "-q", "-m", "remove outdated"]);
    const head3 = runGit(["rev-parse", "HEAD"]).out.trim();
    fs.writeFileSync(path.join(root, "outdated.ts"), "phantom-literal\n");
    const tracked3 = buildTrackedIndex("src.ts\0untouched.ts\0outdated.ts\0");
    const ctx3: ToolContext = { workspaceRoot: root, trackedIndex: tracked3, sourceRevision: head3, deps: { env: {}, runProcess: directRunProcess } };
    const outdatedRes = await readFile("outdated.ts", ctx3);
    assert.ok(outdatedRes.error.includes(`pinned revision ${head3} could not serve outdated.ts`));
    assert.ok(outdatedRes.error.includes("refusing working-tree bytes from another tree"));
    assert.equal(outdatedRes.committed, undefined, "a refused pinned read claims nothing");
    assert.equal(outdatedRes.content, undefined, "the working-tree bytes never reach the model");
    // Unpinned reads keep the degraded fallback: the model still sees the
    // working-tree content, stamped untrusted.
    const unpinnedCtx: ToolContext = { workspaceRoot: root, trackedIndex: tracked3, deps: { env: {}, runProcess: directRunProcess } };
    const unpinnedRes = await readFile("outdated.ts", unpinnedCtx);
    assert.equal(unpinnedRes.error, undefined);
    assert.equal(unpinnedRes.committed, false, "missing-from-tree reads must NOT claim committed bytes");
    assert.equal(unpinnedRes.content, "phantom-literal\n", "fallback reads the working tree so the model still sees content");
    const outdatedTool = await executeToolRequest("read_file", { path: "outdated.ts" }, unpinnedCtx);
    assert.equal(outdatedTool.status, "ok");
    assert.equal(outdatedTool.provenance.representation, "untrusted_text");
    assert.equal(outdatedTool.provenance.revision, null);

    // git_grep routes through `<rev>` when bound: a literal that exists
    // ONLY in the working tree must not surface.
    fs.writeFileSync(path.join(root, "grep-target.ts"), "const CANARY = 'committed-grep-literal';\n");
    runGit(["add", "grep-target.ts"]);
    runGit(["commit", "-q", "-m", "add grep target"]);
    const head4 = runGit(["rev-parse", "HEAD"]).out.trim();
    fs.writeFileSync(path.join(root, "grep-target.ts"), "const PHANTOM = 'working-tree-grep-literal';\n");
    const tracked4 = buildTrackedIndex("src.ts\0untouched.ts\0outdated.ts\0grep-target.ts\0");
    const ctx4: ToolContext = { workspaceRoot: root, trackedIndex: tracked4, sourceRevision: head4, deps: { env: {}, runProcess: directRunProcess } };
    const grepRes = await gitGrep("CANARY", ctx4);
    assert.ok(!grepRes.error);
    assert.deepEqual(grepRes.matches, ["grep-target.ts:1:const CANARY = 'committed-grep-literal';"]);
    const counts = await executeToolRequest("git_grep", { pattern: "CANARY", path: "grep-target.ts", mode: "counts" }, ctx4);
    assert.deepEqual(counts.result.counts, [{ path: "grep-target.ts", count: 1 }]);
    const scoped = await gitGrep("CANARY", ctx4, "grep-target.ts");
    assert.deepEqual(scoped.matches, grepRes.matches);
    const phantom = await gitGrep("PHANTOM", ctx4);
    assert.deepEqual(phantom.matches, [], "a literal that exists ONLY in the working tree must not surface from a bound grep");

    fs.rmSync(path.join(root, "grep-target.ts"));
    assert.match((await readFile("grep-target.ts", ctx4)).content, /committed-grep-literal/);
    assert.deepEqual((await gitGrep("CANARY", ctx4, "grep-target.ts")).matches, grepRes.matches);
    // git_blame routes through `<rev>` when bound: blame against the
    // committed revision works even when the file is absent locally.
    const blameRes = await gitBlame("grep-target.ts", ctx4);
    assert.ok(!blameRes.error);
    assert.ok(blameRes.blame.includes("committed-grep-literal"), "blame must show committed bytes, not the working-tree mutation");
    assert.ok(!blameRes.blame.includes("working-tree-grep-literal"), "blame must not leak working-tree mutation");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("source-bound tool executors stay forge-agnostic (#1015 / fork privilege separation)", async () => {
  // Regression-style guard for the fork privilege separation invariant:
  // #1015's bound source-read plumbing lives in src/tools/executors.ts. The
  // module is shared by fork and same-repo runs and must NOT branch on fork
  // context — a fork author must not be able to influence a literal-claim
  // authorization by reaching for fork-only flags. Reading the source as
  // text keeps the assertion deterministic and side-effect free.
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const here = path.dirname(__filename);
  const modulePath = path.resolve(here, "../../src/tools/executors.ts");
  const source = await fs.readFile(modulePath, "utf8");
  for (const token of ["FORK_PRIMARY", "FORK_SMART", "FORK_LITELLM", "ai-review-fork", "isFork", "is_fork", "pull_request_target"]) {
    assert.ok(!source.includes(token), `executors.ts must not reference fork-specific token: ${token}`);
  }
});

test("#726: a caller cancellation reaches the tool subprocess and fetch seams", () => fixture(async (root) => {
  // (a) processOutput carries the context signal into the process options.
  const controller = new AbortController();
  let seenSignal: AbortSignal | undefined;
  const seamCtx = ctx(root, {
    signal: controller.signal,
    deps: { env: {}, runProcess: (async (o: any) => { seenSignal = o.signal; return { status: "exited", exitCode: 0, stdout: Buffer.from("ok"), stderr: Buffer.from(""), termination: null }; }) as any },
  });
  await runCommand("git_status_short", seamCtx);
  assert.equal(seenSignal, controller.signal, "the subprocess options carry the caller's cancellation signal");

  // (b) Real seam: a pre-aborted signal refuses the launch (fail-closed) and
  // degrades to an ordinary tool error, never a hang.
  const abortedCtx = ctx(root, { signal: AbortSignal.abort(), deps: { env: {} } as any });
  const res = await runCommand("git_status_short", abortedCtx);
  assert.equal(typeof res.error, "string");
  assert.notEqual(res.error, "", "a cancelled tool call surfaces as a tool error");

  // (c) The tool fetch seam receives the signal for web_fetch.
  let fetchSignal: AbortSignal | undefined;
  const webCtx = ctx(root, {
    allowedHosts: ["example.com"],
    signal: controller.signal,
    deps: { env: {}, fetch: (async (_url: string, init: any) => { fetchSignal = init.signal; return { status: 200, body: "ok" }; }) as any, resolver: async () => ["93.184.216.34"] },
  });
  const web = await webFetch("http://example.com/x", webCtx);
  assert.equal(web.content, "ok");
  assert.equal(fetchSignal, controller.signal, "the web fetch init carries the caller's signal");

  // (d) defaultFetch composes the caller abort with the per-request timeout:
  // the abort REASON the fetch's signal carries must be the caller's, and it
  // must arrive without waiting for the per-call timeout (guarded, so a
  // reverted composition fails the assertion instead of hanging the suite).
  const caller = new AbortController();
  const marker = "caller-cancel-marker";
  const originalFetch = globalThis.fetch;
  let initSignal: AbortSignal | undefined;
  (globalThis as any).fetch = async (_url: string, init: any) => {
    initSignal = init.signal;
    await new Promise<never>((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error(`aborted reason=${String((init.signal as AbortSignal).reason?.message ?? "none")}`)), { once: true });
    });
    throw new Error("unreachable");
  };
  try {
    // web_fetch's default transport is now the pinned safe fetch (no
    // globalThis.fetch seam); the default fetch seam left is web_search's
    // defaultFetch, so the abort-composition check runs through it.
    const depsOnly = ctx(root, { searchUrl: "http://example.com/x", signal: caller.signal, deps: { env: {} } as any });
    const pending = webSearch("q", depsOnly);
    caller.abort(new Error(marker));
    const outcome = await Promise.race([pending, new Promise<{ error: string }>((resolve) => setTimeout(() => resolve({ error: "__guard__" }), 2000))]);
    assert.match(String(outcome.error), new RegExp(marker), "the default fetch carries the caller's cancellation, not just its own timeout");
    assert.ok(initSignal !== undefined && initSignal.aborted);
  } finally {
    (globalThis as any).fetch = originalFetch;
  }
}));

// ---------------------------------------------------------------------------
// #1994: changed_file_diff — bounded per-file diffs served from the verified
// snapshot range. The tool reads the object database through real git, so
// these cases build a real local repo (no mocks on the diff path).
// ---------------------------------------------------------------------------

function snapshotRepo(fn: (root: string, baseSha: string, headSha: string) => Promise<void>): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cfd-test-"));
  const git = (args: string[]): string => execFileSync("git", args, {
    cwd: root,
    env: {
      ...gitEnv(),
      GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.invalid",
      GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.invalid",
    },
    encoding: "utf8",
  });
  try {
    git(["init", "-q", "-b", "main", "."]);
    fs.writeFileSync(path.join(root, "a.txt"), "one\n");
    fs.writeFileSync(path.join(root, "del.txt"), "gone\n");
    fs.writeFileSync(path.join(root, "cred.txt"), "token = ghp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n");
    git(["add", "-A"]); git(["commit", "-qm", "base"]);
    const baseSha = git(["rev-parse", "HEAD"]).trim();
    fs.writeFileSync(path.join(root, "a.txt"), "two\n");
    fs.rmSync(path.join(root, "del.txt"));
    fs.writeFileSync(path.join(root, "cred.txt"), "token = ghp_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB\n");
    git(["add", "-A"]); git(["commit", "-qm", "head"]);
    const headSha = git(["rev-parse", "HEAD"]).trim();
    return Promise.resolve(fn(root, baseSha, headSha)).finally(() => fs.rmSync(root, { recursive: true, force: true }));
  } catch (e) { fs.rmSync(root, { recursive: true, force: true }); throw e; }
}

const cfdInventory = () => ([
  { filename: "a.txt", status: "modified", additions: 1, deletions: 1, previousFilename: null },
  { filename: "del.txt", status: "deleted", additions: 0, deletions: 1, previousFilename: null },
  { filename: "cred.txt", status: "modified", additions: 1, deletions: 1, previousFilename: null },
]);

test("changed_file_diff serves one file's verified-range diff with head binding", async () => snapshotRepo(async (root, baseSha, headSha) => {
  const context = ctx(root, { snapshotRange: { workspacePath: root, mergeBaseSha: baseSha, headSha, inventory: cfdInventory() } });
  const res = await executeToolRequest("changed_file_diff", { path: "a.txt" }, context);
  assert.equal(res.status, "ok");
  const result = res.result as Record<string, unknown>;
  assert.equal(result.head_sha, headSha);
  assert.equal(result.merge_base_sha, baseSha);
  assert.match(String(result.diff), /-one/);
  assert.match(String(result.diff), /\+two/);
  assert.equal(result.truncated, false);
  assert.ok(!("incomplete" in result), "an unclipped diff carries no incompleteness marker");
  assert.ok(!String(result.diff).includes("del.txt") && !String(result.diff).includes("cred.txt"), "only the requested path rides along");
  assert.ok(res.provenance !== undefined, "the result carries provenance");
}));

test("changed_file_diff reads either side of an ordinary patch from the snapshot", async () => snapshotRepo(async (root, baseSha, headSha) => {
  fs.writeFileSync(path.join(root, "a.txt"), "local only\n");
  const context = ctx(root, { snapshotRange: { workspacePath: root, mergeBaseSha: baseSha, headSha, inventory: cfdInventory() } });
  for (const [side, revision, content] of [["base", baseSha, "one\n"], ["head", headSha, "two\n"]]) {
    const result = await executeToolRequest("changed_file_diff", { path: "a.txt", blob_side: side }, context);
    assert.equal(result.status, "ok");
    assert.equal(result.result.revision, revision);
    assert.equal(result.result.content, content);
    assert.equal(result.result.truncated, false);
    assert.equal(result.provenance?.representation, "untrusted_text");
  }
  const masked = await executeToolRequest("changed_file_diff", { path: "cred.txt", blob_side: "base" }, context);
  assert.equal(masked.status, "ok");
  assert.match(masked.result.content, /redacted:credential/);
  assert.doesNotMatch(masked.result.content, /ghp_/);
  const offset = Buffer.byteLength("token = ⟦redacted:");
  const suffix = await executeToolRequest("changed_file_diff", {
    path: "cred.txt", blob_side: "base", start_byte: offset,
  }, context);
  assert.equal(suffix.status, "ok");
  assert.equal(suffix.result.content, Buffer.from(masked.result.content).subarray(offset).toString("utf8"));
  assert.equal(suffix.result.blob_bytes, Buffer.byteLength(masked.result.content));
}));

test("changed_file_diff deletion evidence: the base-side content is visible for a removed file", async () => snapshotRepo(async (root, baseSha, headSha) => {
  const context = ctx(root, { snapshotRange: { workspacePath: root, mergeBaseSha: baseSha, headSha, inventory: cfdInventory() } });
  const res = await executeToolRequest("changed_file_diff", { path: "del.txt" }, context);
  assert.equal(res.status, "ok");
  assert.match(String((res.result as Record<string, unknown>).diff), /-gone/, "head-only blobs cannot show this; the range diff does");
}));

test("changed_file_diff masks credential-shaped values in the diff (adversarial boundary)", async () => snapshotRepo(async (root, baseSha, headSha) => {
  const context = ctx(root, { snapshotRange: { workspacePath: root, mergeBaseSha: baseSha, headSha, inventory: cfdInventory() } });
  const res = await executeToolRequest("changed_file_diff", { path: "cred.txt" }, context);
  assert.equal(res.status, "ok");
  const diff = String((res.result as Record<string, unknown>).diff);
  assert.ok(!diff.includes("ghp_B"), "the head-side credential value is masked");
  assert.ok(!diff.includes("ghp_A"), "the base-side credential value is masked");
}));

test("changed_file_diff refuses non-inventory paths, empty paths, and missing ranges", async () => snapshotRepo(async (root, baseSha, headSha) => {
  const range = { workspacePath: root, mergeBaseSha: baseSha, headSha, inventory: cfdInventory() };
  const withRange = ctx(root, { snapshotRange: range });
  const outside = await executeToolRequest("changed_file_diff", { path: "outside.txt" }, withRange);
  assert.equal(outside.status, "error");
  assert.match(String((outside.result as Record<string, unknown>).error), /not in the reviewed change inventory/);
  const traversal = await executeToolRequest("changed_file_diff", { path: "../escape" }, withRange);
  assert.equal(traversal.status, "error");
  const missing = await executeToolRequest("changed_file_diff", { path: "a.txt" }, ctx(root));
  assert.equal(missing.status, "error");
  assert.match(String((missing.result as Record<string, unknown>).error), /no verified snapshot range/);
}));

test("changed_file_diff inventory pagination is bounded and discloses totals", async () => snapshotRepo(async (root, baseSha, headSha) => {
  const context = ctx(root, { snapshotRange: { workspacePath: root, mergeBaseSha: baseSha, headSha, inventory: cfdInventory() } });
  const p1 = await executeToolRequest("changed_file_diff", { inventory_page: 1, inventory_page_size: 2 }, context);
  assert.equal(p1.status, "ok");
  const r1 = p1.result as Record<string, unknown>;
  assert.equal((r1.files as unknown[]).length, 2);
  assert.equal(r1.total_files, 3);
  assert.equal(r1.total_pages, 2);
  assert.equal(r1.truncated, true);
  const p3 = await executeToolRequest("changed_file_diff", { inventory_page: 3 }, context);
  assert.ok("page_beyond_end" in (p3.result as Record<string, unknown>), "a page past the end is disclosed, not silently empty");
}));
test("changed_file_diff pages a >256 KiB deletion past the per-file excerpt bound (#1994 review)", async () => snapshotRepo(async (root, baseSha, headSha) => {
  // Blocker proof: a single-file deletion whose patch exceeds the old
  // 256 KiB capture bound must page to completion — continuation works
  // past the per-file excerpt bound, bounded by the window capture.
  fs.writeFileSync(path.join(root, "del-big.txt"), "gone-content-line\n".repeat(15000));
  const git = (args: string[]): string => execFileSync("git", args, {
    cwd: root,
    env: { ...gitEnv(), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.invalid" },
    encoding: "utf8",
  });
  git(["add", "-A"]); git(["commit", "-qm", "del-big-base"]);
  const delBase = git(["rev-parse", "HEAD"]).trim();
  fs.rmSync(path.join(root, "del-big.txt"));
  git(["add", "-A"]); git(["commit", "-qm", "del-big-head"]);
  const delHead = git(["rev-parse", "HEAD"]).trim();
  const context = ctx(root, {
    snapshotRange: {
      workspacePath: root, mergeBaseSha: delBase, headSha: delHead,
      inventory: [{ filename: "del-big.txt", status: "deleted", additions: 0, deletions: 15000, previousFilename: null }],
    },
  });
  let next = 0;
  let pages = 0;
  let coverage = "";
  let exactBytes: unknown = null;
  for (;;) {
    const page = await executeToolRequest("changed_file_diff", { path: "del-big.txt", start_byte: next }, context);
    assert.equal(page.status, "ok");
    const rp = page.result as Record<string, unknown>;
    const chunk = String(rp.diff);
    assert.ok(Buffer.byteLength(chunk, "utf8") <= 12000, `page ${pages + 1} respects the byte cap`);
    assert.equal(rp.start_byte, next, "the requested resume offset is echoed");
    coverage += chunk;
    pages += 1;
    if (rp.truncated !== true) {
      exactBytes = rp.diff_bytes;
      break;
    }
    const advance = rp.next_start_byte as number;
    assert.ok(advance > next, "paging strictly advances");
    next = advance;
    if (pages > 80) throw new Error("paging did not terminate");
  }
  assert.ok(pages >= 2, "the deletion spanned multiple pages");
  assert.ok(typeof exactBytes === "number" && (exactBytes as number) > 262_144,
    `the complete deletion reports an exact total past 256 KiB (got ${String(exactBytes)})`);
  assert.match(coverage, /^-gone-content-line/m, "the base-side content is visible");
  // The `+++`/`---` file headers ride every unified diff; what must not
  // exist is an ADDED CONTENT line in a deletion.
  const addedContent = coverage.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++"));
  assert.equal(addedContent.length, 0, "a deletion carries no added content lines");
}));

test("changed_file_diff byte-continues a line longer than the cap (#1994 review)", async () => snapshotRepo(async (root, baseSha, headSha) => {
  // Blocker proof: an over-cap single line is never returned whole. The
  // byte window pages through it; every page stays within the cap and the
  // union of the pages reconstructs the line.
  const longLine = "x".repeat(100_000);
  const git = (args: string[]): string => execFileSync("git", args, {
    cwd: root,
    env: { ...gitEnv(), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.invalid" },
    encoding: "utf8",
  });
  fs.writeFileSync(path.join(root, "long.txt"), "before\n");
  git(["add", "-A"]); git(["commit", "-qm", "long-base"]);
  const longBase = git(["rev-parse", "HEAD"]).trim();
  fs.writeFileSync(path.join(root, "long.txt"), `before\n${longLine}\n`);
  git(["add", "-A"]); git(["commit", "-qm", "long-head"]);
  const longHead = git(["rev-parse", "HEAD"]).trim();
  const context = ctx(root, {
    snapshotRange: {
      workspacePath: root, mergeBaseSha: longBase, headSha: longHead,
      inventory: [{ filename: "long.txt", status: "modified", additions: 1, deletions: 0, previousFilename: null }],
    },
  });
  let next = 0;
  let pages = 0;
  let coverage = "";
  for (;;) {
    const page = await executeToolRequest("changed_file_diff", { path: "long.txt", start_byte: next }, context);
    assert.equal(page.status, "ok");
    const rp = page.result as Record<string, unknown>;
    const chunk = String(rp.diff);
    assert.ok(Buffer.byteLength(chunk, "utf8") <= 12000, "no page exceeds the cap — the long line is not returned whole");
    coverage += chunk;
    pages += 1;
    if (rp.truncated !== true) break;
    const advance = rp.next_start_byte as number;
    assert.ok(advance > next, "paging strictly advances past the long line");
    next = advance;
    if (pages > 40) throw new Error("paging did not terminate");
  }
  assert.ok(pages >= 2, "the long line spanned multiple byte windows");
  assert.ok(coverage.includes(longLine), "the union of the windows reconstructs the full long line");
}));

test("changed_file_diff matches either inventory path of a rename (#1994 review)", async () => snapshotRepo(async (root, baseSha, headSha) => {
  // Rename evidence is retrievable from BOTH literal inventory paths: the
  // diff is served for the destination, and an origin-path match discloses
  // both names.
  const git = (args: string[]): string => execFileSync("git", args, {
    cwd: root,
    env: { ...gitEnv(), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.invalid" },
    encoding: "utf8",
  });
  fs.writeFileSync(path.join(root, "old-name.txt"), "line-one\nline-two\n");
  git(["add", "-A"]); git(["commit", "-qm", "rename-base"]);
  const renameBase = git(["rev-parse", "HEAD"]).trim();
  git(["mv", "old-name.txt", "new-name.txt"]);
  fs.writeFileSync(path.join(root, "new-name.txt"), "line-one\nline-two-modified\n");
  git(["add", "-A"]); git(["commit", "-qm", "rename-head"]);
  const renameHead = git(["rev-parse", "HEAD"]).trim();
  const context = ctx(root, {
    snapshotRange: {
      workspacePath: root, mergeBaseSha: renameBase, headSha: renameHead,
      inventory: [{ filename: "new-name.txt", status: "renamed", additions: 1, deletions: 1, previousFilename: "old-name.txt" }],
    },
  });
  const viaOrigin = await executeToolRequest("changed_file_diff", { path: "old-name.txt" }, context);
  assert.equal(viaOrigin.status, "ok", "the rename origin path is a literal inventory entry");
  const r = viaOrigin.result as Record<string, unknown>;
  assert.equal(r.path, "new-name.txt", "the diff is served for the destination path");
  assert.equal(r.previous_filename, "old-name.txt", "both names are disclosed");
  assert.equal(r.matched_via, "previous_filename");
  assert.match(String(r.diff), /line-two-modified/, "the rename pair's content change is visible");
  const viaDestination = await executeToolRequest("changed_file_diff", { path: "new-name.txt" }, context);
  assert.equal(viaDestination.status, "ok");
  assert.ok(!("matched_via" in (viaDestination.result as Record<string, unknown>)), "a destination match carries no matched_via marker");
}));

test("changed_file_diff routes an over-window patch to base/head blob windows (#1994 review)", async () => snapshotRepo(async (root, baseSha, headSha) => {
  // The windowBytes qualification seam makes the over-bound route
  // deterministic without committing an 8 MiB file.
  const git = (args: string[]): string => execFileSync("git", args, {
    cwd: root,
    env: { ...gitEnv(), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.invalid" },
    encoding: "utf8",
  });
  fs.writeFileSync(path.join(root, "route.txt"), "route-line\n".repeat(500));
  git(["add", "-A"]); git(["commit", "-qm", "route-base"]);
  const routeBase = git(["rev-parse", "HEAD"]).trim();
  fs.writeFileSync(path.join(root, "route.txt"), "changed-line\n".repeat(500));
  git(["add", "-A"]); git(["commit", "-qm", "route-head"]);
  const routeHead = git(["rev-parse", "HEAD"]).trim();
  const context = ctx(root, {
    snapshotRange: {
      workspacePath: root, mergeBaseSha: routeBase, headSha: routeHead, windowBytes: 64,
      inventory: [{ filename: "route.txt", status: "modified", additions: 500, deletions: 500, previousFilename: null }],
    },
  });
  const routed = await executeToolRequest("changed_file_diff", { path: "route.txt" }, context);
  assert.equal(routed.status, "ok");
  const r1 = routed.result as Record<string, unknown>;
  assert.equal(r1.patch_exceeds_window_bound, true, "the over-bound patch routes, never dead-ends");
  assert.ok(typeof r1.patch_lower_bound_bytes === "number", "the lower bound rides the routing result");
  const routes = r1.blob_routes as Record<string, { revision: string; path: string } | undefined>;
  assert.equal(routes.base?.revision, routeBase);
  assert.equal(routes.head?.revision, routeHead);
  // The base-side window pages with a byte cursor and advances to completion.
  let next = 0;
  let pages = 0;
  let coverage = "";
  for (;;) {
    const page = await executeToolRequest("changed_file_diff", { path: "route.txt", blob_side: "base", start_byte: next }, context);
    assert.equal(page.status, "ok", `blob page failed: ${JSON.stringify(page.result)}`);
    const rp = page.result as Record<string, unknown>;
    assert.equal(rp.blob_side, "base");
    coverage += String(rp.content);
    pages += 1;
    if (rp.truncated !== true) break;
    const advance = rp.next_start_byte as number;
    assert.ok(advance > next, "blob window paging strictly advances");
    next = advance;
    if (pages > 80) throw new Error("blob window paging did not terminate");
  }
  assert.ok(coverage.includes("route-line"), "the base blob content is reachable through the windows");
  const headPage = await executeToolRequest("changed_file_diff", { path: "route.txt", blob_side: "head" }, context);
  assert.equal(headPage.status, "ok");
  assert.match(String((headPage.result as Record<string, unknown>).content), /changed-line/, "the head-side window serves the new content");
}));

test("changed_file_diff deleted path serves base-only blob windows (#1994 review)", async () => snapshotRepo(async (root, baseSha, headSha) => {
  const git = (args: string[]): string => execFileSync("git", args, {
    cwd: root,
    env: { ...gitEnv(), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.invalid" },
    encoding: "utf8",
  });
  fs.writeFileSync(path.join(root, "del-route.txt"), "gone-route\n".repeat(500));
  git(["add", "-A"]); git(["commit", "-qm", "del-route-base"]);
  const delBase = git(["rev-parse", "HEAD"]).trim();
  fs.rmSync(path.join(root, "del-route.txt"));
  git(["add", "-A"]); git(["commit", "-qm", "del-route-head"]);
  const delHead = git(["rev-parse", "HEAD"]).trim();
  const context = ctx(root, {
    snapshotRange: {
      workspacePath: root, mergeBaseSha: delBase, headSha: delHead, windowBytes: 64,
      inventory: [{ filename: "del-route.txt", status: "deleted", additions: 0, deletions: 500, previousFilename: null }],
    },
  });
  const routed = await executeToolRequest("changed_file_diff", { path: "del-route.txt" }, context);
  assert.equal(routed.status, "ok");
  const routes = (routed.result as Record<string, unknown>).blob_routes as Record<string, unknown>;
  assert.ok(!("head" in routes), "deleted paths are base-only");
  const basePage = await executeToolRequest("changed_file_diff", { path: "del-route.txt", blob_side: "base" }, context);
  assert.equal(basePage.status, "ok");
  assert.match(String((basePage.result as Record<string, unknown>).content), /gone-route/, "the base-side content is served");
  const headPage = await executeToolRequest("changed_file_diff", { path: "del-route.txt", blob_side: "head" }, context);
  assert.equal(headPage.status, "error");
  assert.match(String((headPage.result as Record<string, unknown>).error), /deleted/, "the head side is typed as a deletion fact");
}));

test("changed_file_diff rename blob windows resolve through old/new paths (#1994 review)", async () => snapshotRepo(async (root, baseSha, headSha) => {
  const git = (args: string[]): string => execFileSync("git", args, {
    cwd: root,
    env: { ...gitEnv(), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.invalid" },
    encoding: "utf8",
  });
  fs.writeFileSync(path.join(root, "old-route.txt"), "rename-origin\n");
  git(["add", "-A"]); git(["commit", "-qm", "rename-route-base"]);
  const renameBase = git(["rev-parse", "HEAD"]).trim();
  git(["mv", "old-route.txt", "new-route.txt"]);
  git(["add", "-A"]); git(["commit", "-qm", "rename-route-head"]);
  const renameHead = git(["rev-parse", "HEAD"]).trim();
  const context = ctx(root, {
    snapshotRange: {
      workspacePath: root, mergeBaseSha: renameBase, headSha: renameHead, windowBytes: 16,
      inventory: [{ filename: "new-route.txt", status: "renamed", additions: 0, deletions: 0, previousFilename: "old-route.txt" }],
    },
  });
  const routed = await executeToolRequest("changed_file_diff", { path: "new-route.txt" }, context);
  assert.equal(routed.status, "ok");
  const routes = (routed.result as Record<string, unknown>).blob_routes as Record<string, { revision: string; path: string } | undefined>;
  assert.equal(routes.base?.path, "old-route.txt", "the base side resolves through the rename origin");
  assert.equal(routes.head?.path, "new-route.txt", "the head side resolves through the new path");
  const basePage = await executeToolRequest("changed_file_diff", { path: "new-route.txt", blob_side: "base" }, context);
  assert.equal(basePage.status, "ok");
  assert.match(String((basePage.result as Record<string, unknown>).content), /rename-origin/);
}));
