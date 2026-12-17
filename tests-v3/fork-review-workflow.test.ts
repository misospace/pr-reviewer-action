import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";

const FORK_WORKFLOW = ".github/workflows/ai-pr-review-fork.yaml";
const DOGFOOD_WORKFLOW = ".github/workflows/ai-pr-review.yaml";
const CI_WORKFLOW = ".github/workflows/ci.yaml";
const LABELS = ".github/labels.yaml";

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
  uses?: string;
  needs?: string | string[];
  "runs-on"?: string;
  "timeout-minutes"?: number;
  permissions?: Record<string, string>;
  outputs?: Record<string, string>;
  concurrency?: { group: string; "cancel-in-progress"?: boolean };
  steps?: Step[];
}
interface Workflow {
  on?: Record<string, unknown>;
  permissions?: Record<string, string>;
  concurrency?: { group?: string; "cancel-in-progress"?: boolean };
  jobs?: Record<string, Job>;
}

const REVIEW_STEP = "Review fork PR with the trusted reviewer";
const ALLOWED_SECRETS = new Set(["FORK_LITELLM_API_KEY", "BOT_CLIENT_ID", "BOT_APP_PRIVATE_KEY"]);

function forkText(): string {
  return readFileSync(FORK_WORKFLOW, "utf8");
}
function forkWorkflow(): Workflow {
  return parse(forkText()) as Workflow;
}
function step(workflow: Workflow, jobName: string, stepName: string): Step {
  const found = workflow.jobs?.[jobName]?.steps?.find((candidate) => candidate.name === stepName);
  assert.ok(found, `step ${stepName} not found in job ${jobName}`);
  return found!;
}
function stepIndex(workflow: Workflow, jobName: string, stepName: string): number {
  const steps = workflow.jobs?.[jobName]?.steps ?? [];
  const index = steps.findIndex((candidate) => candidate.name === stepName);
  assert.ok(index >= 0, `step ${stepName} not found in job ${jobName}`);
  return index;
}

test("fork workflow never triggers on the unprivileged pull_request event", () => {
  const text = forkText();
  assert.doesNotMatch(text, /^  pull_request:\s*$/m);
  assert.match(text, /^  workflow_run:/m);
  assert.match(text, /^  pull_request_target:/m);
  const workflow = forkWorkflow();
  const on = workflow.on ?? {};
  assert.ok("workflow_run" in on);
  assert.ok("pull_request_target" in on);
});

