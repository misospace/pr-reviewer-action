/** Review-corpus assembly (#676): byte-exact port of `build_review_corpus`
 * and its corpus.sh neighbors (standards-context preparation, tool-harness
 * placeholder states, bounded repo map, fork gating) from
 * scripts/sections/corpus.sh, preserving #658/#668 behavior:
 *
 * - the smart tier rebuilds its diff/file sections from the RAW `pr.diff` and
 *   `pr-files.json` under the SMART budgets — never from the primary tier's
 *   already-truncated artifacts;
 * - tier names the model profile and slot names the artifact slot: the
 *   initial review is always tier=primary (writes review-corpus.md and reads
 *   tool-harness.md), and only the escalated smart review (tier=smart,
 *   slot=smart) writes review-corpus.smart.truncated.md and the
 *   tool-harness.smart.md slot with the omission notice;
 * - reserved sections cannot be evicted: the standards section is capped
 *   first, the requirement ledger and specialist leads are carved out of the
 *   body budget (dropped entirely when they cannot fit a sane reservation),
 *   and the body takes only what remains;
 * - authority order is standards > requirement ledger > advisory specialist
 *   leads (leads appended last, after the truncated body);
 * - output-token headroom is part of budgeting (see budgets.ts);
 * - stale presence signals are cleared when their section is missing from the
 *   assembled corpus (lockstep with the prompt-fragment substitution).
 *
 * TypeScript in-memory state is primary here: every v2 file write is
 * represented as an entry in the returned artifact map keyed by the exact v2
 * filename. Files are diagnostic/interoperability artifacts, not the
 * internal bus.
 *
 * Byte-accounting note: shell `cat f` emits f's bytes verbatim (a file
 * without a trailing newline can merge with a following fence — preserved
 * deliberately), while `jq -c` emits its one line PLUS a trailing newline;
 * the projection helpers model that trailing newline so the assembled body
 * matches v2 byte-for-byte.
 *
 * #1258 (deliberate divergence from v2): the diff section's fence is
 * adaptive — a delimiter longer than any backtick run in the diff content,
 * floored at three — because a unified-diff context line has a leading
 * space, which Markdown still accepts as a closing fence, so v2's fixed
 * ```diff wrapper was closable by PR-controlled diff bytes. A benign diff
 * (no run of three or more backticks) keeps the exact v2 bytes. Every fence
 * this module closes also begins on its own line (#1261 review): a payload
 * without a trailing newline gets a separator newline rather than merging
 * with the closer — the merge left the fence unclosable and swallowed the
 * sections after it. */

import { endsWithNewline, fenceDelimiterFor } from "../context/fence.js";
import { reframeForCorpus } from "../context/repo-map.js";
import { classificationLine, prMetadataLine } from "./projections.js";
import { truncateClean } from "./truncate.js";
import { prioritizeDiff, type PrioritizeDiffOptions } from "./diff-priority.js";

export type CorpusTier = "primary" | "smart" | "fallback";
export type CorpusSlot = "primary" | "smart" | "fallback";

/** Snapshot of every workspace file `build_review_corpus` and its corpus.sh
 * neighbors read. `null` means the file does not exist on disk (v2 `-f`/`-s`
 * gates treat that as empty). */
