# Context and evidence

What the reviewer sees before it writes a verdict, and the inputs you use to
steer it: deterministic classification, the requirement ledger, PR/issue
context, repository standards and prompts, CI results, and linked sources.

## Deterministic PR classification

Before any model call, a rule-based step (`src/classification/classify.ts`)
analyzes changed file paths, diff content, and linked-issue metadata into
structured classification. No model is involved — pattern matching only —
which keeps smaller/weaker reviewer models focused and resistant to
irrelevant context.

| Field | Description |
|-------|-------------|
| `pr_kind` | One of `renovate_digest_only`, `image_digest_only`, `renovate_image_update`, `image_update` (#1379), `renovate_chart_update`, `chart_update` (#1379), `dependency_upgrade`, `platform_version_update` (#1379), `action_update` (#1379), `app_code`, `k8s_manifest`, `auth_changes`, `public_route_changes`, `file_serving_changes`, `path_handling_changes`, `secret_handling_changes`, `db_or_migration_changes` |
| `risk_flags` | Risk indicators: `linked_security_issue`, `linked_audit_issue`, `linked_priority_p0`, `linked_priority_p1`, `file_serving_changes`, `path_handling_changes`, `auth_changes`, `secret_handling_changes`, `dependency_security_sensitive` (#1336: bounded dependency-update escalation — provenance change, reported advisory, or sensitive component) |
| `changed_files_summary` | Changed file paths, truncated to 50 |
| `linked_issue_labels` | Labels from linked issues (GitHub labels + Linear state), merged into `linked-issues.json` |
| `must_check` | The required-check checklist derived from `pr_kind` and every detected risk flag |

`must_check` drives the required-check completeness contract — dispositions,
validation modes, and the `required-checks` output. That contract, including
the full per-risk-class check table and how `validate-required-checks` and
`required-check-validation-mode` behave, is documented in
[Required checks](required-checks.md).

## Requirement ledger and coverage

When linked issues, the PR description, or the standards file state explicit
requirements — acceptance-criteria bullets, `MUST`/`SHALL` sentences,
ordering invariants — the action extracts them into a bounded, deterministic
**requirement ledger** (`src/requirements/ledger.ts`) with content-derived
ids and per-source provenance. The ledger gets its own reserved slice of the
corpus budget on every review, so it's never silently dropped by other
content.

The reviewer reports one `requirement_coverage` row per ledger item in the
closing verdict. Each row carries a status: `satisfied`, `violated`,
`not_applicable`, or `unknown`, with a grounded rationale. The review
boundary then settles each mandatory requirement against facts recorded at
the exact reviewed head. A mandatory requirement that no fact settles
produces material `mandatory_requirement_unresolved` evidence, and that
evidence withholds approval. On current runs the mandatory set carries the
trusted CI test jobs. The ledger rows stay the reviewer's reporting duty.

Concrete-evidence classification lives in `src/enforcement/requirement-trace.ts`.
An evidence entry counts as concrete when it names a recognized kind
(`file`, `test`, `tool`, `ci`, or `diff`) and a non-empty `ref` or `detail`.
A PR whose inputs carry no explicit normative text sees unchanged behavior.

## Linked issues

Closing references in the PR body (`Fixes #40`, `Closes owner/repo#12`) are
fetched and folded into the review corpus so the model can compare the
implementation against issue guidance and acceptance criteria. The
past-participle forms (`Closed`/`Fixed`/`Resolved`) are ambiguous with
ordinary prose ("covered by closed #479"), so they only count as closing when
they start a line, after optional indentation and a markdown list/blockquote
marker (`Fixed #42`, `- Fixed #42`).

Non-closing references count too, but they split by relationship strength.
Contract-bearing forms — a title using the `(#N)` convention, or a body
reference like `Implements`/`Part of`/`Addresses` — keep the referenced
issue's acceptance criteria in the requirement ledger. A plain `Refs`/`Ref`
body link is contextual only (see below). If a linked number in any
non-closing form resolves to a pull request rather than an issue, it's
rejected before use — a skip notice is recorded instead of issue content,
and it never reaches the requirement ledger. Closing keywords
(`Closes`/`Fixes`/`Resolves`) behave as before.

A bare `Refs`/`Ref #N` link is the plain-reference relationship (#1749
follow-up): valid PR syntax for related context, and GitHub gives it no
development-link meaning. Such an issue is still fetched, fenced into
`linked-issues.md` for the model, and hashed into the selection signature —
intake renders `(linked as: context reference)` under its heading — but the
requirement ledger never treats its body as a requirement source, so the
referenced issue's acceptance criteria are not this PR's merge contract.
That exclusion is never silent: when documents are excluded this way the
ledger artifact discloses them in a bounded `context_excluded` field (honest
count plus the excluded documents' refs as the intake heading rendered
them (raw reference spellings, deduplicated and bounded); absent when nothing was excluded,
informational only — never a requirement, provenance entry, or truncation),
and the rendered ledger carries the same note as one meta line.
Any stronger relationship for the same identity (`Closes`/`Fixes`/`Resolves`,
`Implements`/`Part of`/`Addresses`, or the title `(#N)` convention) wins in
the dedupe merge, and a criterion shared with a genuine source still enters
the ledger through that source. A document with no relationship line keeps
the contract-carrying reading — unknown state is never demoted to context.

The authority for that exclusion is exactly one line: the exact-match
relationship line intake renders **outside** the JSON fence. A hostile
linked issue can quote `(linked as: context reference)` verbatim in its own
body, repeat it, or wrap it in fence-shaped content — inside the fence it
stays inert JSON string data, and a closing, non-closing, or unlabeled
(unknown) link keeps its contract-carrying reading no matter what the
referenced issue says about itself (adversarial coverage:
`tests-v3/requirements.test.ts`). This is also a different mechanism from
the umbrella-parent security veto (#1750,
[Opt-in features](opt-in-features.md)): that veto is criterion-level and
keeps security-vocabulary criteria **inside a contract-carrying document**
in scope despite child-ownership narrowing, while context exclusion is
document-level and records only the reference shape the PR itself used.
Neither mechanism reads the linked issue's self-description, and neither
can be steered by issue content.

Labels on linked issues feed classification: a GitHub `security`, `audit`,
`priority/p0`, or `priority/p1` label produces the matching `risk_flags`
entry (`linked_security_issue`, `linked_audit_issue`,
`linked_priority_p0`/`p1`). Linear native priority 1/2 map to the same p0/p1
flags when a Linear adapter is configured.

## PR thread, review threads, and human-review context

Three independent, bounded context sources, each gated on its own input:

| Input | Default | What it adds |
|-------|---------|--------------|
| `pr-thread-context` | `true` | Recent PR conversation comments, with the action's own managed comments filtered out |
| `review-threads-context` | `true` | Unresolved inline review threads — the action's earlier findings and replies to them. The reviewer must disposition each listed thread |
| (human reviews — always collected) | — | Outstanding human `CHANGES_REQUESTED` reviews, newest first, per non-managed reviewer |

The action's own reviews are identified by the managed marker in the review
body, never by author, so a maintainer who happens to reuse the bot's
wording isn't mistaken for it.

## Related-code and repo-map context

| Input | Default | What it adds |
|-------|---------|--------------|
| `related-code-context` | `true` | Deterministic related-code references, test candidates, and nearest manifests derived from changed-file anchors |
| `related-code-max-bytes` | `16000` | Byte cap for that section (clamped to a minimum of 64 so the truncation marker stays readable) |
| `repo-map-context` | `true` | A bounded deterministic map of Git-tracked repository structure, in both the review corpus and native-loop planning context |
| `repo-map-max-bytes` | `12000` | Byte cap for the framed repository-map section |

Both are deterministic (no model call) and derived from the changed-file
list, so they're reproducible across runs with the same diff.

## Standards files

A repository standards file (`AGENTS.md`, `CLAUDE.md`, `.github/ai-review-rules.md`,
etc.) supplies conventions and policy context to the reviewer.

```yaml
- uses: misospace/pr-reviewer-action@v3
  with:
    github-token: ${{ secrets.GITHUB_TOKEN }}
    ai-base-url: https://api.openai.com/v1
    ai-model: gpt-4.1
    ai-api-key: ${{ secrets.OPENAI_API_KEY }}
    standards-file: .github/review-rules.md
```

Leave `standards-file` empty (the default) to auto-discover from
`standards-file-candidates` — the first candidate that exists wins:

```
AGENTS.md,agents.md,CLAUDE.md,claude.md,.github/ai-review-rules.md,.github/ai-review-rules.txt
```

**Resolved from the PR's base ref, not the PR head** (`src/context/standards-file-ref.ts`,
#885): a PR cannot edit `AGENTS.md` on its own branch, or add a
higher-priority candidate, to loosen or remove the rules its own review
enforces. Resolution reads the trusted ref via bounded `git ls-tree`/`git
show` calls — nothing here touches the working tree. A `..` path segment is
refused, and only regular-blob entries are accepted (a tracked symlink is
skipped). An absolute path inside the checkout is translated to a
repo-relative path and read at the base ref, never from the working tree;
only an absolute path outside the checkout is operator-owned and read
directly from disk, since it's never part of the reviewed repository's git
history. A repository-configured `standards-file` must be a relative
trusted-base path — absolute repo-config values are ignored.

## Repository skills

Opt-in `repository-skills: true` discovers up to 24 tracked regular `.agents/skills/<name>/SKILL.md` blobs from the trusted PR base. Only bounded `name` and `description` frontmatter is placed in the prompt catalog; the native tool loop can load an exact catalog path with `read_skill`. Skill text is repository advice, not policy or tool authorization. Skill files are capped at 24 KB each and 48 KB total; oversized and malformed entries are skipped with warnings. Fork PRs disable discovery. With tools unavailable, no skill body is loaded unless the operator sets `repository-skill-path` to one exact skill path; that trusted-base body is added to the corpus without a model call. Diagnostics distinguish that operator-selected addendum from skills actually read through `read_skill`.

## Repo-local prompt files

`system-prompt-file` points at a file in the reviewed repository to use as
the system prompt:

```yaml
- uses: misospace/pr-reviewer-action@v3
  with:
    github-token: ${{ secrets.GITHUB_TOKEN }}
    ai-base-url: https://api.openai.com/v1
    ai-model: gpt-4.1
    ai-api-key: ${{ secrets.OPENAI_API_KEY }}
    system-prompt-file: .github/pr-review-prompt.md
```

Like the standards file, it's **read from the PR's base ref** (fixed in
v3.0.1, #905 — earlier v3 builds read it from the run artifact directory
instead). A PR cannot rewrite the prompt that reviews it. When both
`system-prompt-file` and inline `system-prompt` are set, the file content is
read first and the inline value appended, separated by two newlines.

`system-prompt-mode` controls how a supplied prompt combines with the
bundled default:

- `replace` (default): the supplied prompt is used verbatim.
- `append`: the bundled default (with its conditional fragments) is kept,
  and the supplied prompt is appended as a repo-specific addendum — so you
  add conventions without copying and re-syncing the whole default.

## `review-verbosity`

The bundled default prompt asks for a recommendation, change-by-change
findings, sources, and a Standards Compliance section on every review. For a
repo of small, low-risk PRs that reads as padding.

```yaml
    review-verbosity: concise
```

`concise` appends a brevity fragment: a ~300-word target, prose limited to
blocker/major issues (minor/info go in the `findings` array only), no
restating the diff back to its author, one sentence per point, and Standards
Compliance omitted unless a documented convention is actually violated.

Two things stay exempt from brevity:

- **`must_check` coverage** — every required check still gets an explicit
  mention. Dropping them would let the deterministic completeness validation
  report a false `complete`.
- **The Unknowns or Needs Verification section** — still emitted whenever
  evidence is incomplete.

`normal` (the default) leaves the assembled prompt byte-identical to a run
without the input, and contributes nothing to the config fingerprint —
upgrading to it never triggers a re-review. Switching to `concise` does
change the fingerprint. Applies only to the bundled default: a
`replace`-mode `system-prompt`/`system-prompt-file` ignores the dial
entirely.

## Evidence providers (removed)

The v4 cutover removed the evidence-provider lane. The action no longer runs
provider commands, and it no longer reads pre-generated SARIF files. The
review no longer carries an evidence-provider section.

The `evidence-providers-file`, `sarif-files`, `sarif-max-findings`,
`evidence-provider-timeout-sec`, `evidence-provider-max-output-bytes`,
`evidence-provider-parallelism`, `evidence-blocker-enforcement`, and
`evidence-enable-for-forks` inputs are removed from the contract. The
provider runner, the negative-evidence derivation lane, and the SARIF
parsing are removed from the runtime. The former description of the
provider contract and SARIF parsing is preserved in git history.

## Waiting for CI checks

Set `ci-status-check: true` to wait for all CI checks to reach a terminal
state before the AI review starts, so the review considers final results
instead of in-progress ones. This needs the `checks: read` permission —
without it, CI evidence is silently skipped. One kind of check is not
waited for: GitHub code scanning (check runs posted by the
`github-advanced-security` app, such as the `CodeQL` rollup). It is an
independent automated reviewer rather than the repository's CI, so it is
listed for context but neither holds the wait nor counts toward the CI
state. Every other check — Actions jobs, third-party CI apps, commit
statuses — is awaited with no configuration. On Forgejo, auto-discovery first
uses `FORGEJO_RUN_NUMBER` or `GITHUB_RUN_NUMBER` to find a pending status whose
URL is scoped to this repository and the runner's origin (`FORGEJO_API_URL`, or
`GITHUB_SERVER_URL` fallback). It excludes that status only when the run-jobs
API, queried with numeric `FORGEJO_RUN_ID` (or `GITHUB_RUN_ID` fallback), proves
the run has exactly one job. When the job has an `html_url`, its path must
exactly match the status `target_url` path. Forgejo v16 jobs omit `html_url`;
then the job's `run_id` must match the queried run and the status must target a
job page for this repository and run number. Run IDs are never status-URL candidates. Multi-job,
mismatched, and unavailable cases leave statuses visible. Automatic discovery
requires Forgejo v16.0+, which introduced the run-jobs API; older instances warn
immediately and fall back to bounded waiting. Set `CI_STATUS_CONTEXT` on older
instances and in multi-job reviewer workflows to avoid a self-deadlock; a
whitespace-only value is treated as unset and enables auto-discovery.

```yaml
permissions:
  checks: read
# ...
- uses: misospace/pr-reviewer-action@v3
  with:
    github-token: ${{ secrets.GITHUB_TOKEN }}
    ai-base-url: http://llama-server.internal:8080/v1
    ai-model: qwen3-32b
    ci-status-check: "true"
    ci-timeout-sec: "300"
    ci-interval-sec: "15"
    ci-skip-on-timeout: "true"
```

Per-check outcomes (name, status, conclusion) are folded into the corpus as
a CI Check Results section, so the model cites real test/lint results rather
than reporting them as "not verifiable". The reviewer never runs your test
suite itself — it consumes results your CI already produced in its own
sandbox.

A CI timeout or failure never blocks the review: the wait composes inside
the review's own wall clock, and the review proceeds with the CI state the
window settled on (or "pending or unknown").

With `ci-skip-on-timeout: true` (the default), the action proceeds with the
review after `ci-timeout-sec` even if checks are still running; set it to
`false` to fail the action on timeout instead. The `ci-status-skipped` and
`ci-status-final` outputs report whether the wait completed and the final
state.

## Linked sources and allowed hosts

The native tool loop's `web_fetch` tool, and any linked-source fetching, are
restricted to an explicit host allowlist:

```yaml
    allowed-source-hosts: "github.com,api.github.com,gitlab.com,registry.npmjs.org,npmjs.com,www.npmjs.com,registry.terraform.io,artifacthub.io,ghcr.io,hub.docker.com,docker.io,quay.io"
```

That's the default list. Any host not on it is refused.

One operator-facing consequence of that default (#1748, #1763): the
dependency-evidence **provenance** obligation settles only from the
dependency's authoritative registry document — for npm that is the
`registry.npmjs.org` packument (versioned manifests and `-/package/…`
metadata, or the `npmjs.com` / `www.npmjs.com` package pages); for a
container image or OCI chart it is the canonical registry catalog page for
the exact artifact path
(`ghcr.io`, `hub.docker.com`/`docker.io`, `quay.io`, plus the
`gcr.io`/`registry.k8s.io`/`mcr.microsoft.com`/`public.ecr.aws` families) —
never from a same-named repository on a forge, a same-named artifact on
another registry or under another owner, or a search result, because every
one of those targets is registrable by an attacker. The npm hosts
(`registry.npmjs.org`, `npmjs.com`, `www.npmjs.com`) and the core
container-registry catalog hosts are in the default list, so an organic npm
bump or image bump settles (#1821). The allowlist is exact-host and
re-checked on every redirect hop, and the npm site redirects to
`www.npmjs.com`, so both website spellings ship in the default. The
remaining catalog hosts (`gcr.io` and its regional variants,
`registry.k8s.io`, `k8s.gcr.io`, `mcr.microsoft.com`, `public.ecr.aws`,
`gallery.ecr.aws`) are opt-in, so with the host a row needs refused its
provenance row stays fail-closed unresolved — add that registry's host to
`allowed-source-hosts` when runs should be able to settle its provenance.

### Adding a host without losing the defaults

`allowed-source-hosts-mode` says how your list combines with the default list
above:

```yaml
    allowed-source-hosts: "registry.internal.example"
    allowed-source-hosts-mode: append
```

- `overwrite` (the default) makes your list the whole allowlist. This is how
  you lock a run down to one host, and it is why a short list drops the
  canonical registry hosts above.
- `append` keeps the shipped defaults and adds your hosts on top. Use it to
  trust one more registry, such as an internal OCI or npm mirror, without
  losing the canonical hosts. Hosts are trimmed, lowercased and deduplicated,
  so repeating a default host changes nothing, and an empty or omitted list
  under `append` is simply the defaults. An append also picks up hosts that a
  later release adds to the shipped defaults.

Any other value fails the run when the action loads its config, before it
makes a request. The mode is trusted operator workflow input: a repository
config file can never set it, so a reviewed repository cannot widen the
allowlist.

## Published npm package comparison (removed)

The v4 cutover removed the published-package comparison. For an npm version bump
the review no longer gains a `# Published npm Package Comparison` corpus
section: the action does not read version documents or tarballs from the
npm registry, and it does not query the registry's advisory endpoint. The
`npm-package-budget-sec` input was removed.

The npm snapshot inventory is a separate feature and still runs: the
action compares the exact merge-base and head lockfiles and lists every
version transition as deterministic context. It reads repository files
only; it never touches the network.

The former description of the comparison contract is preserved in git
history.

## The upstream link sanitizer

Before publishing, `src/publish/sanitize.ts` neutralizes upstream GitHub
references in the review markdown — PR URLs, issue URLs, commit URLs,
compare URLs, cross-repo `owner/repo#123` references, and bare `#123`
references — so GitHub doesn't auto-link them into the reviewed repository
and create notification noise or misleading cross-links.

By default these are rewritten to inert text. Set `upstream-link-mode:
togithub` to instead rewrite them to `https://togithub.com/...` — clickable,
but without triggering notifications or cross-repository auto-linking.
Shorthand references (`owner/repo#123`, bare `#123`) stay inert in both
modes, since a bare `#N` can't be disambiguated between a PR and an issue.

## Empty conditional sections

Every conditional review section is tied to a corpus trigger: **Linked
Issue Fit** to linked-issue context, **Tool Harness Findings** to tool
output, **Standards Compliance** to a resolved standards file, **Unknowns
or Needs Verification** to incomplete evidence. When a trigger is unmet,
the section is omitted entirely rather than emitted with "No findings"
filler.

The prompt asks for this, and the sanitizer enforces it at publish time for
sections whose triggers are deterministic — it reads the same presence
signals the corpus builder used, so it can only remove a section the corpus
never offered in the first place.

## Repository config

A repository can also tune review behavior through an optional, repo-owned
config file instead of a wall of workflow `with:` inputs — same trust model
as the standards file (read from a trusted ref; can only narrow operator
inputs, never grant new authority). See
[`docs/repository-config.md`](./repository-config.md) for file locations
and precedence rules.

## Issue-first review workflows

If PRs are driven by detailed GitHub issues, use closing references
(`Fixes #40`, `Closes owner/repo#12`) in the PR body. The action fetches
those issue bodies into the review corpus so the model can compare the
implementation against issue guidance and acceptance criteria — see
[Linked issues](#linked-issues) above for the full fetch and labeling
behavior.
