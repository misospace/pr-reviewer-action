# Fork review gate → `node dist/index.js fork-gate` port brief

Audience: an implementer porting `scripts/fork_review_gate.py` to the shipped
Node runtime as a `fork-gate` subcommand, callable as
`node dist/index.js fork-gate gate|verify ...`. Everything needed is in this
file. Line references `py:N` are `scripts/fork_review_gate.py` (425 lines);
`T py:N` are `tests/test_fork_review_gate.py`; `yaml:N` are
`.github/workflows/ai-pr-review-fork.yaml`; `forge py:N` are
`pr_reviewer/forge.py`.

Hard requirements carried over verbatim:

- The gate binary must be built from **trusted base-repository source** with
  locked dependencies (`npm ci --ignore-scripts` + `npm run build` on the
  `github.sha` checkout) **before** the gate step runs. Fork code is never
  checked out, read, or executed by the gate.
- Authorization decides exclusively from **live forge API state**, never from
  event-payload text. A stale/forged event cannot authorize.
- Default-deny. Unexpected errors fail the job visibly (nonzero exit); an
  error never defaults to "proceed".
- Untrusted PR text (title, body, branch, ref) never reaches output files,
  logs, argv, or the shell. Only validated positive integers and 40-hex SHAs
  are emitted (py:22–31).
- No frameworks, no compatibility layer: a direct port with the same CLI
  surface, outputs, exit codes, and message semantics.

Status marks: **[V]** verified by reading the cited file; **[I]** inferred
(not directly read).

## 1. Inputs the gate reads, in order

### `gate` subcommand (decision before any model spend)

Order of reads at runtime **[V]**:

1. **CLI flags** (py:391–393): `--event-file` (default `env GITHUB_EVENT_PATH`,
   py:392), `--label` (default constant `LABEL_DEFAULT = "ai-review-fork"`,
   py:75/393).
2. **Flag validation before any I/O** (py:402–407): empty event file →
   `GateError("no event payload available (--event-file or GITHUB_EVENT_PATH)")`;
   label must fullmatch `/^[A-Za-z0-9_-]{1,50}$/` (py:80) or
   `GateError("label name malformed")`. `GateError` → `ERROR: <msg>` on
   stderr, **exit 1** (py:416–421).
3. **Event payload file** `GITHUB_EVENT_PATH`, JSON, must be an object
   (py:265–271). Unreadable/invalid JSON → `GateError("cannot read event
   payload: …")` → exit 1. Note: this `GateError` carries the exception text
   (OSError/JSONDecodeError), which is local file state, not PR text.
4. **Env `GITHUB_REPOSITORY`** via `_repo()` (py:169–173, called py:273):
   must fullmatch `/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/` (owner/name, one
   slash) or `GateError("GITHUB_REPOSITORY missing or malformed")`.
5. **Event payload fields** (used only to *locate* work, never to authorize):
   - workflow_run mode — `event.workflow_run` present and a dict (py:274):
     `workflow_run.event` (py:277), `workflow_run.conclusion` (py:281),
     `workflow_run.head_sha` validated `^[0-9a-f]{40}$` (py:286, SHA_RE py:76).
   - labeled mode — `event.pull_request` present and a dict (py:324):
     `event.action == "labeled"` and `event.label.name == <label>` (py:327),
     `event.pull_request.number` positive non-bool int (py:331–332).
   - Neither → `GateError("event payload carries neither workflow_run nor
     pull_request")` → exit 1 (py:347).
6. **Forge API reads** (read-only, through the configured forge capability):
   - workflow_run mode: `GET repos/{repo}/commits/{head_sha}/pulls` (py:221)
     → array; non-array → `GateError` (py:222–223). Candidate PR numbers =
     positive non-bool ints in the objects (py:292–295).
   - Then per candidate: `GET repos/{repo}/pulls/{number}` (py:214), fresh
     API state; non-object payload → `GateError` (py:215–216).
   - labeled mode: single `GET repos/{repo}/pulls/{number}` (py:338). No
     commits endpoint, no expected-SHA comparison (py:339).
7. **Fields consumed from the fetched PR object** (shared core `_decide`,
   py:227–239): `state`; `head.repo.id` / `base.repo.id` then
   `head.repo.full_name` / `base.repo.full_name` (cross-repo test, py:176–189);
   `labels[].name` (py:192–196); `head.sha` re-validated 40-hex (py:199–203);
   `number` re-validated positive int (py:206–210). Validation failures here
   are `GateError` → exit 1, not a deny.
8. **Env `GITHUB_OUTPUT`** (optional): if set, append the four output lines
   `proceed/reason/pr_number/head_sha` (py:242–256); always also `print()`
   them to stdout. `proceed` is `true`/`false`; `pr_number`/`head_sha` are
   empty unless proceeding (py:243–247).