export interface CorpusWorkspace {
  manifestContextMd: Uint8Array | null;
  prJson: Uint8Array | null;
  classificationJson: Uint8Array | null;
  relatedCodeTruncatedMd: Uint8Array | null;
  /** #764: the optional syntax-aware context section (empty unless the
   * `syntax-context` stage ran). Optional so existing fixtures need no
   * update: an absent field behaves like `null`. */
  syntaxContextTruncatedMd?: Uint8Array | null;
  repoMapMd: Uint8Array | null;
  prThreadMd: Uint8Array | null;
  reviewThreadsMd: Uint8Array | null;
  /** #1974: the resolved-prior-finding leads section (empty unless a
   * resolved thread carries an earlier finding). Optional so existing
   * fixtures need no update: an absent field behaves like `null`. */
  reviewThreadLeadsMd?: Uint8Array | null;
  humanReviewsMd: Uint8Array | null;
  linkedIssuesMd: Uint8Array | null;
  /** Content of the file named by $CI_CHECKS_FILE (null = unset/absent). */
  ciChecksContent: Uint8Array | null;
  versionHintsTruncatedTxt: Uint8Array | null;
  toolHarnessMd: Uint8Array | null;
  repositorySkillAddendumMd?: Uint8Array | null;
  toolHarnessSmartMd: Uint8Array | null;
  /** #1598: the fallback slot's harness markdown. Optional so existing
   * fixtures need no update: an absent field behaves like `null`. */
  toolHarnessFallbackMd?: Uint8Array | null;
  evidenceProvidersMd: Uint8Array | null;
  imageDigestContextMd: Uint8Array | null;
  /** #1337: the deterministic dependency-upgrade coverage accounting
   * section (empty unless the run detected dependency changes). Optional
   * so existing fixtures need no update: an absent field behaves like
   * `null`. */
  dependencyCoverageMd?: Uint8Array | null;
  /** #1821: the deterministic exact-published-package comparison section
   * (empty unless the run read npm version bumps). Optional so existing
   * fixtures need no update: an absent field behaves like `null`. */
  npmPackageProvenanceMd?: Uint8Array | null;
  /** #1426: the re-review scope section (empty unless the run knows a prior
   * reviewed head). Optional so existing fixtures need no update: an absent
   * field behaves like `null`. */
  reReviewScopeMd?: Uint8Array | null;
  /** #1516: the re-review evidence-reuse section (empty unless the run
   * seeded prior evidence candidates). Optional so existing fixtures need no
   * update: an absent field behaves like `null`. */
  reReviewEvidenceMd?: Uint8Array | null;
  linkedSourcesMd: Uint8Array | null;
  repoImpactTruncatedMd: Uint8Array | null;
  repoHistoryTruncatedMd: Uint8Array | null;
  /** Raw, un-truncated sources (#658). */
  prDiff: Uint8Array | null;
  prFilesJson: Uint8Array | null;
  /** Primary-tier truncated artifacts written by context.sh. */
  prDiffTruncated: Uint8Array | null;
  prFilesTruncatedJson: Uint8Array | null;
  standardsContextMd: Uint8Array | null;
  requirementLedgerMd: Uint8Array | null;
  /** #785: the "Claims to Falsify" section rendered by the claim
   * falsification pre-pass (empty/absent unless `claim_falsification` is
   * enabled and the pass produced at least one claim). Optional so existing
   * fixtures need no update: an absent field behaves like `null`. */
  claimFalsificationMd?: Uint8Array | null;
  /** #1448: the "Derived Architectural Obligations" section rendered by the
   * derived-obligation pre-pass (empty/absent unless `derived-obligations`
   * is enabled and the pass derived at least one obligation, or recorded a
   * visible unavailable note). Optional so existing fixtures need no
   * update: an absent field behaves like `null`. */
  derivedObligationsMd?: Uint8Array | null;
  /** #1577: the "Risk Evidence Obligations" section rendered by the
   * deterministic risk scan (empty/absent unless `risk-obligations` is
   * enabled and the scan raised at least one obligation). Optional so
   * existing fixtures need no update: an absent field behaves like `null`. */
  riskObligationsMd?: Uint8Array | null;
  specialistsMd: Uint8Array | null;
  requirementLedgerPresent: Uint8Array | null;
  specialistLeadsPresent: Uint8Array | null;
  /** Content of the file $STANDARDS_FILE points at (null = not found). */
  standardsFileContent: Uint8Array | null;
}

export interface CorpusBuildOptions {
  tier: CorpusTier;
  slot: CorpusSlot;
  maxCorpus: number;
  diffBudget: number;
  filesBudget: number;
  repoMapMaxBytes: number;
  /** $STANDARDS_FILE (the resolved path string, possibly empty). */
  standardsFile: string;
  /** $CI_CHECKS_FILE (the env value, possibly empty). */
  ciChecksFile: string;
  /** v2 guard condition: tier==smart, or PRIMARY_/MODEL_CONTEXT_TOKENS set. */
  budgetGuard: boolean;
  /** Paths carrying `linguist-generated` (scripts/prioritize_diff.py reads
   * them with `git check-attr`); ranked last when the diff is truncated. */
  generatedPaths?: ReadonlySet<string>;
}

export interface CorpusBuildResult {
  /** Every file the build wrote, keyed by the exact v2 filename; a later
   * write to the same name replaces the earlier one (last write wins). */
  artifacts: Map<string, Uint8Array>;
  /** The corpus file this build assembled (review-corpus.md or
   * review-corpus.smart.truncated.md). */
  outputName: string;
  /** True when the assembled corpus exceeded its context budget (v2 logs an
   * ERROR and returns 1; the caller aborts the review). The output is still
   * written before the guard fires, exactly like v2. */
  overBudget: boolean;
  /** #921/#930: the diff-section bytes this corpus actually carries,
   * certified by construction — the section is written as one exact byte
   * sequence at a recorded body offset and those exact bytes are
   * re-verified there after the body truncation. Empty when the truncation
   * cut the section or the diff is empty. The #921 coverage consumer grants
   * corpus-diff credit from THIS payload only, never from rendered
   * markdown: corpus sections assembled earlier (changed manifests) are
   * repository-controlled and can forge any heading. */
  corpusDiffPayload: Uint8Array;
}

