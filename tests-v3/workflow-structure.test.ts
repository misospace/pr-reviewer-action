// Workflow structural, dogfood, release and operational-tooling guards,
// consolidated from the retired Python workflow suites.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";

const DOGFOOD = ".github/workflows/ai-pr-review.yaml";
const RELEASE = ".github/workflows/release-please.yaml";
const QUALIFICATION = ".github/workflows/self-hosted-qualification.yaml";
const PARITY = ".github/workflows/self-hosted-qualification-parity.yaml";
const CI = ".github/workflows/ci.yaml";
const CONTRACT = "contracts/action-v3.yml";
const ACTION = "action.yml";
const MAKEFILE = "Makefile";
const HARNESS = "tests/self_hosted_e2e_qualification.sh";

interface Step {
  name?: string;
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
  "continue-on-error"?: boolean;
}
interface Job {
  if?: string;
  needs?: string | string[];
  permissions?: Record<string, string>;
  steps?: Step[];
  outputs?: Record<string, string>;
  env?: Record<string, string>;
}
interface Workflow {
  on?: Record<string, unknown>;
  permissions?: Record<string, string>;
  jobs?: Record<string, Job>;
}

function read(path: string): string {
  return readFileSync(path, "utf8");
}
function workflow(path: string): Workflow {
  return parse(read(path)) as Workflow;
}
function step(flow: Workflow, jobName: string, stepName: string): Step {
  const found = flow.jobs?.[jobName]?.steps?.find((candidate) => candidate.name === stepName);
  assert.ok(found, `step ${stepName} not found in job ${jobName}`);
  return found!;
}
function stepIndex(flow: Workflow, jobName: string, stepName: string): number {
  const steps = flow.jobs?.[jobName]?.steps ?? [];
  const index = steps.findIndex((candidate) => candidate.name === stepName);
  assert.ok(index >= 0, `step ${stepName} not found in job ${jobName}`);
  return index;
}
function jobSteps(flow: Workflow, jobName: string): Step[] {
  return flow.jobs?.[jobName]?.steps ?? [];
}

// ---------------------------------------------------------------------------
// Dogfood workflow
// ---------------------------------------------------------------------------

const REVIEW_STEP = "Review PR with reusable AI reviewer";
const PREFILTER_STEP = "Prefilter re-review command";
const TRUSTED_CHECKOUT_STEP = "Checkout trusted base ref for the forge capability";
const TRUSTED_NODE_STEP = "Set up Node 26 for the forge capability";
const TRUSTED_BUILD_STEP = "Build the forge capability bundle";
const PR_GATE_STEP = "Resolve PR through the forge capability (pr-gate)";
const PR_HEAD_CHECKOUT_STEP = "Checkout repository";

const RETIRED_INPUTS = [
  "claim-falsification",
  "deep-review",
  "deep-review-corpus-max-bytes",
  "deep-review-max-tokens",
  "deep-review-timeout-sec",
  "derived-obligations",
  "evidence-blocker-enforcement",
  "evidence-enable-for-forks",
  "evidence-provider-max-output-bytes",
  "evidence-provider-parallelism",
  "evidence-provider-timeout-sec",
  "evidence-providers-file",
  "image-digest-budget-sec",
  "non-blocking-finding-categories",
  "npm-package-budget-sec",
  "requirement-trace",
  "risk-obligations",
  "sarif-files",
  "sarif-max-findings",
  "tool-enable-for-forks",
  "tool-failure-enforcement",
  "tool-loop-summarize",
  "tool-loop-summarize-max-tokens",
  "tool-min-successful-requests",
  "tool-mode",
];
const RETIRED_FAMILY_TOKENS = ["specialist", "smart-routing", "confidence", "mcp"];
const DOGFOOD_OVERRIDES = new Set([
  "github-token",
  "tool-allowed-gh-api-repos",
  "equivalent-paths",
  "repository-skills",
  "review-verbosity",
  "ai-base-url",
  "ai-extra-headers",
  "ai-api-format",
  "ai-model",
  "ai-api-key",
  "ai-response-format",
  "ai-anthropic-effort-support",
  "ai-reasoning-effort",
  "ai-primary-reasoning-effort",
  "ai-fallback-base-url",
  "ai-fallback-api-format",
  "ai-fallback-model",
  "ai-fallback-api-key",
  "primary-model-context-tokens",
  "fallback-model-context-tokens",
  "ci-timeout-sec",
  "publish-mode",
]);

