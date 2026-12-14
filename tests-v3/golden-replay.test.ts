import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync, mkdtempSync, rmSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { startMockServer } from "./helpers.js";
import { runReview } from "../src/run/review.js";
import { runEnforcementFixture } from "../src/enforcement/fixture.js";
import { publishReview } from "../src/publish/publish.js";
import { isAlwaysNonBlockingCategory } from "../src/enforcement/verdict-policy.js";
import { KNOWN_SECRET_REDACTED, REDACTED_SOURCE } from "../src/context/redact.js";
import type {
  NativeReviewRequest,
  NativeReviewSurface,
  PublishPlatformApi,
} from "../src/platform/publish-api.js";
import type { PlatformReadAdapter } from "../src/platform/types.js";

const ROOT = resolve(__dirname, "..", "..");
const FIXTURES = join(ROOT, "tests", "fixtures", "golden-replay");

// #1660: fixture config keys that are really engine feature switches read
// from the run's environment (production maps action inputs into env).
const FIXTURE_ENV_KEYS: ReadonlyMap<string, string> = new Map([
  ["requirement-trace", "REQUIREMENT_TRACE"],
  ["publish-mode", "PUBLISH_MODE"],
]);

// #1238: the golden runtime must be able to reach the action's OWN source
// tree, because the gate-absence witness reads the implementation that
// actually runs. In production that tree is the action's install directory
// (GITHUB_ACTION_PATH); the replay points it at this repository. Set
// deterministically — the suite must not depend on the ambient value — and
// restored after the run.
const PREVIOUS_ACTION_PATH = process.env.GITHUB_ACTION_PATH;
process.env.GITHUB_ACTION_PATH = ROOT;
after(() => {
  if (PREVIOUS_ACTION_PATH === undefined) delete process.env.GITHUB_ACTION_PATH;
  else process.env.GITHUB_ACTION_PATH = PREVIOUS_ACTION_PATH;
});

// #1238: the workflow-side witness joins the reviewed repository's
// workflow steps to the action they invoke, so the replay must be able to
// name the action under review. The runner exports
// `GITHUB_ACTION_REPOSITORY` for the action that runs; the replay pins it
// to the action the fixtures pin in their `uses:` lines. Set
// deterministically — the suite must not depend on the ambient value — and
// restored after the run.
const PREVIOUS_ACTION_REPOSITORY = process.env.GITHUB_ACTION_REPOSITORY;
process.env.GITHUB_ACTION_REPOSITORY = "misospace/pr-reviewer-action";
after(() => {
  if (PREVIOUS_ACTION_REPOSITORY === undefined) delete process.env.GITHUB_ACTION_REPOSITORY;
  else process.env.GITHUB_ACTION_REPOSITORY = PREVIOUS_ACTION_REPOSITORY;
});

// #1240: the pinned-revision witness refuses to serve when the pinned action
// repository IS the repository under review — in production the runner
// exports that identity as `GITHUB_REPOSITORY`. Every replay here mocks the
// reviewed PR as `repo: "o/r"`, so the suite must pin the ambient identity
// to it and never inherit the ambient value: this repository's own CI sets
// it to exactly the pinned slug above, which would make the fail-closed
// same-repo refusal fire on every replay of a consumer pin.
const PREVIOUS_REPOSITORY = process.env.GITHUB_REPOSITORY;
process.env.GITHUB_REPOSITORY = "o/r";
after(() => {
  if (PREVIOUS_REPOSITORY === undefined) delete process.env.GITHUB_REPOSITORY;
  else process.env.GITHUB_REPOSITORY = PREVIOUS_REPOSITORY;
});

// Redaction marker tokens: a blocking claim that cites a token the PR's own
// source does not contain is a claim the evidence cannot support. The plain
// `[REDACTED]` placeholder is module-private (src/context/redact.ts:10), so it
// stays literal here; the other two markers are imported from the module that
// owns them.
const MARKERS = ["[REDACTED]", REDACTED_SOURCE, KNOWN_SECRET_REDACTED];

// Findings in the post-pipeline artifact carry no id. The set present IS the
// open set: thread enforcement re-emits unresolved prior threads and drops
// fixed ones, so "absent from the artifact" is the evidence of resolution.
interface ArtifactFinding {
  severity: string;
  category?: string;
  file?: string;
  line?: number;
  message: string;
  preliminary_finding?: unknown;
  thread_id?: string;
  capped_from?: unknown;
  ci_capped?: boolean;
  outside_diff?: boolean;
}

interface RecordedFinding { id?: string; message?: string; [k: string]: unknown; }

interface ThreadDispositionExpect {
  thread_id: string;
  disposition: string;
  evidence?: string | null;
}

