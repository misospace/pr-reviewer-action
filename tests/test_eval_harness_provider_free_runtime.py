"""Provider-free regression tests for the eval harness's runtime binding (#1946).

A scheduled sweep died with `Required input 'ai-base-url' is missing` when the
harness projected an empty model endpoint into the child environment. These
tests drive the ACTUAL built runtime (`node dist/index.js run` through
run_review_for_pr's default RUNTIME_ENTRYPOINT seam) against a loopback fake
OpenAI-compatible provider: no provider traffic, no external network, no
secrets. Every model request lands on 127.0.0.1, and the fixture corpus entry
serves every forge/platform read offline, so the harness's placeholder forge
token reaches nothing.
"""

from __future__ import annotations

import json
import os
import shutil
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

import pytest

ROOT = Path(__file__).resolve().parent.parent
EVALS = ROOT / "evals"
CORPUS_PATH = EVALS / "corpus-agentic.json"
_DIST_ENTRYPOINT = ROOT / "dist" / "index.js"

sys.path.insert(0, str(ROOT / "scripts"))

from eval_harness import (  # noqa: E402
    FAILURE_CLASS_ADMISSION_SKIP,
    FAILURE_CLASS_OPERATIONAL,
    REPLAY_ENV,
    BenchmarkCorpus,
    run_review_for_pr,
)

FAKE_MODEL = "eval-fake-model"
FAKE_API_KEY = "eval-fake-key"

# The verdict the runtime's parser accepts: a complete verdict object needs
# both keys (src/model/verdict.ts); findings default to [].
_VERDICT_CONTENT = {
    "verdict": "approve",
    "review_markdown": "## Review\n\nNo blocking findings.\n",
    "findings": [],
}

# Retries 0 + on-model-failure=fail: a wire mismatch must fail LOUD, never
# degrade to a notice verdict. The lane-model empties keep smart/fallback/
# confidence off; DEEP_REVIEW=false pins off the specialist gate the contract's
# "auto" default would otherwise run (the harness only pops the key); stream
# off so the fake answers plain JSON (the runtime's default is streamed SSE).
_EXTRA_ENV = {
    **REPLAY_ENV,
    "AI_STREAM": "false",
    "AI_API_FORMAT": "openai",
    "AI_PRIMARY_RETRIES": "0",
    "AI_PRIMARY_RETRY_DELAY_SEC": "0",
    "AI_FALLBACK_RETRIES": "0",
    "AI_SMART_RETRIES": "0",
    "AI_FALLBACK_MODEL": "",
    "AI_SMART_MODEL": "",
    "AI_CONFIDENCE_MODEL": "",
    "DEEP_REVIEW": "false",
    "ON_MODEL_FAILURE": "fail",
    "AI_CONNECT_TIMEOUT_SEC": "10",
    "AI_REQUEST_TIMEOUT_SEC": "60",
}


def _canned_completion(model: str) -> bytes:
    return json.dumps({
        "id": "chatcmpl-eval-fake",
        "object": "chat.completion",
        "model": model,
        "choices": [{
            "index": 0,
            "message": {"role": "assistant", "content": json.dumps(_VERDICT_CONTENT)},
            "finish_reason": "stop",
        }],
        "usage": {"prompt_tokens": 12, "completion_tokens": 34},
    }).encode("utf-8")


def _start_fake_provider() -> tuple[ThreadingHTTPServer, list[dict]]:
    """Loopback-only fake provider: every POST gets the same canned completion;
    each request is recorded (path, body, model, auth-header presence — never
    the header value)."""
    requests: list[dict] = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length) if length > 0 else b""
            try:
                body = json.loads(raw.decode("utf-8")) if raw else None
            except ValueError:
                body = None
            model = body.get("model") if isinstance(body, dict) else None
            requests.append({
                "path": self.path,
                "body": body,
                "model": model,
                "auth_header_present": any(
                    name.lower() == "authorization" for name in self.headers
                ),
            })
            payload = _canned_completion(model if isinstance(model, str) else "")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *_args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, requests