function dogfoodReviewWith(): Record<string, string> {
  return (step(workflow(DOGFOOD), "review", REVIEW_STEP).with ?? {}) as Record<string, string>;
}

test("dogfood workflow passes no retired inputs and the contract does not declare them", () => {
  const values = dogfoodReviewWith();
  const leaked = Object.keys(values).filter((key) => RETIRED_INPUTS.includes(key));
  assert.deepEqual(leaked, []);
  const contract = parse(read(CONTRACT)) as { inputs: { id: string }[] };
  const declared = new Set(contract.inputs.map((input) => input.id));
  assert.deepEqual([...declared].filter((id) => RETIRED_INPUTS.includes(id)), []);
  assert.deepEqual([...declared].filter((id) => RETIRED_FAMILY_TOKENS.some((token) => id.includes(token))), []);
});

test("dogfood overrides only declared inputs in this repository's policy set", () => {
  const values = dogfoodReviewWith();
  const contract = parse(read(CONTRACT)) as { inputs: { id: string }[] };
  const declared = new Set(contract.inputs.map((input) => input.id));
  assert.deepEqual(Object.keys(values).filter((key) => !declared.has(key)), []);
  assert.deepEqual(Object.keys(values).filter((key) => !DOGFOOD_OVERRIDES.has(key)), []);
  assert.equal(values["publish-mode"], "review_verdict");
  assert.ok(!("allow-approve" in values));
});

test("public action defaults stay the documented recommended setup", () => {
  const action = parse(read(ACTION)) as { inputs: Record<string, { default?: string }> };
  const expected: Record<string, string> = {
    "github-token": "${{ github.token }}",
    "tool-max-tokens-per-turn": "16384",
    "ci-status-check": "true",
    "on-model-failure": "notice",
    "ai-max-tokens": "16384",
    "publish-mode": "review_comment",
    "inline-findings": "true",
    "verdict-policy": "strict",
    "allow-approve": "false",
    "tool-max-requests": "",
    "primary-tool-max-requests": "",
    "tool-max-rounds": "",
    "tool-turn-timeout-sec": "180",
    "tool-loop-wall-clock-sec": "600",
    "tool-corpus-max-bytes": "",
    "tool-max-response-bytes": "",
  };
  for (const [name, want] of Object.entries(expected)) {
    assert.equal(action.inputs[name]?.default, want, name);
  }
  for (const retired of ["tool-mode", "deep-review", "requirement-trace"]) {
    assert.equal(action.inputs[retired], undefined, `${retired} must stay retired`);
  }
});

test("comment re-review triggers on created comments and preserves the gate step order", () => {
  const text = read(DOGFOOD);
  const flow = workflow(DOGFOOD);
  const on = flow.on ?? {};
  assert.ok(on.issue_comment !== undefined);
  const trigger = on.issue_comment as { types?: string[] };
  assert.deepEqual(trigger.types, ["created"]);
  assert.ok(text.includes("id: pr-gate"));
  assert.ok(text.includes("id: comment-prefilter"));
  const order = [
    stepIndex(flow, "review", PREFILTER_STEP),
    stepIndex(flow, "review", TRUSTED_CHECKOUT_STEP),
    stepIndex(flow, "review", PR_GATE_STEP),
    stepIndex(flow, "review", PR_HEAD_CHECKOUT_STEP),
  ];
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  const nodeOrder = [
    stepIndex(flow, "review", TRUSTED_CHECKOUT_STEP),
    stepIndex(flow, "review", TRUSTED_NODE_STEP),
    stepIndex(flow, "review", TRUSTED_BUILD_STEP),
    stepIndex(flow, "review", PR_GATE_STEP),
  ];
  assert.deepEqual(nodeOrder, [...nodeOrder].sort((a, b) => a - b));
  const trustedBuild = step(flow, "review", TRUSTED_BUILD_STEP);
  assert.match(trustedBuild.run ?? "", /npm ci --no-audit --no-fund --ignore-scripts/);
  assert.match(trustedBuild.run ?? "", /npm run build/);
  assert.equal(trustedBuild.if, "github.event_name == 'issue_comment' && steps.comment-prefilter.outputs.may_trigger == 'true'");
  assert.equal(step(flow, "review", TRUSTED_NODE_STEP).if, trustedBuild.if);
  assert.ok(!text.includes("setup-python"));
  assert.ok(!text.includes("scripts/forge_cli.py"));
});

