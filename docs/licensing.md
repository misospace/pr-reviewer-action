# Licensing and corresponding source

PR Reviewer Action is licensed under [AGPL-3.0-only](../LICENSE), including the GitHub Action and self-hosted controller/worker. Commercial and private use are permitted under its terms. Using the reviewer does not by itself change the license of repositories it reviews. Earlier valid MIT grants remain in force; see [the original MIT license](../LICENSES/MIT.txt). Independent third-party components retain their respective licenses.

Distributors must convey required notices and complete corresponding source under the applicable licenses. Operators of modified versions supporting remote network interaction must prominently offer the actual deployed version's corresponding source to remote users at no charge under AGPL section 13. Provide the exact deployed modifications, required build and installation scripts and other required corresponding source; linking upstream main is not sufficient for a modified deployment. No secrets or unrelated repositories need to be published.

Canonical source: https://github.com/misospace/pr-reviewer-action. Match releases to their exact source revision. Image license metadata describes this project, not every independent OS package or tool packaged with it. The previous MIT notice remains part of the distribution notices. Bundled dependency notices and release artifact source delivery must also be maintained.

A compliance gate, `make verify-agpl`, checks these requirements against the source tree before each release. "Compliance verification" below lists what it confirms and what it tracks as pending.

## Release provenance

Every published artifact is bound to an exact source revision.

**Action tags.** A release tag `vX.Y.Z` does not sit on `main`. It points at a build commit that adds only the bundled `dist/`, and whose parent is the exact source commit on `main`. The anchor tag `source-vX.Y.Z` points at that source commit. A stable release also moves the floating `vX` tag to the same build commit. Each release run records the source SHA in a workflow annotation and job output (`.github/workflows/release-please.yaml`, `.github/workflows/manual-release.yml`); `scripts/release/tag-with-dist.sh` builds the tag commit from it.

**Container images.** Both runtime images are built from one exact commit and published under an immutable `sha-<commit>` tag, plus the exact `X.Y.Z` alias on a release tag push (`.github/workflows/publish-images.yaml`). Every image the publish workflow promotes carries the OCI label `org.opencontainers.image.revision` set to that commit (`deploy/images/Dockerfile`), so a pulled image names the source it came from. Before writing any moving ref, the publish run reads that label back from both `sha-<commit>` manifests — freshly pushed and reused on a resume alike — and fails closed when a label is missing or does not match. A ref published before this contract has no label and is therefore not resumable: the workflow does not distinguish it from a failed current build, both fail closed, and recovery is a new commit. The run summary records the source SHA and each image digest.

**Helm chart.** The chart is packaged from the exact tagged tree and pushed as an OCI artifact whose version equals the release version (`.github/workflows/publish-chart.yaml`). The run refuses to publish when the release coordinates disagree, and never replaces a published version. The run summary records the tag, digest and source commit.

**Build and installation scripts.** Everything needed to rebuild a release lives in the same source tree: `npm run build` produces the action bundle, `deploy/images/Dockerfile` builds both runtime images — a rebuild must pass `--build-arg GIT_REVISION="$(git rev-parse HEAD)"` so the image carries the revision label above; without it the label is empty — and the chart sits in `deploy/charts/pr-reviewer`. Installation and upgrade instructions are in `README.md` and `docs/self-hosted-deployment.md`. For any artifact, resolve its recorded source commit as described above to obtain the exact corresponding source.

## Compliance verification

`make verify-agpl` runs `scripts/verify-agpl.sh`. The script checks the source of every published artifact family for three compliance elements:

- Source provenance. Each artifact names the exact source commit it came from.
- The section 13 source offer. A modified deployment that supports remote network interaction must offer its corresponding source to remote users.
- Third-party notices. Each published family — the action, the container images, and the Helm chart — conveys a copy of the bundled dependency notices.

The check fails closed. If an element is absent and no exception below records it, the release stops. This stops an accidental gap from shipping without a reviewer noticing.

Run the script from the repository root. The release workflows `release-please.yaml`, `manual-release.yml`, `publish-images.yaml`, and `publish-chart.yaml` run it before they publish.

### Exceptions

An exception records a required element that is not present yet. Each entry names the reason, the tracking issue, and the resolution. When the tracking issue closes, delete the matching `agpl-exception` marker and its entry. The element then becomes hard-required, and the gate enforces it.

These elements are pending while their tracking issues land:

- Section 13 source offer, tracked in #1911. The offer is not configurable yet. The gate treats its absence as pending instead of failing. Resolution: #1911 adds the offer's source surfaces — the `SOURCE_OFFER_URL` config read, the Dockerfile build arg, and the Helm value — the gate accepts any of them, then this entry and its marker are removed.
- Third-party notices, tracked in #1912. `THIRD-PARTY-NOTICES` is not generated in each artifact family yet. The gate treats its absence as pending instead of failing. Resolution: #1912 adds the notices file and its packaging, then this entry and its marker are removed.

<!-- agpl-exception: source-offer #1911 -->
<!-- agpl-exception: third-party-notices #1912 -->
