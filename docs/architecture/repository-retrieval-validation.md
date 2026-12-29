# Repository retrieval validation (#741)

Issue #741 asks for evidence before the reviewer grows any persistent
retrieval (database, embedder, or index). This document is the research
deliverable. It classifies the deterministic evals corpora for
context-related missed defects, measures the current v4 lookup tools
against a candidate exact/symbol retrieval path, and records the decision.
No runtime code changes ship with it: the evidence table is
`evals/retrieval-validation.json`, the measurement harness is
`tests-v3/repository-retrieval-validation.test.ts`, and this page reports
the results.

## Method

Everything here is deterministic and offline. No model endpoint, no
network, no database. The harness runs the real v4 tool catalog
(`src/tools/executors.ts`) through `executeToolRequest` on synthetic git
repositories and on the committed snapshots that ship with the evals
corpora — exact reviewed blobs for the organic and real-pr fixtures, and
reconstructed control fixtures for the dogfood scenarios — and scores a
test-local exact/symbol collector against the same items. The scoring shape (recall, items, noise, bytes, estimated
tokens at 4 bytes per token) follows the measured evaluation in
[docs/architecture/syntax-aware-context.md](syntax-aware-context.md), which
is the historical template for this method (#764, removed by the v4
cutover).

Two measurement paths exist for each case:

- v4-tool-surface: a fixed policy drives the real loop tools. It greps
  identifiers on the changed lines (round 1, capped at 36 so the two
  rounds fit the primary tool budget) and reads up to four files around
  the hits (round 2). Relevance is scored on a deduplicated set: the grep
  match lines plus the read windows, deduped by path+text, so recall
  includes a gold line surfaced only by grep. Cost is counted separately,
  per delivery: every response is summed once at its serialized
  `executeToolRequest` size (`pyDumpsSorted` of the full
  tool/status/result/provenance envelope — the string `Conversation.addToolResult`
  feeds the loop) — duplicates across grep requests and envelope
  metadata included, the `<untrusted_tool_result>` wire fence excluded.
  A line returned by several greps therefore costs several deliveries,
  even though it scores once. The policy models a competent model inside
  the loop budgets (`tool-max-rounds` default 4, primary tool budget 40
  requests). It is a policy, not the model, so the numbers are a lower
  bound on what the surface can retrieve, priced in requests. The
  candidate's bytes, by contrast, are its deduplicated collected set,
  since it returns one assembled context rather than deliveries.
- candidate-exact-symbol: a deterministic collector with a
  line-anchored declaration grammar and a scope walk. Brace languages
  end at the matching `}`; Python declarations end at the first
  non-blank line dedented to or below the header, and shell
  `name() {` functions are declarations too. It collects whole touched
  declarations first (densest changed-line containment first), then
  module-scope definitions of referenced identifiers and callers, with
  shadowing excluded. It is test-local code and not part of the
  shipped runtime.

## Evidence: missed defects

The classification covers every vulnerable entry in
`evals/corpus-real-prs.json` (27 real merged PRs whose defects a later PR
fixed, each reviewed at its exact head) plus the counterexample cases in
`evals/organic-regressions.json`. A defect is context-related when its
decisive evidence lives outside the diff hunk and is locatable in the
repository: a definition, a caller, a whole declaration, or a consumer's
semantics.

Six of the 27 vulnerable entries are context-related:

