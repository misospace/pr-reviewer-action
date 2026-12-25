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
repositories, and scores a test-local exact/symbol collector against the
same gold items. The scoring shape (recall, items, noise, bytes, estimated
tokens at 4 bytes per token) follows the measured evaluation in
[docs/architecture/syntax-aware-context.md](syntax-aware-context.md), which
is the historical template for this method (#764, removed by the v4
cutover).

Two measurement paths exist for each case:

- v4-tool-surface: a fixed policy drives the real loop tools. It greps
  every identifier on the changed lines (round 1) and reads up to four
  files around the hits (round 2). The policy models a competent model
  inside the loop budgets (`tool-max-rounds` default 4, primary tool
  budget 40 requests). It is a policy, not the model, so the numbers are a
  lower bound on what the surface can retrieve, priced in requests.
- candidate-exact-symbol: a deterministic collector with a
  line-anchored declaration grammar and an indentation-aware scope walk.
  It collects whole touched declarations, module-scope definitions of
  referenced identifiers, and callers, with shadowing excluded. It is
  test-local code and not part of the shipped runtime.

## Evidence: missed defects

The classification covers every vulnerable entry in
`evals/corpus-real-prs.json` (27 real merged PRs whose defects a later PR
fixed, each reviewed at its exact head) plus the counterexample cases in
`evals/organic-regressions.json`. A defect is context-related when its
decisive evidence lives outside the diff hunk and is locatable in the
repository: a definition, a caller, a whole declaration, or a consumer's
semantics.

Eight of the 27 vulnerable entries are context-related:

