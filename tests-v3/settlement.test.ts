import test from "node:test";
import assert from "node:assert/strict";
import {
  finalSettlementsToArtifact,
  foldOwnershipForDependencyQuestions,
  parseFinalSettlements,
  parseLoopSettlements,
  parseLoopSettlementsReport,
  reconcileSettlements,
  settlementsToArtifact,
  type FinalSettlementRow,
  type LoopEvidenceSettlement,
  type SettlementObligationSource,
} from "../src/enforcement/settlement.js";
import { persistedLoopSettlements } from "../src/engine/review.js";
import { buildDispositionEvidence } from "../src/disposition/engine-evidence.js";
import { computeFinalDisposition } from "../src/disposition/final.js";

// ---------------------------------------------------------------------------
// #1659 — ONE canonical per-question record shared by the native loop's
// investigation stopping and the final publication disposition.
//
// The record has two deliberately distinct dimensions:
// - EVIDENCE state (`acquired` / `cap-released` / `open`) is the loop's
//   acquisition bookkeeping. Acquisition never stops the investigation
//   (#1893); it is never proof of a clean semantic settlement.
// - SEMANTIC state (`resolved` / `finding` / `unknown` / `not-tracked`) is
//   reconciled AFTER the verdict from the same folds the final disposition
//   consumes, so the record and the disposition cannot disagree.
//
// Receipts are OBJECTIVE PROVENANCE only (#1657): a successful call never
// certifies a semantic resolution, one receipt may support several questions,
// and no allocation rule exists.
// ---------------------------------------------------------------------------

const settlement = (
  overrides: Partial<Omit<LoopEvidenceSettlement, "source">> & { source?: SettlementObligationSource | undefined } = {},
): LoopEvidenceSettlement => {
  const { source, ...rest } = overrides;
  return {
    id: "obligation-1",
    kind: "prose",
    materiality: "material",
    source: "must_check",
    evidenceState: "acquired",
    successfulAttempt: true,
    admittedBy: ["call-1"],
    successfulBy: ["call-1"],
    acquisition: "available",
    ...rest,
    ...(source !== undefined ? { source } : {}),
  };
};

const final = (
  overrides: Partial<Omit<FinalSettlementRow, "source">> & { source?: SettlementObligationSource | undefined } = {},
): FinalSettlementRow => {
  const { source, ...rest } = overrides;
  const merged: FinalSettlementRow = { ...settlement(), semantic: "unknown", foldCovered: false, ...rest, ...(source !== undefined ? { source } : {}) };
  if (source === undefined && Object.prototype.hasOwnProperty.call(overrides, "source")) {
    const { source: _drop, ...withoutSource } = merged;
    return withoutSource;
  }
  return merged;
};

// ---------------------------------------------------------------------------
// the record module: serializer + fail-closed reader.
// ---------------------------------------------------------------------------

test("#1659: the evidence record round-trips through the artifact shape", () => {
  const rows: LoopEvidenceSettlement[] = [
    settlement(),
    settlement({ id: "provenance", kind: "dependency", source: undefined, admittedBy: ["call-2", "call-5"], successfulBy: ["call-5"] }),
    settlement({ id: "trace:req-1", kind: "trace", source: undefined, evidenceState: "open", successfulAttempt: false, admittedBy: [], successfulBy: [], acquisition: "unavailable" }),
  ];
  const parsed = parseLoopSettlements(settlementsToArtifact(rows));
  assert.deepEqual(parsed, rows);
});

test("#1659: the evidence reader is fail-closed — malformed rows are dropped, never repaired", () => {
  assert.deepEqual(parseLoopSettlements(null), []);
  assert.deepEqual(parseLoopSettlements(undefined), []);
  assert.deepEqual(parseLoopSettlements("nope"), []);
  assert.deepEqual(parseLoopSettlements({ id: "obligation-1" }), []);
  // Each malformed row drops WHOLE; its neighbors keep. A receipt id that
  // does not match the shared `call-<n>` scheme drops the row (the id↔trace
  // existence check is a write-time guarantee: the loop records ids from the
  // same counter that numbers the persisted trace). The retired semantic
  // vocabulary (`discharged`) is not evidence state and is rejected too.
  assert.deepEqual(
    parseLoopSettlements([
      null,
      {},
      settlement({ id: "" }),
      { ...settlementsToArtifact([settlement()])[0]!, kind: "invented-kind" },
      { ...settlementsToArtifact([settlement()])[0]!, evidence_state: "discharged" },
      { ...settlementsToArtifact([settlement()])[0]!, successful_attempt: "yes" },
      { ...settlementsToArtifact([settlement()])[0]!, admitted_by: ["call-1", 7] },
      { ...settlementsToArtifact([settlement()])[0]!, admitted_by: ["nonsense"] },
      { ...settlementsToArtifact([settlement()])[0]!, successful_by: ["fetch-1"] },
      { ...settlementsToArtifact([settlement()])[0]!, acquisition: "partial" },
      settlementsToArtifact([settlement()])[0],
    ]),
    [settlement()],
  );
  // The drop count is reported, so a corrupted record is never silent.
  const report = parseLoopSettlementsReport([
    { ...settlementsToArtifact([settlement()])[0]!, kind: "invented-kind" },
    settlementsToArtifact([settlement()])[0],
  ]);
  assert.deepEqual(report, { rows: [settlement()], dropped: 1 });
  assert.deepEqual(parseLoopSettlementsReport(undefined), { rows: [], dropped: 0 });
});

