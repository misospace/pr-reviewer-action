/**
 * #1657: bounded objective evidence receipts — the deterministic provenance
 * layer that replaces the #1627/#1634 call-ID citation gate.
 *
 * The #1627 gate treated an executed call ID plus argument-token overlap as
 * consumable proof of a `satisfied` must_check answer. That conflated three
 * things this module now separates:
 *
 * 1. WHAT THE RUN ACQUIRED — objective facts, derivable only from records the
 *    run itself wrote (the harness `tool_calls`/`tool_results` trace, the
 *    assembler-certified corpus diff payloads, the CI gate's head-bound
 *    evidence). Each acquisition becomes a bounded EVIDENCE RECEIPT carrying
 *    only objective fields: evidence kind, source/path/range or CI/upstream
 *    identity, acquisition status, complete/truncated state, freshness, and
 *    trust scope. No model prose, no tool result bodies — with ONE bounded
 *    exception (#1782): a fetch AT a canonical registry-catalog identity
 *    runs the document body through the total lexical rule
 *    `registryDocumentSourceRepo` to retain the artifact→source/build
 *    mapping the registry's own document claims (bounded to one normalized
 *    repository identity on the receipt subject), and the executor-attested
 *    terminal URL of a redirected fetch runs through
 *    `registryRedirectSourceMapping` to retain the mapping the registry
 *    HOST's own validated redirect chain asserts (round 2, body-
 *    independent); no other receipt reads a result body, and body text
 *    never stands in for an identity carry.
 * 2. WHAT THE RUN CAN PROVE — deterministic validation of those objective
 *    fields against a requirement. A receipt supports a requirement only when
 *    its own validated identity matches (kind-appropriate exact boundaries —
 *    the hardened #1634 matchers are re-used verbatim), the acquisition
 *    actually succeeded and was not truncated (the #1782 round-2
 *    dependency-evidence pool is the one scoped exception: those cells read
 *    only executor-attested acquisition facts, so a clipped fetch BODY
 *    never demotes them — see `dependencyReceiptCoverage`), and the
 *    receipt's freshness
 *    scope reaches the requirement (an exact-head requirement is discharged
 *    only by head-bound evidence). An unrelated receipt — one that carries
 *    none of the requirement's identity — never contributes, whatever the
 *    model cites.
 * 3. WHAT ONLY THE REVIEWER CAN JUDGE — semantic conclusions. A receipt
 *    proves an acquisition happened; it never proves a semantic conclusion
 *    ("the code is correct"). A tool call ID or argument overlap is therefore
 *    never itself semantic proof, and one receipt may support several
 *    independent conclusions — there is deliberately NO allocation and NO
 *    one-call-per-row rule (#1657 removes the #1634 allocator): receipts are
 *    shareable evidence, not consumable tokens.
 *
 * Row classes are TRUSTED PRODUCER METADATA, never inferred from prose
 * (#1657 review): the classifier tags each row it emits — `attention`
 * (the P0/P1 "treat as critical/high priority — verify …
 * thoroughly/carefully" rows: attention/routing signals, never gating),
 * `objective` (rows mapping to a concrete deterministic gate, tagged WITH
 * an explicit gate kind: `ci-evidence` for test-run asks — settled ONLY by
 * the #1594/#1612 head-bound CI reconciliation; `dependency-evidence` for
 * upstream provenance/release-delta/security-advisory acquisition asks;
 * `source-identity` for rows the producer binds to exact
 * path/version/head/slug identities), and `review-prompt` (ordinary
 * semantic review questions: honored without a receipt demand, disclosed
 * with reason codes, never independently making an adequate review
 * partial or forcing a verdict). Rows the producer did not tag are
 * `legacy` and keep pre-#1657 semantics: they gate completeness, fold on
 * the presence-and-shape rule, and an `unmet` one still forces — a
 * dynamic/hand-written check can never become non-gating because its
 * wording happens to look like a review prompt. Identity extraction from
 * text runs only AFTER a row is explicitly objective, solely to validate
 * the tagged identity against receipts.
 *
 * Fail-closed rules carried over from #1627/#1634 where they still guard an
 * objective claim: a trace PRESENT but malformed refuses the whole ledger
 * (`refused` — objective satisfaction is impossible behind a trace this
 * runtime cannot verify, never silently downgraded to "no loop"). Malformed
 * includes an aligned result whose nested executor payload is absent or
 * non-object for ANY status (production `executeToolRequest` always nests
 * one), and a SUCCESS whose payload cannot hold the observation the tool
 * name claims (each evidence-bearing tool has a minimum real output shape;
 * args alone never stand in for the acquisition they requested); the trace
 * list is bounded by prefix truncation so the positional `call-<n>` ids keep
 * their exact alignment. Without a ledger the receipt gate is INERT —
 * satisfaction folds on the pre-#1627 presence-and-shape rule — but trusted
 * producer tags still govern which rows are merge-affecting (tagged
 * review-prompt/attention rows are non-gating; only untagged `legacy` rows
 * retain the old gating behavior). On an active ledger a claimed `satisfied`
 * objective row is credited only by VALIDATED RECEIPTS — never by a cited
 * call id, and never repaired from model prose. Malformed or stale
 * provenance stays reason-coded.
 */
import { ciReceiptIds, MAX_EVIDENCE_CHECKS, type HeadBoundCiEvidence } from "./required-check-ci.js";
import { corpusDiffCoveredFiles } from "../tools/coverage.js";
import { FORGE_READ_TOOL } from "../platform/endpoint.js";
import { authoritativeRegistryPackageSlug, canonicalRegistryCatalogImageIdentity, dependencyEvidenceObligationsForCall, isCanonicalSourceRepoIdentity, registryDocumentSourceRepo, registryRedirectSourceMapping, sourceRepoSurfaceIdentity, type DependencyEvidenceObligation } from "../tools/dependency-evidence.js";
import { MAX_NPM_COMPARISONS, NPM_COMPARISONS_ARTIFACT_SCHEMA, registryVersionDocUrl } from "../context/npm-package-provenance.js";

export type { DependencyEvidenceObligation };

/** The single source of the stable short-id scheme: `call-<n>`, 1-based
 * execution order — the exact tokens the verdict corpus renders (#1627's
 * scheme, kept: the corpus/trace alignment must not move under #1657). */
export function executedCallId(position: number): string {
  return `call-${position}`;
}

/** Hard ceiling on the trace-derived receipts (the loop budget bounds real
 * runs far below this; the cap keeps a tampered or pathological artifact
 * bounded). Carried over from #1627 unchanged. */
export const MAX_EXECUTED_CALL_INDEX = 200;

/** Bounds on the derived (non-trace) receipt classes. */
export const MAX_CORPUS_DIFF_RECEIPTS = 50;
export const MAX_CI_RECEIPTS = MAX_EVIDENCE_CHECKS;
export const MAX_RECEIPT_PATHS = 10;
/** Bounded subject fields (UTF-16 code units, what `String#length` measures). */
export const MAX_RECEIPT_FIELD_LENGTH = 512;

/** Objective evidence kinds a receipt can carry. `discovery` receipts prove
 * enumeration happened, never content; `command` receipts prove an
 * allowlisted command ran — neither supports any requirement. */
export type EvidenceReceiptKind =
  | "source-read"
  | "corpus-diff"
  | "ci-check"
  | "web-fetch"
  | "web-search"
  | "discovery"
  | "command";

/** What the receipt's acquisition can support: `content` receipts (real
 * workspace/forge/corpus reads of a subject) support objective requirements;
 * `acquisition` receipts (web documents) support the dependency-evidence
 * gate; `discovery`/`command` receipts support nothing (#810's narrow read
 * rule is the precedent — a listing is not a read). */
export type EvidenceCapability = "content" | "acquisition" | "discovery" | "command";

/** Trust scope: where the acquisition's bytes came from. */
export type EvidenceTrustScope = "workspace" | "corpus-certified" | "forge" | "web" | "ci-gate";

/** Freshness: `head-bound` receipts were acquired against the exact reviewed
 * head (workspace reads of the exact-head checkout, byte-exact corpus diff
 * chunks, CI evidence pinned to the reviewed head, forge reads carrying the
 * reviewed sha). `unbound` receipts observed some other state (upstream web
 * documents, forge reads at an unpinned ref) — they never satisfy an
 * exact-head requirement. */
export type EvidenceFreshness = "head-bound" | "unbound";

export interface EvidenceReceiptSubject {
  path?: string;
  paths?: string[];
  repo?: string;
  url?: string;
  query?: string;
  ref?: string;
  checkName?: string;
  /** Dependency-evidence attribution of a web receipt's target (#1379's
   * URL/query-shape rules, one shared implementation). */
  obligations?: DependencyEvidenceObligation[];
  /** #1782: the bounded registry-artifact → source/build mapping
   * (canonical `host/owner/repo`) this receipt's acquisition establishes,
   * recorded ONLY for a `web_fetch` whose target is a canonical
   * registry-catalog document — the artifact→source relationship #1763
   * requires provenance to establish, carried on the receipt that proves
   * it so settlement binds the version-asserting cells through the mapping
   * instead of any surface that merely spells a segment of the identity. */
  sourceRepo?: string;
  /** #1782 (round 2): WHICH authority carries the retained mapping —
   * `"document"`: a claim read from the fetched BODY (`registryDocumentSourceRepo`),
   * only as trustworthy as the body's completeness (a clipped document may
   * hide a conflicting claim below the slice); `"redirect"`: the
   * registry host's OWN validated redirect chain to the repository-addressing
   * package page (`registryRedirectSourceMapping` over the executor-attested
   * `finalUrl`) — an executor-attested acquisition fact that body clipping
   * cannot invalidate. When a document claim and a redirect claim agree,
   * the mapping is redirect-attested. Absence (a pre-round-2 persisted
   * receipt) reads as `"document"`, the stricter authority. */
  sourceRepoVia?: "document" | "redirect";
}

export interface EvidenceReceipt {
  /** Stable id: `call-<n>` for trace receipts (the corpus-rendered id),
   * `corpus-diff:<path>` for corpus credit, `ci:<check name>` for CI rows. */
  id: string;
  kind: EvidenceReceiptKind;
  capability: EvidenceCapability;
  /** Acquisition status: an executor `ok` (or, for CI rows, a settled green
   * conclusion). A failed/errored acquisition is recorded, never credited. */
  acquired: boolean;
  /** Complete vs truncated: the executor's own `truncated` flag; corpus-diff
   * receipts are complete by the #921 byte-exact rule. */
  complete: boolean;
  freshness: EvidenceFreshness;
  trust: EvidenceTrustScope;
  subject: EvidenceReceiptSubject;
}

/** The ledger's own state:
 * - `unavailable` — no executed-call trace AND nothing code-owned derived
 *   (including standard-call and fork paths without derived facts): the gate is INERT and
 *   every fold keeps its pre-#1627 semantics byte-for-byte;
 * - `refused` — a trace was PRESENT but malformed: the gate is ACTIVE with
 *   nothing usable, so no objective satisfaction can discharge behind a
 *   trace this runtime cannot verify (#1634's fail-closed rule, carried
 *   over); distinct from `unavailable`, never silently conflated with it;
 * - `valid` — a parsed, bounded ledger; code-owned derived receipts make it
 *   valid even when no trace was present (#1821). */
export type EvidenceLedgerState = "unavailable" | "refused" | "valid";

export interface EvidenceLedger {
  state: EvidenceLedgerState;
  receipts: EvidenceReceipt[];
}

export interface EvidenceLedgerInput {
  /** The enforcement harness artifact's `tool_calls` trace ({tool, args,
   * status} entries in execution order, written by summarizeLoopOutcome). */
  toolCalls?: unknown;
  /** The index-aligned `tool_results` executor records (status + result
   * bodies with their own `truncated` flags). Required whenever toolCalls is
   * present: acquisition/completeness are validated against the executor's
   * own records, never inferred. */
  toolResults?: unknown;
  /** Assembler-certified corpus diff payloads (pr.diff(.smart).corpus-section.txt). */
  certifiedDiffPayloads?: readonly string[];
  /** The raw `pr.diff` the corpus chunks are verified against. */
  rawDiff?: string | null;
  /** Candidate repository paths eligible for corpus-diff credit. */
  candidatePaths?: readonly string[];
  /** The CI gate's head-bound evidence (null/absent = no CI receipts). */
  ciEvidence?: HeadBoundCiEvidence | null;
  /** #1821: the parsed `npm-package-comparisons.json` artifact — the run's
   * code-owned exact-published-package comparison facts (schema
   * `npm-package-comparisons/v1`). Anything the strict reader does not accept
   * contributes NOTHING (absent, never a guess). */
  npmPackageComparisons?: unknown;
  /** The exact head this review is bound to. */
  reviewedHeadSha?: string;
}

function boundedField(value: unknown, max: number = MAX_RECEIPT_FIELD_LENGTH): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

