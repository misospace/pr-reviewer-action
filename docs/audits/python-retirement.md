# Python retirement audit (v4)

Read-only inventory and per-capability decision for removing Python as a
maintained project dependency. Scope: `pr_reviewer/`, `scripts/*.py`,
`tests/*.py`, `requirements.{in,txt}`, the `.mise` Python tasks, and every
Python step/job in `.github/workflows/`. No source was changed.

Provenance markers: **[V]** verified by reading the file/line; **[I]** inferred
from call sites or docs that were not exhaustively traced. Every deletion that
removes a guard names the guard's surviving home.

## 0. Operator framing (restated)

From `docs/audits/signoff-program.md` ("Operator decisions: Python retirement")
**[V]**: v4 eliminates Python as a maintained dependency *including auxiliary
tooling*. Not a line-for-line migration — delete obsolete tooling, consolidate
duplicates into existing TypeScript modules, port only what is genuinely
necessary, and preserve **fork authorization**, **credential protection**, and
**evaluation integrity** by naming where each guard remains. Remove pytest, the
dependency manifests, the Python CI job, and interpreter setup once their
responsibilities are gone. Deletion over migration; consolidation over
duplication.

The three named values are the only things that may force a PORT. Everything
else defaults to DELETE unless a TypeScript module already does the job
(CONSOLIDATE).

## 1. Inventory

### 1.1 Runtime status of Python

Python is **tooling/test only**. `requirements.in` declares exactly three test
deps — `pytest`, `pytest-cov`, `yamllint` — and nothing else; `requirements.txt`
is the hash-locked pin of those plus their transitive deps. There is no
`pyproject.toml`, `setup.py`, `conftest.py`, or `pytest.ini` (pytest
auto-discovers `tests/`). **[V]** The shipped action is
`node dist/index.js` (`action.yml runs.using: node24`); no shipped path imports
Python. **[V]**

### 1.2 `pr_reviewer/` (4,417 lines) — library modules

| File | LOC | Imported by | Entry point |
|---|---:|---|---|
| `__init__.py` | 1 | package marker | none |
| `metadata.py` | 55 | `review_completion.py`, `harvest_human_findings.py` | none (lib) **[V]** |
| `credential_argv.py` | 110 | `live_judge_score.py`, `run_judge_calibration.py` | none (lib) **[V]** |
| `http_safe.py` | 475 | `judge_http`, `semantic_judge`, `forge`, `eval_harness`, `live_judge_score`, `run_judge_calibration`, `eval_lanes` | none (lib) **[V]** |
| `judge_http.py` | 95 | judge runners only | none (lib) **[V]** |
| `semantic_judge.py` | 481 | `live_judge_score`, `run_judge_calibration` | none (lib) **[V]** |
| `forge.py` | 502 | `forge_cli`, `eval_weekly_summary`, `check_corpus_anchor_in_diff`, `harvest_review_completion`, `harvest_human_findings`, `fork_review_gate` (lazy `_get_forge`) | none (lib) **[V]** |
| `review_completion.py` | 1089 | `harvest_review_completion` | none (lib) **[V]** |
| `semantic_eval.py` | 1609 | `run_semantic_eval_ci`, `semantic_judge`, `eval_harness` + many tests | none (lib) **[V]** |

### 1.3 `scripts/*.py` (10,256 lines) — entry points

