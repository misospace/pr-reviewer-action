# Operator mode: instance config, repository config, and adoption policy (#727)

This document is the normative definition of the Renovate-style configuration
and adoption model for Operator mode — the self-hosted controller that reviews
many repositories without committing a workflow to any of them (#725). It
defines the config layers, the trust boundaries between them, the adoption
lifecycle, the profile model, and the effective-config fingerprint
that [#728](https://github.com/misospace/pr-reviewer-action/issues/728)
consumes as the config component of review-job identity.

The scaffolding is implemented and tested in `src/config/` as pure, wired-to-
nothing modules: `instance-config.ts` (operator schema), `adoption.ts`
(adoption state machine), `effective-config.ts` (resolution + fingerprint),
`namespace-policy.ts` (the #1350 namespace/account shared-review-policy
layer), `instructions.ts` (trusted-base reads of referenced instruction
files), on top of `repository-config.ts` and `contract.ts` (the existing
Action-mode repository-config layer from #777). Controller wiring (ingress,
queue, execution) is downstream: #728, #729–#731, #733–#735. The Action's
runtime behavior is unchanged by this contract.

## The three layers and precedence

```text
hard security policy        (structural — what the validators refuse to express)
  > operator policy         (instance config: trusted, validated, fails closed)
    > namespace policy      (operator-managed shared review rules per
                             account/organization: #1350, `namespace-policies`)
    > repository config     (base-side .github/pr-reviewer.yml: untrusted)
      > engine defaults     (the action contract defaults)
```

A lower layer may narrow, disable, or tune only where the higher layer
explicitly permits it. Authority can only ever flow downward and shrink.

### Layer 1 — hard security policy

The hard layer is not a config section; it is what the schema and validators
refuse to express. Enforced structurally:

| Hard rule | Where it is enforced |
| --- | --- |
| Credentials never appear in repository config, instance config, or any derived value — only opaque credential *references* resolved by the credential broker (#735) | `instance-config.ts` (no field exists that could hold a secret; unknown fields are rejected everywhere) |
| No endpoint URL with embedded credentials; http/https only (self-hosted local endpoints stay first-class) | `endpointAt` in `instance-config.ts` |
| Model/provider endpoints are operator-owned; repository config can never set one | `contracts/action-v3.yml` `repo-configurable` marking + `validateContract`; `applyRepositoryConfigValues` |
| Repository config cannot touch tool/MCP/command, network/host, or fork/private-data authority | Same marking: `*-for-forks`, tokens, and every secret are never `repo-configurable` |
| Executor profiles are a closed `kind` set with bounded, operator-owned specs — `local.command`/`local.args` (argv-only) and `oci.image` (image-reference grammar) are the only infrastructure fields, and no PodSpec, host path, or free-form key exists (`kubernetes` profiles carry no spec until #734) | `validateExecutorProfile` + `rejectUnknown` + `validateLocalExecutorSpec`/`validateOciImageSpec` |
| Budgets and counts carry hard ceilings (file bytes, context tokens, concurrency, list sizes) | `MAX_*` constants in `instance-config.ts` / `effective-config.ts` / `repository-config.ts` |

### Layer 2 — operator instance config

Trusted operator input, validated strictly by `validateInstanceConfig` /
`parseInstanceConfigText`: unknown fields are rejected at every level, and any
problem throws `InstanceConfigError` — the controller must refuse to start
rather than run with a partial policy, because a silently-applied subset of
the operator's policy could only ever be wider than intended, never narrower.

```yaml
version: 1
unknown-profile-policy: reject        # reject | fallback_default (default reject)
forges:                               # optional; forge integrations/installations
  - name: primary                     # names unique; several of one KIND are
    kind: github                      # github | forgejo | gitea (#1682)
    endpoint: https://github.internal # allowed when the daemon binds one by
    credential: forge-primary         # name (#1440); opaque reference, #735
model-profiles:                       # required, >= 1
  - name: local-fast
    endpoint: http://model.internal:4000
    api-format: openai                # openai | anthropic
    credential: litellm-primary
    model: <id>                       # optional; model id on the wire —
                                      # required for worker-driven reviews
                                      # (a run whose profile omits it is
                                      # refused)
    context-tokens: 200000            # optional, hard-capped; rides the
                                      # execution envelope as the engine's
                                      # model-context-tokens input (#1997).
                                      # The declared window must clear the
                                      # tool loop's fixed reserves (~24.7k
                                      # tokens at defaults,
                                      # src/tools/loop-limits.ts): below it
                                      # every worker review of this profile
                                      # refuses up front with a
                                      # LoopContextError instead of the
                                      # engine's default window mode — the
                                      # same floor the Action path's
                                      # model-context-tokens input applies.
    pricing:                          # optional cost metadata
      input-per-million: 0.5
      output-per-million: 1.5
      currency: USD
default-model-profile: local-fast
executor-profiles:                    # optional; closed kind set, per-kind spec (#733)
  - name: default
    kind: local                       # local | oci | kubernetes
    max-reviews: 4
    local:                            # required for kind: local
      command: /usr/local/bin/pr-reviewer-worker
      args: ["--worker"]              # argv elements, never a shell string
default-executor-profile: default
evidence-profiles:                    # optional; named operator-owned provider sets
  - name: strict
    providers-file: /etc/pr-reviewer/providers-strict.yml
default-evidence-profile: null        # null = no evidence providers (#1711): the
                                      # daemon starts; executions carry the empty
                                      # profile name (Action-mode parity — evidence
                                      # is "not configured", never a refusal)
adoption:                             # see "Adoption" below
  mode: allowlist                     # all_allowed | allowlist | opt_in | opt_out
  allowlist: ["org/team-repo"]
  denylist: []
  discovered-default: skip            # adopt | skip (default skip)
reviewer-defaults:                    # the envelope repository config may narrow
  inline-findings-max: 20
  review-verbosity: concise
allow-repo-policy-overrides: false    # operator-mode equivalent of the Action input
review-delivery-mode: sticky_comment  # sticky_comment (default) | review_verdict (#1926; refused on GitLab instances, #1941)
queue:
  max-concurrent-reviews: 4
storage:                              # optional operator-owned paths
  state-path: /var/lib/pr-reviewer
  workspace-cache-path: /var/cache/pr-reviewer
```

`review-delivery-mode` (#1926) decides how a completed review reaches the
forge: `sticky_comment` (default, the historical fenced sticky comment) or
`review_verdict`, where the controller publishes the review's OWN verdict as
a native review event through the shared publisher (`publishReview` in
`review_verdict` mode — the same code the Action runs, so certified
APPROVE, proven REQUEST_CHANGES, INCOMPLETE and UNAVAILABLE follow the
Action's rules exactly). The decision is stamped onto each execution
request envelope and re-read from THAT at publication, so flipping the
config only affects reviews queued after the flip — one generation's engine
half and publication half never disagree. Fork pull requests never receive
a native approval: the worker's disposition cannot certify one (the fork
derivation rides the envelope; unknown fails closed AS a fork) and the
publication cross-checks the certified-approval claim against the
publish-time fork read and refuses on contradiction. The mode is
instance-level; there is no repository override. A GitLab instance
refuses `review_verdict` at configuration validation: the GitLab native
review adapter ignores `commit_id`, so the verdict route cannot guarantee
exact-head integrity there (#1941) — `sticky_comment` stays the GitLab
mode.

The `forges[].kind` closed set is `github | forgejo | gitea` (#1682).
`gitea` is the **identity** of the Gitea wire family served by the
Forgejo-compatible stack: the same token environment (`FORGEJO_TOKEN`, with
the `authorized_integration` refusal applying — Gitea has no Forgejo
"authorized integration"), the same native `X-Gitea-Signature` intake, the
same `/api/v1` adapters. It changes capability composition and diagnostics,
never the canonical platform: every event, job, and generation id from a
Gitea instance stays in the `forgejo` family (`forgeFamily`), so a
Gitea-labelled reconcile poll and the instance's webhook deliveries converge
on one generation and one head never buys a second review. The daemon
refuses a cross-family binding (integration, intake, or poll) at startup.

The Gitea intake answers on the canonical Gitea route `/webhooks/gitea`
(`GITEA_WEBHOOK_PATH`, named by the ingress seam `ingressWebhookPath`). The
controller daemon reports that route in its startup summary. The host still
runs one router, one follow-up consumer, and one durable Q&A budget, and
enforcement is per-identity: a `gitea` daemon mounts the intake on that
EXACT path and a delivery addressed anywhere else gets a fixed 404 before
the webhook processing, while a `forgejo` daemon reports its canonical
route but stays path-agnostic — an existing Forgejo deployment's webhook
URL never breaks (#1683). New Gitea webhooks mount at the reported route. See
[controller-daemon.md](controller-daemon.md).

`reviewer-defaults` keys must be `repo-configurable` contract inputs
(secrets, endpoints, and required inputs are structurally excluded by
`validateContract`), with values validated by the same per-type rules the
repository-config layer applies (`normalizeCandidate`). The envelope is
therefore expressed in the same language both modes share, and the
repository layer narrows it with the exact code the Action uses.

Queue and storage are intentionally minimal in v1; #731 (durable queue) and
#736 (durable state) extend them as additive schema-version work.

### The namespace/account shared review policy layer (#1350)

Between the instance envelope and the repository config, the operator may
declare `namespace-policies` in the instance config: one bounded review-rule
set per forge account/organization, reused by every repository that account
owns. This closes #1350's gap — related repositories share review guidance
without copy/paste and without asking the operator to change global policy.

```yaml
namespace-policies:
  - name: frontend                 # lowercase kebab slug
    owners: ["frontend-org"]       # account/organization logins (provider-neutral)
    exclude-owners: []             # carve-outs, never matched by this policy
    repositories: ["frontend/web"] # optional refinements ("owner/name")
    exclude-repositories: []
    reviewer-defaults:             # the same keys/values rules as reviewer-defaults
      inline-findings-max: 10
      review-verbosity: concise
    ignore-paths: ["generated/**"]
    skip-only-paths: []            # when set, the repository cannot add to it
    review-instructions:           # operator-authored INLINE guidance text
      - "Frontend PRs must keep generated code out of review scope."
    require-suggested-fix: true
```

Properties (all normative):

- **Provider-neutral scope.** GitHub organizations, GitLab groups, and
  Forgejo/Gitea owners all map onto one normalized account identity:
  case-insensitive owner logins and `owner/name` pairs (`parseRepoRef`
  grammar, lowercased at validation). Matching is deterministic:
  include/exclude at account and repository granularity, and at most one
  policy governs a given account or repository — ambiguous claims fail
  instance validation closed (`NamespacePolicyError`), and exclusions only
  ever carve matches out of the policy that declares them, never resolve a
  conflict between two policies. v1 limitation, stated plainly: the same
  login string on two different forge integrations maps to the same policy
  scope; forge-scoped disambiguation would be an additive schema change.
- **Trusted ceiling unchanged.** The layer adds no expressible authority:
  `reviewer-defaults` keys must be `repo-configurable` contract inputs
  validated by the same per-type rules (`normalizeCandidate`), inline
  `review-instructions` are bounded operator-authored text (65 536 bytes per
  block, 16 blocks per policy, 131 072 bytes across all policies), and there
  is no field that could express an endpoint, credential, tool/MCP/command
  grant, network/host allowlist, executor, or fork-privilege change.
  Unknown fields are rejected everywhere.
- **Narrow-only cascade.** The namespace layer is applied through the same
  `applyRepositoryConfigValues` implementation between the envelope and the
  repository config: numeric ceilings chain (instance ceiling → namespace
  narrows below it → repository narrows below the namespace ceiling), and
  enum/boolean explicit-wins chains (an instance-explicit value beats the
  namespace layer; a namespace-set key beats the repository). Because the
  namespace policy is operator-authored, it may set `repo-policy` inputs
  without the `allow-repo-policy-overrides` opt-in — that gate exists to
  protect the operator FROM repositories, not from itself. `ignore-paths`
  unions (additive narrowing); `skip-only-paths` has a single supplier —
  when the namespace layer sets the gate, a repository's list is ignored
  with a warning, since a union would widen and globs do not compose
  textually. Profiles and `enabled` remain repository-only.
- **Provenance is inspectable.** `EffectiveReviewConfig.provenance` maps
  every shared rule (`reviewer-settings/<id>`, `ignore-paths/<glob>`,
  `skip-only-paths/<glob>`, `review-instructions/<i>`,
  `namespace-instructions/<i>`, `require-suggested-fix`) to the layer that
  supplied it — `instance`, `repository`, or `namespace:<policy>`. Scalar
  settings record the LAST WRITER of the effective value (a repository
  narrowing a namespace ceiling is attributed to the repository);
  list-valued rules record the FIRST supplier in merge order (the
  namespace layer merges first, so a glob both layers supplied is
  attributed to the namespace — the entry is identical either way). It is
  deliberately excluded from the fingerprint: it describes where rules came
  from, not what they are, so a policy rename that changes no effective
  value does not churn review generations.
- **PR-head content cannot touch it.** The layer lives in operator config,
  never in any repository tree — there is no read path from a base or PR
  head to a namespace policy, so a PR can never change (or disable) the
  shared policy governing its own review, nor the policy other repositories
  inherit.

### Layer 3 — repository reviewer config

The same file, the same locations, the same trust rules as the Action mode
adopted in [#777](../repository-config.md): `.github/pr-reviewer.yml` or
`.pr-reviewer.yml`, read from the **base / merge-base tree** and never from
the PR head. One repository-config language serves both modes:

- **Contract-input keys** (the existing kebab-case input ids): narrowed
  through `applyRepositoryConfigValues` — the one narrow-not-widen
  implementation shared with the Action path — over the operator envelope
  as already narrowed by the repository's matched namespace policy (#1350).
  In Action mode the operator layer is the workflow `with:` inputs; in
  Operator mode it is `reviewer-defaults`.
- **Operator-mode extension keys** (`REPOSITORY_CONFIG_EXTENSION_KEYS`):

| Key | Type | Narrowing rule |
| --- | --- | --- |
| `enabled` | boolean | may only turn review **off** for the repository; `true` is the default and a no-op |
| `model-profile` | profile name | selects an operator-defined model profile |
| `executor-profile` | profile name | selects an operator-defined executor profile |
| `evidence-profile` | profile name | selects an operator-defined evidence-provider set |
| `ignore-paths` | glob list | paths excluded from review entirely |
| `skip-only-paths` | glob list | review only paths matching; a path matching both lists is ignored |
| `review-instructions` | path list | additional standards/rules files; content is read from the trusted base tree by `src/config/instructions.ts` under the `MAX_INSTRUCTION_FILE_BYTES`/`MAX_INSTRUCTION_TOTAL_BYTES` caps, never from the PR head |
| `require-suggested-fix` | boolean | stricter finding behavior only; `false` is ignored with a warning |

Extension keys are unknown keys to the Action-mode resolver and are inert
there (visible warning, no effect). Globs and instruction paths must be
repository-relative: no leading `/`, no `..` segment, no control characters,
bounded length and count; per-entry problems warn and skip the entry, a
structural problem warns and ignores the key.

Repository config is untrusted, so resolution is total: per-key problems are
visible warnings and the rest of the file still applies; a malformed file is
ignored in its entirety; nothing ever throws except the one explicit case
below. `enabled: false` short-circuits profile resolution — a repository
must always be able to disable itself, even when the rest of its config is
broken.

### Failure semantics

- **Instance config** (trusted): fail closed. A typed
  `InstanceConfigError` for any problem — never a partial application.
  Namespace-policy problems (`namespace-policy.ts`) are the same class:
  `NamespacePolicyError` subclasses `InstanceConfigError`, so a problem in
  the shared-policy layer fails instance validation closed under the same
  error type.
- **Repository config** (untrusted): fail conservative. Warn, ignore the
  broken part, and resolve the rest under the operator envelope; a review
  never silently runs with wider authority because its config was broken.
- **Base-ref read failure is not genuine absence** (#727 "if config cannot
  be resolved/parsed: fail conservatively; surface a bounded diagnostic").
  An unresolvable base ref, a non-git workspace, or a git timeout throws a
  typed `RepositoryConfigError` from the read layer; the Action-mode
  `resolveRepositoryConfig` wrapper degrades to the operator's inputs with
  the diagnostic surfaced — it never silently proceeds as "no repository
  config", which would be indistinguishable from an ordinary repository
  that simply has none. Only a *valid* ref with neither candidate file
  present is the ordinary absence case. The same rule applies to referenced
  instruction files (`src/config/instructions.ts`).
- **Unknown profile**: the operator's explicit `unknown-profile-policy` —
  `reject` (default) throws `EffectiveConfigError` for an *enabled*
  repository (no review rather than a review on unapproved infrastructure);
  `fallback_default` resolves the operator's default profile with a warning.
  A disabled repository never throws.

## Profile model

Repository config references **names**, never infrastructure. A profile name
must exist in the instance's table and resolves to the operator-defined
entry (endpoint, credential reference, closed executor kind, providers file).
There is no schema path from repository config to a URL, image, PodSpec,
host path, credential, or executable — an unknown name can only be rejected
or fall back per operator policy, never invented.

## Trust source: base-side resolution

Unchanged from the Action-mode contract and restated here because it is
load-bearing: repository-controlled reviewer config and every file it
references are resolved from the trusted base / effective merge-base tree,
never from the contributor's PR head. A PR cannot weaken the review that
judges it by editing or deleting its own config; only a maintainer merge to
the base branch changes what future PRs are reviewed under. For
`review-instructions`, the referenced files themselves are read from the
same tree by `src/config/instructions.ts`, with the per-file and aggregate
byte caps enforced at read time. See
[Repository config](../repository-config.md) for the resolution mechanics
and their tests.

## Adoption

The controller exposes adoption state as a deterministic ladder:

```text
discovered → eligible → adopted → enabled / disabled
```

`decideAdoption(policy, repository)` in `adoption.ts` is pure and total —
same inputs, same decision — with fixed precedence:

1. **Denylist** is the hard off switch in every mode, over everything.
2. **Mode** decides eligibility: `all_allowed` (every discovered
   repository), `allowlist` (listed repositories only), `opt_in` (only the
   operator's explicit opt-in record, made through the controller API —
   never through repository config), `opt_out` (everyone unless explicitly
   opted out). The allowlist only applies in `allowlist` mode; the denylist
   applies in all of them.
3. **`discovered-default`** decides whether an eligible repository is
   adopted automatically (`adopt`) or held at `eligible` (`skip` — the
   conservative default: nothing reviews until the operator acts).
4. **Repository config** may only disable (`enabled: false` → `disabled`);
   it can never force-enable an adoption the operator policy did not grant.

Allowlist and denylist entries are validated against the nested project-path
grammar (`parseGitLabProjectPath`, so a GitLab `group/subgroup/project` is
admissible while traversal and empty segments are refused) and
lowercase-canonicalized during instance validation
(`normalizeGitLabProjectPath`, the platform-seam identity canonicalizer forge
events also use — identical to `normalizeRepoFullName` for a valid
two-segment GitHub/Forgejo entry), so a mixed-case entry matches the
lowercased event identity and the duplicate check runs on the canonical forms
(#1783/#1810). Both canonicalizers live in `src/platform/repo-identity.ts`, so
the config layer never depends on the event layer for identity.

The nested grammar is reachable only through the raw instance config. The
Helm chart's standard `config.repos` section stays GitHub `owner/name`
(`deploy/charts/pr-reviewer/templates/_helpers.tpl`, `values.schema.json`),
because one list also drives the poll targets of the GitHub App identity that
section synthesizes — a nested entry there could match no event identity, so
the chart refuses it instead of accepting dead configuration. A GitLab
instance keeps the raw surface, where both the allow/denylist entries and
`PR_REVIEWER_RECONCILE_REPOS` carry the nested path.

On that raw surface the nested shape is itself forge-aware: an entry with
more than one `/` is accepted only when the instance declares a
GitLab-family forge integration. Every other family's event identity carries
exactly one `/`, and the controller serves exactly one platform per instance
(`src/controller/main.ts`), so on a GitHub/Forgejo/Gitea instance a nested
entry could match no event — the same refuse-instead-of-accepting-dead-
configuration rule the chart applies, enforced per entry at validation.

Forge installation visibility is deliberately not an input: discovery is the
controller reconciler's concern — it feeds every repository an approved
installation can *see* into the ladder. Visibility is not adoption.

Adoption requires no per-repository workflow: a repository with no config
file is adopted and reviewed entirely under operator defaults.

## Effective config and the fingerprint (#728 output contract)

`resolveEffectiveReviewConfig(contract, instance, file)` produces the typed
`EffectiveReviewConfig`: `enabled`, the resolved profiles, the narrowed
`reviewerSettings` (contract-input ids → normalized values, the shape
`loadConfig` consumes downstream), the path lists, the instruction list,
and the fingerprint.

```text
ecfg-v1-<sha256-hex>
```

The fingerprint hashes the **material** effective config with canonical
sorted-key JSON (`pythonJsonStringify`, the byte-exact `json.dumps(sort_keys=True)`
replica): resolved profile contents, narrowed reviewer settings (including
namespace-layer narrowing), path sets, instruction list, and
`require-suggested-fix`. The namespace layer's inline shared instruction
blocks (#1350) are hashed in listed order when present, under a key included
only when non-empty — so deployments without namespace policies keep
byte-identical fingerprints across the upgrade. A namespace layer that
explicitly PINS a value equal to the contract default is also material
(the key enters `reviewerSettings`): pinning is config state — an
explicit operator decision recorded in a shared policy — and its removal
reverts to a different state. Normalization rules:

- `ignore-paths` / `skip-only-paths` are set-like: sorted before hashing, so
  reordering them does not churn job identity.
- `review-instructions` keeps its listed order (instruction precedence is
  behavior), so reordering it is a material change.
- `enabled` is included because it is config state: #728 names this
  fingerprint as the config component of job identity, so an enabled and a
  disabled configuration must not share an identity. The limit is stated
  plainly: this is a deterministic current-state hash, not history — a full
  disable → re-enable cycle hashes back to the original fingerprint.
  [#728](https://github.com/misospace/pr-reviewer-action/issues/728)
  answers the generation question that limit raises as the `adoptionEpoch`
  identity field of `ReviewJob` (`src/jobs/`, documented in
  [forge-events-and-review-jobs.md](forge-events-and-review-jobs.md)),
  layered on top of this fingerprint: a disable → re-enable cycle carries
  a new epoch and therefore a new generation, while the `ecfg-v1-`
  fingerprint stays the current-state hash.
- Warnings and the config file path remain excluded: they describe the run;
  they are not config state.

[#728](https://github.com/misospace/pr-reviewer-action/issues/728) feeds the
fingerprint into review-job identity next to forge/repository/PR/head
identity, so a material config change starts a new review generation while
cosmetic rewrites do not.

## Schema versioning

- `version` is required and must be exactly `1`; unsupported versions are
  rejected, never interpreted loosely.
- Within v1, evolution is additive only (new optional fields with
  conservative defaults); anything that changes the meaning of an existing
  field bumps the version and the fingerprint prefix.
- Unknown fields are rejected everywhere (`rejectUnknown`), so a typo can
  never be silently ignored into a wider-than-intended configuration.

## Security tests

The issue's minimum security-test list maps to pinned cases:

| #727 security property | Pinned by |
| --- | --- |
| repo config can narrow but not widen network/tool/fork policy | `effective-config.test.ts` ("repo config cannot set secrets, models, tool, or fork authority keys", "narrow but never widen" ceiling tests); `repository-config.test.ts` (contract marking tests) |
| PR-head config cannot weaken the review of that same PR | `repository-config.test.ts` (`readRepositoryConfigFromRef` reads the base ref, ignores the working tree); `instructions.test.ts` (a PR-head edit of a referenced file never reaches the base-side read) |
| base-tree config is used even when the PR edits/deletes it | `repository-config.test.ts` (base-ref read/fallback tests); `instructions.test.ts` (base bytes returned, head additions skipped) |
| arbitrary provider URL/credential rejected | `instance-config.test.ts` (endpoint scheme/credential rules, hostile inline credential rejection); `effective-config.test.ts` (repo-side `ai-api-key`/`evidence-providers-file` ignored) |
| arbitrary container image/PodSpec/host path rejected | `instance-config.test.ts` ("closed set" executor-profile test) |
| unknown model/executor profile rejected | `effective-config.test.ts` (reject/fallback policy tests) |
| repository absent config uses operator defaults | `effective-config.test.ts` ("resolves entirely to operator defaults") |
| allow/deny/adoption behavior deterministic | `adoption.test.ts` (determinism + full mode/precedence matrix) |
| config/reference size caps | `instance-config.test.ts` (byte cap, bounds), `effective-config.test.ts` (glob/instruction caps), `instructions.test.ts` (per-file + aggregate byte caps enforced at read time), `repository-config.test.ts` (file cap), `namespace-policy.test.ts` (policy/identity/instruction caps) |
| malformed config never grants defaults broader than operator policy | `instance-config.test.ts` (malformed instance throws), `effective-config.test.ts` (malformed repo file fails conservative) |
| resolution failure is never silent absence | `repository-config.test.ts` (unresolvable ref / non-git workspace throw; `resolveRepositoryConfig` degrades with the diagnostic), `instructions.test.ts` (same read-failure rule) |
| cross-repository policy cannot grant infrastructure/credential/tool authority beyond the trusted ceiling (#1350) | `namespace-policy.test.ts` (non-repo-configurable/secret `reviewer-defaults` keys rejected; no infrastructure field exists in the schema), `effective-config.test.ts` (namespace values flow through the same narrow-not-widen application; instance-explicit beats namespace; repository narrows below the namespace ceiling) |
| namespace matching is deterministic and ambiguous governance fails closed (#1350) | `namespace-policy.test.ts` (case-normalized include/exclude matching; at most one policy per account/repository; overlap rejected; resolver ambiguity guard) |
| namespace shared-policy changes are fingerprinted into review-generation identity (#1350) | `effective-config.test.ts` (inline guidance and narrowed values change the fingerprint; a rename with no effective change does not; namespace-less configs keep byte-identical fingerprints) |

## Deferred wiring

By design, this contract does not yet touch the Action run or a controller:
#726 extracts the engine boundary `ReviewRequest.effectiveConfig` will
carry; #728 consumes the fingerprint in job identity; #729/#730 wire forge
ingress and adoption reconciliation; #735 resolves credential references.
What is implemented here is the full config/adoption contract itself —
schemas, validation, precedence, adoption, the trusted-base instruction
reads with their caps, and the fingerprint. What is deferred is the
*consumption*: feeding `EffectiveReviewConfig` into an engine run, wiring
instruction content into the corpus, and job-identity assembly. Until then
the modules are exercised by `tests-v3/` only, and the Action's behavior is
unchanged.
