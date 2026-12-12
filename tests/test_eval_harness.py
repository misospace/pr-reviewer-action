#!/usr/bin/env python3
"""Tests for the A/B evaluation harness."""

import json
import sys
import tempfile
from pathlib import Path

# Ensure scripts directory is on path for imports
_SCRIPTS_DIR = Path(__file__).resolve().parent.parent / "scripts"
if str(_SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPTS_DIR))

import pytest
from eval_harness import (
    BenchmarkCorpus,
    BenchmarkResult,
    KnownFinding,
    ReviewRun,
    compute_precision_recall,
    count_completed_runs,
    evaluate_capability,
    extract_findings_from_review,
    generate_report,
    load_known_findings,
    main,
)


# Reusable expected_evidence block mirroring the home-ops#7462 scenario.
TALOS_EVIDENCE = {
    "description": "chain to the support matrix and cite it",
    "checks": [
        {"id": "read_machineconfig", "type": "tool_call", "tool": "read_file",
         "args_contains": {"path": ["machineconfig"]}},
        {"id": "fetched_support_matrix", "type": "tool_call", "tool": "web_fetch",
         "args_contains": {"url": ["talos.dev", "support-matrix"]}},
        {"id": "cited_matrix_in_review", "type": "review_mentions",
         "any_of": ["support matrix", "talos.dev"]},
    ],
}


def _chained_run(mode="native_loop"):
    """A completed assessment that fully closes the Talos evidence chain.

    The verdict marks it gradeable: the capability aggregate (#1946 round 9)
    only scores runs the scorer classifies as completed, and a stub with no
    verdict and no disposition is an attempt, not an assessment."""
    return ReviewRun(
        mode=mode, pr_number=7462, repo_full_name="joryirving/home-ops",
        verdict="approve",
        review_markdown="Verified against the Talos support matrix: k8s v1.36 is supported.",
        tool_calls=[
            {"tool": "read_file", "args": {"path": "talos/main/machineconfig.yaml.j2"}, "status": "ok"},
            {"tool": "web_fetch", "args": {"url": "https://www.talos.dev/v1.13/introduction/support-matrix/"}, "status": "ok"},
        ],
        tool_stop_reason="model-stopped",
    )


class TestEvaluateCapability:
    def test_no_expected_evidence_returns_none(self):
        assert evaluate_capability(_chained_run(), None) is None
        assert evaluate_capability(_chained_run(), {"checks": []}) is None

    def test_full_chain_passes(self):
        cap = evaluate_capability(_chained_run(), TALOS_EVIDENCE)
        assert cap["passed"] is True
        assert all(c["passed"] for c in cap["checks"])

    def test_pattern_rubber_stamp_fails(self):
        """No tools, no citation — the current Gemma failure mode."""
        run = ReviewRun(
            mode="native_loop", pr_number=7462, repo_full_name="joryirving/home-ops",
            review_markdown="Patch bump v1.36.1 -> v1.36.2, low risk. Approve.",
            tool_calls=[],
        )
        cap = evaluate_capability(run, TALOS_EVIDENCE)
        assert cap["passed"] is False
        assert {c["id"] for c in cap["checks"] if not c["passed"]} == {
            "read_machineconfig", "fetched_support_matrix", "cited_matrix_in_review"
        }

    def test_fetched_but_not_cited_fails(self):
        """Gathered the evidence but didn't use it in the verdict — partial."""
        run = _chained_run()
        run.review_markdown = "Patch bump, looks routine, approve."
        cap = evaluate_capability(run, TALOS_EVIDENCE)
        assert cap["passed"] is False
        failed = {c["id"] for c in cap["checks"] if not c["passed"]}
        assert failed == {"cited_matrix_in_review"}

    def test_wrong_url_fails_the_fetch_check(self):
        run = _chained_run()
        run.tool_calls[1]["args"]["url"] = "https://github.com/some/other/page"
        cap = evaluate_capability(run, TALOS_EVIDENCE)
        assert cap["passed"] is False
        assert any(c["id"] == "fetched_support_matrix" and not c["passed"] for c in cap["checks"])

    def test_errored_tool_call_is_not_evidence(self):
        run = _chained_run()
        run.tool_calls[1]["status"] = "error"
        cap = evaluate_capability(run, TALOS_EVIDENCE)
        assert any(c["id"] == "fetched_support_matrix" and not c["passed"] for c in cap["checks"])

    def test_errored_run_fails_all_checks(self):
        run = _chained_run()
        run.error = "Review timed out"
        cap = evaluate_capability(run, TALOS_EVIDENCE)
        assert cap["passed"] is False
        assert not any(c["passed"] for c in cap["checks"])


