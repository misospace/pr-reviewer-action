import { V3_CONTRACT } from "../../.v3-generated/contract.generated.js";
import { AI_MAX_TOKENS_DEFAULT, validateContract } from "../config/contract.js";
import { loadConfig, type RawInputs } from "../config/load-config.js";
import { resolveRepositoryConfig } from "../config/repository-config.js";
import { resolveCiTestJobsFromRef } from "../config/ci-test-jobs.js";
import type { TrustedCiJobs, TrustedCiTestScope } from "../config/ci-test-jobs.js";
import { resolveRequirementOwners } from "../config/requirement-owners.js";
import { assertSupportedNode } from "../runtime/node-version.js";
import { createCancellationScope, type CancellationScope } from "../runtime/signals.js";
import { FALLBACK_CORPUS_RETRUNCATION_MAX_BYTES, resolveTierBudgets } from "../corpus/budgets.js";
import { CORPUS_DIFF_SECTION_ARTIFACT, CORPUS_DIFF_SECTION_FALLBACK_ARTIFACT, CORPUS_DIFF_SECTION_SMART_ARTIFACT } from "../corpus/assemble.js";
import { prioritizeDiff } from "../corpus/diff-priority.js";
import { truncateClean } from "../corpus/truncate.js";
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { canonicalChangedFile, normalizeLinkedIssues } from "../context/types.js";
import { npmReviewInventory } from "../context/npm-review-inventory.js";
import { fenced } from "../context/fence.js";
import { type BoundedIdList } from "../context/id-lists.js";
import { redactDiffText, redactPrTextDeep, redactPrTextLines, redactText } from "../context/redact.js";
import { pythonJsonStringify } from "../precheck/metadata.js";
import { buildHarnessObligations } from "../requirements/obligations.js";
import { externalChecksConclusion } from "../precheck/decide.js";
import { renderCiEvidenceOutput } from "../gates/ci-wait.js";
import { readStandardsFileAtRef, StandardsFileRefError } from "../context/standards-file-ref.js";
import { discoverRepositorySkills, readRepositorySkill, renderExplicitSkill, renderSkillCatalog, repositorySkillsAllowed } from "../context/repository-skills.js";
import { envIntBounded, loopContextLimits, resolveLoopLimits, VERDICT_WALL_CLOCK_RESERVE_MIN_SEC, type HarnessDeps } from "../tools/harness.js";
import { harnessGatheredNoEvidence } from "../tools/execution-counts.js";
import { DEFAULT_STANDARDS_FILE_CANDIDATES } from "../context/standards-file.js";
import { runChatRequest } from "../transport/transport.js";
import {
  describeTransportFailure,
  endpointUrlCredentialOrEmpty,
  redactEndpointUrlCredential,
} from "../transport/http.js";
import { callKnownSecrets, extraHeadersForEnv } from "../transport/headers.js";
import type { TerminalProviderReason } from "../transport/terminal.js";
import { withCancellationSignal, type FetchLike } from "../platform/http.js";
import { normalizePrIdentity } from "../platform/pr.js";
import { ciGatingChecks } from "../platform/normalize.js";
import type { PlatformReadAdapter } from "../platform/types.js";
import { buildPlatformReadAdapter } from "../run/platform.js";
import type { ReviewDependencies, ReviewRequest } from "./types.js";
import { runEngineAdmission, admissionStageEnv } from "./admission.js";
import type { PrecheckOutput } from "../precheck/decide.js";
import { buildStageEnv, validateStageEnv, type RunContext, type StageEnv } from "../run/env.js";
import { RunWorkspace } from "../run/workspace.js";
import { trustFramingOverhead } from "../context/repo-map.js";
import { generateRepoMap, renderRepoMapJson, renderRepoMapMarkdown } from "../context/repo-map.js";
import { buildDependencyCoverageContext } from "../context/dependency-coverage.js";
import { buildReReviewScopeMd, computeReReviewDelta, type ReReviewScopeDelta } from "../context/rereview-scope.js";
import { buildReReviewEvidenceMd, computeReReviewEvidencePlan, renderReReviewEvidenceJson } from "../context/rereview-evidence.js";
import { renderDependencyCoverageBlock } from "../model/dependency-coverage.js";
import {
  buildLinkedIssueContext,
  buildManifestContext,
  buildRepoImpactHistory,
  parseAllowedHosts,
  parseAllowedRepos,
} from "../context/index.js";
import { extractRequirementLedger, ledgerToArtifact, renderRequirementLedgerMarkdown } from "../requirements/ledger.js";
import { requirementLedgerPresence } from "../requirements/presence.js";
import { buildTracePlan, TRACE_PLAN_ARTIFACT } from "../requirements/trace-plan.js";
// #1678 hardening: one owner for the closing-verdict requirement-decision
// contract (artifact, closing block, pre-acceptance validator, correction).
import {
  VERDICT_CONTRACT_ARTIFACT,
  buildVerdictContract,
  describeVerdictContractDiagnostics,
  renderRequiredRequirementDecisionsBlock,
  renderVerdictContractArtifact,
  renderVerdictContractCorrectionMessage,
  validateVerdictRequirementContract,
} from "../requirements/verdict-contract.js";
import { classifyPr, classificationToArtifact, DEPENDENCY_UPDATE_KINDS, parseDependencyScope } from "../classification/classify.js";
import { resolveReviewRoute, resolveTierProfiles, resolveConfidenceProfile, tierRequestShape, anthropicEffortInactiveWarning, anthropicJsonObjectsPromptOnlyWarning, anthropicStructuredOutputInactiveWarning, effectiveWireEffort, effectiveWireResponseFormat, type TierProfiles } from "../routing/tiers.js";
import { reviewerRequestedEscalation } from "../routing/escalation.js";
import { buildSpecialistCorpus } from "../specialists/corpus.js";
import { forkGate, type ForkedGate, type GateName, type GateOutcome } from "../gates/gates.js";
import { ciGateBranch } from "../gates/workloads.js";
import { runSpecialistsGate } from "../gates/specialists-gate.js";
import { specialistRequestFn } from "../gates/specialist-transport.js";
import { runClaimFalsificationPass } from "../claims/pass.js";
import { renderClaimsSection } from "../claims/render.js";
import { runDerivedObligationsPass } from "../derived/pass.js";
import { renderDerivedSectionForStatus, renderDerivedUnavailable } from "../derived/render.js";
import { buildModelRequest } from "../model/request.js";
import { callModelTier, governedScorerTransport, type TierProfile } from "../model/call.js";
import {
  DEFAULT_MAX_CONCURRENT_REQUESTS,
  GOVERNOR_PRIORITY_AUTHORITATIVE,
  GOVERNOR_PRIORITY_RECOVERY,
  GOVERNOR_PRIORITY_REQUIRED_PREPASS,
  MAX_CONFIGURABLE_CONCURRENCY,
  RUN_INFERENCE_CAP_ENV,
  configureSharedRunInferenceGovernor,
  drainSharedRunInferenceGovernor,
  inferenceGovernorFromEnv,
  parseRunInferenceCap,
  renderRunInferenceTelemetryLine,
  sharedRunInferenceGovernor,
} from "../model/governor.js";
import { formatResponseDiagnosticsLine } from "../model/response-diagnostics.js";
import { maskDiagnostic, maskKnownSecrets, redactTextDeep } from "../context/redact.js";
import { parseVerdictResponse } from "../model/verdict.js";
import { resolveReviewTriageDecision } from "../model/triage.js";
import type { RequiredCheckDispositionReceipt, ReviewTriageDecision } from "../model/types.js";
import { resolveReviewerRouting } from "../config/reviewer-routing.js";
import { resolveHumanReviewRouting, type HumanReviewRoutingMode, type HumanReviewRoutingPlan } from "../routing/human-review-routing.js";
import { buildConfidencePrompt, unresolvedConfidencePins } from "../confidence/prompt.js";
import { runConfidenceScorer } from "../confidence/scorer.js";
import { confidenceTelemetryOf, confidenceUsageWireShape, validConfidenceUsageTelemetry, type ConfidenceTelemetry, type ConfidenceUsageTelemetry } from "../confidence/telemetry.js";
import { boundConfidenceField, boundConfidenceReason, CONFIDENCE_DISABLED, CONFIDENCE_RUBRIC_VERSION, confidenceCapNote, confidenceOutputFields, confidenceReasonWithoutCapNote, maskComposedConfidenceReason, MAX_CONFIDENCE_CONCERN_EVIDENCE_CHARS, MAX_CONFIDENCE_CONCERN_FILE_CHARS, unscoredConfidenceResult, type ConfidenceResult } from "../confidence/result.js";
import { annotateAnalysisEngine, analysisEngineBase, buildUserMessage, handleModelFailure, MODEL_UNAVAILABLE_ENGINE, applySystemPromptFragments, applySpecialistLeadsFragment, applySupersededDiscussionFragment, applyRequirementTraceFragment, applyReviewTriageFragment, resolveSystemPrompt, workspaceAt, type PromptWorkspace } from "../prompt/index.js";
import { reviewArtifactFromParsed, declaredMaterialUnknownsOf, type ArtifactFinding } from "../enforcement/artifact.js";
// Signoff semantic cutover: the production semantic path is the review loop
// plus the deterministic decision boundary (docs/audits/signoff-semantic-cutover.md).
import { readReviewSnapshot, ReviewSnapshotError, type ReviewSnapshot } from "../acquisition/review-snapshot.js";
import { createCiObservation, type CiObservation, type CiObservationFinal, type CiObservationSettlement } from "../gates/ci-observation.js";
import { assembleSignoffEvidence, type SignoffCiObservation, type SignoffEvidenceGap } from "../disposition/signoff-evidence.js";
import {
  runReviewLoop,
  ReviewLoopAvailabilityError,
  TERMINAL_REVIEW_CONTRACT,
  type ReviewLoopBudget,
  type ReviewLoopCounters,
  type ReviewLoopOutcome,
  type ReviewLoopUsage,
  type ReviewToolDispatcher,
  type TerminalReviewFinding,
  type TerminalReviewVerdict,
} from "../tools/review-loop.js";
import { decideReviewBoundary, type ReviewBoundaryDecision, type SnapshotValidation } from "../disposition/review-boundary.js";
import { createHeadBlobIndex } from "./head-blobs.js";
import { acquireForkHeadStore } from "./fork-acquisition.js";
import { forgejoTokenFromEnv } from "../platform/forgejo-auth.js";
import { dispositionEvidence, type DispositionEvidence } from "../disposition/final.js";
import { buildTrackedIndex, executeToolRequest, type ToolContext, type TrackedIndex } from "../tools/executors.js";
import { resolveToolMaxRequests } from "../tools/budget.js";
import { parseCitationLocation } from "../enforcement/citations.js";
import { runProcess } from "../runtime/subprocess.js";
import { gitEnv } from "../acquisition/git-env.js";
import { applyStrictVerdictPolicy, applyVerdictPolicy, hasUnunderminedBlockingFinding, relaxCiOnlyVerdict, relaxUnverifiedBlockerVerdict, relaxVerificationOnlyVerdict } from "../enforcement/verdict-policy.js";
import { applyBlockerVerification } from "../enforcement/blocker-verification.js";
import { createActionSourceReader } from "../enforcement/action-source.js";
import { createPinnedActionWitness, resolvePinnedActionRevision } from "../enforcement/pinned-action-source.js";
import { createHeadSourceReader } from "../enforcement/source-verifier.js";
import { readWorkflowInputNamesByFile, resolveActionSlug } from "../enforcement/workflow-inputs.js";
import { capCiEvidenceFindings } from "../enforcement/ci-evidence.js";
import { applyNegativeEvidenceToRecord, negativeEvidenceRulesFromArtifact } from "../enforcement/negative-evidence.js";
import { EVIDENCE_NEGATIVE_EVIDENCE_FILE } from "../evidence/negative-evidence.js";
import { publishStepRuns } from "../publish/publish.js";
import { computeFinalDisposition, reviewResultFromDisposition, type FinalDisposition } from "../disposition/final.js";
import { buildDispositionEvidence } from "../disposition/engine-evidence.js";
import { toolCapabilityFailure, toolMinSuccessfulFloorUnmet } from "../enforcement/enforce.js";
import { isProvenHeadSha } from "../outcomes/schema.js";
import { isUnusableExecutionStopReason, loadChangedFilePaths, STOP_HARNESS_UNREADABLE, type PartialCoverage } from "../tools/coverage.js";
import { applyRequiredCheckValidation, unresolvedRequiredCheckIds } from "../enforcement/completeness.js";
import { parseHeadBoundCiEvidence, reconcileObligationsWithCiEvidence, type HeadBoundCiEvidence } from "../enforcement/required-check-ci.js";
import { applyAllEnforcement, failClosedEnforcementFired, reconcileEnforcedReviewMarkdown, type EnforcementInputs } from "../enforcement/enforce.js";
import type { ThreadReconciliationInput } from "../enforcement/threads.js";
import { listedThreadIds, prepareThreads, type ReviewThread } from "../context/review-threads.js";
import { blockingReviewObligations, candidateRowsToObligations, deriveUnresolvedCause, dispositionReceiptFromArtifact, foldObligationDispositions, isForcingObligation, mustCheckObligationsEnabled, reviewObligationsToArtifact, riskEvidenceReadPaths, unresolvedReviewObligations, type ReviewObligation } from "../enforcement/review-obligations.js";
import { derivedCoverageRow, derivedObligationStateReason, resolveDerivedObligations, type DerivedObligationResolution } from "../enforcement/derived-obligations.js";
import { riskCoverageRow, resolveRiskObligations } from "../enforcement/risk-obligations.js";
import { scanRiskObligations } from "../risk/classify.js";
import { DEFAULT_RISK_SECTION_MAX_BYTES } from "../risk/types.js";
import { renderRiskUnavailable, riskCorpusSection } from "../risk/render.js";
import { buildEvidenceLedger, checkEvidenceTagsFromArtifact, evidenceLedgerToArtifact, receiptVocabularyForTrace, type EvidenceLedger } from "../enforcement/evidence-receipts.js";
import { finalSettlementsToArtifact, parseLoopSettlementsReport, reconcileSettlements, type LoopEvidenceSettlement } from "../enforcement/settlement.js";
import { normalizeRequirementCoverage } from "../enforcement/requirement-coverage.js";
import { applyRequirementTraceEnforcement, changedSubjectText, confirmedUnmetRows, distributedRequirementHints, distributedRequirementWarnings, finalTraceFailureLog, parseChangedFileLines, requirementTraceScope, SATISFIED_NO_ENFORCEMENT_CITATION_NOTE, traceUnmetClaimedInScopeRows, unresolvedTraceRequirementIds, type ChangedFileLines } from "../enforcement/requirement-trace.js";
import { prContractIssueRefIdentities } from "../precheck/linked-issues.js";
import { pyJsonDumps } from "../evidence/pyjson.js";
import { buildRunMetadataMarker } from "../metadata/markers.js";
import { ACTION_VERSION } from "../version.js";
import {
  buildCacheHitRatioOutput,
  buildToolCallsOutput,
  formatOutputAssignment,
  formatReviewStepOutputs,
  type IncompleteReason,
  type ReviewStepOutputs,
} from "../publish/outputs.js";
import {
  assembleCorpus,
  buildEquivalentPathsSection,
  buildHumanReviewsSection,
  buildPrThreadSection,
  buildRelatedCodeSection,
  buildReviewThreadsSection,
  buildSyntaxContextSection,
  ciChecksBytes,
  deriveFork,
  extractEnrichmentArtifacts,
  filesProjection,
  generatedAttributePaths,
  persistOutputs,
  projectPr,
  renderLinkedSourcesPhase,
  runEvidencePhase,
  runImageDigestPhase,
  runNpmPackageProvenancePhase,
  authoritativeBodyRevision,
  runToolHarnessPhase,
  safeJson,
  safeJsonArray,
  seededFileTotals,
  signoffModelTurn,
  signoffProviderUnavailable,
  specialistWorkspace,
} from "../run/stages.js";
import { writeStepSummary } from "../run/summary.js";
import type { ReadResult } from "../platform/types.js";

/**
 * The action-independent v3 review engine (#726, #809): the typed successor
 * of `scripts/run_review.sh`. Stage order, artifact names and decision points
 * are v2's; state between stages is typed in-memory values (config,
 * classification, route, system prompt, verdict) plus the run workspace's
 * artifact bus — persisted to the run directory only where outputs, evals,
 * diagnostics or the shadow comparison read it. No Python, no shell.
 */

export class RunReviewError extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = "RunReviewError";
    this.exitCode = exitCode;
  }
}

/** #1541: the merge-gating id set of an enforcement pass that never ran — no
 * ids, and no count either (the count is a count of ids, and there are
 * none). The publishers turn this into an empty list and a zero count. A
 * fresh object per call: the two lists never share an array instance. */
function emptyMergeGatingIds(): BoundedIdList {
  return { ids: [], total: 0 };
}

export interface RunReviewResult {
  outputs: ReviewStepOutputs;
  /** The resolved artifact directory this run wrote to (#838 follow-up): the
   * caller's own `runDir`/`PR_REVIEWER_RUN_DIR` when given, else the fresh
   * private temp directory the default created — also logged once (`run
   * artifacts: <path>`) and written to the configured output sink as `run-dir`. */
  runDir: string;
  /** The run metadata marker the publish step embeds (a shadow-comparison
   * surface; the run entry itself never publishes). */
  marker: string;
  artifacts: ReadonlyMap<string, Uint8Array>;
  reviewArtifact: Record<string, unknown>;
  route: string;
  routeReason: string;
  analysisEngine: string;
  classification: Record<string, unknown>;
  ciGate: GateOutcome;
  specialistGate: GateOutcome;
  /** The resolved verdict policy, plus the #810 coverage record and the #812
   * CI conclusion the publish step needs for the marker and body. */
  verdictPolicy: string;
  partialCoverage?: PartialCoverage;
  ciState?: string;
  /** #1449: the run's derived-obligation state ("complete" | "unresolved" |
   * "unavailable"), present ONLY when the derived-obligation feature is
   * enabled — a disabled run has no state at all and keeps its pre-#1449
   * published bytes exactly. The publish step carries it into the PUBLISHED
   * metadata marker, so a reader of the review (not only of the run's own
   * artifacts) can tell that a trusted approve was withheld because a
   * derived architectural obligation stayed undischarged. */
  derivedObligationState?: DerivedObligationState;
  /** #1505: the run's required-evidence state ("complete" | "unresolved"),
   * present ONLY when the review-owned required-evidence contract was
   * active — an inactive run has no state at all and keeps its pre-#1505
   * published bytes exactly. The publish step carries it into the marker
   * and the approval guardrail: unresolved required evidence reads
   * `partial` and withholds the native APPROVE (COMMENT), never a
   * manufactured blocking request. */
  requiredEvidenceState?: RequiredEvidenceState;
  /** #1656: the run's authoritative final disposition — the ONE post-
   * validation object the published recommendation, the machine handoff,
   * the marker's `review_result`, the attestation and the native review
   * event all consume. Computed once, post-enforcement, from the run's
   * deterministic state plus the reason-coded evidence seam; also written
   * to the run directory as `final-disposition.json` for the standalone
   * publish read-back. Present on every review-producing run (including
   * the model-unavailable notice path). */
  finalDisposition?: FinalDisposition;
  /** #847: the #810/#702 tool-loop budget the marker recorded (mirrors the
   * harness's `tool_request_budget` for the route the marker was built
   * from); undefined when no tool harness ran. */
  toolBudget?: number;
  /** #847: which source won ("primary-override" | "smart-override" |
   * "explicit" | "tier-default" | "size-scaled"). */
  toolBudgetSource?: string;
  /** #847; #1597: tool calls the loop actually EXECUTED against that budget
   * (attempted executions; the ok-only subset is `toolCallsSuccessful`). */
  toolCallsUsed?: number;
  /** #1597: the remaining execution partitions from the same snapshot:
   * everything the model issued, the successful subset, and the refused and
   * deduplicated non-executed dispositions. Undefined when the harness
   * artifact predates #1597 or never ran. */
  toolCallsIssued?: number;
  toolCallsSuccessful?: number;
  toolCallsRefused?: number;
  toolCallsDeduplicated?: number;
  /** #895: rounds the loop actually used, and the resolved round cap it ran
   * against (see `adaptiveLoopBudgets` in src/tools/loop.ts). */
  toolRoundsUsed?: number;
  toolMaxRounds?: number;
  /** #922: the loop's conversation budget and peak (approx tokens). */
  contextBudget?: number;
  contextPeak?: number;
  /** #847: measurement follow-up: the tool loop's stop reason for the route
   * the marker was built from; undefined when no harness reported one. */
  toolStopReason?: string;
  /** #1073: the scorer's bounded advisory concerns, present only when the
   * scorer produced a scored answer; the publish step renders them as
   * advisory bullets. */
  confidenceConcerns?: Array<{ file: string; line: number | null; evidence: string }>;
  /** #1518: the requirement ids the deterministic enforcement pass could not
   * discharge (unmet or unverifiable). These are the merge-gating ids of
   * the enforcement pass, not model claims. */
  unresolvedRequirementIds?: string[];
  /** #1541: the number of DISTINCT requirement ids the enforcement pass
   * produced BEFORE the shared id cap shortened the list. The publishers
   * carry it so a consumer can tell that the cap dropped ids. */
  unresolvedRequirementIdsSourceTotal?: number;
  /** #1518: the required-check ids the deterministic enforcement pass could
   * not resolve. These are the merge-gating ids of the enforcement pass, not
   * model claims. */
  unresolvedRequiredChecks?: string[];
  /** #1521: the review-obligation rows that BLOCKED this review — the
   * deterministic enforcement pass's own rows (never model claims). A row is
   * present iff it is forcing per #1505: a review-owned
   * (`must_check`, `trusted_base_guidance`) row with status `unmet`.
   * An `unresolved` row is an availability failure (coverage, never a
   * defect) and a `derived` row is coverage, so neither rides here. The published handoff and the local
   * bundle name these rows so a controller sees WHAT blocked the review, not
   * only an opaque id. */
  unresolvedReviewObligations?: ReviewObligation[];
  /** #1541: the same honest count for the required-check ids. */
  unresolvedRequiredChecksSourceTotal?: number;
  /** #1455: the verifier's own telemetry — the unscored cause, the measured
   * latency and the provider's token counts. The publish step carries it
   * into the metadata marker; it is advisory and changes nothing else. */
  confidenceTelemetry?: ConfidenceTelemetry;
  /** Wall-clock seconds for the whole run. */
  durationSec: number;
  /** #726: the engine-owned admission decision — present on BOTH the skip
   * and the review path. `shouldReview` is the authoritative "did any review
   * stage run" signal; on the skip path the verdict fields on `outputs` are
   * neutral and the carried decision lives in `admission`. */
  shouldReview: boolean;
  /** #726: admission's skip reason ("" on the review path). */
  skipReason: string;
  /** #726: admission's BROAD_FINGERPRINT source (the publish env's
   * `BROAD_FINGERPRINT` value; "" when admission could not fingerprint). */
  diffFingerprint: string;
  /** #726: admission's resolved base SHA — the publish env's `BASE_SHA` and
   * (when the request left `baseRef` empty) the repository-config source. */
  admissionBaseSha: string;
  /** #726: the verified reviewed head — the explicit pin when present, else
   * the event head or admission's resolved head; publish env's HEAD_SHA. */
  reviewedHeadSha: string;
  /** #726: the final resolved cross-repository PR flag ('true'/'false'/'' unknown)
   * the review stages ran with; publish env's IS_FORK_PR. */
  isForkPr: string;
  /** #726: the full admission surface (carried verdict/verdict-source/
   * review-result/incomplete-reason/degraded-gate-bypass on a diff-unchanged
   * skip, resolved platform, fork flag, carried head SHA). */
  admission: PrecheckOutput;
}

const NO_GATE_OUTCOME = (gate: GateName): GateOutcome => ({
  gate,
  ran: false,
  ok: true,
  status: "not_launched",
  exitCode: null,
  durationMs: 0,
  error: null,
  survivedPids: [],
});

/** Scratch file the CI gate child writes its step outputs to. */
const CI_GATE_OUTPUT_FILE = "ci-gate-outputs.txt";

/** #1426: the commit-sha shape a prior reviewed head must prove before it
 * becomes a delta identity (the same rule the #975 carried pointer applies
 * to marker head_sha — untrusted comment content until shape-checked). */
const SHA_SHAPE = /^[0-9a-f]{7,64}$/i;

/** #978: the annotation is a workflow-command line, so untrusted provider
 * body text must not be able to break out of it — a newline would emit a
 * second line GitHub parses as its own command, and `::` reads as a command
 * separator. Control characters collapse to spaces; `::` is split. */
function annotationSafe(text: string): string {
  return text.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/::/g, ": :").trim();
}

/** #1594: the whitelist filter over the gate-output file's RAW text — the
 * engine reads the raw file once and derives both the published action
 * outputs and the `ci_checks_evidence` line from that single read. */
function ciGateOutputsFromText(text: string): string {
  const values = new Map<string, string>();
  for (const line of text.split("\n")) {
    const match = /^(ci_status_final|ci_status_skipped)=([A-Za-z_-]*)$/.exec(line.trim());
    if (match) values.set(match[1]!.replaceAll("_", "-"), match[2]!);
  }
  return [...values].map(([key, value]) => `${key}=${value}\n`).join("");
}

/** The CI gate's `ci_status_final` / `ci_status_skipped` step outputs as the
 * contract's kebab-case output assignments. */
export function ciGateOutputs(path: string): string {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return "";
  }
  return ciGateOutputsFromText(text);
}

/** Set on every gate child; a process carrying it never starts a review. */
export const GATE_CHILD_ENV = "PR_REVIEWER_GATE_CHILD";

/** Cancellation ownership for one run (#726 review). The typed scope the
 * pipeline is bound to, the checkpoints that make an aborted run
 * un-completable, and the owned gate forks the cancellation path finalizes.
 * Lives beside the engine so no caller has to re-implement any of it. */
interface RunCancellation {
  /** Wired into `forkGate`, which terminates both active gate trees. */
  readonly scope: CancellationScope;
  /** Rejects as soon as the caller's signal aborts (the explicit race). */
  readonly cancelled: Promise<never>;
  /** The only way an aborted run leaves the pipeline: throws. */
  checkpoint(): void;
  /** Claim a gate fork's launch BEFORE awaiting it: the pending launch is
   * registered synchronously, so a cancellation landing while the launch
   * suspends (the preflight/launch probes inside `forkGate`) is still
   * drained by `finalize()` — the fork is cut and its termination awaited
   * once the launch lands. Resolves with the fork for the caller. */
  claimFork<T extends ForkedGate>(launch: Promise<T>): Promise<T>;
  /** Stop tracking a fork this run has already joined. */
  release(fork: ForkedGate): void;
  /** Abort every still-outstanding owned fork. Idempotent. */
  finalize(): Promise<void>;
  /** Detach from the caller's signal (a long-lived worker signal must not
   * retain a completed run). */
  dispose(): void;
}

/** #726 review: mid-run cancellation. The engine aborts only its own scope —
 * the run must also STOP, and must never report a verdict the caller already
 * cancelled. Three cooperating surfaces, no caller-visible partial success:
 * - `cancelled` is raced against the pipeline, so the run stops being awaited
 *   the moment the caller's signal aborts;
 * - `checkpoint()` throws at every main stage boundary, so the abandoned
 *   pipeline terminates at the next boundary instead of finishing (and
 *   instead of an in-flight model verdict reaching the fallback, escalation
 *   or enforcement stages);
 * - `finalize()` aborts the gate forks this run owns — including forks whose
 *   launch is still in flight (`claimFork` registers it before the await) —
 *   awaited BEFORE the rejection is observable, so no gate child outlives a
 *   cancelled run.
 * `dispose()` removes the caller's abort listener on both exit paths.
 *
 * Exported for the cancellation-contract tests (#1183): the launch-suspension
 * seam for the process path is a controlled launch handed to `claimFork`.
 */
