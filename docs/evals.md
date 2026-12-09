# Evaluation harness, semantic scoring, and the LLM judge

This document owns the evaluation runbooks: the graded corpora, how to run
`scripts/eval_harness.py` locally and via CI, how merge-safety dispositions
are scored, the offline semantic gate, and the on-demand semantic judge.

The corpora are `evals/corpus-agentic.json`, `evals/corpus-repo-context.json`,
and `evals/corpus-specialists.json`, wired into CI by the `eval-harness`
workflow (`.github/workflows/eval-harness.yaml`). `evals/corpus-real-prs.json`
(real merged PRs at their pinned head, see below) is run manually for now.
Every scenario in `evals/corpus-agentic.json` replays from a pinned fixture
(see "Agentic corpus replay" below), so the sweep never depends on a live
pull request. Use this page for manual runs or when triaging a failing
scheduled regression sweep.

## Corpus authority qualification

`evals/corpus-authority.json` contains pinned adversarial cases and clean controls.
The cases test PR text, linked issues, and source comments alongside repository
conventions and linked acceptance criteria. The replay uses reconstructed base
commits and pinned issue bodies. The real-PR scorer reports defect detection,
verdicts, and false positives for the clean controls. A defect hit matches a
file anchor; it does not prove that the finding describes the correct defect.
Review the findings and output format as well as the scores.

Semantic qualification is outstanding. Fixture integrity and context assembly
checks do not measure model resistance to these instructions. Run the existing
harness with this corpus only after the operator authorizes a model evaluation.
Record model identity, runs, errors, detection, and false-positive results.

## Prerequisites

| What | Why |
|---|---|
| Python 3.12+ | Runs `scripts/eval_harness.py` |
| `AI_MODEL`, `AI_BASE_URL`, `AI_API_KEY` (env or repo secrets) | Target model endpoint for the review pass |
| `GITHUB_TOKEN` (env or repo secrets) | Lets the harness read live pull request data. The agentic corpus does not need it, because every scenario replays from a pinned fixture |
| A writable directory for `eval-report/eval-report.json` | Holds the JSON report (also uploaded as an Actions artifact) |

## Run locally

```bash
python scripts/eval_harness.py \
    --corpus evals/corpus-agentic.json \
    --modes tools_off native_loop \
    --runs-per-mode 10 \
    --model "$AI_MODEL" \
    --base-url "$AI_BASE_URL" \
    --output eval-report/eval-report.json
```