test("the comment prefilter runs first, reads the body from env and performs no forge call", () => {
  const flow = workflow(DOGFOOD);
  const block = step(flow, "review", PREFILTER_STEP);
  assert.ok(block.run?.includes("COMMENT_BODY"));
  assert.ok(block.run?.includes("replace(/^\\s+/"));
  assert.ok(block.run?.includes("startsWith(command)"));
  assert.ok(block.run?.includes("trimEnd()"));
  assert.ok(block.run?.includes("if [ \"$may_trigger\" != \"true\" ]"));
  assert.ok(block.run?.includes("exit 0"));
  assert.ok(!(block.run ?? "").includes("forge"));
  assert.equal(block.env?.COMMENT_BODY, "${{ github.event.comment.body }}");
  assert.equal(block.env?.REREVIEW_DEFAULT_COMMAND, "/ai-review");
  const contract = parse(read(CONTRACT)) as {
    inputs: { id: string; default?: string; "repo-configurable"?: boolean }[];
  };
  const rereview = contract.inputs.find((input) => input.id === "rereview-command")!;
  assert.equal(block.env?.REREVIEW_DEFAULT_COMMAND, rereview.default);
  assert.ok(!rereview["repo-configurable"]);
  assert.ok(!("rereview-command" in dogfoodReviewWith()));
  assert.equal(stepIndex(flow, "review", PREFILTER_STEP), 0);
});

test("pr-gate resolves the PR through the built forge capability with env-only token", () => {
  const flow = workflow(DOGFOOD);
  const block = step(flow, "review", PR_GATE_STEP);
  assert.equal(block.env?.GITHUB_TOKEN, "${{ secrets.GITHUB_TOKEN }}");
  assert.ok(!(block.run ?? "").includes("$GITHUB_TOKEN"));
  assert.ok(block.run?.includes("node dist/index.js forge pr-details"));
  assert.ok(block.run?.includes('--repo "$GITHUB_REPOSITORY"'));
  assert.ok(block.run?.includes('--number "$ISSUE_NUMBER"'));
  assert.ok(!read(DOGFOOD).includes("curl"));
  assert.ok(block.run?.includes("max_attempts=3"));
  assert.ok(block.run?.includes("retry_delay_sec=2"));
  assert.ok(block.run?.includes('"$lookup_status" -eq 1'));
  const summaryLine = (block.run ?? "").split("\n").find((line) => line.includes('>> "$GITHUB_STEP_SUMMARY"'))!;
  assert.ok(summaryLine.includes("'pr-gate:"));
  assert.ok(!summaryLine.includes("${{"));
  const stripped = summaryLine.replace("$GITHUB_STEP_SUMMARY", "");
  assert.ok(!stripped.includes("$"));
  for (const output of ["may_trigger=true", "head_sha=", "is_fork=true", "is_fork=false", "is_draft="]) {
    assert.ok(block.run?.includes(`echo "${output}`), `pr-gate must write ${output}`);
  }
});

test("the trusted comment checkout uses base-repo code and never persists credentials", () => {
  const flow = workflow(DOGFOOD);
  const checkout = step(flow, "review", TRUSTED_CHECKOUT_STEP);
  assert.match(String(checkout.uses), /^actions\/checkout@/);
  assert.equal(checkout.with?.repository, "${{ github.repository }}");
  assert.equal(checkout.with?.ref, "${{ github.sha }}");
  assert.equal(checkout.with?.["fetch-depth"], 1);
  assert.equal(checkout.with?.["persist-credentials"], false);
  const gateIf = step(flow, "review", PR_GATE_STEP).if!;
  assert.ok(gateIf.includes("github.event_name == 'issue_comment'"));
  assert.ok(gateIf.includes("steps.comment-prefilter.outputs.may_trigger == 'true'"));
  assert.equal(checkout.if, gateIf);
});

