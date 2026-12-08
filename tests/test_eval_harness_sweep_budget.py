#!/usr/bin/env python3
"""Regression tests for the sweep wall-clock budget (#1946).

A scheduled sweep that outlives its CI job is cancelled before it writes
its report, so every completed run's evidence is lost and the weekly
summary silently skips. The harness now stops LAUNCHING new reviews at
EVAL_SWEEP_BUDGET_SEC and still writes the partial report, marking the
remainder not-attempted. These tests pin both sweep loops (fixture
corpus via main() and real-PR corpus via run_real_pr_corpus) with a
fake clock and a fake review executor — no provider, no node.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

_ROOT = Path(__file__).resolve().parent.parent
_SCRIPTS_DIR = _ROOT / "scripts"
if str(_SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPTS_DIR))

from eval_harness import (
    RealPRCorpus,
    RealPRDefect,
    RealPRScenario,
    ReviewRun,
    _engine_identity_from_marker,
    _sweep_budget_sec,
    main,
    run_real_pr_corpus,
)

GOOD_SHA = "0123456789abcdef0123456789abcdef01234567"


def _fake_clock(monkeypatch) -> dict:
    """A controllable clock for eval_harness; the faked executor advances it."""
    state = {"t": 0.0}

    def fake_monotonic() -> float:
        return state["t"]

    monkeypatch.setattr("eval_harness.time.monotonic", fake_monotonic)
    return state


def _fake_executor(state: dict, step: float, model_used: str = ""):
    calls: list[str] = []

    def fake_run_review_for_pr(pr_entry, mode, work_dir, model_config, **kwargs):
        calls.append(f"{pr_entry['repo_full_name']}#{pr_entry['number']}:{mode}")
        state["t"] += step
        return ReviewRun(
            mode=mode,
            pr_number=pr_entry["number"],
            repo_full_name=pr_entry["repo_full_name"],
            verdict="approve",
            review_markdown="No blocking findings.",
            model_used=model_used,
        )

    return fake_run_review_for_pr, calls


def _real_pr_corpus() -> RealPRCorpus:
    vuln = RealPRScenario(
        id="v1", repo_full_name="acme/repo", number=1, head_sha=GOOD_SHA,
        expected_clean=False, defect=RealPRDefect("d", "a.py", None, "major"),
    )
    clean = RealPRScenario(
        id="c1", repo_full_name="acme/repo", number=2, head_sha=GOOD_SHA,
        expected_clean=True, defect=None,
    )
    return RealPRCorpus(vulnerable=[vuln], clean=[clean])


def _write_fixture_corpus(tmp_path: Path) -> Path:
    corpus = {"benchmark_corpus": [
        {"number": 1, "repo_full_name": "acme/repo",
         "url": "https://github.com/acme/repo/pull/1", "known_findings": []},
        {"number": 2, "repo_full_name": "acme/repo",
         "url": "https://github.com/acme/repo/pull/2", "known_findings": []},
    ]}
    path = tmp_path / "corpus.json"
    path.write_text(json.dumps(corpus), encoding="utf-8")
    return path


class TestRealPRSweepBudget:
    def test_budget_stops_launching_and_records_coverage(
        self, monkeypatch, tmp_path
    ):
        state = _fake_clock(monkeypatch)
        executor, calls = _fake_executor(state, step=50.0)
        monkeypatch.setattr("eval_harness.run_review_for_pr", executor)
        monkeypatch.setenv("EVAL_SWEEP_BUDGET_SEC", "60")

        report = run_real_pr_corpus(
            _real_pr_corpus(), ["tools_off"], tmp_path, {}, runs_per_mode=2
        )

        # Two launches burn the 60s budget; the second scenario never runs.
        assert calls == ["acme/repo#1:tools_off"] * 2
        meta = report["metadata"]
        assert meta["planned_runs"] == 4
        assert meta["not_attempted_runs"] == 2
        assert meta["not_attempted_runs_by_mode"] == {"tools_off": 2}
        assert meta["sweep_budget_exhausted"] is True
        mm = report["mode_summary"]["tools_off"]
        assert mm["vulnerable_total"] == 2
        assert mm["clean_total"] == 0
        # A mode with zero completed clean runs must yield null, not a
        # ZeroDivisionError or a fake 0.0.
        assert mm["false_positive_rate"] is None

    def test_unbounded_sweep_attempts_everything(
        self, monkeypatch, tmp_path
    ):
        state = _fake_clock(monkeypatch)
        executor, calls = _fake_executor(state, step=50.0)
        monkeypatch.setattr("eval_harness.run_review_for_pr", executor)
        monkeypatch.delenv("EVAL_SWEEP_BUDGET_SEC", raising=False)

        report = run_real_pr_corpus(
            _real_pr_corpus(), ["tools_off"], tmp_path, {}, runs_per_mode=2
        )

        assert len(calls) == 4
        meta = report["metadata"]
        assert meta["planned_runs"] == 4
        assert meta["not_attempted_runs"] == 0
        assert "not_attempted_runs_by_mode" not in meta
        assert "sweep_budget_exhausted" not in meta


class TestFixtureCorpusSweepBudget:
    def _run_main(
        self,
        monkeypatch,
        tmp_path,
        budget: str | None,
        model_used: str = "",
        modes: list[str] | None = None,
        runs_per_mode: int = 2,
    ):
        state = _fake_clock(monkeypatch)
        executor, calls = _fake_executor(state, step=50.0, model_used=model_used)
        monkeypatch.setattr("eval_harness.run_review_for_pr", executor)
        if budget is None:
            monkeypatch.delenv("EVAL_SWEEP_BUDGET_SEC", raising=False)
        else:
            monkeypatch.setenv("EVAL_SWEEP_BUDGET_SEC", budget)
        out = tmp_path / "report.json"
        monkeypatch.setattr(sys, "argv", [
            "eval_harness.py",
            "--corpus", str(_write_fixture_corpus(tmp_path)),
            "--modes", *(modes or ["tools_off"]),
            "--runs-per-mode", str(runs_per_mode),
            "--output", str(out),
        ])
        rc = main()
        report = json.loads(out.read_text(encoding="utf-8"))
        return rc, calls, report

    def test_budget_stops_launching_and_still_writes_report(
        self, monkeypatch, tmp_path
    ):
        rc, calls, report = self._run_main(monkeypatch, tmp_path, budget="60")

        assert calls == ["acme/repo#1:tools_off"] * 2
        meta = report["metadata"]
        assert meta["planned_runs"] == 4
        assert meta["not_attempted_runs"] == 2
        assert meta["not_attempted_runs_by_mode"] == {"tools_off": 2}
        assert meta["sweep_budget_exhausted"] is True
        # Partial coverage with completed runs is not the #711 zero-completed
        # failure: the sweep exits 0 with a report on disk.
        assert rc == 0

    def test_budget_stop_discloses_unequal_mode_coverage(
        self, monkeypatch, tmp_path
    ):
        """The serial sweep truncates the later mode arm: the report must
        show the per-mode gap, not only the aggregate (#1946 review)."""
        rc, calls, report = self._run_main(
            monkeypatch,
            tmp_path,
            budget="120",
            modes=["tools_off", "native_loop"],
            runs_per_mode=1,
        )

        # Launch order is PR -> mode: pr1/tools_off (t=50), pr1/native_loop
        # (t=100), pr2/tools_off (t=150); pr2/native_loop is never launched.
        assert calls == [
            "acme/repo#1:tools_off",
            "acme/repo#1:native_loop",
            "acme/repo#2:tools_off",
        ]
        meta = report["metadata"]
        assert meta["planned_runs"] == 4
        assert meta["not_attempted_runs"] == 1
        assert meta["not_attempted_runs_by_mode"] == {
            "tools_off": 0,
            "native_loop": 1,
        }
        assert rc == 0

    def test_unbounded_sweep_runs_everything(self, monkeypatch, tmp_path):
        rc, calls, report = self._run_main(monkeypatch, tmp_path, budget=None)

        assert len(calls) == 4
        meta = report["metadata"]
        assert meta["planned_runs"] == 4
        assert meta["not_attempted_runs"] == 0
        assert "not_attempted_runs_by_mode" not in meta
        assert "sweep_budget_exhausted" not in meta
        assert rc == 0

    def test_selected_profile_recorded_in_metadata(self, monkeypatch, tmp_path):
        monkeypatch.setenv("AI_MODEL", "local-eval-model")
        monkeypatch.setenv("AI_API_FORMAT", "openai")
        _rc, _calls, report = self._run_main(monkeypatch, tmp_path, budget=None)

        meta = report["metadata"]
        assert meta["model"] == "local-eval-model"
        assert meta["api_format"] == "openai"
        # The fake executor wrote no analysis_engine marker, so the profile
        # is what the harness configured, and the report says so.
        assert meta["engine_provenance"] == "configured"

    def test_engine_identity_prefers_the_observed_marker(
        self, monkeypatch, tmp_path
    ):
        monkeypatch.setenv("AI_MODEL", "configured-model")
        monkeypatch.setenv("AI_API_FORMAT", "openai")
        _rc, _calls, report = self._run_main(
            monkeypatch,
            tmp_path,
            budget=None,
            model_used="local-eval-model@http://127.0.0.1:4317/v1 (anthropic)",
        )

        meta = report["metadata"]
        assert meta["model"] == "local-eval-model"
        assert meta["api_format"] == "anthropic"
        assert meta["engine_provenance"] == "observed"
        # The endpoint is operator configuration: the metadata identity is the
        # model plus the wire family, never the URL the run dialed (#1417).
        assert not any("127.0.0.1" in json.dumps(value) for value in meta.values())

    def test_real_pr_sweep_records_the_observed_engine(self, monkeypatch, tmp_path):
        state = _fake_clock(monkeypatch)
        executor, _calls = _fake_executor(
            state, step=1.0,
            model_used="local-eval-model@http://127.0.0.1:4317/v1 (openai)",
        )
        monkeypatch.setattr("eval_harness.run_review_for_pr", executor)
        monkeypatch.delenv("EVAL_SWEEP_BUDGET_SEC", raising=False)

        report = run_real_pr_corpus(
            _real_pr_corpus(), ["tools_off"], tmp_path, {}, runs_per_mode=1
        )

        meta = report["metadata"]
        assert meta["model"] == "local-eval-model"
        assert meta["api_format"] == "openai"
        assert meta["engine_provenance"] == "observed"


class TestEngineIdentityParsing:
    @pytest.mark.parametrize(
        ("marker", "model", "api_format"),
        [
            ("model-a@http://127.0.0.1:8080/v1 (openai)", "model-a", "openai"),
            ("model-a@https://api.anthropic.com (anthropic)", "model-a", "anthropic"),
            # A routed run annotates the marker after the format group.
            (
                "model-a@http://h:1/v1 (openai) — escalated (primary_requested)",
                "model-a",
                "openai",
            ),
            (
                "model-a@http://h:1/v1 (openai) — fallback (primary failed)",
                "model-a",
                "openai",
            ),
            # The #1428 fail-closed placeholder endpoint keeps its shape.
            ("model-a@<redacted-endpoint-URL> (openai)", "model-a", "openai"),
            # A model identifier carrying its own '@' still splits at the URL.
            ("owner@org-model@http://h:1/v1 (openai)", "owner@org-model", "openai"),
            # Nothing to observe: the caller falls back to configuration.
            ("", "", ""),
            ("model-without-endpoint (openai)", "", "openai"),
            ("model-a@http://h:1/v1", "model-a", ""),
        ],
    )
    def test_marker_parsing(self, marker, model, api_format):
        assert _engine_identity_from_marker(marker) == (model, api_format)


class TestSweepBudgetSecParsing:
    @pytest.mark.parametrize(
        ("raw", "expected"),
        [(None, None), ("", None), ("0", None), ("-5", None),
         ("abc", None), ("45", 60), ("4200", 4200)],
    )
    def test_env_parsing(self, monkeypatch, raw, expected):
        if raw is None:
            monkeypatch.delenv("EVAL_SWEEP_BUDGET_SEC", raising=False)
        else:
            monkeypatch.setenv("EVAL_SWEEP_BUDGET_SEC", raw)
        assert _sweep_budget_sec() == expected