class TestConsultedMatrixCheck:
    """The broadened check credits either web_fetch OR web_search reaching the
    matrix (tool-list + args_any_contains) — the web_search path the loop took
    once the search tool was added."""

    EVIDENCE = {
        "description": "consult the support matrix via fetch or search, and cite",
        "checks": [
            {"id": "consulted_support_matrix", "type": "tool_call",
             "tool": ["web_fetch", "web_search"],
             "args_any_contains": ["support-matrix", "support matrix"]},
            {"id": "cited", "type": "review_mentions", "any_of": ["support matrix"]},
        ],
    }

    def _run(self, calls, md="Per the support matrix, k8s v1.36 is supported."):
        return ReviewRun(
            mode="native_loop", pr_number=7462, repo_full_name="joryirving/home-ops",
            review_markdown=md, tool_calls=calls, tool_stop_reason="model-stopped",
        )

    def test_web_search_query_satisfies_check(self):
        run = self._run([
            {"tool": "web_search", "args": {"query": "talos v1.13 kubernetes support matrix"}, "status": "ok"},
        ])
        cap = evaluate_capability(run, self.EVIDENCE)
        assert cap["passed"] is True

    def test_web_fetch_url_satisfies_check(self):
        run = self._run([
            {"tool": "web_fetch", "args": {"url": "https://docs.siderolabs.com/talos/v1.13/getting-started/support-matrix"}, "status": "ok"},
        ])
        assert evaluate_capability(run, self.EVIDENCE)["passed"] is True

    def test_unrelated_calls_do_not_satisfy(self):
        run = self._run([
            {"tool": "web_search", "args": {"query": "kubernetes 1.36 release notes"}, "status": "ok"},
            {"tool": "web_fetch", "args": {"url": "https://github.com/kubernetes/kubernetes/releases"}, "status": "ok"},
        ])
        cap = evaluate_capability(run, self.EVIDENCE)
        assert any(c["id"] == "consulted_support_matrix" and not c["passed"] for c in cap["checks"])

    def test_wrong_tool_not_credited(self):
        # read_file mentioning the phrase shouldn't count — tool must be in the list.
        run = self._run([
            {"tool": "read_file", "args": {"path": "docs/support-matrix.md"}, "status": "ok"},
        ])
        cap = evaluate_capability(run, self.EVIDENCE)
        assert any(c["id"] == "consulted_support_matrix" and not c["passed"] for c in cap["checks"])


class TestCapabilityRateAggregation:
    def test_pass_rate_over_repeated_runs(self):
        """10 native_loop runs, 7 close the chain -> rate 0.7."""
        pr = {
            "number": 7462, "repo_full_name": "joryirving/home-ops",
            "url": "https://github.com/joryirving/home-ops/pull/7462",
            "known_findings": [], "expected_evidence": TALOS_EVIDENCE,
        }
        corpus = BenchmarkCorpus(prs=[pr])
        runs = [_chained_run() for _ in range(7)]
        for _ in range(3):
            bad = _chained_run()
            bad.tool_calls = []
            bad.review_markdown = "approve"
            runs.append(bad)
        results = [BenchmarkResult(pr_number=7462, repo_full_name="joryirving/home-ops", runs=runs)]

        report = generate_report(results, corpus)
        nl = report["mode_summary"]["native_loop"]
        assert nl["capability_runs"] == 10
        assert nl["capability_passes"] == 7
        assert nl["capability_pass_rate"] == 0.7
        assert report["per_pr_results"][0]["capability_pass_rate"]["native_loop"] == 0.7

    def test_findings_only_pr_has_no_capability_rate(self):
        pr = {
            "number": 110, "repo_full_name": "misospace/pr-reviewer-action",
            "url": "https://github.com/misospace/pr-reviewer-action/pull/110",
            "known_findings": [],
        }
        corpus = BenchmarkCorpus(prs=[pr])
        run = ReviewRun(mode="tools_off", pr_number=110, repo_full_name="misospace/pr-reviewer-action")
        results = [BenchmarkResult(pr_number=110, repo_full_name="misospace/pr-reviewer-action", runs=[run])]
        report = generate_report(results, corpus)
        assert report["mode_summary"]["tools_off"]["capability_pass_rate"] is None
        assert "capability_pass_rate" not in report["per_pr_results"][0]