test("#1659: the final record carries the semantic state through its own strict reader", () => {
  const rows: FinalSettlementRow[] = [
    final({ semantic: "unknown" }),
    final({ id: "trace:req-1", kind: "trace", source: undefined, semantic: "not-tracked" }),
    final({ id: "obligation-2", semantic: "resolved" }),
  ];
  const artifact = finalSettlementsToArtifact(rows);
  assert.deepEqual(parseFinalSettlements(artifact), rows);
  // A missing/invented semantic state drops the row (the loop reader alone
  // cannot stand in for the post-verdict record), and so does a missing
  // `fold_covered` flag — the dedupe the disposition performs depends on it,
  // so an unreadable flag is never assumed. `not-tracked` on a NON-trace row
  // contradicts the reconciliation contract and is refused too.
  assert.deepEqual(
    parseFinalSettlements([
      { ...artifact[0]!, semantic: "settled-clean" },
      { ...artifact[1]!, semantic: undefined },
      { ...artifact[2]!, fold_covered: undefined },
      { ...artifact[0]!, semantic: "not-tracked" },
      artifact[2],
    ]),
    [rows[2]],
  );
});

test("#1659: one receipt may support several questions — the record never allocates", () => {
  // #1657 removed the one-call-per-row allocator: receipts are shareable
  // evidence, not consumable tokens. Two rows admitted by the same executed
  // call both keep that receipt through the strict reader.
  const rows: LoopEvidenceSettlement[] = [
    settlement({ id: "obligation-1", admittedBy: ["call-1"], successfulBy: ["call-1"] }),
    settlement({ id: "obligation-2", admittedBy: ["call-1"], successfulBy: ["call-1"] }),
  ];
  assert.deepEqual(
    parseLoopSettlements(settlementsToArtifact(rows)).map((row) => [row.id, row.admittedBy]),
    [["obligation-1", ["call-1"]], ["obligation-2", ["call-1"]]],
  );
});

test("#1659: reconciliation derives the semantic state from the fold, never from admission", () => {
  const rows = [
    settlement({ id: "obligation-1" }),
    settlement({ id: "obligation-2" }),
    settlement({ id: "obligation-3" }),
    settlement({ id: "provenance", kind: "dependency", source: undefined }),
    settlement({ id: "release_delta", kind: "dependency", source: undefined, evidenceState: "open", successfulAttempt: false, admittedBy: [], acquisition: "unavailable" }),
    settlement({ id: "security_advisory", kind: "dependency", source: undefined, evidenceState: "cap-released", successfulAttempt: false, admittedBy: [], acquisition: "unavailable" }),
  ];
  const reconciled = reconcileSettlements(rows, [
    { id: "obligation-1", status: "satisfied" },
    { id: "obligation-2", status: "unmet" },
    { id: "obligation-3", status: "unresolved" },
  ]);
  assert.deepEqual(reconciled.map((row) => [row.id, row.semantic, row.foldCovered]), [
    // A successful admitted call is NOT a semantic resolution.
    ["obligation-1", "resolved", true],
    ["obligation-2", "finding", true],
    ["obligation-3", "unknown", true],
    // A shape row with NO fold row is `unknown`, not `not-tracked`: acquired
    // evidence with no semantic settlement is an unanswered question, and
    // `not-tracked` must never hide one.
    ["provenance", "unknown", false],
    // A row the loop never settled can never read as clean.
    ["release_delta", "unknown", false],
    // A cap/budget release is never a semantic settlement.
    ["security_advisory", "unknown", false],
  ]);
  // The fold still wins when it does have an outcome.
  assert.equal(
    reconcileSettlements([settlement({ id: "security_advisory", kind: "dependency", source: undefined, evidenceState: "cap-released" })], [{ id: "security_advisory", status: "satisfied" }])[0]!.semantic,
    "resolved",
  );
});