| id | PR | reviewed head | pattern | gold context |
|---|---|---|---|---|
| pr-reviewer-action-16-61 | [#16](https://github.com/misospace/pr-reviewer-action/pull/16) | `82c4ebe8` | producer-consumer contract | the producer writes tool result status at `.tool_results[].status` |
| pr-reviewer-action-45-130 | [#45](https://github.com/misospace/pr-reviewer-action/pull/45) | `601b9dd2` | producer-consumer contract | `tool-request-timeout-sec` input definition in action.yml |
| pr-reviewer-action-68-83 | [#68](https://github.com/misospace/pr-reviewer-action/pull/68) | `f7cf2425` | diff-polarity leftover | the retained shell enforcement block in run_review.sh |
| pr-reviewer-action-131-274 | [#131](https://github.com/misospace/pr-reviewer-action/pull/131) | `374d8a48` | whole-declaration control flow | the full `resolve_review_scope` function |
| pr-reviewer-action-262-527 | [#262](https://github.com/misospace/pr-reviewer-action/pull/262) | `d2cfd711` | cross-stage dataflow | the corpus rebuild after the tool harness runs |
| dispatch-358-487 | [#358](https://github.com/misospace/dispatch/pull/358) | `20bf4965` | default-parameter definition | `fetchIssues` defaults to open-only issues |
| dispatch-121-389 | [#121](https://github.com/misospace/dispatch/pull/121) | `14e77f18` | consumer semantics | the worker-queue filter that excludes backlog-lane issues |
| pr-reviewer-action-457-547 | [#457](https://github.com/misospace/pr-reviewer-action/pull/457) | `06515038` | concurrent-caller context | the ThreadPoolExecutor path that calls `_get_jwt` |

The remaining 19 vulnerable entries are not context-related, with the
reason for each recorded in `evals/retrieval-validation.json`. Most are
self-contained hunks (the defect is in the added lines) or platform and
framework semantics (GitHub check statuses, WHATWG URL resolution, the
Next.js chunk graph). No repository retrieval surfaces those, so a
retrieval improvement cannot address them.

## Evidence: negative controls

Clean and misleading controls come from three corpora:

- All 15 clean entries in `evals/corpus-real-prs.json` (real merged PRs
  with no later fix). They guard the retrieval against fabrication on
  large, noisy changes such as PR #630 (3,771 changed lines).
- Four misleading controls from `evals/corpus-historical-dogfood.json`:
  scenario 6451 (a deleted name tempts a false still-exists claim), 7481
  (a docs-only change with mention-shaped path tokens), 7577 (a fixture
  that passes on token co-occurrence, not dataflow), and 8004 (a
  dependency bump that must not fabricate historical claims).
- Two controls from `evals/organic-regressions.json`: PR
  [#1888](https://github.com/misospace/pr-reviewer-action/pull/1888), a
  version-shaped scaffold edit that reads exactly like a dependency pin,
  and PR
  [#1886](https://github.com/misospace/pr-reviewer-action/pull/1886), a
  verified counterexample whose controls execute only at the corrected
  head.

The misleading controls matter for this issue more than the clean ones.
Lexical similarity ranks them high: the shadowed binding, the mention of a
path API, and the version-shaped scaffold edit all look like the query.
Retrieval that serves them without scope resolution and exact-head
provenance converts noise into false findings.

## Baseline measurement

Four synthetic cases reconstruct the shapes the evidence table names. The
full table (printed by the test):

| case | path | recall | items | noise | bytes | est tokens | tool requests |
|---|---|---|---|---|---|---|---|
| caller-outside-diff | v4 tools | 1 | 2 | 1 | 129 | 33 | 4 of 40 |
| caller-outside-diff | candidate | 1 | 2 | 1 | 99 | 25 | - |
| definition-outside-diff | v4 tools | 1 | 2 | 1 | 113 | 29 | 4 of 40 |
| definition-outside-diff | candidate | 1 | 2 | 1 | 113 | 29 | - |
| whole-declaration | v4 tools | 0 | 1 | 1 | 246 | 62 | 3 of 40 |
| whole-declaration | candidate | 1 | 1 | 0 | 1,586 | 397 | - |
| ambiguous-same-name | v4 tools | 1 | 3 | 2 | 200 | 50 | 6 of 40 |
| ambiguous-same-name | candidate | 1 | 2 | 1 | 111 | 28 | - |

Three findings follow:

1. The v4 tool surface retrieves the gold item in 3 of 4 cases under the
   bounded policy. The miss is the whole-declaration case: a windowed
   read around the hit does not cover a 40-line function. The surface can
   read whole files, but the loop budgets push a model toward windows, so
   the honest expectation is that this case is flaky, not impossible.
2. The candidate exact/symbol path retrieves the gold item in 4 of 4
   cases with noise equal to or lower than the tool surface on every
   case. Its worst-case cost is 397 estimated tokens, against the corpus
   body budget the loop derives from the declared model window.
3. Retrieval in the current surface is not free. The bounded policy spent
   3 to 6 of the 40 tool requests per case, so retrieval displaces other
   tool work inside one review.

## Head-provenance risks

The v4 tools read the pinned checkout and bind committed reads to the
exact head revision. The harness asserts that a `read_file` result carries
`representation: "committed_source"`, `synthesized: false`, and the head
SHA as `revision`, which is what allows a literal claim at that revision
under the #1015 provenance contract
([source-evidence-provenance.md](source-evidence-provenance.md)).

A persistent index breaks that binding by construction. The harness
materializes an index snapshot at the base commit, then commits a change
to the definition file, and shows the index bytes differ from the head
bytes. Serving index bytes at the reviewed head therefore cannot claim
byte-identity, and `authorizesLiteralClaim` refuses exactly that
combination. An index that is rebuilt or verified per exact head is
correct but keeps no state between runs, so it is not an index anymore;
one that keeps state between runs is stale at every new head until
rebuilt. The staleness risk is structural, not implementational.

## Decision

Reject persistent retrieval for the reviewer. Record the reasons:

1. The measured delta of exact/symbol retrieval over the current tool
   surface is one synthetic case of recall, at bounded token cost, with
   equal or lower noise. The evidence table shows 8 of 27 real missed
   defects are context-related, so the ceiling on value is real but
   narrow, and retrieval measurements say nothing about reviewer use.
   No measured incremental reviewer-quality value exists yet. The #764
   history already shows a stage with good retrieval numbers being
   removed at the v4 cutover.
2. Persistence adds a database, an embedder, and an index lifecycle to a
   single-file JavaScript action, and every stateful design fails the
   exact-head provenance requirement above unless it rebuilds per run.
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
| Evidence table of context-related missed defects and clean/misleading controls with exact review/head references | `evals/retrieval-validation.json`, guarded by the integrity test. Every SHA and review URL is re-checked against the source corpora, and the classification is exhaustive over all 27 vulnerable and 15 clean entries. |
| Baseline measurements for current v4 lookup tools versus candidate exact or symbol retrieval, with relevance, token/noise cost, and head-provenance risks | `tests-v3/repository-retrieval-validation.test.ts`, reported above |
| Documented decision to reject persistence, or a small implementation ticket backed by demonstrated incremental value | This page, Decision section: persistence rejected, with reopen conditions |
| Existing reviewer fully functional with no database, embedder, or persistent index | No `src/` change in this work. The test and data are additive. |
| No approval gate, semantic evidence verifier, or model budget weakened | No `src/` change. The loop budgets are only read, never relaxed. |

## Reproduce

```bash
npm exec -- tsc -p tsconfig.test.json
node --test --test-force-exit .test-build/tests-v3/repository-retrieval-validation.test.js
```
