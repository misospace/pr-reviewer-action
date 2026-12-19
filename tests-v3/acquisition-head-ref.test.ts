import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { credentialDiagnosticSecrets, gitCredentialEnv, gitEnv, gitInvocationEnv, safeCloneUrl, toFetchCredentials } from "../src/acquisition/git-env.js";
import { pullRequestHeadRef, pullHeadRefspec, type AcquisitionPlatform } from "../src/platform/head-ref.js";

test("pullRequestHeadRef: canonical head ref per platform", () => {
  assert.equal(pullRequestHeadRef("github", 7), "refs/pull/7/head");
  assert.equal(pullRequestHeadRef("forgejo", 7), "refs/pull/7/head");
  assert.equal(pullHeadRefspec("github"), "+refs/pull/*:refs/pull/*");
  assert.equal(pullHeadRefspec("forgejo"), "+refs/pull/*:refs/pull/*");
  // #740: GitLab names the same forge-maintained coordinate in its own ref
  // namespace; the wildcard refspec is forced for the same overwrite reason.
  assert.equal(pullRequestHeadRef("gitlab", 7), "refs/merge-requests/7/head");
  assert.equal(pullHeadRefspec("gitlab"), "+refs/merge-requests/*:refs/merge-requests/*");
  assert.equal(pullRequestHeadRef("bitbucket" as AcquisitionPlatform, 7), null);
  assert.equal(pullHeadRefspec("bitbucket" as AcquisitionPlatform), null);
});

test("pullRequestHeadRef: fails closed on invalid input", () => {
  assert.equal(pullRequestHeadRef("github", 0), null);
  assert.equal(pullRequestHeadRef("github", -3), null);
  assert.equal(pullRequestHeadRef("github", 1.5), null);
  assert.equal(pullRequestHeadRef("github", Number.NaN), null);
  assert.equal(pullRequestHeadRef("github", Number.MAX_SAFE_INTEGER + 1), null);
  // The GitLab ref is built from the validated number alone — the same
  // invalid inputs must fail closed there too.
  assert.equal(pullRequestHeadRef("gitlab", 0), null);
  assert.equal(pullRequestHeadRef("gitlab", -3), null);
  assert.equal(pullRequestHeadRef("gitlab", 1.5), null);
  assert.equal(pullRequestHeadRef("gitlab", "7" as unknown as number), null);
  assert.equal(pullRequestHeadRef("github", "7" as unknown as number), null);
});

test("safeCloneUrl: http(s) only, no userinfo, hostname required", () => {
  assert.equal(safeCloneUrl("https://git.example.internal:3000/org/repo.git"), "https://git.example.internal:3000/org/repo.git");
  assert.equal(safeCloneUrl("http://127.0.0.1:8442/repo.git"), "http://127.0.0.1:8442/repo.git");
  assert.equal(safeCloneUrl("https://user:pass@host/repo.git"), null);
  assert.equal(safeCloneUrl("https://token@host/repo.git"), null);
  assert.equal(safeCloneUrl("ftp://host/repo.git"), null);
  assert.equal(safeCloneUrl("file:///tmp/repo.git"), null);
  assert.equal(safeCloneUrl("not a url"), null);
});

test("gitEnv: neutralizes global/system config and prompting; allowlist only", () => {
  const env = gitEnv({
    PATH: "/usr/bin:/bin",
    HOME: "/home/operator",
    ACQUIRER_SECRET_CANARY: "leak-me",
    GIT_CONFIG_GLOBAL: "/host/gitconfig",
    GIT_CONFIG_SYSTEM: "/host/systemconfig",
  });
  assert.equal(env.GIT_CONFIG_GLOBAL, "/dev/null");
  assert.equal(env.GIT_CONFIG_SYSTEM, "/dev/null");
  assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(env.XDG_CONFIG_HOME, "/dev/null/nonexistent-xdg-config");
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
  assert.equal(env.PATH, "/usr/bin:/bin");
  assert.equal(env.HOME, "/home/operator");
  assert.equal(env.ACQUIRER_SECRET_CANARY, undefined);
});

// #2030: the review stage env carries no PATH, so a PATH-less git child fell
// back to glibc's default search path and could not resolve git off-image.
test("gitEnv: PATH falls back when the source env omits it; only PATH is taken", () => {
  const env = gitEnv(
    { HOME: "/workspace" },
    { PATH: "/custom/git/bin", GH_TOKEN: "secret-canary" },
  );
  assert.equal(env.PATH, "/custom/git/bin");
  assert.equal(env.GH_TOKEN, undefined);
  // A source PATH always wins over the fallback.
  assert.equal(gitEnv({ PATH: "/usr/bin" }, { PATH: "/custom/git/bin" }).PATH, "/usr/bin");
  // An empty PATH is unset here too.
  assert.equal(gitEnv({ PATH: "" }, { PATH: "/custom/git/bin" }).PATH, "/custom/git/bin");
  // An empty fallback PATH is unset too, so the default applies instead of an
  // empty PATH, which would resolve binaries relative to the child cwd.
  const emptyFallback = gitEnv({ HOME: "/tmp" }, { PATH: "" });
  assert.notEqual(emptyFallback.PATH, "");
  assert.ok(emptyFallback.PATH?.split(":").includes("/usr/bin"));
  // Forced git-config neutralization is unchanged by the fallback.
  assert.equal(env.GIT_CONFIG_GLOBAL, "/dev/null");
});

