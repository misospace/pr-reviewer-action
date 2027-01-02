import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { V3_CONTRACT } from "../.v3-generated/contract.generated.js";
import { contractInputDefault, validateContract } from "../src/config/contract.js";
import { loadConfig } from "../src/config/load-config.js";
import { GitHubAdapter } from "../src/platform/github.js";
import { SemanticFixtureAdapter } from "../src/platform/semantic-fixture.js";
import { TangledAdapter } from "../src/platform/tangled-adapter.js";
import { buildPlatformReadAdapter } from "../src/run/platform.js";
import { resolveLoopLimits } from "../src/tools/loop-limits.js";
import { stageEnvFromConfig, buildStageEnv, validateStageEnv, type RunContext } from "../src/run/env.js";
import { buildHumanReviewsSection } from "../src/run/stages.js";
import { resolveTierProfiles, selectEffectivePrimary } from "../src/routing/tiers.js";
import { RunWorkspace } from "../src/run/workspace.js";
import { rawInputsFromEnv } from "../src/run/review.js";
import { collectConfigLines, computeConfigHash } from "../src/precheck/fingerprint.js";

/**
 * The kebab→SCREAMING_SNAKE projection the orchestrator feeds the ported
 * stages (#809): every contract input lands under the exact stage-ABI name
 * the ported stages read, secrets arrive as revealed values, and the
 * GH_TOKEN binding follows config.sh's fallback.
 */

const contract = validateContract(V3_CONTRACT);

test("stageEnvFromConfig covers every contract input under its SCREAMING_SNAKE name", () => {
  const raw: Record<string, string> = {};
  for (const input of contract.inputs) {
    raw[input.id] = String(input.default ?? "x");
  }
  const config = loadConfig(contract, raw);
  const env = stageEnvFromConfig(config);
  for (const input of contract.inputs) {
    const name = input.id.toUpperCase().replaceAll("-", "_");
    assert.ok(Object.hasOwn(env, name), `missing stage-ABI key ${name} for ${input.id}`);
  }
  // Hyphenated IDs keep the hyphen in the INPUT_ channel (the runner's
  // literal export) but lose it on the stage ABI.
  assert.ok(!Object.keys(env).some((key) => key.includes("-")), "stage ABI is SCREAMING_SNAKE only");
});

test("projection values: defaults, numbers, booleans, and revealed secrets", () => {
  const config = loadConfig(contract, {
    "repo": "o/r",
    "pr-number": "7",
    "ai-base-url": "http://m/v1",
    "ai-model": "m",
    "ai-api-format": "anthropic",
    "ai-max-tokens": "4096",
    "github-token": "tok",
    "ci-status-check": "true",
  });
  const env = stageEnvFromConfig(config);
  assert.equal(env.REPO, "o/r");
  assert.equal(env.PR_NUMBER, "7");
  assert.equal(env.AI_BASE_URL, "http://m/v1");
  assert.equal(env.AI_MODEL, "m");
  assert.equal(env.AI_API_FORMAT, "anthropic");
  assert.equal(env.AI_MAX_TOKENS, "4096");
  assert.equal(env.CI_STATUS_CHECK, "true");
  assert.equal(env.FAIL_ON_DEGRADED_REVIEW, "false");
  assert.equal(env.GITHUB_TOKEN, "tok", "secrets are revealed on the stage ABI, never redacted");
  assert.equal(env.AI_TEMPERATURE, "0.1", "contract default applies when the input is unset");
  assert.equal(env.REPOSITORY_SKILLS, "false", "typed repository skill opt-in flows through config projection");
});

test("#1251: stage env carries the fallback lane's inherited settings so tier resolution is single-source", () => {
  const config = loadConfig(contract, {
    "repo": "o/r",
    "pr-number": "7",
    "ai-base-url": "http://m/v1",
    "ai-model": "m",
    "github-token": "tok",
    "ai-stream": "true",
  });
  const env = stageEnvFromConfig(config);
  // resolveInherited (load-config.ts) is the authoritative fallback
  // inheritance; the stage env projects its result verbatim.
  assert.equal(env.AI_FALLBACK_BASE_URL, "http://m/v1");
  assert.equal(env.AI_FALLBACK_API_FORMAT, "openai");
  assert.equal(env.AI_FALLBACK_STREAM, "true");
  // The fallback model never inherits: the lane stays unresolved until
  // ai-fallback-model is configured.
  assert.equal(env.AI_FALLBACK_MODEL, "");
  const profiles = resolveTierProfiles(env);
  assert.equal(profiles.fallback.resolved, false);
  assert.equal(profiles.fallback.baseUrl, "http://m/v1");
  assert.equal(profiles.fallback.stream, true);
});

