import json
import os
import threading
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest
import yaml

from alica_match_worker.worker import (
    MatchAlreadyFinishedError,
    MatchAlreadyHandledError,
    MatchClaimConflictError,
    MatchJobValidationError,
    WorkerConfig,
    WorkerExecutionError,
    execute_match_locally,
    inspect_replay_file,
    main as worker_main,
    run_match_job,
    validate_match_job,
)


def _sample_job(plan_files: dict[str, str] | None = None) -> dict[str, Any]:
    return {
        "matchId": "match_123",
        "worldPlugin": "alica_sim_test_world",
        "worldParams": {},
        "seed": "12345678901234567891",
        "dt": 0.01,
        "duration": 0.2,
        "recordEvery": 5,
        "engine": {"Alica.EngineFrequency": 30},
        "teams": [
            {
                "name": "Blue",
                "roleSet": "RoleSet",
                "masterPlan": "Master",
                "planFiles": plan_files or {"Master.pml": "{}"},
                "players": [{"name": "p1", "id": 1, "local": {"DefaultRole": "Player"}}],
            }
        ],
    }


class MockConvexServer:
    def __init__(self, job: dict[str, Any], *, token: str = "worker-secret", claim_status: int = 200):
        self.job = job
        self.token = token
        self.claim_status = claim_status
        self.uploaded_replay: bytes | None = None
        self.completion_payload: dict[str, Any] | None = None
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), self._make_handler())
        self.port = self.server.server_address[1]
        self.url = f"http://127.0.0.1:{self.port}"
        self._thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def _make_handler(self):
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                pass

            def _send(self, code: int, payload: dict[str, Any]) -> None:
                raw = json.dumps(payload).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("Content-Length", "0"))
                body = self.rfile.read(length)

                if self.path == "/upload":
                    outer.uploaded_replay = body
                    self._send(200, {"storageId": "storage_abc123"})
                    return

                if self.headers.get("Authorization") != f"Bearer {outer.token}":
                    self._send(HTTPStatus.UNAUTHORIZED, {"error": "unauthorized"})
                    return

                data = json.loads(body.decode("utf-8"))
                if self.path == "/api/worker/claim":
                    if outer.claim_status != 200:
                        self._send(outer.claim_status, {"error": "already claimed"})
                        return
                    self._send(200, outer.job)
                elif self.path == "/api/worker/upload-url":
                    self._send(200, {"uploadUrl": f"{outer.url}/upload"})
                elif self.path == "/api/worker/complete":
                    outer.completion_payload = data
                    self._send(200, {"ok": True})
                else:
                    self._send(404, {"error": "not found"})

        return Handler

    def __enter__(self) -> "MockConvexServer":
        self._thread.start()
        return self

    def __exit__(self, *args: object) -> None:
        self.server.shutdown()
        self.server.server_close()
        self._thread.join(timeout=5)


def test_validate_match_job_accepts_large_uint64_seed_and_rejects_bad_paths():
    valid = validate_match_job(_sample_job())
    assert valid["seed"] == 12345678901234567891

    bad_plugin = _sample_job()
    bad_plugin["worldPlugin"] = "../evil"
    with pytest.raises(MatchJobValidationError):
        validate_match_job(bad_plugin)

    bad_file = _sample_job({"../escape.pml": "{}"})
    with pytest.raises(MatchJobValidationError):
        validate_match_job(bad_file)

    bad_ext = _sample_job({"evil.so": "binary"})
    with pytest.raises(MatchJobValidationError):
        validate_match_job(bad_ext)

    # Placeholders (.plh) are not supported in hosted matches.
    plh_file = _sample_job({"Slot.plh": "{}"})
    with pytest.raises(MatchJobValidationError):
        validate_match_job(plh_file)

    # Non-JSON plan files are rejected.
    bad_json = _sample_job({"Master.pml": "not json"})
    with pytest.raises(MatchJobValidationError):
        validate_match_job(bad_json)

    # Path-traversal libraryName inside compiled JSON is rejected before writing to disk.
    traversal_lib = _sample_job({"Chase.beh": json.dumps({"name": "Chase", "libraryName": "../../../../tmp/evil"})})
    with pytest.raises(MatchJobValidationError, match="invalid libraryName"):
        validate_match_job(traversal_lib)

    nested_traversal_lib = _sample_job(
        {
            "Master.pml": json.dumps(
                {
                    "name": "Master",
                    "states": [{"name": "Done", "postCondition": {"libraryName": "../escape"}}],
                }
            )
        }
    )
    with pytest.raises(MatchJobValidationError, match="invalid libraryName"):
        validate_match_job(nested_traversal_lib)

    # Worker-side allowed_libraries enforces allowlist defense-in-depth.
    disallowed_lib = _sample_job({"Chase.beh": json.dumps({"name": "Chase", "libraryName": "other_lib"})})
    with pytest.raises(MatchJobValidationError, match="disallowed libraryName"):
        validate_match_job(disallowed_lib, allowed_libraries=["football_behaviours"])

    bad_seed = _sample_job()
    bad_seed["seed"] = str(1 << 64)
    with pytest.raises(MatchJobValidationError):
        validate_match_job(bad_seed)