### `verify` subcommand (pre-model-work head guard, run in the review job)

1. **CLI flags** (py:395–398): `--pr-number` (required, int — argparse
   rejects non-integers itself before the script body runs, py:396),
   `--expected-sha` (required), `--label` (default `ai-review-fork`).
2. **Flag validation** (py:409–412): `--expected-sha` must fullmatch 40-hex
   or `GateError("--expected-sha must be 40-hex commit SHA")`; label
   `LABEL_RE` or `GateError("label name malformed")`.
3. **Env `GITHUB_REPOSITORY`** (py:351), same regex.
4. **Forge API read**: `GET repos/{repo}/pulls/{pr_number}` (py:353), then
   the same field checks as §2's verify table (state, cross-repo, label,
   head.sha 40-hex, equality against `--expected-sha`).

### Forge-connection environment (both subcommands)

- Base URL: env `GITHUB_API_URL`, else `https://api.github.com`; explicit
  override taken verbatim; `http://` to a non-loopback host is refused
  (forge py:57–59, 134–151 **[V]**).
- Token: env `GITHUB_TOKEN` then `GH_TOKEN` (forge py:65 **[V]**), attached
  only as `Authorization: Bearer <token>` (forge py:236–247 **[V]**).
- Injected in the workflow: gate step `GH_TOKEN: ${{ github.token }}`
  (yaml:86–87 **[V]**); review-job verify step
  `GH_TOKEN: ${{ steps.app-token.outputs.token }}` (yaml:161–162 **[V]**).
- Endpoint splitting: the Python wrapper `gh_api`/`_split_endpoint`
  (py:121–166) normalizes `path?query` into `(path, params)` with a leading
  slash. In the Node port the two endpoints are static shapes built by URL
  helpers (§5), so the wrapper is not needed; keep its *error message* shape:
  a failed/`non-JSON` read raises the equivalent of `GateError("forge read
  <path> failed: …")` / `… returned non-JSON` (py:161–165) → exit 1.

### Python-only artifacts to drop in the port

- `sys.path` bootstrap (py:63–73) and the lazy `_get_forge()` import hook
  (py:107–118) exist only so the standalone script can import
  `pr_reviewer.forge`. The Node port is compiled into `dist/index.js` and
  needs neither; the corresponding regression tests (T py:588–792,
  `#1039` subprocess tests) have no Node analogue — replace them with the
  dispatch test that `node dist/index.js fork-gate …` resolves.
- The structural test "module must not import `subprocess`" (T py:359–379)
  is satisfied by construction in Node: never shell out; the port uses the
  platform HTTP helper (§5) with `redirect: "manual"`.

## 2. Decision table

All reason strings are **static constants** (py:83–94); nothing from the PR
object is ever interpolated into a reason, notice, error, or output. Reason
constants, verbatim **[V]**:

| Constant | Value |
|---|---|
| `REASON_NOT_PR_RUN` | `triggering-workflow-was-not-a-pull-request-run` |
| `REASON_UNSUPPORTED_CONCLUSION` | `triggering-ci-run-conclusion-not-reviewable` |
| `REASON_BAD_HEAD_SHA` | `triggering-head-sha-missing-or-malformed` |
| `REASON_NO_ASSOCIATED_PR` | `no-open-cross-repository-pr-for-head` (defined py:86; **never emitted** by current code — dead constant, do not wire it; the emit path uses `saw_other_reason or REASON_NOT_AUTHORIZED`, py:312 **[V]**) |
| `REASON_NOT_AUTHORIZED` | `ai-review-fork-label-not-present` |
| `REASON_AMBIGUOUS` | `multiple-labeled-cross-repository-prs-for-head` |
| `REASON_STALE_HEAD` | `pr-head-advanced-past-triggering-run` |
| `REASON_NOT_FORK` | `pr-is-not-cross-repository` |
| `REASON_NOT_OPEN` | `pr-not-open` |
| `REASON_LABEL_REMOVED` | `label-removed-since-trigger` (defined py:92; **never emitted** — verify prints prose instead, see below **[V]**) |
| `REASON_BAD_PR_NUMBER` | `pr-number-missing-or-malformed` |
| `REASON_BAD_LABEL_NAME` | `label-name-missing-or-malformed` (defined py:94; **never emitted** — malformed labels raise `GateError("label name malformed")` instead, py:406/412 **[V]**) |

### `gate` subcommand — every outcome, in precedence order

All decisions exit **0** ("decision reached"); only unexpected errors exit 1.
Each deny row also writes a stderr notice
`::notice title=Fork AI review gate::skip: <reason>` (py:259–261, called at
each deny) and outputs `proceed=false reason=<reason> pr_number= head_sha=`
(py:242–247).

