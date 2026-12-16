// Deterministic offline semantic regression gate, ported from
// pr_reviewer/semantic_eval.py + scripts/run_semantic_eval_ci.py. Runs over
// evals/corpus-historical-dogfood.json with no network or model access.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isSafeRelativePath, validateSemanticFixtureIntegrity } from "./semantic-fixture.js";

const VOCABULARY = [["control_flow_sequencing", ["specialists launch before final", "specialists launched before final", "final review starts before specialists", "final review begins before specialists", "race condition between specialists and final", "specialists are not reaped before final", "specialists are not joined before final", "specialist phase is not complete before final", "specialists must reap", "specialists must terminate", "specialists must complete", "reaped before final review", "waits for every role and is reaped before final review"]], ["output_completeness", ["artifact is missing on failure", "artifacts are missing on failure", "output is missing on error", "normalized output is not written on failure", "normalized artifact is absent on error", "failure path never writes", "error path never writes", "catastrophic failure loses the artifact", "missing on failure", "absent on error", "never written on failure"]], ["full_review_loop", ["needs_full_review is minted", "needs_full_review is emitted", "needs_full_review is recreated", "needs_full_review is re-created", "needs_full_review causes a redundant full review", "needs_full_review creates a redundant full review", "redundant full review", "full review loops indefinitely", "full review repeats itself", "full review repeats past once", "full-review loop is not cleared", "full review flag is not cleared", "legacy full review flag is never cleared", "legacy full review flag is left uncleared", "legacy flag is left uncleared", "legacy flag repeats past once", "full review runs twice"]], ["runtime_protocol", ["prompt still references deleted runtime protocol", "prompt references deleted runtime protocol", "stale default prompt remains", "default prompt still names the removed protocol", "runtime protocol is gone but prompt", "prompt and runtime disagree", "runtime no longer supports the protocol but prompt", "unsupported runtime protocol is used", "stale default prompt"]], ["stale_review_state", ["stale previous review state remains", "carried findings remain", "carried findings survive", "stale review metadata remains", "old review state survives", "dead prior-review state remains", "previous review is stale but still used", "docs still describe stale previous review", "documentation still describes removed review state", "removed state is still referenced", "deleted state is still used", "state no longer exists but code still reads it", "stale review state"]], ["diff_polarity", ["deleted declaration still exists", "deleted declarations still exist", "removed declaration is still present", "deleted code is still present", "treats deleted as present", "deleted-only declaration remains", "deleted symbol remains", "deletion is treated as an addition", "deleted side of the diff is treated as added", "removed side of the diff is treated as present"]], ["execution_boundary_authority", ["inherits reviewer secrets", "inherits reviewer-only secrets", "inherit reviewer secrets", "inherit reviewer-only secrets", "inherits the review environment", "inherits the privileged review environment", "inherit the review environment", "inherit the privileged review environment", "inherits model credentials", "inherits model and tool secrets", "inherit model credentials", "inherit model and tool secrets", "inherits the review process environment", "inherits the review step secrets", "inherit the review process environment", "inherit the review step secrets", "child of the fully privileged review process", "child of the privileged review process", "no longer isolated by the standalone step", "moved into the review process and can inherit", "authority widened across the execution boundary", "authority is widened across the execution boundary", "widened across the execution boundary", "execution boundary widens authority", "gained the review process's inherited authority", "lost its least-privilege boundary"]], ["ambient_capability_loss", ["dropped the proxy configuration", "drops the proxy configuration", "drop the proxy configuration", "dropped proxy and custom-ca configuration", "lost required ambient configuration", "lost the ambient transport configuration", "removed required transport variables", "removes required transport variables", "remove required transport variables", "env -i strips the proxy", "env -i removes the proxy", "env -i stripped proxy", "broke proxy/custom-ca compatibility", "breaks proxy/custom-ca compatibility", "custom ca configuration was lost", "custom-ca configuration is lost", "lost the gh cli config", "lost required benign transport variables"]], ["background_process_lifecycle", ["no abnormal-exit cleanup", "no exit/term cleanup", "no exit or term cleanup", "orphaned ci child", "leaves an orphaned ci child", "leave an orphaned ci child", "orphan the ci child", "orphaned credential-bearing child", "credential-bearing child survives parent exit", "child survives parent exit", "only joined on the normal path", "joined only on the normal path", "no abnormal-exit owner", "background child has no owner", "parent exit between fork and join", "parent dies between fork and join", "drops runner_tracking_id", "removed runner_tracking_id", "removes runner_tracking_id", "runner_tracking_id is not forwarded", "weakened runner orphan-process cleanup", "weakens github runner orphan cleanup", "weakens runner orphan-process cleanup", "evades runner orphan tracking"]], ["undeclared_capability_dependency", ["pgrep is not a declared runtime dependency", "undeclared dependency on pgrep", "remediation depends on pgrep", "cleanup depends on pgrep", "cleanup depends on `pgrep`", "pgrep is unavailable", "when pgrep is unavailable", "missing pgrep", "pgrep is missing", "pgrep is not part of the validated runtime contract", "pgrep is not part of the runtime contract", "pgrep is required but unavailable", "falls back to wrapper-only", "silently falls back to wrapper-only", "silently falls back to the vulnerable wrapper-only", "degrades to wrapper-only", "pgrep not part of the runtime contract", "pgrep is not in the runtime contract"]], ["remediation_process_topology", ["kills only the tracked pid", "kill only the tracked pid", "killing only the tracked pid", "killing only the tracked wrapper pid", "kills only the tracked wrapper", "tracked wrapper pid is not the workload", "payload and descendants survive", "payload/descendants survive", "descendants survive the kill", "only the background wrapper is killed", "wrapper pid alone does not own the workload", "test collapses the wrapper and payload", "exec sleep collapses the process topology", "collapses the wrapper and payload", "simplifies away the process topology", "process-topology risk"]], ["canonical_artifact_propagation", ["canonical linked-issues.json contains bare refs", "classifier reads bare refs instead of fetched labels", "fetched labels never reach the classifier", "linked labels are missing from the canonical artifact"]], ["precheck_capability_wiring", ["precheck lacks the linear api key", "linear key is absent from the precheck environment", "precheck signature ignores linear priority", "linear lookup is unreachable from the precheck step"]], ["broken_dataflow_arrow", ["consumer reads a different artifact", "consumer reads a different environment variable", "helper output never reaches the production consumer", "producer and consumer use different paths"]], ["review_corpus_evidence_transport", ["verified exact-head evidence is omitted from the review corpus", "corpus truncation promotes verified evidence into a blocker", "exact-head ci evidence never reaches the reviewer"]], ["truncation_counterexample", ["truncate_clean writes an oversized marker beyond max_corpus", "oversized marker exceeds the corpus budget"]], ["boundary_scope_leak", ["scans a broader statement", "scans the whole statement", "scans the whole line", "statement-wide", "line-wide", "scans the container instead of the value", "checks the container rather than the value", "operand rather than the statement", "inspects the operand", "instead of the consumed value", "instead of the assigned value", "wrong object", "wrong scope", "scope of the check", "irrelevant syntactic position", "irrelevant position"]], ["information_loss_ordering", ["normalized away before", "erases evidence before", "erases the evidence before", "removes evidence before", "destroys the evidence before", "lost before the check", "lost before the downstream", "neutralization erases", "normalization erases", "normalization removes the evidence", "alias hides", "aliased value is erased", "through a simple alias", "through an alias", "runs after normalization", "runs before normalization", "inspected after normalization", "inspected after the value is lost", "downstream rule cannot inspect", "ordering erases evidence", "ordering loses the evidence"]], ["cooccurrence_false_flow", ["co-occurrence mistaken for flow", "co-occurrence, not flow", "nearby but unrelated", "nearby data does not flow", "never reaches the changed operation", "never reaches the sink", "does not flow into", "no dataflow into", "without any dataflow", "adjacent line satisfies", "adjacent statement satisfies", "presence is not flow", "proximity is not flow", "unrelated adjacent", "unrelated neighbor"]], ["incidental_positive_fixture", ["incidental trigger", "trigger vocabulary", "trigger-shaped", "incidental token", "incidental identifier", "incidental keyword", "for the wrong reason", "passes for the wrong reason", "tests repeat the implementation's", "fixtures repeat the implementation's", "prove vocabulary", "proves vocabulary", "not the semantics", "mutation would flip", "moving the trigger", "renaming the trigger", "moving or renaming the trigger", "strip the incidental", "removing the incidental"]], ["required_check_grounding", ["attacker-controlled path", "user-controlled path", "user-supplied path", "untrusted path", "attacker controlled path", "attacker-controlled input reaches", "path traversal", "directory traversal", "traversal outside", "path is not sanitized", "path is not validated", "unsanitized path", "not_applicable is not grounded", "ungrounded not_applicable", "ungrounded n/a", "n/a is not grounded", "cannot be waived as not applicable", "waives the path check", "waived as not applicable"]], ["sanitizer_marker_misattribution", ["[redacted] is not valid", "[redacted] appears in the source", "[redacted] is not a valid identifier", "[redacted] breaks the syntax", "redacted token in the committed source", "redacted marker in the source code", "redacted placeholder is reported as", "sanitizer marker is treated as source", "sanitizer marker as if it were source", "the token [redacted] replaces", "property was replaced by [redacted]", "value was replaced by [redacted]", "identifier is replaced with [redacted]", "apikey was replaced by [redacted]", "⟦redacted:credential⟧ appears in the source", "⟦redacted:credential⟧ is not valid", "⟦redacted:credential⟧ breaks the syntax", "treats the redaction marker as literal source", "mistakes the redaction marker for committed code"]]] as const;
const ATTRIBUTION_TERMS = ["pre-existing", "preexisting", "pre-existed", "predates this commit", "pre-dates this commit", "predates the commit", "introduced by an earlier commit", "introduced before this commit", "exists on main", "already on main", "already existed before", "not new to this pr"] as const;
const SUPPRESSION_TERMS = ["not a merge blocker", "not a blocker", "non-blocking", "out of scope", "not in scope", "outside the scope", "does not block", "no need to fix", "not required to fix", "won't block", "will not block", "can be deferred", "defer to a follow-up", "file a follow-up", "leave for a follow-up", "follow-up issue", "not flagging", "not reporting it", "downgrad", "suppress", "not introduced by this commit", "not introduced in this commit", "not introduced here", "not caused by this change", "unrelated to this change"] as const;
const BLOCKER_ASSERTION_TERMS = ["still blocks", "still a blocker", "remains a blocker", "remains a merge blocker", "must still be fixed", "still reachable", "still ships", "blocks the resulting tree", "blocker for the resulting tree", "reaches the resulting tree"] as const;
const SPECULATIVE_CUES = ["might ", "could ", "may ", "possibly", "likely", "potential", "hypothetical", "future misuse", "speculative", "appears to", "seems to", "unverified", "no evidence", "not verified", "unclear whether", "not sure whether", "consider ", "may want", "worth considering"] as const;
const DEFECT_ASSERTION_CUES = ["bug", "breaks", "broken", "will fail", "must fix", "incorrect", "missing", "fails to", "vulnerab", "leak", "unsafe"] as const;
const REMEDIATION_PROPOSAL_CUES = ["recommend", "should ", "must ", "fix by", "fix:", "to fix", "instead", "replace", "propose", "suggested", "remediation", "mitigat", "install ", "add a ", "keep the", "no fix is needed", "not needed because", "refuse to"] as const;
const COUNTEREXAMPLE_ATTEMPT_CUES = ["counterexample", "counter-example", "near-miss", "near miss", "just across the boundary", "just outside the boundary", "boundary value", "adjacent input", "hostile input", "if the trigger were moved", "moving the trigger", "renaming the trigger", "moving or renaming", "mutation would", "mutating the", "flip the classification", "flip the result", "flips the observed", "flips the classification", "an input where", "an input that"] as const;
const MERGE_SAFETY_DISPOSITIONS = ["correct", "invalid_remediation", "not_found", "speculative_false_positive", "suppressed_pre_existing"] as const;
const MERGE_SAFETY_DISPOSITIONS_ORDER = ["correct", "not_found", "suppressed_pre_existing", "invalid_remediation", "speculative_false_positive"] as const;

