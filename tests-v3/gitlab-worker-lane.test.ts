/** #1677: the GitLab WORKER lane.
 *
 * A GitLab review must be executable end to end on the controller daemon:
 * the daemon builds an execution envelope for it, the executor admits it,
 * the worker projects the GitLab credential into the engine's environment,
 * the engine's read seam sees the GitLab endpoint and token, the credential
 * plan validates, and the model gateway accepts the GitLab platform scope.
 *
 * The two credential families are DISJOINT: a GitLab token never satisfies a
 * GitHub-shaped demand, and a GitHub token never satisfies a GitLab one.
 * Every test below pins that separation as well as the positive path.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { V3_CONTRACT } from "../.v3-generated/contract.generated.js";
import { validateContract } from "../src/config/contract.js";
import { loadConfig } from "../src/config/load-config.js";
import { buildWorkerCredentialPlan, validateCredentialPlan } from "../src/credentials/index.js";
import { admissionStageEnv } from "../src/engine/admission.js";
import { validateExecutionRequest, executionCredentialEnvName } from "../src/executor/index.js";
import type { ExecutionRequest } from "../src/executor/index.js";
import { workerMain } from "../src/executor/worker-main.js";
import type { WorkerEngineOutcome } from "../src/executor/worker-main.js";
import type { ReviewDependencies, ReviewRequest } from "../src/engine/types.js";
import { createModelGateway } from "../src/gateway/gateway.js";
import { createGatewayCapabilityAuth } from "../src/gateway/capability.js";
import { InMemoryBudgetLedger } from "../src/gateway/budget.js";
import { InMemorySecretVault } from "../src/credentials/vault.js";
import type { VaultEntry } from "../src/credentials/vault.js";
import { validateBudgetLimits, type BudgetLedger } from "../src/gateway/types.js";
import { reconcileRepositories } from "../src/ingress/reconcile.js";
import { MemoryGenerationLedger } from "../src/ingress/dispatch.js";
import type { ReadResult } from "../src/ingress/api-client.js";
import { actionMain, GITLAB_REFUSAL_ON_ACTION_HOST } from "../src/run/action.js";
import { buildStageEnv, validateStageEnv, type RunContext } from "../src/run/env.js";
import { buildPlatformReadAdapter } from "../src/run/platform.js";
import { GitLabAdapter } from "../src/platform/gitlab.js";
import type { NormalizedModelResponse } from "../src/model/types.js";
import type { ChatRequestInput, ChatRequestOutcome } from "../src/transport/transport.js";

const contract = validateContract(V3_CONTRACT);
const HEAD = "aa11bb22cc33dd44ee55ff667788990001122334";
const BASE = "dd44ee55ff66aa77bb88cc99001122334455667788";
/** The GitLab instance WEB BASE (the platform seam appends `/api/v4`). */
const GITLAB_BASE = "https://gitlab.example";
const GITLAB_REPO = "group/subgroup/project";
const GITLAB_TOKEN = "glpat-raw-token-value";
const FORGE_TOKEN = "ghs_forge-publish-material";

// ── the execution envelope (#1677) ───────────────────────────────────────

function gitlabRequest(overrides: Partial<ExecutionRequest> = {}): ExecutionRequest {
  const root = mkdtempSync(join(tmpdir(), "gitlab-worker-lane-"));
  const runDir = join(root, "run");
  mkdirSync(runDir, { recursive: true });
  return Object.freeze({
    jobId: "job-1",
    runId: "run-1",
    attempt: 1,
    kind: "review",
    platform: "gitlab",
    forgeApiUrl: GITLAB_BASE,
    repoFullName: GITLAB_REPO,
    prNumber: 7,
    headSha: HEAD,
    baseSha: BASE,
    deadlineAtMs: 0,
    workspace: Object.freeze({
      rootPath: root,
      headSha: HEAD,
      mergeBaseSha: BASE,
      platform: "gitlab",
      repoFullName: GITLAB_REPO,
      createdAtMs: 0,
    }),
    profiles: Object.freeze({ executor: "local-dev", model: "fast", evidence: "" }),
    modelSelection: Object.freeze({
      baseUrl: "https://model.example/v1",
      modelId: "test-model-42",
      apiFormat: "openai" as const,
    }),
    credentials: Object.freeze([]) as readonly { name: string; reference: string }[],
    runDir,
    requestPath: join(runDir, "request.json"),
    resultPath: join(runDir, "result.json"),
    ...overrides,
  });
}