Precedence **within `gate` argument validation** (before any read):

| # | Condition | Outcome | Exit | Output/message |
|---|---|---|---|---|
| G0a | no `--event-file` and no `GITHUB_EVENT_PATH` | error | 1 | `ERROR: no event payload available (--event-file or GITHUB_EVENT_PATH)` |
| G0b | label fails `^[A-Za-z0-9_-]{1,50}$` | error | 1 | `ERROR: label name malformed` |
| G0c | event file unreadable / not JSON / JSON not an object | error | 1 | `ERROR: cannot read event payload: <exc>` / `ERROR: event payload not JSON object` |
| G0d | `GITHUB_REPOSITORY` missing/malformed | error | 1 | `ERROR: GITHUB_REPOSITORY missing or malformed` |

**workflow_run mode** (payload has `workflow_run` dict; py:274–322):

| # | Condition | Outcome | Exit | Reason emitted |
|---|---|---|---|---|
| G1 | `workflow_run.event != "pull_request"` | deny | 0 | `REASON_NOT_PR_RUN`; **no API call** (check precedes `_associated_prs`) |
| G2 | `workflow_run.conclusion` not `success`/`failure` | deny | 0 | `REASON_UNSUPPORTED_CONCLUSION`; no API call |
| G3 | `workflow_run.head_sha` not 40-hex (missing, wrong length, NULs, metachars, traversal) | deny | 0 | `REASON_BAD_HEAD_SHA`; no API call |
| G4 | `commits/{sha}/pulls` returns non-array, or any read fails | error | 1 | `forge read … failed` / `… returned non-array payload` |
| G5 | per candidate PR (fetched fresh, in candidate order), `_decide` first failure wins per PR; across PRs: any PR that passes all checks is *authorized*. Per-PR deny reasons recorded: `saw_other_reason` = last non-`NOT_AUTHORIZED` deny seen (py:305–310) | — | — | — |
| G5a | PR `state != "open"` | per-PR deny | — | `REASON_NOT_OPEN` (candidate for `saw_other_reason`) |
| G5b | not cross-repository (see rule below) | per-PR deny | — | `REASON_NOT_FORK` (candidate for `saw_other_reason`) |
| G5c | fetched PR lacks label | per-PR deny | — | `REASON_NOT_AUTHORIZED` (does **not** set `saw_other_reason`) |
| G5d | fetched PR `head.sha` not 40-hex or `number` not positive int | **error** | 1 | `PR head SHA missing or malformed; refusing proceed` / `PR number missing or malformed; refusing proceed` |
| G5e | `head.sha != workflow_run.head_sha` | per-PR deny | — | `REASON_STALE_HEAD` (candidate for `saw_other_reason`) |
| G6 | zero authorized | deny | 0 | `saw_other_reason` if set, else `REASON_NOT_AUTHORIZED` (py:311–315) |
| G7 | ≥2 authorized | deny | 0 | `REASON_AMBIGUOUS` (py:316–319) |
| G8 | exactly 1 authorized | **allow** | 0 | `proceed=true reason= pr_number=<n> head_sha=<sha>` |

**labeled mode** (payload has `pull_request` dict; py:324–345):

| # | Condition | Outcome | Exit | Reason emitted |
|---|---|---|---|---|
| L1 | `event.action != "labeled"` or `event.label.name != <label>` | deny | 0 | `REASON_NOT_AUTHORIZED`; **no API call** |
| L2 | `event.pull_request.number` not a positive non-bool int (string, bool, float, null, array) | deny | 0 | `REASON_BAD_PR_NUMBER`; no API call |
| L3 | PR fetch fails / non-object | error | 1 | forge read error / `PR lookup returned non-object payload` |
| L4 | `_decide` with `expected_head_sha = None`: `state != "open"` | deny | 0 | `REASON_NOT_OPEN` |
| L5 | not cross-repository | deny | 0 | `REASON_NOT_FORK` |
| L6 | label absent on the **fetched** PR (event label is never trusted) | deny | 0 | `REASON_NOT_AUTHORIZED` |
| L7 | fetched `head.sha`/`number` malformed | error | 1 | same GateError texts as G5d |
| L8 | all pass | **allow** | 0 | `proceed=true reason= pr_number=<n> head_sha=<sha>` |

If neither `workflow_run` nor `pull_request` is a dict: error, exit 1,
`ERROR: event payload carries neither workflow_run nor pull_request`
(py:347).

**Cross-repository rule** (`_is_cross_repository`, py:176–189) — port
exactly: if both `head.repo.id` and `base.repo.id` are integers, compare
them (`!=` → fork). Otherwise compare `full_name` case-insensitively; if
either name is empty/absent → **false** (treat as same-repo, deny; an
unresolvable PR can never authorize). Note Python `isinstance(x, int)`
accepts bools — but ids are never bools in practice; in TS use
`Number.isInteger` and exclude nothing else **[I]**.

