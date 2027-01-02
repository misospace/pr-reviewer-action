/** The production worker entrypoint (#733 worker-image contract, #738
 * Phase A1): envelope resolution (final argv element vs the coordination
 * env var), fail-closed envelope parsing/validation (no result file on an
 * unreadable or invalid envelope), the result-file protocol (a valid,
 * executor-contract-conforming result is written for every terminal
 * outcome), and the cancellation/deadline semantics agreed with the local
 * executor's classification, and the #1496 model-selection mapping
 * (envelope coordinates → engine inputs, #735 projected credential →
 * optional `ai-api-key` input that never reaches the result file), the
 * #1997 declared-context-window mapping (envelope
 * `modelSelection.contextTokens` → the engine's `model-context-tokens`
 * input, resolving to the same engine state the Action path's raw inputs
 * produce), and the
 * snapshot-identity plumbing (envelope workspace commit triple →
 * `ReviewDependencies.snapshotIdentity`, refused when the workspace is not
 * provably this run's reviewed head). The
 * review runner is injected — the worker must not need model calls to be
 * testable. */

import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import {
  EXECUTION_REQUEST_ENV_KEY,
  validateExecutionResult,
  type ExecutionRequest,
  type ExecutionResult,
} from "../src/executor/index.js";
import { executionCredentialEnvName } from "../src/executor/types.js";
import { workerMain } from "../src/executor/worker-main.js";
import type { WorkerEngineOutcome } from "../src/executor/worker-main.js";
import type { ReviewDependencies, ReviewRequest } from "../src/engine/types.js";
import { V3_CONTRACT } from "../.v3-generated/contract.generated.js";
import { validateContract } from "../src/config/contract.js";
import { loadConfig } from "../src/config/load-config.js";
import { MAX_MODEL_CONTEXT_TOKENS } from "../src/config/instance-config.js";
import { stageEnvFromConfig } from "../src/run/env.js";
import { resolveTierBudgets } from "../src/corpus/budgets.js";
import { declaredWindowTokens } from "../src/tools/loop-limits.js";

const HEAD = "aa11bb22cc33dd44ee55ff667788990001122334";
const BASE = "dd44ee55ff66aa77bb88cc9900112233445566ff";

// ── in-file harness ─────────────────────────────────────────────────────

let runSeq = 0;

interface Fixture {
  readonly request: ExecutionRequest;
  readonly root: string;
}

function makeRequest(overrides: Partial<ExecutionRequest> = {}): Fixture {
  const root = mkdtempSync(path.join(tmpdir(), "worker-main-"));
  const runDir = path.join(root, "run");
  mkdirSync(runDir, { recursive: true });
  const request: ExecutionRequest = Object.freeze({
    jobId: "job-1",
    runId: `run-${++runSeq}`,
    attempt: 1,
    kind: "review",
    platform: "github",
    forgeApiUrl: "https://api.github.com",
    repoFullName: "owner/repo",
    prNumber: 7,
    headSha: HEAD,
    baseSha: BASE,
    deadlineAtMs: 0,
    workspace: Object.freeze({
      rootPath: root,
      headSha: HEAD,
      mergeBaseSha: BASE,
      platform: "github",
      repoFullName: "owner/repo",
      createdAtMs: 0,
    }),
    profiles: Object.freeze({ executor: "local-dev", model: "fast", evidence: "default" }),
    modelSelection: Object.freeze({
      baseUrl: "https://model.example/v1",
      modelId: "test-model-42",
      apiFormat: "openai" as const,
    }),
    credentials: Object.freeze([]) as readonly { name: string; reference: string }[],
    runDir,
    requestPath: path.join(runDir, "request.json"),
    resultPath: path.join(runDir, "result.json"),
    ...overrides,
  });
  writeFileSync(request.requestPath, JSON.stringify(request), "utf8");
  return { request, root };
}

function cleanup(fixture: Fixture): void {
  rmSync(fixture.root, { recursive: true, force: true });
}

/** The fake review runner the tests inject: it records the request and
 * dependencies it was handed and resolves with the given outcome (or
 * rejects with the given error) — no model calls. */
interface FakeRun {
  requests: ReviewRequest[];
  dependencies: ReviewDependencies[];
}

function fakeRunner(
  behavior: (request: ReviewRequest, dependencies: ReviewDependencies) => Promise<WorkerEngineOutcome>,
): { run: FakeRun; deps: { runReview: (request: ReviewRequest, dependencies: ReviewDependencies) => Promise<WorkerEngineOutcome> } } {
  const run: FakeRun = { requests: [], dependencies: [] };
  return {
    run,
    deps: {
      runReview: async (request: ReviewRequest, dependencies: ReviewDependencies): Promise<WorkerEngineOutcome> => {
        run.requests.push(request);
        run.dependencies.push(dependencies);
        return await behavior(request, dependencies);
      },
    },
  };
}

function readResult(request: ExecutionRequest): unknown {
  return JSON.parse(readFileSync(request.resultPath, "utf8"));
}

function assertConformingResult(
  request: ExecutionRequest,
  expected: Partial<ExecutionResult>,
): ExecutionResult {
  const parsed: unknown = readResult(request);
  const result = validateExecutionResult(parsed, { runDir: request.runDir });
  assert.equal(result.runId, request.runId);
  assert.equal(result.jobId, request.jobId);
  for (const [key, value] of Object.entries(expected)) {
    assert.deepEqual((result as unknown as Record<string, unknown>)[key], value);
  }
  return result;
}

// ── happy path ──────────────────────────────────────────────────────────

test("a completed run writes a contract-conforming result naming the publication artifact", async () => {
  const fixture = makeRequest();
  try {
    const { run, deps } = fakeRunner(async (_request, dependencies) => {
      // The real engine persists its run artifacts (ai-output.json among
      // them) into the run directory it was handed; the fake mirrors that
      // so the completion check sees a real engine run's shape.
      writeFileSync(path.join(dependencies.runDir, "ai-output.json"), "{}", "utf8");
      return { reviewedHeadSha: HEAD };
    });
    const exit = await workerMain([fixture.request.requestPath], {}, deps);
    assert.equal(exit, 0);
    // The fake engine ran against the mapped engine request.
    assert.equal(run.requests.length, 1);
    assert.equal(run.requests[0]?.repository, "owner/repo");
    assert.equal(run.requests[0]?.prNumber, "7");
    assert.equal(run.requests[0]?.headSha, HEAD);
    assert.equal(run.requests[0]?.baseRef, BASE);
    assert.equal(run.requests[0]?.platform, "github");
    assert.equal(run.dependencies[0]?.workspace, fixture.root);
    assert.equal(run.dependencies[0]?.runDir, fixture.request.runDir);
    // The envelope workspace's proven commit triple rides the engine deps:
    // head matches the run's reviewed head, merge base is an exact SHA.
    assert.deepEqual(run.dependencies[0]?.snapshotIdentity, { baseSha: BASE, headSha: HEAD, mergeBaseSha: BASE });
    // The result names the publication artifact the engine persisted.
    const result = assertConformingResult(fixture.request, {
      status: "completed",
      resultHeadSha: HEAD,
      failureCategory: "",
      failureMessage: "",
      resultArtifactPath: path.join(fixture.request.runDir, "ai-output.json"),
    });
    assert.ok(existsSync(result.resultArtifactPath));
    assert.ok(result.resourceMs >= 0);
  } finally {
    cleanup(fixture);
  }
});