function normRelPath(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.trim().replace(/^\.\//, "").replace(/\/+$/, "");
}

function boundedPath(value: unknown): string {
  return boundedField(normRelPath(value));
}

// ---------------------------------------------------------------------------
// Identity extraction and boundary matching (moved verbatim from the
// #1627/#1634 `executed-calls.ts` — six review rounds of hardened exact-
// identity semantics, re-used by #1657 against receipt subject fields
// instead of raw argument digests).
// ---------------------------------------------------------------------------

/** `owner/repo` slug in a check text: both segments GitHub-name-shaped,
 * neither purely numeric/version-like, neither a stopword. */
const REPO_SLUG_RE = /\b([0-9a-z][0-9a-z_-]*(?:\.[0-9a-z][0-9a-z_-]*)*)\/([0-9a-z][0-9a-z_-]*(?:\.[0-9a-z][0-9a-z_-]*)*)\b/gi;
const SLUG_STOPWORDS: ReadonlySet<string> = new Set([
  "and", "or", "not", "the", "of", "to", "in", "on", "for", "with", "at", "by", "from",
]);

/** Exact version token (x.y.z with optional pre-release/build suffix). The
 * run is the FULL dotted-numeric run, ATOMIC on its boundaries (#1634
 * re-review rounds 4–6): every interior backtrack point is boundary-dirty,
 * so a version-shaped run the extractor cannot represent exactly yields NO
 * token rather than a truncating prefix. */
const EXACT_VERSION_RE = /\bv?(?<![0-9]\.)(\d+(?:\.\d+){2,}(?:[-+][0-9a-z.-]*[0-9a-z])?)(?![0-9a-z_+-]|\.\d)/gi;

/** The version-shaped dotted-numeric runs the extractor is accountable for;
 * an uncovered run refuses the row's identity (fail closed, never an
 * approximation). */
const VERSION_SHAPED_RUN_RE = /\d+(?:\.\d+){2,}/g;

/** Exact head/commit sha: full 40- or 64-hex, word-bounded. Short shas are
 * deliberately NOT identity (a 7-hex run collides with ordinary words). */
const HEAD_SHA_RE = /\b(?:[0-9a-f]{40}|[0-9a-f]{64})\b/gi;

/** Repository-relative path token: dot-extension-anchored, so it can only
 * be a file the check text names by name, never prose. */
const FILE_PATH_RE = /\b[a-z0-9_][a-z0-9_.-]*(?:\/[a-z0-9_.-]+)*\.(?:tsx?|mts|cts|mjs|cjs|jsx|py|rb|go|rs|java|kt|swift|c|h|cpp|hpp|cs|php|md|json|ya?ml|toml|lock|txt|sh|sql|astro|vue|svelte)\b/gi;

/** URL scheme + host prefix, stripped before identity extraction so a
 * check that names a URL requires the same `owner/repo` identity a forge
 * endpoint carries — not the host. */
const URL_PREFIX_RE = /\b(?:https?:\/\/)?(?:[a-z0-9-]+\.)*[a-z0-9-]+\.[a-z]{2,}\//gi;

/** The canonical identity key of a check text — the whitespace-normalized,
 * lowercased text both folds and this module derive a row's requirement
 * identity from. One function, one normalization. */
export function checkIdentityKey(check: string): string {
  return check.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * The exact identity tokens (package slugs, versions, head shas, named
 * files) an explicitly-objective row's supporting receipts must carry for
 * the receipt to bear on the row (#1657 review: this extraction runs ONLY
 * after the producer has tagged the row objective — it validates an
 * objective identity against receipts, it never decides whether the row is
 * material). Lowercase; deduplicated. `null`/`[]` are not produced here
 * anymore — callers only invoke this for `source-identity` rows, and a
 * version-shaped run the extractor cannot represent exactly yields no token
 * rather than a truncating prefix (the deterministic layer never
 * approximates an identity it cannot represent).
 */
function requirementIdentityTokens(checkKey: string): string[] {
  const stripped = checkKey.replace(URL_PREFIX_RE, " ");
  const tokens = new Set<string>();
  for (const match of stripped.matchAll(REPO_SLUG_RE)) {
    const [owner, repo] = [match[1] ?? "", match[2] ?? ""];
    if (/^\d+(\.\d+)*$/.test(owner) || /^\d+(\.\d+)*$/.test(repo)) continue;
    if (SLUG_STOPWORDS.has(owner.toLowerCase()) || SLUG_STOPWORDS.has(repo.toLowerCase())) continue;
    tokens.add(`${owner}/${repo}`.toLowerCase());
  }
  const versionMatches = [...stripped.matchAll(EXACT_VERSION_RE)];
  for (const match of versionMatches) tokens.add((match[1] ?? match[0])!.toLowerCase());
  for (const run of stripped.matchAll(VERSION_SHAPED_RUN_RE)) {
    const start = run.index!;
    const end = start + run[0].length;
    if (!versionMatches.some((m) => m.index! <= start && end <= m.index! + m[0].length)) return [];
  }
  for (const match of stripped.matchAll(HEAD_SHA_RE)) tokens.add(match[0]!.toLowerCase());
  for (const match of stripped.matchAll(FILE_PATH_RE)) tokens.add(match[0]!.toLowerCase());
  return [...tokens];
}

const VERSION_TOKEN_SHAPE_RE = /^\d+(?:\.\d+){2,}(?:[-+][0-9a-z.-]+)?$/;
const HEAD_SHA_TOKEN_SHAPE_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const VERSION_EXTEND_RE = /[0-9a-z_+-]/;
const SHA_EXTEND_RE = /[0-9a-z_]/;
const SEGMENT_EXTEND_RE = /[0-9a-z_.-]/;

function segmentBoundaryHolds(text: string, start: number, end: number): boolean {
  const before = start === 0 ? "" : text[start - 1]!;
  const after = end === text.length ? "" : text[end]!;
  return !SEGMENT_EXTEND_RE.test(before) && !SEGMENT_EXTEND_RE.test(after);
}

function shaBoundaryHolds(text: string, start: number, end: number): boolean {
  const before = start === 0 ? "" : text[start - 1]!;
  const after = end === text.length ? "" : text[end]!;
  return !SHA_EXTEND_RE.test(before) && !SHA_EXTEND_RE.test(after);
}

function versionBoundaryHolds(text: string, start: number, end: number): boolean {
  const after = end === text.length ? "" : text[end]!;
  if (VERSION_EXTEND_RE.test(after)) return false;
  if (after === "." && end + 1 < text.length && /\d/.test(text[end + 1]!)) return false;
  const before = start === 0 ? "" : text[start - 1]!;
  if (before === "" || !SHA_EXTEND_RE.test(before)) return true;
  return before === "v" && (start - 1 === 0 || !SHA_EXTEND_RE.test(text[start - 2]!));
}

/** Whether a receipt's identity string carries `token` as an EXACT identity:
 * boundary-delimited under the identity kind the token was extracted as
 * (version/SHA under their kind-specific boundary alone — authoritative;
 * slug/path under the segment boundary). A token that appears only inside a
 * longer identity is NOT carried. */
function identityCarriesToken(identity: string, token: string): boolean {
  if (identity === "" || token === "") return false;
  const asVersion = VERSION_TOKEN_SHAPE_RE.test(token.toLowerCase());
  const asSha = HEAD_SHA_TOKEN_SHAPE_RE.test(token.toLowerCase());
  const boundary = asVersion ? versionBoundaryHolds : asSha ? shaBoundaryHolds : segmentBoundaryHolds;
  return identityCarriesTokenUnderBoundary(identity, token, boundary);
}

/** The ONE occurrence walk over `identity` every exact-token carry shares:
 * `token` is carried at some occurrence iff the identity-kind's boundary
 * predicate holds there (never at a position inside a longer identity). */
function identityCarriesTokenUnderBoundary(
  identity: string,
  token: string,
  boundary: (text: string, start: number, end: number) => boolean,
): boolean {
  if (identity === "" || token === "") return false;
  const haystack = identity.toLowerCase();
  const needle = token.toLowerCase();
  let at = haystack.indexOf(needle);
  while (at !== -1) {
    if (boundary(haystack, at, at + needle.length)) return true;
    at = haystack.indexOf(needle, at + 1);
  }
  return false;
}

// ---------------------------------------------------------------------------
// Row evidence metadata (#1657 review): row class is TRUSTED PRODUCER
// METADATA, never inferred from prose. The classifier tags each row it
// emits (attention / objective-with-gate / review-prompt); rows without
// trustworthy metadata are `legacy` and keep pre-#1657 gating semantics.
// Identity extraction from text runs only AFTER a row is explicitly
// objective, solely to validate an objective identity against receipts —
// it never decides whether the row is material.
// ---------------------------------------------------------------------------

export type RequiredEvidenceRowClass = "attention" | "objective" | "review-prompt" | "legacy";
export type EvidenceGateKind = "ci-evidence" | "dependency-evidence" | "source-identity";

/** The trusted evidence tag a check producer declares for one row at
 * emission time. Attention rows carry no gate (they are attention signals,
 * not propositions); review-prompt rows carry no gate (semantic review
 * questions); objective rows carry an explicit gate kind, and — for
 * `dependency-evidence` — the obligation kinds the row asks to acquire. */
/** #1657 (review round 3): ONE trusted dependency update identity the
 * producer parsed into a row's scope — the exact dependency slug plus the
 * exact version tokens carried by the CHANGED dependency lines that
 * introduced it (the trustworthy old→new identity where the diff shape
 * carries one; empty where it does not).
 *
 * #1763: the scope is ecosystem-complete. An `image`/`chart` entry names a
 * canonical container-registry identity (registry host + repository path,
 * Docker Hub canonicalized to `docker.io/…` with `library/` stripped), and
 * `digests` carries the changed `sha256` digests (bare lowercase hex) when
 * the ref pins them. ABSENT `kind` is `npm` — every pre-#1763 artifact and
 * producer keeps npm semantics byte-for-byte (#1748's canonical-registry
 * provenance rule is the npm-kind rule; the image/chart provenance rule is
 * the canonical registry CATALOG binding, never a source-repo name match). */
export type DependencyScopeKind = "npm" | "image" | "chart";

export interface DependencyScopeEntry {
  slug: string;
  versions: string[];
  kind?: DependencyScopeKind;
  /** #1763: changed image-manifest digests (64-char lowercase hex, the
   * `sha256:` prefix stripped). Advisory/explanatory identity — the
   * version-asserting obligations bind `versions`, never these. */
  digests?: string[];
  /** Case-preserving version tokens from changed diff values. Presence marks
   * scope produced by a parser that preserves raw version authority. */
  raw_versions?: string[];
  /** #1636: set ONLY by the exact snapshot inventory for a primary direct
   * addition — no old version exists, so `release_delta` is inapplicable.
   * A one-version npm entry WITHOUT this marker is a diff-parsed manifest
   * identity and keeps the strict no-delta rule. */
  addition?: true;
}

/** The producer's dependency-scope parse result: either the COMPLETE
 * trustworthy identity set, or unavailable — the producer could not
 * establish it completely (unattributable changed lines, cap overflow,
 * truncated scan). `available: false` is its own state, never conflated
 * with "no dependencies changed"; both fail closed at the receipt seam. */
export type DependencyScopeResult =
  | { available: true; entries: DependencyScopeEntry[] }
  | { available: false };

const DEPENDENCY_SCOPE_MAX_ENTRIES = 20;
const DEPENDENCY_SCOPE_MAX_ENTRY_VERSIONS = 16;
const DEPENDENCY_SCOPE_SLUG_RE = /^[a-z0-9@/._-]{1,214}$/;
/** Exact version tokens only — the same shape `identityCarriesToken`
 * treats as a version identity (x.y.z with optional -suffix), so a
 * recorded version is checkable against receipts and a partial numeric
 * run never stands in for one. */
const DEPENDENCY_SCOPE_VERSION_RE = /^\d+(?:\.\d+){2,}(?:[-+][0-9a-z.-]+)?$/;
/** #1763: the SHORT dotted tag grammar container images/charts legitimately
 * pin (e.g. `7.2`) — accepted for `image`/`chart` entries ONLY (npm keeps
 * the exact rule above, #1748 semantics unchanged); on the receipt side
 * these match under the version-boundary rules (see
 * `dependencyVersionCarries`). */
const DEPENDENCY_SCOPE_IMAGE_VERSION_RE = /^\d+(?:\.\d+){1,}(?:[-+][0-9a-z.-]+)?$/;
/** #1763: the closed ecosystem-kind vocabulary (absent `kind` is `npm`). */
const DEPENDENCY_SCOPE_KINDS: ReadonlySet<string> = new Set(["npm", "image", "chart"]);
/** #1763: bare lowercase `sha256` manifest digests (prefix stripped). */
const DEPENDENCY_SCOPE_DIGEST_RE = /^[0-9a-f]{64}$/;
const DEPENDENCY_SCOPE_MAX_ENTRY_DIGESTS = 16;

/** Strict shape check for one persisted dependency-scope entry
 * (`{slug, versions[, kind][, digests]}`); hostile slug shapes (traversal
 * dots, option-like leads), non-exact version tokens, a kind outside the
 * closed vocabulary, and malformed digests are refused, never half-trusted.
 * The short dotted version grammar is accepted for `image`/`chart` kinds
 * only — an absent/`npm` entry keeps the exact x.y.z rule (#1748). */
function dependencyScopeEntryFromArtifact(value: unknown): DependencyScopeEntry | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "slug" && key !== "versions" && key !== "kind" && key !== "digests" && key !== "raw_versions" && key !== "addition") return null;
  }
  const slug = record.slug;
  if (typeof slug !== "string" || !DEPENDENCY_SCOPE_SLUG_RE.test(slug)
    || slug.includes("..") || slug.startsWith(".") || slug.startsWith("-")) return null;
  let kind: DependencyScopeKind | undefined;
  if (record.kind !== undefined) {
    if (typeof record.kind !== "string" || !DEPENDENCY_SCOPE_KINDS.has(record.kind)) return null;
    kind = record.kind as DependencyScopeKind;
  }
  const versions: string[] = [];
  if (record.versions !== undefined) {
    if (!Array.isArray(record.versions) || record.versions.length > DEPENDENCY_SCOPE_MAX_ENTRY_VERSIONS) return null;
    const versionRe = kind === "image" || kind === "chart"
      ? DEPENDENCY_SCOPE_IMAGE_VERSION_RE
      : DEPENDENCY_SCOPE_VERSION_RE;
    for (const version of record.versions) {
      if (typeof version !== "string" || !versionRe.test(version)) return null;
      versions.push(version);
    }
  }
  let raw_versions: string[] | undefined;
  if (record.raw_versions !== undefined) {
    if (!Array.isArray(record.raw_versions) || record.raw_versions.length > DEPENDENCY_SCOPE_MAX_ENTRY_VERSIONS) return null;
    raw_versions = [];
    for (const rawVersion of record.raw_versions) {
      const versionRe = kind === "image" || kind === "chart" ? DEPENDENCY_SCOPE_IMAGE_VERSION_RE : DEPENDENCY_SCOPE_VERSION_RE;
      if (typeof rawVersion !== "string" || !new RegExp(versionRe.source, "i").test(rawVersion)
        || !versions.includes(rawVersion.toLowerCase())) return null;
      raw_versions.push(rawVersion);
    }
  }
  let digests: string[] | undefined;
  if (record.digests !== undefined) {
    if (!Array.isArray(record.digests) || record.digests.length > DEPENDENCY_SCOPE_MAX_ENTRY_DIGESTS) return null;
    digests = [];
    for (const digest of record.digests) {
      if (typeof digest !== "string" || !DEPENDENCY_SCOPE_DIGEST_RE.test(digest)) return null;
      digests.push(digest);
    }
  }
  let addition: true | undefined;
  if (record.addition !== undefined) {
    if (record.addition !== true || versions.length !== 1) return null;
    addition = true;
  }
  return {
    slug,
    versions,
    ...(kind !== undefined ? { kind } : {}),
    ...(digests !== undefined ? { digests } : {}),
    ...(raw_versions !== undefined ? { raw_versions } : {}),
    ...(addition !== undefined ? { addition } : {}),
  };
}