### `verify` subcommand — every outcome, in precedence order

| # | Condition | Exit | stderr message (verbatim fragments) |
|---|---|---|---|
| V0a | `--expected-sha` not 40-hex | 1 | `ERROR: --expected-sha must be 40-hex commit SHA` (py:409–410) |
| V0b | label malformed | 1 | `ERROR: label name malformed` (py:411–412) |
| V0c | `--pr-number` not an integer | Python: argparse `SystemExit(2)` (py:396) — see port note below | Python argparse usage error |
| V0d | `GITHUB_REPOSITORY` malformed | 1 | `ERROR: GITHUB_REPOSITORY missing or malformed` |
| V1 | PR re-fetch fails (any read error) | **2** | `ERROR: could not re-fetch the PR before spending model compute; refusing to proceed.` (py:354–360) |
| V2 | `state != "open"` | **3** | `ERROR: PR is no longer open; refusing to proceed.` (py:361–363) |
| V3 | not cross-repository (same rule as gate) | **3** | `ERROR: PR is no longer cross-repository; refusing to proceed.` (py:364–366) |
| V4 | label absent on fetched PR | **3** | `ERROR: the '{label}' label is no longer present; refusing to proceed.` (py:367–372) — note: interpolates the **validated label constant**, not PR text |
| V5 | fetched `head.sha` not 40-hex | **2** | `ERROR: current head SHA unusable; refusing to proceed.` (py:373–376) |
| V6 | fetched `head.sha != --expected-sha` | **3** | `ERROR: PR head advanced past reviewed commit {expected_sha}; not reviewing a superseded head.` (py:377–383) — interpolates the CLI-validated 40-hex value |
| V7 | all pass | **0** | (silent) |

Port decision for V0c **[I]**: in Node, reject a non-integer `--pr-number`
before any read and exit 1 with `ERROR: --pr-number must be an integer`
(the workflow runs `set -euo pipefail`, so any nonzero code fails the job
identically; Python's argparse exit-2 vs GateError exit-1 distinction is
not load-bearing for the workflow, but the *no-API-call-before-validation*
property pinned by T py:482–493 must be preserved).

### Output emission rules (both subcommands)

- `GITHUB_OUTPUT` file (when set): append exactly
  `proceed=true|false`, `reason=<static-reason-or-empty>`,
  `pr_number=<validated-int-or-empty>`, `head_sha=<validated-40-hex-or-empty>`
  (py:242–247). Non-proceeding runs must leave `pr_number` and `head_sha`
  **empty** (T py:342–356).
- Same four lines printed to stdout; notices to stderr (py:255–261).
- Exit-code summary: `gate` → 0 decision / 1 unexpected error; `verify` →
  0 still-authorized / 2 head or PR unusable / 3 superseded or revoked
  (py:40–47).

## 3. Credentials

**Which token for which call [V unless marked]:**

| Call | Token source | Workflow binding |
|---|---|---|
| `gate` job: `commits/{sha}/pulls` + `pulls/{n}` reads | `GITHUB_TOKEN`/`GH_TOKEN` env → the workflow's default `github.token` (installation-provided, job-scoped), injected as `GH_TOKEN: ${{ github.token }}` (yaml:86–87) | gate job permissions: `contents: read`, `pull-requests: read` (yaml:68–70) — least privilege; the gate never sees model credentials (gate job header comment) |
| `verify` step (review job): `pulls/{n}` read | short-lived **GitHub App installation token** from `actions/create-github-app-token` (yaml:146–153), injected as `GH_TOKEN: ${{ steps.app-token.outputs.token }}` (yaml:161–162) | only trusted base-repo workflow code ever receives it |
| reads with no token at all | supported: the token header is attached **only when a token is configured** (forge py:236–247); the loopback subprocess tests run with no token against public data (T py:676–678) | keep: absence of a token must not crash the transport |

**How the token travels [V]:**

- Only as the `Authorization: Bearer <token>` request header (forge
  py:236/247; the Node-side equivalent `RequestOptions.token` is a
  pre-formatted Authorization value, `src/platform/http.ts:55–57,81 [V]`).
- Never in argv, URL query parameters, request bodies, or generated
  diagnostics (forge py:178). The Python version previously shelled out to
  `gh api` and was rewritten precisely to remove the argv surface
  (py:33–38); the Node port must not reintroduce any subprocess.
- Base URL: `GITHUB_API_URL` override or `https://api.github.com`
  (forge py:57–59,144–146). Plaintext `http://` to a **non-loopback** host
  is refused (forge py:149–151); the Node port's equivalent is
  `parsePlatformBaseUrl` from `src/platform/urls.ts` (exported via
  `src/platform/index.ts:51 [V]`) — confirm its loopback rule matches
  before relying on it **[I]**.
