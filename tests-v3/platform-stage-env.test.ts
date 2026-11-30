import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { bindDeclaredFamilyStageEnv } from "../src/platform/stage-env.js";

const GITLAB_BASE = "https://gitlab.example";

test("the platform seam binds the declared gitlab family and clears the other families' channels (#1677)", () => {
  const env: Record<string, string | undefined> = {
    PLATFORM: "gitlab",
    GITLAB_TOKEN: "glpat-token",
    FORGEJO_API_URL: "https://forgejo.example",
    FORGEJO_TOKEN: "forgejo-token",
    GITHUB_TOKEN: "ghs_github",
    GH_TOKEN: "ghs_github",
  };

  assert.equal(bindDeclaredFamilyStageEnv(env, " GitLab ", GITLAB_BASE), true);

  assert.equal(env.PLATFORM, "gitlab");
  assert.equal(env.GITLAB_API_URL, GITLAB_BASE);
  assert.equal(env.FORGEJO_API_URL, "");
  assert.equal(env.FORGEJO_TOKEN, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.GH_TOKEN, undefined);
  assert.equal(env.GITLAB_TOKEN, "glpat-token");
});

test("an already-configured gitlab endpoint wins over the request's forge endpoint (#1677)", () => {
  const env: Record<string, string | undefined> = { GITLAB_API_URL: "https://gitlab.internal" };
  assert.equal(bindDeclaredFamilyStageEnv(env, "gitlab", GITLAB_BASE), true);
  assert.equal(env.GITLAB_API_URL, "https://gitlab.internal");
});

test("an unregistered declaration is declined untouched — the caller keeps its own bindings", () => {
  for (const declared of ["github", "forgejo", "gitea", "auto", "tangled", "", "gitlab-ci"]) {
    const env: Record<string, string | undefined> = { PLATFORM: declared, GITHUB_TOKEN: "ghs_keep" };
    assert.equal(bindDeclaredFamilyStageEnv(env, declared, "https://forgejo.example"), false);
    assert.deepEqual(env, { PLATFORM: declared, GITHUB_TOKEN: "ghs_keep" });
  }
});

test("the review engine carries no forge product name — a new family is a registration, not a patch (#1677)", () => {
  const engine = readFileSync("src/engine/admission.ts", "utf8").toLowerCase();
  assert.ok(!engine.includes("gitlab"), "the engine must bind through the platform family registry");
});