test("GH_TOKEN follows config.sh's binding: GH_TOKEN || GITHUB_TOKEN, then the token input", () => {
  const base: RunContext = {
    workspace: "/ws", runDir: "/run", repo: "o/r", prNumber: "7", headSha: "",
    isForkPr: "false", platform: "github", forgejoApiUrl: "", ciChecksFile: "",
    outputFilePath: "/dev/null", stepSummaryPath: "", baseRef: "",
  };
  const config = loadConfig(contract, {
    "repo": "o/r", "pr-number": "7",
    "ai-base-url": "http://m/v1", "ai-model": "m", "github-token": "tok",
  });
  const fromInput = buildStageEnv(config, base, {});
  assert.equal(fromInput.GH_TOKEN, "tok", "config.githubToken feeds GH_TOKEN when ambient has none");
  const fromAmbient = buildStageEnv(config, base, { GH_TOKEN: "ambient" });
  assert.equal(fromAmbient.GH_TOKEN, "ambient");
});

test("validateStageEnv fails closed with the v2 messages on missing bindings", () => {
  const config = loadConfig(contract, { "github-token": "t", "ai-base-url": "u", "ai-model": "m" });
  const empty = stageEnvFromConfig(config);
  const message = validateStageEnv({ ...empty, GH_TOKEN: "" } as never);
  assert.match(message ?? "", /Missing required environment variables: REPO/);
  assert.match(
    validateStageEnv({ ...empty, REPO: "o/r", PR_NUMBER: "1", AI_BASE_URL: "u", AI_MODEL: "m", GH_TOKEN: "" } as never) ?? "",
    /Missing GitHub token/,
  );
  assert.equal(validateStageEnv({ ...empty, REPO: "o/r", PR_NUMBER: "1", AI_BASE_URL: "u", AI_MODEL: "m", GH_TOKEN: "t" } as never), null);
  assert.match(validateStageEnv({ ...empty, REPO: "o/r", PR_NUMBER: "1", AI_BASE_URL: "u", AI_MODEL: "m", GH_TOKEN: "t", REPOSITORY_SKILLS_PATHS: "not-json" } as never) ?? "", /REPOSITORY_SKILLS_PATHS/);
  assert.equal(validateStageEnv({ ...empty, REPO: "o/r", PR_NUMBER: "1", AI_BASE_URL: "u", AI_MODEL: "m", GH_TOKEN: "t", REPOSITORY_SKILLS_PATHS: "[]" } as never), null);
});

test("validateStageEnv demands the GitLab credential family for a resolved gitlab run, never a GitHub token (#1677)", () => {
  const config = loadConfig(contract, { "github-token": "t", "ai-base-url": "u", "ai-model": "m" });
  const empty = stageEnvFromConfig(config);
  const base = { ...empty, REPO: "o/r", PR_NUMBER: "1", AI_BASE_URL: "u", AI_MODEL: "m" };
  // A GitLab run is gated on the GitLab family — the token AND the instance
  // endpoint (GitLab has no default instance) — and a GitHub token never
  // satisfies that demand.
  const refusal = validateStageEnv({ ...base, PLATFORM: "gitlab" } as never) ?? "";
  assert.match(refusal, /GitLab token/);
  assert.doesNotMatch(refusal, /GitHub token/);
  assert.equal(validateStageEnv({ ...base, PLATFORM: "gitlab", GH_TOKEN: "t" } as never) ?? "", refusal);
  assert.match(validateStageEnv({ ...base, PLATFORM: "gitlab", GITLAB_TOKEN: "g" } as never) ?? "", /GITLAB_API_URL/);
  assert.equal(
    validateStageEnv({ ...base, PLATFORM: "gitlab", GITLAB_TOKEN: "g", GITLAB_API_URL: "https://gitlab.example" } as never),
    null,
  );
});