- Redirects are never followed: Python uses a redirect-safe opener
  (py:35–37, forge py:25); Node's `requestText`/`requestJson` set
  `redirect: "manual"` and turn any 3xx into a `Redirect blocked (…)` error
  so the `Authorization` header can never leak to another origin
  (`src/platform/http.ts:103–145 [V]`). Request origins are bound
  ("the only origin that may receive the Authorization header",
  http.ts:72) — a hostile `Link`/redirect target cannot capture the token.
- Request headers Python sends: `Accept: application/vnd.github+json`, a
  fixed `User-Agent`, and the auth header (forge py:242–247). The Node port
  should send the same `Accept`; mirror whatever `requestJson` already sets
  for UA **[I]**.

**What is logged / emitted, and never logged:**

- Emitted: the four `GITHUB_OUTPUT`/stdout lines (§2 emission rules), the
  static-reason `::notice` lines on stderr, and `ERROR: <GateError text>`
  on failure. GateError texts reference endpoints by path and failure class
  only (py:162–165).
- Never emitted: PR titles, bodies, branch names, ref names, or any other
  free-form field — they are parsed with `json` and dropped (py:27–31);
  hostile-text tests pin that outputs contain only the four keys and the
  reason never contains `$`/`pwn` (T py:319–356).
- Never logged: the token. It exists only inside the header; it must not be
  echoed into `GITHUB_OUTPUT`, stdout/stderr, error messages from failed
  reads (the Python error path interpolates the endpoint *path* and the
  exception message — the Node port must keep transport error messages
  token-free; `redactEndpointUrlCredential`-style redaction exists in
  `src/transport/http.ts:605 [V]` for URL-embedded credentials, not needed
  for header-only auth but keep the discipline), or the fork-controlled
  event payload.

## 4. Test vectors (port to `tests-v3/fork-gate.test.ts`, node:test)

Constants shared by every vector **[V]** (T py:36–41): `LABEL =
"ai-review-fork"`, `BASE_SHA = "a"×40`, `NEW_SHA = "b"×40`, `SHORT_SHA =
"abc123"`, `REPO = "misospace/pr-reviewer-action"` (set
`GITHUB_REPOSITORY`); PR factory T py:87–110 builds a fork PR
(head id 2, base id 1, head `full_name` `hampsterx/...`) carrying hostile
body `$(rm -rf /) <!-- ... -->`. Stub seam: inject the read function
(Python monkeypatches `gate.gh_api` / `_get_forge`; in TS inject a
`fetchImpl`/read callback into `forkGateMain` — the port must accept a
fetch override exactly like `GitHubAdapterOptions.fetchImpl`). An
unstubbed endpoint must be a hard assertion failure, mirroring
`_unstubbed_gh_api` (T py:63–64). Output assertions read the
`GITHUB_OUTPUT` file (T py:133–147). "Endpoints called" assertions pin
exact endpoint strings.

### gate — workflow_run mode

| # | Test (T py line) | Input | Expected |
|---|---|---|---|
| T1 | same-repo PR denied (155–164) | event sha BASE_SHA; `commits/` → [PR 747]; `pulls/747` → PR with `head.repo.id == base.repo.id` (1) | exit 0; `proceed=false`, `pr_number=""` (reason is `REASON_NOT_FORK` via `saw_other_reason`) |
| T2 | fork without label denied (166–174) | same, PR has `labels=()` | exit 0; `proceed=false`; `reason=ai-review-fork-label-not-present` |
| T3 | fork with label authorized (177–186) | PR open+fork+labeled, sha BASE_SHA | exit 0; `proceed=true`, `pr_number=747`, `head_sha=BASE_SHA` |
| T4 | stale head skipped (189–197) | fetched PR sha = NEW_SHA ≠ triggering BASE_SHA | exit 0; `proceed=false`; `reason=pr-head-advanced-past-triggering-run` |
| T5 | label must come from API not event (200–207) | same as T2 | exit 0; `proceed=false` |
| T6 | closed PR denied (210–217) | PR `state="closed"` | exit 0; `proceed=false`; `reason=pr-not-open` |
| T7 | push run skipped (220–226) | `workflow_run.event="push"` | exit 0; `proceed=false`; **zero API calls** |
| T8 | cancelled CI skipped (229–233) | `conclusion="cancelled"` | exit 0; `proceed=false` |
| T9 | malformed head SHA denied (236–241) | `head_sha="abc123"` | exit 0; `proceed=false`; `reason=triggering-head-sha-missing-or-malformed` |
| T10 | single labeled PR picked from two (244–258) | `commits/` → [747 unlabeled, 748 labeled] | exit 0; `proceed=true`; `pr_number=748` |
| T11 | ambiguous labeled PRs denied (261–272) | both 747 and 748 labeled | exit 0; `proceed=false`; `reason=multiple-labeled-cross-repository-prs-for-head` |