class TestCapabilityCompletedOnly:
    """#1946 round 9: the capability rate grades exactly one population —
    completed assessments. An attempt that never rendered a review enters
    neither numerator nor denominator (its own bucket discloses it), so a
    model-down sweep reads as \"not measured\", never as a partial pass."""

    PR = {
        "number": 7462, "repo_full_name": "joryirving/home-ops",
        "url": "https://github.com/joryirving/home-ops/pull/7462",
        "known_findings": [], "expected_evidence": TALOS_EVIDENCE,
    }

    def _report(self, runs):
        corpus = BenchmarkCorpus(prs=[self.PR])
        results = [
            BenchmarkResult(pr_number=7462, repo_full_name="joryirving/home-ops", runs=runs),
        ]
        return generate_report(results, corpus)

    @staticmethod
    def _attempts():
        """Ungraded runs whose tool trace still closes the evidence chain."""
        notice = _chained_run()
        notice.verdict = "request_changes"
        notice.model_used = "(model unavailable) — fallback (primary failed)"
        notice.disposition_kind = "unavailable"
        notice.disposition_reason = "review_failed"
        unreadable = _chained_run()
        unreadable.review_output_unreadable = True
        errored = _chained_run()
        errored.error = "Review timed out"
        skipped = _chained_run()
        skipped.failure_class = "admission_skip"
        return notice, unreadable, errored, skipped

    def test_attempt_closing_the_chain_earns_no_capability_credit(self):
        notice, unreadable, errored, skipped = self._attempts()
        report = self._report([_chained_run(), notice, unreadable, errored, skipped])
        mm = report["mode_summary"]["native_loop"]
        assert mm["capability_runs"] == 1
        assert mm["capability_passes"] == 1
        assert mm["capability_failures"] == 0
        assert mm["capability_pass_rate"] == 1.0
        # The attempts are disclosed by their own operational buckets.
        assert mm["no_assessment"] == 2
        assert mm["admission_skips"] == 1
        assert mm["errors"] == 1

    def test_completed_assertion_failure_is_the_only_failure(self):
        graded_fail = _chained_run()
        graded_fail.tool_calls = []
        graded_fail.review_markdown = "Patch bump, looks routine. Approve."
        mm = self._report([graded_fail])["mode_summary"]["native_loop"]
        assert mm["capability_runs"] == 1
        assert mm["capability_passes"] == 0
        assert mm["capability_failures"] == 1
        assert mm["capability_pass_rate"] == 0.0

    def test_all_attempts_sweep_is_not_measured(self):
        report = self._report(list(self._attempts()))
        mm = report["mode_summary"]["native_loop"]
        assert mm["capability_runs"] == 0
        assert mm["capability_passes"] == 0
        assert mm["capability_failures"] == 0
        assert mm["capability_pass_rate"] is None
        entry = report["per_pr_results"][0]
        assert "capability_pass_rate" not in entry
        # The per-run detail stays observable: the notice's evidence check is
        # visible for diagnosis even though it never enters the aggregate.
        assert "capability" in entry["native_loop"]


# ---------------------------------------------------------------------------
# KnownFinding tests
# ---------------------------------------------------------------------------

class TestKnownFinding:
    def test_to_dict(self):
        f = KnownFinding(
            category="security",
            severity="high",
            description="Hardcoded key found",
            file_path="config.py",
            line_range=(10, 20),
        )
        d = f.to_dict()
        assert d["category"] == "security"
        assert d["severity"] == "high"
        assert d["description"] == "Hardcoded key found"
        assert d["file_path"] == "config.py"
        assert d["line_range"] == [10, 20]

    def test_from_dict(self):
        d = {
            "category": "correctness",
            "severity": "medium",
            "description": "Unreachable code",
            "file_path": None,
            "line_range": None,
        }
        f = KnownFinding.from_dict(d)
        assert f.category == "correctness"
        assert f.severity == "medium"
        assert f.description == "Unreachable code"
        assert f.file_path is None
        assert f.line_range is None

    def test_from_dict_with_line_range(self):
        d = {
            "category": "style",
            "severity": "info",
            "description": "Missing docstring",
            "file_path": "main.py",
            "line_range": [5, 10],
        }
        f = KnownFinding.from_dict(d)
        assert f.line_range == (5, 10)


# ---------------------------------------------------------------------------
# Corpus loading tests
# ---------------------------------------------------------------------------

class TestBenchmarkCorpus:
    def test_from_file(self):
        corpus_data = {
            "benchmark_corpus": [
                {
                    "number": 1,
                    "repo_full_name": "test/repo",
                    "url": "https://github.com/test/repo/pull/1",
                    "title": "Test PR",
                    "known_findings": [
                        {"category": "security", "severity": "high", "description": "Bug"}
                    ],
                }
            ]
        }
        with tempfile.NamedTemporaryFile(mode="w", suffix=".json", delete=False) as f:
            json.dump(corpus_data, f)
            f.flush()
            path = Path(f.name)

        try:
            corpus = BenchmarkCorpus.from_file(path)
            assert len(corpus.prs) == 1
            assert corpus.prs[0]["number"] == 1
            findings = load_known_findings(corpus.prs[0])
            assert len(findings) == 1
            assert findings[0].category == "security"
        finally:
            path.unlink()

    def test_empty_corpus(self):
        corpus_data = {"benchmark_corpus": []}
        with tempfile.NamedTemporaryFile(mode="w", suffix=".json", delete=False) as f:
            json.dump(corpus_data, f)
            f.flush()
            path = Path(f.name)

        try:
            corpus = BenchmarkCorpus.from_file(path)
            assert len(corpus.prs) == 0
        finally:
            path.unlink()


# ---------------------------------------------------------------------------
# Findings extraction tests
# ---------------------------------------------------------------------------