test("the envelope's forge API base URL reaches the engine request verbatim (#1433)", async () => {
  const cases: readonly { readonly platform: "github" | "forgejo"; readonly forgeApiUrl: string }[] = [
    { platform: "github", forgeApiUrl: "https://ghe.example/api/v3" },
    // "" means "engine default" and must NOT be replaced by a `??`-style
    // fallback: the engine's own admission applies the platform default.
    { platform: "github", forgeApiUrl: "" },
    { platform: "forgejo", forgeApiUrl: "https://forge.example" },
  ];
  for (const testCase of cases) {
    const fixture = makeRequest({ platform: testCase.platform, forgeApiUrl: testCase.forgeApiUrl });
    try {
      const { run, deps } = fakeRunner(async () => ({ reviewedHeadSha: HEAD }));
      writeFileSync(path.join(fixture.request.runDir, "ai-output.json"), "{}", "utf8");
      assert.equal(await workerMain([fixture.request.requestPath], {}, deps), 0);
      assert.equal(run.requests.length, 1);
      assert.equal(run.requests[0]?.platform, testCase.platform);
      assert.equal(run.requests[0]?.forgejoApiUrl, testCase.forgeApiUrl);
    } finally {
      cleanup(fixture);
    }
  }
});

test("the envelope path resolves from the FINAL argv element, even with operator args", async () => {
  const fixture = makeRequest();
  try {
    const { deps } = fakeRunner(async () => ({ reviewedHeadSha: HEAD }));
    writeFileSync(path.join(fixture.request.runDir, "ai-output.json"), "{}", "utf8");
    const exit = await workerMain(["--verbose", "nonsense", fixture.request.requestPath], {}, deps);
    assert.equal(exit, 0);
    assertConformingResult(fixture.request, { status: "completed" });
  } finally {
    cleanup(fixture);
  }
});

test("a bare envelope as argv[0] (zero operator args) is the final element too", async () => {
  const fixture = makeRequest();
  try {
    const { deps } = fakeRunner(async () => ({ reviewedHeadSha: HEAD }));
    writeFileSync(path.join(fixture.request.runDir, "ai-output.json"), "{}", "utf8");
    const exit = await workerMain([fixture.request.requestPath], {}, deps);
    assert.equal(exit, 0);
    assertConformingResult(fixture.request, { status: "completed" });
  } finally {
    cleanup(fixture);
  }
});

test("the coordination env var is the fallback when argv carries no envelope path", async () => {
  const fixture = makeRequest();
  try {
    const { deps } = fakeRunner(async () => ({ reviewedHeadSha: HEAD }));
    writeFileSync(path.join(fixture.request.runDir, "ai-output.json"), "{}", "utf8");
    const exit = await workerMain([], { [EXECUTION_REQUEST_ENV_KEY]: fixture.request.requestPath }, deps);
    assert.equal(exit, 0);
    assertConformingResult(fixture.request, { status: "completed" });
  } finally {
    cleanup(fixture);
  }
});

test("argv wins over the env var when both name an envelope", async () => {
  const other = makeRequest();
  const fixture = makeRequest();
  try {
    const { deps } = fakeRunner(async () => ({ reviewedHeadSha: HEAD }));
    writeFileSync(path.join(fixture.request.runDir, "ai-output.json"), "{}", "utf8");
    const exit = await workerMain(
      [fixture.request.requestPath],
      { [EXECUTION_REQUEST_ENV_KEY]: other.request.requestPath },
      deps,
    );
    assert.equal(exit, 0);
    assertConformingResult(fixture.request, { status: "completed" });
    assert.equal(existsSync(other.request.resultPath), false);
  } finally {
    cleanup(other);
    cleanup(fixture);
  }
});

test("the engine's verified reviewed head is the result head when the envelope pins none", async () => {
  const fixture = makeRequest({ headSha: "" });
  try {
    const { deps } = fakeRunner(async () => ({ reviewedHeadSha: HEAD }));
    writeFileSync(path.join(fixture.request.runDir, "ai-output.json"), "{}", "utf8");
    const exit = await workerMain([fixture.request.requestPath], {}, deps);
    assert.equal(exit, 0);
    assertConformingResult(fixture.request, { status: "completed", resultHeadSha: HEAD });
  } finally {
    cleanup(fixture);
  }
});

// ── model selection (#1496) ─────────────────────────────────────────────

// snapshot identity ───────────────────────────────────────────────────────

test("a workspace whose head is not the run's reviewed head carries no snapshot identity", async () => {
  const base = makeRequest();
  const fixture = makeRequest({
    workspace: Object.freeze({
      ...base.request.workspace,
      headSha: "bb22cc33dd44ee55ff66aa77bb88cc9900112233",
    }),
  });
  try {
    const { run, deps } = fakeRunner(async () => ({ reviewedHeadSha: HEAD }));
    writeFileSync(path.join(fixture.request.runDir, "ai-output.json"), "{}", "utf8");
    // The run proceeds exactly as before this plumbing (job kinds that
    // legitimately carry no matching workspace keep working), but the
    // mismatched workspace is NEVER handed to the engine as snapshot
    // authority: the identity is refused, so revision-addressed evidence
    // can only fail closed downstream.
    assert.equal(await workerMain([fixture.request.requestPath], {}, deps), 0);
    assert.equal(run.dependencies[0]?.snapshotIdentity, undefined);
  } finally {
    cleanup(base);
    cleanup(fixture);
  }
});

test("an empty merge base (unproven diff base) runs the engine without a snapshot identity", async () => {
  const base = makeRequest();
  const fixture = makeRequest({
    workspace: Object.freeze({ ...base.request.workspace, mergeBaseSha: "" }),
  });
  try {
    const { run, deps } = fakeRunner(async () => ({ reviewedHeadSha: HEAD }));
    writeFileSync(path.join(fixture.request.runDir, "ai-output.json"), "{}", "utf8");
    assert.equal(await workerMain([fixture.request.requestPath], {}, deps), 0);
    assert.equal(run.dependencies[0]?.snapshotIdentity, undefined);
  } finally {
    cleanup(base);
    cleanup(fixture);
  }
});

test("a non-exact workspace head (short SHA) carries no snapshot identity", async () => {
  const base = makeRequest();
  const fixture = makeRequest({
    workspace: Object.freeze({ ...base.request.workspace, headSha: HEAD.slice(0, 12) }),
  });
  try {
    const { run, deps } = fakeRunner(async () => ({ reviewedHeadSha: HEAD }));
    writeFileSync(path.join(fixture.request.runDir, "ai-output.json"), "{}", "utf8");
    assert.equal(await workerMain([fixture.request.requestPath], {}, deps), 0);
    assert.equal(run.dependencies[0]?.snapshotIdentity, undefined);
  } finally {
    cleanup(base);
    cleanup(fixture);
  }
});

