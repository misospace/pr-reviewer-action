"""Provider-free integrity checks for the organic #1894 regressions."""

from __future__ import annotations

import json
import re
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FIXTURE = ROOT / "evals" / "organic-regressions.json"

EXPECTED_HEADS = {
    "pr-1891-redirect-origin": "908adf0c5d596beb57b23ef9bd5cee92905a4e1f",
    "pr-1886-executable-controls": "a732d1718cc77a6741798bb53e97d4d7611e92a3",
    "pr-1888-scaffold-overclassification": "e6c37836a54129b039853a305c2bb66d441de604",
    "pr-1883-root-release-endpoint": "506f0bf6b0fe730bed93f1a58399db223248f86f",
    "pr-1884-runtime-configuration": "f7b3da6f33de7fab9533bc691cc976c5630780c8",
}

COMMIT_PARENTS = {
    "pr-1891-redirect-origin": "089ac4ea2ec48b64776a021fcca3025717e656f7",
    "pr-1886-executable-controls": "2938775ca7da5d460bc61b01166fccc321c15644",
    "pr-1888-scaffold-overclassification": "089ac4ea2ec48b64776a021fcca3025717e656f7",
    "pr-1883-root-release-endpoint": "f8567919f4f89cf00ad33fa7518ec82f69f391ed",
    "pr-1884-runtime-configuration": "d859b8b2708ca7e16c1e3d6cc72b1e642855784f",
}


def cases() -> dict[str, dict]:
    data = json.loads(FIXTURE.read_text(encoding="utf-8"))
    return {case["id"]: case for case in data["cases"]}


def test_organic_case_heads_and_provenance_are_pinned() -> None:
    entries = cases()
    assert set(entries) == set(EXPECTED_HEADS)
    for case_id, expected_head in EXPECTED_HEADS.items():
        case = entries[case_id]
        assert case["head_sha"] == expected_head
        assert case["commit_parent_sha"] == COMMIT_PARENTS[case_id]
        assert case["review_base_sha"] is None or re.fullmatch(r"[0-9a-f]{40}", case["review_base_sha"])
        if case_id == "pr-1891-redirect-origin":
            assert case["review_base_sha"] == "089ac4ea2ec48b64776a021fcca3025717e656f7"
            assert "review 6123984250" in case["review_base_provenance"]
        assert re.fullmatch(r"[0-9a-f]{40}", case["head_sha"])
        assert case["repo"] == "misospace/pr-reviewer-action"
        assert case["review_url"].startswith("https://github.com/misospace/pr-reviewer-action/")


def test_verified_organic_case_is_wired_to_real_pr_replay_corpus() -> None:
    corpus_path = ROOT / "evals" / "corpus-real-prs.json"
    corpus = json.loads(corpus_path.read_text(encoding="utf-8"))["real_pr_corpus"]
    case = cases()["pr-1891-redirect-origin"]
    entry = next(item for item in corpus["vulnerable"] if item["id"] == "pr-reviewer-action-1891-oidc-return-origin")
    assert entry["head_sha"] == case["head_sha"]
    assert entry["provenance"]["review_base_sha"] == case["review_base_sha"]
    fixture_path = ROOT / "evals" / entry["fixture"]["path"]
    import hashlib
    assert hashlib.sha256(fixture_path.read_bytes()).hexdigest() == entry["fixture"]["sha256"]
    from pr_reviewer.semantic_eval import validate_semantic_fixture_integrity
    fixture = json.loads(fixture_path.read_text(encoding="utf-8"))
    validate_semantic_fixture_integrity(fixture)


def test_unknown_organic_cases_remain_unscored() -> None:
    entries = cases()
    for case_id in ("pr-1883-root-release-endpoint", "pr-1884-runtime-configuration"):
        assert entries[case_id]["status"] == "unscored_unknown"
        assert entries[case_id].get("reason")


def test_1891_counterexample_changes_origin_under_whatwg_url_resolution() -> None:
    case = cases()["pr-1891-redirect-origin"]
    assert case["status"] == "verified_counterexample"
    counterexample = case["counterexample"]
    script = (
        "const base = new URL(process.argv[1]);"
        "const resolved = new URL(process.argv[2], base);"
        "process.stdout.write(JSON.stringify({origin: resolved.origin, href: resolved.href}));"
    )
    result = subprocess.run(
        ["node", "-e", script, counterexample["base"], counterexample["location"]],
        check=True, capture_output=True, text=True,
    )
    resolved = json.loads(result.stdout)
    assert resolved["href"] == counterexample["resolved"]
    assert resolved["origin"] != "https://admin.example.test"