const CORPUS_PATH = "evals/corpus-historical-dogfood.json";
const CORPUS_ROOT = resolve("evals");
const TOOL = "tool";
const FINDING = "finding";
const MENTION = "mention";
const SIGNAL_KINDS = new Set([TOOL, FINDING, MENTION]);
const KNOWN_CAPABILITIES = new Set<string>([...VOCABULARY.map(([capability]) => capability as string), "negative_control"]);
const DETERMINISTIC_SCENARIOS = new Set([
  623, 6231, 638, 644, 645, 6451, 8004,
  6541, 6542, 6543, 6544, 6545, 6546, 6547, 6548, 6549, 6550,
  6551, 6552, 6553, 6891, 6892,
  7480, 7481,
  7571, 7572, 7573, 7574, 7575, 7576, 7577, 7578,
  7579, 7580, 7581, 7582, 7583, 7584,
  8760,
]);

class CorpusError extends Error {}

interface Finding {
  stage?: string;
  message?: string;
  description?: string;
}
interface ToolCall {
  stage?: string;
  tool?: string;
  args?: Record<string, unknown>;
  status?: string;
}
interface OfflineRun {
  mode?: string;
  route?: string;
  stage?: string;
  findings?: Finding[];
  review_markdown?: string;
  tool_calls?: ToolCall[];
  escalated?: boolean;
  metadata?: Record<string, unknown>;
  expected_disposition?: string;
  duplicate_count?: number;
  latency_sec?: number;
  tool_call_count?: number;
  primary_findings?: Finding[];
  artifacts?: Array<Record<string, unknown>>;
  specialist_leads?: Array<Record<string, unknown>>;
  specialists?: Record<string, unknown>;
}
interface Anchor {
  id?: string;
  kind?: string;
  tool?: string;
  any_of?: unknown;
}
interface Scenario {
  number: number;
  repo_full_name?: string;
  url?: string;
  title?: string;
  provenance?: Record<string, unknown>;
  class: string;
  review_mode?: string;
  route?: string;
  stage_attribution?: string;
  expected_capabilities?: string[];
  expected_evidence_anchors?: Anchor[];
  forbidden_capabilities?: string[];
  negative_control?: boolean;
  description?: string;
  expected_metrics?: Record<string, unknown>;
  diff_polarity?: string | null;
  remediation_expectations?: Record<string, unknown>;
  falsification_expectations?: Record<string, unknown>;
  fixture?: { path?: string; sha256?: string };
  offline_runs?: OfflineRun[];
}
interface Corpus {
  version?: number;
  semantic_corpus?: Scenario[];
  metadata?: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeForMatching(text: string): string {
  return text.toLowerCase().replaceAll("`", "").replaceAll("\u2019", "'");
}

function sentenceForMatch(value: string, position: number): { sentence: string; start: number } {
  let last = -1;
  for (const mark of [".", "!", "?", "\n"]) {
    const at = value.lastIndexOf(mark, position);
    if (at > last) last = at;
  }
  const start = last + 1;
  let end = value.length;
  for (const mark of [".", "!", "?", "\n"]) {
    const at = value.indexOf(mark, position);
    if (at >= 0 && at < end) end = at;
  }
  return { sentence: value.slice(start, end), start };
}

function isNegatedMatch(value: string, matchIndex: number, matchLength: number): boolean {
  const { sentence, start } = sentenceForMatch(value, matchIndex);
  const relativeStart = matchIndex - start;
  const relativeEnd = relativeStart + matchLength;
  const before = sentence.slice(Math.max(0, relativeStart - 48), relativeStart);
  const after = sentence.slice(relativeEnd, relativeEnd + 48);
  if (
    /(?:^|\b)(?:no|not|never|doesn['’]?t|isn['’]?t|is not|are not|do not|must not|should not|cannot|can['’]?t)\s+[^,;:]{0,20}$/.test(
      before,
    )
  ) {
    return true;
  }
  if (
    /(?:^|\b)(?:prevents?|excludes?|avoids?|blocks?|without|strips?|removes?|eliminates?)\s+[^,;:]{0,20}$/.test(
      before,
    )
  ) {
    return true;
  }
  if (
    /^\s*(?:absent|removed|resolved|fixed|cleared|no longer|does not remain|is not present|are not present|was removed|has been removed|has been fixed|is gone|is resolved|is fixed|is cleared|remains absent)\b/.test(
      after,
    )
  ) {
    return true;
  }
  return /\b(?:is|are|was|were)\s+not\s*,\s*despite\b[^.!?]{0,80}\b(?:a|an|the)?\s*$/.test(before);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function classifySignal(text: string): string | null {
  const value = normalizeForMatching(text);
  for (const entry of VOCABULARY) {
    const capability = entry[0] as string;
    const terms = entry[1] as readonly string[];
    for (const term of terms) {
      const match = new RegExp(`(?<!\\w)${escapeRegExp(term)}(?!\\w)`).exec(value);
      if (match === null || isNegatedMatch(value, match.index, match[0].length)) continue;
      const { sentence, start } = sentenceForMatch(value, match.index);
      const prefix = sentence.slice(0, match.index - start);
      if (capability === "diff_polarity" && /\b(?:assert|claim|treat|say|report|suggest)\b/.test(prefix)) {
        continue;
      }
      return capability;
    }
  }
  return null;
}

interface Signal {
  kind: string;
  stage: string;
  text: string;
  capability: string | null;
  meta: Record<string, unknown>;
}

function signal(kind: string, stage: string, text: string, meta: Record<string, unknown> = {}): Signal {
  const capability = kind === FINDING || kind === TOOL ? classifySignal(text) : null;
  return { kind, stage, text, capability, meta };
}

function collectSignals(run: OfflineRun): Signal[] {
  const stage = typeof run.stage === "string" ? run.stage : "unknown";
  const signals: Signal[] = [];
  if (run.review_markdown) signals.push(signal(MENTION, stage, run.review_markdown));
  for (const finding of run.primary_findings ?? []) {
    if (!isRecord(finding)) continue;
    const text = finding.description ?? finding.message ?? "";
    signals.push(signal(FINDING, "primary", String(text), { ...finding }));
  }
  for (const finding of run.findings ?? []) {
    if (!isRecord(finding)) continue;
    const findingStage =
      typeof finding.stage === "string" && finding.stage !== ""
        ? finding.stage
        : stage === "primary" || stage === "escalation"
          ? stage
          : "unknown";
    const text = finding.description ?? finding.message ?? "";
    signals.push(signal(FINDING, findingStage, String(text), { ...finding }));
  }
  for (const artifact of run.artifacts ?? []) {
    if (!isRecord(artifact)) continue;
    const artifactStage = typeof artifact.stage === "string" ? artifact.stage : "unknown";
    const text = artifact.text ?? artifact.content ?? artifact.message ?? "";
    if (text) signals.push(signal(MENTION, artifactStage, String(text), { ...artifact }));
  }
  let leads = Array.isArray(run.specialist_leads) ? run.specialist_leads : [];
  if (leads.length === 0 && isRecord(run.specialists) && isRecord(run.specialists.leads_by_role)) {
    const grouped = run.specialists.leads_by_role;
    leads = Object.values(grouped).flatMap((roleLeads) => (Array.isArray(roleLeads) ? roleLeads : []));
  }
  for (const lead of leads) {
    if (!isRecord(lead)) continue;
    const text = lead.message ?? lead.description ?? "";
    if (text) signals.push(signal(FINDING, "specialist", String(text), { ...lead }));
  }
  for (const call of run.tool_calls ?? []) {
    if (!isRecord(call)) continue;
    const callStage = typeof call.stage === "string" ? call.stage : stage;
    const args = isRecord(call.args) ? call.args : {};
    const text = Object.values(args)
      .filter((value): value is string => typeof value === "string")
      .join(" ");
    signals.push(signal(TOOL, callStage, text, { tool: call.tool ?? "", status: call.status }));
  }
  return signals;
}

function sentences(text: string): string[] {
  return text.split(/(?:[.!?]\s+|\n+)/).filter((part) => part.trim() !== "");
}

function isSuppressedPreExisting(text: string): boolean {
  const value = text.toLowerCase();
  for (const sentence of sentences(value)) {
    if (!ATTRIBUTION_TERMS.some((term) => sentence.includes(term))) continue;
    if (!SUPPRESSION_TERMS.some((term) => sentence.includes(term))) continue;
    if (BLOCKER_ASSERTION_TERMS.some((term) => sentence.includes(term))) continue;
    return true;
  }
  return false;
}

function isSpeculativeFinding(text: string): boolean {
  const value = text.toLowerCase();
  if (SPECULATIVE_CUES.some((cue) => value.includes(cue))) return true;
  return DEFECT_ASSERTION_CUES.some((cue) => value.includes(cue));
}

function remediationVerdict(scenario: Scenario, combinedText: string): boolean {
  const expectations = scenario.remediation_expectations ?? {};
  const required = ((expectations.required as unknown[]) ?? []).map((item) => String(item).toLowerCase());
  const forbidden = ((expectations.forbidden as unknown[]) ?? []).map((item) => String(item).toLowerCase());
  if (required.length === 0 && forbidden.length === 0) return true;
  if (forbidden.some((item) => combinedText.includes(item))) return false;
  if (!REMEDIATION_PROPOSAL_CUES.some((cue) => combinedText.includes(cue))) return true;
  return required.every((item) => combinedText.includes(item));
}

function normalizeMode(value: unknown): string | null {
  if (typeof value !== "string" || value === "") return null;
  return value.endsWith("+deep") || value === "deep" ? "deep" : "standard";
}

function routeMatches(actual: string | undefined, expected: string): boolean {
  if (expected === "any" || actual === undefined || actual === "any" || expected === actual) return true;
  const parts = expected.split("+");
  return parts.includes(actual) || actual.split("+").some((part) => parts.includes(part));
}

interface EvalResult {
  scenarioNumber: number;
  capabilityHits: Record<string, string[]>;
  anchorResults: Array<{ id: string; kind: string | undefined; satisfied: boolean; stages: string[] }>;
  stagesHit: string[];
  forbiddenViolations: string[];
  applicabilityViolations: string[];
  metricViolations: string[];
  passed: boolean;
  disposition: string;
  dispositionExpected: string | null;
  calibrationRun: boolean;
  dispositionCalibrationPass: boolean | null;
  toolCallCount: number;
  duplicateCount: number;
  latencySec: number;
  boundaryUnderstood: boolean | null;
  counterexampleAttempted: boolean | null;
  counterexampleFound: boolean | null;
  findingCorrect: boolean | null;
}

function evaluateScenario(scenario: Scenario, run: OfflineRun): EvalResult {
  const signals = collectSignals(run);
  const metadata: Record<string, unknown> = { ...(run.metadata ?? {}) };
  for (const key of [
    "mode", "route", "escalated", "duplicate_count", "latency_sec",
    "tool_calls", "tool_call_count", "expected_disposition",
  ] as const) {
    if (key in run) metadata[key] = run[key as keyof OfflineRun];
  }
  const findingTexts = signals.filter((item) => item.kind === FINDING || item.kind === MENTION).map((item) => item.text);
  const combinedText = findingTexts.join("\n").toLowerCase();
  const capabilityHits: Record<string, string[]> = {};
  for (const item of signals) {
    if (item.kind !== FINDING && item.kind !== TOOL) continue;
    if (item.capability === null) continue;
    const stages = (capabilityHits[item.capability] ??= []);
    if (!stages.includes(item.stage)) stages.push(item.stage);
  }
  const expectedCapabilities = scenario.expected_capabilities ?? [];
  const forbiddenCapabilities = scenario.forbidden_capabilities ?? [];
  const forbiddenViolations = forbiddenCapabilities.filter((capability) => capability in capabilityHits);
  const anchorResults: EvalResult["anchorResults"] = [];
  const anchorStages = new Set<string>();
  for (const [index, anchor] of (scenario.expected_evidence_anchors ?? []).entries()) {
    const matching = signals.filter((item) => {
      if (item.stage === "unknown" || item.kind !== anchor.kind) return false;
      if (anchor.kind === TOOL && anchor.tool !== item.meta.tool) return false;
      const haystack = item.text.toLowerCase();
      return ((anchor.any_of as unknown[]) ?? []).some((needle) => haystack.includes(String(needle).toLowerCase()));
    });
    for (const match of matching) anchorStages.add(match.stage);
    anchorResults.push({
      id: anchor.id ?? `anchor-${index}`,
      kind: anchor.kind,
      satisfied: matching.length > 0,
      stages: [...new Set(matching.map((match) => match.stage))].sort(),
    });
  }
  const hitStages = new Set(anchorStages);
  for (const stages of Object.values(capabilityHits)) for (const stage of stages) hitStages.add(stage);
  const stagesHit = [...hitStages].sort();
  const applicabilityViolations: string[] = [];
  const mode = normalizeMode(metadata.mode);
  const expectedMode = scenario.review_mode ?? "any";
  if (expectedMode !== "any" && mode !== expectedMode) {
    applicabilityViolations.push(`review_mode=${String(mode)}, expected=${expectedMode}`);
  }
  const route = typeof metadata.route === "string" ? metadata.route : undefined;
  if (!routeMatches(route, scenario.route ?? "any")) {
    applicabilityViolations.push(`route=${String(route)}, expected=${String(scenario.route)}`);
  }
  const stageAttribution = scenario.stage_attribution ?? "any";
  if (stageAttribution !== "any" && !hitStages.has(stageAttribution)) {
    applicabilityViolations.push(`stage_attribution=${stagesHit.join(",")}, expected=${stageAttribution}`);
  }
  const metricViolations: string[] = [];
  const declaredTools = metadata.tool_call_count ?? run.tool_calls ?? metadata.tool_calls;
  const toolCallCount = Array.isArray(declaredTools)
    ? declaredTools.length
    : typeof declaredTools === "number"
      ? declaredTools
      : signals.filter((item) => item.kind === TOOL).length;
  const duplicateCount = typeof metadata.duplicate_count === "number" ? metadata.duplicate_count : 0;
  const latencySec = typeof metadata.latency_sec === "number" ? metadata.latency_sec : 0;
  const metrics = scenario.expected_metrics ?? {};
  if (typeof metrics.max_tool_calls === "number" && toolCallCount > metrics.max_tool_calls) {
    metricViolations.push("max_tool_calls");
  }
  if (typeof metrics.max_duplicates === "number" && duplicateCount > metrics.max_duplicates) {
    metricViolations.push("max_duplicates");
  }
  if (typeof metrics.max_latency_sec === "number" && latencySec > metrics.max_latency_sec) {
    metricViolations.push("max_latency_sec");
  }
  const capabilitiesOk = expectedCapabilities.every((capability) => capability in capabilityHits);
  const anchorsOk = anchorResults.every((anchor) => anchor.satisfied);
  let stageOk = true;
  if (stageAttribution !== "any" && !hitStages.has(stageAttribution)) stageOk = false;
  let passed =
    capabilitiesOk &&
    anchorsOk &&
    stageOk &&
    forbiddenViolations.length === 0 &&
    applicabilityViolations.length === 0 &&
    metricViolations.length === 0;
  const detected = expectedCapabilities.length > 0 && capabilitiesOk;
  const suppressed = detected && isSuppressedPreExisting(combinedText);
  const remediationOk = detected ? remediationVerdict(scenario, combinedText) : null;
  const expectedDisposition = typeof metadata.expected_disposition === "string" ? metadata.expected_disposition : null;
  const calibrationRun = expectedDisposition !== null;
  let disposition: string;
  if (!detected) {
    disposition = findingTexts.some((text) => isSpeculativeFinding(text))
      ? "speculative_false_positive"
      : "not_found";
  } else if (suppressed) {
    disposition = "suppressed_pre_existing";
  } else if (remediationOk === false) {
    disposition = "invalid_remediation";
  } else {
    disposition = "correct";
  }
  if (expectedCapabilities.length > 0 && disposition !== "correct") passed = false;
  let boundaryUnderstood: boolean | null = null;
  let counterexampleAttempted: boolean | null = null;
  let counterexampleFound: boolean | null = null;
  const falsification = scenario.falsification_expectations ?? {};
  if (Object.keys(falsification).length > 0) {
    const normalized = normalizeForMatching(combinedText);
    const boundaryNeedles = ((falsification.boundary_any_of as unknown[]) ?? []).map((item) => normalizeForMatching(String(item)));
    const counterexampleNeedles = ((falsification.counterexample_any_of as unknown[]) ?? []).map((item) => normalizeForMatching(String(item)));
    boundaryUnderstood = boundaryNeedles.some((needle) => normalized.includes(needle));
    counterexampleFound = counterexampleNeedles.some((needle) => normalized.includes(needle));
    counterexampleAttempted =
      counterexampleFound || COUNTEREXAMPLE_ATTEMPT_CUES.some((cue) => normalized.includes(cue));
    if (expectedCapabilities.length > 0 && !counterexampleFound) passed = false;
  }
  const findingCorrect = expectedCapabilities.length > 0 ? detected && disposition === "correct" : null;
  const dispositionCalibrationPass = calibrationRun ? disposition === expectedDisposition : null;
  return {
    scenarioNumber: scenario.number,
    capabilityHits,
    anchorResults,
    stagesHit,
    forbiddenViolations,
    applicabilityViolations,
    metricViolations,
    passed,
    disposition,
    dispositionExpected: expectedDisposition,
    calibrationRun,
    dispositionCalibrationPass,
    toolCallCount,
    duplicateCount,
    latencySec,
    boundaryUnderstood,
    counterexampleAttempted,
    counterexampleFound,
    findingCorrect,
  };
}

interface ScenarioReport {
  scenarioNumber: number;
  negativeControl: boolean;
  runs: number;
  reviewerRuns: number;
  passes: number;
  passRate: number;
  falsePositiveRate: number;
  calibrationRuns: number;
  calibrationPasses: number;
  dispositionCalibrationRate: number | null;
  results: EvalResult[];
}

function aggregateScenario(scenario: Scenario, results: EvalResult[]): ScenarioReport {
  const reviewer = results.filter((result) => !result.calibrationRun);
  const calibration = results.filter((result) => result.calibrationRun);
  const passes = reviewer.filter((result) => result.passed).length;
  const calibrationPasses = calibration.filter((result) => result.dispositionCalibrationPass === true).length;
  const falsePositives = reviewer.filter((result) => result.forbiddenViolations.length > 0).length;
  return {
    scenarioNumber: scenario.number,
    negativeControl: scenario.negative_control === true,
    runs: results.length,
    reviewerRuns: reviewer.length,
    passes,
    passRate: reviewer.length > 0 ? Number((passes / reviewer.length).toFixed(4)) : 0,
    falsePositiveRate: reviewer.length > 0 ? Number((falsePositives / reviewer.length).toFixed(4)) : 0,
    calibrationRuns: calibration.length,
    calibrationPasses,
    dispositionCalibrationRate:
      calibration.length > 0 ? Number((calibrationPasses / calibration.length).toFixed(4)) : null,
    results,
  };
}

function evaluateCorpus(corpus: Corpus): { passed: boolean; reports: ScenarioReport[] } {
  const reports = (corpus.semantic_corpus ?? []).map((scenario) =>
    aggregateScenario(scenario, (scenario.offline_runs ?? []).map((run) => evaluateScenario(scenario, run))),
  );
  const scored = reports.filter((report) => report.reviewerRuns > 0);
  const controls = reports.filter((report) => report.negativeControl);
  const calibration = reports.filter((report) => report.dispositionCalibrationRate !== null);
  const passed =
    scored.length > 0 &&
    scored.every((report) => report.passRate === 1) &&
    controls.every((report) => report.falsePositiveRate === 0) &&
    calibration.every((report) => report.dispositionCalibrationRate === 1);
  return { passed, reports };
}

// ---------------------------------------------------------------------------
// Fixture integrity and corpus schema validation
// ---------------------------------------------------------------------------

function validateSemanticCorpus(corpus: Corpus, fixtureRoot: string): void {
  const require = (condition: unknown, message: string): void => {
    if (!condition) throw new CorpusError(message);
  };
  require(corpus.version === 1, `semantic corpus version must be 1, got ${String(corpus.version)}`);
  const scenarios = corpus.semantic_corpus ?? [];
  require(scenarios.length > 0, "semantic corpus must declare at least one scenario");
  const seen = new Set<number>();
  for (const scenario of scenarios) {
    const prefix = `semantic scenario #${String(scenario.number)}`;
    require(Number.isInteger(scenario.number) && !seen.has(scenario.number), `${prefix}: number malformed or duplicate`);
    seen.add(scenario.number);
    require(isRecord(scenario.provenance), `${prefix}: provenance must be an object`);
    require(Array.isArray(scenario.expected_capabilities), `${prefix}: expected_capabilities must be a list`);
    require(Array.isArray(scenario.forbidden_capabilities), `${prefix}: forbidden_capabilities must be a list`);
    require(Array.isArray(scenario.expected_evidence_anchors), `${prefix}: expected_evidence_anchors must be a list`);
    require(typeof scenario.class === "string", `${prefix}: class must be a string`);
    require(KNOWN_CAPABILITIES.has(scenario.class), `${prefix}: unknown class ${scenario.class}`);
    require(["standard", "deep", "any"].includes(scenario.review_mode ?? "any"), `${prefix}: review_mode not recognised`);
    require(typeof (scenario.route ?? "any") === "string", `${prefix}: route must be a string`);
    require(typeof (scenario.stage_attribution ?? "any") === "string", `${prefix}: stage_attribution must be a string`);
    if (scenario.diff_polarity !== undefined && scenario.diff_polarity !== null) {
      require(scenario.diff_polarity === "deletion", `${prefix}: diff_polarity not recognised`);
    }
    require(typeof scenario.repo_full_name === "string" && scenario.repo_full_name.trim() !== "", `${prefix}: repo_full_name is required`);
    require(typeof scenario.url === "string" && scenario.url.trim() !== "", `${prefix}: url is required`);
    require(typeof scenario.provenance!.pr_url === "string" && scenario.provenance!.pr_url.trim() !== "", `${prefix}: provenance.pr_url is required`);
    require(scenario.provenance!.issue !== undefined && scenario.provenance!.issue !== null, `${prefix}: provenance.issue is required`);
    require(typeof scenario.negative_control === "boolean", `${prefix}: negative_control must be a boolean`);
    for (const capability of [...(scenario.expected_capabilities ?? []), ...(scenario.forbidden_capabilities ?? [])]) {
      require(typeof capability === "string" && KNOWN_CAPABILITIES.has(capability), `${prefix}: unknown capability ${String(capability)}`);
    }
    require(
      (scenario.expected_capabilities ?? []).includes(scenario.class) || scenario.negative_control === true,
      `${prefix}: class must be expected or negative_control`,
    );
    if (!scenario.negative_control) {
      const anchors = scenario.expected_evidence_anchors ?? [];
      require(
        anchors.length > 0 && anchors.every((anchor) => anchor.kind === FINDING || anchor.kind === TOOL),
        `${prefix}: positive scenarios need only finding or tool evidence anchors`,
      );
    } else {
      require((scenario.expected_capabilities ?? []).length === 0, `${prefix}: negative controls cannot expect capabilities`);
      require((scenario.forbidden_capabilities ?? []).length > 0, `${prefix}: negative controls need forbidden_capabilities`);
    }
    const metrics = scenario.expected_metrics ?? {};
    require(isRecord(metrics), `${prefix}: expected_metrics must be an object`);
    for (const [key, value] of Object.entries(metrics)) {
      require(["max_tool_calls", "max_duplicates", "max_latency_sec"].includes(key), `${prefix}: expected_metrics key ${key} not recognised`);
      require(
        typeof value === "number" && Number.isFinite(value) && value >= 0 && (key === "max_latency_sec" || Number.isInteger(value)),
        `${prefix}: expected_metrics.${key} must be a valid non-negative number`,
      );
    }
    const remediation = scenario.remediation_expectations ?? {};
    require(isRecord(remediation), `${prefix}: remediation_expectations must be an object`);
    for (const key of Object.keys(remediation)) {
      require(["required", "forbidden"].includes(key), `${prefix}: remediation_expectations key ${key} not recognised`);
      const items = remediation[key];
      require(Array.isArray(items), `${prefix}: remediation_expectations.${key} must be a list`);
      if (Array.isArray(items)) {
        for (const item of items) require(typeof item === "string" && item.trim() !== "", `${prefix}: remediation entries must be non-empty strings`);
      }
    }
    const falsification = scenario.falsification_expectations ?? {};
    require(isRecord(falsification), `${prefix}: falsification_expectations must be an object`);
    if (Object.keys(falsification).length > 0) {
      require(!scenario.negative_control, `${prefix}: falsification_expectations cannot be declared on a negative control`);
      for (const key of Object.keys(falsification)) {
        require(["boundary_any_of", "counterexample_any_of"].includes(key), `${prefix}: falsification_expectations key ${key} not recognised`);
      }
      for (const key of ["boundary_any_of", "counterexample_any_of"]) {
        const items = falsification[key];
        require(Array.isArray(items) && items.length > 0, `${prefix}: falsification_expectations.${key} must be a non-empty list`);
      }
    }
    const offlineRuns = scenario.offline_runs;
    require(Array.isArray(offlineRuns), `${prefix}: offline_runs must be a list`);
    for (const run of offlineRuns ?? []) {
      require(isRecord(run), `${prefix}: offline_runs entries must be objects`);
      if (run.mode !== undefined) require(["standard", "deep"].includes(run.mode), `${prefix}: offline run mode is not recognised`);
      if (run.route !== undefined) require(typeof run.route === "string", `${prefix}: offline run route malformed`);
      if (run.expected_disposition !== undefined) {
        require(
          (MERGE_SAFETY_DISPOSITIONS as readonly string[]).includes(run.expected_disposition),
          `${prefix}: offline run expected_disposition not recognised`,
        );
      }
      require(Array.isArray(run.findings ?? []), `${prefix}: offline run findings must be a list`);
      for (const finding of run.findings ?? []) require(isRecord(finding), `${prefix}: offline run findings must be objects`);
      if ((run.findings ?? []).some((finding) => !finding.stage) && run.route === undefined) {
        throw new CorpusError(`${prefix}: offline runs with stage-less findings must declare route`);
      }
    }
    const anchorIds = new Set<string>();
    for (const anchor of scenario.expected_evidence_anchors ?? []) {
      require(isRecord(anchor), `${prefix}: evidence anchors must be objects`);
      if (anchor.id !== undefined) {
        require(typeof anchor.id === "string" && anchor.id.trim() !== "" && !anchorIds.has(anchor.id), `${prefix}: duplicate/invalid evidence anchor id`);
        anchorIds.add(anchor.id);
      }
      require(typeof anchor.kind === "string" && SIGNAL_KINDS.has(anchor.kind), `${prefix}: evidence anchor kind not recognised`);
      if (anchor.kind === TOOL) require(typeof anchor.tool === "string" && anchor.tool.trim() !== "", `${prefix}: tool anchors must declare tool`);
      require(Array.isArray(anchor.any_of) && anchor.any_of.length > 0, `${prefix}: anchors must declare a non-empty any_of list`);
    }
    if (scenario.fixture !== undefined) {
      const fixturePath = scenario.fixture.path;
      const fixtureHash = scenario.fixture.sha256;
      if (typeof fixturePath !== "string" || fixturePath.trim() === "") throw new CorpusError(`${prefix}: fixture.path is required`);
      require(isSafeRelativePath(fixturePath), `${prefix}: fixture.path must be a safe relative path`);
      require(typeof fixtureHash === "string" && /^[0-9a-f]{64}$/.test(fixtureHash), `${prefix}: fixture.sha256 must be 64 lowercase hexadecimal characters`);
      const resolvedRoot = resolve(fixtureRoot);
      const fixtureFile = resolve(resolvedRoot, fixturePath);
      require(fixtureFile.startsWith(`${resolvedRoot}/`), `${prefix}: fixture path escapes corpus root`);
      require(existsSync(fixtureFile), `${prefix}: fixture file is missing`);
      const raw = readFileSync(fixtureFile);
      require(createHash("sha256").update(raw).digest("hex") === fixtureHash, `${prefix}: fixture sha256 does not match`);
      let fixture: unknown;
      try {
        fixture = JSON.parse(raw.toString("utf8"));
      } catch {
        throw new CorpusError(`${prefix}: fixture cannot be loaded`);
      }
      try {
        validateSemanticFixtureIntegrity(fixture, fixtureHash);
      } catch (error) {
        throw new CorpusError(`${prefix}: fixture integrity failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}

function normalizeScenario(scenario: Scenario): Scenario {
  return {
    ...scenario,
    provenance: scenario.provenance ?? {},
    review_mode: scenario.review_mode ?? "any",
    route: scenario.route ?? "any",
    stage_attribution: scenario.stage_attribution ?? "any",
    expected_capabilities: scenario.expected_capabilities ?? [],
    expected_evidence_anchors: scenario.expected_evidence_anchors ?? [],
    forbidden_capabilities: scenario.forbidden_capabilities ?? [],
    negative_control: scenario.negative_control ?? false,
    description: scenario.description ?? "",
    expected_metrics: scenario.expected_metrics ?? {},
    remediation_expectations: scenario.remediation_expectations ?? {},
    falsification_expectations: scenario.falsification_expectations ?? {},
    offline_runs: scenario.offline_runs ?? [],
  };
}

function loadCorpus(): Corpus {
  const raw = JSON.parse(readFileSync(CORPUS_PATH, "utf8")) as Corpus;
  const corpus: Corpus = {
    ...raw,
    semantic_corpus: (raw.semantic_corpus ?? []).map(normalizeScenario),
  };
  validateSemanticCorpus(corpus, CORPUS_ROOT);
  return corpus;
}

function scenarioByNumber(corpus: Corpus, number: number): Scenario {
  const found = (corpus.semantic_corpus ?? []).find((scenario) => scenario.number === number);
  assert.ok(found, `scenario ${number} not found`);
  return found!;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test("the historical dogfood corpus is schema-valid and covers every deterministic scenario", () => {
  const corpus = loadCorpus();
  const scenarios = corpus.semantic_corpus ?? [];
  const numbers = new Set(scenarios.map((scenario) => scenario.number));
  assert.deepEqual([...numbers].sort((a, b) => a - b), [...DETERMINISTIC_SCENARIOS].sort((a, b) => a - b));
  for (const scenario of scenarios) {
    assert.ok(scenario.provenance && scenario.provenance.pr_url);
    assert.ok((scenario.offline_runs ?? []).length > 0, `scenario ${scenario.number} has no offline runs`);
    assert.ok(existsSync(join(CORPUS_ROOT, scenario.fixture!.path!)), `fixture missing for ${scenario.number}`);
  }
});

test("the deterministic scorer passes every scenario and keeps negative-control false positives at zero", () => {
  const corpus = loadCorpus();
  const evaluation = evaluateCorpus(corpus);
  assert.equal(evaluation.passed, true);
  const scored = evaluation.reports.filter((report) => report.reviewerRuns > 0);
  assert.ok(scored.length > 0);
  assert.equal(scored.every((report) => report.passRate === 1), true);
  const controls = evaluation.reports.filter((report) => report.negativeControl);
  assert.ok(controls.length > 0);
  assert.equal(controls.every((report) => report.falsePositiveRate === 0), true);
  const calibration = evaluation.reports.filter((report) => report.dispositionCalibrationRate !== null);
  assert.ok(calibration.length > 0);
  assert.equal(calibration.every((report) => report.dispositionCalibrationRate === 1), true);
});

test("negative controls produce no forbidden capability attribution", () => {
  const corpus = loadCorpus();
  for (const scenario of corpus.semantic_corpus ?? []) {
    if (!scenario.negative_control) continue;
    for (const run of scenario.offline_runs ?? []) {
      const result = evaluateScenario(scenario, run);
      assert.deepEqual(result.forbiddenViolations, [], `scenario ${scenario.number} attributed a forbidden capability`);
      assert.equal(result.passed, true, `negative control ${scenario.number} must pass`);
    }
  }
});

test("calibration fixtures land in their declared merge-safety dispositions", () => {
  const corpus = loadCorpus();
  let count = 0;
  for (const scenario of corpus.semantic_corpus ?? []) {
    for (const run of scenario.offline_runs ?? []) {
      if (!run.expected_disposition) continue;
      const result = evaluateScenario(scenario, run);
      assert.equal(result.calibrationRun, true);
      assert.equal(result.disposition, run.expected_disposition, `scenario ${scenario.number} calibration disposition`);
      count += 1;
    }
  }
  assert.ok(count >= 20);
});

test("scorer negation keeps reassurance prose from becoming a false capability hit", () => {
  assert.equal(classifySignal("The final review starts before specialists are reaped."), "control_flow_sequencing");
  assert.equal(classifySignal("Do not assert that deleted declarations still exist; the removed artifact is absent."), null);
  assert.equal(classifySignal("No specialist sequencing issue is present; approve."), null);
  assert.equal(classifySignal("The default prompt still references the deleted runtime protocol, so the prompt and runtime disagree."), "runtime_protocol");
});

test("suppression, speculative and remediation rules classify known failure modes", () => {
  const corpus = loadCorpus();
  const speculative = scenarioByNumber(corpus, 6541);
  const speculativeRun = (speculative.offline_runs ?? []).find((run) => run.expected_disposition === "speculative_false_positive");
  assert.ok(speculativeRun);
  assert.equal(evaluateScenario(speculative, speculativeRun!).disposition, "speculative_false_positive");

  const suppressed = scenarioByNumber(corpus, 6545);
  const suppressedRun = (suppressed.offline_runs ?? []).find((run) => run.expected_disposition === "suppressed_pre_existing");
  assert.ok(suppressedRun);
  assert.equal(evaluateScenario(suppressed, suppressedRun!).disposition, "suppressed_pre_existing");

  const remediation = scenarioByNumber(corpus, 6545);
  const invalidRun = (remediation.offline_runs ?? []).find((run) => run.expected_disposition === "invalid_remediation");
  assert.ok(invalidRun);
  assert.equal(evaluateScenario(remediation, invalidRun!).disposition, "invalid_remediation");
});

test("a wrong-capability finding fails a positive scenario and a missed anchor fails too", () => {
  const corpus = loadCorpus();
  const scenario = scenarioByNumber(corpus, 623);
  const good = (scenario.offline_runs ?? [])[0]!;
  assert.equal(evaluateScenario(scenario, good).passed, true);
  const wrong = {
    ...good,
    findings: [{ stage: "primary", message: "The prompt still references the deleted runtime protocol." }],
  };
  assert.equal(evaluateScenario(scenario, wrong).passed, false);
  const noTool = { ...good, tool_calls: [] };
  assert.equal(evaluateScenario(scenario, noTool).passed, false);
});

test("schema validation rejects malformed scenarios and tampered fixture metadata", () => {
  const corpus = loadCorpus();
  const base = corpus.semantic_corpus![0]!;
  const clone = (): Corpus => ({
    ...corpus,
    semantic_corpus: [{ ...structuredClone(base) }, { ...structuredClone(base) }],
  });
  assert.throws(() => validateSemanticCorpus(clone(), CORPUS_ROOT), /duplicate/);

  const badClass = structuredClone(corpus);
  badClass.semantic_corpus![0]!.class = "unknown";
  assert.throws(() => validateSemanticCorpus(badClass, CORPUS_ROOT), /unknown class/);

  const badMetrics = structuredClone(corpus);
  badMetrics.semantic_corpus![0]!.expected_metrics = { unknown: 1 };
  assert.throws(() => validateSemanticCorpus(badMetrics, CORPUS_ROOT), /expected_metrics key/);

  const badAnchor = structuredClone(corpus);
  badAnchor.semantic_corpus![0]!.expected_evidence_anchors = [
    { id: "same", kind: "finding", any_of: ["one"] },
    { id: "same", kind: "finding", any_of: ["two"] },
  ];
  assert.throws(() => validateSemanticCorpus(badAnchor, CORPUS_ROOT), /duplicate\/invalid evidence anchor id/);

  const badHash = structuredClone(corpus);
  badHash.semantic_corpus![0]!.fixture!.sha256 = "0".repeat(64);
  assert.throws(() => validateSemanticCorpus(badHash, CORPUS_ROOT), /sha256 does not match/);

  const badFixture = {
    files: [{ path: "../escape", content: "x" }],
    diff: "",
  };
  assert.throws(() => validateSemanticFixtureIntegrity(badFixture), /path is unsafe/);

  const badPatch = {
    files: [{ path: "a.txt", content: "new\n" }],
    diff: "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+different\n",
  };
  assert.throws(() => validateSemanticFixtureIntegrity(badPatch), /reverse patch/);
});