test("the envelope's model selection reaches the engine inputs verbatim (#1496)", async () => {
  const fixture = makeRequest();
  try {
    const { run, deps } = fakeRunner(async (_request, dependencies) => {
      writeFileSync(path.join(dependencies.runDir, "ai-output.json"), "{}", "utf8");
      return { reviewedHeadSha: HEAD };
    });
    const exit = await workerMain([fixture.request.requestPath], {}, deps);
    assert.equal(exit, 0);
    assert.equal(run.requests.length, 1);
    const inputs = run.requests[0]?.inputs ?? {};
    assert.equal(inputs["ai-base-url"], fixture.request.modelSelection.baseUrl);
    assert.equal(inputs["ai-model"], fixture.request.modelSelection.modelId);
    assert.equal(inputs["ai-api-format"], fixture.request.modelSelection.apiFormat);
  } finally {
    cleanup(fixture);
  }
});

test("the envelope's declared model context window reaches the engine inputs (#1997)", async () => {
  const fixture = makeRequest({
    modelSelection: Object.freeze({
      baseUrl: "https://model.example/v1",
      modelId: "test-model-42",
      apiFormat: "openai" as const,
      contextTokens: 32768,
    }),
  });
  try {
    const { run, deps } = fakeRunner(async (_request, dependencies) => {
      writeFileSync(path.join(dependencies.runDir, "ai-output.json"), "{}", "utf8");
      return { reviewedHeadSha: HEAD };
    });
    assert.equal(await workerMain([fixture.request.requestPath], {}, deps), 0);
    assert.equal(run.requests[0]?.inputs["model-context-tokens"], "32768");
  } finally {
    cleanup(fixture);
  }
});

test("an envelope with no declared window carries no model-context-tokens input (#1997)", async () => {
  const fixture = makeRequest();
  try {
    const { run, deps } = fakeRunner(async (_request, dependencies) => {
      writeFileSync(path.join(dependencies.runDir, "ai-output.json"), "{}", "utf8");
      return { reviewedHeadSha: HEAD };
    });
    assert.equal(await workerMain([fixture.request.requestPath], {}, deps), 0);
    assert.equal("model-context-tokens" in (run.requests[0]?.inputs ?? {}), false);
  } finally {
    cleanup(fixture);
  }
});

test("a malformed declared context window refuses the envelope before any engine run (#1997)", async () => {
  const malformed: readonly unknown[] = [
    0,
    -1,
    1.5,
    MAX_MODEL_CONTEXT_TOKENS + 1,
    "32768",
    true,
    null,
  ];
  for (const contextTokens of malformed) {
    const fixture = makeRequest();
    try {
      const raw = JSON.parse(readFileSync(fixture.request.requestPath, "utf8")) as Record<string, unknown>;
      const selection = raw["modelSelection"] as Record<string, unknown>;
      selection["contextTokens"] = contextTokens;
      writeFileSync(fixture.request.requestPath, JSON.stringify(raw), "utf8");
      const exit = await workerMain([fixture.request.requestPath], {});
      assert.equal(exit === 0, false, `contextTokens ${String(contextTokens)} must refuse the envelope`);
      assert.equal(existsSync(fixture.request.resultPath), false);
    } finally {
      cleanup(fixture);
    }
  }
});

test("the declared window resolves to the same engine state on the Action and worker paths (#1997)", async () => {
  // The Action path: the workflow-declared raw inputs the engine resolves.
  const actionInputs: Record<string, string> = {
    "ai-base-url": "https://model.example/v1",
    "ai-model": "test-model-42",
    "ai-api-format": "openai",
    "model-context-tokens": "32768",
  };
  // The worker path: the envelope's declared window, mapped by worker-main.
  const fixture = makeRequest({
    modelSelection: Object.freeze({
      baseUrl: "https://model.example/v1",
      modelId: "test-model-42",
      apiFormat: "openai" as const,
      contextTokens: 32768,
    }),
  });
  try {
    const { run, deps } = fakeRunner(async (_request, dependencies) => {
      writeFileSync(path.join(dependencies.runDir, "ai-output.json"), "{}", "utf8");
      return { reviewedHeadSha: HEAD };
    });
    assert.equal(await workerMain([fixture.request.requestPath], {}, deps), 0);
    const workerInputs: Record<string, string | undefined> = { ...(run.requests[0]?.inputs ?? {}) };
    assert.equal(workerInputs["model-context-tokens"], "32768");

    const contract = validateContract(V3_CONTRACT);
    const actionConfig = loadConfig(contract, actionInputs);
    const workerConfig = loadConfig(contract, workerInputs);
    assert.equal(actionConfig.modelContextTokens, 32768);
    assert.equal(workerConfig.modelContextTokens, 32768);
    // Per-lane inheritance matches on both paths.
    assert.equal(workerConfig.primaryModelContextTokens, 32768);
    assert.equal(workerConfig.fallbackModelContextTokens, 32768);

    const actionEnv = stageEnvFromConfig(actionConfig);
    const workerEnv = stageEnvFromConfig(workerConfig);
    assert.equal(workerEnv.MODEL_CONTEXT_TOKENS, actionEnv.MODEL_CONTEXT_TOKENS);
    assert.equal(workerEnv.PRIMARY_MODEL_CONTEXT_TOKENS, actionEnv.PRIMARY_MODEL_CONTEXT_TOKENS);
    assert.equal(workerEnv.FALLBACK_MODEL_CONTEXT_TOKENS, actionEnv.FALLBACK_MODEL_CONTEXT_TOKENS);
    assert.equal(declaredWindowTokens(workerEnv, "primary"), declaredWindowTokens(actionEnv, "primary"));

    const budgets = (env: Record<string, string | undefined>) => resolveTierBudgets({
      modelContextTokens: env.MODEL_CONTEXT_TOKENS,
      primaryModelContextTokens: env.PRIMARY_MODEL_CONTEXT_TOKENS,
      fallbackModelContextTokens: env.FALLBACK_MODEL_CONTEXT_TOKENS,
      aiMaxTokens: env.AI_MAX_TOKENS,
      contextLimitMode: env.CONTEXT_LIMIT_MODE,
    });
    assert.deepEqual(budgets(workerEnv), budgets(actionEnv));

    // Proof of the mismatch this closes: an envelope WITHOUT the declared
    // window (the pre-#1997 worker state) resolves the default window mode
    // instead — no declared window, different budgets.
    const unmappedConfig = loadConfig(contract, { ...actionInputs, "model-context-tokens": undefined });
    assert.equal(unmappedConfig.modelContextTokens, "");
    const unmappedEnv = stageEnvFromConfig(unmappedConfig);
    assert.equal(declaredWindowTokens(unmappedEnv, "primary"), null);
    assert.notDeepEqual(budgets(unmappedEnv), budgets(actionEnv));
  } finally {
    cleanup(fixture);
  }
});

