#!/usr/bin/env bash
# scripts/release/converge.sh: a partially published release is detected as
# incomplete and repaired idempotently, piece by piece.
#
# The forge API calls are driven against a local stub HTTP server
# (tests/_lib/forge_stub_server.mjs) through the real CLI adapter
# (node dist/index.js forge): the stub records every request in memory behind
# a token-gated loopback control path, so the assertions below check the exact
# calls the script made instead of a fake forge CLI. Nothing HTTP-derived is
# written to disk.
set -euo pipefail

# Prerequisite, checked before any scenario runs: the script shells out to
# node for the forge CLI adapter. Fail fast with an actionable message
# instead of dying mid-suite with exit 127.
if ! command -v node >/dev/null 2>&1; then
  echo "node is required to run this suite (the forge CLI adapter)" >&2
  exit 1
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT="$ROOT/scripts/release/converge.sh"
STUB="$ROOT/tests/_lib/forge_stub_server.mjs"
if [ ! -f "$ROOT/dist/index.js" ]; then
  echo "dist/index.js is required to run this suite (run npm run build)" >&2
  exit 1
fi
PASS=0
FAIL=0
check() { if eval "$2"; then echo "  PASS: $1"; PASS=$((PASS + 1)); else echo "  FAIL: $1"; FAIL=$((FAIL + 1)); fi; }

WORK="$(mktemp -d)"
STUB_PID=""
cleanup() {
  if [ -n "$STUB_PID" ]; then
    kill "$STUB_PID" 2>/dev/null || true
    wait "$STUB_PID" 2>/dev/null || true
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=commit.gpgsign GIT_CONFIG_VALUE_0=false
export GITHUB_REPOSITORY=o/r
export GITHUB_TOKEN=dummy-test-token
# `gh` resolved GH_TOKEN first; the forge capability resolves GITHUB_TOKEN
# first. The script pins both names to the same credential, so the adapter
# must authenticate with GH_TOKEN -- the credential the code it replaced
# used.
export GH_TOKEN=gh-token-must-win

# The forge stub: its answers live in a state file the harness reloads
# explicitly, and every request it served is recorded in memory. The harness
# reads and clears the capture through the stub's loopback control path,
# authenticated with an ephemeral token it generates and passes by environment
# variable (never argv, never a file).
STATE="$WORK/state.json"
CONTROL_TOKEN="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(16).toString("hex"))')"
FORGE_STUB_CONTROL_TOKEN="$CONTROL_TOKEN" node "$STUB" serve --state "$STATE" --port-file "$WORK/port" >"$WORK/stub.out" 2>&1 &
STUB_PID=$!
for _ in $(seq 1 100); do [ -s "$WORK/port" ] && break; sleep 0.1; done
[ -s "$WORK/port" ] || { echo "the forge stub did not start" >&2; exit 1; }
PORT="$(cat "$WORK/port")"
[[ "$PORT" =~ ^[0-9]+$ ]] || { echo "the forge stub did not report a numeric port" >&2; exit 1; }
GITHUB_API_URL="http://127.0.0.1:$PORT"
export GITHUB_API_URL

# requests: every forge request the script made, as "METHOD PATH BODY".
requests() { FORGE_STUB_CONTROL_TOKEN="$CONTROL_TOKEN" node "$STUB" dump --port "$PORT"; }
# writes: only the requests that changed something on the forge.
writes() { requests | grep -E '^(POST|DELETE) ' || true; }
# auth_headers: the Authorization header of every recorded request.
auth_headers() {
  FORGE_STUB_CONTROL_TOKEN="$CONTROL_TOKEN" node - "$PORT" <<'JS'
process.stdout.on("error", (err) => { if (err.code === "EPIPE") process.exit(0); throw err; });
const port = process.argv[2];
const token = process.env.FORGE_STUB_CONTROL_TOKEN || "";
if (!/^[0-9]+$/.test(port) || !token) { process.stderr.write("auth_headers: bad port or missing token\n"); process.exit(1); }
fetch(`http://127.0.0.1:${port}/__stub-control/requests`, { headers: { "x-stub-control-token": token } })
  .then(async (res) => {
    if (!res.ok) throw new Error(`control requests failed: ${res.status}`);
    for (const entry of await res.json()) {
      process.stdout.write((entry.headers.authorization || "") + "\n");
    }
  })
  .catch((err) => { process.stderr.write(`${err.message}\n`); process.exit(1); });
JS
}
# stub_control <METHOD> <path>: one harness-only loopback control call.
stub_control() {
  FORGE_STUB_CONTROL_TOKEN="$CONTROL_TOKEN" node - "$PORT" "$1" "$2" <<'JS'
const [port, method, path] = process.argv.slice(2);
const token = process.env.FORGE_STUB_CONTROL_TOKEN || "";
if (!/^[0-9]+$/.test(port) || !token) { process.stderr.write(`control ${path}: bad port or missing token\n`); process.exit(1); }
fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { "x-stub-control-token": token } })
  .then((res) => { if (!res.ok) { process.stderr.write(`control ${path} failed: ${res.status}\n`); process.exit(1); } })
  .catch((err) => { process.stderr.write(`control ${path} failed: ${err.message}\n`); process.exit(1); });