interface GoldenExpect {
  verdict?: string;
  blocking_finding_ids?: string[];
  prior_blocker_status?: string;
  unsupported_blocking_claims?: number;
  supported_blocking_claims?: number;
  published_body_excludes?: string[];
  published_body_includes?: string[];
  /** #1660: strings asserted against the bodies the publish seam SUBMITTED
   * (the disposition render), where the recommendation line and the
   * withheld-approval gap notice live — not the review-stage markdown. */
  submitted_body_includes?: string[];
  /** #1095: the native review event the publish step submitted (APPROVE /
   * REQUEST_CHANGES / COMMENT) — the publication-path assertion for
   * requirement-trace replays. */
  native_event?: string;
  thread_dispositions?: ThreadDispositionExpect[];
  /** #1016: per-finding grounding status asserted when the production
   * source-verifier seam is wired in. Keys are finding ids (or message
   * prefixes for fabricated re-emissions). Forward-compatible: the
   * assertion is silent until #1016 lands — pre-#1016, no finding
   * carries `grounding_status`, so the assertion fails the case until
   * then, exactly like other #1016-pinned checks. */
  grounding_status?: Record<string, string>;
}

interface GoldenCase {
  file: string;
  name: string;
  status: "active" | "expected-failure";
  knownGap?: string | undefined;
  engine: "run-review" | "enforcement-fixture";
  pr: Record<string, unknown>;
  sourceFiles: Record<string, string>;
  recordedModelResponse?: Record<string, unknown> | undefined;
  /** #1660: scripted model turns served BEFORE the recorded verdict response,
   * in order (one per model request). Lets a replay record a native_loop
   * evidence turn (`tool_calls`) followed by the closing turn, so the loop's
   * stop reason is a real settlement instead of `no-tool-calls` — without it
   * every trace-enforcing replay degrades on investigation and can never
   * certify APPROVE, which is the very behavior under test. */
  modelTurns?: unknown[] | undefined;
  enforcement?: Record<string, unknown> | undefined;
  config: Record<string, string>;
  priorBlockerId?: string | undefined;
  secrets?: string[];
  expectedMismatchKeys?: string[] | undefined;
  /** #1240: the consumer-pinned revision the replay's pinned-revision witness
   * serves (fixture `pinned_action`): the exact commit SHA plus the action's
   * own bytes at that revision, keyed by repo-relative path. Absent means the
   * case has no pinned witness — exactly today's behavior. */
  pinnedAction?: { ref: string; files: Record<string, string> } | undefined;
  /** #1240: the executing build stamp the replay runs under (fixture
   * `executing_action_version`). Absent means the unstamped test build: no
   * revision scoping, exactly today's behavior. */
  executingActionVersion?: string | undefined;
  expect: GoldenExpect;
}

interface RefusedCase {
  file: string;
  name: string;
  status: "active" | "expected-failure";
  reason: string;
  expectRefusal?: string | undefined;
}

// #1240: the fixture's pinned-revision witness. Malformed values (a ref that
// is not a full 40-hex SHA, a files map that is not a plain object of
// strings) are treated as ABSENT — a fixture may never crash a replay.
function parsePinnedAction(raw: unknown): { ref: string; files: Record<string, string> } | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const candidate = raw as Record<string, unknown>;
  const ref = candidate.ref;
  if (typeof ref !== "string" || !/^[0-9a-f]{40}$/.test(ref)) return undefined;
  const files = candidate.files;
  if (files === null || typeof files !== "object" || Array.isArray(files)) return undefined;
  if (!Object.values(files as Record<string, unknown>).every((value) => typeof value === "string")) return undefined;
  return { ref, files: files as Record<string, string> };
}

// Contract gate: every validation failure is a refusal, never a replay.
// The head guard (stale-source-head) is a run-review-engine refusal only:
// a replay whose recorded head is not the fixture head would score a review
// the model never saw, so such a case can never be trusted.
function validateCase(raw: unknown): GoldenCase | { refusal: string } {
  const fx = (raw ?? {}) as Record<string, unknown>;
  if (fx.contract !== "golden-replay/v1") return { refusal: `bad-contract:${String(fx.contract)}` };
  const sourceHead = String(((fx.provenance ?? {}) as Record<string, unknown>).source_head ?? "");
  if (!/^[0-9a-f]{40}$/.test(sourceHead)) return { refusal: "bad-source-head" };
  if (fx.status !== "active" && fx.status !== "expected-failure") return { refusal: `bad-status:${String(fx.status)}` };
  if (fx.status === "expected-failure" && !fx.known_gap) return { refusal: "expected-failure-without-known-gap" };
  if (fx.engine !== "run-review" && fx.engine !== "enforcement-fixture") return { refusal: `bad-engine:${String(fx.engine)}` };
  const pr = (fx.pr ?? {}) as Record<string, unknown>;
  if (fx.engine === "run-review" && sourceHead !== String(pr.head_sha ?? "")) return { refusal: "stale-source-head" };
  return {
    file: "",
    name: String(fx.name ?? ""),
    status: fx.status as "active" | "expected-failure",
    knownGap: typeof fx.known_gap === "string" ? fx.known_gap : undefined,
    engine: fx.engine as "run-review" | "enforcement-fixture",
    pr,
    sourceFiles: (fx.source_files ?? {}) as Record<string, string>,
    recordedModelResponse: fx.recorded_model_response as Record<string, unknown> | undefined,
    modelTurns: Array.isArray(fx.model_turns) ? (fx.model_turns as unknown[]) : undefined,
    enforcement: fx.enforcement as Record<string, unknown> | undefined,
    config: (fx.config ?? {}) as Record<string, string>,
    priorBlockerId: typeof fx.prior_blocker_id === "string" ? fx.prior_blocker_id : undefined,
    secrets: Array.isArray(fx.secrets) ? (fx.secrets as unknown[]).filter((s): s is string => typeof s === "string") : [],
    expectedMismatchKeys: Array.isArray(fx.expected_mismatch_keys)
      ? ((fx.expected_mismatch_keys as unknown[]).filter((s): s is string => typeof s === "string"))
      : undefined,
    pinnedAction: parsePinnedAction(fx.pinned_action),
    executingActionVersion: typeof fx.executing_action_version === "string" ? fx.executing_action_version : undefined,
    expect: (fx.expect ?? {}) as GoldenExpect,
  };
}