test("the worker deliberately consumes no evidence config — the envelope's evidence name is inert identity (#1711)", async () => {
  // REPRODUCTION of #1711: the empty evidence name (the instance config
  // declares no providers — Action-mode parity) must validate and run, and
  // in EITHER state no evidence-provider input may reach the engine: the
  // executor deliberately does not plumb evidence config into the worker
  // (#1711) — the envelope's evidence name is identity metadata only.
  for (const evidence of ["", "default"]) {
    const fixture = makeRequest({
      profiles: Object.freeze({ executor: "local-dev", model: "fast", evidence }),
    });
    try {
      const { run, deps } = fakeRunner(async () => ({ reviewedHeadSha: HEAD }));
      writeFileSync(path.join(fixture.request.runDir, "ai-output.json"), "{}", "utf8");
      assert.equal(await workerMain([fixture.request.requestPath], {}, deps), 0);
      assertConformingResult(fixture.request, { status: "completed" });
      const inputs = run.requests[0]?.inputs ?? {};
      assert.equal(
        Object.keys(inputs).some((key) => /evidence/i.test(key)),
        false,
        `the engine inputs must carry no evidence input (evidence name: '${evidence}')`,
      );
      const ambient = run.requests[0]?.ambient ?? {};
      assert.equal(
        Object.keys(ambient).some((key) => /evidence/i.test(key)),
        false,
        `the engine ambient must carry no evidence variable (evidence name: '${evidence}')`,
      );
    } finally {
      cleanup(fixture);
    }
  }
});

test("the projected model credential becomes the ai-api-key input and never lands in the result (#735/#1496)", async () => {
  const fixture = makeRequest();
  const secret = "sk-test-material";
  try {
    const { run, deps } = fakeRunner(async () => ({ reviewedHeadSha: HEAD }));
    writeFileSync(path.join(fixture.request.runDir, "ai-output.json"), "{}", "utf8");
    const exit = await workerMain(
      [fixture.request.requestPath],
      { [executionCredentialEnvName("model")]: secret },
      deps,
    );
    assert.equal(exit, 0);
    // The #735 projected material arrives under the shared derivation and
    // becomes the engine's optional credential input.
    assert.equal(run.requests[0]?.inputs["ai-api-key"], secret);
    // The secret must appear NOWHERE in the written result file: the
    // diagnostics tail (fed by the worker's log/error sinks) is the leak
    // vector, and the result file is the only file the worker writes.
    const resultText = readFileSync(fixture.request.resultPath, "utf8");
    assert.equal(resultText.includes(secret), false);
  } finally {
    cleanup(fixture);
  }
});

test("absent or empty projected credential material leaves no ai-api-key input (#735/#1496)", async () => {
  for (const envCase of [
    {} as NodeJS.ProcessEnv,
    { [executionCredentialEnvName("model")]: "" } as NodeJS.ProcessEnv,
  ]) {
    const fixture = makeRequest();
    try {
      const { run, deps } = fakeRunner(async () => ({ reviewedHeadSha: HEAD }));
      writeFileSync(path.join(fixture.request.runDir, "ai-output.json"), "{}", "utf8");
      // A self-hosted endpoint can be unauthenticated: the input is absent
      // entirely, never an empty-string key.
      assert.equal(await workerMain([fixture.request.requestPath], envCase, deps), 0);
      assert.equal(Object.prototype.hasOwnProperty.call(run.requests[0]?.inputs ?? {}, "ai-api-key"), false);
    } finally {
      cleanup(fixture);
    }
  }
});

// ── forge-read ambient credential (#1484) ───────────────────────────────

test("the projected forge-publish material rides the engine ambient under the platform-correct keys and nothing else (#735/#1484)", async () => {
  const secret = "gh-test-forge-read-material";
  const cases: readonly {
    readonly platform: "github" | "forgejo";
    readonly expected: Record<string, string>;
  }[] = [
    { platform: "github", expected: { GH_TOKEN: secret, GITHUB_TOKEN: secret } },
    // The forgejo branch binds the unified GH_TOKEN ABI too: the engine's
    // stage-env validation (`validateStageEnv`) requires GH_TOKEN for every
    // non-tangled platform, and the Action adapter binds GH_TOKEN and
    // FORGEJO_TOKEN from the same forge token.
    { platform: "forgejo", expected: { FORGEJO_TOKEN: secret, GH_TOKEN: secret } },
  ];
  for (const testCase of cases) {
    const fixture = makeRequest({ platform: testCase.platform });
    try {
      const { run, deps } = fakeRunner(async () => ({ reviewedHeadSha: HEAD }));
      writeFileSync(path.join(fixture.request.runDir, "ai-output.json"), "{}", "utf8");
      const exit = await workerMain(
        [fixture.request.requestPath],
        { [executionCredentialEnvName("forge-publish")]: secret },
        deps,
      );
      assert.equal(exit, 0);
      assert.equal(run.requests.length, 1);
      // Exactly the platform-correct admission-resolvable keys — the
      // ambient object carries nothing else.
      assert.deepEqual({ ...run.requests[0]?.ambient }, testCase.expected);
      // The engine inputs stay credential-free for forge material: it
      // travels the ambient environment, never the inputs object.
      assert.equal(Object.prototype.hasOwnProperty.call(run.requests[0]?.inputs ?? {}, "ai-api-key"), false);
      // The material never reaches the result file (diagnostics tail
      // included): the ambient object is in-process only.
      const resultText = readFileSync(fixture.request.resultPath, "utf8");
      assert.equal(resultText.includes(secret), false);
    } finally {
      cleanup(fixture);
    }
  }
});

test("absent forge-publish material leaves the engine ambient empty (#735/#1484)", async () => {
  for (const envCase of [
    {} as NodeJS.ProcessEnv,
    { [executionCredentialEnvName("forge-publish")]: "" } as NodeJS.ProcessEnv,
  ]) {
    for (const platform of ["github", "forgejo"] as const) {
      const fixture = makeRequest({ platform });
      try {
        const { run, deps } = fakeRunner(async () => ({ reviewedHeadSha: HEAD }));
        writeFileSync(path.join(fixture.request.runDir, "ai-output.json"), "{}", "utf8");
        assert.equal(await workerMain([fixture.request.requestPath], envCase, deps), 0);
        assert.deepEqual({ ...run.requests[0]?.ambient }, {});
      } finally {
        cleanup(fixture);
      }
    }
  }
});

// ── the worker's usage attestation (#736/#1484) ─────────────────────────