### gate — labeled (`pull_request_target`) mode

| # | Test | Input | Expected |
|---|---|---|---|
| T12 | authorized (275–283) | event `action=labeled`, `label=ai-review-fork`, number 747; `pulls/747` → labeled fork PR | exit 0; `proceed=true`; `pr_number=747`; **exactly one call** `repos/{REPO}/pulls/747` |
| T13 | other label no-op (286–291) | event label `other` | exit 0; `proceed=false`; zero calls |
| T14 | event labeled, API unlabeled (294–301) | `pulls/747` → `labels=()` | exit 0; `proceed=false`; `reason=ai-review-fork-label-not-present` |
| T15 | missing PR number denied (304–311) | `event.pull_request={}` | exit 0; `proceed=false`; zero calls |

### gate — untrusted-data hygiene

| # | Test | Input | Expected |
|---|---|---|---|
| T16 | allow path emits nothing hostile (319–339) | PR title `` $(touch /tmp/pwned) `id` ${GITHUB_OUTPUT}\nmalicious ``, ref `main; rm -rf /` | exit 0; outputs **exactly** `{proceed:"true", reason:"", pr_number:"747", head_sha:BASE_SHA}` |
| T17 | deny path emits nothing hostile (342–356) | unlabeled PR with `title="$(pwn)"`, `head_ref="x&&y"` | outputs keys exactly the four; `pr_number=""`, `head_sha=""`; reason contains no `$`/`pwn` |
| T18 | no subprocess affordance (359–379) | structural | Node port: no `child_process` import in the gate module; reads go through the injected transport |

### gate — adversarial boundary tokens fed to validated fields (#252 style)

| # | Test | Input | Expected |
|---|---|---|---|
| T19 | NUL head SHA (401–407) | `head_sha = "\x00"×40` | exit 0; `reason=triggering-head-sha-missing-or-malformed`; **zero API calls** |
| T20 | shell-metachar head SHA (410–417) | `head_sha = "$(touch /tmp/pwned)"` padded to 40 chars | same as T19 |
| T21 | traversal head SHA (420–426) | `head_sha = "../"×13 + "x"` | same as T19 |
| T22 | valid SHA → exact endpoints (429–440) | normal allow path | calls exactly `["repos/{REPO}/commits/{BASE_SHA}/pulls", "repos/{REPO}/pulls/747"]` in that order |
| T23 | non-integer PR numbers rejected (443–453) | labeled event, number ∈ `"747; rm -rf /"`, `true`, `747.0`, `null`, `["747"]` | each: exit 0; `reason=pr-number-missing-or-malformed`; zero calls |
| T24 | valid number → exact endpoint (456–462) | labeled event, 747 | calls exactly `["repos/{REPO}/pulls/747"]` |
| T25 | hostile `GITHUB_REPOSITORY` (465–471) | each of `"../../etc/passwd"`, `"\x00/misospace/x"`, `""`, `"a/b/c"`, `"a b/c"` | resolver throws the GateError equivalent (in Node, a `fork-gate`-level error → exit 1); **no API call** |
| T26 | hostile `--expected-sha` rejected (474–479) | each of NUL×40, `"$(" + ";&|`'\"$ {}"×4 + "$"`, traversal×13+x, `abc123` | GateError equivalent: `--expected-sha must be 40-hex commit SHA`; exit 1; no API call |
| T27 | non-integer `--pr-number` rejected before API (482–493) | `verify --pr-number "747; rm -rf /" --expected-sha BASE_SHA` | rejected before any read; nonzero exit (§2 V0c note) |
| T28 | valid verify args → exact endpoint (496–504) | `verify --pr-number 747 --expected-sha BASE_SHA`, PR matching | exit 0; calls exactly `["repos/{REPO}/pulls/747"]` |

### verify subcommand

| # | Test | Input | Expected |
|---|---|---|---|
| T29 | current head passes (517–520) | PR matching BASE_SHA | exit 0 |
| T30 | superseded head (523–526) | PR sha NEW_SHA | exit 3; stderr contains `PR head advanced past reviewed commit` |
| T31 | label removed (529–533) | PR `labels=()` | exit 3; stderr contains `label is no longer present` |
| T32 | closed PR (536–539) | `state="closed"` | exit 3; stderr contains `PR is no longer open` |
| T33 | fetch failure (542–548) | read throws | exit 2; stderr contains `could not re-fetch the PR` |
| T34 | malformed expected-sha CLI (551–555) | `abc123` | GateError → exit 1 (no API call) |
| T35 | malformed current sha (558–561) | PR sha `abc123` | exit 2; stderr contains `current head SHA unusable` |

