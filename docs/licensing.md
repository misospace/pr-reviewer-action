# Licensing and corresponding source

PR Reviewer Action is licensed under [AGPL-3.0-only](../LICENSE), including the GitHub Action and self-hosted controller/worker. Commercial and private use are permitted under its terms. Using the reviewer does not by itself change the license of repositories it reviews. Earlier valid MIT grants remain in force; see [the original MIT license](../LICENSES/MIT.txt). Independent third-party components retain their respective licenses.

Distributors must convey required notices and complete corresponding source under the applicable licenses. Operators of modified versions supporting remote network interaction must prominently offer the actual deployed version's corresponding source to remote users at no charge under AGPL section 13. Provide the exact deployed modifications, required build and installation scripts and other required corresponding source; linking upstream main is not sufficient for a modified deployment. No secrets or unrelated repositories need to be published.

Canonical source: https://github.com/misospace/pr-reviewer-action. Match releases to their exact source revision. Image license metadata describes this project, not every independent OS package or tool packaged with it. The previous MIT notice remains part of the distribution notices. Bundled dependency notices and release artifact source delivery must also be maintained.

The corresponding-source offer mechanism — the controller's configuration, the dashboard and admin surfaces, the webhook `Link` header, the image source label, and the chart value — is documented under [Section 13 source offer](#section-13-source-offer). Verifying actual published artifacts remains separate follow-up work, not completed by this license declaration. A compliance gate, `make verify-agpl`, checks these requirements against the source tree before each release; the "Compliance verification" section below lists what it checks.

## Release provenance

Every published artifact is bound to an exact source revision.

**Action tags.** A release tag `vX.Y.Z` does not sit on `main`. It points at a build commit that adds only the bundled `dist/`, and whose parent is the exact source commit on `main`. The anchor tag `source-vX.Y.Z` points at that source commit. A stable release also moves the floating `vX` tag to the same build commit. Each release run records the source SHA in a workflow annotation and job output (`.github/workflows/release-please.yaml`, `.github/workflows/manual-release.yml`); `scripts/release/tag-with-dist.sh` builds the tag commit from it.

**Container images.** Both runtime images are built from one exact commit and published under an immutable `sha-<commit>` tag, plus the exact `X.Y.Z` alias on a release tag push (`.github/workflows/publish-images.yaml`). Every image the publish workflow promotes carries the OCI label `org.opencontainers.image.revision` set to that commit (`deploy/images/Dockerfile`), so a pulled image names the source it came from. Before writing any moving ref, the publish run reads that label back from both `sha-<commit>` manifests — freshly pushed and reused on a resume alike — and fails closed when a label is missing or does not match. A ref published before this contract has no label and is therefore not resumable: the workflow does not distinguish it from a failed current build, both fail closed, and recovery is a new commit. The run summary records the source SHA and each image digest.

**Helm chart.** The chart is packaged from the exact tagged tree and pushed as an OCI artifact whose version equals the release version (`.github/workflows/publish-chart.yaml`). The run refuses to publish when the release coordinates disagree, and never replaces a published version. The run summary records the tag, digest and source commit.

**Build and installation scripts.** Everything needed to rebuild a release lives in the same source tree: `npm run build` produces the action bundle, `deploy/images/Dockerfile` builds both runtime images — a rebuild must pass `--build-arg GIT_REVISION="$(git rev-parse HEAD)"` so the image carries the revision label above; without it the label is empty, and a modified deployment must additionally pass `--build-arg SOURCE_OFFER_URL=<its own corresponding source URL>` so the image's source offer names the deployed version's source (the default names upstream, which is accurate only for unmodified builds) — and the chart sits in `deploy/charts/pr-reviewer`. Installation and upgrade instructions are in `README.md` and `docs/self-hosted-deployment.md`. For any artifact, resolve its recorded source commit as described above to obtain the exact corresponding source.

## Section 13 source offer

A modified deployment that supports remote network interaction must prominently offer remote users the corresponding source of the exact version it deploys, at no charge. This product carries that offer on three surfaces, and never substitutes the unmodified upstream source for the deployed version's:

