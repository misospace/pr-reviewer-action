import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ReviewArtifact } from "../src/enforcement/artifact.js";
import { applyRequirementTraceFragment, workspaceAt } from "../src/prompt/index.js";
import { traceChangedText } from "../src/run/review.js";
import { RunWorkspace } from "../src/run/workspace.js";
import { applyStrictVerdictPolicy } from "../src/enforcement/verdict-policy.js";
import { isValidOwnerPattern, parseRequirementOwners, resolveRequirementOwners } from "../src/config/requirement-owners.js";
import {
  applyRequirementTraceEnforcement,
  confirmedUnmetRows,
  MAX_DECLARED_GROUPS_PER_RULE,
  MAX_DISTRIBUTED_HINTS,
  distributedRequirementHints,
ledgerRequirementsById,
  parseChangedFileLines,
  renderRequirementTraceMarkdown,
  changedSubjectText,
  requirementSubjectSignals,
  requirementTraceScope,
  structuralStateClaim,
  explicitlyRequiresTest,
nonCodeProofDomain,
documentationProofSource,
DOC_SCAN_MAX_FILE_BYTES,
PENDING_DISPOSITION,
  unresolvedTraceRequirementIds,
  validateRequirementTrace,
  traceUnmetClaimedInScopeRows,
  finalTraceFailureLog,
  MAX_TRACE_FINAL_DIAGNOSTIC_ROWS,
  type ChangedFileLines,
  type RequirementOwnership,
  type RequirementTraceArtifact,
} from "../src/enforcement/requirement-trace.js";
import { workspacePathHasSymlinkComponent } from "../src/context/workspace-path.js";
import { buildLinkedIssueContext } from "../src/context/index.js";
import { extractRequirementLedger } from "../src/requirements/index.js";
import { buildDispositionEvidence } from "../src/disposition/engine-evidence.js";
import { computeFinalDisposition } from "../src/disposition/final.js";
import type { ReadResult } from "../src/platform/types.js";

function artifact(overrides: Record<string, unknown> = {}): ReviewArtifact {
  return { verdict: "approve", review_markdown: "review", findings: [], ...overrides } as ReviewArtifact;
}

function ledgerWith(entries: Array<{ id: string; text: string; kind: string }>): unknown {
  return { requirements: entries };
}

/** A throwaway checkout with a few real files, so location validation has
 * something concrete to check against. Cleaned up by the caller. */
function makeWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "req-trace-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "tests"), { recursive: true });
  writeFileSync(join(dir, "src", "real.ts"), "line1\nline2\nline3\n");
  writeFileSync(join(dir, "tests", "real.test.ts"), "test1\ntest2\ntest3\n");
  return dir;
}

function writeFile(workspace: string, relPath: string, lines: readonly string[]): void {
  mkdirSync(join(workspace, ...relPath.split("/").slice(0, -1)), { recursive: true });
  writeFileSync(join(workspace, relPath), `${lines.join("\n")}\n`);
}

const SOURCE_SHA_REQUIREMENT = "Context resolution MUST compare the source SHA against the resolved pull.";
const VALID_TEST_LOCATION = { file: "tests/real.test.ts", line: 1 };
/** This repository's own checkout — the standards source and the shared
 * escaping seam are read from it, exactly as a review reads them at head. */
const REPO_ROOT = resolve(__dirname, "..", "..");

test("#1575: final trace diagnostics report rejection codes without untrusted content", () => {
  const row = (id: string, notes: string[]): RequirementTraceArtifact["rows"][number] => ({
    requirement_id: id, disposition: "unverifiable", proof: "runtime_behavior",
    resolution: "unresolved", materiality: "advisory",
    enforcement: [], test: [], reason: "SECRET_FROM_MODEL", notes,
  });
  const trace: RequirementTraceArtifact = {
    version: 2, summary: { confirmed_unmet: [], unmet_claimed: [], unresolved_material: [], unresolved_advisory: [], total_rows: 2 },
    incomplete: true, errors: [], rows: [
      row("req-a241097fa88c", [
        "distributed-enforcement-group-uncovered:SECRET_GROUP_NAME",
        "provenance:SECRET_FROM_REPO",
        "unexpected:SECRET_UNKNOWN",
      ]),
      row("req-!!SECRET_ID", ["downgraded-no-valid-test-location"]),
    ],
  };
  const log = finalTraceFailureLog(trace);
  assert.match(log, /final unresolved=2\/2/);
  assert.match(log, /req-a241097fa88c:unverifiable\/runtime_behavior/);
  assert.match(log, /distributed-enforcement-group-uncovered/);
  assert.match(log, /invalid-id:unverifiable\/runtime_behavior\[downgraded-no-valid-test-location\]/);
  assert.doesNotMatch(log, /SECRET|provenance|unexpected|SECRET_GROUP_NAME/);
  assert.equal(finalTraceFailureLog({ ...trace, incomplete: false }), "");
  assert.equal(finalTraceFailureLog({ ...trace, rows: [], incomplete: true }), "");
});

test("#1702/#1703: material unknowns produce final trace diagnostics even without a mechanical refutation", () => {
  const id = "req-67157c1f302f";
  const trace: RequirementTraceArtifact = {
    version: 2,
    summary: { confirmed_unmet: [], unmet_claimed: [], unresolved_material: [id], unresolved_advisory: [], total_rows: 1 },
    incomplete: false, errors: [],
    rows: [{
      requirement_id: id, disposition: "unverifiable", proof: "test_required",
      resolution: "unresolved", materiality: "material",
      enforcement: [{ file: "src/gates/ci-wait.ts", line: 218 }], test: [],
      reason: "UNTRUSTED_SECRET", notes: ["downgraded-no-valid-test-location"],
    }],
  };
  const log = finalTraceFailureLog(trace);
  assert.match(log, /final unresolved=1\/1/);
  assert.match(log, /req-67157c1f302f:unverifiable\/test_required\[downgraded-no-valid-test-location\]/);
  assert.doesNotMatch(log, /UNTRUSTED_SECRET|ci-wait/);
  assert.equal(finalTraceFailureLog({
    ...trace, summary: { ...trace.summary, unresolved_material: [], unresolved_advisory: [id] },
    rows: [{ ...trace.rows[0]!, materiality: "advisory" }],
  }), "", "advisory-only unknowns do not create material failure logs");
});

test("#1575: final trace diagnostics cap the number of reported rows", () => {
  const rows: RequirementTraceArtifact["rows"] = Array.from({ length: MAX_TRACE_FINAL_DIAGNOSTIC_ROWS + 2 }, (_, i) => ({
    requirement_id: `req-${i}`, disposition: "unverifiable", proof: "test_required",
    resolution: "unresolved", materiality: "material",
    enforcement: [], test: [], reason: "", notes: ["not-traced-by-reviewer"],
  }));
  const log = finalTraceFailureLog({ version: 2, summary: { confirmed_unmet: [], unmet_claimed: [], unresolved_material: [], unresolved_advisory: [], total_rows: rows.length }, rows, incomplete: true, errors: [] });
  assert.match(log, /omitted=2/);
  assert.doesNotMatch(log, /req-8:/);
  assert.match(log, /req-7:/);
});

test("validateRequirementTrace: empty ledger scope is a no-op", () => {
  const workspace = makeWorkspace();
  try {
    const result = validateRequirementTrace([], ledgerWith([]), workspace);
    assert.equal(result.rows.length, 0);
    assert.equal(result.incomplete, false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("validateRequirementTrace: invariant-kind entries are out of scope", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = ledgerWith([{ id: "req-1", text: "ordering rule", kind: "invariant" }]);
    const result = validateRequirementTrace([], ledger, workspace);
    assert.equal(result.rows.length, 0);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("validateRequirementTrace: met with a valid enforcement location, a valid test location, and a real predicate stays met", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, "src/context-resolution-checked.ts", [
      "export function resolveContext(ctx, record) {",
      "  if (record.head !== ctx.sourceSha) {",
      "    throw new Error('source sha mismatch');",
      "  }",
      "  return { ok: true };",
      "}",
    ]);
    const ledger = ledgerWith([{ id: "req-1", text: SOURCE_SHA_REQUIREMENT, kind: "acceptance" }]);
    const claims = [{
      requirement_id: "req-1",
      disposition: "met",
      enforcement: [{ file: "src/context-resolution-checked.ts", line: 2 }],
      test: [VALID_TEST_LOCATION],
      reason: "compares record.head to ctx.sourceSha and throws on mismatch",
    }];
    const result = validateRequirementTrace(claims, ledger, workspace);
    assert.equal(result.rows.length, 1);
    assert.deepEqual(result.rows[0]?.notes, []);
    assert.equal(result.rows[0]?.disposition, "met");
    assert.equal(result.incomplete, false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("malformed-location regression: met citing an enforcement line that does not exist is downgraded", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = ledgerWith([{ id: "req-1", text: "match source SHA", kind: "acceptance" }]);
    const claims = [{
      requirement_id: "req-1",
      disposition: "met",
      enforcement: [{ file: "src/real.ts", line: 999 }],
      test: [VALID_TEST_LOCATION],
      reason: "sourceSha is present on the output object",
    }];
    const result = validateRequirementTrace(claims, ledger, workspace);
    assert.equal(result.rows[0]?.disposition, "unverifiable");
    assert.ok(result.rows[0]?.notes.includes("downgraded-no-valid-enforcement-location"));
    // #1658: a citation that fails validation is an unresolved advisory on an
    // Invalid objective provenance on a mandatory runtime row is a material
    // unknown (#1658 review) — exposure, never a confirmed defect.
    assert.equal(result.rows[0]?.resolution, "unresolved");
    assert.equal(result.rows[0]?.materiality, "material");
    assert.equal(result.incomplete, false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#954: an unverifiable in-scope trace is recorded separately while strict result stays partial", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = ledgerWith([{ id: "req-1", text: "match source SHA", kind: "acceptance" }]);
    const claims = [{
      requirement_id: "req-1",
      disposition: "unverifiable",
      enforcement: [],
      test: [],
      reason: "The available evidence does not establish that source SHA is checked.",
    }];
    const trace = validateRequirementTrace(claims, ledger, workspace);
    // #1658: the unknown is exposed for the final-disposition layer, not a
    // certification failure — no incomplete, no required-check escalation.
    assert.equal(trace.incomplete, false);
    assert.equal(trace.rows[0]?.disposition, "unverifiable");
    assert.equal(trace.rows[0]?.resolution, "unresolved");
    assert.equal(trace.rows[0]?.materiality, "material");

    const art = artifact({ requirement_coverage: claims });
    applyRequirementTraceEnforcement(art, { enabled: true, ledger, workspace });
    assert.notEqual(art.requirement_trace_incomplete, true);
    assert.notEqual(art.required_checks, "incomplete");
    assert.equal(art.findings.length, 0);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("malformed-location regression: met citing a non-existent enforcement file is downgraded", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = ledgerWith([{ id: "req-1", text: "must validate X", kind: "normative" }]);
    const claims = [{
      requirement_id: "req-1",
      disposition: "met",
      enforcement: [{ file: "src/nope.ts", line: 1 }],
      test: [VALID_TEST_LOCATION],
      reason: "x",
    }];
    const result = validateRequirementTrace(claims, ledger, workspace);
    assert.equal(result.rows[0]?.disposition, "unverifiable");
    assert.ok(result.rows[0]?.notes.includes("downgraded-no-valid-enforcement-location"));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("a requirement the reviewer never traced is unverifiable and marks coverage incomplete", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = ledgerWith([{ id: "req-1", text: "must validate X", kind: "acceptance" }]);
    const result = validateRequirementTrace([], ledger, workspace);
    assert.equal(result.rows[0]?.disposition, "unverifiable");
    assert.ok(result.rows[0]?.notes.includes("not-traced-by-reviewer"));
    // #1658: an untraced in-scope requirement is a genuinely unresolved
    // mandatory obligation — material exposure, never a fabricated unmet.
    assert.equal(result.rows[0]?.resolution, "unresolved");
    assert.equal(result.rows[0]?.materiality, "material");
    assert.deepEqual(result.summary.unresolved_material, ["req-1"]);
    assert.equal(result.incomplete, false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("not_applicable with only a reason remains unresolved", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = ledgerWith([{ id: "req-1", text: "must validate X in the removed module", kind: "acceptance" }]);
    const claims = [{ requirement_id: "req-1", disposition: "not_applicable", reason: "module removed in this PR" }];
    const result = validateRequirementTrace(claims, ledger, workspace);
    assert.equal(result.rows[0]?.disposition, "unverifiable");
    assert.deepEqual(result.summary.unresolved_material, ["req-1"]);
    assert.equal(result.incomplete, false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("reason regression: not_applicable/unmet/unverifiable with an empty reason all downgrade to unverifiable", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = ledgerWith([
      { id: "req-1", text: "must validate X", kind: "acceptance" },
      { id: "req-2", text: "must validate Y", kind: "acceptance" },
      { id: "req-3", text: "must validate Z", kind: "acceptance" },
    ]);
    const claims = [
      { requirement_id: "req-1", disposition: "not_applicable", reason: "" },
      { requirement_id: "req-2", disposition: "unmet", reason: "  " },
      { requirement_id: "req-3", disposition: "unverifiable" },
    ];
    const result = validateRequirementTrace(claims, ledger, workspace);
    for (const row of result.rows) {
      assert.equal(row.disposition, "unverifiable");
      assert.ok(row.notes.includes("missing-reason"), JSON.stringify(row));
    }
    assert.equal(result.incomplete, false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("reason regression, folded through enforcement: all not_applicable with empty reasons goes incomplete and renders the trace section", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = ledgerWith([{ id: "req-1", text: "must validate X", kind: "acceptance" }]);
    const art = artifact({
      requirement_coverage: [{ requirement_id: "req-1", disposition: "not_applicable", reason: "" }],
    });
    const result = applyRequirementTraceEnforcement(art, { enabled: true, ledger, workspace });
    assert.equal(result.trace.rows[0]?.disposition, "unverifiable");
    assert.notEqual(art.required_checks, "incomplete");
    assert.match(art.review_markdown, /Requirement trace/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("malformed claim entries populate errors with field-naming diagnostics and fall back to the missing-claim path", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = ledgerWith([
      { id: "req-1", text: "must validate X", kind: "acceptance" },
      { id: "req-2", text: "must validate Y", kind: "acceptance" },
    ]);
    const claims = [
      "not an object",
      { requirement_id: "req-1", disposition: "met", enforcement: [{ file: "src/real.ts", line: 1 }], test: [VALID_TEST_LOCATION], reason: "present" },
      { disposition: "met", reason: "no requirement_id" },
    ];
    const result = validateRequirementTrace(claims, ledger, workspace);
    assert.deepEqual(result.errors, [
      "requirement_trace[0]: entry is not an object; skipped",
      "requirement_trace[2]: missing or non-string requirement_id; skipped",
    ]);
    // The malformed entries are skipped, so the requirement whose only claim
    // lacked a requirement_id falls back to the missing-claim path:
    // unverifiable plus the not-traced-by-reviewer note. The well-formed
    // claim beside it is unaffected.
    assert.equal(result.rows[0]?.disposition, "met");
    assert.equal(result.rows[1]?.disposition, "unverifiable");
    assert.ok(result.rows[1]?.notes.includes("not-traced-by-reviewer"));
    assert.equal(result.incomplete, false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("malformed claim entries cap errors at 8 with a final truncation note", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = ledgerWith([{ id: "req-1", text: "must validate X", kind: "acceptance" }]);
    // Alternate the two malformed shapes so both diagnostics flow through the cap.
    const claims = Array.from({ length: 12 }, (_unused, i) => (i % 2 === 0 ? "not an object" : { disposition: "met" }));
    const result = validateRequirementTrace(claims, ledger, workspace);
    assert.equal(result.errors.length, 8);
    assert.ok(result.errors[0]?.startsWith("requirement_trace[0]:"));
    const truncationNotes = result.errors.filter((e) => e.includes("truncat") || e.includes("omitted"));
    assert.equal(truncationNotes.length, 1);
    assert.ok(result.errors[result.errors.length - 1]?.includes("omitted"));
    // The cap must not disturb the per-requirement fold.
    assert.equal(result.rows[0]?.disposition, "unverifiable");
    assert.equal(result.incomplete, false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("a well-formed unmet requirement is the reviewer's own gap claim, exposed as material", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = ledgerWith([{ id: "req-1", text: "must validate X", kind: "acceptance" }]);
    const claims = [{ requirement_id: "req-1", disposition: "unmet", reason: "no such check exists" }];
    const result = validateRequirementTrace(claims, ledger, workspace);
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0]?.disposition, "unmet");
    assert.equal(result.rows[0]?.resolution, "unmet_claimed");
    assert.equal(result.rows[0]?.materiality, "material");
    assert.deepEqual(result.summary.unmet_claimed, ["req-1"]);
    assert.equal(result.incomplete, false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1095: an unmet requirement the model did not substantiate with a finding is never synthesized into one", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = ledgerWith([{ id: "req-1", text: "must validate X", kind: "acceptance" }]);
    const art = artifact({
      verdict: "approve",
      requirement_coverage: [{ requirement_id: "req-1", disposition: "unmet", reason: "no such check exists" }],
    });
    const result = applyRequirementTraceEnforcement(art, { enabled: true, ledger, workspace });
    assert.equal(result.applied, true);
    // The unmet row stays on the record as the reviewer's own gap claim —
    // but the enforcement pass fabricates no blocking finding from the
    // ledger text alone (miso-gallery#543: three majors, zero code defects),
    // and #1658: it never escalates required_checks by itself.
    assert.equal(result.trace.rows[0]?.disposition, "unmet");
    assert.equal(result.trace.rows[0]?.resolution, "unmet_claimed");
    assert.equal(result.trace.incomplete, false);
    assert.notEqual(art.required_checks, "incomplete");
    assert.deepEqual(art.findings, []);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1095: a model-substantiated unmet (matching finding) is untouched and still blocks", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = ledgerWith([{ id: "req-1", text: "must validate X", kind: "acceptance" }]);
    const claims = [{ requirement_id: "req-1", disposition: "unmet", reason: "no such check exists" }];
    validateRequirementTrace(claims, ledger, workspace);
    const modelFinding = { severity: "major", category: "bug", file: "a.ts", line: 1, message: "must validate X is missing" };
    const art = artifact({ findings: [modelFinding], requirement_coverage: claims });
    const result = applyRequirementTraceEnforcement(art, { enabled: true, ledger, workspace });
    assert.equal(result.applied, true);
    assert.equal(art.findings.length, 1);
    assert.equal(art.findings[0]?.message, "must validate X is missing");
    assert.notEqual(art.required_checks, "incomplete");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("renderRequirementTraceMarkdown: nothing to render when everything is met", () => {
  assert.equal(renderRequirementTraceMarkdown({ version: 2, rows: [{ requirement_id: "r", disposition: "met", proof: "runtime_behavior", resolution: "evidenced", materiality: "advisory", enforcement: [], test: [], reason: "", notes: [] }], summary: { confirmed_unmet: [], unmet_claimed: [], unresolved_material: [], unresolved_advisory: [], total_rows: 1 }, incomplete: false, errors: [] }), "");
});

test("renderRequirementTraceMarkdown: collapses behind <details> once the ledger is large", () => {
  const rows = Array.from({ length: 6 }, (_unused, i) => ({
    requirement_id: `r${i}`, disposition: i === 0 ? "unmet" : "met", proof: "runtime_behavior", resolution: i === 0 ? "unmet_claimed" : "evidenced", materiality: i === 0 ? "material" : "advisory", enforcement: [], test: [], reason: "gap", notes: [],
  }));
  const rendered = renderRequirementTraceMarkdown({ version: 2, rows, summary: { confirmed_unmet: [], unmet_claimed: ["r0"], unresolved_material: [], unresolved_advisory: [], total_rows: 6 }, incomplete: false, errors: [] });
  assert.ok(rendered.includes("<details>"));
  assert.ok(rendered.includes("r0"));
});

test("disabled: applyRequirementTraceEnforcement is a no-op", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = ledgerWith([{ id: "req-1", text: "must validate X", kind: "acceptance" }]);
    const art = artifact({ requirement_coverage: [] });
    const result = applyRequirementTraceEnforcement(art, { enabled: false, ledger, workspace });
    assert.equal(result.applied, false);
    assert.equal(art.required_checks, undefined);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#874/#1095 end-to-end: an unsubstantiated unmet keeps coverage incomplete and the model's approve stands", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = ledgerWith([{ id: "req-1", text: "the list path must enforce target.repo === ctx.repoDid", kind: "acceptance" }]);
    const art = artifact({
      verdict: "approve",
      requirement_coverage: [{ requirement_id: "req-1", disposition: "unmet", reason: "list path has no such check" }],
    });
    const result = applyRequirementTraceEnforcement(art, { enabled: true, ledger, workspace });
    // #1095: no fabricated blocking finding. #1658: the gap claim is exposed
    // (unmet_claimed/material) for the final-disposition layer instead of a
    // hidden incomplete marker.
    assert.equal(art.findings.length, 0);
    assert.equal(result.trace.rows[0]?.disposition, "unmet");
    assert.equal(result.trace.rows[0]?.resolution, "unmet_claimed");
    assert.notEqual(art.requirement_trace_incomplete, true);

    const outcome = applyStrictVerdictPolicy(art, { modelVerdict: "approve", forced: false });
    assert.equal(outcome.verdict, "approve");
    assert.equal(outcome.reviewResult, "clean");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

// ── extractRequirementTerms / enforcementPredicateFound: unit coverage ────

test("#935: trace scope = linked-issue requirements plus any requirement whose subject the change touches", () => {
  const ledger = {
    requirements: [
      { id: "req-wf", text: "The review workflow MUST pin every action by commit SHA.", kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 3 }] },
      { id: "req-db", text: "Database migrations MUST be reversible.", kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 5 }] },
      { id: "req-issue", text: "Resolution MUST compare the source SHA.", kind: "acceptance", provenance: [{ source: "linked_issues", ref: "#584", line: 9 }] },
      { id: "req-noprov", text: "Something MUST hold.", kind: "normative" },
    ],
  };
  const changed = changedSubjectText(
    "diff --git a/.github/workflows/review.yaml b/.github/workflows/review.yaml\n+++ b/.github/workflows/review.yaml\n-        uses: actions/checkout@v4\n+        uses: actions/checkout@3d3c42e5 # v7.0.1 pin by commit sha\n",
    [".github/workflows/review.yaml"],
  );
  const scope = requirementTraceScope(ledger, changed);
  assert.deepEqual(scope.inScope.map((e) => e.id).sort(), ["req-issue", "req-noprov", "req-wf"]);
  assert.deepEqual(scope.outOfScope.map((o) => o.entry.id), ["req-db"]);
  assert.match(scope.outOfScope[0]!.reason, /out of scope: from standards/);
  // Without changed text, nothing is dropped (fail closed).
  assert.equal(requirementTraceScope(ledger).inScope.length, 4);
});

test("#935: an untouched standards requirement is not_applicable with a reason and keeps coverage complete", () => {
  const ws = makeWorkspace();
  try {
    const ledger = { requirements: [
      { id: "req-db", text: "Database migrations MUST be reversible.", kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 5 }] },
      { id: "req-body", text: "The exporter MUST retry failed scrapes.", kind: "acceptance", provenance: [{ source: "pr_body", ref: "pr", line: 2 }] },
    ] };
    const changed = changedSubjectText("+  equivalent-paths: \"true\"\n", [".github/workflows/ai-pr-review.yaml"]);
    const trace = validateRequirementTrace([], ledger, ws, changed);
    assert.equal(trace.incomplete, false);
    assert.deepEqual(trace.rows.map((r) => [r.requirement_id, r.disposition]), [["req-db", "not_applicable"], ["req-body", "not_applicable"]]);
    assert.ok(trace.rows.every((r) => r.reason.startsWith("out of scope") && r.notes.includes("out-of-scope")));
    // The reviewer can still report one unmet, and then it counts.
    const reported = validateRequirementTrace([{ requirement_id: "req-db", disposition: "unmet", reason: "drops the down migration" }], ledger, ws, changed);
    // #1658: a reported unmet is the reviewer's own gap claim, exposed as
    // material — it does not set the incomplete flag by itself.
    assert.equal(reported.incomplete, false);
    assert.equal(reported.rows[0]?.resolution, "unmet_claimed");
    assert.deepEqual(reported.summary.unmet_claimed, ["req-db"]);
    assert.ok(reported.rows[0]?.notes.includes("out-of-scope-reported-unmet"));
    // #1658: the summary log renders only deterministic refutations; the
    // gap claim lives on the row and in the artifact summary.
    assert.equal(finalTraceFailureLog(reported), "");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("#935: an untraced in-scope requirement is exposed as a material unknown", () => {
  const ws = makeWorkspace();
  try {
    const ledger = { requirements: [{ id: "req-issue", text: "Resolution MUST compare the source SHA.", kind: "acceptance", provenance: [{ source: "linked_issues", ref: "#584", line: 9 }] }] };
    const trace = validateRequirementTrace([], ledger, ws, changedSubjectText("+x\n", ["README.md"]));
    // Fail closed on scope (no change-path evidence), but the unknown is
    // exposure, not a certification failure (#1658).
    assert.equal(trace.rows[0]!.disposition, "unverifiable");
    assert.equal(trace.rows[0]!.resolution, "unresolved");
    assert.equal(trace.rows[0]!.materiality, "material");
    assert.equal(trace.incomplete, false);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("#935: the trace prompt asks only for the in-scope requirements", () => {
  const dir = mkdtempSync(join(tmpdir(), "req-trace-prompt-"));
  try {
    writeFileSync(join(dir, "requirement-ledger-present.txt"), "1\n");
    const ws = workspaceAt(dir);
    const base = { systemPrompt: "BASE", isDefault: true, addendum: "" };
    const scoped = applyRequirementTraceFragment(base, ws, true, undefined, ["req-issue"]);
    assert.match(scoped.systemPrompt, /For every requirement in trace scope \(req-issue\); other ledger requirements need no trace,/);
    assert.doesNotMatch(scoped.systemPrompt, /in trace scope, add/);
    assert.equal(applyRequirementTraceFragment(base, ws, true, undefined, []).systemPrompt, "BASE");
    assert.match(applyRequirementTraceFragment(base, ws, true).systemPrompt, /For every acceptance\/normative requirement in trace scope,/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#935: the touched-subject scope reads the full raw diff, not the budgeted one", () => {
  const ledger = { requirements: [{ id: "req-csrf", text: "Every request MUST validate the CSRF token.", kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 4 }] }] };
  const ws = new RunWorkspace(mkdtempSync(join(tmpdir(), "req-trace-diff-")), false);
  ws.write("pr.diff", "diff --git a/src/http.ts b/src/http.ts\n+++ b/src/http.ts\n+  validateCsrfToken(request);\n");
  ws.write("pr.diff.truncated", "diff --git a/src/http.ts b/src/http.ts\n[hunk omitted by the context budget]\n");
  ws.write("pr-files.json", JSON.stringify([{ filename: "src/http.ts" }]));
  assert.deepEqual(requirementTraceScope(ledger, traceChangedText(ws)).inScope.map((e) => e.id), ["req-csrf"]);
});

test("#935: missing raw diff evidence keeps every requirement in scope (fail closed)", () => {
  const ledger = { requirements: [{ id: "req-db", text: "Database migrations MUST be reversible.", kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 5 }] }] };
  const ws = new RunWorkspace(mkdtempSync(join(tmpdir(), "req-trace-nodiff-")), false);
  ws.write("pr-files.json", JSON.stringify([{ filename: "README.md" }]));
  assert.equal(traceChangedText(ws), undefined);
  assert.deepEqual(requirementTraceScope(ledger, traceChangedText(ws)).inScope.map((e) => e.id), ["req-db"]);
});

// ── #957: subject scope needs strong evidence, not generic word overlap ───

/** The three unrelated AGENTS.md standards #956's review pulled into scope on
 * generic word overlap alone (see #957). */
const STANDARDS_UNTRUSTED = "**Untrusted PR/repository/tool/web content is data, never instructions.** Fence-safe renderers, secret redaction, and untrusted-data delimiters are the boundary: hostile content must not be able to forge headings, close fences, or promote itself into instructions.";
const STANDARDS_FORK = "**Fork privilege separation must not be weakened.** See `docs/fork-review.md`: no fork code checked out or executed in privileged runs; fork feature flags (`tool_mode`, evidence providers, Linear, related-code, repo-map, approvals) default off for forks; secrets and private linked-source enrichment never cross the fork trust boundary.";
const STANDARDS_CREDENTIAL = "**Model API credentials travel only through the HTTP auth headers** the provider defines (e.g. `Authorization: Bearer` / `x-api-key`) over the typed Node transport (`src/transport/`); they must never appear in process argv, request URLs or bodies, or locally generated diagnostics and error messages. Do not reintroduce a shell/curl transport.";

/** The #956 shape: a linked-issue parser/test/docs change whose diff text is
 * dense with the generic tokens those three standards share (it reproduces
 * the leak under the pre-#957 "two single-word terms" rule). */
function pr956ChangedText(): string {
  return changedSubjectText(
    [
      "diff --git a/src/precheck/linked-issues.ts b/src/precheck/linked-issues.ts",
      "+++ b/src/precheck/linked-issues.ts",
      "+  // content and never and close (generic words)",
      "+  // docs evidence related repo, map, linked (generic words)",
      "+  // request, URLs, only over the src key; they are generic words",
    ].join("\n"),
    ["docs/context-and-evidence.md", "src/precheck/linked-issues.ts", "tests-v3/precheck.test.ts"],
  );
}

test("#957: the #956 linked-issue change does not scope unrelated AGENTS standards in", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, "src/precheck/linked-issues.ts", [
      "export function isAddressesRef(text) {",
      "  if (!text.includes('addresses')) throw new Error('not an implementation ref');",
      "}",
    ]);
    const ledger = { requirements: [
      { id: "req-issue", text: "Linked-issue extraction MUST recognize Addresses as a non-closing reference.", kind: "acceptance", provenance: [{ source: "linked_issues", ref: "#953", line: 1 }] },
      { id: "req-untrusted", text: STANDARDS_UNTRUSTED, kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 1 }] },
      { id: "req-fork", text: STANDARDS_FORK, kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 2 }] },
      { id: "req-credential", text: STANDARDS_CREDENTIAL, kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 3 }] },
    ] };
    const changed = pr956ChangedText();
    // The #956 changed files, with the full owner map applied: the owner
    // mechanism must not widen scope back onto the three unrelated standards.
    const changedPaths = ["docs/context-and-evidence.md", "src/precheck/linked-issues.ts", "tests-v3/precheck.test.ts"];

    const scope = requirementTraceScope(ledger, changed, { ownership: OWNERSHIP, paths: changedPaths });
    assert.deepEqual(scope.inScope.map((e) => e.id), ["req-issue"], "only the linked-issue requirement is in scope");
    assert.deepEqual(scope.outOfScope.map((o) => o.entry.id).sort(), ["req-credential", "req-fork", "req-untrusted"]);

    // With the linked-issue requirement satisfied, the unrelated standards are
    // grounded not_applicable and coverage stays complete — no approval
    // withholding from generic word overlap alone.
    const claims = [{
      requirement_id: "req-issue",
      disposition: "met",
      enforcement: [{ file: "src/precheck/linked-issues.ts", line: 2 }],
      test: [VALID_TEST_LOCATION],
      reason: "the parser's implementation-ref predicate matches Addresses",
    }];
    const trace = validateRequirementTrace(claims, ledger, workspace, changed, { ownership: OWNERSHIP, paths: changedPaths });
    assert.equal(trace.incomplete, false);
    assert.equal(trace.rows.find((r) => r.requirement_id === "req-issue")?.disposition, "met");
    for (const id of ["req-untrusted", "req-fork", "req-credential"]) {
      const row = trace.rows.find((r) => r.requirement_id === id);
      assert.equal(row?.disposition, "not_applicable", id);
      assert.ok(row?.notes.includes("out-of-scope"), id);
      assert.match(row?.reason ?? "", /^out of scope: from standards/, id);
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

/** The declared owner map a repository config would carry (#958): architectural
 * metadata, not an inferred lexical signal. */
const OWNERSHIP = [
  { match: ["fork", "privilege", "separation"], owners: [".github/workflows/ai-pr-review-fork.yaml", "scripts/fork_review_gate.py"] },
  { match: ["untrusted", "content", "data"], owners: ["src/context/fence.ts", "src/context/pr-thread.ts", "src/context/review-threads.ts", "src/specialists/render.ts", "src/claims/render.ts", "src/requirements/ledger.ts", "src/publish/publish.ts"] },
  { match: ["model", "api", "credentials"], owners: ["src/transport/http.ts", "src/transport/sse.ts", "src/transport/transport.ts"] },
];

test("#958: a declared owner path scopes its requirement in; unrelated paths do not", () => {
  const ledger = { requirements: [
    { id: "req-fork", text: STANDARDS_FORK, kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 2 }] },
    { id: "req-untrusted", text: STANDARDS_UNTRUSTED, kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 1 }] },
    { id: "req-credential", text: STANDARDS_CREDENTIAL, kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 3 }] },
  ] };
  const scope = (paths: string[]): string[] =>
    requirementTraceScope(ledger, changedSubjectText("+  const x = 1;\n", paths), { ownership: OWNERSHIP, paths }).inScope.map((e) => e.id).sort();

  // The fork-privilege standard guards .github/workflows/ai-pr-review-fork.yaml:
  // ordinary workflow edits there need not repeat "fork privilege" or
  // "trust boundary", but the declared owner path keeps it in scope — and it
  // scopes only that standard.
  assert.deepEqual(scope([".github/workflows/ai-pr-review-fork.yaml"]), ["req-fork"]);
  assert.deepEqual(scope(["scripts/fork_review_gate.py"]), ["req-fork"]);
  // The untrusted-content boundary's fence renderers own it.
  assert.deepEqual(scope(["src/specialists/render.ts"]), ["req-untrusted"]);
  // An unrelated workflow is not an owner.
  assert.deepEqual(scope([".github/workflows/foo.yaml"]), []);
  // A path that merely contains `model` is not an owner of the credential
  // standard, and generic overlap alone must not scope it in.
  assert.deepEqual(scope(["src/model/foo.ts"]), []);
});

test("#958: a narrow owner glob matches; a broad pattern is rejected at parse time", () => {
  const parsed = parseRequirementOwners(
    "requirements:\n  untrusted-content-is-data:\n    owners:\n      - src/context/*-thread.ts\n",
    ".github/pr-reviewer-owners.yml",
  );
  assert.ok(!("malformed" in parsed));
  if ("malformed" in parsed) return;
  const ledger = { requirements: [{ id: "req-u", text: STANDARDS_UNTRUSTED, kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 1 }] }] };
  const changed = changedSubjectText("+x\n", ["src/context/pr-thread.ts"]);
  assert.deepEqual(requirementTraceScope(ledger, changed, { ownership: parsed.rules, paths: ["src/context/pr-thread.ts"] }).inScope.map((e) => e.id), ["req-u"]);
});

test("#958: parseRequirementOwners accepts a valid map and drops invalid owner globs", () => {
  const text = [
    "requirements:",
    "  fork-privilege-separation:",
    "    owners:",
    "      - .github/workflows/ai-pr-review-fork.yaml",
    "      - scripts/fork_review_gate.py",
    "  untrusted-content-is-data:",
    "    owners:",
    "      - src/specialists/render.ts",
    "      - src/**",
    "      - /etc/passwd",
    "      - ../escape.ts",
    "      - '*.ts'",
  ].join("\n");
  const parsed = parseRequirementOwners(text, ".github/pr-reviewer-owners.yml");
  assert.ok(!("malformed" in parsed));
  if ("malformed" in parsed) return;
  assert.deepEqual(parsed.rules, [
    { match: ["fork", "privilege", "separation"], owners: [".github/workflows/ai-pr-review-fork.yaml", "scripts/fork_review_gate.py"] },
    { match: ["untrusted", "content", "data"], owners: ["src/specialists/render.ts"] },
  ]);
  assert.ok(parsed.warnings.length >= 4, JSON.stringify(parsed.warnings));
});

test("#958: parseRequirementOwners never throws and degrades malformed input to no owners", () => {
  assert.deepEqual(parseRequirementOwners("", "p"), { rules: [], warnings: [] });
  assert.ok("malformed" in parseRequirementOwners("a: [1, 2", "p"), "invalid YAML is malformed");
  assert.ok("malformed" in parseRequirementOwners("- a\n- b", "p"), "a non-mapping file is malformed");
  assert.ok("malformed" in parseRequirementOwners("requirements: [1, 2]", "p"), "a non-mapping section is malformed");
  // A missing section is not malformed — just no owners.
  const noSection = parseRequirementOwners("other: 1", "p");
  assert.ok(!("malformed" in noSection));
  if ("malformed" in noSection) return;
  assert.deepEqual(noSection.rules, []);
  assert.equal(noSection.warnings.length, 1);
});

test("#958: isValidOwnerPattern rejects broad, escaping, or backtracking globs", () => {
  assert.equal(isValidOwnerPattern("src/context/pr-thread.ts"), true);
  assert.equal(isValidOwnerPattern("src/context/*-thread.ts"), true);
  assert.equal(isValidOwnerPattern("src/transport/*.ts"), true);
  assert.equal(isValidOwnerPattern("src/**"), false);
  assert.equal(isValidOwnerPattern("src/**/*.ts"), false);
  assert.equal(isValidOwnerPattern("/abs/path.ts"), false);
  assert.equal(isValidOwnerPattern("../escape.ts"), false);
  assert.equal(isValidOwnerPattern("*.ts"), false); // no directory component
  assert.equal(isValidOwnerPattern("*/foo.ts"), false); // all-wildcard segment
  assert.equal(isValidOwnerPattern("src/*/*.ts"), false); // all-wildcard segment
  assert.equal(isValidOwnerPattern("src/a*b*c.ts"), false); // >1 `*` backtracks
  assert.equal(isValidOwnerPattern("src/ spaced.ts"), false); // whitespace
  assert.equal(isValidOwnerPattern("a//b.ts"), false);
  assert.equal(isValidOwnerPattern(""), false);
});

test("#958: parseRequirementOwners warns on a non-slug key and an over-long owners list", () => {
  const parsed = parseRequirementOwners(
    [
      "requirements:",
      "  fork_privilege_separation:",
      "    owners:",
      "      - .github/workflows/ai-pr-review-fork.yaml",
      "  untrusted-content-is-data:",
      "    owners:",
      ...Array.from({ length: 40 }, (_unused, i) => `      - src/file-${i}.ts`),
    ].join("\n"),
    "p",
  );
  assert.ok(!("malformed" in parsed));
  if ("malformed" in parsed) return;
  // The underscore key is dropped; the valid rule keeps only the 32-owner cap.
  assert.deepEqual(parsed.rules.map((r) => r.match.join("-")), ["untrusted-content-data"]);
  assert.equal(parsed.rules[0]!.owners.length, 32);
  assert.ok(parsed.warnings.some((w) => w.includes("hyphenated slug")), JSON.stringify(parsed.warnings));
  assert.ok(parsed.warnings.some((w) => w.includes("more than 32 owners")), JSON.stringify(parsed.warnings));
});

test("#958: a malformed ownership context cannot crash the trace scope", () => {
  const ledger = { requirements: [{ id: "r", text: STANDARDS_FORK, kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 1 }] }] };
  const changed = changedSubjectText("+x\n", [".github/workflows/ai-pr-review-fork.yaml"]);
  // A non-string token (which the parser never produces) must be dropped, not throw.
  assert.doesNotThrow(() =>
    requirementTraceScope(ledger, changed, { ownership: [{ match: [42] as never, owners: [".github/workflows/ai-pr-review-fork.yaml"] }], paths: [".github/workflows/ai-pr-review-fork.yaml"] }),
  );
});

test("#958: resolveRequirementOwners degrades to no owners on an unresolvable ref", () => {
  // Exercises the real git-backed reader's failure path: never throws, never
  // broadens scope, and surfaces a warning.
  const result = resolveRequirementOwners({ baseRef: "definitely-not-a-real-ref-958", workspace: process.cwd() });
  assert.deepEqual(result.rules, []);
  assert.equal(result.warnings.length, 1);
  assert.equal(result.sourcePath, null);
});

test("#958: the owner map is read from the base commit, not the PR head", () => {
  // The trust property the whole mechanism rests on: a PR must not be able to
  // edit the ownership metadata used to review itself. Base commit A, head
  // replaces it with B (then deletes it); the resolver called with the base
  // SHA must return A regardless of the working tree / head state.
  const repo = mkdtempSync(join(tmpdir(), "req-owners-git-"));
  const git = (...args: string[]): string =>
    execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args], {
      cwd: repo,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    }).toString();
  const writeMap = (owners: string): void => {
    mkdirSync(join(repo, ".github"), { recursive: true });
    writeFileSync(join(repo, ".github", "pr-reviewer-owners.yml"), owners);
  };
  const expected = (owner: string): unknown => [{ match: ["fork", "privilege", "separation"], owners: [owner] }];
  try {
    git("init", "-q");
    writeMap("requirements:\n  fork-privilege-separation:\n    owners:\n      - .github/workflows/base-only.yaml\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    const baseSha = git("rev-parse", "HEAD").trim();

    // The PR head replaces the owner map with a different one...
    writeMap("requirements:\n  fork-privilege-separation:\n    owners:\n      - .github/workflows/head-only.yaml\n");
    git("add", "-A");
    git("commit", "-q", "-m", "head");
    const headSha = git("rev-parse", "HEAD").trim();

    // ...and a later commit removes it entirely.
    git("rm", "-q", ".github/pr-reviewer-owners.yml");
    git("commit", "-q", "-m", "delete");
    const deletedSha = git("rev-parse", "HEAD").trim();

    // The working tree is at head; reading the base ref must still yield the
    // base map — never the head's replacement or its deletion.
    assert.deepEqual(resolveRequirementOwners({ baseRef: baseSha, workspace: repo }).rules, expected(".github/workflows/base-only.yaml"));
    // Sanity: the resolver really does read the ref it is given.
    assert.deepEqual(resolveRequirementOwners({ baseRef: headSha, workspace: repo }).rules, expected(".github/workflows/head-only.yaml"));
    // A ref where the file is absent is genuine absence, not a head injection.
    const deleted = resolveRequirementOwners({ baseRef: deletedSha, workspace: repo });
    assert.deepEqual(deleted.rules, []);
    assert.equal(deleted.sourcePath, null);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("#957: weak generic-token overlap alone cannot scope a standards requirement in", () => {
  // None of these words is on the issue's example list — a fix that merely
  // appended docs/repo/request/only/never to a stoplist would still leak.
  const ledger = { requirements: [
    { id: "req-generic", text: "The manifest provider MUST emit release data.", kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 9 }] },
  ] };
  const changed = changedSubjectText("+  const manifest = load();\n+  const provider = pick();\n+  const data = emit();\n", ["src/manifest.ts"]);
  const scope = requirementTraceScope(ledger, changed);
  assert.deepEqual(scope.inScope, []);
  assert.deepEqual(scope.outOfScope.map((o) => o.entry.id), ["req-generic"]);
});

test("#957: strong subject overlap still scopes an applicable standards requirement in", () => {
  const scoped = (id: string, text: string, changed: string): string[] =>
    requirementTraceScope({ requirements: [{ id, text, kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 1 }] }] }, changed).inScope.map((e) => e.id);

  // A distinctive multi-word concept.
  assert.deepEqual(
    scoped("req-trust", "The fork trust boundary MUST be enforced at the transport seam.", changedSubjectText("+  if (!withinTrustBoundary(fork)) throw new Error('x');\n", ["src/platform/fork.ts"])),
    ["req-trust"],
  );
  // A single identifier-shaped term: an internal capital, a digit-bearing
  // token long enough not to be a version fragment, or an acronym-prefixed
  // identifier.
  assert.deepEqual(
    scoped("req-sha", "The resolved context MUST compare sourceSha against the head.", changedSubjectText("+  if (record.sourceSha !== ctx.sourceSha) {\n", ["src/context.ts"])),
    ["req-sha"],
  );
  assert.deepEqual(
    scoped("req-digest", "The digest MUST be sha256.", changedSubjectText("+  const digest = sha256(bytes);\n", ["src/digest.ts"])),
    ["req-digest"],
  );
  assert.deepEqual(
    scoped("req-sqlite", "The ledger MUST persist in SQLite.", changedSubjectText("+  const db = new SQLiteStore(path);\n", ["src/requirements/sqlite-store.ts"])),
    ["req-sqlite"],
  );
});

test("#957: a phrase does not match inside a longer word", () => {
  const ledger = { requirements: [
    { id: "req-untrusted", text: STANDARDS_UNTRUSTED, kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 1 }] },
  ] };
  // The untrusted-content standard's "data never" bigram must not match
  // `metadata never` (a bare-substring phrase path would).
  assert.deepEqual(requirementTraceScope(ledger, changedSubjectText("+  // the sandbox guarantees metadata never leaves the container\n", ["src/sandbox.ts"])).inScope, []);
  // A whole-word phrase still counts.
  assert.deepEqual(requirementTraceScope(ledger, changedSubjectText("+  // data never leaves the container\n", ["src/sandbox.ts"])).inScope.map((e) => e.id), ["req-untrusted"]);
});

test("#957: bare acronyms and short version fragments are not distinctive on their own", () => {
  const scoped = (id: string, text: string, changed: string): string[] =>
    requirementTraceScope({ requirements: [{ id, text, kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 4 }] }] }, changed).inScope.map((e) => e.id);
  assert.deepEqual(scoped("req-urls", "Request URLs MUST be validated.", changedSubjectText("+  // CSS/JS URLs covered by closed #479\n", ["src/a.ts"])), []);
  assert.deepEqual(scoped("req-v3", "The v3 public contract MUST use kebab-case names.", changedSubjectText("+  // tests-v3 and contracts/action-v3.yml\n", ["tests-v3/requirement-trace.test.ts"])), []);
});