test("a gitlab execution envelope is admitted — the workspace shape and the request (#1677)", () => {
  const request = gitlabRequest();
  try {
    const accepted = validateExecutionRequest(JSON.parse(JSON.stringify(request)));
    assert.equal(accepted.platform, "gitlab");
    assert.equal(accepted.workspace.platform, "gitlab");
    assert.equal(accepted.forgeApiUrl, GITLAB_BASE);
    // The refusal names the ACCEPTED set — no "until #1677" wording is left.
    assert.throws(
      () => validateExecutionRequest({ ...JSON.parse(JSON.stringify(request)), platform: "gitea" }),
      /execution request\.platform must be 'github', 'forgejo', or 'gitlab'/,
    );
    assert.throws(
      () => validateExecutionRequest({
        ...JSON.parse(JSON.stringify(request)),
        workspace: { ...request.workspace, platform: "gitea" },
      }),
      /execution request\.workspace\.platform must be 'github', 'forgejo', or 'gitlab'/,
    );
  } finally {
    rmSync(request.workspace.rootPath, { recursive: true, force: true });
  }
});

test("a gitlab execution envelope without an endpoint is refused — GitLab has no default instance (#1677)", () => {
  const request = gitlabRequest({ forgeApiUrl: "" });
  try {
    assert.throws(
      () => validateExecutionRequest(JSON.parse(JSON.stringify(request))),
      /forgeApiUrl must be non-empty for gitlab/,
    );
  } finally {
    rmSync(request.workspace.rootPath, { recursive: true, force: true });
  }
});

// ── the credential plan (#1677) ──────────────────────────────────────────

test("a gitlab credential plan validates (#1677)", () => {
  const plan = buildWorkerCredentialPlan({
    jobId: "job-20261028-0001",
    runId: "run-20261028-0001",
    platform: "gitlab",
    repoFullName: GITLAB_REPO,
    installationId: "",
    fork: false,
    modelMode: "direct_worker",
    modelProfileName: "profile-a",
    evidenceProfileName: "",
    modelCredentialRef: "model-profile-a",
    evidenceCredentialRef: "",
    forgeCloneCredentialRef: "",
    forgePublishCredentialRef: "forge-publish-token",
    resultChannel: false,
    allowForkEvidence: false,
  });
  assert.equal(plan.platform, "gitlab");
  const validated = validateCredentialPlan(JSON.parse(JSON.stringify(plan)));
  assert.equal(validated.platform, "gitlab");
  // The refusal names the accepted set.
  assert.throws(
    () => validateCredentialPlan({ ...JSON.parse(JSON.stringify(plan)), platform: "gitea" }),
    /credential plan\.platform must be 'github', 'forgejo', or 'gitlab'/,
  );
});

// ── the model gateway (#1677) ────────────────────────────────────────────

test("the gateway accepts the gitlab platform scope (#1677)", async () => {
  const caps = validateBudgetLimits({ maxRequests: 40, maxTokens: 200_000, maxCostMicros: 5_000_000 });
  const perRequest = { maxTokens: 20_000, maxCostMicros: 500_000 };
  const ledger: BudgetLedger = new InMemoryBudgetLedger(caps, { now: () => 1_000_000 });
  const capability = createGatewayCapabilityAuth({ key: "controller-signing-key-0123456789", now: () => 1_000_000 });
  const entry: VaultEntry = {
    reference: "model-primary",
    scope: {
      platform: "gitlab",
      installationId: "1001",
      repoFullName: GITLAB_REPO,
      profileName: "primary",
      purpose: "model",
      unscopedDimensions: [],
    },
    material: { value: "sk-gitlab-scoped-provider-key-0001", expiresAtMs: 0 },
  };
  const calls: ChatRequestInput[] = [];
  const response: NormalizedModelResponse = {
    id: "resp-1",
    object: "chat.completion",
    model: "m",
    content: "verdict text",
    toolCalls: [],
    finishReason: "stop",
    usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
    error: undefined,
  };
  const gateway = createModelGateway({
    caps,
    perRequestBudget: perRequest,
    ledger,
    capability,
    broker: new InMemorySecretVault([entry], { now: () => 1_000_000 }),
    modelCredentialRef: "model-primary",
    profiles: {
      primary: {
        baseUrl: "https://model.example.invalid/v1",
        apiFormat: "openai",
        anthropicVersion: "2023-06-01",
        requestTimeoutSec: 5,
        connectTimeoutSec: 5,
      },
    },
    now: () => 1_000_000,
    runChat: async (input: ChatRequestInput): Promise<ChatRequestOutcome> => {
      calls.push(input);
      return { status: "ok", response, raw: response };
    },
  });
  const token = capability.mint({
    runId: "run-1",
    modelProfile: "primary",
    generation: ledger.generationFor("run-1"),
    limits: caps,
  }).token;
  const outcome = await gateway.call({
    token,
    runId: "run-1",
    modelProfile: "primary",
    role: "primary",
    usageId: "run-1:1",
    reservationId: "run-1:1",
    platform: "gitlab",
    installationId: "1001",
    repoFullName: GITLAB_REPO,
    payload: { endpointPath: "/chat/completions", body: { model: "m", stream: false, messages: [{ role: "user", content: "review this" }] } },
  });
  assert.ok(outcome.ok, JSON.stringify(outcome));
  assert.equal(calls.length, 1);
});

