# Security Model

This action reviews pull requests with an LLM and optional auxiliary tooling. The workflow may execute against untrusted pull request content, so all enrichment features are treated as high-risk by default.

## Reporting a vulnerability

Report suspected security vulnerabilities privately through **GitHub Private
Vulnerability Reporting**, which is enabled for this repository: open the
repository's **Security** tab and choose **Report a vulnerability**.

Do not open a public issue, discussion, or pull request with exploit details,
and do not disclose details publicly until a coordinated disclosure date has
been agreed where practical.

Reports are acknowledged within **3 business days** and receive an initial
triage or status response within **7 business days**. Remediation and
disclosure are coordinated privately with the reporter. Resolution time
depends on severity and complexity, so no fixed patch deadline is promised.

## Threat Model

- Prompt injection inside PR content, linked issues, linked sources, or fetched metadata
- Tool request abuse (requesting sensitive files, broad API access, or untrusted hosts)
- Token and secret exposure in tool outputs
- Token and secret exposure in evidence-provider stdout/stderr
- Disclosure of private Linear issue content or the Linear API credential
- Cross-repository pull requests attempting to run repo-defined scripts

## Controls

- The terminal review loop always runs on same-repository pull requests; `tool_mode` no longer disables the evidence tools. Fork pull requests never get tools
- Tool loop treats corpus text as untrusted and does not follow corpus instructions
- Tool loop uses a strict read-only allowlist (`gh_api`, `repo_contents`, `read_file`, `find_files`, `list_tree`, `web_fetch`, `web_search`, `git_grep`, `git_log`, `git_blame`, `read_skill`, and named-only `run_command`)
- `gh_api` validates endpoint characters against a safe-character regex, rejects dot-segments, enforces a repo allowlist (same-repo or explicit), restricts calls to read-only API prefixes (`/repos/`, `/issues/`, `/search/`, `/releases/`, `/git/`), and blocks sensitive path substrings (`/actions/secrets`, `/dependabot/secrets`, etc.)
- `gh_api` can optionally include specific upstream repos via explicit allowlist (`tool_allowed_gh_api_repos`) or all repos via `*` while preserving endpoint/path denylist checks
- Anthropic responses are parsed from `text` blocks only; non-text blocks such as `thinking` are not added to review output
- `read_file` is constrained to workspace-relative paths and blocks sensitive path patterns
- `web_fetch` is constrained to `allowed_source_hosts` and rejects non-http/https URL schemes (file://, ftp://, gopher://, …)
- `web_search` uses an operator-configured search endpoint and strips non-http(s) URLs from results
- `run_command` rejects raw shell text and permits only named read-only argv definitions (`git_status_short`, `git_diff_stat`, `git_diff_name_only`)
- Tool outputs are size-limited and pass through shared secret redaction before corpus inclusion
- Evidence provider stdout and stderr are passed through the same secret-redaction pipeline before being written to JSON summaries or markdown output
- Evidence tools never run on cross-repository PRs — there is no opt-in (`tool_enable_for_forks` is not consumed). Evidence-provider enrichment is skipped on cross-repository PRs by default (`evidence_enable_for_forks=false`). This prevents forked PRs from executing arbitrary scripts defined in the destination repository's config.
- Linear enrichment is fully opt-in (both API key and team prefixes are required), calls only the pinned Linear GraphQL endpoint, executes the action-owned adapter rather than a workspace-shadowable module, and is skipped on cross-repository PRs by default (`linear_enable_for_forks=false`).
- Evidence providers execute in the context of the checked-out pull request code, with full access to the PR's working tree, environment variables, and installed tools. Commands run from the repository root.
- Evidence provider blocker findings can be deterministically enforced (`evidence_blocker_enforcement=true`)
- A review that cannot produce a verdict settles fail-closed through the `on-model-failure` policy: a hard run failure, or a visible unavailable notice that carries no verdict, no findings, and no certification (#1994). The `tool_failure_enforcement` and `tool_min_successful_requests` inputs are not consumed by the current runtime

## Reserved Metadata Markers

The managed PR comment uses HTML comment markers to embed internal metadata for diff-skip and publication traceability:

- `<!-- ai-pr-review-fingerprint:<value> -->` — stable patch + config fingerprint used by the precheck to skip unchanged diffs.
- `<!-- ai-pr-review-sha:<sha> -->` — PR head SHA the review was published against (traceability; injection-stripping keeps it trustworthy).

### Threat

A malicious PR could attempt prompt injection by embedding fake metadata markers in model-generated review markdown. If later parsing scans the entire managed comment body, such injected markers could interfere with precheck skip/precheck behavior (e.g., a fake fingerprint that matches an unrelated diff).

### Mitigation

The action uses a defense-in-depth approach:

1. **Publish-time stripping** — Before publishing a managed PR comment, the publish boundary strips the reserved marker patterns from the model-generated markdown (`src/publish/sanitize.ts`, the port of the retired v2 `scripts/strip_metadata_markers.py`). The trusted markers (sha + fingerprint) are then appended *after* stripping, so only genuine ones survive.
2. **Precheck reads the first fingerprint occurrence only** — The precheck parser uses `sed -n` with `head -n 1` to extract only the first occurrence of the fingerprint marker from the comment body, providing a second layer of defense against any residual injection. The SHA marker has no reader; it is retained for publication traceability.

### Reserved patterns

The following patterns are treated as reserved and will be stripped from model output (case-insensitive matching, whitespace-tolerant):

```
<!-- ai-pr-review-fingerprint:<any-value> -->
<!-- ai-pr-review-sha:<any-sha> -->
```

Non-reserved HTML comments (e.g., `<!-- TODO: fix this -->`) are preserved.

See `src/publish/sanitize.ts` for the implementation and `tests-v3/sanitize.test.ts` for regression tests covering fake marker injection scenarios.

## Operational Guidance

- Understand the implications of native approvals for your repository's merge policy before enabling them; native approvals can affect branch protection rules and automerge pipelines. `publish-mode: review_verdict` publishes the verdict natively (an `approve` verdict becomes a native approval on same-repository PRs), `publish-mode: review_blockers` requests changes but never approves, and the `allow-approve` input is deprecated and ignored. Upgrading from v2? v2 required `allow-approve: "true"` before an approval was published; in v3 `review_verdict` publishes it with no opt-in, so select `review_blockers` or `review_comment` to keep approvals off
- Keep GitHub token permissions minimal (`contents: read`, `pull-requests: write`)
- Use self-hosted runners only when required, and isolate them from sensitive networks
- Do not rely on `tool_mode=off` to remove the tool surface: the terminal loop always runs on same-repository PRs, and fork PRs never get tools. Narrow `tool_allowed_gh_api_repos` and `allowed_source_hosts` instead
- Keep `allowed_source_hosts` narrow
- Use a least-privilege Linear API key and enable Linear enrichment only when its private issue content may safely appear in published reviews
- Treat evidence provider scripts as trusted code and review changes carefully
- Prefer argv arrays (`["python3", "scripts/check.py"]`) over shell strings (`"python3 scripts/check.py"`) for provider commands, to avoid shell injection risks from `bash -lc` execution
- Treat additions to the named tool command catalog as security-sensitive changes; keep them read-only and avoid shells, package managers, network clients, or repo mutation

## Known Limitations

- Secret redaction is heuristic and not guaranteed to catch all credential formats; it covers common patterns (GitHub tokens, AWS keys, bearer tokens, key=value secrets) but may miss novel or encoded credentials
- LLM planning can still make low-quality tool choices; controls restrict blast radius but do not guarantee relevance
- If you enable fork execution for tools/providers (`*_enable_for_forks=true`), you accept significantly higher risk: fork authors could craft PRs that exploit provider scripts or tool commands to access runner secrets, exfiltrate data, or execute arbitrary code
- If you enable Linear enrichment for forks, private issue content can be incorporated into a public review; only opt in when that disclosure is acceptable
- Evidence provider stdout/stderr are redacted for known secret patterns, but custom credential formats may slip through