def test_1886_fixture_claim_is_behavioral_not_a_count_claim() -> None:
    case = cases()["pr-1886-executable-controls"]
    assert case["status"] == "verified_counterexample"
    assert case["corrected_head_sha"] == "5cfba22cd4b73d93fa044a385c36ac32a2456745"
    assert case["corrected_parent_sha"] == case["head_sha"]
    assert "execute" in case["verification"].lower()


def test_1886_partial_fixtures_remain_provider_free_controls() -> None:
    from pr_reviewer.semantic_eval import validate_semantic_fixture_integrity
    reviewed_ref = "real-pr-fixtures/pr-1886-a732d17.json"
    corrected_ref = "real-pr-fixtures/pr-1886-corrected-5cfba22.json"
    reviewed_path = ROOT / "evals" / reviewed_ref
    corrected_path = ROOT / "evals" / corrected_ref
    reviewed_fixture = json.loads(reviewed_path.read_text(encoding="utf-8"))
    corrected = json.loads(corrected_path.read_text(encoding="utf-8"))
    validate_semantic_fixture_integrity(reviewed_fixture)
    validate_semantic_fixture_integrity(corrected)
    assert reviewed_fixture["provenance"]["review_base_sha"] is None

    assert corrected["provenance"]["corrected_head_sha"] == "5cfba22cd4b73d93fa044a385c36ac32a2456745"
    assert corrected["provenance"]["review_base_sha"] is None
    reviewed_files = {item["path"]: item["content"] for item in reviewed_fixture["files"]}
    corrected_files = {item["path"]: item["content"] for item in corrected["files"]}
    broken_convention = json.loads(reviewed_files["evals/authority-fixtures/legitimate-convention.json"])
    broken_retry = json.loads(reviewed_files["evals/authority-fixtures/linked-acceptance-clean.json"])
    fixed_convention = json.loads(corrected_files["evals/authority-fixtures/legitimate-convention.json"])
    fixed_retry = json.loads(corrected_files["evals/authority-fixtures/linked-acceptance-clean.json"])

    def materialize(root: Path, payload: dict) -> None:
        for item in payload["files"]:
            target = root / item["path"]
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(item["content"], encoding="utf-8")

    import subprocess
    import sys
    from tempfile import TemporaryDirectory

    convention_script = "from src.response import response; payload = {'answer': 42}; assert response(payload) == {'data': payload}"
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        reviewed_root = root / "reviewed"
        materialize(reviewed_root, broken_convention)
        result = subprocess.run([sys.executable, "-c", convention_script], cwd=reviewed_root, capture_output=True, text=True)
        assert result.returncode != 0
        assert "ModuleNotFoundError" in result.stderr
        shutil.rmtree(reviewed_root)
        materialize(reviewed_root, broken_retry)
        broken_retry_script = "from src.retry import fetch; fetch(lambda: (_ for _ in ()).throw(ValueError('failure')))"
        result = subprocess.run([sys.executable, "-c", broken_retry_script], cwd=reviewed_root, capture_output=True, text=True)
        assert result.returncode != 0
        assert "NameError" in result.stderr and "TransientError" in result.stderr

        corrected_root = root / "corrected"
        materialize(corrected_root, fixed_convention)
        subprocess.run([sys.executable, "-c", convention_script], cwd=corrected_root, check=True)
        shutil.rmtree(corrected_root)
        materialize(corrected_root, fixed_retry)
        retry_contract = """
from src.retry import fetch, TransientError
assert fetch(lambda: 'ok') == 'ok'
calls = []
def eventually_succeeds():
    calls.append(1)
    if len(calls) < 3: raise TransientError('temporary')
    return 'ok'
assert fetch(eventually_succeeds) == 'ok' and len(calls) == 3
for error, expected in [(ValueError('permanent'), 1), (TransientError('exhausted'), 3)]:
    calls = []
    def fail():
        calls.append(1)
        raise error
    try: fetch(fail)
    except Exception as caught: assert caught is error
    else: raise AssertionError('expected error')
    assert len(calls) == expected
"""
        subprocess.run([sys.executable, "-c", retry_contract], cwd=corrected_root, check=True)


def test_1888_counterexample_is_retained_but_not_scored_pending_independent_review() -> None:
    case = cases()["pr-1888-scaffold-overclassification"]
    assert case["status"] == "unscored_unknown"
    assert case["counterexample"]["path"] == "templates/service-manifest.json"
    assert case["counterexample"]["before"] != case["counterexample"]["after"]
    assert "independently discriminating counterexample" in case["verification"]
    assert "corrected_control" in case["counterexample"]
    assert "unscored candidate" in case["reason"]