test("fork workflow triggers after CI completes and gates the label trigger", () => {
  const text = forkText();
  assert.match(text, /^\s+workflows:\s*\[?['"]CI['"]/m);
  assert.match(text, /^\s+types:\s*\[?completed/m);
  assert.match(text, /github\.event\.label\.name == 'ai-review-fork'/);
  assert.match(text, /types:\s*\[labeled\]/);
});

test("privileged checkouts use the trusted base commit only", () => {
  const workflow = forkWorkflow();
  const text = forkText();
  const checkouts: Array<{ job: string; step: Step }> = [];
  for (const [jobName, job] of Object.entries(workflow.jobs ?? {})) {
    for (const candidate of job.steps ?? []) {
      if (typeof candidate.uses === "string" && candidate.uses.startsWith("actions/checkout@")) {
        checkouts.push({ job: jobName, step: candidate });
      }
    }
  }
  assert.ok(checkouts.length >= 2, "expected gate and review checkouts");
  for (const { job, step: checkout } of checkouts) {
    assert.equal(checkout.with?.ref, "${{ github.sha }}", `${job}: checkout must pin github.sha`);
    assert.equal(checkout.with?.["persist-credentials"], false, `${job}: checkout must not persist credentials`);
  }
  for (const line of text.split("\n")) {
    assert.doesNotMatch(line, /^\s+ref:.*head_sha/);
    assert.doesNotMatch(line, /^\s+ref:.*pull_request\.head\.sha/);
  }
});

test("the reviewer runs the trusted local action, never a remote copy", () => {
  const workflow = forkWorkflow();
  const review = step(workflow, "review", REVIEW_STEP);
  assert.equal(review.uses, "./");
  const text = forkText();
  const usesLines = text.split("\n").filter((line) => line.includes("uses:")).map((line) => line.trim());
  assert.ok(usesLines.some((line) => /^uses:\s*\.\/\s*$/.test(line)));
  assert.ok(!usesLines.some((line) => line.includes("$/")));
});

test("no fork artifacts or caches are consumed", () => {
  const text = forkText();
  for (const banned of ["actions/download-artifact", "actions/cache", "artifact/at"]) {
    assert.ok(!text.includes(banned), `must not consume fork-produced data via ${banned}`);
  }
});

test("review inputs pin repository, PR number and the fork security policy", () => {
  const values = (step(forkWorkflow(), "review", REVIEW_STEP).with ?? {}) as Record<string, unknown>;
  assert.equal(values.repo, "${{ github.repository }}");
  assert.equal(values["pr-number"], "${{ needs.gate.outputs.pr_number }}");

  for (const banned of [
    "system_prompt",
    "system_prompt_file",
    "standards_file",
    "evidence_providers_file",
    "sarif_files",
    "linear_api_key",
    "comment_marker",
  ]) {
    assert.ok(!(banned in values), `fork workflow must not pass ${banned}`);
  }

  const expectedOff: Record<string, unknown> = {
    "linear-enable-for-forks": "false",
    "approve-forks": "false",
    "related-code-context": "false",
    "repo-map-context": "false",
    "syntax-context": "false",
    "allowed-source-hosts": "",
    "publish-mode": "review_blockers",
    "verdict-policy": "findings_severity_gated",
    "inline-findings": "true",
  };
  for (const [key, want] of Object.entries(expectedOff)) {
    assert.equal(values[key], want, `fork review input ${key} must stay ${want as string}`);
  }
  assert.ok(!("allow-approve" in values));
  assert.notEqual(values["rereview-label"], "ai-review-fork");
});

test("the empty source-host allowlist stays a deny-all in the loader", () => {
  const loader = readFileSync("src/config/load-config.ts", "utf8");
  const match = /EMPTY_DISABLING_INPUTS\b[^=]*=\s*new Set\(\[([\s\S]*?)\]\)/.exec(loader);
  assert.ok(match, "EMPTY_DISABLING_INPUTS set not found in the loader");
  const entries = match![1]!.replace(/\/\/[^\n]*/g, "");
  const members = [...entries.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(members.includes("allowed-source-hosts"));
});

test("fork model policy is pinned to the FORK variables and has no fallback", () => {
  const workflow = forkWorkflow();
  const values = (step(workflow, "review", REVIEW_STEP).with ?? {}) as Record<string, unknown>;
  assert.equal(values["ai-model"], "${{ vars.FORK_PRIMARY_MODEL }}");
  assert.equal(values["ai-api-format"], "${{ vars.FORK_PRIMARY_FORMAT }}");
  assert.equal(values["primary-model-context-tokens"], "${{ vars.FORK_PRIMARY_CONTEXT_TOKENS }}");
  assert.equal(values["on-model-failure"], "notice");
  assert.equal(values["ai-primary-retries"], "1");
  assert.equal(values["ai-max-tokens"], "16384");
  assert.equal(values["context-limit-mode"], "low");
  assert.equal(values["ci-status-check"], "false");
  for (const key of Object.keys(values)) {
    assert.ok(!key.startsWith("ai-fallback-"), `fork workflow must not configure a fallback (${key})`);
  }
  const text = forkText();
  for (const banned of [
    "vars.PRIMARY_MODEL",
    "vars.SMART_MODEL",
    "vars.FALLBACK_MODEL",
    "vars.PRIMARY_FORMAT",
    "vars.SMART_FORMAT",
    "vars.FALLBACK_FORMAT",
    "secrets.LITELLM_API_KEY",
  ]) {
    assert.ok(!text.includes(banned), `fork reviewer must not inherit ${banned}`);
  }
  assert.ok(text.includes("secrets.FORK_LITELLM_API_KEY"));
});

test("only allowlisted secrets are referenced", () => {
  const used = new Set([...forkText().matchAll(/secrets\.([A-Z0-9_]+)/g)].map((match) => match[1]));
  assert.deepEqual([...used].sort(), [...ALLOWED_SECRETS].sort());
});

test("untrusted event text is never interpolated into a run script", () => {
  const workflow = forkWorkflow();
  const untrusted = [
    "event.pull_request.title",
    "event.pull_request.body",
    "event.pull_request.head.ref",
    "event.workflow_run.head_branch",
    "event.label.name",
  ];
  for (const job of Object.values(workflow.jobs ?? {})) {
    for (const candidate of job.steps ?? []) {
      const run = candidate.run ?? "";
      for (const field of untrusted) {
        assert.ok(!run.includes(field), `${candidate.name ?? "step"}: untrusted field ${field} in run`);
      }
    }
  }
});

test("the gate job builds from trusted source before running the TypeScript gate", () => {
  const workflow = forkWorkflow();
  const gateJob = workflow.jobs!.gate!;
  const checkoutsIndex = stepIndex(workflow, "gate", "Checkout trusted base-repository code");
  const setupNodeIndex = stepIndex(workflow, "gate", "Set up Node 26");
  const buildIndex = stepIndex(workflow, "gate", "Build the action bundle");
  const decideIndex = stepIndex(workflow, "gate", "Decide whether the fork review is authorized");
  assert.ok(checkoutsIndex < setupNodeIndex);
  assert.ok(setupNodeIndex < buildIndex);
  assert.ok(buildIndex < decideIndex);

  const setupNode = step(workflow, "gate", "Set up Node 26");
  assert.match(String(setupNode.uses), /^actions\/setup-node@[0-9a-f]{40}/);
  assert.equal(setupNode.with?.["node-version"], 26);

  const build = step(workflow, "gate", "Build the action bundle");
  assert.match(build.run ?? "", /npm ci --no-audit --no-fund --ignore-scripts/);
  assert.match(build.run ?? "", /npm run build/);
  assert.equal(build.env?.PR_REVIEWER_BUILD_SHA, "${{ github.sha }}");

  const decide = step(workflow, "gate", "Decide whether the fork review is authorized");
  assert.equal(decide.id, "gate");
  assert.equal(decide.env?.GH_TOKEN, "${{ github.token }}");
  assert.match(decide.run ?? "", /node dist\/index\.js fork-gate gate --event-file "\$\{GITHUB_EVENT_PATH\}"/);
  assert.ok(!forkText().includes("scripts/fork_review_gate.py"));
  assert.ok(!forkText().includes("python3"));

  const timeout = gateJob["timeout-minutes"];
  assert.ok(typeof timeout === "number" && timeout >= 15, "gate timeout must fit build + gate decision");
  assert.equal(gateJob.permissions?.contents, "read");
  assert.equal(gateJob.permissions?.["pull-requests"], "read");
  assert.notEqual(gateJob.permissions?.["pull-requests"], "write");
});

test("the review job builds before re-verifying the head and keeps minimal permissions", () => {
  const workflow = forkWorkflow();
  const order = [
    stepIndex(workflow, "review", "Checkout trusted base-repository code"),
    stepIndex(workflow, "review", "Require pinned fork model configuration"),
    stepIndex(workflow, "review", "Set up Node 26"),
    stepIndex(workflow, "review", "Build the action bundle"),
    stepIndex(workflow, "review", "Generate bot token"),
    stepIndex(workflow, "review", "Re-verify PR head before model work"),
    stepIndex(workflow, "review", REVIEW_STEP),
  ];
  assert.deepEqual(order, [...order].sort((a, b) => a - b));

  const verify = step(workflow, "review", "Re-verify PR head before model work");
  assert.equal(verify.env?.GH_TOKEN, "${{ steps.app-token.outputs.token }}");
  assert.match(verify.run ?? "", /node dist\/index\.js fork-gate verify/);
  assert.match(verify.run ?? "", /--pr-number "\$GATE_PR_NUMBER"/);
  assert.match(verify.run ?? "", /--expected-sha "\$GATE_HEAD_SHA"/);

  const reviewJob = workflow.jobs!.review!;
  assert.equal(reviewJob["timeout-minutes"], 30);
  assert.equal(reviewJob.permissions?.contents, "read");
  assert.equal(reviewJob.permissions?.["pull-requests"], "write");
  for (const banned of ["issues", "actions", "checks", "packages", "deployments"]) {
    assert.ok(!(banned in (reviewJob.permissions ?? {})), `review job must not hold ${banned}`);
  }
  assert.match(
    String(reviewJob.concurrency?.group),
    /fork-ai-review-\$\{\{ github\.repository \}\}-pr-\$\{\{ needs\.gate\.outputs\.pr_number \}\}/,
  );
  assert.equal(reviewJob.concurrency?.["cancel-in-progress"], true);
});

test("the fork configuration guard binds the scoped secret unconditionally", () => {
  const guard = step(forkWorkflow(), "review", "Require pinned fork model configuration");
  assert.equal(guard.if, undefined);
  assert.equal(guard.env?.FORK_LITELLM_API_KEY, "${{ secrets.FORK_LITELLM_API_KEY }}");
  for (const required of ["FORK_PRIMARY_MODEL", "FORK_PRIMARY_FORMAT", "LITELLM_URL", "FORK_LITELLM_API_KEY"]) {
    assert.ok((guard.run ?? "").includes(required), `guard must check ${required}`);
  }
});

test("the dogfood workflow skips forks cleanly and reviews with the built checkout", () => {
  const text = readFileSync(DOGFOOD_WORKFLOW, "utf8");
  assert.match(text, /github\.event\.pull_request\.head\.repo\.id == github\.repository_id/);
  assert.match(text, /^\s+uses: \.\/\s*$/m);
  assert.ok(!text.includes("uses: $/"));
  assert.ok(text.indexOf("npm run build") < text.indexOf("uses: ./"));
});

test("normal pull-request CI stays secret-free and read-only", () => {
  const text = readFileSync(CI_WORKFLOW, "utf8");
  assert.ok(!text.includes("secrets."));
  assert.match(text, /permissions:\s*\n\s*contents:\s*read/);
});

test("the authorization label is registered", () => {
  assert.match(readFileSync(LABELS, "utf8"), /name: ai-review-fork/);
});