export function loadGoldenFixtures(dir: string): { cases: GoldenCase[]; refusals: RefusedCase[] } {
  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  const cases: GoldenCase[] = [];
  const refusals: RefusedCase[] = [];
  for (const file of files) {
    const raw = JSON.parse(readFileSync(join(dir, file), "utf8")) as Record<string, unknown>;
    const name = String(raw.name ?? file);
    const status = raw.status === "expected-failure" ? "expected-failure" : "active";
    const expectRefusal = typeof raw.expect_refusal === "string" ? raw.expect_refusal : undefined;
    const v = validateCase(raw);
    if ("refusal" in v) { refusals.push({ file, name, status, reason: v.refusal, expectRefusal }); continue; }
    cases.push({ ...v, file, name: v.name || name });
  }
  return { cases, refusals };
}

function verdictBody(v: Record<string, unknown>): string {
  return JSON.stringify({
    id: "c1", object: "chat.completion", model: "m",
    choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify(v) }, finish_reason: "stop" }],
    usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
  });
}

// #1240: the consumer-pinned revision the case's `ghApi` seam serves: the
// exact commit SHA plus the action's own bytes at that revision.
type PinnedActionFixture = { ref: string; files: Record<string, string> };

// The action slug the harness pins (the module-level GITHUB_ACTION_REPOSITORY
// above): the only slug the pinned-revision witness serves.
const PINNED_ACTION_SLUG = "misospace/pr-reviewer-action";

function mockPlatform(pr: Record<string, unknown>, pinned?: PinnedActionFixture): PlatformReadAdapter {
  const headSha = String(pr.head_sha ?? "");
  const diff = String(pr.diff ?? "");
  const files = (pr.files as unknown[] | undefined) ?? [];
  const threads = (pr.threads as unknown[] | undefined) ?? [];
  // Optional linked-issue serving (#1095): fixture `pr.linkedIssues` entries
  // are raw GitHub issue objects, served by number so the requirement-ledger
  // extraction sees a real linked_issues source.
  const linkedIssues = Array.isArray(pr.linkedIssues) ? pr.linkedIssues as Array<Record<string, unknown>> : [];
  return {
    platform: "github",
    getPr: () => Promise.resolve({
      number: 1, title: String(pr.title ?? "t"), body: String(pr.body ?? ""),
      state: "open",
      draft: false,
      // #1660: same-repository identity. `deriveIsFork` treats a MISSING head
      // repo fail-closed as fork, and the objective approval-scope gate then
      // withholds native APPROVE (`approval_withheld`) from EVERY replay. The
      // organic failures this suite replays are same-repo PRs, so the mock
      // speaks the same identity; fork-specific goldens would override.
      head: { sha: headSha, ref: "feature", repo: { full_name: "o/r" } },
      base: { ref: "main", repo: { full_name: "o/r" } },
      user: { login: "someone" }, changed_files: files.length || 1,
      additions: 0, deletions: 0, html_url: "https://github.com/o/r/pull/1",
    }),
    getPrDiff: () => Promise.resolve(diff),
    listPrFiles: () => Promise.resolve({ ok: true, data: files }),
    getIssue: (_repo: string, issueNumber: string) => {
      const match = linkedIssues.find((issue) => String(issue.number) === String(issueNumber));
      return Promise.resolve(match !== undefined ? { ok: true, data: match } : { ok: false, error: "not served" });
    },
    listPrConversationComments: () => Promise.resolve({ ok: true, data: [] }),
    listReviewThreads: () => Promise.resolve({ ok: true, data: threads }),
    listPrReviewsPaginated: () => Promise.resolve({ ok: true, data: [] }),
    listIssueComments: () => Promise.resolve([]),
    listPrReviews: () => Promise.resolve([]),
    repoPermission: () => Promise.resolve(null),
    // #1663: the recorded fixtures' review threads are authored by the
    // action's own login; trusted authorship metadata (not the body marker)
    // is what lets their settlement re-evaluate them as bot findings.
    authenticatedIdentity: () => Promise.resolve("ai-pr-review"),
    // #1238/#1240: the pinned-revision witness fetches the action's own
    // manifest and gate implementation at the exact pinned commit through
    // the contents-API seam (`repos/<slug>/contents/<path>?ref=<sha>`).
    // Serve the fixture's bytes — base64, exactly the response shape the
    // witness decodes — only for the harness-pinned slug and the case's
    // pinned ref with a path the case provides; everything else keeps
    // failing closed exactly as before.
    ghApi: (endpoint: string) => {
      const match = new RegExp(
        `^repos/${PINNED_ACTION_SLUG.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/contents/(.+)\\?ref=([0-9a-f]{40})$`,
      ).exec(endpoint);
      if (pinned !== undefined && match !== null && match[2] === pinned.ref) {
        const content = pinned.files[match[1] ?? ""];
        if (content !== undefined) {
          return Promise.resolve({ data: { type: "file", content: Buffer.from(content, "utf8").toString("base64") } });
        }
      }
      return Promise.resolve({ error: "not served" });
    },
    externalChecks: () => Promise.resolve([]),
  } as unknown as PlatformReadAdapter;
}

