/**
 * DISPOSABLE offline measurement for the signoff C/D context-and-loop audit.
 * Not a production artifact; do not commit as product code.
 *
 * Reconstructs the production serialized requests OFFLINE:
 *  - the system prompt through the real assembly pipeline (src/prompt),
 *  - the planning/review context through the real buildPlanningContext,
 *  - the wire payloads through a real runToolHarness run with a scripted
 *    transport (no network, no model server, no live inference),
 *  - the standard one-shot review call through the real buildModelRequest.
 *
 * Copy this file into the ROOT of an exported tree (next to src/) and run:
 *   node scripts/generate-v3-contract.mjs        # once, per tree
 *   npx esbuild measure.ts --bundle --platform=node --format=esm \
 *     --outfile=measure.bundle.mjs
 *   node measure.bundle.mjs > measure-out.json
 *
 * Every fixture string below is invented for measurement; nothing here is a
 * captured production run. See measure-README.md.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as harness from "./src/tools/harness.js";
import * as convo from "./src/model/conversation.js";
import * as req from "./src/model/request.js";
import * as P from "./src/prompt/index.js";
import { buildVerdictContract, renderVerdictContractArtifact } from "./src/requirements/verdict-contract.js";
import { TRACE_PLAN_VERSION } from "./src/requirements/trace-plan.js";

const H = harness as Record<string, any>;
const C = convo as Record<string, any>;

const bytes = (s: string): number => Buffer.byteLength(s, "utf8");
const jb = (v: unknown): number => bytes(JSON.stringify(v));

// ---------------------------------------------------------------------------
// Fixture workspace (invented content; production shapes only)
// ---------------------------------------------------------------------------

const FIXTURE_FILE = `export function invalidateCache(key: string): void {
  const entry = cache.get(key);
  if (entry === undefined) return;
  cache.delete(key);
  scheduleRevalidate(key, entry.revision);
}

export function scheduleRevalidate(key: string, revision: number): void {
  pending.set(key, { revision, queuedAt: Date.now() });
}
`;

const PR_BODY = [
  "Invalidate the write-through cache entry synchronously and queue revalidation.",
  "",
  "Related to REQ-77: cache must reflect writes before the next read.",
  "Touch: src/cache.ts.",
].join("\n");

function diffSection(files: Array<{ path: string; hunks: string }>): string {
  const parts = files.map((f) =>
    `diff --git a/${f.path} b/${f.path}\n--- a/${f.path}\n+++ b/${f.path}\n@@ -10,3 +10,7 @@ export function handle(@@ ${f.hunks}`,
  );
  return parts.join("\n");
}

interface Fixture {
  root: string;
  corpus: string;
  planningDeps: () => harness.HarnessDeps;
}

function buildFixture(scenario: "app-code" | "dependency-upgrade" | "threads-ledger"): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `signoff-measure-${scenario}-`));
  const w = (name: string, body: string): void => fs.writeFileSync(path.join(root, name), body);

  // --- shared artifacts -----------------------------------------------------
  const prJson = JSON.stringify({
    number: 4242,
    title: scenario === "dependency-upgrade" ? "chore(deps): bump acme-lib to 2.4.0"
      : scenario === "threads-ledger" ? "fix(cache): synchronous invalidation with revalidation queue"
        : "feat(cache): synchronous cache invalidation on write",
    body: PR_BODY,
    author: { login: "fixture-author" },
    baseRefName: "main",
    headRefName: "feat/cache-invalidation",
    changedFiles: scenario === "dependency-upgrade" ? 2 : 3,
    additions: scenario === "dependency-upgrade" ? 2104 : 38,
    deletions: scenario === "dependency-upgrade" ? 2098 : 4,
  }, null, 2) + "\n";
  w("pr.json", prJson);

  const mustCheck = scenario === "dependency-upgrade"
    ? [
      "Establish upstream provenance for acme-lib 2.4.0 from the publisher repository.",
      "Inspect the exact old-to-new upstream release delta between 2.3.1 and 2.4.0.",
      "Check upstream security advisories affecting acme-lib 2.3.1..2.4.0.",
    ]
    : scenario === "threads-ledger"
      ? ["Confirm the write path invalidates the cache entry before the next read."]
      : ["Confirm the invalidation path cannot drop a pending revalidation."];
  const classification = {
    pr_kind: scenario === "dependency-upgrade" ? "dependency_upgrade" : scenario === "threads-ledger" ? "app_code" : "app_code",
    version: "2.4.0",
    must_check: mustCheck,
    risk_flags: [],
  };
  w("classification.json", JSON.stringify(classification, null, 2) + "\n");

  w("linked-issues.md", [
    "# Linked Issue Context",
    "",
    "## Issue #4101 — stale cache after bulk writes",
    "Bulk writes leave up to 30s of stale reads because revalidation is",
    "queued without synchronous invalidation. Acceptance: the next read",
    "after a write observes the new state or an explicit invalidation.",
    "",
  ].join("\n"));

  const diff = diffSection(
    scenario === "dependency-upgrade"
      ? [{ path: "package-lock.json", hunks: "+2104/-2098 lockfile refresh for acme-lib@2.4.0\n+    \"resolved\": \"https://registry.npmjs.org/acme-lib/-/acme-lib-2.4.0.tgz\"" }]
      : [
        { path: "src/cache.ts", hunks: "+  cache.delete(key);\n+  scheduleRevalidate(key, entry.revision);" },
        { path: "src/cache.ts", hunks: "test coverage for the invalidation path" },
        { path: "docs/cache.md", hunks: "document synchronous invalidation" },
      ],
  );
  w("pr.diff.truncated", diff + "\n");

  w("related-code.truncated.md", [
    "# Related Code Context",
    "",
    "### src/cache.ts",
    "- Symbols: invalidateCache, scheduleRevalidate, pending",
    "- Tests: tests/cache.test.ts",
    "- Calls: handleWrite -> invalidateCache",
    "",
    "### tests/cache.test.ts",
    "- Symbols: none",
    "- Tests: invalidation-on-write",
    "",
  ].join("\n"));

  w("equivalent-paths.truncated.md", "# Equivalent Paths to Compare\n\n- src/session-cache.ts uses the same pending-map pattern.\n");

  w("pr-files.truncated.json", JSON.stringify([
    { filename: "src/cache.ts", status: "modified", additions: 22, deletions: 2 },
    { filename: "docs/cache.md", status: "modified", additions: 9, deletions: 1 },
    { filename: "tests/cache.test.ts", status: "modified", additions: 7, deletions: 1 },
  ], null, 2) + "\n");

  w("version-hints.truncated.txt", scenario === "dependency-upgrade"
    ? "acme-lib: 2.3.1 -> 2.4.0 (package-lock.json)\n"
    : "no version hints detected\n");

  w("standards-context.capped.md", [
    "# Repository Standards and Conventions",
    "",
    "## Cache standards",
    "- Every cache write path MUST invalidate synchronously before returning.",
    "- Revalidation queues MUST be bounded and MUST NOT grow without eviction.",
    "- Dependency upgrades MUST verify upstream release notes and advisories",
    "  before merge (release notes, changelogs, security advisories).",
    "",
  ].join("\n"));

  w("repo-map.md", [
    "# Repository Map",
    "",
    "- src/cache.ts — write-through cache with revalidation queue",
    "- src/session-cache.ts — related pending-map pattern",
    "- tests/cache.test.ts — cache behavior tests",
    "",
  ].join("\n"));

  w("claim-falsification.md", [
    "# Claims to Falsify",
    "",
    "- The change claims synchronous invalidation; falsify by showing a read",
    "  path that still observes the stale entry after invalidateCache returns.",
    "- The change claims bounded revalidation; falsify by showing unbounded",
    "  growth of the pending map under churn.",
    "",
  ].join("\n"));

  // --- scenario: threads + ledger ------------------------------------------
  if (scenario === "threads-ledger") {
    w("review-threads.md", [
      "# Unresolved Review Threads",
      "",
      "## Thread t-1 (blocker, open)",
      "reviewer-a: scheduleRevalidate overwrites an in-flight revalidation",
      "for the same key; the earlier revision is lost. src/cache.ts:24.",
      "",
      "## Thread t-2 (major, open)",
      "reviewer-b: pending map has no eviction; bulk writes grow it without",
      "bound. src/cache.ts:31.",
      "",
    ].join("\n"));
    w("review-thread-leads.md", "# Resolved Prior Findings (Investigation Leads)\n\n- Prior blocker on unbounded queue was resolved in 1.9.x; lead: confirm the bound still holds.\n");
    w("human-reviews.md", "# Outstanding Human Change Requests\n\n- maintainer-x: please confirm revalidation ordering matches session-cache before merge.\n");
    w("review-threads-present.txt", "present\n");
    w("human-reviews-present.txt", "present\n");
    w("requirement-ledger-present.txt", "present\n");

    const reqIds = ["req-cache-invalidation"];
    w("requirement-trace-plan.json", JSON.stringify({
      version: TRACE_PLAN_VERSION,
      rows: [{
        id: reqIds[0],
        text: "The cache is invalidated on write and revalidated before the next read.",
        kind: "runtime",
        seams: [],
        code_verifiable: true,
        proof_shape: "runtime",
        required_attempts: 2,
      }],
    }, null, 2) + "\n");
    w("verdict-contract.json", renderVerdictContractArtifact(
      buildVerdictContract({ requirements: [{ id: reqIds[0], text: "The cache is invalidated on write and revalidated before the next read." }] }, reqIds),
    ));
    w("requirement-ledger.md", "# Explicit Requirement Ledger\n\n- REQ-cache-invalidation: the cache is invalidated on write and revalidated before the next read.\n");
  }

  // --- corpus (assembled from the same artifacts, buildReviewCorpus order) --
  const corpusSections: string[] = [
    fs.readFileSync(path.join(root, "pr.json"), "utf8").length > 0 ? "# PR Metadata\n```json\n" + prJson.trim() + "\n```" : "",
    "# PR Classification\n```json\n" + JSON.stringify(classification, null, 2).trim() + "\n```",
    fs.readFileSync(path.join(root, "repo-map.md"), "utf8"),
    fs.readFileSync(path.join(root, "related-code.truncated.md"), "utf8"),
    fs.readFileSync(path.join(root, "linked-issues.md"), "utf8"),
  ];
  if (scenario === "threads-ledger") {
    corpusSections.push(
      fs.readFileSync(path.join(root, "review-threads.md"), "utf8"),
      fs.readFileSync(path.join(root, "review-thread-leads.md"), "utf8"),
      fs.readFileSync(path.join(root, "human-reviews.md"), "utf8"),
    );
  }
  corpusSections.push(
    "# CI Check Results\n- typecheck: passed at the reviewed head\n- unit: passed at the reviewed head\n",
    "# PR Files\n```json\n" + fs.readFileSync(path.join(root, "pr-files.truncated.json"), "utf8").trim() + "\n```",
    "# Version Hints from Diff\n" + fs.readFileSync(path.join(root, "version-hints.truncated.txt"), "utf8"),
    "# PR Diff\n```diff\n" + diff + "\n```",
    "# Evidence Providers\n- no provider findings for this review\n",
  );
  if (scenario === "threads-ledger") {
    corpusSections.push(fs.readFileSync(path.join(root, "requirement-ledger.md"), "utf8"));
  }
  const corpus = corpusSections.filter((s) => s !== "").join("\n");
  w("review-corpus.truncated.md", corpus);

  // --- workspace file the scripted read_file call can really read ----------
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  w("src/cache.ts", FIXTURE_FILE);

  const readText = (name: string): string | null => {
    try {
      return fs.readFileSync(path.join(root, name), "utf8");
    } catch {
      return null;
    }
  };
  // Production-faithful: harness artifacts land under their REAL workspace
  // names (the harness reads review-obligations-candidates.json back by name).
  const planningDeps = (): harness.HarnessDeps => ({
    env: {},
    cwd: root,
    readText,
    exists: (name) => fs.existsSync(path.join(root, name)),
    writeArtifact: (name, text) => fs.writeFileSync(path.join(root, name), text),
    transport: async () => { throw new Error("no transport in planning deps"); },
    timeFn: () => 0,
  });

  return { root, corpus, planningDeps };
}

// ---------------------------------------------------------------------------
// System prompt through the real assembly pipeline
// ---------------------------------------------------------------------------

function assembleSystemPrompt(root: string, scenario: string): { prompt: string; stages: Array<{ stage: string; bytes: number; delta: number }> } {
  const ws = P.workspaceAt(root);
  const stages: Array<{ stage: string; bytes: number; delta: number }> = [];
  const record = (stage: string, state: { systemPrompt: string }, prev: number): void => {
    const b = bytes(state.systemPrompt);
    stages.push({ stage, bytes: b, delta: b - prev });
  };
  let prev = 0;
  let state = P.resolveSystemPrompt({}, ws);
  record("resolveSystemPrompt (bundled default)", state, prev); prev = bytes(state.systemPrompt);
  state = P.applySystemPromptFragments(state, {}, ws);
  record("applySystemPromptFragments", state, prev); prev = bytes(state.systemPrompt);
  state = P.applySupersededDiscussionFragment(state, ws);
  record("applySupersededDiscussionFragment", state, prev); prev = bytes(state.systemPrompt);
  state = P.applySpecialistLeadsFragment(state, ws);
  record("applySpecialistLeadsFragment", state, prev); prev = bytes(state.systemPrompt);
  if (scenario === "threads-ledger") {
    state = P.applyRequirementTraceFragment(state, ws, true, undefined, ["req-cache-invalidation"], []);
    record("applyRequirementTraceFragment (scoped)", state, prev); prev = bytes(state.systemPrompt);
  }
  state = P.applyReviewTriageFragment(state, false);
  record("applyReviewTriageFragment (off)", state, prev);
  return { prompt: state.systemPrompt, stages };
}

// ---------------------------------------------------------------------------
// Wire payload measurement
// ---------------------------------------------------------------------------

interface PayloadMeasure {
  index: number;
  totalBytes: number;
  systemBytes: number;
  toolsBytes: number | null;
  toolCount: number | null;
  responseFormatBytes: number | null;
  messageCount: number;
  firstUserBytes: number | null;
  perMessageBytes: number[];
}

function measurePayload(payload: Record<string, unknown>, index: number): PayloadMeasure {
  const messages = (payload.messages ?? []) as Array<Record<string, unknown>>;
  let systemBytes = 0;
  if (payload.system !== undefined) {
    systemBytes = typeof payload.system === "string" ? bytes(payload.system) : jb(payload.system);
  } else {
    const first = messages[0];
    if (first !== undefined && first.role === "system") systemBytes = bytes(String(first.content ?? ""));
  }
  let firstUserBytes: number | null = null;
  const perMessageBytes: number[] = [];
  for (const m of messages) {
    const content = m.content;
    const b = typeof content === "string" ? bytes(content) : content === null ? bytes(JSON.stringify(m.tool_calls ?? [])) : jb(content);
    perMessageBytes.push(b);
    if (firstUserBytes === null && m.role === "user") firstUserBytes = typeof content === "string" ? bytes(content) : jb(content);
  }
  const tools = payload.tools;
  return {
    index,
    totalBytes: jb(payload),
    systemBytes,
    toolsBytes: tools === undefined ? null : jb(tools),
    toolCount: Array.isArray(tools) ? tools.length : null,
    responseFormatBytes: payload.response_format === undefined ? null : jb(payload.response_format),
    messageCount: messages.length,
    firstUserBytes,
    perMessageBytes,
  };
}

// ---------------------------------------------------------------------------
// Scripted transport responses
// ---------------------------------------------------------------------------

const openAiToolCall = (id: string, name: string, args: string): Record<string, unknown> => ({
  choices: [{ message: { content: null, tool_calls: [{ id, type: "function", function: { name, arguments: args } }] }, finish_reason: "tool_calls" }],
  usage: { prompt_tokens: 100, completion_tokens: 20 },
});
const openAiText = (content: string): Record<string, unknown> => ({
  choices: [{ message: { content }, finish_reason: "stop" }],
  usage: { prompt_tokens: 100, completion_tokens: 40 },
});
const verdictText = (verdict: string): string => JSON.stringify({
  verdict,
  review_markdown: `## Review\nFixture ${verdict} verdict measured offline.`,
  findings: [],
});

// ---------------------------------------------------------------------------
// Scenario runner
// ---------------------------------------------------------------------------

async function runScenario(scenario: "app-code" | "dependency-upgrade" | "threads-ledger", apiFormat: string): Promise<Record<string, unknown>> {
  const fixture = buildFixture(scenario);
  const { root, corpus } = fixture;
  const assembled = assembleSystemPrompt(root, scenario);
  const systemPrompt = assembled.prompt;

  const limits = H.loopContextLimits({} as Record<string, string>, "primary");
  const corpusMaxBytes = limits.corpusMaxBytes;

  // Planning context (production builder).
  const planning = H.buildPlanningContext(corpusMaxBytes, fixture.planningDeps(), "review-corpus.truncated.md");
  const planningSections = planning.text.split("\n").reduce<{ title: string; bytes: number }[]>((acc, _line, i, lines) => {
    if (_line.startsWith("# ")) acc.push({ title: _line.slice(2).trim(), bytes: 0 });
    return acc;
  }, []);
  // attribute bytes per section
  const sectionBounds: Array<{ title: string; start: number }> = [];
  const plines = planning.text.split("\n");
  plines.forEach((line, i) => { if (line.startsWith("# ")) sectionBounds.push({ title: line.slice(2).trim(), start: i }); });
  const planningSectionBytes = sectionBounds.map((b, i) => {
    const end = i + 1 < sectionBounds.length ? sectionBounds[i + 1].start : plines.length;
    return { title: b.title, bytes: bytes(plines.slice(b.start, end).join("\n")) };
  });

  // Overlap accounting (production dedupe / review-context builders).
  let overlap: Record<string, unknown> = {};
  if (typeof C.dedupeVerdictCorpus === "function") {
    const deduped = C.dedupeVerdictCorpus(corpus, planning.text);
    const dropped = deduped.split(C.VERDICT_DEDUP_NOTICE).length - 1;
    overlap = {
      dedupeVerdictCorpus: {
        corpusBytes: bytes(corpus),
        planningBytes: bytes(planning.text),
        dedupedBytes: bytes(deduped),
        droppedSections: dropped,
        savedBytes: bytes(corpus) - bytes(deduped),
      },
    };
  }
  if (typeof H.buildReviewContext === "function") {
    const rc = H.buildReviewContext(planning.text, corpus, corpusMaxBytes);
    overlap.buildReviewContext = {
      reviewContextBytes: bytes(rc.text),
      withheld: rc.withheld,
      planningBytes: bytes(planning.text),
      admittedRemainderBytes: bytes(rc.text) - bytes(planning.text),
    };
  }

  // Harness run with a scripted transport (real runToolHarness wiring).
  const env: Record<string, string> = {
    REPO: "fixture/repo",
    AI_BASE_URL: "http://fixture.invalid/v1",
    AI_MODEL: "fixture-model",
    AI_API_KEY: "fixture-key",
    AI_STREAM: "false",
    AI_API_FORMAT: apiFormat,
    SYSTEM_PROMPT: systemPrompt,
    VALIDATE_REQUIRED_CHECKS: "true",
    TOOL_MAX_REQUESTS: "8",
  };
  const isAnthropic = apiFormat === "anthropic";
  const call = (id: string, name: string, args: string): Record<string, unknown> => isAnthropic
    ? { content: [{ type: "tool_use", id, name, input: JSON.parse(args) }], usage: { input_tokens: 100, output_tokens: 20 } }
    : openAiToolCall(id, name, args);
  const text = (content: string): Record<string, unknown> => ({
    content: [{ type: "text", text: content }],
    ...(isAnthropic ? { usage: { input_tokens: 100, output_tokens: 40 } } : {}),
    ...(isAnthropic ? {} : { choices: [{ message: { content }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 40 } }),
  });
  const verdictResponse = (verdict: string): Record<string, unknown> => {
    const body = verdictText(verdict);
    return isAnthropic
      ? { content: [{ type: "text", text: body }], usage: { input_tokens: 100, output_tokens: 60 } }
      : openAiText(body);
  };

  // main: loop ends on a text reply, then the separate closing verdict turn.
  // sar: the verdict rides the loop's own terminal reply.
  const responsesSar = [
    call("call_1", "read_file", '{"path":"src/cache.ts"}'),
    call("call_2", "list_tree", '{"path":"src"}'),
    verdictResponse("approve"),
  ];
  const responsesMain = [...responsesSar.slice(0, 2), text("Evidence gathered: invalidation is synchronous; revalidation queued."), verdictResponse("approve")];
  const responses = (typeof H.evaluateTerminalVerdict === "function" ? responsesSar : responsesMain);

  const payloads: Array<Record<string, unknown>> = [];
  let callIndex = 0;
  const deps: harness.HarnessDeps = {
    ...fixture.planningDeps(),
    env,
    transport: async (_baseUrl, _fmt, payload) => {
      payloads.push(structuredClone(payload) as Record<string, unknown>);
      const next = responses[Math.min(callIndex, responses.length - 1)];
      callIndex += 1;
      return next;
    },
    timeFn: () => 0,
    log: () => {},
  };
  const harnessOut = await H.runToolHarness(deps);
  const result = harnessOut.result as Record<string, unknown>;

  const payloadMeasures = payloads.map((p, i) => measurePayload(p, i));

  // First-turn contract bytes (SAR-only exports).
  let contract: Record<string, unknown> | null = null;
  if (typeof C.VERDICT_FIELD_CONTRACT === "string" && typeof H.REVIEW_TURN_INSTRUCTION === "string") {
    contract = {
      verdictFieldContractBytes: bytes(C.VERDICT_FIELD_CONTRACT),
      reviewTurnInstructionBytes: bytes(H.REVIEW_TURN_INSTRUCTION),
      requiredDecisionsBlockPresent: fs.existsSync(path.join(root, "artifact-verdict-contract.json")) === false && fs.existsSync(path.join(root, "verdict-contract.json")),
    };
  }

  // Closing-turn pieces for the main shape (verdict re-send).
  let closing: Record<string, unknown> | null = null;
  if (typeof H.VERDICT_CLOSING_INSTRUCTION === "string") {
    closing = {
      closingInstructionBytes: bytes(H.VERDICT_CLOSING_INSTRUCTION),
      lastUserBytes: payloadMeasures.length > 0 ? payloadMeasures[payloadMeasures.length - 1].perMessageBytes.at(-1) ?? null : null,
    };
  }

  // Standard one-shot review call (the recovery path both trees share).
  const userMessage = "Review the pull request below and produce the verdict.";
  const oneShot = req.buildModelRequest({
    apiFormat: "openai",
    model: "fixture-model",
    system: systemPrompt,
    user: userMessage,
    corpus,
    stream: false,
    shape: "default",
    maxTokens: 4096,
    temperature: "",
    responseFormat: "json_schema",
    tokensParam: "max_tokens",
    reasoningEffort: "",
    anthropicEffortSupported: false,
    anthropicStructuredOutputSupported: false,
  });
  const oneShotAnthropic = req.buildModelRequest({
    apiFormat: "anthropic",
    model: "fixture-model",
    system: systemPrompt,
    user: userMessage,
    corpus,
    stream: false,
    shape: "default",
    maxTokens: 4096,
    temperature: "",
    responseFormat: "json_schema",
    tokensParam: "max_tokens",
    reasoningEffort: "",
    anthropicEffortSupported: false,
    anthropicStructuredOutputSupported: false,
  });

  // Tool schema bytes per tool (both wire shapes).
  const toolSchemaBytes = {
    openai: (C.TOOL_SCHEMAS as Array<{ name: string }>).map((s) => ({ name: s.name, bytes: jb({ type: "function", function: { name: s.name, description: s.description, parameters: s.parameters } }) })),
    anthropic: (C.TOOL_SCHEMAS as Array<{ name: string }>).map((s) => ({ name: s.name, bytes: jb({ name: s.name, description: s.description, input_schema: s.parameters }) })),
    webSearchOpenAi: jb({ type: "function", function: { name: C.WEB_SEARCH_SCHEMA.name, description: C.WEB_SEARCH_SCHEMA.description, parameters: C.WEB_SEARCH_SCHEMA.parameters } }),
  };

  // Harness artifacts written by the fixture run (fixture-run outputs).
  const artifactBytes: Record<string, number> = {};
  for (const name of ["tool-harness.json", "ai-response.primary.json", "review-obligations-candidates.json", "tool-harness.md"]) {
    const p = path.join(root, name);
    if (fs.existsSync(p)) artifactBytes[name] = bytes(fs.readFileSync(p, "utf8"));
  }

  return {
    scenario,
    apiFormat,
    fixture: {
      corpusBytes: bytes(corpus),
      corpusSections: corpus.split("\n").filter((l) => l.startsWith("# ")).map((l) => l.slice(2).trim()),
      note: "invented fixture content; shapes follow production artifacts",
    },
    systemPrompt: {
      assembledBytes: bytes(systemPrompt),
      stages: assembled.stages,
      toolUsePreambleBytes: bytes(H.TOOL_USE_PREAMBLE ?? ""),
      nativeLoopSystemFallbackBytes: bytes(H.NATIVE_LOOP_SYSTEM ?? ""),
    },
    tools: {
      advertisedCount: payloadMeasures[0]?.toolCount ?? null,
      payloadToolsBytes: payloadMeasures[0]?.toolsBytes ?? null,
      perTool: toolSchemaBytes,
    },
    planning: {
      budgetBytes: corpusMaxBytes,
      textBytes: bytes(planning.text),
      truncated: planning.truncated,
      sections: planningSectionBytes,
    },
    overlap,
    contract,
    closing,
    payloads: payloadMeasures,
    harnessResult: {
      mode: result.mode,
      stop_reason: result.stop_reason,
      executed_request_count: result.executed_request_count,
      native_loop_verdict_produced: result.native_loop_verdict_produced ?? null,
      native_loop_verdict_status: result.native_loop_verdict_status ?? null,
      native_loop_verdict_transport: result.native_loop_verdict_transport ?? null,
      native_loop_verdict_reason: result.native_loop_verdict_reason ?? null,
    },
    oneShotReviewCall: {
      openaiBodyBytes: jb(oneShot.body),
      anthropicBodyBytes: jb(oneShotAnthropic.body),
      openaiSystemBytes: bytes(systemPrompt),
      openaiUserCorpusBytes: bytes(`${userMessage}\n\n${corpus}`),
    },
    schema: {
      openaiVerdictSchemaBytes: jb(req.OPENAI_VERDICT_JSON_SCHEMA),
      runPinnedSchemaBytes: jb(req.buildRunVerdictSchema(["req-cache-invalidation"])),
    },
    artifactBytes,
  };
}

async function main(): Promise<void> {
  const out: Record<string, unknown> = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    trees: {
      main: "e4fc0784 (worktree base)",
      sar: "single-agent-review @ 8cc1193a",
    },
    results: [],
  };
  for (const scenario of ["app-code", "dependency-upgrade", "threads-ledger"] as const) {
    for (const apiFormat of ["openai", "anthropic"]) {
      // Anthropic measured on app-code only to keep the run small.
      if (apiFormat === "anthropic" && scenario !== "app-code") continue;
      // eslint-disable-next-line no-await-in-loop
      const r = await runScenario(scenario, apiFormat);
      (out.results as unknown[]).push(r);
    }
  }
  process.stdout.write(JSON.stringify(out, null, 2) + "\n");
}

main().catch((err) => {
  process.stderr.write(`measure failed: ${err instanceof Error ? err.stack ?? String(err) : String(err)}\n`);
  process.exit(1);
});