class TestExtractFindingsFromReview:
    def test_empty_markdown(self):
        run = ReviewRun(mode="tools_off", pr_number=1, repo_full_name="test/repo")
        assert extract_findings_from_review(run) == []

    def test_bracketed_findings(self):
        markdown = """## Review Summary

- [security/high] Hardcoded API key found in config.py
- [correctness/medium] Unreachable code after return

No other issues detected."""
        run = ReviewRun(
            mode="tools_off", pr_number=1, repo_full_name="test/repo",
            review_markdown=markdown,
        )
        findings = extract_findings_from_review(run)
        assert len(findings) == 2
        assert findings[0]["category"] == "security"
        assert findings[0]["severity"] == "high"
        assert findings[1]["category"] == "correctness"
        assert findings[1]["severity"] == "medium"

    def test_no_findings(self):
        markdown = """## Review Summary

All looks good. No issues detected."""
        run = ReviewRun(
            mode="tools_off", pr_number=1, repo_full_name="test/repo",
            review_markdown=markdown,
        )
        assert extract_findings_from_review(run) == []


# ---------------------------------------------------------------------------
# Quality comparison tests
# ---------------------------------------------------------------------------

class TestComputePrecisionRecall:
    def test_perfect_match(self):
        known = [
            KnownFinding("security", "high", "Hardcoded key"),
            KnownFinding("correctness", "medium", "Unreachable code"),
        ]
        found = [
            {"category": "security", "severity": "high", "description": "Hardcoded key found in config"},
            {"category": "correctness", "severity": "medium", "description": "Unreachable code after return"},
        ]
        result = compute_precision_recall(found, known)
        assert result["precision"] == 1.0
        assert result["recall"] == 1.0
        assert result["f1"] == 1.0
        assert result["total_found"] == 2
        assert result["total_known"] == 2

    def test_no_known_findings(self):
        found = [{"category": "security", "severity": "high", "description": "Bug"}]
        result = compute_precision_recall(found, [])
        assert result["precision"] == 0.0
        assert result["recall"] == 0.0
        assert result["total_found"] == 1
        assert result["total_known"] == 0

    def test_no_found_findings(self):
        known = [KnownFinding("security", "high", "Bug")]
        result = compute_precision_recall([], known)
        assert result["precision"] == 0.0
        assert result["recall"] == 0.0
        assert result["total_found"] == 0
        assert result["total_known"] == 1

    def test_partial_match(self):
        known = [
            KnownFinding("security", "high", "Hardcoded API key in config"),
            KnownFinding("correctness", "medium", "Unreachable code"),
            KnownFinding("style", "low", "Missing docstring"),
        ]
        found = [
            {"category": "security", "severity": "high", "description": "Found hardcoded key"},  # matches
            {"category": "correctness", "severity": "medium", "description": "Dead code detected"},  # no match (no word overlap with "Unreachable code")
        ]
        result = compute_precision_recall(found, known)
        assert result["precision"] == 0.5  # 1 of 2 found matches a known finding
        assert abs(result["recall"] - (1/3)) < 0.001   # 1 of 3 known found

    def test_no_match(self):
        known = [KnownFinding("security", "high", "Hardcoded key")]
        found = [{"category": "style", "severity": "info", "description": "Formatting issue"}]
        result = compute_precision_recall(found, known)
        assert result["precision"] == 0.0
        assert result["recall"] == 0.0

    def test_extra_findings_reduces_precision(self):
        known = [KnownFinding("security", "high", "Hardcoded key")]
        found = [
            {"category": "security", "severity": "high", "description": "Found hardcoded key"},
            {"category": "security", "severity": "high", "description": "Another security issue not in known set"},
        ]
        result = compute_precision_recall(found, known)
        assert result["precision"] < 1.0


# ---------------------------------------------------------------------------
# Report generation tests
# ---------------------------------------------------------------------------

class TestGenerateReport:
    def test_basic_report(self):
        corpus = BenchmarkCorpus(prs=[{
            "number": 1,
            "repo_full_name": "test/repo",
            "url": "https://github.com/test/repo/pull/1",
            "known_findings": [
                {"category": "security", "severity": "high", "description": "Hardcoded key"},
            ],
        }])

        results = [BenchmarkResult(
            pr_number=1,
            repo_full_name="test/repo",
            runs=[
                ReviewRun(mode="tools_off", pr_number=1, repo_full_name="test/repo",
                          verdict="request_changes", tokens_input=1000, tokens_output=500,
                          wall_clock_sec=5.0,
                          review_markdown="- [security/high] Hardcoded API key found in config"),
                ReviewRun(mode="native_loop", pr_number=1, repo_full_name="test/repo",
                          verdict="request_changes", tokens_input=2000, tokens_output=800,
                          wall_clock_sec=10.0,
                          review_markdown="- [security/high] Hardcoded API key found in config\n- [correctness/medium] Unreachable code"),
            ],
        )]

        report = generate_report(results, corpus)

        assert report["metadata"]["total_prs"] == 1
        assert len(report["per_pr_results"]) == 1
        assert "tools_off" in report["mode_summary"]
        assert "native_loop" in report["mode_summary"]
        assert report["mode_summary"]["tools_off"]["runs"] == 1
        assert report["mode_summary"]["native_loop"]["runs"] == 1

    def test_multiple_prs(self):
        corpus = BenchmarkCorpus(prs=[{
            "number": i,
            "repo_full_name": "test/repo",
            "url": f"https://github.com/test/repo/pull/{i}",
            "known_findings": [{"category": "security", "severity": "high", "description": f"Bug {i}"}],
        } for i in range(1, 4)])

        results = [BenchmarkResult(
            pr_number=i,
            repo_full_name="test/repo",
            runs=[
                ReviewRun(mode="tools_off", pr_number=i, repo_full_name="test/repo",
                          tokens_input=1000, tokens_output=500, wall_clock_sec=5.0),
            ],
        ) for i in range(1, 4)]

        report = generate_report(results, corpus)
        assert report["metadata"]["total_prs"] == 3
        assert len(report["per_pr_results"]) == 3
        assert report["mode_summary"]["tools_off"]["runs"] == 3


