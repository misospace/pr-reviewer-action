#!/usr/bin/env python3
"""Render the weekly eval-harness regression summary (#472, #715).

Consumes a JSON report produced by ``scripts/eval_harness.py`` and renders
the scheduled sweep's Markdown summary for ``GITHUB_STEP_SUMMARY`` and the
tracking issue. The tracking issue is passed by the workflow
(``--post-issue``); the live tracker is issue #1801. Issue #472 closed in
August 2026 and must not stay the destination for the weekly telemetry
(#1799). The per-mode pass rate is read from the canonical
generated-report shape ``report["mode_summary"][mode]`` — the harness's
headline field is ``capability_pass_rate`` (issue #715: the summary used to
read ``report["modes"][mode]["pass_rate"]``, a structure the producer has
never emitted, so every mode rendered as an unknown ``❓`` rate).

The summary separates the two ways a sweep can fail (#1799):
  - an operational failure (the replay input did not materialize, or the
    runtime refused to review) says nothing about review quality,
  - an assertion failure (the review ran and the expected evidence did not
    show up) is the number that tracks review quality.

Compatibility is explicit, never silent:
  - ``capability_pass_rate`` is the canonical field; a block that carries a
    literal ``pass_rate`` key instead (an older/planned field name) is
    honoured as an explicit legacy fallback.
  - A mode listed in ``metadata.modes_tested`` with no ``mode_summary``
    block renders a loud "no per-mode summary block" line.
  - A ``None`` rate renders as ``n/a (no capability checks scored ...)``
    rather than a bare unknown.
  - A non-numeric rate renders as unreadable rather than being coerced.
  - ``metadata.total_prs`` is canonical; ``pr_count`` is honoured as an
    explicit legacy alias.
  - The operational counters are optional: a report from an older harness
    has none, and the summary then omits those lines.

Rendering is deterministic: the run stamp is an input (the workflow passes
the wall-clock time; tests pass a fixed one), so identical report + stamp
produce byte-identical output.

The #711 all-runs-error behavior is preserved: when zero harness runs
completed, the summary is still written (and the tracking comment posted)
and the process then exits 1, so the evidence stays visible on a red run.
A missing report is now the same kind of failure, not a silent skip: a
scheduled sweep without a report published no rates (#1946). When the
harness stopped early on its sweep budget, ``metadata.not_attempted_runs``
/ ``metadata.sweep_budget_exhausted`` render as an explicit coverage
warning (#1946).

The tracking comment is written through ``pr_reviewer.forge`` — the
configured forge capability — so the credential rides only the
``Authorization`` header, redirects are refused, and a plaintext-HTTP base
URL for a host that is not loopback is refused before any byte goes out
(#1407). This script hand-rolls no forge request of its own.
"""

from __future__ import annotations