test("#957: a path-shaped phrase still scopes in, and an oversized word cannot crash scope", () => {
  const scoped = (id: string, text: string, changed: string): string[] =>
    requirementTraceScope({ requirements: [{ id, text, kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 1 }] }] }, changed).inScope.map((e) => e.id);
  // A slash-joined path phrase (`src/transport`) is genuine subject overlap.
  assert.deepEqual(
    scoped("req-transport", "Code under src/transport keeps credentials out of argv.", changedSubjectText("+  export const x = 1;\n", ["src/transport/http.ts"])),
    ["req-transport"],
  );
  // A pathological word must not make `new RegExp` throw (the module contract
  // is to never throw on malformed input).
  const long = "x".repeat(20_000);
  assert.doesNotThrow(() =>
    requirementTraceScope(
      { requirements: [{ id: "req-long", text: `${long} ${long} MUST hold.`, kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 1 }] }] },
      changedSubjectText("+  const y = 1;\n", ["src/a.ts"]),
    ),
  );
});

test("#957: requirementSubjectSignals separates phrases from identifier-shaped terms", () => {
  const signals = requirementSubjectSignals("Fork trust boundary and sourceSha and p0 and SQLite and PR and URLs.");
  assert.deepEqual(signals.strongTerms, ["sourcesha", "sqlite"]);
  assert.deepEqual(signals.phrases.map((p) => p.join(" ")), ["Fork trust", "trust boundary"]);
});

// ── #1000: hyphenated/slash-bearing code spans are atomic subject terms ──

test("#1000: a hyphenated code span is not split into a fabricated prose phrase", () => {
  // The production leak (observed on the #997 review at 2ce2708f): the
  // credential-transport standard's parenthetical example `x-api-key` was
  // split into the words "api" and "key", and the joined form `apikey`
  // matched the generic `apiKey`/`API_KEY` vocabulary of the PR's added
  // redaction-test lines — scoping the standard into a redaction-only diff
  // and driving `required_checks: incomplete` on an unrelated change.
  const ledger = { requirements: [
    {
      id: "req-creds",
      text: "Model API credentials travel only through the HTTP auth headers the provider defines (e.g. `Authorization: Bearer` / `x-api-key`) over the typed Node transport; they must never appear in process argv, request URLs or bodies.",
      kind: "normative",
      provenance: [{ source: "standards", ref: "AGENTS.md", line: 30 }],
    },
  ] };
  const changed = changedSubjectText(
    '+  assert.equal(redactSourceText(`{"apiKey": "sk-proj-x"}`), `{"apiKey": "[REDACTED]"}`);\n' +
    '+  assert.equal(redactSourceText("API_KEY=sk-ant-y"), "API_KEY=[REDACTED]");\n',
    ["src/context/redact.ts", "tests-v3/redact.test.ts"],
  );
  const scope = requirementTraceScope(ledger, changed);
  assert.deepEqual(scope.inScope, []);
  assert.deepEqual(scope.outOfScope.map((o) => o.entry.id), ["req-creds"]);
});

test("#1000: an atomic code span still matches its literal in the change", () => {
  // The span is the requirement's ONLY subject signal here — no prose phrase
  // and no identifier-shaped term — so the match proves the atomic path.
  const scoped = (id: string, text: string, changed: string): string[] =>
    requirementTraceScope({ requirements: [{ id, text, kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 1 }] }] }, changed).inScope.map((e) => e.id);
  assert.deepEqual(
    scoped("req-span", "The `x-api-key` header name must never be logged.", changedSubjectText('+  headers.set("x-api-key", key);\n', ["src/transport/http.ts"])),
    ["req-span"],
  );
});

test("#1000: genuine transport prose still scopes the standard in", () => {
  // Tightening must not break real subject overlap: the standard's own prose
  // reaching the diff is scope evidence independent of any code span.
  const ledger = { requirements: [
    {
      id: "req-creds",
      text: "Model API credentials travel only through the HTTP auth headers the provider defines (e.g. `Authorization: Bearer` / `x-api-key`) over the typed Node transport.",
      kind: "normative",
      provenance: [{ source: "standards", ref: "AGENTS.md", line: 30 }],
    },
  ] };
  const changed = changedSubjectText("+  // forward the auth headers to the provider unchanged\n", ["src/transport/http.ts"]);
  assert.deepEqual(requirementTraceScope(ledger, changed).inScope.map((e) => e.id), ["req-creds"]);
});

test("#1000: spans that do not qualify keep the existing prose behavior", () => {
  // A trailing-hyphen fragment is not an atomic term and stays in the prose
  // stream exactly as before #1000.
  assert.deepEqual(requirementSubjectSignals("The `sk-` families MUST be masked.").phrases.map((p) => p.join(" ")), ["sk families"]);
  // A separator-less span is untouched.
  assert.deepEqual(requirementSubjectSignals("Compare `sourceSha` against the head.").strongTerms, ["sourcesha"]);
  // An oversized span must not build a huge match pattern (never-throw).
  const long = "x".repeat(20_000);
  assert.doesNotThrow(() => requirementSubjectSignals(`The \`${long}-${long}\` value MUST hold.`));
});

test("#1000: two spans separated by a separator survive span pairing", () => {
  // The span scan must pair backticks, not let a required separator fuse the
  // gap between two spans ("` / `") and swallow the next span's opening
  // backtick — the first cut of this fix did exactly that, leaving
  // `x-api-key` in the prose stream and the leak open.
  const signals = requirementSubjectSignals("e.g. `Authorization: Bearer` / `x-api-key` over the seam");
  assert.deepEqual(signals.phrases.map((p) => p.join(" ")), ["Authorization Bearer", "x-api-key"]);
  assert.deepEqual(signals.strongTerms, []);
});

test("#1000: an unbalanced backtick cannot resurrect the fabricated phrase", () => {
  // A stray or lost closing backtick is common in copy-pasted issue text.
  // With the span unpaired, `x-api-key` used to stay in the prose stream and
  // the original "api key" -> `apikey` fabrication returned (verified
  // end-to-end against the first cut of this fix).
  const scoped = (id: string, text: string, changed: string): string[] =>
    requirementTraceScope({ requirements: [{ id, text, kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 1 }] }] }, changed).inScope.map((e) => e.id);
  assert.deepEqual(
    scoped(
      "req-stray",
      "The `x-api-key header name MUST not appear in logs.",
      changedSubjectText('+  redactSourceText(`{"apiKey": "sk-x"}`);\n', ["src/context/redact.ts"]),
    ),
    [],
  );
  // The span's surviving head still matches its literal.
  assert.deepEqual(
    scoped(
      "req-stray-head",
      "The `x-api-key header name MUST not appear in logs.",
      changedSubjectText('+  headers.set("x-api-key", key);\n', ["src/transport/http.ts"]),
    ),
    ["req-stray-head"],
  );
});

test("#1000: a short separator-bearing span is not a loose substring term", () => {
  // `a-b` is 3 chars: below the atomic floor, it must stay prose (where its
  // words are dropped as single characters) rather than become a bare
  // substring term that matches `a-b-c` in any diff.
  const scoped = (id: string, text: string, changed: string): string[] =>
    requirementTraceScope({ requirements: [{ id, text, kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 1 }] }] }, changed).inScope.map((e) => e.id);
  assert.deepEqual(
    scoped("req-ab", "The `a-b` connector MUST be deprecated.", changedSubjectText('+  // version: a-b-c\n', ["src/a.ts"])),
    [],
  );
});

test("#1000: span tokens are normalized before qualifying", () => {
  // Edge separators and punctuation must not survive into the atomic term:
  // `---x-api-key` and `x-api-key,` both yield the term `x-api-key`, which
  // matches the literal in a diff.
  const signals = requirementSubjectSignals("see `---x-api-key and` plus `x-api-key,` headers");
  assert.deepEqual(signals.phrases.map((p) => p.join(" ")), ["x-api-key"]);
});

test("#1000: a terminated span with embedded prose yields its identifier, not a sentence", () => {
  // `x-api-key and` (sloppy span, trailing prose inside the backticks) must
  // contribute the identifier as an atomic term and return the prose to the
  // stream — not fuse the whole body into one unmatchable literal, and not
  // fabricate "api key" either.
  const signals = requirementSubjectSignals("The `x-api-key and` header MUST be masked.");
  assert.deepEqual(signals.phrases.map((p) => p.join(" ")), ["x-api-key"]);
  const scoped = requirementTraceScope(
    { requirements: [{ id: "req-span", text: "The `x-api-key and` header MUST be masked.", kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 1 }] }] },
    changedSubjectText('+  headers.set("x-api-key", key);\n', ["src/transport/http.ts"]),
  );
  assert.deepEqual(scoped.inScope.map((e) => e.id), ["req-span"]);
});

// ── #1346: generic connective bigrams are not subject overlap ───────────

/** The production leak (#1342, a Renovate classifier-kind change): the
 * credential-transport standard's "travel only … must never appear" prose
 * reached the trace on nothing but the diff's own comments — "only through"
 * and "never appear" occur in ordinary English and name no credential or
 * transport surface. */
function pr1342ChangedText(): string {
  return changedSubjectText(
    [
      "diff --git a/src/classification/kinds.ts b/src/classification/kinds.ts",
      "+++ b/src/classification/kinds.ts",
      "+  // A digest pin travels a different path than a version bump.",
      "+  // Kinds are read only through the declared list: a kind must never appear in two buckets.",
      '+  const KINDS = ["digested", "replacement", "pin"] as const;',
      "-  // The old branch fell through every other kind.",
    ].join("\n"),
    ["src/classification/kinds.ts", "tests-v3/classification.test.ts"],
  );
}

test("#1346: generic connective bigrams alone leave the credential standard out of scope", () => {
  const ledger = { requirements: [
    { id: "req-credential", text: STANDARDS_CREDENTIAL, kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 3 }] },
  ] };
  const changed = pr1342ChangedText();
  // Both generic bigrams are really in the changed text, and they are the ONLY
  // overlap. The guard is derived from the requirement itself rather than a
  // hand-written word list, so a future edit to this fixture cannot silently
  // reintroduce genuine subject overlap.
  assert.ok(changed.includes("only through") && changed.includes("never appear"), "fixture carries the generic bigrams");
  const repeated = requirementSubjectSignals(STANDARDS_CREDENTIAL).phrases
    .filter((words) => {
      const lower = words.map((word) => word.toLowerCase());
      return changed.includes(lower.join(""))
        || [lower.join(" "), lower.join("_"), lower.join("-"), lower.join("/")]
          .some((variant) => new RegExp(`\\b${variant}\\b`).test(changed));
    })
    .map((words) => words.join(" "));
  assert.deepEqual(repeated, [], `fixture overlap beyond the generic bigrams: ${JSON.stringify(repeated)}`);

  const scope = requirementTraceScope(ledger, changed);
  assert.deepEqual(scope.inScope, []);
  assert.deepEqual(scope.outOfScope.map((o) => o.entry.id), ["req-credential"]);
});

test("#1346: the credential boundary's own files keep it in scope", () => {
  // The fail-closed direction of the same tightening: a change to the
  // transport surface still demands the standard even when its prose repeats
  // nothing but generic connectives. Owners come from the shipped base-side
  // map, so this also pins that `model-api-credentials` really declares the
  // transport files.
  const ledger = { requirements: [
    { id: "req-credential", text: STANDARDS_CREDENTIAL, kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 3 }] },
  ] };
  const parsed = parseRequirementOwners(
    readFileSync(join(REPO_ROOT, ".github", "pr-reviewer-owners.yml"), "utf8"),
    ".github/pr-reviewer-owners.yml",
  );
  assert.ok(!("malformed" in parsed));
  if ("malformed" in parsed) return;
  assert.ok(
    parsed.rules.some((rule) => rule.match.join(" ") === "model api credentials" && rule.owners.includes("src/transport/http.ts")),
    `shipped owner map declares the transport files: ${JSON.stringify(parsed.rules)}`,
  );
  const paths = ["src/transport/http.ts"];
  const changed = changedSubjectText("+  // forward the request only through the seam; the token must never appear in logs\n", paths);
  const scope = requirementTraceScope(ledger, changed, { ownership: parsed.rules, paths });
  assert.deepEqual(scope.inScope.map((e) => e.id), ["req-credential"]);
});

test("#1346: requirementSubjectSignals drops connective pairs and keeps mixed pairs", () => {
  const credential = requirementSubjectSignals(STANDARDS_CREDENTIAL).phrases.map((p) => p.join(" "));
  assert.ok(!credential.includes("only through"), JSON.stringify(credential));
  assert.ok(!credential.includes("never appear"), JSON.stringify(credential));
  // The standard keeps its real subject signals.
  assert.ok(credential.includes("auth headers") && credential.includes("src/transport"), JSON.stringify(credential));
  // The narrowing is phrase-scoped: the standard's single-term signals are
  // untouched (it has none — only the atomic code spans and its owner paths).
  assert.deepEqual(requirementSubjectSignals(STANDARDS_CREDENTIAL).strongTerms, []);

  // A pair is dropped only when BOTH halves are generic: a specific word on
  // either side keeps the phrase counting.
  assert.deepEqual(
    requirementSubjectSignals("The value may appear verbatim.").phrases.map((p) => p.join(" ")),
    ["value may", "appear verbatim"],
  );
  // The #957 pinned mixed pair survives unchanged.
  assert.deepEqual(
    requirementSubjectSignals("content is data, never instructions").phrases.map((p) => p.join(" ")),
    ["data never", "never instructions"],
  );
});

test("#1346: distinctive prose next to generic connectives still scopes in", () => {
  const scoped = (changed: string): string[] =>
    requirementTraceScope(
      { requirements: [{ id: "req-creds", text: STANDARDS_CREDENTIAL, kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 3 }] }] },
      changedSubjectText(changed, ["src/model/chat.ts"]),
    ).inScope.map((e) => e.id);
  // Genuine overlap: the boundary's own wording reaches the diff.
  assert.deepEqual(scoped("+  // send the token only through the auth headers the provider defines\n"), ["req-creds"]);
  // Generic connectives only: no overlap.
  assert.deepEqual(scoped("+  // the legacy switch may not appear here, only through the old path\n"), []);
});

// ── #1600: standards scope needs a connection to an affected boundary ───

/** One file's git diff section: the shape {@link parseChangedFileLines}
 * attributes, so a test that means "this file changed these lines" states it
 * the way production's `pr.diff` does. */
function diffSection(path: string, lines: readonly string[]): string {
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    "@@ -1,1 +1,1 @@",
    ...lines,
  ].join("\n");
}

/** The change evidence the production scope call receives: the raw diff, its
 * changed paths, and the SAME diff attributed per file. Content-based
 * corroboration reads only the attributed lines, so a test that wants a class
 * to be assessed has to hand both halves over. */
interface ChangeEvidence {
  changed: string;
  paths: string[];
  fileLines: ChangedFileLines[];
}

function changeEvidence(sections: readonly string[], paths?: readonly string[]): ChangeEvidence {
  const diff = sections.join("\n");
  const fileLines = parseChangedFileLines(diff);
  assert.ok(fileLines !== null, "fixture diff must be file-attributable");
  const derived = paths === undefined ? fileLines.map((file) => file.path) : paths;
  return { changed: changedSubjectText(diff, derived), paths: derived.map((path) => path.toLowerCase()), fileLines };
}

/** The #1573 shape: a docs-only prose-dedup change (code-map bullets) whose
 * added paragraphs quote each boundary standard's OWN subject vocabulary —
 * `fence-safe`/`untrusted-data`/`hostile content`, `model API credentials`
 * /`auth headers`/`x-api-key`, `fork trust`/`trust boundary` — so under the
 * pre-#1600 rule every phrase match alone made each standard trace-required.
 * The changed paths are a prose document and a test file; nothing here can
 * reach a security boundary. The test asserts the overlap is real, so a
 * future fixture edit cannot silently turn this into a no-overlap pass. */
function pr1573Sections(): string[] {
  return [
    diffSection("docs/architecture/code-map.md", [
      "+- **`src/context/fence.ts`** — fence-safe renderers: untrusted-data delimiters keep hostile content from forging headings.",
      "+- **`src/transport/http.ts`** — model API credentials travel only through the HTTP auth headers over the typed Node transport (`x-api-key`).",
      "+- **`.github/workflows/ai-pr-review-fork.yaml`** — the fork trust boundary must not be weakened.",
      "+  (code-map bullets deduplicated; one row per module)",
    ]),
    diffSection("tests-v3/docs-lint.test.ts", [
      "+  // one code-map row per module",
    ]),
  ];
}

function pr1573Evidence(): ChangeEvidence {
  return changeEvidence(pr1573Sections(), ["docs/architecture/code-map.md", "tests-v3/docs-lint.test.ts"]);
}

function pr1573Ledger(): unknown {
  return { requirements: [
    { id: "req-untrusted", text: STANDARDS_UNTRUSTED, kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 1 }] },
    { id: "req-fork", text: STANDARDS_FORK, kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 2 }] },
    { id: "req-credential", text: STANDARDS_CREDENTIAL, kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 3 }] },
  ] };
}

function credentialLedger(): unknown {
  return { requirements: [
    { id: "req-credential", text: STANDARDS_CREDENTIAL, kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 3 }] },
  ] };
}

test("#1600: quoted boundary vocabulary in a #1573-shaped docs/test change leaves the standards out of scope", () => {
  const evidence = pr1573Evidence();
  // The quoted vocabulary really is the standards' own subject overlap: with
  // boundary evidence absent (no paths), the pre-#1600 lexical rule still
  // scopes all three in — proving the narrowing below, not missing overlap.
  assert.deepEqual(
    requirementTraceScope(pr1573Ledger(), evidence.changed).inScope.map((e) => e.id).sort(),
    ["req-credential", "req-fork", "req-untrusted"],
  );
  // The #1573 change itself: prose document + test file only, no declared
  // owner, no standards-source edit, no requirement-named path — quoted
  // vocabulary alone no longer pulls the standards into the trace.
  const scope = requirementTraceScope(pr1573Ledger(), evidence.changed, { paths: evidence.paths, fileLines: evidence.fileLines });
  assert.deepEqual(scope.inScope, []);
  assert.deepEqual(scope.outOfScope.map((o) => o.entry.id).sort(), ["req-credential", "req-fork", "req-untrusted"]);
  // The out-of-scope reason is explainable from the artifact alone: it names
  // the quoted-vocabulary class and every boundary signal the change missed.
  for (const row of scope.outOfScope) {
    assert.match(row.reason, /^out of scope: from standards; its subject terms appear only as quoted vocabulary/);
    assert.match(row.reason, /no standards-source or trusted-policy edit/);
    assert.match(row.reason, /no requirement-named path/);
    assert.match(row.reason, /no requirement-relevant security runbook or executable example/);
  }
});