test("a completed run attests the primary lane's provider-reported usage in the publication artifact", async () => {
  const fixture = makeRequest();
  try {
    const { deps } = fakeRunner(async () => ({ reviewedHeadSha: HEAD }));
    writeFileSync(path.join(fixture.request.runDir, "ai-output.json"), "{}", "utf8");
    writeFileSync(
      path.join(fixture.request.runDir, "ai-response.primary.json"),
      JSON.stringify({ id: "r1", usage: { promptTokens: 11, completionTokens: 7, totalTokens: 18 } }),
      "utf8",
    );
    const exit = await workerMain([fixture.request.requestPath], {}, deps);
    assert.equal(exit, 0);
    const artifact = JSON.parse(
      readFileSync(path.join(fixture.request.runDir, "ai-output.json"), "utf8"),
    ) as Record<string, unknown>;
    const usage = artifact["usage"] as Array<Record<string, unknown>>;
    assert.equal(Array.isArray(usage), true);
    assert.equal(usage.length, 1);
    assert.deepEqual(
      { ...usage[0] },
      {
        route: "fast",
        role: "primary",
        requestCount: 1,
        inputTokens: 11,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 7,
        costMicros: 0,
        costProvenance: "unknown",
      },
    );
    // The controller derives its own durable usage ids (`runId:index`), so
    // the attestation carries none: it can never collide or over-count on
    // a publication replay.
    assert.equal("usageId" in (usage[0] ?? {}), false);
  } finally {
    cleanup(fixture);
  }
});

test("no provider usage block leaves the artifact without a usage attestation (never fabricated)", async () => {
  for (const envelope of [
    "{}",
    JSON.stringify({ usage: null }),
    JSON.stringify({ usage: { promptTokens: "many" } }),
    "not json",
  ]) {
    const fixture = makeRequest();
    try {
      const { deps } = fakeRunner(async () => ({ reviewedHeadSha: HEAD }));
      writeFileSync(path.join(fixture.request.runDir, "ai-output.json"), "{}", "utf8");
      writeFileSync(path.join(fixture.request.runDir, "ai-response.primary.json"), envelope, "utf8");
      assert.equal(await workerMain([fixture.request.requestPath], {}, deps), 0);
      const artifact = JSON.parse(
        readFileSync(path.join(fixture.request.runDir, "ai-output.json"), "utf8"),
      ) as Record<string, unknown>;
      assert.equal("usage" in artifact, false);
    } finally {
      cleanup(fixture);
    }
  }
});

test("an engine-written usage key is never overwritten by the attestation", async () => {
  const fixture = makeRequest();
  try {
    const { deps } = fakeRunner(async () => ({ reviewedHeadSha: HEAD }));
    const engineUsage = [{ route: "engine", role: "judge", requestCount: 3, inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2, costMicros: 0, costProvenance: "unknown" }];
    writeFileSync(
      path.join(fixture.request.runDir, "ai-output.json"),
      JSON.stringify({ usage: engineUsage }),
      "utf8",
    );
    writeFileSync(
      path.join(fixture.request.runDir, "ai-response.primary.json"),
      JSON.stringify({ usage: { prompt_tokens: 11, completion_tokens: 7 } }),
      "utf8",
    );
    assert.equal(await workerMain([fixture.request.requestPath], {}, deps), 0);
    const artifact = JSON.parse(
      readFileSync(path.join(fixture.request.runDir, "ai-output.json"), "utf8"),
    ) as Record<string, unknown>;
    assert.deepEqual(artifact["usage"], engineUsage);
  } finally {
    cleanup(fixture);
  }
});

// ── fail-closed envelope handling ───────────────────────────────────────

test("a missing envelope path exits non-zero without writing a result", async () => {
  const fixture = makeRequest();
  try {
    const exit = await workerMain([], {});
    assert.equal(exit === 0, false);
    assert.equal(existsSync(fixture.request.resultPath), false);
  } finally {
    cleanup(fixture);
  }
});

test("an unreadable envelope exits non-zero without writing a result", async () => {
  const fixture = makeRequest();
  try {
    const exit = await workerMain([path.join(fixture.request.runDir, "absent.json")], {});
    assert.equal(exit === 0, false);
    assert.equal(existsSync(fixture.request.resultPath), false);
  } finally {
    cleanup(fixture);
  }
});

test("a non-JSON envelope exits non-zero without writing a result", async () => {
  const fixture = makeRequest();
  try {
    writeFileSync(fixture.request.requestPath, "{not json", "utf8");
    const exit = await workerMain([fixture.request.requestPath], {});
    assert.equal(exit === 0, false);
    assert.equal(existsSync(fixture.request.resultPath), false);
  } finally {
    cleanup(fixture);
  }
});

test("a structurally invalid envelope exits non-zero and writes no result file", async () => {
  const fixture = makeRequest();
  try {
    // A plausible-looking envelope that fails the request contract: the
    // result path it names must NEVER be written (there is nothing to
    // correlate), even though the path itself is well-formed.
    writeFileSync(
      fixture.request.requestPath,
      JSON.stringify({ ...fixture.request, jobId: "" }),
      "utf8",
    );
    const exit = await workerMain([fixture.request.requestPath], {});
    assert.equal(exit === 0, false);
    assert.equal(existsSync(fixture.request.resultPath), false);
  } finally {
    cleanup(fixture);
  }
});

// ── cancellation ────────────────────────────────────────────────────────

test("SIGTERM mid-run aborts the engine and settles a cancelled result", async () => {
  const fixture = makeRequest();
  try {
    let release: (() => void) | null = null;
    const started = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { deps } = fakeRunner(async (request): Promise<WorkerEngineOutcome> => {
      // Mirror the real engine: the runner observes the request's
      // cancellation signal and abandons the run when it aborts.
      release?.();
      await new Promise<void>((_resolve, reject) => {
        if (request.signal?.aborted === true) {
          reject(new Error("review request cancelled"));
          return;
        }
        request.signal?.addEventListener("abort", () => reject(new Error("review request cancelled")), {
          once: true,
        });
      });
      return { reviewedHeadSha: HEAD };
    });
    const pending = workerMain([fixture.request.requestPath], {}, deps);
    await started;
    process.emit("SIGTERM", "SIGTERM");
    const exit = await pending;
    assert.equal(exit, 0);
    assertConformingResult(fixture.request, {
      status: "cancelled",
      resultHeadSha: "",
      failureCategory: "",
      failureMessage: "",
      resultArtifactPath: "",
    });
    const result = validateExecutionResult(readResult(fixture.request), { runDir: fixture.request.runDir });
    assert.match(result.diagnostics, /SIGTERM/);
  } finally {
    cleanup(fixture);
  }
});

// ── deadline ────────────────────────────────────────────────────────────

test("an engine still running at the deadline settles a deadline failure", async () => {
  const fixture = makeRequest({
    deadlineAtMs: Date.now() + 100,
  });
  try {
    const { deps } = fakeRunner(async (request): Promise<WorkerEngineOutcome> => {
      await new Promise<void>((_resolve, reject) => {
        request.signal?.addEventListener("abort", () => reject(new Error("review request cancelled")), {
          once: true,
        });
      });
      return { reviewedHeadSha: HEAD };
    });
    const exit = await workerMain([fixture.request.requestPath], {}, deps);
    assert.equal(exit, 0);
    assertConformingResult(fixture.request, {
      status: "failed",
      resultHeadSha: "",
      failureCategory: "deadline",
      resultArtifactPath: "",
    });
  } finally {
    cleanup(fixture);
  }
});