export function createRunCancellation(request: ReviewRequest): RunCancellation {
  const scope = createCancellationScope();
  const forks = new Set<ForkedGate>();
  const cuttings = new Set<Promise<void>>();
  const pendingLaunches = new Set<Promise<void>>();
  const detail = request.triggerReason === "" ? "" : ` (${request.triggerReason})`;
  const scopeReason = `request cancelled${detail}`;
  const message = `review request cancelled${detail}`;
  let rejectCancelled!: (error: RunReviewError) => void;
  const cancelled = new Promise<never>((_resolve, reject) => { rejectCancelled = reject; });
  // The run usually wins the race; a rejection nobody awaits would otherwise
  // surface as an unhandled rejection.
  void cancelled.catch(() => {});
  const onAbort = (): void => {
    // Owned gate children first, then the rejection: the gates learn about
    // the cancellation synchronously, the caller hears about it next.
    scope.abort(scopeReason);
    rejectCancelled(new RunReviewError(message, 1));
  };
  request.signal?.addEventListener("abort", onAbort, { once: true });
  const forget = async (fork: ForkedGate): Promise<void> => {
    try {
      await fork.abort();
    } catch {
      // A gate whose own abort failed is already gone or unlaunchable; the
      // cancellation rejection must not be replaced by its cleanup error.
    }
  };
  return {
    scope,
    cancelled,
    checkpoint(): void {
      if (scope.signal.aborted) throw new RunReviewError(message, 1);
    },
    claimFork<T extends ForkedGate>(launch: Promise<T>): Promise<T> {
      // The claim registers the launch synchronously, BEFORE the caller
      // awaits it, so a cancellation landing while the launch suspends
      // (the preflight/launch probes inside forkGate) is still drained by
      // finalize() — the window the old own()-after-await left open (#1183).
      // When the launch lands: into a live scope the fork is owned like
      // before; into an aborted scope it is never tracked as a fork nobody
      // will finalize but cut instead, and the cut is registered so
      // finalize() awaits its termination too.
      const landed = launch.then((fork) => {
        if (scope.signal.aborted) {
          const cutting = forget(fork);
          cuttings.add(cutting);
          void cutting.then(() => { cuttings.delete(cutting); });
          return cutting.then(() => fork);
        }
        forks.add(fork);
        return fork;
      });
      // finalize() drains the claim until the launch has landed AND either
      // the fork is tracked or its cut has completed; a rejected launch
      // (GateLaunchError) has no child to await and drains immediately.
      const tracked: Promise<void> = landed.then(
        () => undefined,
        () => undefined,
      );
      pendingLaunches.add(tracked);
      void tracked.then(() => { pendingLaunches.delete(tracked); });
      return landed;
    },
    release(fork: ForkedGate): void {
      forks.delete(fork);
    },
    async finalize(): Promise<void> {
      // Drain until a full pass finds nothing: a fork whose launch was still
      // in flight when the cancellation landed can register while an earlier
      // drain is awaiting, and the rejection becomes observable only once
      // every owned child is actually gone. The pre-await claim (#1183)
      // closes the window this used to state as a residual: the pending
      // launch itself keeps this drain alive from the claim, through the
      // launch landing, to the end of the landed fork's termination — no
      // owned child can slip past a final empty pass un-awaited.
      for (;;) {
        const gates = [...forks];
        const cuts = [...cuttings];
        const launches = [...pendingLaunches];
        forks.clear();
        cuttings.clear();
        pendingLaunches.clear();
        if (gates.length === 0 && cuts.length === 0 && launches.length === 0) return;
        await Promise.all([...gates.map(forget), ...cuts, ...launches]);
      }
    },
    dispose(): void {
      request.signal?.removeEventListener("abort", onAbort);
    },
  };
}

/** The action-independent v3 review engine (#726): one engine for the Action
 * adapter, the `run` CLI and any future self-hosted worker (#725). Canonical
 * intent/state arrives as `ReviewRequest`, external capabilities as
 * `ReviewDependencies` — see docs/architecture/engine-boundary.md.
 *
 * A cancelled run never resolves with a result: an abort at ANY point before
 * completion throws `RunReviewError`, so a verdict reached after the caller
 * cancelled cannot reach a later publisher. Nothing about this changes when
 * `request.signal` is absent (the Action adapter path). */
/** #1238: fold a second boundary pass (run after thread settlement
 * re-emitted prior findings) into the recorded verification result so the
 * artifact and the demotion note reflect every pass. Findings the first
 * pass processed are skipped inside the boundary itself, so the second
 * pass only reports newly settled findings. */
/** #1659: the persisted loop EVIDENCE record — read from the harness
 * artifact's telemetry budget block (`tool_loop_telemetry.budget`) with the
 * strict fail-closed reader. The raw `tool_loop_meta` is consumed at write
 * time, so the telemetry block is the persisted surface. An ABSENT telemetry
 * block, budget block or field is the legacy/non-native shape: no rows and no
 * drops (the byte-identical pre-#1659 behavior). A PRESENT but structurally
 * invalid one (a telemetry/budget value that is not an object, a settlement
 * field that is not an array) is corruption and reports a drop, so the
 * disposition discloses it as a material unknown instead of reading it as
 * "no gaps". Malformed entries are dropped AND counted for the same reason.
 * The caller reconciles the rows against the fold's semantic outcomes
 * (`reconcileSettlements`) before the disposition consumes them. Exported
 * for the integration test of the harness → engine join. */
export function persistedLoopSettlements(harness: unknown): { settlements: LoopEvidenceSettlement[]; dropped: number } {
  if (harness === null || typeof harness !== "object" || Array.isArray(harness)) return { settlements: [], dropped: 0 };
  const record = (harness as Record<string, unknown>).tool_loop_telemetry;
  // Absent telemetry is the legacy/non-native shape: no record, no gap.
  if (record === undefined || record === null) return { settlements: [], dropped: 0 };
  if (typeof record !== "object" || Array.isArray(record)) return { settlements: [], dropped: 1 };
  const budget = (record as Record<string, unknown>).budget;
  if (budget === undefined || budget === null) return { settlements: [], dropped: 0 };
  if (typeof budget !== "object" || Array.isArray(budget)) return { settlements: [], dropped: 1 };
  const report = parseLoopSettlementsReport((budget as Record<string, unknown>).required_evidence_settlements);
  return { settlements: report.rows, dropped: report.dropped };
}

/**
 * Fold the run's review-owned required-evidence obligations (#1381).
 *
 * Rows come VERBATIM from the harness-authored candidates artifact (exactly
 * what the model was shown), never re-derived here — identity drift between
 * the harness and engine layers would make exact-text dispositions unmatched
 * and permanently block. Absent candidates (fork/skipped-harness paths) fall
 * back to must_check-only rows with harness-compatible ids. The derived
 * unresolved cause is stamped ONLY on rows whose folded status is
 * `unresolved` (#1381: an `unmet` row was resolved negatively — the check
 * was performed and failed — so it carries no evidence-gathering cause; a
 * `satisfied` row carries none either). The telemetry names every
 * not-clean row regardless of which side of that line it fell on.
 * `VALIDATE_REQUIRED_CHECKS=false` removes must_check rows from the contract
 * at both layers (harness presentation and engine enforcement), so an
 * operator who disabled #750 validation does not get #1381 forcing instead.
 *
 * #1449: the #1448 derived pre-pass output joins the SAME contract — the
 * derived rows are appended BEFORE the dispositions are folded, so one fold
 * covers every source. The derived rows are the engine's own (the pre-pass
 * output is not harness-authored), and they are built by the pure resolver in
 * `src/enforcement/derived-obligations.ts` from the artifact the pre-pass
 * wrote. When the derived coverage is incomplete, exactly ONE synthetic
 * coverage-marker row is added: it states that coverage is unavailable and
 * why, it is never a defect claim, and it carries the `derivation-incomplete`
 * cause (never the harness cause).
 */