def test_compile_service_playable_output_passes_worker_validation():
    from alica_compile_service.compiler_api import compile_plan_files

    yaml_src = """\
task_repository:
  tasks: [Play]

behaviours:
  Chase:
    library: football_behaviours
    frequency: 30
    implementation: GoToBall

plans:
  Match:
    master: true
    entryPoints:
      - { task: Play, state: Active }
    states:
      Active: [Chase]

roleset:
  roles:
    Striker:
      priorities: { Play: 0.9 }
"""
    compiled = compile_plan_files({"team.alica.yaml": yaml_src}, allowed_libraries=["football_behaviours"])
    assert compiled["playable"] is True
    job = _sample_job(compiled["files"])
    job["teams"][0]["masterPlan"] = compiled["masterPlans"][0]
    job["teams"][0]["roleSet"] = compiled["roleSets"][0]
    validated = validate_match_job(job, allowed_libraries=["football_behaviours"])
    assert validated["teams"][0]["masterPlan"] == "Match"


def test_inspect_replay_file_parses_result_and_sha(tmp_path: Path):
    replay = tmp_path / "r.jsonl"
    replay.write_text(
        '{"format":"alica-sim-replay","version":1}\n'
        '{"t":0,"tick":0}\n'
        '{"result":{"score":{"Blue":2,"Red":1},"winner":"Blue"},"ticks":100}\n',
        encoding="utf-8",
    )
    info = inspect_replay_file(str(replay))
    assert info["ticks"] == 100
    assert info["result"] == {"score": {"Blue": 2, "Red": 1}, "winner": "Blue"}
    assert len(info["replaySha256"]) == 64
    assert info["replayBytes"] == replay.stat().st_size


def test_worker_reports_failure_when_sim_fails():
    with MockConvexServer(_sample_job()) as mock:
        cfg = WorkerConfig(
            match_id="match_123",
            convex_site_url=mock.url,
            worker_token="worker-secret",
            sim_bin="/nonexistent/alica_sim_run",
        )
        with pytest.raises(WorkerExecutionError):
            run_match_job(cfg)

        assert mock.completion_payload is not None
        assert mock.completion_payload["matchId"] == "match_123"
        assert mock.completion_payload["status"] == "failed"
        assert "failed to launch" in mock.completion_payload["error"]


def test_worker_rejects_bare_409_claim_as_conflict():
    # A bare 409 without explicit already_finished/completed/failed fails safe as a claim conflict (exit 1).
    with MockConvexServer(_sample_job(), claim_status=409) as mock:
        cfg = WorkerConfig(
            match_id="match_123",
            convex_site_url=mock.url,
            worker_token="worker-secret",
        )
        with pytest.raises(MatchClaimConflictError):
            run_match_job(cfg)
        assert mock.completion_payload is None
        assert (
            worker_main(["--match-id", "match_123", "--convex-url", mock.url, "--token", "worker-secret"]) == 1
        )


def test_worker_does_not_report_failed_when_complete_returns_409(tmp_path: Path):
    fake_sim = tmp_path / "fake_sim.sh"
    fake_sim.write_text(
        "#!/bin/sh\n"
        "while [ $# -gt 0 ]; do\n"
        "  if [ \"$1\" = \"--out\" ]; then OUT=\"$2\"; shift 2; else shift; fi\n"
        "done\n"
        "printf '{\"format\":\"alica-sim-replay\",\"version\":1}\\n{\"result\":{\"winner\":\"Blue\"},\"ticks\":10}\\n' > \"$OUT\"\n",
        encoding="utf-8",
    )
    fake_sim.chmod(0o755)

    posted: list[dict[str, Any]] = []

    class CompleteConflictClient:
        def claim_match(self, match_id: str, claim_id: str | None = None) -> dict[str, Any]:
            return _sample_job()

        def create_upload_url(self, match_id: str) -> str:
            return "http://127.0.0.1:9/upload"

        def upload_replay(self, upload_url: str, replay_path: str) -> str:
            return "storage_ok"

        def complete_match(self, payload: dict[str, Any]) -> None:
            posted.append(payload)
            raise MatchAlreadyFinishedError("already completed")

    cfg = WorkerConfig(
        match_id="match_123",
        convex_site_url="http://127.0.0.1:9",
        worker_token="worker-secret",
        sim_bin=str(fake_sim),
    )
    with pytest.raises(MatchAlreadyFinishedError):
        run_match_job(cfg, client=CompleteConflictClient())  # type: ignore[arg-type]
    assert len(posted) == 1
    assert posted[0]["status"] == "completed"