/** Strict parser for persisted `dependency_scope`: the COMPLETE trusted
 * entry set or nothing. Callers preserve the producer tag with empty scope
 * on failure, preventing malformed authority from becoming legacy. */
export function dependencyScopeEntriesFromArtifact(value: unknown): DependencyScopeEntry[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > DEPENDENCY_SCOPE_MAX_ENTRIES) return null;
  const entries: DependencyScopeEntry[] = [];
  for (const raw of value) {
    const entry = dependencyScopeEntryFromArtifact(raw);
    if (entry === null) return null;
    entries.push(entry);
  }
  return entries;
}

export interface CheckEvidenceTag {
  rowClass: "attention" | "objective" | "review-prompt";
  gate: EvidenceGateKind | null;
  /** The dependency-evidence obligation kinds an objective
   * `dependency-evidence` row asks to acquire (validated per kind against
   * the ledger's attributed acquisition receipts). */
  obligations: DependencyEvidenceObligation[];
  /** #1657 (review round 3): the TRUSTED dependency update identity scope
   * the producer parsed for this row — the COMPLETE set of dependency
   * updates the PR's diff actually changes (exact slugs, plus the exact
   * old→new version identity where the diff shape carries one; #1763: plus
   * the ecosystem kind and changed image digests when present), extracted
   * ONLY from producer-recognized dependency surfaces. A receipt backs the
   * row only when, for every obligation kind the row demands, the
   * validated receipts JOINTLY cover EVERY entry — identity per the entry's
   * kind (npm: the exact slug, settled as provenance ONLY from the npm
   * registry document; image/chart: the registry identity, settled as
   * provenance ONLY from the canonical registry-catalog page), and the
   * changed version identity for the kinds that assert the update itself.
   * An acquisition about dependency B can never back dependency A's row,
   * and evidence for one package can never satisfy an aggregate row naming
   * several. ABSENT/EMPTY means the producer could not establish the
   * identity set completely: the row FAILS CLOSED — no kind-only or
   * partial-scope evidence ever credits it. */
  dependencyScope: DependencyScopeEntry[];
}

export interface CheckEvidenceTagWithText extends CheckEvidenceTag {
  /** The exact deterministic check text the tag belongs to (matched by the
   * same identity normalization the folds use). */
  text: string;
}

/** Build the tag index both folds resolve row classes through: exact
 * normalized check text → tag. Rows the producer did not tag are ABSENT
 * from the index — absence means `legacy`, never a prose guess. */
export function evidenceTagIndex(tags: readonly CheckEvidenceTagWithText[] | undefined): Map<string, CheckEvidenceTag> {
  const index = new Map<string, CheckEvidenceTag>();
  for (const tag of tags ?? []) {
    if (typeof tag?.text !== "string") continue;
    index.set(checkIdentityKey(tag.text), { rowClass: tag.rowClass, gate: tag.gate, obligations: tag.obligations, dependencyScope: tag.dependencyScope });
  }
  return index;
}

/** The tag for one check text, or `null` when the producer did not tag it
 * (the row is `legacy`). */
export function evidenceTagFor(check: string, index: Map<string, CheckEvidenceTag> | undefined): CheckEvidenceTag | null {
  return index?.get(checkIdentityKey(check)) ?? null;
}

// ---------------------------------------------------------------------------
// Ledger construction — receipts only from the run's own records.
// ---------------------------------------------------------------------------

/** The validated executor result envelope of one trace call (index-aligned
 * `tool_results`). `ok` comes from the envelope `status` (acquisition
 * authority); `truncated` is the completeness authority read from the
 * executor result PAYLOAD — production `executeToolRequest` reports caps
 * there, never on the envelope — and `payload` is that validated nested
 * object, guaranteed present for every accepted record. */
interface TraceResultRecord {
  ok: boolean;
  truncated: boolean;
  payload: Record<string, unknown>;
}

/** The executor's closed acquisition-status vocabulary: every result
 * envelope carries its own `status` and these are the only two outcomes the
 * executor produces (`executeToolRequest`). */
const TRACE_RESULT_STATUSES: ReadonlySet<string> = new Set(["ok", "error"]);

/**
 * Validate the aligned executor result of one trace call BEFORE any receipt
 * is constructed. The result envelope is the ACQUISITION authority: a record
 * the runtime cannot read must REFUSE the whole ledger (`null`), never
 * manufacture acquisition state from the call trace. `tool_calls.status` is
 * only the display mirror the harness derives from the envelope with a silent
 * error fallback; trusting it for a malformed result would let the call
 * trace alone stand in for an `acquired: true` receipt. Refusals: missing
 * entry, null/primitive/array, missing or non-string `status`, status
 * outside the closed vocabulary, a present-but-malformed completeness
 * flag (only an actual boolean states completeness — object or string never
 * silently counts as false), or a missing/malformed nested result payload.
 *
 * The nested `result` object is REQUIRED for every status: production
 * `executeToolRequest` nests every tool's own fields under `result` (the
 * envelope initializes `{tool, status: "error", result: {}}` and every
 * executor path, including the catch arm, writes an object payload). A
 * record whose payload is absent, null, a primitive, or an array is not a
 * record the runtime can read the observation from — accepting it would let
 * `{status: "ok"}` alone, with no evidence the executor produced anything,
 * stand in for acquisition. COMPLETENESS is a separate authority and lives
 * on the payload (`result.truncated`): production caps tool output when it
 * builds the payload and reports the clip there, so a truncated production
 * result must never normalize to `complete: true` because the envelope
 * carries no flag. An `outer` envelope `truncated` field is NOT the
 * production shape and is ignored as unknown. Absence of a payload flag
 * means the executor emitted the result without clipping; every
 * wrapper-level cap in the executor is required to report itself.
 */
function traceResultAt(results: readonly unknown[], index: number): TraceResultRecord | null {
  const raw = results[index];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.status !== "string" || !TRACE_RESULT_STATUSES.has(record.status)) return null;
  const payload = record.result;
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  const fields = payload as Record<string, unknown>;
  if (fields.truncated !== undefined && typeof fields.truncated !== "boolean") return null;
  return { ok: record.status === "ok", truncated: fields.truncated === true, payload: fields };
}

/** The minimum payload shape an evidence-bearing tool's SUCCESSFUL result
 * must carry for it to be an observation at all. Applied only to `ok`
 * records — an error payload is `{error}` by contract. "evidence": the
 * payload proves the executor produced the output the tool name claims.
 * "metadata": a legitimate non-content observation (a binary file read) —
 * real, but proving nothing about source text, so it never earns a
 * content-capability receipt. "invalid": a successful result whose payload
 * cannot contain the claimed output (absent, empty-of-shape, or wrong-
 * typed) — evidence state the runtime cannot read, so it REFUSES the whole
 * ledger like any other unreadable record; arguments alone never stand in
 * for the observation they asked for. Discovery/command tools get the
 * narrower real-output check; unknown tools (including relayed MCP names,
 * whose payloads the runtime cannot type) keep only the baseline object
 * check and stay discovery-only regardless. */
function evidencePayloadShape(
  tool: string,
  payload: Record<string, unknown>,
): "evidence" | "metadata" | "invalid" {
  switch (tool) {
    case "read_file":
    case "read_skill":
    case "web_fetch":
      return typeof payload.content === "string" ? "evidence" : "invalid";
    case "git_blame":
      return typeof payload.blame === "string" ? "evidence" : "invalid";
    case "git_grep":
      if (Array.isArray(payload.counts)) return "metadata";
      return Array.isArray(payload.matches) ? "evidence" : "invalid";
    case "repo_contents":
      if (payload.type === "file") {
        // A binary read is a real observation but never source-text
        // evidence: it must not masquerade as a complete content receipt.
        if (payload.binary === true) return "metadata";
        return typeof payload.content === "string" ? "evidence" : "invalid";
      }
      return payload.type === "directory" && Array.isArray(payload.entries) ? "evidence" : "invalid";
    case "gh_api":
      // Contents endpoints decode to `content` (text) or `binary: true`;
      // every other endpoint answers with the `response` body (which may
      // legitimately be empty). Endpoint arguments alone never prove the
      // API returned content.
      if (payload.binary === true) return "metadata";
      return typeof payload.content === "string" || typeof payload.response === "string"
        ? "evidence"
        : "invalid";
    case "web_search":
      return typeof payload.results === "string" ? "evidence" : "invalid";
    case "run_command":
      return typeof payload.stdout === "string" && typeof payload.stderr === "string"
        ? "evidence"
        : "invalid";
    case "find_files":
      return Array.isArray(payload.files) ? "evidence" : "invalid";
    case "list_tree":
      return Array.isArray(payload.entries) ? "evidence" : "invalid";
    case "git_log":
      return typeof payload.log === "string" ? "evidence" : "invalid";
    default:
      return "evidence";
  }
}

/** `owner/repo` from a forge API endpoint path: the two segments after
 * `repos/`, or the first two path segments when the endpoint addresses a
 * repository root. A shallower or deeper shape binds no repo identity. */