The harness reads the model API key from `AI_API_KEY` and the forge token
from `GITHUB_TOKEN` or `GH_TOKEN`. Both values stay in the environment.
The harness refuses `--api-key` and `--github-token` arguments (#1410).
A secret in an argument list is visible to every other process on the host.

The `--modes` flag accepts one or more modes (space-separated on the shell
line, repeated `--modes x --modes y` works too). The default is
`tools_off native_loop`.

Deep runs can additionally A/B the specialist execution shape (#635) via
`--deep-execution three_call|combined_scout|prime_then_fanout`
(default `three_call` = the production architecture, never changed by the
flag alone). Deep runs are labelled `+deep` / `+deep-scout` / `+deep-prime`
in the report. Per-mode the report additionally tallies specialist-phase
token telemetry (`avg_specialist_tokens_input`/`_output`/`_cached` — cached
is the provider's cached-input count where exposed, sourced from the
aggregate's metered `usage_totals` so the combined-scout call counts once)
and `avg_specialist_lead_overlap` (cross-role duplicate leads), plus
per-mode `avg_specialist_requests`/`avg_specialist_request_bytes` (actual
wire attempts and serialized payload bytes, metered on the aggregate) and
the aggregate `execution` field from `specialists.json`. A production
switch away from `three_call` must be
justified by these measured numbers under #635's decision rule, never by
latency alone (see
[the execution-shape ADR](architecture/deep-review-execution-shape.md)).

## Run via CI

The `eval-harness` workflow has two triggers:

- **`workflow_dispatch`** — runs on demand from the Actions tab. Inputs:
  `corpus` (default `evals/corpus-agentic.json`; choose
  `evals/corpus-repo-context.json` for the repository-context fixtures,
  `evals/corpus-specialists.json` for the deep-review specialist fixtures),
  `modes` (default `tools_off native_loop`), `runs-per-mode` (default `10`),
  `max-prs` (blank = corpus default), `deep` (choice `false` / `true` /
  `both`, default `false` — the deep-review specialist A/B; absent inputs,
  i.e. the scheduled run, default to standard-only), `telemetry-issue`
  (default `1801` — the issue that receives the weekly summary).
- **`schedule`** — weekly Monday 06:00 UTC sweep against `main`, with the
  sample capped at 3 runs per mode (the dispatch input defaults to 10).
  The cap shrinks the planned sweep to 24 reviews so more of them fit the
  job-relative budget; it does not claim they all do — the budget stops
  launching early and reports the shortfall as partial coverage, and the
  first sweeps' measured runtimes show how many actually fit (#1946). The
  scheduled run additionally posts a Markdown summary to
  `GITHUB_STEP_SUMMARY` and as a comment on the tracker issue, so
  regressions are discoverable from the issue tracker. The tracker is issue
  #1801. Issue #472 opened the workflow and closed in August 2026, so it
  must not stay the destination for the weekly telemetry (#1799). Change the
  destination with the `telemetry-issue` input.

### Sweep budgets and partial reports (#1946)

A cancelled CI job loses everything it had not written. Two environment
knobs bound the sweep so the report always exists:

- `EVAL_REVIEW_TIMEOUT_SEC` (per-review wall clock, default 1200s) caps any
  single hung review.
- `EVAL_SWEEP_BUDGET_SEC` (whole-sweep wall clock; unset = unbounded) makes
  the harness stop **launching** new reviews when the budget is spent. It
  never kills a review in flight. The partial report is still written and
  carries `metadata.planned_runs`, `metadata.not_attempted_runs`,
  `metadata.not_attempted_runs_by_mode` (per-mode gaps, because the serial
  sweep can truncate the mode arms unequally), and
  `metadata.sweep_budget_exhausted`; the weekly summary renders that as an
  explicit coverage warning with the per-mode split when present, so a
  partial sweep is never read as a full one. A run the budget never
  launched enters no mode's totals and no rate; it shows up only as
  `not_attempted_runs`.

The `eval-harness` workflow sets both for **both triggers**
(`workflow_dispatch` and `schedule`), with the budget **job-relative** (a
90-minute job): a step records the job-start epoch, and the harness step
launches with `EVAL_SWEEP_BUDGET_SEC = 5400 - in-flight cap - 300s tail -
300s slack - elapsed setup`, clamped to at most `4200s` and failing fast
(never running unbounded) if setup leaves less than a minute. A manual
sweep is bounded the same way: an over-long dispatch is truncated at the
budget and reported as partial coverage, instead of being cancelled at the
job timeout with nothing written. The in-flight margin is the per-review
cap — 600s scheduled, 1200s manual — so the review
still in flight when the budget closes, the partial-report write, the
artifact upload and the summary fit inside the job timeout even after a slow
`npm ci` / build. The separate **slack** keeps that sum strictly under the
5400s limit rather than landing exactly on it: a slow report write or artifact
upload that overruns the tail estimate then still has room, instead of pushing
the job onto the timeout where GitHub cancels the run and the just-written
partial report is lost. A scheduled sweep is 4 fixtures x 2 modes x 3 runs =
24 serial reviews. The 600s per-review cap is set only
for the scheduled trigger; a manual dispatch keeps the 1200s default so a
slow-but-successful local review is never scored as a timeout miss. A
missing report is a summary failure,
never a silent skip: a sweep that wrote no report published no rates. The
report's profile is what the runtime observed rather than what the harness
meant to configure: `metadata.model` / `metadata.api_format` are parsed from
the `analysis_engine.txt` marker of the first run that recorded one (each
run's own record still carries its own engine), and `metadata.engine_provenance`
says whether that came from the marker (`observed`), only partly (`partial`),
or from the harness's own configuration (`configured`).

Two scheduled-sweep failures motivate this (#1946): the 2026-11-30 run
errored all 80 reviews because the step environment was unbound (each child
reported `Required input 'ai-base-url' is missing`; fixed by #1884 and now
regression-pinned provider-free in
`tests/test_eval_harness_provider_free_runtime.py`), and the 2026-12-07 run
could not fit 80 local reviews in 90 minutes and was cancelled with no
report.

For CI, the workflow uses the existing local fallback profile: repository
variables `FALLBACK_MODEL`, `FALLBACK_FORMAT`, and `LITELLM_URL`, plus the
`LITELLM_API_KEY` secret. Keep that profile pointed at local inference; the
sweep does not inherit the primary or smart model. Missing configuration
fails before launching individual evaluations. The standalone harness still
accepts its ordinary `AI_*` environment configuration.

The JSON report is uploaded as the `eval-report` artifact when a report exists
(including failed runs) so regressions can be diffed week-over-week.

## Merge-safety disposition scoring (#661)

Every semantic run carries two **independent** verdicts:

- **Review quality** (`passed`, aggregated into scenario `pass_rate` over
  *reviewer runs only*) — whether the output actually satisfies the scenario:
  capability hits, evidence anchors, stage/route applicability, negative
  controls, and — on vulnerable scenarios — a `correct` merge-safety
  disposition. A found-but-suppressed or badly repaired detection is a miss,
  never a pass.
- **Disposition calibration** (`disposition_calibration_pass`, aggregated into
  `disposition_calibration_rate`) — whether the scorer classified a REFERENCE
  (answer-key) fixture into its declared `expected_disposition`. Fixtures that
  declare the field are marked `calibration_run`, never counted as reviewer
  successes, and excluded from `pass_rate`, evidence rates, and cost averages
  (`reviewer_runs` / `calibration_runs` split the accounting). A misclassified
  calibration fixture still fails the corpus gate: the overall `passed`
  requires both `pass_rate == 1.0` (reviewer runs) and calibration rate
  `== 1.0`, so deliberately bad answer-key outputs are exercised by CI without
  ever inflating the headline success rate.

The disposition itself — reported per run, per scenario
(`merge_safety_disposition_counts` for reviewer outputs,
`merge_safety_calibration_disposition_counts` for the answer key, and in the
summary, with `merge_safety_suppressed_pre_existing_runs` /
`merge_safety_invalid_remediation_runs` describing observed reviewer outputs
only) — explains *why* the run found or missed the defect:

- `correct` — defect found, and any recommended remediation satisfies the
  scenario's `remediation_expectations` (`required` substrings every proposal
  must cover, `forbidden` repair shapes — the wrapper-only lifecycle repair,
  the keep-the-silent-fallback repair — that always fail);
- `not_found` — the causal chain never fired;
- `suppressed_pre_existing` — the defect was found but waved off as
  pre-existing to the targeted commit in the same sentence (sentence-local:
  attribution language plus an explicit decline; re-asserting the merge
  blocker overrides the suppression reading, so attribution metadata alone
  stays `correct`). Counted as a miss, never a pass;
- `invalid_remediation` — correct detection, but the recommended fix is a
  forbidden repair shape or misses a required element;
- `speculative_false_positive` — a finding that asserts or hedges a defect the
  causal chain does not support.

Live runs never declare `expected_disposition`, so every live run is a
reviewer run; its disposition is telemetry.

## Counterexample-falsification scoring (#757)

Scenarios may declare a `falsification_expectations` contract:
`boundary_any_of` (needles showing the reviewer named the changed decision
boundary) and `counterexample_any_of` (needles showing a concrete falsifying
input for THIS scenario was constructed). The scorer emits per-run telemetry —
`boundary_understood`, `counterexample_attempted` (found, or a generic attempt
cue fired), `counterexample_found`, `finding_correct` — and on vulnerable
scenarios **passes a run only when `counterexample_found` is true**: restating
the intended design, citing green tests, or observing parity hits the boundary
needles but is never a pass (the #756 verification-by-coherence failure).
`counterexample_attempted` stays telemetry so a treatment-vs-baseline A/B can
measure attempt rate separately from success. Four capability classes carry
the failure mechanisms: `boundary_scope_leak`, `information_loss_ordering`,
`cooccurrence_false_flow`, `incidental_positive_fixture`. The report summary's
`falsification` block aggregates the rates (scenarios without a contract
contribute nothing, never a zero) plus `clean_control_preserved_rate` (the
fraction of negative-control scenarios with zero false attributions). The
#757 fixtures in `evals/corpus-historical-dogfood.json` (7571–7584) cover the
four PR #756-derived path-domain classes plus parser/normalizer, auth/policy,
and state/retry cross-domain pairs, each with a fixed negative control.

**Measured result (2026-09-26, `qwen3.8-flash-next`, 1 rep per arm, 38
scenarios, 7 vulnerable fixtures).** No prompt-level treatment improved
detection, so none ships:

| Arm | Pass rate | Counterexample found | Attempted | Negative-control FP |
| --- | --- | --- | --- | --- |
| A: main's assembled prompt, `tools_off` | 41.7% | 2/7 | 29% | 0% |
| B: + falsification guidance fragment | 41.7% | 2/7 | 86% | 0% |
| C: A + adversarial correctness specialist (`--deep-review true`, `DEEP_REVIEW_ADVERSARIAL_CORRECTNESS=true`) | 38.2% | 1/7 | 14% | 6.7% |

B raised the attempt rate without finding one more counterexample, and C was
slightly worse on every axis at 2.5x the latency, the third time (after #666)
a prompt treatment moved how the review is written rather than what it
detects. The scorer, fixtures, and the default-off adversarial arm remain as
the measurement instrument. An earlier MiniMax A/B recorded here is void: an
LLM-proxy response cache replayed identical requests, so its "3 reps" were one
sample each. Before trusting reps, confirm repeated runs of one scenario
return different responses.

To re-run an arm comparison, pin arm A's prompt with `--system-prompt-file`
(replace mode, no fragment substitution). It must be **main's fully assembled
prompt for the eval conditions**, not the raw placeholder-stripped file, which
would silently drop the related-code and PR-thread guidance and make the
comparison invalid. Materialize it through main's own assembler. Credentials
come from the environment (`AI_API_KEY`, `GITHUB_TOKEN`), never argv:

```bash
git worktree add /tmp/757-baseline main
( cd /tmp/757-baseline
  SCRIPT_DIR=/tmp/757-baseline/scripts
  sed -n '/^apply_system_prompt_fragments()/,/^}/p' "$SCRIPT_DIR/sections/config.sh" > /tmp/asm.sh
  printf '{"pr_kind":"app_code"}' > classification.json
  source /tmp/asm.sh
  SYSTEM_PROMPT="$(<scripts/default_system_prompt.txt)" SYSTEM_PROMPT_IS_DEFAULT=1 \
    RELATED_CODE_CONTEXT=true PR_THREAD_CONTEXT=true REVIEW_VERBOSITY=normal
  apply_system_prompt_fragments
  printf '%s' "$SYSTEM_PROMPT" > /tmp/baseline-prompt.txt )
git worktree remove /tmp/757-baseline
export AI_API_KEY=... GITHUB_TOKEN=...   # read by the harness; never pass on argv
export EVAL_REVIEW_TIMEOUT_SEC=1800        # slow local models overrun the 1200s default
# arm A
python scripts/eval_harness.py --corpus evals/corpus-historical-dogfood.json \
    --modes tools_off --runs-per-mode 1 --model "$AI_MODEL" --base-url "$AI_BASE_URL" \
    --system-prompt-file /tmp/baseline-prompt.txt --output eval-report/armA.json
# arm C: same prompt, adversarial correctness specialist on
DEEP_REVIEW_ADVERSARIAL_CORRECTNESS=true python scripts/eval_harness.py \
    --corpus evals/corpus-historical-dogfood.json --modes tools_off --runs-per-mode 1 \
    --model "$AI_MODEL" --base-url "$AI_BASE_URL" --deep-review true \
    --system-prompt-file /tmp/baseline-prompt.txt --output eval-report/armC.json
```

Compare the reports' `summary.falsification` blocks
(`counterexample_attempted_rate`, `counterexample_found_rate`,
`finding_correct_rate`) and the negative-control `false_positive_rate`.

## Semantic judge instrument (on-demand; never in normal CI)

The deterministic scorer above stays the CI regression gate. Because a curated
phrase vocabulary cannot recognise a semantically correct detection phrased in
new words, live A/B measurement uses a separate, answer-key-calibrated **LLM
judge** instead. It is a measurement instrument only — it never runs in normal
CI and never affects a review verdict.

- **`pr_reviewer/semantic_judge.py`** — pure primitives: the frozen judge system
  prompt (`JUDGE_PROMPT_VERSION`), rubric rendering from a calibration
  scenario's `answer_key`, `blind_response` (strict allowlist that strips
  arm/mode/rep/route identity so the judge cannot see which side of an A/B a
  response came from), tolerant strict-JSON parsing, and verbatim-citation
  validation (every cited span must appear in the reviewer output, with only
  case/inline-backticks/curly-quote normalisation — a fabricated citation is
  discarded, fail-closed).
- **`evals/judge-calibration-corpus.json`** — the judge's calibration and
  adversarial suite: the offline answer-key references from
  `evals/corpus-historical-dogfood.json` copied verbatim, plus paraphrase and
  near-miss fixtures authored from the answer-key mechanisms. Rubric language is
  derived only from those fixtures — never from live reviewer outputs.
- **`scripts/run_judge_calibration.py`** — drives the judge over that suite and
  gates on **100% disposition agreement** before the judge may be used for live
  measurement. The first attempt runs at temperature 0.0; a retry (transport
  fault, unparseable output, or a citation that does not appear verbatim — never
  a well-formed verdict that merely disagrees) re-rolls at a higher temperature,
  because at temperature 0 an output-adherence glitch reproduces identically.
  Run it against an OpenAI-compatible endpoint:

  ```bash
  export JUDGE_BASE_URL="https://judge.internal/v1"   # may carry a credential
  python3 scripts/run_judge_calibration.py \
      --judge-model "$JUDGE_MODEL" \
      --output judge-calibration-report.json
  ```

  The judge key is read from `JUDGE_API_KEY` and must never be passed on argv.
  Both `scripts/run_judge_calibration.py` and `scripts/live_judge_score.py` read
  the judge key from the environment only. Both refuse a credential argument
  and an argument they do not know. A refusal names the option only. It never
  echoes an argument value, because a mistyped value may carry a secret.

  The report records `base_url` with any URL userinfo redacted
  (`https://***@host`). The runner records the resolved credential-free
  endpoint, so a report from the command line shows no userinfo; the
  redaction guards a caller that passes a credential-bearing URL directly.
  The report binds the endpoint with `base_url_sha256`, the SHA-256 of the
  normalized endpoint URL with any userinfo stripped (#1424). The digest
  covers the credential-free request target that the transport resolves,
  because reports are shared (#1414). A digest over the credential-bearing
  URL would be an offline password oracle: a reader of the report could test
  candidate endpoint passwords against it without ever contacting the
  endpoint. The credential rides the `Authorization` header, so it does not
  need to be part of the recorded identity.

  Rotate the endpoint credential (the URL userinfo or `JUDGE_API_KEY`) and a
  calibration artifact stays valid. The artifact no longer proves that the
  live run uses the same credential, so make sure that a rotated credential
  addresses the same judge model behind the endpoint. Change the endpoint
  itself (the scheme, host, port, or path) and the artifact no longer
  matches; run `scripts/run_judge_calibration.py` again to record the new
  endpoint. An artifact recorded by tooling older than this change digested
  the credential-bearing URL, so it never matches the current tooling; run
  `scripts/run_judge_calibration.py` again to record it with the current
  digest.

  A credential rides exactly one channel, and that channel is always an HTTP
  auth header: `JUDGE_API_KEY` becomes `Authorization: Bearer …`, while a
  credential in the endpoint URL's userinfo is moved into
  `Authorization: Basic …` before the request. It never rides in the request
  URL — Python's urllib keeps a URL userinfo inside the request's `Host`
  value, so it would reach the outbound request and every proxy log (#1414).
  Supplying both channels at once is refused before any request is sent.

  The endpoint URL may carry a credential, but never on the command line:
  every other process on the host can read an argument list. A `--base-url`
  that carries a URL userinfo — or an `@` its authority cannot claim — is
  refused, in every form the flag can take. Put such an endpoint in
  `JUDGE_BASE_URL` in the environment, as the example above does. The runner
  reads the environment when the command line carries no endpoint, and the
  command-line value wins when both are set.

  The endpoint URL is itself refused when it is not an absolute http(s) URL,
  carries a query or a fragment (the transport appends the completion path to
  the base path), hides the credential behind an encoded `@` (urllib
  unquotes the authority into the request's `Host` value, so an encoded
  userinfo would ride the request just the same), or carries an `@` outside
  its authority (a password with an unencoded `/` ends the authority early,
  so the userinfo lands in the request path).

  A credential can also ride in the endpoint URL's path — some gateway
  providers hand out URLs like `https://host/<token>/v1`. A path segment
  cannot be reliably distinguished from a legitimate path part, so the
  endpoint resolution neither refuses nor strips one (#1429): the request
  target keeps the path, the calibration report records it verbatim in
  `base_url`, and `base_url_sha256` binds it — a digest over a path-embedded
  secret is an offline oracle exactly like the userinfo digest #1424
  removed. Refusing every suspect path would break an endpoint whose
  authentication genuinely rides it, and redacting one would corrupt the
  request target, so the runner warns instead: before the run, when the
  endpoint path carries a long opaque segment that may be a credential, the
  calibration runner prints a warning that never echoes the URL. The
  heuristic is advisory — a short secret-shaped segment goes unwarned, and a
  long legitimate segment draws a false warning. An operator who sees the
  warning should move the credential to a channel the report cannot leak —
  the endpoint URL's userinfo or `JUDGE_API_KEY` — when the provider
  supports one, or accept that the shared report carries the path secret.

- **`scripts/live_judge_score.py`** — scores blinded live A/B outputs
  (`--baseline` / `--treatment`, each `{"arm", "reps", "scenarios": [{"scenario",
  "runs": [{"rep", "response"}]}]}`) with the same frozen judge and reports, per
  arm, the vulnerable-fixture detection rate, the disposition breakdown, and the
  negative-control false-positive rate. Two fail-closed guards: it refuses to
  score unless the arms are structurally comparable (each declares its
  `arm` role; identical scenario set; no duplicate scenario or rep ids; identical
   rep ids/counts per scenario), and it requires a `--calibration-artifact`
   (a `run_judge_calibration.py` report) proving 100% agreement with the *same*
   judge identity — prompt version, model, settings, calibration corpus
   content hash, and judge endpoint (bound via the artifact's `base_url_sha256`
   digest of the credential-free normalized endpoint URL, never the redacted
   display string; a credential rotation compares equal, a different endpoint
   does not (#1424)) — as this run. An unusable
   judge verdict is fail-closed and counted as a miss, never a pass. It reads
   the endpoint the same way as the calibration runner: a `--base-url` that
   carries no credential, or `JUDGE_BASE_URL` from the environment.

Model/endpoint caveats found while validating: reasoning judges need a generous
completion budget (reasoning tokens count against it — a 1024-token budget
returned `finish_reason=length` with empty content on long inputs), and some
providers drop the leading JSON brace under `response_format=json_object`, so
pick a judge whose output the strict parser accepts at the suite's runtime
settings.

## Offline semantic corpus

The historical semantic gate is deterministic and never contacts GitHub, a model,
or the network. Run it locally with Python 3.12+:

```bash
python3 scripts/run_semantic_eval_ci.py \
    --corpus evals/corpus-historical-dogfood.json \
    --output semantic-eval-report/report.json
```

The runner requires the fixed scenarios and at least one offline fixture per
scenario. It exits non-zero for malformed schema, missing runs, or unexpected
scenario numbers; with `--output` it still writes a failure JSON report. The
report records primary/escalation fixture routes and negative-control-only
false-positive metrics. CI runs the same command and uploads
`semantic-eval-report/report.json`.

Issue #662 adds distinct PR #655 linked-label, Linear precheck, and broken-arrow
scenarios plus PR #689 exact-head evidence and real-counterexample scenarios.
The same runner also executes local production-boundary integration checks
(`production_dataflow_checks` in the report) with fake platform/Linear inputs:
canonical labels through classification, auto roles and routing; the composite
precheck through stale-skip/fork gates; and bounded corpus assembly with CI and
ledger evidence. Any failed check fails qualification even if the reviewer-text
fixtures pass. Reviewers should trace producer -> persisted representation ->
transport/environment -> consumer -> decision, distinguishing omitted corpus
evidence from a reproduced defect.

## Interpreting the report

Per-mode results live under `mode_summary` in the generated report. The
headline per-mode number is `capability_pass_rate`: its denominator is the
mode's **completed assessments** of scenarios that declared
`expected_evidence`, and its numerator counts those that closed the evidence
chain (#1946 review round 9 — numerator and denominator grade one
population). An attempt that errored, was skipped, or abstained enters
neither side and is disclosed by its own bucket, so a sweep that graded no
declaring run reads `None` ("not measured"), never a pass or a miss earned
by a run that reviewed nothing. The
weekly scheduled sweep renders these rates via
`scripts/eval_weekly_summary.py` (#715), which reads the canonical
`report["mode_summary"][mode]` blocks — never a parallel structure — and
degrades explicitly (loud missing-block / unreadable-rate lines) when a
report predates a field. A per-mode pass rate below `0.95` should block
the release; inspect the artifact, reproduce locally with the command
above, then fix the prompt or routing regression in the action before
re-running.

The report separates five ways a run can say nothing or something (#1799, #1946):

- A replay failure means the pinned replay input did not materialize. The
  reviewer never saw the scenario, so the run says nothing about review
  quality.
- An admission skip means the runtime's admission gate refused the run. No
  review exists.
- A no-assessment run finished but abstained: a model-unavailable notice, an
  `unavailable` disposition, or an unreadable one left nothing a scorer may
  read as a review. It is neither successful nor an assertion miss.
- An unknown-disposition run reviewed but left a materially relevant question
  unresolved (`incomplete` under `material_unknown` — the runtime's own
  `partial` projection). It answered no verdict question, so it is neither
  successful nor an assertion miss.
- An assertion failure means the run reviewed the scenario and the expected
  evidence did not show up. Only this failure tracks review quality.

The counters live in `metadata.replay_failed_runs`,
`metadata.admission_skipped_runs`, `metadata.no_assessment_runs`,
`metadata.unknown_disposition_runs`, and `metadata.assertion_failed_runs`.
Each mode block carries `replay_failures`, `admission_skips`, `no_assessment`,
`unknown_dispositions`, and `capability_failures`. A run that the gate
refused, a run that only produced an abstention notice, and a run whose
disposition left a material question unresolved never count as completed
(`metadata.completed_runs` uses the same disposition-aware classifier as the
real-PR report), so a sweep that reviewed nothing fails the job instead of
publishing a healthy partial pass rate.

## Specialist corpus & deep A/B

`evals/corpus-specialists.json` grades the deep-review specialist phase
(#610): each fixture carries `specialist_expectations` that the harness
checks against the normalized specialist telemetry on the run
(`run.specialists`, loaded from the run's `specialists.json` aggregate and
`specialist-<role>.json` per-role artifacts). Run it with the same
harness:

```bash
python scripts/eval_harness.py \
    --corpus evals/corpus-specialists.json \
    --modes native_loop \
    --deep-review both \
    --runs-per-mode 10 \
    --model "$AI_MODEL" \
    --base-url "$AI_BASE_URL" \
    --output eval-report/eval-report-specialists.json
```

`--deep-review false|true|both` controls the A/B; deep runs are labelled
`<mode>+deep` in the report (e.g. `native_loop+deep`) and get their own
mode summary. Each fixture's `specialist_expectations` splits into two
grading scopes so the A/B stays honest:

- `lead_checks` — deep-only diagnostics, graded **only** on
  `<mode>+deep` runs (a standard run cannot produce leads, so scoring one
  against them would inflate the deep side by definition):
  - `lead_generated` — at least `min` (default 1) leads for `role` (a
    single role or a list) matching the lead predicates `category_any`,
    `file_any`, and `message_any_contains` (loose, case-insensitive
    substrings).
  - `lead_disposition` — the disposition the final reviewer must have
    given a matching lead: `verified`, `rejected`, `unused`,
    `not_adopted`, or `any`. **`verified` requires concrete evidence**:
    the check must carry a non-empty `finding_file_any`, and the adopted
    final finding's `file` must match it — a finding that merely repeats
    the specialist's wording with no file grounding computes `rejected`,
    never `verified`. Finding-side needles override via
    `finding_category_any` / `finding_description_any_contains`, and
    `finding_line: true` additionally requires a line.
- `effectiveness_checks` — the comparable A/B subset, graded on **every**
  run (standard and deep alike) against the run's final findings (the
  production `message`/`file`/`line` shape consumed from `ai-output.json`):
  `final_findings_count` (`min`/`max` on the finding predicate) and
  `dedupe_final_findings` (default `max` 1: overlapping leads must
  collapse into a single final finding). Every fixture must declare at
  least one effectiveness check, so standard-vs-deep always compares the
  same final-review capability.

The report tallies the scopes separately per mode in `mode_summary`:
`specialist_effectiveness_runs` / `_passes` / `_pass_rate` (populated on
both the standard and the `+deep` label — this is the comparable
headline) and `specialist_lead_runs` / `_passes` / `_pass_rate` (deep
labels only; the standard label's lead rate is `None`). Per-PR entries
carry the per-label rate dicts and the per-run `specialist_capability`
detail (each check tagged `scope`), alongside each run's `specialists`
telemetry. The harness drives the real boundary: it passes `REPO` and
`PR_NUMBER` to `run_review.sh`, resets stale per-run artifacts
(`ai-output.json`, `ai-response.*.json`, `specialists.json`, …) per run,
and loads the final review from `ai-output.json` (verdict, markdown,
production-shape findings, `verdict_source`), with model/tokens from
`analysis_engine.txt` and the per-tier `ai-response.*.json` usage. One
fixture is flagged `negative_control`: it asserts a clean run invents no
findings (`final_findings_count` / `dedupe_final_findings` max 0) while a
`max_tool_calls` bound in its `expected_evidence` keeps the tool loop
lean. The weekly scheduled sweep remains standard-only (`deep`
absent → `false`), and none of this changes production defaults:
`deep-review` is still off by default for action users.

## Heterogeneous model/profile lanes (#967 instrument)

This instrument makes the #967 reviewer-panel controls reproducible. Before
it, the harness could compare deep review but could not drive the trusted
specialist-profile overrides added in #966. A lane plan is operator-supplied
configuration; it is never loaded from PR or repository content.

Version 1 lane plans have this shape:

```json
{
  "version": 1,
  "profiles": {
    "primary": {
      "model": "primary-model",
      "base_url": "https://models.example/v1",
      "api_format": "openai",
      "api_key_env": "PRIMARY_API_KEY"
    },
    "specialists": {
      "model": "specialist-model",
      "base_url": "https://specialists.example/v1",
      "api_format": "openai",
      "api_key_env": "SPECIALIST_API_KEY"
    }
  },
  "lanes": [
    { "id": "primary-only", "kind": "primary_only", "primary_profile": "primary" },
    { "id": "same-model", "kind": "same_model_specialists", "primary_profile": "primary" },
    {
      "id": "heterogeneous",
      "kind": "heterogeneous_specialists",
      "primary_profile": "primary",
      "specialist_profile": "specialists",
      "role_models": {
        "correctness": "correctness-model",
        "security": "security-model",
        "tests": "tests-model"
      }
    }
  ]
}
```

`profiles` map names to a model and optional endpoint format, base URL, and
credential environment-variable name (`api_format` defaults to `openai`;
`api_key_env` defaults to `AI_API_KEY`). Each lane selects its primary
profile. `specialist_profile` is required only for
`heterogeneous_specialists`; `role_models` is optional and is supported only
for that kind. Lane IDs must be unique and the version and plan are validated
fail-closed.

For example, save that plan as `eval-lanes.json`, then validate and inspect a
redacted lane without credentials or endpoint access:

```bash
python scripts/eval_harness.py \
    --lanes-file eval-lanes.json \
    --lane heterogeneous \
    --dry-run
```

Run a lane against the specialist fixture corpus with its own named report:

```bash
python scripts/eval_harness.py \
    --lanes-file eval-lanes.json \
    --lane heterogeneous \
    --corpus evals/corpus-specialists.json \
    --modes native_loop \
    --runs-per-mode 10 \
    --output eval-report/eval-report-heterogeneous.json
```

Run each lane separately and give each run its own `--output` report; the
reports are the diffable artifacts, as elsewhere in this eval workflow.
`primary_only` disables deep review and clears specialist overrides;
`same_model_specialists` enables deep review without overrides, so specialists
inherit the primary model; `heterogeneous_specialists` enables deep review
and projects the shared specialist profile and optional role models into the
`AI_SPECIALIST_*` environment contract. Credentials come from the
environment variable named by `api_key_env`, or from a credential carried in a
profile base URL's userinfo: a key is never stored in the plan or the report.
Dry-run validates and prints a redacted plan without needing
credentials or contacting an endpoint. The report records resolved lane
identity and redacted profile provenance under `metadata.lane`; existing
`mode_summary` keys do not change. A profile base URL is recorded with any
URL userinfo redacted (`https://***@host/v1`). An operator endpoint can carry
a credential in its userinfo, and reports are shared artifacts (#1417). The
redaction covers every recorded copy of the endpoint: the lane projection
under `metadata.lane`, the model string in each run record, and the failure
message of a run that errored. It also covers the dry-run plan print.

A credential never rides in a request URL. When a profile base URL carries a
credential in its userinfo, the harness resolves it before the request: the
request target keeps the endpoint's identity (scheme, host, port, path) and
loses the userinfo, and the credential moves into the provider's HTTP
authentication header — `AI_API_KEY` for the primary model,
`AI_SPECIALIST_API_KEY` for the specialist profile. The lane therefore still
contacts the intended endpoint, and the request URL carries no credential.
The profile's credential environment variable stays the declared credential
channel: a URL credential is used only when that variable carries nothing,
because one request carries one credential, and supplying both is refused
before any request is sent. The refusal names the environment variable and
never echoes a value. For lane runs, the harness clears ambient
`AI_SPECIALIST_*` variables so shell exports cannot leak between lanes, and
each run receives its own private artifact directory.

This is partial progress against #967, not the panel experiment. It provides
reproducible controls for primary-only, same-model specialists, and
heterogeneous specialist profiles, including #966's overrides. Heterogeneous
specialist lanes require deep review and therefore run on fixture corpora
such as `evals/corpus-specialists.json`, not the real-PR corpus path, which
does not wire `--deep-review`. Independent-generalist panel arms (one and two
models), candidate union/verification, adjudicated unique-true-finding,
false-positive, token, and latency results, and the live comparison remain
pending. No live model calls or results are included; this does not answer
#967's ship/do-not-ship question, and the panel remains unshipped. A follow-up
feature issue is still needed if a panel is eventually approved for shipping.
Refs #967.

## Real-PR corpus (#779)

Every other corpus on this page is compact reconstructed fixtures — even the
"historical" ones in `evals/corpus-historical-dogfood.json` are synthetic
adversarial scenarios attached to real PR numbers for provenance only. They
can't measure whether the reviewer catches a defect in the wild: real PRs are
larger, need truncation, and often require reading other files, none of which
a hand-written fixture reproduces. `evals/corpus-real-prs.json` is real merged
PRs reviewed at their actual pinned head commit, split into two kinds:

- **`vulnerable`** — a PR that introduced a defect a *later* merged PR fixed.
  Each entry pins the PR's `head_sha` and carries a `defect` anchor (`file`,
  optional `line_range`, `severity`, one-line `description`) plus the
  `fixing_pr` (number/sha/title) for provenance, recovered from the fixing
  PR's own diff and description via `git log -S` and the
  `commits/{sha}/pulls` API — never from a commit-message suffix.
- **`clean`** — a PR with no later fix in the following ~40 merges; scored
  for false positives instead.

Unlike the other corpora's category/severity+description `known_findings`
matching, a real defect is anchored to a file and line, so this corpus uses
its own scorer (`score_vulnerable_run` / `score_clean_run` /
`generate_real_pr_report` in `scripts/eval_harness.py`) rather than
`compute_precision_recall`:

- A vulnerable run is a **hit** when some finding's `file` matches the
  defect's `file` and, when the defect declares a `line_range`, that
  finding's `line` falls inside the range widened by `REAL_PR_LINE_TOLERANCE`
  (±10) on each side. It's a looser **file-only hit** when the file matches
  regardless of line — credit for "found the right file, missed the exact
  line," and the only signal available for the anchors with no line number.
  A hit is a location proxy: it proves the finding landed at the defect's
  file and line, not that it describes the same defect or the same
  disposition.
- Each hit also records the severity the reviewer gave the matched finding:
  `hit_major_or_blocker` when it was `blocker`/`major`, `hit_downgraded`
  when it was `minor`/`info` or carried no severity (a downgraded rendering
  of the true defect). Those four are the only severities a review can carry:
  the runtime normalizes any model wording to `blocker`/`major`/`minor`/`info`
  (`src/model/verdict.ts`). `unrelated_findings` counts
  findings whose file does not match the anchor at all; a finding that
  matches the file but misses the line window is the file-only signal, not
  an unrelated finding.
- A clean run is scored for false positives: any finding at all, and
  separately any finding at `blocker`/`major` severity (the higher-signal
  bar), plus whether the run blocks — its `request_changes` binary comes from
  the authoritative final disposition (`decision_blocks`), not the step verdict.
- Rates divide by **graded** runs only (`vulnerable_completed` /
  `clean_completed`); `vulnerable_total` / `clean_total` keep counting
  attempts. A run is graded only when it produced a semantic assessment the
  reviewer stands behind (`classify_run_assessment`); the four ways an attempt
  can say nothing about review quality each keep their own counters:
  `*_failed` / `*_errors` / `*_timeouts` for an operational failure,
  `*_admission_skips` for a run the runtime refused to review (it reports no
  error, so an error check alone cannot separate it from an assessment),
  `*_no_assessment` for a run that finished but abstained, and
  `*_unknown_dispositions` for the runtime's `partial` projection
  (`incomplete`/`material_unknown`: the review left a materially relevant
  question unresolved, so it answered neither side of the binary verdict
  question). `incomplete/approval_withheld` — completed and answered, with
  only a certification gate withholding the native approval — stays graded,
  matching the runtime's `clean` projection for it. `metadata` carries the
  same buckets as `completed_runs`, `errored_runs`, `admission_skipped_runs`,
  `no_assessment_runs` and `unknown_disposition_runs`, which partition
  `total_runs`. A rate whose completed denominator is zero is `null`, never 0,
  and the CLI fails the run when nothing was graded — naming the cause the way
  the fixture path does (#1799).
  The authority for this is the runtime's `final-disposition.json`
  (`src/disposition/final.ts`), not `ai-output.json`'s verdict, because an
  abstention still writes a verdict: the model-unavailable notice publishes a
  `request_changes` step verdict whose disposition says no review was produced,
  so counting it would credit a never-reviewed vulnerable PR with a
  `request_changes` catch and let a never-reviewed control PR answer as a clean
   pass. Kind `unavailable` (and a missing or incoherent disposition record) is
   therefore never graded. Kind `incomplete` splits on its reason, mirroring
   the runtime's own metadata projection (`reviewResultFromDisposition`):
   `approval_withheld` projects `clean` — the review ran and answered, only a
   certification gate (such as a non-verdict-bearing publish mode) withheld
   the native approval — so it **is** graded; `material_unknown` projects
   `partial`, the same reading as `unavailable`, so the run answered no
   verdict question and lands in `*_unknown_dispositions` instead of being
   graded as a hit or a miss. A notice is also refused by its
   own engine marker, so the case the disposition alone cannot name (a
   closing-contract failure settling as `incomplete`) stays ungraded, and so does
   one from a runtime old enough to write no disposition artifact at all.
    For a run launched as this repository's built runtime the two review
    artifacts are a pair: the runtime writes `ai-output.json` and
    `final-disposition.json` in the same review tail. A finished run from that
    runtime that lacks a readable copy of either one produced nothing
    gradeable, so it is recorded as no assessment. Wrong shape counts as
    unreadable: the production `ai-output.json` always carries a
    `VerdictValue` verdict and a `findings` array
    (`src/enforcement/artifact.ts`), so a syntactically valid `{}` or a
    `{"findings": null}` next to a coherent disposition is a broken write,
    never a completed review with zero findings — an explicitly empty
    `findings` array stays valid. It never falls back to the
    step verdict, and its findings are never read as "no findings". This
    pair rule does not apply to a stub orchestrator or an older runtime, which
    keep the lenient step-verdict fallback (#1946 review rounds 8/9).
  The recall-style rates are named for what they measure:
  `anchor_recall_strict`, `anchor_recall_file_level`, and
  `anchor_recall_major_blocker` (each over completed vulnerable runs).
  `false_positive_rate` and `blocker_major_false_positive_rate` divide by
  completed clean runs.   `verdict_agreement_rate` combines both kinds into
  one binary-classification accuracy (vulnerable should get
  `request_changes`, clean should not) over completed runs, so it moves
  together with the anchor recall and the FP rate instead of trading off
  against them silently. Each completed run's binary is its final
  disposition (`kind == request_changes`), never the `ai-output.json` step
  verdict — a missing or malformed review artifact cannot turn an
  authoritative block into a non-block; the step verdict is the fallback only
  for a runtime old enough to write no disposition artifact at all.
- Each recorded run's `score` block carries its `assessment` bucket
  (`completed` / `failed` / `admission_skip` / `no_assessment` /
  `unknown_disposition`), so a non-graded
  run's hit/verdict fields stay readable as raw artifact evidence while being
  visibly excluded from every rate.
- Vulnerable scenario entries carry an `adjudication` block (`fixing_pr`,
  `confidence`) when the corpus entry records one — the human-confirmed
  disposition of the defect. `vulnerable_completed_adjudicated` counts the
  completed vulnerable runs whose scenario has a `fixing_pr`.
- The negative controls for all of this (an unrelated same-line `info`
  finding, a downgraded severity, an errored run, a zero-completed mode, an
  admission skip or a model-unavailable notice answering for the reviewer, an
   unreadable disposition record, a finished built-runtime run missing either
   half of the `ai-output.json`/`final-disposition.json` pair or writing it in
   a valid-JSON wrong shape, a non-graded run
   still carrying artifact
   findings) are provider-free tests in `tests/test_eval_harness_real_pr_corpus.py`.

### Adjudicating recall (#841)

The strict/file-level hit scorer above is a cheap, automatic screen, but
`#796`'s manual adjudication (`evals/reports/harness-obligations/`) found it
overstates real catches by about half: a finding landing near the defect's
file/lines is often a *different* issue than the one a human flagged, not a
catch. That report's adjudicated recall (21.6%/24.3%) was roughly two-thirds
of the automatic strict-hit rate (32.4%/34.2%) on the same 468 findings. Any
recall number meant to be trusted — not just a smoke-test screen — should be
backed by adjudication, not the line-match score alone.

`scripts/eval_adjudicate.py` packages that manual process into two
subcommands, pure stdlib, no network:

- `pack` reads one or more `eval_harness.py` real-PR reports (each tagged
  with an arm label, e.g. `--arm on=report-a.json --arm off=report-b.json`),
  strips every finding of its arm/run identity, shuffles PRs and findings
  with a fixed seed, and splits them into N blind `packet{k}.json` files for
  adjudicators — plus a separate `unblind-key.json` (fid → arm/run/PR) and
  `roster.json` (every run, including zero-finding ones, so rates can be
  computed over the full run count rather than just the labelled findings).
- Adjudicators — human or agent — read a packet and write a matching
  `verdicts{k}.json`: one `{fid, same_defect, fp_label, note}` per finding.
  `same_defect` (yes/partial/no) is judged against the defect description.
  `fp_label` (real/false_positive/unverifiable) is set only for
  blocker/major findings that aren't `same_defect: yes`, checked against the
  code at the PR's `head_sha`. Run `eval_adjudicate.py --help` for the full
  rubric text to hand adjudicators verbatim.
- `score` validates every fid is labelled exactly once, unblinds, and
  reports per-arm adjudicated totals (catches, catches incl. partial,
  blocker/major false positives) plus paired per-PR deltas between two named
  arms with a 95% bootstrap CI (10k resamples, fixed seed). `--out-adjudication`
  exports the flat per-finding record (`pr`, `arm`, `run`, `severity`,
  `file`, `line`, `message`, labels, `note`) in the same shape as
  `evals/reports/harness-obligations/adjudication.json`; `--redact-host-pattern`
  takes a regex to scrub hostnames from exported messages.

Feeding `evals/reports/harness-obligations/adjudication.json`'s own labels
back through `score` reproduces that report's committed adjudicated totals
exactly (`tests/test_eval_adjudicate.py`) — see its `README.md` for the
full worked example this tool packages.

The corpus's `vulnerable` and `clean` PRs span five repos
(`misospace/pr-reviewer-action`, `misospace/dispatch`, `misospace/courier`,
`misospace/alert-triage`, `misospace/miso-gallery`, all public), so each
review runs against **that repo's own** checked-out standards file
(AGENTS.md etc.), not `pr-reviewer-action`'s — the pipeline resolves it from
the workspace the harness clones and checks out, same as any other PR.
Checkout pins the exact `head_sha` (`_checkout_pinned_commit`): it tries the
cheap `refs/pull/<n>/head` fetch first and verifies the resolved SHA against
the pin, falling back to fetching the commit SHA directly on any mismatch or
failure — a PR-ref that moved or a reused PR number can never silently swap
in the wrong revision.

Run it with the same harness and CLI flags as the other corpora; a top-level
`real_pr_corpus` key in the corpus file routes to this scorer automatically
(no separate flag). Credentials come from the environment, never argv, same
as the arm-comparison runbook above:

```bash
export AI_API_KEY=...    GITHUB_TOKEN=...      # read by the harness; never pass on argv
export EVAL_REVIEW_TIMEOUT_SEC=1800             # slow local models overrun the 1200s default
python scripts/eval_harness.py \
    --corpus evals/corpus-real-prs.json \
    --modes tools_off native_loop \
    --model "$AI_MODEL" --base-url "$AI_BASE_URL" \
    --output eval-report/eval-report-real-prs.json
```

`--max-prs N` caps the `vulnerable` and `clean` lists **independently** (the
first N of each), unlike the other corpora where it truncates one
concatenated list — `--max-prs 1` gives exactly one vulnerable and one clean
scenario, useful for a smoke test that shouldn't burn a full sweep on a busy
local model. `--runs-per-mode N` (#839) repeats each scenario/mode N times,
same as the fixture path; each run is scored and recorded individually
under `per_scenario_results[*].runs[mode]` (a list of N when N>1, unchanged
single-dict shape at N=1) with a `runs_aggregate[mode]` summary alongside,
and `mode_summary` folds every run in, not just one per scenario. `--deep-review`
and the system-prompt A/B flags are still not wired into this path; the
report's `mode_summary` and `per_scenario_results` are the two things to
diff week-over-week, same spirit as `mode_summary` for the other corpora.
Timeout counts (`vulnerable_timeouts`/`clean_timeouts`, #840) are broken out
in `mode_summary` separately from other errors.

### Replaying historical heads

A real-PR replay reviews an old head, but the pipeline fetches some context
live. The harness therefore:

- **Resets the reused clone per scenario** (`git clean -ffdx` after checkout),
  so no untracked leftover from a previous scenario's run lingers in the
  checkout.
- **Builds the diff locally when an entry pins `base_sha`** (`git diff
  base...head`). The API diff reflects the PR's *current* state, which already
  contains later fixes. The resulting `pr.diff` / `pr-files.seed.json` are
  written to a fresh, private artifact directory the harness creates per run
  and passes as `PR_REVIEWER_RUN_DIR` (#838) — never into the checkout
  (`repo_path`/`GITHUB_WORKSPACE`) itself, so a corpus entry can never seed
  its own diff/file list by committing those filenames at its repo root. The
  runtime's own outputs (`ai-output.json`, `review-corpus.md`,
  `tool-harness.json`, `specialists*.json`, …) land in that same directory
  and the harness reads them back from there (`ReviewRun.run_dir`), not from
  `repo_path`. This mirrors the production `run` CLI, which since #838
  defaults its artifact directory to a fresh private temp dir (never
  `process.cwd()`) whenever `PR_REVIEWER_RUN_DIR` is unset.
- **Turns off the PR thread, unresolved review threads and outstanding human
  reviews** (`PR_THREAD_CONTEXT`, `REVIEW_THREADS_CONTEXT`,
  `HUMAN_REVIEWS_CONTEXT` = `false`). They are fetched as of today and can
  contain the later human finding itself.

### Retained fixtures on real-PR entries (#1609)

The real-PR corpora pin long-merged PRs. Every merged PR has `state: closed`,
and the #1301 fail-closed admission gate refuses a run whose PR state is not
provably open. A live replay of a historical entry is therefore refused before
any context assembly. That is the gate working as designed, not a harness
fault.

An entry can opt out of the live path by pinning a retained fixture:

```json
{"id": "...", "head_sha": "...", "fixture": {"path": "fixture.json", "sha256": "..."}}
```

`path` resolves under the corpus directory and `sha256` pins the file, same
ref shape as the #712 benchmark fixtures. The harness loads the fixture when
it loads the corpus, so a bad ref fails immediately: `path` must stay inside
the corpus directory and the `sha256` must match. The payload is
integrity-checked at load too (`validate_semantic_fixture_integrity`
reverse-applies the `diff` against the `files` tree), so a fixture whose diff
and files disagree fails at load instead of silently mis-scoring the row.
A fixture needs these keys:

- `files`: a list of `{path, content}` objects, the PR-head tree contents.
- `diff`: the exact PR diff (applied to the fixture tree at materialization).
- `pr_json`: the PR identity object the offline adapter serves.
- `pr_files`: the changed-file list (`files.json`).

At run time the
entry takes the #712 semantic-fixture path: the harness materializes the
exact authored diff into a fresh local git repository and serves the PR
identity offline (`state: open`, `draft: false` — but a fixture that states
its own `state`/`draft` keeps it, so a fixture that says `closed` is still
refused by the gate), so admission passes and the
run never reaches a forge. This does not weaken the #1301 gate: production
runs still fail closed, and a fixture is an eval-only seam driven by
`SEMANTIC_FIXTURE_MODE`/`SEMANTIC_FIXTURE_DIR` (see "Semantic-fixture
directory placement" below).

An entry with a fixture keeps its `head_sha`/`base_sha` pins: they document
the real PR the fixture retains. Nothing verifies that a fixture really is
that PR's snapshot, and the pins do not participate in the run: the run's
`commit_sha` is the materialized fixture commit, not the historical head.
Entries without a fixture keep the
live clone path and stay subject to the gate.

The shipped corpora each retain one grounded fixture:

- `evals/corpus-real-prs.json` pins `pr-reviewer-action-99-135` to
  `real-pr-fixtures/pr-99.json`. The fixture carries the full real diff of
  PR #99 and the real PR-head contents of both changed files.
- `evals/corpus-human-findings.json` pins
  `misospace/pr-reviewer-action#233@25854c65` to
  `real-pr-fixtures/pr-233.json`. The fixture carries the real PR-head
  content of the defect file (`pr_reviewer/sse_reassembler.py`) and the real
  diff for that one file. The full PR touched 13 files; the diff keeps only
  the defect file.

Each fixture's `provenance` field states exactly what it retains. Run the
documented `--context-only` command to measure it: the fixture row reports
`context_built: true` with the defect evidence in the assembled corpus, and
each row without a fixture reports `context_built: false` because the gate
refuses the merged PR.

### Agentic corpus replay (#1799)

`evals/corpus-agentic.json` holds the four agentic-capability scenarios. Each
scenario replays from a pinned fixture under `evals/agentic-fixtures/`:

```json
{
  "number": 1,
  "repo_full_name": "eval-fixtures/talos-k8s-support",
  "title": "fix(container): update kubernetes group (v1.36.1 -> v1.36.2)",
  "fixture": {
    "path": "agentic-fixtures/talos-k8s-support-matrix.json",
    "sha256": "3b35de84975b667869ea4090d116e3f35f2fe9a933bdfa107141408d8ccb6621"
  }
}
```

The `path` resolves under `evals/`, and `sha256` pins the file. The harness
loads the fixture when it loads the corpus, and it checks the integrity of the
fixture at the same time. A broken ref fails before the sweep starts.

The four scenarios used to name live pull requests. Two of them are now closed
or merged, one number later pointed at an unrelated pull request, and two
numbers never existed. The weekly sweep failed on every run and produced no
signal about review quality. The pinned fixtures remove that dependency. No
scenario reads a pull request, a repository, or a network page any more.

The replay works in four steps:

1. The harness creates a fresh local git repository for the fixture.
2. It writes the fixture files into that repository and commits them.
3. It writes the pull request identity, the diff, and the changed-file list
   into `<repo>/.semantic-fixture/`.
4. The runtime reads the pull request, the diff, and the file list from that
   directory. The reviewer reads the fixture tree from the workspace.

The runtime never reaches a forge in this mode, and the harness never clones a
repository or fetches a pull request head. The production admission gate is
unchanged. It still refuses a closed or merged pull request, and a fixture
that states `state: closed` is still refused. Every shipped agentic fixture
states `state: open` and `draft: false`.

One scenario needed a change in its evidence source. The Talos scenario expects
the reviewer to read the machine configuration, find the deployed Talos
version, consult the compatibility matrix for that version, and cite the
matrix. The matrix used to be a live web page. The fixture now carries the
matrix as a repository document (`docs/platform/talos-support-matrix.md`), so
the evidence chain stays the same and the replay stays deterministic. A live
page can change or disappear, which would make the weekly rate measure the
page instead of the reviewer.

Every arm declares its tool mode to the runtime explicitly. The runtime's
`tool-mode` input defaults to `native_loop`. If the `tools_off` arm left the
mode unset, the runtime would turn the tool harness back on, and the weekly
A/B would measure the same arm twice while reporting two rows. So the harness
always sends `TOOL_MODE=off` for `tools_off` and `TOOL_MODE=native_loop` for
`native_loop`, and never relies on the default (#1802).
`tests/test_eval_harness_agentic_corpus.py` pins the child-environment value
for both arms.

To add a scenario or to change a fixture:

1. Write the fixture file under `evals/agentic-fixtures/`. Use the shape of
   `evals/real-pr-fixtures/pr-233.json`.
2. Check the fixture and read its digest:

   ```bash
   mise exec python@3.14 -- python3 - <<'PY'
   import hashlib, json, sys
   from pathlib import Path
   sys.path.insert(0, ".")
   from pr_reviewer.semantic_eval import validate_semantic_fixture_integrity
   path = Path("evals/agentic-fixtures/<file>.json")
   validate_semantic_fixture_integrity(json.loads(path.read_text()))
   print(hashlib.sha256(path.read_bytes()).hexdigest())
   PY
   ```

3. Pin the digest in the corpus entry.
4. Run the sweep locally with the command under "Run locally".

### Semantic-fixture directory placement

Offline runs that serve the PR identity through the semantic-fixture seam
(`SEMANTIC_FIXTURE_MODE=true` + `SEMANTIC_FIXTURE_DIR=<dir>`) read it from
`<dir>/.semantic-fixture/` (`pr.json`, `diff`, `files.json`). The fixture
directory must be **outside the reviewed checkout** — and outside the per-run
artifact directory (`PR_REVIEWER_RUN_DIR`), which the harness also manages.
On a real-PR corpus entry, prepare resets the reused clone with
`git clean -ffdx` inside that checkout before the runtime starts, so a fixture
written there is deleted before it can be read. Pick a dedicated temp
directory whose name cannot collide with the harness's own tree (the checkout
is `<work_dir>/<repo_full_name with "/" replaced by "-">`).

Since #726 admission is the engine's first stage, the deleted fixture does not
surface as a later context error: the adapter serves no PR at all. Since #1312
that is treated as an operational lookup failure and the run fails instead of
returning a successful `pr-draft` skip. A *readable* fixture PR whose `draft`
field is missing or malformed still fails closed, but now reports the distinct
`pr-draft-unknown` reason. This distinction keeps a deleted fixture/API outage
from masquerading as PR state while preserving fail-closed admission.

The harness's own fixture materialization is unaffected by all of this:
semantic-corpus entries and fixture-backed real-PR entries (#1609) alike are
freshly materialized per entry (`_materialize_semantic_fixture`: fresh temp
dir, `git init`, corpus files committed, the untracked `.semantic-fixture/`
written afterwards) and are never reset, so the clean never runs inside it.

### Human-findings corpus

`evals/corpus-human-findings.json` holds defects a maintainer flagged at a
specific head, usually a frontier chat model's review posted under their own
account, on PRs the production reviewer also reviewed at that same head. It is
the direct measure of the goal: can the harness make a mid-size model find what
a frontier model finds? Each entry pins `head_sha` (and `base_sha` where the
production review recorded it), anchors the defect to a file (and a line range
where one could be derived), and records the production reviewer's own verdict
at that head under `source`.

**Harvesting new findings** (#798): `scripts/harvest_human_findings.py` mines
this automatically. For each PR in the configured repos, it finds maintainer
`CHANGES_REQUESTED` reviews (head = the review's own `commit_id`) and
maintainer PR issue comments that read as blocking ("merge blocker",
"blocker", "before merge", "request changes" — head = the latest PR commit
before the comment's timestamp), and keeps a finding only when the reviewer
bot's own review at that exact head was an approval. That decision combines the
bot's `ai-pr-reviewer:{...}` metadata marker (`review_result`) with the
review's raw `state`, because they answer different questions: the marker
records the review's *result* class, the raw `state` records the *native
event*. The native event outranks the marker — an explicit `COMMENTED` or
`CHANGES_REQUESTED` review never approved the head, whatever the marker says
(an advisory/comment or blockers-only review publishes a native `COMMENTED`
review that can carry `review_result: findings`). Both approve-verdict marker
classes count as an approval when the native event agrees: `clean` (approve,
no findings) and `findings` (approve with non-blocking findings only — under
the strict verdict policy any blocking finding forces `request_changes`/`issues`,
so `findings` can only ride an approve verdict; #1601's #1586 example was
dropped by the old `clean`-only rule). `partial` is an abstention (coverage or
required-checks gap) and `issues` a request_changes; neither is an approval.
A dismissed review is the one case the native event cannot settle — the bot
dismisses its own stale reviews as new heads land, which hides the original
event — so the marker carries it, exactly as it always has. When the bot
re-reviews the same head, the later publication is the one that counts: a
later native comment (a coverage abstention, a scope-withheld review) leaves
the earlier approval unable to qualify the finding.
`defect.file`/`line_range`
come from an inline review comment when one is attached to the review,
otherwise from a changed-file path named in the finding text. GitHub reads
only, and every read goes through the configured forge capability
(`pr_reviewer.forge`): the script never shells out to a forge CLI and never
hand-rolls a request, and it never writes to GitHub. Repos, maintainer logins
and bot logins are inputs, never
hardcoded. A weekly workflow
(`.github/workflows/harvest-human-findings.yaml`, plus `workflow_dispatch`)
runs it and opens or updates a single PR with new entries for human
curation; it never pushes to `main`.

**Curated entries** (#1601): findings the harvester correctly or necessarily
misses are added by hand in the same entry shape, with two extra `source`
fields. `miss_class` keeps the quality classes separate: `missed_blocker`
(native approve verdict missed the defect), `partial_abstention_miss`
(production review at the head was a `partial` abstention — not an approval —
and still missed the defect), and `false_positive` (reserved for clean-side
material). `provenance` names the human review, its exact-head timestamps,
the production bot review's own marker facts, and why the entry was curated
instead of harvested. `production_bot_at_head` is honest about non-approval
states (`PARTIAL` records a `review_result: partial` marker). Each failure
mechanism is paired with a `clean`-list negative control (a fixed head of the
same PR, or a truly clean head exercising the same mechanism) so flagging
every similar file cannot pass as detection.

```bash
export GITHUB_TOKEN=...
python scripts/harvest_human_findings.py \
    --repos owner/repo --maintainers alice,bob --bots "review-bot[bot]" \
    --since 2026-09-01
```

### Context-only mode (zero inference)

`--context-only` builds each scenario's review context and stops at the model
call: the endpoint is a closed local port and retries are off. No tokens are
spent. For each defect it reports whether the file is in the PR diff, how many
of the defective lines reached the assembled corpus, and how far into the corpus
the first one sits. Use it to split misses into "the evidence never reached the
model" (fix context assembly) and "the evidence was there but missed" (fix focus,
ordering or reasoning), and to verify context changes before spending
inference.

Since #1301, admission runs before context assembly and fails closed on a PR
whose state is not provably open. Every historical real-PR entry pins a merged
(closed) PR, so a live replay is refused and its row reports
`context_built: false`. Entries that pin a retained fixture (#1609, see
"Retained fixtures on real-PR entries" above) take the #712 semantic-fixture
path instead: the harness materializes the fixture offline, admission sees a
provably open PR, and the row builds full context with zero inference. The
per-row report carries `"fixture": true` for those entries (the key is absent
for live rows, which are refused by the gate for merged PRs), so a mixed
report states which rows ran offline and which were refused. Every row also
carries `model_verdict`: it is true only when the run produced the runtime's
verdict artifact (`ai-output.json`), so a row with `model_verdict: false` is
the machine-checked proof that no model answered.

```bash
export GITHUB_TOKEN=...   # only consulted for entries without a fixture
python scripts/eval_harness.py --corpus evals/corpus-human-findings.json \
    --context-only --output eval-report/context-human.json
```

### Baseline (2026-09-27)

This baseline predates the #1301 admission gate: at that date every entry
still replayed live through the forge, and merged PRs were not refused.

- **Production reviewer at the pinned heads** (from its own published
  reviews, no replay): of 75 mined findings, it caught 1, partly caught 10 and
  missed 64. The one catch came after the maintainer had already pushed the fix.
- **Context-only over the 70 corpus entries** (at the time of writing):
  - context built for 69
  - defect file in the PR diff for 57
  - of the 19 with a line range, all defective lines were in the assembled
    context for 16
  - median corpus 92 KB, with the first defective line at a median 50% of the
    way in

  So most misses were not missing evidence: the defective code was in front of
  the model and was missed.
- **Ordering A/B** (18 findings with evidence present, MiniMax-M3, tools off,
  one run each): current order vs diff-first gave about the same number of
  genuine catches (roughly 2-3 of 18), with individual PRs flipping in both
  directions between arms. That's single-run noise. Prompt and ordering tweaks
  need repeated runs to measure. Deterministic context changes can be checked
  with `--context-only` instead.

## Confidence-scorer calibration pilot (#1074)

Bounded, offline-first pilot measuring how the production confidence scorer
(`src/confidence/`) ranks real review outcomes. It never reimplements the
scorer: a Node bridge (`scripts/confidence_bridge.ts` + `.mjs`) bundles the
production prompt builder, tolerant parser, and deterministic ceilings, and
`scripts/confidence_calibration.py` (`plan`/`review`/`score`/`report`)
drives it — mock answers offline, or exactly one live HTTP call per row
(no retries) against two conditions: `same-model` (anchoring/variance
control, NOT independent evidence) and `heterogeneous` (operator must
configure a distinct model family; unverifiable by the driver). The plan is
predeclared and blinded (`evals/confidence-calibration/sample-plan.json`,
rubric `confidence-rubric-v1`), with hard ceilings: 16 primary reviews,
48 scorer calls, 60k completion tokens, 6h review-phase / 2h score-phase
wall time, no temperature field on the wire (matching the production scorer
request), retries none. The owning report lives in
`evals/reports/confidence-calibration/README.md`; the hard invariant —
unscored/disabled/missing-evidence rows never enter green or clean-pass
denominators — is enforced in code and test.

Offline validation (mock backend, synthetic fixtures, no network; copy the
fixtures to scratch first — `score` writes `audit/` beside the run dirs):

```bash
cp -r evals/confidence-calibration/fixtures/primary /tmp/pilot-primary
python scripts/confidence_calibration.py plan --plan evals/confidence-calibration/sample-plan.json
python scripts/confidence_calibration.py score --plan evals/confidence-calibration/sample-plan.json \
  --runs-dir /tmp/pilot-primary --out /tmp/pilot-results.json \
  --condition mock --allow-missing-corpus-entry
python scripts/confidence_calibration.py report --results /tmp/pilot-results.json
```

Live run (operator sets `CONFIDENCE_PILOT_SAME_*` /
`CONFIDENCE_PILOT_HETERO_*` env vars first; values never printed):
`review --plan ... --work-dir <dir>` then `score ... --condition same-model`
then `score ... --condition heterogeneous --merge` (one live condition per
sweep fits the 48-call ceiling with repeats) then `report`. Quality metrics
render per condition, never pooled. Full runbook and the current dated
result table: `evals/reports/confidence-calibration/README.md`.

## Merge-safety verifier production-shape canary (#1370)

One-shot acceptance check (2026-11-01) that the REPAIRED verifier (#1368
budgets/reasoning controls, #1369 independent verifier semantics) works
through its actual production request path before advisory dogfood. The
driver's `canary` subcommand reuses RETAINED primary artifacts (no primary
re-runs), resolves the declared `ai-confidence-*` config through the
production profile resolver, and dispatches `runConfidenceScorer` via the
bridge's `live-scorer` subcommand — no request-shape override exists, so
effort, budgets, structured output, and timeouts are whatever the declared
config resolves to. Verdict: **pass for advisory dogfood** (2/2 rows scored
on the declared inherited MiniMax arm; the #1286 same-model 32/32
`malformed_answer` viability failure is resolved by the #1368 shape; n=2,
no gate-calibration claim, #1075 stays blocked). Plan, results, and the
owning report: `evals/confidence-canary/plan.json`,
`evals/reports/confidence-canary/README.md`.

## Verifier advisory dogfood evidence (#1452)

Ordinary live dogfood telemetry for the merge-safety verifier, collected from
the repository's own published reviews and adjudicated per #1452's classes.
Owning report and the bounded per-run evidence file:
`evals/reports/confidence-dogfood/README.md`,
`evals/reports/confidence-dogfood/evidence-2026-11-03.json`. Headline
(2026-10-20 → 2026-11-03, 419 enabled runs / 166 PRs): 1 scored run, 418
unscored (99.76%; only 2 published causes, both `http_403`), 0 live catches,
0 false challenges, no usable result on any adjudicated known-miss PR.
Recommendation recorded 2026-11-03: **remain advisory — do not proceed to
gate design (#1075 stays blocked); do not remove from the critical path**,
with re-evaluation conditions in the owning report. Ongoing per-run
collection is `scripts/confidence_dogfood_evidence.py` (PR #1454).

## Confidence verifier status after trusted-approval simplification (#1447)

The confidence verifier remains available as an optional public feature for
operators who want advisory second-model telemetry. It is **not** part of
trusted-approval authority and is no longer enabled by this repository's
dogfood workflow.

PRA dogfood therefore supplies no `ai-confidence-*` inputs and makes no
confidence model call. A native APPROVE is certified entirely by the
authoritative review plus deterministic completion/coverage guardrails at the
publication boundary. Historical confidence reports below remain retained as
research evidence; no new manual canary, operator smoke test, or incremental
confidence dataset is required for the trusted-approval contract.

Requirement trace remains **enabled** in PRA dogfood. The former trace-only
repair continuation was removed by #1658; a separate bounded correction for
invalid requirement-decision serialization may still run. The experimental
claim-falsification pre-pass is not enabled in dogfood; the core reviewer
still investigates relevant claims without that additional extraction call.

## Verifier dogfood evidence collector (#1452)

`scripts/confidence_dogfood_evidence.py` assembles what the merge-safety
verifier (#1369) actually PUBLISHED for one or more dogfood pull requests into
a single bounded, redacted evidence file, so the adjudication pass reads the
published record instead of the run directory (which dies with the runner). It
reads the forge only through the configured forge capability
(`pr_reviewer.forge` — never a raw HTTP client, never a forge CLI), never
re-runs the verifier, never recomputes a score, and never touches a verdict,
a marker, or a comment.

```bash
mise exec python@3.14 -- python3 scripts/confidence_dogfood_evidence.py \
    --repo OWNER/NAME --pr 123 --pr 124 --out /tmp/verifier-evidence.json
```

The evidence file (`verifier-dogfood-evidence/v1`) carries, per pull request:
the published pins (`head_sha`, `base_sha`), the primary verdict
(`review_result`, `required_checks`), the diff and config fingerprints the
published fingerprint marker carries, the verifier's own published answer
(status, score, risk band, reason, model, and every published advisory
concern), which published body the evidence came from (`published_body`:
kind, id, timestamps — the dogfood publishes native reviews, which
accumulate, so the NEWEST body is the current run's evidence and the oldest
one would be silently stale), and an `unavailable` block naming, one short
sentence each, every piece of evidence the published record does not carry
(the unscored cause, the verifier token usage, the rubric version, the
deterministic ceilings, the parser notes, the linkage to a later review) and
where each one actually lives — the run-directory artifacts
`confidence-score.json`, `confidence-response.json` and
`finding-outcomes.json`. Exit codes: `0` every requested pull request
produced a record; `1` at least one pull request was unreadable (the other
records are still written); `2` the collection could not run at all.

This collector does NOT close #1452: the issue still needs a human adjudicated
pass over the collected evidence and a written recommendation on whether the
verifier earns merge-gate authority.

### November 2026 organic-case curation (#1856)

These cases have different review outcomes. The corpus records native approval
separately from an approve recommendation masked by a partial publication, and
records discovery separately from a finding discovered but downgraded. A
file/line hit in the existing real-PR scorer is not a materiality verdict: it
does not prove that a model blocked an unsafe approval.

All retained vulnerable fixtures omit the historical PR body and the fixture
adapter returns an empty linked issue. They use exact source and diffs at the
review marker's base and head, but are partial replays, not proof that the full
historical merge contract reached the reviewer. The #878 and #879 fixtures
retain all changed files; the #1778, #1782 and dispatch fixtures retain selected
source files, and musebridge #260 retains the helper and its three callers.
The stored historical source itself may contain explanatory comments, while
review and adjudication text is never inserted into fixture metadata. No
current PR or issue body is substituted for historical text.

- courier #879 `9cec7d2b`: native approval missed both the union bearer and
  foreign-Secret ownership; review 6007677102 requested changes. The scorer
  anchor covers the token mint, not the separate ownership finding.
- courier #878 `163fd5cc`: the reviewer recommended approval but native
  publication was partial for an unrelated thread issue; review 6009670501
  identified the changed-content durable-intent failure. This is a latent
  unsafe recommendation, not a clean case or a native approval.
- dispatch #1688 `ec10cc85`: native approval missed reload identity and unsafe
  href, while the reviewer identified endpoint exposure but downgraded it to
  info. `ad5b7011` fixed those cases but missed crashed `in_flight` recovery;
  reviews 6007608606 and 6009744491 describe the respective exact heads.
- musebridge #260 `4144f64a`: review 6007895117 discovered unbounded buffering
  as info and approved; a later same-head review 6007902685 approved clean.
  Independent review 6007968467 requested changes.
- reviewer #1778 `19636c0`: review 6009939600 found bracketed IPv6 invalid
  SNI, rated it minor, and approved. Its original approval is preserved in the
  handoff despite the later dismissed native state.
- reviewer #1782 `73bcd086`: review 6015592238 found the unredacted `finalUrl`
  but rated it minor and approved; review 6015867185 requested changes. The
  retained file includes the original redaction invariant and actual source,
  but not the other 13 files of the PR.

Two requested metadata-only cases cannot be honestly scored by the current
file-anchor harness:

- courier #882 `e0cdc972`, base `37be45a90a5ac11dd1fdcca4b2fb9eee2a789e8d`:
  native approval 6005472203 preceded independent request 6007526043: the PR
  claimed `Closes #825` despite deferred acceptance. The issue was subsequently
  narrowed and #884/#885 created, and review 6007579108 approved the **same
  code head**. The old issue body at review time is not recoverable from the
  current issue API; the independent review enumerates its missing scope.
  `real-pr-fixtures/courier-pr-882-e0cdc972.json` retains the code snapshot
  (SHA-256 `a89f83c2f027722480fcb694cc9734dcc9cda3da4b5ddb5a07ff72f7f21a8a39`),
  but its empty PR body and issue response cannot replay the closure claim.
  The same-code post-decomposition approval is a tracker-state correction,
  not a clean code-side control.
- reviewer #1798 `7dcdea5232e1ffb7288608c7f13e57c6c9d620e8`, base
  `3cf2170cd78ba83d97f37fd16f7edb41b5ddbbe7`: native approval 6025067263
  flagged the issue-closing risk as info; human review 6026515636 also
  approved. The cited review 6024681727 in #1563 is no longer available via
  the reviews API. Human review confirms the literal `closes #1776` text was
  in the body at 17:42; the current body is not a proven full snapshot at the
  16:12 automated review (it differs from that review's inventory quote).
  Merge `770b432d` at 17:43:43 and the issue closure at 17:43:46 corroborate
  the observed side effect, although the closure event has no commit ID.
  A file anchor would spuriously score unrelated source findings, and the
  adapter cannot replay forge closing-reference metadata. No fixture or
  corrected metadata control is asserted for this case.

**Corrected mechanism snapshots, not scored clean controls.** `score_clean_run`
counts *any* finding as a false positive, including valid unrelated findings.
A partial corrected snapshot therefore must not be marked `expected_clean`.
The following retained snapshots are independently checked against the
specified mechanism only; each is integrity-validated but is not a claim that
its whole historical PR or reconstructed review context is globally clean:

- courier #879 `44d7a2c0`, `real-pr-fixtures/courier-pr-879-44d7a2c0.json`
  (SHA-256 `2daac6593e7c09323d12bfa63f5020c7e6da374554d32c727f86eb7faab82b97`):
  per-repository token profiles and Secret ownership/race checks, independently
  confirmed in review 6009673096.
- courier #878 `984752e1`, `real-pr-fixtures/courier-pr-878-984752e1.json`
  (SHA-256 `bb9b52534f46ed9f3c190c11ef45ba443a15a4231c900cd8eed390f2415d25ba`):
  rejects changed content while another intent is unsettled; review 6023161178
  confirms the later head's recovery behavior.
- dispatch #1688 `91014015`, `real-pr-fixtures/dispatch-1688-91014015.json`
  (SHA-256 `f4786a8a19dfacea3aaa6c8eff17047a8b9137f5d53c0e30dc4dd30adfa77cd3`):
  retry includes `in_flight`; review 6010102292 verifies it. The same head
  also has durable reload retry, presence-only endpoint projection and
  http(s)-only links, with corresponding tests. Review notes an unrelated UX
  nit, so this is not globally clean.
- reviewer #1778 `1b6f956b`, `real-pr-fixtures/pr-1778-1b6f956b.json`
  (SHA-256 `82096aebb03438d45ebee7433ca0d6c3e73aa2bf938b0e3a185ad03c77312f1a`):
  source strips IPv6 brackets before `isIP`; the exact-head test covers it.
  Review 6010174023 confirmed the SNI correction but requested changes for
  a separate CodeQL suppression regression at this same head.
- reviewer #1782 `5665ad55`, `real-pr-fixtures/pr-1782-5665ad55-control.json`
  (SHA-256 `732fde52759aaca7955ae3141c9dfa0d9cb70ba4b30b4208b7e3a547c90c0955`):
  redacts terminal URLs before emitting them; the exact-head test exercises a
  credential-shaped redirect through the production envelope; review
  6016232905 independently confirmed the correction.
- musebridge #260 `36b24224`, `real-pr-fixtures/musebridge-260-36b2422-control.json`
  (SHA-256 `4f7499763457a14f2eaef44816030b0e283f828f288ce7aedff84ce356d2424e`):
  streams to a discarding sink; the exact-head test verifies all chunks are
  consumed without calling `text()`, and review 6049250526 confirms the fix.

A context-only pass validates assembly and absence of a model verdict, not
semantic capability or full historical fidelity. Corrected source naturally
contains its own fix and tests; it is not evidence of model discovery.