/** Workspace artifacts carrying `corpusDiffPayload` per artifact slot — the
 * slot the corpus alias carries, not the model tier. Written by the v3 run
 * layer next to the corpus alias, consumed by the #921 coverage rule in
 * src/tools/coverage.ts. */
export const CORPUS_DIFF_SECTION_ARTIFACT = "pr.diff.corpus-section.txt";
export const CORPUS_DIFF_SECTION_SMART_ARTIFACT = "pr.diff.smart.corpus-section.txt";
/** #1598: the fallback slot's sidecar — the fallback evidence loop plans from
 * review-corpus.fallback.truncated.md, so its corpus-diff credit set is keyed
 * to that slot too. */
export const CORPUS_DIFF_SECTION_FALLBACK_ARTIFACT = "pr.diff.fallback.corpus-section.txt";

const BODY_FLOOR = 4100;
const STANDARDS_CAP_DEFAULT = 16000;
const DIFF_MARKER = "…[diff truncated to fit context budget]";
const FILES_MARKER = "…[file list truncated]";
const STANDARDS_MARKER = "…[standards truncated]";
const BODY_MARKER = "…[review corpus truncated to fit the model context budget]";
const OFF_MODE_HARNESS_JSON =
  '{"mode":"off","planned_request_count":0,"executed_request_count":0,'
  + '"successful_request_count":0,"refused_request_count":0,"deduplicated_request_count":0,"tool_results":[]}\n';
const SMART_HARNESS_OMITTED =
  "Primary tool investigation omitted; conduct your own independent review.\n";
/** #1598: the fallback slot's omission notice — same semantic as the smart
 * one: the tier's own harness artifact is absent, so the loop must not read
 * a stale other-tier trace as its own evidence. */
const FALLBACK_HARNESS_OMITTED =
  "Fallback tool investigation omitted; conduct your own independent review.\n";

const enc = (text: string): Uint8Array => Buffer.from(text, "utf8");
const bytes = (value: Uint8Array | null | undefined): Uint8Array => value ?? new Uint8Array(0);
const nonEmpty = (value: Uint8Array | null | undefined): boolean =>
  value !== null && value !== undefined && value.length > 0;

function concat(...parts: Uint8Array[]): Uint8Array {
  return Buffer.concat(parts.map((part) => Buffer.from(part)));
}

function isNativeLoop(toolMode: string): boolean {
  return toolMode.toLowerCase() === "native_loop";
}

/** corpus.sh lines 122-140: standards-context.md is never empty — it carries
 * an explicit "unavailable" note when no file resolved — so it cannot double
 * as the presence signal the publish step needs; standards-present.txt is
 * that signal. */
export function prepareStandardsContext(
  standardsFile: string,
  standardsFileContent: Uint8Array | null,
  /** #885: true when the PR's diff touches `standardsFile` itself — the
   * content above is still the base-ref version (never the PR's rewrite of
   * it), and the corpus says so in one line. Defaults to `false` so every
   * existing caller/fixture/golden is byte-for-byte unaffected. */
  changedInPr = false,
): Map<string, Uint8Array> {
  const artifacts = new Map<string, Uint8Array>();
  if (standardsFileContent !== null) {
    const note = changedInPr
      ? `Note: this PR modifies ${standardsFile}; the base-ref version above was used for this review.\n\n`
      : "";
    artifacts.set(
      "standards-context.md",
      concat(
        enc(
          `# Repository Standards and Conventions\nDerived from ${standardsFile} for this repository.\n\n${note}`,
        ),
        standardsFileContent,
      ),
    );
    artifacts.set("standards-present.txt", enc(`${standardsFile}\n`));
  } else if (standardsFile !== "") {
    artifacts.set("standards-context.md", enc(`(${standardsFile} not found; standards context unavailable.)\n`));
    artifacts.set("standards-present.txt", new Uint8Array(0));
  } else {
    artifacts.set(
      "standards-context.md",
      enc("(no standards file matched any candidate; standards context unavailable.)\n"),
    );
    artifacts.set("standards-present.txt", new Uint8Array(0));
  }
  return artifacts;
}

/** corpus.sh lines 142-182: tool-harness placeholder states. In native_loop
 * mode an empty/missing tool-harness.md gets the planning-pending marker (the
 * planner must see that the harness is pending, and a reused workspace can
 * carry an empty file from an earlier off-mode run); any other mode truncates
 * the markdown and writes the off-mode JSON — a stale JSON would otherwise
 * escalate a review that ran no tools and misattribute the previous run's
 * telemetry. The JSON existence fallback (lines 178-182) checks existence
 * only, not emptiness. */