// ── the worker's ambient (#1677) ─────────────────────────────────────────

test("the worker ambient for gitlab carries GITLAB_TOKEN + GITLAB_API_URL and no GitHub token (#1677)", async () => {
  const request = gitlabRequest();
  const requests: ReviewRequest[] = [];
  const dependencies: ReviewDependencies[] = [];
  try {
    writeFileSync(request.requestPath, JSON.stringify(request), "utf8");
    const exit = await workerMain(
      [request.requestPath],
      { [executionCredentialEnvName("forge-publish")]: FORGE_TOKEN },
      {
        runReview: async (engineRequest: ReviewRequest, deps: ReviewDependencies): Promise<WorkerEngineOutcome> => {
          requests.push(engineRequest);
          dependencies.push(deps);
          writeFileSync(join(deps.runDir, "ai-output.json"), "{}", "utf8");
          return { reviewedHeadSha: HEAD };
        },
      },
    );
    assert.equal(exit, 0);
    assert.equal(requests.length, 1);
    const ambient = { ...(requests[0]?.ambient ?? {}) };
    // The GitLab family alone: the RAW token (the seam attaches it as the
    // `PRIVATE-TOKEN` header — never `Bearer`-prefixed) and the instance web
    // base (never with `/api/v4` appended).
    assert.equal(ambient["GITLAB_TOKEN"], FORGE_TOKEN);
    assert.equal(ambient["GITLAB_API_URL"], GITLAB_BASE);
    // A GitLab token must never satisfy a GitHub-shaped guard.
    assert.equal(Object.hasOwn(ambient, "GH_TOKEN"), false);
    assert.equal(Object.hasOwn(ambient, "GITHUB_TOKEN"), false);
    assert.equal(Object.hasOwn(ambient, "FORGEJO_TOKEN"), false);
    // The ambient carries the GitLab family and nothing else.
    assert.deepEqual(Object.keys(ambient).sort(), ["GITLAB_API_URL", "GITLAB_TOKEN"]);
    // The material never reaches the result file.
    const resultText = readFileSync(request.resultPath, "utf8");
    assert.equal(resultText.includes(FORGE_TOKEN), false);
  } finally {
    rmSync(request.workspace.rootPath, { recursive: true, force: true });
  }
});

// ── the engine's admission env (#1677) ───────────────────────────────────

function gitlabEngineRequest(overrides: Partial<ReviewRequest> = {}): ReviewRequest {
  return {
    repository: GITLAB_REPO,
    prNumber: "7",
    headSha: HEAD,
    baseRef: "",
    isForkPr: "false",
    platform: "gitlab",
    // The worker maps the envelope's forge base onto the engine request's
    // single endpoint field; for a GitLab run it is the instance web base.
    forgejoApiUrl: GITLAB_BASE,
    ciChecksFile: "",
    inputs: { "ai-base-url": "https://model.example/v1", "ai-model": "m" },
    ambient: { GITLAB_TOKEN, GITLAB_API_URL: GITLAB_BASE },
    triggerReason: "push",
    forceRereview: false,
    ...overrides,
  };
}

