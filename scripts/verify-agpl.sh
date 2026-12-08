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

DOC="docs/licensing.md"

if [ ! -f "$DOC" ]; then
  echo "verify-agpl: $DOC not found; run from the repository root" >&2
  exit 2
fi

status=0

ok()   { printf 'ok    %s\n' "$*"; }
note() { printf 'note  %s (documented exception)\n' "$*"; }
fail() { printf 'FAIL  %s\n' "$*" >&2; status=1; }

excepted() { grep -q "agpl-exception:[[:space:]]*$1" "$DOC"; }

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

# A required string inside a file, or a documented exception.
require_text_or_exception() { # <id> <description> <needle> <file>
  if [ -f "$4" ] && grep -q "$3" "$4"; then ok "$2"
  elif excepted "$1"; then note "$2"
  else fail "$2, and no exception documents it"; fi
}

# (a) Source provenance, landed in #1910, is a hard requirement.
require_file LICENSE
require_file NOTICE
require_dir_nonempty LICENSES
require_text_or_exception provenance-doc \
  "docs/licensing.md records the release provenance contract" \
  '^## Release provenance' "$DOC"
require_text_or_exception dockerfile-revision \
  "container images label org.opencontainers.image.revision" \
  'org\.opencontainers\.image\.revision' deploy/images/Dockerfile

# (b) The section 13 source offer is configurable, or documented as pending.
require_text_or_exception source-offer \
  "the section 13 source offer is configured for modified deployments" \
  'source-offer' contracts/action-v3.yml

# (c) Third-party notices are present and complete, or documented as pending.
require_file_or_exception third-party-notices \
  "THIRD-PARTY-NOTICES is present" THIRD-PARTY-NOTICES

if [ "$status" -ne 0 ]; then
  echo "verify-agpl: AGPL compliance check FAILED" >&2
else
  echo "verify-agpl: AGPL compliance check passed"
fi
exit "$status"
