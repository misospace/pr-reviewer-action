#!/usr/bin/env python3
"""Trusted authorization and identity gate for the fork AI review workflow.

The fork reviewer (``.github/workflows/ai-pr-review-fork.yaml``) runs privileged
code with model credentials. This script is the only component allowed to
decide whether that privilege is spent, and it decides exclusively from
**trusted GitHub API state** — never from PR-controlled text:

- The PR is resolved through ``commits/{sha}/pulls`` (workflow_run mode) or
  fetched by number (labeled mode); the event payload only supplies the
  triggering SHA / label name / PR number hint. When the association
  endpoint answers empty for a valid head (#1964), a bounded, read-only
  exact-head walk of the base repository's open PRs recovers the PR before
  the run concludes none exists; the run's head repository/branch is only a
  selection hint, and every candidate is re-fetched and re-validated against
  live state before any decision.
- The ``ai-review-fork`` label must be present on the *currently fetched* PR
  object, so a stale event cannot authorize a review the maintainer already
  revoked.
- The PR must be open and cross-repository (``head.repo`` differs from the
  base repository), so same-repository PRs always stay on the existing
  dogfood reviewer.
- In workflow_run mode the PR's current head SHA must equal the triggering
  run's head SHA — a superseded head is skipped here (a newer CI completion
  will trigger its own review) rather than burning model compute.

Untrusted-data hygiene (issue: fork PR metadata is attacker-controlled):

- Every value crossing a trust boundary is validated against a strict shape
  before use: PR numbers must be positive integers, head SHAs must be
  40-hex strings, the label name is a fixed ASCII token.
- PR titles, bodies, branch names, ref names and every other free-form
  field are parsed with ``json`` and **never** echoed, emitted to
  ``GITHUB_OUTPUT``, logged, or passed to a shell. All subprocess
  invocations are argv lists (``shell=False``); untrusted text has no path
  into a command line.

Forge boundary: every read goes through ``pr_reviewer.forge`` —
the configured forge capability, the one module that knows how to
authenticate and how to refuse redirects safely. This script used to
shell out to ``gh api``; the forge module replaces that call so the
trust boundary is one well-tested Python module instead of a subprocess
whose argv can grow.

Exit codes:

- ``gate``: 0 = a decision was reached (inspect the ``proceed`` output;
  ``false`` means skip-without-model), 1 = unexpected error (fail visibly —
  fail closed: an error never authorizes a review).
- ``verify``: 0 = the PR's current head still matches the reviewed SHA and
  the label is still present, 2 = head/PR unavailable, 3 = superseded or no
  longer authorized (label removed, closed, no longer cross-repo).

This script performs read-only GitHub API calls. It never checks out, reads
from disk, or executes any repository content — fork-controlled or
otherwise.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path

# Make the repository root importable when this script is invoked by path
# (``python3 scripts/fork_review_gate.py`` in ``.github/workflows/ai-pr-review-fork.yaml``)
# so the configured forge capability in ``pr_reviewer.forge`` is reachable.
# ``scripts/check_corpus_anchor_in_diff.py`` and
# ``scripts/harvest_human_findings.py`` carry the same pattern — three review
# scripts, one direct-entrypoint contract.
SCRIPT_DIR = Path(__file__).resolve().parent
ROOT = SCRIPT_DIR.parent
for _p in (str(ROOT), str(SCRIPT_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

LABEL_DEFAULT = "ai-review-fork"
SHA_RE = re.compile(r"^[0-9a-f]{40}$")
# Label names on GitHub are bounded (<=50 chars) and cannot contain
# whitespace beyond a constrained charset; we only ever compare against our
# own constant, but validating the constant keeps the argv surface honest.
LABEL_RE = re.compile(r"^[A-Za-z0-9_-]{1,50}$")

# Static decision reasons — never interpolated with untrusted text.
REASON_NOT_PR_RUN = "triggering-workflow-was-not-a-pull-request-run"
REASON_UNSUPPORTED_CONCLUSION = "triggering-ci-run-conclusion-not-reviewable"
REASON_BAD_HEAD_SHA = "triggering-head-sha-missing-or-malformed"
REASON_NO_ASSOCIATED_PR = "no-open-cross-repository-pr-for-head"
REASON_LOOKUP_INCOMPLETE = "open-pr-lookup-bound-reached"
REASON_NOT_AUTHORIZED = "ai-review-fork-label-not-present"
REASON_AMBIGUOUS = "multiple-labeled-cross-repository-prs-for-head"
REASON_STALE_HEAD = "pr-head-advanced-past-triggering-run"
REASON_NOT_FORK = "pr-is-not-cross-repository"
REASON_NOT_OPEN = "pr-not-open"
REASON_LABEL_REMOVED = "label-removed-since-trigger"
REASON_BAD_PR_NUMBER = "pr-number-missing-or-malformed"
REASON_BAD_LABEL_NAME = "label-name-missing-or-malformed"

# Bounded open-PR walk used to recover an empty commit-to-PR association
# (#1964). The walk ends only on an empty page — a short page is not evidence
# the list ended, because a page-size-capping forge answers full pages short —
# and the page bound is the safety net against a forge that never answers an
# empty page. A walk the bound cut short must never conclude "no PR".
RECOVERY_PER_PAGE = 100
RECOVERY_MAX_PAGES = 10


class GateError(Exception):
    """Unexpected failure — the caller must fail visibly, never silently skip."""


# Build the configured forge capability once at import time. Tests that
# need to stub reads use ``monkeypatch.setattr(gate, "_get_forge", stub)``
# to swap the factory, which is the documented injection point. The
# script-level import keeps the default behavior aligned with the rest of
# the tooling: the same ``GITHUB_API_URL`` and ``GITHUB_TOKEN``/``GH_TOKEN``
# configuration the harvest, corpus, and judge tooling uses.
def _get_forge():
    """Return the configured forge capability, lazily.

    Module-level import would force a forge instance per process even when
    a test stubs the read path, so we instantiate on first use. The
    function is also the single hook tests use to swap the transport.
    """
    # Imported here so the rest of the module can be loaded in a
    # hermetic test environment without a working GITHUB_API_URL.
    from pr_reviewer.forge import default_forge

    return default_forge()


def _split_endpoint(endpoint: str) -> tuple[str, dict[str, str]]:
    """Split ``repos/.../pulls?state=open`` into ``(path, params)``.

    Tests pass plain paths (no query) and full endpoints with a query;
    the forge module's :meth:`ForgeClient.get` requires the ``path`` to
    start with a single ``/`` (it rejects ``//`` and bare relative
    shapes). The historical ``gh api`` endpoint accepted either shape, so
    the contract this wrapper used to honor was "leading slash optional";
    we now normalize to the canonical leading-slash form so the script
    survives the rewrite onto the configured forge capability without
    changing every call site.
    """
    if "?" not in endpoint:
        path, query = endpoint, ""
    else:
        path, query = endpoint.split("?", 1)
    if not path.startswith("/"):
        path = "/" + path
    params: dict[str, str] = {}
    for part in query.split("&"):
        if not part:
            continue
        key, _, value = part.partition("=")
        params[key] = value
    return path, params


def gh_api(endpoint: str) -> dict | list:
    """Run a read-only forge read through the configured forge capability.

    The function is kept under the historical ``gh_api`` name so existing
    tests that monkeypatch ``gate.gh_api`` keep working — the seam they
    stub is the read boundary, not the transport. The actual transport is
    now ``pr_reviewer.forge.ForgeClient`` (the configured forge
    capability), which uses a redirect-safe HTTP opener and never embeds
    the token in argv.
    """
    path, params = _split_endpoint(endpoint)
    try:
        result = _get_forge().get(path, params)
    except Exception as exc:  # noqa: BLE001 - forge raises a fixed error class
        label = endpoint.split("?", 1)[0]
        raise GateError(f"forge read {label} failed: {exc}") from None
    if not isinstance(result, (dict, list)):
        raise GateError(f"forge read {endpoint.split('?', 1)[0]} returned non-JSON")
    return result


def _repo() -> str:
    repo = os.environ.get("GITHUB_REPOSITORY", "")
    if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo):
        raise GateError("GITHUB_REPOSITORY missing or malformed")
    return repo


def _is_cross_repository(pr: dict) -> bool:
    """Compare head vs base repository, by id when available, else full name."""
    head_repo = pr.get("head", {}).get("repo") or {}
    base_repo = pr.get("base", {}).get("repo") or {}
    head_id, base_id = head_repo.get("id"), base_repo.get("id")
    if isinstance(head_id, int) and isinstance(base_id, int):
        return head_id != base_id
    head_name = str(head_repo.get("full_name") or "").lower()
    base_name = str(base_repo.get("full_name") or "").lower()
    if not head_name or not base_name:
        # A PR object without resolvable head/base repos is unusable for a
        # security decision — treat as same-repo (deny), never as fork.
        return False
    return head_name != base_name


def _has_label(pr: dict, label: str) -> bool:
    labels = pr.get("labels") or []
    return any(
        isinstance(entry, dict) and entry.get("name") == label for entry in labels
    )


def _validated_head_sha(pr: dict) -> str:
    sha = pr.get("head", {}).get("sha")
    if not isinstance(sha, str) or not SHA_RE.fullmatch(sha):
        raise GateError("PR head SHA missing or malformed; refusing to proceed")
    return sha


def _validated_pr_number(pr: dict) -> int:
    number = pr.get("number")
    if not isinstance(number, int) or isinstance(number, bool) or number <= 0:
        raise GateError("PR number missing or malformed; refusing to proceed")
    return number


def _fetch_pr(repo: str, pr_number: int) -> dict:
    pr = gh_api(f"repos/{repo}/pulls/{pr_number}")
    if not isinstance(pr, dict):
        raise GateError("PR lookup returned a non-object payload")
    return pr


def _associated_prs(repo: str, head_sha: str) -> list:
    pulls = gh_api(f"repos/{repo}/commits/{head_sha}/pulls")
    if not isinstance(pulls, list):
        raise GateError("commits/{sha}/pulls returned a non-array payload")
    return [pr for pr in pulls if isinstance(pr, dict)]


def _head_hint(workflow_run: dict) -> tuple[int | None, str | None, str] | None:
    """Selection hint from the trusted run identity, or ``None``.

    ``workflow_run.head_repository`` / ``head_branch`` identify the fork
    branch the triggering run belongs to. The hint only selects recovery
    candidates — so a PR that advanced past the triggering head is diagnosed
    as stale-head instead of being reported as a missing association — and
    never authorizes a review on its own. Malformed hint fields are dropped
    rather than guessed at.
    """
    repo = workflow_run.get("head_repository")
    branch = workflow_run.get("head_branch")
    if not isinstance(repo, dict) or not isinstance(branch, str):
        return None
    if not branch or len(branch) > 255 or any(ch <= " " for ch in branch):
        return None
    hint_id = repo.get("id")
    if not isinstance(hint_id, int) or isinstance(hint_id, bool) or hint_id <= 0:
        hint_id = None
    full_name = repo.get("full_name")
    hint_name = (
        full_name.lower()
        if isinstance(full_name, str)
        and re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", full_name)
        else None
    )
    if hint_id is None and hint_name is None:
        return None
    return (hint_id, hint_name, branch)


def _matches_head_hint(head: dict, hint: tuple[int | None, str | None, str]) -> bool:
    """True when a PR head's repository and branch match the run hint.

    Repository identity compares by id when both sides carry one, else by
    full name — the same id-then-name rule as :func:`_is_cross_repository`.
    """
    hint_id, hint_name, branch = hint
    if head.get("ref") != branch:
        return False
    head_repo = head.get("repo")
    if not isinstance(head_repo, dict):
        return False
    head_id = head_repo.get("id")
    if (
        isinstance(head_id, int)
        and not isinstance(head_id, bool)
        and hint_id is not None
    ):
        return head_id == hint_id
    head_name = str(head_repo.get("full_name") or "").lower()
    return bool(hint_name) and head_name == hint_name


def _recovery_candidates(
    repo: str, head_sha: str, workflow_run: dict
) -> tuple[list[int], bool]:
    """Bounded exact-head recovery lookup for an empty association (#1964).

    Walks the base repository's open PRs and collects PR numbers whose head
    sha equals the triggering head sha, or — when the run identity hint is
    well-formed — whose head repository and branch match the triggering run.
    Every collected number is re-fetched and re-validated before any
    decision, so neither the walk nor the hint authorizes a review.

    Returns ``(candidate numbers, truncated)``: ``truncated`` means the page
    bound cut the walk and the list may hold items never seen, so the caller
    must not conclude "no PR" from an empty candidate set.
    """
    hint = _head_hint(workflow_run)
    numbers: list[int] = []
    seen: set[int] = set()
    for page in range(1, RECOVERY_MAX_PAGES + 1):
        batch = gh_api(
            f"repos/{repo}/pulls?state=open&per_page={RECOVERY_PER_PAGE}&page={page}"
        )
        if not isinstance(batch, list):
            raise GateError("open-PR list returned a non-array payload")
        if not batch:
            return numbers, False
        for pr in batch:
            if not isinstance(pr, dict):
                continue
            number = pr.get("number")
            if (
                not isinstance(number, int)
                or isinstance(number, bool)
                or number <= 0
                or number in seen
            ):
                continue
            head = pr.get("head")
            head = head if isinstance(head, dict) else {}
            if head.get("sha") == head_sha or (
                hint is not None and _matches_head_hint(head, hint)
            ):
                seen.add(number)
                numbers.append(number)
        if page == RECOVERY_MAX_PAGES:
            # The bound cut the walk on a full page: the list may hold items
            # never seen, so this is not evidence the list ended.
            return numbers, True
    # A non-positive bound reads no page at all; never conclude "no PR".
    return numbers, True


def _decide(pr: dict, label: str, expected_head_sha: str | None) -> tuple[bool, str, int, str]:
    """Shared decision core. Returns (proceed, reason, pr_number, head_sha)."""
    if pr.get("state") != "open":
        return False, REASON_NOT_OPEN, 0, ""
    if not _is_cross_repository(pr):
        return False, REASON_NOT_FORK, 0, ""
    if not _has_label(pr, label):
        return False, REASON_NOT_AUTHORIZED, 0, ""
    head_sha = _validated_head_sha(pr)
    pr_number = _validated_pr_number(pr)
    if expected_head_sha is not None and head_sha != expected_head_sha:
        return False, REASON_STALE_HEAD, 0, ""
    return True, "", pr_number, head_sha


def _write_outputs(proceed: bool, reason: str, pr_number: int, head_sha: str) -> None:
    lines = [
        f"proceed={'true' if proceed else 'false'}",
        f"reason={reason}",
        f"pr_number={pr_number if proceed else ''}",
        f"head_sha={head_sha if proceed else ''}",
    ]
    output_path = os.environ.get("GITHUB_OUTPUT")
    if output_path:
        with open(output_path, "a", encoding="utf-8") as handle:
            for line in lines:
                handle.write(line + "\n")
    else:
        for line in lines:
            print(line)


def _notice(message: str) -> None:
    # Static decision text only — untrusted PR content never reaches this.
    print(f"::notice title=Fork AI review gate::{message}", file=sys.stderr)


def run_gate(event_file: str, label: str) -> int:
    try:
        with open(event_file, encoding="utf-8") as handle:
            event = json.load(handle)
        if not isinstance(event, dict):
            raise GateError("event payload is not a JSON object")
    except (OSError, json.JSONDecodeError) as exc:
        raise GateError(f"cannot read event payload: {exc}") from exc

    repo = _repo()
    workflow_run = event.get("workflow_run")
    if isinstance(workflow_run, dict):
        # workflow_run mode: the triggering CI run completed.
        if workflow_run.get("event") != "pull_request":
            _notice(f"skip: {REASON_NOT_PR_RUN}")
            _write_outputs(False, REASON_NOT_PR_RUN, 0, "")
            return 0
        if workflow_run.get("conclusion") not in ("success", "failure"):
            _notice(f"skip: {REASON_UNSUPPORTED_CONCLUSION}")
            _write_outputs(False, REASON_UNSUPPORTED_CONCLUSION, 0, "")
            return 0
        head_sha = workflow_run.get("head_sha")
        if not isinstance(head_sha, str) or not SHA_RE.fullmatch(head_sha):
            _notice(f"skip: {REASON_BAD_HEAD_SHA}")
            _write_outputs(False, REASON_BAD_HEAD_SHA, 0, "")
            return 0

        candidates = []
        for pr in _associated_prs(repo, head_sha):
            number = pr.get("number")
            if isinstance(number, int) and not isinstance(number, bool) and number > 0:
                candidates.append(number)
        recovered = False
        if not candidates:
            # #1964: the association endpoint can answer empty for a valid,
            # authorized current-head fork PR. Recover with the bounded
            # exact-head walk before concluding that no PR exists.
            recovered = True
            candidates, lookup_incomplete = _recovery_candidates(
                repo, head_sha, workflow_run
            )
            if lookup_incomplete and not candidates:
                # An incomplete walk cannot support a "no PR" claim; report
                # the actual outcome instead of guessing one.
                _notice(f"skip: {REASON_LOOKUP_INCOMPLETE}")
                _write_outputs(False, REASON_LOOKUP_INCOMPLETE, 0, "")
                return 0
        # Resolve each candidate against fresh API state (the association
        # endpoint's objects can lag); then apply the shared decision core.
        authorized: list[tuple[int, str]] = []
        saw_other_reason = ""
        for number in candidates:
            pr = _fetch_pr(repo, number)
            proceed, reason, pr_number, sha = _decide(pr, label, expected_head_sha=head_sha)
            if proceed:
                authorized.append((pr_number, sha))
            elif reason != REASON_NOT_AUTHORIZED:
                # A candidate PR exists for this head but is not reviewable
                # (superseded head / closed / same-repo). Prefer reporting
                # that specific reason over the generic label reason; a
                # newer CI completion owns superseded heads.
                saw_other_reason = reason
        if not authorized:
            if saw_other_reason:
                reason = saw_other_reason
            elif recovered and not candidates:
                # A complete walk found no open cross-repository PR for the
                # triggering head — report that, not label absence.
                reason = REASON_NO_ASSOCIATED_PR
            else:
                reason = REASON_NOT_AUTHORIZED
            _notice(f"skip: {reason}")
            _write_outputs(False, reason, 0, "")
            return 0
        if len(authorized) > 1:
            _notice(f"skip: {REASON_AMBIGUOUS}")
            _write_outputs(False, REASON_AMBIGUOUS, 0, "")
            return 0
        pr_number, sha = authorized[0]
        _write_outputs(True, "", pr_number, sha)
        return 0

    pull_request = event.get("pull_request")
    if isinstance(pull_request, dict):
        # pull_request_target labeled mode: a maintainer added the label.
        if event.get("action") != "labeled" or event.get("label", {}).get("name") != label:
            _notice(f"skip: {REASON_NOT_AUTHORIZED}")
            _write_outputs(False, REASON_NOT_AUTHORIZED, 0, "")
            return 0
        number = pull_request.get("number")
        if not isinstance(number, int) or isinstance(number, bool) or number <= 0:
            _notice(f"skip: {REASON_BAD_PR_NUMBER}")
            _write_outputs(False, REASON_BAD_PR_NUMBER, 0, "")
            return 0
        # Authorization always comes from fresh API state, never from the
        # event payload.
        pr = _fetch_pr(repo, number)
        proceed, reason, pr_number, sha = _decide(pr, label, expected_head_sha=None)
        if not proceed:
            _notice(f"skip: {reason}")
            _write_outputs(False, reason, 0, "")
            return 0
        _write_outputs(True, "", pr_number, sha)
        return 0

    raise GateError("event payload carries neither workflow_run nor pull_request")


def run_verify(pr_number: int, expected_sha: str, label: str) -> int:
    repo = _repo()
    try:
        pr = _fetch_pr(repo, pr_number)
    except GateError:
        print(
            "ERROR: could not re-fetch the PR before spending model compute; "
            "refusing to proceed.",
            file=sys.stderr,
        )
        return 2
    if pr.get("state") != "open":
        print("ERROR: PR is no longer open; refusing to proceed.", file=sys.stderr)
        return 3
    if not _is_cross_repository(pr):
        print("ERROR: PR is no longer cross-repository; refusing to proceed.", file=sys.stderr)
        return 3
    if not _has_label(pr, label):
        print(
            f"ERROR: the '{label}' label is no longer present; refusing to proceed.",
            file=sys.stderr,
        )
        return 3
    current_sha = pr.get("head", {}).get("sha")
    if not isinstance(current_sha, str) or not SHA_RE.fullmatch(current_sha):
        print("ERROR: current head SHA unusable; refusing to proceed.", file=sys.stderr)
        return 2
    if current_sha != expected_sha:
        print(
            f"ERROR: PR head advanced past reviewed commit {expected_sha}; "
            "not reviewing a superseded head.",
            file=sys.stderr,
        )
        return 3
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)

    gate = sub.add_parser("gate", help="decide whether the fork review may run")
    gate.add_argument("--event-file", default=os.environ.get("GITHUB_EVENT_PATH", ""))
    gate.add_argument("--label", default=LABEL_DEFAULT)

    verify = sub.add_parser("verify", help="re-verify head SHA before model work")
    verify.add_argument("--pr-number", type=int, required=True)
    verify.add_argument("--expected-sha", required=True)
    verify.add_argument("--label", default=LABEL_DEFAULT)

    args = parser.parse_args(argv)

    if args.command == "gate":
        if not args.event_file:
            raise GateError("no event payload available (--event-file or GITHUB_EVENT_PATH)")
        if not LABEL_RE.fullmatch(args.label):
            raise GateError("label name malformed")
        return run_gate(args.event_file, args.label)

    if not SHA_RE.fullmatch(args.expected_sha):
        raise GateError("--expected-sha must be a 40-hex commit SHA")
    if not LABEL_RE.fullmatch(args.label):
        raise GateError("label name malformed")
    return run_verify(args.pr_number, args.expected_sha, args.label)


def cli() -> int:
    try:
        return main()
    except GateError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(cli())
