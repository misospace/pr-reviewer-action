# Signoff offline request measurement (disposable, untracked)

This file records an offline comparison of serialized model-request sizes and
request counts across three trees. Nothing here ran a real model. Each tree
ran its own production request assembly against a fixture and a scripted
model reply. The baseline instrument and its recorded numbers live in
`signoff-context-loop.md` section 7 / Appendix A. This file adds the Signoff
column.

Trees measured:

| Tree | Revision | Worktree |
| --- | --- | --- |
| main | `e4fc0784` | `signoff-context` |
| PR #1985 | `8cc1193a` | `/Users/joryirving/git/pr-reviewer-action` |
| Signoff | working tree, `31c982c8` plus uncommitted changes | `signoff-runtime` |

## 1. Baseline reproduction (step 1)

The existing instrument (`measure.ts` here) re-ran exactly as its Appendix A
says, in temp copies created with `git archive` so neither worktree changed.
Both baselines reproduced the recorded numbers exactly, including request
counts (four per fixture on main, three on PR #1985). The raw rerun outputs
are `baseline-repro-e4fc0784.json` and `baseline-repro-8cc1193a.json` next to
this file.

```bash
TMP=/private/var/folders/jh/4ss4bk3x1zgd8ff7nm_j4r0c0000gn/T/opencode/measure
mkdir -p $TMP/main $TMP/sar
cd /Users/joryirving/git/pr-reviewer-action
git archive e4fc0784 | tar -x -C $TMP/main
git archive 8cc1193a | tar -x -C $TMP/sar
MEAS=docs/audits/fixtures/signoff-context-measure/measure.ts
cp /Users/joryirving/orca/workspaces/pr-reviewer-action/signoff-context/$MEAS $TMP/main/measure.ts
cp /Users/joryirving/orca/workspaces/pr-reviewer-action/signoff-context/$MEAS $TMP/sar/measure.ts
ln -s /Users/joryirving/git/pr-reviewer-action/node_modules $TMP/main/node_modules
ln -s /Users/joryirving/git/pr-reviewer-action/node_modules $TMP/sar/node_modules
ESB=/Users/joryirving/git/pr-reviewer-action/node_modules/.bin/esbuild
for t in main sar; do
  cd $TMP/$t
  node scripts/generate-v3-contract.mjs
  $ESB measure.ts --bundle --platform=node --format=cjs --outfile=measure.bundle.cjs
  node measure.bundle.cjs > measure-out.json
done
```

No dependency install and no network access were needed. `npm ci` was not
run. The instrument only needs `esbuild` (plus any bare module it bundles),
and the `node_modules` of the PR worktree served both temp trees.

## 2. Signoff measurement (step 2)

The Signoff tree drives the real production path: `runReviewEngine` runs end
to end against a real local git fixture repo and a loopback mock model
endpoint that captures every request body. This is the same driving method as
`tests-v3/signoff-engine.test.ts`. The mock replies with the same scripted
investigation the baseline instrument uses: turn 1 calls `read_file`, turn 2
calls `list_tree`, turn 3 answers with the natural terminal verdict (no tool
calls). The engine accepts it, and the run ends after three model requests.
Every counted byte is the engine's own wire byte (the transport sends
`JSON.stringify(payload)`, so the raw body byte count equals the baseline
instrument's `JSON.stringify` byte count).

The script is `measure-signoff.ts` next to this file. It is disposable and
must not be committed as product code. Raw output:
`measure-signoff-out.json`.

```bash
TMP=/private/var/folders/jh/4ss4bk3x1zgd8ff7nm_j4r0c0000gn/T/opencode/measure
SRC=/Users/joryirving/orca/workspaces/pr-reviewer-action/signoff-runtime
mkdir -p $TMP/signoff
rsync -a $SRC/src $TMP/signoff/
rsync -a $SRC/.v3-generated $TMP/signoff/
ln -sfn /Users/joryirving/git/pr-reviewer-action/node_modules $TMP/signoff/node_modules
cd $TMP/signoff
node_modules/.bin/esbuild measure-signoff.ts --bundle --platform=node \
  --format=cjs --outfile=measure-signoff.bundle.cjs
node measure-signoff.bundle.cjs > measure-signoff-out.json
```

## 3. Results

All values are serialized request-body bytes. "First" is the first request.
"System" and "Tools" are the system prompt and the advertised tool-schema
bytes inside the first request. Totals sum all requests in the run.

### main `e4fc0784` (four requests per fixture: two tool turns, one plain-text turn, one closing verdict turn)

| Fixture | Wire | Total | First | System | Tools (count) |
| --- | --- | ---: | ---: | ---: | ---: |
| app-code | OpenAI | 97,621 | 24,674 | 11,331 | 8,214 (10) |
| app-code | Anthropic | 105,124 | 24,526 | 11,400 | 7,961 (10) |
| dependency-upgrade | OpenAI | 114,400 | 28,814 | 15,196 | 8,214 (10) |
| threads-ledger | OpenAI | 135,568 | 34,039 | 19,887 | 8,214 (10) |

### PR #1985 `8cc1193a` (three requests: two tool turns, verdict on the third)

| Fixture | Wire | Total | First | System | Tools (count) |
| --- | --- | ---: | ---: | ---: | ---: |
| app-code | OpenAI | 85,587 | 27,691 | 11,630 | 8,214 (10) |
| app-code | Anthropic | 85,063 | 27,543 | 11,699 | 7,961 (10) |
| dependency-upgrade | OpenAI | 98,007 | 31,831 | 15,495 | 8,214 (10) |
| threads-ledger | OpenAI | 114,084 | 37,190 | 20,186 | 8,214 (10) |

### Signoff working tree (three requests: two tool turns, verdict on the third)

| Fixture | Wire | Total | First | System | Tools (count) | First user msg |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| app-code | OpenAI | 63,605 | 20,447 | 9,931 | 8,630 (11) | 1,642 |
| app-code | Anthropic | 62,570 | 20,109 | 9,931 | 8,311 (11) | 1,642 |
| dependency-upgrade (real lockfile diff) | OpenAI | 522,837 | 173,509 | 9,931 | 8,630 (11) | 141,496 |
| dependency-upgrade (real lockfile diff) | Anthropic | 521,802 | 173,171 | 9,931 | 8,311 (11) | 141,496 |
| dependency-upgrade (parity stub diff) | OpenAI | 66,147 | 21,279 | 9,931 | 8,630 (11) | 2,390 |
| dependency-upgrade (parity stub diff) | Anthropic | 65,112 | 20,941 | 9,931 | 8,311 (11) | 2,390 |
| threads-ledger | OpenAI | 63,767 | 20,501 | 9,931 | 8,630 (11) | 1,697 |
| threads-ledger | Anthropic | 62,732 | 20,163 | 9,931 | 8,311 (11) | 1,697 |

## 4. What the numbers show

1. Signoff sends one conversation of three requests for the scripted shape.
   PR #1985 reaches the same count through a different route, and main spends
   a fourth request on the closing verdict turn.
2. The Signoff first request is smaller than both baselines on every
   comparable row. For app-code OpenAI it is 20,447 bytes against 24,674
   (main) and 27,691 (#1985). The first user message is the large part of the
   difference: 1,642 bytes against 4,489 and 7,198. The Signoff first user
   message carries only the PR title, body, file manifest, capped diff, and
   the terminal review contract. The baselines first turn carries a planning
   digest of a much wider context corpus.
3. The Signoff system prompt is 9,931 bytes and identical across fixtures.
   The baselines grow it per scenario (main: 11,331 app-code, 19,887
   threads-ledger, once the requirement-trace fragment fires). On the
   measured Signoff path no scenario fragment fired.
4. Signoff threads and human reviews never reach the model conversation. The
   threads-ledger first user message is 55 bytes larger than app-code, and
   those bytes are only the longer title and body. The engine uses the thread
   listing for deterministic reconciliation, and this slice feeds the boundary
   no prior-finding list at all (`priorFindings: []` in
   `src/engine/review.ts`).
5. Signoff advertises 11 tools (8,630 OpenAI, 8,311 Anthropic). The baselines
   advertise 10 (8,214 / 7,961).
6. Per-turn growth after the first request is similar on all three trees:
   roughly 600 to 950 bytes per tool-result turn.

## 5. Limits of the comparison

1. Byte counts do not prove latency, token cost, or review quality. No real
   model ran. The usage figures in the scripted replies are fake, and prompt
   token counts do not follow linearly from bytes.
2. The mocks differ between trees. The baseline instrument scripts the
   transport injected into `runToolHarness`. The Signoff run drives the full
   engine over loopback HTTP against a real git fixture repo. Signoff also
   executes the real tool executors, so its tool-result turns carry the real
   untrusted-data envelope.
3. Fixtures match by scenario, not byte-for-byte inputs. Each tree received
   content shaped for its own context pipeline. The baselines fixtures carry
   related-code, linked-issue, repo-map, and standards artifacts that the
   Signoff first turn does not send at all. Part of the size gap is
   architectural (context consolidated and reduced), not a like-for-like trim.
4. The dependency-upgrade row is not fixture-equivalent as-is. The baseline
   fixture carried stub diff text (a header plus two hunk lines) with
   +2104/-2098 metadata, while Signoff sends the real git diff of a 1050-row
   lockfile bump: 141,496 diff bytes, under the diff budget, so no
   truncation fired. The parity variant (a lockfile bump with stub-scale diff
   text) restores the comparison at 66,147 total bytes. Expect real
   dependency-upgrade reviews to cost Signoff the diff-dominated number, and
   note the same cap applies to both trees if the diff exceeds the budget.
5. Anthropic rows exist only for app-code on the baselines, because the
   baseline instrument measured Anthropic only there. Signoff measured both
   wire formats for every fixture.
6. The Signoff numbers come from an uncommitted working tree (`31c982c8` plus
   dirty state). They describe that snapshot, not a released revision.
7. The Signoff run resolved `node` as v26.14.0 while the baseline reruns ran
   v26.15.0. JSON serialization is identical across the two.
8. Only the happy path was measured: a verdict accepted on the third turn.
   Closing-recovery turns, the fallback lane, checkpoint resume replay, the
   fork no-tools posture, and CI-failure withholding were not measured.
9. Nothing captured a production run. Every input is an invented fixture in
   production shapes.

## 6. Not measured

- Real token counts or provider-side cache behavior.
- Review quality or verdict correctness under any configuration.
- The Anthropic dependency-upgrade and threads-ledger rows on the baselines.
- Multi-turn runs past three turns, tool errors, or budget exhaustion.

## 7. Exact-head measurement at `c193a698`

The Signoff column above describes the `31c982c8`-plus-dirty snapshot.
This section re-measures the exact green runtime head `c193a698`
(`v4/runtime` branch) with the version benchmark driver
(`scripts/benchmark/driver.mts`), and adds a same-instrument
released-vs-candidate comparison. Baseline rows reuse the prior
reproduction artifacts (`baseline-repro-e4fc0784.json`,
`baseline-repro-8cc1193a.json`), which reproduce the recorded numbers
exactly; raw driver output: `driver-c193a698.json` next this file.

Instrument: `git archive c193a698` into an isolated tree (committed
state only), shared `node_modules` (runtime dependencies verified
identical: `pg ^8.23.1` on all three refs), the tree's own
`generate-v3-contract.mjs`, driver bundled with the tree's esbuild,
`runReviewEngine` end to end against the loopback mock (state-driven
scripted investigation, no live endpoint), hermetic env (no
`PR_REVIEWER_*`/`GITHUB_*`/`INPUT_*` keys present), node v26.15.0.

### `c193a698` (three requests per run: two tool turns, verdict on third)

| Fixture | Wire | Total | First | System | Tools (count) | First user msg | msToVerdict |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| app-code | OpenAI | 61,043 | 19,593 | 9,047 | 8,630 (11) | 1,673 | 433.4 |
| app-code | Anthropic | 60,008 | 19,255 | 9,047 | 8,311 (11) | 1,673 | 361.2 |
| dependency-upgrade (real lockfile diff) | OpenAI | 520,275 | 172,655 | 9,047 | 8,630 (11) | 141,527 | 419.2 |
| dependency-upgrade (real lockfile diff) | Anthropic | 519,240 | 172,317 | 9,047 | 8,311 (11) | 141,527 | 408.4 |
| dependency-upgrade (parity stub diff) | OpenAI | 63,585 | 20,425 | 9,047 | 8,630 (11) | 2,421 | 365.6 |
| dependency-upgrade (parity stub diff) | Anthropic | 62,550 | 20,087 | 9,047 | 8,311 (11) | 2,421 | 383.0 |
| threads-ledger | OpenAI | 61,205 | 19,647 | 9,047 | 8,630 (11) | 1,728 | 358.7 |
| threads-ledger | Anthropic | 60,170 | 19,309 | 9,047 | 8,311 (11) | 1,728 | 365.3 |

Every run: verdict `approve`, no thrown engine error, no unnecessary
INCOMPLETE. Versus the `31c982c8`-plus-dirty snapshot each row is
roughly 2.5 KB smaller; the exact-head numbers supersede that snapshot
column.

### Three-tree totals (OpenAI rows; wire totals per table above)

| Fixture | main `e4fc0784` | PR #1985 `8cc1193a` | head `c193a698` |
| --- | ---: | ---: | ---: |
| app-code | 97,621 (4 req) | 85,587 (3 req) | 61,043 (3 req) |
| dependency-upgrade | 114,400 (4 req) | 98,007 (3 req) | 520,275 (3 req, real lockfile) |
| dependency-upgrade (parity) | — | — | 63,585 (3 req) |
| threads-ledger | 135,568 (4 req) | 114,084 (3 req) | 61,205 (3 req) |

The dependency-upgrade row is not fixture-equivalent across instruments
(§5.4): the baselines carry the stub-scale diff, `c193a698` carries the
real ~1050-row lockfile bump; the parity row is the comparable variant.

### Same-instrument comparison (driver on both refs)

`scripts/benchmark/measure-refs.mjs --released e4fc0784 --candidate
c193a698 --wire openai --scenario app-code` ran end to end: 5→3
requests, first request 4,081→19,593 bytes, total 96,472→61,043 bytes,
verdict and findings agree, unnecessary-INCOMPLETE false/false. Caveat:
on the v3-era tree the driver's loopback conversation has a different
shape than the `measure.ts` fixture corpus (different driving method),
so cross-instrument rows are not byte-comparable; use this comparison
only for same-instrument direction.

### Reproducible invocation (verified)

```bash
REPO=/Users/joryirving/orca/workspaces/pr-reviewer-action/signoff-runtime
TMP=$(mktemp -d)
git -C "$REPO" archive c193a698 | tar -x -C "$TMP"
ln -sfn "$REPO/node_modules" "$TMP/node_modules"
cd "$TMP"
node scripts/generate-v3-contract.mjs
cp "$REPO/scripts/benchmark/driver.mts" benchmark-driver.mts
node_modules/.bin/esbuild benchmark-driver.mjs --bundle --platform=node \
  --format=cjs --outfile=benchmark-driver.bundle.cjs
node benchmark-driver.bundle.cjs --tree-label c193a698 --wire both > driver-c193a698.json
```

Released-vs-candidate form:
`node scripts/benchmark/measure-refs.mjs --released <ref> --candidate
c193a698 [--wire both|openai|anthropic] [--scenario name,name]`.

### Limits added

1. The `c193a698` numbers describe the exact committed ref, not a dirty
   snapshot; baselines still come from the `measure.ts` instrument (§5.2
   mock differences carry over).
2. The driver runs on the v3-era trees but produces a different
   conversation shape there (5 requests on `e4fc0784`); its baseline
   numbers are same-instrument references, not replacements for the
   `measure.ts` rows.
3. `scripts/benchmark` tooling references `docs/benchmarking.md`, which
   does not exist yet; provider cost stays null offline regardless.
4. Happy path only (§5.8): verdict accepted on the scripted third turn.