test("checkout ref routes comment runs and the build stamp matches the checked-out ref", () => {
  const flow = workflow(DOGFOOD);
  const text = read(DOGFOOD);
  const checkout = step(flow, "review", PR_HEAD_CHECKOUT_STEP);
  const ref = String(checkout.with?.ref);
  assert.ok(ref.includes("pr-gate.outputs.head_sha"));
  assert.ok(ref.includes("pr-gate.outputs.is_fork"));
  const buildSha = text
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.startsWith("PR_REVIEWER_BUILD_SHA:"))!
    .slice("PR_REVIEWER_BUILD_SHA:".length)
    .trim();
  assert.equal(buildSha, ref);
});

test("pipeline steps skip dispatch and draft comment runs and clone comment concurrency", () => {
  const flow = workflow(DOGFOOD);
  const text = read(DOGFOOD);
  for (const name of ["Set up Node 26", "Build the action bundle", REVIEW_STEP]) {
    const expr = step(flow, "review", name).if ?? "";
    assert.ok(expr.includes("workflow_dispatch"), name);
    assert.ok(expr.includes("pr-gate.outputs.is_draft"), name);
  }
  for (const name of [PR_HEAD_CHECKOUT_STEP, "Generate bot token"]) {
    const expr = step(flow, "review", name).if ?? "";
    assert.ok(expr.includes("may_trigger == 'true'"), name);
    assert.ok(expr.includes("steps.pr-gate.outputs.is_draft != 'true'"), name);
  }
  const flowFile = parse(text) as Workflow & { concurrency?: { group?: string } };
  const group = flowFile.concurrency?.group ?? "";
  assert.ok(group.includes("issue_comment"));
  assert.ok(group.includes("github.event.issue.number"));
  const pipelineSteps = [PR_HEAD_CHECKOUT_STEP, "Generate bot token", "Set up Node 26", "Build the action bundle", REVIEW_STEP];
  for (const name of pipelineSteps) {
    const expr = step(flow, "review", name).if ?? "";
    assert.ok(expr.includes("may_trigger == 'true'"), name);
    assert.ok(expr.includes("github.event_name != 'issue_comment' ||"), name);
  }
});

test("review step pins the gate head SHA for the superseded-head guard", () => {
  const block = step(workflow(DOGFOOD), "review", REVIEW_STEP);
  assert.equal(block.uses, "./");
  assert.equal(block.env?.PR_REVIEWER_GATE_HEAD_SHA, "${{ steps.pr-gate.outputs.head_sha }}");
});

test("diagnostics steps cannot change the review result and stay secret-free", () => {
  const flow = workflow(DOGFOOD);
  const exportStep = step(flow, "review", "Export review diagnostics");
  const upload = step(flow, "review", "Upload review diagnostics");
  for (const candidate of [exportStep, upload]) {
    assert.equal(candidate["continue-on-error"], true);
    assert.ok((candidate.if ?? "").includes("always()"));
  }
  const order = [
    stepIndex(flow, "review", REVIEW_STEP),
    stepIndex(flow, "review", "Export review diagnostics"),
    stepIndex(flow, "review", "Upload review diagnostics"),
  ];
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.equal(upload.with?.["retention-days"], 7);
  assert.equal(upload.with?.path, "${{ runner.temp }}/review-diagnostics/review-diagnostics.json");
  assert.ok(!JSON.stringify(upload.with).includes("v3-review-run"));
  const exportBlock = read(DOGFOOD).split("Export review diagnostics")[1]?.split("Upload review diagnostics")[0] ?? "";
  assert.ok(!exportBlock.includes("secrets."));
  assert.ok(!exportBlock.includes("app-token"));
  assert.ok(!(exportStep.run ?? "").includes("${{"));
  assert.equal(exportStep.env?.DIAG_REPOSITORY_PRIVATE, "${{ github.event.repository.private }}");
  assert.ok((exportStep.run ?? "").includes("git ls-files -z"));
});

// ---------------------------------------------------------------------------
// Release workflow
// ---------------------------------------------------------------------------

