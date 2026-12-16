/** #681 semantic-gate production dataflow checks, ported from the v2
 * integration tests `scripts/run_semantic_eval_ci.py` `run_dataflow_checks()`
 * used to shell out to, onto the v3 runtime seams. One test group per named
 * check; the gate runs each group with `--test-name-pattern`, so the group's
 * own name (the string literal prefixing every test in it) IS the check's
 * production contract — do not rename a group without updating
 * `scripts/run_semantic_eval_ci.py` in the same commit. */

import test from "node:test";
import assert from "node:assert/strict";
import { classifyPr, classificationToArtifact } from "../src/classification/classify.js";
import { canonicalChangedFile, normalizeLinkedIssues } from "../src/context/index.js";
import { buildLinkedIssueContext } from "../src/context/linked-issue-context.js";
import { resolveReviewRoute } from "../src/routing/tiers.js";
import type { ReadResult } from "../src/platform/types.js";
import { CROSS_STEP_TRACE_GUIDANCE } from "../src/prompt/system-prompt.js";
import { truncateClean } from "../src/corpus/truncate.js";
import { readFileSync } from "node:fs";

const enc = (text: string): Uint8Array => Buffer.from(text, "utf8");
const noLinear = { apiKey: "", prefixes: "", timeoutSec: "20", enableForForks: "false" };
// ── github-label-routing (#633) ───────────────────────────────────────────
// v2 subject: tests/test_linked_issue_classification.sh. The linked-issue
// context pipeline must enrich the canonical linked-issues.json with fetched
// GitHub labels so classify.ts (which reads that value) emits the linked
// risk flags — never a helper-only echo of the right answer.

test("github-label-routing: fetched labels reach linked-issues and risk flags", async () => {
  const issues: Record<string, unknown> = {
    "12": { number: 12, labels: [{ name: "security" }] },
    "13": { number: 13, labels: [{ name: "priority/p0" }] },
    "14": { number: 14, labels: [] },
  };
  const getIssue = async (_repo: string, number: string): Promise<ReadResult<unknown>> =>
    issues[number] ? { ok: true, data: issues[number] } : { ok: false, error: `no #${number}` };
  const linked = await buildLinkedIssueContext({
    pr: { body: "Fixes #12. Closes #13. Resolves #14" },
    repo: "o/r",
    adapter: { getIssue },
    isForkPr: "false",
    linear: noLinear,
  });
  assert.deepEqual(linked.linkedIssues.map((item) => (item as { ref: string }).ref), ["#12", "#13", "#14"]);
  assert.deepEqual((linked.linkedIssues[0] as { labels: unknown }).labels, [{ name: "security" }]);
  assert.deepEqual((linked.linkedIssues[2] as { labels: unknown }).labels, []);

  const normalized = normalizeLinkedIssues(linked.linkedIssues, "o/r");
  const classification = classifyPr({ prFiles: [], linkedIssues: normalized });
  assert.ok(classification.riskFlags.includes("linked_security_issue"));
  assert.ok(classification.riskFlags.includes("linked_priority_p0"));

  // Linked metadata changes classification, never the primary-first model route.
  assert.deepEqual(resolveReviewRoute({ routingMode: "auto" }), {
    route: "primary",
    reason: "primary-first: the primary reviews first; smart is reviewer-requested only (#721)",
  });
  const bare = normalized.map((item) => ({ ...item, labels: [] }));
  const bareClassification = classifyPr({ prFiles: [], linkedIssues: bare });
  assert.ok(!bareClassification.riskFlags.includes("linked_security_issue"));
  assert.ok(!bareClassification.riskFlags.includes("linked_priority_p0"));
});