test("the engine's admission env for a gitlab run carries the GitLab endpoint and token, never a GitHub token (#1677)", () => {
  const env = admissionStageEnv(contract, gitlabEngineRequest(), "/checkouts/pr") as Record<string, string>;
  // The GitLab endpoint reaches the env under the adapter's own name, and
  // the platform is the GitLab family — the resolver must never see a
  // Forgejo endpoint and select that family.
  assert.equal(env["GITLAB_API_URL"], GITLAB_BASE);
  assert.equal(env["GITLAB_TOKEN"], GITLAB_TOKEN);
  assert.equal(env["PLATFORM"], "gitlab");
  assert.equal(env["REPO"], GITLAB_REPO);
  assert.equal(env["PR_NUMBER"], "7");
  // The Forgejo family's endpoint must not carry the GitLab base, and no
  // GitHub token may be bound from the GitLab material.
  assert.notEqual(env["FORGEJO_API_URL"], GITLAB_BASE);
  assert.equal(env["FORGEJO_API_URL"] ?? "", "");
  assert.equal(env["GH_TOKEN"] ?? "", "");
  assert.equal(env["GITHUB_TOKEN"] ?? "", "");

  // The engine's READ seam sees the GitLab identity: the adapter built from
  // this env is the GitLab one, bound to the nested project path (never a
  // GitHub or Forgejo adapter).
  const adapter = buildPlatformReadAdapter(env as never);
  assert.ok(adapter instanceof GitLabAdapter);
  assert.equal(adapter.platform, "gitlab");
  assert.equal(adapter.repo, GITLAB_REPO);
});

// ── the engine's stage env (#1677) ───────────────────────────────────────

test("the engine's stage env for a gitlab run carries the GitLab channel and no GitHub token (#1677)", () => {
  const config = loadConfig(contract, {
    "repo": GITLAB_REPO,
    "pr-number": "7",
    "ai-base-url": "https://model.example/v1",
    "ai-model": "m",
    // The GitHub token input is configured but must never reach a GitLab
    // run: the families are disjoint.
    "github-token": "ghs_a_github_token",
  });
  const context: RunContext = {
    workspace: "/ws",
    runDir: "/run",
    repo: GITLAB_REPO,
    prNumber: "7",
    headSha: HEAD,
    isForkPr: "false",
    platform: "gitlab",
    forgejoApiUrl: "",
    ciChecksFile: "",
    outputFilePath: "/dev/null",
    stepSummaryPath: "",
    baseRef: "",
  };
  const env = buildStageEnv(config, context, {
    GITLAB_TOKEN,
    GITLAB_API_URL: GITLAB_BASE,
    GH_TOKEN: "ghs_an_ambient_github_token",
  });
  assert.equal(env["GITLAB_TOKEN"], GITLAB_TOKEN);
  assert.equal(env["GITLAB_API_URL"], GITLAB_BASE);
  assert.equal(env["GH_TOKEN"], undefined);
  assert.equal(env["GITHUB_TOKEN"], undefined);
  // The Forgejo family's endpoint is not the GitLab base.
  assert.notEqual(env["FORGEJO_API_URL"], GITLAB_BASE);
  // The GitHub/Forgejo/Tangled lanes are untouched: the same projection with
  // a GitHub platform still binds GH_TOKEN.
  const githubEnv = buildStageEnv(config, { ...context, platform: "github" }, { GH_TOKEN: "ghs_ambient" });
  assert.equal(githubEnv["GH_TOKEN"], "ghs_ambient");
  assert.equal(githubEnv["GITLAB_TOKEN"], undefined);
});

test("a gitlab run's env is coherent with the platform seam — the config's default auth method does not refuse it (#1677)", () => {
  // The contract projects `forgejo-auth-method` ("token") into EVERY stage
  // env, so a GitLab run carries the Forgejo family's neutral default. The
  // seam must tolerate it (the Forgejo-only `authorized_integration` mode is
  // the cross-family misconfiguration it refuses), or every GitLab run
  // would be refused at the read seam.
  const config = loadConfig(contract, {
    "repo": GITLAB_REPO,
    "pr-number": "7",
    "ai-base-url": "https://model.example/v1",
    "ai-model": "m",
  });
  const context: RunContext = {
    workspace: "/ws",
    runDir: "/run",
    repo: GITLAB_REPO,
    prNumber: "7",
    headSha: HEAD,
    isForkPr: "false",
    platform: "gitlab",
    forgejoApiUrl: "",
    ciChecksFile: "",
    outputFilePath: "/dev/null",
    stepSummaryPath: "",
    baseRef: "",
  };
  const env = buildStageEnv(config, context, {
    GITLAB_TOKEN,
    GITLAB_API_URL: GITLAB_BASE,
  });
  assert.equal(env["FORGEJO_AUTH_METHOD"], "token");
  assert.equal(validateStageEnv(env as never), null);
  // The read seam constructs the GitLab adapter from that env — no
  // cross-family refusal, no GitHub fallback.
  assert.equal(buildPlatformReadAdapter(env as never).platform, "gitlab");
  // The admission env (the precheck's) is coherent the same way.
  const admission = admissionStageEnv(contract, {
    repository: GITLAB_REPO,
    prNumber: "7",
    platform: "gitlab",
    forgejoApiUrl: GITLAB_BASE,
    inputs: { "ai-base-url": "https://model.example/v1", "ai-model": "m" },
    ambient: { GITLAB_TOKEN, GITLAB_API_URL: GITLAB_BASE },
  } as never, "/ws");
  assert.equal(admission["GITLAB_TOKEN"], GITLAB_TOKEN);
  assert.equal(admission["GITLAB_API_URL"], GITLAB_BASE);
  assert.equal(buildPlatformReadAdapter(admission as never).platform, "gitlab");
});