test("release-please publishes the manifest anchor before release-please runs", () => {
  const flow = workflow(RELEASE);
  const steps = jobSteps(flow, "release-please");
  const names = steps.map((candidate) => candidate.name ?? candidate.uses ?? "");
  const checkout = steps.findIndex((candidate) => String(candidate.uses ?? "").startsWith("actions/checkout@"));
  assert.ok(checkout >= 0);
  const node = stepIndex(flow, "release-please", "Set up Node.js");
  const build = stepIndex(flow, "release-please", "Build action bundle");
  const anchor = stepIndex(flow, "release-please", "Anchor the manifest version on main");
  const releasePlease = steps.findIndex((candidate) => String(candidate.uses ?? "").startsWith("googleapis/release-please-action@"));
  assert.ok(checkout >= 0 && checkout < node && node < build && build < anchor && anchor < releasePlease);
  const anchorRun = step(flow, "release-please", "Anchor the manifest version on main").run ?? "";
  assert.ok(anchorRun.includes("jq -r '.\".\"' .release-please-manifest.json"));
  assert.ok(anchorRun.includes("git log -1 --format=%H -- .release-please-manifest.json"));
  assert.ok(anchorRun.includes('converge.sh anchor "v$VERSION" "$SHA"'));
  const checkoutStep = steps[checkout]!;
  assert.equal(checkoutStep.with?.token, "${{ steps.app-token.outputs.token }}");
  assert.notEqual(checkoutStep.with?.["persist-credentials"], false);
  assert.equal(checkoutStep.with?.["fetch-depth"], 0);
  const config = JSON.parse(read("release-please-config.json")) as {
    packages: Record<string, { component: string; "include-component-in-tag": boolean; "include-v-in-tag": boolean }>;
  };
  assert.equal(config.packages["."]!.component, "source");
  assert.equal(config.packages["."]!["include-component-in-tag"], true);
  assert.equal(config.packages["."]!["include-v-in-tag"], true);
  assert.ok(!read(RELEASE).includes("setup-python"));
  assert.ok(!read(RELEASE).includes("scripts/forge_cli.py"));
});

// ---------------------------------------------------------------------------
// Self-hosted qualification workflow and harness routing
// ---------------------------------------------------------------------------

test("the qualification workflow is manual-dispatch-only, read-only and separate from PR CI", () => {
  const flow = workflow(QUALIFICATION);
  assert.deepEqual(Object.keys(flow.on ?? {}), ["workflow_dispatch"]);
  const inputs = (flow.on!.workflow_dispatch as { inputs?: Record<string, unknown> }).inputs ?? {};
  assert.deepEqual(Object.keys(inputs).sort(), ["ai-base-url", "ai-model"]);
  assert.deepEqual(flow.permissions, { contents: "read" });
  assert.equal(flow.jobs?.["self-hosted-qualification"]?.permissions, undefined);
  const ciText = read(CI);
  assert.ok(!ciText.includes("secrets."));
  assert.ok(!ciText.includes("self-hosted-qualification"));
});

test("the qualification job checks out the default branch, drives the harness last, and fails closed when absent", () => {
  const flow = workflow(QUALIFICATION);
  const jobName = "self-hosted-qualification";
  const steps = jobSteps(flow, jobName);
  const checkout = steps.find((candidate) => String(candidate.uses ?? "").startsWith("actions/checkout@"))!;
  assert.equal(checkout.with?.ref, "${{ github.event.repository.default_branch }}");
  assert.equal(checkout.with?.["persist-credentials"], false);
  const harnessSteps = steps.filter((candidate) => String(candidate.run ?? "").includes(`bash ${HARNESS}`));
  assert.equal(harnessSteps.length, 1);
  assert.equal(harnessSteps[0]!.if, undefined);
  assert.equal(steps.at(-1), harnessSteps[0]);
  assert.ok(steps.some((candidate) =>
    String(candidate.run ?? "").includes(`[[ ! -f ${HARNESS} ]]`) && String(candidate.run ?? "").includes("exit 1")));
  assert.ok(!steps.some((candidate) => String(candidate.if ?? "").includes("steps.harness.outputs")));
});

