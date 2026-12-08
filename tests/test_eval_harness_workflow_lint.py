"""Regression tests for the eval-harness CI workflow.

These guard against the CI ``validate`` failure recorded in the job log
referenced by issue #472, where ``rhysd/actionlint`` reported::

    .github/workflows/eval-harness.yaml:56:9: shellcheck reported issue in this
    script: SC2206:warning:9:64: Quote to prevent word splitting/globbing, or
    split robustly with mapfile or read -a [shellcheck]

The trigger was an unquoted ``$MODES`` expansion inside a bash array
assignment in the ``Run eval harness`` step. The fix was to split ``MODES``
into a real bash array with ``IFS=' ' read -ra`` and then expand it as
``"${MODES_ARR[@]}"`` when building the command. We assert on both the
structure (so future edits don't reintroduce the unquoted split) and on
shellcheck passing when the binary is available.
"""

from __future__ import annotations

import re
import shutil
import subprocess
import tempfile
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parent.parent
WORKFLOW = ROOT / ".github" / "workflows" / "eval-harness.yaml"


def _leading_spaces(line: str) -> int:
    return len(line) - len(line.lstrip(" "))


def _extract_run_block(step_name: str, workflow_text: str) -> str:
    """Return the literal shell body of the named step's ``run: |`` block."""
    lines = workflow_text.splitlines()
    target_name = None
    index = 0

    while index < len(lines):
        line = lines[index]
        stripped = line.strip()
        if stripped.startswith("- name:"):
            target_name = stripped.removeprefix("- name:").strip().strip("\"'")
        if target_name == step_name and stripped == "run: |":
            run_indent = _leading_spaces(line)
            block_lines: list[str] = []
            index += 1
            while index < len(lines):
                candidate = lines[index]
                if candidate.strip() and _leading_spaces(candidate) <= run_indent:
                    break
                block_lines.append(
                    candidate[run_indent + 2 :] if len(candidate) > run_indent + 1 else ""
                )
                index += 1
            return "\n".join(block_lines)
        index += 1

    raise AssertionError(f"step {step_name!r} not found in {WORKFLOW}")


def _replace_github_expressions(script: str) -> str:
    return re.sub(r"\$\{\{.*?\}\}", "GITHUB_EXPR", script, flags=re.DOTALL)


def test_eval_harness_workflow_exists() -> None:
    assert WORKFLOW.is_file(), (
        f"{WORKFLOW} must exist so the eval harness is wired into CI (issue #472)"
    )


def test_run_eval_harness_step_forwards_selected_corpus() -> None:
    workflow_text = WORKFLOW.read_text(encoding="utf-8")
    run_block = _extract_run_block("Run eval harness", workflow_text)

    assert re.search(r"--corpus\s+\"\$CORPUS\"", run_block), (
        "the `Run eval harness` step must forward the selected corpus to the harness"
    )


def test_run_eval_harness_step_uses_robust_array_split() -> None:
    """The ``MODES`` input must be split via ``read -ra`` (SC2206-safe).

    Reject any regression that re-introduces the unquoted ``--modes $MODES``
    form inside an array assignment, which trips shellcheck in the CI
    ``validate`` job.
    """
    workflow_text = WORKFLOW.read_text(encoding="utf-8")
    run_block = _extract_run_block("Run eval harness", workflow_text)

    assert "IFS=' ' read -ra " in run_block, (
        "MODES must be split into a bash array with `IFS=' ' read -ra` "
        "to avoid shellcheck SC2206 in the `Run eval harness` step"
    )
    assert re.search(r"--modes\s+\$\{?MODES\b", run_block) is None, (
        "the `Run eval harness` step must not use an unquoted --modes $MODES "
        "expansion inside an array assignment (SC2206)"
    )


