# Signoff C/D audit: context and loop

Audit of the context assembly and review loop in `pr-reviewer-action`, compared
against PR #1985 (`single-agent-review`).

- Audited tree: `main` at `e4fc0784` (worktree base of `signoff/audit-context`).
- Compared tree: `single-agent-review` at `8cc1193a` (4 commits on the same
  base: `2150e602` verdict field guidance, `8050eba3` accept verdicts during the
  loop, `a112b9ff` AGPL fix, `8cc1193a` tests). The branch diff is +918/−454
  across 16 files.
- Method: source inspection and offline request measurement. Counts marked
  "source-derived" come from files in the audited tree. Appendix A records
  the bundled fixture results. The run did not use live inference or write to
  GitHub. The measurement fixture is at
  `docs/audits/fixtures/signoff-context-measure/measure.ts` in this worktree.
  It is untracked and must not be committed.
- Scope limits: no runtime edits. No exploit development or reproduction.
  Defensive reading of trust boundaries only.

## 1. Findings summary

1. The production request path has two disjoint wire shapes. The native tool
   loop and the standalone review call are separate conversations. They share
   the assembled system prompt but share no request prefix. When the loop
   fails to produce a reusable verdict, the whole corpus is sent again in a
   fresh one-shot request. This is the largest duplication in the system.
2. Inside the loop, the first user message re-renders most corpus sections
   through `buildPlanningContext`. The verdict turn then re-sends the corpus
   again through `dedupeVerdictCorpus`. PR #1985 removes the separate verdict
   turn and dedupes whole corpus sections against the planning text once.
3. Tool boundaries are sound as designed. Eleven read-only tools, a fixed
   `run_command` argv catalog, per-result byte caps, an untrusted-result
   envelope with fence defanging, and an obligation-window admission gate.
   PR #1985 does not weaken any of these.
4. PR #1985 deletes the closing-verdict-only machinery (`NATIVE_LOOP_SYSTEM`,
   `verdictTranscriptNote`, `keepFullHistoryOnVerdict`, turn-note inclusion)
   and replaces it with one conversation that can end on any turn. The
   standalone review call survives as the recovery lane, not the steady state.
5. The PR's byte-count claims (11,385 / 14,233 / 15,250 / 18,098 / 20,967 /
   26,150 B) are not reproducible from committed artifacts. No fixture or
   measurement script is committed on the branch. Appendix A uses a separate
   fixture and does not verify those figures.
6. Parallelism is bounded and single-point: tool calls in one assistant turn
   fan out through one `Promise.all` (`src/tools/loop.ts:1953`). There is no
   multi-agent fan-out in the shipped loop. Specialist leads are advisory
   evidence and cannot produce the verdict.

## 2. Actual call flow (production, `main` `e4fc0784`)

The flow below cites the shipped runtime (`node dist/index.js`, entry
`src/run/action.ts`). Line numbers are from the audited tree.

### 2.1 Engine orchestration

1. `src/engine/review.ts:1276` resolves the system prompt with
   `resolveSystemPrompt` (`src/prompt/system-prompt.ts`). The input is the
   `SYSTEM_PROMPT` env value or the bundled default
   (`scripts/default_system_prompt.txt`, 8,725 B).
2. The engine then applies fragment stages in order:
   `applySystemPromptFragments` (review.ts:1747),
   `applySupersededDiscussionFragment` (review.ts:1787 and again at 2213),
   `applySpecialistLeadsFragment` (review.ts:2226),
   `applyRequirementTraceFragment` (review.ts:2326), and
   `applyReviewTriageFragment` (review.ts:2346).
3. The engine appends the repository skills catalog and freezes the prompt:
   `env.SYSTEM_PROMPT = promptState.systemPrompt + REPOSITORY_SKILLS_CATALOG`
   (review.ts:2348).
4. Tool-mode gate: `TOOL_MODE` defaults to `off` (review.ts:2350). Only
   `native_loop` runs the harness. Fork runs go through `gateForkForForks`
   first and can be refused outright.

### 2.2 Native tool harness

1. `runToolHarnessPhase` (`src/run/stages.ts:930`) builds `HarnessDeps`:
   workspace read/write, the transport adapter (`harnessTransportAdapter`),
   the cancellation signal, optional wall-clock cap, fallback lane, and the
   checkpoint seam.