test("the qualification job binds model settings and secrets through env only", () => {
  const flow = workflow(QUALIFICATION);
  const steps = jobSteps(flow, "self-hosted-qualification");
  const env: Record<string, string> = {};
  for (const candidate of steps) Object.assign(env, candidate.env ?? {});
  const expected: Record<string, string> = {
    SELF_HOSTED_QUALIFICATION: "true",
    AI_BASE_URL: "${{ inputs.ai-base-url }}",
    AI_MODEL: "${{ inputs.ai-model }}",
    AI_API_KEY: "${{ secrets.SELF_HOSTED_AI_API_KEY }}",
    "PR_REVIEWER_GITHUB_APP_ID": "${{ secrets.SELF_HOSTED_GITHUB_APP_ID }}",
    "PR_REVIEWER_GITHUB_APP_PRIVATE_KEY": "${{ secrets.SELF_HOSTED_GITHUB_APP_PRIVATE_KEY }}",
    "PR_REVIEWER_GITHUB_APP_INSTALLATION_ID": "${{ vars.SELF_HOSTED_GITHUB_APP_INSTALLATION_ID }}",
    SELF_HOSTED_GITHUB_REPOSITORY: "${{ vars.SELF_HOSTED_GITHUB_REPOSITORY }}",
    GITHUB_API_URL: "${{ vars.SELF_HOSTED_GITHUB_API_URL }}",
  };
  for (const [name, value] of Object.entries(expected)) assert.equal(env[name], value, name);
  for (const candidate of steps) {
    assert.ok(!(candidate.run ?? "").includes("secrets."));
    assert.ok(!(candidate.run ?? "").includes("${{"));
  }
  assert.ok(steps.some((candidate) => "AI_API_KEY" in (candidate.env ?? {}) && (candidate.run ?? "").includes("exit 1")));
});

test("the parity workflow holds no secret, checks out the dispatched ref and drives only the parity family", () => {
  const text = read(PARITY);
  const flow = workflow(PARITY);
  assert.deepEqual(Object.keys(flow.on ?? {}), ["workflow_dispatch"]);
  assert.ok(!text.includes("secrets."));
  assert.ok(!text.includes("vars."));
  const jobs = Object.entries(flow.jobs ?? {});
  assert.equal(jobs.length, 1);
  const [jobName, job] = jobs[0]!;
  assert.equal(jobName, "self-hosted-qualification-parity");
  const checkout = (job.steps ?? []).find((candidate) => String(candidate.uses ?? "").startsWith("actions/checkout@"))!;
  assert.equal(checkout.with?.ref, "${{ github.sha }}");
  const harnessSteps = (job.steps ?? []).filter((candidate) => String(candidate.run ?? "").includes(`bash ${HARNESS}`));
  assert.equal(harnessSteps.length, 1);
  const env = harnessSteps[0]!.env ?? {};
  assert.equal(env.SELF_HOSTED_QUALIFICATION, "true");
  assert.equal(env.SELF_HOSTED_QUALIFICATION_FAMILY, "parity");
  const credentialJobs = Object.keys(workflow(QUALIFICATION).jobs ?? {});
  assert.ok(!credentialJobs.includes("self-hosted-qualification-parity"));
  assert.ok(!Object.keys(flow.jobs ?? {}).includes("self-hosted-qualification"));
  assert.ok(text.includes(`[[ ! -f ${HARNESS} ]]`));
});

test("the make targets drive the same harness path for both families", () => {
  const makefile = read(MAKEFILE);
  assert.ok(makefile.includes(".PHONY: self-hosted-qualification"));
  assert.ok(makefile.includes("\nself-hosted-qualification:"));
  assert.ok(makefile.includes(".PHONY: self-hosted-qualification-parity"));
  assert.ok(makefile.includes("\nself-hosted-qualification-parity:"));
  assert.ok(makefile.includes(`bash ${HARNESS}`));
  assert.ok(makefile.includes("SELF_HOSTED_QUALIFICATION=true SELF_HOSTED_QUALIFICATION_FAMILY=all"));
  assert.ok(makefile.includes("SELF_HOSTED_QUALIFICATION=true SELF_HOSTED_QUALIFICATION_FAMILY=parity"));
});