export function prepareToolHarness(
  toolMode: string,
  existingMd: Uint8Array | null,
  existingJson: Uint8Array | null,
): Map<string, Uint8Array> {
  const artifacts = new Map<string, Uint8Array>();
  if (isNativeLoop(toolMode)) {
    if (!nonEmpty(existingMd)) {
      artifacts.set("tool-harness.md", enc("Tool harness planning pending.\n"));
    }
  } else {
    artifacts.set("tool-harness.md", new Uint8Array(0));
    artifacts.set("tool-harness.json", enc(OFF_MODE_HARNESS_JSON));
  }
  if (existingJson === null) {
    artifacts.set("tool-harness.json", enc(OFF_MODE_HARNESS_JSON));
  }
  return artifacts;
}

/** common.sh `gate_feature_for_forks`: when the PR is from a fork and the
 * feature's enable flag is not "true", write the skip artifacts and report
 * the feature as skipped. Fork gating cannot widen. */
export function gateFeatureForForks(
  enableFlag: string,
  isForkPr: string,
  mdContent: string,
  jsonContent: string,
): { skipped: boolean; artifacts: Map<string, Uint8Array> } {
  if (isForkPr === "true" && enableFlag.toLowerCase() !== "true") {
    const artifacts = new Map<string, Uint8Array>();
    artifacts.set("gate.md", enc(`${mdContent}\n`));
    artifacts.set("gate.json", enc(`${jsonContent}\n`));
    return { skipped: true, artifacts };
  }
  return { skipped: false, artifacts: new Map() };
}

/** corpus.sh `build_bounded_repo_map`: re-frame only, never truncate — the
 * renderer already cut the document to a body budget net of the framing
 * overhead (#599), so the cap is a verified invariant, not a truncation
 * point. A violation (stale/hand-edited artifact, renderer version skew) or
 * an unreadable document emits no map: graceful no-op, never partial data.
 * Decoding is strict/fatal UTF-8, matching v2's
 * `Path.read_text(encoding="utf-8")`: invalid bytes raise and degrade to an
 * empty `repo-map.capped.md` — never U+FFFD-replaced content that could
 * publish a corrupted map. */