// Capture-side stand-in for the real publish seam. upsertStickyComment takes
// (marker, body) in the real interface, so captured comments are bodies.
class MinimalPublishApi implements PublishPlatformApi {
  readonly platform = "github" as const;
  readonly nativeReviewSurface: NativeReviewSurface = { supported: true };
  readonly commitBindingSupported = true;
  submitted: NativeReviewRequest[] = [];
  comments: string[] = [];
  constructor(private readonly head: string) {}
  async getHeadSha() { return this.head; }
  async listIssueComments() { return []; }
  async upsertStickyComment(_marker: string, body: string) { this.comments.push(body); return { ok: true, created: true }; }
  async listReviews() { return []; }
  async listManagedInlineComments() { return { supported: true, complete: true, comments: [] }; }
  async retireInlineComment() { return true; }
  async createReview(request: NativeReviewRequest) { this.submitted.push(request); return { ok: true }; }
  async dismissReview() { return true; }
  async minimizedReviewIds() { return []; }
  async minimizeReview() { return true; }
  async unresolvedSupersededThreads() { return { ok: true, threads: [], hasNextPage: false }; }
  async resolveThread() { return true; }
  async removeLabel() { return true; }
  async requestReviewers(): ReturnType<PublishPlatformApi["requestReviewers"]> {
    return { ok: true, supported: true, requestedUsers: [], requestedTeams: [], alreadyRequestedUsers: [], alreadyRequestedTeams: [] };
  }
}