function forgeRepoFromEndpoint(endpoint: string): string {
  const path = endpoint.split(/[?#]/, 1)[0] ?? "";
  const segments = path.split("/").filter((segment) => segment !== "");
  const reposAt = segments.indexOf("repos");
  if (reposAt !== -1 && segments.length >= reposAt + 3) {
    return `${segments[reposAt + 1]}/${segments[reposAt + 2]}`.toLowerCase();
  }
  if (segments.length === 2) return `${segments[0]}/${segments[1]}`.toLowerCase();
  return "";
}

/** Forge endpoints whose success proves something about repository CONTENT
 * at an identity; other endpoints (issues, workflows, metadata) carry
 * `metadata` capability and support nothing. */
const FORGE_CONTENT_ENDPOINT_RE = /\/(?:contents|commits|compare|tags|releases|blame)\b|\/contents(?:\/|$)/;

function receiptForTraceCall(
  id: string,
  tool: string,
  args: Record<string, unknown>,
  result: TraceResultRecord,
  reviewedHeadSha: string,
): EvidenceReceipt | null {
  const path = boundedPath(args.path);
  switch (tool) {
    case "read_file":
    case "git_blame": {
      if (path === "") return null;
      return {
        id, kind: "source-read", capability: "content", acquired: result.ok, complete: result.ok && !result.truncated,
        freshness: "head-bound", trust: "workspace",
        subject: { path },
      };
    }
    case "git_grep": {
      if (args.mode === "counts" || Array.isArray(result.payload.counts)) {
        return {
          id, kind: "discovery", capability: "discovery", acquired: result.ok, complete: result.ok && !result.truncated,
          freshness: "head-bound", trust: "workspace", subject: {},
        };
      }
      const paths = new Set<string>();
      if (path !== "") paths.add(path);
      const matches = result.payload.matches;
      if (Array.isArray(matches)) {
        for (const line of matches.slice(0, 200)) {
          if (typeof line !== "string") continue;
          const match = /^(.+?):[0-9]+:/.exec(line);
          if (match) {
            const matched = boundedPath(match[1]);
            if (matched !== "") paths.add(matched);
          }
        }
      }
      if (paths.size === 0) return null;
      return {
        id, kind: "source-read", capability: "content", acquired: result.ok, complete: result.ok && !result.truncated,
        freshness: "head-bound", trust: "workspace",
        subject: { paths: [...paths].slice(0, MAX_RECEIPT_PATHS) },
      };
    }
    case "repo_contents": {
      if (path === "") return null;
      // Content capability requires the payload to carry readable file
      // content: a directory listing or a binary read proves discovery of
      // the path, not acquisition of its source text (#1657 round 11).
      const isFile = result.payload.type === "file" && typeof result.payload.content === "string";
      return {
        id, kind: isFile ? "source-read" : "discovery", capability: isFile ? "content" : "discovery",
        acquired: result.ok, complete: result.ok && !result.truncated,
        freshness: "head-bound", trust: "workspace",
        subject: { path },
      };
    }
    case "find_files":
    case "list_tree":
    case "git_log": {
      const target = boundedField(args.pattern) || path || boundedField(args.endpoint);
      return {
        id, kind: "discovery", capability: "discovery", acquired: result.ok, complete: result.ok && !result.truncated,
        freshness: "head-bound", trust: "workspace",
        subject: target !== "" ? { path: target } : {},
      };
    }
    case "read_skill": {
      if (path === "") return null;
      return {
        id, kind: "source-read", capability: "content", acquired: result.ok, complete: result.ok && !result.truncated,
        freshness: "head-bound", trust: "workspace",
        subject: { path },
      };
    }
    case "gh_api": {
      const endpoint = boundedField(args.endpoint);
      if (endpoint === "") return null;
      const repo = boundedField(forgeRepoFromEndpoint(endpoint), 256);
      const ref = boundedField(args.ref, 128);
      const identity = [endpoint, ref].join(" ");
      const headBound = reviewedHeadSha !== ""
        && identityCarriesToken(identity, reviewedHeadSha.toLowerCase());
      return {
        id, kind: "source-read",
        // An endpoint that ADDRESSES content is content-capable only when
        // the executor actually answered with a content or response body:
        // endpoint arguments alone never evidence the content they asked
        // for, and a decoded-binary contents payload carries no text.
        capability: FORGE_CONTENT_ENDPOINT_RE.test(endpoint)
          && (typeof result.payload.content === "string" || typeof result.payload.response === "string")
          ? "content"
          : "discovery",
        acquired: result.ok, complete: result.ok && !result.truncated,
        freshness: headBound ? "head-bound" : "unbound",
        trust: "forge",
        // #1726: the endpoint path carries the SAME dependency-evidence
        // attribution a web URL does (one shared implementation — see
        // `dependencyEvidenceObligationsForCall`): an upstream
        // release/advisory/provenance lookup through the forge API is the
        // acquisition the #1721 run actually made after its registry host
        // was refused, and the ledger must see it. The channel name comes
        // from the platform seam — this case IS the forge-read channel's
        // receipt builder (the tool names in this switch are the
        // capability-neutral tool catalog).
        subject: {
          ...(repo !== "" ? { repo } : {}),
          ...(ref !== "" ? { ref } : {}),
          url: endpoint.slice(0, MAX_RECEIPT_FIELD_LENGTH),
          obligations: dependencyEvidenceObligationsForCall(FORGE_READ_TOOL, args),
        },
      };
    }
    case "web_fetch": {
      const url = boundedField(args.url, 1024);
      if (url === "") return null;
      // #1782 (independent review blocker 1, round 2): a fetch of a canonical
      // registry-catalog document RETAINS the artifact→source/build mapping
      // the acquisition establishes, from ONE of two authorities:
      // - the registry host's OWN validated redirect chain (#1782 round 2):
      //   ghcr.io 303s a package path to the repository-addressing GitHub
      //   package page for exactly that artifact — an EXECUTOR-ATTESTED
      //   statement (every Location re-validated against the source-host
      //   allowlist by the hop loop) that needs no body at all, which is
      //   what makes the organic GHCR surface able to establish the mapping;
      // - a claim read from the fetched BODY (OCI source annotation /
      //   registry metadata field — the shared lexical rule), which attaches
      //   only when the body IS the canonical document: fetched with no
      //   redirect, redirected only to the SAME canonical identity, or along
      //   the ghcr chain the redirect rule itself matched. A registry that
      //   302s away to an unrelated page never launders that page's prose
      //   into a source claim.
      // Both read ONLY from a target canonicalizing to a registry catalog
      // identity for an exact artifact path; every other fetched surface's
      // body stays unread here. The chain outranks the body: page prose
      // (a repository description) is data and can never DOWNGRADE the
      // operator's own chain assertion, only corroborate it.
      const canonical = canonicalRegistryCatalogImageIdentity(url);
      const finalUrl = typeof result.payload.finalUrl === "string" ? result.payload.finalUrl : null;
      const redirectMapping = canonical !== null && finalUrl !== null
        ? registryRedirectSourceMapping(url, finalUrl)
        : null;
      const bodyIsCanonical = canonical !== null && (finalUrl === null
        || redirectMapping !== null
        || canonicalRegistryCatalogImageIdentity(finalUrl) === canonical);
      const documentMapping = canonical !== null && bodyIsCanonical && typeof result.payload.content === "string"
        ? registryDocumentSourceRepo(result.payload.content)
        : null;
      const sourceMapping = redirectMapping ?? documentMapping;
      const sourceRepoVia = sourceMapping === null
        ? undefined
        : redirectMapping !== null ? ("redirect" as const) : ("document" as const);
      return {
        id, kind: "web-fetch", capability: "acquisition", acquired: result.ok, complete: result.ok && !result.truncated,
        freshness: "unbound", trust: "web",
        subject: {
          url,
          obligations: dependencyEvidenceObligationsForCall(tool, args),
          ...(sourceMapping !== null ? { sourceRepo: sourceMapping, ...(sourceRepoVia !== undefined ? { sourceRepoVia } : {}) } : {}),
        },
      };
    }
    case "web_search": {
      const query = boundedField(args.query, 1024);
      if (query === "") return null;
      return {
        id, kind: "web-search", capability: "acquisition", acquired: result.ok, complete: result.ok && !result.truncated,
        freshness: "unbound", trust: "web",
        subject: { query, obligations: dependencyEvidenceObligationsForCall(tool, args) },
      };
    }
    case "run_command": {
      return {
        id, kind: "command", capability: "command", acquired: result.ok, complete: result.ok && !result.truncated,
        freshness: "head-bound", trust: "workspace",
        subject: {},
      };
    }
    default:
      // An unknown tool proves nothing this layer can name: recorded as
      // metadata-capability discovery, never credited.
      return {
        id, kind: "discovery", capability: "discovery", acquired: result.ok, complete: result.ok && !result.truncated,
        freshness: "unbound", trust: "workspace",
        subject: {},
      };
  }
}

/**
 * Build the evidence ledger from the run's own records (see the module
 * docstring). Strict: a PRESENT `tool_calls` trace whose shape this runtime
 * cannot parse — or whose aligned `tool_results` are missing or misaligned —
 * REFUSES the whole ledger (gate active, nothing usable, code-owned facts
 * included — nothing settles behind an unreadable trace); an absent or empty
 * trace is `unavailable` unless the run derived receipts from comparisons,
 * certified corpus diffs, or CI checks. Any derived receipt activates the
 * ledger regardless of trace presence. An over-cap trace is bounded by
 * PREFIX truncation so the 1-based positional ids keep their exact
 * alignment (#1627 m1). Never throws.
 */
export function buildEvidenceLedger(input: EvidenceLedgerInput): EvidenceLedger {
  // #1821 (review of #1825): code-owned comparison facts are the runtime's
  // own verified record and settle WITHOUT a tool trace — a no-tool or fork
  // run must not discard receipts it already holds.
  const derivedNpm = npmComparisonReceipts(input.npmPackageComparisons);
  const toolCalls = input.toolCalls;
  const tracePresent = Array.isArray(toolCalls) && toolCalls.length > 0;
  const reviewedHeadSha = (input.reviewedHeadSha ?? "").toLowerCase();
  const receipts: EvidenceReceipt[] = [];
  // #1836: code-owned receipts ACTIVATE the objective-row gate for the whole
  // ledger, so a no-trace run must derive the same corpus-diff and CI
  // receipts a trace-present run does — otherwise rows the run already
  // covered read as missing-receipt and newly reject.
  if (tracePresent) {
    const boundedCalls = toolCalls.length > MAX_EXECUTED_CALL_INDEX
      ? toolCalls.slice(0, MAX_EXECUTED_CALL_INDEX)
      : toolCalls;
    const toolResults = input.toolResults;
    if (!Array.isArray(toolResults) || toolResults.length < boundedCalls.length) {
      // The executor writes an index-aligned result per executed call; a
      // present trace without its aligned results cannot be validated —
      // refuse (fail closed), never infer acquisition state.
      return { state: "refused", receipts: [] };
    }
    for (let position = 0; position < boundedCalls.length; position++) {
      const entry = boundedCalls[position];
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
        return { state: "refused", receipts: [] };
      }
      const record = entry as Record<string, unknown>;
      if (typeof record.tool !== "string" || record.tool === "" || typeof record.status !== "string") {
        return { state: "refused", receipts: [] };
      }
      const args = record.args !== null && typeof record.args === "object" && !Array.isArray(record.args)
        ? record.args as Record<string, unknown>
        : {};
      const result = traceResultAt(toolResults, position);
      if (result === null) {
        // An aligned result the runtime cannot read is evidence of nothing —
        // refuse the whole ledger before constructing any receipt.
        return { state: "refused", receipts: [] };
      }
      if (result.ok && evidencePayloadShape(record.tool, result.payload) === "invalid") {
        // A SUCCESS whose payload cannot hold the observation the tool name
        // claims (the executor's minimum output shape is absent or wrongly
        // typed) is state the runtime cannot read — refuse the whole ledger
        // rather than credit the call's arguments with the acquisition they
        // merely requested.
        return { state: "refused", receipts: [] };
      }
      const receipt = receiptForTraceCall(executedCallId(position + 1), record.tool, args, result, reviewedHeadSha);
      if (receipt !== null) receipts.push(receipt);
    }
  }
  // Corpus-diff credit receipts (#921's byte-exact rule): a path whose
  // complete head diff rode a certified corpus payload was IN the reviewer's
  // context — head-bound, complete by construction.
  const payloads = (input.certifiedDiffPayloads ?? []).filter((payload) => typeof payload === "string" && payload !== "");
  const rawDiff = typeof input.rawDiff === "string" ? input.rawDiff : null;
  const candidatePaths = (input.candidatePaths ?? []).filter((path) => typeof path === "string" && path !== "");
  if (payloads.length > 0 && rawDiff !== null && rawDiff !== "") {
    for (const payload of payloads) {
      for (const path of corpusDiffCoveredFiles(payload, rawDiff, candidatePaths)) {
        if (receipts.some((receipt) => receipt.id === `corpus-diff:${path}`)) continue;
        if (receipts.length >= MAX_EXECUTED_CALL_INDEX + MAX_CORPUS_DIFF_RECEIPTS + MAX_CI_RECEIPTS) break;
        receipts.push({
          id: `corpus-diff:${path}`, kind: "corpus-diff", capability: "content",
          acquired: true, complete: true, freshness: "head-bound", trust: "corpus-certified",
          subject: { path },
        });
      }
    }
  }
  // CI receipts: the gate's head-bound check rows, as objective acquisition
  // records. Satisfaction still flows ONLY through the #1612 reconciliation
  // (scope/identity rules live there); the receipts make the acquisition
  // state machine-readable for the #1656 disposition surface.
  const ci = input.ciEvidence ?? null;
  if (ci !== null) {
    const checks = ci.checks.slice(0, MAX_CI_RECEIPTS);
    const ids = ciReceiptIds(checks);
    for (const [index, check] of checks.entries()) {
      receipts.push({
        id: ids[index]!, kind: "ci-check", capability: "acquisition",
        acquired: check.state === "success" && (check.conclusion === null || check.conclusion === "success"),
        complete: true,
        freshness: reviewedHeadSha !== "" && ci.headSha.toLowerCase() === reviewedHeadSha ? "head-bound" : "unbound",
        trust: "ci-gate",
        subject: { checkName: check.name },
      });
    }
  }
  // #1821 (independent review): code-owned exact-published-package comparison
  // receipts. The npm provenance phase compared both integrity- and manifest-
  // verified published trees for a slug's exact old→new transition WITHOUT a
  // Git tag; that fact must reach the settlement contract, not just the
  // advisory corpus section (organic #1819: exact version documents and a
  // successful tarball comparison, no tag/compare, and the mandatory
  // release-delta row stayed unsettled because ordinary version-doc fetches
  // attribute provenance only). Each verified comparison contributes one
  // receipt per exact version document, targeting the canonical registry URL
  // the run actually read — the #1748 authoritative-document identity for the
  // slug — attributed `release_delta` because the CODE (not a lexical URL
  // guess) established the compared old→new pair. Failed, mismatched, or
  // partial comparisons are absent from the artifact and credit nothing;
  // `security_advisory` is attributed only when the code's own registry
  // advisory lookup completed for that comparison.
  for (const receipt of derivedNpm) {
    if (receipts.some((existing) => existing.id === receipt.id)) continue;
    if (receipts.length >= MAX_EXECUTED_CALL_INDEX + MAX_CORPUS_DIFF_RECEIPTS + MAX_CI_RECEIPTS + MAX_NPM_COMPARISON_RECEIPTS) break;
    receipts.push(receipt);
  }
  if (!tracePresent && receipts.length === 0) return { state: "unavailable", receipts: [] };
  return { state: "valid", receipts };
}

/** Derived-receipt bound for the code-owned npm comparison class: the phase
 * caps comparisons at `MAX_NPM_COMPARISONS` and each verified comparison
 * yields at most two version-document receipts; the cap keeps a pathological
 * artifact bounded. */
export const MAX_NPM_COMPARISON_RECEIPTS = 2 * MAX_NPM_COMPARISONS;
const MAX_NPM_RECEIPT_SLUG_LENGTH = 214;
const MAX_NPM_RECEIPT_VERSION_LENGTH = 100;

/** Strict reader for the `npm-package-comparisons/v1` artifact → code-owned
 * receipts. Total and fail-closed: anything outside the exact schema (wrong
 * schema id, non-array `verified`, a non-object entry, an over-cap or
 * grammar-refused slug/version) is skipped — contributes nothing, never
 * refuses the ledger (the artifact is this runtime's own record; the trace
 * refusal rule belongs to the trace). */
function npmComparisonReceipts(value: unknown): EvidenceReceipt[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return [];
  const record = value as Record<string, unknown>;
  // House strict-artifact rule: any key this runtime did not write makes the
  // WHOLE artifact absent (never partially trusted).
  for (const key of Object.keys(record)) {
    if (key !== "schema" && key !== "verified") return [];
  }
  if (record.schema !== NPM_COMPARISONS_ARTIFACT_SCHEMA) return [];
  const verified = record.verified;
  if (!Array.isArray(verified)) return [];
  const receipts: EvidenceReceipt[] = [];
  const seen = new Set<string>();
  for (const raw of verified) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    const entryKeys = Object.keys(entry).every((key) => key === "slug" || key === "oldVersion" || key === "newVersion" || key === "advisoriesChecked");
    if (!entryKeys) continue;
    if ("advisoriesChecked" in entry && entry.advisoriesChecked !== true) continue;
    const advisoriesChecked = entry.advisoriesChecked === true;
    // Reject, never fold: the producer writes canonical lowercase identity
    // fields, so an uppercase or padded field is not this runtime's record.
    // Case-folding here would credit a receipt for the folded version — a
    // release the registry may publish SEPARATELY from the raw spelling
    // (review of #1825).
    const canonicalField = (value: unknown): value is string =>
      typeof value === "string" && value !== "" && value === value.trim() && value === value.toLowerCase();
    if (!canonicalField(entry.slug) || !canonicalField(entry.oldVersion) || !canonicalField(entry.newVersion)) continue;
    const slug = entry.slug;
    const oldVersion = entry.oldVersion;
    const newVersion = entry.newVersion;
    if (slug.length > MAX_NPM_RECEIPT_SLUG_LENGTH || oldVersion.length > MAX_NPM_RECEIPT_VERSION_LENGTH || newVersion.length > MAX_NPM_RECEIPT_VERSION_LENGTH) continue;
    // Receipts ride the SAME canonical version-document grammar the phase
    // fetched through: anything it refuses produced no read and credits
    // nothing. A build-metadata version carries into the URL percent-encoded
    // (`1.0.0+build` → `…%2Bbuild`) while the trusted scope entry spells the
    // token with `+`, so the version carry never matches such an entry —
    // under-credit, fail-closed, never an over-credit.
    const oldUrl = registryVersionDocUrl(slug, oldVersion);
    const newUrl = registryVersionDocUrl(slug, newVersion);
    if (oldUrl === null || newUrl === null) continue;
    for (const [version, url] of [[oldVersion, oldUrl], [newVersion, newUrl]] as const) {
      if (receipts.length >= MAX_NPM_COMPARISON_RECEIPTS) break;
      const id = `npm-compare:${slug}@${version}`;
      if (seen.has(id)) continue;
      seen.add(id);
      receipts.push({
        id,
        kind: "web-fetch",
        capability: "acquisition",
        acquired: true,
        complete: true,
        // The registry answered at read time: upstream web state, not an
        // exact-head acquisition — the same freshness every web receipt has.
        freshness: "unbound",
        trust: "web",
        subject: { url, obligations: advisoriesChecked ? ["provenance", "release_delta", "security_advisory"] : ["provenance", "release_delta"] },
      });
    }
  }
  return receipts;
}