test("github-label-routing: a failed GitHub fetch is fail-soft data but marks the classification uncertain", async () => {
  const linked = await buildLinkedIssueContext({
    pr: { body: "Fixes #12" },
    repo: "o/r",
    adapter: { getIssue: async () => ({ ok: false, error: "platform failure" }) },
    isForkPr: "false",
    linear: noLinear,
  });
  assert.deepEqual(linked.githubFetchFailures, ["#12"]);

  const docsOnly = [canonicalChangedFile({ filename: "docs/readme.md" })];
  const classification = classifyPr({
    prFiles: docsOnly,
    linkedIssues: normalizeLinkedIssues(linked.linkedIssues, "o/r"),
    metadataStatus: {
      github_fetch_failures: linked.githubFetchFailures,
      linear_fetch_failures: linked.linearFetchFailures,
      linear_known_disabled: linked.linearKnownDisabled,
    },
  });
  assert.equal(classification.linkedMetadataUncertain, true);
  assert.deepEqual(classification.linkedMetadataUncertainty, ["github linked issue #12 fetch failed"]);
});

test("github-label-routing: a failed Linear identifier lookup marks the classification uncertain", async () => {
  const linear503: typeof noLinear & { fetchImpl: (input: string | URL, init?: RequestInit) => Promise<Response> } = {
    apiKey: "lin-key",
    prefixes: "OPS",
    timeoutSec: "20",
    enableForForks: "false",
    fetchImpl: async () => new Response("", { status: 503 }),
  };
  const linked = await buildLinkedIssueContext({
    pr: { title: "OPS-42: tidy the docs", body: "" },
    repo: "o/r",
    adapter: { getIssue: async () => ({ ok: false, error: "boom" }) },
    isForkPr: "false",
    linear: linear503,
  });
  assert.deepEqual(linked.linearFetchFailures, ["OPS-42"]);

  const docsOnly = [canonicalChangedFile({ filename: "docs/readme.md" })];
  const classification = classifyPr({
    prFiles: docsOnly,
    linkedIssues: normalizeLinkedIssues(linked.linkedIssues, "o/r"),
    metadataStatus: {
      github_fetch_failures: linked.githubFetchFailures,
      linear_fetch_failures: linked.linearFetchFailures,
      linear_known_disabled: linked.linearKnownDisabled,
    },
  });
  assert.equal(classification.linkedMetadataUncertain, true);
});

test("github-label-routing: fork-gated Linear is known-disabled, not uncertainty", async () => {
  const linked = await buildLinkedIssueContext({
    pr: { title: "OPS-42", body: "Resolves #14" },
    repo: "o/r",
    adapter: { getIssue: async () => ({ ok: true, data: { number: 14, labels: [] } }) },
    isForkPr: "true",
    linear: { apiKey: "lin-key", prefixes: "OPS", timeoutSec: "20", enableForForks: "false" },
  });
  assert.equal(linked.linearKnownDisabled, true);
  assert.deepEqual(linked.linearFetchFailures, []);

  const docsOnly = [canonicalChangedFile({ filename: "docs/readme.md" })];
  const classification = classifyPr({
    prFiles: docsOnly,
    linkedIssues: normalizeLinkedIssues(linked.linkedIssues, "o/r"),
    metadataStatus: {
      github_fetch_failures: linked.githubFetchFailures,
      linear_fetch_failures: linked.linearFetchFailures,
      linear_known_disabled: linked.linearKnownDisabled,
    },
  });
  assert.equal(classification.linkedMetadataUncertain, false);
});

test("github-label-routing: Linear merging composes with the GitHub-enriched labels in the same canonical value", async () => {
  const linearOk = {
    apiKey: "lin-key",
    prefixes: "OPS",
    timeoutSec: "20",
    enableForForks: "false",
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          data: { issue: { identifier: "OPS-42", priority: 2, labels: { nodes: [{ name: "priority/p1" }] }, state: { name: "open" } } },
        }),
        { status: 200 },
      ),
  };
  const linked = await buildLinkedIssueContext({
    pr: { title: "OPS-42: fix the thing", body: "Fixes #12" },
    repo: "o/r",
    adapter: { getIssue: async () => ({ ok: true, data: { number: 12, labels: [{ name: "security" }] } }) },
    isForkPr: "false",
    linear: linearOk,
  });
  const normalized = normalizeLinkedIssues(linked.linkedIssues, "o/r");
  const github = normalized.find((item) => item.ref === "#12");
  const linear = normalized.find((item) => item.ref === "OPS-42");
  assert.deepEqual(github?.labels, [{ name: "security" }]);
  assert.deepEqual(linear?.labels, [{ name: "priority/p1" }]);
  const classification = classifyPr({ prFiles: [], linkedIssues: normalized });
  assert.ok(classification.riskFlags.includes("linked_security_issue"));
  assert.ok(classification.riskFlags.includes("linked_priority_p1"));
});