test("a deadline that already expired never runs the engine", async () => {
  const fixture = makeRequest({ deadlineAtMs: Date.now() - 1_000 });
  try {
    const { run, deps } = fakeRunner(async (): Promise<WorkerEngineOutcome> => ({ reviewedHeadSha: HEAD }));
    const exit = await workerMain([fixture.request.requestPath], {}, deps);
    assert.equal(exit, 0);
    assert.equal(run.requests.length, 0);
    assertConformingResult(fixture.request, {
      status: "failed",
      failureCategory: "deadline",
    });
  } finally {
    cleanup(fixture);
  }
});

// ── engine failure ──────────────────────────────────────────────────────

test("an engine failure settles a bounded worker_error result", async () => {
  const fixture = makeRequest();
  try {
    const { deps } = fakeRunner(async (): Promise<WorkerEngineOutcome> => {
      throw new Error("the model endpoint refused the request");
    });
    const exit = await workerMain([fixture.request.requestPath], {}, deps);
    assert.equal(exit, 0);
    const result = assertConformingResult(fixture.request, {
      status: "failed",
      resultHeadSha: "",
      failureCategory: "worker_error",
      resultArtifactPath: "",
    });
    assert.match(result.failureMessage, /model endpoint refused/);
    assert.ok(result.failureMessage.length <= 2_000);
  } finally {
    cleanup(fixture);
  }
});

// ── publication artifact discipline ─────────────────────────────────────

test("a completed engine run without the publication artifact is a worker_error, never a completed result", async () => {
  const fixture = makeRequest();
  try {
    const { deps } = fakeRunner(async (): Promise<WorkerEngineOutcome> => ({ reviewedHeadSha: HEAD }));
    const exit = await workerMain([fixture.request.requestPath], {}, deps);
    assert.equal(exit, 0);
    const result = assertConformingResult(fixture.request, {
      status: "failed",
      failureCategory: "worker_error",
      resultArtifactPath: "",
    });
    assert.match(result.failureMessage, /ai-output\.json/);
  } finally {
    cleanup(fixture);
  }
});

test("an engine that reports no verified head settles a worker_error, never a completed result at the envelope's head (#1500)", async () => {
  const fixture = makeRequest();
  try {
    const { deps } = fakeRunner(async (_request, dependencies) => {
      // The fake mirrors a contract-violating engine: it leaves the
      // publication artifact on disk (so the artifact check passes and the
      // completion path is reached) but names no verified reviewed head.
      writeFileSync(path.join(dependencies.runDir, "ai-output.json"), "{}", "utf8");
      return { reviewedHeadSha: "" };
    });
    const exit = await workerMain([fixture.request.requestPath], {}, deps);
    assert.equal(exit, 0);
    // The result file is the only thing writeFileNoFollow ever writes, and
    // its settled shape is a failed worker_error with no head: no completed
    // result — least of one carrying the envelope's head pin the engine
    // never verified — can reach the result protocol.
    const result = assertConformingResult(fixture.request, {
      status: "failed",
      resultHeadSha: "",
      failureCategory: "worker_error",
      resultArtifactPath: "",
    });
    assert.equal(result.resultHeadSha, "");
    assert.match(result.failureMessage, /resultHeadSha/);
  } finally {
    cleanup(fixture);
  }
});

// ── shared-claim result-file modes (#1631) ──────────────────────────────

test("a request carrying sharedGroupId writes a group-readable result file (0o640) regardless of umask", async () => {
  if (process.platform === "win32") return; // mode bits are POSIX-only
  const fixture = makeRequest({ sharedGroupId: 65532 });
  const oldUmask = process.umask(0o077);
  try {
    const { deps } = fakeRunner(async (_request, dependencies) => {
      writeFileSync(path.join(dependencies.runDir, "ai-output.json"), "{}", "utf8");
      return { reviewedHeadSha: HEAD };
    });
    const exit = await workerMain([fixture.request.requestPath], {}, deps);
    assert.equal(exit, 0);
    assertConformingResult(fixture.request, { status: "completed", resultHeadSha: HEAD });
    // The explicit fchmod defeats the 0o077 umask: the result is
    // group-readable so the controller's uid can read it across the
    // shared claim.
    assert.equal(statSync(fixture.request.resultPath).mode & 0o7777, 0o640);
  } finally {
    process.umask(oldUmask);
    cleanup(fixture);
  }
});

test("a request without sharedGroupId keeps the single-uid result mode (0o600)", async () => {
  if (process.platform === "win32") return; // mode bits are POSIX-only
  const fixture = makeRequest();
  const oldUmask = process.umask(0o077);
  try {
    const { deps } = fakeRunner(async (_request, dependencies) => {
      writeFileSync(path.join(dependencies.runDir, "ai-output.json"), "{}", "utf8");
      return { reviewedHeadSha: HEAD };
    });
    const exit = await workerMain([fixture.request.requestPath], {}, deps);
    assert.equal(exit, 0);
    assertConformingResult(fixture.request, { status: "completed", resultHeadSha: HEAD });
    assert.equal(statSync(fixture.request.resultPath).mode & 0o7777, 0o600);
  } finally {
    process.umask(oldUmask);
    cleanup(fixture);
  }
});

test("a request carrying sharedGroupId makes the engine's publication artifact group-readable too", async () => {
  if (process.platform === "win32") return; // mode bits are POSIX-only
  const fixture = makeRequest({ sharedGroupId: 65532 });
  try {
    const { deps } = fakeRunner(async (_request, dependencies) => {
      // The engine's own writes are umask-dependent: this one lands
      // owner-only, the worst case a hardened worker umask can produce.
      const artifact = path.join(dependencies.runDir, "ai-output.json");
      writeFileSync(artifact, "{}", { mode: 0o600 });
      chmodSync(artifact, 0o600);
      return { reviewedHeadSha: HEAD };
    });
    const exit = await workerMain([fixture.request.requestPath], {}, deps);
    assert.equal(exit, 0);
    assertConformingResult(fixture.request, { status: "completed", resultHeadSha: HEAD });
    // The worker chmods the artifact to the shared-claim file mode before
    // naming it in the completed result: the controller's uid — not in the
    // creating process's umask — can actually read it back.
    assert.equal(statSync(path.join(fixture.request.runDir, "ai-output.json")).mode & 0o7777, 0o640);
  } finally {
    cleanup(fixture);
  }
});