def test_worker_reports_timeout_as_failed(tmp_path: Path):
    slow_script = tmp_path / "slow_sim.sh"
    slow_script.write_text("#!/bin/sh\nsleep 5\n", encoding="utf-8")
    slow_script.chmod(0o755)

    with MockConvexServer(_sample_job()) as mock:
        cfg = WorkerConfig(
            match_id="match_123",
            convex_site_url=mock.url,
            worker_token="worker-secret",
            sim_bin=str(slow_script),
            timeout_seconds=0.15,
        )
        with pytest.raises(WorkerExecutionError, match="timeout"):
            run_match_job(cfg)

        assert mock.completion_payload is not None
        assert mock.completion_payload["status"] == "failed"
        assert "timeout" in mock.completion_payload["error"]


def test_worker_retries_transient_503_on_upload_and_complete(tmp_path: Path):
    fake_sim = tmp_path / "fake_sim.sh"
    fake_sim.write_text(
        "#!/bin/sh\n"
        "while [ $# -gt 0 ]; do\n"
        "  if [ \"$1\" = \"--out\" ]; then OUT=\"$2\"; shift 2; else shift; fi\n"
        "done\n"
        "printf '{\"format\":\"alica-sim-replay\",\"version\":1}\\n{\"result\":{\"winner\":\"Blue\"},\"ticks\":10}\\n' > \"$OUT\"\n",
        encoding="utf-8",
    )
    fake_sim.chmod(0o755)

    attempts = {"upload_url": 0, "upload": 0, "complete": 0}
    job = _sample_job()
    uploaded: list[bytes] = []
    completed: list[dict[str, Any]] = []

    class FlakyHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:  # noqa: A002
            pass

        def _send(self, code: int, payload: dict[str, Any]) -> None:
            raw = json.dumps(payload).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_POST(self) -> None:  # noqa: N802
            body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            if self.path == "/api/worker/claim":
                self._send(200, job)
            elif self.path == "/api/worker/upload-url":
                attempts["upload_url"] += 1
                if attempts["upload_url"] == 1:
                    self._send(503, {"error": "temporarily unavailable"})
                    return
                self._send(200, {"uploadUrl": f"http://127.0.0.1:{server.server_address[1]}/upload"})
            elif self.path == "/upload":
                attempts["upload"] += 1
                if attempts["upload"] == 1:
                    self._send(502, {"error": "bad gateway"})
                    return
                uploaded.append(body)
                self._send(200, {"storageId": "storage_retry_ok"})
            elif self.path == "/api/worker/complete":
                attempts["complete"] += 1
                if attempts["complete"] == 1:
                    self._send(504, {"error": "gateway timeout"})
                    return
                completed.append(json.loads(body.decode("utf-8")))
                self._send(200, {"ok": True})
            else:
                self._send(404, {"error": "not found"})

    server = ThreadingHTTPServer(("127.0.0.1", 0), FlakyHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        from alica_match_worker.worker import ConvexWorkerClient

        base_url = f"http://127.0.0.1:{server.server_address[1]}"
        cfg = WorkerConfig(
            match_id="match_123",
            convex_site_url=base_url,
            worker_token="worker-secret",
            sim_bin=str(fake_sim),
        )
        client = ConvexWorkerClient(base_url, "worker-secret", max_retries=3, retry_backoff_seconds=0.01)
        res = run_match_job(cfg, client=client)
        assert res["status"] == "completed"
        assert res["replayStorageId"] == "storage_retry_ok"
        assert attempts == {"upload_url": 2, "upload": 2, "complete": 2}
        assert len(uploaded) == 1
        assert len(completed) == 1
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_worker_distinguishes_finished_409_from_active_claim_conflict_and_retries_lost_claim():
    # Finished 409 -> MatchAlreadyFinishedError and CLI exit 0.
    class FinishedServer(MockConvexServer):
        def _make_handler(self):
            outer = self

            class H(BaseHTTPRequestHandler):
                def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                    pass

                def do_POST(self) -> None:  # noqa: N802
                    _ = self.rfile.read(int(self.headers.get("Content-Length", "0")))
                    body = json.dumps({"code": "already_finished", "status": "completed"}).encode("utf-8")
                    self.send_response(409)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)

            return H

    with FinishedServer(_sample_job()) as mock:
        cfg = WorkerConfig(match_id="match_123", convex_site_url=mock.url, worker_token="worker-secret")
        with pytest.raises(MatchAlreadyFinishedError):
            run_match_job(cfg)
        assert (
            worker_main(["--match-id", "match_123", "--convex-url", mock.url, "--token", "worker-secret"]) == 0
        )

    # Unknown / bare / plain-text / empty 409 bodies all fail safe as claim conflicts (exit 1).
    for conflict_body in (
        b'{"code": "already_claimed", "status": "running"}',
        b'{"status": "claimed"}',
        b'{"error": "match already claimed"}',
        b"conflict",
        b"",
    ):

        class ConflictServer(MockConvexServer):
            def _make_handler(self):
                raw_body = conflict_body

                class H(BaseHTTPRequestHandler):
                    def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                        pass

                    def do_POST(self) -> None:  # noqa: N802
                        _ = self.rfile.read(int(self.headers.get("Content-Length", "0")))
                        self.send_response(409)
                        self.send_header("Content-Type", "application/json")
                        self.send_header("Content-Length", str(len(raw_body)))
                        self.end_headers()
                        self.wfile.write(raw_body)

                return H

        with ConflictServer(_sample_job()) as mock:
            cfg = WorkerConfig(match_id="match_123", convex_site_url=mock.url, worker_token="worker-secret")
            with pytest.raises(MatchClaimConflictError):
                run_match_job(cfg)
            assert (
                worker_main(["--match-id", "match_123", "--convex-url", mock.url, "--token", "worker-secret"]) == 1
            )

    # Dropped TCP connection (RemoteDisconnected) after backend recorded claimId:
    # retry loop catches HTTPException/OSError and succeeds with the same claimId.
    state: dict[str, Any] = {"claim_id": None, "calls": 0}
    job = _sample_job()

    class DropFirstClaimHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:  # noqa: A002
            pass

        def do_POST(self) -> None:  # noqa: N802
            data = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))).decode("utf-8"))
            state["calls"] += 1
            cid = data.get("claimId")
            if state["claim_id"] is None:
                state["claim_id"] = cid
                # Simulate abrupt connection drop before sending any HTTP response.
                self.close_connection = True
                return
            assert cid == state["claim_id"]
            body = json.dumps(job).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), DropFirstClaimHandler)
    th = threading.Thread(target=srv.serve_forever, daemon=True)
    th.start()
    try:
        from alica_match_worker.worker import ConvexWorkerClient

        client = ConvexWorkerClient(
            f"http://127.0.0.1:{srv.server_address[1]}",
            "worker-secret",
            max_retries=3,
            retry_backoff_seconds=0.01,
        )
        claimed = client.claim_match("match_123", claim_id="exec-abc")
        assert claimed["matchId"] == "match_123"
        assert state["calls"] == 2
    finally:
        srv.shutdown()
        srv.server_close()
        th.join(timeout=5)