// ---------------------------------------------------------------------------
// Requirement evaluation (#1657): deterministic validation of a row's
// evidence state against the ledger. A receipt supports a requirement only
// when its validated objective fields match; receipts are shareable (no
// allocation); unrelated receipts never contribute.
// ---------------------------------------------------------------------------

/** Reason-coded provenance state of one row against the ledger (disclosed
 * on the coverage and obligation artifacts for the #1656 disposition
 * surface; never model text). */
export type RowEvidenceStateValue =
  | "not-required"      // review-prompt/attention row: no receipt demand.
  | "no-ledger"         // no trace and nothing code-owned derived: the gate is inert (pre-#1627).
  | "trace-refused"     // trace present but unparseable: nothing is verifiable (fail closed).
  | "receipt-backed"    // validated receipts jointly cover the requirement.
  | "receipt-absent"    // no receipt carries any of the requirement's identity/kind.
  | "receipt-mismatch"  // relevant receipts exist but none covers the requirement exactly.
  | "receipt-unverified"; // relevant receipts exist but are unacquired/incomplete/unbound.

export interface RowEvidenceState {
  rowClass: RequiredEvidenceRowClass;
  gate: EvidenceGateKind | null;
  state: RowEvidenceStateValue;
  /** The ids of the receipts that jointly support the requirement (bounded,
   * deterministic order). Empty unless `receipt-backed`. */
  receipts: string[];
  /** #1822: the dependency-evidence cells (obligation kind × scope entry) the
   * validated receipts do NOT cover, as bounded `kind:slug` identities.
   * Empty for every gate but `dependency-evidence` and for a covered row —
   * the aggregate `receipt-absent`/`receipt-unverified`/`receipt-mismatch`
   * state alone cannot name WHICH acquisition the row still lacks. Never
   * carries provider payload text: the kind is the closed obligation
   * vocabulary, the slug comes from the trusted producer scope parse. */
  uncoveredCells: readonly string[];
}

/** Cap on the disclosed uncovered-cell list and on one disclosed slug. */
const MAX_UNCOVERED_CELLS = 12;
const MAX_UNCOVERED_CELL_CHARS = 120;

/**
 * #1822 (round 2): the ONE grammar a disclosed uncovered-cell identity may
 * carry — a closed obligation kind, a colon, and a slug from the SAME
 * character class the trusted scope parse accepts (`DEPENDENCY_SCOPE_SLUG_RE`
 * — lowercase, no whitespace, no control characters, no backticks). The
 * producer builds cells through `uncoveredCellIdentity` (hostile or
 * unparseable input yields NO cell, never a rendered one — the completeness
 * bullets ride the review body UNFENCED), the artifact writer filters
 * through it, and the strict artifact readers re-validate the persisted
 * bytes against it: a run-dir file is a file any earlier tool could have
 * written.
 */
export const UNCOVERED_CELL_RE = /^(?:provenance|release_delta|security_advisory):[a-z0-9@/._-]{1,120}$/;

/** Bound one uncovered cell identity: `kind:slug`, both producer-trusted.
 * A cell the shared grammar cannot express is DROPPED — a diagnostic never
 * publishes content the validation boundary would refuse. */
function uncoveredCellIdentity(kind: DependencyEvidenceObligation, entry: DependencyScopeEntry): string | null {
  const cell = `${kind}:${entry.slug.slice(0, MAX_UNCOVERED_CELL_CHARS)}`;
  return UNCOVERED_CELL_RE.test(cell) ? cell : null;
}

const MAX_ROW_RECEIPT_IDS = 20;

/** #1657: the reason code a refused objective satisfaction carries, from
 * the row's validated evidence state. ONE mapping — the #750 completeness
 * fold and the #1381 obligation fold share it, so the same refused claim
 * carries the same reason code in both artifacts. */
export type ReceiptRefusalReason =
  | "trace-refused"
  | "receipt-unverified"
  | "receipt-mismatch"
  | "receipt-absent";

export function receiptRefusalReason(state: RowEvidenceState): ReceiptRefusalReason {
  switch (state.state) {
    case "trace-refused": return "trace-refused";
    case "receipt-unverified": return "receipt-unverified";
    case "receipt-mismatch": return "receipt-mismatch";
    default: return "receipt-absent";
  }
}

function receiptIdentityString(receipt: EvidenceReceipt): string {
  const subject = receipt.subject;
  return [
    subject.path,
    ...(subject.paths ?? []),
    subject.repo,
    subject.ref,
    subject.url,
    subject.query,
  ].filter((value): value is string => typeof value === "string" && value !== "").join(" ");
}

/** #1748/#1763: whether one receipt speaks about one trusted scope entry —
 * the generic segment-boundary token carry over the receipt's identity
 * string, OR the receipt's target being the entry's CANONICAL registry
 * document/catalog under the entry's ecosystem kind:
 * - `npm` (absent `kind`): `authoritativeRegistryPackageSlug` — the npm
 *   registry's own authoritative spelling, including the encoded scoped
 *   form `@scope%2Fpkg`, which carries no literal token (#1748);
 * - `image`/`chart` (#1763): `canonicalRegistryCatalogImageIdentity` — the
 *   registry's canonical catalog identity for the exact repository path,
 *   which binds even when the URL spells the artifact differently (Docker
 *   Hub's `/r/library/<name>` and `/_/<name>` surfaces canonicalize to
 *   `docker.io/<name>`);
 * - `image`/`chart` additionally bind through the SOURCE/BUILD mapping the
 *   artifact's canonical registry acquisition established (#1782, replacing
 *   the owner-segment carry): an image's release delta lives on the mapped
 *   source repository, whose URL never spells the registry-host-
 *   prefixed slug — a FETCHED `web_fetch` surface counts when the
 *   repository IT addresses (`sourceRepoSurfaceIdentity`) equals that
 *   mapping exactly, so settlement follows the canonical artifact→source
 *   relationship #1763 requires instead of any surface that merely spells
 *   the owner segment (`acme/<unrelated>` never settles
 *   `ghcr.io/acme/<image>`);
 * - on the SEARCH channel only, the registry identity's artifact-NAME or
 *   OWNER segment (`imageSearchQueryCarry`): a query is not an
 *   attacker-registerable surface, and an advisory lookup legitimately
 *   names the artifact rather than its owner.
 * #1782 (round 2, blocker 2): for an `image`/`chart` entry there is NO
 * generic full-slug token carry — the clause every npm cell keeps. Once a
 * mapping strong enough to establish provenance exists, #1763's negative
 * control ("unrelated image/repository evidence does not settle any row")
 * means an attacker-chosen page that merely SPELLS the complete slug plus
 * both versions (`evil.example/compare?dep=<slug>&…`) settles nothing
 * either: spelling strings is not the established artifact→source
 * relationship. The image/chart fetched surface binds through the
 * canonical registry document or the exact mapped repository — nothing
 * else. npm (absent-kind) entries keep the generic carry unchanged;
 * preserving the older npm residual is not a reason to carry it into the
 * stronger image contract.
 * Both image/chart extensions only ever feed the version-asserting cells'
 * candidate set; the provenance cell stays registry-document-bound and
 * additionally requires the retained source mapping.
 * Shared by the row-level identity gate and the per-cell candidate
 * derivation, so both stages agree on what counts as speaking about THIS
 * dependency. */
function receiptCarriesDependencyIdentity(
  receipt: EvidenceReceipt,
  entry: DependencyScopeEntry,
  sourceMapping: string | null,
): boolean {
  const url = receipt.subject.url ?? "";
  if (entry.kind === "image" || entry.kind === "chart") {
    if (canonicalRegistryCatalogImageIdentity(url) === entry.slug) return true;
    if (receipt.kind === "web-search") return imageSearchQueryCarry(receipt.subject.query ?? "", entry.slug);
    return sourceMapping !== null && imageMappedSourceCarry(receipt, sourceMapping);
  }
  if (identityCarriesToken(receiptIdentityString(receipt), entry.slug)) return true;
  return authoritativeRegistryPackageSlug(url) === entry.slug;
}