@pytest.mark.skipif(shutil.which("shellcheck") is None, reason="shellcheck not installed")
def test_run_eval_harness_step_passes_shellcheck() -> None:
    """If shellcheck is available, the step must lint clean at warning level.

    actionlint bundles a shellcheck version that triggers a CI ``validate``
    failure on any warning, so a local shellcheck run at ``-S warning``
    faithfully reproduces the CI gate.
    """
    workflow_text = WORKFLOW.read_text(encoding="utf-8")
    run_block = _replace_github_expressions(_extract_run_block("Run eval harness", workflow_text))

    with tempfile.NamedTemporaryFile("w", suffix=".sh", encoding="utf-8") as handle:
        handle.write(run_block)
        handle.flush()
        result = subprocess.run(
            ["shellcheck", "-S", "warning", "-s", "bash", handle.name],
            text=True,
            capture_output=True,
            check=False,
        )

    assert result.returncode == 0, (
        f"`Run eval harness` step failed shellcheck (would break CI validate):\n"
        f"{result.stdout}\n{result.stderr}"
    )


def test_run_eval_harness_step_carries_no_credential_argument() -> None:
    """The harness must never be handed a credential as an argument (#1410).

    A secret in the harness' argv is visible to every other process on the
    runner and lands in the echoed command and the CI log. The step's env
    block already exports ``AI_API_KEY`` and ``GITHUB_TOKEN``, and the
    harness reads both from the environment, so the command array must
    carry neither flag nor interpolation.
    """
    workflow_text = WORKFLOW.read_text(encoding="utf-8")
    run_block = _extract_run_block("Run eval harness", workflow_text)

    command_array = re.search(r"CMD=\((.*?)\)\n", run_block, flags=re.DOTALL)
    assert command_array is not None, (
        "the `Run eval harness` step must build the harness command in a CMD array"
    )
    command = command_array.group(1)

    for flag in ("--api-key", "--github-token"):
        # The whole step, not just the command array: a second harness
        # invocation elsewhere in the step would leak the same way.
        assert flag not in run_block, (
            f"the `Run eval harness` step must not pass {flag} as an argument: "
            "credentials travel in the environment only"
        )
        assert flag not in command, (
            f"the `Run eval harness` step must not pass {flag} as an argument: "
            "credentials travel in the environment only"
        )
    for interpolation in ("$AI_API_KEY", "${AI_API_KEY}", "$GITHUB_TOKEN", "${GITHUB_TOKEN}"):
        assert interpolation not in run_block, (
            f"the `Run eval harness` step must not interpolate {interpolation} "
            "into the harness command: credentials travel in the environment only"
        )
        assert interpolation not in command, (
            f"the `Run eval harness` step must not interpolate {interpolation} "
            "into the harness command: credentials travel in the environment only"
        )


def test_summary_step_invokes_renderer_script() -> None:
    """The scheduled summary must render via scripts/eval_weekly_summary.py.

    Issue #715: the summary read per-mode pass rates from
    ``report["modes"][mode]["pass_rate"]`` — a structure the producer never
    emitted — inside an untestable inline heredoc. The rendering now lives
    in ``scripts/eval_weekly_summary.py``, which reads the canonical
    ``report["mode_summary"]`` shape and is pinned by
    ``tests/test_eval_weekly_summary.py`` against real generated-report
    fixtures.
    """
    workflow_text = WORKFLOW.read_text(encoding="utf-8")
    run_block = _extract_run_block("Summarize weekly run", workflow_text)

    assert "scripts/eval_weekly_summary.py" in run_block, (
        "the summary step must invoke scripts/eval_weekly_summary.py"
    )
    assert "--report" in run_block and "--post-issue" in run_block, (
        "the summary step must point the renderer at the report and at the "
        "tracking issue"
    )
    # #1799: the destination must be the live tracker issue, not the closed
    # implementation issue #472. The number comes from the workflow input so
    # a closed tracker can be replaced without editing the run block.
    assert "--post-issue 472" not in run_block, (
        "the weekly summary must not post to the closed issue #472"
    )
    assert '"$TELEMETRY_ISSUE"' in run_block, (
        "the weekly summary must post to the configured tracker issue"
    )
    assert "telemetry-issue" in workflow_text, (
        "the workflow must expose the tracker issue as an input"
    )


def test_weekly_tracker_issue_is_open() -> None:
    """The weekly summary destination must be an issue that stays open.

    The tracker is a live issue (#1801). The workflow carries the number as
    a default so the run block never hard-codes a closed implementation
    issue again.
    """
    workflow_text = WORKFLOW.read_text(encoding="utf-8")
    match = re.search(
        r"telemetry-issue:\s*\n\s*description:[^\n]*\n\s*required:[^\n]*\n\s*default:\s*\"(\d+)\"",
        workflow_text,
    )
    assert match is not None, "the workflow must declare a numeric tracker default"
    number = int(match.group(1))
    assert number != 472, "the tracker must not be the closed issue #472"