function resolveReviewObligations(
  classification: Record<string, unknown>,
  review: Record<string, unknown>,
  ws: RunWorkspace,
  harnessArtifactName: string,
  validateRequiredChecks: string | undefined,
  derivedEnabled: boolean,
  ciEvidence: HeadBoundCiEvidence | null,
  trustedCiJobs: TrustedCiJobs | null,
  reviewedHeadSha: string,
  riskEnabled: boolean,
): { obligations: ReviewObligation[]; derived: DerivedObligationResolution; contractActive: boolean; dispositionReceipt: RequiredCheckDispositionReceipt | null; ledger: EvidenceLedger } {
  const candidates = safeJson(ws.read("review-obligations-candidates.json")) as { injected?: unknown; obligations?: unknown } | null;
  const includeMustCheck = mustCheckObligationsEnabled(validateRequiredChecks);
  const candidateRows = (candidates?.injected === true && Array.isArray(candidates.obligations)
    ? candidates.obligations as unknown[]
    : []).filter((row) => includeMustCheck || (row as { source?: unknown } | null)?.source !== "must_check");
  // #1657 (review): the producer's trusted evidence tags flow from the
  // classification artifact into the obligation rows — row class is this
  // metadata, never inferred from wording. Rows without a tag are `legacy`.
  const mustCheckEvidenceTags = checkEvidenceTagsFromArtifact(classification.must_check_evidence);
  const obligations = candidateRowsToObligations(candidateRows, includeMustCheck ? stringList(classification.must_check) : [], mustCheckEvidenceTags);
  // #1449: the derived rows join the contract before the fold. The feature
  // gate is the operator-only `derived-obligations` input — off means no
  // rows, no coverage claim, and byte-identical behavior.
  const derived = resolveDerivedObligations(safeJson(ws.read("derived-obligations.json")), derivedEnabled);
  const derivedRows: ReviewObligation[] = derived.rows.map((row) => ({
    id: row.id,
    source: "derived",
    text: row.text,
    status: "unresolved",
    cause: null,
    // #1627: a pre-fold row has matched no disposition yet; the fold
    // assigns the final reason on every path.
    reason: "no-disposition",
    anchors: row.anchors,
  }));
  if (derived.coverage === "incomplete") {
    const coverageRow = derivedCoverageRow(derived);
    if (coverageRow !== null) {
      derivedRows.push({
        id: coverageRow.id,
        source: "derived",
        text: coverageRow.text,
        status: "unresolved",
        cause: coverageRow.cause,
        // #1627: the marker's reason restates its own pre-set cause.
        reason: "derivation-incomplete",
      });
    }
  }
  // #1577: the deterministic risk-evidence rows join the SAME contract
  // before the fold, with the #1449 coverage semantics: an undischargeable
  // scan-coverage marker on incomplete scan coverage, and rows the fold can
  // close only with a rationale that names a flagged path.
  const risk = resolveRiskObligations(safeJson(ws.read("risk-obligations.json")), riskEnabled);
  const riskRows: ReviewObligation[] = risk.rows.map((row) => ({
    id: row.id,
    source: "risk",
    text: row.text,
    status: "unresolved",
    cause: null,
    anchors: row.anchors,
  }));
  if (risk.coverage === "incomplete") {
    const coverageRow = riskCoverageRow(risk);
    if (coverageRow !== null) {
      riskRows.push({
        id: coverageRow.id,
        source: "risk",
        text: coverageRow.text,
        status: "unresolved",
        cause: coverageRow.cause,
      });
    }
  }
  const dispositions = Array.isArray(review.required_check_dispositions)
    ? review.required_check_dispositions as Array<{ check: string; status: string; rationale?: string | null }>
    : null;
  // #1577 (review fix): the risk discharge must be backed by the run's OWN
  // evidence receipt — deterministic records, never model output. Two
  // sources, both records the run already wrote: the harness result's
  // executed-call log (a successful read of the path) and the
  // assembler-certified corpus-diff payload (#921's byte-exact rule — the
  // path's complete head diff rode the review corpus, so the actual changed
  // lines were in the reviewer's context). The candidate set feeds only the
  // credit lookup: a path with no chunk in the raw diff earns nothing, so
  // widening it with the dispositions' cited paths can never credit a path
  // the run did not actually carry.
  // #1627: the disposition parser's drop receipt rides the review artifact
  // (`ai-output.json`) and joins the fold's own disclosure — the drops are
  // unattributable by definition, so they are never per-row reasons.
  const dispositionReceipt = dispositionReceiptFromArtifact(review.required_check_disposition_receipt);
  // #1657: the evidence-receipt ledger — derived STRICTLY from the
  // enforcement harness artifact's `tool_calls`/`tool_results` traces, the
  // assembler-certified corpus-diff payloads, and the CI gate's head-bound
  // evidence (the acquisitions the run itself recorded; the same surface
  // `verdictHarnessFindingsBody` renders from). The gate is INERT only when
  // the artifact is absent and nothing code-owned was derived (fresh
  // standard-call and fork paths); verified npm comparison receipts still
  // produce a valid ledger without a harness trace (#1821 review of #1825),
  // and a PRESENT-but-malformed trace REFUSES the ledger, which keeps the
  // gate active with nothing usable (#1634 review's fail-closed rule, carried
  // over). No model prose, no tool result bodies: objective fields only.
  const harness = safeJson(ws.read(harnessArtifactName)) as { stop_reason?: unknown; planning_error?: unknown; error?: unknown; successful_request_count?: unknown; tool_calls?: unknown; tool_results?: unknown; tool_loop_telemetry?: unknown } | null;
  const riskAnchorPaths = new Set<string>();
  for (const row of riskRows) {
    for (const anchor of row.anchors ?? []) {
      const separator = anchor.lastIndexOf(":");
      for (const part of separator === -1 ? [anchor] : [anchor, anchor.slice(0, separator)]) {
        const normalized = part.trim().replace(/^\.\//, "").replace(/\/+$/, "");
        if (normalized !== "") riskAnchorPaths.add(normalized);
      }
    }
  }
  const candidatePaths = [...riskAnchorPaths];
  for (const entry of dispositions ?? []) {
    if (entry === null || typeof entry !== "object" || typeof entry.rationale !== "string") continue;
    for (const token of entry.rationale.match(/[A-Za-z0-9_./\\:-]+/g) ?? []) {
      const normalized = (token.split(":")[0] ?? "").trim().replace(/^\.\//, "").replace(/\/+$/, "");
      if (normalized !== "") candidatePaths.push(normalized);
    }
  }
  // Corpus-diff credit candidates: every changed file is eligible (a path
  // with no chunk in the raw diff earns nothing, so widening the candidate
  // set can never credit a file the corpus did not actually carry).
  for (const path of loadChangedFilePaths((name) => ws.readText(name))) {
    if (path !== "") candidatePaths.push(path);
  }
  const certifiedDiffPayloads = [
    ws.readText(CORPUS_DIFF_SECTION_ARTIFACT),
    ws.readText(CORPUS_DIFF_SECTION_SMART_ARTIFACT),
    ws.readText(CORPUS_DIFF_SECTION_FALLBACK_ARTIFACT),
  ].filter((payload): payload is string => payload !== null && payload !== "");
  const ledger = buildEvidenceLedger({
    toolCalls: harness?.tool_calls,
    toolResults: harness?.tool_results,
    certifiedDiffPayloads,
    rawDiff: ws.readText("pr.diff"),
    candidatePaths,
    ciEvidence,
    // #1821: this run's code-owned npm published-package comparison facts.
    npmPackageComparisons: safeJson(ws.read("npm-package-comparisons.json")),
    reviewedHeadSha,
  });
  // #1577 (review fix): the risk discharge must be backed by the run's OWN
  // evidence receipt — deterministic records, never model output. Two
  // sources, both records the run already wrote: the harness result's
  // executed-call log (a successful read of the path) and the
  // assembler-certified corpus-diff payload (#921's byte-exact rule — the
  // path's complete head diff rode the review corpus, so the actual changed
  // lines were in the reviewer's context).
  const readPaths = riskEvidenceReadPaths({
    harness,
    rawDiff: ws.readText("pr.diff"),
    certifiedDiffPayloads,
    candidatePaths,
  });
  const folded = foldObligationDispositions([...obligations, ...derivedRows, ...riskRows], dispositions, ledger, { readPaths });
  const cause = deriveUnresolvedCause({
    stopReason: typeof harness?.stop_reason === "string" ? harness.stop_reason : null,
    harnessError: harness?.error != null ? String(harness.error) : null,
    planningError: harness?.planning_error != null ? String(harness.planning_error) : null,
    // #1597: the cause predicate asks "did the investigation produce ANY
    // usable evidence" — the ok-status count, historically carried under
    // the executed-only name. Read the truthfully-named field; the
    // executed count now includes failed attempts and would mask a
    // all-calls-errored run.
    // #1606: this consumer keeps the EVIDENCE meaning (calls that
    // succeeded) — a run whose every call failed gathered no evidence and
    // must read as such. The tool-failure ENFORCEMENT reads the other
    // count (calls attempted) for its own question; the two consumers read
    // the counters through ONE shared reader
    // (`src/tools/execution-counts.ts`), so they cannot drift apart.
    degraded: harnessGatheredNoEvidence(harness),
  });
  // Only an `unresolved` row carries the evidence-gathering cause; a
  // `satisfied` row was resolved positively and an `unmet` row negatively.
  // #1449: a row that already carries its own cause (the synthetic derived
  // coverage marker) keeps it — the harness cause never describes a
  // derivation that never ran.
  // #1594: the CI-evidence reconciliation runs AFTER cause annotation so
  // every downstream consumer (persistReviewObligations, the required-
  // evidence state, the enforcement gate, and the strict mapping) reads the
  // reconciled rows: a head-bound green test-execution check discharges an
  // unresolved test-run ask with `resolvedBy` provenance; a head-bound
  // failed one contradicts a model-claimed satisfaction. Derived rows never
  // reconcile, and an `unmet` (forcing) row is never argued away.
  const annotated = folded.map((obligation) => (
    obligation.status === "unresolved" ? { ...obligation, cause: obligation.cause ?? cause } : obligation
  ));
  return {
    obligations: reconcileObligationsWithCiEvidence(annotated, ciEvidence, reviewedHeadSha, trustedCiJobs),
    derived,
    // #1577: the risk rows already ride `obligations` and the
    // required-evidence state; the scan's own coverage answer needs no
    // separate field on the result.
    // #1627: the parser's drop receipt, re-recorded on the fold artifact
    // and in the log line (null when the parser reported nothing).
    dispositionReceipt,
    // #1657: the evidence-receipt ledger the folds were given, so the #750
    // completeness fold (applied later, over the same artifact) validates
    // the very same satisfied answers against the very same receipts — the
    // two folds agree.
    ledger,
    // #1505: whether the review-owned required-evidence contract was ACTIVE
    // this run (the must_check checklist enabled, or trusted-base rows were
    // injected). The required-evidence state and its publish sentinel exist
    // only for an active contract — an inactive run keeps its bytes
    // exactly. #1577: an enabled risk-obligation scan activates the
    // contract too, so the withhold cannot be opted out of implicitly.
    contractActive: includeMustCheck || candidates?.injected === true || risk.enabled,
  };
}

function persistReviewObligations(
  ws: RunWorkspace,
  obligations: ReviewObligation[],
  dispositionReceipt: RequiredCheckDispositionReceipt | null,
  log: (line: string) => void,
): void {
  if (obligations.length === 0) return;
  ws.write("review-obligations.json", pyJsonDumps(reviewObligationsToArtifact(obligations, dispositionReceipt)));
  const unmet = obligations.filter((item) => item.status === "unmet");
  const unresolved = obligations.filter((item) => item.status === "unresolved");
  const satisfied = obligations.length - unmet.length - unresolved.length;
  // #1627: the reason summary replaces the per-id detail — the ids are
  // persisted in review-obligations.json, and the log only needs the
  // content-free counts of WHY rows stayed unresolved. Bounded by the
  // closed reason vocabulary; a pre-#1627 row without a reason reads as
  // `unknown`.
  const reasonCounts = new Map<string, number>();
  for (const item of unresolved) {
    const reason = item.reason ?? "unknown";
    reasonCounts.set(reason, (reasonCounts.get(reason) ?? 0) + 1);
  }
  const reasonDetail = unresolved.length > 0
    ? ` (${[...reasonCounts.entries()].map(([reason, count]) => `${reason}=${count}`).join(", ")})`
    : "";
  // #1449: the derived counts ride the same line, and only when derived rows
  // exist — a run without them keeps the #1381 line byte-for-byte.
  const derived = obligations.filter((item) => item.source === "derived");
  const derivedDetail = derived.length > 0
    ? ` | derived: ${derived.length} total, ${derived.filter((item) => item.status === "satisfied").length} satisfied, ${derived.filter((item) => item.status === "unmet").length} unmet, ${derived.filter((item) => item.status === "unresolved").length} unresolved`
    : "";
  // #1627: the disposition parser's drop receipt — counts by drop reason
  // plus the truncation flag — rides the same line only when the parser
  // reported something. Content-free counts, never check text.
  const dropCounts = new Map<string, number>();
  for (const drop of dispositionReceipt?.dropped ?? []) {
    dropCounts.set(drop.reason, (dropCounts.get(drop.reason) ?? 0) + 1);
  }
  const dropDetail = dispositionReceipt !== null
    ? ` | disposition-drops: ${[
        ...[...dropCounts.entries()].map(([reason, count]) => `${reason}=${count}`),
        ...(dispositionReceipt.capReached ? ["cap-reached"] : []),
      ].join(", ")}`
    : "";
  log(`Review obligations: ${obligations.length} total, ${satisfied} satisfied, ${unmet.length} unmet, ${unresolved.length} unresolved${reasonDetail}${derivedDetail}${dropDetail}`);
}

/**
 * #1449: the derived-obligation state artifact. Written ONLY when the
 * feature is enabled (a disabled run must not create the file), and it
 * records the coverage answer next to the rows that carry it — so an
 * operator can tell "the derivation found nothing" from "the derivation
 * never completed" without reading the pre-pass artifact.
 *
 * The `reason` field is the reason for the DISCLOSED state (see
 * `derivedObligationStateReason`): the closed coverage reason when the
 * derivation never completed, `not-discharged` when the coverage is
 * complete but a row stayed open, and null when every row was discharged.
 */
function persistDerivedObligationState(
  ws: RunWorkspace,
  derived: DerivedObligationResolution,
  obligations: readonly ReviewObligation[],
  reason: string | null,
): void {
  if (!derived.enabled) return;
  const rows = obligations
    .filter((obligation) => obligation.source === "derived")
    .map(({ id, source, text, status, cause }) => ({ id, source, text, status, cause }));
  ws.write("derived-obligation-state.json", `${pyJsonDumps({
    version: 1,
    enabled: derived.enabled,
    coverage: derived.coverage,
    reason,
    obligations: rows,
  })}\n`);
}

/**
 * #1449: the run's derived-obligation state — the one word a reader needs
 * to tell WHY a trusted approve was withheld.
 *
 * - "unavailable": the derivation never completed (or never ran), so the
 *   derived-obligation coverage is unknown — the synthetic coverage-marker
 *   row is what withheld the approval;
 * - "unresolved": the derivation completed, but at least one derived row
 *   stayed undischarged;
 * - "complete": the derivation completed and every derived row was
 *   discharged — including the clean "no obligations" answer.
 *
 * A DISABLED run has no state at all (""): the marker and the coverage
 * record then keep their pre-#1449 bytes exactly.
 */
export type DerivedObligationState = "complete" | "unresolved" | "unavailable";

function derivedObligationState(
  derived: DerivedObligationResolution,
  obligations: readonly ReviewObligation[],
): DerivedObligationState | "" {
  if (!derived.enabled) return "";
  if (derived.coverage === "incomplete") return "unavailable";
  const rows = obligations.filter((obligation) => obligation.source === "derived");
  return rows.every((obligation) => obligation.status === "satisfied") ? "complete" : "unresolved";
}

/** #1505: the run's required-evidence state — the one word a reader needs
 * to tell WHY a trusted approve was withheld when required review evidence
 * stayed unresolved (budget exhausted, tool capability, provider failure).
 *
 * - "unresolved": the contract was active and at least one `must_check` or
 *   `trusted_base_guidance` row stayed non-satisfied;
 * - "complete": the contract was active and every row was discharged —
 *   including the clean "no obligations" answer.
 *
 * An INACTIVE contract has no state at all (""): the marker and the
 * coverage record then keep their pre-#1505 bytes exactly. (The `derived`
 * state has an "unavailable" arm because a derivation can fail to run;
 * the required-evidence rows always exist once the contract is active, so
 * there is nothing to be unavailable.) */
export type RequiredEvidenceState = "complete" | "unresolved";

function requiredEvidenceObligationState(
  contractActive: boolean,
  obligations: readonly ReviewObligation[],
): RequiredEvidenceState | "" {
  if (!contractActive) return "";
  // #1657: a must_check row the evidence layer classified as a REVIEW PROMPT
  // (generic auth/path/security/scrutiny or absence ask) is not required
  // evidence — its unresolved disposition is disclosed reason-coded but it
  // never withholds the trusted approval on its own (a generic high-priority
  // scrutiny row cannot independently poison an adequate review; a concrete
  // objective gate or the reviewer's material unknown/finding is what
  // affects the merge, and #1656 owns that disposition). Rows with no
  // rowClass (pre-#1657 callers) keep today's semantics. Attention rows
  // never reach the contract at all.
  const rows = obligations.filter((obligation) =>
    obligation.source !== "derived"
    && !(obligation.source === "must_check" && obligation.rowClass === "review-prompt"));
  return rows.every((obligation) => obligation.status === "satisfied") ? "complete" : "unresolved";
}

/** #1505: persist the run's required-evidence state sentinel next to the
 * derived one. Written ONLY when the contract was active, so the file is
 * the run's own "the contract was on" flag the publish boundary fails
 * closed on (an unreadable state over a present sentinel is
 * `unavailable` → approval withheld, never approved). */
function persistRequiredEvidenceState(
  ws: RunWorkspace,
  contractActive: boolean,
  obligations: readonly ReviewObligation[],
): void {
  if (!contractActive) return;
  const rows = obligations
    .filter((obligation) => obligation.source !== "derived")
    .map(({ id, source, text, status, cause, rowClass }) => ({
      id, source, text, status, cause,
      // #1657: the must_check evidence class rides the sentinel additively
      // so the publish-side reader can see WHY a row is (or is not) part of
      // the withhold set.
      ...(rowClass !== undefined ? { row_class: rowClass } : {}),
    }));
  ws.write("required-evidence-state.json", `${pyJsonDumps({
    version: 1,
    enabled: true,
    obligations: rows,
  })}\n`);
}

function mergeBlockerVerificationPasses(
  first: Awaited<ReturnType<typeof applyBlockerVerification>> | null,
  second: Awaited<ReturnType<typeof applyBlockerVerification>>,
): Awaited<ReturnType<typeof applyBlockerVerification>> {
  if (first === null) return second;
  return { findings: [...first.findings, ...second.findings], demoted: first.demoted + second.demoted };
}

export async function runReviewEngine(request: ReviewRequest, dependencies: ReviewDependencies): Promise<RunReviewResult> {
  if (request.signal !== undefined && request.signal.aborted) throw new RunReviewError("review request cancelled before start", 1);
  const cancellation = createRunCancellation(request);
  // ── #1515: the run-scoped inference governor ──────────────────────────
  // ONE run-wide admission point for the model request paths (tier calls,
  // native-loop turns, specialist/pre-pass/trace-repair transports, the
  // confidence scorer). The cap comes from the ambient
  // `AI_MAX_CONCURRENT_MODEL_REQUESTS` env-only knob; UNSET/EMPTY enables the
  // conservative DEFAULT cap (#1515 review fix: "bounded configurable
  // concurrency with a conservative default" — the unconfigured burst is the
  // one the knob exists to bound), an explicit `0` is the operator's opt-out
  // (the disabled compatibility posture, in which `admit` runs each request
  // directly and existing single-call paths are behavior-identical), and an
  // invalid value warns by name and falls back to the conservative default —
  // a typo never silently unbounds the run. Installed here and cleared in the
  // finally, so one run can never inherit another run's policy.
  const capConfig = parseRunInferenceCap(request.ambient[RUN_INFERENCE_CAP_ENV]);
  const governor = inferenceGovernorFromEnv(request.ambient);
  if (capConfig.kind === "enabled" && dependencies.quiet !== true) {
    dependencies.log(`inference governor: run-wide cap ${capConfig.cap} concurrent model request(s)`);
  } else if (capConfig.kind === "invalid") {
    dependencies.error(`WARNING: ${RUN_INFERENCE_CAP_ENV}=${JSON.stringify(capConfig.raw)} is not a positive integer up to ${MAX_CONFIGURABLE_CONCURRENCY}; using the default run-wide cap of ${DEFAULT_MAX_CONCURRENT_REQUESTS}`);
  }
  configureSharedRunInferenceGovernor(governor);
  try {
    const run = runReviewStages(request, dependencies, cancellation);
    // Cancellation abandons this promise mid-flight; its outcome is already
    // owned by the race below, and must never become an unhandled rejection.
    void run.catch(() => {});
    const result = await Promise.race([run, cancellation.cancelled]);
    // The last word: a result is accepted only while the caller's signal is
    // un-aborted, closing the window between the last checkpoint and here.
    cancellation.checkpoint();
    return result;
  } finally {
    // Awaited before the rejection is observable: owned gate children are
    // gone by the time the caller learns the run was cancelled.
    await cancellation.finalize();
    cancellation.dispose();
    // #1515: the governor is run-scoped — drop this run's policy before the
    // process could serve anything else (and so a reused process or a test
    // can never inherit it).
    configureSharedRunInferenceGovernor(null);
  }
}

/** #1380 budget priority: on a dependency update the optional claim
 * pre-pass must never compete ahead of the mandatory dependency-evidence
 * obligations (#1379 provenance/release-delta/security work), so its launch
 * is gated on the evidence phase settling. The evidence promise never
 * rejects (the phase catches internally); the pass-through rejection handler
 * keeps that fail-soft property explicit. Non-dependency PRs launch
 * concurrently, unchanged. */
export function claimsPrepassGate(
  dependencyUpdate: boolean,
  evidencePhase: Promise<unknown>,
): Promise<void> {
  if (!dependencyUpdate) return Promise.resolve();
  return evidencePhase.then(() => undefined, () => undefined);
}

/** #1645: re-read the authoritative live thread listing at settlement time.
 * The enforcement view was built once at context time; this fresh read is
 * what a carried thread must be proven against before it can block. A failed
 * or unsupported read fails open — every listed thread becomes `unknown`,
 * disclosed, never promoted into a blocker. A read that succeeds but declares
 * the listing incomplete (a capped window or a failed sub-read) carries
 * `complete: false` through, so EVERY carried thread reconciles as `unknown`:
 * a partial enumeration proves neither that a thread is live-unresolved nor
 * that it is resolved or gone, and historical state must never block on it
 * (maintainer review 5885372900). The same holds for a listed row whose
 * live state could not be parsed into a thread: its id is positively carried
 * by the listing (`listedThreadIds`), so it reconciles `unknown` — a listing
 * cannot prove a thread absent while it contains it. */
async function buildThreadReconciliation(adapter: PlatformReadAdapter, headSha: string): Promise<ThreadReconciliationInput> {
  const empty: ThreadReconciliationInput = { available: false, unresolvedIds: new Set(), resolvedIds: new Set(), headSha };
  try {
    let fetched = await adapter.listReviewThreads();
    // One bounded retry: a transient blip on this read must not silently
    // fail open every carried thread; a genuinely dead or unsupported read
    // still lands on `available: false` (disclosed unknown, never a blocker).
    if (!fetched.ok) fetched = await adapter.listReviewThreads();
    if (!fetched.ok) return empty;
    const unresolvedIds = new Set<string>();
    const resolvedIds = new Set<string>();
    const parsed = prepareThreads(fetched.data);
    for (const thread of parsed) {
      (thread.resolved ? resolvedIds : unresolvedIds).add(thread.threadId);
    }
    const parsedIds = new Set(parsed.map((thread) => thread.threadId));
    const unparsedIds = new Set([...listedThreadIds(fetched.data)].filter((id) => !parsedIds.has(id)));
    return { available: true, unresolvedIds, resolvedIds, unparsedIds, headSha, complete: fetched.complete !== false };
  } catch {
    return empty;
  }
}

/** review.sh `run_review`: the pipeline body. Cancellation boundaries are the
 * `checkpoint()` calls; everything else here is the unchanged pipeline. */
async function runReviewStages(request: ReviewRequest, dependencies: ReviewDependencies, cancellation: RunCancellation): Promise<RunReviewResult> {
  const checkpoint = (): void => cancellation.checkpoint();
  const clock = dependencies.now ?? ((): number => Date.now() / 1000);
  const started = clock();
  const log = (line: string): void => {
    if (dependencies.quiet) return;
    dependencies.log(line);
  };
  const errorLog = (line: string): void => dependencies.error(line);
  const annotate = dependencies.annotate;

  assertSupportedNode(process.versions.node);
  if (request.ambient[GATE_CHILD_ENV] === "1") {
    throw new RunReviewError("refusing to start a review inside a gate child process");
  }
  const contract = validateContract(V3_CONTRACT);
  // A request that pins BOTH the event head and an explicit head to different
  // commits is contradictory: fail closed loudly instead of silently preferring
  // one (#726 review). Both values are caller-supplied commit SHAs.
  if (
    request.eventHeadSha !== undefined && request.eventHeadSha !== ""
    && request.headSha !== "" && request.eventHeadSha !== request.headSha
  ) {
    throw new RunReviewError(`contradictory request: eventHeadSha ${request.eventHeadSha} and headSha ${request.headSha} name different commits`);
  }

  // ── Admission stage (#726: engine-owned precheck/fingerprint decision) ─
  // The platform adapter is constructed ONCE here — from the pre-admission
  // stage env, exactly where the Action adapter's precheck adapter used to be
  // built — and shared by every later stage (the duplicate preflight an
  // idempotent auth exchange collapses to one). It is built before the
  // config stage because the trusted base ref is unknown until admission
  // resolves it; adapter-relevant env keys (platform resolution, tokens,
  // REPO/PR_NUMBER) are identical in the pre- and post-resolution envs.
  const adapter: PlatformReadAdapter = dependencies.adapter
    ?? buildPlatformReadAdapter(
      admissionStageEnv(contract, request, dependencies.workspace) as StageEnv,
      request.signal !== undefined
        ? withCancellationSignal(dependencies.fetchImpl, request.signal)
        : dependencies.fetchImpl,
    );
  await adapter.preflightAuthentication?.();
  checkpoint();
  const pre = await runEngineAdmission(contract, request, dependencies.workspace, adapter, errorLog);
  checkpoint();
  if (pre.should_review !== "true") {
    // Skip: no model spend, no further stages. The host owns the skip's
    // side effects (outputs, stderr/summary rendering, fork reply, label
    // cleanup) from the result's admission fields.
    log(`precheck: skipped (${pre.skip_reason || "<none>"})`);
    return admissionSkipResult(pre, Math.max(0, clock() - started), dependencies);
  }
  // Host between-stage side effects (the Action adapter's #914 ack
  // reaction), after a passing admission and before any review stage.
  await dependencies.onAdmission?.(pre);
  checkpoint();

  // ── Config stage (config.sh) ─────────────────────────────────────────
  const raw: Record<string, string | undefined> = { ...request.inputs };
  // The trusted base ref: explicit request state wins (direct callers);
  // otherwise the admission-resolved base fills it in — the Action path's
  // "adapter path fills from event" case. Repository config is resolved from
  // this folded ref only NOW: before admission it was unknowable.
  const baseRef = request.baseRef !== "" ? request.baseRef : pre.base_sha;
  let effectiveRaw = raw;
  if (baseRef !== "") {
    const resolution = resolveRepositoryConfig(contract, raw, {
      baseRef,
      workspace: dependencies.workspace,
    });
    for (const warning of resolution.warnings) errorLog(`repository config: ${warning}`);
    effectiveRaw = resolution.raw;
  }
  const headSha = request.headSha !== "" ? request.headSha : (request.eventHeadSha || pre.head_sha);
  const ciTestJobs = baseRef !== ""
    ? resolveCiTestJobsFromRef({ baseRef, headRef: headSha, workspace: dependencies.workspace })
    : { jobs: new Map<string, TrustedCiTestScope>(), refusedJobs: new Map<string, TrustedCiTestScope>(), warnings: [], sourcePath: null, identitiesRefused: false, workflowSurfaceTrusted: true };
  for (const warning of ciTestJobs.warnings) errorLog(`ci test jobs: ${warning}`);
  // Applied-config visibility (#1820 review): the reason codes alone should
  // not be the only trace of a trusted config that failed to match.
  if (ciTestJobs.sourcePath !== null) errorLog(`ci test jobs: applied ${ciTestJobs.sourcePath} (${ciTestJobs.jobs.size} identities)`);
  const config = loadConfig(contract, effectiveRaw);
  // Assigned unconditionally below, once the resolved fork flag is known —
  // skill discovery must wait for the fail-closed fork gate (#1043 review:
  // CodeQL flagged the dead initializer).
  let skillCatalog: ReturnType<typeof discoverRepositorySkills>;

  // #838: the engine requires an explicit run dir; host adapters own defaults.
  const runDir = dependencies.runDir;
  const workspace = dependencies.workspace;
  log(`run artifacts: ${runDir}`);
  persistOutputs(dependencies.outputsSink, formatOutputAssignment("run-dir", runDir));
  const repo = config.repo !== "" ? String(config.repo) : request.repository;
  const prNumberRaw = config.prNumber;
  const prNumber = prNumberRaw !== "" && prNumberRaw !== undefined ? String(prNumberRaw) : request.prNumber;
  // #726: fold the admission outputs into the review stage state exactly the
  // way actionMain did: PLATFORM = resolved (request value as fallback),
  // FORGEJO_API_URL = admission's effective URL, fork flag from admission.
  // The reviewed head is the explicit pin when present, else the event's
  // head, else admission's resolved head — the pin was verified against
  // admission's supersession check, so pin === pre.head_sha whenever
  // admission passed with a pin.
  const context: RunContext = {
    workspace,
    runDir,
    repo,
    prNumber,
    headSha,
    isForkPr: request.isForkPr !== "" ? request.isForkPr : pre.is_fork_pr,
    platform: pre.resolved_platform || request.platform,
    forgejoApiUrl: pre.effective_forgejo_api_url,
    ciChecksFile: request.ciChecksFile,
    outputFilePath: dependencies.outputsSink,
    stepSummaryPath: dependencies.stepSummaryPath ?? "",
    baseRef,
    repositorySkillsEnabled: String(config.repositorySkills === true),
    repositorySkillPath: typeof config.repositorySkillPath === "string" ? config.repositorySkillPath : "",
    repositorySkillsRef: "",
    repositorySkillsPaths: "[]",
    repositorySkillsCatalog: "",
    repositorySkillsFingerprint: "",
    repositorySkillAddendum: "",
  };
  const env = buildStageEnv(config, context, request.ambient as NodeJS.ProcessEnv) as StageEnv;
  const missing = validateStageEnv(env);
  if (missing !== null) throw new RunReviewError(missing);

  const budgets = resolveTierBudgets({
    modelContextTokens: env.MODEL_CONTEXT_TOKENS,
    primaryModelContextTokens: env.PRIMARY_MODEL_CONTEXT_TOKENS,
    smartModelContextTokens: env.SMART_MODEL_CONTEXT_TOKENS,
    // #922: only a configured fallback model can receive the shared corpus.
    fallbackModelContextTokens: (env.AI_FALLBACK_MODEL ?? "") !== "" ? env.FALLBACK_MODEL_CONTEXT_TOKENS : undefined,
    aiMaxTokens: env.AI_MAX_TOKENS,
    contextLimitMode: env.CONTEXT_LIMIT_MODE,
  });
  // #922: a declared window too small for the native loop fails up front,
  // like a too-small corpus window, rather than overflowing every turn.
  if ((env.TOOL_MODE ?? "off").toLowerCase() === "native_loop") {
    loopContextLimits(env, "primary");
    if (env.AI_SMART_MODEL) loopContextLimits(env, "smart");
    // #1598 (review): the fallback tier's native loop enforces the fallback
    // lane's own window, so a fallback window too small for the loop fails
    // up front too — before the failover would ever need it.
    if ((env.AI_FALLBACK_MODEL ?? "") !== "") loopContextLimits(env, "fallback");
  }
  env.MAX_CORPUS = String(budgets.primary.maxCorpus);
  env.MAX_DIFF = String(budgets.primary.maxDiff);
  env.MAX_FILES = String(budgets.primary.maxFiles);
  env.PRIMARY_MAX_CORPUS = String(budgets.primary.maxCorpus);
  env.PRIMARY_MAX_DIFF = String(budgets.primary.maxDiff);
  env.PRIMARY_MAX_FILES = String(budgets.primary.maxFiles);
  env.SMART_MAX_CORPUS = String(budgets.smart.maxCorpus);
  env.SMART_MAX_DIFF = String(budgets.smart.maxDiff);
  env.SMART_MAX_FILES = String(budgets.smart.maxFiles);

  // Every ws.write below persists forge/model-read data as run artifacts —
  // untrusted data on disk is the pipeline's design (CodeQL
  // js/http-to-file-access); the trust boundaries are the publication
  // sanitizer, the corpus fences, and the never-execute rule.
  const ws = new RunWorkspace(runDir, dependencies.persistArtifacts ?? true);
  // A reused run dir must not carry the PREVIOUS run's authority into this
  // one: the disposition record, the diff/file projections the snapshot and
  // corpus consume, and the finding ledger are all cleared before admission
  // and any model call, so a run that fails partway can never leave the
  // previous run's verdict readable at the publish boundary. (The cross-run
  // `pr.diff` reuse this retires was itself a stale-authority path: a shared
  // run dir could otherwise review one head's diff under another's identity.)
  ws.remove("final-disposition.json");
  ws.remove("pr.diff");
  ws.remove("pr-files.json");
  ws.remove("finding-outcomes.json");
  // The provenance artifact records the FOLDED values the pipeline actually
  // used (the folded head/base/fork/platform of #726, and admission's
  // effective Forgejo URL) — on the Action path the raw request fields for
  // head/base/fork arrive empty and admission resolves them, so recording
  // the request verbatim would persist unset/stale values.
  // #1941: `verdict_policy` records the policy the pipeline actually resolved
  // (the same expression the verdict stage reads) so a durable replay — the
  // controller's verdict-publication envelope — renders under the policy the
  // run ran under, without trusting any model-authored surface.
  ws.write("review-request.json", Buffer.from(JSON.stringify({ schema_version: "1", repository: request.repository, pr_number: prNumber, head_sha: headSha, base_ref: baseRef, is_fork_pr: context.isForkPr, platform: context.platform, forgejo_api_url: pre.effective_forgejo_api_url, trigger_reason: request.triggerReason, force_rereview: request.forceRereview, verdict_policy: env.VERDICT_POLICY ?? "strict" }, null, 2) + "\n", "utf8"));
  // #726: platform reads are cancellable too. The adapter was constructed and
  // preflighted by the admission stage above and is shared with every later
  // stage; a host that injects its own adapter binds the request signal at
  // construction — see docs/architecture/engine-boundary.md.
  const profiles: TierProfiles = resolveTierProfiles(env);
  // #1465: the tier resolution's notices (a configured model value that
  // holds only whitespace, for example). Advisory only, never fatal, and
  // never a secret.
  for (const warning of profiles.warnings) log(`WARNING: ${warning}`);
  const streamBool = (env.AI_STREAM ?? "true").toLowerCase() === "true";

  // Standards resolution + initial system prompt (config.sh).
  const standards = resolveStandards(env, workspace, baseRef, errorLog);
  let promptState = resolveSystemPrompt(
    {
      ...(env.SYSTEM_PROMPT !== undefined ? { systemPrompt: env.SYSTEM_PROMPT } : {}),
      ...(env.SYSTEM_PROMPT_FILE !== undefined ? { systemPromptFile: env.SYSTEM_PROMPT_FILE } : {}),
      ...(env.SYSTEM_PROMPT_MODE !== undefined ? { systemPromptMode: env.SYSTEM_PROMPT_MODE } : {}),
    },
    promptFileWorkspace(workspace, baseRef),
  );
  log(`Analyzing #${prNumber} in ${repo} with ${env.AI_MODEL} using ${env.AI_API_FORMAT} API format...`);

  // ── Context stage (context.sh) ───────────────────────────────────────
  let prObject: unknown = null;
  const cachedObject = ws.read("pr-object.json");
  if (cachedObject !== null && cachedProjectNumber(cachedObject) === Number(prNumber)) {
    log("Reusing PR object fetched by precheck");
    // #1154: idempotent on an already-redacted cache copy, and covers a copy
    // persisted by an older build. #1154 review round 6: the sanitized object
    // is written BACK to disk too — an older build's raw copy must not stay
    // in a reused run directory, where it would ship with the run and be
    // served by any later artifact read. The only other rewrite (the #812
    // same-head metadata refresh) is gated on the CI gate running, so it does
    // not close this path generally.
    prObject = redactPrTextDeep(JSON.parse(Buffer.from(cachedObject).toString("utf8")));
    ws.write("pr-object.json", pyJsonDumps(prObject));
  } else {
    prObject = await adapter.getPr();
    if (prObject !== null && prObject !== undefined) {
      // #1154: redact the object itself, not just the persisted copy — the
      // projection below (title/body into pr.json, pr-body.txt, the corpus
      // metadata line) must inherit the redacted authored fields.
      prObject = redactPrTextDeep(prObject);
      ws.write("pr-object.json", pyJsonDumps(prObject));
    }
  }
  const pr = projectPr(prObject, prNumber);
  // #812 review: the authoritative body and its edit instant are ONE atomic
  // platform snapshot, fetched once per metadata pass. The snapshot's body
  // is what the corpus presents and its `editedAt` the only cutoff the
  // discussion renderers label with — a separately fetched timestamp could
  // soften discussion against a description the corpus never showed. Null
  // (no seam, failed read) keeps the REST body and labels nothing.
  let bodyRevision = await authoritativeBodyRevision(adapter);
  checkpoint();
  // #1154: the snapshot body is PR-authored content on the same persisted
  // family as the projection body above. The line-preserving pass, not the
  // flat one: a body is multi-line text whose line structure the reviewer
  // reads, and the flat pass's newline-spanning masker would collapse
  // `password:\n<value>` into a single line here.
  if (bodyRevision !== null) pr.body = redactPrTextLines(bodyRevision.body);
  let supersededCutoff = bodyRevision === null ? null : bodyRevision.editedAt;
  ws.write("pr.json", pyJsonDumps(pr));
  if (context.isForkPr === "") {
    env.IS_FORK_PR = deriveFork(prObject);
    context.isForkPr = env.IS_FORK_PR;
  }
  const forkFlag = env.IS_FORK_PR ?? "";
  if (forkFlag === "true") log("Detected cross-repository pull request");
  const skillsEnabled = repositorySkillsAllowed(config.repositorySkills === true, forkFlag);
  const explicitSkillPath = typeof config.repositorySkillPath === "string" ? config.repositorySkillPath : "";
  const canUseExplicitSkill = explicitSkillPath !== "" && forkFlag === "false";
  skillCatalog = canUseExplicitSkill && baseRef !== ""
    ? discoverRepositorySkills(baseRef, workspace)
    : skillsEnabled && forkFlag === "false" && baseRef !== ""
      ? discoverRepositorySkills(baseRef, workspace)
      : { skills: [], warnings: [], contentFingerprint: "" };
  for (const warning of skillCatalog.warnings) log(`WARNING: ${warning}`);
  const explicitSkill = canUseExplicitSkill && skillCatalog.skills.some(skill => skill.path === explicitSkillPath)
    ? readRepositorySkill(baseRef, workspace, explicitSkillPath)
    : null;
  if (canUseExplicitSkill && explicitSkill === null) log("WARNING: operator-selected repository skill unavailable at trusted base; no fallback to PR-head content");
  env.REPOSITORY_SKILLS = skillsEnabled ? "true" : "false";
  env.REPOSITORY_SKILLS_REF = skillsEnabled ? baseRef : "";
  env.REPOSITORY_SKILLS_PATHS = JSON.stringify(skillsEnabled ? skillCatalog.skills.map(skill => skill.path) : []);
  env.REPOSITORY_SKILLS_CATALOG = renderSkillCatalog(skillsEnabled ? skillCatalog.skills : []);
  env.REPOSITORY_SKILLS_FINGERPRINT = (skillsEnabled || explicitSkill !== null) ? skillCatalog.contentFingerprint : "";
  // #1043 (review, second pass): compute the addendum FIRST, then derive the
  // runtime path from it — deriving from the not-yet-assigned (initialized "")
  // addendum cleared the path for every actively selected skill.
  env.REPOSITORY_SKILL_ADDENDUM = explicitSkill !== null
    && (!skillsEnabled || (env.TOOL_MODE ?? "off").toLowerCase() !== "native_loop")
    ? renderExplicitSkill(explicitSkillPath, explicitSkill)
    : "";
  // #1043 (review): the env var mirrors the addendum actually in effect —
  // an addendum present in the corpus but absent from the config env would
  // dodge the fingerprint, so both are keyed off the same condition.
  env.REPOSITORY_SKILL_PATH = env.REPOSITORY_SKILL_ADDENDUM !== "" ? explicitSkillPath : "";
  if (env.REPOSITORY_SKILL_ADDENDUM !== "") {
    ws.write("repository-skill-addendum.md", env.REPOSITORY_SKILL_ADDENDUM);
    ws.write("repository-skill-context.json", JSON.stringify({ source: "operator-selected", path: explicitSkillPath, added_to_corpus: true }));
  } else {
    // #1043 (review): run dirs can be shared across runs (explicit runDir /
    // PR_REVIEWER_RUN_DIR), so both skill artifacts must be cleared when no
    // skill is selected — a stale addendum on disk would be ingested by the
    // next corpus build while diagnostics claim no skill was applied.
    ws.remove("repository-skill-addendum.md");
    ws.remove("repository-skill-context.json");
  }
  if (skillsEnabled && skillCatalog.skills.length > 0) {
    log(`Trusted-base repository skill catalog available: ${skillCatalog.skills.length} skill(s); none are considered applied unless read_skill succeeds.`);
  }
  if (explicitSkill !== null && env.REPOSITORY_SKILL_ADDENDUM !== "") {
    log(`Operator-selected trusted-base skill included in corpus: ${explicitSkillPath}`);
  } else if (canUseExplicitSkill && explicitSkill === null) {
    log("Repository skills not applied: selected trusted-base skill unavailable.");
  }
  context.repositorySkillsRef = env.REPOSITORY_SKILLS_REF;
  context.repositorySkillsPaths = env.REPOSITORY_SKILLS_PATHS;
  context.repositorySkillsCatalog = env.REPOSITORY_SKILLS_CATALOG;
  context.repositorySkillsFingerprint = env.REPOSITORY_SKILLS_FINGERPRINT;
  context.repositorySkillAddendum = env.REPOSITORY_SKILL_ADDENDUM;

  // Specialist lead artifacts reset (#609): unconditional, before anything
  // can consume a stale value.
  ws.write("specialists.md", "");
  ws.write("specialist-leads-present.txt", "");
  // #1043 (review): the applied-skills artifact is reset unconditionally —
  // the loop writes it back only on real read_skill success, so a reused
  // run dir (zero reads, or tools disabled entirely) never reports the
  // previous run's skills.
  ws.remove("repository-skills-applied.json");

  let diffText: string;
  const cachedDiff = ws.readText("pr.diff");
  if (cachedDiff !== null && cachedDiff !== "") {
    log("Reusing PR diff fetched by precheck");
    diffText = cachedDiff;
  } else {
    diffText = await adapter.getPrDiff();
    checkpoint();
  }
  // #1154: the diff is PR-authored untrusted content, and every artifact it
  // feeds (`pr.diff`, `pr.diff.truncated`, the corpus sections built from it,
  // and `ai-request.<tier>.json`, which must keep recording exactly what was
  // FIRST sent) persists it. Redacting here — once, before any write — makes
  // the model input and every persisted artifact carry the same redacted
  // bytes. `redactDiffText` (not the flat pass) keeps every line count and
  // prefix intact, so inline findings still anchor to the same line numbers
  // the forge's raw diff defines, and it also closes the split-line form (a
  // `password:` key line with its value on the indented line below). Path
  // headers are masked too (#1154 review round 3): a credential-shaped token
  // in a diff-header path is PR-authored content, and `rawDiffText` below
  // keeps the raw spelling in memory so the change-anchor checkout lookups
  // still resolve. The generic layer's documented false-positive class (a
  // fixture value like `sk-test-…`) is accepted, as is the continuation
  // rule's over-redaction (any indented run after a bare secret key is
  // masked): over-redaction is the redaction module's stated preference over
  // a leaked credential.
  const rawDiffText = diffText;
  diffText = redactDiffText(diffText);
  if (diffText !== rawDiffText) log("PR diff redaction: masked credential-shaped value(s) before persistence and corpus assembly");
  ws.write("pr.diff", diffText);
  const identity = normalizePrIdentity(prObject);
  const generatedPaths = await generatedAttributePaths(workspace, diffText, budgets.primary.maxDiff);
  ws.write("pr.diff.truncated", prioritizeDiff(Buffer.from(diffText, "utf8"), budgets.primary.maxDiff, { generated: generatedPaths }));

  const seedBytes = ws.read("pr-files.seed.json");
  let rawFilesList: unknown[];
  let totalChangedFiles: number;
  if (seedBytes !== null) {
    // #833/#835: the file manifest is part of a pinned replay's identity — a
    // present-but-unusable seed (unparsable, not an array, or an entry
    // without a string filename; a zero-byte file included) must never fall
    // back to the live list, which would silently reintroduce the bug this
    // seam fixes. Absence alone (no seed at all) is the unchanged production
    // path below.
    const seededFiles = seedBytes.length > 0 ? safeJsonArray(seedBytes) : null;
    const seedValid = seededFiles !== null && seededFiles.every(
      (file) => typeof file === "object" && file !== null && typeof (file as Record<string, unknown>).filename === "string",
    );
    if (!seedValid) throw new RunReviewError("pr-files.seed.json is present but malformed (expected a JSON array of file objects with a string filename)");
    log("Reusing PR file list derived from the pinned diff");
    // #1154: the pinned seed is PR-authored content too; redact before the
    // artifact write so the persisted copy matches the live branch's policy.
    rawFilesList = redactPrTextDeep(seededFiles) as unknown[];
    const totals = seededFileTotals(rawFilesList);
    totalChangedFiles = totals.changedFiles;
    pr.changedFiles = totals.changedFiles;
    pr.additions = totals.additions;
    pr.deletions = totals.deletions;
    ws.write("pr.json", pyJsonDumps(pr));
    ws.write("pr-files.raw.json", pyJsonDumps(rawFilesList));
  } else {
    const filesResult = await adapter.listPrFiles();
    checkpoint();
    if (!filesResult.ok) throw new RunReviewError(`platform_pr_files failed: ${filesResult.error}`);
    // #1154: the raw platform file entries carry per-file `patch` fields —
    // PR-authored hunks on the same persisted family as the diff itself.
    // A credential-shaped `filename` VALUE is masked too (the accepted
    // false-positive class); the consequence is not cosmetic — the model
    // cannot read_file such a path, so coverage records it as unread —
    // which is preferred to persisting a credential-shaped string.
    const prFilesRaw = redactPrTextDeep(filesResult.data);
    ws.write("pr-files.raw.json", pyJsonDumps(prFilesRaw));
    totalChangedFiles = typeof pr.changedFiles === "number" ? pr.changedFiles : 0;
    rawFilesList = Array.isArray(prFilesRaw) ? prFilesRaw as unknown[] : [];
  }
  ws.write("pr-files.json", filesProjection(rawFilesList, totalChangedFiles));
  ws.write("pr-files.truncated.json", truncateClean(Buffer.from(filesProjection(rawFilesList, totalChangedFiles)), budgets.primary.maxFiles, "…[file list truncated]"));
  ws.write("pr-body.txt", String(pr.body ?? ""));

  // ── Re-review scope section (#1426) ──────────────────────────────────
  // Two scopes, stated explicitly: the authoritative current PR
  // (base→head) the verdict and summary describe, and the prior-head delta
  // (previous-reviewed-head→current-head) that only prioritizes inspection.
  // Written unconditionally — possibly empty — so a reused run directory
  // never carries a previous run's section (the specialist-reset pattern
  // above). The delta probe is fail-soft: a shallow checkout that no longer
  // holds the force-pushed-away prior head still gets the identities-only
  // section, never a guessed delta.
  ws.write("re-review-scope.md", new Uint8Array(0));
  // #1516: the evidence-reuse artifacts follow the same unconditional-empty
  // pattern — a reused run directory never carries a previous run's section.
  ws.write("re-review-evidence.md", new Uint8Array(0));
  ws.write("re-review-evidence.json", new Uint8Array(0));
  const priorReviewedHead = typeof pre.prior_head_sha === "string" ? pre.prior_head_sha : "";
  const priorHeadUsable = SHA_SHAPE.test(priorReviewedHead) && priorReviewedHead.toLowerCase() !== headSha.toLowerCase();
  let delta: ReReviewScopeDelta | null = null;
  if (priorHeadUsable) {
    delta = await computeReReviewDelta(workspace, priorReviewedHead, headSha);
    const section = buildReReviewScopeMd(delta, { priorHeadSha: priorReviewedHead, headSha, baseSha: pre.base_sha });
    if (section !== "") {
      ws.write("re-review-scope.md", section);
      log(`Re-review scope recorded: prior reviewed head ${priorReviewedHead.toLowerCase()} → current head ${headSha.toLowerCase()}`);
    }
  }

  // #885: the corpus note that this PR edits its own (base-ref-resolved)
  // standards file — its changes appear only in the diff under review, never
  // as a live rewrite of the rules the review enforces.
  if (standards.resolved !== null) {
    standards.changedInPr = rawFilesList.some((raw) => {
      const filename = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>).filename : undefined;
      return typeof filename === "string" && filename === standards.resolved;
    });
  }

  // Repository map (context.sh).
  if ((env.REPO_MAP_CONTEXT ?? "true").toLowerCase() === "true") {
    const bodyBudget = Number(env.REPO_MAP_MAX_BYTES || "12000") - trustFramingOverhead();
    if (bodyBudget >= 23) {
      try {
        const map = generateRepoMap(workspace);
        ws.write("repo-map.json", renderRepoMapJson(map));
        ws.write("repo-map.md", renderRepoMapMarkdown(map, bodyBudget));
      } catch (cause) {
        errorLog(`Repository map generation failed; continuing without repository map context: ${cause instanceof Error ? cause.message : String(cause)}`);
        ws.write("repo-map.json", "");
        ws.write("repo-map.md", "");
      }
    } else {
      log(`Skipping repository map: REPO_MAP_MAX_BYTES=${env.REPO_MAP_MAX_BYTES} cannot contain the trust framing plus the smallest safe body`);
      ws.write("repo-map.json", "");
      ws.write("repo-map.md", "");
    }
  } else {
    ws.write("repo-map.json", "");
    ws.write("repo-map.md", "");
  }

  // Related-code context (corpus.sh). Built before the requirement ledger:
  // its anchors and related context are the #796 obligation inputs. It
  // reads only the diff, the file list and the checkout.
  const relatedInputs = await buildRelatedCodeSection(ws, env, workspace, rawDiffText);
  checkpoint();

  // ── Re-review evidence reuse (#1516) ─────────────────────────────────
  // Advisory only: seed prior evidence candidates for paths proven
  // byte-identical to the prior reviewed head, force fresh reads for
  // everything changed/renamed/deleted/impact-affected. The verdict, merge
  // gating, and every deterministic gate are untouched — the JSON artifact
  // is written whenever a re-review plan was computed (including degraded
  // plans, so the reason reuse was refused is recorded), while the corpus
  // section is written only when there is something to say.
  if (priorHeadUsable && delta !== null) {
    const evidencePlan = await computeReReviewEvidencePlan(
      workspace,
      delta,
      relatedInputs === null
        ? null
        : { context: relatedInputs.related, anchorsTruncated: relatedInputs.anchors.truncated === true },
    );
    const evidenceSection = buildReReviewEvidenceMd(evidencePlan, { priorHeadSha: priorReviewedHead, headSha });
    if (evidenceSection !== "") {
      ws.write("re-review-evidence.md", evidenceSection);
      log(`Re-review evidence reuse: ${evidencePlan.seeded.length} seeded, ${evidencePlan.impactInvalidated.length} invalidated, ${evidencePlan.changed.length}+${evidencePlan.renamed.length}+${evidencePlan.deleted.length} forced fresh`);
    }
    const evidenceJson = renderReReviewEvidenceJson(evidencePlan, { priorHeadSha: priorReviewedHead, headSha, baseSha: pre.base_sha });
    if (evidenceJson !== "") ws.write("re-review-evidence.json", evidenceJson);
  }

  const obligationsOn = (env.HARNESS_OBLIGATIONS ?? "false").toLowerCase() === "true";
  const harnessObligations = relatedInputs === null || !obligationsOn ? [] : buildHarnessObligations(relatedInputs);

  // #875: bounded equivalent-implementation-path detection, from the same
  // anchors. Off by default; a lead-generation hint, not a ledger entry —
  // see the correctness specialist wiring below.
  buildEquivalentPathsSection(ws, env, workspace, relatedInputs === null ? null : relatedInputs.anchors);

  // #764: the optional syntax-aware context stage, from the same anchors.
  // Off by default; it complements the lexical related-code context above
  // (never replaces it) and emits evidence only — no findings, no severity,
  // no obligations, no verdict.
  await buildSyntaxContextSection(
    ws,
    env,
    workspace,
    relatedInputs === null ? null : relatedInputs.anchors,
    context.headSha !== "" ? context.headSha : String(pr.headRefOid ?? ""),
  );

  // PR-metadata-derived context (context.sh): linked issues + Linear, the
  // requirement ledger, review threads and human reviews. Built here and
  // again after the CI wait (#812), so edits made while CI runs are seen.
  // `threadContext` carries the LAST read's parsed threads + listing
  // completeness for the signoff evidence feed (a truncated listing is a
  // disclosure gap, not proof that unseen threads are absent).
  let threadContext: { threads: ReviewThread[] | null; complete: boolean } = { threads: null, complete: false };
  const buildMetadataContext = async (prRecord: typeof pr, passCutoff: string | null): Promise<Awaited<ReturnType<typeof buildLinkedIssueContext>>> => {
    // Linked issues + Linear (context.sh).
    const linkedResult = await buildLinkedIssueContext({
      pr: prRecord,
      repo,
      adapter: {
        getIssue: (issueRepo: string, issueNumber: string): Promise<ReadResult<unknown>> => adapter.getIssue(issueRepo, issueNumber),
      },
      isForkPr: forkFlag,
      linear: {
        apiKey: env.LINEAR_API_KEY ?? "",
        prefixes: env.LINEAR_ISSUE_PREFIXES ?? "",
        timeoutSec: env.LINEAR_ISSUE_TIMEOUT_SEC ?? "20",
        enableForForks: env.LINEAR_ENABLE_FOR_FORKS ?? "false",
      },
    });
    for (const [name, data] of linkedResult.artifacts) ws.write(name, data);

    // Requirement ledger (context.sh): before the fragment gate that reads it.
    const ledger = extractRequirementLedger({
      prJson: prRecord,
      linkedIssuesMarkdown: ws.readText("linked-issues.md"),
      standardsText: standards.content === null ? null : Buffer.from(standards.content).toString("utf8"),
      standardsRef: standards.resolved === null ? null : standards.resolved.split("/").pop() ?? standards.resolved,
      harnessObligations,
    });
    const ledgerArtifact = ledgerToArtifact(ledger);
    const ledgerJson = Buffer.from(`${pyJsonDumps(ledgerArtifact)}\n`, "utf8");
    const ledgerMd = Buffer.from(renderRequirementLedgerMarkdown(ledgerArtifact), "utf8");
    const ledgerPresence = requirementLedgerPresence(ledgerMd, ledgerJson, budgets.primary.maxCorpus);
    for (const [name, data] of ledgerPresence.artifacts) ws.write(name, data);

    // Review threads + human reviews (context.sh).
    threadContext = await buildReviewThreadsSection(ws, adapter, env, passCutoff);
    await buildHumanReviewsSection(ws, adapter, String(prRecord.headRefOid ?? ""), env);
    return linkedResult;
  };
  const linked = await buildMetadataContext(pr, supersededCutoff);
  checkpoint();

  // Manifest context (context.sh tail).
  const manifest = buildManifestContext(rawFilesList, workspace);
  for (const [name, data] of manifest.artifacts) ws.write(name, data);
  const npmInventory = await npmReviewInventory({ workspace, baseSha: pre.base_sha, headSha, files: rawFilesList.map(canonicalChangedFile), total: totalChangedFiles, diffScope: parseDependencyScope(diffText) });
  if (npmInventory !== null && npmInventory.context !== "") {
    const section = fenced("Exact npm snapshot inventory (untrusted repository data):", redactText(npmInventory.context));
    ws.write("manifest-context.md", `${ws.readText("manifest-context.md") ?? ""}\n${section}\n`);
  }

  // ── Signoff semantic cutover ───────────────────────────────────────────
  // The production semantic path: one review loop over the verified
  // exact-head snapshot, settled by the deterministic decision boundary.
  // No routing, no escalation, no enforcement relaxers — the boundary
  // result IS the review result (docs/audits/signoff-semantic-cutover.md).

  // ── Classification (classification.sh) ─────────────────────────────────
  // Deterministic and unchanged; feeds the run's required classification
  // surface. No routing decision rides from it on this path.
  const classification = classifyPr({
    prFiles: rawFilesList.map((raw) => canonicalChangedFile(raw)),
    diffText: ws.readText("pr.diff.truncated") ?? "",
    // #909: the deterministic image-digest kind must see every changed line;
    // `pr.diff.truncated` is the prioritized context diff and can omit
    // functional changes. `diffText` here is the complete fetched PR diff.
    fullDiffText: diffText,
    // The PR object's authoritative changed-file count; the image-digest rule
    // reconciles the (single-page) file list and diff against it.
    authoritativeChangedFiles: totalChangedFiles,
    ...(npmInventory !== null ? { dependencyScope: npmInventory.scope, npmPrimaryUpdate: npmInventory.primaryUpdate } : {}),
    // classifyPr sits behind the canonical LinkedIssue boundary
    // (src/context/types.ts): the linked-issue stage's raw collection —
    // GitHub refs with labels only when fetched, Linear records — is
    // normalized here, exactly like the classification fixture path.
    linkedIssues: normalizeLinkedIssues(linked.linkedIssues, repo),
    metadataStatus: safeJson(ws.read("linked-metadata-status.json")),
    // #1336: forge-reported Renovate-update metadata — author login, title,
    // and head branch feed the deterministic update-kind/risk rules. PR-body
    // content is never consulted (untrusted data).
    prAuthor: String((pr.author as { login?: unknown } | undefined)?.login ?? ""),
    prTitle: String(pr.title ?? ""),
    headBranch: String(pr.headRefName ?? ""),
  });
  const classificationArtifact = classificationToArtifact(classification) as Record<string, unknown>;
  ws.write("classification.json", `${pythonJsonStringify(classificationArtifact)}\n`);
  const classificationFlags = Array.isArray(classificationArtifact.risk_flags)
    ? (classificationArtifact.risk_flags as string[]).join(",")
    : "none";
  log(`PR classification complete: ${String(classificationArtifact.pr_kind ?? "unknown")} (risk_flags=${classificationFlags})`);
  // #871: substantialCodeChange isn't part of the persisted classification
  // artifact; it rides the stage env for any downstream consumer. The
  // specialists gate that once read it has no producer on this path.
  env.SUBSTANTIAL_CODE_CHANGE = classification.substantialCodeChange ? "true" : "false";

  // System prompt: the fragments the retained context stages can set (the
  // PR-thread fragment has no producer on this path and stays unset).
  promptState = applySystemPromptFragments(promptState, {
    ...(env.RELATED_CODE_CONTEXT !== undefined ? { relatedCodeContext: env.RELATED_CODE_CONTEXT } : {}),
    ...(env.PR_THREAD_CONTEXT !== undefined ? { prThreadContext: env.PR_THREAD_CONTEXT } : {}),
    ...(env.REVIEW_VERBOSITY !== undefined ? { reviewVerbosity: env.REVIEW_VERBOSITY } : {}),
  }, ws);
  env.SYSTEM_PROMPT = `${promptState.systemPrompt}${env.REPOSITORY_SKILLS_CATALOG ?? ""}`;

  // ── CI gate child (independent merge gate) — unchanged spawn ───────────
  let ciFork: ForkedGate | null = null;
  if ((env.CI_STATUS_CHECK ?? "false").toLowerCase() === "true" && dependencies.ciGate !== null) {
    const entry = dependencies.ciGate ? "" : (dependencies.ciGateEntry ?? "");
    if (dependencies.ciGate || entry !== "") {
      // Never launch an owned gate run the caller already cancelled.
      checkpoint();
      // The gate child is marked so it never starts (or reviews) itself:
      // recursion stops at depth one. Claimed before the await — a
      // cancellation landing while the launch suspends is still awaited by
      // finalize() (#1183). Owned landing join: cancellation finalizes even
      // when the run dies in between.
      ciFork = await cancellation.claimFork(forkGate("ci", dependencies.ciGate ?? ciGateBranch({ entry }), {
        // GITHUB_OUTPUT is the ported v2 stage ABI the CI gate child writes.
        ambientEnv: { ...request.ambient, [GATE_CHILD_ENV]: "1", GITHUB_OUTPUT: join(runDir, CI_GATE_OUTPUT_FILE) },
        scope: cancellation.scope,
      }));
      log("CI status gating launched concurrently");
      env.CI_GATE_ACTIVE = "true";
    } else {
      log("CI status gating skipped: no runtime bundle entry to launch it from");
    }
  }

  // ── Snapshot authority gate ────────────────────────────────────────────
  // The loop's evidence authority is ONE readReviewSnapshot over a local
  // object database proven to hold the reviewed head — with the identity
  // from one of two sources. A host-proven snapshotIdentity (composed only
  // by the controller's worker runner from its validated execution
  // envelope) re-verifies object-by-object as before. A host without one
  // (Action, CLI) takes its identity from the trusted admission
  // identities themselves — admission's base and the run's reviewed head —
  // which the read re-verifies against the commit objects (a shallow or
  // foreign checkout refuses rather than degrades). A fork PR never takes
  // its head from the trusted base checkout: the reviewed head is
  // acquired into an engine-owned bare object store (fetch only — no
  // checkout, no execution) and THAT store is the snapshot source. A head
  // mismatch, a refused range, or an unavailable diff/manifest withholds
  // authority entirely: no model call runs, and the run settles through
  // the model-unavailable notice path (fail closed — a forge read never
  // substitutes for the verified source).
  let snapshotIdentity = dependencies.snapshotIdentity;
  let snapshotRepoPath = workspace;
  // A fork's tool surface must never read the trusted base checkout as if
  // it were the fork head: the fork lane runs without source tools.
  const toolsDisabled = context.isForkPr === "true";
  let authorityRefusal = "";
  if (snapshotIdentity === undefined) {
    if (pre.base_sha === "") {
      authorityRefusal = "no trusted base identity from admission to compose a snapshot from";
    } else if (context.isForkPr !== "true") {
      // Same-repo: the host workspace's object database is the store. The
      // identity binds admission's trusted identities; every commit and the
      // merge base are re-verified by the read itself.
      snapshotIdentity = { baseSha: pre.base_sha, headSha, mergeBaseSha: "" };
    } else {
      let token = "";
      if (context.platform === "gitlab") {
        token = env.GITLAB_TOKEN ?? "";
      } else if (context.platform === "github") {
        // #F3: the GitHub fetch uses ONLY the GitHub token binding — the
        // forgejo/gitea credential family never fetches a GitHub head (a
        // github run carrying only FORGEJO_TOKEN refuses here, pre-network).
        token = env.GH_TOKEN ?? env.GITHUB_TOKEN ?? "";
      } else {
        // forgejo/gitea family: the family's own resolver chain. The resolver
        // can refuse (authorized-integration misconfiguration): a run without
        // a provable credential never fetches.
        try {
          token = forgejoTokenFromEnv(env) ?? "";
        } catch {
          token = "";
        }
      }
      const acquisition = await acquireForkHeadStore({
        platform: context.platform,
        repo,
        token,
        rootDir: join(runDir, "..", "signoff-mirror-cache"),
        endpoints: {
          githubServerUrl: env.GITHUB_SERVER_URL ?? "",
          forgejoApiUrl: context.forgejoApiUrl,
          gitlabApiUrl: env.GITLAB_API_URL ?? "",
        },
        ...(cancellation.scope.signal !== undefined ? { signal: cancellation.scope.signal } : {}),
      });
      checkpoint();
      if ("refusal" in acquisition) {
        authorityRefusal = acquisition.refusal;
        errorLog(`signoff authority: ${authorityRefusal}`);
      } else {
        snapshotRepoPath = acquisition.path;
        snapshotIdentity = { baseSha: pre.base_sha, headSha, mergeBaseSha: "" };
      }
    }
  }
  let snapshot: ReviewSnapshot | null = null;
  if (authorityRefusal === "" && snapshotIdentity !== undefined) {
    if (snapshotIdentity.headSha.toLowerCase() !== headSha.toLowerCase()) {
      authorityRefusal = "snapshot identity head does not match the run's reviewed head";
    } else if (
      snapshotIdentity.baseSha !== "" && pre.base_sha !== ""
      && snapshotIdentity.baseSha.toLowerCase() !== pre.base_sha.toLowerCase()
    ) {
      // A worker-composed identity whose base diverges from the admission's
      // independently pinned base anchors the range at a different trunk —
      // the head check alone cannot see it.
      authorityRefusal = "snapshot identity base does not match the admission-pinned base";
      errorLog(`signoff authority: ${authorityRefusal}`);
    } else {
      try {
        snapshot = await readReviewSnapshot({
          workspacePath: snapshotRepoPath,
          baseSha: snapshotIdentity.baseSha,
          headSha: snapshotIdentity.headSha,
          ...(snapshotIdentity.mergeBaseSha !== "" ? { mergeBaseSha: snapshotIdentity.mergeBaseSha } : {}),
          ...(request.signal !== undefined ? { signal: request.signal } : {}),
        });
        checkpoint();
      } catch (cause: unknown) {
        authorityRefusal = cause instanceof ReviewSnapshotError
          ? `review snapshot refused (${cause.code})`
          : "review snapshot read failed";
        errorLog(`signoff authority: ${authorityRefusal}`);
      }
    }
  }
  const snapshotUsable = snapshot !== null && snapshot.diff.available && snapshot.files.available;

  // Withheld authority settles through the operator's on-model-failure
  // policy: `fail` throws, `notice` publishes the fixed request_changes
  // notice. The decision is made here so no inference can run first.
  const authorityNotice = snapshotUsable ? null : handleModelFailure(
    `review authority withheld: ${authorityRefusal}`,
    env.ON_MODEL_FAILURE ?? "fail",
  );
  if (authorityNotice !== null && authorityNotice.action === "fail") {
    errorLog(authorityNotice.reason);
    throw new RunReviewError(authorityNotice.reason, 1);
  }

  // ── #F1: run-dir review-range artifacts take the snapshot's bytes ──────
  // The pre-gate forge read persisted `pr.diff`/`pr-files.json` from the
  // platform listing, which can lag the reviewed head. When the gate
  // verified the range, the SNAPSHOT is the ONLY source of these run-dir
  // artifacts — every post-gate reader (publish anchoring, trace helpers,
  // the evidence ledger) must anchor to the reviewed head. When authority
  // is withheld, the stale forge `pr.diff` is removed so no publication
  // can anchor inline comments to an earlier head's bytes.
  const snap = snapshot;
  if (snap !== null && snap.diff.available && snap.files.available) {
    const snapshotDiffText = redactDiffText(snap.diff.value);
    const snapshotFiles = snap.files.value;
    ws.write("pr.diff", snapshotDiffText);
    // `deleted` rides the platform vocabulary consumers already parse
    // (`removed`); counts stay null for binary files, as the forge list does.
    ws.write("pr-files.json", pyJsonDumps(snapshotFiles.map((file) => ({
      filename: file.filename,
      status: file.status === "deleted" ? "removed" : file.status,
      additions: file.additions,
      deletions: file.deletions,
      changes: file.additions !== null && file.deletions !== null ? file.additions + file.deletions : null,
      previous_filename: file.previousFilename,
    }))));
  } else {
    ws.remove("pr.diff");
  }

  // ── Run state carried to the tail ──────────────────────────────────────
  let accepted: ReviewBoundaryDecision | null = null;
  let loopVerdict: TerminalReviewVerdict | null = null;
  let acceptedEngineLine: string | null = null;
  let acceptedLaneSecrets: readonly (string | null | undefined)[] = [];
  let unavailableNotice: string | null = null;
  let loopStats: {
    lane: "primary" | "fallback";
    counters: ReviewLoopCounters;
    usage: ReviewLoopUsage;
    budget: ReviewLoopBudget;
    stopReason: string;
  } | null = null;
  let toolBudgetInfo: ReturnType<typeof resolveToolMaxRequests> | null = null;
  let ciObservation: CiObservation | null = null;
  let ciConclusion: CiObservationFinal | null = null;
  // The wait window ended without a settled answer (CI deadline or the
  // one-interval window): recorded as "pending or unknown" — never as a
  // clean CI state.
  let ciWindowUnresolved = false;
  // Signoff evidence gaps disclosed in the review body (closed vocabulary,
  // bounded detail — the assembler mints them; nothing here widens them).
  let signoffEvidenceGaps: readonly SignoffEvidenceGap[] = [];
  const toolCallRecords: Array<{ tier: string; tool: string; status: string }> = [];

  if (snapshot !== null && snapshot.diff.available && snapshot.files.available) {
    // CI observation starts before the first model turn: the loop's turns
    // and the CI polling overlap by construction. Bounded by the
    // observation's own CI deadline; never a silent fallback.
    ciObservation = createCiObservation({
      adapter,
      headSha,
      scope: cancellation.scope,
      env,
    });

    // Initial user message: PR context, the reviewed file manifest, the
    // capped redacted diff, and the terminal review contract. Everything
    // PR-authored stays fenced untrusted data.
    const snapshotDiff = redactDiffText(snapshot.diff.value);
    const diffBytes = Buffer.from(snapshotDiff, "utf8");
    const cappedDiff = diffBytes.length > budgets.primary.maxDiff
      ? Buffer.from(truncateClean(diffBytes, budgets.primary.maxDiff, "…[diff truncated to the review budget]")).toString("utf8")
      : snapshotDiff;
    const manifestLines = snapshot.files.value.map((file) => {
      const counts = file.additions === null || file.deletions === null
        ? "binary"
        : `+${file.additions}/-${file.deletions}`;
      const rename = file.previousFilename !== null ? ` (from ${file.previousFilename})` : "";
      return `- ${file.filename} [${file.status}${rename}] ${counts}`;
    });
    const userMessage = [
      `Review pull request #${prNumber} in ${repo}.`,
      `Reviewed head: ${headSha}`,
      `Trusted base: ${pre.base_sha}`,
      `Merge base: ${snapshot.mergeBaseSha}`,
      "",
      fenced("Pull request title (untrusted):", redactText(String(pr.title ?? ""))),
      fenced("Pull request description (untrusted):", redactText(String(pr.body ?? ""))),
      "",
      fenced("Changed files in the reviewed snapshot (untrusted):", manifestLines.join("\n")),
      "",
      fenced("Diff from the verified exact-head snapshot (untrusted):", cappedDiff),
      "",
      `Ground every finding citation in the reviewed snapshot at head ${headSha}.`,
      TERMINAL_REVIEW_CONTRACT,
    ].join("\n");

    // Tool dispatch: the loop's read-only surface over the engine's built-in
    // executors, with one recording closure for the run's toolCalls output.
    // No MCP surface, no shell: the executors are the fixed read-only
    // catalog, and the built-in tool schemas are advertised by omission.
    const allowedGhRepos = parseAllowedRepos(env.TOOL_ALLOWED_GH_API_REPOS ?? "");
    let allowedSkills: readonly string[] = [];
    try {
      const parsedSkills: unknown = JSON.parse(env.REPOSITORY_SKILLS_PATHS ?? "[]");
      if (Array.isArray(parsedSkills)) allowedSkills = parsedSkills.filter((item): item is string => typeof item === "string").slice(0, 24);
    } catch {
      allowedSkills = [];
    }
    // Committed files only, bound to the reviewed head pin: the snapshot
    // authority gate proved headSha exists in this object database, so the
    // file listing and the tools' revision binding read the PINNED tree —
    // never the checkout's state (which can be dirty, at a merge ref, or —
    // for a fork — the trusted base checkout). The fork lane advertises no
    // tools at all, so there is nothing to bind. #F2: a FAILED or truncated
    // pinned listing cannot prove the tracked surface, so the run advertises
    // and dispatches NO source tools (the fork-lane posture) rather than fall
    // back to the checkout's unfiltered state — one bounded reason is logged.
    let trackedIndex: TrackedIndex | null = null;
    const sourceRevision: string | null = toolsDisabled ? null : headSha;
    let pinnedListingFailed = false;
    if (!toolsDisabled) {
      if (dependencies.pinnedListing !== undefined) {
        // #F2 TEST SEAM: the host-provided listing result replaces the
        // subprocess; production never sets it.
        pinnedListingFailed = !dependencies.pinnedListing.ok;
      } else {
        try {
          const listed = await runProcess({
            file: "git",
            args: ["ls-tree", "-r", "-z", "--name-only", headSha],
            cwd: workspace,
            // gitEnv, not the raw stage env: the stage carries model/forge
            // credentials no tracked-index listing may inherit (#1260).
            env: gitEnv(env as NodeJS.ProcessEnv),
            timeoutMs: 15000,
            signal: cancellation.scope.signal,
          }).result;
          // A truncated listing cannot prove completeness: withhold the tools
          // rather than filter on a partial index.
          if (listed.status === "exited" && listed.exitCode === 0 && !listed.stdoutTruncated) {
            trackedIndex = buildTrackedIndex(listed.stdout.toString("utf8"));
          } else {
            pinnedListingFailed = true;
          }
        } catch {
          pinnedListingFailed = true;
        }
      }
    }
    if (pinnedListingFailed) {
      log("signoff tools: pinned head listing failed or truncated; no source tools advertised this run");
    }
    const contextLimits = loopContextLimits(env, "primary");
    const toolCtx: ToolContext = {
      workspaceRoot: workspace,
      ...(env.REPOSITORY_SKILLS_REF ? { skillRef: env.REPOSITORY_SKILLS_REF } : {}),
      allowedSkills,
      skillsRead: new Set<string>(),
      trackedIndex,
      allowedGhRepos: allowedGhRepos !== null ? [...allowedGhRepos] : [],
      currentRepo: repo,
      allowedHosts: [...parseAllowedHosts(env.ALLOWED_SOURCE_HOSTS ?? "")],
      maxResponseBytes: contextLimits.maxResponseBytes,
      requestTimeout: envIntBounded(env, "TOOL_REQUEST_TIMEOUT_SEC", 20, 1, 300),
      searchUrl: (env.SEARCH_URL ?? "").trim(),
      maxSearchResults: envIntBounded(env, "TOOL_MAX_SEARCH_RESULTS", 5, 1, 15),
      sourceRevision,
      signal: cancellation.scope.signal,
      deps: {
        env: env as NodeJS.ProcessEnv,
        ghApi: adapter.ghApi.bind(adapter),
        ...(dependencies.toolIo !== undefined ? dependencies.toolIo : {}),
      },
    };
    let laneLabel = "primary";
    const dispatch: ReviewToolDispatcher = async ({ call }) => {
      let args: Record<string, unknown> = {};
      try {
        const parsedArgs: unknown = JSON.parse(call.function.arguments === "" ? "{}" : call.function.arguments);
        if (typeof parsedArgs === "object" && parsedArgs !== null && !Array.isArray(parsedArgs)) {
          args = parsedArgs as Record<string, unknown>;
        }
      } catch {
        // Malformed arguments reach the executor as {}; its own validation
        // refuses the call with an error result.
      }
      const outcome = await executeToolRequest(call.function.name, args, toolCtx);
      const status = outcome.status === "ok" ? "ok" : "error";
      toolCallRecords.push({ tier: laneLabel, tool: call.function.name, status });
      if (outcome.status === "ok") return { ok: true, output: outcome };
      const errorValue = (outcome.result as { error?: unknown }).error;
      return { ok: false, error: typeof errorValue === "string" && errorValue !== "" ? errorValue : `tool ${call.function.name} failed` };
    };

    // Citation grounding: the reviewed head's committed objects vouch for
    // locations — full spans against pinned-head regular blobs, never the
    // working tree (which can be dirty, at a merge ref, or, for a fork, the
    // trusted base checkout). Every cited file is pre-read (bounded,
    // blob-type checked) before the boundary settles; a failed, truncated,
    // or non-blob read records null, keeping the claim ungrounded — a
    // failed source read is never clean.
    const headBlobIndex = createHeadBlobIndex("git", snapshotRepoPath, headSha, cancellation.scope.signal);
    const snapshotValidation: SnapshotValidation = {
      resolveLocation: (citation) => {
        if (citation.endLine !== null && citation.endLine < citation.line) return false;
        const lineCount = headBlobIndex.lookup(citation.file);
        if (lineCount === null || lineCount === undefined) return false;
        if (citation.line < 1 || citation.line > lineCount) return false;
        return citation.endLine === null || citation.endLine <= lineCount;
      },
    };
    const validateTerminal = async (verdict: TerminalReviewVerdict): Promise<{ ok: true; accepted: ReviewBoundaryDecision } | { ok: false }> => {
      // Only material claims go to the boundary for grounding; minor/info
      // findings pass through for rendering only.
      const materialClaims = verdict.findings
        .filter((finding) => finding.severity === "blocker" || finding.severity === "major")
        .map((finding) => ({ citation: finding.citation, explanation: finding.explanation }));
      // Pre-read every citation the boundary can ground (findings and
      // prior-finding checks) against the pinned head, so the boundary's
      // synchronous settle consults proven line counts — an unparsed or
      // unreadable citation stays ungrounded, never provisionally accepted.
      const citedFiles: string[] = [];
      for (const claim of materialClaims) {
        const location = parseCitationLocation(claim.citation);
        if (location !== null) citedFiles.push(location.file);
      }
      for (const check of verdict.priorFindingChecks) {
        const location = parseCitationLocation(check.citation ?? "");
        if (location !== null) citedFiles.push(location.file);
      }
      await headBlobIndex.read(citedFiles);
      const boundaryDecision = decideReviewBoundary({
        reviewedHead: headSha,
        review: {
          decision: verdict.decision,
          summary: verdict.summary,
          findings: materialClaims,
          unknowns: verdict.unknowns,
          priorFindingChecks: verdict.priorFindingChecks,
        },
        // This slice has no mandatory-requirements policy source, no
        // prior-finding feed, and no trusted resolutions: the boundary
        // settles only what the review itself proves (reported gap).
        mandatoryRequirements: [],
        mandatoryObservations: [],
        priorFindings: [],
        trustedResolutions: [],
        snapshot: snapshotValidation,
      });
      if (boundaryDecision.result === "unavailable") return { ok: false };
      return { ok: true, accepted: boundaryDecision };
    };

    const [maxRounds, wallClockSec] = resolveLoopLimits(env, "primary");
    toolBudgetInfo = resolveToolMaxRequests("primary", env);
    const budget: ReviewLoopBudget = {
      maxTurns: maxRounds,
      maxToolCalls: toolBudgetInfo.budget,
      maxContextTokens: contextLimits.maxConversationTokens,
      deadlineAtMs: Math.round(clock() * 1000) + wallClockSec * 1000,
    };
    const primaryProfile = tierProfileFrom(profiles, "primary", env);
    const fallbackProfile = profiles.fallback.resolved ? tierProfileFrom(profiles, "fallback", env) : null;
    let loopOutcome: ReviewLoopOutcome<ReviewBoundaryDecision> | null = null;
    let availabilityFailure: ReviewLoopAvailabilityError | null = null;
    let fallbackRelaunched = false;
    try {
      loopOutcome = await runReviewLoop<ReviewBoundaryDecision>({
        system: env.SYSTEM_PROMPT ?? "",
        user: userMessage,
        budget,
        modelTurn: signoffModelTurn(env, primaryProfile, "authoritative", cancellation.scope.signal),
        // ≥8-char floor: a short configured key can legitimately collide
        // with a tool-call id or name, and splicing the mask into it would
        // corrupt a call the loop must replay verbatim. Long keys still
        // mask whole (configuredKnownSecrets sorts longest-first).
        sanitizeReplayText: (text) => maskKnownSecrets(text, configuredKnownSecrets(env, profiles).filter((secret) => secret.length >= 8)),
        recoverModelTurn: (cause) => {
          if (fallbackProfile === null || !signoffProviderUnavailable(cause)) return undefined;
          laneLabel = "fallback";
          fallbackRelaunched = true;
          errorLog("primary lane unavailable; continuing the same review on the fallback lane");
          return signoffModelTurn(env, fallbackProfile, "recovery", cancellation.scope.signal);
        },
        validateTerminal,
        // The fork lane advertises no tools and executes none: the trusted
        // base checkout is never the fork head's evidence surface, so there
        // is no honest source for a file tool to read. A hallucinated tool
        // call is refused with an error result (the loop's own posture).
        // #F2: a failed or truncated pinned listing withholds the source
        // tools the same way — no honest pinned surface, so no tool is
        // advertised or dispatched.
        ...(toolsDisabled || pinnedListingFailed ? { toolSchemas: [] } : { dispatch }),
        signal: cancellation.scope.signal,
      });
    } catch (cause: unknown) {
      if (cause instanceof ReviewLoopAvailabilityError) availabilityFailure = cause;
      else throw cause instanceof RunReviewError ? cause : new RunReviewError(`review loop failed: ${cause instanceof Error ? cause.message : String(cause)}`, 1);
    }

    if (loopOutcome !== null) {
      if (loopOutcome.status === "verdict") {
        loopVerdict = loopOutcome.verdict;
        loopStats = {
          lane: laneLabel === "fallback" ? "fallback" : "primary",
          counters: loopOutcome.counters,
          usage: loopOutcome.usage,
          budget,
          stopReason: "verdict",
        };
        if (loopOutcome.accepted !== undefined) {
          accepted = loopOutcome.accepted;
          const engineProfile = laneLabel === "fallback" && fallbackProfile !== null ? fallbackProfile : primaryProfile;
          acceptedEngineLine = annotateAnalysisEngine(
            analysisEngineBase(engineProfile.model, engineProfile.baseUrl, engineProfile.apiFormat),
            laneLabel === "fallback" ? "fallback" : "primary",
            laneLabel === "fallback" ? {} : { reviewRoute: "primary" },
          );
          // The accepted lane's credentials join the mask list for every
          // model-facing text this run publishes: a provider error echo can
          // quote the wire's Authorization value straight back into prose.
          acceptedLaneSecrets = callKnownSecrets(
            engineProfile.apiKey,
            engineProfile.extraHeaders,
            endpointUrlCredentialOrEmpty(engineProfile.baseUrl),
          );
        } else {
          unavailableNotice = "the review loop produced no accepted decision";
        }
      } else if (loopOutcome.reason === "cancelled") {
        // The engine's cancellation race owns a cancelled run; this is the
        // fail-closed reading if the loop reported it first.
        throw new RunReviewError("review request cancelled", 1);
      } else {
        loopStats = {
          lane: laneLabel === "fallback" ? "fallback" : "primary",
          counters: loopOutcome.counters,
          usage: loopOutcome.usage,
          budget,
          stopReason: loopOutcome.reason,
        };
        unavailableNotice = `the review loop could not produce a usable verdict (${loopOutcome.reason}${loopOutcome.invalidKind !== undefined ? `, ${loopOutcome.invalidKind}` : ""})`;
      }
    } else if (availabilityFailure !== null) {
      unavailableNotice = fallbackRelaunched
        ? "the model lane and its fallback relaunch both failed"
        : fallbackProfile === null
          ? "the model lane was unavailable and no fallback lane is configured"
          : "the model lane failure does not qualify for fallback recovery";
    }

    // ── CI wait gate ──────────────────────────────────────────────────────
    // Ordinary CI is optional evidence and never stalls a valid review.
    // A declared mandatory leg that could still settle gets the
    // observation's full bounded wait — its own CI deadline, never past it.
    // With nothing declared (or every leg settled) the run takes exactly
    // ONE extra bounded observation — at most one poll interval
    // (CI_INTERVAL_SEC) — so a check that is turning red is still seen:
    // red inside that window withholds certification through
    // required_ci_failing; still-pending or unknown does not (#1930).
    // Whatever the outcome, a settled final (failure/success/none) rides
    // the result; a window that ends unresolved records "pending or
    // unknown", never a clean state. The unavailable path stops the
    // observation without waiting.
    let ciSettlement: CiObservationSettlement | null = null;
    if (accepted !== null && ciObservation !== null) {
      const declaredIdentities: string[] = [...ciTestJobs.jobs.keys()];
      for (const identity of ciTestJobs.refusedJobs.keys()) {
        if (!ciTestJobs.jobs.has(identity)) declaredIdentities.push(identity);
      }
      const currentChecks = ciObservation.current()?.checks ?? null;
      const declaredLegSettleable = declaredIdentities.some((identity) => !(
        currentChecks !== null
        && currentChecks.some((check) => typeof check.name === "string"
          && check.name.trim() === identity
          && (check.state === "success" || check.state === "failure"))
      ));
      if (declaredLegSettleable) {
        const settlement = await ciObservation.settled();
        ciSettlement = settlement;
        if (settlement.outcome === "settled") ciConclusion = settlement.final;
        else ciWindowUnresolved = true;
      } else {
        // One extra observation, bounded by one poll interval — worth taking
        // only while a red can still arrive: no read has landed yet, or a
        // gating check is pending. A terminal or empty list has nothing to
        // turn red, so the run never waits on it.
        const gateSnapshot = ciObservation.current();
        const couldTurnRed = gateSnapshot === null
          || (gateSnapshot.checks ?? []).some((check) => check.state === "pending");
        if (couldTurnRed) {
          const intervalRaw = (env.CI_INTERVAL_SEC ?? "").trim();
          const intervalSec = /^-?[0-9]+$/.test(intervalRaw) ? Math.max(0, Number(intervalRaw)) : 15;
          const settlement = await ciObservation.settled({ budgetMs: intervalSec * 1000 });
          ciSettlement = settlement;
          if (settlement.outcome === "settled") ciConclusion = settlement.final;
          else ciWindowUnresolved = true;
        }
        // The observation serves no one after the gate decision: stop it so
        // no poll outlives the review (idempotent once settled).
        ciObservation.stop();
        // An observation that settled before the gate still carries the
        // aggregate answer even when no wait ran (the old gate's
        // `ci_status_final` trace parity).
        if (ciConclusion === null && gateSnapshot !== null
          && gateSnapshot.outcome === "settled" && gateSnapshot.final !== null) {
          ciConclusion = gateSnapshot.final;
        }
      }
      checkpoint();
    } else if (ciObservation !== null) {
      ciObservation.stop();
    }

    // ── Signoff evidence: ONE assembler folds the trusted producers ──────
    // The in-loop boundary gate settled shape and grounding with EMPTY
    // mandatory feeds (pending CI never forces incomplete); this is the
    // authoritative settle with the full feed: trusted CI config, the
    // head-pinned CI observation, the forge thread read with its listing
    // completeness. Gaps ride the disclosure vocabulary, never silence.
    const settledObservation: SignoffCiObservation | null =
      ciSettlement !== null && ciSettlement.outcome === "settled"
        ? { headSha: ciSettlement.headSha, checks: ciSettlement.checks }
        : (() => {
            const live = ciObservation?.current() ?? null;
            return live === null ? null : { headSha: live.headSha, checks: live.checks };
          })();
    const signoffEvidence = assembleSignoffEvidence({
      reviewedHead: headSha,
      trustedCiJobs: baseRef !== "" ? ciTestJobs : null,
      ciObservation: settledObservation,
      priorThreads: threadContext.threads,
      priorThreadsComplete: threadContext.complete,
      trustedResolutions: [],
    });
    signoffEvidenceGaps = signoffEvidence.gaps;
    if (accepted !== null && loopVerdict !== null) {
      const materialClaims = loopVerdict.findings
        .filter((finding) => finding.severity === "blocker" || finding.severity === "major")
        .map((finding) => ({ citation: finding.citation, explanation: finding.explanation }));
      const authoritative = decideReviewBoundary({
        reviewedHead: headSha,
        review: {
          decision: loopVerdict.decision,
          summary: loopVerdict.summary,
          findings: materialClaims,
          unknowns: loopVerdict.unknowns,
          priorFindingChecks: loopVerdict.priorFindingChecks,
        },
        mandatoryRequirements: signoffEvidence.mandatoryRequirements,
        mandatoryObservations: signoffEvidence.mandatoryObservations,
        priorFindings: signoffEvidence.priorFindings,
        trustedResolutions: signoffEvidence.trustedResolutions,
        snapshot: snapshotValidation,
      });
      if (authoritative.result === "unavailable") {
        // The full feed is monotonically stricter than the empty in-loop
        // feed, so this cannot happen; keep the in-loop decision and
        // disclose the anomaly rather than lose an accepted review.
        errorLog("signoff authoritative re-run returned unavailable with the full feed; keeping the in-loop boundary decision");
      } else {
        accepted = authoritative;
      }
    }
  }

  // ── Review record + analysis engine ────────────────────────────────────
  let reviewRecord: Record<string, unknown>;
  let analysisEngine: string;
  if (accepted === null) {
    // Notice settle (withheld authority or unavailable loop): the operator's
    // on-model-failure policy decides between a hard run failure and the
    // fixed request_changes notice. No semantic verdict exists here.
    const refusal = authorityNotice !== null ? authorityNotice.reason : (unavailableNotice ?? "the review could not run");
    const notice = authorityNotice !== null && authorityNotice.action === "notice"
      ? authorityNotice
      : handleModelFailure(refusal, env.ON_MODEL_FAILURE ?? "fail");
    if (notice.action === "fail") {
      errorLog(notice.reason);
      throw new RunReviewError(notice.reason, 1);
    }
    const noticeRun = noticeResult(ws, { aiOutputJson: notice.aiOutputJson, analysisEngine: notice.analysisEngine });
    reviewRecord = noticeRun.artifact;
    analysisEngine = notice.analysisEngine;
  } else {
    // Model prose is untrusted text and can quote the lane's own credentials
    // (a provider error echo carries the wire's Authorization value back).
    // Every model-derived string is masked with the accepted lane's known
    // secrets before it is published or persisted.
    const findings = (loopVerdict?.findings ?? []).map((finding) => ({
      ...finding,
      explanation: maskKnownSecrets(finding.explanation, acceptedLaneSecrets),
    }));
    const summary = maskKnownSecrets(loopVerdict?.summary ?? "", acceptedLaneSecrets);
    const renderedFindings = findings.map((finding) => {
      const location = parseCitationLocation(finding.citation);
      return {
        severity: finding.severity,
        file: location !== null ? location.file : finding.citation,
        line: location !== null ? location.line : null,
        message: finding.explanation,
        citation: finding.citation,
      };
    });
    const bodyLines = ["## Review summary", "", summary, ""];
    if (findings.length > 0) {
      bodyLines.push("## Findings", "");
      for (const finding of findings) {
        const location = parseCitationLocation(finding.citation);
        const where = location !== null ? `${location.file}:${location.line}` : finding.citation;
        bodyLines.push(`- **${finding.severity}** — \`${where}\`: ${finding.explanation}`);
      }
      bodyLines.push("");
    }
    const unknowns = (loopVerdict?.unknowns ?? []).map((unknown) => maskKnownSecrets(unknown, acceptedLaneSecrets));
    if (unknowns.length > 0) {
      bodyLines.push("## Unresolved questions", "");
      for (const unknown of unknowns) bodyLines.push(`- ${unknown}`);
      bodyLines.push("");
    }
    // Boundary grounding provenance: which claims the exact-head snapshot
    // vouched for. An ungrounded claim stays visible but never reads as
    // grounded; the evidence gaps ride the closed disclosure vocabulary.
    const groundedCitations = new Set(accepted.groundedFindings.map((grounded) => grounded.citation));
    if (signoffEvidenceGaps.length > 0) {
      bodyLines.push("## Evidence gaps", "");
      for (const gap of signoffEvidenceGaps) {
        bodyLines.push(gap.detail === undefined ? `- ${gap.code}` : `- ${gap.code} (${gap.detail})`);
      }
      bodyLines.push("");
    }
    reviewRecord = {
      verdict: accepted.result === "approve" ? "approve" : accepted.result === "request_changes" ? "request_changes" : "incomplete",
      review_markdown: bodyLines.join("\n"),
      findings: renderedFindings.map((finding) => ({
        ...finding,
        grounded: groundedCitations.has(String(finding.citation)),
      })),
      grounded_findings: accepted.groundedFindings.map((grounded) => ({
        citation: grounded.citation,
        file: grounded.file,
        line: grounded.line,
        end_line: grounded.endLine,
        explanation: maskKnownSecrets(grounded.explanation, acceptedLaneSecrets),
      })),
      verdict_source: "model",
    };
    analysisEngine = acceptedEngineLine ?? MODEL_UNAVAILABLE_ENGINE;
  }

  // ── Outputs + step summary ─────────────────────────────────────────────
  const outputVerdict = String(reviewRecord.verdict ?? "");
  const verdictPolicy = env.VERDICT_POLICY ?? "strict";
  const renderedFindings = Array.isArray(reviewRecord.findings) ? reviewRecord.findings as Array<Record<string, unknown>> : [];
  const openBlockingFindings = renderedFindings.filter((finding) => finding.severity === "blocker" || finding.severity === "major").length;

  // ── #1656: authoritative final disposition ─────────────────────────────
  // The boundary result maps onto the disposition's objective inputs; the
  // reason-coded evidence seam carries what the boundary established. No
  // policy relaxer runs on the accepted result (cutover rule).
  const approveForksAllowed = (env.APPROVE_FORKS ?? "").trim().toLowerCase() === "true";
  const forkState = context.isForkPr === "true" ? true : context.isForkPr === "false" ? false : null;
  const dispositionExactHead = isProvenHeadSha(headSha);
  const evidence: DispositionEvidence[] = [];
  if (accepted !== null) {
    for (const id of accepted.unsettledMandatoryFactIds) {
      evidence.push(dispositionEvidence("mandatory_requirement_unresolved", "deterministic", "material", id));
    }
    for (const id of accepted.unresolvedPriorFindingIds) {
      evidence.push(dispositionEvidence("unverified_blocking_claim", "deterministic", "material", id));
    }
  }
  if (ciConclusion === "failure") {
    evidence.push(dispositionEvidence("required_ci_failing", "deterministic", "material", "ci-observation-final=failure"));
  }
  // Certification allowlist: `review_verdict` is the ONLY mode whose native
  // surface can certify an approval. `review_blockers` publishes blocking
  // requests natively but publishes approvals as advisory comments — it is
  // verdict publication, not certification, so it never sets these flags
  // (blocker publication itself is retained in both modes downstream).
  const certificationMode = (env.PUBLISH_MODE ?? "").trim().toLowerCase() === "review_verdict";
  const finalDisposition = computeFinalDisposition({
    reviewProduced: accepted !== null,
    validVerdict: outputVerdict === "approve" || outputVerdict === "request_changes" || outputVerdict === "incomplete",
    verdict: outputVerdict,
    degraded: false,
    exactHead: dispositionExactHead,
    publicationHeadBound: dispositionExactHead && certificationMode,
    blockingFindingOpen: accepted !== null && (accepted.groundedFindings.length > 0 || accepted.carriedPriorFindingIds.length > 0),
    evidenceProviderBlocker: false,
    provenUnmetRequirement: accepted !== null && accepted.unmetMandatoryFactIds.length > 0,
    verdictBearing: certificationMode,
    approvalScopeAllowed: !((forkState ?? true) && !approveForksAllowed),
    evidence,
  });
  // The persisted disposition binds to the reviewed head at the write site:
  // the publication read-back can prove WHICH head this disposition settled.
  ws.write("final-disposition.json", Buffer.from(`${pyJsonDumps({ ...finalDisposition, reviewedHeadSha: headSha })}\n`, "utf8"));

  // This slice runs no required-check fold and no obligation fold: the
  // coverage record says exactly that. `tool_loop_ran` is honest about the
  // terminal loop having run, and no legacy harness artifact exists, so the
  // standalone publish read-back resolves coverage UNKNOWN (fail closed) —
  // a reported migration gap, never a silent "clean".
  const reviewCoverage = {
    version: 1,
    tool_loop_ran: loopStats !== null,
    enforcement_harness: null,
    route: "primary",
    partial_coverage: null,
    required_checks: "none",
    required_check_fold_status: "none",
  };
  ws.write("review-coverage.json", Buffer.from(`${pyJsonDumps(reviewCoverage)}\n`, "utf8"));

  if (loopStats !== null) {
    ws.write("review-loop-outcome.json", Buffer.from(`${pyJsonDumps({
      version: 1,
      lane: loopStats.lane,
      stop_reason: loopStats.stopReason,
      turns: loopStats.counters.turns,
      tool_calls_issued: loopStats.counters.toolCallsIssued,
      tool_calls_executed: loopStats.counters.toolCallsExecuted,
      tool_calls_refused: loopStats.counters.toolCallsRefused,
      tool_result_bytes: loopStats.counters.toolResultBytes,
      usage: loopStats.usage,
      budget: { max_turns: loopStats.budget.maxTurns, max_tool_calls: loopStats.budget.maxToolCalls },
    })}\n`, "utf8"));
  }

  const outputs: ReviewStepOutputs = {
    verdict: outputVerdict,
    // No degraded-fallback bypass on this path: the fallback relaunch is
    // availability recovery under the same allowances, and the gate keeps
    // its fail-on-request-changes behavior.
    degradedGateBypass: false,
    verdictSource: String(reviewRecord.verdict_source ?? "model"),
    requiredChecks: "none",
    reviewResult: reviewResultFromDisposition(finalDisposition, {
      strict: verdictPolicy === "strict",
      openFindings: openBlockingFindings,
    }),
    incompleteReason: "none",
    reviewRoute: "primary",
    escalationReason: "",
    // Triage and reviewer routing have no producer on this path yet; ""
    // means "did not run", distinct from the fail-closed `unknown`.
    reviewTriageDecision: "",
    reviewTriageReason: "",
    reviewTriageRouting: "",
    // The confidence scorer has no producer on this path yet: all five
    // outputs stay empty (never a spurious 0).
    confidenceStatus: "",
    confidenceScore: "",
    confidenceRisk: "",
    confidenceReason: "",
    confidenceModel: "",
    dependencyCoverageStatus: "",
    reviewMarkdown: String(reviewRecord.review_markdown ?? ""),
    findings: pyJsonDumps(renderedFindings),
    analysisEngine,
    toolCalls: pyJsonDumps(toolCallRecords),
    cacheHitRatio: "-",
  };
  if (accepted !== null) {
    ws.write("ai-output.json", Buffer.from(`${pyJsonDumps(reviewRecord)}\n`, "utf8"));
  }
  ws.write("review-body.md", redactText(outputs.reviewMarkdown));
  ws.write("verdict.txt", `${outputs.verdict}\n`);
  ws.write("analysis_engine.txt", `${analysisEngine}\n`);
  persistOutputs(context.outputFilePath, formatReviewStepOutputs(outputs));
  writeStepSummary(context.stepSummaryPath, {
    outputs,
    env,
    ws,
    reviewRecord,
    primaryHarness: null,
    smartHarness: null,
    coverage: null,
    budgets,
    route: outputs.reviewRoute,
    routeReason: "signoff-terminal-loop",
    analysisEngine,
    fallbackUsed: loopStats?.lane === "fallback",
  });

  const finished = clock();
  // #812: the external-CI conclusion this review was reached against — the
  // observation's settled answer, never a fresh forge read and never a
  // pending guess.
  const ciState = ciConclusion !== null ? ciConclusion : (ciWindowUnresolved ? "pending or unknown" : undefined);
  // The run's last awaited stage: a cancellation that landed anywhere since
  // the review stage must still cost the run its verdict.
  checkpoint();
  const marker = buildRunMetadataMarker({
    // The composite passes PR_HEAD_SHA; fall back to the fetched PR object's
    // head so the marker never claims a wrong binding.
    headSha: context.headSha || String(pr.headRefOid ?? ""),
    baseSha: identity.baseSha ?? "",
    // Same value the review-result output above already carries.
    reviewResult: outputs.reviewResult,
    requiredChecks: outputs.requiredChecks,
    reviewRoute: outputs.reviewRoute,
    cacheHitRatio: outputs.cacheHitRatio,
    ...(ciState !== undefined ? { ciState } : {}),
    ...(loopStats !== null && toolBudgetInfo !== null ? {
      toolBudget: toolBudgetInfo.budget,
      toolBudgetSource: toolBudgetInfo.source,
      toolCalls: loopStats.counters.toolCallsExecuted,
      toolCallsIssued: loopStats.counters.toolCallsIssued,
      toolCallsSuccessful: toolCallRecords.filter((record) => record.status === "ok").length,
      toolCallsRefused: loopStats.counters.toolCallsRefused,
      toolRounds: loopStats.counters.turns,
      maxRounds: loopStats.budget.maxTurns,
      contextBudget: loopStats.budget.maxContextTokens,
      toolStopReason: loopStats.stopReason,
    } : {}),
    actionVersion: ACTION_VERSION,
    degradedGateBypass: outputs.degradedGateBypass,
  });
  // #1515: the last act of the pipeline — drain and log the run-wide
  // inference governor's admission telemetry.
  logInferenceGovernorTelemetry(dependencies);
  return {
    outputs,
    runDir,
    marker,
    artifacts: ws.snapshot(),
    reviewArtifact: reviewRecord,
    route: "primary",
    routeReason: "signoff-terminal-loop",
    analysisEngine,
    classification: classificationArtifact,
    ciGate: ciFork === null ? NO_GATE_OUTCOME("ci") : await ciFork.join(),
    // The specialists gate has no producer on this path: never ran.
    specialistGate: NO_GATE_OUTCOME("specialists"),
    durationSec: Math.max(0, finished - started),
    verdictPolicy,
    ...(ciState !== undefined ? { ciState } : {}),
    // #1656: the authoritative final disposition (see the computation above).
    finalDisposition,
    ...(toolBudgetInfo !== null ? { toolBudget: toolBudgetInfo.budget, toolBudgetSource: toolBudgetInfo.source } : {}),
    ...(loopStats !== null ? {
      toolCallsUsed: loopStats.counters.toolCallsExecuted,
      toolCallsIssued: loopStats.counters.toolCallsIssued,
      toolCallsSuccessful: toolCallRecords.filter((record) => record.status === "ok").length,
      toolCallsRefused: loopStats.counters.toolCallsRefused,
      toolRoundsUsed: loopStats.counters.turns,
      toolMaxRounds: loopStats.budget.maxTurns,
      contextBudget: loopStats.budget.maxContextTokens,
      toolStopReason: loopStats.stopReason,
    } : {}),
    // #726: the admission decision this run was admitted on. The verdict
    // fields above remain authoritative on the review path.
    shouldReview: true,
    skipReason: pre.skip_reason,
    diffFingerprint: pre.diff_fingerprint,
    admissionBaseSha: pre.base_sha,
    reviewedHeadSha: headSha,
    isForkPr: context.isForkPr,
    admission: pre,
    // No enforcement pass ran on this path: the merge-gating id lists are
    // always present and empty (a run that never reviewed carries neither;
    // this run reviewed and discharged nothing deterministically).
    unresolvedRequirementIds: [],
    unresolvedRequirementIdsSourceTotal: 0,
    unresolvedRequiredChecks: [],
    unresolvedRequiredChecksSourceTotal: 0,
    unresolvedReviewObligations: [],
  };
}

// ---------------------------------------------------------------------------
// Stage helpers bound to the pipeline
// ---------------------------------------------------------------------------

/** #1515: drain the run-wide inference governor's admission telemetry once at
 * pipeline end and log the one bounded summary line (dispatched /
 * cancelled-before-dispatch / max queue wait, by priority class). Observability
 * only: never a verdict, route, or retry input. A run with no enabled governor
 * (the default posture) logs nothing and gains no field. */
export function logInferenceGovernorTelemetry(
  dependencies: Pick<ReviewDependencies, "log" | "quiet">,
): void {
  const summary = drainSharedRunInferenceGovernor();
  if (summary === null) return;
  if (dependencies.quiet) return;
  dependencies.log(renderRunInferenceTelemetryLine(summary));
}

/** #726: the result an admission SKIP returns — the decision fields are the
 * point; no review stage ran, so the verdict surfaces stay neutral and the
 * carried decision (a diff-unchanged skip's verdict/verdict-source/review-
 * result/incomplete-reason/degraded-gate-bypass) lives in `admission` for
 * the host's gate and outputs. No artifacts were written: the bus is empty. */
function admissionSkipResult(
  pre: PrecheckOutput,
  durationSec: number,
  dependencies: ReviewDependencies,
): RunReviewResult {
  const outputs: ReviewStepOutputs = {
    verdict: "",
    degradedGateBypass: false,
    verdictSource: "",
    requiredChecks: "none",
    reviewResult: "",
    incompleteReason: "none",
    reviewRoute: "legacy",
    escalationReason: "",
    reviewTriageDecision: "",
    reviewTriageReason: "",
    reviewTriageRouting: "",
    reviewMarkdown: "",
    findings: "[]",
    analysisEngine: "",
    toolCalls: "",
    cacheHitRatio: "-",
  };
  return {
    outputs,
    runDir: dependencies.runDir,
    marker: "",
    artifacts: new Map<string, Uint8Array>(),
    reviewArtifact: {},
    route: "legacy",
    routeReason: "",
    analysisEngine: "",
    classification: {},
    ciGate: NO_GATE_OUTCOME("ci"),
    specialistGate: NO_GATE_OUTCOME("specialists"),
    verdictPolicy: "",
    durationSec,
    shouldReview: false,
    skipReason: pre.skip_reason,
    diffFingerprint: pre.diff_fingerprint,
    admissionBaseSha: pre.base_sha,
    reviewedHeadSha: pre.head_sha,
    isForkPr: pre.is_fork_pr,
    admission: pre,
  };
}

function cachedProjectNumber(bytes: Uint8Array): number | null {
  const value = safeJson(bytes);
  const number = value?.number;
  return typeof number === "number" ? number : null;
}

/** #978: whether a deterministic, rule-based layer owns the final verdict.
 * A fail-closed enforcement layer, a required-check fail mode, incomplete
 * requirement-trace coverage, or any verdict policy/enforcement escalation
 * (`verdict_source !== "model"`) outranks the degraded gate exemption — an
 * operator who enabled one of those meant it. `requirement_trace_incomplete`
 * is authoritative for both `unmet` and `unverifiable` rows (#1095: the trace
 * no longer synthesizes findings, so incompleteness is the pass's own
 * signal). A model-originated `request_changes` keeps
 * `verdict_source === "model"` and stays eligible. */
export function computeDeterministicBlock(input: {
  enforcementInputs: EnforcementInputs;
  completeness: { status: string; mode: string } | null;
  requirementTraceIncomplete: boolean;
  finalVerdict: string;
  verdictSource: string;
}): boolean {
  return failClosedEnforcementFired(input.enforcementInputs)
    || (input.completeness !== null && input.completeness.status === "incomplete" && input.completeness.mode === "fail")
    || input.requirementTraceIncomplete
    // verdict_source records whether policy/enforcement forced the final
    // verdict; a model-originated request_changes remains eligible for #978.
    || (input.finalVerdict === "request_changes" && input.verdictSource !== "model");
}

/** #978: whether a final request_changes may bypass fail-on-request-changes.
 * Only a block the degraded MODEL produced is eligible: a deterministic
 * fail-closed layer outranks the exemption, and the no-evidence case is
 * deliberately fallback-only (#978 asked for the fallback with no gathered
 * evidence, not a primary corpus review after zero tool calls). */
export function resolveDegradedGateBypass(input: {
  notice: boolean;
  fromFallback: boolean;
  noEvidenceGathered: boolean;
  deterministicBlock: boolean;
}): boolean {
  return input.notice || (input.fromFallback && input.noEvidenceGathered && !input.deterministicBlock);
}

/** #873: exported so the standalone `publish` CLI entrypoint (a separate
 * process from `run`, reading the run's persisted artifacts rather than
 * holding the harness in memory) can derive the same coverage-gap record
 * from the tool-harness artifact on disk. */
/** #899: a loop that ran but left an unreadable harness artifact has unknown
 * coverage, which must never publish as complete. */
export function resolvePartialCoverage(
  harness: Record<string, unknown> | null,
  loopRan: boolean,
  harnessWritten: boolean,
): PartialCoverage | undefined {
  const recorded = partialCoverageOf(harness);
  if (recorded !== undefined || !loopRan || harness !== null || !harnessWritten) return recorded;
  return { stop_reason: STOP_HARNESS_UNREADABLE, changed_files_total: 0, unread_files: [], leads_total: 0, unresolved_leads: [] };
}

export function partialCoverageOf(harness: Record<string, unknown> | null): PartialCoverage | undefined {
  const value = harness?.partial_coverage;
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && typeof (value as { stop_reason?: unknown }).stop_reason === "string"
    ? value as PartialCoverage
    : undefined;
}

/**
 * #847: the harness's own #810/#702 budget-resolution telemetry
 * (`tool_request_budget` / `tool_budget_source` / `executed_request_count`,
 * written by `runToolHarness` — src/tools/harness.ts), lifted for the run
 * marker. Every field is independently optional: a harness that aborted
 * before the budget was resolved (or never ran) contributes nothing, and
 * the marker then omits `tool_budget`/`tool_budget_source`/`tool_calls`
 * exactly as it did before #847.
 *
 * #1597: `calls` is the loop's EXECUTED count — every call the loop
 * attempted on the executor, executor status irrelevant (the population of
 * the outcome log line and the `tool_calls` trace), so a budget stop reads
 * `tool_calls == tool_budget` instead of the old successful-only number.
 * The distinct machine counts ride alongside whenever the artifact carries
 * them: `issued` (everything the model asked for), `successful` (the ok
 * subset), `refused` and `deduplicated` (the non-executed dispositions),
 * under the invariant `issued = executed + refused + deduplicated` and
 * `successful <= executed`. An artifact written before #1597 keeps its
 * old bytes: the new fields are simply absent and the new marker keys are
 * omitted, never synthesized.
 */
export function toolBudgetTelemetryOf(harness: Record<string, unknown> | null): {
  budget?: number;
  source?: string;
  calls?: number;
  issued?: number;
  successful?: number;
  refused?: number;
  deduplicated?: number;
  rounds?: number;
  maxRounds?: number;
  contextBudget?: number;
  contextPeak?: number;
  stopReason?: string;
} {
  if (harness === null) return {};
  const out: {
    budget?: number;
    source?: string;
    calls?: number;
    issued?: number;
    successful?: number;
    refused?: number;
    deduplicated?: number;
    rounds?: number;
    maxRounds?: number;
    contextBudget?: number;
    contextPeak?: number;
    stopReason?: string;
  } = {};
  if (typeof harness.tool_request_budget === "number") out.budget = harness.tool_request_budget;
  if (typeof harness.tool_budget_source === "string" && harness.tool_budget_source !== "") {
    out.source = harness.tool_budget_source;
  }
  // #847 measurement follow-up: the loop's own stop reason (written by
  // runToolHarness on every path that ran the loop). A pre-loop abort has no
  // top-level stop_reason; its `harness-abort` lives only in the #702
  // telemetry object (buildToolLoopTelemetry's `phase: "pre-loop"` shape),
  // so fall back to it there — the loop-shape nested value is the same
  // constant, never new information. Recorded regardless of coverage so a
  // budget stop that left nothing unread is still measurable from published
  // markers.
  if (typeof harness.stop_reason === "string" && harness.stop_reason !== "") {
    out.stopReason = harness.stop_reason;
  } else if (
    harness.tool_loop_telemetry !== null
    && typeof harness.tool_loop_telemetry === "object"
    && typeof (harness.tool_loop_telemetry as Record<string, unknown>).stop_reason === "string"
    && (harness.tool_loop_telemetry as Record<string, unknown>).stop_reason !== ""
  ) {
    out.stopReason = (harness.tool_loop_telemetry as Record<string, unknown>).stop_reason as string;
  }
  if (typeof harness.executed_request_count === "number") out.calls = harness.executed_request_count;
  // #1597: the remaining partitions, lifted independently — an artifact
  // missing any of them omits that marker key rather than synthesizing a
  // count (no derivation from message counts or model text).
  if (typeof harness.planned_request_count === "number") out.issued = harness.planned_request_count;
  if (typeof harness.successful_request_count === "number") out.successful = harness.successful_request_count;
  if (typeof harness.refused_request_count === "number") out.refused = harness.refused_request_count;
  if (typeof harness.deduplicated_request_count === "number") out.deduplicated = harness.deduplicated_request_count;
  // #895: the rounds actually used and the resolved round cap the loop ran
  // against, lifted from the #702 telemetry object (`usage.rounds_used` /
  // `budget.max_rounds`) so the marker can show whether the round cap (not
  // just the call budget) is what stopped the loop.
  const telemetry = harness.tool_loop_telemetry;
  if (telemetry !== null && typeof telemetry === "object") {
    const usage = (telemetry as Record<string, unknown>).usage;
    if (usage !== null && typeof usage === "object" && typeof (usage as Record<string, unknown>).rounds_used === "number") {
      out.rounds = (usage as Record<string, unknown>).rounds_used as number;
    }
    const budget = (telemetry as Record<string, unknown>).budget;
    if (budget !== null && typeof budget === "object" && typeof (budget as Record<string, unknown>).max_rounds === "number") {
      out.maxRounds = (budget as Record<string, unknown>).max_rounds as number;
    }
    // #922: the conversation budget the loop compacted against and its peak.
    if (budget !== null && typeof budget === "object" && typeof (budget as Record<string, unknown>).max_conversation_tokens === "number") {
      out.contextBudget = (budget as Record<string, unknown>).max_conversation_tokens as number;
    }
    if (usage !== null && typeof usage === "object" && typeof (usage as Record<string, unknown>).peak_conversation_tokens === "number") {
      out.contextPeak = (usage as Record<string, unknown>).peak_conversation_tokens as number;
    }
  }
  return out;
}

/** #935: what the change touches, from the FULL raw diff (the budgeted
 * `pr.diff.truncated` may drop the very hunk that touches a requirement's
 * subject). Undefined when the raw diff is unavailable, so the trace keeps
 * every requirement in scope instead of treating missing evidence as an
 * empty change. */
export function traceChangedText(ws: Pick<RunWorkspace, "readText" | "read">): string | undefined {
  const diff = ws.readText("pr.diff");
  if (diff === null || diff === undefined || diff === "") return undefined;
  return changedSubjectText(diff, changedFilePaths(safeJsonArray(ws.read("pr-files.json"))));
}

/** #958: the changed file paths (current and previous names), lowercased, for
 * owner-glob matching. Undefined when the raw diff is unavailable, mirroring
 * `traceChangedText`'s fail-closed rule (missing evidence keeps every
 * requirement in scope rather than treating it as an empty change). */
export function traceChangedFilePaths(ws: Pick<RunWorkspace, "readText" | "read">): string[] | undefined {
  const diff = ws.readText("pr.diff");
  if (diff === null || diff === undefined || diff === "") return undefined;
  return changedFilePaths(safeJsonArray(ws.read("pr-files.json"))).map((path) => path.toLowerCase());
}

/** #1600: the raw diff's added/removed lines attributed to the file each came
 * from, so content-based boundary corroboration can never combine one path
 * with another file's text. Undefined when the diff is unavailable or cannot
 * be attributed (over-budget, unusable headers): the scope rule then keeps the
 * lexical match's full weight instead of inferring attribution. */
export function traceChangedFileLines(ws: Pick<RunWorkspace, "readText">): ChangedFileLines[] | undefined {
  const diff = ws.readText("pr.diff");
  if (diff === null || diff === undefined || diff === "") return undefined;
  return parseChangedFileLines(diff) ?? undefined;
}

/** Changed file paths (current and previous names) from `pr-files.json`. */
function changedFilePaths(files: unknown[] | null): string[] {
  const out: string[] = [];
  for (const file of files ?? []) {
    if (!file || typeof file !== "object") continue;
    for (const key of ["filename", "previous_filename"]) {
      const value = (file as Record<string, unknown>)[key];
      if (typeof value === "string" && value !== "") out.push(value);
    }
  }
  return out;
}

function splitCsv(raw: string): string[] {
  return raw.split(",").map((part) => part.trim()).filter((part) => part !== "");
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function isSecurityFlagged(classification: Record<string, unknown>): boolean {
  const flags = stringList(classification.risk_flags);
  return flags.some((flag) => flag.includes("security") || flag.includes("secret"));
}

/** Every path that ends without a real score must leave the run dir free of
 * this run's confidence artifacts. A reused `PR_REVIEWER_RUN_DIR` would
 * otherwise keep a previous run's `confidence-score.json` sitting next to an
 * `unscored` status, so a later reader could pair a stale score with the
 * current run. Used by the disabled branch, where NO confidence surface
 * exists at all. */
function clearConfidenceArtifacts(ws: RunWorkspace): void {
  ws.remove("confidence-score.json");
  removeConfidenceWireArtifacts(ws);
}

/** The wire artifacts belong to a model call. A run that never called the
 * model (disabled, publish step skipped, incomplete review, incomplete
 * proof context) must not leave an earlier run's request/response behind. */
function removeConfidenceWireArtifacts(ws: RunWorkspace): void {
  ws.remove("confidence-request.json");
  ws.remove("confidence-response.json");
}

/** Persist the canonical confidence result. The artifact is the only surface
 * that carries the machine-token cause, so EVERY path that ends without a
 * score writes one — including the enabled-but-skipped ones
 * (`not_published`, `incomplete_review`, `incomplete_proof_context`) that
 * never reach the model call.
 * Without it, `confidence-status: unscored` is unexplainable: the operator
 * could not tell "the publish step was skipped" from "the call failed".
 *
 * #1369: artifact `version` 2 adds the `rubric` field
 * (`CONFIDENCE_RUBRIC_VERSION`). That version IS the migration marker: a
 * version-1 artifact (no `rubric` field) is a pre-#1369 prose-quality
 * confidence grade, and consumers must never reinterpret it as a
 * merge-readiness verifier result — the two semantics are not comparable.
 *
 * #1368: `provenance` is an ADDITIVE record of the request budgets and
 * capability assertions the enabled profile resolved; absent when disabled,
 * and every pre-existing key stays byte-for-byte as before.
 *
 * #1455: `latencyMs` and `usage` are ADDITIVE records of the verifier's ONE
 * wire attempt — the wall-clock duration it observed and the provider's
 * normalized token usage. Both are absent when no call was attempted or when
 * the provider reported no usage; every pre-existing key stays byte-for-byte
 * as before and the artifact `version` stays 2 (the new keys are additive,
 * not a semantic migration). */
interface ConfidenceRequestProvenance {
  max_tokens: number;
  prompt_tokens: number;
  model_context_tokens: number;
  reasoning_effort_sent: boolean;
  anthropic_effort_support: boolean;
  structured_output_support: boolean;
}

function writeConfidenceScoreArtifact(
  ws: RunWorkspace,
  result: ConfidenceResult,
  diagnostic?: string,
  provenance?: ConfidenceRequestProvenance,
  latencyMs?: number | null,
  usage?: ConfidenceUsageTelemetry | null,
): void {
  // #1455: the usage goes through the SAME validation the marker builder
  // applies, so the artifact and the published marker can never disagree
  // about the same measurement.
  const validUsage = validConfidenceUsageTelemetry(usage);
  ws.write("confidence-score.json", Buffer.from(`${pyJsonDumps({
    version: 2,
    rubric: CONFIDENCE_RUBRIC_VERSION,
    status: result.status,
    score: result.score,
    risk: result.risk,
    reason: result.reason,
    concerns: result.concerns.map((concern) => ({
      type: concern.type,
      severity: concern.severity,
      file: concern.file,
      line: concern.line,
      evidence: concern.evidence,
    })),
    model: result.model,
    cause: result.cause,
    caps: result.caps,
    // #1369: action-owned parser notes (e.g. `concern_dropped_*` tokens) so a
    // dropped concern — and the ceiling implication it would have carried —
    // stays operator-visible instead of vanishing silently.
    parser_notes: result.parserNotes,
    ...(diagnostic !== undefined && diagnostic !== "" ? { diagnostic } : {}),
    ...(provenance !== undefined ? { request: provenance } : {}),
    // #1455: the measured latency and the provider's token usage, in the
    // same wire shape the metadata marker carries them. Both go through the
    // SAME validation the marker builder applies, so the artifact and the
    // published marker can never disagree about the same measurement.
    ...(typeof latencyMs === "number" && Number.isInteger(latencyMs) && latencyMs >= 0 ? { latency_ms: latencyMs } : {}),
    ...(validUsage !== null ? { usage: confidenceUsageWireShape(validUsage) } : {}),
  })}\n`, "utf8"));
}

/** corpus.sh's gate_feature_for_forks for the tool harness. Null = run. */
function gateForkForForks(env: StageEnv, forkFlag: string): { md: string; json: string } | null {
  if (forkFlag === "true" && (env.TOOL_ENABLE_FOR_FORKS ?? "false").toLowerCase() !== "true") {
    return {
      md: "Tool harness was skipped for a cross-repository pull request. Set tool_enable_for_forks=true to override.\n",
      json: '{"mode":"native_loop","planned_request_count":0,"executed_request_count":0,'
        + '"successful_request_count":0,"refused_request_count":0,"deduplicated_request_count":0,'
        + '"tool_results":[],"skipped":true,"skip_reason":"fork-pr"}\n',
    };
  }
  return null;
}

/** #885: standards must be read from the trusted base ref, never the PR
 * head — a PR must not be able to rewrite the rules its own review enforces
 * by editing AGENTS.md (or adding a higher-priority candidate) on its own
 * branch. Mirrors `resolveRepositoryConfig`'s degrade path exactly: with no
 * base ref, or when the base-ref read fails for an infrastructure reason
 * (git missing, timeout), the result is no standards plus a warning — never
 * a fallback to the checked-out working tree. */
/** #904: `SYSTEM_PROMPT_FILE` is a repository path, read from the trusted base
 * ref like the standards file (#885) so a PR can't rewrite the prompt that
 * reviews it. An absolute operator path is read from disk; with no base ref
 * the checkout is used. Never the run's artifact directory. */
function promptFileWorkspace(workspace: string, baseRef: string): PromptWorkspace {
  const checkout = workspaceAt(workspace);
  if (baseRef === "") return checkout;
  const cache = new Map<string, Buffer | null>();
  const read = (path: string): Buffer | null => {
    if (!cache.has(path)) {
      let content: Buffer | null = null;
      try {
        const bytes = readStandardsFileAtRef({ standardsFile: path, candidates: "", ref: baseRef, workspace }).content;
        content = bytes === null ? null : Buffer.from(bytes);
      } catch {
        content = null;
      }
      cache.set(path, content);
    }
    return cache.get(path) ?? null;
  };
  return {
    isFile: (path) => (isAbsolute(path) ? checkout.isFile(path) : read(path) !== null),
    isNonEmpty: (path) => (isAbsolute(path) ? checkout.isNonEmpty(path) : (read(path)?.length ?? 0) > 0),
    readBytes: (path) => (isAbsolute(path) ? checkout.readBytes(path) : read(path)),
  };
}

function resolveStandards(
  env: StageEnv,
  workspace: string,
  baseRef: string,
  errorLog: (line: string) => void,
): { resolved: string | null; content: Uint8Array | null; changedInPr: boolean } {
  try {
    const { resolved, content } = readStandardsFileAtRef({
      standardsFile: env.STANDARDS_FILE ?? "",
      candidates: env.STANDARDS_FILE_CANDIDATES || DEFAULT_STANDARDS_FILE_CANDIDATES,
      ref: baseRef,
      workspace,
    });
    return { resolved, content, changedInPr: false };
  } catch (error) {
    errorLog(`standards file could not be read from the base ref: ${error instanceof StandardsFileRefError ? error.message : "unknown error"}; ignoring it.`);
    return { resolved: null, content: null, changedInPr: false };
  }
}

interface ReviewCallInput {
  env: StageEnv;
  ws: RunWorkspace;
  profiles: TierProfiles;
  streamBool: boolean;
  userMessage: string;
  log: (line: string) => void;
  errorLog: (line: string) => void;
  annotate: (line: string) => void;
  clock: () => number;
  readonly sleep?: ((seconds: number) => Promise<void>) | undefined;
  /** #726: the run's cancellation scope signal. Attached to every model
   * request this input produces so an aborted caller tears the in-flight
   * provider request down instead of abandoning it. */
  readonly signal?: AbortSignal;
  /** #1678 hardening: the run's exact in-scope requirement IDs (from the
   * deterministic trace scope). A corpus closing verdict whose
   * `requirement_coverage` is not exactly this set gets ONE bounded
   * no-evidence correction before acceptance. Empty = no contract. */
  readonly verdictContractIds?: readonly string[];
}

export function tierProfileFrom(profiles: TierProfiles, tier: "primary" | "fallback" | "smart", env: StageEnv): TierProfile {
  const resolved = tier === "fallback" ? profiles.fallback : tier === "smart" ? profiles.smart : profiles.primary;
  // #1251: the raw-env default is the contract's, not a second literal —
  // non-finite or non-positive values fall back to it, same coercion the
  // `||` performed before.
  const aiMaxTokensRaw = Number(env.AI_MAX_TOKENS);
  const aiMaxTokens = Number.isFinite(aiMaxTokensRaw) && aiMaxTokensRaw > 0 ? aiMaxTokensRaw : AI_MAX_TOKENS_DEFAULT;
  const temperatureRaw = env.AI_TEMPERATURE ?? "0.1";
  // #1246: an explicit zero is a valid temperature and must reach the wire —
  // `Number(x) || 0.1` rewrote `ai-temperature: "0"` into 0.1. Empty still
  // omits the field; config validation rejects non-finite values upstream,
  // so the finite fallback only guards direct-callers defensively.
  const temperature = Number(temperatureRaw);
  // #1037: same operator headers on every lane; unset config yields
  // `undefined` and the profile omits the field, keeping requests
  // byte-identical.
  const extraHeaders = extraHeadersForEnv(env.AI_EXTRA_HEADERS ?? "");
  return {
    label: tier === "fallback" ? "Fallback" : tier === "smart" ? "Smart" : "Primary",
    baseUrl: resolved.baseUrl,
    apiFormat: resolved.apiFormat === "anthropic" ? "anthropic" : "openai",
    model: resolved.model,
    apiKey: resolved.apiKey,
    anthropicVersion: env.ANTHROPIC_VERSION ?? "2023-06-01",
    // #1251: the tier profile is the single derivation — the fallback lane's
    // stream inheritance was already resolved by resolveTierProfiles.
    stream: resolved.stream,
    requestTimeoutSec: resolved.requestTimeoutSec,
    connectTimeoutSec: resolved.connectTimeoutSec,
    retries: resolved.retries,
    retryDelaySec: resolved.retryDelaySec,
    shape: tierRequestShape(tier === "smart" ? "smart" : tier === "fallback" ? "fallback" : "primary", env),
    maxTokens: aiMaxTokens,
    temperature: temperatureRaw === "" ? "" : Number.isFinite(temperature) ? temperature : 0.1,
    responseFormat: resolved.responseFormat,
    tokensParam: (env.AI_TOKENS_PARAM ?? "max_tokens") as TierProfile["tokensParam"],
    // #998: the lane's resolved effort; "" omits the provider field entirely.
    // #1049 review: the Anthropic opt-in is the lane's own assertion —
    // the smart lane never inherits the base flag.
    reasoningEffort: resolved.reasoningEffort,
    anthropicEffortSupported: resolved.anthropicEffortSupported,
    // #1047: the lane's own structured-output assertion, same per-lane rule.
    anthropicStructuredOutputSupported: resolved.anthropicStructuredOutputSupported,
    ...(extraHeaders !== undefined ? { extraHeaders } : {}),
  };
}

/** #1678 hardening: the DISCARDED-diagnostic sibling of a lane's request
 * artifact (`ai-request.primary.json` →
 * `ai-request.primary.contract-discarded.json`). The rejected
 * serialization never shares a name with any authoritative artifact. */
function diagnosticArtifactName(requestArtifact: string): string {
  return requestArtifact.replace(/\.json$/, ".contract-discarded.json");
}

/** #1678 round 3: the fixed notice a contract-failed corpus lane emits —
 * deliberately NOT the availability notice. The endpoint WORKED and
 * produced a parseable verdict whose closing requirement table failed the
 * requirement contract even after its one allowed correction; an "endpoint
 * unreachable, re-run later" body would misattribute a deterministic
 * quality stop to infrastructure. The notice-surface guarantees are the
 * same: `request_changes` step verdict on a COMMENT event, the
 * `(model unavailable)` engine marker (never approval-bearing), and the
 * machine reason `verdict_contract_incomplete` rides the authoritative
 * disposition. */
function contractNotice(ws: RunWorkspace, reason: string): ReturnType<typeof noticeResult> {
  const markdown =
    "## AI review incomplete: closing verdict contract failure\n\n"
    + "The model endpoint responded, but the closing verdict did not decide every required "
    + `requirement (reason: ${reason}) — not even after the one allowed serialization `
    + "correction. The rejected serialization was discarded and is never treated as a review "
    + "verdict.\n\n"
    + "This is an automated INCOMPLETE notice, not a substantive review. Machine reason: "
    + "`verdict_contract_incomplete`; a partial requirement table can never certify an "
    + "approval.\n";
  return noticeResult(ws, {
    aiOutputJson: JSON.stringify({ verdict: "request_changes", review_markdown: markdown }),
    analysisEngine: MODEL_UNAVAILABLE_ENGINE,
  });
}

async function callTier(
  tier: "primary" | "fallback" | "smart",
  profile: TierProfile,
  input: ReviewCallInput,
  corpusName: string,
  requestArtifact: string,
  responseArtifact: string,
): Promise<{ ok: boolean; artifact: Record<string, unknown> | null; rawResponse: unknown; terminal?: TerminalProviderReason;
  /** #1678 hardening: the lane produced a parseable verdict whose closing
   * requirement-decision serialization failed the contract even
   * after its ONE bounded correction. This is NOT an availability failure:
   * the caller must not spend another model lane on it — the run settles
   * deterministically through the disposition feed
   * (`verdict_contract_incomplete`). */
  contractFailed?: boolean;
  attempts?: number; elapsedSec?: number; lastFailure?: string }> {
  const { env, ws, log, errorLog, annotate } = input;
  const corpusText = ws.readText(corpusName) ?? "";
  // #998 (#1049 review): an Anthropic effort the operator configured but the
  // lane's endpoint opt-in refuses is NOT sent. Say so once, per call, at the
  // runtime boundary — a silently dropped parameter is exactly the confusion
  // this feature exists to remove.
  if (profile.apiFormat === "anthropic" && profile.reasoningEffort !== "" && !profile.anthropicEffortSupported) {
    log(`WARNING: ${anthropicEffortInactiveWarning(tier, profile.reasoningEffort, " (review call)")}`);
  }
  // #1047: same truth-telling for structured output. A resolved json_schema
  // the endpoint opt-in refuses is NOT enforced, and json_object has no
  // Anthropic-native wire form at all — either way the JSON contract is
  // prompt-only, and the operator is told so by name instead of believing a
  // parameter was sent.
  if (profile.apiFormat === "anthropic" && profile.responseFormat === "json_schema" && !profile.anthropicStructuredOutputSupported) {
    log(`WARNING: ${anthropicStructuredOutputInactiveWarning(tier, " (review call)")}`);
  } else if (profile.apiFormat === "anthropic" && profile.responseFormat === "json_object") {
    log(`WARNING: ${anthropicJsonObjectsPromptOnlyWarning(tier, "json_object", " (review call)")}`);
  }
  // Persist the request artifact before the first attempt (v2 writes it once).
  const requestPayload = buildModelRequest({
    apiFormat: profile.apiFormat,
    model: profile.model,
    system: env.SYSTEM_PROMPT ?? "",
    user: input.userMessage,
    corpus: corpusText,
    stream: profile.stream,
    shape: profile.shape,
    maxTokens: profile.maxTokens,
    temperature: profile.temperature,
    responseFormat: profile.responseFormat,
    tokensParam: profile.tokensParam,
    reasoningEffort: profile.reasoningEffort,
    anthropicEffortSupported: profile.anthropicEffortSupported,
    anthropicStructuredOutputSupported: profile.anthropicStructuredOutputSupported,
    // #1655: the persisted request artifact must show the bytes the wire
    // actually carries, and the wire body is built by the same review lane
    // (`src/model/call.ts` → `requestConfig`), so BOTH sides state the same
    // checkpoint decision and the artifact cannot drift from the request at
    // construction. The one case where the successful wire bytes differ is
    // the transport's checkpoint strip: the artifact then keeps the
    // FIRST-sent bytes (the v2 once-write semantics) and the effective-
    // request record written beside it after the call states the degradation.
    anthropicCacheCheckpoint: true,
  });
  ws.write(requestArtifact, pyJsonDumps(requestPayload.body));
  ws.write(responseArtifact, "");
  // #1037: ONE known-secret list for every response surface of this call —
  // the persisted `ai-response.<tier>.json` body, the verdict parse, the
  // diagnostics line, and the transport-failure detail. A configured
  // extra-header VALUE is an outbound secret the provider can quote straight
  // back into its own response body, so it is masked here, where the body
  // enters artifact/diagnostic state, not only at each consumer.
  const knownSecrets = callKnownSecrets(profile.apiKey, profile.extraHeaders, endpointUrlCredentialOrEmpty(profile.baseUrl));

  // #1305: wall-clock spend of this tier's attempts, reported on the
  // fallback-handoff line so the reason for leaving the lane and the time
  // spent on it are explicit, not reconstructed from timestamps. Measured on
  // the run's injected clock, like every other timing surface here.
  const tierStart = input.clock();
  const outcome = await callModelTier(profile, {
    system: env.SYSTEM_PROMPT ?? "",
    user: input.userMessage,
    corpus: corpusText,
    // #1678: every attempt of this tier asks for the run-specific pinned
    // verdict schema where the lane sends structured output at all.
    verdictRequirementIds: input.verdictContractIds ?? [],
  }, {
    ...(input.sleep !== undefined ? { sleep: input.sleep } : {}),
    // #1515: the primary review is the authoritative class; the fallback and
    // smart lanes are the recovery class ("smart/fallback recovery when it
    // owns the authoritative result"). Admission never rewrites the lane —
    // the profile reaches the transport exactly as resolved.
    priority: tier === "primary" ? GOVERNOR_PRIORITY_AUTHORITATIVE : GOVERNOR_PRIORITY_RECOVERY,
    // #726: the run's cancellation scope also bounds the QUEUE WAIT — a run
    // abandoned while its request sat queued never dispatches it.
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
    call: async (chatInput) => {
      // #1058: the injected clock must reach the transport's own 429/5xx
      // backoff too (that loop counts in ms, the model-tier one in seconds),
      // or a test that opts into a deterministic clock still pays the real
      // 1s/2s waits. Production passes no `sleep`, so nothing changes there.
      // #726: the cancellation scope rides every model request of this run,
      // so an abort physically tears down the provider request instead of
      // leaving it running against a caller that already left.
      const result = await runChatRequest({
        ...chatInput,
        ...(input.sleep !== undefined ? { sleep: (ms: number) => input.sleep!(ms / 1000) } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      });
      if (result.status === "failure") return result;
      // #1037: mask the raw provider body on its way into the artifact — the
      // response can echo a configured header value, and this artifact is read
      // by later phases (the step summary reads `usage`) and by a human
      // debugging a degraded run. Nothing re-parses this copy AS a verdict
      // (the native-loop reuse reads the harness-written artifact, before this
      // call runs), so a masked leaf cannot break a downstream parse.
      // #1149: `redactTextDeep`, not `maskKnownSecretsDeep`. The latter masks
      // only the CONFIGURED values, so a credential-SHAPED value the backend
      // invented — `api_key=<never configured>`, a bare `Bearer …`, an `sk-…`
      // token — was persisted verbatim into a body this action ships as a job
      // artifact. `redactText`'s generic layer is exactly the rule that covers
      // a value the operator never gave us, and it composes (configured values
      // are still nuked first, the generic pass runs on the remainder).
      ws.write(responseArtifact, pyJsonDumps(redactTextDeep(result.raw, knownSecrets)));
      return result;
    },
  });
  // #1047: the bounded, content-free failure-shape record — logged as one
  // line and persisted beside the error so a degraded run explains itself.
  // #1047: bounded failure-shape diagnostics. The record carries no response
  // content by construction, and its one provider-controlled free-text field
  // (finish_reason) was already masked in-record — but the LINE is still
  // masked whole against the tier's key before it is logged, because the
  // static field names ("failure_kind" contains a "k") can collide with a
  // very short configured key. Over-redacting a few incidental letters is the
  // accepted cost (the same second-pass rationale as describeTransportFailure).
  const diagnosticsLine = outcome.status !== "ok" && outcome.diagnostics !== undefined
    ? maskKnownSecrets(` [${formatResponseDiagnosticsLine(outcome.diagnostics.record)}]`, knownSecrets)
    : "";
  if (outcome.status === "ok") {
    // #998: the effective effort is part of which request produced this
    // verdict, so the per-call debug line carries it — appended only when one
    // was actually sent, keeping the line unchanged for every existing setup.
    const wireEffort = effectiveWireEffort(profile.apiFormat, profile.reasoningEffort, profile.anthropicEffortSupported);
    const effortNote = wireEffort === "" ? "" : `, effort=${wireEffort}`;
    // #1047 (review): report the format the SUCCESSFUL request actually
    // carried, never the configuration. The transport's one-shot strip retry
    // can recover a capability-mismatch 400 without the parameter — the
    // verdict then came from a prompt-only request, so `format=json_schema`
    // would be a lie. The strip is announced once, by surface and outcome,
    // and persisted as bounded attempt evidence beside the initial request
    // artifact (which keeps its original bytes: it records what was FIRST
    // sent). No secrets and no response content — the note carries only the
    // parameter name and the attempt count.
    const stripped = outcome.strippedStructuredOutput;
    if (stripped !== undefined) {
      log(`WARNING: ${profile.label}: the endpoint rejected the structured-output parameter (${stripped}) with HTTP 400; the request was retried once without it and recovered prompt-only`);
      const effectiveArtifact = requestArtifact.replace(/\.json$/, ".effective.json");
      ws.write(effectiveArtifact, Buffer.from(`${pyJsonDumps({
        removed: stripped,
        note: "structured output removed after HTTP 400; request recovered prompt-only",
        attempts: outcome.attempts,
      })}\n`, "utf8"));
    }
    // #1655 (review round 3): the SAME truth-telling for the system cache
    // checkpoint. The initial artifact above records the FIRST-sent bytes;
    // when the endpoint rejected the checkpointed shape and the transport
    // degraded to the plain-string system, the verdict came WITHOUT the
    // checkpoint, so the degradation is announced once and persisted in the
    // same bounded, secret-free effective-request record. The shared strip
    // budget makes at most one of the two companion notes possible, so the
    // artifact names cannot collide.
    if (outcome.strippedSystemCacheCheckpoint === true) {
      log(`WARNING: ${profile.label}: the endpoint rejected the system prompt-cache checkpoint; the request was retried once with the plain string system prompt and ran without the checkpoint`);
      const effectiveArtifact = requestArtifact.replace(/\.json$/, ".effective.json");
      ws.write(effectiveArtifact, Buffer.from(`${pyJsonDumps({
        removed: "system cache checkpoint",
        note: "prompt-cache checkpoint removed after a request-shape rejection; retried once with the plain string system prompt",
        attempts: outcome.attempts,
      })}\n`, "utf8"));
    }
    const wireFormat = effectiveWireResponseFormat(profile.apiFormat, profile.responseFormat, profile.anthropicStructuredOutputSupported);
    const formatNote = wireFormat === "json_schema" && profile.apiFormat === "anthropic" && stripped === undefined ? ", format=json_schema" : "";
    const raisedNote = outcome.budgetRaisedTo !== undefined ? ` (completion budget raised to ${outcome.budgetRaisedTo} after a token-cap failure)` : "";
    log(`${profile.label} model attempt ${outcome.attempts}: ${profile.model} @ ${redactEndpointUrlCredential(profile.baseUrl)} (${profile.apiFormat}${effortNote}${formatNote})${raisedNote}`);
    const parsed = parseVerdictResponse(outcome.rawResponse, knownSecrets);
    // Deliberately NOT masked here: the parsed verdict is the review's own
    // content, and its structural fields (severity/category/file/line) drive
    // the findings table and the enforcement stages. Masking it would corrupt
    // published output whenever the configured key is short (legal — `k` masks
    // every `k` in `blockers: 1`). The provider REFLECTION surface is the raw
    // body above, which is masked; the model never sees a header value.
    let artifact = reviewArtifactFromParsed(parsed) as unknown as Record<string, unknown>;
    let acceptedRaw = outcome.rawResponse;
    // #1678 hardening — PRE-ACCEPTANCE verdict-contract validation on the
    // corpus lane (the sibling of `produceNativeVerdict`'s gate on the
    // native lane). A closing verdict missing a valid decision for any
    // in-scope requirement ID is an invalid
    // serialization, never a semantic answer, and must not become the
    // authoritative artifact unseen: the first verdict is discarded from
    // authority, ONE no-tools, no-new-evidence correction request reuses
    // the same system prompt + corpus with the deterministic structural
    // error appended, and the corrected verdict is accepted ONLY if it
    // passes the entire contract. Still-invalid (or a failed/unparseable
    // correction) fails the tier CLOSED: the rejected serialization is
    // persisted ONLY as a bounded, DISCARDED diagnostic (`discarded: true`
    // + machine reason, counts and ID hashes only — never the model's
    // prose), the lane never writes `ai-output.json`, and the lane returns
    // `ok: false` with the dedicated `contractFailed` flag — so the
    // rejected verdict can never drive verdict, findings, review prose,
    // escalation or enforcement as semantic authority. The run then
    // follows the lane's ordinary failure route (fallback is availability
    // recovery, never a quality loop; escalation requires a primary-
    // produced artifact, which this lane by construction never authored),
    // and the disposition feed keeps the machine-readable
    // `verdict_contract_incomplete` reason over whatever artifact ends up
    // authoritative. No second correction, ever.
    const contractIds = input.verdictContractIds ?? [];
    const contractCheck = validateVerdictRequirementContract(artifact.requirement_coverage, contractIds);
    if (!contractCheck.ok && contractIds.length > 0) {
      errorLog(
        `${profile.label}: closing verdict failed the requirement-decision contract (${describeVerdictContractDiagnostics(contractCheck)}); re-asking ONCE for a complete serialization — same conversation, no new evidence`,
      );
      const correctionUser = `${input.userMessage}\n\n${renderVerdictContractCorrectionMessage(contractCheck)}`;
      const correctionRequestArtifact = requestArtifact.replace(/\.json$/, ".contract-correction.json");
      const correctionResponseArtifact = responseArtifact.replace(/\.json$/, ".contract-correction.json");
      ws.write(correctionRequestArtifact, pyJsonDumps(buildModelRequest({
        apiFormat: profile.apiFormat,
        model: profile.model,
        system: env.SYSTEM_PROMPT ?? "",
        user: correctionUser,
        corpus: corpusText,
        stream: profile.stream,
        shape: profile.shape,
        maxTokens: profile.maxTokens,
        temperature: profile.temperature,
        responseFormat: profile.responseFormat,
        tokensParam: profile.tokensParam,
        reasoningEffort: profile.reasoningEffort,
        anthropicEffortSupported: profile.anthropicEffortSupported,
        anthropicStructuredOutputSupported: profile.anthropicStructuredOutputSupported,
        anthropicCacheCheckpoint: true,
        // #1678: the correction asks for the SAME schema — the one
        // run-specific schema, never the base wrapper.
        verdictRequirementIds: contractIds,
      }).body));
      const correction = await callModelTier(profile, {
        system: env.SYSTEM_PROMPT ?? "",
        user: correctionUser,
        corpus: corpusText,
        verdictRequirementIds: contractIds,
      }, {
        ...(input.sleep !== undefined ? { sleep: input.sleep } : {}),
        priority: tier === "primary" ? GOVERNOR_PRIORITY_AUTHORITATIVE : GOVERNOR_PRIORITY_RECOVERY,
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
        call: async (chatInput) => {
          const result = await runChatRequest({
            ...chatInput,
            ...(input.sleep !== undefined ? { sleep: (ms: number) => input.sleep!(ms / 1000) } : {}),
            ...(input.signal !== undefined ? { signal: input.signal } : {}),
          });
          if (result.status === "failure") return result;
          ws.write(correctionResponseArtifact, pyJsonDumps(redactTextDeep(result.raw, knownSecrets)));
          return result;
        },
      });
      let contractRecovered = false;
      let failDetail = "";
      if (correction.status === "ok") {
        try {
          const correctionParsed = parseVerdictResponse(correction.rawResponse, knownSecrets);
          const correctionArtifact = reviewArtifactFromParsed(correctionParsed) as unknown as Record<string, unknown>;
          const recheck = validateVerdictRequirementContract(correctionArtifact.requirement_coverage, contractIds);
          if (recheck.ok) {
            contractRecovered = true;
            artifact = correctionArtifact;
            acceptedRaw = correction.rawResponse;
            // The response artifact must carry the SAME body the engine
            // accepted (deep-redacted exactly like the primary write), so a
            // debugging operator never reads a discarded serialization as
            // the published verdict.
            ws.write(responseArtifact, pyJsonDumps(redactTextDeep(correction.rawResponse, knownSecrets)));
            log(`${profile.label}: the single verdict-contract correction returned a complete requirement table; the corrected serialization is authoritative`);
          } else {
            failDetail = `correction stayed invalid (${describeVerdictContractDiagnostics(recheck)})`;
          }
        } catch (exc) {
          failDetail = `correction did not parse as a verdict (${exc instanceof Error ? exc.message : "unknown"})`;
        }
      } else {
        failDetail = `correction request failed (${correction.status})`;
      }
      if (!contractRecovered) {
        // Fail CLOSED: bounded, content-free diagnostic of the REJECTED
        // serialization (counts + capped ID hashes only — never the model's
        // prose, so this artifact can neither leak review content nor be
        // mistaken for one), written beside the lane's own artifacts. The
        // rejected artifact is NEVER persisted as `ai-output.json` and never
        // returned: diagnostic state and authoritative semantic state are
        // physically separate files.
        const rejectedDiags = validateVerdictRequirementContract(artifact.requirement_coverage, contractIds);
        ws.write(diagnosticArtifactName(requestArtifact), pyJsonDumps({
          discarded: true,
          reason: "verdict_contract_incomplete",
          detail: `closing verdict failed the requirement-decision contract (${describeVerdictContractDiagnostics(rejectedDiags)}); ${failDetail} — the rejected serialization is diagnostic only, never authoritative`,
          no_further_correction: true,
        }));
        errorLog(`${profile.label}: ${failDetail} — the rejected serialization is DISCARDED (diagnostic only), the lane produces no authoritative verdict, and approval is withheld as a verdict-contract failure; no further correction`);
        return { ok: false, artifact: null, rawResponse: null, contractFailed: true };
      }
    }
    ws.write("ai-output.json", Buffer.from(`${pyJsonDumps(artifact)}\n`, "utf8"));
    return { ok: true, artifact, rawResponse: acceptedRaw };
  }
  if (outcome.status === "empty_completion") {
    errorLog(`${profile.label}: model returned an empty completion; not retrying ${tier}${diagnosticsLine}`);
    // #1149: routed like the success write above. As written today this is a
    // BACKSTOP rather than a new guarantee, and the reason is worth recording
    // precisely: both fields are already generically redacted where they are
    // built — `outcome.failure.message` through `maskDiagnostic`
    // (model/verdict.ts) or through `describeTransportFailure`'s `redactText`
    // (transport/http.ts), and `diagnostics.record`'s one provider-controlled
    // field through `safeReasonToken`'s `redactText`
    // (model/response-diagnostics.ts). The routing buys independence from those
    // three upstream sites staying generically-redacted, which is exactly the
    // kind of coupling that produced this gap in the first place. It is
    // structure-preserving and idempotent, so no downstream consumer of this
    // artifact can tell the difference.
    if (outcome.diagnostics !== undefined) {
      ws.write(responseArtifact, pyJsonDumps(redactTextDeep({ error: outcome.failure.message, diagnostics: outcome.diagnostics.record }, knownSecrets)));
    }
  } else if (outcome.status === "parse_exhausted") {
    // #868: the raw response artifact was written before parsing could tell
    // whether the body carried an in-body error (already-masked message
    // below, via `parseVerdictResponse`'s `secrets` — see
    // `surfaceStreamError`); replace it so an unmasked provider body never
    // survives on disk, mirroring the transport-exhausted branch below.
    // #1149: routed through `redactTextDeep` for the provider-authored reason
    // spelled out in the `empty_completion` branch above.
    errorLog(`${profile.label}: parse/validate failures exhausted (${outcome.failure.message})${diagnosticsLine}`);
    ws.write(responseArtifact, pyJsonDumps(redactTextDeep(outcome.diagnostics !== undefined
      ? { error: outcome.failure.message, diagnostics: outcome.diagnostics.record }
      : { error: outcome.failure.message }, knownSecrets)));
  } else {
    // #846: carry the HTTP status and a redacted, length-capped body excerpt
    // (plus the ai-api-format hint on a 404) instead of the bare "model
    // endpoint returned HTTP <status>" message. `secrets` masks this tier's
    // configured key unconditionally, on top of `redactText`'s heuristics.
    // #1037: this lane's configured extra-header VALUES join that list (a
    // provider error body can quote them back, and they carry proxy tokens).
    // #1149: `redactTextDeep` on the persisted body for the provider-authored
    // reason spelled out in the `empty_completion` branch above.
    const detail = describeTransportFailure(outcome.failure, { secrets: knownSecrets });
    // #1080: ONE line for a terminal provider stop — the lane label, the
    // normalized reason, the HTTP status, and the fact that retries were
    // bypassed. Built from enums and an allowlisted signature (never provider
    // prose) and masked against the lane's known secrets like every other line
    // here, because the static text can collide with a very short configured
    // key. Non-terminal failures keep the byte-identical line.
    const terminalNote = outcome.terminal !== undefined
      ? maskKnownSecrets(
        ` [terminal ${outcome.terminal.reason} (${outcome.terminal.signature}) HTTP ${outcome.terminal.httpStatus ?? "?"}; bypassing retries]`,
        knownSecrets,
      )
      : "";
    errorLog(`${profile.label}: transport failures exhausted (${detail})${diagnosticsLine}${terminalNote}`);
    if (outcome.nonRetryable === true) {
      // The SAME annotation carries the terminal reason — never a second one.
      const terminalReason = outcome.terminal !== undefined ? ` [terminal=${outcome.terminal.reason}]` : "";
      annotate(`::error::${profile.label}: model endpoint returned a non-retryable HTTP status${terminalReason}; failing over without retrying (${annotationSafe(detail)})`);
    }
    ws.write(responseArtifact, pyJsonDumps(redactTextDeep(outcome.diagnostics !== undefined
      ? { error: detail, diagnostics: outcome.diagnostics.record }
      : { error: detail }, knownSecrets)));
  }
  // #1080: the normalized terminal reason rides the result so the fallback
  // line below can be truthful about WHY the lane is being left. #1305 adds
  // the bounded, content-free attempt accounting: how many attempts the tier
  // spent, how long they took, and the last failure's kind/status (our own
  // enums and a status number — never provider prose, so no extra masking).
  const lastFailure = outcome.status === "transport_exhausted"
    ? `${outcome.failure.kind}${outcome.failure.status !== undefined ? ` ${outcome.failure.status}` : ""}`
    : `parse ${outcome.failure.kind}`;
  return {
    ok: false,
    artifact: null,
    rawResponse: null,
    attempts: outcome.attempts,
    elapsedSec: Math.round((input.clock() - tierStart) * 10) / 10,
    lastFailure,
    ...(outcome.status === "transport_exhausted" && outcome.terminal !== undefined ? { terminal: outcome.terminal.reason } : {}),
  };
}

/** Every API key the run could have sent, longest first so a key that
 * contains another is masked whole: the route-bound AI_API_KEY plus each
 * configured profile, so the mask holds if the route binding changes. */
function configuredApiKeys(routeKey: string | undefined, profiles: TierProfiles): string[] {
  const keys = [routeKey, profiles.primary.apiKey, profiles.smart.apiKey, profiles.fallback.apiKey]
    .filter((key): key is string => typeof key === "string" && key !== "");
  return [...new Set(keys)].sort((a, b) => b.length - a.length);
}

/** #1037: every configured extra-header VALUE this run could have sent.
 * Response-body surfaces outside a single tier (the native-loop verdict reuse
 * re-parses a persisted `ai-response.<tier>.json`) mask these too, so a value
 * the writing lane masked is never unmasked by a later re-parse. */
function configuredExtraHeaderValues(env: StageEnv): string[] {
  return Object.values(extraHeadersForEnv(env.AI_EXTRA_HEADERS ?? "") ?? {});
}

/** #1094 review finding 2: the ONE known-secret list every persisted
 * `ai-response.<tier>.json` re-parse masks against — the API keys
 * (`configuredApiKeys`) plus the configured extra-header VALUES
 * (`configuredExtraHeaderValues`), deduped and sorted LONGEST FIRST so a value
 * contained in a longer one is masked whole rather than leaving its tail
 * behind. The primary native-loop reuse parse used to mask API keys only: a
 * gateway that echoed a configured header value into the persisted envelope
 * got it back verbatim in that parse's thrown messages (`errorLog`, and from
 * there the summary). Both reuse parses now go through this one helper, so a
 * value the writing lane masked is never unmasked by a later re-parse. */
export function configuredKnownSecrets(env: StageEnv, profiles: TierProfiles): string[] {
  // #1428: a credential the endpoint URL carries in its userinfo is a
  // configured credential too — masked wherever the configured-value mask
  // set is applied (the raw URL itself is structurally redacted at the
  // interpolation sites via `redactEndpointUrlCredential`; this value mask
  // is the defense-in-depth layer for a decoded echo).
  const urlCredentials = [profiles.primary.baseUrl, profiles.smart.baseUrl, profiles.fallback.baseUrl]
    .map((baseUrl) => endpointUrlCredentialOrEmpty(baseUrl))
    .filter((credential) => credential !== "");
  return [...new Set([...configuredApiKeys(env.AI_API_KEY, profiles), ...configuredExtraHeaderValues(env), ...urlCredentials])]
    .sort((a, b) => b.length - a.length);
}

/** #1256: the historical byte ceiling on the fallback recovery request's
 * re-truncated corpus now lives in src/corpus/budgets.ts (re-exported here
 * for its existing import surface); #1598's assembled fallback corpus obeys
 * the same cap. */
export { FALLBACK_CORPUS_RETRUNCATION_MAX_BYTES } from "../corpus/budgets.js";

function terminalProviderReason(value: unknown): TerminalProviderReason | null {
  return value === "quota_exhausted" || value === "model_unavailable" ? value : null;
}

/** review.sh: the primary call (native-verdict fast path, then the standard
 * corpus review) and the fallback on total primary failure. */
async function producePrimaryReview(input: ReviewCallInput & {
  runDir: string;
  budgets: ReturnType<typeof resolveTierBudgets>;
  /** #1598: what the fallback evidence-failover harness phase needs (the
   * smart escalation's inputs, mirrored). */
  generatedPaths: ReadonlySet<string>;
  standards: { resolved: string | null; content: Uint8Array | null; changedInPr?: boolean };
  /** The checkout the tool executors read (never the artifact run dir). */
  workspace: string;
  /** The run's configured forge read capability for the fallback tier's
   * native loop (same adapter the primary tier binds). */
  ghApi?: HarnessDeps["ghApi"];
  /** #1748 TEST SEAM ONLY: the loop's tool fetch/resolver DI pair (see
   * ReviewDependencies.toolIo) — threaded to the primary and fallback
   * investigations alike. */
  toolIo?: HarnessDeps["toolIo"];
}): Promise<{
  artifact: Record<string, unknown> | null;
  analysisEngine: string;
  fromPrimary: boolean;
  fromFallback: boolean;
  /** #1504: the artifact is the native loop's own in-conversation verdict —
   * the conversation the loop's trace-only repair merges into. Only this
   * artifact can suppress the standalone repair pass on the loop's behalf. */
  nativeLoopVerdict: boolean;
  /** #1598: the fallback tier's evidence harness ran (its outcome — verdict
   * or recorded failure — lives in tool-harness.fallback.json). */
  fallbackNativeLoopRan: boolean;
  /** #1678 hardening: a corpus lane ended CLOSED on the
   * requirement-decision contract (parseable verdict, invalid
   * serialization, one correction spent or refused) and the run produced no
   * authoritative artifact. NOT availability failure: the caller keeps the
   * deterministic `verdict_contract_incomplete` reason instead of a generic
   * model-unavailable one. */
  contractFailed?: boolean;
}> {
  const { env, ws, profiles, log, errorLog, budgets } = input;
  const toolMode = (env.TOOL_MODE ?? "off").toLowerCase();
  const harness = safeJson(ws.read("tool-harness.json"));
  // #965: the first pass is always the primary tier — the resolver never
  // emits "smart", and the code encodes that instead of trusting it.
  const firstTier = "primary" as const;
  const firstProfile = tierProfileFrom(profiles, firstTier, env);

  // native_loop in-conversation verdict (#205/#637): parse the harness's own
  // verdict response and skip the separate review call when it is reusable.
  const terminalReason = terminalProviderReason(harness?.terminal_provider_failure);
  const terminalNativeLoopFailure = toolMode === "native_loop" && terminalReason !== null;
  if (toolMode === "native_loop" && !terminalNativeLoopFailure && harness?.native_loop_verdict_produced === true) {
    const responseBytes = ws.read("ai-response.primary.json");
    if (responseBytes !== null && responseBytes.length > 0) {
      log("native_loop produced an in-conversation verdict; using it and skipping the separate review call");
      try {
        // The native loop dials the RESOLVED primary lane's transport
        // (#1507 — the harness resolves the same `profiles.primary` this
        // review call uses), whose values can differ from the route-bound
        // AI_* environment, so mask every key AND every configured
        // extra-header value (#1094: the same list the writing lane masked
        // the persisted envelope against — a gateway can quote either
        // straight back into this re-parse's thrown messages).
        const parsed = parseVerdictResponse(JSON.parse(Buffer.from(responseBytes).toString("utf8")), configuredKnownSecrets(env, profiles));
        const artifact = reviewArtifactFromParsed(parsed) as unknown as Record<string, unknown>;
        ws.write("ai-output.json", Buffer.from(`${pyJsonDumps(artifact)}\n`, "utf8"));
        return {
          artifact,
          analysisEngine: annotateAnalysisEngine(
            // #1507: name the lane the harness actually dialed — the resolved
            // primary profile, not the raw AI_* base env, which in the
            // default routing mode (off) can differ from the lane an
            // ai-primary-* override selected.
            // #1465: the profile's model is already the trimmed opaque id the
            // harness sends, so the published engine names the model the
            // provider actually saw.
            // #1474 review round 3: the profile's apiFormat is the checked
            // wire family (#1493), so the published family is exactly the
            // one the verdict request was formatted for.
            analysisEngineBase(profiles.primary.model, profiles.primary.baseUrl.trim(), profiles.primary.apiFormat),
            "primary",
            {
              ...(env.REVIEW_ROUTE !== undefined ? { reviewRoute: env.REVIEW_ROUTE } : {}),
              ...(env.ROUTE_REASON !== undefined ? { routeReason: env.ROUTE_REASON } : {}),
            },
          ),
          fromPrimary: true,
          fromFallback: false,
          nativeLoopVerdict: true,
          fallbackNativeLoopRan: false,
        };
      } catch (cause) {
        errorLog(`native_loop verdict did not parse (${cause instanceof Error ? cause.message : "unknown"}); falling back to the standard review call`);
      }
    } else {
      errorLog(`native_loop flagged a verdict but ai-response.primary.json is missing or empty (${String(harness.native_loop_verdict_reason ?? "unknown")}); falling back to the standard review call`);
    }
  } else if (toolMode === "native_loop" && !terminalNativeLoopFailure && harness?.native_loop_verdict_status === "fallback") {
    log(`native_loop did not produce a reusable in-conversation verdict (${String(harness.native_loop_verdict_reason ?? "unknown")}); falling back to the standard review call`);
  }

  const engineBase = analysisEngineBase(firstProfile.model, firstProfile.baseUrl, firstProfile.apiFormat);
  // The *.primary.json names are the first-pass slot, not the model. Read
  // the model from the request body or the analysis-engine line, never from
  // the filename.
  const primaryTerminal: TerminalProviderReason | null = terminalNativeLoopFailure
    ? terminalReason as TerminalProviderReason
    : null;
  const primary = primaryTerminal !== null
    ? { ok: false, artifact: null, rawResponse: null, terminal: primaryTerminal, attempts: 1, elapsedSec: 0, lastFailure: "terminal provider failure" }
    : await callTier(firstTier, firstProfile, input, "review-corpus.truncated.md", "ai-request.primary.json", "ai-response.primary.json");
  if (primary.ok) {
    log(`${firstProfile.label} model succeeded`);
    return {
      artifact: primary.artifact,
      analysisEngine: annotateAnalysisEngine(engineBase, "primary", {
        ...(env.REVIEW_ROUTE !== undefined ? { reviewRoute: env.REVIEW_ROUTE } : {}),
        ...(env.ROUTE_REASON !== undefined ? { routeReason: env.ROUTE_REASON } : {}),
      }),
      fromPrimary: true,
      fromFallback: false,
      nativeLoopVerdict: false,
      fallbackNativeLoopRan: false,
      contractFailed: false,
    };
  }
  // #1678 hardening: the lane produced a parseable verdict whose closing
  // serialization failed the contract even after its ONE bounded
  // correction. Fail CLOSED without spending another model lane: a fixed
  // request_changes notice carries no semantic verdict, so the rejected
  // serialization cannot drive anything downstream; the disposition feed
  // names the machine reason `verdict_contract_incomplete` (the
  // contract-failure flag outlives the notice path), and the operator's
  // on-model-failure policy never reroutes a serialization failure into a
  // hard run failure. This is NOT availability recovery: a contract failure
  // is a deterministic quality stop, so no fallback lane runs for it.
  if (primary.contractFailed === true) {
    errorLog(`${firstProfile.label}: closing verdict failed the requirement-decision contract; the rejected serialization is discarded — no further lane runs, the review settles INCOMPLETE with the verdict-contract reason`);
    return { ...contractNotice(ws, "closing verdict failed the requirement-decision contract"), contractFailed: true };
  }

  // Fallback is availability recovery, never quality escalation.
  if (!profiles.fallback.resolved) {
    const outcome = handleModelFailure(`${firstProfile.label} model unavailable and no fallback model configured`, env.ON_MODEL_FAILURE ?? "fail");
    if (outcome.action === "fail") throw new RunReviewError(outcome.reason);
    log("on_model_failure=notice: emitting a request_changes notice instead of failing the check");
    return noticeResult(ws, outcome);
  }

  // #1080: after a TERMINAL provider failure the historical wording ("after
  // retries") is false — no retry ran. Say so, in the same single line, with
  // the normalized reason; otherwise this line stays byte-identical.
  // #1305: the non-terminal line now states the truth explicitly too — the
  // bounded attempt count, the wall-clock spend, and the last failure's
  // kind/status — instead of the vague "after retries", so the reason for
  // fallback and the time spent on primary attempts are always explicit.
  // The line is masked like every other line in this stage (the static text
  // can collide with a very short configured key); its variable content is
  // enum-only, so the mask is belt-and-braces. The fallback keeps its own
  // independent profile and credentials either way.
  errorLog(primary.terminal !== undefined
    ? `${firstProfile.label}: terminal=${primary.terminal}; bypassing retries${terminalNativeLoopFailure ? " (native-loop route already failed)" : ""}; trying fallback: ${profiles.fallback.model} @ ${redactEndpointUrlCredential(profiles.fallback.baseUrl)} (${profiles.fallback.apiFormat})`
    : maskKnownSecrets(`${firstProfile.label} model unavailable after ${primary.attempts ?? "?"} attempt(s) in ${primary.elapsedSec ?? "?"}s (last failure: ${primary.lastFailure ?? "unknown"}); trying fallback: ${profiles.fallback.model} @ ${redactEndpointUrlCredential(profiles.fallback.baseUrl)} (${profiles.fallback.apiFormat})`, configuredKnownSecrets(env, profiles)));

  // #1598/#1585: bounded evidence-phase failover. When the primary NATIVE
  // tool loop stopped on a provider/transport failure BEFORE executing any
  // investigation call, a fallback that only replaces the verdict call would
  // inherit zero investigation. Run a fresh native investigation on the
  // RESOLVED fallback lane first; its in-conversation verdict, when usable,
  // IS the fallback review (the primary fast path's shape). A trigger that
  // does not fire keeps today's byte-identical fallback path.
  const fallbackHarnessRan = await runFallbackEvidenceHarness({
    env, ws, profiles, log, errorLog, budgets,
    generatedPaths: input.generatedPaths,
    standards: input.standards,
    workspace: input.workspace,
    ghApi: input.ghApi,
    ...(input.toolIo !== undefined ? { toolIo: input.toolIo } : {}),
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
    primaryHarness: harness,
    primaryVerdictElapsedSec: primary.elapsedSec,
  });
  if (fallbackHarnessRan) {
    const fallbackHarness = safeJson(ws.read("tool-harness.fallback.json"));
    const terminalFallbackFailure = terminalProviderReason(fallbackHarness?.terminal_provider_failure);
    if (terminalFallbackFailure !== null) {
      errorLog("fallback native_loop encountered a terminal provider failure; skipping the standard fallback verdict");
      const outcome = handleModelFailure("Fallback model failed terminally", env.ON_MODEL_FAILURE ?? "fail");
      if (outcome.action === "fail") throw new RunReviewError(outcome.reason);
      return noticeResult(ws, outcome);
    }
    const status = String(fallbackHarness?.stop_reason ?? fallbackHarness?.native_loop_degraded ?? "");
    const produced = fallbackHarness?.native_loop_verdict_produced === true;
    const responseBytes = ws.read("ai-response.fallback.json");
    if (status !== "request-error" && status !== "wall-clock-exceeded" && produced && responseBytes !== null && responseBytes.length > 0) {
      try {
        // The fallback loop dials the RESOLVED fallback lane (#1598), whose
        // values can differ from the route-bound AI_* environment — mask
        // every key AND every configured extra-header value, exactly like
        // the primary fast path's re-parse (#1094).
        const parsed = parseVerdictResponse(JSON.parse(Buffer.from(responseBytes).toString("utf8")), configuredKnownSecrets(env, profiles));
        const artifact = reviewArtifactFromParsed(parsed) as unknown as Record<string, unknown>;
        ws.write("ai-output.json", Buffer.from(`${pyJsonDumps(artifact)}\n`, "utf8"));
        log("Fallback tool harness produced a verdict");
        return {
          artifact,
          analysisEngine: annotateAnalysisEngine(
            analysisEngineBase(profiles.fallback.model, profiles.fallback.baseUrl.trim(), profiles.fallback.apiFormat),
            "fallback",
            { ...(env.REVIEW_ROUTE !== undefined ? { reviewRoute: env.REVIEW_ROUTE } : {}) },
          ),
          fromPrimary: false,
          fromFallback: true,
          nativeLoopVerdict: true,
          fallbackNativeLoopRan: true,
        };
      } catch (cause) {
        errorLog(`fallback native_loop verdict did not parse: ${cause instanceof Error ? cause.message : "unknown"}`);
      }
    } else {
      // #1598: the fallback harness itself failed (transport/wall-clock or no
      // usable verdict). Availability recovery — never abort the fallback
      // review, never fake a clean approval; the failure stays recorded in
      // the artifact and the standard fallback corpus review proceeds.
      errorLog(`fallback evidence harness did not produce a usable verdict (stop: ${status || "unknown"}); continuing with the standard fallback corpus review`);
    }
  }

  // #368: the fallback re-truncates the initial corpus. #940: the bound is
  // the declared fallback capacity — the fallback window can be smaller
  // than the primary tier's — never above the historical 120000-byte
  // constant (#1256 pins the cap as named policy). #1598: when the evidence
  // failover ran, the fallback corpus is REBUILT instead (the harness's tool
  // evidence folded in); the untriggered path stays byte-identical.
  if (fallbackHarnessRan) {
    const build = assembleCorpus(ws, env, budgets, "fallback", "fallback", input.generatedPaths, input.standards);
    if (build.overBudget) errorLog("ERROR: assembled fallback corpus exceeds its context budget");
  } else {
    const fallbackCorpusBudget = budgets.fallback !== null
      ? Math.min(FALLBACK_CORPUS_RETRUNCATION_MAX_BYTES, budgets.fallback.maxCorpus)
      : FALLBACK_CORPUS_RETRUNCATION_MAX_BYTES;
    ws.write("review-corpus.fallback.truncated.md", truncateClean(ws.read("review-corpus.md") ?? new Uint8Array(0), fallbackCorpusBudget, "…[content truncated]\n"));
  }
  const fallbackProfile = tierProfileFrom(profiles, "fallback", env);
  const fallback = await callTier("fallback", fallbackProfile, input, "review-corpus.fallback.truncated.md", "ai-request.fallback.json", "ai-response.fallback.json");
  if (fallback.ok) {
    log("Fallback model succeeded");
    return {
      artifact: fallback.artifact,
      analysisEngine: annotateAnalysisEngine(
        analysisEngineBase(profiles.fallback.model, profiles.fallback.baseUrl, profiles.fallback.apiFormat),
        "fallback",
        { ...(env.REVIEW_ROUTE !== undefined ? { reviewRoute: env.REVIEW_ROUTE } : {}) },
      ),
      fromPrimary: false,
      fromFallback: true,
      nativeLoopVerdict: false,
      fallbackNativeLoopRan: fallbackHarnessRan,
      contractFailed: false,
    };
  }
  // #1678 hardening: the fallback lane closed on the contract (only possible
  // when it ran because the PRIMARY lane failed for availability). Same
  // fail-closed stop: no third corpus lane, notice + the machine reason.
  if (fallback.contractFailed === true) {
    errorLog("fallback: closing verdict failed the requirement-decision contract; the rejected serialization is discarded — the review settles INCOMPLETE with the verdict-contract reason");
    return { ...contractNotice(ws, "fallback closing verdict failed the requirement-decision contract"), contractFailed: true };
  }
  const outcome = handleModelFailure("Fallback model failed", env.ON_MODEL_FAILURE ?? "fail");
  if (outcome.action === "fail") throw new RunReviewError(outcome.reason);
  log("on_model_failure=notice: emitting a request_changes notice instead of failing the check");
  return noticeResult(ws, outcome);
}

/** #1598/#1585: the evidence-failover trigger's guard, as a pure predicate.
 *
 * The failover runs a FRESH investigation on the fallback lane, so it may
 * only fire when the primary lane paid for NO investigation at all:
 *
 * - the primary native loop degraded on a transport failure
 *   (`native_loop_degraded === "request-error"`), and
 * - it dispatched ZERO tool calls (`executed_request_count === 0`).
 *
 * The counter is the #1597 SETTLED `executed_request_count` — every call
 * that reached an executor, successful OR failed, the same population as
 * the `tool_calls` trace. It is the spend signal, never the ok-only
 * `successful_request_count`: a primary call that FAILED was still paid
 * for, and a trigger built on the success-only count could restart an
 * investigation the primary had already paid for (#1598: "no restarting a
 * partially executed primary investigation"; "don't repeat already-paid
 * investigation"). Before #1597 settled the field, the failover needed its
 * own dispatched counter; the settled population is exactly that, so the
 * trigger reads it directly.
 *
 * Fail-closed: an artifact that does not report the executed count is
 * UNKNOWN, and unknown state never fires the trigger — the run keeps
 * today's corpus-only fallback review instead of spending on a second
 * investigation. */
export function fallbackEvidenceFailoverEligible(primaryHarness: Record<string, unknown> | null): boolean {
  if (primaryHarness === null) return false;
  if (primaryHarness.native_loop_degraded !== "request-error") return false;
  const executed = primaryHarness.executed_request_count;
  if (typeof executed !== "number" || !Number.isFinite(executed)) return false;
  return executed === 0;
}

/** #1598 (review): the wall-clock share the failover's investigation may
 * spend, as a pure function of the primary's measured whole-run spend.
 *
 * The failover runs a SECOND native investigation, so it must draw from the
 * same wall-clock envelope the primary exchange was configured with —
 * a primary that spent T seconds before its transport failure leaves the
 * failover `tool-loop-wall-clock-sec − T`, never a second full budget.
 *
 * T is the WHOLE spend between the envelope's start and this decision, not
 * just the loop's own time (#1598 review round 4): between the degraded loop
 * and the failover the engine also ran the primary CORPUS-verdict attempt
 * (`primary.elapsedSec` — #1305 attempt accounting on the failed tier call,
 * the run's injected clock), and the loop artifact's #702 telemetry
 * (`tool_loop_telemetry.usage.elapsed_sec` — the loop's measured elapsed,
 * distinct from `budget.wall_clock_sec`, which on an uncapped loop records
 * the configured ceiling) stops when the loop stops. Subtracting only the
 * loop's telemetry would let the failover's `deadline = now + remaining`
 * slide past the original envelope by the verdict attempt's duration —
 * a slow primary verdict call would silently BUY the failover extra time.
 *
 * Fail-closed: EITHER spend unknown — an artifact without a finite
 * non-negative telemetry elapsed, or a tier call that did not report its
 * elapsed — returns null and the caller keeps today's corpus-only fallback
 * review instead of spending on a mis-bounded second investigation. Known
 * spends return `max(0, loopWallClockSec − loopSpend − verdictSpend)`. */
export function fallbackEvidenceWallClockRemainingSec(
  primaryHarness: Record<string, unknown> | null,
  primaryVerdictElapsedSec: number | undefined,
  loopWallClockSec: number,
): number | null {
  if (primaryHarness === null) return null;
  const telemetry = primaryHarness.tool_loop_telemetry;
  if (telemetry === null || typeof telemetry !== "object") return null;
  const usage = (telemetry as Record<string, unknown>).usage;
  if (usage === null || typeof usage !== "object") return null;
  const loopSpend = (usage as Record<string, unknown>).elapsed_sec;
  if (typeof loopSpend !== "number" || !Number.isFinite(loopSpend) || loopSpend < 0) return null;
  const verdictSpend = primaryVerdictElapsedSec;
  if (typeof verdictSpend !== "number" || !Number.isFinite(verdictSpend) || verdictSpend < 0) return null;
  return Math.max(0, loopWallClockSec - loopSpend - verdictSpend);
}

/** #1598/#1585: the fallback tier's evidence-failover harness phase. The
 * trigger is deliberately narrow — the primary native loop must have degraded
 * on `request-error` with ZERO executed investigation calls, the fork gate
 * must be inactive, and the fallback harness must not already exist
 * (defensive idempotency). Anything else (any executed call, a budget/model-
 * stopped/wall-clock stop, an active fork gate) keeps today's fallback path.
 * Returns true when the phase ran; its outcome — verdict or recorded failure
 * — lives in `tool-harness.fallback.json` and is read by the caller. */
async function runFallbackEvidenceHarness(input: {
  env: StageEnv;
  ws: RunWorkspace;
  profiles: TierProfiles;
  log: (line: string) => void;
  errorLog: (line: string) => void;
  budgets: ReturnType<typeof resolveTierBudgets>;
  generatedPaths: ReadonlySet<string>;
  standards: { resolved: string | null; content: Uint8Array | null; changedInPr?: boolean };
  workspace: string;
  ghApi?: HarnessDeps["ghApi"];
  /** #1748 TEST SEAM ONLY: the loop's tool fetch/resolver DI pair (see
   * ReviewDependencies.toolIo) — the fallback investigation rides the same
   * seam the primary loop does, so a fixture stubs it once for both. */
  toolIo?: HarnessDeps["toolIo"];
  signal?: AbortSignal;
  primaryHarness: Record<string, unknown> | null;
  primaryVerdictElapsedSec: number | undefined;
}): Promise<boolean> {
  const toolMode = (input.env.TOOL_MODE ?? "off").toLowerCase();
  if (toolMode !== "native_loop") return false;
  if (!fallbackEvidenceFailoverEligible(input.primaryHarness)) return false;
  // #1598 (review): bounded spend — the failover draws from the SAME loop
  // wall-clock envelope the primary exchange was configured with, never a
  // second full budget. The primary's WHOLE recorded spend — the loop's own
  // telemetry plus the corpus-verdict attempt that ran between the degraded
  // loop and this decision (#1598 review round 4: the envelope's start is
  // the loop, and every measured second since then counts) — leaves the
  // remaining share; a share at or below the verdict reserve's 30s floor
  // (or an unknown spend on either side) keeps today's corpus-only fallback
  // review — fail closed, never restart spend on an exhausted or
  // unmeasurable budget. The gate is deliberately stricter than the reserve
  // arithmetic itself (which caps the reserve at half of a small envelope):
  // a share that leaves less than the 30s floor cannot fund a meaningful
  // investigation plus its closing verdict.
  const [, loopWallClockSec] = resolveLoopLimits(input.env, "primary");
  const wallClockRemainingSec = fallbackEvidenceWallClockRemainingSec(input.primaryHarness, input.primaryVerdictElapsedSec, loopWallClockSec);
  if (wallClockRemainingSec === null || wallClockRemainingSec <= VERDICT_WALL_CLOCK_RESERVE_MIN_SEC) return false;
  // The fork privilege separation owns this decision (docs/fork-review.md):
  // a gated run never gains a second tool loop through failover.
  if (gateForkForForks(input.env, input.env.IS_FORK_PR ?? "false") !== null) return false;
  if (input.ws.isFile("tool-harness.fallback.json")) return false;
  const prebuild = assembleCorpus(input.ws, input.env, input.budgets, "fallback", "fallback", input.generatedPaths, input.standards);
  if (prebuild.overBudget) input.errorLog("ERROR: assembled fallback corpus exceeds its context budget");
  input.log("native_loop: primary gathered no evidence before transport failure; running fallback-lane investigation");
  // #1515: the fallback loop is recovery class — the adapter reads
  // TOOL_HARNESS_TIER itself, so the binding below steers both the tier's
  // lane resolution and the governor priority.
  const savedTier = input.env.TOOL_HARNESS_TIER;
  input.env.TOOL_HARNESS_TIER = "fallback";
  try {
    // #1598 (review): bind the ALREADY-resolved fallback lane (resolved at
    // the top of this run, before any route rebind mutated the base AI_*
    // keys). Re-resolving from env here would hand an inherited fallback
    // lane the primary-override endpoint/key/format while
    // callTier('fallback', ...) still dials the original resolved lane.
    await runToolHarnessPhase(input.ws, input.env, input.workspace, input.log, input.signal, input.ghApi, wallClockRemainingSec, input.profiles.fallback, input.toolIo);
  } catch (cause) {
    // #1094: a thrown message can quote a configured credential back — mask
    // like every other diagnostics line in this stage.
    input.errorLog(`fallback tool harness failed: ${maskKnownSecrets(cause instanceof Error ? cause.message : String(cause), configuredKnownSecrets(input.env, input.profiles))}`);
    // The synthetic keeps the degraded fail-closed shape regardless of the
    // thrown cause (the cause distinction rides the log line above); a
    // degraded fallback artifact preserves the #978 no-evidence eligibility.
    input.ws.write("tool-harness.fallback.json", '{"tier":"fallback","mode":"native_loop","error":"execution failed","native_loop_degraded":"request-error","stop_reason":"request-error","rounds":0,"planned_request_count":0,"executed_request_count":0,"successful_request_count":0,"refused_request_count":0,"deduplicated_request_count":0,"tool_results":[]}\n');
  } finally {
    if (savedTier === undefined) delete input.env.TOOL_HARNESS_TIER;
    else input.env.TOOL_HARNESS_TIER = savedTier;
  }
  return true;
}

/** `on-model-failure: notice`: the notice verdict is already final JSON, so
 * it is parsed as the content of a provider reply (the same validation and
 * artifact normalization a model answer gets), never as the reply itself.
 * Preconditions pinned: `aiOutputJson` is built entirely from static local
 * literals (src/prompt/failure.ts) — never provider-influenced text — which
 * is why this call passes no known-secret list and the #1094 content gate is
 * correctly inert here. If the notice content ever interpolates
 * provider-influenced text, this call must gain the configured known-secret
 * list so the gate covers it. */
function noticeResult(
  ws: RunWorkspace,
  outcome: { aiOutputJson: string; analysisEngine: string },
): { artifact: Record<string, unknown>; analysisEngine: string; fromPrimary: false; fromFallback: false; nativeLoopVerdict: false; fallbackNativeLoopRan: false } {
  const parsed = parseVerdictResponse({ choices: [{ message: { content: outcome.aiOutputJson } }] });
  const artifact = reviewArtifactFromParsed(parsed) as unknown as Record<string, unknown>;
  ws.write("ai-output.json", Buffer.from(`${pyJsonDumps(artifact)}\n`, "utf8"));
  return { artifact, analysisEngine: outcome.analysisEngine, fromPrimary: false, fromFallback: false, nativeLoopVerdict: false, fallbackNativeLoopRan: false };
}

interface SmartReviewInput extends ReviewCallInput {
  budgets: ReturnType<typeof resolveTierBudgets>;
  generatedPaths: ReadonlySet<string>;
  standards: { resolved: string | null; content: Uint8Array | null; changedInPr?: boolean };
  runDir: string;
  /** The checkout the tool executors read (never the artifact run dir). */
  workspace: string;
  /** #1210: the run's configured forge read capability for the smart tier's
   * native loop (same adapter the primary tier binds). */
  ghApi?: HarnessDeps["ghApi"];
}

/** review.sh `run_smart_review`: the escalated smart review with its own
 * tool harness (native_loop), corpus build, and failure mapping. */
async function runSmartReview(input: SmartReviewInput): Promise<{ ok: boolean }> {
  const { env, ws, profiles, log, errorLog } = input;
  for (const name of ["ai-response.smart.json", "tool-harness.smart.md", "tool-harness.smart.json", "review-corpus.smart.truncated.md"]) ws.remove(name);

  const toolMode = (env.TOOL_MODE ?? "off").toLowerCase();
  const forkFlag = env.IS_FORK_PR ?? "false";
  if (toolMode === "native_loop") {
    const forkGate = gateForkForForks(env, forkFlag);
    if (forkGate !== null) {
      ws.write("tool-harness.smart.md", "Smart tool harness skipped for a cross-repository pull request.\n");
      log("Smart tool harness skipped for a cross-repository pull request.");
    } else {
      // Build the smart-tier corpus BEFORE the harness: the native loop
      // plans its investigation from review-corpus.smart.truncated.md
      // (#969 — the primary flow builds its corpus before the harness too).
      const prebuild = assembleCorpus(ws, input.env as StageEnv, input.budgets, "smart", "smart", input.generatedPaths, input.standards);
      if (prebuild.overBudget) errorLog("ERROR: assembled smart corpus exceeds its context budget");
      // The tier-smart harness reads its endpoint from the SMART_* env keys
      // (tier-keyed, unlike the AI_* transport the loop uses at tier
      // primary); bind the resolved smart profile for the harness phase.
      const smartEnvKeys = ["SMART_BASE_URL", "SMART_MODEL", "SMART_API_FORMAT", "SMART_API_KEY", "SMART_REASONING_EFFORT"] as const;
      const savedSmartEnv = smartEnvKeys.map((key) => [key, env[key]] as const);
      env.SMART_BASE_URL = profiles.smart.baseUrl;
      env.SMART_MODEL = profiles.smart.model;
      env.SMART_API_FORMAT = profiles.smart.apiFormat;
      env.SMART_API_KEY = profiles.smart.apiKey;
      // #998: bind the smart lane's resolved effort beside its transport keys
      // so the harness's loop rounds, summarizer turn, and closing verdict
      // turn all send the smart effort rather than the base one.
      env.SMART_REASONING_EFFORT = profiles.smart.reasoningEffort;
      env.TOOL_HARNESS_TIER = "smart";
      try {
        await runToolHarnessPhase(ws, env, input.workspace, log, input.signal, input.ghApi);
      } catch (cause) {
        errorLog(`smart tool harness failed: ${cause instanceof Error ? cause.message : String(cause)}`);
      } finally {
        for (const [key, value] of savedSmartEnv) {
          if (value === undefined) delete env[key];
          else env[key] = value;
        }
      }
      const smartHarness = safeJson(ws.read("tool-harness.smart.json")) ?? {};
      const terminalFailure = terminalProviderReason(smartHarness.terminal_provider_failure);
      if (terminalFailure !== null) {
        errorLog(`smart native_loop encountered terminal provider failure (${terminalFailure}); skipping the standard smart verdict`);
        return { ok: false };
      }
      const status = String(smartHarness.stop_reason ?? smartHarness.native_loop_degraded ?? "");
      const produced = smartHarness.native_loop_verdict_produced === true;
      const failureReason = String(smartHarness.native_loop_verdict_reason ?? "");
      const responseBytes = ws.read("ai-response.smart.json");
      if (status !== "request-error" && status !== "wall-clock-exceeded" && produced && responseBytes !== null && responseBytes.length > 0) {
        try {
          // #1037: the same masking as the writing lane, so a value the
          // writing lane masked in this artifact cannot reappear in the
          // messages thrown from this re-parse.
          const parsed = parseVerdictResponse(JSON.parse(Buffer.from(responseBytes).toString("utf8")), configuredKnownSecrets(env, profiles));
          const artifact = reviewArtifactFromParsed(parsed) as unknown as Record<string, unknown>;
          ws.write("ai-output.json", Buffer.from(`${pyJsonDumps(artifact)}\n`, "utf8"));
          log("Smart tool harness produced a verdict");
          return { ok: true };
        } catch (cause) {
          errorLog(`smart native_loop verdict did not parse: ${cause instanceof Error ? cause.message : "unknown"}`);
        }
      }
      if (status === "request-error" || status === "wall-clock-exceeded" || failureReason === "tool-error" || failureReason === "deadline") {
        return { ok: false };
      }
    }
  }

  // Rebuild the smart-tier corpus with the harness's tool evidence included
  // (slot smart → dedicated artifact names) and call the smart tier.
  const build = assembleCorpus(ws, input.env as StageEnv, input.budgets, "smart", "smart", input.generatedPaths, input.standards);
  if (build.overBudget) errorLog("ERROR: assembled smart corpus exceeds its context budget");
  const smartProfile = tierProfileFrom(profiles, "smart", env);
  const call = await callTier("smart", smartProfile, input, "review-corpus.smart.truncated.md", "ai-request.smart.json", "ai-response.smart.json");
  return { ok: call.ok };
}

// ---------------------------------------------------------------------------

/** #1750 (operator correction): engine-side derivation of the PR's own
 * CONTRACT issue references consumed by the umbrella-parent scope-out veto.
 * A thin delegation to the recognized-relationship grammar linked-issue
 * intake itself uses (`prContractIssueRefIdentities`): closing keywords,
 * `Implements`/`Part of`/`Addresses` and the title `(#N)` convention count;
 * plain `Refs`/`Ref` context links, incidental bare `#N` prose mentions and
 * forge issue URLs do NOT — discussing or merely referencing a child is not
 * implementing it. Exported so the wiring is pinned by tests: reverting the
 * call site to a different grammar fails them. */
export function tracePrIssueRefs(title: string, body: string, repo: string): string[] {
  return prContractIssueRefIdentities(title, body, repo);
}