/** #1763 (carried forward by #1782): the SEARCH-channel carry for an
 * `image`/`chart` entry — a `web_search` query carries through the
 * registry identity's OWNER segment (three-plus-segment identities) or its
 * artifact-NAME segment (any identity, including the two-segment
 * official-Hub `docker.io/<name>` whose base-image advisories are exactly
 * this shape). A query is not an attacker-registerable surface, and an
 * advisory lookup names the ARTIFACT rather than its owner
 * (`"<name> <old> <new> advisory"`). FETCHED surfaces never carry a bare
 * segment: they bind through the established source mapping (below) or the
 * exact canonical registry document only (#1782 round 2 removed even the
 * full-slug token carry for image/chart entries). */
function imageSearchQueryCarry(query: string, slug: string): boolean {
  const segments = slug.split("/").filter((segment) => segment !== "");
  if (segments.length < 2) return false;
  if (segments.length >= 3 && identityCarriesToken(query, segments[1]!)) return true;
  return identityCarriesToken(query, segments[segments.length - 1]!);
}

/** #1782 (independent review blocker 2): whether a FETCHED acquisition
 * addresses the source/build repository the entry's canonical registry
 * document established — a `web_fetch` whose target URL canonicalizes to
 * exactly the mapped `host/owner/repo` (a compare/release/commit page OF
 * that repository). A forge-read carries through the endpoint's own repo
 * identity NOTHING here: the receipt records no forge HOST, so the
 * mapped `owner/repo` spelling on the review's forge could be satisfied
 * by a same-name mirror registered there while the mapping names another
 * forge — and with the #1782 round-2 removal of the generic full-slug
 * carry, a forge read now carries NOTHING at all for an image/chart entry;
 * an image run whose registry host was refused fails provenance closed
 * anyway (the mapping is only ever established by a web-fetch of the
 * canonical registry surface). A surface that merely SPELLS the
 * owner or artifact segment — `evil/<owner>`, `<owner>-alt/x`,
 * `acme/<unrelated>` — addresses a different repository and carries
 * nothing. */
function imageMappedSourceCarry(receipt: EvidenceReceipt, sourceMapping: string): boolean {
  return receipt.kind === "web-fetch"
    && sourceRepoSurfaceIdentity(receipt.subject.url ?? "") === sourceMapping;
}

/** #1782 (independent review blocker 1, round 2): the artifact→source/build
 * mapping ESTABLISHED for one `image`/`chart` entry from the given receipts:
 * the single distinct mapping carried by receipts that ARE the entry's
 * canonical registry surface — each mapping either claimed by the canonical
 * document's body or asserted by the registry host's own validated redirect
 * chain (see `sourceRepoVia`). No such claim → `null` (the mapping was
 * never proven, and nothing binds through it). Conflicting mappings across
 * catalog documents (a repacked or ambiguous artifact) → `null` — fail
 * closed, never pick the convenient mapping. The caller's pool decides
 * which claims are trustworthy: a body-claimed mapping only counts from a
 * complete document, a redirect-asserted one from any acquired fetch. */
function establishImageSourceMapping(
  receipts: readonly EvidenceReceipt[],
  entry: DependencyScopeEntry,
): string | null {
  if (entry.kind !== "image" && entry.kind !== "chart") return null;
  let mapping: string | null = null;
  for (const receipt of receipts) {
    if (receipt.kind !== "web-fetch" || receipt.subject.sourceRepo === undefined) continue;
    if (canonicalRegistryCatalogImageIdentity(receipt.subject.url ?? "") !== entry.slug) continue;
    if (mapping !== null && mapping !== receipt.subject.sourceRepo) return null;
    mapping = receipt.subject.sourceRepo;
  }
  return mapping;
}

/** Match raw spelling at original offsets; boundary characters are ASCII. */
function rawVersionCarries(identity: string, token: string): boolean {
  if (identity === "" || token === "") return false;
  const extendsVersion = (char: string): boolean => /^[0-9A-Za-z_+-]$/.test(char);
  const extendsSha = (char: string): boolean => /^[0-9A-Za-z_]$/.test(char);
  let at = identity.indexOf(token);
  while (at !== -1) {
    const end = at + token.length;
    const before = at === 0 ? "" : identity[at - 1]!;
    const after = end === identity.length ? "" : identity[end]!;
    const dottedContinuation = after === "." && /^[0-9A-Za-z]/.test(identity[end + 1] ?? "");
    const numericPrefix = before === "." && /[0-9]/.test(identity[at - 2] ?? "");
    const startsAtBoundary = !numericPrefix && (before === "" || !extendsSha(before)
      || (before.toLowerCase() === "v" && (at === 1 || !extendsSha(identity[at - 2]!))));
    if (!extendsVersion(after) && !dottedContinuation && startsAtBoundary) return true;
    at = identity.indexOf(token, at + 1);
  }
  return false;
}

/** Whether the given receipts cover one trusted scope entry under one
 * obligation kind. Every candidate receipt must speak about the dependency
 * as an EXACT identity (kind-appropriate boundaries, never a substring —
 * `receiptCarriesDependencyIdentity`); beyond that the kind decides:
 * - `provenance` asserts WHO publishes the dependency. The canonical-source
 *   rule settles it, ONE rule per ecosystem:
 *   - `npm` (absent kind, #1748): slug identity alone never proves it — any
 *     repo on a forge under ANY owner, and any same-named artifact on a
 *     different registry, is registrable by an attacker and carries the
 *     slug identity without being the canonical publisher/source (native
 *     review 5979924243: with a wildcard forge-read allowlist, an
 *     attacker-created same-named repository satisfied the row).
 *     Provenance settles only from a receipt whose own acquisition target
 *     IS the dependency's authoritative registry document —
 *     `authoritativeRegistryPackageSlug` (the shared lexical rule) must
 *     name exactly this slug.
 *   - `image`/`chart` (#1763, the same rule on the container side): a
 *     same-named repository/image under any OTHER owner, a forge read, or
 *     a search query is exactly as registrable — provenance settles only
 *     from a `web-fetch` receipt whose target IS the canonical
 *     registry-catalog page for the exact artifact path —
 *     `canonicalRegistryCatalogImageIdentity` (the shared lexical rule)
 *     must name exactly this slug. #1782 (independent review blocker 1):
 *     the catalog URL alone proves the registry SERVES the artifact, never
 *     which repository BUILDS it, so the same receipt must also carry the
 *     bounded source/build mapping, established by either authority: the
 *     registry host's OWN validated redirect chain to the repository-
 *     addressing GitHub package page for exactly this artifact (executor-
 *     attested, body-independent — the organic GHCR shape, round 2), or a
 *     claim `registryDocumentSourceRepo` read from the canonical
 *     document's own body (OCI `org.opencontainers.image.source`
 *     annotation, registry metadata field). The mapping must be
 *     unambiguous across every catalog receipt in the pool. A surface
 *     establishing NEITHER (a bare OCI index that answers in place, a
 *     mirror, a repack) settles nothing — #1763's required fail-closed.
 *   The rule is channel-neutral either way: it inspects the receipt's
 *   target identity, so a forge-read receipt (`gh_api`) and a forge-facing
 *   web fetch can never satisfy it (a forge serves no registry document
 *   for a dependency slug), and a search query is not a document — both
 *   stay attributed acquisitions that credit nothing here. When no receipt
 *   presents the canonical surface, the cell stays uncovered
 *   (`receipt-mismatch` beside verified same-slug acquisitions,
 *   `receipt-absent`/`receipt-unverified` otherwise) — missing or
 *   unprovable canonical identity is fail-closed, never inferred from
 *   model prose.
 * - `release_delta` asserts the old→new pair — the candidates must JOINTLY
 *   carry EVERY captured changed version, so one side alone (e.g. the old
 *   end of a wrong-range compare link) never covers. #1636: an npm entry
 *   with exactly one version is a snapshot-proven primary ADDITION — no
 *   old→new delta exists, so the delta cell does not apply to it
 *   (provenance and the advisory range still bind); image/chart one-sided
 *   entries keep the strict no-delta rule;
 * - `security_advisory` binds the version RANGE the changed update actually
 *   covers — the candidates must JOINTLY carry EVERY captured changed
 *   version too: an advisory check naming only the old version proves
 *   nothing about the updated one. This binds ACQUISITION provenance to the
 *   captured range only; it is never semantic vulnerability proof.
 * Every receipt channel must carry the scope's exact raw version spelling;
 * code-owned npm comparisons receive no normalized-case exemption.
 * A VERSIONLESS entry (no captured changed-version identity — the parser
 * emits one for re-resolution-only changes) backs `provenance` alone: the
 * registry document proves WHO the dependency is, never an exact old→new
 * delta nor an updated version range, so the version-asserting kinds stay
 * uncovered rather than crediting a kind-matched acquisition of the right
 * slug. A ONE-SIDED entry likewise certifies no `release_delta` (a delta
 * needs both endpoints); an advisory range may legitimately be one-endpoint
 * (an added package's updated version IS the captured range). */
function dependencyCellCovered(
  receipts: readonly EvidenceReceipt[],
  kind: DependencyEvidenceObligation,
  entry: DependencyScopeEntry,
  sourceMapping: string | null,
): boolean {
  // #1636: an npm entry carrying the snapshot inventory's `addition`
  // marker is a proven primary addition — no old version exists, so no
  // old→new delta can be demanded and none is needed: the cell is
  // inapplicable before any receipt is consulted (provenance and the
  // advisory range still bind their own cells). One-version entries
  // WITHOUT the marker never reach this inapplicability.
  if (kind === "release_delta" && entry.kind === undefined && entry.addition === true && entry.versions.length === 1) return true;
  const candidates = receipts.filter((receipt) => (receipt.subject.obligations ?? []).includes(kind)
    && receiptCarriesDependencyIdentity(receipt, entry, sourceMapping));
  if (candidates.length === 0) return false;
  if (kind === "provenance") {
    // The canonical-source rule — see the kind doc above. A web-fetch
    // receipt whose target is the authoritative npm registry document (npm
    // entries) or the canonical registry-catalog page (image/chart
    // entries) FOR this exact identity is the binding evidence; every
    // other attributed acquisition (forge reads, source-repo fetches,
    // searches) stays a candidate that covers nothing.
    if (entry.kind === "image" || entry.kind === "chart") {
      // #1782: the catalog document must ALSO carry the artifact→source
      // mapping the obligation text asks for ("publisher AND canonical
      // source repository"). No established mapping (no claim, an
      // unattributable claim, or conflicting claims) settles nothing.
      if (sourceMapping === null) return false;
      return candidates.some((receipt) => receipt.kind === "web-fetch"
        && canonicalRegistryCatalogImageIdentity(receipt.subject.url ?? "") === entry.slug
        && receipt.subject.sourceRepo === sourceMapping);
    }
    return candidates.some((receipt) => receipt.kind === "web-fetch"
      && authoritativeRegistryPackageSlug(receipt.subject.url ?? "") === entry.slug);
  }
  // #1657 (round 9): a version-asserting kind needs captured version
  // identity to assert at all. A versionless entry (re-resolution-only
  // change) can certify NEITHER kind, and EVERY one-sided entry —
  // image/chart, or a diff-parsed manifest addition the snapshots never
  // proved — certifies no release delta (the snapshot-proven addition case
  // is handled before the candidate gate above). A two-version npm entry
  // is always a real transition whose delta must be proven — never
  // inferred from the absence of an old version.
  if (kind === "release_delta") {
    if (entry.versions.length < 2) return false;
  } else if (entry.versions.length === 0) return false;
  // `release_delta` and `security_advisory` both bind the COMPLETE captured
  // changed-version identity: the candidate set covers a versioned entry
  // only when every captured version appears in it (one receipt may carry
  // several; several receipts may jointly cover). Advisory provenance names
  // the range the changed update actually covers — never one arbitrary
  // endpoint.
  // Older persisted scope has no case-preserving authority. Its normalized
  // tokens cannot establish case-sensitive package-version identity for trace evidence.
  const rawVersions = entry.raw_versions;
  return entry.versions.every((version) => {
    const rawMatches = rawVersions?.filter((raw) => raw.toLowerCase() === version) ?? [];
    return rawMatches.length === 1 && candidates.some((receipt) =>
      rawVersionCarries(receiptIdentityString(receipt), rawMatches[0]!));
  });
}

/** Settle a dependency-evidence row: for EVERY obligation kind the row
 * demands, the validated receipts must JOINTLY cover EVERY trusted scope
 * entry. Any combination of receipts may share the cover (no allocation;
 * one receipt may support several legitimate conclusions), but evidence
 * for one package can never satisfy an aggregate row that names several,
 * and a receipt about the wrong old→new version identity never covers a
 * versioned entry. */