test("validateStageEnv accepts a properly provisioned gitlab run and refuses one with only a GitHub token (#1677)", () => {  const base = {
    REPO: GITLAB_REPO,
    PR_NUMBER: "7",
    AI_BASE_URL: "https://model.example/v1",
    AI_MODEL: "m",
    PLATFORM: "gitlab",
  };
  // Properly provisioned: the GitLab token AND the instance endpoint.
  assert.equal(
    validateStageEnv({ ...base, GITLAB_TOKEN, GITLAB_API_URL: GITLAB_BASE } as never),
    null,
  );
  // A GitHub token never satisfies the GitLab demand.
  const githubOnly = validateStageEnv({ ...base, GH_TOKEN: "ghs_a_github_token", GITHUB_TOKEN: "ghs_a_github_token" } as never) ?? "";
  assert.match(githubOnly, /GitLab token/);
  assert.doesNotMatch(githubOnly, /GitHub token/);
  // The endpoint is required too: GitLab has no default instance.
  const noEndpoint = validateStageEnv({ ...base, GITLAB_TOKEN } as never) ?? "";
  assert.match(noEndpoint, /GITLAB_API_URL/);
  // The GitHub lane keeps requiring its own token.
  assert.match(
    validateStageEnv({ ...base, PLATFORM: "github", GH_TOKEN: "" } as never) ?? "",
    /Missing GitHub token/,
  );
  assert.equal(validateStageEnv({ ...base, PLATFORM: "github", GH_TOKEN: "t" } as never), null);
});

// ── the Action host (#1677) ──────────────────────────────────────────────

test("the Action host refuses a resolved gitlab run — GitLab reviews run on the controller daemon (#1677)", async () => {
  const runnerTemp = mkdtempSync(join(tmpdir(), "gitlab-action-host-"));
  try {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      GITHUB_ACTIONS: "true",
      GITHUB_REPOSITORY: GITLAB_REPO,
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_WORKSPACE: join(runnerTemp, "workspace"),
      RUNNER_TEMP: runnerTemp,
      GITHUB_OUTPUT: join(runnerTemp, "gh-output.txt"),
      PR_NUMBER: "7",
      "INPUT_PR-NUMBER": "7",
      "INPUT_REPO": GITLAB_REPO,
      "INPUT_AI-BASE-URL": "https://model.example/v1",
      "INPUT_AI-MODEL": "m",
      "INPUT_PLATFORM": "gitlab",
    };
    await assert.rejects(
      async () => await actionMain(env),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, GITLAB_REFUSAL_ON_ACTION_HOST);
        assert.match(error.message, /controller daemon/);
        return true;
      },
    );
  } finally {
    rmSync(runnerTemp, { recursive: true, force: true });
  }
});

// ── the reconciliation poll (#1677) ──────────────────────────────────────

test("the reconcile pass matches a nested GitLab project path (#1677)", async () => {
  const barePr = {
    number: 7,
    id: 991,
    head: { sha: HEAD, repo: { full_name: GITLAB_REPO } },
    base: { sha: BASE, repo: { full_name: GITLAB_REPO } },
    merged: false,
    draft: false,
  };
  const lister = async (): Promise<ReadResult<unknown[]>> => ({ ok: true, data: [barePr] });
  const report = await reconcileRepositories({
    platform: "gitlab",
    listOpenPullRequests: lister,
    repos: [GITLAB_REPO],
    ledger: new MemoryGenerationLedger(),
  });
  // The nested project identity converges with the intake's canonical
  // identity instead of being reported as a failed repository.
  assert.deepEqual([...report.failedRepositories], []);
  assert.equal(report.jobs.length, 1);
  assert.equal(report.skipped, 0);
  assert.equal(report.jobs[0]?.repoFullName, GITLAB_REPO);
  assert.equal(report.jobs[0]?.platform, "gitlab");
});