def test_renderer_fails_after_summary_on_all_errored() -> None:
    """The renderer keeps the #711 all-runs-error behavior.

    The script must derive the completed-run count from the report and exit
    nonzero when it is zero — after writing the step summary and posting
    the tracking-issue comment, so the evidence stays visible.
    """
    script_text = (ROOT / "scripts" / "eval_weekly_summary.py").read_text(
        encoding="utf-8"
    )

    assert "count_completed_runs" in script_text, (
        "the renderer must compute completed runs from the report"
    )
    assert "all_runs_errored" in script_text, (
        "the renderer must gate its failure on the all-errored decision"
    )
    assert "sys.exit(main())" in script_text, (
        "the renderer must propagate its exit code to the job"
    )
    assert "\n        return 1\n" in script_text and "\n    return 0\n" in script_text, (
        "missing-report and healthy sweeps must keep success exits"
    )
    # The failure decision must come after the summary is written, so a red
    # run still publishes its evidence.
    assert script_text.index("GITHUB_STEP_SUMMARY") < script_text.rindex(
        "all_runs_errored(report)"
    ), (
        "the all-errored decision must be reachable after the step summary "
        "is written"
    )


def _summary_step_condition() -> str:
    """The `if:` expression of the `Summarize weekly run` step."""
    workflow = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
    steps = workflow["jobs"]["run-eval-harness"]["steps"]
    summary = next(
        (s for s in steps if s.get("name") == "Summarize weekly run"), None
    )
    assert summary is not None, (
        "the `Summarize weekly run` step must exist in the eval-harness workflow"
    )
    return summary.get("if") or ""


def test_summary_step_still_runs_after_failed_harness_step() -> None:
    """The scheduled summary must not be skipped when the harness step failed.

    Issue #711 follow-up: the harness exits nonzero on an all-errored sweep,
    which would normally skip every later step — so the step summary and the
    #472 tracking comment would never be written on exactly the run that
    needs them. The step condition must therefore use ``!cancelled()``
    (run after failure, skip only on cancellation), and the summary step's
    own completed_runs guard supplies the failure afterwards.
    """
    condition = _summary_step_condition()

    assert "!cancelled()" in condition, (
        "the summary step must use `!cancelled()` so it still executes after "
        "a failed `Run eval harness` step (issue #711)"
    )
    assert "always()" not in condition, (
        "the summary step must not use bare `always()`, which would also run "
        "on cancelled runs"
    )


def test_summary_step_remains_schedule_only() -> None:
    """Non-scheduled (workflow_dispatch) runs must stay summary-free."""
    condition = _summary_step_condition()

    assert "github.event_name == 'schedule'" in condition, (
        "the summary step must keep the schedule-only gate so manual "
        "workflow_dispatch runs are unaffected"
    )


def _harness_step() -> dict:
    workflow = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
    steps = workflow["jobs"]["run-eval-harness"]["steps"]
    step = next((s for s in steps if s.get("name") == "Run eval harness"), None)
    assert step is not None, "the `Run eval harness` step must exist"
    return step


def test_record_job_start_step_precedes_the_harness_and_feeds_github_env() -> None:
    """The job-relative budget needs a timestamp written before any setup."""
    workflow = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
    steps = workflow["jobs"]["run-eval-harness"]["steps"]
    names = [s.get("name") for s in steps]
    assert "Record job start" in names, (
        "the job must record its start epoch before setup so the sweep "
        "budget can be job-relative (#1946)"
    )
    assert names.index("Record job start") < names.index("Run eval harness")
    record = steps[names.index("Record job start")]
    assert "JOB_START_EPOCH" in (record.get("run") or "")
    assert "GITHUB_ENV" in (record.get("run") or "")