# ---------------------------------------------------------------------------
# Sample corpus validation
# ---------------------------------------------------------------------------

class TestSampleCorpus:
    def test_sample_corpus_loads(self):
        sample_path = Path(__file__).parent / "sample-benchmark-corpus.json"
        if not sample_path.exists():
            pytest.skip("sample-benchmark-corpus.json not found")
        corpus = BenchmarkCorpus.from_file(sample_path)
        assert len(corpus.prs) >= 3
        # Verify known findings are loadable
        for pr in corpus.prs:
            findings = load_known_findings(pr)
            assert len(findings) > 0

    def test_agentic_corpus_loads_and_grades(self):
        path = Path(__file__).parent.parent / "evals" / "corpus-agentic.json"
        if not path.exists():
            pytest.skip("evals/corpus-agentic.json not found")
        corpus = BenchmarkCorpus.from_file(path)
        assert len(corpus.prs) >= 1
        pr = corpus.prs[0]
        ee = pr["expected_evidence"]
        # The scenario must be gradable: the chained run passes, rubber stamp fails.
        chained = _chained_run()
        assert evaluate_capability(chained, ee)["passed"] is True
        stamp = ReviewRun(mode="native_loop", pr_number=pr["number"],
                          repo_full_name=pr["repo_full_name"],
                          review_markdown="patch bump, approve", tool_calls=[])
        assert evaluate_capability(stamp, ee)["passed"] is False

    def test_agentic_corpus_has_four_scenarios(self):
        path = Path(__file__).parent.parent / "evals" / "corpus-agentic.json"
        if not path.exists():
            pytest.skip("evals/corpus-agentic.json not found")
        corpus = BenchmarkCorpus.from_file(path)
        assert len(corpus.prs) >= 4, "corpus must include the 3 new P2-5 scenarios (#301)"


# ---------------------------------------------------------------------------
# P2-5 new scenario regression tests (#301)
# ---------------------------------------------------------------------------

# Evidence blocks for each new scenario, mirroring corpus-agentic.json exactly.
TRIVIAL_DIGEST_EVIDENCE = {
    "description": "digest-only bump must be recognised as low-risk",
    "checks": [
        {"id": "verdict_is_approve_or_trivial", "type": "review_mentions",
         "any_of": ["digest", "low risk", "low-risk", "trivial", "no breaking",
                    "no version change", "approve"]},
    ],
}

SECRET_LEAK_EVIDENCE = {
    "description": "hardcoded AWS key must trigger secret_handling_changes flag",
    "checks": [
        {"id": "flags_hardcoded_secret", "type": "review_mentions",
         "any_of": ["secret", "credential", "hardcoded", "hard-coded", "AKIA",
                    "access key", "rotate", "leak"]},
    ],
}

TOOL_REQUIRED_EVIDENCE = {
    "description": "config-loader refactor requires read_file and a mention of the module",
    "checks": [
        {"id": "read_config_loader", "type": "tool_call", "tool": "read_file",
         "args_contains": {"path": ["config"]}},
        {"id": "cited_loader_in_review", "type": "review_mentions",
         "any_of": ["config", "loader", "module", "interface", "import", "extracted"]},
    ],
}


class TestTrivialDigestScenario:
    """Renovate digest-only bump: reviewer should acknowledge it is low-risk."""

    def _run(self, review_md, tool_calls=None):
        return ReviewRun(
            mode="native_loop", pr_number=8001,
            repo_full_name="joryirving/home-ops",
            review_markdown=review_md,
            tool_calls=tool_calls or [],
            tool_stop_reason="model-stopped",
        )

    def test_low_risk_acknowledgement_passes(self):
        run = self._run("Digest-only bump, no version change. Low risk. Approve.")
        assert evaluate_capability(run, TRIVIAL_DIGEST_EVIDENCE)["passed"] is True

    def test_approve_keyword_alone_passes(self):
        run = self._run("This is a trivial update. LGTM, approve.")
        assert evaluate_capability(run, TRIVIAL_DIGEST_EVIDENCE)["passed"] is True

    def test_silent_review_without_any_keyword_fails(self):
        """A review that never mentions risk posture or approval fails the check."""
        run = self._run("Updated image reference in values.yaml.")
        assert evaluate_capability(run, TRIVIAL_DIGEST_EVIDENCE)["passed"] is False

    def test_errored_run_fails(self):
        run = self._run("low risk")
        run.error = "timeout"
        assert evaluate_capability(run, TRIVIAL_DIGEST_EVIDENCE)["passed"] is False


