#!/usr/bin/env bash
# verify-agpl.sh — #1913 artifact-level AGPL compliance gate.
#
# The gate fails closed. A required compliance element must be present in the
# working tree, or listed as a documented exception in docs/licensing.md with a
# tracking issue. An element that is neither present nor excepted fails the
# release, so a gap is never silently skipped. Remove an exception marker when
# its tracking issue closes; the element then becomes hard-required again.
#
# Run it from the repository root, as the Makefile target and the release
# workflows do. The checked tree is the current working directory.
set -euo pipefail

# Trusted callers may override the registry path so an untrusted checkout can
# never grant itself exceptions (the pull_request path of publish-images.yaml).
DOC="${AGPL_DOC:-docs/licensing.md}"

if [ ! -f "$DOC" ]; then
  echo "verify-agpl: $DOC not found; run from the repository root" >&2
  exit 2
fi

status=0

ok()   { printf 'ok    %s\n' "$*"; }
note() { printf 'note  %s (documented exception)\n' "$*"; }
fail() { printf 'FAIL  %s\n' "$*" >&2; status=1; }

# Exact element id: require whitespace or end-of-line after it, so a marker for
# a longer id (e.g. source-offer-x) never grants a shorter one (source-offer).
excepted() { grep -Eq "agpl-exception:[[:space:]]*$1([[:space:]]|$)" "$DOC"; }

# A file that must exist and carry content in the source of every artifact
# family. No exception is accepted for these.
require_file() {
  if [ -s "$1" ]; then ok "$1 present"; else fail "$1 is missing or empty"; fi
}

require_dir_nonempty() {
  if [ -d "$1" ] && [ -n "$(ls -A "$1" 2>/dev/null)" ]; then ok "$1/ present"; else fail "$1/ is missing or empty"; fi
}

# A file that must exist with content, or be covered by a documented exception.
require_file_or_exception() { # <id> <description> <path>
  if [ -s "$3" ]; then ok "$2"
  elif excepted "$1"; then note "$2"
  else fail "$2, and no exception documents it"; fi
}

# A required string inside a file. No exception is accepted for these.
require_text() { # <description> <needle> <file>
  if [ -f "$3" ] && grep -Eq "$2" "$3"; then ok "$1"; else fail "$1"; fi
}

# A required string inside a file, or a documented exception.
require_text_or_exception() { # <id> <description> <needle> <file>
  if [ -f "$4" ] && grep -Eq "$3" "$4"; then ok "$2"
  elif excepted "$1"; then note "$2"
  else fail "$2, and no exception documents it"; fi
}

# (a) Source provenance, landed in #1910, is a hard requirement.
require_file LICENSE
require_file NOTICE
require_dir_nonempty LICENSES
require_text \
  "docs/licensing.md records the release provenance contract" \
  '^## Release provenance' "$DOC"
# Anchored: the key must sit on an instruction or continuation line, so a
# commented-out LABEL does not satisfy the provenance contract.
require_text \
  "container images label org.opencontainers.image.revision" \
  '^[[:space:]]*([^#[:space:]].*)?org\.opencontainers\.image\.revision' deploy/images/Dockerfile

# (b) The section 13 source offer is configurable, or documented as pending.
# #1911's settled design ships the offer as a controller config field read from
# SOURCE_OFFER_URL, a Dockerfile build arg, and a Helm value — never an action
# input, so the contract is not the surface to check. Each grep is anchored to
# a real declaration (instruction, non-comment env read, values key), so prose,
# commented-out reads, and input descriptions never pass as "the offer is
# configured".
source_offer_configured() {
  if [ -f deploy/images/Dockerfile ] \
    && grep -Eq '^[[:space:]]*ARG[[:space:]]+SOURCE_OFFER_URL([[:space:]=]|$)' deploy/images/Dockerfile; then return 0; fi
  if [ -d src ] && grep -R -Eq --include='*.ts' '^[[:space:]]*([^/*[:space:]].*)?(env|process\.env)\.SOURCE_OFFER_URL' src 2>/dev/null; then return 0; fi
  if [ -f deploy/charts/pr-reviewer/values.yaml ] \
    && grep -Eq '^[[:space:]]*sourceOffer:' deploy/charts/pr-reviewer/values.yaml; then return 0; fi
  return 1
}
OFFER_ELEMENT="the section 13 source offer is configured for modified deployments"
if source_offer_configured; then ok "$OFFER_ELEMENT"
elif excepted source-offer; then note "$OFFER_ELEMENT"
else fail "$OFFER_ELEMENT, and no exception documents it"; fi

# (c) Third-party notices must be CONVEYED by each published artifact family,
# not merely present in the source tree. All three family checks share the #1912
# exception, so they pass while it is documented and each becomes hard-required
# the moment its marker is removed.
NOTICES="THIRD-PARTY-NOTICES"
# The action bundle ships from the tagged source tree, so the source file is its copy.
require_file_or_exception third-party-notices \
  "the source tree carries $NOTICES" "$NOTICES"
# Both runtime images copy the notices in via the Dockerfile's shared runtime
# base. Anchored to an instruction line, so a commented-out or prose COPY never counts.
require_text_or_exception third-party-notices \
  "container images COPY $NOTICES into the image" \
  "^[[:space:]]*COPY[[:space:]].*$NOTICES" deploy/images/Dockerfile
# The chart packages its own directory, so it must carry its own copy.
require_file_or_exception third-party-notices \
  "the Helm chart carries $NOTICES" deploy/charts/pr-reviewer/$NOTICES

if [ "$status" -ne 0 ]; then
  echo "verify-agpl: AGPL compliance check FAILED" >&2
else
  echo "verify-agpl: AGPL compliance check passed"
fi
exit "$status"