function backtickSpans(message: string): string[] {
  const out: string[] = [];
  for (const m of message.matchAll(/`([^`]+)`/g)) out.push(m[1] ?? "");
  return out;
}

function scoreClaims(findings: ArtifactFinding[], sourceFiles: Record<string, string>) {
  // Mirror the production policy: a category that can never block does not
  // count as blocking, whatever severity it carries.
  const blocking = findings.filter(
    (f) => (f.severity === "blocker" || f.severity === "major") && !isAlwaysNonBlockingCategory(f.category),
  );
  let unsupported = 0;
  let supported = 0;
  for (const f of blocking) {
    const content = f.file ? sourceFiles[f.file] : undefined;
    const tokens = MARKERS.filter((t) => f.message.includes(t));
    if (tokens.some((t) => content === undefined || !content.includes(t))) unsupported++;
    // A cited span only supports a claim when it looks like code rather than
    // prose: it must contain a space or an operator/punctuation character.
    // Bare identifiers and marker tokens do not.
    const spans = backtickSpans(f.message).filter((s) => s.length >= 4 && /[ <>=&|;()]/.test(s));
    if (content !== undefined && spans.some((s) => content.includes(s))) supported++;
  }
  return { blocking, unsupported, supported };
}

// Artifact findings carry no id: recover the recorded id by exact message
// equality. A match against nothing is a fabricated re-emission — represent
// it as a message prefix so it shows up in the diff.
function recoverBlockingIds(actual: ArtifactFinding[], recorded: RecordedFinding[]): string[] {
  const ids: string[] = [];
  for (const f of actual) {
    const match = recorded.find((r) => typeof r.message === "string" && r.message === f.message);
    ids.push(match && typeof match.id === "string" && match.id ? match.id : f.message.slice(0, 60));
  }
  return ids.sort();
}

function parseArtifact(enforcement: Record<string, unknown> | undefined): Record<string, unknown> {
  const art = enforcement?.artifact;
  if (typeof art === "string") { try { return JSON.parse(art); } catch { return {}; } }
  if (art && typeof art === "object") return art as Record<string, unknown>;
  return {};
}

function recordedFindings(c: GoldenCase): RecordedFinding[] {
  if (c.engine === "run-review") return (c.recordedModelResponse?.findings ?? []) as RecordedFinding[];
  return (parseArtifact(c.enforcement).findings ?? []) as RecordedFinding[];
}

interface CaseScore {
  verdict: string;
  unsupported: number;
  supported: number;
  priorStatus: string | null;
  mismatches: string[];
}

function scoreCase(
  c: GoldenCase,
  actualVerdict: string,
  findings: ArtifactFinding[],
  recorded: RecordedFinding[],
  published?: { reviewBody: string; submitted: string[]; submittedEvents: string[]; comments: string[]; stepOutput: string },
  threadDispositions?: Array<Record<string, unknown>>,
): CaseScore {
  const mismatches: string[] = [];
  const { blocking, unsupported, supported } = scoreClaims(findings, c.sourceFiles);
  const recovered = recoverBlockingIds(blocking, recorded);
  if (c.expect.verdict !== undefined) {
    const ok = c.expect.verdict === "comment" ? actualVerdict !== "request_changes" : c.expect.verdict === actualVerdict;
    if (!ok) mismatches.push(`verdict: expected ${c.expect.verdict}, got ${actualVerdict}`);
  }
  if (c.expect.blocking_finding_ids !== undefined) {
    const expected = [...c.expect.blocking_finding_ids].sort();
    if (JSON.stringify(expected) !== JSON.stringify(recovered)) {
      mismatches.push(`blocking_finding_ids: expected ${JSON.stringify(expected)}, got ${JSON.stringify(recovered)}`);
    }
  }
  // prior_blocker_status is only meaningful when the fixture names a prior
  // blocker. A re-emitted open finding carries the thread_id but a message
  // suffix, so message-equality id recovery misses it — the carried
  // thread_id is the reliable signal that the thread is still unresolved.
  const priorStatus = c.priorBlockerId
    ? (recovered.includes(c.priorBlockerId) || blocking.some((f) => f.thread_id === c.priorBlockerId) ? "open" : "resolved")
    : null;
  if (c.expect.prior_blocker_status !== undefined && c.expect.prior_blocker_status !== priorStatus) {
    mismatches.push(`prior_blocker_status: expected ${c.expect.prior_blocker_status}, got ${priorStatus ?? "n/a"}`);
  }
  if (c.expect.unsupported_blocking_claims !== undefined && c.expect.unsupported_blocking_claims !== unsupported) {
    mismatches.push(`unsupported_blocking_claims: expected ${c.expect.unsupported_blocking_claims}, got ${unsupported}`);
  }
  if (c.expect.supported_blocking_claims !== undefined && c.expect.supported_blocking_claims !== supported) {
    mismatches.push(`supported_blocking_claims: expected ${c.expect.supported_blocking_claims}, got ${supported}`);
  }
  // The settled disposition records the pipeline wrote to the final artifact,
  // compared as a sorted (thread_id, disposition, evidence) set.
  if (c.expect.thread_dispositions !== undefined) {
    const canonical = (d: Record<string, unknown>) =>
      `${String(d.thread_id ?? "")}:${String(d.disposition ?? "")}:${typeof d.evidence === "string" ? d.evidence : ""}`;
    const actual = (threadDispositions ?? []).map(canonical).sort();
    const expected = c.expect.thread_dispositions
      .map((d) => `${d.thread_id}:${d.disposition}:${d.evidence ?? ""}`)
      .sort();
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      mismatches.push(`thread_dispositions: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
  }
  // Published-body checks apply to the run-review engine only; enforcement
  // fixtures pass empty arrays and never publish. Fixture `secrets` are
  // excluded on every published surface in addition to explicit excludes.
  // The persisted step-output file (`runDir/o.txt`, where `GITHUB_OUTPUT` is
  // pointed by the harness) is the actual sink `formatReviewStepOutputs`
  // writes `review-markdown`/`findings` into (#1017 follow-up — the prior
  // review pass inspected `review-body.md` / native bodies / sticky
  // comments but never the file the runtime actually persists).
  if (c.engine === "run-review" && published) {
    const excludes = [...new Set([...(c.expect.published_body_excludes ?? []), ...(c.secrets ?? [])])];
    for (const v of excludes) {
      const where = [...(published.reviewBody.includes(v) ? ["review-body.md"] : [])]
        .concat(published.submitted.filter((b) => b.includes(v)).map(() => "submitted-review"))
        .concat(published.comments.filter((b) => b.includes(v)).map(() => "sticky-comment"))
        .concat(typeof published.stepOutput === "string" && published.stepOutput.includes(v) ? ["step_output"] : []);
      if (where.length) mismatches.push(`published_body_excludes: ${JSON.stringify(v)} found in ${where.join(", ")}`);
    }
    for (const v of c.expect.published_body_includes ?? []) {
      if (!published.reviewBody.includes(v)) mismatches.push(`published_body_includes: ${JSON.stringify(v)} missing from review-body.md`);
    }
    // #1660: the recommendation line and gap notices live in the body the
    // publish seam SUBMITS (the disposition render), not the review-stage
    // markdown. Agreement across both surfaces is part of what the 1660
    // goldens pin, so fixtures may assert against submitted bodies too.
    for (const v of c.expect.submitted_body_includes ?? []) {
      if (!published.submitted.some((b) => b.includes(v))) mismatches.push(`submitted_body_includes: ${JSON.stringify(v)} missing from submitted bodies`);
    }
  }
  if (c.expect.native_event !== undefined && published) {
    const events = (published as { submittedEvents?: string[] }).submittedEvents ?? [];
    const event = events.length > 0 ? events[events.length - 1] : "(none)";
    if (event !== c.expect.native_event) mismatches.push(`native_event: expected ${c.expect.native_event}, got ${event}`);
  }
  // #1016: forward-compatible grounding assertion. The recorded source tree
  // is committed in `replayRunReview` so when the production source-verifier
  // seam lands, the verified files match real bytes. Pre-#1016 the artifact
  // findings carry no `grounding_status` (the field is added by
  // `applyBlockerVerification`), so any expected mapping reads as a
  // mismatch — the golden's `status: expected-failure` is what keeps the
  // suite green until the companion fix merges.
  if (c.expect.grounding_status !== undefined) {
    for (const [id, expectedStatus] of Object.entries(c.expect.grounding_status)) {
      const recordedMatch = recorded.find((r) => typeof r.id === "string" && r.id === id);
      const findByRecordedId = (file: ArtifactFinding): boolean => {
        if (!recordedMatch || typeof recordedMatch.message !== "string") return false;
        return file.message === recordedMatch.message;
      };
      const target = findings.find((f) => findByRecordedId(f))
        ?? findings.find((f) => typeof f.message === "string" && f.message.startsWith(id));
      const actualStatus = target ? (target as { grounding_status?: string }).grounding_status ?? "undefined" : "absent";
      if (actualStatus !== expectedStatus) {
        mismatches.push(`grounding_status: ${id} expected ${expectedStatus}, got ${actualStatus}`);
      }
    }
  }
  return { verdict: actualVerdict, unsupported, supported, priorStatus, mismatches };
}