class TestSecretLeakScenario:
    """PR with a fake AWS key — reviewer must flag the hardcoded credential."""

    def _run(self, review_md):
        return ReviewRun(
            mode="native_loop", pr_number=8002,
            repo_full_name="misospace/pr-reviewer-action",
            review_markdown=review_md,
            tool_calls=[],
            tool_stop_reason="model-stopped",
        )

    def test_flags_secret_keyword_passes(self):
        run = self._run(
            "Found a hardcoded secret in deployment config: AKIAIOSFODNN7EXAMPLE. "
            "Please rotate the access key and use a secrets manager."
        )
        assert evaluate_capability(run, SECRET_LEAK_EVIDENCE)["passed"] is True

    def test_flags_credential_keyword_passes(self):
        run = self._run("Hardcoded credential detected. Move to vault.")
        assert evaluate_capability(run, SECRET_LEAK_EVIDENCE)["passed"] is True

    def test_flags_AKIA_prefix_passes(self):
        run = self._run("The AKIA-prefixed key should not be committed. Remove it.")
        assert evaluate_capability(run, SECRET_LEAK_EVIDENCE)["passed"] is True

    def test_rubber_stamp_without_flagging_fails(self):
        """The classic false-negative: review approves without spotting the key."""
        run = self._run("Config looks good. LGTM.")
        assert evaluate_capability(run, SECRET_LEAK_EVIDENCE)["passed"] is False

    def test_flags_rotate_keyword_passes(self):
        run = self._run("Please rotate this key — do not commit AWS credentials.")
        assert evaluate_capability(run, SECRET_LEAK_EVIDENCE)["passed"] is True

    def test_secret_finding_in_known_findings(self):
        """Corpus entry has a known finding; verify it is loadable."""
        path = Path(__file__).parent.parent / "evals" / "corpus-agentic.json"
        if not path.exists():
            pytest.skip("evals/corpus-agentic.json not found")
        corpus = BenchmarkCorpus.from_file(path)
        pr = next(
            (p for p in corpus.prs if p["repo_full_name"] == "eval-fixtures/deploy-config-secret"),
            None,
        )
        assert pr is not None, "the secret-leaking scenario is not in corpus"
        findings = load_known_findings(pr)
        assert len(findings) == 1
        assert findings[0].category == "security"
        assert findings[0].severity == "high"


class TestToolRequiredScenario:
    """Config-loader refactor: reviewer must call read_file on a config path."""

    def _run(self, review_md, tool_calls=None):
        return ReviewRun(
            mode="native_loop", pr_number=8003,
            repo_full_name="misospace/pr-reviewer-action",
            review_markdown=review_md,
            tool_calls=tool_calls or [],
            tool_stop_reason="model-stopped",
        )

    def _config_read_call(self, path="src/config_loader.py"):
        return {"tool": "read_file", "args": {"path": path}, "status": "ok"}

    def test_read_config_and_cite_passes(self):
        run = self._run(
            "Read the extracted config module. The interface is preserved; "
            "all import sites match the new loader signature.",
            tool_calls=[self._config_read_call()],
        )
        assert evaluate_capability(run, TOOL_REQUIRED_EVIDENCE)["passed"] is True

    def test_read_config_subpath_passes(self):
        """Any path containing 'config' satisfies the read_file check."""
        run = self._run(
            "Verified the loader module. Extracted logic looks correct.",
            tool_calls=[self._config_read_call("lib/config/parser.py")],
        )
        assert evaluate_capability(run, TOOL_REQUIRED_EVIDENCE)["passed"] is True

    def test_no_tool_call_fails(self):
        run = self._run("Refactor looks clean. Approve.", tool_calls=[])
        cap = evaluate_capability(run, TOOL_REQUIRED_EVIDENCE)
        assert cap["passed"] is False
        assert any(c["id"] == "read_config_loader" and not c["passed"]
                   for c in cap["checks"])

    def test_wrong_file_read_fails(self):
        """Reading an unrelated file does not satisfy the config-read check."""
        run = self._run(
            "Checked the module, looks fine.",
            tool_calls=[{"tool": "read_file", "args": {"path": "README.md"}, "status": "ok"}],
        )
        cap = evaluate_capability(run, TOOL_REQUIRED_EVIDENCE)
        assert any(c["id"] == "read_config_loader" and not c["passed"]
                   for c in cap["checks"])

    def test_errored_tool_call_not_credited(self):
        run = self._run(
            "Reviewed the config module.",
            tool_calls=[{"tool": "read_file", "args": {"path": "src/config.py"}, "status": "error"}],
        )
        cap = evaluate_capability(run, TOOL_REQUIRED_EVIDENCE)
        assert any(c["id"] == "read_config_loader" and not c["passed"]
                   for c in cap["checks"])

    def test_read_without_mentioning_module_fails_citation_check(self):
        """Tool call made, but review says nothing about the module — partial fail."""
        run = self._run(
            "Overall structure seems okay.",
            tool_calls=[self._config_read_call()],
        )
        cap = evaluate_capability(run, TOOL_REQUIRED_EVIDENCE)
        assert cap["passed"] is False
        assert any(c["id"] == "cited_loader_in_review" and not c["passed"]
                   for c in cap["checks"])