def test_sweep_budget_is_job_relative_not_static() -> None:
    """A fixed sweep budget overruns the job when setup is slow (#1946).

    The budget must be computed in the step from JOB_START_EPOCH against
    the job's own timeout, keep an in-flight margin matching each event's
    per-review cap, and never be a static step-env value.
    """
    step = _harness_step()
    assert "EVAL_SWEEP_BUDGET_SEC" not in (step.get("env") or {}), (
        "EVAL_SWEEP_BUDGET_SEC must be computed job-relative, not pinned "
        "to a static value that setup time eats into"
    )
    run_block = _extract_run_block("Run eval harness", WORKFLOW.read_text(encoding="utf-8"))
    assert "JOB_START_EPOCH" in run_block, (
        "the sweep budget must subtract elapsed setup from the job limit"
    )
    assert "export EVAL_SWEEP_BUDGET_SEC" in run_block
    timeout = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))["jobs"][
        "run-eval-harness"
    ]["timeout-minutes"]
    assert str(int(timeout) * 60) in run_block, (
        "the budget arithmetic must use the job's own timeout in seconds"
    )
    # The in-flight margin must cover the worst-case per-review cap of
    # both events (600 scheduled / 1200 manual).
    assert "in_flight=600" in run_block and "in_flight=1200" in run_block


def test_sweep_budget_leaves_slack_below_the_job_limit() -> None:
    """Worst case must stay strictly under the job limit, never land on it (#1946).

    ``elapsed + budget + in_flight + report_tail`` has to leave real headroom:
    a slow report write or artifact upload that overruns the tail estimate must
    not push the job onto the 90-minute limit, where GitHub cancels the run and
    the just-written partial report is lost. A reserve that sums to exactly the
    limit (the prior head) is the regression this pins.
    """
    workflow_text = WORKFLOW.read_text(encoding="utf-8")
    run_block = _extract_run_block("Run eval harness", workflow_text)
    job_limit = (
        int(yaml.safe_load(workflow_text)["jobs"]["run-eval-harness"]["timeout-minutes"]) * 60
    )

    slack = re.search(r"^\s*slack=(\d+)\s*$", run_block, flags=re.MULTILINE)
    report_tail = re.search(r"^\s*report_tail=(\d+)\s*$", run_block, flags=re.MULTILINE)
    assert slack is not None, (
        "the sweep budget must reserve a named slack term so the worst case "
        "stays under the job limit instead of landing exactly on it (#1946)"
    )
    assert report_tail is not None, (
        "the report-write/upload tail must be a named term so the worst-case "
        "sum is auditable"
    )
    slack_s, tail_s = int(slack.group(1)), int(report_tail.group(1))
    assert slack_s > 0

    # The slack must actually be subtracted, not merely declared — otherwise
    # reintroducing `job - in_flight - tail - elapsed` (zero slack) would pass.
    formula = re.search(r"sweep_budget=\$\(\((.+?)\)\)", run_block)
    assert formula is not None
    assert re.search(r"-\s*slack\b", formula.group(1)), (
        "the sweep-budget formula must subtract the slack term, not just define it"
    )

    cap = re.search(r'sweep_budget" -gt (\d+)', run_block)
    cap_s = int(cap.group(1)) if cap else job_limit
    # Worst case, per event and across a range of setup times, must be strictly
    # under the job limit. The setup-guard path (< 60s) is skipped: it fails the
    # job before any sweep launches, so it cannot overrun.
    for in_flight in (600, 1200):
        for elapsed in (0, 300, 1200, 3000):
            uncapped = job_limit - in_flight - tail_s - slack_s - elapsed
            if uncapped < 60:
                continue
            sweep = min(uncapped, cap_s)
            worst = elapsed + sweep + in_flight + tail_s
            assert worst < job_limit, (
                f"worst case {worst}s (in_flight={in_flight}, elapsed={elapsed}) "
                f"reaches the {job_limit}s job limit; a slow report write/upload "
                "would be cancelled before the partial report lands"
            )


def test_report_upload_still_runs_after_failed_harness_step() -> None:
    """The eval-report artifact must upload even on an all-errored sweep.

    The harness writes the report before exiting nonzero (#711) precisely so
    this step can capture the per-run errors for debugging; that only works
    if the upload step keeps an always() condition.
    """
    workflow = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
    steps = workflow["jobs"]["run-eval-harness"]["steps"]
    upload = next(
        (s for s in steps if s.get("name") == "Upload eval-report.json"), None
    )
    assert upload is not None, "the report upload step must exist"
    assert "always()" in (upload.get("if") or ""), (
        "the report upload step must keep `if: always()` so the report "
        "written by a failing harness run is still captured"
    )