JS
}

git init -q --bare "$WORK/remote.git"
git init -q -b main "$WORK/repo"
cd "$WORK/repo"
printf '# Changelog\n\n## [3.0.0](x) (2026-09-29)\n\n* the notes\n\n## [2.5.0](x) (2026-09-20)\n\n* old\n' > CHANGELOG.md
git add -A && git -c user.name=t -c user.email=t@example.com commit -q -m base
git remote add origin "$WORK/remote.git"
BASE="$(git rev-parse HEAD)"
git -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m "build: dist"
BUILD="$(git rev-parse HEAD)"
git -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m "older build"
OLD="$(git rev-parse HEAD)"

# write_state <json-overrides>: the stub's answers for the next scenario.
write_state() {
  node - "$STATE" "$BUILD" "$1" <<'JS'
const fs = require("fs");
const [path, build, overrides] = process.argv.slice(2);
const state = {
  commit_pulls: {},
  labels: {},
  releases: [],
  open_prs: {},
  tag_refs: { "v3.0.0": build, "v3.1.0-rc.1": build },
  commit_parents: {},
  fail_paths: [],
  reflect_token: false,
  next_pr_number: 900,
  ...JSON.parse(overrides),
};
fs.writeFileSync(path, JSON.stringify(state, null, 2));
JS
  # The stub keeps fixture state in memory: reload it so the trusted file the
  # harness just wrote is what the next request sees.
  stub_control POST /__stub-control/reload
}

reset_state() {
  write_state "{}"
  stub_control POST /__stub-control/clear
  for t in v3.0.0 v3 v3.1.0-rc.1 source-v3.0.0 source-v3.1.0-rc.1; do git push -q origin --delete "$t" 2>/dev/null || true; done
}
published() { git push -q origin "$BUILD:refs/tags/v3.0.0" "$BUILD:refs/tags/v3" "$BASE:refs/tags/source-v3.0.0"; write_state "{\"commit_pulls\": {\"$BASE\": 42}, \"releases\": [\"v3.0.0\"]}"; }
state() { bash "$SCRIPT" state v3.0.0 "$BASE" | grep "^$1=" | cut -d= -f2; }

echo "=== nothing published: build needed ==="
reset_state
check "incomplete" '[ "$(state complete)" = false ]'
check "needs the build" '[ "$(state needs_build)" = true ]'
check "finish refuses without the version tag" '! bash "$SCRIPT" finish v3.0.0 "$BASE" >/dev/null 2>&1'
check "the adapter authenticates with GH_TOKEN" 'auth_headers | grep -qx "Bearer gh-token-must-win"'

echo "=== version tag exists, floating tag stale, Release missing, PR pending ==="
reset_state
git push -q origin "$BUILD:refs/tags/v3.0.0" "$OLD:refs/tags/v3"
write_state "{\"commit_pulls\": {\"$BASE\": 42}, \"labels\": {\"42\": [\"autorelease: pending\"]}}"
check "still incomplete (tag existence is not completion)" '[ "$(state complete)" = false ]'
check "no rebuild needed" '[ "$(state needs_build)" = false ]'
check "major tag reported stale" '[ "$(state major_ok)" = false ]'
bash "$SCRIPT" finish v3.0.0 "$BASE" >/dev/null 2>&1
check "floating tag moved to the version tag's commit" '[ "$(git ls-remote origin refs/tags/v3 | cut -f1)" = "$BUILD" ]'
check "Release created" 'writes | grep -qE "^POST /repos/o/r/releases .*\"tag_name\": ?\"v3.0.0\""'
check "release without an introduction uses only its changelog section" 'writes | grep -F "\\n* the notes\\n" | grep -qvF "* old"'
check "release PR marked tagged" 'writes | grep -q "^POST /repos/o/r/issues/42/labels .*\"autorelease: tagged\""'
check "now complete" '[ "$(state complete)" = true ]'