test("#1926: a review_verdict request stamps the publish-mode engine input; sticky sets nothing", async () => {
  const fixture = makeRequest({ reviewDeliveryMode: "review_verdict" });
  try {
    const { run, deps } = fakeRunner(async (_request, dependencies) => {
      writeFileSync(path.join(dependencies.runDir, "ai-output.json"), "{}", "utf8");
      return { reviewedHeadSha: HEAD };
    });
    const exit = await workerMain([fixture.request.requestPath], {}, deps);
    assert.equal(exit, 0);
    assert.equal(run.requests[0]?.inputs["publish-mode"], "review_verdict");
    // No fork derivation on this envelope: the engine gets "" and fails
    // closed AS a fork inside its disposition.
    assert.equal(run.requests[0]?.isForkPr, "");
  } finally {
    cleanup(fixture);
  }
  const sameRepo = makeRequest({ reviewDeliveryMode: "review_verdict", forkPr: false });
  try {
    const { run, deps } = fakeRunner(async (_request, dependencies) => {
      writeFileSync(path.join(dependencies.runDir, "ai-output.json"), "{}", "utf8");
      return { reviewedHeadSha: HEAD };
    });
    const exit = await workerMain([sameRepo.request.requestPath], {}, deps);
    assert.equal(exit, 0);
    assert.equal(run.requests[0]?.isForkPr, "false");
  } finally {
    cleanup(sameRepo);
  }
  const forked = makeRequest({ forkPr: true });
  try {
    const { run, deps } = fakeRunner(async (_request, dependencies) => {
      writeFileSync(path.join(dependencies.runDir, "ai-output.json"), "{}", "utf8");
      return { reviewedHeadSha: HEAD };
    });
    const exit = await workerMain([forked.request.requestPath], {}, deps);
    assert.equal(exit, 0);
    assert.equal(run.requests[0]?.isForkPr, "true");
    assert.equal("publish-mode" in (run.requests[0]?.inputs ?? {}), false);
  } finally {
    cleanup(forked);
  }
  const sticky = makeRequest();
  try {
    const { run, deps } = fakeRunner(async (_request, dependencies) => {
      writeFileSync(path.join(dependencies.runDir, "ai-output.json"), "{}", "utf8");
      return { reviewedHeadSha: HEAD };
    });
    const exit = await workerMain([sticky.request.requestPath], {}, deps);
    assert.equal(exit, 0);
    assert.equal("publish-mode" in (run.requests[0]?.inputs ?? {}), false);
  } finally {
    cleanup(sticky);
  }
});

// ── #2028 re-review intent ───────────────────────────────────────────────

test("#2028: the envelope's re-review intent reaches the engine request", async () => {
  const forced = makeRequest({ forceRereview: true });
  try {
    const { run, deps } = fakeRunner(async (_request, dependencies) => {
      writeFileSync(path.join(dependencies.runDir, "ai-output.json"), "{}", "utf8");
      return { reviewedHeadSha: HEAD };
    });
    assert.equal(await workerMain([forced.request.requestPath], {}, deps), 0);
    assert.equal(run.requests[0]?.forceRereview, true, "the intent rides the engine request");
  } finally {
    cleanup(forced);
  }
  const plain = makeRequest();
  try {
    const { run, deps } = fakeRunner(async (_request, dependencies) => {
      writeFileSync(path.join(dependencies.runDir, "ai-output.json"), "{}", "utf8");
      return { reviewedHeadSha: HEAD };
    });
    assert.equal(await workerMain([plain.request.requestPath], {}, deps), 0);
    assert.equal(run.requests[0]?.forceRereview, false, "an envelope without the intent maps to false");
  } finally {
    cleanup(plain);
  }
});

// ── #1855 checkpoint hooks ───────────────────────────────────────────────

import {
  captureLoopCheckpoint,
  ENGINE_CHECKPOINT_FINGERPRINT,
} from "../src/engine/resume.js";
import type { ReviewCheckpointRecord } from "../src/state/index.js";

/** Rewrite the envelope on disk with a checkpoint context (the worker
 * validates what it READS, so the envelope file is the seam to edit). */
function withCheckpoint(fixture: Fixture, checkpoint: Record<string, unknown>): void {
  writeFileSync(
    fixture.request.requestPath,
    JSON.stringify({ ...fixture.request, checkpoint }),
    "utf8",
  );
}

function checkpointContextExtras(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    leaseOwner: "daemon-lease-1",
    configFingerprint: "abcdef12",
    installationId: "12345",
    ttlMs: 600_000,
    ...overrides,
  };
}

/** A turn-boundary record built from the hook's own context — exactly
 * what the engine hands to `onCheckpoint`. */
function hookRecord(
  context: Parameters<typeof captureLoopCheckpoint>[0],
  nowMs = Date.now(),
): ReviewCheckpointRecord {
  const record = captureLoopCheckpoint(
    context,
    { rounds: 1, toolCallsConsumed: 2, maxToolCalls: 10, maxRounds: 5, executed: [] },
    [],
    null,
    nowMs,
  );
  assert.notEqual(record, null);
  return record!;
}

test("a checkpointed envelope maps the context onto the engine hook and publishes records to progressPath", async () => {
  const fixture = makeRequest();
  try {
    const progressPath = path.join(fixture.request.runDir, "checkpoint-progress.json");
    withCheckpoint(fixture, checkpointContextExtras({ progressPath }));
    let published: ReviewCheckpointRecord | null = null;
    const { run, deps } = fakeRunner(async (_request, dependencies) => {
      const hook = dependencies.checkpoint;
      assert.ok(hook, "the engine hook must exist when the envelope carries a checkpoint");
      const context = hook.context;
      assert.equal(context.platform, "github");
      assert.equal(context.installationId, "12345");
      assert.equal(context.repoFullName, "owner/repo");
      assert.equal(context.prNumber, 7);
      assert.equal(context.headSha, HEAD);
      assert.equal(context.baseSha, BASE);
      assert.equal(context.configFingerprint, "abcdef12");
      assert.equal(context.engineFingerprint, ENGINE_CHECKPOINT_FINGERPRINT);
      assert.equal(context.jobId, fixture.request.jobId);
      assert.equal(context.runId, fixture.request.runId);
      assert.equal(context.attempt, fixture.request.attempt);
      assert.equal(context.leaseOwner, "daemon-lease-1");
      assert.equal(context.route, "review");
      assert.equal(context.model, "test-model-42");
      assert.equal(context.wire, "chat-completions");
      assert.equal(context.ttlMs, 600_000);
      assert.equal(hook.resume, null);
      published = hookRecord(context);
      hook.onCheckpoint(published);
      writeFileSync(path.join(dependencies.runDir, "ai-output.json"), "{}", "utf8");
      return { reviewedHeadSha: HEAD };
    });
    const exit = await workerMain([fixture.request.requestPath], {}, deps);
    assert.equal(exit, 0);
    assert.equal(run.requests.length, 1);
    // The record landed at the progress path, byte-equal to what the
    // engine emitted (the daemon's poll reads exactly these bytes).
    const written: unknown = JSON.parse(readFileSync(progressPath, "utf8"));
    assert.deepEqual(written, published);
    if (process.platform !== "win32") {
      assert.equal(statSync(progressPath).mode & 0o7777, 0o600);
    }
  } finally {
    cleanup(fixture);
  }
});