test("linear-composite-precheck: the engine admission stage binds the Linear key onto the precheck stage before running it", () => {
  // #726: the precheck/fingerprint decision moved into the engine's
  // admission stage. The dataflow pin moves with it: the pre-admission stage
  // env (which projects the config carrying the step-bound Linear key) is
  // built BEFORE runPrecheck is invoked, admission is the engine's FIRST
  // stage (it precedes repository-config resolution, which needs the base
  // ref admission resolves), and the Action adapter passes the received
  // event through to the engine instead of running precheck itself.
  const admission = readFileSync("src/engine/admission.ts", "utf8");
  assert.ok(admission.includes("stageEnvFromConfig(config)"));
  assert.ok(admission.includes("LINEAR_API_KEY_CONFIGURED"));
  assert.ok(admission.indexOf("LINEAR_API_KEY") < admission.indexOf("runPrecheck("));
  assert.ok(admission.includes("env: admissionStageEnv(contract, request, workspace)"));
  const engine = readFileSync("src/engine/review.ts", "utf8");
  assert.ok(
    engine.indexOf("await runEngineAdmission(") < engine.indexOf("resolveRepositoryConfig(contract, raw"),
    "admission must run before repository-config resolution",
  );
  const action = readFileSync("src/run/action.ts", "utf8");
  assert.ok(action.includes("event: event as PrecheckEvent"));
  assert.ok(action.includes("onAdmission:"));
  assert.ok(!action.includes("await runPrecheck("), "the Action adapter no longer runs precheck directly");
});

// ── corpus-evidence-and-broken-arrow (#662) ───────────────────────────────
// The corpus assembler wiring this family originally qualified is retired
// with the v4 cutover (src/corpus/assemble.ts deleted); what stays live is
// the truncateClean budget degradation and the trace-guidance wording. The
// scenario-family assertions in tests/test_issue_662_dataflow.py stay Python:
// they qualify the semantic judge against the historical corpus, not v2/v3
// production wiring.

test("corpus-evidence-and-broken-arrow: truncateClean degrades to a measured marker, never an oversized suffix", () => {
  const oversized = enc("many bytes\n".repeat(10));
  const out = truncateClean(oversized, 3, "oversized marker");
  assert.deepEqual(out, enc("..."));
  // The pre-fix branch this regresses: writing a full marker regardless of
  // budget produces an output larger than the requested cap.
  const vulnerable = (src: Uint8Array, maxBytes: number, marker: string): Uint8Array => enc(marker).length <= maxBytes
    ? enc(marker)
    : enc(marker); // the pre-fix implementation ignored the budget entirely
  const brokenOutput = vulnerable(oversized, 3, "oversized marker");
  assert.ok(brokenOutput.length > 3, "the counterexample must actually violate the budget to be a real regression guard");
  assert.ok(out.length <= 3);
});

test("corpus-evidence-and-broken-arrow: missing evidence is not proof of failure rides the trace guidance", () => {
  assert.match(CROSS_STEP_TRACE_GUIDANCE, /A test or CI result absent from a truncated corpus is not evidence/);
  assert.match(CROSS_STEP_TRACE_GUIDANCE, /Trace producer -> persisted representation -> transport\/environment -> consumer -> decision/);
});

// ── path-classification-untrusted-surface (#749) ─────────────────────────
// v2 subject: tests/test_issue_749_path_classification.py, which pinned the
// PR #748 false-positive class against classify_from_files' on-disk
// classification.json. tests-v3/classification.test.ts already carries the
// covers the persisted-artifact serializer dataflow that suite does not:
// the disk artifact must carry the identical verdict as the in-memory result.