echo "=== version tag + floating tag exist, GitHub Release missing ==="
reset_state
git push -q origin "$BUILD:refs/tags/v3.0.0" "$BUILD:refs/tags/v3"
write_state "{\"commit_pulls\": {\"$BASE\": 42}, \"labels\": {\"42\": [\"autorelease: tagged\"]}}"
check "incomplete while the Release is missing" '[ "$(state complete)" = false ]'
mkdir -p docs/releases
printf '## Advance notice\n' > docs/releases/v3.0.0.md
bash "$SCRIPT" finish v3.0.0 "$BASE" >/dev/null 2>&1
rm docs/releases/v3.0.0.md
check "the introduction precedes the generated changelog" 'writes | grep -qF "## Advance notice\\n\\n\\n* the notes\\n"'
check "creates only the Release" '[ "$(writes | wc -l)" = 1 ] && writes | grep -q "^POST /repos/o/r/releases "'
check "complete afterwards" '[ "$(state complete)" = true ]'

echo "=== Release exists but the release PR is still pending ==="
reset_state
git push -q origin "$BUILD:refs/tags/v3.0.0" "$BUILD:refs/tags/v3"
write_state "{\"commit_pulls\": {\"$BASE\": 42}, \"labels\": {\"42\": [\"autorelease: pending\"]}, \"releases\": [\"v3.0.0\"]}"
check "incomplete while the PR is pending" '[ "$(state complete)" = false ]'
bash "$SCRIPT" finish v3.0.0 "$BASE" >/dev/null 2>&1
check "only relabels the PR" '! writes | grep -q "^POST /repos/o/r/releases " && writes | grep -q "^POST /repos/o/r/issues/42/labels "'
check "complete afterwards" '[ "$(state complete)" = true ]'

echo "=== fully published: finish is a no-op ==="
stub_control POST /__stub-control/clear
bash "$SCRIPT" finish v3.0.0 "$BASE" >/dev/null 2>&1
check "no writes" '[ -z "$(writes)" ]'

echo "=== release PR exists with neither label ==="
reset_state; published; write_state "{\"commit_pulls\": {\"$BASE\": 42}, \"labels\": {\"42\": []}, \"releases\": [\"v3.0.0\"]}"
check "incomplete (not pending is not tagged)" '[ "$(state complete)" = false ]'
check "reported unlabeled" '[ "$(state pr_state)" = unlabeled ]'
bash "$SCRIPT" finish v3.0.0 "$BASE" >/dev/null 2>&1
check "finish adds the tagged label" 'writes | grep -q "^POST /repos/o/r/issues/42/labels .*\"autorelease: tagged\""'
check "complete afterwards" '[ "$(state complete)" = true ]'

echo "=== PR lookup fails: fail closed ==="
reset_state; published; write_state "{\"commit_pulls\": {\"$BASE\": 42}, \"labels\": {\"42\": [\"autorelease: tagged\"]}, \"releases\": [\"v3.0.0\"], \"fail_paths\": [\"/commits/\"]}"
check "never complete" '[ "$(state complete)" = false ]'
check "reported unknown" '[ "$(state pr_state)" = unknown ]'
check "finish exits non-zero" '! bash "$SCRIPT" finish v3.0.0 "$BASE" >/dev/null 2>&1'

echo "=== label lookup fails: fail closed ==="
reset_state; published; write_state "{\"commit_pulls\": {\"$BASE\": 42}, \"labels\": {\"42\": [\"autorelease: tagged\"]}, \"releases\": [\"v3.0.0\"], \"fail_paths\": [\"/issues/\"]}"
check "never complete" '[ "$(state complete)" = false ]'
check "finish exits non-zero" '! bash "$SCRIPT" finish v3.0.0 "$BASE" >/dev/null 2>&1'

