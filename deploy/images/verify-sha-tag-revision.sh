#!/usr/bin/env bash
# #1910/#1939 review: every sha-<commit> manifest this workflow may alias must
# carry the OCI revision label naming that same commit. This runs for present
# (reused) and freshly pushed refs alike: a rejected mislabelled push leaves a
# present manifest, so a resume must re-verify instead of trusting the tag's
# existence. A missing label fails closed too; legacy pre-#1910 refs are not
# resumable, and this script never rebuilds or overwrites them.
set -euo pipefail

: "${GHCR_OWNER:?GHCR_OWNER is required}"
: "${SOURCE_SHA:?SOURCE_SHA is required}"

verify_target() {
  local target="$1"
  local image="ghcr.io/${GHCR_OWNER}/pr-reviewer-${target}:sha-${SOURCE_SHA}"
  local revision
  if ! revision=$(docker buildx imagetools inspect "$image" \
      --format '{{ index .Image.Config.Labels "org.opencontainers.image.revision" }}' 2>&1); then
    echo "::error::cannot read ${image} to verify its OCI revision label" >&2
    printf '%s\n' "$revision" >&2
    exit 1
  fi
  if [ "$revision" != "$SOURCE_SHA" ]; then
    echo "::error::${image} carries revision label '${revision}', not source commit ${SOURCE_SHA}; refusing to move any ref to it" >&2
    exit 1
  fi
  echo "${target}: ${image} carries org.opencontainers.image.revision=${SOURCE_SHA}"
}

verify_target controller
verify_target worker
