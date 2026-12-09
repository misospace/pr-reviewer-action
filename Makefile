# Mirrors the CI secret-scan gate: same pinned gitleaks image (by digest,
# not tag), same args, scanning this checkout's available git history with
# the repo-root .gitleaks.toml, as in .github/workflows/ci.yaml.

# Verifies that the source of every published artifact family carries the
# required AGPL compliance elements (#1913): source provenance, the section 13
# source offer, and third-party notices. It fails closed. A missing element
# that no exception in docs/licensing.md documents fails the release. The
# release workflows run the same script before they publish.
.PHONY: verify-agpl

verify-agpl:
	@bash scripts/verify-agpl.sh

.PHONY: secret-scan

secret-scan:
	docker run --rm \
		-v "$(CURDIR):/github/workspace" \
		ghcr.io/gitleaks/gitleaks@sha256:090a2715530bd6592342e6a66c3f35eafcaaf2a3227a312482504f9c854997e3 \
		git --config /github/workspace/.gitleaks.toml --no-banner --redact /github/workspace

# Runs the self-hosted qualification harness (#1486). The harness starts
# disposable containers, so it needs Docker. It reads the model settings and
# the forge credentials from the environment; see
# docs/self-hosted-qualification.md for the full list.
#
# The harness landed with #1482. The absent-harness branch below only
# covers checkouts that predate it: the target reports the absence and
# does nothing else rather than failing on a file that is simply not in
# the tree yet.
.PHONY: self-hosted-qualification

self-hosted-qualification:
	@if [ ! -f tests/self_hosted_e2e_qualification.sh ]; then \
		echo "SKIP: the self-hosted qualification harness (tests/self_hosted_e2e_qualification.sh) is not implemented yet (#1482)"; \
		exit 0; \
	fi; \
	if [ ! -f dist/index.js ]; then \
		echo "dist/index.js missing; building the v3 runtime bundle"; \
		npm ci --no-audit --no-fund && npm run build; \
	fi; \
	SELF_HOSTED_QUALIFICATION=true SELF_HOSTED_QUALIFICATION_FAMILY=all \
		bash tests/self_hosted_e2e_qualification.sh

# Runs the engine-parity family (#1484) only: the four routes over one
# head compared byte for byte, plus the offline eval-suite re-runs. It
# needs no operator credential. The harness-owned stub model server
# answers every model call, and the disposable instance is the harness's
# own, so the family can qualify any ref, a pull-request head included.
# The harness also needs Docker, Node, curl, jq and git.
.PHONY: self-hosted-qualification-parity

self-hosted-qualification-parity:
	@if [ ! -f tests/self_hosted_e2e_qualification.sh ]; then \
		echo "SKIP: the self-hosted qualification harness (tests/self_hosted_e2e_qualification.sh) is not implemented yet (#1482)"; \
		exit 0; \
	fi; \
	if [ ! -f dist/index.js ]; then \
		echo "dist/index.js missing; building the v3 runtime bundle"; \
		npm ci --no-audit --no-fund && npm run build; \
	fi; \
	SELF_HOSTED_QUALIFICATION=true SELF_HOSTED_QUALIFICATION_FAMILY=parity \
		bash tests/self_hosted_e2e_qualification.sh