async function replayRunReview(c: GoldenCase): Promise<CaseScore> {
  const pr = c.pr;
  const turnQueue = [...(c.modelTurns ?? [])];
  const server = await startMockServer((_req, body, res) => {
    res.setHeader("Content-Type", "application/json");
    // #1660: scripted turns belong to the native tool loop — the only request
    // shape that carries tool schemas. Advisory lanes (specialists) share the
    // endpoint and must never consume the loop's scripted turns; they get the
    // recorded response body exactly as before.
    let loopTurn = false;
    try {
      loopTurn = Array.isArray((JSON.parse(body) as { tools?: unknown }).tools);
    } catch {
      loopTurn = false;
    }
    const scripted = loopTurn ? turnQueue.shift() : undefined;
    res.end(scripted !== undefined ? JSON.stringify(scripted) : verdictBody(c.recordedModelResponse ?? {}));
  });
  const runDir = mkdtempSync(join(tmpdir(), "golden-replay-"));
  // Precondition: a `git` binary on PATH is required to build the committed
  // source tree below; CI runners and dev workstations both ship one by
  // default. The mock PR's `head_sha` is mutated to the tree revision so
  // `validateCase`'s source-head guard at module load (matched on the JSON
  // placeholder) cannot block — both values were 40-char hex placeholders
  // at load time.
  // #1016 forward-compatibility: record `c.sourceFiles` into a real,
  // reproducible Git tree at the workspace the production source-verifier
  // reads from. `git show <sha>:<file>` against this tree returns the
  // fixture's committed bytes — without it, the verifier would demote
  // every marker-based blocker as `unverified` (no tree → not-found),
  // and an expected-failure pinned to refutation could flip green for
  // the wrong reason. The mock PR's `head_sha` is then mutated to the
  // actual revision so `validateCase`'s source-head guard at module load
  // (matched on the JSON placeholder) cannot block — both values were
  // 40-char hex placeholders at load time.
  const sourceDir = mkdtempSync(join(tmpdir(), "golden-source-"));
  // #1240: the pinned-revision witness resolves the consumer pin from the
  // runner's own metadata: GITHUB_ACTION_REPOSITORY is pinned at module
  // level above, GITHUB_ACTION_REF here, per replay. Set deterministically
  // (mirroring the module-level PREVIOUS_* pattern) and restored in the
  // finally below. Cases without a pinned action leave the variable exactly
  // as found, so they get no witness.
  const previousActionRef = process.env.GITHUB_ACTION_REF;
  if (c.pinnedAction !== undefined) process.env.GITHUB_ACTION_REF = c.pinnedAction.ref;
  try {
    execFileSync("git", ["init", "-q", "--initial-branch=main"], { cwd: sourceDir });
    execFileSync("git", ["config", "user.email", "golden@example.com"], { cwd: sourceDir });
    execFileSync("git", ["config", "user.name", "golden-replay"], { cwd: sourceDir });
    for (const [file, content] of Object.entries(c.sourceFiles)) {
      const fullPath = join(sourceDir, file);
      const parent = resolve(fullPath, "..");
      execFileSync("mkdir", ["-p", parent], { cwd: sourceDir });
      writeFileSync(fullPath, content, "utf8");
    }
    execFileSync("git", ["add", "-A"], { cwd: sourceDir });
    // `-c commit.gpgsign=false`: the fixture commit is local and unsigned
    // by contract — an operator's global signing setup (SSH commit
    // signing through a hardware agent, say) must not reach into a test
    // fixture, and the agent's refusal must not fail the replay.
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "golden-replay-fixture"], { cwd: sourceDir });
    const actualHeadSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: sourceDir }).toString("utf8").trim();
    pr.head_sha = actualHeadSha;
    const fixtureEnv: Record<string, string> = {};
    // #1660: the engine's feature switches read stage ENV (production maps the
    // action's inputs into the run's environment). The replay passes the
    // fixture's `config` as inputs; mirror the same input->env mapping for the
    // switches the acceptance fixtures toggle. Without it, requirement-trace
    // enforcement and native verdict publication silently stayed OFF in every
    // replay, and no golden could exercise them.
    for (const [key, value] of Object.entries(c.config ?? {})) {
      const envKey = FIXTURE_ENV_KEYS.get(key);
      if (envKey !== undefined && typeof value === "string") fixtureEnv[envKey] = value;
    }
    const result = await runReview({
      env: { GITHUB_OUTPUT: join(runDir, "o.txt"), GITHUB_STEP_SUMMARY: join(runDir, "s.md"), ...fixtureEnv },
      inputs: {
        "github-token": "tok",
        repo: "o/r",
        "pr-number": "1",
        "ai-base-url": server.url,
        "ai-model": "m",
        "ai-stream": "false",
        "ai-api-key": "k",
        // The replay workspace is a real git checkout, but repository-map
        // generation is unrelated to the verifier seam and would only
        // churn noise; the config input that controls it keeps the run
        // quiet instead of logging a guaranteed failure on tiny fixtures.
        "repo-map-context": "false",
        ...c.config,
      },
      runDir,
      workspace: sourceDir,
      platformAdapter: mockPlatform(pr, c.pinnedAction),
      persistArtifacts: true,
      quiet: true,
      // #1240 test seam: the executing build stamp. Passed only when the
      // fixture names one; unset means the unstamped test build (no
      // revision scoping) and today's decision path exactly.
      ...(c.executingActionVersion !== undefined ? { executingActionVersion: c.executingActionVersion } : {}),
    });
    const artifact = result.reviewArtifact as unknown as {
      findings?: ArtifactFinding[];
      thread_dispositions?: Array<Record<string, unknown>>;
    };
    const findings = artifact.findings ?? [];
    const api = new MinimalPublishApi(String(pr.head_sha));
    const pub = await publishReview(
      {
        mode: "review_verdict",
        reviewMarkdown: result.outputs.reviewMarkdown,
        verdict: result.outputs.verdict,
        verdictPolicy: result.verdictPolicy,
        // #1656: the replay publishes through the SAME authoritative
        // disposition the real engine hands the publish boundary, so the
        // captured native event can never certify what the run withheld.
        ...(result.finalDisposition !== undefined ? { finalDisposition: result.finalDisposition } : {}),
        analysisEngine: result.outputs.analysisEngine,
        baseSha: "b".repeat(40),
        headSha: String(pr.head_sha),
        prNumber: "1",
        commentMarker: "<!-- ai-pr-review -->",
        requiredChecks: result.outputs.requiredChecks,
        reviewRoute: result.outputs.reviewRoute,
        escalationReason: result.outputs.escalationReason,
        cacheHitRatio: result.outputs.cacheHitRatio,
        inlineFindings: false,
        inlineFindingsMax: 5,
        findings: JSON.parse(result.outputs.findings),
        cleanupPreviousNativeReviews: "false",
        allowApprove: true,
        approveForks: false,
        isForkPr: false,
        upstreamLinkMode: "inert",
        conditionalPresence: { linkedIssue: false, evidenceProvider: false, standards: false, toolHarnessFindings: false, toolHarnessResults: false },
        forgejoPositions: false,
      },
      api,
      { diffText: String(pr.diff ?? "") },
    );
    const stepOutputPath = join(runDir, "o.txt");
    const published = {
      reviewBody: readFileSync(join(runDir, "review-body.md"), "utf8"),
      submitted: api.submitted.map((r) => r.body),
      submittedEvents: api.submitted.map((r) => r.event),
      comments: api.comments,
      // #1017 follow-up: the actual sink `formatReviewStepOutputs` writes
      // `review-markdown`/`findings` into. Missing when the harness has
      // not yet persisted the assignments; the test tolerates absence.
      stepOutput: existsSync(stepOutputPath) ? readFileSync(stepOutputPath, "utf8") : "",
    };
    if (c.name.includes("case8")) {
      console.error("[dbg-case8] verdict=" + result.outputs.verdict + " requiredChecks=" + result.outputs.requiredChecks
        + " disposition=" + JSON.stringify(result.finalDisposition ?? null)
        + " reviewResult=" + JSON.stringify(result.outputs.reviewResult ?? null));
    }
    return scoreCase(c, result.outputs.verdict, findings, recordedFindings(c), published, artifact.thread_dispositions);
  } finally {
    if (previousActionRef === undefined) delete process.env.GITHUB_ACTION_REF;
    else process.env.GITHUB_ACTION_REF = previousActionRef;
    await server.close();
    rmSync(runDir, { recursive: true, force: true });
    rmSync(sourceDir, { recursive: true, force: true });
  }
}