test("#1659: a dependency shape row joins ONLY the classifier-owned must_check row that NAMES its question", () => {
  // The loop keys a shape row by obligation NAME (`provenance`); the fold keys
  // the same question `obligation-<n>`. The join is the fold row's own TEXT
  // through the shared dependency mapping — no id fudging, no new key scheme —
  // and it is OWNERSHIP-gated: only the classifier-owned `must_check` source
  // may settle the question (the mirror of the harness's must_check-only
  // shape-row dedupe).
  const row = settlement({ id: "provenance", kind: "dependency", source: undefined });
  const foldRow = {
    id: "obligation-7",
    source: "must_check" as const,
    status: "satisfied" as const,
    text: "establish upstream provenance for the updated dependency: publisher and canonical source repository",
  };
  const resolved = reconcileSettlements([row], [foldRow]);
  assert.deepEqual([resolved[0]!.semantic, resolved[0]!.foldCovered], ["resolved", true]);
  // Conservative when several legitimate must_check rows name the same obligation.
  const conservative = reconcileSettlements([row], [
    foldRow,
    { id: "obligation-8", source: "must_check" as const, status: "unresolved" as const, text: "establish upstream provenance for the updated chart" },
  ]);
  assert.deepEqual([conservative[0]!.semantic, conservative[0]!.foldCovered], ["unknown", true]);
  // Unrelated fold text never matches.
  const unrelated = reconcileSettlements([row], [{ id: "obligation-9", source: "must_check" as const, status: "satisfied" as const, text: "run the test suite" }]);
  assert.deepEqual([unrelated[0]!.semantic, unrelated[0]!.foldCovered], ["unknown", false]);
  // A NON-must_check row is never an owner through its text, however exactly it
  // names the obligation: unrelated `derived`/`risk`/trusted-base prose cannot
  // resolve the dependency question, and a foreign NEGATIVE never makes the
  // shape row a `finding` either. Ids follow the real producers
  // (`obligation-<n>`, `derived-<n>`, `risk-<n>`) so the fixture stays
  // producible by the shipped pipeline.
  for (const [source, id] of [
    ["derived", "derived-1"],
    ["risk", "risk-1"],
    ["trusted_base_guidance", "obligation-9"],
  ] as const) {
    for (const status of ["satisfied", "unmet", "unresolved"] as const) {
      const foreign = reconcileSettlements([row], [{ id, source, status, text: foldRow.text }]);
      // Every foreign status leaves the shape question `unknown` — in
      // particular a foreign `unmet` never turns it into a `finding`, and a
      // foreign `satisfied` never resolves it.
      assert.deepEqual([foreign[0]!.semantic, foreign[0]!.foldCovered], ["unknown", false], `${source}/${status}`);
    }
  }
  // An outcome row with NO source is never an owner through its text either
  // (the field is optional; fail-closed, not lenient).
  const sourceless = reconcileSettlements([row], [{ id: "obligation-7", status: "satisfied" as const, text: foldRow.text }]);
  assert.deepEqual([sourceless[0]!.semantic, sourceless[0]!.foldCovered], ["unknown", false]);
  // The helper agrees, including conservative aggregation across legitimate
  // owners (a satisfied owner plus an `unmet` one settles to `unmet`).
  assert.equal(foldOwnershipForDependencyQuestions([{ id: "obligation-7", source: "derived" as const, status: "satisfied" as const, text: foldRow.text }]).has("provenance"), false);
  assert.deepEqual(
    foldOwnershipForDependencyQuestions([
      foldRow,
      { id: "obligation-8", source: "must_check" as const, status: "unmet" as const, text: "establish upstream provenance for the updated chart" },
    ]).get("provenance")?.status,
    "unmet",
  );
  // Only a trace row may be `not-tracked` (the #1658 provenance summary owns it).
  const trace = reconcileSettlements([settlement({ id: "trace:req-1", kind: "trace", source: undefined })], []);
  assert.deepEqual([trace[0]!.semantic, trace[0]!.foldCovered], ["not-tracked", false]);
});

function dispositionParts(overrides: Partial<Parameters<typeof buildDispositionEvidence>[0]> = {}) {
  return {
    completenessChecks: [],
    obligations: [],
    findings: [],
    toolCapabilityFailure: null,
    toolFloorUnmet: false,
    noEvidenceReason: null,
    partialCoverageStopReason: null,
    traceUnresolvedMaterial: false,
    traceUnmetClaimed: false,
    mechanicallyProvenUnmetRequirements: 0,
    ciConclusion: null,
    ...overrides,
  };
}