2. `runToolHarness` (`src/tools/harness.ts:5216`) validates the tier
   (`primary`, `smart`, and `fallback`, and anything else fails closed), resolves loop
   limits, and calls `runNativeLoop` (harness.ts:3618).
3. `runNativeLoop` builds the loop system prompt at harness.ts:3742:
   the assembled review system plus `TOOL_USE_PREAMBLE`, or the defensive
   `NATIVE_LOOP_SYSTEM` fallback when no review system prompt exists.
4. `driveToolLoop` (`src/tools/loop.ts:1108`) runs the conversation. Each
   turn calls `Conversation.toRequestPayload`
   (`src/model/conversation.ts`) to build the wire body, then the transport
   adapter sends it. Tool calls in one assistant turn execute through one
   `Promise.all` fan-out (loop.ts:1953, the #1199 execution window).
5. The loop stops on: no tool calls, budget exhaustion, wall clock, deadline,
   or terminal provider failure.

### 2.3 Corpus assembly and the verdict decision point

1. The corpus is assembled in both modes: `assembleCorpus`
   (review.ts:2364) writes `review-corpus.truncated.md`. The default corpus
   budget is 50,000 B (`loopContextLimits`, harness.ts).
2. `producePrimaryReview` (review.ts:4860 onward) decides the verdict source:
   - Reuse gate (review.ts:4893): if `TOOL_MODE=native_loop`, there is no
     terminal provider failure, the harness flagged
     `native_loop_verdict_produced === true`, and `ai-response.primary.json`
     is non-empty, the engine re-parses that response through
     `parseVerdictResponse` and skips the standalone review call.
   - Otherwise `callTier` (review.ts:4402) makes the standalone one-shot call:
     `buildModelRequest` (`src/model/request.ts:400`) with the system prompt,
     the user message (`buildUserMessage` plus the required-decisions block),
     and the full corpus text.
3. The required-decisions block (`renderRequiredRequirementDecisionsBlock`,
   review.ts:2379) rides at the END of the corpus user message. It is the
   last trusted text before the model answers.

### 2.4 Recovery stack

Ordered by when they engage:

1. Streamed-to-non-streamed retry (#637/#1628) inside the transport layer.
2. Verdict transport retry, then the one allowed serialization-correction
   turn (#1678/#1503). A contract failure settles as
   `verdict_contract_incomplete`, never as a generic model failure
   (review.ts:4386).
3. Smart-tier tool-error fallback (#1464): a second harness pass on the smart
   tier when the primary loop hit real tool errors (review.ts:5335).
4. Terminal provider failure or degraded zero-call: the corpus-direct review
   (#1837), which is the standalone `callTier` path above.
5. Fallback-evidence failover (#1598): `runToolHarnessPhase` runs again on
   the resolved fallback lane with the remaining wall-clock share
   (review.ts:5254, stages.ts:944-953).
6. Checkpoint resume (#1854/#1855, `src/engine/resume.ts`): turn-boundary
   capture of completed immutable reads, digest-verified replay. Default off
   (`PR_REVIEWER_CHECKPOINTS`).

## 3. Request anatomy and bytes

All byte counts in this section are source-derived. "Source lines" counts
include indentation and TypeScript syntax, so runtime strings are smaller.
Exact serialized sizes need the bundled measurement (Appendix A).

### 3.1 System prompt assembly (bytes measured from files)

| Stage | Source | Bytes |
|---|---|---|
| Bundled default prompt | `scripts/default_system_prompt.txt` | 8,725 |
| All 18 prompt fragments | `scripts/prompt_fragments/*.txt` | 25,692 total; individual 154-2,887 |
| `TOOL_USE_PREAMBLE` | `src/tools/harness.ts:200` | ~2,532 source lines |
| `NATIVE_LOOP_SYSTEM` (defensive fallback only) | `src/tools/harness.ts:174` | ~1,773 source lines |
| `VERDICT_CLOSING_INSTRUCTION` | `src/tools/harness.ts:237` | ~2,438 source lines |

Fragment sizes, largest first: `review_threads` 2,887,
`specialist_correctness_adversarial` 2,615, `requirement_trace` 2,529,
`specialist_correctness` 1,972, `dependency_evidence` 1,876,
`human_reviews` 1,858, `version_bump` 1,650, `review_triage` 1,635,
`coverage_accounting` 1,307, `specialist_security` 1,202,
`specialist_tests` 1,179, `specialist_leads` 1,164,
`dependency_evidence_lockfile_scoped` 1,068, `concise` 950,
`requirement_ledger` 730, `image_digest` 366, `release_notes` 339,
`pr_thread` 211, `related_code` 154.

Fragments apply only when their trigger is present. A default `native_loop`
run carries the bundled prompt plus at most a few fragments. The engine
assembles the prompt once per run. The loop re-sends it in every request.

### 3.2 Tool roster (bytes from source lines)

`TOOL_SCHEMAS` (`src/model/conversation.ts:67`) carries 11 tools:
`read_skill`, `gh_api`, `repo_contents`, `read_file`, `find_files`,
`list_tree`, `git_log`, `git_blame`, `web_fetch`, `git_grep`, `run_command`.
`web_search` is a 12th schema (conversation.ts:379) gated separately. The
schema block measures ~11,188 source-line bytes, so serialized tool
definitions are roughly 8-10 KB depending on wire shape.

Wire behavior (#1790): OpenAI drops `tools` on the verdict turn. Anthropic
keeps them so the request prefix matches the cached loop transcript. A
verdict reply that carries tool calls is refused on both shapes
(`evaluateNativeVerdict`, harness.ts:620).

### 3.3 Planning context budgets (source constants)

`buildPlanningContext` (harness.ts:1837) renders sections in this order with
these byte budgets: Requirement Trace Plan, Author Intent, Claims to
Falsify, Derived Architectural Obligations, Specialist Review Leads,
Required Review Evidence (unbudgeted prose sections), then the budgeted
plan: PR Metadata 4,500, PR Classification 4,000, Linked Issue Context 3,000,
Unresolved Review Threads 4,000, Resolved Prior Findings 2,500, Outstanding
Human Change Requests 4,000, Related Code Context 10,000, Equivalent Paths
6,000, PR Files 6,000, Version Hints 2,500, standards 6,000. The repository
map splices after Related Code/Classification. The diff gets whatever budget
remains, floor `PLANNING_DIFF_HEAD_MIN` 2,000 (harness.ts:1579). Everything
is masked and truncated to the corpus budget (`PLANNING_RESERVE` = 2,200
margin, harness.ts:1581).

### 3.4 Per-turn caps

| Constant | Value | Source |
|---|---|---|
| `TOOL_RESULT_MAX_BYTES` | 8,000 | conversation.ts:405 |
| Conversation compaction watermark | ~75% of declared window (24k approx tokens default) | loop limits, harness.ts:344 |
| Protected newest results | 2 | conversation.ts:412 |
| `read_file` / `repo_contents` content cap | 12,000 codepoints | executors.ts:76, 1265 |
| `find_files` default / cap | 100 / 300 | executors.ts:105-106 |
| `git_grep` results cap | 200 | executors.ts:108 |
| `web_fetch` body slice | 10,000 | executors.ts:1127 |
| `TOOL_MAX_REQUESTS` default | 8 in the fixture env used here; production default from contract | harness.ts |
| Wall clock | `TOOL_LOOP_WALL_CLOCK_SEC`, default 600, bounded 10-900 | harness.ts:461 |

Compaction summarizes then truncates the oldest tool results past the
watermark. `read_skill` results are replaced by a discard marker and never
folded into a summary.

### 3.5 Standalone review call

`buildModelRequest` (request.ts:400) sends: system prompt, the user message
(`buildUserMessage` plus the required-decisions block), and the full corpus.
The OpenAI verdict JSON schema (`OPENAI_VERDICT_JSON_SCHEMA`, request.ts:33)
or the run-pinned schema (`buildRunVerdictSchema`, request.ts:226) constrains
the reply when the lane supports structured output. This call has no history
and no tools.

### 3.6 Where the same bytes cross the wire more than once

For one `native_loop` run with corpus size C, planning text P, and system
prompt S:

1. Turn 1 sends S + tool schemas + P (the planning context re-renders PR
   metadata, classification, threads, related code, repo map, and a diff
   excerpt from the same artifacts that fill the corpus).
2. Each later turn re-sends S + tool schemas + the full history. Compaction
   only trims old tool results past the watermark.
3. The verdict turn (main shape) re-sends S + full history + the deduped
   corpus + `VERDICT_CLOSING_INSTRUCTION` + the required-decisions suffix.
   `dedupeVerdictCorpus` (conversation.ts:464) drops corpus sections already
   contained in P, whole-section only, never sliced.
4. If the loop verdict is not reusable, `callTier` sends S + user message +
   the FULL corpus C in a brand-new conversation. None of the loop history,
   tool schemas, or planning text carries over. This is a second full
   transmission of the corpus with zero cache affinity.

The duplication that matters, in order of size:

| Duplication | Mechanism | Mitigated by |
|---|---|---|
| Corpus sent again in the standalone call when the loop verdict is not reusable | separate `callTier` conversation | none on main; PR #1985 makes the loop verdict the primary path |
| Corpus sections re-rendered in P and again in the verdict turn | `buildPlanningContext` + `dedupeVerdictCorpus` | whole-section dedupe; PR #1985 dedupes once in `buildReviewContext` |
| System prompt re-sent every turn | stateless HTTP, no server session | prompt caching when the lane supports it; Anthropic keeps tools on the verdict turn for prefix match (#1790) |
| Tool schemas re-sent every non-verdict turn | advertised per request | OpenAI drops them on the verdict turn; Anthropic keeps them for cache prefix |

## 4. Trace

### 4.1 Trust boundaries

- Tool results are wrapped in an `<untrusted_tool_result>` envelope with
  fence defanging (`defangFence`). Hostile content cannot forge headings,
  close fences, or promote itself into instructions.
- Turn notes are trusted driver text, not model text.
- The PR body and linked-issue context are fenced as untrusted in the corpus.
- Secret masking runs through `harnessMaskSecrets`. The persisted verdict
  envelope is projected through `reusableVerdictEnvelope` so a re-parse in
  the engine masks every configured key and extra-header value again
  (#1094/#1507, review.ts:4899-4910).
- Untrusted PR content is data, never instructions. The classifier,
  precheck, verdict policy, and skip logic are rule-based. The model never
  overrides them (AGENTS.md authority model).
- The `run_command` tool executes only named argv definitions from a fixed
  catalog (`git_status_short`, `git_diff_stat`, `git_diff_name_only`). No
  shell is exposed to the model.

### 4.2 Prior findings

- Unresolved review threads render from `review-threads.md` with a 4,000 B
  planning budget. Resolved prior findings render as investigation leads with
  a 2,500 B budget. Outstanding human change requests get 4,000 B.
- Authority for live bot threads follows #1663/#1681: authorship is forge
  metadata only, a managed marker on a human account is `unproven`, and only
  a supported current-head re-affirmation keeps a carried blocker/major
  severity (`src/enforcement/citations.ts`).
- The model reviews the whole PR and judges materiality. Deterministic code
  validates identity, provenance, gates, and publication authority. This
  split is a program constraint and the loop respects it: the harness
  produces evidence and a verdict draft, the enforcement layer owns
  disposition.

### 4.3 Policies and skills

- The repository skills catalog is appended to the system prompt once
  (review.ts:2348). The `read_skill` tool is gated on
  `REPOSITORY_SKILLS_PATHS`/`REPOSITORY_SKILLS`.
- Per-run skill limits apply: `SKILL_LIMITS.loadedSkills` distinct skills and
  `SKILL_RESULT_MAX_BYTES` per result (executors.ts:1286-1308). Skill results
  are replaced by a discard marker during compaction, never folded into a
  summary.
- Fragment policy: a fragment applies only when its trigger is present. The
  engine assembles the prompt once. The loop never re-derives it.

### 4.4 Bounded source

- Every tool result is capped: `TOOL_RESULT_MAX_BYTES` 8,000 at the loop,
  executor defaults 12,000 codepoints for file reads, 10,000 for `web_fetch`
  bodies (table in 3.4).
- The corpus itself is budgeted: default 50,000 B, overridable via
  `TOOL_CORPUS_MAX_BYTES` (harness.ts:400-424). When a declared window is
  set, the budget derives from it (harness.ts:449).
- Planning context truncates each section to its budget and masks secrets
  before sending.

### 4.5 Overlap and dedupe

- `dedupeVerdictCorpus` (conversation.ts:464): on the verdict turn, corpus
  sections whose content is already contained in the planning text are
  replaced by a placeholder notice. Whole-section containment only.
- Reservations: `DEPENDENCY_EVIDENCE_RESERVE` = 4 and a prose reserve from
  `computeRequiredEvidenceReservation` (harness.ts:1818). The unified
  `reserveForRequiredEvidence` is the max of the two (#1396).
- PR #1985 replaces the verdict-turn dedupe with `buildReviewContext`
  (SAR harness.ts:1690): one whole-section containment dedupe of the corpus
  against the planning text, in corpus order, never sliced, reporting what
  the budget withheld (`withheld`). The first turn then carries planning plus
  the non-duplicate remainder plus the contract, once.

### 4.6 Admission

- The obligation window (#1381/#1388/#1396, loop.ts:1841-1854) is the ONE
  enforced window over every row kind. A call that targets a pending row has
  attempted it whether or not the window is open.
- Admission vocabulary is per row: prose rows gate on argument-VALUE token
  overlap (word-boundary), dependency-evidence rows gate on the call's own
  URL/query shape, trace rows use the row's `tools` allowlist.
- Inside the window a call executes only when it targets an active row, or it
  is an upstream evidence-channel call while a shape row is active (#1379
  no-lockout escape hatch).
- The `run_command` catalog gets no exemption: a catalog command whose name
  IS the obligation evidence stays admissible.

### 4.7 Parallelism

- Tool calls within one assistant turn fan out through a single
  `Promise.all` (loop.ts:1953, the #1199 execution window). There is no
  multi-agent or multi-request fan-out in the shipped loop.
- Specialist leads are advisory evidence sources rendered into the corpus.
  They cannot flip or produce the verdict, and specialist severity is capped
  below `blocker` (AGENTS.md).
- CI evidence acquisition runs alongside the review and is joined before the
  corpus is finalized (program integration decision).

### 4.8 Recovery

See section 2.4 for the ordered stack. Two notes specific to this audit:

- The standalone `callTier` review call is the universal recovery lane. Every
  failure mode above eventually falls back to it. PR #1985 does not remove
  it. It demotes it from steady state to recovery.
- Checkpoint resume (#1854/#1855) captures completed immutable reads at turn
  boundaries and replays them with digest verification and carried budgets.
  It composes with the loop, not around it. Default off.

## 5. PR #1985 (`single-agent-review`) comparison

The branch keeps the same base (`e4fc0784`) and changes the loop from
"investigate, then a separate closing verdict turn" to "one conversation that
can end on any turn". The diff is +918/−454 across 16 files. The behavior
changes live in `src/tools/harness.ts` (+357/−~120), `src/model/conversation.ts`
(+218/−~150 net simpler), and `src/tools/loop.ts` (+5). The rest is tests,
docs, and the AGPL script.

### 5.1 What the branch removes

| Removed | Was | Replacement |
|---|---|---|
| `NATIVE_LOOP_SYSTEM` (harness.ts:174) | defensive fallback system prompt when no review prompt exists | the assembled review prompt is always present; the fallback branch is gone |
| `verdictTranscriptNote()` (Conversation) | collapsed the transcript into one note on the collapsed-verdict path | no collapsed path; the verdict rides the real conversation |
| `keepFullHistoryOnVerdict` option | carried full history into the verdict turn | the verdict turn is recovery-only; history is simply the conversation |
| `includeTurnNotes` parameter | dropped driver budget notes on the collapsed path | notes are always included |
| `appendingUserWouldBeAdjacent()` | adjacency probe for the collapsed verdict | no collapsed verdict to append to |

### 5.2 What the branch adds

| Added | Role |
|---|---|
| `REVIEW_TURN_INSTRUCTION` (harness.ts:232) | the first-turn instruction, referencing `VERDICT_FIELD_CONTRACT` |
| `VERDICT_FIELD_CONTRACT` (conversation.ts:439) | the verdict field contract stated once, up front |
| `buildReviewContext` (harness.ts:1690) | whole-section containment dedupe of the corpus against the planning text, in corpus order, never sliced; returns `{text, withheld}` |
| `corpusSectionStarts` | helper to find section boundaries for the dedupe |
| `evaluateTerminalVerdict` (harness.ts:673) | parses a natural reply, applies the secret gate and the requirement-contract check, and decides whether it is a valid terminal verdict |
| `LoopOutcome.finalResponse` | carries the terminal reply out of the loop |

### 5.3 What the branch keeps

`TOOL_USE_PREAMBLE`, `VERDICT_CLOSING_INSTRUCTION`, `VERDICT_USER_INSTRUCTION`,
and `dedupeVerdictCorpus` all survive. The closing turn is still built
(harness.ts:4816-4832): it dedupes the verdict corpus against
`reviewContext.text`, then appends `VERDICT_CLOSING_INSTRUCTION` plus the
required-decisions suffix. It is demoted from steady state to recovery.

### 5.4 The new happy path

1. The first turn carries the planning text plus the non-duplicate corpus
   remainder plus `REVIEW_TURN_INSTRUCTION` plus the required decisions, all
   once (harness.ts:3840-3866).
2. A reply that carries a valid verdict and no tool calls ends the review on
   that turn. `evaluateTerminalVerdict` (harness.ts:4650) gates it: the
   reply must parse, pass the secret gate, and satisfy the requirement
   contract.
3. A natural verdict is accepted only when the budget withheld nothing
   (`!withheld`), there is no terminal provider failure, the deadline is
   clear, and on the smart tier there were no real tool errors.
4. Budget exhaustion, an invalid terminal reply, or a provider failure falls
   back to the existing closing-recovery turn, then to the standard review
   call. The recovery stack is unchanged.

### 5.5 Test coverage on the branch

`tests-v3/single-agent-verdict.test.ts` (364 lines, 12 tests) covers these
behaviors:

- A valid first-turn verdict ends the review in one request.
- Natural termination after investigation keeps the unused budget.
- Supported `REQUEST_CHANGES` and a legitimate `INCOMPLETE` both terminate
  naturally.
- An invalid terminal reply is never a verdict, and the closing turn recovers
  exactly once.
- A reply pairing a verdict with tool calls is not terminal.
- Applicable mandatory requirements cannot be skipped by ending early.
- The first turn carries the whole context and the output contract once.
- Budget exhaustion takes the closing recovery path.
- Provider failure on the verdict turn never yields a verdict.
- Withheld review context is delivered by the closing turn before any verdict
  stands.
- `buildReviewContext` admits whole sections the planning view lacks.

## 6. Delete / retain candidates

These are candidates for the post-merge cleanup, judged against the SAR
direction. Each names the caller that must change.

### 6.1 Delete after #1985 merges

| Item | Caller today | Why it is safe to delete |
|---|---|---|
| `NATIVE_LOOP_SYSTEM` (harness.ts:174) | harness.ts:3742 fallback branch | SAR deletes the fallback branch; the assembled review prompt is always present. Confirm no other lane (fallback/smart) relies on the defensive prompt before removal. |
| `verdictTranscriptNote` (Conversation) | collapsed-verdict path | SAR deletes the collapsed path entirely. |
| `keepFullHistoryOnVerdict` / `includeTurnNotes` options | `toRequestPayload`, `renderOpenAiMessages`, `renderAnthropicMessages` | SAR removes both; the verdict is the conversation, not a collapsed variant. |
| `appendingUserWouldBeAdjacent` | collapsed-verdict append logic | No collapsed verdict remains. |

### 6.2 Retain

| Item | Why |
|---|---|
| `VERDICT_CLOSING_INSTRUCTION` + the closing turn (harness.ts:4816-4832) | it is the recovery lane for budget exhaustion, invalid terminal replies, and provider failure. SAR keeps it. |
| `dedupeVerdictCorpus` (conversation.ts:464) | still used by the closing-recovery turn to dedupe against `reviewContext.text`. |
| `VERDICT_USER_INSTRUCTION` (conversation.ts:448) | still referenced; the field contract and the user instruction are distinct. |
| The standalone `callTier` / `buildModelRequest` review call | the universal recovery lane for terminal provider failure and degraded zero-call. SAR demotes it but does not remove it. |
| Tool roster, admission window, trust envelope, secret masking | unchanged by SAR and required by the product invariants. |

### 6.3 Configuration and artifacts

- Configuration keys touched by this area: `TOOL_MODE`, `TOOL_HARNESS_TIER`,
  `TOOL_CORPUS_MAX_BYTES`, `TOOL_MAX_REQUESTS`, `TOOL_LOOP_WALL_CLOCK_SEC`,
  `MODEL_CONTEXT_TOKENS` (and the tier-specific window keys),
  `REPOSITORY_SKILLS_PATHS`/`REPOSITORY_SKILLS`, `PR_REVIEWER_CHECKPOINTS`,
  `VALIDATE_REQUIRED_CHECKS`. SAR does not add or remove any of these.
- Artifacts read or written by the loop: `review-corpus.truncated.md`,
  `tool-harness.json`, `tool-harness.md`, `ai-response.primary.json`,
  `ai-request.primary.json`, `verdict-contract.json`,
  `requirement-trace-plan.json`, `review-obligations-candidates.json`,
  `requirement-ledger.md`, `review-threads.md`, `human-reviews.md`. SAR does
  not change the artifact set.
- LOC: the SAR behavior change is concentrated in `harness.ts` and
  `conversation.ts`. Net across the whole branch it is +918/−454, but roughly
  364 of the insertions are the new test file and the rest is doc/telemetry
  prose. The production surface that changes is smaller than the raw diff
  suggests.

### 6.4 Risks of the SAR direction

1. Early termination. A model can approve on turn one without investigating.
   Mitigations already present: the requirement-contract check in
   `evaluateTerminalVerdict`, the `!withheld` gate, the smart-tier tool-error
   gate, and the rule that a verdict paired with tool calls is not terminal.
2. Checkpoint interaction. SAR changes the loop shape. Turn-boundary capture
   and digest-verified replay in `src/engine/resume.ts` must still hold when
   the verdict can arrive on any turn. This audit did not run the checkpoint
   suite, so this is a stated risk, not a verified fact.
3. Anthropic keeps tools on the verdict turn (#1790). SAR's natural-verdict
   path must refuse a reply that reaches for tools. `evaluateTerminalVerdict`
   is the gate, but the behavior deserves an adversarial test.
4. Byte-count claims are unverified. See section 7.

## 7. Recommended coherent request / loop

The PR #1985 direction is coherent and matches the audit findings. The
recommended shape, stated as a contract:

1. One conversation per review. The first request carries the assembled
   system prompt, the tool schemas, the planning text, the non-duplicate
   corpus remainder, the verdict field contract, and the required decisions,
   once.
2. The loop can end on any turn whose reply is a valid verdict with no tool
   calls. Validity is decided by one authority: parse, secret gate,
   requirement-contract check.
3. The closing verdict turn survives only as recovery for budget exhaustion,
   invalid terminal replies, and provider failure. It dedupes against the
   context already sent.
4. The standalone review call survives only as the recovery lane for terminal
   provider failure and degraded zero-call. It is not the steady state.
5. No duplication is added. The dedupe runs once, whole-section, against the
   planning text, and reports what it withheld.

Two things this audit recommends adding before merge:

- A committed, reproducible byte-count measurement (Appendix A) so the
  duplication-reduction claim is checkable, not asserted. The PR's numbers
  currently have no committed fixture.
- An adversarial test that an Anthropic verdict-turn reply carrying tool
  calls is refused, and a checkpoint-resume test that a verdict arriving on a
  mid-loop turn survives replay.

## 8. Safe verification assessment

The existing verification is sound for the trust boundaries this audit
traced, and this audit added no exploit development or reproduction.

- The tool boundary is read-only and bounded. `run_command` runs only named
  argv definitions from a fixed catalog. No shell is exposed. This satisfies
  the program constraint to preserve read-only, bounded tools.
- Untrusted content is fenced and defanged. The adversarial-boundary test
  pattern (#252) requires each sanitizer to be fed the hostile delimiter
  itself, not just benign input. The verdict envelope re-parse in the engine
  re-masks secrets (#1094/#1507).
- Fork privilege separation is intact. Fork runs pass `gateForkForForks`
  before the harness and can be refused. Fork feature flags default off.
- Deterministic policy owns deterministic decisions. The classifier,
  precheck, verdict policy, and skip logic are rule-based. The model does not
  override them. Grounding checks establish that evidence existed. They do
  not prove the conclusion follows.
- Any future executable verification must be judged only against an isolated,
  credential-free evidence service with no publication authority, per the
  program constraint. This audit did not build or run one.

Verification this audit did NOT perform, and why: no build, test, typecheck,
or install was run, per the coordinator's instruction. The byte-count claims
and the checkpoint/SAR interaction are therefore source-level findings, not
measured results.

## 9. Partial findings and missing artifacts

- The PR's byte counts (11,385 / 14,233 / 15,250 / 18,098 / 20,967 / 26,150 B)
  are not committed anywhere on the branch or on `main`. No fixture or
  measurement script exists in the repo. This audit did not verify them.
  Appendix A reports a separate offline comparison.
- No actual production run artifacts were available. All measurements are
  source-derived or fixture-based. Nothing here is a captured production run.
- The checkpoint-resume interaction with the SAR loop shape was read at the
  source level but not executed. It is listed as a risk, not a result.
- The coordinator ran the fixture offline against both comparison revisions.
  Appendix A records the results. Signoff itself still needs a measurement.

## Appendix A: offline request measurements

The fixture used Node v26.15.0 and a scripted model transport. The table
reports total serialized request bytes across all model calls in each run.

| Fixture | Wire format | Main `e4fc0784` | PR #1985 `8cc1193a` |
| --- | --- | ---: | ---: |
| App code | OpenAI | 97,621 | 85,587 |
| App code | Anthropic | 105,124 | 85,063 |
| Dependency upgrade | OpenAI | 114,400 | 98,007 |
| Threads and requirements | OpenAI | 135,568 | 114,084 |

Main made four requests in each fixture. PR #1985 made three. Its first
request was larger in all four fixtures. These results measure request size
and count. They do not establish token cost, latency, or review quality.

The disposable fixture is at `docs/audits/fixtures/signoff-context-measure/measure.ts`
in this worktree. It is untracked and must not be committed. To produce exact
serialized byte counts once a build is allowed:

1. Export both trees: `git archive e4fc0784` and `git archive 8cc1193a`
   into separate directories.
2. In each tree run `node scripts/generate-v3-contract.mjs` to produce
   `.v3-generated/prompt-assets.generated.ts`. The generator emits `.ts`, and
   esbuild resolves the `.js` specifiers.
3. Install dependencies (`npm ci`) and bundle the fixture with esbuild:
   `./node_modules/.bin/esbuild measure.ts --bundle --platform=node --format=cjs --outfile=measure.bundle.cjs`.
4. Run `node measure.bundle.cjs > measure-out.json`. The script drives the
   real `runToolHarness` with a scripted transport (no network, no model
   server), the real `buildPlanningContext`, the real
   `Conversation.toRequestPayload`, and the real `buildModelRequest`, across
   three fixture scenarios (app code, dependency upgrade, threads plus
   requirement ledger) and both wire shapes (OpenAI, Anthropic).
5. The output reports bytes per stage, per planning section, per wire
   message, per tool schema, and the overlap/dedupe accounting, for both
   trees.

The fixture builds invented content in production shapes. It is a fixture,
not a captured run. Distinguish it from actual run artifacts in any report.

## Appendix B: source-derived constants (measured in the audited tree)

| Constant | Value | How measured |
|---|---|---|
| Bundled default system prompt | 8,725 B | `wc -c scripts/default_system_prompt.txt` |
| All 18 prompt fragments | 25,692 B total | `wc -c scripts/prompt_fragments/*.txt` |
| `TOOL_USE_PREAMBLE` | ~2,532 B | source-line count, harness.ts:200 |
| `NATIVE_LOOP_SYSTEM` | ~1,773 B | source-line count, harness.ts:174 |
| `VERDICT_CLOSING_INSTRUCTION` | ~2,438 B | source-line count, harness.ts:237 |
| `VERDICT_USER_INSTRUCTION` | ~4,041 B | source-line count, conversation.ts:426 |
| `TOOL_SCHEMAS` (11 tools) | ~11,188 B | source-line count, conversation.ts:67 |
| Corpus budget default | 50,000 B | harness.ts:424 (`corpus(50000)`) |
| `TOOL_RESULT_MAX_BYTES` | 8,000 B | conversation.ts:405 |
| Protected newest results | 2 | conversation.ts:412 |

Source-line counts include indentation and TypeScript syntax, so the runtime
strings are smaller. Exact serialized sizes need the bundled measurement in
Appendix A.