**Controller configuration.** The controller reads `PR_REVIEWER_SOURCE_OFFER_URL` at startup (chart: `controller.sourceOffer`) and validates it fail closed: an explicit http(s) URL (`http://`/`https://` form, no credentials, no query or fragment, plain characters only) — a malformed or secret-bearing value refuses startup, and the refusal never echoes the value. The validated offer renders prominently in the operations dashboard's "Corresponding source" panel, answers the admin API's `GET /admin/source-offer` (operator-authenticated, like every admin route), and rides every webhook intake response — the native Forgejo/Gitea, GitHub App, and GitLab intake handlers — as a `Link: <url>; rel="alternate"` header — so the configured offer reaches remote users through the existing HTTP surface even when the optional admin listener is off. When unset, no offer is configured: the dashboard says so plainly, and nothing advertises upstream in its place.

**Container images.** `org.opencontainers.image.source` carries the offer — the surface anyone pulling an image can read. `deploy/images/Dockerfile` accepts it as the `SOURCE_OFFER_URL` build argument; the default names upstream and is accurate only for unmodified builds of this repository. The image publication workflow passes the build's actual source repository URL to both image targets (fork builds pass the fork's URL), so a published image never silently advertises unmodified upstream for a modified build.

**Helm chart.** `controller.sourceOffer` renders the controller's offer environment, and ships only when set — an unset value renders no env at all.

## Third-party notices

The runtime bundle (`dist/index.js`) is built with esbuild and inlines its npm
dependencies. Each dependency stays under its own license. `THIRD-PARTY-NOTICES`
lists the components the bundle actually embeds, with their copyright holders
and license text.

esbuild keeps a dependency's license only when that dependency writes it into
its own source. The shipped dependencies do not, so the build embeds the
notices in the bundle and the same text is published as a standalone file.
A few upstreams (pg-types, pgpass) ship no standalone license file but publish
their complete MIT text in a version-tagged README. Because MIT requires the
permission notice to be reproduced in redistributed copies, the generator
embeds that upstream text verbatim, pinned to the verified package version,
declared license, manifest author, and README source. It fails the build when
the bundled package drifts from that pin, or when an unlisted package ships no
license text, instead of emitting a bare declaration.

`THIRD-PARTY-NOTICES` ships with every artifact family: the Action bundle, both
container images (`/usr/share/doc/pr-reviewer-action/THIRD-PARTY-NOTICES`), and
the Helm chart. A test runs `scripts/generate-third-party-notices.mjs --check`,
so a dependency change that is not reflected in the notices fails CI.

Each packaging step is proven by building the artifact, not by reading these
files. The chart jobs in `.github/workflows/publish-chart.yaml` run `helm package`
and make sure that the packaged chart contains the file. The image build uses the
repository root as its build context, so the `COPY` of the root file resolves in
the release pipeline. `tests-v3/deploy-packaging.test.ts` pins both of those
contracts.

To refresh the notices after a dependency change:

```bash
node scripts/generate-third-party-notices.mjs
```

This regenerates the root file and the chart copy from the bundled dependency
tree. Do not edit them by hand.

## Compliance verification

`make verify-agpl` runs `scripts/verify-agpl.sh`. The script checks the source of every published artifact family for three compliance elements:

- Source provenance. Each artifact names the exact source commit it came from.
- The section 13 source offer. A modified deployment that supports remote network interaction must offer its corresponding source to remote users.
- Third-party notices. Each published family — the action, the container images, and the Helm chart — conveys a copy of the bundled dependency notices.

The check fails closed. Every element is hard-required: if one is absent, the release stops, so an accidental gap never ships and no waiver can quietly re-open one. The gate is a structural pre-release check over the source tree: it complements the build-and-package checks that prove each published artifact (see "Third-party notices" above), and does not itself prove artifact contents.

Run the script from the repository root. The release workflows `release-please.yaml`, `manual-release.yml`, `publish-images.yaml`, and `publish-chart.yaml` run it before they publish.
