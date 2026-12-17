import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeFinalDisposition } from "../src/disposition/final.js";
import { writeStepSummary, type SummaryInput } from "../src/run/summary.js";

const base = {
  reviewProduced: true, validVerdict: true, verdict: "approve", degraded: false,
  exactHead: true, publicationHeadBound: true, blockingFindingOpen: false,
  evidenceProviderBlocker: false, provenUnmetRequirement: false, verdictBearing: true,
  approvalScopeAllowed: true, evidence: [],
} as const;
const input: SummaryInput = { disposition: computeFinalDisposition(base), findings: [], linkMode: "inert" };

test("the step summary appends a decision and findings without operational details", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "run-summary-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "summary.md");
  writeFileSync(path, "Existing summary\n");
  writeStepSummary(path, {
    ...input,
    disposition: computeFinalDisposition({ ...base, verdict: "request_changes", blockingFindingOpen: true }),
    findings: [{ severity: "blocker", file: "rules.yml", line: 12, message: "This rule drops alerts." }],
  });
  const body = readFileSync(path, "utf8");
  assert.match(body, /^Existing summary\n### AI review: Request changes/);
  assert.match(body, /rules.yml:12.*This rule drops alerts/);
  assert.doesNotMatch(body, /Engine|Primary tools|Final context/);
});

test("the step summary distinguishes a context limit from an incomplete assessment", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "run-summary-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "summary.md");
  writeStepSummary(path, {
    ...input,
    disposition: computeFinalDisposition({ ...base, reviewProduced: false, validVerdict: false, unavailableCause: "context_limit" }),
  });
  assert.match(readFileSync(path, "utf8"), /Review unavailable\n\nThe changes and supporting material were too large/);
  assert.doesNotThrow(() => writeStepSummary(dir, input));
  assert.doesNotThrow(() => writeStepSummary("", input));
});