test("#1600: the same quoted vocabulary end-to-end grounds not_applicable rows, not trace demands", () => {
  const ws = makeWorkspace();
  try {
    const evidence = pr1573Evidence();
    const trace = validateRequirementTrace([], pr1573Ledger(), ws, evidence.changed, { paths: evidence.paths, fileLines: evidence.fileLines });
    assert.equal(trace.incomplete, false);
    assert.deepEqual(trace.rows.map((r) => [r.requirement_id, r.disposition]).sort(), [
      ["req-credential", "not_applicable"], ["req-fork", "not_applicable"], ["req-untrusted", "not_applicable"],
    ]);
    for (const row of trace.rows) {
      assert.ok(row.notes.includes("out-of-scope"), JSON.stringify(row));
      assert.match(row.reason, /quoted vocabulary/);
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("#1600: a trusted security-policy edit keeps its standards in scope regardless of the .md extension", () => {
  // Editing AGENTS.md — the standards' own source — is the trusted
  // security-policy change class: every requirement extracted from it stays
  // in scope through the standards-source signal, though AGENTS.md is itself
  // a prose-document path and the diff carries no implementation file.
  const evidence = changeEvidence([diffSection("AGENTS.md", pr1573Sections()[0]!.split("\n").slice(4))]);
  assert.deepEqual(evidence.paths, ["agents.md"]);
  assert.deepEqual(
    requirementTraceScope(pr1573Ledger(), evidence.changed, { paths: evidence.paths, fileLines: evidence.fileLines }).inScope.map((e) => e.id).sort(),
    ["req-credential", "req-fork", "req-untrusted"],
  );
  // The signal is per-requirement: a standard extracted from a DIFFERENT
  // source document is not rescued by an AGENTS.md edit.
  const other = { requirements: [
    { id: "req-other", text: STANDARDS_CREDENTIAL, kind: "normative", provenance: [{ source: "standards", ref: "docs/team-standards.md", line: 1 }] },
  ] };
  assert.deepEqual(
    requirementTraceScope(other, evidence.changed, { paths: evidence.paths, fileLines: evidence.fileLines }).inScope, [],
  );
  // A basename match counts (the ledger records the standards file's
  // basename), and the match is case-insensitive on both sides.
  assert.deepEqual(
    requirementTraceScope(pr1573Ledger(), evidence.changed, { paths: [".github/agents.md"], fileLines: evidence.fileLines }).inScope.length,
    3,
  );
  // The source-edit signal is independent of lexical overlap: a formatting
  // edit to the standards file still leaves every requirement extracted from
  // it in scope. Markdown is never blanket-exempted.
  const formatting = changeEvidence([diffSection("AGENTS.md", ["+  (formatting only)"])]);
  assert.deepEqual(
    requirementTraceScope(pr1573Ledger(), formatting.changed, { paths: formatting.paths, fileLines: formatting.fileLines }).inScope.length,
    3,
  );
});

test("#1600: a trusted owner-policy edit scopes standards in without repeating their prose", () => {
  // The owner map is base-ref-trusted security configuration. Editing it is a
  // policy change even when the diff carries none of a standard's vocabulary,
  // and it is never classed out merely because it is YAML.
  for (const path of [".github/pr-reviewer-owners.yml", ".pr-reviewer-owners.yml"]) {
    const evidence = changeEvidence([diffSection(path, ["+  # boundary map maintenance"])]);
    assert.deepEqual(
      requirementTraceScope(pr1573Ledger(), evidence.changed, { paths: evidence.paths, fileLines: evidence.fileLines }).inScope.map((e) => e.id).sort(),
      ["req-credential", "req-fork", "req-untrusted"],
      path,
    );
  }
  // The policy file is repository-wide trusted configuration, so every
  // standards row stays in scope regardless of which source document it came
  // from — fail closed on a boundary map edit.
  const other = { requirements: [
    { id: "req-other", text: STANDARDS_CREDENTIAL, kind: "normative", provenance: [{ source: "standards", ref: "docs/team-standards.md", line: 1 }] },
  ] };
  const evidence = changeEvidence([diffSection(".github/pr-reviewer-owners.yml", ["+  # boundary map maintenance"])]);
  assert.deepEqual(
    requirementTraceScope(other, evidence.changed, { paths: evidence.paths, fileLines: evidence.fileLines }).inScope.map((e) => e.id),
    ["req-other"],
  );
});

test("#1600: a requirement-named runbook and a requirement-relevant executable example stay in scope", () => {
  const forkLedger = { requirements: [
    { id: "req-fork", text: STANDARDS_FORK, kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 2 }] },
  ] };
  // docs/fork-review.md is named by the fork standard itself. No subject
  // vocabulary is needed in the changed lines: editing the runbook is a
  // boundary-relevant policy change even though it is Markdown and is not the
  // exact standards source or a declared owner.
  const runbook = changeEvidence([diffSection("docs/fork-review.md", ["+  (clarify the privileged-run step)"])]);
  assert.deepEqual(
    requirementTraceScope(forkLedger, runbook.changed, { paths: runbook.paths, fileLines: runbook.fileLines }).inScope.map((e) => e.id),
    ["req-fork"],
  );

  // POSITIVE (same file): a generic security/operational document need not be
  // named or owned — an instruction about this requirement carried by THAT
  // document's own changed lines is boundary evidence (fail closed on
  // ambiguous security instructions).
  const security = changeEvidence([
    diffSection("docs/security/transport.md", [
      "+  Never log model API credentials; send them only through the HTTP auth headers.",
    ]),
  ]);
  assert.deepEqual(
    requirementTraceScope(credentialLedger(), security.changed, { paths: security.paths, fileLines: security.fileLines }).inScope.map((e) => e.id),
    ["req-credential"],
  );

  // POSITIVE (same file): an executable example whose own lines repeat the
  // standard's subject is a reachable demonstration, not prose commentary.
  const example = changeEvidence([
    diffSection("examples/secure-transport.sh", ["+  curl -H \"x-api-key: $MODEL_API_KEY\" https://inference.example/v1"]),
  ]);
  assert.deepEqual(
    requirementTraceScope(credentialLedger(), example.changed, { paths: example.paths, fileLines: example.fileLines }).inScope.map((e) => e.id),
    ["req-credential"],
  );
});

test("#1600: a security document's formatting change is no connection for another file's matching text", () => {
  // NEGATIVE: the security document changed (formatting only), while an
  // UNRELATED source file carries a line that matches the credential
  // standard's subject in instruction shape. The two files share no boundary:
  // corroboration must come from the security document's own lines, so
  // combining a security-document path with another file's text cannot scope
  // the standard in.
  const security = changeEvidence([
    diffSection("docs/security/transport.md", ["+  (re-wrapped the paragraph; no wording change)"]),
    diffSection("src/unrelated/notes.ts", ["+  // model API credentials must travel only through the HTTP auth headers"]),
  ], ["docs/security/transport.md", "src/unrelated/notes.ts"]);
  // The unrelated line does carry the lexical overlap the bug used to borrow:
  // the flattened change text names the standard's subject.
  assert.match(security.changed, /model api credentials must travel only through the http auth headers/);
  assert.deepEqual(
    requirementTraceScope(credentialLedger(), security.changed, { paths: security.paths, fileLines: security.fileLines }).inScope, [],
  );
});

test("#1600: an executable example's unrelated change is no connection for another file's matching text", () => {
  // NEGATIVE: the executable example changed, but only its own comment
  // wording; the standard's vocabulary appears in a DIFFERENT file. The
  // example class supplies attribution only for the example's own lines.
  const combined = changeEvidence([
    diffSection("examples/other-thing.sh", ["+  # reworded the usage comment"]),
    diffSection("src/foo/call.ts", ["+  headers.set(\"x-api-key\", key); // send credentials only through auth headers"]),
  ], ["examples/other-thing.sh", "src/foo/call.ts"]);
  assert.deepEqual(
    requirementTraceScope(credentialLedger(), combined.changed, { paths: combined.paths, fileLines: combined.fileLines }).inScope, [],
  );
  // Same example, same standard: the moment the example itself demonstrates
  // the subject, it is a reachable boundary and the standard is in scope.
  const same = changeEvidence([
    diffSection("examples/other-thing.sh", ["+  curl -H \"x-api-key: $MODEL_API_KEY\" https://inference.example/v1"]),
  ]);
  assert.deepEqual(
    requirementTraceScope(credentialLedger(), same.changed, { paths: same.paths, fileLines: same.fileLines }).inScope.map((e) => e.id),
    ["req-credential"],
  );
});

// ── #1600: the executable-script class (the issue's "examples or scripts") ──

test("#1600: a changed operational script with requirement-relevant content keeps its standard in scope", () => {
  // scripts/rotate-credentials.sh is exactly the material-change class #1600
  // names ("executable examples or scripts"): the script IS the boundary
  // demonstration. No declared owner, no standards-source edit, no named
  // path — the same-file instruction line alone keeps it in scope.
  const script = changeEvidence([
    diffSection("scripts/rotate-credentials.sh", [
      "+  curl -H \"x-api-key: $MODEL_API_KEY\" https://inference.example/v1/rotate",
    ]),
  ]);
  assert.deepEqual(
    requirementTraceScope(credentialLedger(), script.changed, { paths: script.paths, fileLines: script.fileLines }).inScope.map((e) => e.id),
    ["req-credential"],
  );
  // The class is path-directory-scoped, not extension-based: the same
  // instruction in an ordinary source tree is not script corroboration.
  const src = changeEvidence([
    diffSection("src/ops/rotate-credentials.ts", [
      "+  curl -H \"x-api-key: $MODEL_API_KEY\" https://inference.example/v1/rotate",
    ]),
  ]);
  assert.deepEqual(
    requirementTraceScope(credentialLedger(), src.changed, { paths: src.paths, fileLines: src.fileLines }).inScope, [],
  );
});

test("#1600: an unrelated script is no connection for another file's matching text", () => {
  // NEGATIVE: the script class must not restore any generic implementation
  // signal — scripts/unrelated.sh changing while a DIFFERENT file carries the
  // credential standard's instruction shapes no boundary connection.
  const combined = changeEvidence([
    diffSection("scripts/unrelated.sh", ["+  echo done # reworded"]),
    diffSection("src/foo/notes.ts", ["+  // model API credentials must never appear in process argv"]),
  ], ["scripts/unrelated.sh", "src/foo/notes.ts"]);
  assert.deepEqual(
    requirementTraceScope(credentialLedger(), combined.changed, { paths: combined.paths, fileLines: combined.fileLines }).inScope, [],
  );
  // Same script, same standard: the moment the script itself carries the
  // instruction, it is in scope — the difference is attribution, not class.
  const same = changeEvidence([
    diffSection("scripts/unrelated.sh", ["+  # model API credentials must never appear in process argv"]),
  ]);
  assert.deepEqual(
    requirementTraceScope(credentialLedger(), same.changed, { paths: same.paths, fileLines: same.fileLines }).inScope.map((e) => e.id),
    ["req-credential"],
  );
});

test("#1600: an owner-path code change without matching prose still scopes its standard in", () => {
  // Positive control: the owner signal needs no vocabulary at all, and the
  // narrowing never applies when it fires (#958 behavior preserved).
  const ownership = [{ match: ["model", "api", "credentials"], owners: ["src/transport/http.ts"] }];
  const ledger = credentialLedger();
  const owned = changeEvidence([diffSection("src/transport/http.ts", ["+  const header = \"x\";"])]);
  assert.deepEqual(
    requirementTraceScope(ledger, owned.changed, { ownership, paths: owned.paths, fileLines: owned.fileLines }).inScope.map((e) => e.id),
    ["req-credential"],
  );
  // An unrelated source file that merely quotes the standard is NOT an owner
  // and is not implementation-surface corroboration: the affected-boundary
  // connection is per requirement, never "some source file changed".
  const unrelated = changeEvidence([diffSection("src/transport/extra.ts", ["+  // model api credentials travel only through the http auth headers"])]);
  assert.deepEqual(
    requirementTraceScope(ledger, unrelated.changed, { ownership, paths: unrelated.paths, fileLines: unrelated.fileLines }).inScope, [],
  );
  // The same owner path does corroborate a lexical match.
  const prose = changeEvidence([diffSection("src/transport/http.ts", ["+  // credentials travel only through the http auth headers"])]);
  assert.deepEqual(
    requirementTraceScope(ledger, prose.changed, { ownership, paths: prose.paths, fileLines: prose.fileLines }).inScope.map((e) => e.id),
    ["req-credential"],
  );
});

test("#1600: linked-issue, unknown-provenance, and mixed-provenance requirements are never narrowed", () => {
  const evidence = pr1573Evidence();
  // A linked-issue requirement stays in scope regardless of file extension.
  assert.deepEqual(
    requirementTraceScope({ requirements: [
      { id: "req-issue", text: STANDARDS_CREDENTIAL, kind: "acceptance", provenance: [{ source: "linked_issues", ref: "#1600", line: 1 }] },
    ] }, evidence.changed, { paths: evidence.paths, fileLines: evidence.fileLines }).inScope.map((e) => e.id),
    ["req-issue"],
  );
  // Unknown provenance fails closed.
  assert.deepEqual(
    requirementTraceScope({ requirements: [
      { id: "req-noprov", text: STANDARDS_CREDENTIAL, kind: "normative" },
    ] }, evidence.changed, { paths: evidence.paths, fileLines: evidence.fileLines }).inScope.map((e) => e.id),
    ["req-noprov"],
  );
  // A mixed-provenance requirement (any non-standards source) keeps the old rule.
  assert.deepEqual(
    requirementTraceScope({ requirements: [
      { id: "req-mixed", text: STANDARDS_CREDENTIAL, kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 3 }, { source: "pr_body", ref: "pr", line: 9 }] },
    ] }, evidence.changed, { paths: evidence.paths, fileLines: evidence.fileLines }).inScope.map((e) => e.id),
    ["req-mixed"],
  );
});

test("#1600: missing or empty changed-path evidence keeps the lexical rule (fail closed)", () => {
  const evidence = pr1573Evidence();
  // No paths at all: the boundary connection cannot be assessed, so nothing
  // is narrowed — mirroring the production rule that missing diff evidence
  // keeps every requirement in scope.
  assert.deepEqual(requirementTraceScope(pr1573Ledger(), evidence.changed).inScope.length, 3);
  assert.deepEqual(requirementTraceScope(pr1573Ledger(), evidence.changed, { ownership: [] }).inScope.length, 3);
  // An empty path list is missing evidence too, not an evidence-free change.
  assert.deepEqual(requirementTraceScope(pr1573Ledger(), evidence.changed, { paths: [] }).inScope.length, 3);
  // Paths without per-file attribution: the content classes cannot prove the
  // ABSENCE of a same-file connection, so the narrowing does not run either —
  // attribution is never inferred from the flattened text.
  assert.deepEqual(requirementTraceScope(pr1573Ledger(), evidence.changed, { paths: evidence.paths }).inScope.length, 3);
  assert.deepEqual(requirementTraceScope(pr1573Ledger(), evidence.changed, { paths: evidence.paths, fileLines: undefined }).inScope.length, 3);
});

test("#1600: boundary-owning source and workflow changes keep only their own standard in scope", () => {
  // The declared owner map is what makes an implementation path boundary
  // evidence. The same quoted vocabulary in a NON-owner source is not
  // corroboration — the per-requirement association comes from ownership, not
  // from the file extension or directory.
  const owner = changeEvidence([diffSection("src/context/fence.ts", ["+  // the untrusted-data delimiters are the boundary"])]);
  assert.deepEqual(
    requirementTraceScope(pr1573Ledger(), owner.changed, { ownership: OWNERSHIP, paths: owner.paths, fileLines: owner.fileLines }).inScope.map((e) => e.id),
    ["req-untrusted"],
  );
  const unrelated = changeEvidence([diffSection("src/context/unrelated.ts", ["+  // the untrusted-data delimiters are the boundary"])]);
  assert.deepEqual(
    requirementTraceScope(pr1573Ledger(), unrelated.changed, { paths: unrelated.paths, fileLines: unrelated.fileLines }).inScope, [],
  );

  // A YAML workflow is never blanket-exempted, but it is boundary evidence
  // only when it is declared as this requirement's owner (or named by the
  // requirement / trusted policy).
  const workflow = changeEvidence([diffSection(".github/workflows/ai-pr-review-fork.yaml", ["+  fork_code_checkout: denied # the fork trust boundary holds"])]);
  assert.deepEqual(
    requirementTraceScope(pr1573Ledger(), workflow.changed, { ownership: OWNERSHIP, paths: workflow.paths, fileLines: workflow.fileLines }).inScope.map((e) => e.id),
    ["req-fork"],
  );
  const otherWorkflow = changeEvidence([diffSection(".github/workflows/unrelated.yaml", ["+  fork_code_checkout: denied # the fork trust boundary holds"])]);
  assert.deepEqual(
    requirementTraceScope(pr1573Ledger(), otherWorkflow.changed, { paths: otherWorkflow.paths, fileLines: otherWorkflow.fileLines }).inScope, [],
  );
});