export function buildBoundedRepoMap(repoMapMd: Uint8Array | null, repoMapMaxBytes: number): Uint8Array {
  if (repoMapMd === null || repoMapMd.length === 0) {
    return new Uint8Array(0);
  }
  let final: string;
  try {
    final = reframeForCorpus(strictUtf8Decode(repoMapMd));
  } catch {
    return new Uint8Array(0);
  }
  if (Buffer.byteLength(final, "utf8") <= repoMapMaxBytes) {
    return enc(final);
  }
  return new Uint8Array(0);
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function strictUtf8Decode(data: Uint8Array): string {
  return strictUtf8.decode(data);
}

/** build_review_corpus (corpus.sh lines 212-463). */
export function buildReviewCorpus(
  ws: CorpusWorkspace,
  opts: CorpusBuildOptions,
): CorpusBuildResult {
  const artifacts = new Map<string, Uint8Array>();
  const write = (name: string, data: Uint8Array): void => {
    artifacts.set(name, data);
  };

  let maxCorpus = opts.maxCorpus;
  let outputName = "review-corpus.md";
  let diffFile = "pr.diff.truncated";
  let filesFile = "pr-files.truncated.json";
  let harnessFile = "tool-harness.md";

  // The initial review always owns the primary artifact slot; a smart-tier
  // run (escalation) gets its own slot, and the context profile — not the
  // artifact name — follows the profile. #1598: the fallback evidence slot
  // mirrors the smart slot's artifact split (own corpus + harness artifact)
  // while keeping the PRIMARY tier's diff/files truncations — the fallback
  // corpus budget caps the body, and the fallback window can never exceed
  // the primary's (#1256), so re-using the primary-truncated sources is the
  // historical fallback shape.
  if (opts.tier === "smart") {
    if (opts.slot === "smart") {
      outputName = "review-corpus.smart.truncated.md";
    }
    diffFile = "pr.diff.smart.truncated";
    filesFile = "pr-files.smart.truncated.json";
    // Smart rebuild: fresh truncation of the RAW sources under the smart
    // budgets — never a re-truncation of the primary's truncated artifacts.
    const diffOptions: PrioritizeDiffOptions = { marker: enc(DIFF_MARKER) };
    if (opts.generatedPaths !== undefined) diffOptions.generated = opts.generatedPaths;
    write(diffFile, prioritizeDiff(bytes(ws.prDiff), opts.diffBudget, diffOptions));
    write(filesFile, truncateClean(bytes(ws.prFilesJson), opts.filesBudget, FILES_MARKER));
    if (opts.slot === "smart") {
      harnessFile = "tool-harness.smart.md";
      if (!nonEmpty(ws.toolHarnessSmartMd) && nonEmpty(ws.toolHarnessMd)) {
        write("tool-harness.smart.md", enc(SMART_HARNESS_OMITTED));
      }
    }
  }
  if (opts.tier === "fallback" && opts.slot === "fallback") {
    outputName = "review-corpus.fallback.truncated.md";
    harnessFile = "tool-harness.fallback.md";
    if (!nonEmpty(ws.toolHarnessFallbackMd) && nonEmpty(ws.toolHarnessMd)) {
      write("tool-harness.fallback.md", enc(FALLBACK_HARNESS_OMITTED));
    }
  }
  write("repo-map.capped.md", buildBoundedRepoMap(ws.repoMapMd, opts.repoMapMaxBytes));

  const diffContent = opts.tier === "smart" ? artifacts.get(diffFile)! : bytes(ws.prDiffTruncated);
  const filesContent = opts.tier === "smart" ? artifacts.get(filesFile)! : bytes(ws.prFilesTruncatedJson);
  const harnessContent =
    harnessFile === "tool-harness.md"
      ? bytes(ws.toolHarnessMd)
      : artifacts.has(harnessFile)
        ? artifacts.get(harnessFile)!
        : opts.tier === "fallback"
          ? bytes(ws.toolHarnessFallbackMd)
          : bytes(ws.toolHarnessSmartMd);

  // Build non-standards body first (this is the portion subject to truncation).
  const body: Uint8Array[] = [];
  let bodyLength = 0;
  const push = (data: Uint8Array): void => {
    body.push(data);
    bodyLength += data.length;
  };
  /** header? + [```lang + content + ```]? + blank line. `content` carries the
   * exact bytes the v2 `cat`/command emitted (jq output includes its own
   * trailing newline; files do not necessarily end with one). The fixed fence
   * is safe for the payloads routed here: every fenced payload is either a
   * one-line `jq -c` JSON projection (lines start with a structural JSON
   * character, so no line can be a bare closing fence) or version-hint lines,
   * which always start with the diff's `+`/`-` marker. Raw diff bytes never
   * come through here — they take the #1258 adaptive fence below. The closer
   * always begins on its own line: a payload without a trailing newline gets
   * a separator newline, never a merge (#1261 review — a merged closer is
   * not a pure backtick run and would leave the fence unclosable, swallowing
   * the sections after it). */
  const pushSection = (header: string | undefined, content: Uint8Array, fenced?: string): void => {
    if (header !== undefined) push(enc(`${header}\n`));
    if (fenced !== undefined) push(enc(`\`\`\`${fenced}\n`));
    push(content);
    if (fenced !== undefined) {
      if (!endsWithNewline(content)) push(enc("\n"));
      push(enc("```\n"));
    }
    push(enc("\n"));
  };

  pushSection("# Changed Manifest Context", bytes(ws.manifestContextMd));
  if (nonEmpty(ws.repositorySkillAddendumMd)) {
    pushSection(undefined, bytes(ws.repositorySkillAddendumMd));
  }
  pushSection("# PR Metadata", prMetadataLine(ws.prJson), "json");
  pushSection(
    "# PR Classification",
    // A missing classification.json is the intentional unavailable-placeholder
    // path (v2 guards it with -f); a PRESENT but malformed one is a jq
    // failure and throws — production `set -euo pipefail` aborts the review.
    ws.classificationJson !== null
      ? classificationLine(ws.classificationJson)
      : enc("(Classification data unavailable for this review)\n"),
  );
  if (nonEmpty(ws.relatedCodeTruncatedMd)) {
    pushSection("# Related Code Context", bytes(ws.relatedCodeTruncatedMd));
  }
  // #764: the optional syntax-aware context section rides right after the
  // lexical related-code context it complements. The lexical section stays
  // the baseline; this one is additional evidence, never a replacement.
  if (nonEmpty(ws.syntaxContextTruncatedMd)) {
    pushSection("# Syntax-Aware Context", bytes(ws.syntaxContextTruncatedMd));
  }
  if (nonEmpty(artifacts.get("repo-map.capped.md"))) {
    // repo-map.md carries its own trust-framed "# Repository Map" header.
    pushSection(undefined, artifacts.get("repo-map.capped.md")!);
  }
  if (nonEmpty(ws.linkedIssuesMd)) {
    // context.sh leaves linked-issues.md empty when there's no linked issue
    // so the model sees no section boundary to react to. #812 ordering: the
    // linked issues are authoritative context and come before every
    // discussion section (PR conversation, review threads, human reviews).
    pushSection("# Linked Issue Context", bytes(ws.linkedIssuesMd));
  }
  if (nonEmpty(ws.prThreadMd)) {
    // pr-thread.md carries its own trust-framed header and is empty when no
    // comment survives filtering: hide the section entirely.
    pushSection(undefined, bytes(ws.prThreadMd));
  }
  if (nonEmpty(ws.reviewThreadsMd)) {
    // review-threads.md carries its own trust-framed header (#766) and is
    // empty when no unresolved thread fits: same gate.
    pushSection(undefined, bytes(ws.reviewThreadsMd));
  }
  if (nonEmpty(ws.reviewThreadLeadsMd)) {
    // review-thread-leads.md carries its own investigation-lead header
    // (#1974) and is empty when no resolved thread carries a prior finding.
    pushSection(undefined, bytes(ws.reviewThreadLeadsMd));
  }
  if (nonEmpty(ws.humanReviewsMd)) {
    // human-reviews.md carries its own trust-framed header and is empty
    // when no outstanding human change request fits: same gate.
    pushSection(undefined, bytes(ws.humanReviewsMd));
  }
  if (opts.ciChecksFile !== "" && nonEmpty(ws.ciChecksContent)) {
    // Exact-head external-check context stays ahead of the bulky diff so a
    // body-budget truncation cannot hide the independently gated status.
    pushSection("# CI Check Results", bytes(ws.ciChecksContent));
  }
  // #1426: the re-review scope framing rides ahead of the file list and diff
  // so body-budget truncation can never drop the two-scope statement (full
  // PR authoritative, prior-head delta advisory). Empty unless the run knows
  // a prior reviewed head — no section boundary for anything else.
  if (nonEmpty(ws.reReviewScopeMd)) {
    pushSection(undefined, bytes(ws.reReviewScopeMd!));
  }
  // #1516: the re-review evidence-reuse section rides immediately after the
  // scope framing, ahead of the file list and diff, minimizing the chance a
  // body-budget truncation drops the reuse rules (the section is additionally
  // byte-bounded by its own shrink-render loop). Empty unless the run seeded
  // reuse — no section boundary for anything else.
  if (nonEmpty(ws.reReviewEvidenceMd)) {
    pushSection(undefined, bytes(ws.reReviewEvidenceMd!));
  }
  pushSection("# PR Files", filesContent, "json");
  pushSection(
    "# Version Hints from Diff",
    ws.versionHintsTruncatedTxt !== null ? bytes(ws.versionHintsTruncatedTxt) : enc("(none)\n"),
    "text",
  );
  // The diff section enters the body as ONE exact byte sequence at a
  // recorded offset (#921/#930): after the body truncation, finding those
  // exact bytes at that offset is what certifies the corpus genuinely
  // retained the whole section. No rendered-markdown heading is ever
  // trusted to locate it — untrusted sections assembled earlier (changed
  // manifests) can forge any heading.
  // #1258: the fence delimiter is adaptive (longer than any backtick run in
  // the diff content), so no PR-controlled diff line can close the block and
  // forge or swallow the sections after it; the closer matches the opener's
  // own length, the only close CommonMark honors for this block. #1261
  // review: the closer always begins on its own line — a diff artifact
  // without a trailing newline gets a separator newline so the closer can
  // never merge into the payload's last line (an unclosable fence would
  // swallow every section after it). The payload bytes themselves are never
  // touched, so the #921 byte certification below still finds them exactly.
  const diffFence = fenceDelimiterFor(diffContent);
  const diffSectionBytes = concat(
    enc("# PR Diff\n"),
    enc(`${diffFence}diff\n`),
    diffContent,
    enc(`${endsWithNewline(diffContent) ? "" : "\n"}${diffFence}\n\n`),
  );
  const diffSectionOffset = bodyLength;
  push(diffSectionBytes);
  // High-value evidence comes BEFORE linked sources / repo scans so that when
  // the corpus overflows the budget, the noisy low-value sections at the tail
  // are dropped first instead of this evidence.
  if (nonEmpty(harnessContent)) {
    pushSection("# Tool Harness Findings", harnessContent);
  }
  if (nonEmpty(ws.evidenceProvidersMd)) {
    pushSection("# Evidence Providers", bytes(ws.evidenceProvidersMd));
  }
  pushSection("# Image Digest Provenance", bytes(ws.imageDigestContextMd));
  // #1337: deterministic coverage accounting rides right after the
  // provenance evidence it references. Empty unless dependency changes
  // were detected — no section boundary for anything else.
  if (nonEmpty(ws.dependencyCoverageMd)) {
    pushSection(undefined, bytes(ws.dependencyCoverageMd!));
  }
  // #1821: the exact-published-package comparison rides right after the
  // coverage accounting that references it. Empty unless npm version bumps
  // were read — no section boundary for anything else.
  if (nonEmpty(ws.npmPackageProvenanceMd)) {
    pushSection(undefined, bytes(ws.npmPackageProvenanceMd!));
  }
  // Lowest-value sections last — first to be dropped on truncation.
  pushSection("# Linked Sources", bytes(ws.linkedSourcesMd));
  pushSection("# Repository Impact Scan", bytes(ws.repoImpactTruncatedMd));
  pushSection("# Repository History", bytes(ws.repoHistoryTruncatedMd));
  const bodyMd = concat(...body);
  write("review-corpus.body.md", bodyMd);

  // MAX_CORPUS is the total budget (standards + body + reserved ledger +
  // reserved specialist leads). Cap the standards section first, carve out
  // the reserved ledger and specialist-lead sections, then give the body the
  // remaining budget so a large standards file, ledger, or lead section can't
  // silently blow past the model's context window.
  let standardsCap = STANDARDS_CAP_DEFAULT;
  // Leave the body floor and framing room even for a small explicit window.
  if (standardsCap > maxCorpus - BODY_FLOOR) {
    standardsCap = maxCorpus - BODY_FLOOR;
  }
  write(
    "standards-context.capped.md",
    truncateClean(bytes(ws.standardsContextMd), standardsCap, STANDARDS_MARKER),
  );
  const standardsBytes = artifacts.get("standards-context.capped.md")!.length;

  // ── Explicit Requirement Ledger (#624) — reserved, like standards ─────
  // Rebuilt from scratch on EVERY assembly, exactly once: the header line +
  // the exact bytes of requirement-ledger.md + a trailing blank line. Its
  // size is subtracted from the body budget, so the body truncation can never
  // eat it — appended after the truncated body, never truncated itself. The
  // ledger content is already hard-capped by the renderer; the same
  // fits-sanity that gated the presence signal applies here, so signal and
  // section cannot diverge: a ledger that does not fit is dropped from both.
  let ledgerBytes = 0;
  if (nonEmpty(ws.requirementLedgerMd)) {
    const section = concat(
      enc("# Explicit Requirement Ledger\n"),
      bytes(ws.requirementLedgerMd),
      enc("\n"),
    );
    ledgerBytes = section.length;
  }
  if (ledgerBytes > 0 && ledgerBytes >= maxCorpus - standardsBytes - BODY_FLOOR) {
    ledgerBytes = 0;
  }
  write(
    "requirement-ledger.section.md",
    ledgerBytes > 0
      ? concat(enc("# Explicit Requirement Ledger\n"), bytes(ws.requirementLedgerMd), enc("\n"))
      : new Uint8Array(0),
  );

  // ── Claims to Falsify (#785) — reserved, between ledger and leads ───────
  // claim-falsification.md is empty unless claim_falsification is on and the
  // pre-pass produced at least one claim, so a disabled run is byte-identical
  // to a pre-#785 build. Same fits-sanity as the ledger: a section that
  // cannot fit a sane reservation is dropped rather than truncated.
  let claimsBytes = 0;
  if (nonEmpty(ws.claimFalsificationMd)) {
    const candidate = bytes(ws.claimFalsificationMd).length;
    if (candidate < maxCorpus - standardsBytes - ledgerBytes - BODY_FLOOR) {
      claimsBytes = candidate;
    }
  }

  // ── Derived Architectural Obligations (#1448) — reserved, after claims ──
  // derived-obligations.md is empty unless derived_obligations is on and the
  // pre-pass either derived at least one obligation or recorded a visible
  // unavailable note, so a disabled run is byte-identical to a pre-#1448
  // build. Same fits-sanity as the ledger and claims: a section that cannot
  // fit a sane reservation is dropped rather than truncated.
  let derivedBytes = 0;
  if (nonEmpty(ws.derivedObligationsMd)) {
    const candidate = bytes(ws.derivedObligationsMd).length;
    if (candidate < maxCorpus - standardsBytes - ledgerBytes - claimsBytes - BODY_FLOOR) {
      derivedBytes = candidate;
    }
  }

  // ── Risk Evidence Obligations (#1577) — reserved, after derived ─────────
  // risk-obligations.md carries no bytes unless risk_obligations is on: the
  // section is empty when the scan raised no row, and it carries the visible
  // unavailable note when the scan did not complete over the full diff. A
  // disabled run writes no artifact at all and clears a stale one, so it
  // stays byte-identical to a pre-#1577 build. Same fits-sanity: dropped
  // rather than truncated when it cannot fit a sane reservation.
  let riskBytes = 0;
  if (nonEmpty(ws.riskObligationsMd)) {
    const candidate = bytes(ws.riskObligationsMd).length;
    if (candidate < maxCorpus - standardsBytes - ledgerBytes - claimsBytes - derivedBytes - BODY_FLOOR) {
      riskBytes = candidate;
    }
  }

  // ── Specialist Review Leads (#609) — reserved, but LAST ─────────────────
  // Advisory leads appended after the truncated body and after the ledger,
  // never truncated themselves (whole-section granularity). Authority order
  // is deliberate: standards (first) > explicit requirement ledger > claims
  // to falsify > derived architectural obligations > risk evidence
  // obligations > advisory leads (last), so specialist content can never
  // evict higher-authority standards/ledger/claims/derived/risk material.
  // The same fits-sanity the
  // ledger applies (drop when it cannot fit a sane reservation) keeps this
  // assembly and the specialist runner's presence signal in lockstep.
  let specialistBytes = 0;
  if (nonEmpty(ws.specialistsMd)) {
    const candidate = bytes(ws.specialistsMd).length;
    if (candidate < maxCorpus - standardsBytes - ledgerBytes - claimsBytes - derivedBytes - riskBytes - BODY_FLOOR) {
      specialistBytes = candidate;
    }
  }

  // The header and separators are outside the truncated body; reserve their
  // exact bytes, including the newline after an appended
  // claims/derived/risk/specialist section.
  const framingBytes =
    Buffer.byteLength(`# Repository Standards and Conventions (${opts.standardsFile})\n\n`, "utf8") +
    (claimsBytes > 0 ? 1 : 0) +
    (derivedBytes > 0 ? 1 : 0) +
    (riskBytes > 0 ? 1 : 0) +
    (specialistBytes > 0 ? 1 : 0);
  let bodyBudget = maxCorpus - standardsBytes - ledgerBytes - claimsBytes - derivedBytes - riskBytes - specialistBytes - framingBytes;
  if (bodyBudget < 0) bodyBudget = 0;
  const bodyTruncated = truncateClean(bodyMd, bodyBudget, BODY_MARKER);
  write("review-corpus.body.truncated.md", bodyTruncated);

  // #921/#930: certify what the corpus actually retained. The full section
  // bytes must still sit exactly at their recorded offset — a body-budget
  // cut replaces or shortens them there, and nothing earlier in the body
  // can move the offset. An empty payload means no corpus-diff credit.
  const sectionSurvived =
    bodyTruncated.length >= diffSectionOffset + diffSectionBytes.length &&
    Buffer.from(bodyTruncated.subarray(diffSectionOffset, diffSectionOffset + diffSectionBytes.length)).equals(
      Buffer.from(diffSectionBytes),
    );

  // Prepend the (capped) standards section — first and highest-authority,
  // truncation-exempt — then the truncated body, then the reserved ledger
  // block, then the reserved claims-to-falsify block, then the reserved
  // derived-obligations block (#1448), then the reserved specialist-lead
  // block (#609) last: lowest authority, appended after everything, never
  // sliced by truncation.
  const output = concat(
    enc(`# Repository Standards and Conventions (${opts.standardsFile})\n`),
    artifacts.get("standards-context.capped.md")!,
    enc("\n"),
    bodyTruncated,
    artifacts.get("requirement-ledger.section.md")!,
    claimsBytes > 0 ? concat(bytes(ws.claimFalsificationMd), enc("\n")) : new Uint8Array(0),
    derivedBytes > 0 ? concat(bytes(ws.derivedObligationsMd), enc("\n")) : new Uint8Array(0),
    riskBytes > 0 ? concat(bytes(ws.riskObligationsMd), enc("\n")) : new Uint8Array(0),
    specialistBytes > 0 ? concat(bytes(ws.specialistsMd), enc("\n")) : new Uint8Array(0),
  );
  write(outputName, output);

  const overBudget = opts.budgetGuard && output.length > maxCorpus;

  // Lockstep guards: a non-empty presence signal must correspond to its
  // section in the final corpus. Unreachable by construction (the section's
  // bytes were carved out of the body budget above, and the shared
  // fits-sanity keeps signal and section in step), asserted defensively.
  // #1598: only the primary slot manages the SHARED presence signals — a
  // fallback build that dropped a section under its smaller budget must not
  // clear a signal the primary corpus still backs.
  if (opts.slot === "primary") {
    const ledgerMarker = enc("# Explicit Requirement Ledger");
    if (nonEmpty(ws.requirementLedgerPresent) && indexOfSub(output, ledgerMarker) < 0) {
      write("requirement-ledger-present.txt", new Uint8Array(0));
    }
    const specialistMarker = enc("# Specialist Review Leads");
    if (nonEmpty(ws.specialistLeadsPresent) && indexOfSub(output, specialistMarker) < 0) {
      write("specialist-leads-present.txt", new Uint8Array(0));
    }
  }

  return { artifacts, outputName, overBudget, corpusDiffPayload: sectionSurvived ? diffContent : new Uint8Array(0) };
}

function indexOfSub(haystack: Uint8Array, needle: Uint8Array): number {
  return Buffer.from(haystack).indexOf(Buffer.from(needle));
}