| Script | LOC | Wired into CI? (workflow / event) |
|---|---:|---|
| `run_semantic_eval_ci.py` | 181 | **ci.yaml `validate-python`, every PR + push to main** — "Run offline semantic regression gate". Merge-blocking. Also called by `tests/self_hosted_e2e_qualification.sh` eval-suite scenario. **[V]** |
| `fork_review_gate.py` | 425 | **ai-pr-review-fork.yaml** — `gate` job (event) + `verify` step (re-check head). Uses runner's built-in `python3` (no setup-python). **[V]** |
| `forge_cli.py` | 576 | **ai-pr-review.yaml** (dogfood, `pr-details`), **release-please.yaml** (`release-exists/create/tag-ref-sha/commit-parent-sha`), **manual-release.yml** (`release-exists/create/tag-ref-sha`). **[V]** |
| `eval_harness.py` | 4689 | **eval-harness.yaml** — weekly schedule + `workflow_dispatch`, drives `node dist/index.js run`. **Non-blocking** (posts to tracker issue #1801; not in ci.yaml `validate`). **[V]** |
| `eval_weekly_summary.py` | 551 | **eval-harness.yaml** — "Summarize weekly run", schedule only. **[V]** |
| `harvest_human_findings.py` | 735 | **harvest-human-findings.yaml** — weekly + dispatch. Non-blocking. **[V]** |
| `merge_bot_branch_corpus.py` | 321 | **harvest-human-findings.yaml** — "Merge unmerged bot-branch corpus entries". **[V]** |
| `eval_lanes.py` | 295 | No workflow; imported only by `eval_harness.py`. **[V]** |
| `run_judge_calibration.py` | 465 | No workflow; on-demand operator run. **[V]** |
| `harvest_review_completion.py` | 532 | No workflow; on-demand (#1602, `docs/review-completion-harvest.md`). **[V]** |
| `eval_adjudicate.py` | 587 | No workflow; on-demand adjudication packaging. **[V]** |
| `live_judge_score.py` | 677 | No workflow; on-demand live judge scoring. **[V]** |
| `check_corpus_anchor_in_diff.py` | 222 | No workflow; on-demand corpus validation (matcher shared with the real-PR scorer). **[V]** |

### 1.4 `tests/` (28,994 lines) — all run only under pytest in `validate-python`

| Test | LOC | Guards |
|---|---:|---|
| `test_fork_review_workflow.py` | 683 | **FORK-AUTHORISATION security pins** (default-deny gate, never checkout fork HEAD, never run fork action code, fork edit to `action.yml` cannot alter reviewer). **[V]** |
| `test_fork_review_gate.py` | 794 | Gate behaviour: trusted-API-only decision, strict `pr_number`/`head_sha` validation, untrusted text never emitted, exit codes. **[V]** |
| `test_forge.py` | 1187 | **CREDENTIAL**: forge base-url/token resolution, redirect refusal, HTTPS-only, no-argv-token, credential-free errors. **[V]** |
| `test_forge_cli.py` | 1373 | forge CLI subcommand behaviour (uses `tests/_lib/forge_stub_server.py`). **[V]** |
| `test_http_safe_redaction.py` | 537 | **CREDENTIAL**: no-redirect opener, redaction, endpoint resolution. **[V]** |
| `test_credential_argv.py` | 161 | **CREDENTIAL**: argv never carries a secret; unknown/refused args not echoed. **[V]** |
| `test_judge_endpoint_credential.py` | 131 | **CREDENTIAL**: judge endpoint credential single-channel, userinfo refusal. **[V]** |
| `test_judge_http.py` | 203 | judge HTTP chat call. **[V]** |
| `test_semantic_judge.py` | 648 | judge primitives (#661 merge-safety dispositions). **[V]** |
| `test_live_judge_score.py` | 1002 | live judge scoring. **[V]** |
| `test_run_judge_calibration.py` | 728 | judge calibration gate. **[V]** |
| `test_eval_harness*.py` (13 files) | ~9,900 | eval-harness scoring/orchestration; some are **provider-free integrity** (e.g. `test_eval_harness_provider_free_runtime.py`, `test_eval_harness_credentials.py`, `test_eval_harness_real_pr_corpus.py`). **[V]** |
| `test_semantic_eval.py` | 2073 | deterministic semantic scorer + corpus validation. **[V]** |
| `test_run_semantic_eval_ci` (none) | — | the offline gate's runner has no dedicated test; its corpus + the gate's exit behaviour is the contract. **[V]** |
| `test_eval_lanes.py` | 394 | lane-plan validation. **[V]** |
| `test_eval_adjudicate.py` | 634 | adjudication packaging. **[V]** |
| `test_eval_weekly_summary.py` | 1112 | weekly summary renderer. **[V]** |
| `test_harvest_human_findings.py` | 1483 | harvest behaviour. **[V]** |
| `test_harvest_human_findings_workflow.py` | 268 | harvest workflow structure (no push-to-main, repo-agnostic, pinned actions). **[V]** |
| `test_merge_bot_branch_corpus.py` | 549 | bot-branch merge behaviour. **[V]** |
| `test_review_completion.py` | 1569 | #1602 organic-metrics core. **[V]** |
| `test_organic_regressions.py` | 180 | **EVAL INTEGRITY**: provider-free integrity over `evals/organic-regressions.json`. **[V]** |
| `test_check_corpus_anchor_in_diff.py` | 248 | corpus anchor matcher (+ `_anchor_matcher_cases.py`). **[V]** |
| `test_self_hosted_qualification.py` | 1743 | **CREDENTIAL/ROUTING**: qualification harness wiring, secret-free PR CI, every forge read/write through the forge capability. **[V]** |
| `test_dogfood_workflow.py` | 880 | dogfood workflow budget/config pins (one uncommitted edit exists). **[V]** |
| `test_release_workflow.py` | 55 | release-please anchor-ordering pin. **[V]** |
| `test_generated_assets.py` | 127 | `.v3-generated/` survives generator runs (the coupling was the Python suite compiling against a generated asset). **[V]** |
| `test_agents_md_budget.py` | 123 | AGENTS.md size/append-budget guard (one uncommitted edit exists). **[V]** |
| `test_html_entities_table.py` | 31 | Pins `src/context/html-entities.ts` to **live CPython** `html.entities.html5` / `_invalid_charrefs` / `_invalid_codepoints` (#706 port oracle). **[V]** |
| `test_strip_source_text_diff.py` | 97 | Differential: frozen v2 `reduce_source` goldens vs the v3 port via `node dist/index.js strip-source-text-fixture` (oracle is the committed goldens, not live CPython, for the v2 side). **[V]** |
| `tests/_lib/forge_stub_server.py` | — | test stub server for forge CLI tests. **[V]** |
| `tests/_anchor_matcher_cases.py` | 61 | matcher cases shared by `test_check_corpus_anchor_in_diff` + `test_eval_harness_real_pr_corpus`. **[V]** |

Generated artifacts `tests/__pycache__/`, `.pytest_cache/`, `.test-build/`,
`.v3-generated/` are build/test output, not source. **[V]**

### 1.5 Config and CI interpreter touchpoints

- `requirements.in` (3 direct pins) + `requirements.txt` (hash-locked) — installed by ci.yaml `validate-python`, `validate-static`, `validate-bash`. **[V]**
- `.mise/config.toml` `[tasks.setup-python]` + `[tasks.test-python]` — optional, "not part of the bootstrap contract". `tests/test_dev_bootstrap_contract.sh` asserts `test-python` provisions via `mise exec python@3.14 -- python3 -m pytest`. **[V]**
- `.yamllint` config — used only by ci.yaml's yamllint step (key-duplicates rule). **[V]**
- `.github/workflows/codeql.yml` — `language: [python, javascript-typescript]` matrix + a conditional `setup-python`. **[V]**

## 2. Decisions per capability

### 2.1 Credential-protection primitives → CONSOLIDATE (TS already owns them)

- `http_safe.py`, `credential_argv.py`, `judge_http.py`, and the token/redirect
  half of `forge.py` duplicate invariants the shipped runtime already enforces:
  credentials ride only the HTTP auth header, never argv/URL/error; redirects
  refused; HTTPS for non-loopback. **TS home:** `src/transport/headers.ts`,
  `src/transport/http.ts`, `src/transport/transport.ts` (header wiring) plus
  `src/context/redact.ts` and `src/credentials/redact.ts` (redaction). **[V]**
  AGENTS.md ("Model API credentials travel only through the HTTP auth headers")
  is the durable rule; the TS suite is the live enforcement.
- Decision: **DELETE** these modules once their last Python consumer is gone
  (§2.4–§2.7). No PORT: the TS transport is a superset for the shipped path.
- **Guard home (§3):** the adversarial-boundary assertions move to the
  TypeScript transport tests — see §3 row for credential protection. These must
  be ported to `tests-v3/` **before** the Python is deleted, per AGENTS.md #252
  (feed the boundary token itself).

### 2.2 `forge.py` / `forge_cli.py` → PORT (forge CLI), CONSOLIDATE forge client into `src/platform`

- `forge_cli.py` is a real workflow entry point (dogfood pre-filter + release
  publication). Its reads/writes must keep the forge seam (single base-url/token
  resolution, redirect refusal, no-argv-token). There is **no** workflow-runnable
  TS forge CLI today, but `src/platform/` already holds the forge adapters the
  action uses. **[V]**
- Decision: **PORT** a thin TypeScript forge CLI over `src/platform` — smallest
  home: a new run subcommand `node dist/index.js forge <subcommand>` wired in
  `src/run/entrypoints.ts`, reusing the existing `src/transport` credential
  rules. `forge.py` then **CONSOLIDATE**s into `src/platform` (delete).
- **Test that must exist first (§3):** port the credential/security subset of
  `test_forge.py` (base-url/token resolution, redirect refusal, HTTPS-only,
  no-argv-token, credential-free errors) and `test_forge_cli.py`
  (subcommand argv with a Node stub replacing `forge_stub_server.py`) to
  `tests-v3/forge-cli.test.ts` + the transport credential test. **[I]** (file is
  new)

### 2.3 `fork_review_gate.py` → PORT (fork authorization)

- It is the **only** component allowed to spend the fork reviewer's privilege
  and it decides from trusted GitHub API state only (never PR-controlled text),
  with strict `pr_number`/`head_sha` validation and untrusted-text never echoed
  to `GITHUB_OUTPUT`. No TypeScript module covers this **workflow-pre-gate**
  seam: `src/gates/`, `src/precheck/decide.ts`, and `src/platform/pr.ts` do fork
  detection *inside* the action, not the pre-action "proceed?/pr_number/
  head_sha for the concurrency group" decision the workflow consumes. **[V]**
- Decision: **PORT** to a `node dist/index.js fork-gate` subcommand (new
  `src/gates/fork-authorization.ts`, wired in `src/run/entrypoints.ts`).
  Ordering consequence **[I]**: the `gate` job currently runs *before* any Node
  build of `dist/`; the port must either move a `npm ci && npm run build`
  (or `tsx`) into the gate job, or ship the gate in the committed bundle. This
  is the one structural workflow reorder the port forces.
- **Guard home (§3):** behavior → `tests-v3/fork-review-gate.test.ts`;
  workflow security invariants → `tests-v3/fork-review-workflow.test.ts`. Both
  are new and must be written first.

### 2.4 Deterministic offline semantic gate → PORT (evaluation integrity)

- `run_semantic_eval_ci.py` + the live scoring surface of `semantic_eval.py`
  (`SemanticCorpus`, `evaluate_semantic_corpus`, `validate_semantic_corpus`) run
  every PR in `validate-python` and **block merges** on
  `evals/corpus-historical-dogfood.json`. It is the merge-gating piece of
  evaluation integrity. It also runs the `#662` production-dataflow checks,
  which are themselves `tsc`+`node --test` (Python here is only the corpus
  driver + scorer). **[V]**
- Decision: **PORT** the deterministic scorer + corpus validation to TypeScript
  (smallest home: a `tests-v3/semantic-eval.test.ts` that loads the corpus and
  asserts scenario scoring + fixture integrity + negative-control false-positive
  metrics; the `#662` dataflow checks stay as ordinary `tests-v3` tests — they
  are already Node). Drop the retired vocabulary `RECOGNISED_STAGES =
  {specialist,primary,escalation,any}` and `RECOGNISED_ROUTES` incl. `escalation`
  (flagged in `docs/audits/v4-residues.md` §5). **[V]**
- The pure scoring logic of `semantic_eval.py` that is *not* needed by the CI
  gate (it is only consumed by the live harness) goes with §2.5.

### 2.5 Live eval harness family → DELETE (subject discretionary; integrity preserved by §2.4)

- `eval_harness.py` (4689), `eval_lanes.py` (295), `eval_weekly_summary.py`
  (551), `eval_adjudicate.py` (587), and `check_corpus_anchor_in_diff.py` (222).
- What they serve: a **non-blocking** weekly live-model quality sweep (drives
  `node dist/index.js run`, posts pass rates to tracker issue #1801), the #967
  reviewer-panel lane A/B instrument, weekly summary rendering, and human
  adjudication packaging. None block a merge; none are required for review-time
  correctness.
- Who uses it: only `eval-harness.yaml` (schedule + dispatch) and the
  self-hosted-qualification eval-suite/eval-corpus scenarios. **[V]**
- TS equivalent: none, and the capability is measurement, not a guard.
  `docs/evals.md` records that repeated prompt treatments (arm B, arm C) shipped
  nothing (#757, #666), and `docs/audits/v4-residues.md` §5 already marks
  `eval_lanes.py` and `--deep-review` residues. **[V]**
- Decision: **DELETE** the whole live-harness family + `eval-harness.yaml` +
  `evals/corpus-*.json` harness corpora + `tests/test_eval_harness*.py`,
  `test_eval_lanes.py`, `test_eval_adjudicate.py`, `test_eval_weekly_summary.py`,
  `test_check_corpus_anchor_in_diff.py`, `test_semantic_eval.py`'s
  harness-only branches, `_anchor_matcher_cases.py`. This is the operator
  accept-point: it gives up the automated weekly live-model trending. Evaluation
  *integrity* is preserved because the deterministic CI gate (§2.4) and the
  provider-free organic-regression integrity (§2.7) survive.
- If the operator later wants live sweeps back, that is a fresh TypeScript
  project — not a reason to keep a "maintained" Python dependency now.

### 2.6 Semantic judge family → DELETE (judge calibration for retired verdict shapes)

- `semantic_judge.py` (481), `judge_http.py` (95), `run_judge_calibration.py`
  (465), `live_judge_score.py` (677) and their tests.
- The judge scores the **#661 merge-safety disposition shapes**
  (`correct`/`not_found`/`suppressed_pre_existing`/`invalid_remediation`/
  `speculative_false_positive`) — retired verdict vocabulary per the operator
  directive. It never runs in CI ("on-demand; never in normal CI"). **[V]**
- Decision: **DELETE**. No guard depends on the judge: it is explicitly a
  measurement instrument that "never affects a review verdict"
  (`docs/evals.md`). **[V]**

### 2.7 Harvest family → DELETE by default; PORT only if corpus-mining/organic-metrics stay in scope

- `harvest_human_findings.py` (735) + `merge_bot_branch_corpus.py` (321) +
  `harvest-human-findings.yaml`: weekly mining of maintainer CHANGES_REQUESTED
  into `evals/corpus-human-findings.json` (human-curated before merge). Feeds
  corpus *production*, not an automated integrity gate; corpus can be authored
  without it. Decision: **DELETE** the workflow + scripts +
  `test_harvest_human_findings.py`/`test_harvest_human_findings_workflow.py`/
  `test_merge_bot_branch_corpus.py`. If the operator keeps automated mining,
  **PORT** to `scripts/harvest-human-findings.mjs` over `src/platform` and move
  the workflow-structure pins to a TS workflow test. **[I]** on operator intent
- `review_completion.py` (1089) + `harvest_review_completion.py` (532) (#1602):
  organic review-completion metrics, **no CI entry point** (on-demand only),
  reads the published marker/native review events. Decision: **DELETE** with
  `test_review_completion.py`. This is discretionary organic telemetry of
  pre-v4-vintage markers; nothing gates on it. If the operator runs it
  regularly, **PORT** the pure core (`review_completion.py`, stdlib-only, no I/O)
  to TypeScript and keep `test_review_completion.py` as a Node port. **[I]** on
  usage
- `metadata.py` (55): `parse_metadata` — **CONSOLIDATE** into `src/metadata/`
  (already parses the `ai-pr-reviewer` marker). Delete with its harvest
  consumers. **[V]**
- `test_organic_regressions.py` (180) is the exception that **stays**: provider-
  free integrity over `evals/organic-regressions.json`. Decision: **PORT** to
  `tests-v3/organic-regressions.test.ts` (pure JSON/regex, no harness needed).
  Evaluation integrity. **[V]**

### 2.8 Structural/doc guards that survive — PORT or CONSOLIDATE (none deleted without a home)

| Python guard | Decision | TS home |
|---|---|---|
| `test_fork_review_workflow.py` (683) | **PORT** (security) | new `tests-v3/fork-review-workflow.test.ts` |
| `test_self_hosted_qualification.py` (1743) | **PORT** (credential/forge-routing pins; trim to the wiring/secret-free/route-through-capability assertions) | extend `tests-v3/repository-config-adversarial-harness.test.ts` (already reads `self_hosted_e2e_qualification.sh`) + new workflow-structure test **[V]** |
| `test_dogfood_workflow.py` (880) | **PORT** (retire knobs removed in the config session) | extend `tests-v3/action-yml.test.ts` (already parses `ai-pr-review.yaml`) |
| `test_release_workflow.py` (55) | **PORT** (tiny) | a `tests-v3/` workflow-structure test or fold into the release TS coverage |
| `test_agents_md_budget.py` (123) | **PORT** | new `tests-v3/agents-md-budget.test.ts` |
| `test_generated_assets.py` (127) | **CONSOLIDATE** | `scripts/check-generated-assets.mjs` + the generator/`action-yml` TS coverage; the `.v3-generated` cross-compile coupling disappears with the Python suite |
| `test_html_entities_table.py` (31) + `test_strip_source_text_diff.py` (97) | **DELETE** the live-CPython differential oracle (#706 port is settled; goldens already frozen for the v2 side). `src/context/html-entities.ts` stays live and is exercised by `classification.test.ts` / `blocking-findings.test.ts`. Optional: add a committed-golden TS check if a table regression pin is wanted. **[V]** |
| `forge_stub_server.py` | **PORT** to a Node stub (used by the ported forge CLI test) or delete with §2.5/§2.7 leftovers | **[I]** |
| `_anchor_matcher_cases.py` | DELETE with §2.5 consumers | **[V]** |

## 3. Guard-replacement map (the three named values)

Never dropped without a named successor.

| Guard (Python today) | After Python is gone | Status |
|---|---|---|
| **Fork authorization** — workflow invariants (`test_fork_review_workflow.py`) | `tests-v3/fork-review-workflow.test.ts` (**must be written first**) | new **[I]** |
| **Fork authorization** — gate decision (`test_fork_review_gate.py`, `fork_review_gate.py`) | ported `node … fork-gate` + `tests-v3/fork-review-gate.test.ts` (**must be written first**) | new **[I]** |
| **Credential protection** — no-argv secret, no-redirect, header-only, HTTPS-only, redaction, endpoint resolution (`http_safe`, `credential_argv`, `forge`, `test_http_safe_redaction.py`, `test_credential_argv.py`, `test_forge.py`) | `src/transport/{headers,http,transport}.ts` + `src/{context,credentials}/redact.ts`; adversarial tests in `tests-v3/redact.test.ts` and a **`tests-v3/transport-credentials.test.ts`** (port the boundary tokens: credential flag in argv refused-and-not-echoed, credential-bearing URL moved to header, redirect refused, userinfo/`@`-in-authority refused) | existing + new **[V]/[I]** |
| **Credential protection** — judge endpoint single-channel (`test_judge_endpoint_credential.py`) | same transport-credential test (the guarantee is transport-level, not judge-specific); judge itself deleted | new coverage **[I]** |
| **Evaluation integrity** — merge-blocking deterministic gate (`run_semantic_eval_ci.py`, `test_semantic_eval.py`) | `tests-v3/semantic-eval.test.ts` over `evals/corpus-historical-dogfood.json` (**must exist before the job is removed**) | new **[I]** |
| **Evaluation integrity** — provider-free organic regressions (`test_organic_regressions.py`) | `tests-v3/organic-regressions.test.ts` | new **[I]** |
| **Self-hosted forge routing / secret-free PR CI** (`test_self_hosted_qualification.py`) | `tests-v3/repository-config-adversarial-harness.test.ts` (extended) + workflow-structure pins | existing + new **[V]/[I]** |

Rule for implementation: land each TS test green against the still-present
behavior first, then delete the Python; never the reverse.

## 4. Every Python step/job in CI and its non-Python path

| File : job : step | What it does | Non-Python resolution |
|---|---|---|
| `ci.yaml` : `validate-python` (whole job) | py_compile; offline semantic gate; `pytest` battery (coverage 89.56% / gate 80, ~2,031 tests). **In `validate.needs`.** | **DELETE job.** Semantic gate → `tests-v3/semantic-eval.test.ts` (runs under `validate-typescript`). pytest battery → ported/deleted per §2/§3. Remove `validate-python` from `validate.needs` **and** the `for job_result in …` loop (lines 27–59). **[V]** |
| `ci.yaml` : `validate-static` : "Install lint dependencies" `pip install -r requirements.txt` | installs yamllint only | **DELETE step.** |
| `ci.yaml` : `validate-static` : "Lint for duplicate YAML keys" `yamllint -d key-duplicates` | catches duplicate mapping keys across `action.yml`/`contracts`/workflows/examples (the #255 class ruby/python loaders miss) | **Replace** with a Node check using the already-pinned `yaml@2.9.1` dev dep (`uniqueKeys` errors on duplicates): a `scripts/check-yaml-keys.mjs` step in `validate-static`, or a `tests-v3/yaml-keys.test.ts`. Delete `.yamllint`. **[V]** (dep present) |
| `ci.yaml` : `validate-static` : ruby YAML loads, `rhysd/actionlint`, gitleaks (Docker digest), `bash -n`, shellcheck (apt) | non-Python lint/scan | **No change** — none of these are Python. gitleaks/actionlint/shellcheck/ruby stay. **[V]** |
| `ci.yaml` : `validate-bash` : "Set up Python" + `pip install` | 4 bash suites call `python3`/PyYAML | **DELETE both steps** *after* de-Pythonizing `tests/self_hosted_e2e_qualification.sh` (eval-suite/eval-corpus scenarios call `run_semantic_eval_ci.py`/`eval_harness.py` → retire with §2.4/§2.5), `test_push_harvest_branch.sh`, `test_release_converge.sh`, `test_dev_bootstrap_contract.sh`. Replace their inline `python3` JSON/YAML with `node -e`/ruby; replace the `forge_stub_server.py` use with the Node stub. **[V]** |
| `codeql.yml` : matrix `python` + conditional `setup-python` | CodeQL python analysis of legacy tooling | **DELETE** `python` from `language:` matrix and the conditional setup step. Keep `javascript-typescript`. **[V]** |
| `eval-harness.yaml` : setup-python, `pip install`, `eval_harness.py`, `eval_weekly_summary.py` | weekly live sweep | **DELETE whole workflow** (with §2.5). |
| `harvest-human-findings.yaml` : setup-python, `harvest_human_findings.py`, `merge_bot_branch_corpus.py` | weekly corpus mining | **DELETE whole workflow** (with §2.7), or PORT the scripts and swap the two steps for `node …`. |
| `release-please.yaml` : setup-python (×2) + `forge_cli.py …` | release forge reads/publication | Remove setup-python; invoke `node dist/index.js forge …` (§2.2). **[V]** |
| `manual-release.yml` : setup-python + `forge_cli.py …` | release forge reads/publication | Same as above. **[V]** |
| `ai-pr-review.yaml` : setup-python + `forge_cli.py pr-details` | dogfood comment-trigger pre-filter | Remove setup-python; use the Node forge CLI (or fold the filter into the action). **[V]** |
| `ai-pr-review-fork.yaml` : `python3 fork_review_gate.py gate`/`verify` | fork authorization | Swap for `node dist/index.js fork-gate`; resolve the build-before-gate ordering (§2.3). **[V]** |

## 5. Order of removal (each step leaves the repo consistent)

Test-first throughout: write/extend the TS guard, watch it pass against the
current behavior, then delete the Python it replaces.

1. **Reconcile in-flight edits.** The stopped Python session left uncommitted
   `tests/test_agents_md_budget.py` and `tests/test_dogfood_workflow.py`
   (`docs/audits/signoff-program.md`). Reconcile or discard before starting.
   Freeze a final `pytest` run as the behavior baseline. **[V]**
2. **Write TS guards (no Python removed yet).**
   `tests-v3/semantic-eval.test.ts` (§2.4, integrity) and
   `tests-v3/organic-regressions.test.ts` (§2.7) → prove the gate reproduces.
   `tests-v3/fork-review-gate.test.ts` + `tests-v3/fork-review-workflow.test.ts`
   (§3). `tests-v3/transport-credentials.test.ts` (boundary tokens, §3). Extend
   `action-yml.test.ts` (dogfood), `repository-config-adversarial-harness.test.ts`
   (self-hosted), and the generated-asset check. Add
   `tests-v3/agents-md-budget.test.ts` and the `yaml`-based duplicate-key check.
3. **Port the two PORT scripts.** Implement `node … forge` (§2.2) and
   `node … fork-gate` (§2.3, incl. the gate-job build). Switch workflows:
   `release-please.yaml`, `manual-release.yml`, `ai-pr-review.yaml`,
   `ai-pr-review-fork.yaml`. Land green.
4. **Delete the ported + credential Python.** `fork_review_gate.py`,
   `forge_cli.py`, `forge.py`, `http_safe.py`, `credential_argv.py`,
   `metadata.py`, `judge_http.py`, and their tests + `forge_stub_server.py`.
   (judge_http dies with §5.5 if not already.)
5. **Delete retired eval/judge tooling** (operator confirms §2.5/§2.6):
   `eval_harness.py`, `eval_lanes.py`, `eval_weekly_summary.py`,
   `eval_adjudicate.py`, `live_judge_score.py`, `run_judge_calibration.py`,
   `semantic_judge.py`, retired `semantic_eval.py` vocabulary, `check_corpus_anchor_in_diff.py`,
   `_anchor_matcher_cases.py`, the `test_eval_harness*.py`/`test_eval_*`/judge
   tests, and `eval-harness.yaml`. Keep `semantic_eval.py` only if §2.4's port
   reuses it; prefer folding the scorer into the TS gate and deleting it.
6. **Delete/port harvest** (operator confirms §2.7):
   `harvest_human_findings.py`, `merge_bot_branch_corpus.py`,
   `harvest_review_completion.py`, `review_completion.py` + their tests +
   `harvest-human-findings.yaml` (or the PORT variant).
7. **De-Python the bash suites + static job.** Rewrite the four `.sh` suites to
   drop `python3`/PyYAML/`forge_stub_server`; delete the `pip install` +
   setup-python steps from `validate-static` and `validate-bash`; replace the
   yamllint step with the Node duplicate-key check; delete `.yamllint`.
8. **Retire the CI/interpreter scaffolding.** Delete `validate-python` job +
   its `validate.needs`/loop entries; delete `codeql.yml` python matrix +
   conditional setup-python; delete `.mise` `[tasks.setup-python]`/
   `[tasks.test-python]` and update `test_dev_bootstrap_contract.sh`; delete
   `requirements.in` and `requirements.txt`.
9. **End state (verify by grep, not by running):** no `*.py` under
   `pr_reviewer/`, `scripts/`, `tests/`; no `requirements.*`; no `pytest`; no
   `setup-python`/`pip`/`python3` in any `.github/workflows/*`; no `.mise` Python
   task; no CodeQL python matrix. One language (TypeScript), one ecosystem
   (npm), one test framework (`node --test`).

## 6. Open operator decisions (flagged, not resolved here)

- **Live weekly quality sweep** (§2.5): DELETE loses automated live-model
  trending on issue #1801. Integrity is unaffected; only the measurement cadence
  is. Confirm DELETE (preferred) or a future TS rewrite. **[I]**
- **Human-findings corpus mining** (§2.7): DELETE or PORT. Depends on whether the
  operator keeps mining `corpus-human-findings.json` automatically. **[I]**
- **Organic review-completion metrics (#1602)** (§2.7): DELETE or PORT. No CI
  entry point today; purely discretionary. **[I]**

Everything else is determined: the three named values (fork authorization,
credential protection, evaluation integrity) each keep a named TypeScript home
(§3), and no capability required to hold them is dropped.