test("the harness selects only all or parity and declares the v3 qualification suites", () => {
  const script = read(HARNESS);
  assert.match(script, /^QUALIFICATION_FAMILY="\$\{SELF_HOSTED_QUALIFICATION_FAMILY:-all\}"$/m);
  assert.ok(script.includes('SELF_HOSTED_QUALIFICATION_FAMILY must be'));
  assert.ok(script.includes("RUN: qualification family"));
  const parityMatch = /QUALIFICATION_PARITY_SUITES=\(([\s\S]*?)\)/.exec(script);
  const securityMatch = /QUALIFICATION_SECURITY_SUITES=\(([\s\S]*?)\)/.exec(script);
  assert.ok(parityMatch && securityMatch);
  const suites = (block: string): string[] => block.split(/\s+/).filter((name) => /^[a-z0-9-]+$/.test(name));
  const paritySuites = suites(parityMatch![1]!);
  const securitySuites = suites(securityMatch![1]!);
  assert.ok(paritySuites.includes("bundle"));
  assert.ok(paritySuites.includes("gate-workloads"));
  assert.ok(!paritySuites.includes("golden-replay"));
  for (const suite of [...paritySuites, ...securitySuites]) {
    assert.ok(existsSync(`tests-v3/${suite}.test.ts`), `declared suite ${suite}.test.ts is missing`);
  }
  for (const name of ["credentials-vault", "fence", "sanitize", "secret-shape", "tools-executors", "worker-main"]) {
    assert.ok(securitySuites.includes(name), `security suite list must cover ${name}`);
  }
  assert.ok(!script.includes("python3"));
  assert.ok(!script.includes("eval_harness.py"));
  assert.ok(!script.includes("run_semantic_eval_ci.py"));
});

test("the harness selects and seeds the parity family without operator credentials", () => {
  const script = read(HARNESS);
  assert.ok(script.includes("parity-stub-model-material"));
  assert.ok(script.includes('SELF_HOSTED_QUALIFICATION_FAMILY'));
  const parityExport = script.split("\n").find((line) => line.includes("PR_REVIEWER_CREDENTIAL_MODEL=") && line.includes("parity-stub-model-material"));
  assert.ok(parityExport && !parityExport.includes("$AI_API_KEY"));
  assert.ok(script.includes('cat > "$TMP/instance-parity.yaml"'));
  assert.ok(script.includes('cat > "$TMP/instance-forgejo.yaml"'));
  assert.ok(script.includes('cat > "$TMP/instance-github.yaml"'));
  for (const target of [
    "$TMP/instance-forgejo.yaml",
    "$TMP/instance-github.yaml",
    "$TMP/instance-dead-model.yaml",
    "$TMP/instance-reconcile.yaml",
    "$TMP/instance-parity.yaml",
  ]) {
    const block = new RegExp(`cat > "${target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}" <<CFGEOF\\n([\\s\\S]*?)\\nCFGEOF`).exec(script);
    assert.ok(block, `harness must write ${target}`);
    assert.ok(block![1]!.includes("discovered-default: adopt"), `${target} must adopt its allowlist`);
  }
});

// ---------------------------------------------------------------------------
// Operational tooling: no forge CLI and no raw HTTP to the forge API
// ---------------------------------------------------------------------------

const FORGE_SUBCOMMANDS = new Set([
  "api", "auth", "cache", "gist", "issue", "label", "pr", "release",
  "repo", "ruleset", "run", "secret", "variable", "workflow",
]);
const FORGE_CLI_RE = /(?<![\w.-])(gh|gj|tea|gitea|forgejo)\s+([a-z][a-z-]*)\b/g;
const RAW_HTTP_RE = /(?<![\w-])(curl|wget)(?![\w-])/;
const FORGE_API_TARGETS = [
  "api.github.com",
  "GITHUB_API_URL",
  "GITHUB_REPOSITORY",
  "FORGEJO_API_URL",
  "/repos/",
  "/pulls/",
  "/issues/",
  "/api/v1/",
];

function guardFiles(): string[] {
  const files: string[] = [];
  const walk = (dir: string, suffix: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path, suffix);
      else if (name.endsWith(suffix)) files.push(path);
    }
  };
  files.push(...readdirSync(".").filter((name) => name.endsWith(".sh")));
  walk("scripts", ".sh");
  walk(".github/workflows", ".yaml");
  walk(".github/workflows", ".yml");
  return files.sort();
}

function proseLines(path: string): Set<number> {
  const lines = read(path).split("\n");
  const prose = new Set<number>();
  lines.forEach((line, index) => {
    if (path.endsWith(".sh") || path.endsWith(".yml") || path.endsWith(".yaml")) {
      if (line.trim().startsWith("#")) prose.add(index);
    }
  });
  return prose;
}