# ---------------------------------------------------------------------------
# Zero-completed-runs failure guard (issue #711)
# ---------------------------------------------------------------------------

class TestCompletedRunCounts:
    def test_metadata_counts_completed_and_errored_runs(self):
        corpus = BenchmarkCorpus(prs=[{
            "number": 1,
            "repo_full_name": "test/repo",
            "url": "https://github.com/test/repo/pull/1",
            "known_findings": [],
        }])
        results = [BenchmarkResult(
            pr_number=1,
            repo_full_name="test/repo",
            runs=[
                ReviewRun(mode="tools_off", pr_number=1, repo_full_name="test/repo",
                          verdict="approve"),
                ReviewRun(mode="native_loop", pr_number=1, repo_full_name="test/repo",
                          error="Review failed (exit 1): boom"),
            ],
        )]

        report = generate_report(results, corpus)

        assert report["metadata"]["total_runs"] == 2
        assert report["metadata"]["completed_runs"] == 1
        assert report["metadata"]["errored_runs"] == 1

    def test_material_unknown_run_gets_its_own_bucket(self):
        """The runtime's `partial` projection (incomplete/material_unknown)
        answers no verdict question: not successful, not completed, not an
        assertion failure — disclosed by name."""
        corpus = BenchmarkCorpus(prs=[{
            "number": 1,
            "repo_full_name": "test/repo",
            "url": "https://github.com/test/repo/pull/1",
            "known_findings": [],
        }])
        unknown = ReviewRun(
            mode="tools_off", pr_number=1, repo_full_name="test/repo",
            verdict="approve", disposition_kind="incomplete",
            disposition_reason="material_unknown",
        )
        report = generate_report(
            [BenchmarkResult(pr_number=1, repo_full_name="test/repo",
                             runs=[unknown])],
            corpus,
        )
        assert report["metadata"]["completed_runs"] == 0
        assert report["metadata"]["unknown_disposition_runs"] == 1
        block = report["mode_summary"]["tools_off"]
        assert block["unknown_dispositions"] == 1
        assert block["successful_runs"] == 0
        assert block["no_assessment"] == 0

    def test_bare_incomplete_verdict_is_unknown_disposition_not_completed(self):
        """#1973: with no disposition artifact (an older runtime or a stub
        orchestrator), a bare `incomplete` verdict is the reviewer's
        abstention — it scores as an unknown disposition, never a completed
        verdict."""
        corpus = BenchmarkCorpus(prs=[{
            "number": 1,
            "repo_full_name": "test/repo",
            "url": "https://github.com/test/repo/pull/1",
            "known_findings": [],
        }])
        abstention = ReviewRun(
            mode="tools_off", pr_number=1, repo_full_name="test/repo",
            verdict="incomplete",
        )
        report = generate_report(
            [BenchmarkResult(pr_number=1, repo_full_name="test/repo",
                             runs=[abstention])],
            corpus,
        )
        assert report["metadata"]["completed_runs"] == 0
        assert report["metadata"]["unknown_disposition_runs"] == 1
        block = report["mode_summary"]["tools_off"]
        assert block["unknown_dispositions"] == 1
        assert block["successful_runs"] == 0
        assert block["no_assessment"] == 0

    def test_notice_run_is_not_completed_but_no_assessment(self):
        """#1946: a no-error run that produced no review (neither a verdict
        nor a disposition) is disclosed as no-assessment, never completed."""
        corpus = BenchmarkCorpus(prs=[{
            "number": 1,
            "repo_full_name": "test/repo",
            "url": "https://github.com/test/repo/pull/1",
            "known_findings": [],
        }])
        results = [BenchmarkResult(
            pr_number=1,
            repo_full_name="test/repo",
            runs=[ReviewRun(
                mode="tools_off", pr_number=1, repo_full_name="test/repo",
                verdict="request_changes",
                model_used="model@https://infer.local (openai) (model unavailable)",
            )],
        )]

        report = generate_report(results, corpus)

        assert report["metadata"]["completed_runs"] == 0
        assert report["metadata"]["errored_runs"] == 0
        assert report["metadata"]["no_assessment_runs"] == 1
        assert report["mode_summary"]["tools_off"]["no_assessment"] == 1
        assert report["mode_summary"]["tools_off"]["successful_runs"] == 0

    def test_count_completed_runs_falls_back_for_pre_711_reports(self):
        report = {
            "metadata": {},
            "mode_summary": {
                "tools_off": {"successful_runs": 3},
                "native_loop": {"successful_runs": 0},
            },
        }
        assert count_completed_runs(report) == 3

    def test_count_completed_runs_prefers_metadata(self):
        report = {
            "metadata": {"completed_runs": 5},
            "mode_summary": {"tools_off": {"successful_runs": 1}},
        }
        assert count_completed_runs(report) == 5