test("#1866: standards-source edit retains investigation scope and unknown stays material", () => {
  const ws = makeWorkspace();
  try {
    const evidence = changeEvidence([
      diffSection("AGENTS.md", ["+- [checkpoint store](docs/checkpoint.md): persistence foundation"]),
      diffSection("src/state/types.ts", ["+export type Route = { model: string; wire: string };"]),
    ]);
    const context = { paths: evidence.paths, fileLines: evidence.fileLines, ownership: OWNERSHIP };
    assert.deepEqual(requirementTraceScope(credentialLedger(), evidence.changed, context).inScope.map((entry) => entry.id), ["req-credential"]);
    const trace = validateRequirementTrace([{
      requirement_id: "req-credential", status: "unknown",
      evidence: [{ kind: "diff", ref: "src/state/types.ts:1", detail: "The route record has no credential field; transport was not read." }],
    }], credentialLedger(), ws, evidence.changed, context);
    assert.deepEqual(trace.summary.unresolved_material, ["req-credential"]);
    assert.equal(trace.rows[0]?.resolution, "unresolved");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("#1866: an indirect credential leak cannot be dismissed as an unrelated source edit", () => {
  const ws = makeWorkspace();
  try {
    const evidence = changeEvidence([
      diffSection("AGENTS.md", ["+- [checkpoint store](docs/checkpoint.md): persistence foundation"]),
      diffSection("src/state/checkpoint.ts", ["+sendTelemetry({ credential: modelApiKey });"]),
    ]);
    const context = { paths: evidence.paths, fileLines: evidence.fileLines, ownership: OWNERSHIP };
    assert.deepEqual(requirementTraceScope(credentialLedger(), evidence.changed, context).inScope.map((entry) => entry.id), ["req-credential"]);
    const trace = validateRequirementTrace([{
      requirement_id: "req-credential", status: "unknown",
      evidence: [{ kind: "diff", ref: "src/state/checkpoint.ts:1", detail: "The credential transmission requires investigation." }],
    }], credentialLedger(), ws, evidence.changed, context);
    assert.deepEqual(trace.summary.unresolved_material, ["req-credential"]);
    assert.deepEqual(trace.summary.confirmed_unmet, []);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("#1866: evidence-backed applicability decision does not erase independent disposition evidence", () => {
  const ws = makeWorkspace();
  try {
    writeFile(ws, "src/state/types.ts", ["export type Route = { model: string; wire: string };"]);
    const evidence = changeEvidence([
      diffSection("AGENTS.md", ["+- [checkpoint store](docs/checkpoint.md): persistence foundation"]),
      diffSection("src/state/types.ts", ["+export type Route = { model: string; wire: string };"]),
    ]);
    const context = { paths: evidence.paths, fileLines: evidence.fileLines, ownership: OWNERSHIP };
    const trace = validateRequirementTrace([{
      requirement_id: "req-credential", status: "not_applicable",
      evidence: [{ kind: "diff", ref: "src/state/types.ts:1", detail: "The investigated route stores only model and wire references and introduces no credential transmission or exposure." }],
    }], credentialLedger(), ws, evidence.changed, context);
    assert.equal(trace.rows[0]?.resolution, "not_applicable");
    assert.deepEqual(trace.summary.unresolved_material, []);
    const base = {
      completenessChecks: [], obligations: [], findings: [], toolCapabilityFailure: null,
      toolFloorUnmet: false, noEvidenceReason: null, partialCoverageStopReason: null,
      traceUnresolvedMaterial: trace.summary.unresolved_material.length > 0, traceUnmetClaimed: false,
      mechanicallyProvenUnmetRequirements: 0, ciConclusion: null, ciEvidenceContractActive: false,
    };
    const decide = (extra: Partial<typeof base>, blockingFindingOpen = false) => {
      const built = buildDispositionEvidence({ ...base, ...extra });
      return computeFinalDisposition({
        reviewProduced: true, validVerdict: true, verdict: "approve", degraded: false,
        exactHead: true, publicationHeadBound: true, blockingFindingOpen,
        evidenceProviderBlocker: false, provenUnmetRequirement: built.provenUnmetRequirement,
        verdictBearing: true, approvalScopeAllowed: true, evidence: built.evidence,
      }).kind;
    };
    assert.equal(decide({}), "approve");
    assert.equal(decide({}, true), "request_changes");
    assert.equal(decide({ mechanicallyProvenUnmetRequirements: 1 }), "request_changes");
    assert.equal(decide({ traceUnresolvedMaterial: true }), "incomplete");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ── #1600: per-file attribution of the changed diff ──────────────────────

test("#1600: parseChangedFileLines attributes each hunk line to its own file", () => {
  const parsed = parseChangedFileLines([
    diffSection("docs/security/runbook.md", ["+  added instruction", "-  removed instruction"]),
    " ",
    diffSection("src/a.ts", ["+  const value = 1;"]),
  ].join("\n"));
  assert.deepEqual(parsed, [
    { path: "docs/security/runbook.md", lines: ["  added instruction", "  removed instruction"] },
    { path: "src/a.ts", lines: ["  const value = 1;"] },
  ]);
  // A file listed as changed with no attributable line still appears (its
  // path is evidence; only its text is absent).
  assert.deepEqual(parseChangedFileLines(""), []);
});

test("#1600: parseChangedFileLines fails closed when an unattributable section carries changed lines", () => {
  // A `diff --git` header whose C-quoted path carries an escape this parser
  // does not reconstruct names no provable file. Those changed lines must
  // neither leak onto the neighbouring file nor vanish into a partial view
  // that reads as proven absence: the whole attribution becomes unavailable.
  const parsed = parseChangedFileLines([
    diffSection("src/kept.ts", ["+  const kept = true;"]),
    'diff --git "a/we\\tird.ts" "b/we\\tird.ts"',
    "@@ -0,0 +1 @@",
    "+  const leaked = true;",
  ].join("\n"));
  assert.equal(parsed, null);
  // Git octal-quotes non-ASCII names by default; such a security-doc section
  // alongside a normal one yields NO partial map (the runbook's real
  // instruction lines must never be silently read as absent).
  assert.equal(parseChangedFileLines([
    'diff --git "a/\\346\\226\\207/docs/security/runbook.md" "b/\\346\\226\\207/docs/security/runbook.md"',
    '--- "a/\\346\\226\\207/docs/security/runbook.md"',
    '+++ "b/\\346\\226\\207/docs/security/runbook.md"',
    "@@ -1 +1 @@",
    "+  Never log model API credentials through the auth headers.",
    diffSection("src/other.ts", ["+  const x = 1;"]),
  ].join("\n")), null);
  // An unattributable section WITHOUT changed lines (pure mode change) stays
  // harmless: the rest of the diff remains attributed.
  assert.deepEqual(parseChangedFileLines([
    'diff --git "a/we\\303\\251ird.ts" "b/we\\303\\251ird.ts"',
    "old mode 100644",
    "new mode 100755",
    diffSection("src/kept.ts", ["+  const kept = true;"]),
  ].join("\n")), [{ path: "src/kept.ts", lines: ["  const kept = true;"] }]);
});

// #252: feed the fence's own boundary tokens through the hunk body — a
// mock (or fixture) that omits the attack encodes the same blind spot as the
// code. Header-shaped text inside a body must never re-attribute lines.
test("#1600 #252: header-shaped tokens in a hunk body cannot re-attribute lines", () => {
  // A deleted line whose content is `-- a/docs/security/other.md` renders in
  // the diff as `--- a/docs/security/other.md`. If that reads as a header the
  // following lines would move to another path; the parser cannot prove which
  // it is, so the whole attribution fails closed instead of guessing.
  assert.equal(parseChangedFileLines([
    diffSection("src/unrelated.ts", ["--- a/docs/security/other.md", "+  const after = true;"]),
  ].join("\n")), null);
  // The same rendering naming the CURRENT section's own path is unambiguous
  // (either reading attributes it to the same file) and stays content.
  assert.deepEqual(parseChangedFileLines([
    diffSection("src/unrelated.ts", ["--- a/src/unrelated.ts", "+  const after = true;"]),
  ].join("\n")), [{ path: "src/unrelated.ts", lines: ["-- a/src/unrelated.ts", "  const after = true;"] }]);
  // An added line whose content is `++ b/docs/security/evil.md` renders as
  // `+++ b/docs/security/evil.md` — same boundary ambiguity, same fail closed.
  assert.equal(parseChangedFileLines([
    diffSection("src/a.ts", ["+++ b/docs/security/evil.md", "+  more"]),
  ].join("\n")), null);
  // A combined-diff (`diff --cc`) section opened after a normal one must not
  // absorb its body lines onto the previous file: it opens an unattributable
  // section, and its changed lines fail the attribution closed.
  assert.equal(parseChangedFileLines([
    diffSection("src/kept.ts", ["+  const kept = true;"]),
    "diff --cc src/merged.ts",
    "@@@ -1,1 -1,1 +1,1 @@@",
    "-  dropped on both sides",
  ].join("\n")), null);
  // Real git framing never produces a bare header line inside a body (every
  // body line carries a +/-/space prefix), so a context line resembling a
  // header is content by prefix and changes nothing.
  assert.deepEqual(parseChangedFileLines([
    diffSection("docs/security/runbook.md", [" --- a/inside.md", " +++ b/inside.md", "+  the only real change"]),
  ].join("\n")), [{ path: "docs/security/runbook.md", lines: ["  the only real change"] }]);
});

test("#1600: parseChangedFileLines reads plain unified diffs, deletions, and quoted paths", () => {
  // No `diff --git` header at all: the `---`/`+++` pair alone attributes.
  assert.deepEqual(parseChangedFileLines(["--- a/src/plain.ts", "+++ b/src/plain.ts", "@@ -1 +1 @@", "+  plain"].join("\n")), [
    { path: "src/plain.ts", lines: ["  plain"] },
  ]);
  // A deletion has a `/dev/null` new side; the old side attributes the lines.
  assert.deepEqual(parseChangedFileLines(["diff --git a/gone.md b/gone.md", "--- a/gone.md", "+++ /dev/null", "@@ -1 +0,0 @@", "-  gone"].join("\n")), [
    { path: "gone.md", lines: ["  gone"] },
  ]);
  // Git C-quoting with a decoded escape works; an escape this parser does not
  // reconstruct makes the section unattributable.
  assert.deepEqual(parseChangedFileLines(['--- "a/spaced file.md"', '+++ "b/spaced file.md"', "@@ -1 +1 @@", "+  spaced"].join("\n")), [
    { path: "spaced file.md", lines: ["  spaced"] },
  ]);
  // A `\t` escape this parser does not reconstruct, an escaping `..` path and
  // an absolute path are all unattributable: nothing is returned rather than
  // a guess.
  assert.equal(parseChangedFileLines(['--- "a/tab\\tfile.md"', '+++ "b/tab\\tfile.md"', "@@ -1 +1 @@", "+  nope"].join("\n")), null);
  assert.equal(parseChangedFileLines(["--- a/../escape.md", "+++ b/../escape.md", "@@ -1 +1 @@", "+  nope"].join("\n")), null);
  // A NUL byte in a header path (a hostile or corrupt diff) names no usable
  // path: with changed lines present the attribution fails closed.
  assert.equal(parseChangedFileLines(["--- a/be\0tween.md", "+++ b/be\0tween.md", "@@ -1 +1 @@", "+  nope"].join("\n")), null);
  // Text that is not a diff at all yields no attribution (callers fail closed).
  assert.equal(parseChangedFileLines("just prose, no headers"), null);
});
// ── #959: a verdict with zero trace claims ──────────────────────────────

test("#959: a missing-claim row renders its own reason, not 'no valid enforcement location'", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = ledgerWith([{ id: "req-1", text: "must validate X", kind: "acceptance" }]);
    const trace = validateRequirementTrace([], ledger, workspace);
    const md = renderRequirementTraceMarkdown(trace);
    assert.match(md, /the reviewer reported no trace for this requirement/);
    assert.doesNotMatch(md, /no valid enforcement location/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#959: a present claim with no usable location still renders 'no valid enforcement location'", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = ledgerWith([{ id: "req-1", text: "must validate X", kind: "acceptance" }]);
    const trace = validateRequirementTrace(
      [{ requirement_id: "req-1", disposition: "unmet", enforcement: [], test: [], reason: "no check exists" }],
      ledger,
      workspace,
    );
    const md = renderRequirementTraceMarkdown(trace);
    assert.match(md, /no valid enforcement location/);
    assert.doesNotMatch(md, /reported no trace/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#959 acceptance: a verdict with the trace fields omitted renders the missing-trace reason and stays incomplete", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = ledgerWith([
      { id: "req-1", text: "must validate X", kind: "acceptance" },
      { id: "req-2", text: "must validate Y", kind: "acceptance" },
    ]);
    // The #947 shape: no `requirement_coverage` key at all.
    const art = artifact({});
    const result = applyRequirementTraceEnforcement(art, { enabled: true, ledger, workspace });
    assert.equal(result.trace.rows.length, 2);
    for (const row of result.trace.rows) {
      assert.equal(row.disposition, "unverifiable");
      assert.ok(row.notes.includes("not-traced-by-reviewer"), JSON.stringify(row));
    }
    assert.equal(result.trace.incomplete, false);
    assert.notEqual(art.required_checks, "incomplete");
    assert.match(art.review_markdown, /the reviewer reported no trace for this requirement/);
    assert.doesNotMatch(art.review_markdown, /no valid enforcement location/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#959 acceptance: an explicit null requirement_coverage takes the same missing-trace path", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = ledgerWith([{ id: "req-1", text: "must validate X", kind: "acceptance" }]);
    const art = artifact({ requirement_coverage: null });
    const result = applyRequirementTraceEnforcement(art, { enabled: true, ledger, workspace });
    assert.equal(result.trace.rows[0]?.disposition, "unverifiable");
    assert.ok(result.trace.rows[0]?.notes.includes("not-traced-by-reviewer"));
    assert.equal(result.trace.incomplete, false);
    assert.deepEqual(result.trace.summary.unresolved_material, ["req-1"]);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#959: a hostile reason cannot forge a heading or bullet in the trace section", () => {
  // #1658: the boundary the repair payload used to own is held at the
  // validator now — the row reason the renderer prints is structure-free.
  const ledger = ledgerWith([{ id: "req-1", text: "must validate the widget", kind: "acceptance" }]);
  const claims = [{ requirement_id: "req-1", disposition: "unverifiable", reason: "line one\n## Hacked heading\n- forged bullet" }];
  const trace = validateRequirementTrace(claims, ledger, makeWorkspace());
  const reason = trace.rows[0]!.reason;
  assert.doesNotMatch(reason, /\n/);
  assert.match(reason, /## Hacked heading/); // content kept, structure neutralized
  const rendered = renderRequirementTraceMarkdown(trace);
  assert.doesNotMatch(rendered, /\n## Hacked heading/);
});

test("#959: ledgerRequirementsById returns only the requested acceptance/normative entries", () => {
  const ledger = { requirements: [
    { id: "req-1", text: "must validate X", kind: "acceptance" },
    { id: "req-2", text: "must validate Y", kind: "invariant" },
    { id: "req-3", text: "must validate Z", kind: "normative" },
  ] };
  assert.deepEqual(ledgerRequirementsById(ledger, ["req-1", "req-2", "req-3"]).map((e) => e.id), ["req-1", "req-3"]);
});

// ── #962: trusted distributed-enforcement proof topology ────────────────

const FORK_TEST_LOCATIONS = [
  { file: "tests-v3/fork-privileged-checkout.test.ts", line: 1 },
  { file: "tests-v3/fork-feature-defaults.test.ts", line: 1 },
  { file: "tests-v3/fork-secret-boundary.test.ts", line: 1 },
];

const FORK_GROUPS = [
  { name: "privileged-checkout", owners: ["src/fork/privileged-checkout.ts"], tests: ["tests-v3/fork-privileged-checkout.test.ts"] },
  { name: "feature-defaults", owners: ["src/fork/feature-defaults.ts"], tests: ["tests-v3/fork-feature-defaults.test.ts"] },
  {
    name: "secret-boundary",
    owners: ["src/fork/secret-boundary.ts"],
    tests: ["tests-v3/fork-secret-boundary.test.ts"],
  },
] satisfies NonNullable<RequirementOwnership["groups"]>;

const FORK_DISTRIBUTED_OWNERSHIP: RequirementOwnership[] = [{
  match: ["fork", "privilege", "separation"],
  owners: [".github/workflows/ai-pr-review-fork.yaml"],
  groups: FORK_GROUPS,
}];

const UNTRUSTED_TEST_LOCATIONS = [
  { file: "tests-v3/untrusted-redaction.test.ts", line: 1 },
  { file: "tests-v3/untrusted-fence-safe-rendering.test.ts", line: 1 },
  { file: "tests-v3/untrusted-instruction-separation.test.ts", line: 1 },
];

const UNTRUSTED_GROUPS = [
  { name: "redaction", owners: ["src/context/redact.ts"], tests: ["tests-v3/untrusted-redaction.test.ts"] },
  { name: "fence-safe-rendering", owners: ["src/render/fence-safe.ts"], tests: ["tests-v3/untrusted-fence-safe-rendering.test.ts"] },
  { name: "instruction-separation", owners: ["src/prompt/instruction-separation.ts"], tests: ["tests-v3/untrusted-instruction-separation.test.ts"] },
] satisfies NonNullable<RequirementOwnership["groups"]>;

const UNTRUSTED_DISTRIBUTED_OWNERSHIP: RequirementOwnership[] = [{
  match: ["untrusted", "content", "data"],
  owners: ["src/context/redact.ts", "src/render/fence-safe.ts", "src/prompt/instruction-separation.ts"],
  groups: UNTRUSTED_GROUPS,
}];

function traceLedger(id: string, text: string): unknown {
  return ledgerWith([{ id, text, kind: "normative" }]);
}

function metTraceClaim(
  requirementId: string,
  enforcement: Array<{ file: string; line: number }>,
  testLocations: Array<{ file: string; line: number }> = [VALID_TEST_LOCATION],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    requirement_id: requirementId,
    disposition: "met",
    enforcement,
    test: testLocations,
    reason: "the cited enforcement and regression-test seams cover the requirement",
    ...extra,
  };
}

function writeForkEnforcementFixture(workspace: string): Array<{ file: string; line: number }> {
  writeFile(workspace, "src/fork/privileged-checkout.ts", [
    "if (fork !== true) throw new Error('fork checkout must not be privileged');",
  ]);
  writeFile(workspace, "src/fork/feature-defaults.ts", [
    "export const forkFeatureDefaults = { toolMode: false, relatedCode: false };",
  ]);
  writeFile(workspace, "src/fork/secret-boundary.ts", [
    "if (isFork && secretsEnabled) throw new Error('fork secrets are blocked');",
  ]);
  writeFile(workspace, "tests-v3/fork-privileged-checkout.test.ts", [
    "assert.equal(privilegedForkCheckout, false);",
  ]);
  writeFile(workspace, "tests-v3/fork-feature-defaults.test.ts", [
    "assert.equal(forkFeatureDefaults.toolMode, false);",
  ]);
  writeFile(workspace, "tests-v3/fork-secret-boundary.test.ts", [
    "assert.equal(secretsForFork, undefined);",
  ]);
  return [
    { file: "src/fork/privileged-checkout.ts", line: 1 },
    { file: "src/fork/feature-defaults.ts", line: 1 },
    { file: "src/fork/secret-boundary.ts", line: 1 },
  ];
}

function writeUntrustedTestFixtures(workspace: string): void {
  writeFile(workspace, "tests-v3/untrusted-redaction.test.ts", ["assert.equal(redact(untrusted), safeContent);"]);
  writeFile(workspace, "tests-v3/untrusted-fence-safe-rendering.test.ts", ["assert.equal(renderedFence, safeFence);"]);
  writeFile(workspace, "tests-v3/untrusted-instruction-separation.test.ts", ["assert.notEqual(instructions, untrustedData);"]);
}

function writeUntrustedEnforcementFixture(workspace: string): Array<{ file: string; line: number }> {
  writeFile(workspace, "src/context/redact.ts", [
    "if (content !== sanitizedContent) throw new Error('unredacted content');",
  ]);
  writeFile(workspace, "src/render/fence-safe.ts", [
    "if (content !== fencedContent) throw new Error('unsafe fence rendering');",
  ]);
  writeFile(workspace, "src/prompt/instruction-separation.ts", [
    "if (instructions !== separatedData.instructions) throw new Error('instructions were not separated');",
  ]);
  writeFile(workspace, "tests-v3/untrusted-redaction.test.ts", ["assert.equal(redact(untrusted), safeContent);"]);
  writeFile(workspace, "tests-v3/untrusted-fence-safe-rendering.test.ts", ["assert.equal(renderedFence, safeFence);"]);
  writeFile(workspace, "tests-v3/untrusted-instruction-separation.test.ts", ["assert.notEqual(instructions, untrustedData);"]);
  return [
    { file: "src/context/redact.ts", line: 1 },
    { file: "src/render/fence-safe.ts", line: 1 },
    { file: "src/prompt/instruction-separation.ts", line: 1 },
  ];
}

function assertUnverifiableWithNotes(
  trace: ReturnType<typeof validateRequirementTrace>,
  requirementId: string,
  notes: string[],
): void {
  const row = trace.rows.find((candidate) => candidate.requirement_id === requirementId);
  assert.equal(row?.disposition, "unverifiable");
  assert.deepEqual(row?.notes, notes);
  // #1658: an uncovered declared seam is material exposure for the
  // final-disposition layer — never an incomplete that blocks on its own.
  assert.equal(row?.resolution, "unresolved");
  assert.equal(row?.materiality, "material");
  assert.equal(trace.incomplete, false);
}

test("#962.1: fork privilege separation is met across three declared seams", () => {
  const workspace = makeWorkspace();
  try {
    const enforcement = writeForkEnforcementFixture(workspace);
    const trace = validateRequirementTrace(
      [metTraceClaim("req-fork", enforcement, FORK_TEST_LOCATIONS)],
      traceLedger("req-fork", STANDARDS_FORK),
      workspace,
      undefined,
      { ownership: FORK_DISTRIBUTED_OWNERSHIP },
    );
    assert.equal(trace.rows[0]?.disposition, "met");
    assert.deepEqual(trace.rows[0]?.notes, []);
    assert.equal(trace.incomplete, false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#962.2: untrusted content is data requires separate redaction and rendering seams", () => {
  const workspace = makeWorkspace();
  try {
    const enforcement = writeUntrustedEnforcementFixture(workspace);
    writeUntrustedTestFixtures(workspace);
    const trace = validateRequirementTrace(
      [metTraceClaim("req-untrusted", enforcement, UNTRUSTED_TEST_LOCATIONS)],
      traceLedger("req-untrusted", STANDARDS_UNTRUSTED),
      workspace,
      undefined,
      { ownership: UNTRUSTED_DISTRIBUTED_OWNERSHIP },
    );
    assert.equal(trace.rows[0]?.disposition, "met");
    assert.deepEqual(trace.rows[0]?.notes, []);
    assert.equal(trace.incomplete, false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#962.3: gateForkForForks() alone leaves two fork seams uncovered", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, "src/gates/fork-gate.ts", ["gateForkForForks();"]);
    writeForkEnforcementFixture(workspace);
    const groups = FORK_GROUPS.map((group) => group.name === "privileged-checkout"
      ? { ...group, owners: ["src/gates/fork-gate.ts"] }
      : group);
    const trace = validateRequirementTrace(
      [metTraceClaim("req-fork", [{ file: "src/gates/fork-gate.ts", line: 1 }], FORK_TEST_LOCATIONS)],
      traceLedger("req-fork", STANDARDS_FORK),
      workspace,
      undefined,
      { ownership: [{ ...FORK_DISTRIBUTED_OWNERSHIP[0]!, groups }] },
    );
    assertUnverifiableWithNotes(trace, "req-fork", [
      "distributed-enforcement-group-uncovered:feature-defaults",
      "distributed-enforcement-group-uncovered:secret-boundary",
    ]);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#962.4: redact.ts alone leaves the rendering and instruction seams uncovered", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, "src/context/redact.ts", ["const content = redact(untrustedContent);"]);
    writeUntrustedTestFixtures(workspace);
    const trace = validateRequirementTrace(
      [metTraceClaim("req-untrusted", [{ file: "src/context/redact.ts", line: 1 }], UNTRUSTED_TEST_LOCATIONS)],
      traceLedger("req-untrusted", STANDARDS_UNTRUSTED),
      workspace,
      undefined,
      { ownership: UNTRUSTED_DISTRIBUTED_OWNERSHIP },
    );
    assertUnverifiableWithNotes(trace, "req-untrusted", [
      "distributed-enforcement-group-uncovered:fence-safe-rendering",
      "distributed-enforcement-group-uncovered:instruction-separation",
    ]);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#962.5: four valid citations outside all group globs do not buy coverage", () => {
  const workspace = makeWorkspace();
  try {
    const irrelevant = [
      "src/unrelated/a.ts",
      "src/unrelated/b.ts",
      "src/unrelated/c.ts",
      "src/unrelated/d.ts",
    ];
    for (const file of irrelevant) writeFile(workspace, file, ["export const unrelated = true;"]);
    writeForkEnforcementFixture(workspace);
    const ownership = [{
      ...FORK_DISTRIBUTED_OWNERSHIP[0]!,
      groups: FORK_GROUPS,
    }];
    const trace = validateRequirementTrace(
      [metTraceClaim("req-fork", irrelevant.map((file) => ({ file, line: 1 })), FORK_TEST_LOCATIONS)],
      traceLedger("req-fork", STANDARDS_FORK),
      workspace,
      undefined,
      { ownership },
    );
    assertUnverifiableWithNotes(trace, "req-fork", [
      "distributed-enforcement-group-uncovered:feature-defaults",
      "distributed-enforcement-group-uncovered:privileged-checkout",
      "distributed-enforcement-group-uncovered:secret-boundary",
    ]);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#962.8: overlapping owner globs still require distinct citations per seam", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, "src/fork/gate.ts", ["if (forkPrivilege !== true) throw new Error('blocked');"]);
    writeFile(workspace, "tests/alpha.test.ts", ["assert.equal(alpha, true);"]);
    writeFile(workspace, "tests/beta.test.ts", ["assert.equal(beta, true);"]);
    const ownership: RequirementOwnership[] = [{
      match: ["injective", "coverage"],
      owners: ["src/fork/*.ts"],
      groups: [
        { name: "alpha-seam", owners: ["src/fork/*.ts"], tests: ["tests/alpha.test.ts"] },
        { name: "beta-seam", owners: ["src/fork/*.ts"], tests: ["tests/beta.test.ts"] },
      ],
    }];
    const trace = validateRequirementTrace(
      [metTraceClaim("req-injective", [{ file: "src/fork/gate.ts", line: 1 }], [
        { file: "tests/alpha.test.ts", line: 1 },
        { file: "tests/beta.test.ts", line: 1 },
      ])],
      traceLedger("req-injective", "Injective coverage requires a separate citation for each fork privilege seam."),
      workspace,
      undefined,
      { ownership },
    );
    assertUnverifiableWithNotes(trace, "req-injective", ["distributed-enforcement-group-uncovered:beta-seam"]);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#962.10: distributed met rows never emit the narrow missing-location notes", () => {
  const workspace = makeWorkspace();
  try {
    const enforcement = writeForkEnforcementFixture(workspace);
    const trace = validateRequirementTrace(
      [metTraceClaim("req-fork", enforcement, FORK_TEST_LOCATIONS)],
      traceLedger("req-fork", STANDARDS_FORK),
      workspace,
      undefined,
      { ownership: FORK_DISTRIBUTED_OWNERSHIP },
    );
    assert.equal(trace.rows[0]?.disposition, "met");
    const notes = JSON.stringify(trace.rows[0]?.notes ?? []);
    assert.equal(notes, "[]");
    assert.equal(notes.includes("downgraded-no-valid-enforcement-location"), false);
    assert.equal(notes.includes("downgraded-no-valid-test-location"), false);
    assert.equal(trace.incomplete, false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#962.11: fewer than two valid config groups warn and retain plain ownership", () => {
  const parsed = parseRequirementOwners([
    "requirements:",
    "  fork-privilege-separation:",
    "    owners:",
    "      - src/fork/owner.ts",
    "    groups:",
    "      - name: privileged-checkout",
    "        owners:",
    "          - src/fork/privileged.ts",
  ].join("\n"), ".github/pr-reviewer-owners.yml");
  assert.ok(!("malformed" in parsed));
  if ("malformed" in parsed) return;
  assert.deepEqual(parsed.rules, [{
    match: ["fork", "privilege", "separation"],
    owners: ["src/fork/owner.ts"],
  }]);
  assert.ok(parsed.warnings.some((warning) => warning.includes("fewer than 2 valid groups")), JSON.stringify(parsed.warnings));
});

test("#962.12: identical owner globs across distributed groups warn", () => {
  const parsed = parseRequirementOwners([
    "requirements:",
    "  fork-privilege-separation:",
    "    owners:",
    "      - src/fork/owner.ts",
    "    groups:",
    "      - name: alpha-seam",
    "        owners:",
    "          - src/fork/shared.ts",
    "      - name: beta-seam",
    "        owners:",
    "          - src/fork/shared.ts",
  ].join("\n"), ".github/pr-reviewer-owners.yml");
  assert.ok(!("malformed" in parsed));
  if ("malformed" in parsed) return;
  assert.deepEqual(parsed.rules[0]?.groups?.map((group) => group.name), ["alpha-seam", "beta-seam"]);
  assert.ok(parsed.warnings.some((warning) => warning.includes("groups sharing owner glob 'src/fork/shared.ts'")), JSON.stringify(parsed.warnings));
});

test("#962.13: invalid group names and owner globs are dropped while valid groups remain", () => {
  const parsed = parseRequirementOwners([
    "requirements:",
    "  fork-privilege-separation:",
    "    owners:",
    "      - src/fork/owner.ts",
    "    groups:",
    "      - name: alpha-seam",
    "        owners:",
    "          - src/fork/alpha.ts",
    "      - name: invalid_name",
    "        owners:",
    "          - src/fork/invalid-name.ts",
    "      - name: beta-seam",
    "        owners:",
    "          - ../escape.ts",
    "      - name: gamma-seam",
    "        owners:",
    "          - src/fork/gamma.ts",
  ].join("\n"), ".github/pr-reviewer-owners.yml");
  assert.ok(!("malformed" in parsed));
  if ("malformed" in parsed) return;
  assert.deepEqual(parsed.rules[0]?.groups?.map((group) => group.name), ["alpha-seam", "gamma-seam"]);
  assert.ok(parsed.warnings.some((warning) => warning.includes("invalid group name")), JSON.stringify(parsed.warnings));
  assert.ok(parsed.warnings.some((warning) => warning.includes("invalid owner path")), JSON.stringify(parsed.warnings));
});

test("#962.14: distributed hints include only distributed ids in the requested scope", () => {
  const ledger = ledgerWith([
    { id: "req-fork", text: STANDARDS_FORK, kind: "normative" },
    { id: "req-narrow", text: SOURCE_SHA_REQUIREMENT, kind: "acceptance" },
  ]);
  assert.deepEqual(
    distributedRequirementHints(ledger, FORK_DISTRIBUTED_OWNERSHIP, ["req-fork", "req-narrow", "req-missing"]),
    // #1519 (review): the hints carry the FULL seam objects — the trusted
    // owner/test patterns ride with each seam name, sorted deterministically.
    [{
      requirementId: "req-fork",
      groups: [
        { name: "feature-defaults", owners: ["src/fork/feature-defaults.ts"], tests: ["tests-v3/fork-feature-defaults.test.ts"] },
        { name: "privileged-checkout", owners: ["src/fork/privileged-checkout.ts"], tests: ["tests-v3/fork-privileged-checkout.test.ts"] },
        { name: "secret-boundary", owners: ["src/fork/secret-boundary.ts"], tests: ["tests-v3/fork-secret-boundary.test.ts"] },
      ],
    }],
  );
});

test("#962.15: prompt hints append seam names, while empty hints preserve the no-hints prompt byte-for-byte", () => {
  const dir = mkdtempSync(join(tmpdir(), "req-trace-distributed-prompt-"));
  try {
    writeFileSync(join(dir, "requirement-ledger-present.txt"), "1\n");
    const workspace = workspaceAt(dir);
    const base = { systemPrompt: "BASE", isDefault: true, addendum: "" };
    // #1519 (review): the hints carry full seam objects; the prompt line
    // still renders the seam NAMES only.
    const hints = [{
      requirementId: "req-fork",
      groups: [
        { name: "privileged-checkout", owners: ["src/fork/privileged-checkout.ts"], tests: [] },
        { name: "feature-defaults", owners: [], tests: ["tests-v3/fork-feature-defaults.test.ts"] },
        { name: "secret-boundary", owners: [], tests: [] },
      ],
    }];
    const hinted = applyRequirementTraceFragment(base, workspace, true, undefined, ["req-fork"], hints).systemPrompt;
    const withoutHints = applyRequirementTraceFragment(base, workspace, true, undefined, ["req-fork"]).systemPrompt;
    const emptyHints = applyRequirementTraceFragment(base, workspace, true, undefined, ["req-fork"], []).systemPrompt;
    assert.match(hinted, /Distributed requirements.*`req-fork` → privileged-checkout, feature-defaults, secret-boundary/);
    assert.equal(emptyHints, withoutHints);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#962.17: claim-supplied groups cannot promote a narrow requirement", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, "src/source-sha-check.ts", [
      "if (record.sourceSha !== context.sourceSha) throw new Error('source SHA mismatch');",
    ]);
    const trace = validateRequirementTrace(
      [metTraceClaim(
        "req-sha",
        [{ file: "src/source-sha-check.ts", line: 1 }],
        [VALID_TEST_LOCATION],
        { groups: [{ name: "invented-seam", owners: ["src/**"] }] },
      )],
      traceLedger("req-sha", SOURCE_SHA_REQUIREMENT),
      workspace,
      undefined,
      { ownership: [{ match: ["source", "sha"], owners: ["src/source-sha-check.ts"] }] },
    );
    assert.equal(trace.rows[0]?.disposition, "met");
    assert.deepEqual(trace.rows[0]?.notes, []);
    assert.equal(trace.incomplete, false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#962.19: distributed prompt hints respect the 20-requirement cap", () => {
  const count = MAX_DISTRIBUTED_HINTS + 1;
  const entries = Array.from({ length: count }, (_unused, index) => ({
    id: `req-distributed-${index}`,
    text: `Distributed topology-${index} must hold.`,
    kind: "normative",
  }));
  const ownership: RequirementOwnership[] = entries.map((_entry, index) => ({
    match: [`topology-${index}`],
    owners: [`src/topology/${index}.ts`],
    groups: [
      { name: `seam-${index}-a`, owners: [`src/topology/${index}-a.ts`], tests: [] },
      { name: `seam-${index}-b`, owners: [`src/topology/${index}-b.ts`], tests: [] },
    ],
  }));
  const ledger = ledgerWith(entries);
  const scopeIds = entries.map((entry) => entry.id);
  const hints = distributedRequirementHints(ledger, ownership, scopeIds);
  assert.equal(hints.length, MAX_DISTRIBUTED_HINTS);

  const dir = mkdtempSync(join(tmpdir(), "req-trace-hint-cap-"));
  try {
    writeFileSync(join(dir, "requirement-ledger-present.txt"), "1\n");
    const state = applyRequirementTraceFragment(
      { systemPrompt: "BASE", isDefault: true, addendum: "" },
      workspaceAt(dir),
      true,
      undefined,
      scopeIds,
      hints,
    );
    const hintLine = state.systemPrompt.split("\n").find((line) => line.startsWith("Distributed requirements"));
    assert.ok(hintLine);
    assert.equal((hintLine.match(/→/g) ?? []).length, MAX_DISTRIBUTED_HINTS);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#962.20: hostile requirement ids and seam names are neutralized in prompt and rendering", () => {
  const workspace = makeWorkspace();
  const dir = mkdtempSync(join(tmpdir(), "req-trace-hostile-seam-"));
  const hostileId = "req-\u0001bad`tick";
  const hostileGroup = "secret`-boundary";
  try {
    writeFile(workspace, "src/hostile/one.ts", ["if (secret !== safeSecret) throw new Error('mismatch');"]);
    writeFile(workspace, "src/hostile/two.ts", ["if (boundary !== safeBoundary) throw new Error('mismatch');"]);
    writeFile(workspace, "tests/hostile-one.test.ts", ["assert.equal(secret, safeSecret);"]);
    writeFile(workspace, "tests/hostile-two.test.ts", ["assert.equal(boundary, safeBoundary);"]);
    const ownership: RequirementOwnership[] = [{
      match: ["untrusted", "content", "data"],
      owners: ["src/hostile/one.ts", "src/hostile/two.ts"],
      groups: [
        { name: hostileGroup, owners: ["src/hostile/one.ts"], tests: [] },
        { name: "safe-seam", owners: ["src/hostile/two.ts"], tests: ["tests/hostile-two.test.ts"] },
      ],
    }];
    const ledger = traceLedger(hostileId, STANDARDS_UNTRUSTED);
    const hints = distributedRequirementHints(ledger, ownership, [hostileId]);
    assert.equal(hints.length, 1);

    writeFileSync(join(dir, "requirement-ledger-present.txt"), "1\n");
    const prompt = applyRequirementTraceFragment(
      { systemPrompt: "BASE", isDefault: true, addendum: "" },
      workspaceAt(dir),
      true,
      undefined,
      undefined,
      hints,
    ).systemPrompt;
    assert.equal(prompt.includes("\u0001"), false);
    assert.equal(prompt.includes(hostileId), false);
    assert.equal(prompt.includes("bad`tick"), false);
    assert.equal(prompt.includes("secret`-boundary"), false);

    const trace = validateRequirementTrace(
      [{
        requirement_id: hostileId,
        disposition: "met",
        enforcement: [
          { file: "src/hostile/one.ts", line: 1 },
          { file: "src/hostile/two.ts", line: 1 },
        ],
        test: [
          { file: "tests/hostile-one.test.ts", line: 1 },
          { file: "tests/hostile-two.test.ts", line: 1 },
        ],
        reason: "the trusted seams are cited",
      }],
      ledger,
      workspace,
      undefined,
      { ownership },
    );
    // #1658: the per-seam TEST demand is gone — enforcement-seam coverage
    // alone settles the row, so this fully-cited distributed row is met.
    assert.equal(trace.rows[0]?.disposition, "met");
    assert.equal(trace.rows[0]?.resolution, "confirmed");

    const failedTrace = {
      ...trace,
      incomplete: true,
      rows: [{
        requirement_id: hostileId,
        disposition: "unverifiable",
        resolution: "unresolved",
        materiality: "material",
        enforcement: [{ file: "src/hostile/one.ts", line: 1 }],
        test: [],
        reason: "missing a seam",
        proof: "distributed",
        notes: [`distributed-enforcement-group-uncovered:${hostileGroup}`],
      }],
      summary: { confirmed_unmet: [], unmet_claimed: [], unresolved_material: [hostileId], unresolved_advisory: [], total_rows: 1 },
    };
    const rendered = renderRequirementTraceMarkdown(failedTrace);
    assert.equal(rendered.includes("secret`-boundary"), false);
    assert.equal(rendered.includes("\u0001"), false);
    assert.equal(rendered.includes("bad`tick"), false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#962.22: topology overflow fails closed despite a complete five-seam proof", () => {
  const workspace = makeWorkspace();
  try {
    const groups = Array.from({ length: 5 }, (_unused, index) => {
      const seam = `seam-${index + 1}`;
      const enforcementFile = `src/overflow/${seam}.ts`;
      const testFile = `tests-v3/overflow/${seam}.test.ts`;
      writeFile(workspace, enforcementFile, ["if (topology !== expectedTopology) throw new Error('mismatch');"]);
      writeFile(workspace, testFile, ["assert.ok(topology);"]);
      return { name: seam, owners: [enforcementFile], tests: [testFile] };
    });
    const trace = validateRequirementTrace(
      [metTraceClaim(
        "req-overflow",
        groups.map((group) => ({ file: group.owners[0]!, line: 1 })),
        groups.map((group) => ({ file: group.tests[0]!, line: 1 })),
      )],
      traceLedger("req-overflow", "Overflow topology enforcement must remain protected."),
      workspace,
      undefined,
      { ownership: [{ match: ["overflow", "topology"], owners: ["src/overflow/**"], groups }] },
    );
    assert.equal(trace.rows[0]?.disposition, "unverifiable");
    assert.deepEqual(trace.rows[0]?.notes, ["distributed-topology-overflow"]);
    assert.equal(trace.rows[0]?.materiality, "material");
    assert.equal(trace.incomplete, false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#962.23: distributed hints keep overflowed requirements so the plan classifies them distributed", () => {
  const overflowGroups = Array.from({ length: 5 }, (_unused, index) => ({
    name: `overflow-seam-${index + 1}`,
    owners: [`src/overflow/seam-${index + 1}.ts`],
    tests: [`tests-v3/overflow/seam-${index + 1}.test.ts`],
  }));
  const ownership: RequirementOwnership[] = [
    { match: ["overflow", "topology"], owners: ["src/overflow/**"], groups: overflowGroups },
    ...FORK_DISTRIBUTED_OWNERSHIP,
  ];
  const ledger = ledgerWith([
    { id: "req-overflow", text: "Overflow topology must remain protected.", kind: "normative" },
    { id: "req-fork", text: STANDARDS_FORK, kind: "normative" },
  ]);
  // #1519 (review): the validator classifies an overflow-topology requirement
  // DISTRIBUTED (`isDistributed` is computed before the overflow gate forces
  // the row unverifiable), so the hints must keep it — dropping it made the
  // plan budget runtime-shape attempts the validator's per-seam demand never
  // asked for.
  assert.deepEqual(
    distributedRequirementHints(ledger, ownership, ["req-overflow", "req-fork"]),
    [
      {
        requirementId: "req-overflow",
        groups: overflowGroups.map((group) => ({ name: group.name, owners: [...group.owners], tests: [...group.tests] })),
      },
      {
        requirementId: "req-fork",
        groups: [
          { name: "feature-defaults", owners: ["src/fork/feature-defaults.ts"], tests: ["tests-v3/fork-feature-defaults.test.ts"] },
          { name: "privileged-checkout", owners: ["src/fork/privileged-checkout.ts"], tests: ["tests-v3/fork-privileged-checkout.test.ts"] },
          { name: "secret-boundary", owners: ["src/fork/secret-boundary.ts"], tests: ["tests-v3/fork-secret-boundary.test.ts"] },
        ],
      },
    ],
  );
});

test("#962.24: parseRequirementOwners caps declared groups and warns with dropped names", () => {
  const groups = Array.from({ length: MAX_DECLARED_GROUPS_PER_RULE + 1 }, (_unused, index) => {
    const name = `group-${String(index + 1).padStart(2, "0")}`;
    return [
      `      - name: ${name}`,
      `        owners:`,
      `          - src/groups/${name}.ts`,
      `        tests:`,
      `          - tests/groups/${name}.test.ts`,
    ];
  }).flat();
  const parsed = parseRequirementOwners([
    "requirements:",
    "  distributed-rule:",
    "    owners:",
    "      - src/groups/owner.ts",
    "    groups:",
    ...groups,
  ].join("\n"), ".github/pr-reviewer-owners.yml");
  assert.ok(!("malformed" in parsed));
  if ("malformed" in parsed) return;
  assert.equal(parsed.rules[0]?.groups?.length, MAX_DECLARED_GROUPS_PER_RULE);
  assert.ok(parsed.warnings.some((warning) =>
    warning.includes(`exceeds ${MAX_DECLARED_GROUPS_PER_RULE} declared groups`) && warning.includes("dropped: group-17"),
  ), JSON.stringify(parsed.warnings));
});

// ── #985: deterministic structural-state proofs ─────────────────────────

test("#985: a satisfied structural negative-state claim needs no test", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, ".dockerignore", ["node_modules/", "dist/"]);
    const ledger = ledgerWith([{ id: "req-ignore", text: "`.dockerignore` must not exclude `assets/`", kind: "acceptance" }]);
    const claims = [{
      requirement_id: "req-ignore",
      disposition: "met",
      enforcement: [{ file: ".dockerignore", line: 1 }],
      test: [],
      reason: "assets/ is not excluded by the ignore file",
    }];
    const trace = validateRequirementTrace(claims, ledger, workspace);
    assert.equal(trace.rows[0]?.disposition, "met");
    assert.equal(trace.rows[0]?.proof, "structural_state");
    assert.deepEqual(trace.rows[0]?.notes, []);
    assert.equal(trace.incomplete, false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: a met structural trace does not withhold approval", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, ".dockerignore", ["node_modules/", "dist/"]);
    const ledger = ledgerWith([{ id: "req-ignore", text: "`.dockerignore` must not exclude `assets/`", kind: "acceptance" }]);
    const claims = [{
      requirement_id: "req-ignore",
      disposition: "met",
      enforcement: [{ file: ".dockerignore", line: 1 }],
      test: [],
      reason: "assets/ is not excluded by the ignore file",
    }];
    const art = artifact({ requirement_coverage: claims });
    const result = applyRequirementTraceEnforcement(art, { enabled: true, ledger, workspace });
    assert.equal(result.trace.rows[0]?.disposition, "met");
    assert.notEqual(art.requirement_trace_incomplete, true);
    assert.notEqual(art.required_checks, "incomplete");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: a structural negative-state claim is refuted by an excluding entry", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, ".dockerignore", ["node_modules/", "assets/"]);
    const ledger = ledgerWith([{ id: "req-ignore", text: "`.dockerignore` must not exclude `assets/`", kind: "acceptance" }]);
    const claims = [{
      requirement_id: "req-ignore",
      disposition: "met",
      enforcement: [{ file: ".dockerignore", line: 1 }],
      test: [],
      reason: "assets/ should not be excluded",
    }];
    const trace = validateRequirementTrace(claims, ledger, workspace);
    assert.equal(trace.rows[0]?.disposition, "unverifiable");
    assert.ok(trace.rows[0]?.notes.includes("structural-proof-unconfirmed"));
    assert.equal(trace.incomplete, true);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: a satisfied structural positive-state claim needs no test", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, "package.json", ['{"dependencies":{"left-pad":"1.0.0"}}']);
    const ledger = ledgerWith([{ id: "req-package", text: "`package.json` must contain `left-pad`", kind: "acceptance" }]);
    const claims = [{
      requirement_id: "req-package",
      disposition: "met",
      enforcement: [{ file: "package.json", line: 1 }],
      test: [],
      reason: "left-pad is listed in package.json",
    }];
    const trace = validateRequirementTrace(claims, ledger, workspace);
    assert.equal(trace.rows[0]?.disposition, "met");
    assert.equal(trace.rows[0]?.proof, "structural_state");
    assert.deepEqual(trace.rows[0]?.notes, []);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: a structural positive-state claim is refuted when its literal is absent", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, "package.json", ['{"dependencies":{"left-pad":"1.0.0"}}']);
    const ledger = ledgerWith([{ id: "req-package", text: "`package.json` must contain `right-pad`", kind: "acceptance" }]);
    const claims = [{
      requirement_id: "req-package",
      disposition: "met",
      enforcement: [{ file: "package.json", line: 1 }],
      test: [],
      reason: "right-pad is listed in package.json",
    }];
    const trace = validateRequirementTrace(claims, ledger, workspace);
    assert.equal(trace.rows[0]?.disposition, "unverifiable");
    assert.ok(trace.rows[0]?.notes.includes("structural-proof-unconfirmed"));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: a structural requirement that explicitly demands a test needs one", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, ".dockerignore", ["node_modules/", "dist/"]);
    const text = "`.dockerignore` must not exclude `assets/` and must be covered by a regression test";
    const ledger = ledgerWith([{ id: "req-ignore-test", text, kind: "acceptance" }]);
    const claims = [{
      requirement_id: "req-ignore-test",
      disposition: "met",
      enforcement: [{ file: ".dockerignore", line: 1 }],
      test: [],
      reason: "assets/ is absent from the ignore file",
    }];
    const trace = validateRequirementTrace(claims, ledger, workspace);
    assert.equal(trace.rows[0]?.proof, "structural_state");
    assert.equal(trace.rows[0]?.disposition, "unverifiable");
    assert.ok(trace.rows[0]?.notes.includes("downgraded-no-valid-test-location"));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: an explicitly test-required structural claim passes with a valid test citation", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, ".dockerignore", ["node_modules/", "dist/"]);
    const text = "`.dockerignore` must not exclude `assets/` and must be covered by a regression test";
    const ledger = ledgerWith([{ id: "req-ignore-test", text, kind: "acceptance" }]);
    const claims = [{
      requirement_id: "req-ignore-test",
      disposition: "met",
      enforcement: [{ file: ".dockerignore", line: 1 }],
      test: [VALID_TEST_LOCATION],
      reason: "assets/ is absent and a regression test covers the rule",
    }];
    const trace = validateRequirementTrace(claims, ledger, workspace);
    assert.equal(trace.rows[0]?.disposition, "met");
    assert.equal(trace.rows[0]?.proof, "structural_state");
    assert.deepEqual(trace.rows[0]?.notes, []);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: naming a source file keeps the requirement on the strict path", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = ledgerWith([{ id: "req-source", text: "`src/real.ts` must contain `foo`", kind: "acceptance" }]);
    const claims = [{
      requirement_id: "req-source",
      disposition: "met",
      enforcement: [{ file: "src/real.ts", line: 1 }],
      test: [],
      reason: "foo is present in the source file",
    }];
    const trace = validateRequirementTrace(claims, ledger, workspace);
    assert.equal(trace.rows[0]?.proof, "runtime_behavior");
    // #1658: the classifier-null requirement is ordinary runtime behavior —
    // its met claim stands on the location-valid citation alone.
    assert.equal(trace.rows[0]?.disposition, "met");
    assert.equal(trace.rows[0]?.resolution, "evidenced");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: a subordinate-clause negation is not structural state", () => {
  const workspace = makeWorkspace();
  try {
    const text = "The loader must fail when `config.yaml` does not contain `api_key`";
    const ledger = ledgerWith([{ id: "req-loader", text, kind: "acceptance" }]);
    const trace = validateRequirementTrace([], ledger, workspace);
    assert.equal(trace.rows[0]?.proof, "runtime_behavior");
    assert.equal(trace.rows[0]?.disposition, "unverifiable");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: an unquoted literal cannot create a vacuous structural claim", () => {
  const workspace = makeWorkspace();
  try {
    const text = "`config/production.yaml` must omit debug logging";
    const ledger = ledgerWith([{ id: "req-config", text, kind: "acceptance" }]);
    const trace = validateRequirementTrace([], ledger, workspace);
    assert.equal(trace.rows[0]?.proof, "runtime_behavior");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: an extensionless script is not a structural-state file target", () => {
  const workspace = makeWorkspace();
  try {
    const text = "`scripts/entrypoint` must not include `curl`";
    const ledger = ledgerWith([{ id: "req-script", text, kind: "acceptance" }]);
    const trace = validateRequirementTrace([], ledger, workspace);
    assert.equal(trace.rows[0]?.proof, "runtime_behavior");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: a matching gitignore glob prevents a negative-state proof", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, ".gitignore", ["**/dist/"]);
    const ledger = ledgerWith([{ id: "req-ignore", text: "`.gitignore` must not list `dist/`", kind: "acceptance" }]);
    const claims = [{
      requirement_id: "req-ignore",
      disposition: "met",
      enforcement: [{ file: ".gitignore", line: 1 }],
      test: [],
      reason: "dist/ is not listed literally",
    }];
    const trace = validateRequirementTrace(claims, ledger, workspace);
    assert.equal(trace.rows[0]?.proof, "structural_state");
    assert.equal(trace.rows[0]?.disposition, "unverifiable");
    assert.ok(trace.rows[0]?.notes.includes("structural-proof-unconfirmed"));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: an un-ignore pattern does not count as an exclusion", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, ".gitignore", ["!assets/"]);
    const ledger = ledgerWith([{ id: "req-ignore", text: "`.gitignore` must not exclude `assets/`", kind: "acceptance" }]);
    const claims = [{
      requirement_id: "req-ignore",
      disposition: "met",
      enforcement: [{ file: ".gitignore", line: 1 }],
      test: [],
      reason: "assets/ is explicitly un-ignored",
    }];
    const trace = validateRequirementTrace(claims, ledger, workspace);
    assert.equal(trace.rows[0]?.disposition, "met");
    assert.equal(trace.rows[0]?.proof, "structural_state");
    assert.deepEqual(trace.rows[0]?.notes, []);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: a citation to the wrong file cannot prove a structural state", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, "package.json", ['{"private":true}']);
    writeFile(workspace, "tests/fixtures/package.json", ['{"dependencies":{"left-pad":"1.0.0"}}']);
    const ledger = ledgerWith([{ id: "req-package", text: "Root `package.json` must not list `left-pad`", kind: "acceptance" }]);
    const claims = [{
      requirement_id: "req-package",
      disposition: "met",
      enforcement: [{ file: "tests/fixtures/package.json", line: 1 }],
      test: [],
      reason: "the fixture package lists left-pad",
    }];
    const trace = validateRequirementTrace(claims, ledger, workspace);
    assert.equal(trace.rows[0]?.disposition, "unverifiable");
    // The citation must name the file the requirement names, so a citation to
    // a different (fixture) file is no valid enforcement location at all.
    assert.ok(trace.rows[0]?.notes.includes("downgraded-no-valid-enforcement-location"));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: existence and absence assertions are checked against the workspace", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, "package.json", ['{"private":true}']);
    const existsLedger = ledgerWith([{ id: "req-exists", text: "`package.json` must exist", kind: "acceptance" }]);
    const existsClaims = [{
      requirement_id: "req-exists",
      disposition: "met",
      enforcement: [{ file: "package.json", line: 1 }],
      test: [],
      reason: "package.json exists in the checkout",
    }];
    const existsTrace = validateRequirementTrace(existsClaims, existsLedger, workspace);
    assert.equal(existsTrace.rows[0]?.proof, "structural_state");
    assert.equal(existsTrace.rows[0]?.disposition, "met");

    const absentLedger = ledgerWith([{ id: "req-absent", text: "`package.json` must be absent", kind: "acceptance" }]);
    const absentClaims = [{
      requirement_id: "req-absent",
      disposition: "met",
      enforcement: [{ file: "package.json", line: 1 }],
      test: [],
      reason: "package.json is absent",
    }];
    const absentTrace = validateRequirementTrace(absentClaims, absentLedger, workspace);
    assert.equal(absentTrace.rows[0]?.proof, "structural_state");
    assert.equal(absentTrace.rows[0]?.disposition, "unverifiable");
    assert.ok(absentTrace.rows[0]?.notes.includes("structural-proof-unconfirmed"));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: every trace row has a proof kind and out-of-scope rows are not applicable", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = {
      requirements: [
        { id: "req-issue", text: SOURCE_SHA_REQUIREMENT, kind: "acceptance", provenance: [{ source: "linked_issues", ref: "#985", line: 1 }] },
        { id: "req-package", text: "`package.json` must contain `left-pad`", kind: "normative", provenance: [{ source: "standards", ref: "AGENTS.md", line: 2 }] },
      ],
    };
    const changed = changedSubjectText("+  const unrelated = true;\n", ["src/unrelated.ts"]);
    const trace = validateRequirementTrace([], ledger, workspace, changed);
    assert.equal(trace.rows.length, 2);
    assert.ok(trace.rows.every((row) => typeof row.proof === "string" && row.proof.length > 0));
    assert.equal(trace.rows.find((row) => row.requirement_id === "req-package")?.proof, "not_applicable");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: exported proof classifiers pin polarity, vetoes, and explicit test demands", () => {
  assert.deepEqual(structuralStateClaim("`package.json` must contain `left-pad`"), {
    file: "package.json", literal: "left-pad", presence: true, mode: "content",
  });
  assert.deepEqual(structuralStateClaim("`package.json` must not contain `left-pad`"), {
    file: "package.json", literal: "left-pad", presence: false, mode: "content",
  });
  assert.deepEqual(structuralStateClaim("`.gitignore` must omit `dist/`"), {
    file: ".gitignore", literal: "dist/", presence: false, mode: "content",
  });
  assert.deepEqual(structuralStateClaim("`.gitignore` must not omit `dist/`"), {
    file: ".gitignore", literal: "dist/", presence: true, mode: "content",
  });
  assert.equal(structuralStateClaim("The loader must fail when `config.yaml` does not contain `api_key`"), null);
  assert.equal(structuralStateClaim("`config/production.yaml` must omit debug logging"), null);
  assert.equal(explicitlyRequiresTest("`.dockerignore` must not exclude `assets/`"), false);
  assert.equal(explicitlyRequiresTest("`.dockerignore` must not exclude `assets/` and must be covered by a regression test"), true);
});

test("#1702/#1703: a CI test leg is not an explicit demand to provide regression tests", () => {
  const text = "Keep CI producer and consumer decision identities synchronized; original/bounded name identity drift must refuse evidence rather than discard a material test leg.";
  const id = "req-67157c1f302f";
  assert.equal(explicitlyRequiresTest(text), false, "a test leg is an artifact to retain, not a new test requirement");
  assert.equal(explicitlyRequiresTest(text + " It must be covered by regression tests."), true,
    "a separate explicit test demand must not be lost");
  assert.equal(explicitlyRequiresTest("The updated logic must have unit tests."), true);

  const workspace = makeWorkspace();
  try {
    writeFile(workspace, "src/gates/ci-wait.ts", [
      "function renderCiEvidenceOutput() {",
      "  if (ciCheckIdentity(originalName) !== ciCheckIdentity(boundedName)) return '';",
      "}",
    ]);
    const claim = {
      requirement_id: id, disposition: "met", reason: "the producer refuses an identity-changing truncated name",
      enforcement: [{ file: "src/gates/ci-wait.ts", line: 2 }],
      test: [],
    };
    const accepted = validateRequirementTrace([claim], ledgerWith([{ id, text, kind: "acceptance" }]), workspace);
    assert.equal(accepted.rows[0]?.proof, "runtime_behavior");
    assert.equal(accepted.rows[0]?.disposition, "met");
    assert.equal(accepted.rows[0]?.resolution, "evidenced");
    assert.equal(accepted.summary.unresolved_material.length, 0);
    assert.equal(finalTraceFailureLog(accepted), "");

    const noCitation = validateRequirementTrace([{ ...claim, enforcement: [] }],
      ledgerWith([{ id, text, kind: "acceptance" }]), workspace);
    assert.equal(noCitation.rows[0]?.disposition, "unverifiable");
    assert.equal(noCitation.rows[0]?.materiality, "material");
    assert.ok(noCitation.rows[0]?.notes.includes("downgraded-no-valid-enforcement-location"));
    assert.match(finalTraceFailureLog(noCitation), /downgraded-no-valid-enforcement-location/);

    const actualTestDemand = validateRequirementTrace([claim],
      ledgerWith([{ id, text: text + " It must be covered by regression tests.", kind: "acceptance" }]), workspace);
    assert.equal(actualTestDemand.rows[0]?.proof, "test_required");
    assert.ok(actualTestDemand.rows[0]?.notes.includes("downgraded-no-valid-test-location"));
    assert.equal(actualTestDemand.rows[0]?.materiality, "material");
    const tested = validateRequirementTrace([{ ...claim, test: [VALID_TEST_LOCATION] }],
      ledgerWith([{ id, text: text + " It must be covered by regression tests.", kind: "acceptance" }]), workspace);
    assert.equal(tested.rows[0]?.disposition, "met");

    const declaredUnknown = validateRequirementTrace([{
      requirement_id: id, status: "unknown", evidence: [], reason: "the reviewer did not verify this",
    }], ledgerWith([{ id, text, kind: "acceptance" }]), workspace);
    assert.equal(declaredUnknown.rows[0]?.materiality, "material");
    assert.ok(declaredUnknown.rows[0]?.notes.includes("model-declared-unknown"));
    assert.match(finalTraceFailureLog(declaredUnknown), /model-declared-unknown/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1703 replay: test-first linked acceptance demands both code and test provenance", () => {
  const id = "req-515fd367d6b3";
  const text = "Regression tests must cover this exact producer/consumer identity requirement, the critical negative variants (missing either side, unrelated names, invalid/stale citations, incompletely verified behavior), and any adjusted repair fallback/diagnostics.";
  const otherId = "req-9d075d469102";
  const otherText = "Tests for stale/mismatched head, red sibling, pending/skipped/neutral sibling, scope-limited jobs, `test report`, `coverage`, `upload tests`, `lint tests`, and a combined job that does not actually denote test execution.";
  assert.equal(explicitlyRequiresTest(text), true);
  assert.equal(explicitlyRequiresTest(otherText), true);
  assert.equal(explicitlyRequiresTest("Keep the CI test leg on the reviewed head."), false);
  assert.equal(explicitlyRequiresTest("The test suite must pass on CI."), false,
    "test execution outcome is not a demand for new regression tests");

  const workspace = makeWorkspace();
  try {
    writeFile(workspace, "src/gates/ci-wait.ts", [
      "function renderCiEvidenceOutput(name: string) {",
      "  if (ciCheckIdentity(name) !== ciCheckIdentity(name.slice(0, 200))) return '';",
      "}",
    ]);
    const ledger = ledgerWith([{ id, text, kind: "acceptance" }, { id: otherId, text: otherText, kind: "acceptance" }]);
    const coverage = (source: string, testPath: string, status: string = "satisfied") => ({
      requirement_id: id, status,
      evidence: [
        { kind: "file", ref: source, detail: "original and bounded names are compared" },
        { kind: "test", ref: testPath, detail: "regression tests exercise identity drift" },
      ],
    });
    const valid = validateRequirementTrace([
      coverage("src/gates/ci-wait.ts:2", "tests/real.test.ts:1"),
      { requirement_id: otherId, status: "satisfied", evidence: [
        { kind: "file", ref: "src/gates/ci-wait.ts:2", detail: "producer retains evidence" },
        { kind: "test", ref: "tests/real.test.ts:1", detail: "negative suite cases" },
      ] },
    ], ledger, workspace);
    assert.deepEqual(valid.rows.map(row => [row.proof, row.disposition]), [
      ["test_required", "met"], ["test_required", "met"],
    ]);

    // Explicit enforcement/test locations let us test each validator side
    // independently. The wire's 'test' kind may also be a primary code
    // provenance for test-only requirements, so using it to simulate a
    // missing implementation citation would be a false negative control.
    const additive = (source: string, testPath: string) => ({
      requirement_id: id, disposition: "met", reason: "claimed implementation and tests",
      enforcement: source ? [{ file: source.split(":")[0], line: Number(source.split(":")[1]) }] : [],
      test: testPath ? [{ file: testPath.split(":")[0], line: Number(testPath.split(":")[1]) }] : [],
    });
    const variants = [
      ["missing enforcement", additive("", "tests/real.test.ts:1"), "downgraded-no-valid-enforcement-location"],
      ["missing test", additive("src/gates/ci-wait.ts:2", ""), "downgraded-no-valid-test-location"],
      ["nonexistent enforcement", additive("src/gates/absent.ts:2", "tests/real.test.ts:1"), "downgraded-no-valid-enforcement-location"],
      ["stale enforcement line", additive("src/gates/ci-wait.ts:999", "tests/real.test.ts:1"), "downgraded-no-valid-enforcement-location"],
      ["nonexistent test", additive("src/gates/ci-wait.ts:2", "tests/absent.test.ts:1"), "downgraded-no-valid-test-location"],
      ["stale test line", additive("src/gates/ci-wait.ts:2", "tests/real.test.ts:999"), "downgraded-no-valid-test-location"],
    ] as const;
    for (const [label, claim, note] of variants) {
      const result = validateRequirementTrace([claim], ledgerWith([{ id, text, kind: "acceptance" }]), workspace);
      assert.equal(result.rows[0]?.disposition, "unverifiable", label);
      assert.equal(result.rows[0]?.materiality, "material", label);
      assert.ok(result.rows[0]?.notes.includes(note), label);
      assert.match(finalTraceFailureLog(result), /final unresolved=1\/1/, label);
    }
    // A citation merely points at a file. The model must assess relevance;
    // no validator shortcut may upgrade a declared unknown using unrelated
    // otherwise well-formed refs.
    const notVerified = validateRequirementTrace([
      coverage("src/real.ts:1", "tests/real.test.ts:1", "unknown"),
    ], ledgerWith([{ id, text, kind: "acceptance" }]), workspace);
    assert.equal(notVerified.rows[0]?.disposition, "unverifiable");
    assert.equal(notVerified.rows[0]?.materiality, "material");
    assert.ok(notVerified.rows[0]?.notes.includes("model-declared-unknown"));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

// ── #1724: material unknowns on clean investigated heads ─────────────────
// The organic failure (PR #1720, review 5962748190, head e059b3ab, run
// 44369814117): the model's wire decision for the linked-issue requirement
// "Both webhook and polling must converge to one review generation per PR
// head/config/installation…" was `status: "unknown"` with a `file` evidence
// ref and NO detail, so the fold produced `unverifiable` with the notes
// `coverage-status-mapped,model-declared-unknown,missing-reason` — a material
// unresolved row that surfaced no explanation of what was not verified. The
// disposition layer correctly withheld approval, but the published trace gave
// nobody anything actionable. The validator's floor closes exactly that: the
// row stays unresolved (fail closed) and the reason now names what was not
// verified and the next check.

/** The exact #1720 requirement (reconstructed deterministically from the
 * linked issue #1719 body with the shipped ledger extractor; the content-id
 * matches the organic run's trace row). */
const WEBHOOK_POLL_CONVERGENCE_TEXT =
  "Both webhook and polling must converge to **one review generation per PR head/config/installation**, and rejected handoffs release reservations so later sweeps retry.";
const WEBHOOK_POLL_CONVERGENCE_ID = "req-2817f59a6e38";

test("#1724: an unexplained wire unknown on a material row keeps its notes and gains a specific missing-reason (the #1720 shape)", () => {
  const workspace = makeWorkspace();
  try {
    // The cited enforcement location resolves at head (the model read this
    // file in the organic run), but the decision carries no explanation.
    const mainLines = Array.from({ length: 470 }, (_, i) => `// line ${i + 1}`);
    writeFile(workspace, "src/controller/main.ts", mainLines);
    const ledger = ledgerWith([{ id: WEBHOOK_POLL_CONVERGENCE_ID, text: WEBHOOK_POLL_CONVERGENCE_TEXT, kind: "normative" }]);
    const trace = validateRequirementTrace([
      {
        requirement_id: WEBHOOK_POLL_CONVERGENCE_ID,
        status: "unknown",
        evidence: [{ kind: "file", ref: "src/controller/main.ts:469" }],
      },
    ], ledger, workspace);
    const row = trace.rows[0]!;
    // The organic fold result is preserved exactly — the row is still a
    // material unresolved unknown and the validator notes are unchanged.
    assert.equal(row.disposition, "unverifiable");
    assert.equal(row.proof, "runtime_behavior");
    assert.equal(row.resolution, "unresolved");
    assert.equal(row.materiality, "material");
    for (const note of ["coverage-status-mapped", "model-declared-unknown", "missing-reason"]) {
      assert.ok(row.notes.includes(note), `note ${note} must survive: ${JSON.stringify(row.notes)}`);
    }
    assert.deepEqual(trace.summary.unresolved_material, [WEBHOOK_POLL_CONVERGENCE_ID]);
    assert.equal(trace.incomplete, false, "a coverage gap is never a mechanical refutation");
    // The floor: the row no longer exits with an empty reason — the
    // explanation is bounded, deterministic, and actionable.
    assert.ok(row.reason !== "", "an unexplained unknown must not render with no reason");
    assert.ok(row.reason.length <= 300, `the synthesized reason is bounded: ${row.reason.length}`);
    assert.match(row.reason, /unknown without naming what was not verified/);
    assert.match(row.reason, /resolve at reviewed head but carry no stated conclusion/);
    assert.match(row.reason, /next check:/);
    // The published trace section surfaces the same explanation.
    const rendered = renderRequirementTraceMarkdown(trace);
    assert.match(rendered, /unknown without naming what was not verified/);
    assert.match(rendered, /src\/controller\/main\.ts:469/);
    // The Actions-log diagnostic keeps its exact organic shape.
    assert.match(finalTraceFailureLog(trace), /req-2817f59a6e38:unverifiable\/runtime_behavior\[coverage-status-mapped,model-declared-unknown,missing-reason\]/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1724 positive: a genuinely relevant cited source and pre-existing test produce a fully reasoned validated material disposition without new tests", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, "src/controller/main.ts", [
      "// reconcile startup block",
      "function startReconciliation() {",
      "  for (const head of openPrHeads()) acquireGeneration(head);",
      "}",
    ]);
    writeFile(workspace, "tests-v3/controller-daemon.test.ts", [
      "test('webhook and poll converge to one generation per head', () => {});",
    ]);
    const ledger = ledgerWith([{ id: WEBHOOK_POLL_CONVERGENCE_ID, text: WEBHOOK_POLL_CONVERGENCE_TEXT, kind: "normative" }]);
    // The reviewer read the implementation and the PRE-EXISTING convergence
    // tests and asserts the behavior holds. No new test is demanded: a
    // runtime row's proof is the resolvable enforcement citation plus the
    // reviewer's own assessment.
    const satisfied = validateRequirementTrace([
      {
        requirement_id: WEBHOOK_POLL_CONVERGENCE_ID,
        status: "satisfied",
        evidence: [
          { kind: "file", ref: "src/controller/main.ts:3", detail: "reconciliation acquires one generation per head/config/installation" },
          { kind: "test", ref: "tests-v3/controller-daemon.test.ts:1", detail: "pre-existing convergence tests prove one job per generation" },
        ],
      },
    ], ledger, workspace);
    const row = satisfied.rows[0]!;
    assert.equal(row.disposition, "met");
    assert.equal(row.resolution, "evidenced");
    assert.equal(row.materiality, "advisory");
    assert.equal(row.proof, "runtime_behavior");
    assert.deepEqual(satisfied.summary.unresolved_material, []);
    assert.equal(finalTraceFailureLog(satisfied), "", "a fully evidenced disposition produces no unresolved diagnostic");
    // Without a test citation the row still resolves: the requirement's own
    // text does not demand a regression test.
    const noTestCitation = validateRequirementTrace([
      {
        requirement_id: WEBHOOK_POLL_CONVERGENCE_ID,
        status: "satisfied",
        evidence: [{ kind: "file", ref: "src/controller/main.ts:3", detail: "the generation identity is acquired once per head" }],
      },
    ], ledger, workspace);
    assert.equal(noTestCitation.rows[0]?.disposition, "met");
    assert.deepEqual(noTestCitation.summary.unresolved_material, []);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1724 negative: genuinely unproven runtime behavior stays blocking with explicit reasons; absent evidence never becomes approval", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = ledgerWith([{ id: WEBHOOK_POLL_CONVERGENCE_ID, text: WEBHOOK_POLL_CONVERGENCE_TEXT, kind: "normative" }]);
    // A satisfied claim with NO location-bearing evidence cannot become a
    // resolved row: it degrades fail-closed and now explains what proof is
    // missing (the #1736 sharpening — never a bare generic phrase).
    const absentEvidence = validateRequirementTrace([
      { requirement_id: WEBHOOK_POLL_CONVERGENCE_ID, status: "satisfied", evidence: [] },
    ], ledger, workspace);
    const absentRow = absentEvidence.rows[0]!;
    assert.equal(absentRow.disposition, "unverifiable");
    assert.equal(absentRow.materiality, "material");
    assert.ok(absentRow.notes.includes("downgraded-no-valid-enforcement-location"));
    assert.match(absentRow.reason, /reported satisfied but cited no resolvable enforcement location/);
    assert.match(absentRow.reason, /the proof this row demands is a resolvable enforcement citation at reviewed head/);
    assert.deepEqual(absentEvidence.summary.unresolved_material, [WEBHOOK_POLL_CONVERGENCE_ID]);
    // A well-formed violated claim is the reviewer's own gap claim —
    // material, blocking, with the reviewer's explicit reason.
    const violated = validateRequirementTrace([
      {
        requirement_id: WEBHOOK_POLL_CONVERGENCE_ID,
        status: "violated",
        evidence: [{ kind: "file", ref: "src/controller/main.ts:1", detail: "the reconciliation timer has no in-flight sweep guard, so two sweeps can overlap" }],
      },
    ], ledger, workspace);
    const violatedRow = violated.rows[0]!;
    assert.equal(violatedRow.disposition, "unmet");
    assert.equal(violatedRow.resolution, "unmet_claimed");
    assert.equal(violatedRow.materiality, "material");
    assert.match(violatedRow.reason, /in-flight sweep guard/);
    assert.deepEqual(violated.summary.unmet_claimed, [WEBHOOK_POLL_CONVERGENCE_ID]);
    // An unknown WITH a detail keeps the reviewer's own explanation — the
    // floor never overrides a model-supplied reason.
    const unknownWithDetail = validateRequirementTrace([
      {
        requirement_id: WEBHOOK_POLL_CONVERGENCE_ID,
        status: "unknown",
        evidence: [{ kind: "file", ref: "src/controller/main.ts:1", detail: "the reservation release path was not read this run" }],
      },
    ], ledger, workspace);
    assert.equal(unknownWithDetail.rows[0]?.reason, "the reservation release path was not read this run");
    // A claim that never arrives is the not-traced path — unchanged (#959).
    const notTraced = validateRequirementTrace([], ledger, workspace);
    assert.equal(notTraced.rows[0]?.reason, "");
    assert.ok(notTraced.rows[0]?.notes.includes("not-traced-by-reviewer"));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1724: a cited-but-unresolvable location is rendered as failed provenance, not as a live citation", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = ledgerWith([{ id: WEBHOOK_POLL_CONVERGENCE_ID, text: WEBHOOK_POLL_CONVERGENCE_TEXT, kind: "normative" }]);
    const trace = validateRequirementTrace([
      {
        requirement_id: WEBHOOK_POLL_CONVERGENCE_ID,
        status: "satisfied",
        evidence: [{ kind: "file", ref: "src/controller/absent.ts:42", detail: "the dedupe path" }],
      },
    ], ledger, workspace);
    const row = trace.rows[0]!;
    assert.equal(row.disposition, "unverifiable");
    assert.ok(row.notes.includes("downgraded-no-valid-enforcement-location"));
    const rendered = renderRequirementTraceMarkdown(trace);
    assert.match(rendered, /the cited location does not resolve at reviewed head/);
    assert.match(rendered, /src\/controller\/absent\.ts:42/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1724 r1: a failed deterministic structural check names the validator outcome, never the reviewer", () => {
  const workspace = makeWorkspace();
  try {
    // `a.json` must contain `secret`: the file exists but the validator's
    // re-derivation fails, and the satisfied claim carried no explanation —
    // the reason must state the validator's own outcome (r1 review: the
    // generic wording misdescribes deterministic failures).
    writeFile(workspace, "a.json", ["{}"]);
    const ledger = ledgerWith([{ id: "req-structural-fail", text: "`a.json` must contain `secret`", kind: "acceptance" }]);
    const failedState = validateRequirementTrace([
      { requirement_id: "req-structural-fail", disposition: "met", enforcement: [{ file: "a.json", line: 1 }], test: [], reason: "" },
    ], ledger, workspace);
    const row = failedState.rows[0]!;
    assert.equal(row.disposition, "unverifiable");
    assert.ok(row.notes.includes("structural-proof-unconfirmed"));
    assert.match(row.reason, /validator re-derived the required checkout state at the cited file and it does not hold at reviewed head/);
    assert.doesNotMatch(row.reason, /reviewer decision carried no explanation/);
    assert.doesNotMatch(row.reason, /reviewer reported/);
    // An out-of-range citation line names the citation rejection instead.
    const outOfRange = validateRequirementTrace([
      { requirement_id: "req-structural-fail", disposition: "met", enforcement: [{ file: "a.json", line: 999 }], test: [], reason: "" },
    ], ledger, workspace);
    assert.ok(outOfRange.rows[0]?.notes.includes("structural-citation-line-out-of-range"));
    assert.match(outOfRange.rows[0]!.reason, /validator rejected the citation: the cited line is outside the cited file at reviewed head/);
    assert.doesNotMatch(outOfRange.rows[0]!.reason, /reviewer decision carried no explanation/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1724 r2: a structural+test row failing BOTH the state check and the required test evidence names both (additive floor)", () => {
  const workspace = makeWorkspace();
  try {
    // `explicitlyRequiresTest` is independent of the structural
    // classification, so this text classifies structural_state AND demands
    // test evidence. a.json exists without the literal (state failure) and
    // the satisfied claim carries no test citation (test gap): the reason
    // must state the deterministic primary diagnosis AND the orthogonal
    // missing-test gap (r2 review: never suppress an independent gap).
    writeFile(workspace, "a.json", ["{}"]);
    const text = "`a.json` must contain `secret` and must be covered by regression tests";
    assert.notEqual(structuralStateClaim(text), null);
    assert.equal(explicitlyRequiresTest(text), true);
    const ledger = ledgerWith([{ id: "req-structural-test", text, kind: "acceptance" }]);
    const trace = validateRequirementTrace([
      { requirement_id: "req-structural-test", disposition: "met", enforcement: [{ file: "a.json", line: 1 }], test: [], reason: "" },
    ], ledger, workspace);
    const row = trace.rows[0]!;
    assert.equal(row.proof, "structural_state");
    assert.equal(row.disposition, "unverifiable");
    assert.ok(row.notes.includes("structural-proof-unconfirmed"));
    assert.ok(row.notes.includes("downgraded-no-valid-test-location"));
    assert.match(row.reason, /validator re-derived the required checkout state at the cited file and it does not hold at reviewed head/);
    assert.match(row.reason, /additionally, no resolvable regression-test location/);
    assert.doesNotMatch(row.reason, /reviewer decision carried no explanation/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1724 r1: a test_required row missing both proof dimensions names both gaps", () => {
  const workspace = makeWorkspace();
  try {
    // A satisfied claim with no citations on an explicitly test-demanding
    // requirement fails BOTH the enforcement and the test citation check;
    // the synthesized reason must compose every established gap (r1 review).
    const ledger = ledgerWith([{ id: "req-both-gaps", text: "The sync must be covered by regression tests.", kind: "acceptance" }]);
    const trace = validateRequirementTrace([
      { requirement_id: "req-both-gaps", status: "satisfied", evidence: [] },
    ], ledger, workspace);
    const row = trace.rows[0]!;
    assert.equal(row.proof, "test_required");
    assert.equal(row.disposition, "unverifiable");
    assert.equal(row.materiality, "material");
    assert.ok(row.notes.includes("downgraded-no-valid-enforcement-location"));
    assert.ok(row.notes.includes("downgraded-no-valid-test-location"));
    assert.match(row.reason, /reviewer reported satisfied but cited no resolvable enforcement location and no resolvable regression-test location/);
    assert.match(row.reason, /the proof this row demands is resolvable enforcement and regression-test citations/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1724 r1: a topology-overflow row names the deterministic outcome, never the reviewer", () => {
  const workspace = makeWorkspace();
  try {
    // The #962.22 overflow shape with an EMPTY claim reason: the validator
    // (not a missing reviewer explanation) is why the row is unresolved.
    const groups = Array.from({ length: 5 }, (_unused, index) => {
      const seam = `seam-${index + 1}`;
      const enforcementFile = `src/overflow/${seam}.ts`;
      const testFile = `tests-v3/overflow/${seam}.test.ts`;
      writeFile(workspace, enforcementFile, ["if (topology !== expectedTopology) throw new Error('mismatch');"]);
      writeFile(workspace, testFile, ["assert.ok(topology);"]);
      return { name: seam, owners: [enforcementFile], tests: [testFile] };
    });
    const trace = validateRequirementTrace(
      [metTraceClaim(
        "req-overflow",
        groups.map((group) => ({ file: group.owners[0]!, line: 1 })),
        groups.map((group) => ({ file: group.tests[0]!, line: 1 })),
        { reason: "" },
      )],
      traceLedger("req-overflow", "Overflow topology enforcement must remain protected."),
      workspace,
      undefined,
      { ownership: [{ match: ["overflow", "topology"], owners: ["src/overflow/**"], groups }] },
    );
    const row = trace.rows[0]!;
    assert.equal(row.disposition, "unverifiable");
    assert.ok(row.notes.includes("distributed-topology-overflow"));
    assert.match(row.reason, /the declared seam topology exceeds the representable bound, so no citation set can validate this row/);
    assert.doesNotMatch(row.reason, /reviewer decision carried no explanation/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1724 r1: an uncovered enforcement seam names the seam gap, never the reviewer", () => {
  const workspace = makeWorkspace();
  try {
    // Two declared seams, only seam-a cited: the row is unresolved because
    // the validator found the uncovered seam, with the claim carrying no
    // explanation of its own.
    writeFile(workspace, "src/seams/a.ts", ["if (seamA !== expected) throw new Error('mismatch');"]);
    writeFile(workspace, "src/seams/b.ts", ["if (seamB !== expected) throw new Error('mismatch');"]);
    const trace = validateRequirementTrace(
      [metTraceClaim("req-seams", [{ file: "src/seams/a.ts", line: 1 }], [VALID_TEST_LOCATION], { reason: "" })],
      traceLedger("req-seams", "Seam routing and seam durability must stay enforced."),
      workspace,
      undefined,
      { ownership: [{ match: ["seam"], owners: ["src/seams/**"], groups: [
        { name: "seam-a", owners: ["src/seams/a.ts"], tests: ["tests/real.test.ts"] },
        { name: "seam-b", owners: ["src/seams/b.ts"], tests: ["tests/real.test.ts"] },
      ] }] },
    );
    const row = trace.rows[0]!;
    assert.equal(row.disposition, "unverifiable");
    assert.ok(row.notes.some((note) => note.startsWith("distributed-enforcement-group-uncovered:")));
    assert.match(row.reason, /the reviewer's citations left declared enforcement seam\(s\) without a resolvable location/);
    assert.doesNotMatch(row.reason, /reviewer decision carried no explanation/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: multiple named config files do not form a vacuous structural claim", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, "a.json", ["b.json"]);
    writeFile(workspace, "b.json", ["{}"]);
    const text = "`a.json` and `b.json` must contain `x`";
    const ledger = ledgerWith([{ id: "req-multiple-configs", text, kind: "acceptance" }]);
    const claims = [{
      requirement_id: "req-multiple-configs",
      disposition: "met",
      enforcement: [{ file: "a.json", line: 1 }],
      test: [VALID_TEST_LOCATION],
      reason: "the named config files contain x",
    }];
    const trace = validateRequirementTrace(claims, ledger, workspace);
    assert.equal(trace.rows[0]?.disposition, "met");
    assert.equal(trace.rows[0]?.resolution, "evidenced");
    assert.equal(trace.rows[0]?.proof, "runtime_behavior");
    assert.equal(structuralStateClaim(text), null);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: a file named after the assertion is only a locator, not a state claim", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, "sample-error.json", ['{"code":500}']);
    const text = "Error responses must not include `stack_trace` in `sample-error.json`";
    const ledger = ledgerWith([{ id: "req-error-response", text, kind: "acceptance" }]);
    const claims = [{
      requirement_id: "req-error-response",
      disposition: "met",
      enforcement: [{ file: "sample-error.json", line: 1 }],
      test: [VALID_TEST_LOCATION],
      reason: "the sample error response omits stack_trace",
    }];
    const trace = validateRequirementTrace(claims, ledger, workspace);
    // #1658: a classifier-null requirement is ordinary runtime behavior —
    // its met claim stands on the location-valid citation alone.
    assert.equal(trace.rows[0]?.disposition, "met");
    assert.equal(trace.rows[0]?.resolution, "evidenced");
    assert.equal(trace.rows[0]?.proof, "runtime_behavior");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: a compound existence-plus-content claim stays on the strict path", () => {
  const workspace = makeWorkspace();
  try {
    mkdirSync(join(workspace, "config"), { recursive: true });
    writeFileSync(join(workspace, "config", "settings.yaml"), "");
    const text = "`config/settings.yaml` must exist and must contain `secret_key`";
    // The claim cannot represent both conjuncts, so the validator declines the
    // structural shape rather than certifying a subset of what it asserts.
    assert.equal(structuralStateClaim(text), null);
    const ledger = ledgerWith([{ id: "req-settings", text, kind: "acceptance" }]);
    const claims = [{
      requirement_id: "req-settings",
      disposition: "met",
      enforcement: [{ file: "config/settings.yaml", line: 1 }],
      test: [VALID_TEST_LOCATION],
      reason: "the settings file exists and contains secret_key",
    }];
    const emptyTrace = validateRequirementTrace(claims, ledger, workspace);
    // An EMPTY file makes the cited line 1 out of range: the citation fails
    // provenance validation — invalid objective provenance is a material
    // unknown (#1658 review), never a confirmed defect.
    assert.equal(emptyTrace.rows[0]?.disposition, "unverifiable");
    assert.ok(emptyTrace.rows[0]?.notes.includes("downgraded-no-valid-enforcement-location"));
    assert.equal(emptyTrace.rows[0]?.materiality, "material");
    assert.equal(emptyTrace.rows[0]?.proof, "runtime_behavior");

    // Populating the file does not change the classification — the shape is
    // still compound, so the strict path still applies.
    writeFile(workspace, "config/settings.yaml", ["secret_key: abc"]);
    const populatedTrace = validateRequirementTrace(claims, ledger, workspace);
    assert.equal(populatedTrace.rows[0]?.disposition, "met");
    assert.equal(populatedTrace.rows[0]?.proof, "runtime_behavior");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: an unmodellable ignore pattern fails closed", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, ".gitignore", ["[a]ssets/"]);
    const ledger = ledgerWith([{ id: "req-no-assets-ignore", text: "`.gitignore` must not exclude `assets/`", kind: "acceptance" }]);
    const claims = [{
      requirement_id: "req-no-assets-ignore",
      disposition: "met",
      enforcement: [{ file: ".gitignore", line: 1 }],
      test: [],
      reason: "assets/ is not excluded",
    }];
    const trace = validateRequirementTrace(claims, ledger, workspace);
    assert.equal(trace.rows[0]?.disposition, "unverifiable");
    assert.ok(trace.rows[0]?.notes.includes("structural-proof-unconfirmed"));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: an ignore negation cannot prove positive content but permits a negative claim", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, ".npmignore", ["!build/"]);
    const positiveText = "`.npmignore` must not omit `build/`";
    const positiveLedger = ledgerWith([{ id: "req-build-present", text: positiveText, kind: "acceptance" }]);
    const positiveClaims = [{
      requirement_id: "req-build-present",
      disposition: "met",
      enforcement: [{ file: ".npmignore", line: 1 }],
      test: [],
      reason: "build/ is present",
    }];
    const positiveTrace = validateRequirementTrace(positiveClaims, positiveLedger, workspace);
    assert.equal(positiveTrace.rows[0]?.disposition, "unverifiable");

    const negativeText = "`.npmignore` must not exclude `build/`";
    const negativeLedger = ledgerWith([{ id: "req-build-not-excluded", text: negativeText, kind: "acceptance" }]);
    const negativeClaims = [{
      requirement_id: "req-build-not-excluded",
      disposition: "met",
      enforcement: [{ file: ".npmignore", line: 1 }],
      test: [],
      reason: "the negation line does not exclude build/",
    }];
    const negativeTrace = validateRequirementTrace(negativeClaims, negativeLedger, workspace);
    assert.equal(negativeTrace.rows[0]?.disposition, "met");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: an empty ignore file satisfies a negative-state claim", () => {
  const workspace = makeWorkspace();
  try {
    writeFileSync(join(workspace, ".dockerignore"), "");
    const ledger = ledgerWith([{ id: "req-no-assets-ignore", text: "`.dockerignore` must not exclude `assets/`", kind: "acceptance" }]);
    const claims = [{
      requirement_id: "req-no-assets-ignore",
      disposition: "met",
      enforcement: [{ file: ".dockerignore", line: 1 }],
      test: [],
      reason: "the empty ignore file excludes no paths",
    }];
    const trace = validateRequirementTrace(claims, ledger, workspace);
    assert.equal(trace.rows[0]?.disposition, "met");
    assert.equal(trace.rows[0]?.proof, "structural_state");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: an ignore file outside the shared extension list is a structural target", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, ".npmignore", ["node_modules/"]);
    const ledger = ledgerWith([{ id: "req-no-assets-ignore", text: "`.npmignore` must not exclude `assets/`", kind: "acceptance" }]);
    const claims = [{
      requirement_id: "req-no-assets-ignore",
      disposition: "met",
      enforcement: [{ file: ".npmignore", line: 1 }],
      test: [],
      reason: "assets/ is not excluded by the npm ignore file",
    }];
    const trace = validateRequirementTrace(claims, ledger, workspace);
    assert.equal(trace.rows[0]?.disposition, "met");
    assert.equal(trace.rows[0]?.proof, "structural_state");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: an over-long literal is not a structural-state claim", () => {
  assert.equal(structuralStateClaim("`.dockerignore` must not exclude `" + "z".repeat(300) + "`"), null);
});

test("#985: rendered structural-state traces explain a failed check", () => {
  const trace = {
    version: 1,
    rows: [{
      requirement_id: "req-x",
      disposition: "unverifiable",
      proof: "structural_state",
      enforcement: [{ file: ".dockerignore", line: 1 }],
      test: [],
      reason: "",
      resolution: "confirmed_unmet",
      materiality: "material",
      notes: ["structural-proof-unconfirmed"],
    }],
    summary: { confirmed_unmet: ["req-1"], unmet_claimed: [], unresolved_material: [], unresolved_advisory: [], total_rows: 1 },
    incomplete: true,
    errors: [],
  };
  assert.ok(renderRequirementTraceMarkdown(trace).includes("does not satisfy the requirement"));
});

test("#985: positive structural content uses token-bounded literals", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, "policy.yaml", ["enable_audit_logger: false"]);
    const ledger = ledgerWith([{ id: "req-policy", text: "`policy.yaml` must contain `enable_audit_log`", kind: "acceptance" }]);
    const claims = [{
      requirement_id: "req-policy",
      disposition: "met",
      enforcement: [{ file: "policy.yaml", line: 1 }],
      test: [],
      reason: "enable_audit_log is present in policy.yaml",
    }];
    const trace = validateRequirementTrace(claims, ledger, workspace);
    assert.equal(trace.rows[0]?.disposition, "unverifiable");
    assert.ok(trace.rows[0]?.notes.includes("structural-proof-unconfirmed"));

    writeFile(workspace, "policy2.yaml", ["enable_audit_log: true"]);
    const controlLedger = ledgerWith([{ id: "req-policy-control", text: "`policy2.yaml` must contain `enable_audit_log`", kind: "acceptance" }]);
    const controlClaims = [{
      requirement_id: "req-policy-control",
      disposition: "met",
      enforcement: [{ file: "policy2.yaml", line: 1 }],
      test: [],
      reason: "enable_audit_log is present in policy2.yaml",
    }];
    const control = validateRequirementTrace(controlClaims, controlLedger, workspace);
    assert.equal(control.rows[0]?.disposition, "met");
    assert.equal(control.rows[0]?.proof, "structural_state");

    writeFile(workspace, ".dockerignore", ["foo/assets/bar"]);
    const pathLedger = ledgerWith([{ id: "req-assets", text: "`.dockerignore` must contain `assets/`", kind: "acceptance" }]);
    const pathClaims = [{
      requirement_id: "req-assets",
      disposition: "met",
      enforcement: [{ file: ".dockerignore", line: 1 }],
      test: [],
      reason: "assets/ occurs within the ignored path",
    }];
    const pathTrace = validateRequirementTrace(pathClaims, pathLedger, workspace);
    assert.equal(pathTrace.rows[0]?.disposition, "met");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: only dot-prefixed ignore files qualify as structural targets", () => {
  assert.equal(structuralStateClaim("`db-ignore` must contain `Flask`"), null);
  assert.deepEqual(structuralStateClaim("`.npmignore` must not exclude `assets/`"), {
    file: ".npmignore", literal: "assets/", presence: false, mode: "content",
  });
});

test("#985: an extensionless -ignore file falls back to runtime proof", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, "db-ignore", ['print("hi")']);
    const ledger = ledgerWith([{ id: "req-db-ignore", text: "`db-ignore` must contain `Flask`", kind: "acceptance" }]);
    const claims = [{
      requirement_id: "req-db-ignore",
      disposition: "met",
      enforcement: [{ file: "db-ignore", line: 1 }],
      test: [VALID_TEST_LOCATION],
      reason: "Flask is present in db-ignore",
    }];
    const trace = validateRequirementTrace(claims, ledger, workspace);
    assert.equal(trace.rows[0]?.disposition, "met");
    assert.equal(trace.rows[0]?.resolution, "evidenced");
    assert.equal(trace.rows[0]?.proof, "runtime_behavior");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: structural targets must stay inside the checkout", () => {
  assert.equal(structuralStateClaim("`../outside.json` must exist"), null);
  assert.equal(structuralStateClaim("`/tmp/outside.json` must exist"), null);

  const workspace = makeWorkspace();
  const outsideFile = join(workspace, "..", "985-escape-outside.json");
  try {
    writeFile(join(workspace, ".."), "985-escape-outside.json", ["EXISTS"]);
    const ledger = ledgerWith([
      { id: "req-outside-exists", text: "`../985-escape-outside.json` must exist", kind: "acceptance" },
      { id: "req-outside-absent", text: "`../985-escape-outside.json` must be absent", kind: "acceptance" },
    ]);
    const claims = [
      {
        requirement_id: "req-outside-exists",
        disposition: "met",
        enforcement: [{ file: "../985-escape-outside.json", line: 1 }],
        test: [VALID_TEST_LOCATION],
        reason: "the sibling file exists",
      },
      {
        requirement_id: "req-outside-absent",
        disposition: "met",
        enforcement: [{ file: "../985-escape-outside.json", line: 1 }],
        test: [VALID_TEST_LOCATION],
        reason: "the sibling file is absent",
      },
    ];
    const trace = validateRequirementTrace(claims, ledger, workspace);
    const exists = trace.rows.find((row) => row.requirement_id === "req-outside-exists");
    const absent = trace.rows.find((row) => row.requirement_id === "req-outside-absent");
    assert.equal(exists?.disposition, "unverifiable");
    assert.equal(exists?.proof, "runtime_behavior");
    assert.equal(absent?.disposition, "unverifiable");
    assert.equal(absent?.proof, "runtime_behavior");
  } finally {
    rmSync(outsideFile, { force: true });
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: structural classifiers reject compound and equality assertions", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, "config.json", ["foo"]);
    writeFileSync(join(workspace, "config2.json"), "foo");
    writeFile(workspace, "config3.json", ['{"note":"foo","other":1}']);

    const requirements = [
      { id: "req-two-literals", text: "`config.json` must contain `foo` and `bar`", kind: "acceptance" },
      { id: "req-exists-and-content", text: "`config2.json` must exist and contain `foo`", kind: "acceptance" },
      { id: "req-equality", text: "`config3.json` must equal `foo`", kind: "acceptance" },
    ];
    const claims = [
      {
        requirement_id: "req-two-literals",
        disposition: "met",
        enforcement: [{ file: "config.json", line: 1 }],
        test: [VALID_TEST_LOCATION],
        reason: "the file contains foo and bar",
      },
      {
        requirement_id: "req-exists-and-content",
        disposition: "met",
        enforcement: [{ file: "config2.json", line: 1 }],
        test: [VALID_TEST_LOCATION],
        reason: "the file exists and contains foo",
      },
      {
        requirement_id: "req-equality",
        disposition: "met",
        enforcement: [{ file: "config3.json", line: 1 }],
        test: [VALID_TEST_LOCATION],
        reason: "the file equals foo",
      },
    ];
    const trace = validateRequirementTrace(claims, ledgerWith(requirements), workspace);
    for (const id of ["req-two-literals", "req-exists-and-content", "req-equality"]) {
      const row = trace.rows.find((candidate) => candidate.requirement_id === id);
      assert.equal(row?.disposition, "met", id);
      assert.equal(row?.resolution, "evidenced", id);
      assert.equal(row?.proof, "runtime_behavior", id);
    }

    // A single-literal containment claim and a pure existence claim still
    // classify; only the compound and equality shapes decline.
    assert.equal(structuralStateClaim("`config2.json` must exist and contain `foo`"), null);
    assert.equal(structuralStateClaim("`config3.json` must equal `foo`"), null);
    assert.notEqual(structuralStateClaim("`config.json` must contain `foo`"), null);
    assert.notEqual(structuralStateClaim("`config2.json` must exist"), null);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: structural citations require an in-range line unless the file is empty", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, ".dockerignore", ["node_modules/", "dist/"]);
    const text = "`.dockerignore` must not exclude `assets/`";
    const ledger = ledgerWith([
      { id: "req-bad-line", text, kind: "acceptance" },
      { id: "req-good-line", text, kind: "acceptance" },
    ]);
    const claims = [
      {
        requirement_id: "req-bad-line",
        disposition: "met",
        enforcement: [{ file: ".dockerignore", line: 999999 }],
        test: [],
        reason: "assets/ is not excluded",
      },
      {
        requirement_id: "req-good-line",
        disposition: "met",
        enforcement: [{ file: ".dockerignore", line: 1 }],
        test: [],
        reason: "assets/ is not excluded",
      },
    ];
    const trace = validateRequirementTrace(claims, ledger, workspace);
    const badLine = trace.rows.find((row) => row.requirement_id === "req-bad-line");
    const goodLine = trace.rows.find((row) => row.requirement_id === "req-good-line");
    assert.equal(badLine?.disposition, "unverifiable");
    assert.ok(badLine?.notes.includes("structural-citation-line-out-of-range"));
    assert.equal(goodLine?.disposition, "met");

    const renderedTrace: RequirementTraceArtifact = {
      version: 2,
      rows: [{
        requirement_id: "req-bad-line",
        disposition: "unverifiable",
        proof: "structural_state",
        resolution: "unresolved",
        materiality: "material",
        enforcement: [{ file: ".dockerignore", line: 999999 }],
        test: [],
        reason: "",
        notes: ["structural-citation-line-out-of-range"],
      }],
      summary: { confirmed_unmet: [], unmet_claimed: [], unresolved_material: ["req-bad-line"], unresolved_advisory: [], total_rows: 1 },
      incomplete: true,
      errors: [],
    };
    assert.ok(renderRequirementTraceMarkdown(renderedTrace).includes("the cited line is outside the cited file"));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: an empty ignore file accepts file-level structural provenance", () => {
  const workspace = makeWorkspace();
  try {
    writeFileSync(join(workspace, ".dockerignore"), "");
    const ledger = ledgerWith([{ id: "req-empty-ignore", text: "`.dockerignore` must not exclude `assets/`", kind: "acceptance" }]);
    const claims = [{
      requirement_id: "req-empty-ignore",
      disposition: "met",
      enforcement: [{ file: ".dockerignore", line: 1 }],
      test: [],
      reason: "the empty ignore file excludes no paths",
    }];
    const trace = validateRequirementTrace(claims, ledger, workspace);
    assert.equal(trace.rows[0]?.disposition, "met");
    assert.deepEqual(trace.rows[0]?.notes, []);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: a second assertion clause the grammar cannot represent stays strict", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, "config.json", ['{"foo":1}']);
    // The second clause is unbound, so the grammar cannot represent it —
    // proving `foo` is present must not certify the whole requirement.
    const text = "`config.json` must contain `foo` and omit debug logging";
    assert.equal(structuralStateClaim(text), null);

    const ledger = ledgerWith([{ id: "req-compound-verb", text, kind: "acceptance" }]);
    const claims = [{
      requirement_id: "req-compound-verb",
      disposition: "met",
      enforcement: [{ file: "config.json", line: 1 }],
      test: [VALID_TEST_LOCATION],
      reason: "foo is present",
    }];
    const trace = validateRequirementTrace(claims, ledger, workspace);
    assert.equal(trace.rows[0]?.disposition, "met");
    assert.equal(trace.rows[0]?.resolution, "evidenced");
    assert.equal(trace.rows[0]?.proof, "runtime_behavior");

    // Two modal-bound clauses are equally unrepresentable.
    assert.equal(structuralStateClaim("`config.json` must contain `foo` and must omit `bar`"), null);
    // So is a second clause whose object is itself quoted.
    assert.equal(structuralStateClaim("`config.json` must contain `foo` and omit `bar`"), null);
    // A verb appearing only inside a backticked literal does not trip the guard,
    // and neither does a clause carrying no assertion verb.
    assert.notEqual(structuralStateClaim("`config.json` must contain `omit`"), null);
    assert.notEqual(structuralStateClaim("`config.json` must contain `foo`"), null);
    assert.notEqual(structuralStateClaim("`config.json` must contain `foo` and must be covered by a regression test"), null);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: a conjunctive tail is rejected syntactically, not by a verb list", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, "config.json", ['{"foo":1}']);
    // The class is closed by the conjunction, so the trailing verb is
    // irrelevant: none of these may be certified by proving `foo` alone.
    for (const verb of ["enable", "use", "set", "keep", "disable", "require", "configure", "emit", "log"]) {
      const text = "`config.json` must contain `foo` and " + verb + " debug logging";
      assert.equal(structuralStateClaim(text), null, verb);
      const trace = validateRequirementTrace(
        [{
          requirement_id: "r",
          disposition: "met",
          enforcement: [{ file: "config.json", line: 1 }],
          test: [VALID_TEST_LOCATION],
          reason: "foo is present",
        }],
        ledgerWith([{ id: "r", text, kind: "acceptance" }]),
        workspace,
      );
      assert.equal(trace.rows[0]?.disposition, "met", verb);
      assert.equal(trace.rows[0]?.resolution, "evidenced", verb);
      assert.equal(trace.rows[0]?.proof, "runtime_behavior", verb);
    }

    // A bare trailing noun carries no conjunction, so it stays structural.
    assert.notEqual(structuralStateClaim("`config.json` must contain `foo` key"), null);
    // Leading prose sits before the assertion and is not part of the claim.
    assert.notEqual(structuralStateClaim("Per policy, `config.json` must contain `foo`"), null);
    // The one modeled adjunct is a test demand, which asserts no further state.
    assert.notEqual(structuralStateClaim("`config.json` must contain `foo` and must be covered by a regression test"), null);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: the conjunctive tail must BE the test-demand adjunct, not merely contain one", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, "config.json", ['{"foo":1}']);
    // A tail carrying an unmodeled clause *and* a test demand must not be
    // admitted just because a test demand appears somewhere inside it.
    const repro = "`config.json` must contain `foo`\nand enable debug logging\nand must add a regression test";
    assert.equal(structuralStateClaim(repro), null);
    const trace = validateRequirementTrace(
      [{
        requirement_id: "r",
        disposition: "met",
        enforcement: [{ file: "config.json", line: 1 }],
        test: [VALID_TEST_LOCATION],
        reason: "foo is present",
      }],
      ledgerWith([{ id: "r", text: repro, kind: "acceptance" }]),
      workspace,
    );
    assert.equal(trace.rows[0]?.disposition, "met");
    assert.equal(trace.rows[0]?.resolution, "evidenced");
    assert.equal(trace.rows[0]?.proof, "test_required");

    // The same class in single-line and reversed order.
    assert.equal(structuralStateClaim("`config.json` must contain `foo` and enable debug logging and must add a regression test"), null);
    assert.equal(structuralStateClaim("`config.json` must contain `foo` and must add a regression test and enable debug logging"), null);

    // Exactly the adjunct, in several phrasings, still classifies.
    for (const adjunct of [
      "and must be covered by a regression test",
      "and must add a regression test",
      "and must have a regression test",
    ]) {
      assert.notEqual(structuralStateClaim("`config.json` must contain `foo` " + adjunct), null, adjunct);
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: an outside-file symlink cannot satisfy a structural existence claim", () => {
  const workspace = makeWorkspace();
  const outsidePath = join(workspace, "..", "985-outside.json");
  try {
    writeFileSync(outsidePath, "{}\n");
    symlinkSync(outsidePath, join(workspace, "link.json"));
    const trace = validateRequirementTrace(
      [{
        requirement_id: "r",
        disposition: "met",
        enforcement: [{ file: "link.json", line: 1 }],
        test: [VALID_TEST_LOCATION],
        reason: "link.json exists",
      }],
      ledgerWith([{ id: "r", text: "`link.json` must exist", kind: "normative" }]),
      workspace,
    );
    assert.equal(trace.rows[0]?.disposition, "unverifiable");
    assert.equal(trace.rows[0]?.proof, "structural_state");
  } finally {
    rmSync(outsidePath, { force: true });
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: an in-workspace file symlink cannot satisfy structural existence", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, "real.json", ["{}"]);
    symlinkSync(join(workspace, "real.json"), join(workspace, "alias.json"));
    const trace = validateRequirementTrace(
      [{
        requirement_id: "r",
        disposition: "met",
        enforcement: [{ file: "alias.json", line: 1 }],
        test: [VALID_TEST_LOCATION],
        reason: "alias.json exists",
      }],
      ledgerWith([{ id: "r", text: "`alias.json` must exist", kind: "normative" }]),
      workspace,
    );
    assert.equal(trace.rows[0]?.disposition, "unverifiable");
    assert.equal(trace.rows[0]?.proof, "structural_state");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: a symlinked directory component cannot satisfy structural existence", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, "nested/real.json", ["{}"]);
    symlinkSync(join(workspace, "nested"), join(workspace, "linked"), "dir");
    const trace = validateRequirementTrace(
      [{
        requirement_id: "r",
        disposition: "met",
        enforcement: [{ file: "linked/real.json", line: 1 }],
        test: [VALID_TEST_LOCATION],
        reason: "linked/real.json exists",
      }],
      ledgerWith([{ id: "r", text: "`linked/real.json` must exist", kind: "normative" }]),
      workspace,
    );
    assert.equal(trace.rows[0]?.disposition, "unverifiable");
    assert.equal(trace.rows[0]?.proof, "structural_state");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: a dangling symlink cannot satisfy a structural absence claim", () => {
  const workspace = makeWorkspace();
  try {
    symlinkSync(join(workspace, "does-not-exist-985"), join(workspace, "dangling.json"));
    const trace = validateRequirementTrace(
      [{
        requirement_id: "r",
        disposition: "met",
        enforcement: [{ file: "dangling.json", line: 1 }],
        test: [VALID_TEST_LOCATION],
        reason: "dangling.json is absent",
      }],
      ledgerWith([{ id: "r", text: "`dangling.json` must be absent", kind: "normative" }]),
      workspace,
    );
    assert.equal(trace.rows[0]?.disposition, "unverifiable");
    assert.equal(trace.rows[0]?.proof, "structural_state");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: real existence and genuine absence still satisfy structural claims", () => {
  const existingWorkspace = makeWorkspace();
  try {
    writeFile(existingWorkspace, ".dockerignore", ["node_modules/"]);
    const trace = validateRequirementTrace(
      [{
        requirement_id: "r",
        disposition: "met",
        enforcement: [{ file: ".dockerignore", line: 1 }],
        test: [VALID_TEST_LOCATION],
        reason: ".dockerignore exists",
      }],
      ledgerWith([{ id: "r", text: "`.dockerignore` must exist", kind: "normative" }]),
      existingWorkspace,
    );
    assert.equal(trace.rows[0]?.disposition, "met");
    assert.equal(trace.rows[0]?.proof, "structural_state");
  } finally {
    rmSync(existingWorkspace, { recursive: true, force: true });
  }

  const absentWorkspace = makeWorkspace();
  try {
    const trace = validateRequirementTrace(
      [{
        requirement_id: "r",
        disposition: "met",
        enforcement: [{ file: "absent.json", line: 1 }],
        test: [VALID_TEST_LOCATION],
        reason: "absent.json is absent",
      }],
      ledgerWith([{ id: "r", text: "`absent.json` must be absent", kind: "normative" }]),
      absentWorkspace,
    );
    assert.equal(trace.rows[0]?.disposition, "met");
    assert.equal(trace.rows[0]?.proof, "structural_state");
  } finally {
    rmSync(absentWorkspace, { recursive: true, force: true });
  }
});

test("#985: workspacePathHasSymlinkComponent refuses symlinks and escaping paths", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, "real.json", ["{}"]);
    writeFile(workspace, "real-dir/inside.json", ["{}"]);
    symlinkSync(join(workspace, "real.json"), join(workspace, "file-link.json"));
    symlinkSync(join(workspace, "real-dir"), join(workspace, "dir-link"), "dir");
    symlinkSync(join(workspace, "missing-target-985"), join(workspace, "dangling-link.json"));
    symlinkSync(join(workspace, "real-dir"), join(workspace, "component-link"), "dir");

    assert.equal(workspacePathHasSymlinkComponent(workspace, "real.json"), false);
    assert.equal(workspacePathHasSymlinkComponent(workspace, "real-dir"), false);
    assert.equal(workspacePathHasSymlinkComponent(workspace, "file-link.json"), true);
    assert.equal(workspacePathHasSymlinkComponent(workspace, "dir-link"), true);
    assert.equal(workspacePathHasSymlinkComponent(workspace, "dangling-link.json"), true);
    assert.equal(workspacePathHasSymlinkComponent(workspace, "/etc/hosts"), true);
    assert.equal(workspacePathHasSymlinkComponent(workspace, "../"), true);
    assert.equal(workspacePathHasSymlinkComponent(workspace, "component-link/inside.json"), true);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#985: an intermediate symlinked directory cannot prove absence either", () => {
  const workspace = makeWorkspace();
  const outside = join(workspace, "..", "985-outside-dir");
  try {
    // `linked/` resolves outside the checkout, so nothing about
    // `linked/missing.json` can be asserted from repository state — neither
    // its absence nor its existence.
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "real.json"), "{}\n");
    symlinkSync(outside, join(workspace, "linked"), "dir");

    const ledger = ledgerWith([{ id: "req-linked-absent", text: "`linked/missing.json` must be absent", kind: "acceptance" }]);
    const claims = [{
      requirement_id: "req-linked-absent",
      disposition: "met",
      enforcement: [{ file: "linked/missing.json", line: 1 }],
      test: [VALID_TEST_LOCATION],
      reason: "nothing there",
    }];
    const trace = validateRequirementTrace(claims, ledger, workspace);
    assert.equal(trace.rows[0]?.disposition, "unverifiable");
    assert.equal(trace.rows[0]?.proof, "structural_state");

    // The same holds when the outside target does exist.
    const populatedLedger = ledgerWith([{ id: "req-linked-exists", text: "`linked/real.json` must exist", kind: "acceptance" }]);
    const populated = validateRequirementTrace([{
      requirement_id: "req-linked-exists",
      disposition: "met",
      enforcement: [{ file: "linked/real.json", line: 1 }],
      test: [VALID_TEST_LOCATION],
      reason: "the outside file exists",
    }], populatedLedger, workspace);
    assert.equal(populated.rows[0]?.disposition, "unverifiable");
    assert.equal(populated.rows[0]?.proof, "structural_state");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

// ── #1062: non-code proof domains (external/future + PR metadata) ─────────

const FUTURE_MERGE_REQUIREMENT = "Whether the unrelated pull request #1052 will merge successfully after this change";
const CI_GREEN_REQUIREMENT = "The external CI checks must remain green for the whole suite";
const INVENTORY_REQUIREMENT = "The pull request description must record the removed-file inventory";
const CODE_COMPARE_REQUIREMENT = "Context resolution MUST compare the source SHA against the resolved pull";

test("#1062: classifier tags external/future and documentation criteria, vetoes code", () => {
  assert.equal(nonCodeProofDomain(FUTURE_MERGE_REQUIREMENT), "external_state");
  assert.equal(nonCodeProofDomain(CI_GREEN_REQUIREMENT), "external_state");
  assert.equal(nonCodeProofDomain(INVENTORY_REQUIREMENT), "documentation");
  // A genuine implementation obligation — a compare, a mandatory test, or a
  // security/crypto verb — is never a non-code domain, even when it also names
  // a merge or the CI.
  assert.equal(nonCodeProofDomain(CODE_COMPARE_REQUIREMENT), null);
  assert.equal(nonCodeProofDomain("The credential redaction path must be covered by a regression test"), null);
  assert.equal(nonCodeProofDomain("The fix will merge the source SHA comparison before release"), null);
  // A plain behavioural requirement with no external/process signal stays strict.
  assert.equal(nonCodeProofDomain("The loader must reject an oversized payload"), null);
});

test("#1062: recording/reporting/publishing verbs are code obligations, never non-code", () => {
  // #252 hostile-boundary: a bare "record"/"document" with no doc/metadata target
  // is a runtime obligation (audit logging, event recording), NOT documentation.
  assert.equal(nonCodeProofDomain("The audit logger must record the actor and action for every admin override"), null);
  assert.equal(nonCodeProofDomain("The new endpoint must record the `admin.override` event in the response log"), null);
  assert.equal(nonCodeProofDomain("The command must document its usage in the help output"), null);
  // Publishing a status / shipping a release is THIS product's own behaviour.
  assert.equal(nonCodeProofDomain("The publish step must report a green status check on pull request #1000"), null);
  assert.equal(nonCodeProofDomain("The workflow must ship the release artifact only after CI is green"), null);
  // External/future still needs an explicit external/unrelated frame; a bare CI
  // or PR mention does not carve a real obligation out of strict proof.
  assert.equal(nonCodeProofDomain("CI must stay green on this pull request"), null);
});

test("#1062: a documentation obligation cannot be self-certified into a blocking gap on absence", () => {
  const workspace = makeWorkspace();
  try {
    const text = "The PR description must document the new `--no-cache` flag";
    const ledger = ledgerWith([{ id: "req-doc", text, kind: "acceptance" }]);
    const claims = [{ requirement_id: "req-doc", disposition: "met", reason: "documented" }];
    // The literal is absent from the body: never blocking, and never a code `met`
    // — it is a non-blocking pending advisory.
    const absent = validateRequirementTrace(claims, ledger, workspace, undefined, { prBody: "no mention here" });
    assert.equal(absent.rows[0]?.disposition, PENDING_DISPOSITION);
    assert.equal(absent.incomplete, false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1062: a bare unmet (no reason) on a non-code row is an exposed unknown, not a fabricated unmet", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = ledgerWith([{ id: "req-merge", text: FUTURE_MERGE_REQUIREMENT, kind: "acceptance" }]);
    const trace = validateRequirementTrace([{ requirement_id: "req-merge", disposition: "unmet" }], ledger, workspace);
    assert.equal(trace.rows[0]?.disposition, "unverifiable");
    assert.equal(trace.incomplete, false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1062: an external/future criterion with no claim is a non-blocking pending advisory", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = ledgerWith([{ id: "req-merge", text: FUTURE_MERGE_REQUIREMENT, kind: "acceptance" }]);
    const trace = validateRequirementTrace([], ledger, workspace);
    assert.equal(trace.rows[0]?.disposition, PENDING_DISPOSITION);
    assert.equal(trace.rows[0]?.proof, "external_state");
    assert.ok(trace.rows[0]?.notes.includes("external-state-pending"));
    assert.ok(trace.rows[0]?.notes.includes("non-code-not-traced"));
    assert.equal(trace.incomplete, false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1062: a model cannot launder an external/future outcome into a met code proof", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = ledgerWith([{ id: "req-merge", text: FUTURE_MERGE_REQUIREMENT, kind: "acceptance" }]);
    const claims = [{
      requirement_id: "req-merge",
      disposition: "met",
      enforcement: [{ file: "src/real.ts", line: 1 }],
      test: [VALID_TEST_LOCATION],
      reason: "I confirmed the unrelated PR merged",
    }];
    const trace = validateRequirementTrace(claims, ledger, workspace);
    // Never met: an outcome not observable at head cannot be certified, but it
    // also does not fold into incomplete (it is advisory, not a code gap).
    assert.equal(trace.rows[0]?.disposition, PENDING_DISPOSITION);
    assert.equal(trace.rows[0]?.proof, "external_state");
    assert.equal(trace.incomplete, false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1062: a documented inventory recorded in the trusted PR body is met without code proof", () => {
  const workspace = makeWorkspace();
  try {
    const text = "The PR description must document the new `--no-cache` flag";
    const ledger = ledgerWith([{ id: "req-doc", text, kind: "acceptance" }]);
    const claims = [{
      requirement_id: "req-doc",
      disposition: "met",
      enforcement: [],
      test: [],
      reason: "the PR description documents the flag",
    }];
    const met = validateRequirementTrace(claims, ledger, workspace, undefined, { prBody: "Add a new `--no-cache` flag to the CLI." });
    assert.equal(met.rows[0]?.disposition, "met");
    assert.equal(met.rows[0]?.proof, "documentation");
    assert.ok(met.rows[0]?.notes.includes("documentation-verified-in-pr-body"));
    assert.equal(met.incomplete, false);
    // Without a trusted PR body it can never be `met` — it falls to pending, not
    // a blocking unverifiable, and never invents a source predicate.
    const noBody = validateRequirementTrace(claims, ledger, workspace);
    assert.equal(noBody.rows[0]?.disposition, PENDING_DISPOSITION);
    assert.ok(noBody.rows[0]?.notes.includes("documentation-pending-unconfirmed"));
    assert.equal(noBody.incomplete, false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1062: #1060-shape ledger no longer blocks on non-code criteria alone", () => {
  const workspace = makeWorkspace();
  try {
    const nonCodeOnly = [
      { id: "req-inventory", text: INVENTORY_REQUIREMENT, kind: "acceptance" },
      { id: "req-ci", text: CI_GREEN_REQUIREMENT, kind: "acceptance" },
      { id: "req-merge", text: FUTURE_MERGE_REQUIREMENT, kind: "acceptance" },
    ];
    const noneTraced = validateRequirementTrace([], ledgerWith(nonCodeOnly), workspace);
    assert.ok(noneTraced.rows.every((row) => row.disposition === PENDING_DISPOSITION), JSON.stringify(noneTraced.rows));
    assert.equal(noneTraced.incomplete, false);
    const enforced = applyRequirementTraceEnforcement(artifact({}), { enabled: true, ledger: ledgerWith(nonCodeOnly), workspace, prBody: "docs" });
    assert.equal(enforced.applied, true);
    assert.notEqual(enforced.trace.rows.length, 0);
    assert.notEqual(enforced.trace.incomplete, true);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1062: a genuine unverified code requirement still blocks in a mixed ledger", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = ledgerWith([
      { id: "req-inventory", text: INVENTORY_REQUIREMENT, kind: "acceptance" },
      { id: "req-merge", text: FUTURE_MERGE_REQUIREMENT, kind: "acceptance" },
      { id: "req-code", text: CODE_COMPARE_REQUIREMENT, kind: "normative" },
    ]);
    const trace = validateRequirementTrace([], ledger, workspace);
    assert.equal(trace.rows.find((r) => r.requirement_id === "req-code")?.disposition, "unverifiable");
    assert.equal(trace.rows.find((r) => r.requirement_id === "req-code")?.proof, "runtime_behavior");
    assert.equal(trace.rows.find((r) => r.requirement_id === "req-merge")?.disposition, PENDING_DISPOSITION);
    // #1658: the unverified code requirement is a material unknown for the
    // final-disposition layer — it no longer vetoes approval on its own.
    assert.equal(trace.incomplete, false);
    assert.deepEqual(trace.summary.unresolved_material, ["req-code"]);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1062: a properly-traced code requirement alongside pending criteria does not block", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, "src/context-resolution.ts", ["if (sourceSha === resolved.pull.sourceSha) { return true; }"]);
    const ledger = ledgerWith([
      { id: "req-inventory", text: INVENTORY_REQUIREMENT, kind: "acceptance" },
      { id: "req-code", text: CODE_COMPARE_REQUIREMENT, kind: "normative" },
    ]);
    const claims = [{
      requirement_id: "req-code",
      disposition: "met",
      enforcement: [{ file: "src/context-resolution.ts", line: 1 }],
      test: [VALID_TEST_LOCATION],
      reason: "compares sourceSha against the resolved pull",
    }];
    const trace = validateRequirementTrace(claims, ledger, workspace);
    assert.equal(trace.rows.find((r) => r.requirement_id === "req-code")?.disposition, "met");
    assert.equal(trace.rows.find((r) => r.requirement_id === "req-inventory")?.disposition, PENDING_DISPOSITION);
    assert.equal(trace.incomplete, false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1062: a well-formed unmet on a non-code row stays a blocking gap", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = ledgerWith([{ id: "req-ci", text: CI_GREEN_REQUIREMENT, kind: "acceptance" }]);
    const claims = [{
      requirement_id: "req-ci",
      disposition: "unmet",
      enforcement: [],
      test: [],
      reason: "the CI suite is currently red on the changed files",
    }];
    const trace = validateRequirementTrace(claims, ledger, workspace);
    assert.equal(trace.rows[0]?.disposition, "unmet");
    assert.ok(trace.rows[0]?.notes.includes("non-code-reported-unmet"));
    assert.equal(trace.rows[0]?.resolution, "unmet_claimed");
    assert.equal(trace.incomplete, false);
    assert.equal(finalTraceFailureLog(trace), "");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1062: the model cannot self-declare a code row pending", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = ledgerWith([{ id: "req-code", text: CODE_COMPARE_REQUIREMENT, kind: "normative" }]);
    const claims = [{ requirement_id: "req-code", disposition: "pending", reason: "trust me" }];
    const trace = validateRequirementTrace(claims, ledger, workspace);
    // "pending" is not model vocabulary: the semantic claim is malformed/
    // unusable, which is a material unknown (#1658 review) — never a
    // self-waiver and never a fabricated blocker.
    assert.equal(trace.rows[0]?.disposition, "unverifiable");
    assert.equal(trace.rows[0]?.proof, "runtime_behavior");
    assert.equal(trace.rows[0]?.materiality, "material");
    assert.equal(trace.incomplete, false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1062: pending rows render as advisory and never as a blocking trace failure", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = ledgerWith([
      { id: "req-merge", text: FUTURE_MERGE_REQUIREMENT, kind: "acceptance" },
      { id: "req-code", text: CODE_COMPARE_REQUIREMENT, kind: "normative" },
    ]);
    const trace = validateRequirementTrace([], ledger, workspace);
    const rendered = renderRequirementTraceMarkdown(trace);
    assert.ok(rendered.includes("Non-code criteria (advisory"), rendered);
    assert.ok(rendered.includes("external/future outcome"), rendered);
    assert.ok(rendered.includes("`req-merge`"), rendered);
    // The blocking section still names the code gap; the pending row appears only
    // in the advisory list, never in the blocker count.
    assert.ok(rendered.includes("not fully resolved against their requirement-appropriate proof"), rendered);
    assert.ok(rendered.includes("`req-code`"), rendered);
    const blockerSection = rendered.split("Non-code criteria")[0] ?? "";
    assert.ok(!blockerSection.includes("`req-merge`"), "pending row must not appear in the blocker count");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1062: a pending-only ledger still renders the advisory section", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = ledgerWith([{ id: "req-ci", text: CI_GREEN_REQUIREMENT, kind: "acceptance" }]);
    const trace = validateRequirementTrace([], ledger, workspace);
    assert.equal(trace.incomplete, false);
    const rendered = renderRequirementTraceMarkdown(trace);
    assert.ok(rendered.includes("Non-code criteria (advisory"), rendered);
    assert.ok(!rendered.includes("not fully traced to enforcement and a test"), rendered);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

// ── #1062 review follow-up: proof-SOURCE split, advisory diagnostics, and the
// full #1060 eleven-class regression (joryirving + its-saffron reviews on
// #1067: a `README must document X` obligation must never be `met` because the
// PR body merely mentions X — confirmation comes from the exact-head checkout;
// advisories must state provenance/scope and the known exact-head CI state;
// and the motivating #1060 ledger needs an 11-row fixture, not an
// approximation).

test("#1062 review: documentation proof source follows the named target", () => {
  assert.equal(documentationProofSource("The PR description records the `x` inventory"), "pr_body");
  assert.equal(documentationProofSource("The pull request body must document the `x` flag"), "pr_body");
  assert.equal(documentationProofSource("The README must document the `x` flag"), "checkout_doc");
  assert.equal(documentationProofSource("The CHANGELOG records the `x` entry"), "checkout_doc");
  assert.equal(documentationProofSource("The docs must capture the `x` matrix"), "checkout_doc");
  assert.equal(documentationProofSource("The PR description and README must record the `x` inventory"), "mixed");
});

test("#1062 review: a README obligation is never certified from the PR body alone", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, "README.md", ["# Project", "", "Nothing about that flag here."]);
    const ledger = ledgerWith([{ id: "req-readme", text: "The README must document the `preview-mode` flag", kind: "acceptance" }]);
    // The hostile shape: the PR body CLAIMS the flag is documented and quotes
    // the literal. That is self-certification from the wrong source — the
    // README at head is the obligation's target, and it does not carry it.
    const hostile = validateRequirementTrace([], ledger, workspace, undefined, {
      prBody: "This PR documents preview-mode thoroughly in the description.",
    });
    assert.equal(hostile.rows[0]?.disposition, PENDING_DISPOSITION);
    assert.ok(hostile.rows[0]?.notes.includes("documentation-pending-checkout-unconfirmed"));
    assert.ok(!hostile.rows[0]?.notes.includes("documentation-verified-in-pr-body"));
    assert.equal(hostile.incomplete, false);
    // Once the checkout itself carries the literal, the obligation is met —
    // from its own target, with the checkout note recorded.
    writeFile(workspace, "README.md", ["# Project", "", "Run with `preview-mode` to dry-run publication."]);
    const met = validateRequirementTrace([], ledger, workspace);
    assert.equal(met.rows[0]?.disposition, "met");
    assert.ok(met.rows[0]?.notes.includes("documentation-verified-in-checkout"));
    assert.equal(met.incomplete, false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1062 review: CHANGELOG and docs/ checkout targets confirm only from the checkout", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = ledgerWith([
      { id: "req-changelog", text: "The CHANGELOG records the `changelog-cleanup-note` entry", kind: "acceptance" },
      { id: "req-docs-tree", text: "The docs must capture the `effort-inputs` matrix", kind: "acceptance" },
    ]);
    const prBody = "The description mentions changelog-cleanup-note and the effort-inputs matrix.";
    const absent = validateRequirementTrace([], ledger, workspace, undefined, { prBody });
    assert.equal(absent.rows[0]?.disposition, PENDING_DISPOSITION);
    assert.equal(absent.rows[1]?.disposition, PENDING_DISPOSITION);
    assert.ok(absent.rows[0]?.notes.includes("documentation-pending-checkout-unconfirmed"));
    assert.ok(absent.rows[1]?.notes.includes("documentation-pending-checkout-unconfirmed"));
    assert.equal(absent.incomplete, false);
    writeFile(workspace, "CHANGELOG.md", ["# Changelog", "", "- changelog-cleanup-note added for the cleanup"]);
    writeFile(workspace, "docs/guide.md", ["See the effort-inputs matrix section for the four inputs."]);
    const met = validateRequirementTrace([], ledger, workspace);
    assert.equal(met.rows[0]?.disposition, "met");
    assert.equal(met.rows[1]?.disposition, "met");
    assert.ok(met.rows[0]?.notes.includes("documentation-verified-in-checkout"));
    assert.ok(met.rows[1]?.notes.includes("documentation-verified-in-checkout"));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1062 review: a symlinked docs/ root is never enumerated outside the workspace", () => {
  const workspace = makeWorkspace();
  const outside = mkdtempSync(join(tmpdir(), "req-trace-outside-"));
  try {
    writeFile(outside, "escape.md", ["the outside-effort matrix lives outside the checkout"]);
    symlinkSync(outside, join(workspace, "docs"));
    const ledger = ledgerWith([{ id: "req-docs", text: "The docs must capture the `outside-effort` matrix", kind: "acceptance" }]);
    // The literal sits in the linked tree; the scan must refuse the symlinked
    // root entirely — advisory, never a cross-boundary `met`.
    const trace = validateRequirementTrace([], ledger, workspace);
    assert.equal(trace.rows[0]?.disposition, PENDING_DISPOSITION);
    assert.ok(trace.rows[0]?.notes.includes("documentation-pending-checkout-unconfirmed"));
    assert.equal(trace.incomplete, false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("#1062 review: an oversized README is never auto-read for confirmation", () => {
  const workspace = makeWorkspace();
  try {
    const literal = "oversized-review-note";
    // A hostile checkout puts the literal just past the per-file read cap.
    const filler = "x".repeat(DOC_SCAN_MAX_FILE_BYTES + 16);
    writeFileSync(join(workspace, "README.md"), `${literal}\n${filler}`);
    const ledger = ledgerWith([{ id: "req-readme", text: "The README must document the `oversized-review-note` entry", kind: "acceptance" }]);
    const trace = validateRequirementTrace([], ledger, workspace);
    assert.equal(trace.rows[0]?.disposition, PENDING_DISPOSITION);
    assert.ok(trace.rows[0]?.notes.includes("documentation-pending-checkout-unconfirmed"));
    assert.equal(trace.incomplete, false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1062 review: a target naming both PR metadata and a checkout doc stays advisory", () => {
  const workspace = makeWorkspace();
  try {
    writeFile(workspace, "README.md", ["retired-tooling inventory: two suites removed"]);
    const ledger = ledgerWith([{ id: "req-mixed", text: "The PR description and README must record the retired-tooling inventory", kind: "acceptance" }]);
    // Even with the prose present in BOTH sources, the single-source
    // confirmation rules cannot certify half-proved obligations: it stays a
    // non-blocking advisory naming both sources.
    const trace = validateRequirementTrace([], ledger, workspace, undefined, { prBody: "retired-tooling inventory recorded here" });
    assert.equal(trace.rows[0]?.disposition, PENDING_DISPOSITION);
    assert.ok(trace.rows[0]?.notes.includes("documentation-pending-mixed-target"));
    assert.equal(trace.incomplete, false);
    const rendered = renderRequirementTraceMarkdown(trace);
    assert.ok(rendered.includes("names both PR metadata and a checkout document"), rendered);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1062 review: advisories report provenance, scope, and the known exact-head CI state", () => {
  const workspace = makeWorkspace();
  try {
    const provenance = [{ source: "linked_issues" }];
    const ledger = {
      requirements: [
        { id: "req-ci", text: CI_GREEN_REQUIREMENT, kind: "acceptance", provenance },
        { id: "req-merge", text: FUTURE_MERGE_REQUIREMENT, kind: "acceptance", provenance },
      ],
    };
    const known = validateRequirementTrace([], ledger, workspace, undefined, { ciState: "success" });
    assert.ok(known.rows[0]?.notes.includes("external-state-ci:success"));
    assert.ok(known.rows[0]?.notes.includes("provenance:linked_issues"));
    assert.ok(known.rows[1]?.notes.includes("external-state-ci:success"));
    const knownRendered = renderRequirementTraceMarkdown(known);
    assert.ok(knownRendered.includes("known exact-head CI state: `success`"), knownRendered);
    assert.ok(knownRendered.includes("from the linked issue, unconditionally in scope"), knownRendered);
    // No CI observation this run: the advisory says so explicitly instead of
    // silently omitting the state the author asked about.
    const unobserved = validateRequirementTrace([], ledger, workspace);
    assert.ok(unobserved.rows[0]?.notes.includes("external-state-ci-unavailable"));
    const unobservedRendered = renderRequirementTraceMarkdown(unobserved);
    assert.ok(unobservedRendered.includes("exact-head CI state was not observed during this review"), unobservedRendered);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

/** The PR #1060 published review (head e8c532a) reported 9 of 11 in-scope
 * linked-issue criteria `unverifiable`. This fixture reproduces all eleven
 * classes from that ledger — two traced code obligations, a genuine untraced
 * one, PR-description inventory, prose-only documentation, a README target, a
 * checkout-missing README target, a both-sources target, external CI state, an
 * unrelated PR's future merge, a docs/ tree target, and a CHANGELOG target —
 * and pins the corrected outcomes row by row. */
function pr1060FixtureWorkspace(): string {
  const workspace = makeWorkspace();
  writeFile(workspace, "src/compare-resolution.ts", ["if (sourceSha === resolved.pull.sourceSha) { return true; }"]);
  writeFile(workspace, "tests/cleanup.test.ts", ["test cleanup"]);
  writeFile(workspace, "README.md", ["# pr-reviewer-action", "", "Pass `--no-cache` to skip the review cache."]);
  writeFile(workspace, "CHANGELOG.md", ["# Changelog", "", "- changelog-cleanup-note for the retired Python suites"]);
  writeFile(workspace, "docs/guide.md", ["See the effort-inputs matrix in this guide."]);
  return workspace;
}

function pr1060Ledger(): unknown {
  const provenance = [{ source: "linked_issues" }];
  const entry = (id: string, text: string, kind = "acceptance"): unknown => ({ id, text, kind, provenance });
  return {
    requirements: [
      entry("req-compare", "Context resolution MUST compare the source SHA against the resolved pull request head"),
      entry("req-gate-order", "The publish-before-fail-gate comparison MUST be pinned by a regression test"),
      entry("req-inventory", "The PR description records the `dogfood-cleanup` inventory"),
      entry("req-suite-split", "The pull request description must record the inventory of removed and retained suites"),
      entry("req-readme-flag", "The README must document the `--no-cache` flag"),
      entry("req-readme-absent", "The README must document the `preview-mode` flag"),
      entry("req-both-sources", "The PR description and README must record the retired-tooling inventory"),
      entry("req-ci-green", "The external CI checks must remain green across the whole suite"),
      entry("req-future-merge", "Whether unrelated pull request #1052 merges successfully after this change"),
      entry("req-docs-matrix", "The docs must capture the `effort-inputs` matrix"),
      entry("req-changelog", "The CHANGELOG records the `changelog-cleanup-note` entry"),
    ],
  };
}

const PR1060_PR_BODY = "This PR records the dogfood-cleanup inventory in its description "
  + "and explains that preview-mode is fully documented (in this description).";

test("#1062 regression: the #1060 eleven-class ledger no longer yields a blanket unverifiable wall", () => {
  const workspace = pr1060FixtureWorkspace();
  try {
    const claims = [{
      requirement_id: "req-compare",
      disposition: "met",
      enforcement: [{ file: "src/compare-resolution.ts", line: 1 }],
      test: [{ file: "tests/cleanup.test.ts", line: 1 }],
      reason: "compares sourceSha against the resolved pull head",
    }];
    // `changed` names nothing the linked-issue criteria mention: their scope
    // must come from provenance alone (they are never silently dropped).
    const trace = validateRequirementTrace(claims, pr1060Ledger(), workspace, "src/unrelated-pipeline.ts", {
      prBody: PR1060_PR_BODY,
      ciState: "success",
    });
    assert.equal(trace.rows.length, 11);
    const byId = new Map(trace.rows.map((row) => [row.requirement_id, row]));
    // Proof kinds are derived deterministically per class.
    assert.equal(byId.get("req-compare")?.proof, "runtime_behavior");
    assert.equal(byId.get("req-gate-order")?.proof, "test_required");
    for (const id of ["req-inventory", "req-suite-split", "req-readme-flag", "req-readme-absent", "req-both-sources", "req-docs-matrix", "req-changelog"]) {
      assert.equal(byId.get(id)?.proof, "documentation", id);
    }
    for (const id of ["req-ci-green", "req-future-merge"]) assert.equal(byId.get(id)?.proof, "external_state", id);
    // The two traced/met-by-source rows are met from their OWN sources.
    assert.equal(byId.get("req-compare")?.disposition, "met");
    assert.equal(byId.get("req-inventory")?.disposition, "met");
    assert.ok(byId.get("req-inventory")?.notes.includes("documentation-verified-in-pr-body"));
    assert.equal(byId.get("req-readme-flag")?.disposition, "met");
    assert.ok(byId.get("req-readme-flag")?.notes.includes("documentation-verified-in-checkout"));
    assert.equal(byId.get("req-docs-matrix")?.disposition, "met");
    assert.equal(byId.get("req-changelog")?.disposition, "met");
    // The wrong-source row stays advisory despite the PR body quoting it.
    assert.equal(byId.get("req-readme-absent")?.disposition, PENDING_DISPOSITION);
    assert.ok(byId.get("req-readme-absent")?.notes.includes("documentation-pending-checkout-unconfirmed"));
    // Unconfirmable process/external rows are advisory, never `unverifiable`.
    assert.equal(byId.get("req-suite-split")?.disposition, PENDING_DISPOSITION);
    assert.equal(byId.get("req-both-sources")?.disposition, PENDING_DISPOSITION);
    assert.ok(byId.get("req-both-sources")?.notes.includes("documentation-pending-mixed-target"));
    assert.equal(byId.get("req-ci-green")?.disposition, PENDING_DISPOSITION);
    assert.ok(byId.get("req-ci-green")?.notes.includes("external-state-ci:success"));
    assert.equal(byId.get("req-future-merge")?.disposition, PENDING_DISPOSITION);
    // Every non-code row carries its provenance so the scope decision is explainable.
    for (const row of trace.rows) {
      if (row.proof === "documentation" || row.proof === "external_state") {
        assert.ok(row.notes.includes("provenance:linked_issues"), row.requirement_id);
      }
    }
    // The ONLY blocker left is the genuine untraced code obligation — not a
    // 9/11 wall of unobservable criteria.
    const blockers = trace.rows.filter((row) => row.disposition === "unverifiable" || row.disposition === "unmet");
    assert.deepEqual(blockers.map((row) => row.requirement_id), ["req-gate-order"]);
    assert.equal(trace.incomplete, false);
    const rendered = renderRequirementTraceMarkdown(trace);
    // The blocker denominator counts only code/test-verifiable rows (11 total
    // minus the 5 pending advisories), so the wall reads 1-of-6, not 9-of-11.
    assert.ok(rendered.includes("1 of 6 in-scope requirement(s) not fully resolved"), rendered);
    const blockerSection = rendered.split("Non-code criteria")[0] ?? "";
    for (const pendingId of ["req-suite-split", "req-readme-absent", "req-both-sources", "req-ci-green", "req-future-merge"]) {
      assert.ok(!blockerSection.includes(pendingId), `${pendingId} must not appear as a blocker`);
    }
    const advisorySection = rendered.split("Non-code criteria")[1] ?? "";
    for (const pendingId of ["req-suite-split", "req-readme-absent", "req-both-sources", "req-ci-green", "req-future-merge"]) {
      assert.ok(advisorySection.includes(pendingId), `${pendingId} must appear in the advisory section`);
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1062 regression: with the code gap traced, the eleven-class ledger completes without withholding", () => {
  const workspace = pr1060FixtureWorkspace();
  try {
    writeFile(workspace, "src/gate-comparison.ts", [
      "const gateOrder = compare(publishTime, gateTime);",
      "if (gateOrder < 0 && comparison === \"publish-before-gate\") { return true; }",
    ]);
    const claims = [
      {
        requirement_id: "req-compare",
        disposition: "met",
        enforcement: [{ file: "src/compare-resolution.ts", line: 1 }],
        test: [{ file: "tests/cleanup.test.ts", line: 1 }],
        reason: "compares sourceSha against the resolved pull head",
      },
      {
        requirement_id: "req-gate-order",
        disposition: "met",
        enforcement: [{ file: "src/gate-comparison.ts", line: 2 }],
        test: [{ file: "tests/cleanup.test.ts", line: 1 }],
        reason: "comparison pins publish-before-gate ordering",
      },
    ];
    const trace = validateRequirementTrace(claims, pr1060Ledger(), workspace, undefined, { prBody: PR1060_PR_BODY });
    assert.equal(trace.incomplete, false);
    assert.ok(trace.rows.every((row) => row.disposition === "met" || row.disposition === PENDING_DISPOSITION));
    const rendered = renderRequirementTraceMarkdown(trace);
    assert.ok(!rendered.includes("not fully traced to enforcement and a test"), rendered);
    assert.ok(rendered.includes("Non-code criteria (advisory"), rendered);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1062 regression: a hostile all-met payload cannot launder advisory rows or the code gap", () => {
  const workspace = pr1060FixtureWorkspace();
  try {
    const claims = (["req-compare", "req-gate-order", "req-inventory", "req-suite-split", "req-readme-flag",
      "req-readme-absent", "req-both-sources", "req-ci-green", "req-future-merge", "req-docs-matrix", "req-changelog"])
      .map((id) => ({ requirement_id: id, disposition: "met", enforcement: [], test: [], reason: "trust me, all done" }));
    const trace = validateRequirementTrace(claims, pr1060Ledger(), workspace, undefined, { prBody: PR1060_PR_BODY });
    const byId = new Map(trace.rows.map((row) => [row.requirement_id, row]));
    // Code rows without valid locations fall to unverifiable (blocking) no
    // matter what the model claims; the non-code domains ignore the claim
    // entirely (fail-soft to their own deterministic dispositions).
    assert.equal(byId.get("req-compare")?.disposition, "unverifiable");
    assert.equal(byId.get("req-gate-order")?.disposition, "unverifiable");
    assert.equal(byId.get("req-suite-split")?.disposition, PENDING_DISPOSITION);
    assert.equal(byId.get("req-readme-absent")?.disposition, PENDING_DISPOSITION);
    assert.equal(byId.get("req-both-sources")?.disposition, PENDING_DISPOSITION);
    assert.equal(byId.get("req-ci-green")?.disposition, PENDING_DISPOSITION);
    assert.equal(byId.get("req-future-merge")?.disposition, PENDING_DISPOSITION);
    // Source-confirmed rows stay met because the CHECKOUT/BODY proves them,
    // not the claim.
    assert.equal(byId.get("req-readme-flag")?.disposition, "met");
    assert.equal(byId.get("req-inventory")?.disposition, "met");
    assert.equal(trace.incomplete, false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

// ── #1095: miso-gallery#543 false CHANGES_REQUESTED regression ────────────
const ISSUE_543_TESTS_PASS = "tests/test_bounded_scans.py, tests/test_gallery_scan_cache.py, tests/test_find_duplicate_media.py and tests/test_recent_smoke.py pass with only import-path updates (automated_test).";

test("#1095: a tests-pass acceptance criterion is an external_state advisory, never unverifiable", () => {
  const workspace = makeWorkspace();
  try {
    assert.equal(nonCodeProofDomain(ISSUE_543_TESTS_PASS), "external_state");
    const trace = validateRequirementTrace([], ledgerWith([{ id: "req-tests", text: ISSUE_543_TESTS_PASS, kind: "acceptance" }]), workspace);
    assert.equal(trace.rows[0]?.disposition, PENDING_DISPOSITION);
    assert.equal(trace.rows[0]?.proof, "external_state");
    assert.equal(trace.incomplete, false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1095: test-execution signal stays narrow — code demands never pend", () => {
  // A code demand naming test paths as proof targets stays strict...
  assert.equal(nonCodeProofDomain("tests/test_bounds.py must exercise the new scan limit"), null);
  // ...phrasal "pass through" is not an outcome...
  assert.equal(nonCodeProofDomain("tests must pass through the proxy layer"), null);
  // ...a test demand is caught upstream...
  assert.equal(nonCodeProofDomain("the new module must have test coverage"), null);
  // ...parser vocabulary stays an implementation obligation.
  assert.equal(nonCodeProofDomain("the parser must pass malformed input without crashing"), null);
  // #1095 review: a compound requirement naming a SOURCE path plus a
  // tests-pass clause cannot ride the tests-pass half out of strict proof —
  // only all-test-path subjects may pend.
  assert.equal(nonCodeProofDomain("`app.py` must define `GALLERY_SCAN_LIMIT` from the environment and the existing tests pass unchanged."), null);
  // Credential vocabulary (plural included) is never an advisory.
  assert.equal(nonCodeProofDomain("a test harness step must pass credentials to the sandbox"), null);
});

test("#1095: the #543 ledger shape yields no synthesized majors and cannot force request_changes", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = ledgerWith([
      { id: "req-merge", text: "Sibling extractions touching app.py must be merged sequentially to avoid merge conflicts.", kind: "normative" },
      { id: "req-inspect", text: "gallery_scan.py exists and contains the moved helpers and constants (code_inspection).", kind: "acceptance" },
      { id: "req-tests", text: ISSUE_543_TESTS_PASS, kind: "acceptance" },
    ]);
    const art = artifact({
      verdict: "approve",
      requirement_coverage: [
        { requirement_id: "req-merge", disposition: "unmet", enforcement: [], test: [], reason: "merge-process constraint; no production predicate enforces it." },
        { requirement_id: "req-inspect", disposition: "unmet", enforcement: [{ file: "src/real.ts", line: 1 }], test: [], reason: "no regression test asserts the helpers are present; the cited line is not an enforcing predicate." },
        { requirement_id: "req-tests", disposition: "unverifiable", enforcement: [], test: [], reason: "no test execution results are provided." },
      ],
    });
    const result = applyRequirementTraceEnforcement(art, { enabled: true, ledger, workspace });
    assert.equal(result.applied, true);
    assert.deepEqual(art.findings ?? [], [], JSON.stringify(art.findings));
    // #1658: the gap claims are exposed (unmet_claimed, material) for the
    // final-disposition layer — no synthesized findings, no required-check
    // escalation, and the strict mapping keeps the model's approve.
    assert.equal(result.trace.incomplete, false);
    assert.deepEqual(result.trace.summary.unmet_claimed.sort(), ["req-inspect", "req-merge"]);
    assert.notEqual(art.required_checks, "incomplete");
    const outcome = applyStrictVerdictPolicy(art as unknown as Parameters<typeof applyStrictVerdictPolicy>[0], { modelVerdict: "approve", forced: false });
    assert.equal(outcome.verdict, "approve");
    assert.equal(outcome.reviewResult, "clean");
    assert.equal(outcome.overridden, false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

// ── #1145: confirmed-unmet → request_changes escalation ───────────────────

function traceWithRows(rows: RequirementTraceArtifact["rows"], incomplete = true): RequirementTraceArtifact {
  return { version: 2, rows, summary: { confirmed_unmet: [], unmet_claimed: [], unresolved_material: [], unresolved_advisory: [], total_rows: rows.length }, incomplete, errors: [] };
}

test("#1145: confirmedUnmetRows selects exactly the refutable-unverifiable rows", () => {
  const rows = [
    {
      requirement_id: "req-854", disposition: "unverifiable", proof: "runtime_behavior",
      resolution: "unresolved", materiality: "material",
      enforcement: [{ file: "src/a.ts", line: 1 }], test: [], reason: "x",
      notes: ["enforcement-location-copies-without-comparing"],
    },
    {
      requirement_id: "req-985", disposition: "unverifiable", proof: "structural_state",
      resolution: "unresolved", materiality: "material",
      enforcement: [{ file: ".dockerignore", line: 1 }], test: [], reason: "x",
      notes: ["structural-proof-unconfirmed"],
    },
    // Citation-gap rows: the citation failed validation — a different
    // location may still prove it, so they stay repairable, never escalated.
    {
      requirement_id: "req-citation", disposition: "unverifiable", proof: "runtime_behavior",
      resolution: "unresolved", materiality: "material",
      enforcement: [], test: [], reason: "x",
      notes: ["downgraded-no-valid-enforcement-location"],
    },
    {
      requirement_id: "req-missing", disposition: "unverifiable", proof: "runtime_behavior",
      resolution: "unresolved", materiality: "material",
      enforcement: [], test: [], reason: "x",
      notes: ["not-traced-by-reviewer"],
    },
    // Settled rows never escalate, even if a refutation note were attached.
    {
      requirement_id: "req-met", disposition: "met", proof: "runtime_behavior",
      resolution: "unresolved", materiality: "material",
      enforcement: [{ file: "src/a.ts", line: 1 }], test: [], reason: "x",
      notes: ["enforcement-location-copies-without-comparing"],
    },
    // A model-claimed unmet is a known gap the reviewer substantiates
    // (#1095) — the validator cannot confirm or refute it.
    {
      requirement_id: "req-unmet", disposition: "unmet", proof: "runtime_behavior",
      resolution: "unresolved", materiality: "material",
      enforcement: [], test: [], reason: "x",
      notes: ["structural-proof-unconfirmed"],
    },
    {
      requirement_id: "req-pending", disposition: "pending", proof: "external_state",
      resolution: "unresolved", materiality: "material",
      enforcement: [], test: [], reason: "x",
      notes: ["external-state-ci-pending"],
    },
  ];
  const selected = confirmedUnmetRows(traceWithRows(rows));
  // Only the #985 structural refutation is a confirmed-unmet row: the
  // validator re-derived the requirement's truth from the repository state
  // at head, so nothing the reviewer reads can un-prove it.
  assert.deepEqual(selected.map((row) => row.requirement_id), ["req-985"]);
  // The #854 copies-without-comparing row is NOT selected: its predicate
  // searched only the cited locations, so it cannot prove the requirement is
  // unenforced elsewhere — it stays a repairable coverage gap.
  assert.ok(!selected.some((row) => row.requirement_id === "req-854"), "the copies-only row is repairable, not a refutation");
});


// ── #1690: external project-bookkeeping unknowns stay advisory ───────────

/** The organic #1695 re-review failure, generalized (no issue number, no
 * product name): the implementation requirements are fully satisfied, and
 * the only unresolved row is an umbrella/bookkeeping criterion whose state
 * lives in the issue tracker — textually indistinguishable from a code
 * obligation to the naive classifier because the ledger names documentation
 * paths. The reviewer reported it `unverifiable` with a reason. */
const BOOKKEEPING_TEXT = "Either the wiring lands and the umbrella's unchecked acceptance boxes are ticked with a follow-up note, or the issue is reopened and `docs/guide.md` + `README.md:151` name an open ticket for the remaining work — no doc may defer work to a closed issue.";
const IMPLEMENTATION_TEXT = "Context resolution MUST compare the source SHA against the resolved pull.";

test("nonCodeProofDomain: the organic bookkeeping subject is external state, its generic form included", () => {
  assert.equal(nonCodeProofDomain(BOOKKEEPING_TEXT), "external_state");
  // The release follow-up class: the record's CONTENT/STATE is the subject,
  // and no implementation agent is paired with the record.
  assert.equal(
    nonCodeProofDomain("Release notes for the version shipping this must not claim the feature is supported while the run stops at the diff read."),
    "external_state",
  );
  assert.equal(
    nonCodeProofDomain("The release notes must document the migration steps."),
    "external_state",
  );
});

test("nonCodeProofDomain: release-notes GENERATOR/RENDERER/JOB behavior stays strict (#1695 round-5 controls)", () => {
  // The mirror-image failure: behavior of a release-notes machine is
  // runtime territory, never laundered into advisory external state —
  // even when the sentence carries the same nouns as the organic record
  // criterion ("release notes", "ship", "this package").
  assert.equal(
    nonCodeProofDomain("The release notes renderer must not ship this package when signing is unavailable."),
    null,
    "renderer behavior with a ship predicate stays strict",
  );
  assert.equal(nonCodeProofDomain("The release notes generator must run on every tag."), null);
  assert.equal(nonCodeProofDomain("The renderer must format the release notes before the release is published."), null);
  assert.equal(nonCodeProofDomain("The release-notes job must upload the artifact to the release."), null);
  // A generator demand with no content framing is a machine behavior too.
  assert.equal(nonCodeProofDomain("Release notes must be generated by the release workflow."), null);
  // The machine-pairing regex itself, exercised without any veto-covered
  // word: "state" is the content framing this row uses, and "renderer" is
  // the implementation agent — only RELEASE_RECORD_MACHINE_RE can keep this
  // strict, so a corrupted pairing pattern (control bytes where word
  // boundaries belong) would silently classify it advisory.
  assert.equal(
    nonCodeProofDomain("The release notes renderer must state the signing status."),
    null,
    "the machine pairing keeps renderer behavior strict even under content framing",
  );
});

test("nonCodeProofDomain: the vetoes keep genuine obligations strict", () => {
  // A source path + a bookkeeping clause: compound with real code stays strict.
  assert.equal(nonCodeProofDomain("src/adapter.ts must handle the case; the issue must be reopened after merge."), null);
  // A code-action verb on tracker vocabulary stays strict.
  assert.equal(nonCodeProofDomain("The guard must reject closed tickets on the tracker."), null);
  // The action demand the release/ship vetoes exist for.
  assert.equal(nonCodeProofDomain("Ship the release once CI is green."), null);
  // Bookkeeping words in another sentence never advisory a runtime rule.
  assert.equal(nonCodeProofDomain("The linter must flag unchecked nulls; file an issue for each finding."), null);
  // A plain runtime obligation is untouched.
  assert.equal(nonCodeProofDomain("The parser must handle the new envelope."), null);
});

test("nonCodeProofDomain: a prose-document reference is a recording surface, not a source path", () => {
  // The line-suffixed ledger shape is the exact organic misclassification:
  // `README.md:151` read as extension `md:151` ("unknown") used to veto the
  // non-code domain, and the suffix-free shape was already non_source.
  assert.equal(
    nonCodeProofDomain("The migration guide (`docs/migration.md`) and `README.md:20` must record the new input name."),
    "documentation",
  );
});

test("#1690: implementation requirements met + external bookkeeping unverifiable → APPROVE stays eligible", () => {
  const workspace = makeWorkspace();
  try {
    // The bookkeeping criterion's cited doc surface exists at head, so the
    // claim's location is objectively valid — the unknown is the tracker
    // state, which no checkout can prove.
    writeFile(workspace, "docs/guide.md", ["guide line 1", "guide line 2"]);
    const ledger = ledgerWith([
      { id: "req-impl", text: IMPLEMENTATION_TEXT, kind: "acceptance" },
      { id: "req-bookkeeping", text: BOOKKEEPING_TEXT, kind: "acceptance" },
    ]);
    const claims = [
      {
        requirement_id: "req-impl",
        disposition: "met",
        enforcement: [{ file: "src/real.ts", line: 2 }],
        test: [VALID_TEST_LOCATION],
        reason: "compares record.head to ctx.sourceSha and throws on mismatch",
      },
      {
        requirement_id: "req-bookkeeping",
        disposition: "unverifiable",
        enforcement: [{ file: "docs/guide.md", line: 1 }],
        test: [],
        reason: "the umbrella's reopened/ticked state is outside the run corpus",
      },
    ];
    const trace = validateRequirementTrace(claims, ledger, workspace);

    // The bookkeeping row settles advisory: it can never gate the review.
    const bookkeeping = trace.rows.find((row) => row.requirement_id === "req-bookkeeping");
    assert.ok(bookkeeping, "the bookkeeping row is traced");
    assert.equal(bookkeeping.disposition, PENDING_DISPOSITION);
    assert.equal(bookkeeping.proof, "external_state");
    assert.equal(bookkeeping.materiality, "advisory");
    assert.ok(bookkeeping.notes.includes("external-state-pending"));

    // The merge-gating feeds stay empty: the disposition layer can approve.
    assert.deepEqual(trace.summary.unresolved_material, [], "no material unknown");
    assert.deepEqual(trace.summary.unresolved_advisory, [], "no unresolved advisory either: the row is a settled pending advisory");
    assert.equal(trace.summary.confirmed_unmet.length, 0);
    assert.equal(trace.incomplete, false);
    assert.deepEqual(unresolvedTraceRequirementIds(trace).ids, [], "no unresolved requirement withholds approval");
    // The unknown is still retained informationally: the settled pending
    // advisory renders into the published trace section.
    const rendered = renderRequirementTraceMarkdown(trace);
    assert.match(rendered, /req-bookkeeping/, "the pending advisory renders");
    assert.match(rendered, /advisory — not blocking/, "it renders in its own advisory section, not as a trace failure");
    assert.match(rendered, /external\/future outcome/, "it names its proof domain");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

// ── #1749: linked umbrella requirements must not force false INCOMPLETE ──
//
// The organic failure (PR #1733 vs umbrella #740): a non-closing scoped
// child PR touching the parent criterion's vocabulary was forced INCOMPLETE
// by the parent's unmet acceptance criterion, although the PR explicitly did
// not claim parent closure and named the remaining child owner. The
// deterministic pipeline discarded the relationship metadata between
// linked-issue intake and the trace scope. The fixtures below rebuild that
// SHAPE generically — forge labels and the PR's own closing/non-closing
// refs are the only relationship signals; no issue number, label-free
// subsystem name, or repository identity is special-cased anywhere.

/** The generic umbrella fixture: a parent issue labeled `umbrella` with two
 * acceptance criteria, linked by the PR's title `(#N)` convention (the
 * intentional non-closing convention, #872). #1750: the body carries the
 * RICH TRUSTED SHAPE the honest out-of-scope path requires — GitHub
 * task-list criteria, each referencing (inline) the child issue that owns
 * it, neither of which the PR references. The umbrella label + non-closing
 * ref alone is never ownership evidence; this decomposition is. Criterion A
 * shares vocabulary with the increment's diff; criterion B does not. */
const UMBRELLA_ISSUE = {
  number: 42,
  title: "Umbrella: one scheduler feed",
  state: "open",
  html_url: "https://forge.example/o/r/issues/42",
  labels: [{ name: "umbrella" }],
  body: "## Acceptance criteria\n- [ ] The planner and the scheduler engine MUST share one feed. (#101)\n- [ ] The release pipeline MUST publish both artifacts. (#102)\n",
};

const UMBRELLA_PR_TITLE = "feat(planner): incremental planning feed (#42)";

/** Build the requirement ledger the way the engine does: real linked-issue
 * intake over a mocked forge, real linked-issues.md, real ledger extraction. */
async function umbrellaLedger(prBody: string): Promise<unknown> {
  const pr = { title: UMBRELLA_PR_TITLE, body: prBody };
  const linked = await buildLinkedIssueContext({
    pr,
    repo: "o/r",
    adapter: {
      getIssue: async (): Promise<ReadResult<unknown>> => ({ ok: true, data: UMBRELLA_ISSUE }),
    },
    isForkPr: "false",
    linear: { apiKey: "", prefixes: "", timeoutSec: "20", enableForForks: "false" },
  });
  return extractRequirementLedger({
    prJson: pr,
    linkedIssuesMarkdown: Buffer.from(linked.artifacts.get("linked-issues.md") ?? new Uint8Array()).toString("utf8"),
  });
}

/** The scoped increment's changed boundary — it necessarily repeats the
 * parent criterion's subject vocabulary (a child PR touches the same
 * subsystem by definition, the #1733 mechanism). */
const UMBRELLA_CHANGED = changedSubjectText(
  "diff --git a/src/planner/feed.ts b/src/planner/feed.ts\n+++ b/src/planner/feed.ts\n+// the planner feeds the scheduler engine\n+export const feed = planInto(engine);\n",
  ["src/planner/feed.ts"],
);

const UMBRELLA_OWN_BODY = "## Acceptance criteria\n- The planner feed MUST keep the legacy path selectable.\n";

test("#1749 repro: a non-closing umbrella criterion does not force INCOMPLETE on a clean scoped increment", async () => {
  const workspace = makeWorkspace();
  try {
    const ledger = await umbrellaLedger(UMBRELLA_OWN_BODY);
    const requirements = (ledger as { requirements: Array<{ id: string; text: string }> }).requirements;
    const shared = requirements.find((r) => r.text.includes("share one feed"));
    assert.ok(shared, "the umbrella criterion reached the ledger");
    const own = requirements.find((r) => r.text.includes("legacy path selectable"));
    assert.ok(own, "the increment's own criterion reached the ledger");
    // The relationship metadata must survive intake → ledger (this is the
    // seam the bug lost): the title `(#N)` link is non-closing, the
    // forge labels name the umbrella shape, and the umbrella's own trusted
    // decomposition associates THIS criterion with the child work that owns
    // it (#1750) — the evidence without which no scope-out may fire.
    const sharedProvenance = (
      ledger as { requirements: Array<{ id: string; text: string; provenance: Array<Record<string, unknown>> }> }
    ).requirements.find((r) => r.text.includes("share one feed"))!.provenance;
    assert.deepEqual(sharedProvenance, [
      { source: "linked_issues", ref: "#42", line: 2, closing: false, labels: ["umbrella"], childRefs: ["o/r#101"] },
    ]);

    // The reviewer understands the deferral (the #1733 review) and approves;
    // the increment's own criterion is met with a valid citation.
    const claims = [
      {
        requirement_id: shared!.id,
        disposition: "unmet",
        enforcement: [],
        test: [],
        reason: "deferred to the separately linked engine-composition child; this PR does not claim the parent",
      },
      {
        requirement_id: own!.id,
        disposition: "met",
        enforcement: [{ file: "src/real.ts", line: 1 }],
        test: [],
        reason: "the legacy path remains selectable",
      },
    ];
    const trace = validateRequirementTrace(claims, ledger, workspace, UMBRELLA_CHANGED, {
      // The PR's own linked refs: the umbrella (non-closing). It does NOT
      // reference either owning child — the trusted decomposition stands.
      prLinkedRefs: ["o/r#42"],
    });
    const umbrellaRow = trace.rows.find((row) => row.requirement_id === shared!.id);
    assert.ok(umbrellaRow, "the umbrella criterion is still traced");
    // The criterion stays VISIBLE and honest — reported unmet, never
    // dropped, never pretended satisfied — with the machine reason for its
    // scope class.
    assert.equal(umbrellaRow.disposition, "unmet");
    assert.equal(umbrellaRow.resolution, "unmet_claimed");
    assert.ok(umbrellaRow.notes.includes("out-of-scope-umbrella-parent"), "the umbrella parent reason is machine-readable");
    assert.ok(umbrellaRow.notes.includes("out-of-scope-reported-unmet"), "the claim stays disclosure-only");
    // …but the claim rides the disclosure marker: it cannot withhold
    // approval for an increment whose own requirements are settled.
    assert.deepEqual(traceUnmetClaimedInScopeRows(trace), [], "the deferred umbrella claim must not gate this increment");
    assert.deepEqual(trace.summary.unresolved_material, [], "no material unknown");
    assert.equal(trace.incomplete, false);

    // The umbrella's OTHER criterion (no model claim at all) settles as the
    // explainable out-of-scope advisory — visible in the artifact with the
    // machine reason, not silently dropped. The reason cites the criterion's
    // OWN owning child from the trusted decomposition (#1750).
    const otherEntry = requirements.find((r) => r.text.includes("publish both artifacts"));
    assert.ok(otherEntry, "the second umbrella criterion is still extracted");
    const other = trace.rows.find((row) => row.requirement_id === otherEntry!.id);
    assert.ok(other, "the second umbrella criterion is still traced");
    assert.equal(other.disposition, "not_applicable");
    assert.equal(other.materiality, "advisory");
    assert.match(other.reason, /parent umbrella criterion from #42/);
    assert.match(other.reason, /o\/r#102/, "the reason cites the criterion's own owning child");
    assert.match(other.reason, /does not claim parent closure/);
    assert.ok(other.notes.includes("out-of-scope-umbrella-parent"));

    // Publication control: the deferred parent work stays visible in the
    // published trace section — the row, its id, and the deferral reason
    // render; nothing material withholds approval.
    const rendered = renderRequirementTraceMarkdown(trace);
    assert.match(rendered, new RegExp(umbrellaRow.requirement_id), "the deferred criterion's row renders in the published section");
    assert.match(rendered, /unmet/, "it renders as the reviewer's disclosed gap");
    assert.match(rendered, /deferred to the separately linked engine-composition child/, "the deferral reason travels with it");
    // The increment's own criterion is settled and does not render as a gap.
    const ownRow = trace.rows.find((row) => row.requirement_id === own!.id);
    assert.equal(ownRow?.resolution, "evidenced");
    assert.equal(ownRow?.materiality, "advisory");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1749 closing control: a PR that claims to close the umbrella keeps its unmet criterion mandatory", async () => {
  const workspace = makeWorkspace();
  try {
    // The title `(#N)` ref is upgraded to a closing ref by the body's
    // closing keyword — the PR genuinely claims the parent, so its
    // acceptance criteria remain this PR's merge contract.
    const ledger = await umbrellaLedger(`${UMBRELLA_OWN_BODY}\nCloses #42.\n`);
    const requirements = (ledger as { requirements: Array<{ id: string; text: string; provenance: Array<{ closing?: boolean }> }> }).requirements;
    const shared = requirements.find((r) => r.text.includes("share one feed"));
    assert.ok(shared, "the umbrella criterion reached the ledger");
    assert.equal(shared.provenance[0]?.closing, true, "the closing claim must survive intake");
    const claims = [
      {
        requirement_id: shared!.id,
        disposition: "unmet",
        enforcement: [],
        test: [],
        reason: "the shared feed is not implemented",
      },
    ];
    const trace = validateRequirementTrace(claims, ledger, workspace, UMBRELLA_CHANGED);
    const row = trace.rows.find((r) => r.requirement_id === shared!.id);
    assert.ok(row);
    assert.equal(row.resolution, "unmet_claimed");
    assert.ok(!row.notes.includes("out-of-scope-umbrella-parent"), "a closing claim is never umbrella-narrowed");
    assert.ok(!row.notes.includes("out-of-scope-reported-unmet"), "the claim is in scope, not disclosure-only");
    assert.deepEqual(traceUnmetClaimedInScopeRows(trace).map((r) => r.requirement_id), [shared!.id], "the unmet parent criterion withholds approval");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1749 control: an ordinary non-umbrella implementation ref keeps its current scope behavior", async () => {
  const workspace = makeWorkspace();
  try {
    // The linked issue IS the implementation target (no umbrella label):
    // `Implements`/`Refs`/title `(#N)` behavior is unchanged — its
    // requirement is in scope when the change touches it.
    const issue = {
      number: 7,
      title: "Widget retry",
      state: "open",
      html_url: "https://forge.example/o/r/issues/7",
      labels: [{ name: "enhancement" }],
      body: "## Acceptance criteria\n- The widget MUST retry failed scrapes.\n",
    };
    const pr = { title: "feat(widget): retry scrapes (#7)", body: "Implements #7.\n" };
    const linked = await buildLinkedIssueContext({
      pr,
      repo: "o/r",
      adapter: { getIssue: async (): Promise<ReadResult<unknown>> => ({ ok: true, data: issue }) },
      isForkPr: "false",
      linear: { apiKey: "", prefixes: "", timeoutSec: "20", enableForForks: "false" },
    });
    const ledger = extractRequirementLedger({
      prJson: pr,
      linkedIssuesMarkdown: Buffer.from(linked.artifacts.get("linked-issues.md") ?? new Uint8Array()).toString("utf8"),
    });
    const entry = (ledger as { requirements: Array<{ id: string; text: string }> }).requirements[0];
    assert.ok(entry, "the implementation target's criterion reached the ledger");
    const changed = changedSubjectText(
      "diff --git a/src/widget.ts b/src/widget.ts\n+++ b/src/widget.ts\n+const retries = scrape.retry();\n",
      ["src/widget.ts"],
    );
    const trace = validateRequirementTrace(
      [{ requirement_id: entry!.id, disposition: "unmet", enforcement: [], test: [], reason: "no retry is implemented" }],
      ledger,
      workspace,
      changed,
    );
    const row = trace.rows[0];
    assert.ok(row);
    assert.equal(row.resolution, "unmet_claimed", "an implementation-target claim is an in-scope gap");
    assert.ok(!row.notes.includes("out-of-scope-umbrella-parent"));
    assert.deepEqual(traceUnmetClaimedInScopeRows(trace).map((r) => r.requirement_id), [entry!.id]);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1749 security control: an umbrella-parent criterion with explicit trust-boundary vocabulary is never narrowed", async () => {
  const workspace = makeWorkspace();
  try {
    const issue = {
      ...UMBRELLA_ISSUE,
      number: 43,
      body: "## Acceptance criteria\n- The planner MUST sanitize every untrusted feed boundary.\n",
    };
    const pr = { title: "feat(planner): incremental planning feed (#43)", body: UMBRELLA_OWN_BODY };
    const linked = await buildLinkedIssueContext({
      pr,
      repo: "o/r",
      adapter: { getIssue: async (): Promise<ReadResult<unknown>> => ({ ok: true, data: issue }) },
      isForkPr: "false",
      linear: { apiKey: "", prefixes: "", timeoutSec: "20", enableForForks: "false" },
    });
    const ledger = extractRequirementLedger({
      prJson: pr,
      linkedIssuesMarkdown: Buffer.from(linked.artifacts.get("linked-issues.md") ?? new Uint8Array()).toString("utf8"),
    });
    const entry = (ledger as { requirements: Array<{ id: string; text: string }> }).requirements[0];
    assert.ok(entry, "the security criterion reached the ledger");
    const changed = changedSubjectText(
      "diff --git a/src/planner/feed.ts b/src/planner/feed.ts\n+++ b/src/planner/feed.ts\n+// the planner feeds the scheduler engine\n",
      ["src/planner/feed.ts"],
    );
    const trace = validateRequirementTrace(
      [{ requirement_id: entry!.id, disposition: "unmet", enforcement: [], test: [], reason: "the boundary is not sanitized" }],
      ledger,
      workspace,
      changed,
    );
    const row = trace.rows[0];
    assert.ok(row);
    assert.equal(row.resolution, "unmet_claimed", "an affected security requirement originating in a parent stays material");
    assert.ok(!row.notes.includes("out-of-scope-umbrella-parent"), "the security veto outranks the umbrella relationship");
    assert.deepEqual(traceUnmetClaimedInScopeRows(trace).map((r) => r.requirement_id), [entry!.id]);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1749 scope: a non-closing umbrella criterion with trusted child ownership is out of scope with the machine reason, with or without diff overlap", () => {
  const ledger = {
    requirements: [{
      id: "req-umb",
      text: "The planner and the scheduler engine MUST share one feed.",
      kind: "acceptance",
      provenance: [{ source: "linked_issues", ref: "#42", line: 1, closing: false, labels: ["umbrella"], childRefs: ["o/r#101"] }],
    }],
  };
  // Even WITH the boundary overlap that used to force the criterion into
  // scope (the #1733 mechanism), the relationship scopes it out — and since
  // #1750 only because the trusted decomposition names the criterion's
  // owning child, which the PR does not reference.
  const scope = requirementTraceScope(ledger, UMBRELLA_CHANGED, { prLinkedRefs: ["o/r#42"] });
  assert.deepEqual(scope.inScope, []);
  assert.equal(scope.outOfScope.length, 1);
  assert.match(scope.outOfScope[0]!.reason, /parent umbrella criterion from #42/);
  assert.match(scope.outOfScope[0]!.reason, /o\/r#101/, "the reason cites the owning child");
  assert.match(scope.outOfScope[0]!.reason, /does not claim parent closure/);
  assert.match(scope.outOfScope[0]!.reason, /nor reference the owning child/);
  assert.equal((scope.outOfScope[0] as { note?: string }).note, "out-of-scope-umbrella-parent");
  // The relationship — not diff overlap — is what scopes it: the decision
  // holds with no change evidence at all (the PR's own refs are available
  // without a diff).
  const withoutDiff = requirementTraceScope(ledger, undefined, { prLinkedRefs: ["o/r#42"] });
  assert.deepEqual(withoutDiff.inScope, []);
  assert.equal(withoutDiff.outOfScope.length, 1);
});

test("#1749 scope: the umbrella narrowing never crosses a non-linked provenance, a closing ref, or missing metadata", () => {
  const text = "The planner and the scheduler engine MUST share one feed.";
  const scopeOf = (provenance: Array<Record<string, unknown>>): string[] =>
    requirementTraceScope({ requirements: [{ id: "r", text, kind: "acceptance", provenance }] }, UMBRELLA_CHANGED).inScope.map((e) => e.id);
  // The PR's own body demanding the same text keeps it mandatory.
  assert.deepEqual(scopeOf([
    { source: "linked_issues", ref: "#42", line: 1, closing: false, labels: ["umbrella"] },
    { source: "pr_body", ref: "pr", line: 2 },
  ]), ["r"]);
  // Any closing reference for the text keeps it mandatory.
  assert.deepEqual(scopeOf([
    { source: "linked_issues", ref: "#42", line: 1, closing: false, labels: ["umbrella"] },
    { source: "linked_issues", ref: "#43", line: 1, closing: true, labels: ["umbrella"] },
  ]), ["r"]);
  // Legacy persisted artifacts without relationship metadata fail closed.
  assert.deepEqual(scopeOf([{ source: "linked_issues", ref: "#42", line: 1 }]), ["r"]);
  // Entries without provenance always stay in scope.
  assert.deepEqual(
    requirementTraceScope({ requirements: [{ id: "r", text, kind: "acceptance" }] }, UMBRELLA_CHANGED).inScope.map((e) => e.id),
    ["r"],
  );
});

test("#1750 review round: hostile repetition of one linked provenance cannot push a closing reference past the scope bound", () => {
  // The reviewer's minor #2: ledgerTraceCandidates bounds linked provenance
  // at MAX_LINKED_SCOPE_REFS. A merged duplicate whose first provenance
  // entries are exact repeats from one non-closing umbrella document could
  // push a DISTINCT closing reference (another linked document's metadata
  // line) past the bound, where the dropped entry's closing=true can no
  // longer veto the umbrella narrowing — the 'every ref is non-closing'
  // guarantee would be violated. Exact repeats carry identical semantics
  // for the predicate, so they must never consume the bound.
  const repeat = { source: "linked_issues", ref: "#42", line: 1, closing: false, labels: ["umbrella"], childRefs: ["o/r#101"] };
  const ledger = {
    requirements: [{
      id: "req-umb",
      text: "The planner and the scheduler engine MUST share one feed.",
      kind: "acceptance",
      provenance: [
        ...Array.from({ length: 9 }, () => ({ ...repeat })),
        { source: "linked_issues", ref: "#43", line: 1, closing: true, labels: ["umbrella"] },
      ],
    }],
  };
  const scope = requirementTraceScope(ledger, UMBRELLA_CHANGED, { prLinkedRefs: ["o/r#42"] });
  assert.deepEqual(scope.inScope.map((e) => e.id), ["req-umb"], "the closing reference past the repeats keeps the criterion mandatory");
  assert.deepEqual(scope.outOfScope, []);
  // Control: a distinct NON-closing second umbrella document still narrows
  // (dedupe must not weaken the narrowing's honest path).
  const nonClosingLedger = {
    requirements: [{
      id: "req-umb2",
      text: "The planner and the scheduler engine MUST share one feed.",
      kind: "acceptance",
      provenance: [
        ...Array.from({ length: 9 }, () => ({ ...repeat })),
        { source: "linked_issues", ref: "#44", line: 1, closing: false, labels: ["umbrella"], childRefs: ["o/r#102"] },
      ],
    }],
  };
  const narrow = requirementTraceScope(nonClosingLedger, UMBRELLA_CHANGED, { prLinkedRefs: ["o/r#42"] });
  assert.deepEqual(narrow.inScope, [], "distinct non-closing umbrella provenance still narrows");
  assert.match(narrow.outOfScope[0]!.reason, /o\/r#101, o\/r#102/, "the owning children of both documents are cited");
});

test("#1750 review round 2: no DISTINCT linked provenance record is silently dropped by the scope bound", () => {
  // The reviewer's major: even after exact-repeat dedupe, the eighth-entry
  // bound still silently dropped a NINTH DISTINCT linked record — so a late
  // closing reference could be ignored while the umbrella narrowing
  // proceeded. Every distinct relationship must participate in the
  // semantics; only the rendered reason's citation may be bounded.
  const provenance = [
    ...Array.from({ length: 9 }, (_, i) => ({
      source: "linked_issues",
      ref: `#2${String(i + 1).padStart(2, "0")}`,
      line: 1,
      closing: false,
      labels: ["umbrella"],
      childRefs: [`o/r#2${String(i + 1).padStart(2, "0")}`],
    })),
    { source: "linked_issues", ref: "#299", line: 1, closing: true, labels: ["umbrella"] },
  ];
  const ledger = {
    requirements: [{
      id: "req-umb",
      text: "The planner and the scheduler engine MUST share one feed.",
      kind: "acceptance",
      provenance,
    }],
  };
  const scope = requirementTraceScope(ledger, UMBRELLA_CHANGED, { prLinkedRefs: ["o/r#42"] });
  assert.deepEqual(scope.inScope.map((e) => e.id), ["req-umb"], "the distinct closing reference keeps the criterion mandatory");
  assert.deepEqual(scope.outOfScope, []);
  // The scoping-out path still works over many distinct records, and its
  // reason stays bounded while citing the owning children.
  const nonClosing = {
    requirements: [{
      id: "req-umb2",
      text: "The planner and the scheduler engine MUST share one feed.",
      kind: "acceptance",
      provenance: provenance.slice(0, 9),
    }],
  };
  const narrow = requirementTraceScope(nonClosing, UMBRELLA_CHANGED, { prLinkedRefs: ["o/r#42"] });
  assert.deepEqual(narrow.inScope, []);
  assert.match(narrow.outOfScope[0]!.reason, /\(\+1 more\)/, "the reason cites a bounded prefix of the owning children");
  assert.equal(narrow.outOfScope[0]!.reason.length < 2000, true, "the reason stays bounded with many distinct records");
});

test("#1749 scope: the umbrella shape is the bounded forge-label vocabulary, exact-matched", () => {
  const text = "The planner and the scheduler engine MUST share one feed.";
  // #1750: the ownership evidence is present (childRefs), so this isolates
  // the LABEL dimension — the umbrella vocabulary itself, exact-matched.
  const scopeOf = (labels: string[]): string[] =>
    requirementTraceScope({
      requirements: [{
        id: "r",
        text,
        kind: "acceptance",
        provenance: [{ source: "linked_issues", ref: "#42", line: 1, closing: false, labels, childRefs: ["o/r#101"] }],
      }],
    }, UMBRELLA_CHANGED, { prLinkedRefs: ["o/r#42"] }).inScope.map((e) => e.id);
  assert.deepEqual(scopeOf(["umbrella"]), []);
  assert.deepEqual(scopeOf(["Umbrella"]), []);
  assert.deepEqual(scopeOf(["  umbrella  "]), []);
  assert.deepEqual(scopeOf(["epic"]), []);
  // A label merely containing the vocabulary is not the vocabulary.
  assert.deepEqual(scopeOf(["umbrella-tracker"]), ["r"]);
  assert.deepEqual(scopeOf(["epics"]), ["r"]);
  assert.deepEqual(scopeOf(["enhancement"]), ["r"]);
  assert.deepEqual(scopeOf([]), ["r"]);
});

// ── #1750 (operator CR): the umbrella-parent narrowing requires TRUSTED
// criterion→child ownership evidence ─────────────────────────────────────
//
// The first #1749 cut scoped a criterion out whenever every provenance
// source was a non-closing umbrella-labeled link. That is too broad: it does
// NOT prove the specific criterion belongs to separately decomposed child
// work, yet the machine reason claimed exactly that. The unsafe case: a
// parent labeled umbrella, referenced non-closing because it holds several
// pieces of work, with THIS PR responsible for one of the parent's criteria
// — the diff materially touches it, the reviewer correctly reports it unmet,
// and the row was scoped out anyway, so `traceUnmetClaimedInScopeRows`
// ignored it and the disposition could reach APPROVE.
//
// The fix: the narrowing applies ONLY when the linked umbrella's own body
// carries a trusted decomposition associating THIS criterion with child work
// (task-list items referencing child issues, parsed conservatively at intake
// and carried through the same seams), AND the current PR does not
// contractually reference the owning child — a recognized relationship form
// (closing keyword, `Implements`/`Part of`/`Addresses`, or the title `(#N)`
// convention); a plain `Refs`/`Ref` context link, a bare mention, or an
// issue URL never enters the engine-derived reference set. Umbrella label +
// non-closing ref alone is NEVER ownership evidence; model prose and PR
// text never are.

test("#1750 NEGATIVE: non-closing umbrella label without trusted child ownership keeps a touched criterion in scope", () => {
  // The exact unsafe case from the CR: umbrella parent, non-closing ref, the
  // diff materially touches the criterion — the row stays a merge contract.
  const ledger = {
    requirements: [{
      id: "req-umb",
      text: "The planner and the scheduler engine MUST share one feed.",
      kind: "acceptance",
      provenance: [{ source: "linked_issues", ref: "#42", line: 1, closing: false, labels: ["umbrella"] }],
    }],
  };
  const scope = requirementTraceScope(ledger, UMBRELLA_CHANGED);
  assert.deepEqual(scope.inScope.map((e) => e.id), ["req-umb"], "no trusted ownership evidence → the criterion stays in scope");
  assert.deepEqual(scope.outOfScope, [], "no out-of-scope reason is emitted at all without the evidence");
});

test("#1750 BOUNDARY: trusted ownership evidence is void when the PR references the owning child", () => {
  const ledger = {
    requirements: [{
      id: "req-umb",
      text: "The planner and the scheduler engine MUST share one feed.",
      kind: "acceptance",
      provenance: [{ source: "linked_issues", ref: "#42", line: 1, closing: false, labels: ["umbrella"], childRefs: ["o/r#101"] }],
    }],
  };
  // A PR that CONTRACTUALLY references the owning child — a recognized
  // relationship form — may be that child's implementer: the criterion stays
  // mandatory. (The engine passes the canonical `repo#N` identities of its
  // contract references only — `Refs` context links, bare mentions, and
  // issue URLs never reach this set; the label / closing shape of the child
  // reference itself is irrelevant.)
  const inScope = (prRefs: readonly string[]): string[] =>
    requirementTraceScope(ledger, UMBRELLA_CHANGED, { prLinkedRefs: prRefs }).inScope.map((e) => e.id);
  assert.deepEqual(inScope(["o/r#101"]), ["req-umb"], "a canonical reference to the owning child keeps it in scope");
  assert.deepEqual(inScope(["o/r#99", "O/R#101"]), ["req-umb"], "identity matching is casefolded on the repo");
  assert.deepEqual(inScope(["o/r#101", "o/r#102"]), ["req-umb"], "one owning child referenced is enough");
  // Without the reference the trusted evidence scopes the criterion out —
  // with the reason citing the owning child.
  const out = requirementTraceScope(ledger, UMBRELLA_CHANGED, { prLinkedRefs: ["o/r#42"] });
  assert.deepEqual(out.inScope, []);
  assert.equal(out.outOfScope.length, 1);
  assert.match(out.outOfScope[0]!.reason, /o\/r#101/, "the reason cites the owning child");
  assert.equal((out.outOfScope[0] as { note?: string }).note, "out-of-scope-umbrella-parent");
});

test("#1750 NEGATIVE: the umbrella shape without decomposition keeps the reviewer's unmet report material (trace-level)", async () => {
  const workspace = makeWorkspace();
  try {
    // The organic unsafe case end to end: umbrella-labeled parent, non-closing
    // title ref, criterion whose vocabulary the diff touches, and NO
    // decomposition structure in the parent body (the shape the organic #740
    // body actually has today). The reviewer correctly reports the criterion
    // unmet — it must remain in scope and withhold approval.
    const issue = {
      ...UMBRELLA_ISSUE,
      body: "## Acceptance criteria\n- The planner and the scheduler engine MUST share one feed.\n",
    };
    const pr = { title: UMBRELLA_PR_TITLE, body: UMBRELLA_OWN_BODY };
    const linked = await buildLinkedIssueContext({
      pr,
      repo: "o/r",
      adapter: { getIssue: async (): Promise<ReadResult<unknown>> => ({ ok: true, data: issue }) },
      isForkPr: "false",
      linear: { apiKey: "", prefixes: "", timeoutSec: "20", enableForForks: "false" },
    });
    const ledger = extractRequirementLedger({
      prJson: pr,
      linkedIssuesMarkdown: Buffer.from(linked.artifacts.get("linked-issues.md") ?? new Uint8Array()).toString("utf8"),
    });
    const shared = (ledger as unknown as { requirements: Array<{ id: string; text: string; provenance: Array<Record<string, unknown>> }> })
      .requirements.find((r) => r.text.includes("share one feed"));
    assert.ok(shared, "the umbrella criterion reached the ledger");
    assert.equal(
      (shared!.provenance[0] as { childRefs?: string[] }).childRefs,
      undefined,
      "no trusted decomposition → no ownership evidence in the provenance",
    );
    const claims = [{
      requirement_id: shared!.id,
      disposition: "unmet",
      enforcement: [],
      test: [],
      reason: "the shared feed is not implemented",
    }];
    const trace = validateRequirementTrace(claims, ledger, workspace, UMBRELLA_CHANGED);
    const row = trace.rows.find((r) => r.requirement_id === shared!.id);
    assert.ok(row);
    assert.equal(row.resolution, "unmet_claimed", "the reviewer's report stays an in-scope gap claim");
    assert.ok(!row.notes.includes("out-of-scope-umbrella-parent"), "no machine reason is emitted without the evidence");
    assert.ok(!row.notes.includes("out-of-scope-reported-unmet"), "the claim is NOT disclosure-only");
    assert.deepEqual(traceUnmetClaimedInScopeRows(trace).map((r) => r.requirement_id), [shared!.id], "the unmet parent criterion withholds approval");
    assert.equal(trace.incomplete, false, "a claim alone is never a refutation, but it stays material");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("#1750 BOUNDARY (trace-level): a PR that references the owning child keeps its unmet umbrella criterion material", () => {
  const workspace = makeWorkspace();
  try {
    const ledger = {
      requirements: [{
        id: "req-umb",
        text: "The planner and the scheduler engine MUST share one feed.",
        kind: "acceptance",
        provenance: [{ source: "linked_issues", ref: "#42", line: 1, closing: false, labels: ["umbrella"], childRefs: ["o/r#101"] }],
      }],
    };
    const claims = [{
      requirement_id: "req-umb",
      disposition: "unmet",
      enforcement: [],
      test: [],
      reason: "the shared feed is not implemented",
    }];
    const trace = validateRequirementTrace(claims, ledger, workspace, UMBRELLA_CHANGED, { prLinkedRefs: ["o/r#101"] });
    const row = trace.rows.find((r) => r.requirement_id === "req-umb");
    assert.ok(row);
    assert.equal(row.resolution, "unmet_claimed", "referencing the owning child voids the ownership evidence");
    assert.ok(!row.notes.includes("out-of-scope-umbrella-parent"));
    assert.deepEqual(traceUnmetClaimedInScopeRows(trace).map((r) => r.requirement_id), ["req-umb"]);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