### fail-closed error handling

| # | Test | Input | Expected |
|---|---|---|---|
| T36 | unreadable event payload (569–571) | missing file | GateError propagates → `cli` prints `ERROR: cannot read event payload: …`, exit 1 |
| T37 | API failure fails visibly (574–585) | `commits/` read throws | GateError propagates → exit 1 (never a silent deny-or-allow) |

### Python-transport regressions (no direct port; keep intent)

| # | Test | Python purpose | Node equivalent |
|---|---|---|---|
| T38 | gate subprocess reaches forge (692–751) | `#1039`: sys.path bootstrap; loopback stub; asserts exactly one request path `/repos/{REPO}/pulls/747`, exit 0, outputs `proceed=true`/`pr_number=747`/`head_sha=BASE_SHA` | the bundle dispatch test: `node dist/index.js fork-gate gate` resolves (unknown-command fallback in `src/index.ts:164–167` must not catch `fork-gate`); loopback HTTP test with `GITHUB_API_URL=http://127.0.0.1:<port>` (loopback HTTP must be permitted by the URL validator) asserting the request path, `Accept` header, and an **absent/empty** `Authorization` header when no token env is set |
| T39 | verify subprocess reaches forge (754–791) | same for `verify`, exit 0 | same loopback variant for `verify`; assert exactly `/repos/{REPO}/pulls/747` |

## 5. Smallest TypeScript shape

### Existing modules to reuse (by exported name) [V unless marked]

| Export | Module | Role in the port |
|---|---|---|
| `requestJson(url, opts): Promise<{status, data}>` (and `requestText`, `RequestOptions`, `FetchLike`, `PlatformRequestError`) | `src/platform/http.ts` (lines 3/5/55/112/259) | The one HTTP seam: `redirect: "manual"` (3xx → `Redirect blocked` error), Authorization bound to a single origin, `token` is a pre-formatted header value. Pass `token: \`Bearer ${t}\`` only when a token env is set |
| `repoScopedUrl(apiBase, repo, staticTail, dynamicTail): string \| null` and `parseRepoRef` | `src/platform/repo-ref.ts` (lines 32/115) | Build both endpoints fail-closed: `repoScopedUrl(base, repo, "/pulls/", String(n))` and `repoScopedUrl(base, repo, "/commits/", \`${sha}/pulls\`)`. A `null` result is a GateError-equivalent refusal (mirrors `GitHubAdapter.repoUrl`, used the same way at `github.ts:229/471`) |
| `GITHUB_API_BASE`, `parsePlatformBaseUrl` | `src/platform/urls.ts` (re-exported at `src/platform/index.ts:51`) | Resolve `GITHUB_API_URL` with validation before any credential is attached. Confirm its cleartext rule matches the Python rule "non-loopback HTTP refused" (forge py:149–151) and add the loopback allowance the T38/T39-style tests need **[I]** |
| `exitAfterFlush` | `src/gates/workloads.ts` (imported by `src/index.ts:9`) | Exit convention shared with every other subcommand |
| `assertSupportedNode` | `src/runtime/node-version.ts` | Called first in the dispatch branch, like `engine`/`worker`/`controller` |
| `nextLink` | `src/platform/github.ts:61` | Not needed — Python never paginates either endpoint; do not add pagination |

**Do NOT reuse:**

- `SHA_RE` from `src/platform/repo-ref.ts` — it is `/^(?!\.+$)[A-Za-z0-9._-]+$/`
  (a ref-name pattern, `repo-ref.ts:21`), far looser than the gate's
  `/^[0-9a-f]{40}$/` (py:76). Define a local `GATE_SHA_RE` in the new file.
- `GitHubAdapter` (`src/platform/github.ts:92`) — its options require a
  `prNumber` and it exposes no `commits/{sha}/pulls` method; the gate needs
  two raw repo-scoped reads, which the reuse table covers directly.
- `forgejoTokenFromEnv` / `bindForgejoToken` (`src/platform/forgejo-auth.ts`)
  — irrelevant: the Python gate's `default_forge()` speaks the GitHub wire
  only; keep GitHub-only parity **[V for the exports; the GitHub-only
  default is per forge py:57–65]**.

### New file

`src/gates/fork-gate.ts`, exporting one entry point plus the pure core:

```ts
export interface ForkGateDeps { fetchImpl?: FetchLike }

/** argv is process.argv.slice(2) after "fork-gate". Returns the process
 * exit code; throws ForkGateError (printed as `ERROR: <msg>`, exit 1). */
export async function forkGateMain(
  argv: string[],
  env: NodeJS.ProcessEnv,
  deps?: ForkGateDeps,
): Promise<number>
```