function dependencyReceiptCoverage(
  ledger: EvidenceLedger,
  kinds: readonly DependencyEvidenceObligation[],
  scope: readonly DependencyScopeEntry[],
): { state: "receipt-backed" | "receipt-absent" | "receipt-mismatch" | "receipt-unverified"; receipts: EvidenceReceipt[]; uncoveredCells: readonly string[] } {
  const verified: EvidenceReceipt[] = [];
  const unverified: EvidenceReceipt[] = [];
  // #1782: the pool-wide artifact→source mappings. #1763 makes the
  // version-asserting rows of an image/chart entry bind through this
  // mapping, so a row's own obligation-filtered pool is not where it lives
  // (a release-delta-only row never carries the catalog receipt, which
  // attributes provenance) — it is established from the whole ledger.
  // SETTLEMENT uses mappings from the ledger's VERIFIABLE receipts only:
  // acquired, upstream trust, and COMPLETE when the mapping authority is a
  // document claim (a clipped document may hide a conflicting claim below
  // the slice). A REDIRECT-attested mapping survives body clipping by
  // design: the executor-validated Location chain, not the body, is the
  // evidence, and the organic registry page is larger than the fetch slice
  // every single time (#1782 round 2 — requiring an unclipped body here
  // would make the organic GHCR shape permanently unable to establish the
  // mapping, the exact false-INCOMPLETE #1763 exists to stop). The
  // full-ledger mapping additionally feeds the unverified-fill REASON-
  // CODING pass — a cell that would close beside a FAILED acquisition reads
  // `receipt-unverified`, never `receipt-backed` or a silent mismatch.
  const mappings = scope.map((entry) => establishImageSourceMapping(
    ledger.receipts.filter((receipt) => receipt.acquired
      && receipt.trust === "web"
      && (receipt.complete || receipt.subject.sourceRepoVia === "redirect")),
    entry,
  ));
  const fullMappings = scope.map((entry) => establishImageSourceMapping(ledger.receipts, entry));
  for (const receipt of ledger.receipts) {
    const attribution = receipt.subject.obligations ?? [];
    if (!kinds.some((kind) => attribution.includes(kind))) continue;
    // #1748/#1763: the identity gate is `receiptCarriesDependencyIdentity` —
    // the generic token carry, OR the receipt's target being the canonical
    // registry surface for the entry's kind (the npm registry document for
    // an npm entry, the canonical registry-catalog identity for an
    // image/chart entry; each a strictly STRONGER identity proof than the
    // literal carry, e.g. the scoped spelling `@scope%2Fpkg` or the Docker
    // Hub `/r/library/<name>` surface, which carry no literal slug token).
    // Each canonical clause returns non-null only for its own registry
    // vocabulary naming the identity exactly, so neither widens the gate to
    // another channel or target; an image/chart FETCHED surface additionally
    // passes only when it addresses the source/build repository the
    // entry's canonical registry document established (#1782 — no more
    // owner-segment carry), and a `web_search` query through its
    // name/owner segment; both extensions only ever feed the
    // version-asserting cells' candidate set.
    if (!scope.some((entry, index) => receiptCarriesDependencyIdentity(receipt, entry, fullMappings[index] ?? null))) continue;
    // #1726: an upstream acquisition is trustworthy whether it came through
    // the open web or through the forge API's validated read seam (`gh_api` —
    // the channel the #1721 run actually re-routed to when its registry host
    // was refused by the source-host allowlist). Both carry the upstream
    // state the dependency obligations ask about; acquisition and
    // completeness are still validated, and the identity boundaries below
    // are unchanged. (#1748: trust feeds the release-delta/advisory cells as
    // before — but the provenance cell additionally demands the canonical
    // registry binding, so a verified forge/source acquisition beside no
    // registry document reads `receipt-mismatch`, never `receipt-backed`.)
    // #1782 (round 2): the dependency-evidence pool credits ACQUISITION
    // facts, all of which are executor-attested — the tool, its target
    // URL/query (the identity and version carries read them, never the
    // fetched body), the validated redirect chain, and the 2xx status.
    // Body completeness is therefore NOT a pool gate here: the executor's
    // fixed fetch slice clips every real registry/repository HTML page, and
    // a clipped body has never been evidence for these cells — the one
    // place content IS evidence (a document-claimed source mapping) applies
    // its own completeness gate in `establishImageSourceMapping` above.
    // `complete` stays on the receipt itself (the #1657 round-10 honesty
    // rule: a clipped result never normalizes to complete) and every other
    // ledger consumer keeps using it; a FAILED acquisition still splits to
    // `unverified` and reason-codes `receipt-unverified`.
    if (receipt.acquired && (receipt.trust === "web" || receipt.trust === "forge")) {
      verified.push(receipt);
    } else {
      unverified.push(receipt);
    }
  }
  const uncovered: Array<{ kind: DependencyEvidenceObligation; entry: DependencyScopeEntry }> = [];
  for (const [index, entry] of scope.entries()) {
    for (const kind of kinds) {
      if (!dependencyCellCovered(verified, kind, entry, mappings[index] ?? null)) uncovered.push({ kind, entry });
    }
  }
  if (uncovered.length === 0) return { state: "receipt-backed", receipts: verified, uncoveredCells: [] };
  if (verified.length === 0) {
    return {
      state: unverified.length > 0 ? "receipt-unverified" : "receipt-absent",
      receipts: [],
      uncoveredCells: uncovered.slice(0, MAX_UNCOVERED_CELLS)
        .map((cell) => uncoveredCellIdentity(cell.kind, cell.entry))
        .filter((cell): cell is string => cell !== null),
    };
  }
  // An uncovered cell that the verified receipts plus an unverified
  // acquisition WOULD cover keeps `receipt-unverified`; verified-but-
  // partial coverage is a mismatch.
  const pool = [...verified, ...unverified];
  const unverifiedFill = uncovered.some((cell) => dependencyCellCovered(pool, cell.kind, cell.entry, fullMappings[scope.indexOf(cell.entry)] ?? null)
    && !dependencyCellCovered(verified, cell.kind, cell.entry, mappings[scope.indexOf(cell.entry)] ?? null));
  return {
    state: unverifiedFill ? "receipt-unverified" : "receipt-mismatch",
    receipts: [],
    uncoveredCells: uncovered
      .slice(0, MAX_UNCOVERED_CELLS)
      .map((cell) => uncoveredCellIdentity(cell.kind, cell.entry))
      .filter((cell): cell is string => cell !== null),
  };
}

function supportedIdentityReceipts(
  ledger: EvidenceLedger,
  tokens: readonly string[],
): { verified: EvidenceReceipt[]; relevant: EvidenceReceipt[] } {
  const verified: EvidenceReceipt[] = [];
  const relevant: EvidenceReceipt[] = [];
  for (const receipt of ledger.receipts) {
    if (receipt.capability !== "content") continue;
    const identity = receiptIdentityString(receipt);
    if (!tokens.some((token) => identityCarriesToken(identity, token))) continue;
    relevant.push(receipt);
    const headBound = receipt.freshness === "head-bound";
    if (receipt.acquired && receipt.complete && headBound) verified.push(receipt);
  }
  return { verified, relevant };
}

/** Validate one row's requirement against the ledger, from the row's TRUSTED
 * tag (producer metadata — `null` means the row is `legacy`, i.e. the
 * producer did not tag it, and it keeps pre-#1657 gating semantics with no
 * receipt demand). For an explicitly-objective row a `receipt-backed`
 * outcome is the ONLY crediting path for a claimed `satisfied`; every other
 * outcome keeps the row unresolved with its reason code. `ci-evidence` rows
 * return `receipt-absent` here by design: their settlement is owned by the
 * #1594/#1612 head-bound CI reconciliation, which runs after the fold and
 * writes its own `resolvedBy` provenance. (Exact-head freshness is validated
 * at receipt-build time — workspace reads and corpus chunks are head-bound
 * by construction, forge reads only when they carry the reviewed sha — so
 * the row evaluation needs no head parameter.) Identity extraction from the
 * check text happens ONLY here, for an explicitly-objective
 * `source-identity` row: it validates the tagged objective identity against
 * receipts and never decides whether the row is material. */
export function evaluateRowEvidence(
  tag: CheckEvidenceTag | null,
  check: string,
  ledger: EvidenceLedger | undefined,
): RowEvidenceState {
  const base: RowEvidenceState = {
    rowClass: tag?.rowClass ?? "legacy",
    gate: tag?.gate ?? null,
    state: "not-required",
    receipts: [],
    uncoveredCells: [],
  };
  // Only an explicitly-objective row has a receipt gate at all: attention
  // rows, review prompts, and legacy rows fold on the presence-and-shape
  // rule with no provenance demand.
  if (tag?.rowClass !== "objective") return base;
  if (ledger === undefined || ledger.state === "unavailable") return { ...base, state: "no-ledger" };
  if (ledger.state === "refused") return { ...base, state: "trace-refused" };
  if (tag.gate === "ci-evidence") return { ...base, state: "receipt-absent" };
  if (tag.gate === "dependency-evidence") {
    // #1657 (review rounds 2–3): without a COMPLETE trusted update identity
    // the producer could not establish WHAT this row's acquisition must be
    // about — fail closed: kind-only evidence never credits it, and
    // neither does evidence for a partial dependency set.
    if (tag.dependencyScope.length === 0 || tag.obligations.length === 0) return { ...base, state: "receipt-absent" };
    const coverage = dependencyReceiptCoverage(ledger, tag.obligations, tag.dependencyScope);
    return {
      ...base,
      state: coverage.state,
      receipts: coverage.state === "receipt-backed"
        ? coverage.receipts.slice(0, MAX_ROW_RECEIPT_IDS).map((receipt) => receipt.id)
        : [],
      uncoveredCells: coverage.state === "receipt-backed" ? [] : coverage.uncoveredCells,
    };
  }
  // source-identity: every exact identity token the row names must be
  // covered JOINTLY by validated head-bound content receipts — one receipt
  // may carry several tokens, several receipts may share the cover, and a
  // receipt that carries none of the row's identity never contributes.
  const tokens = requirementIdentityTokens(checkIdentityKey(check));
  const { verified, relevant } = supportedIdentityReceipts(ledger, tokens);
  if (verified.length > 0) {
    const covered = tokens.every((token) => verified.some((receipt) => identityCarriesToken(receiptIdentityString(receipt), token)));
    if (covered) {
      const supporting = verified.filter((receipt) => verified.length === 1
        || tokens.some((token) => identityCarriesToken(receiptIdentityString(receipt), token)));
      return { ...base, state: "receipt-backed", receipts: supporting.slice(0, MAX_ROW_RECEIPT_IDS).map((receipt) => receipt.id) };
    }
    return { ...base, state: "receipt-mismatch" };
  }
  return { ...base, state: relevant.length > 0 ? "receipt-unverified" : "receipt-absent" };
}

// ---------------------------------------------------------------------------
// Artifact surface for the #1656 disposition layer: the bounded ledger file
// (strict round-trip) and the per-row evidence projection.
// ---------------------------------------------------------------------------

/** The closed row-class vocabulary (`legacy` = the producer did not tag the
 * row; it keeps pre-#1657 gating semantics). */
export const REQUIRED_EVIDENCE_ROW_CLASSES: ReadonlySet<string> = new Set([
  "attention", "objective", "review-prompt", "legacy",
]);

/**
 * Strict parser for the producer's `must_check_evidence` rows
 * (classification artifact) and the candidate-row tag fields: an
 * unparseable ROW is DROPPED (that check falls back to `legacy` — gating,
 * pre-#1657 semantics — which is the fail-safe direction for coverage),
 * never guessed and never promoted to objective by its wording.
 */
export function checkEvidenceTagsFromArtifact(value: unknown): CheckEvidenceTagWithText[] {
  const tags: CheckEvidenceTagWithText[] = [];
  if (!Array.isArray(value)) return tags;
  for (const raw of value.slice(0, 100)) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
    const record = raw as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (key !== "text" && key !== "row_class" && key !== "gate" && key !== "obligations" && key !== "dependency_scope") continue;
    }
    if (typeof record.text !== "string" || record.text.trim() === "" || record.text.length > 1000) continue;
    if (typeof record.row_class !== "string" || !REQUIRED_EVIDENCE_ROW_CLASSES.has(record.row_class) || record.row_class === "legacy") continue;
    if (record.gate !== undefined && record.gate !== null
      && !(typeof record.gate === "string" && ["ci-evidence", "dependency-evidence", "source-identity"].includes(record.gate))) continue;
    const obligations: DependencyEvidenceObligation[] = [];
    if (record.obligations !== undefined) {
      if (!Array.isArray(record.obligations)) continue;
      let ok = true;
      for (const kind of record.obligations) {
        if (typeof kind !== "string" || !["provenance", "release_delta", "security_advisory"].includes(kind)) { ok = false; break; }
        obligations.push(kind as DependencyEvidenceObligation);
      }
      if (!ok) continue;
    }
    // Keep the objective tag on malformed scope, but remove all scope
    // authority: it remains gated and cannot settle dependency evidence.
    let dependencyScope: DependencyScopeEntry[] = [];
    if (record.dependency_scope !== undefined) {
      dependencyScope = dependencyScopeEntriesFromArtifact(record.dependency_scope) ?? [];
    }
    const rowClass = record.row_class as Exclude<RequiredEvidenceRowClass, "legacy">;
    // A tag claiming objective MUST carry its explicit gate kind; other
    // classes carry none.
    const gate = (record.gate ?? null) as EvidenceGateKind | null;
    if (rowClass === "objective" && gate === null) continue;
    if (rowClass !== "objective" && gate !== null) continue;
    tags.push({ text: record.text, rowClass, gate, obligations, dependencyScope });
  }
  return tags;
}

/** Snake_case artifact projection of one receipt (the persisted
 * `evidence-receipts.json` shape; subject fields omit empties). */