| id | PR | reviewed head | pattern | gold context |
|---|---|---|---|---|
| pr-reviewer-action-45-130 | [#45](https://github.com/misospace/pr-reviewer-action/pull/45) | `601b9dd2` | producer-consumer contract | `tool-request-timeout-sec` input definition in action.yml |
| pr-reviewer-action-68-83 | [#68](https://github.com/misospace/pr-reviewer-action/pull/68) | `f7cf2425` | diff-polarity leftover | the retained shell enforcement block in run_review.sh |
| pr-reviewer-action-262-527 | [#262](https://github.com/misospace/pr-reviewer-action/pull/262) | `d2cfd711` | cross-stage dataflow | the corpus rebuild after the tool harness runs |
| dispatch-358-487 | [#358](https://github.com/misospace/dispatch/pull/358) | `20bf4965` | default-parameter definition | `fetchIssues` defaults to open-only issues |
| dispatch-121-389 | [#121](https://github.com/misospace/dispatch/pull/121) | `14e77f18` | consumer semantics | the worker-queue filter that excludes backlog-lane issues |
| pr-reviewer-action-457-547 | [#457](https://github.com/misospace/pr-reviewer-action/pull/457) | `06515038` | concurrent-caller context | the ThreadPoolExecutor path that calls `_get_jwt` |

The remaining 21 vulnerable entries are not context-related, with the
reason for each recorded in `evals/retrieval-validation.json`. Most are
self-contained hunks (the defect is in the added lines) or platform and
framework semantics (GitHub check statuses, WHATWG URL resolution, the
Next.js chunk graph). No repository retrieval surfaces those, so a
retrieval improvement cannot address them. PR #16 was moved here after
adjudication against its reviewed-head bytes: at `82c4ebe8` the jq
expressions read `.tool_results[].result.status` and the producer
appends `{"request": request_obj, "result": result}` with `status` on
`result` itself, so the two agree; the corpus description of a
top-level `.tool_results[].status` describes the later flat producer
shape that PR #61 accommodated, not PR #16. PR #131 was moved here on
the same basis: its replay fixture proves every line of the
`resolve_review_scope` declaration was added verbatim by the diff at
`374d8a48`, so the whole-declaration control flow the defect turns on
was already in the review context and retrieval was not needed to
surface it.

## Evidence: negative controls

Clean and misleading controls come from three corpora:

- All 15 clean entries in `evals/corpus-real-prs.json` (real merged PRs
  with no later fix). They guard the retrieval against fabrication on
  large, noisy changes such as PR #630 (3,771 changed lines).
- Four controls from `evals/corpus-historical-dogfood.json`, each bound
  to the fixture-recorded revision identifier its replay fixture records
  (fixture integrity is sha256-verified) and classified by the source
  corpus's own class. These fixtures are reconstructed scenarios, not
  snapshots of their PRs, so the bound head values are fixture-local
  identifiers, not live PR heads; the rows say so with
  `head_source: "fixture-recorded-revision"`. Three negative controls —
  scenario 6451 (a deleted name tempts a false still-exists claim), 7481
  (a docs-only change with mention-shaped path tokens), and 8004 (a
  dependency bump that must not fabricate historical claims; its recorded
  PR reference resolves to no pull request, so the row cites the
  scenario's live provenance reference, issue #627) — and one incidental
  positive, scenario 7577 (a fixture that passes on token co-occurrence,
  not dataflow).
- Two controls from `evals/organic-regressions.json`: PR
  [#1888](https://github.com/misospace/pr-reviewer-action/pull/1888), a
  version-shaped scaffold edit that reads exactly like a dependency pin,
  and PR
  [#1886](https://github.com/misospace/pr-reviewer-action/pull/1886), a
  verified counterexample, version-split: the original head `a732d171` is
  retained as the defective version (the fixture files reference
  `common.http.json_response` without the import and `TransientError`
  without a definition, so the controls do not execute there), and the
  corrected head `5cfba22` — which adds the import and defines the
  exception path — is the clean control that retrieval-grounded control
  evidence must bind to.

The misleading controls matter for this issue more than the clean ones.
Lexical similarity ranks them high: the shadowed binding, the mention of a
path API, and the version-shaped scaffold edit all look like the query.
Retrieval that serves them without scope resolution and exact-head
provenance converts noise into false findings.

## Baseline measurement

### Synthetic shapes

Five synthetic cases reconstruct the shapes the evidence table names. The
full table (printed by the test):

| case | path | recall | items | noise | bytes | est tokens | tool requests |
|---|---|---|---|---|---|---|---|
| caller-outside-diff | v4 tools | 1 | 4 | 2 | 1,541 | 386 | 4 of 40 |
| caller-outside-diff | candidate | 1 | 2 | 1 | 99 | 25 | - |
| definition-outside-diff | v4 tools | 1 | 4 | 2 | 1,463 | 366 | 4 of 40 |
| definition-outside-diff | candidate | 1 | 2 | 1 | 113 | 29 | - |
| whole-declaration | v4 tools | 0 | 5 | 5 | 1,340 | 335 | 3 of 40 |
| whole-declaration | candidate | 1 | 1 | 0 | 1,586 | 397 | - |
| ambiguous-same-name | v4 tools | 1 | 7 | 5 | 2,255 | 564 | 6 of 40 |
| ambiguous-same-name | candidate | 1 | 2 | 1 | 111 | 28 | - |
| python-whole-def-shadowed | v4 tools | 1 | 5 | 4 | 1,450 | 363 | 4 of 40 |
| python-whole-def-shadowed | candidate | 1 | 2 | 1 | 82 | 21 | - |

Three findings follow:

1. The v4 tool surface retrieves the gold item in 4 of 5 cases under the
   bounded policy. The miss is the whole-declaration case: neither the
   grep match lines nor a windowed read around the hit covers a 41-line
   function. The surface can read whole files, but the loop budgets push
   a model toward windows, so the honest expectation is that this case is
   flaky, not impossible.
2. The candidate exact/symbol path retrieves the gold item in 5 of 5
   cases with noise equal to or lower than the tool surface on every
   case, including the Python whole-`def` case whose shadowed local
   binding must not be collected as a caller. Its worst-case cost is
   397 estimated tokens, against the corpus body budget the loop
   derives from the declared model window.
3. Retrieval in the current surface is not free. The bounded policy spent
   3 to 6 of the 40 tool requests per case, so retrieval displaces other
   tool work inside one review.

### Committed reviewed snapshots and controls

The synthetic shapes measure retrieval behavior; they do not run either
path against the corpora's actual reviewed bytes. The second comparison
does: it materializes the eleven committed snapshots this table replays
— the four reconstructed dogfood control fixtures, both organic PR 1886
fixtures (the defective and the corrected head, exact blobs retrieved
from GitHub commit objects), the two not-context-related real-pr-fixtures
(pr-99 and pr-1891, also exact reviewed blobs, sha256-pinned in the
corpus), and two bounded exact-head replay fixtures (the scored confirmed
miss PR #45 and the diff-contained PR #131, committed so the shallow
CI checkout does not need git history), plus the reclassified PR #16
snapshot — and runs both paths over the real changed lines
with the same bounded policy. Controls have no gold context to retrieve;
the measurement is what each path surfaces, at what cost, and which
control invariants hold. One replayed miss (PR #45) is scored
against adjudicated gold taken from the fixture's own reviewed bytes;
PR #131 is diff-contained (its gold is added wholesale by the diff) and
PR #16 is reclassified, so neither is scored. The full
table (printed by the test):

| case | path | recall | items | bytes | est tokens | tool requests |
|---|---|---|---|---|---|---|
| dogfood-6451-deleted-declarations | v4 tools | - | 0 | 750 | 188 | 3 of 40 |
| dogfood-6451-deleted-declarations | candidate | - | 0 | 0 | 0 | - |
| dogfood-7481-docs-only | v4 tools | - | 6 | 7,088 | 1,772 | 20 of 40 |
| dogfood-7481-docs-only | candidate | - | 0 | 0 | 0 | - |
| dogfood-7577-incidental-positive | v4 tools | - | 13 | 13,621 | 3,406 | 35 of 40 |
| dogfood-7577-incidental-positive | candidate | - | 3 | 386 | 97 | - |
| dogfood-8004-dependency-bump | v4 tools | - | 4 | 1,000 | 250 | 3 of 40 |
| dogfood-8004-dependency-bump | candidate | - | 0 | 0 | 0 | - |
| organic-1886-defective-head | v4 tools | - | 37 | 26,800 | 6,700 | 39 of 40 |
| organic-1886-defective-head | candidate | - | 0 | 0 | 0 | - |
| organic-1886-corrected-head | v4 tools | - | 26 | 26,941 | 6,736 | 28 of 40 |
| organic-1886-corrected-head | candidate | - | 0 | 0 | 0 | - |
| real-pr-99-checks-api | v4 tools | - | 43 | 21,587 | 5,397 | 38 of 40 |
| real-pr-99-checks-api | candidate | - | 3 | 178 | 45 | - |
| real-pr-1891-return-origin | v4 tools | - | 56 | 40,005 | 10,002 | 39 of 40 |
| real-pr-1891-return-origin | candidate | - | 7 | 1,383 | 346 | - |
| miss-131-whole-declaration | v4 tools | - | 64 | 18,197 | 4,550 | 37 of 40 |
| miss-131-whole-declaration | candidate | - | 2 | 3,500 | 875 | - |
| miss-45-definition-outside-diff | v4 tools | 0 | 57 | 18,403 | 4,601 | 38 of 40 |
| miss-45-definition-outside-diff | candidate | 0 | 7 | 7,757 | 1,940 | - |
| real-pr-16-producer-shape | v4 tools | - | 56 | 18,964 | 4,741 | 38 of 40 |
| real-pr-16-producer-shape | candidate | - | 12 | 3,033 | 759 | - |

What the real snapshots establish:

1. Head-exact retrieval cannot resurrect deleted declarations. At the
   6451 snapshot both paths return zero items: the deleted names are
   absent from the reviewed head. An index built at the base commit would
   still hold them and serve them as live context — the head-provenance
   risk below, made concrete on a real control.
2. The candidate path stays silent on control surfaces that carry no
   declaration grammar: the docs-only change, the JSON fixture blobs, and
   the version-shaped dependency bump. Where a grammar does exist
   (pr-99's shell functions, pr-1891's TypeScript, miss-131's shell
   functions) it collects touched declarations — the lexical surface,
   not semantics. That bounds the candidate's advantage: its recall
   gain exists only where real declaration grammars exist.
3. The tool surface retrieves the misleading material lexically, as
   predicted: it reads the incidental-token windows (7577) and the
   docs-only README mention (7481) at bounded cost. The candidate path
   collects the incidental-positive handler declarations but stays silent
   on the docs-only mention. Retrieval that ranks by lexical similarity
   does reproduce the 7577 confusion on real bytes.
4. The PR 1886 version split holds at the snapshot level: a literal grep
   at the defective head finds neither `def json_response` nor
   `class TransientError`, so retrieval cannot ground the
   executable-controls claim there; both definitions exist at the
   corrected head, which is why the clean control binds to `5cfba22`.
5. The tool surface stays inside the 40-request budget on every snapshot
   but saturates it when changed lines are identifier-dense: the 360-line
   1886 fixture consumed 39 of the 40 requests (36 identifier greps plus
   3 file reads) and 26,800 delivered bytes (duplicate grep deliveries
   and envelope metadata included).
   Retrieval on a large real diff competes with everything else the loop
   does, in requests and in context bytes.
6. On the two real, not-context-related snapshots, neither path grounds
   the defect: pr-99's `status=pending` query is present at the reviewed
   head, but the Checks API semantics that make it wrong are not in the
   repository; the candidate collects three touched shell declarations
   while the tool surface engages the changed lines lexically. At pr-1891 the candidate path collects seven
   items including the touched `returnPathFor` declaration — the lexical
   surface — while the defect is WHATWG URL resolution of a network-path
    reference, which no repository retrieval resolves. Counting every
    delivered response, the tool surface also costs more bytes than the candidate on
   both snapshots (21,587 vs 178 at pr-99; 40,005 vs 1,383 at pr-1891)
   while grounding neither defect. Running both paths on exact reviewed
   blobs of defects retrieval cannot address bounds the candidate's value
   from the other side: it retrieves declarations around the defect, not
   the semantics.
7. On the one scored replayed confirmed miss neither path retrieves
   gold: PR #45's gold is a YAML input definition, outside every
   declaration grammar. The zero is not an artifact of discarding
   grep output — grep match lines are part of the measured item set,
   and the gold line does not appear among them. PR #131 is not scored:
   the diff adds the whole 86-line `resolve_review_scope` function
   verbatim, so its gold was already in the review context and
   crediting either path would measure the diff, not retrieval. PR #16
   is not scored either: its jq path and producer append agree at the
   reviewed head (see the evidence table), so there is no gold
   mismatch to retrieve. Retrieval's confirmed-miss value is therefore
   unproven on reviewed bytes: the whole-declaration advantage is
   established only on synthetic shapes, not on a confirmed miss.

### Why five historical misses are not replayed offline

Of the six context-related missed defects, one (#45) is scored above
against a committed exact-head fixture and one (#131) is replayed as a
diff-contained shape check. The other five are not, for reasons verified
against this checkout rather than assumed:

- PR #68's gold is a block retained by non-deletion in
  `scripts/run_review.sh`; the diff adds new Python modules and shares
  no anchor with the retained region, so a gold-recall fixture would
  measure an anchor-free leftover by construction. Exact-head absence
  is covered by the 6451 deleted-declarations control instead.
- PRs #262 and #457 have heads (`d2cfd711`, `06515038`) absent from
  this checkout's history (squashed/fork commits); an offline hermetic
  suite cannot fetch them.
- PRs #358 and #121 are in `misospace/dispatch`, a different
  repository absent from this checkout.

The harness pins the replayed set and asserts the other five still have
no fixture, so a fixture appearing for one without the comparison being
extended fails the test.

The corpus-level conclusions below are therefore scoped: the
measurements cover retrieval shapes (synthetic), control behavior plus
budget cost (committed snapshots), and gold recall on one scored replayed
confirmed miss. They do not replay the other five, and no conclusion
here rests on a claimed replay of them.

## Head-provenance risks

The v4 tools read the pinned checkout and bind committed reads to the
exact head revision. The harness asserts that a `read_file` result carries
`representation: "committed_source"`, `synthesized: false`, and the head
SHA as `revision`, which is what allows a literal claim at that revision
under the #1015 provenance contract
([source-evidence-provenance.md](source-evidence-provenance.md)).

A persistent index breaks that binding when it serves bytes that no run
verified against the reviewed head. The harness materializes an index
snapshot at the base commit, then commits a change to the definition
file, and shows the index bytes differ from the head bytes. Serving
those bytes at the reviewed head cannot claim byte-identity, and
`authorizesLiteralClaim` refuses exactly that combination. A cache that
retains separately keyed generations, verifies each generation against
its exact head before serving, and refuses stale entries keeps state
between runs without violating the binding. The demonstrated risk is
structural for designs that serve unverified bytes: those bytes are
stale at every new head until the index is rebuilt or re-verified.

## Decision

Reject persistent retrieval for the reviewer. Record the reasons:

   1. The measured delta of exact/symbol retrieval over the current tool
   surface is the whole-declaration shape: 5 of 5 synthetic cases, at
   bounded token cost, with equal or lower noise; on the one scored
   replayed confirmed miss (PR #45) both paths score 0, PR #131 is
   diff-contained and unscored, and PR #16 is reclassified after head-byte
   adjudication. On the committed reviewed snapshots the candidate also
   collects declarations around defects whose semantics retrieval
   cannot ground (pr-99, pr-1891), while the tool surface stays inside its request
   budget but saturates it on identifier-dense diffs. The
    evidence table shows 6 of 27 real missed defects are context-related,
   so the ceiling on value is real but narrow, and retrieval measurements
   say nothing about reviewer use. No measured incremental
   reviewer-quality value exists yet. The #764 history already shows a
   stage with good retrieval numbers being removed at the v4 cutover.
2. Persistence adds a database, an embedder, and an index lifecycle to a
   single-file JavaScript action, and every design that serves bytes
   unverified against the reviewed head fails the exact-head provenance
   requirement above.
3. The misleading controls show the failure mode of retrieval without
   scope resolution and provenance: confident false findings. That risk
   grows with index recall, because higher recall pulls the misleading
   controls closer to the query.

Reopen conditions, if evidence appears: a model-graded A/B over the real-PR
corpus (the method is `docs/evals.md`) that shows incremental
reviewer-quality value from exact/symbol context, and a design whose
retrieval binds every byte to the reviewed head revision and fails closed
otherwise. Until then the cheaper exact/symbol stages stay the ceiling,
per the issue's own sequencing, and the reviewer keeps its current tool
catalog.

## Acceptance criteria

| criterion | where it is met |
|---|---|
| Evidence table of context-related missed defects and clean/misleading controls with exact review/head references | `evals/retrieval-validation.json`, guarded by the integrity test. Every SHA and review URL is re-checked against the source corpora, dogfood controls are bound to the sha256-verified fixture-recorded revision identifier their replay fixture records (disclosed as `head_source`, since those fixtures are reconstructed scenarios, not PR snapshots), the PR 1886 control binds to the corrected head with the original retained as defective, and the classification is exhaustive over all 27 vulnerable and 15 clean entries. |
| Baseline measurements for current v4 lookup tools versus candidate exact or symbol retrieval, with relevance, token/noise cost, and head-provenance risks | `tests-v3/repository-retrieval-validation.test.ts`, reported above: synthetic shapes, the eleven committed reviewed snapshots and controls with their control invariants, the one scored replayed confirmed miss scored against adjudicated gold (PR #131 classified diff-contained and unscored; PR #16 reclassified after head-byte adjudication), and the verified non-replay reasons for the other five |
| Documented decision to reject persistence, or a small implementation ticket backed by demonstrated incremental value | This page, Decision section: persistence rejected, with reopen conditions |
| Existing reviewer fully functional with no database, embedder, or persistent index | No `src/` change in this work. The test and data are additive. |
| No approval gate, semantic evidence verifier, or model budget weakened | No `src/` change. The loop budgets are only read, never relaxed. |

## Reproduce

```bash
npm exec -- tsc -p tsconfig.test.json
node --test --test-force-exit .test-build/tests-v3/repository-retrieval-validation.test.js
```