def _first_fixture_entry() -> dict:
    corpus = BenchmarkCorpus.from_file(CORPUS_PATH)
    entries = [entry for entry in corpus.prs if "_semantic_fixture" in entry]
    assert entries, "the agentic corpus must pin at least one semantic fixture"
    return entries[0]


def _scrub_ambient_model_binding(monkeypatch: pytest.MonkeyPatch) -> None:
    # The harness projects AI_BASE_URL/AI_MODEL/AI_API_KEY itself; an ambient
    # INPUT_* alias would otherwise outrank the projection under test.
    for key in (
        "AI_BASE_URL", "AI_MODEL", "AI_API_KEY",
        "INPUT_AI_BASE_URL", "INPUT_AI_MODEL", "INPUT_AI_API_KEY",
    ):
        monkeypatch.delenv(key, raising=False)


@pytest.mark.skipif(
    shutil.which("node") is None or not _DIST_ENTRYPOINT.is_file(),
    reason="needs node and a built dist/index.js (npm run build)",
)
class TestProviderFreeRuntimeBinding:
    """#1946: the harness's env projection must bind the runtime's required
    inputs, and the projected model + wire format must be what the runtime
    actually dials. Runs the real built runtime against a loopback fake
    provider; the fixture corpus entry keeps every forge read offline."""

    def test_sweep_binds_model_env_and_completes_against_local_provider(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _scrub_ambient_model_binding(monkeypatch)
        server, requests = _start_fake_provider()
        try:
            port = server.server_address[1]
            entry = _first_fixture_entry()
            work_dir = tmp_path / "work"
            work_dir.mkdir()
            model_config = {
                "base_url": f"http://127.0.0.1:{port}/v1",
                "model": FAKE_MODEL,
                "api_key": FAKE_API_KEY,
                "extra_env": _EXTRA_ENV,
            }
            with mock.patch.dict(os.environ, {"EVAL_REVIEW_TIMEOUT_SEC": "120"}):
                run = run_review_for_pr(entry, "tools_off", work_dir, model_config)
        finally:
            server.shutdown()
            server.server_close()

        # #1946 root cause: an empty/missing binding must fail HERE, loudly —
        # never a silent pass and never the historical config-load death.
        assert run.error is None, f"runtime binding failed: {run.error}"
        assert "ai-base-url" not in (run.error or "")

        # The projected env selected the model and the OpenAI wire format the
        # runtime actually dialed, end to end.
        chat_requests = [
            request for request in requests
            if request["path"].endswith("/chat/completions")
        ]
        assert chat_requests, (
            f"no /chat/completions request reached the fake provider: {requests}"
        )
        assert any(request["model"] == FAKE_MODEL for request in chat_requests)
        assert chat_requests[0]["auth_header_present"] is True

        # Fixture admission passed and a model verdict was produced.
        assert run.failure_class != FAILURE_CLASS_ADMISSION_SKIP
        assert run.verdict == "approve"

        # model_used comes from the runtime's analysis_engine.txt
        # ("model@baseUrl (format)"), not the provider's response body.
        assert run.model_used.startswith(f"{FAKE_MODEL}@")
        assert "(openai)" in run.model_used

    def test_empty_base_url_reproduces_the_historical_binding_failure(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _scrub_ambient_model_binding(monkeypatch)
        entry = _first_fixture_entry()
        work_dir = tmp_path / "work"
        work_dir.mkdir()
        model_config = {
            "base_url": "",
            "model": FAKE_MODEL,
            "api_key": FAKE_API_KEY,
            "extra_env": _EXTRA_ENV,
        }
        with mock.patch.dict(os.environ, {"EVAL_REVIEW_TIMEOUT_SEC": "120"}):
            run = run_review_for_pr(entry, "tools_off", work_dir, model_config)

        # The negative side of the guard: an empty projection surfaces as an
        # operational failure naming the input — never a silent pass.
        assert run.error is not None
        assert "ai-base-url" in run.error
        assert run.failure_class == FAILURE_CLASS_OPERATIONAL