def test_normalize_replay_header_handles_non_ascii_temp_dir(tmp_path: Path):
    from alica_match_worker.worker import _normalize_replay_header

    non_ascii_dir = tmp_path / "café_日本" / "team_0"
    non_ascii_dir.mkdir(parents=True)
    replay = tmp_path / "replay.jsonl"
    raw_header = (
        f'{{"format":"alica-sim-replay","match":{{"teams":[{{"name":"Blue","plans":["{non_ascii_dir}"]}}]}}}}\n'
        '{"result":{"winner":"Blue"},"ticks":1}\n'
    )
    replay.write_bytes(raw_header.encode("utf-8"))
    _normalize_replay_header(str(replay), [(0, str(non_ascii_dir))])
    lines = replay.read_text(encoding="utf-8").splitlines()
    header = json.loads(lines[0])
    assert header["match"]["teams"][0]["plans"] == ["team_0"]


def test_end_to_end_with_real_alica_sim_run_and_compile_service():
    repo_root = Path(__file__).resolve().parents[3]
    sim_bin = repo_root / "install" / "bin" / "alica_sim_run"
    test_plugins = repo_root / "build" / "alica_sim"
    if not sim_bin.is_file() or not test_plugins.is_dir():
        pytest.skip("alica_sim_run and build/alica_sim test plugins not built locally")

    from alica_compile_service.compiler_api import compile_plan_files

    yaml_src = """\
task_repository:
  tasks: [Play]

behaviours:
  Walk:
    library: alica_sim_test_team
    frequency: 30
    implementation: Walk

plans:
  Master:
    master: true
    entryPoints:
      - { task: Play, state: Running }
    states:
      Running: [Walk]

roleset:
  roles:
    Walker:
      priorities: { Play: 0.9 }
"""
    compiled = compile_plan_files({"team.alica.yaml": yaml_src}, allowed_libraries=["alica_sim_test_team"])
    assert compiled["playable"] is True

    job = {
        "matchId": "match_e2e",
        "worldPlugin": "alica_sim_test_world",
        "worldParams": {},
        "seed": "42",
        "dt": 0.01,
        "duration": 0.3,
        "recordEvery": 5,
        "engine": {"Alica.EngineFrequency": 30},
        "teams": [
            {
                "name": "Blue",
                "roleSet": "RoleSet",
                "masterPlan": "Master",
                "planFiles": compiled["files"],
                "players": [{"name": "p0", "id": 1, "local": {"DefaultRole": "Walker"}}],
            }
        ],
    }

    with MockConvexServer(job) as mock1, MockConvexServer(job) as mock2:
        cfg1 = WorkerConfig(
            match_id="match_e2e",
            convex_site_url=mock1.url,
            worker_token="worker-secret",
            sim_bin=str(sim_bin),
            plugin_paths=(str(test_plugins),),
            timeout_seconds=30.0,
        )
        cfg2 = WorkerConfig(
            match_id="match_e2e",
            convex_site_url=mock2.url,
            worker_token="worker-secret",
            sim_bin=str(sim_bin),
            plugin_paths=(str(test_plugins),),
            timeout_seconds=30.0,
        )
        completion1 = run_match_job(cfg1)
        completion2 = run_match_job(cfg2)

        assert completion1["status"] == "completed"
        assert completion1["replayStorageId"] == "storage_abc123"
        assert completion1["ticks"] == 30
        assert mock1.uploaded_replay is not None
        assert mock2.uploaded_replay is not None
        assert mock1.completion_payload == completion1

        # Independent worker runs on identical inputs must produce byte-identical replays & hashes.
        assert mock1.uploaded_replay == mock2.uploaded_replay
        assert completion1["replaySha256"] == completion2["replaySha256"]

        header = json.loads(mock1.uploaded_replay.decode("utf-8").splitlines()[0])
        assert header["match"]["teams"][0]["plans"] == ["team_0"]
        # Provenance hash written by alica_sim_run must match alica-compile-service's plansSha256 byte-for-byte!
        assert header["provenance"]["teams"]["Blue"]["plans"] == compiled["plansSha256"]