echo "=== no release PR resolvable: fail closed ==="
reset_state; git push -q origin "$BUILD:refs/tags/v3.0.0" "$BUILD:refs/tags/v3"; write_state "{\"releases\": [\"v3.0.0\"]}"
check "never complete" '[ "$(state complete)" = false ]'
check "finish exits non-zero" '! bash "$SCRIPT" finish v3.0.0 "$BASE" >/dev/null 2>&1'

echo "=== #906: source anchor missing or pointing off the release commit ==="
reset_state; published; write_state "{\"commit_pulls\": {\"$BASE\": 42}, \"labels\": {\"42\": [\"autorelease: tagged\"]}, \"releases\": [\"v3.0.0\"]}"
git push -q origin --delete source-v3.0.0
check "incomplete without the anchor" '[ "$(state complete)" = false ] && [ "$(state anchor_ok)" = false ]'
bash "$SCRIPT" finish v3.0.0 "$BASE" >/dev/null 2>&1
check "anchor created at the release commit, not the build" '[ "$(git ls-remote origin refs/tags/source-v3.0.0 | cut -f1)" = "$BASE" ]'
check "complete afterwards" '[ "$(state complete)" = true ]'
git push -q --force origin "$BUILD:refs/tags/source-v3.0.0"
check "an anchor on the build commit is not ok" '[ "$(state anchor_ok)" = false ]'
bash "$SCRIPT" finish v3.0.0 "$BASE" >/dev/null 2>&1
check "anchor moved back to the release commit" '[ "$(git ls-remote origin refs/tags/source-v3.0.0 | cut -f1)" = "$BASE" ]'

echo "=== #906: anchor mode publishes only the source anchor, before anything else ==="
reset_state
# New manifest version, consumer tag published, but the source anchor never
# made it (publication failed before converge): the pre-release-please step
# must repair it without needing the Release, the PR state or the dist tag.
git push -q origin "$BUILD:refs/tags/v3.0.0"
write_state "{\"fail_paths\": [\"/commits/\", \"/issues/\"]}"
bash "$SCRIPT" anchor v3.0.0 "$BASE" >/dev/null 2>&1
check "anchor points at the release commit" '[ "$(git ls-remote origin refs/tags/source-v3.0.0 | cut -f1)" = "$BASE" ]'
check "no Release or PR writes" '[ -z "$(writes)" ]'
reset_state
bash "$SCRIPT" anchor v3.0.0 "$BASE" >/dev/null 2>&1
check "works before the version tag exists" '[ "$(git ls-remote origin refs/tags/source-v3.0.0 | cut -f1)" = "$BASE" ]'
bash "$SCRIPT" anchor v3.0.0 "$BASE" >/dev/null 2>&1
check "idempotent" '[ "$(git ls-remote origin refs/tags/source-v3.0.0 | cut -f1)" = "$BASE" ]'

echo "=== PR already tagged: complete, finish is a no-op ==="
reset_state; published; write_state "{\"commit_pulls\": {\"$BASE\": 42}, \"labels\": {\"42\": [\"autorelease: tagged\"]}, \"releases\": [\"v3.0.0\"]}"
check "complete" '[ "$(state complete)" = true ]'
stub_control POST /__stub-control/clear
bash "$SCRIPT" finish v3.0.0 "$BASE" >/dev/null 2>&1
check "no writes" '[ -z "$(writes)" ]'

echo "=== pre-release: no floating tag, same tagged terminal state ==="
reset_state
git push -q origin "$BUILD:refs/tags/v3.1.0-rc.1"
write_state "{\"commit_pulls\": {\"$BASE\": 43}, \"labels\": {\"43\": [\"autorelease: pending\"]}, \"releases\": [\"v3.1.0-rc.1\"]}"
prestate() { bash "$SCRIPT" state v3.1.0-rc.1 "$BASE" | grep "^$1=" | cut -d= -f2; }
check "incomplete while the release PR is pending" '[ "$(prestate complete)" = false ]'
bash "$SCRIPT" finish v3.1.0-rc.1 "$BASE" >/dev/null 2>&1
check "complete once tagged, without a floating tag" '[ "$(prestate complete)" = true ]'
check "no floating tag was created" '[ -z "$(git ls-remote origin refs/tags/v3)" ]'

echo ""
echo "=== Results: $PASS passed, $FAIL failed ==="
[ "$FAIL" -eq 0 ]