function forgeCliHits(path: string): Array<[number, string]> {
  const lines = read(path).split("\n");
  const prose = proseLines(path);
  const hits: Array<[number, string]> = [];
  lines.forEach((line, index) => {
    if (prose.has(index)) return;
    for (const match of line.matchAll(FORGE_CLI_RE)) {
      const binary = match[1]!;
      const subcommand = match[2]!;
      if ((binary === "gh" || binary === "gj") && !FORGE_SUBCOMMANDS.has(subcommand)) continue;
      hits.push([index + 1, line]);
    }
  });
  return hits;
}

function joinedCommand(lines: string[], index: number): string {
  const parts = [lines[index]!.trimEnd()];
  while (parts.at(-1)!.endsWith("\\") && index + 1 < lines.length) {
    parts[parts.length - 1] = parts.at(-1)!.slice(0, -1).trimEnd();
    index += 1;
    parts.push(lines[index]!.trim());
  }
  return parts.join(" ");
}

function rawHttpHits(path: string): Array<[number, string]> {
  const lines = read(path).split("\n");
  const prose = proseLines(path);
  const hits: Array<[number, string]> = [];
  lines.forEach((line, index) => {
    if (prose.has(index)) return;
    const match = RAW_HTTP_RE.exec(line);
    if (!match) return;
    const target = joinedCommand(lines, index).slice(match.index + match[0].length);
    if (FORGE_API_TARGETS.some((marker) => target.includes(marker))) hits.push([index + 1, line]);
  });
  return hits;
}

test("operational tooling has no forge CLI invocation", () => {
  const offenders: string[] = [];
  for (const path of guardFiles()) {
    for (const [line, text] of forgeCliHits(path)) offenders.push(`${path}:${line}: ${text.trim()}`);
  }
  assert.deepEqual(offenders, []);
});

test("operational tooling never reaches the forge API with a raw HTTP client", () => {
  const offenders: string[] = [];
  for (const path of guardFiles()) {
    for (const [line, text] of rawHttpHits(path)) offenders.push(`${path}:${line}: ${text.trim()}`);
  }
  assert.deepEqual(offenders, []);
});

test("the forge guards detect foreign forge CLIs and raw forge HTTP on hostile input", () => {
  const dir = mkdtempSync(join(tmpdir(), "forge-guard-"));
  try {
    const cli = join(dir, "cli.sh");
    writeFileSync(cli, "tea pulls create --repo o/r\ngh pr view 1 --repo o/r\n");
    assert.deepEqual(forgeCliHits(cli).map(([line]) => line), [1, 2]);
    writeFileSync(cli, "gh help\n# tea pulls create --repo o/r\n");
    assert.deepEqual(forgeCliHits(cli), []);

    const raw = join(dir, "raw.sh");
    writeFileSync(
      raw,
      'curl -fsS -H "Authorization: Bearer $TOKEN" "$GITHUB_API_URL/repos/o/r/pulls/1"\n' +
        'curl --fail --silent https://mise.jdx.dev/install.sh\n' +
        '# curl "$GITHUB_API_URL/repos/o/r/pulls/1"\n',
    );
    assert.deepEqual(rawHttpHits(raw).map(([line]) => line), [1]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("the qualification harness never calls a forge CLI or a remote forge HTTP client", () => {
  assert.deepEqual(forgeCliHits(HARNESS), []);
  const script = read(HARNESS);
  const localHost = /(127\.0\.0\.1|localhost|\[::1\]|host\.docker\.internal)/;
  const assignments = [...script.matchAll(/^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)=(["']?)([^"'\s]*)\2/gm)];
  const localAssignments = new Map(
    assignments.filter((match) => localHost.test(match[3]!)).map((match) => [match[1]!, match[3]!]),
  );
  assert.ok(localAssignments.has("FORGEJO_API_URL"));
  const lines = script.split("\n");
  const remoteHits = rawHttpHits(HARNESS).filter(([lineNumber]) => {
    const command = joinedCommand(lines, lineNumber - 1);
    if (localHost.test(command)) return false;
    for (const name of localAssignments.keys()) {
      const braced = "$" + "{" + name + "}";
      if (command.includes("$" + name) || command.includes(braced)) return false;
    }
    return true;
  });
  assert.deepEqual(remoteHits, []);
});