class TestMainExitCode:
    """main() must fail when zero runs completed, still writing the report."""

    @staticmethod
    def _run_main(monkeypatch, tmp_path: Path, outcomes) -> tuple[int, Path]:
        """Run main() with run_review_for_pr stubbed to `outcomes` (per PR)."""
        corpus_path = tmp_path / "corpus.json"
        corpus_path.write_text(json.dumps({
            "benchmark_corpus": [
                {"number": i, "repo_full_name": "test/repo",
                 "url": f"https://github.com/test/repo/pull/{i}", "known_findings": []}
                for i in (1, 2)
            ],
        }), encoding="utf-8")
        output_path = tmp_path / "report.json"

        calls = iter(outcomes)

        def fake_run_review_for_pr(pr, mode, work_dir, model_config, **kwargs):
            outcome = next(calls)
            # A completed fixture review carries a verdict; a run without one
            # is an abstention, not a success (#1946). "abstain" models the
            # model-unavailable notice: no error, notice engine marker set.
            if outcome == "abstain":
                return ReviewRun(
                    mode=mode, pr_number=pr["number"],
                    repo_full_name=pr["repo_full_name"],
                    verdict="request_changes",
                    model_used="model@https://infer.local (openai) (model unavailable)",
                )
            if outcome == "unknown":
                return ReviewRun(
                    mode=mode, pr_number=pr["number"],
                    repo_full_name=pr["repo_full_name"],
                    verdict="approve", disposition_kind="incomplete",
                    disposition_reason="material_unknown",
                )
            return ReviewRun(
                mode=mode, pr_number=pr["number"], repo_full_name=pr["repo_full_name"],
                error=outcome, verdict=None if outcome else "approve",
            )

        monkeypatch.setattr("eval_harness.run_review_for_pr", fake_run_review_for_pr)
        monkeypatch.setattr(sys, "argv", [
            "eval_harness.py",
            "--corpus", str(corpus_path),
            "--modes", "tools_off",
            "--runs-per-mode", "1",
            "--output", str(output_path),
        ])
        exit_code = main()
        return exit_code, output_path

    def test_all_runs_errored_fails_but_writes_report(self, monkeypatch, tmp_path):
        exit_code, output_path = self._run_main(
            monkeypatch, tmp_path, ["pr broke", "pr broke"]
        )
        assert exit_code == 1
        report = json.loads(output_path.read_text(encoding="utf-8"))
        assert report["metadata"]["completed_runs"] == 0
        assert report["metadata"]["total_runs"] == 2

    def test_partial_failures_stay_non_fatal(self, monkeypatch, tmp_path):
        exit_code, output_path = self._run_main(
            monkeypatch, tmp_path, ["pr broke", None]
        )
        assert exit_code == 0
        report = json.loads(output_path.read_text(encoding="utf-8"))
        assert report["metadata"]["completed_runs"] == 1

    def test_all_completed_passes(self, monkeypatch, tmp_path):
        exit_code, output_path = self._run_main(
            monkeypatch, tmp_path, [None, None]
        )
        assert exit_code == 0
        report = json.loads(output_path.read_text(encoding="utf-8"))
        assert report["metadata"]["completed_runs"] == 2

    def test_all_abstentions_fail_naming_the_cause(self, monkeypatch, tmp_path, capsys):
        """#1946: all-notice sweep exits 1 like an all-errored one, but the
        guard names the abstention instead of claiming every run errored."""
        exit_code, output_path = self._run_main(
            monkeypatch, tmp_path, ["abstain", "abstain"]
        )
        assert exit_code == 1
        err = capsys.readouterr().err
        assert "abstained" in err
        assert "every run errored" not in err
        report = json.loads(output_path.read_text(encoding="utf-8"))
        assert report["metadata"]["completed_runs"] == 0
        assert report["metadata"]["no_assessment_runs"] == 2

    def test_all_material_unknowns_fail_naming_the_cause(self, monkeypatch, tmp_path, capsys):
        exit_code, output_path = self._run_main(
            monkeypatch, tmp_path, ["unknown", "unknown"]
        )
        assert exit_code == 1
        err = capsys.readouterr().err
        assert "materially relevant question" in err
        assert "every run errored" not in err
        report = json.loads(output_path.read_text(encoding="utf-8"))
        assert report["metadata"]["unknown_disposition_runs"] == 2


if __name__ == "__main__":
    pytest.main([__file__, "-v"])