test("#1659: an ABSENT settlement field stays legacy-clean; a PRESENT malformed one withholds", () => {
  // Paired at the engine's reader seam, where the distinction is made.
  // Absent telemetry / absent budget / explicit null: no record, no gap.
  assert.deepEqual(persistedLoopSettlements({}), { settlements: [], dropped: 0 });
  assert.deepEqual(persistedLoopSettlements({ tool_loop_telemetry: null }), { settlements: [], dropped: 0 });
  assert.deepEqual(persistedLoopSettlements({ tool_loop_telemetry: { budget: {} } }), { settlements: [], dropped: 0 });
  assert.deepEqual(persistedLoopSettlements({ tool_loop_telemetry: { budget: { required_evidence_settlements: null } } }), { settlements: [], dropped: 0 });
  assert.deepEqual(persistedLoopSettlements({ tool_loop_telemetry: { budget: { required_evidence_settlements: [] } } }), { settlements: [], dropped: 0 });
  // Present-but-invalid at ANY level of the record: a drop, hence a material
  // unknown — never a silent "no record".
  for (const corrupted of [
    { tool_loop_telemetry: { budget: { required_evidence_settlements: "stripped" } } },
    { tool_loop_telemetry: { budget: { required_evidence_settlements: { id: "provenance" } } } },
    { tool_loop_telemetry: { budget: { required_evidence_settlements: 7 } } },
    { tool_loop_telemetry: { budget: "gone" } },
    { tool_loop_telemetry: "gone" },
  ]) {
    assert.equal(persistedLoopSettlements(corrupted).dropped, 1, JSON.stringify(corrupted));
  }
  // The material case end-to-end: same clean review, corrupted record ⇒
  // INCOMPLETE rather than a certified APPROVE.
  const corruptedBuild = buildDispositionEvidence(dispositionParts({
    settlementRecordDroppedRows: persistedLoopSettlements({ tool_loop_telemetry: { budget: { required_evidence_settlements: "stripped" } } }).dropped,
  }));
  const corruptedDisposition = computeFinalDisposition({
    reviewProduced: true,
    validVerdict: true,
    verdict: "approve",
    degraded: false,
    exactHead: true,
    publicationHeadBound: true,
    blockingFindingOpen: false,
    evidenceProviderBlocker: false,
    provenUnmetRequirement: corruptedBuild.provenUnmetRequirement,
    verdictBearing: true,
    approvalScopeAllowed: true,
    evidence: corruptedBuild.evidence,
  });
  assert.equal(corruptedDisposition.kind, "incomplete");
  // The legacy control: no record at all ⇒ the certified APPROVE stands.
  const legacyBuild = buildDispositionEvidence(dispositionParts({
    settlementRecordDroppedRows: persistedLoopSettlements({ tool_loop_telemetry: { budget: {} } }).dropped,
  }));
  assert.equal(legacyBuild.evidence.length, 0);
  const legacyDisposition = computeFinalDisposition({
    reviewProduced: true,
    validVerdict: true,
    verdict: "approve",
    degraded: false,
    exactHead: true,
    publicationHeadBound: true,
    blockingFindingOpen: false,
    evidenceProviderBlocker: false,
    provenUnmetRequirement: legacyBuild.provenUnmetRequirement,
    verdictBearing: true,
    approvalScopeAllowed: true,
    evidence: legacyBuild.evidence,
  });
  assert.equal(legacyDisposition.kind, "approve");
});

test("#1659: a corrupted persisted record is a material unknown, never 'no gaps'", () => {
  const build = buildDispositionEvidence(dispositionParts({ settlementRecordDroppedRows: 2 }));
  assert.deepEqual(build.evidence.map((entry) => [entry.code, entry.materiality]), [["investigation_unavailable", "material"]]);
  const disposition = computeFinalDisposition({
    reviewProduced: true,
    validVerdict: true,
    verdict: "approve",
    degraded: false,
    exactHead: true,
    publicationHeadBound: true,
    blockingFindingOpen: false,
    evidenceProviderBlocker: false,
    provenUnmetRequirement: build.provenUnmetRequirement,
    verdictBearing: true,
    approvalScopeAllowed: true,
    evidence: build.evidence,
  });
  assert.equal(disposition.kind, "incomplete");
  // A clean record (0 / absent) discloses nothing.
  assert.deepEqual(buildDispositionEvidence(dispositionParts({ settlementRecordDroppedRows: 0 })).evidence, []);
});