test("eval fixture keys survive the stage-env projection and yield the offline adapter", async () => {
  // The real run path is buildStageEnv -> buildPlatformReadAdapter, so the
  // projection must carry the eval harness's SEMANTIC_FIXTURE_* keys —
  // they are not contract inputs or RunContext fields (#706 wave 0).
  const dir = mkdtempSync(join(tmpdir(), "semantic-"));
  try {
    mkdirSync(join(dir, ".semantic-fixture"));
    writeFileSync(join(dir, ".semantic-fixture", "pr.json"), JSON.stringify({ number: 9 }));
    const config = loadConfig(contract, {
      "repo": "o/r", "pr-number": "9",
      "ai-base-url": "http://m/v1", "ai-model": "m", "github-token": "tok",
    });
    const base: RunContext = {
      workspace: "/ws", runDir: "/run", repo: "o/r", prNumber: "9", headSha: "",
      isForkPr: "false", platform: "github", forgejoApiUrl: "", ciChecksFile: "",
      outputFilePath: "/dev/null", stepSummaryPath: "", baseRef: "",
    };
    const env = buildStageEnv(config, base, {
      REPO: "o/r", PR_NUMBER: "9", GITHUB_TOKEN: "tok",
      SEMANTIC_FIXTURE_MODE: "true", SEMANTIC_FIXTURE_DIR: dir,
    });
    assert.equal(env.SEMANTIC_FIXTURE_MODE, "true");
    assert.equal(env.SEMANTIC_FIXTURE_DIR, dir);
    const adapter = buildPlatformReadAdapter(env);
    assert.ok(adapter instanceof SemanticFixtureAdapter);
    // Offline by construction: the read is served from the fixture file,
    // never from a forge.
    assert.deepEqual(await adapter.getPr(), { number: 9 });
    // Without the keys the projection strips nothing and a real adapter
    // is built.
    const plain = buildPlatformReadAdapter(buildStageEnv(config, base, { REPO: "o/r", PR_NUMBER: "9", GITHUB_TOKEN: "tok" }));
    assert.ok(!(plain instanceof SemanticFixtureAdapter));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the Tangled identity signal survives the stage-env projection (#583)", () => {
  // The real run path is buildStageEnv -> buildPlatformReadAdapter; if the
  // projection dropped TANGLED_REPO_DID, auto resolution would silently
  // fall through to a GitHub adapter instead of a tangled identity.
  const config = loadConfig(contract, {
    "repo": "o/r", "pr-number": "9",
    "ai-base-url": "http://m/v1", "ai-model": "m", "github-token": "tok",
  });
  const base: RunContext = {
    workspace: "/ws", runDir: "/run", repo: "o/r", prNumber: "9", headSha: "",
    isForkPr: "false", platform: "auto", forgejoApiUrl: "", ciChecksFile: "",
    outputFilePath: "/dev/null", stepSummaryPath: "", baseRef: "",
  };
  const env = buildStageEnv(config, base, {
    REPO: "o/r", PR_NUMBER: "9", GITHUB_TOKEN: "tok",
    TANGLED_REPO_DID: "did:plc:repo",
  });
  assert.equal(env.TANGLED_REPO_DID, "did:plc:repo");
  // End to end through the real adapter boundary: the projected DID flips
  // auto to the Tangled read adapter (#585) instead of the GitHub fallback.
  assert.ok(buildPlatformReadAdapter(env) instanceof TangledAdapter);
  // Without the signal the same projection builds the GitHub adapter.
  const plain = buildPlatformReadAdapter(
    buildStageEnv(config, base, { REPO: "o/r", PR_NUMBER: "9", GITHUB_TOKEN: "tok" }),
  );
  assert.ok(plain instanceof GitHubAdapter);
});

test("#1020: smart-tier round and wall-clock inputs reach resolveLoopLimits from the runner's INPUT_ channel", async (t) => {
  const base: RunContext = {
    workspace: "/ws", runDir: "/run", repo: "o/r", prNumber: "9", headSha: "",
    isForkPr: "false", platform: "auto", forgejoApiUrl: "", ciChecksFile: "",
    outputFilePath: "/dev/null", stepSummaryPath: "", baseRef: "",
  };
  // The runner exports composite inputs as INPUT_<ID> with kebab IDs kept.
  const runnerEnv = (inputs: Record<string, string>, ambient: Record<string, string> = {}): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { ...ambient };
    for (const input of contract.inputs.filter((entry) => entry.required)) {
      env[`INPUT_${input.id.toUpperCase()}`] = `required-${input.id}`;
    }
    for (const [id, value] of Object.entries(inputs)) env[`INPUT_${id.toUpperCase()}`] = value;
    return env;
  };
  const stageFor = (env: NodeJS.ProcessEnv): Record<string, string> =>
    buildStageEnv(loadConfig(contract, rawInputsFromEnv(contract, env)), base, env);
  const cases: {
    name: string;
    inputs: Record<string, string>;
    ambient?: Record<string, string>;
    primary: [number, number, boolean];
  }[] = [
    {
      name: "runner default: loop limits exported empty",
      inputs: {},
      primary: [4, 600, false],
    },
    {
      name: "an explicit primary pair is honored",
      inputs: { "tool-max-rounds": "3", "tool-loop-wall-clock-sec": "300" },
      primary: [3, 300, true],
    },
  ];
  for (const entry of cases) {
    await t.test(entry.name, () => {
      const stage = stageFor(runnerEnv(entry.inputs, entry.ambient));
      assert.deepEqual(resolveLoopLimits(stage, "primary"), entry.primary, "primary limits");
    });
  }
  // A longer loop can finish more rounds, so a wall-clock change on an
  // unchanged diff has to re-review rather than skip as already reviewed.
  for (const id of ["tool-loop-wall-clock-sec"]) {
    await t.test(`changing ${id} changes the config hash`, () => {
      const hashOf = (value: string) => computeConfigHash(collectConfigLines(stageFor(runnerEnv({ [id]: value }))));
      assert.notEqual(hashOf("120"), hashOf("900"));
    });
  }
});

test("#928: env-only stage knobs survive buildStageEnv, so blind replays really skip human reviews", async () => {
  const base: RunContext = {
    workspace: "/ws", runDir: "/run", repo: "o/r", prNumber: "7", headSha: "",
    isForkPr: "false", platform: "github", forgejoApiUrl: "", ciChecksFile: "",
    outputFilePath: "/dev/null", stepSummaryPath: "", baseRef: "",
  };
  const config = loadConfig(contract, { "repo": "o/r", "pr-number": "7", "ai-base-url": "http://m/v1", "ai-model": "m" });
  const env = buildStageEnv(config, base, {
    HUMAN_REVIEWS_CONTEXT: "false", DEEP_REVIEW_EXECUTION: "prime_then_fanout", AI_FALLBACK_RETRIES: "2",
  });
  assert.equal(env.HUMAN_REVIEWS_CONTEXT, "false");
  assert.equal(env.DEEP_REVIEW_EXECUTION, "prime_then_fanout");
  assert.equal(env.AI_FALLBACK_RETRIES, "2");

  const review = { id: 1, state: "CHANGES_REQUESTED", user: { login: "maintainer", type: "User" }, body: "Blocker: the resolver ignores ctx.sourceSha.", commit_id: "a".repeat(40), submitted_at: "2026-09-30T00:00:00Z" };
  const adapter = { listPrReviewsPaginated: () => Promise.resolve({ ok: true, data: [review] }) } as never;
  const blind = new RunWorkspace(mkdtempSync(join(tmpdir(), "v3-hr-blind-")), false);
  await buildHumanReviewsSection(blind, adapter, "a".repeat(40), env as never);
  assert.equal(blind.readText("human-reviews.md") ?? "", "");
  const seeing = new RunWorkspace(mkdtempSync(join(tmpdir(), "v3-hr-open-")), false);
  await buildHumanReviewsSection(seeing, adapter, "a".repeat(40), buildStageEnv(config, base, {}) as never);
  assert.match(seeing.readText("human-reviews.md") ?? "", /ctx\.sourceSha/);
});

test("#1053: an unset fallback override stays out of the config fingerprint through the production projection", () => {
  // loadConfig → stageEnvFromConfig → collectConfigLines is exactly the
  // shipped precheck path. An installation that sets only
  // `ai-reasoning-effort` must NOT gain an `AI_FALLBACK_REASONING_EFFORT`
  // line from the new input's inheritance, or every cached review of that
  // configuration invalidates on upgrade; a configured override must add
  // the line and flip the hash.
  const unset = loadConfig(contract, {
    "repo": "o/r", "pr-number": "7",
    "ai-base-url": "http://m/v1", "ai-model": "m",
    "ai-reasoning-effort": "low",
  });
  const unsetLines = collectConfigLines(stageEnvFromConfig(unset));
  assert.equal(unsetLines.some((line) => line.startsWith("AI_FALLBACK_REASONING_EFFORT")), false);
  // A projection from a build without the input at all hashes identically:
  // the empty new key is invisible to the fingerprint.
  const withoutFeature = { ...stageEnvFromConfig(unset) };
  delete withoutFeature.AI_FALLBACK_REASONING_EFFORT;
  assert.deepEqual(unsetLines, collectConfigLines(withoutFeature));
  assert.equal(computeConfigHash(unsetLines), computeConfigHash(collectConfigLines(withoutFeature)));

  const overridden = loadConfig(contract, {
    "repo": "o/r", "pr-number": "7",
    "ai-base-url": "http://m/v1", "ai-model": "m",
    "ai-reasoning-effort": "low",
    "ai-fallback-reasoning-effort": "high",
  });
  const overriddenLines = collectConfigLines(stageEnvFromConfig(overridden));
  assert.ok(overriddenLines.includes("AI_FALLBACK_REASONING_EFFORT=high"));
  assert.notEqual(computeConfigHash(overriddenLines), computeConfigHash(unsetLines));
});

test("#1934: the source-host allowlist drives the config fingerprint only when it differs from the shipped default", () => {
  // The shipped loadConfig → stageEnvFromConfig → collectConfigLines path the
  // precheck runs. The non-empty contract default is always projected, so it
  // contributes nothing (no churn on upgrade). An explicit empty deny-all — what
  // the fork lane pins — contributes a line, so switching to deny-all does not
  // replay a review cached on the full default list. A reordering is the same
  // authority and stays inert.
  const base = { "repo": "o/r", "pr-number": "7", "ai-base-url": "http://m/v1", "ai-model": "m" };
  const defaultEnv = stageEnvFromConfig(loadConfig(contract, base));
  assert.equal(defaultEnv.ALLOWED_SOURCE_HOSTS, contractInputDefault("allowed-source-hosts"));

  const defaultLines = collectConfigLines(defaultEnv);
  assert.equal(defaultLines.some((line) => line.startsWith("ALLOWED_SOURCE_HOSTS")), false, "the default allowlist is inert");
  const withoutKey = { ...defaultEnv };
  delete withoutKey.ALLOWED_SOURCE_HOSTS;
  assert.deepEqual(defaultLines, collectConfigLines(withoutKey), "a default projection hashes like a build without the key");

  const denyAll = stageEnvFromConfig(loadConfig(contract, { ...base, "allowed-source-hosts": "" }));
  assert.equal(denyAll.ALLOWED_SOURCE_HOSTS, "");
  const denyAllLines = collectConfigLines(denyAll);
  assert.ok(denyAllLines.includes("ALLOWED_SOURCE_HOSTS="), "the deny-all binding contributes a line");
  assert.notEqual(computeConfigHash(denyAllLines), computeConfigHash(defaultLines), "deny-all invalidates a review cached on the default");

  // 'append' keeps the shipped defaults even when the addition is explicitly
  // empty, so that mode stays byte-identical to an unset installation.
  const appendEmpty = stageEnvFromConfig(loadConfig(contract, { ...base, "allowed-source-hosts": "", "allowed-source-hosts-mode": "append" }));
  assert.equal(appendEmpty.ALLOWED_SOURCE_HOSTS, contractInputDefault("allowed-source-hosts"));
  assert.deepEqual(collectConfigLines(appendEmpty), defaultLines);

  const narrowed = collectConfigLines(stageEnvFromConfig(loadConfig(contract, { ...base, "allowed-source-hosts": "registry.npmjs.org" })));
  assert.ok(narrowed.includes("ALLOWED_SOURCE_HOSTS=registry.npmjs.org"));
  assert.notEqual(computeConfigHash(narrowed), computeConfigHash(defaultLines));
  assert.notEqual(computeConfigHash(narrowed), computeConfigHash(denyAllLines));

  const reordered = { ...defaultEnv, ALLOWED_SOURCE_HOSTS: String(contractInputDefault("allowed-source-hosts")).split(",").reverse().join(",") };
  assert.deepEqual(collectConfigLines(reordered), collectConfigLines(withoutKey), "a reordered default is the same authority");
});

test("#914: the pr-gate's pinned head sha is projected from the ambient env into the stage env", () => {
  const base: RunContext = {
    workspace: "/ws", runDir: "/run", repo: "o/r", prNumber: "7", headSha: "",
    isForkPr: "false", platform: "github", forgejoApiUrl: "", ciChecksFile: "",
    outputFilePath: "/dev/null", stepSummaryPath: "", baseRef: "",
  };
  const config = loadConfig(contract, { "repo": "o/r", "pr-number": "7", "ai-base-url": "http://m/v1", "ai-model": "m" });
  const pinned = buildStageEnv(config, base, { PR_REVIEWER_GATE_HEAD_SHA: "a".repeat(40) });
  assert.equal(pinned.PR_REVIEWER_GATE_HEAD_SHA, "a".repeat(40));
  const unpinned = buildStageEnv(config, base, {});
  assert.equal(unpinned.PR_REVIEWER_GATE_HEAD_SHA, undefined);
});

test("#2037: dependency primary resolves a complete profile through the primary chain", () => {
  const env = stageEnvFromConfig(loadConfig(contract, {
    "repo": "o/r", "pr-number": "7", "ai-base-url": "http://base/v1", "ai-model": "main", "ai-api-key": "base-key",
    "ai-primary-base-url": "http://primary/v1", "ai-primary-api-format": "anthropic", "ai-primary-api-key": "primary-key",
    "ai-dependency-primary-enabled": "true", "ai-dependency-primary-model": "dep-model",
  }));
  const profiles = resolveTierProfiles(env);
  assert.equal(profiles.dependencyPrimary.resolved, true);
  assert.equal(profiles.dependencyPrimary.model, "dep-model");
  assert.equal(profiles.dependencyPrimary.baseUrl, "http://primary/v1");
  assert.equal(profiles.dependencyPrimary.apiFormat, "anthropic");
  assert.equal(profiles.dependencyPrimary.apiKey, "primary-key");
  // Primary-lane transport policy is shared, not reconfigured.
  assert.equal(profiles.dependencyPrimary.retries, profiles.primary.retries);
  assert.equal(profiles.dependencyPrimary.stream, profiles.primary.stream);
  assert.equal(profiles.dependencyPrimary.requestTimeoutSec, profiles.primary.requestTimeoutSec);
  // The window inherits the primary window through config.
  assert.equal(env.AI_DEPENDENCY_PRIMARY_MODEL_CONTEXT_TOKENS, env.PRIMARY_MODEL_CONTEXT_TOKENS);
});

test("#2037: dependency primary lane overrides do not leak across lanes", () => {
  const profiles = resolveTierProfiles({
    AI_BASE_URL: "http://m/v1", AI_MODEL: "m", AI_API_FORMAT: "openai",
    AI_DEPENDENCY_PRIMARY_MODEL: "dep", AI_DEPENDENCY_PRIMARY_API_FORMAT: "anthropic",
    AI_DEPENDENCY_PRIMARY_RESPONSE_FORMAT: "json_schema", AI_DEPENDENCY_PRIMARY_REASONING_EFFORT: "high",
    AI_DEPENDENCY_PRIMARY_ANTHROPIC_EFFORT_SUPPORT: "true",
    AI_ANTHROPIC_EFFORT_SUPPORT: "false", AI_ANTHROPIC_STRUCTURED_OUTPUT_SUPPORT: "true",
  });
  assert.equal(profiles.dependencyPrimary.apiFormat, "anthropic");
  assert.equal(profiles.dependencyPrimary.responseFormat, "json_schema");
  assert.equal(profiles.dependencyPrimary.reasoningEffort, "high");
  assert.equal(profiles.dependencyPrimary.anthropicEffortSupported, true);
  assert.equal(profiles.dependencyPrimary.anthropicStructuredOutputSupported, false);
  assert.equal(profiles.primary.anthropicEffortSupported, false);
  assert.equal(profiles.primary.anthropicStructuredOutputSupported, true);
  // Whitespace-only model stays unresolved.
  assert.equal(resolveTierProfiles({ AI_BASE_URL: "http://m/v1", AI_DEPENDENCY_PRIMARY_MODEL: "  " }).dependencyPrimary.resolved, false);
});

test("#2037: dependency credential conflict is refused only when the lane is selected", () => {
  const conflicting = {
    AI_BASE_URL: "http://m/v1", AI_MODEL: "main", AI_DEPENDENCY_PRIMARY_ENABLED: "true",
    AI_DEPENDENCY_PRIMARY_MODEL: "d", AI_DEPENDENCY_PRIMARY_BASE_URL: "https://u:p@h/v1",
    AI_DEPENDENCY_PRIMARY_API_KEY: "k",
  };
  // Resolution alone never refuses an inactive lane: disabled or ineligible
  // keeps the ordinary primary, so the conflict cannot block the review.
  const profiles = resolveTierProfiles(conflicting);
  assert.equal(profiles.dependencyPrimary.resolved, true);
  assert.equal(selectEffectivePrimary(profiles, { ...conflicting, AI_DEPENDENCY_PRIMARY_ENABLED: "false" }, true).lane, "primary");
  assert.equal(selectEffectivePrimary(profiles, conflicting, false).lane, "primary");
  // Selecting the lane refuses the conflict, naming the offending keys.
  assert.throws(
    () => selectEffectivePrimary(profiles, conflicting, true),
    /AI_DEPENDENCY_PRIMARY_BASE_URL carries a credential in its userinfo and AI_DEPENDENCY_PRIMARY_API_KEY carries a separate model credential/,
  );
  // An inherited key conflicts with a dependency-only credentialed URL too.
  const inheritedKey = resolveTierProfiles({
    AI_BASE_URL: "http://m/v1", AI_MODEL: "main", AI_API_KEY: "base-key",
    AI_DEPENDENCY_PRIMARY_ENABLED: "true", AI_DEPENDENCY_PRIMARY_MODEL: "d",
    AI_DEPENDENCY_PRIMARY_BASE_URL: "https://u:p@h/v1",
  });
  assert.throws(
    () => selectEffectivePrimary(inheritedKey, {
      AI_BASE_URL: "http://m/v1", AI_MODEL: "main", AI_API_KEY: "base-key",
      AI_DEPENDENCY_PRIMARY_ENABLED: "true", AI_DEPENDENCY_PRIMARY_MODEL: "d",
      AI_DEPENDENCY_PRIMARY_BASE_URL: "https://u:p@h/v1",
    }, true),
    /AI_DEPENDENCY_PRIMARY_BASE_URL carries a credential in its userinfo and AI_API_KEY carries a separate model credential/,
  );
});

test("#2037: selection requires opt-in, eligibility, and a resolved lane", () => {
  const base = { AI_BASE_URL: "http://m/v1", AI_MODEL: "main", AI_DEPENDENCY_PRIMARY_ENABLED: "true", AI_DEPENDENCY_PRIMARY_MODEL: "dep" };
  const profiles = resolveTierProfiles(base);
  assert.equal(selectEffectivePrimary(profiles, base, true).lane, "dependency-primary");
  assert.equal(selectEffectivePrimary(profiles, base, true).profile.model, "dep");
  assert.equal(selectEffectivePrimary(profiles, base, false).lane, "primary");
  assert.equal(selectEffectivePrimary(profiles, { ...base, AI_DEPENDENCY_PRIMARY_ENABLED: "false" }, true).lane, "primary");
  const unconfigured = resolveTierProfiles({ AI_BASE_URL: "http://m/v1", AI_MODEL: "main", AI_DEPENDENCY_PRIMARY_ENABLED: "true" });
  assert.equal(selectEffectivePrimary(unconfigured, { AI_DEPENDENCY_PRIMARY_ENABLED: "true" }, true).lane, "primary");
});