Internals that mirror the Python structure one-for-one (names are yours;
the seams matter): a hand-rolled argv parser (no framework; every field
validated before the first network call — §2 G0/V0), `decide(pr, label,
expectedHeadSha)` returning the §2 record, `crossRepository(pr)`,
`hasLabel`, the static reason constants, and output writing that appends
the four lines to `env.GITHUB_OUTPUT` when set (fs appendFileSync) and
always prints them. Tests inject `deps.fetchImpl` (same seam as
`GitHubAdapterOptions.fetchImpl`) instead of monkeypatching. Env reads:
`GITHUB_REPOSITORY`, `GITHUB_EVENT_PATH`, `GITHUB_OUTPUT`,
`GITHUB_API_URL`, and the token with `GITHUB_TOKEN` taking precedence over
`GH_TOKEN` (forge py:65).

### Dispatch addition in `src/index.ts` [V for the chain shape, lines 100–107/164–167]

Add a branch **before** the unknown-command fallback, copying the `engine`
branch pattern:

```ts
} else if (firstArg === "fork-gate") {
  assertSupportedNode(process.versions.node);
  forkGateMain(argv.slice(1), process.env)
    .then((code) => exitAfterFlush(code))
    .catch((error: unknown) => {
      process.stderr.write(`ERROR: ${error instanceof Error ? error.message : "unknown error"}\n`);
      exitAfterFlush(1);
    });
}
```

The `PR_REVIEWER_GATE_CHILD` recursion guard (index.ts:60–64) already
refuses every named command inside a gate child except the CI gate
submode — no change needed there. The module is bundled into the single
`dist/index.js` by the existing build; no new entry file.

### Precise workflow reorder (`.github/workflows/ai-pr-review-fork.yaml`)

Requirement: the bundle the gate runs from must be built from the trusted
base-repo checkout with locked deps **before** the gate decision, and no
artifact may cross jobs (workflow header invariant: nothing downloaded).
So build inside each privileged job from its own `github.sha` checkout —
no new job, no artifact upload/download.

Job `gate` — step order becomes:

1. `Checkout trusted base-repository code` (unchanged: `ref: github.sha`,
   `persist-credentials: false`).
2. **`Set up Node 26`** — new here; same pinned action as the review job
   (`actions/setup-node@8fccf151… # v7.2.0`, `node-version: 26`).
3. **`Build action bundle`** — new here: `npm ci --no-audit --no-fund
   --ignore-scripts` then `npm run build`. Locked deps via `npm ci`
   (package-lock), scripts disabled. Optional: same
   `PR_REVIEWER_BUILD_STAMP`/`PR_REVIEWER_BUILD_SHA` env as the review
   job's build step.
4. `Decide fork review authorized` — replace
   `python3 scripts/fork_review_gate.py gate --event-file "${GITHUB_EVENT_PATH}"`
   with `node dist/index.js fork-gate gate --event-file "${GITHUB_EVENT_PATH}"`;
   keep `env: GH_TOKEN: ${{ github.token }}`, the step `id: gate`, the job
   `if:` filter, job outputs, and permissions exactly as-is.
5. Raise the gate job's `timeout-minutes: 5` — an npm ci + bundle build
   does not fit in 5 minutes **[I: sizing]**.

Job `review` — reorder existing steps so the bundle exists before the
verify call; step order becomes:

1. `Checkout trusted base-repository code`
2. `Require pinned fork model configuration`
3. `Set up Node 26` ← moved up from position 5
4. `Build action bundle` ← moved up from position 6
5. `Generate bot token`
6. `Re-verify PR head before model work` — replace
   `python3 scripts/fork_review_gate.py verify --pr-number … --expected-sha …`
   with `node dist/index.js fork-gate verify --pr-number "$GATE_PR_NUMBER" --expected-sha "$GATE_HEAD_SHA"`;
   keep `env: GH_TOKEN: ${{ steps.app-token.outputs.token }}` and the two
   `GATE_*` envs.
7. `Review fork PR through the trusted reviewer` (`uses: ./`, unchanged)

Consequential test updates (not source, but the port breaks them) **[V
that they assert the strings]**: `tests/test_fork_review_workflow.py:410`
asserts `"fork_review_gate.py verify"` and `:452` asserts
`"scripts/fork_review_gate.py gate"` appear in the workflow text — retarget
both to `fork-gate verify` / `dist/index.js fork-gate gate`. The Python
gate suite (`tests/test_fork_review_gate.py`) retires to the Node port's
vectors (§4); keep the Python script + tests until the workflow cutover
lands, then delete in the same PR.

Verification for the port itself: `npm run typecheck`, the new
`node --test tests-v3/fork-gate.test.ts`, and the updated workflow-structural
Python gate — no live infrastructure, no network in unit tests (loopback
stubs only, mirroring T38/T39).
