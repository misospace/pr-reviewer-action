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

# Trusted callers may override the exceptions-registry path so an untrusted
# checkout can never grant itself exceptions (the pull_request path of
# publish-images.yaml). The override pins exception lookups ONLY: content
# checks (the provenance contract heading) always read the checked-out tree,
# because that tree is what gets published.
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
require_file() { # <path> [<description>]
  if [ -s "$1" ]; then ok "${2:-$1 present}"; else fail "${2:-$1 is missing or empty}"; fi
}

require_dir_nonempty() {
  if [ -d "$1" ] && [ -n "$(ls -A "$1" 2>/dev/null)" ]; then ok "$1/ present"; else fail "$1/ is missing or empty"; fi
}

# A required string inside a file. No exception is accepted for these.
require_text() { # <description> <needle> <file>
  if [ -f "$3" ] && grep -Eq "$2" "$3"; then ok "$1"; else fail "$1"; fi
}

# A required heading that must sit OUTSIDE any HTML comment: strip `<!-- -->`
# spans (inline and block) before matching, so commenting the contract out can
# never fake the element. Same "comments never pass" rule as every check below.
require_heading() { # <description> <heading-regex> <file>
  if [ -f "$3" ] \
    && awk '{ b=$0; o=""; while(1){ if(c){ p=index(b,"-->"); if(!p){b="";break} b=substr(b,p+3); c=0 } else { p=index(b,"<!--"); if(!p){o=o b;break} o=o substr(b,1,p-1); b=substr(b,p+4); c=1 } } print o }' "$3" \
    | grep -Eq "$2"; then ok "$1"; else fail "$1"; fi
}

# (a) Source provenance, landed in #1910, is a hard requirement.
require_file LICENSE
require_file NOTICE
require_dir_nonempty LICENSES
# Read the checked-out tree's doc, never the (possibly pinned) registry copy:
# on a pull_request run $DOC is the trusted base's file, and the tree being
# published is the PR head, so only its own doc can prove the contract ships.
require_heading \
  "docs/licensing.md records the release provenance contract" \
  '^## Release provenance' docs/licensing.md
# The key must be assigned BY a LABEL instruction, not merely named near one:
# only a line starting with LABEL, or a line continuing a LABEL chain, counts,
# and a `#` anywhere before the key on that line kills the match.
require_revision_label() { # <description> <file>
  if [ -f "$2" ] && awk '
    {
      continued = ($0 ~ /\\[[:space:]]*$/)
      line = $0
      sub(/\\[[:space:]]*$/, "", line)
      if (!in_label) in_label = (line ~ /^[[:space:]]*LABEL([[:space:]]|$)/)
      if (in_label) {
        hash = index(line, "#")
        code = (hash > 0 ? substr(line, 1, hash - 1) : line)
        if (index(code, "org.opencontainers.image.revision") > 0) found = 1
      }
      in_label = (continued && in_label)
    }
    END { exit(found ? 0 : 1) }
  ' "$2"; then ok "$1"; else fail "$1"; fi
}
require_revision_label \
  "container images label org.opencontainers.image.revision" deploy/images/Dockerfile

# (b) The section 13 source offer is configurable, or documented as pending.
# #1911's settled design ships the offer as a controller config field read from
# SOURCE_OFFER_URL, a Dockerfile build arg, and a Helm value — never an action
# input, so the contract is not the surface to check. Each grep is anchored to a
# real declaration (instruction, non-comment env read, values key), so prose,
# commented-out reads, and input descriptions never pass as "the offer is
# configured". The env-read prefix accepts any text that carries no comment
# marker — `#`, `//`, `/*`, or a leading `*` continuation — so a path or
# division before the read still matches, while the needle inside any comment
# (including a trailing one) never does. Fail-closed limit: a `//`-scheme URL
# string earlier on the same line also blocks the match; the operator then sees
# a FAIL naming the element instead of a silent pass.
source_offer_configured() {
  if [ -f deploy/images/Dockerfile ] \
    && grep -Eq '^[[:space:]]*ARG[[:space:]]+SOURCE_OFFER_URL([[:space:]=]|$)' deploy/images/Dockerfile; then return 0; fi
  if [ -d src ] \
    && grep -R -Eq --include='*.ts' '^[[:space:]]*([^/*#]|/[^/*])*(env|process\.env)\.SOURCE_OFFER_URL' src 2>/dev/null; then return 0; fi
  if [ -f deploy/charts/pr-reviewer/values.yaml ] \
    && grep -Eq '^[[:space:]]*sourceOffer:' deploy/charts/pr-reviewer/values.yaml; then return 0; fi
  return 1
}
OFFER_ELEMENT="the section 13 source offer is configured for modified deployments"
if source_offer_configured; then ok "$OFFER_ELEMENT"
elif excepted source-offer; then note "$OFFER_ELEMENT"
else fail "$OFFER_ELEMENT, and no exception documents it"; fi

# (c) Third-party notices must be CONVEYED by each published artifact family,
# not merely present in the source tree. #1912 has landed (#1940), so all three
# checks are hard-required: no exception grants them.
NOTICES="THIRD-PARTY-NOTICES"
# The action bundle ships from the tagged source tree, so the source file is its copy.
require_file "$NOTICES" "the source tree carries $NOTICES"
# Both runtime images copy the notices in via the Dockerfile's shared runtime
# base. Anchored to an instruction line with no `#` before the needle, so a
# commented-out COPY, prose, or a trailing comment never counts.
require_text \
  "container images COPY $NOTICES into the image" \
  "^[[:space:]]*COPY[[:space:]][^#]*$NOTICES" deploy/images/Dockerfile
# The chart packages its own directory, so it must carry its own copy.
require_file deploy/charts/pr-reviewer/$NOTICES "the Helm chart carries $NOTICES"

if [ "$status" -ne 0 ]; then
  echo "verify-agpl: AGPL compliance check FAILED" >&2
else
  echo "verify-agpl: AGPL compliance check passed"
fi
exit "$status"