import argparse
import datetime
import json
import os
import re
import sys
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
ROOT = SCRIPT_DIR.parent
for _p in (str(ROOT), str(SCRIPT_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from pr_reviewer.forge import ForgeClient, ForgeError  # noqa: E402

# Below this capability pass rate a mode is flagged with a warning emoji
# (matches the runbook's "a pass rate below 0.95 should block the release").
PASS_RATE_GREEN_THRESHOLD = 0.95

# Per-request budget for the tracking comment. The comment is best-effort,
# so it must not hold the scheduled sweep for long.
TRACKING_COMMENT_TIMEOUT_SEC = 15

# ``GITHUB_REPOSITORY`` is an owner/name pair. The shape is checked
# strictly so a value carrying a query, a fragment, or a traversal segment
# can never reshape the request path the capability builds. The character
# class alone would match the dot segments ``.`` and ``..``, so
# :func:`_is_repo_slug` rejects them explicitly: ``owner/..`` is not a
# repository, it is path traversal into a different API path.
REPO_PATTERN = re.compile(r"^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$")


def _is_repo_slug(value: str) -> bool:
    """True only for an ``owner/name`` pair with no dot-only segment.

    ``.`` and ``..`` are legal matches for the shape regex but resolve to
    traversal segments in the request path, so they are refused here.
    Mixed segments such as ``a..b`` are ordinary repository names and
    stay accepted.
    """
    if not REPO_PATTERN.match(value):
        return False
    return all(segment not in {".", ".."} for segment in value.split("/"))



def count_completed_runs(report: dict[str, Any]) -> int:
    """The report's completed-run count, tolerating pre-#711 reports.

    Mirrors ``count_completed_runs`` in ``scripts/eval_harness.py``: prefers
    ``metadata.completed_runs``; when absent (a report written by an older
    harness) falls back to summing ``mode_summary[*].successful_runs``.
    """
    metadata = report.get("metadata")
    completed: Any = (
        metadata.get("completed_runs") if isinstance(metadata, dict) else None
    )
    if isinstance(completed, bool) or not isinstance(completed, int):
        completed = sum(
            block.get("successful_runs", 0)
            for block in report.get("mode_summary", {}).values()
            if isinstance(block, dict)
            and isinstance(block.get("successful_runs", 0), int)
        )
    return completed


def all_runs_errored(report: dict[str, Any]) -> bool:
    """True when the sweep completed zero runs (issue #711 failure shape)."""
    return count_completed_runs(report) == 0


def _int_counter(value: Any) -> int | None:
    """An integer counter, or None when the field is absent or unreadable."""
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    return value


def _failure_counts(
    report: dict[str, Any],
) -> tuple[int, int, int, int, int]:
    """The operational/assertion split of a sweep (#1799, #1946).

    Returns ``(replay_failures, admission_skips, assertion_failures,
    no_assessments, unknown_dispositions)``:

      - a replay failure is a run whose pinned replay input did not
        materialize, so the reviewer never saw the scenario,
      - an admission skip is a run the runtime refused to review,
      - an assertion failure is a completed run that reviewed the scenario
        without the expected evidence; only this one tracks review quality,
      - a no-assessment run finished but abstained (a model-unavailable
        notice or an unavailable/unreadable disposition left no review),
      - an unknown-disposition run reviewed but left a materially relevant
        question unresolved (the runtime's `partial` projection).

    The counters are optional. A report from a harness that predates them
    falls back to the per-mode blocks, and then to zero.
    """
    metadata = _metadata(report)
    mode_summary = report.get("mode_summary")
    mode_summary = mode_summary if isinstance(mode_summary, dict) else {}

    def total(metadata_key: str, mode_key: str) -> int:
        value = _int_counter(metadata.get(metadata_key))
        if value is not None:
            return value
        return sum(
            _int_counter(block.get(mode_key)) or 0
            for block in mode_summary.values()
            if isinstance(block, dict)
        )

    return (
        total("replay_failed_runs", "replay_failures"),
        total("admission_skipped_runs", "admission_skips"),
        total("assertion_failed_runs", "capability_failures"),
        total("no_assessment_runs", "no_assessment"),
        total("unknown_disposition_runs", "unknown_dispositions"),
    )


def _mode_pass_rate(block: dict[str, Any]) -> tuple[float | None, str | None]:
    """Resolve a mode block's headline pass rate.

    Returns ``(rate, note)``: a numeric rate with a ``None`` note, or
    ``None`` with an explanatory note. The canonical field is
    ``capability_pass_rate``; a literal ``pass_rate`` key is an explicit
    legacy fallback. Anything else (missing, ``None``, non-numeric) degrades
    to ``None`` plus a note instead of being silently coerced (#715).
    """
    rate: Any = block.get("capability_pass_rate")
    source = "capability_pass_rate"
    if rate is None and "pass_rate" in block:
        rate = block["pass_rate"]
        source = "pass_rate (legacy field)"
    if rate is None:
        return None, None
    if isinstance(rate, bool) or not isinstance(rate, (int, float)):
        return None, f"pass_rate unreadable ({source}={rate!r} is not a number)"
    return float(rate), None


def _metadata(report: dict[str, Any]) -> dict[str, Any]:
    metadata = report.get("metadata")
    return metadata if isinstance(metadata, dict) else {}


def _modes_tested(report: dict[str, Any], metadata: dict[str, Any]) -> list[str]:
    """The modes to summarise, in deterministic order.

    Canonical source is ``metadata.modes_tested``. When absent (a legacy
    report), the ``mode_summary`` keys are used explicitly so a legacy
    report still degrades to a complete, sorted listing.
    """
    modes = metadata.get("modes_tested")
    if isinstance(modes, list) and modes:
        return [str(mode) for mode in modes]
    mode_summary = report.get("mode_summary")
    if isinstance(mode_summary, dict):
        return sorted(str(mode) for mode in mode_summary)
    return []


def render_weekly_summary(report: dict[str, Any], run_stamp: str) -> str:
    """Render the weekly summary body. Pure and deterministic.

    ``run_stamp`` is rendered verbatim on the run line (the CLI default
    stamps the current UTC time; tests pass a fixed value so the output is
    byte-reproducible).
    """
    metadata = _metadata(report)
    mode_summary = report.get("mode_summary")
    mode_summary = mode_summary if isinstance(mode_summary, dict) else {}

    modes = _modes_tested(report, metadata)

    summary_lines: list[str] = ["## Weekly eval-harness regression summary", ""]
    summary_lines.append(f"_Run: {run_stamp}_")
    summary_lines.append("")
    summary_lines.append(
        f"- **Modes tested:** {', '.join(modes) if modes else '_none reported_'}"
    )

    prs = metadata.get("total_prs")
    if prs is None:
        # Legacy alias: ``pr_count`` (never emitted by the producer, honoured
        # only if an older report variant carried it).
        prs = metadata.get("pr_count")
    summary_lines.append(f"- **PRs evaluated:** {prs if prs is not None else 'n/a'}")

    # Zero completed runs means every pass rate is undefined — the job
    # must fail rather than publish a success summary (issue #711).
    # Prefers metadata.completed_runs; falls back to summing
    # mode_summary successful_runs for pre-#711 reports.
    completed_runs = count_completed_runs(report)
    total_runs = metadata.get("total_runs")
    if isinstance(total_runs, int) and not isinstance(total_runs, bool):
        summary_lines.append(f"- **Runs completed:** {completed_runs}/{total_runs}")

    # #1946: a sweep stopped by its budget reviewed less than it planned;
    # the summary must state the missing coverage instead of letting a
    # partial sweep read as a full one.
    not_attempted = _int_counter(metadata.get("not_attempted_runs"))
    budget_stopped = metadata.get("sweep_budget_exhausted") is True
    if budget_stopped or (not_attempted or 0) > 0:
        shown = not_attempted if not_attempted is not None else "unknown"
        # The serial sweep can truncate the mode arms unevenly; when the
        # harness disclosed the per-mode gap, render which arm lost coverage.
        by_mode_raw = metadata.get("not_attempted_runs_by_mode")
        detail = ""
        if isinstance(by_mode_raw, dict) and by_mode_raw:
            per_mode = ", ".join(
                f"{mode} {value}"
                for mode, value in by_mode_raw.items()
                if isinstance(value, int) and not isinstance(value, bool)
            )
            if per_mode:
                detail = f"; by mode: {per_mode}"
        summary_lines.append(
            f"- ⚠️ **Sweep coverage:** {shown} planned run(s) not attempted "
            f"(sweep budget{detail}); rates below cover only the attempted runs"
        )

    # #1799: an operational failure and an eval assertion are different
    # facts. The first says the sweep never exercised the reviewer. The
    # second says the reviewer ran and missed the expected evidence.
    (
        replay_failures,
        admission_skips,
        assertion_failures,
        no_assessments,
        unknown_dispositions,
    ) = _failure_counts(report)
    if replay_failures:
        summary_lines.append(
            f"- **Replay failures:** {replay_failures} run(s) did not materialize "
            "their pinned input, so they say nothing about review quality"
        )
    if admission_skips:
        summary_lines.append(
            f"- **Admission skips:** {admission_skips} run(s) were refused before "
            "the review, so they say nothing about review quality"
        )
    if no_assessments:
        summary_lines.append(
            f"- **No-assessment runs:** {no_assessments} run(s) finished without a "
            "gradeable review (an availability notice or an unavailable "
            "disposition), so they say nothing about review quality"
        )
    if unknown_dispositions:
        summary_lines.append(
            f"- **Unknown dispositions:** {unknown_dispositions} run(s) reviewed "
            "but left a materially relevant question unresolved, so they "
            "answered no verdict question"
        )
    if assertion_failures:
        summary_lines.append(
            f"- **Assertion failures:** {assertion_failures} run(s) reviewed the "
            "scenario without the expected evidence"
        )

    any_regression = False
    for mode in modes:
        block = mode_summary.get(mode)
        if not isinstance(block, dict):
            summary_lines.append(
                f"- ⚠️ **{mode}** no per-mode summary block in report"
            )
            continue

        rate, note = _mode_pass_rate(block)
        if note is not None:
            # Malformed rate: say so instead of guessing (issue #715).
            summary_lines.append(f"- ❓ **{mode}** {note}")
        elif rate is None:
            summary_lines.append(
                f"- ❓ **{mode}** pass_rate=n/a (no capability checks scored "
                "for this mode)"
            )
        else:
            emoji = (
                "✅"
                if rate >= PASS_RATE_GREEN_THRESHOLD
                else "⚠️"
            )
            summary_lines.append(f"- {emoji} **{mode}** pass_rate={rate}")

        # Regression data lives in the same per-mode block. Generated
        # reports carry none today; the field is honoured only when a
        # report explicitly provides it, so the summary can never claim a
        # regression from a structure that does not hold one (#715).
        if "regressions" in block:
            regressions = block["regressions"]
            if isinstance(regressions, list) and regressions:
                any_regression = True
                summary_lines.append(
                    f"  - regressions: {', '.join(str(r) for r in regressions)}"
                )
            elif not isinstance(regressions, list):
                summary_lines.append(
                    "  - regressions: unreadable in report (expected a list)"
                )

    if any_regression:
        summary_lines.append("")
        summary_lines.append(
            "> ⚠️ One or more modes show regressions vs. last weekly baseline."
        )

    if all_runs_errored(report):
        if replay_failures and not admission_skips:
            cause = (
                "Every harness run failed to materialize its pinned replay input; "
                "no pass rates exist. Failing the job (issue #711)."
            )
        elif admission_skips and not replay_failures:
            cause = (
                "Every harness run was refused before the review; no pass rates "
                "exist. Failing the job (issue #711)."
            )
        elif no_assessments and not replay_failures and not admission_skips:
            cause = (
                "Every harness run abstained without a gradeable review; no "
                "pass rates exist. Failing the job (issue #711)."
            )
        elif (
            unknown_dispositions
            and not replay_failures
            and not admission_skips
            and not no_assessments
        ):
            cause = (
                "Every harness run left a materially relevant question "
                "unresolved; no pass rates exist. Failing the job (issue #711)."
            )
        else:
            cause = (
                "Every harness run errored; no pass rates exist. "
                "Failing the job (issue #711)."
            )
        summary_lines.append("")
        summary_lines.append(f"> ❌ {cause}")

    return "\n".join(summary_lines)


def _utc_stamp() -> str:
    """The default run stamp: current UTC time, second precision."""
    now = datetime.datetime.now(datetime.timezone.utc)
    return now.strftime("%Y-%m-%dT%H:%M:%SZ")


def _post_tracking_comment(body: str, issue_number: int) -> None:
    """Best-effort post of the summary to the tracking issue.

    The issue number comes from the caller's ``--post-issue`` argument
    (the workflow passes the live tracker issue explicitly). The write
    goes through ``pr_reviewer.forge.ForgeClient`` — the configured forge
    capability — so the credential rides only the ``Authorization``
    header, redirects are refused, and a configured base URL that uses
    plaintext HTTP for a host that is not loopback is refused before any
    byte goes out (#1407).

    Never raises: a tracker outage must not fail the whole job just for
    the comment (the step summary itself is the primary surface).
    """
    # The capability resolves the credential itself (GITHUB_TOKEN, then
    # GH_TOKEN); this check only decides whether to skip the comment.
    token = os.environ.get("GITHUB_TOKEN", "") or os.environ.get("GH_TOKEN", "")
    gh_repo = os.environ.get("GITHUB_REPOSITORY", "")
    if not token or not gh_repo:
        print(
            "GITHUB_TOKEN/GH_TOKEN and GITHUB_REPOSITORY unavailable; "
            "skipping the tracking-issue comment.",
            file=sys.stderr,
        )
        return
    if not _is_repo_slug(gh_repo):
        print(
            "GITHUB_REPOSITORY is not an owner/name pair; skipping the "
            "tracking-issue comment.",
            file=sys.stderr,
        )
        return
    try:
        client = ForgeClient(timeout_sec=TRACKING_COMMENT_TIMEOUT_SEC)
    except ForgeError as exc:
        # An unusable base URL is refused here, before any byte goes out.
        print(f"Failed to post the summary comment: {exc}", file=sys.stderr)
        return
    path = f"/repos/{gh_repo}/issues/{issue_number}/comments"
    try:
        client.post(path, {"body": body})
    except ForgeError as exc:
        # The capability's error strings are fixed and credential-free. The
        # write did not complete cleanly: either the request failed, or the
        # forge answered with a body the capability could not decode. The
        # comment may exist in the second case, so the message reports what
        # is known rather than claiming the comment is gone.
        print(
            f"The summary comment did not post cleanly: {exc}",
            file=sys.stderr,
        )
        return
    except Exception as exc:  # noqa: BLE001 - best-effort by contract
        # Name the exception type only: raw exception text can carry
        # attacker-controlled bytes from a hostile forge into the log.
        print(
            f"The summary comment did not post cleanly: {type(exc).__name__}",
            file=sys.stderr,
        )
        return
    print(f"Posted the regression summary to issue #{issue_number}.")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=(
            "Render the weekly eval-harness regression summary from a "
            "scripts/eval_harness.py report (#472, #715, #1799)."
        )
    )
    parser.add_argument(
        "--report",
        type=Path,
        required=True,
        help="Path to the generated eval report JSON",
    )
    parser.add_argument(
        "--stamp",
        type=str,
        default=None,
        help=(
            "Run stamp rendered on the summary (default: current UTC time; "
            "pass a fixed value for reproducible output)"
        ),
    )
    parser.add_argument(
        "--post-issue",
        type=int,
        default=None,
        metavar="NUMBER",
        help=(
            "Also post the summary as a comment on this issue (best-effort; "
            "requires GITHUB_TOKEN and GITHUB_REPOSITORY; the scheduled "
            "sweep passes the live tracker issue)"
        ),
    )
    args = parser.parse_args(argv)

    report_path = args.report
    if not report_path.exists():
        # #1946: a scheduled sweep that produced no report never wrote its
        # rates; exiting 0 here let the loss pass silently. Fail loudly, and
        # say so on the step summary so the job page shows the reason (#711
        # evidence rule).
        cause = (
            f"> ❌ No eval report at {report_path}: the sweep never wrote one. "
            "Failing (issue #1946)."
        )
        step_summary = os.environ.get("GITHUB_STEP_SUMMARY")
        if step_summary:
            with open(step_summary, "a", encoding="utf-8") as fh:
                fh.write(cause + "\n")
        print(cause, file=sys.stderr)
        return 1

    report = json.loads(report_path.read_text(encoding="utf-8"))
    body = render_weekly_summary(report, args.stamp or _utc_stamp())

    # The step summary is written before the tracking comment and before
    # any failure exit, so the evidence stays visible on a red run (#711).
    step_summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if step_summary:
        with open(step_summary, "a", encoding="utf-8") as fh:
            fh.write(body + "\n")
    else:
        print(body)

    if args.post_issue is not None:
        _post_tracking_comment(body, args.post_issue)

    # Fail after the summary and tracking-issue comment are written, so
    # the evidence is still visible on a red run (issue #711).
    if all_runs_errored(report):
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