test("path-classification-untrusted-surface: trusted repo-root scaffolding never reaches the persisted artifact", () => {
  const prFiles = [
    canonicalChangedFile({ filename: "scripts/fork_review_gate.py" }),
    canonicalChangedFile({ filename: "tests/test_fork_review_gate.py" }),
  ];
  const diff = [
    "+from pathlib import Path",
    "+",
    "+_ROOT = Path(__file__).resolve().parent.parent",
    "+REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))",
    "+sys.path.insert(0, str(_ROOT))",
  ].join("\n");
  const result = classifyPr({ prFiles, diffText: diff, linkedIssues: [] });
  assert.notEqual(result.prKind, "path_handling_changes");
  assert.ok(!result.riskFlags.includes("path_handling_changes"));
  assert.ok(!result.mustCheck.some((c) => c.includes("path traversal")));
  assert.ok(!result.mustCheck.some((c) => c.includes("edge-case paths")));
  assert.equal(result.pathHandlingProvenance.fired, false);

  const artifact = JSON.parse(JSON.stringify(classificationToArtifact(result))) as Record<string, unknown>;
  assert.equal(artifact.pr_kind, result.prKind);
  assert.deepEqual(artifact.path_handling_provenance, result.pathHandlingProvenance);
});

test("path-classification-untrusted-surface: genuine attacker-controlled path flow still fires the path-handling artifact", () => {
  const result = classifyPr({
    prFiles: [canonicalChangedFile({ filename: "src/upload.py" })],
    diffText: "+dest = os.path.join(UPLOAD_DIR, request.args['name'])\n",
    linkedIssues: [],
  });
  assert.equal(result.prKind, "path_handling_changes");
  assert.ok(result.riskFlags.includes("path_handling_changes"));
  assert.ok(result.mustCheck.some((c) => c.includes("path traversal")));
  assert.equal(result.pathHandlingProvenance.fired, true);
  assert.ok(result.pathHandlingProvenance.signals.some((s) => s.signal === "untrusted_source_join"));

  const artifact = JSON.parse(JSON.stringify(classificationToArtifact(result))) as Record<string, unknown>;
  assert.equal(artifact.pr_kind, "path_handling_changes");
});

test("path-classification-untrusted-surface: #871 a content-only file_serving/path_handling match on a substantial new module does not fire the weak path kinds", () => {
  // Reproduces #854's shape: a new network client (src/platform/*.ts, no
  // filesystem access) whose content mentions URL paths/URIs — content-only
  // FILE_SERVING_PATTERNS and path_reference_identifier (`.pathname`)
  // matches, no changed filename backing either. On #854 this became
  // pr_kind=file_serving_changes, filled must_check with path-traversal
  // items, and the correctness specialist was skipped (only security ran).
  const prFiles = [
    canonicalChangedFile({
      filename: "src/platform/tangled-bobbin.ts",
      status: "added",
      additions: 409,
      deletions: 0,
    }),
    canonicalChangedFile({
      filename: "tests-v3/tangled-bobbin.test.ts",
      status: "added",
      additions: 462,
      deletions: 0,
    }),
  ];
  const diff = [
    "diff --git a/src/platform/tangled-bobbin.ts b/src/platform/tangled-bobbin.ts",
    "+++ b/src/platform/tangled-bobbin.ts",
    "+    const pathname = base.pathname.replace(/\\/+$/, \"\") + \"/xrpc/\" + nsid;",
    "+    const url = new URL(pathname, base);",
  ].join("\n");
  const result = classifyPr({ prFiles, diffText: diff, linkedIssues: [] });

  // The content-only match is too weak to route on (#159/#749) and, as of
  // #871, too weak to set pr_kind or inject its must_check items too.
  assert.notEqual(result.prKind, "file_serving_changes");
  assert.equal(result.riskFlagsWithFiles["file_serving_changes"]?.length ?? 0, 0);
  assert.ok(!result.mustCheck.some((c) => c.includes("directory traversal")));
  assert.ok(!result.mustCheck.some((c) => c.includes("file path sanitization")));

  // #871 follow-up: `.pathname` is a WHATWG URL component here (the file
  // never touches a filesystem/path-construction API), not a real
  // untrusted-path surface — path_handling_changes must not fire either.
  assert.notEqual(result.prKind, "path_handling_changes");
  assert.ok(!result.riskFlags.includes("path_handling_changes"));
  assert.equal(result.pathHandlingProvenance.fired, false);
  assert.equal(result.prKind, "app_code");
});