def test_validate_and_forward_record_agent_states(tmp_path):
    base = _sample_job()
    assert validate_match_job(base)["recordAgentStates"] is False

    enabled = {**base, "recordAgentStates": True}
    assert validate_match_job(enabled)["recordAgentStates"] is True

    with pytest.raises(MatchJobValidationError, match="recordAgentStates"):
        validate_match_job({**base, "recordAgentStates": "yes"})

    # Verify match.yaml receives recordAgentStates: true when enabled.
    captured_yaml = tmp_path / "captured.yaml"
    fake_sim = tmp_path / "fake_sim.sh"
    fake_sim.write_text(
        "#!/bin/sh\n"
        f'cp "$1" "{captured_yaml}"\n'
        'while [ "$#" -gt 0 ]; do\n'
        '  if [ "$1" = "--out" ]; then OUT="$2"; shift 2; continue; fi\n'
        "  shift\n"
        "done\n"
        "printf '{\"format\":\"alica-sim-replay\",\"version\":1}\\n{\"result\":{\"winner\":\"Blue\"},\"ticks\":1}\\n' > \"$OUT\"\n",
        encoding="utf-8",
    )
    fake_sim.chmod(0o755)
    out_replay = tmp_path / "replay.jsonl"
    work_root = tmp_path / "work"
    work_root.mkdir()
    execute_match_locally(
        enabled,
        sim_bin=str(fake_sim),
        plugin_paths=(),
        timeout_seconds=10.0,
        out_replay_path=str(out_replay),
        work_root=str(work_root),
    )
    loaded = yaml.safe_load(captured_yaml.read_text(encoding="utf-8"))
    assert loaded["recordAgentStates"] is True

