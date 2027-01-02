# The review pipeline

The v4 review architecture replaced the old multi-lane review runtime with
one review loop settled by a deterministic boundary. This page states what
the review does now, what the v4 cutover removed, and what operators must do after
the upgrade. The internal program that drove the cutover was called Signoff;
the project keeps its name, pr-reviewer-action. The deletion inventories live in
[docs/audits/signoff-legacy-deletion.md](audits/signoff-legacy-deletion.md)
and
[docs/audits/signoff-legacy-deletion-config.md](audits/signoff-legacy-deletion-config.md).

## What the review does now

One reviewer model runs a terminal review loop over a verified exact-head
snapshot. The snapshot anchors the review to proven commits: the base and
head commits must exist in the local checkout, and the merge base must be
unique. A run that cannot prove this fails closed with a named code such as
`commit_not_found`.

The loop reads the checkout through bounded, read-only tools and gathers
evidence while it works. The review uses one CI observer, which polls the
exact reviewed head while the model works.

For YAML and JSON files, `repo_contents` and `gh_api` can compare an explicit
ref in the same repository with the reviewed head. The first page can include
counts of added and removed keys in top-level mappings. Each count covers
the full mapping. Up to eight examples for each direction include line numbers.
Removed keys cite the requested ref. Added keys cite the head.

The tools skip comparisons for files over 200,000 bytes and omit results
that exceed the response budget. A missing comparison does not imply that
the files match. The comparison does not detect changes to values.

The parsed review goes to one deterministic decision point,
`src/disposition/review-boundary.ts`. That boundary accepts or rejects the
review against the snapshot and objective facts. It never re-parses model
output and it performs no IO. Its decision vocabulary is closed:

- `approve`
- `request_changes`
- `incomplete`

A material finding needs a grounded citation in the one canonical citation
grammar, plus its failure condition and effect. A citation alone never
proves a defect. The boundary checks prior findings when it validates the
model's reply. A grounded recheck can support `request_changes` without a
duplicate finding.

CI job declarations identify evidence. They do not create mandatory
requirements. The final disposition uses the CI conclusion separately. A
confirmed failure withholds approval. Pending or missing checks do not prove
a failure.

Publication requires a recorded disposition bound to the reviewed head. The
engine writes `final-disposition.json` into the run directory, and the
publisher checks it against fresh forge state before writing. The boundary
decides the review result only. It never grants or withholds a write.

The fallback model (`ai-fallback-*`) is availability recovery only. A
fallback call completes a review the primary could not finish. It never
upgrades quality, and there is no post-primary escalation lane.

With `ai-dependency-primary-enabled`, a routine dependency update that
passes the deterministic lower-cost eligibility proof (#2036) starts on
the `ai-dependency-primary-*` model instead of the ordinary primary.
That is a primary selection made once, before inference, from trusted
operator configuration and the exact-head proof — not a second pass: the
same loop, evidence, and publication rules run, and a failed primary
still reaches only the existing fallback policy.

## What the v4 cutover removed

- **The old tool harness** (`src/tools/harness.ts`). The terminal review
  loop replaced it. Only the loop limits the loop still uses were kept
  (`src/tools/loop-limits.ts`).
- **Specialist inference and its gate.** The specialist lane
  (`src/specialists/`), the specialist gates, the specialist transport, and
  role selection are gone. The `ai-specialist-*` inputs are gone.
- **Confidence scoring.** The confidence lane (`src/confidence/`), the
  `ai-confidence-*` inputs, the `confidence-*` outputs, the confidence
  marker keys, and the confidence run artifacts are gone.
- **Smart escalation.** The escalation router, the smart tier, the
  `ai-smart-*` and `smart-*` inputs, `review-routing-mode`, and the
  `smart_review_requested` verdict field are gone.
- **Claims extraction** (`src/claims/`).
- **The derived lane** (`src/derived/`) and the obligation modules: derived
  obligations, review obligations, and risk obligations.
- **Evidence receipts**, except one dependency-scope type.
  `src/enforcement/evidence-receipts.ts` keeps the dependency-scope entry
  and result types that the dependency evidence surface reads.
- **The risk modules** (`src/risk/`).
- **72 contract ids removed** (inputs and outputs combined, 210 → 138).
  The full inventory lives in the [v3 → v4 migration guide](v4-migration.md).

The unchanged-diff skip stays. An unchanged diff skips the model entirely
and carries the prior verdict forward.

## Migration notes

1. **One fresh review per installation after the fingerprint rotation.**
   The fingerprint key lists changed, so every cached selection signature
   rotates once. The first push after the upgrade gets one fresh review even
   when the diff did not change. This is deliberate and one-time.
2. **Removed inputs and outputs.** Remove every `ai-specialist-*`,
   `ai-smart-*`, `smart-*`, `ai-confidence-*` input and every `confidence-*`
   output from your workflows. The full inventory of removed ids lives in
   the [v3 → v4 migration guide](v4-migration.md). The action no longer
   reads these keys, so a leftover reference has no effect on the review.
3. **GitLab native verdicts are refused.** A GitLab instance that declares
   `review-delivery-mode: review_verdict` is rejected at configuration
   validation, and the daemon fails closed at startup. `sticky_comment`
   stays the GitLab delivery mode. See [docs/gitlab.md](gitlab.md).
4. **A `fetch-depth: 1` checkout refuses with `commit_not_found`.** The
   snapshot needs the base commit in the local repository. Check out with
   `fetch-depth: 0` as the quick start shows. A shallow checkout fails the
   run with `commit_not_found` instead of reviewing an unanchored range.

## Operator notes

1. **The fork mirror cache lives beside the run directory on Action hosts.**
   Fork head acquisition writes its bare mirror cache into
   `mirror-cache/` next to the run directory under the runs root.
   The operator owns its lifecycle. Cleaning the runs root also cleans the
   mirror.
2. **One controller daemon per runs root is assumed.** Each run directory is
   created and consumed by exactly one execution, and publication reads only
   its own record's directory. Two daemons pointed at one runs root break
   that exclusivity. Give each daemon its own runs root.

## Historical documents

These documents describe the runtime as it was before the v4 cutover. They are kept
for history, and each names the subsystem it describes as removed:

- [v2 → v3 migration](v3-migration.md)
- [v3 teardown audit](v3-teardown-audit.md)
- The dated audit records under [docs/audits/](audits/)