test("an anthropic model selection maps the hook wire to messages", async () => {
  const fixture = makeRequest({
    modelSelection: Object.freeze({
      baseUrl: "https://claude.invalid/v1",
      modelId: "claude-x",
      apiFormat: "anthropic" as const,
    }),
  });
  try {
    withCheckpoint(fixture, checkpointContextExtras({
      progressPath: path.join(fixture.request.runDir, "checkpoint-progress.json"),
    }));
    let wire = "";
    const { deps } = fakeRunner(async (_request, dependencies) => {
      wire = dependencies.checkpoint!.context.wire;
      writeFileSync(path.join(dependencies.runDir, "ai-output.json"), "{}", "utf8");
      return { reviewedHeadSha: HEAD };
    });
    assert.equal(await workerMain([fixture.request.requestPath], {}, deps), 0);
    assert.equal(wire, "messages");
  } finally {
    cleanup(fixture);
  }
});

test("a fresh resume checkpoint reaches the hook; an expired one is dropped", async () => {
  const fresh = hookRecord(
    {
      platform: "github",
      installationId: "12345",
      repoFullName: "owner/repo",
      prNumber: 7,
      headSha: HEAD,
      baseSha: BASE,
      configFingerprint: "abcdef12",
      engineFingerprint: ENGINE_CHECKPOINT_FINGERPRINT,
      jobId: "job-1",
      runId: "run-1",
      attempt: 1,
      leaseOwner: "daemon-lease-1",
      route: "review",
      model: "test-model-42",
      wire: "chat-completions",
      ttlMs: 600_000,
    },
    Date.now(),
  );
  const expired = hookRecord(
    {
      platform: "github",
      installationId: "12345",
      repoFullName: "owner/repo",
      prNumber: 7,
      headSha: HEAD,
      baseSha: BASE,
      configFingerprint: "abcdef12",
      engineFingerprint: ENGINE_CHECKPOINT_FINGERPRINT,
      jobId: "job-1",
      runId: "run-1",
      attempt: 1,
      leaseOwner: "daemon-lease-1",
      route: "review",
      model: "test-model-42",
      wire: "chat-completions",
      ttlMs: 600_000,
    },
    1_000,
  );
  for (const [name, resumeRecord, expected] of [
    ["fresh", fresh, fresh],
    ["expired", expired, null],
  ] as const) {
    const fixture = makeRequest();
    try {
      withCheckpoint(fixture, checkpointContextExtras({
        progressPath: path.join(fixture.request.runDir, "checkpoint-progress.json"),
        resumeCheckpoint: resumeRecord,
      }));
      const { deps } = fakeRunner(async (_request, dependencies) => {
        assert.deepEqual(dependencies.checkpoint!.resume, expected);
        writeFileSync(path.join(dependencies.runDir, "ai-output.json"), "{}", "utf8");
        return { reviewedHeadSha: HEAD };
      });
      assert.equal(await workerMain([fixture.request.requestPath], {}, deps), 0, name);
    } finally {
      cleanup(fixture);
    }
  }
});

test("a failing progress write never fails the review — it is a lost resume-point only", async () => {
  const fixture = makeRequest();
  try {
    // A directory that does not exist: the tmp write throws ENOENT every
    // time; the run must still complete with exit 0.
    const progressPath = path.join(fixture.request.runDir, "missing-dir", "checkpoint.json");
    withCheckpoint(fixture, checkpointContextExtras({ progressPath }));
    const { deps } = fakeRunner(async (_request, dependencies) => {
      dependencies.checkpoint!.onCheckpoint(hookRecord(dependencies.checkpoint!.context));
      writeFileSync(path.join(dependencies.runDir, "ai-output.json"), "{}", "utf8");
      return { reviewedHeadSha: HEAD };
    });
    assert.equal(await workerMain([fixture.request.requestPath], {}, deps), 0);
    assertConformingResult(fixture.request, { status: "completed", resultHeadSha: HEAD });
  } finally {
    cleanup(fixture);
  }
});

test("a progress publisher never follows a planted symlink at the temp path", async () => {
  if (process.platform === "win32") return; // symlinks are POSIX-only here
  const fixture = makeRequest();
  try {
    const progressPath = path.join(fixture.request.runDir, "checkpoint-progress.json");
    // A victim OUTSIDE the run directory, and a symlink at the exact
    // predictable temp name pointing at it.
    const victim = path.join(fixture.root, "victim.txt");
    writeFileSync(victim, "original", "utf8");
    symlinkSync(victim, `${progressPath}.tmp`);
    withCheckpoint(fixture, checkpointContextExtras({ progressPath }));
    const { deps } = fakeRunner(async (_request, dependencies) => {
      dependencies.checkpoint!.onCheckpoint(hookRecord(dependencies.checkpoint!.context));
      writeFileSync(path.join(dependencies.runDir, "ai-output.json"), "{}", "utf8");
      return { reviewedHeadSha: HEAD };
    });
    assert.equal(await workerMain([fixture.request.requestPath], {}, deps), 0);
    // The symlink was refused, never followed: the victim is untouched,
    // no progress file was published, and the review still completed.
    assert.equal(readFileSync(victim, "utf8"), "original");
    assert.equal(existsSync(progressPath), false);
    assertConformingResult(fixture.request, { status: "completed", resultHeadSha: HEAD });
  } finally {
    cleanup(fixture);
  }
});

test("a shared-claim envelope writes the progress file group-readable (0o640)", async () => {
  if (process.platform === "win32") return; // mode bits are POSIX-only
  const fixture = makeRequest({ sharedGroupId: 65532 });
  try {
    const progressPath = path.join(fixture.request.runDir, "checkpoint-progress.json");
    withCheckpoint(fixture, checkpointContextExtras({ progressPath }));
    const { deps } = fakeRunner(async (_request, dependencies) => {
      dependencies.checkpoint!.onCheckpoint(hookRecord(dependencies.checkpoint!.context));
      writeFileSync(path.join(dependencies.runDir, "ai-output.json"), "{}", "utf8");
      return { reviewedHeadSha: HEAD };
    });
    assert.equal(await workerMain([fixture.request.requestPath], {}, deps), 0);
    assert.equal(statSync(progressPath).mode & 0o7777, 0o640);
  } finally {
    cleanup(fixture);
  }
});

test("no checkpoint context means no engine hook at all (the default lane)", async () => {
  const fixture = makeRequest();
  try {
    const { deps } = fakeRunner(async (_request, dependencies) => {
      assert.equal(dependencies.checkpoint, undefined);
      writeFileSync(path.join(dependencies.runDir, "ai-output.json"), "{}", "utf8");
      return { reviewedHeadSha: HEAD };
    });
    assert.equal(await workerMain([fixture.request.requestPath], {}, deps), 0);
  } finally {
    cleanup(fixture);
  }
});