test("gitEnv: a PATH-less child env still resolves git off glibc's default search path", () => {
  const gitPath = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const spawns = (env: NodeJS.ProcessEnv) =>
    execFileSync("git", ["--version"], { env, encoding: "utf8" });

  // The engine/tool posture: stage env without PATH, fallback carrying the
  // directory git actually lives in.
  assert.match(spawns(gitEnv({ HOME: "/tmp" }, { PATH: gitPath.slice(0, gitPath.lastIndexOf("/")) })), /git version/);

  // Neither source nor fallback carries PATH: the non-secret default must
  // cover the image paths git is installed under, not only glibc's own.
  const defaulted = gitEnv({}, {});
  assert.ok(defaulted.PATH !== undefined && defaulted.PATH.split(":").includes("/usr/local/bin"));
  assert.match(spawns(defaulted), /git version/);
});

test("gitCredentialEnv: credential only in per-invocation config env, host-scoped", () => {
  const url = "https://git.example.internal:3000/org/repo.git";
  const env = gitCredentialEnv({ cloneUrl: url, authorization: "Basic dXNlcjpwYXNz" }, url);
  assert.equal(env.GIT_CONFIG_COUNT, "1");
  assert.equal(env.GIT_CONFIG_KEY_0, "http.https://git.example.internal:3000/.extraheader");
  assert.equal(env.GIT_CONFIG_VALUE_0, "Basic dXNlcjpwYXNz");
});

test("gitCredentialEnv: empty without credentials or on refused URL", () => {
  assert.deepEqual(gitCredentialEnv(undefined, "https://host/repo.git"), {});
  assert.deepEqual(gitCredentialEnv({ cloneUrl: "file:///tmp/repo.git", authorization: "Basic eA==" }, "file:///tmp/repo.git"), {});
  assert.deepEqual(gitCredentialEnv({ cloneUrl: "https://user@host/repo.git", authorization: "Basic eA==" }, "https://user@host/repo.git"), {});
  // A credential bound to host A is refused for host B's invocation.
  assert.deepEqual(gitCredentialEnv({ cloneUrl: "https://a.example/repo.git", authorization: "Basic eA==" }, "https://b.example/repo.git"), {});
});

// #1786 review: the known-secret set for a fetch credential's diagnostics
// must carry the BARE payload, not just the full header — an echoing child
// can print either. The boundary spellings are fed directly.
test("credentialDiagnosticSecrets: header AND derived bare payload; non-Basic carries only the literal", () => {
  assert.deepEqual(credentialDiagnosticSecrets(undefined), []);
  // Canonical `Basic <b64>` (the only shape clone-credentials produces).
  assert.deepEqual(credentialDiagnosticSecrets({ cloneUrl: "https://h/r.git", authorization: "Basic dXNlcjpwYXNz" }), [
    "Basic dXNlcjpwYXNz",
    "dXNlcjpwYXNz",
  ]);
  // Case-insensitive scheme and tab separator are masked too.
  assert.deepEqual(credentialDiagnosticSecrets({ cloneUrl: "https://h/r.git", authorization: "basic\tZm9v" }), [
    "basic\tZm9v",
    "Zm9v",
  ]);
  // A non-Basic header (e.g. a bare token) is only its own literal.
  assert.deepEqual(credentialDiagnosticSecrets({ cloneUrl: "https://h/r.git", authorization: "opaque-canary-9f3a" }), [
    "opaque-canary-9f3a",
  ]);
});

test("toFetchCredentials: binds the #730 CloneCredential to its URL; refuses bad URLs", () => {
  assert.deepEqual(
    toFetchCredentials({ cloneUrl: "https://git.example/org/repo.git", headerName: "Authorization", headerValue: "Basic eA==" }),
    { cloneUrl: "https://git.example/org/repo.git", authorization: "Basic eA==" },
  );
  assert.equal(toFetchCredentials({ cloneUrl: "file:///x", headerName: "Authorization", headerValue: "Basic eA==" }), null);
  assert.equal(toFetchCredentials({ cloneUrl: "https://u@h/r.git", headerName: "Authorization", headerValue: "Basic eA==" }), null);
});

test("gitInvocationEnv composes base and credential env", () => {
  const env = gitInvocationEnv(
    { PATH: "/bin", HOME: "/h", SECRET: "x" },
    gitCredentialEnv({ cloneUrl: "https://h/repo.git", authorization: "Basic eQ==" }, "https://h/repo.git"),
  );
  assert.equal(env.SECRET, undefined);
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
  assert.equal(env.GIT_CONFIG_VALUE_0, "Basic eQ==");
});