function replayEnforcement(c: GoldenCase): CaseScore {
  const tmp = mkdtempSync(join(tmpdir(), "golden-enf-"));
  const path = join(tmp, "enforcement.json");
  writeFileSync(path, JSON.stringify(c.enforcement ?? {}));
  try {
    const result = runEnforcementFixture(path);
    if (!result.ok) {
      return { verdict: "(run failed)", unsupported: 0, supported: 0, priorStatus: null, mismatches: [`enforcement_run: expected ok, got failed: ${String(result.stderr).slice(0, 200)}`] };
    }
    if (result.values === undefined) {
      return { verdict: "(no values)", unsupported: 0, supported: 0, priorStatus: null, mismatches: ["enforcement_run: expected values, got none"] };
    }
    const art = JSON.parse(String(result.values.artifact ?? "{}")) as {
      verdict?: string;
      findings?: ArtifactFinding[];
      thread_dispositions?: Array<Record<string, unknown>>;
    };
    return scoreCase(c, String(art.verdict ?? ""), art.findings ?? [], recordedFindings(c), undefined, art.thread_dispositions);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const refusalReason = (raw: unknown): string | undefined => {
  const v = validateCase(raw);
  return "refusal" in v ? v.refusal : undefined;
};

test("golden-replay loader head guard", () => {
  const mk = (over: Record<string, unknown> = {}) => ({
    contract: "golden-replay/v1",
    name: "inline",
    status: "active",
    provenance: { source_head: "a".repeat(40) },
    engine: "run-review",
    pr: { head_sha: "a".repeat(40), diff: "" },
    ...over,
  });
  assert.ok(!("refusal" in validateCase(mk())), "valid active run-review case passes");
  assert.equal(refusalReason(mk({ provenance: { source_head: "b".repeat(40) } })), "stale-source-head");
  assert.equal(refusalReason(mk({ contract: "golden-replay/v9" })), "bad-contract:golden-replay/v9");
  assert.equal(refusalReason(mk({ provenance: { source_head: "nope" } })), "bad-source-head");
  assert.equal(refusalReason(mk({ status: "weird" })), "bad-status:weird");
  assert.equal(refusalReason(mk({ status: "expected-failure" })), "expected-failure-without-known-gap");
  assert.equal(refusalReason(mk({ engine: "weird-engine" })), "bad-engine:weird-engine");
  // The head guard is run-review only: an enforcement fixture with no PR
  // head of its own must not be refused on a head it does not have.
  assert.ok(refusalReason(mk({ engine: "enforcement-fixture", pr: {} })) === undefined, "enforcement engine skips the head guard");
});

const loaded = loadGoldenFixtures(FIXTURES);
const report: Array<Record<string, unknown>> = [];
const ordered = [
  ...loaded.cases.map((c) => ({ kind: "case" as const, file: c.file, c })),
  ...loaded.refusals.map((refusal) => ({ kind: "refusal" as const, file: refusal.file, refusal })),
].sort((a, b) => a.file.localeCompare(b.file));

for (const entry of ordered) {
  if (entry.kind === "case") {
    const c = entry.c;
    test(`golden-replay:${c.name}`, async () => {
      const score = c.engine === "run-review" ? await replayRunReview(c) : replayEnforcement(c);
      report.push({
        name: c.name, status: c.status, verdict: score.verdict,
        unsupported_blocking_claims: score.unsupported, supported_blocking_claims: score.supported,
        prior_blocker_status: score.priorStatus,
      });
      if (c.status === "active") {
        if (score.mismatches.length) throw new Error(`golden ${c.name} mismatched: ${score.mismatches.join("; ")}`);
      } else {
        // expected-failure is a pinned regression: the documented gap must
        // still fail, and a zero-mismatch run means the companion fix landed.
        if (score.mismatches.length === 0) throw new Error(`golden ${c.name}: companion fix landed — promote golden to active`);
        if (c.expectedMismatchKeys !== undefined) {
          // The recorded key set (the field before each mismatch's ":") pins
          // the failure shape: a different set means the gap changed shape,
          // which a key-count-only pin would have missed.
          const keys = [...new Set(
            score.mismatches.map((m) => {
              const i = m.indexOf(":");
              return (i >= 0 ? m.slice(0, i) : m).trim();
            }),
          )].sort();
          const expected = [...c.expectedMismatchKeys].sort();
          if (JSON.stringify(keys) !== JSON.stringify(expected)) {
            throw new Error(`golden ${c.name}: failure shape changed — recorded keys ${JSON.stringify(expected)}, actual ${JSON.stringify(keys)}`);
          }
        }
        console.log(`golden ${c.name} still fails as documented (${c.knownGap}): ${score.mismatches.join(" | ")}`);
      }
    });
  } else {
    const r = entry.refusal;
    test(`golden-replay:${r.name}`, () => {
      const mismatches: string[] = [];
      if (r.expectRefusal !== undefined) {
        if (r.reason !== r.expectRefusal) mismatches.push(`expect_refusal: expected ${r.expectRefusal}, got ${r.reason}`);
      } else {
        mismatches.push(`expect_refusal: expected (none), got ${r.reason}`);
      }
      report.push({
        name: r.name, status: `refused:${r.reason}`, verdict: null,
        unsupported_blocking_claims: 0, supported_blocking_claims: 0, prior_blocker_status: null,
      });
      if (r.status === "active") {
        if (mismatches.length) throw new Error(`golden ${r.name} (refused, never replayed) mismatched: ${mismatches.join("; ")}`);
      } else {
        if (mismatches.length === 0) throw new Error(`golden ${r.name}: companion fix landed — promote golden to active`);
        console.log(`golden ${r.name} still fails as documented (refused ${r.reason})`);
      }
    });
  }
}

after(() => {
  console.log(JSON.stringify({ "golden-replay": report }));
});