export function evidenceReceiptToArtifact(receipt: EvidenceReceipt): Record<string, unknown> {
  const subject: Record<string, unknown> = {};
  if (receipt.subject.path !== undefined) subject.path = receipt.subject.path;
  if (receipt.subject.paths !== undefined) subject.paths = receipt.subject.paths;
  if (receipt.subject.repo !== undefined) subject.repo = receipt.subject.repo;
  if (receipt.subject.url !== undefined) subject.url = receipt.subject.url;
  if (receipt.subject.query !== undefined) subject.query = receipt.subject.query;
  if (receipt.subject.ref !== undefined) subject.ref = receipt.subject.ref;
  if (receipt.subject.checkName !== undefined) subject.check_name = receipt.subject.checkName;
  if (receipt.subject.obligations !== undefined && receipt.subject.obligations.length > 0) {
    subject.obligations = receipt.subject.obligations;
  }
  if (receipt.subject.sourceRepo !== undefined) subject.source_repo = receipt.subject.sourceRepo;
  if (receipt.subject.sourceRepoVia !== undefined) subject.source_repo_via = receipt.subject.sourceRepoVia;
  return {
    id: receipt.id, kind: receipt.kind, capability: receipt.capability,
    acquired: receipt.acquired, complete: receipt.complete,
    freshness: receipt.freshness, trust: receipt.trust, subject,
  };
}

/** The bounded persisted ledger artifact (`evidence-receipts.json`). */
export function evidenceLedgerToArtifact(ledger: EvidenceLedger): Record<string, unknown> {
  return {
    version: 1,
    state: ledger.state,
    receipts: ledger.receipts.map(evidenceReceiptToArtifact),
  };
}

/** Defensive cap on the receipt vocabulary the trace may consult — the
 * ledger build already bounds every class far below this; the cap keeps a
 * corrupted (hand-built) ledger from inflating the set without bound. */
const MAX_TRACE_RECEIPT_TOKENS = 2048;

/**
 * #1753 (review): the bounded receipt-backed VOCABULARY the requirement
 * trace's satisfied-omission disclosure check may credit — the ids of
 * ACQUIRED HEAD-BOUND receipts (`call-<n>` for trace receipts, `ci:<check>`
 * for CI rows, `corpus-diff:<path>` for corpus credit) plus their subject
 * paths. Only HEAD-BOUND acquisitions prove anything about the reviewed
 * head: a web fetch/search or any unbound acquisition, however successful,
 * is not current-head evidence, so a satisfied row backed only by one keeps
 * the material path (the AI review's freshness finding). A recorded-but-
 * unacquired receipt is provenance of FAILURE, never credit (#1657: "a
 * receipt proves what the loop fetched" — a failed fetch fetched nothing).
 *
 * Subject-to-requirement RELEVANCE stays deliberately unchecked — which
 * acquisition supports which requirement is the reviewer's semantic
 * judgment, the same line the citation path draws (#1658: the validator
 * proves a citation resolves; it never judges what the cited code means).
 *
 * The state rides along so the trace's cross-check can never be looser than
 * the receipt gate's own semantics: `valid` credits exactly the token set;
 * `refused` (a present-but-malformed trace) credits nothing (#1634's
 * fail-closed rule — no objective satisfaction can discharge behind a trace
 * this runtime cannot verify); `unavailable` (no trace or derived receipts) credits nothing either — there is no acquisition record, so a
 * receipt-kind evidence claim names an acquisition this run provably never
 * made and can never self-authorize the advisory omission path.
 */
export function receiptVocabularyForTrace(ledger: EvidenceLedger): { state: EvidenceLedgerState; tokens: readonly string[] } {
  if (ledger.state !== "valid") return { state: ledger.state, tokens: [] };
  const tokens = new Set<string>();
  for (const receipt of ledger.receipts) {
    if (!receipt.acquired) continue;
    // Freshness gate: an unbound acquisition (web fetch/search, a CI row
    // not bound to the reviewed head) is not current-head evidence.
    if (receipt.freshness !== "head-bound") continue;
    tokens.add(receipt.id);
    const path = receipt.subject.path;
    if (typeof path === "string" && path !== "") tokens.add(path);
    for (const subjectPath of receipt.subject.paths ?? []) {
      if (typeof subjectPath === "string" && subjectPath !== "") tokens.add(subjectPath);
    }
    if (tokens.size >= MAX_TRACE_RECEIPT_TOKENS) break;
  }
  return { state: ledger.state, tokens: [...tokens].slice(0, MAX_TRACE_RECEIPT_TOKENS) };
}

const LEDGER_STATES: ReadonlySet<string> = new Set(["unavailable", "refused", "valid"]);
const RECEIPT_KINDS: ReadonlySet<string> = new Set([
  "source-read", "corpus-diff", "ci-check", "web-fetch", "web-search", "discovery", "command",
]);
const RECEIPT_CAPABILITIES: ReadonlySet<string> = new Set(["content", "acquisition", "discovery", "command"]);
const RECEIPT_FRESHNESS: ReadonlySet<string> = new Set(["head-bound", "unbound"]);
const RECEIPT_TRUST: ReadonlySet<string> = new Set(["workspace", "corpus-certified", "forge", "web", "ci-gate"]);
const RECEIPT_OBLIGATIONS: ReadonlySet<string> = new Set(["provenance", "release_delta", "security_advisory"]);

/** Strict round-trip reader for `evidence-receipts.json`: anything this
 * runtime did not write is `null` (absent, never a guess) — the same rule
 * the other run-dir artifacts' readers apply. */
export function evidenceLedgerFromArtifact(value: unknown): EvidenceLedger | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "version" && key !== "state" && key !== "receipts") return null;
  }
  if (record.version !== 1) return null;
  if (typeof record.state !== "string" || !LEDGER_STATES.has(record.state)) return null;
  if (!Array.isArray(record.receipts)) return null;
  const receipts: EvidenceReceipt[] = [];
  for (const raw of record.receipts) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
    const entry = raw as Record<string, unknown>;
    for (const key of Object.keys(entry)) {
      if (key !== "id" && key !== "kind" && key !== "capability" && key !== "acquired"
        && key !== "complete" && key !== "freshness" && key !== "trust" && key !== "subject") return null;
    }
    if (typeof entry.id !== "string" || entry.id === "" || entry.id.length > MAX_RECEIPT_FIELD_LENGTH) return null;
    if (typeof entry.kind !== "string" || !RECEIPT_KINDS.has(entry.kind)) return null;
    if (typeof entry.capability !== "string" || !RECEIPT_CAPABILITIES.has(entry.capability)) return null;
    if (typeof entry.acquired !== "boolean" || typeof entry.complete !== "boolean") return null;
    if (typeof entry.freshness !== "string" || !RECEIPT_FRESHNESS.has(entry.freshness)) return null;
    if (typeof entry.trust !== "string" || !RECEIPT_TRUST.has(entry.trust)) return null;
    const rawSubject = entry.subject;
    if (rawSubject === null || typeof rawSubject !== "object" || Array.isArray(rawSubject)) return null;
    const subjectRecord = rawSubject as Record<string, unknown>;
    for (const key of Object.keys(subjectRecord)) {
      if (key !== "path" && key !== "paths" && key !== "repo" && key !== "url" && key !== "query"
        && key !== "ref" && key !== "check_name" && key !== "obligations" && key !== "source_repo"
        && key !== "source_repo_via") return null;
    }
    const subject: EvidenceReceiptSubject = {};
    if (subjectRecord.path !== undefined) {
      if (typeof subjectRecord.path !== "string" || subjectRecord.path === "") return null;
      subject.path = subjectRecord.path;
    }
    if (subjectRecord.paths !== undefined) {
      if (!Array.isArray(subjectRecord.paths) || subjectRecord.paths.length === 0
        || subjectRecord.paths.length > MAX_RECEIPT_PATHS
        || !subjectRecord.paths.every((path) => typeof path === "string" && path !== "")) return null;
      subject.paths = subjectRecord.paths as string[];
    }
    for (const [key, target] of [["repo", "repo"], ["url", "url"], ["query", "query"], ["ref", "ref"], ["check_name", "checkName"]] as const) {
      const raw = subjectRecord[key];
      if (raw === undefined) continue;
      if (typeof raw !== "string" || raw === "") return null;
      (subject as Record<string, unknown>)[target] = raw;
    }
    if (subjectRecord.obligations !== undefined) {
      if (!Array.isArray(subjectRecord.obligations) || subjectRecord.obligations.length === 0
        || !subjectRecord.obligations.every((kind) => typeof kind === "string" && RECEIPT_OBLIGATIONS.has(kind))) return null;
      subject.obligations = subjectRecord.obligations as DependencyEvidenceObligation[];
    }
    if (subjectRecord.source_repo !== undefined) {
      // #1782: the one subject field with a canonical grammar re-enforces
      // it on reload — a ledger artifact this runtime did not write binds
      // nothing through a hand-shaped claim.
      if (typeof subjectRecord.source_repo !== "string" || !isCanonicalSourceRepoIdentity(subjectRecord.source_repo)) return null;
      subject.sourceRepo = subjectRecord.source_repo;
    }
    if (subjectRecord.source_repo_via !== undefined) {
      // #1782 round 2: the mapping authority is a closed vocabulary, and a
      // `redirect` attestation is exactly what exempts a body-clipped
      // catalog fetch from the document-completeness gate — a hand-shaped
      // or dangling via (no mapping to attest) refuses the artifact.
      if (subjectRecord.source_repo_via !== "document" && subjectRecord.source_repo_via !== "redirect") return null;
      if (subject.sourceRepo === undefined) return null;
      subject.sourceRepoVia = subjectRecord.source_repo_via;
    }
    receipts.push({
      id: entry.id,
      kind: entry.kind as EvidenceReceipt["kind"],
      capability: entry.capability as EvidenceReceipt["capability"],
      acquired: entry.acquired,
      complete: entry.complete,
      freshness: entry.freshness as EvidenceReceipt["freshness"],
      trust: entry.trust as EvidenceReceipt["trust"],
      subject,
    });
  }
  return { state: record.state as EvidenceLedger["state"], receipts };
}

/** The per-row evidence projection serialized onto the coverage and
 * obligation artifact rows (snake_case; `receipts` → `receipt_ids`; the
 * #1822 uncovered-cell gap rides only when the row is uncovered, through the
 * shared `UNCOVERED_CELL_RE` grammar — a corrupted in-memory state cannot
 * publish a cell the strict readers would refuse). */
export function rowEvidenceStateToArtifact(state: RowEvidenceState | undefined): Record<string, unknown> | undefined {
  if (state === undefined) return undefined;
  const uncoveredCells = state.uncoveredCells.filter((cell) => typeof cell === "string" && UNCOVERED_CELL_RE.test(cell));
  return {
    gate: state.gate,
    state: state.state,
    ...(state.receipts.length > 0 ? { receipt_ids: state.receipts } : {}),
    ...(uncoveredCells.length > 0 ? { uncovered_cells: uncoveredCells } : {}),
  };
}

/** #1657: the closed per-row evidence-gate vocabulary. */
const EVIDENCE_GATES: ReadonlySet<string> = new Set(["ci-evidence", "dependency-evidence", "source-identity"]);
/** #1657: the closed per-row evidence-state vocabulary (see
 * `RowEvidenceStateValue` above). */
const EVIDENCE_STATES: ReadonlySet<string> = new Set([
  "not-required", "no-ledger", "trace-refused", "receipt-backed", "receipt-absent", "receipt-mismatch", "receipt-unverified",
]);
/** #1657: read the per-row evidence projection back strictly (the shape
 * `rowEvidenceStateToArtifact` writes). `rowClass` comes from the row's own
 * `row_class` field. Anything else refuses the artifact. Exported as THE one
 * validator of this projection — the publish-side coverage readback
 * (`src/run/entrypoints.ts`) shares it, so the shape a writer produces and
 * the shape the reader accepts cannot drift apart (#1822 round 2). */
export function rowEvidenceStateFromArtifact(value: unknown, rowClass: RequiredEvidenceRowClass): RowEvidenceState | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "gate" && key !== "state" && key !== "receipt_ids" && key !== "uncovered_cells") return null;
  }
  if (record.gate !== null && !(typeof record.gate === "string" && EVIDENCE_GATES.has(record.gate))) return null;
  if (typeof record.state !== "string" || !EVIDENCE_STATES.has(record.state)) return null;
  let receipts: string[] = [];
  if (record.receipt_ids !== undefined) {
    if (!Array.isArray(record.receipt_ids) || record.receipt_ids.length > 20
      || !record.receipt_ids.every((id) => typeof id === "string" && id !== "")) return null;
    receipts = record.receipt_ids as string[];
  }
  // #1822: the bounded per-cell dependency gap — `kind:slug` identities in
  // the ONE shared `UNCOVERED_CELL_RE` grammar. Anything else is corruption,
  // not diagnostics; the row still reads, without a gap list.
  let uncoveredCells: string[] = [];
  if (record.uncovered_cells !== undefined) {
    if (!Array.isArray(record.uncovered_cells) || record.uncovered_cells.length > 12
      || !record.uncovered_cells.every((cell) => typeof cell === "string" && UNCOVERED_CELL_RE.test(cell))) return null;
    uncoveredCells = record.uncovered_cells as string[];
  }
  return {
    rowClass,
    gate: (record.gate === null ? null : record.gate) as RowEvidenceState["gate"],
    state: record.state as RowEvidenceState["state"],
    receipts,
    uncoveredCells,
  };
}
