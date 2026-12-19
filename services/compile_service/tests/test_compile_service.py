import json
import threading
import urllib.error
import urllib.request

import pytest

from alica_compile_service.compiler_api import InputValidationError, compile_plan_files, hash_plan_files
from alica_compile_service.server import ServerConfig, create_server

VALID_TEAM_YAML = """\
task_repository:
  tasks: [Play]

condition_repository:
  conditions:
    BallAhead:
      expr: "global.ball_x > 0"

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
      Hold: []
    transitions:
      - Active -> Hold: BallAhead

roleset:
  roles:
    Striker:
      priorities: { Play: 0.9 }
"""

WARNING_ONLY_YAML = """\
task_repository:
  tasks: [Play, Attack]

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
      Active: [Sub]
  Sub:
    entryPoints:
      - { task: Attack, state: Run }
    states:
      Run: [Chase]

roleset:
  roles:
    Striker:
      priorities: { Play: 0.9, Attack: 0.9 }
"""


def _post_json(url: str, body: bytes | dict, headers: dict[str, str] | None = None) -> tuple[int, dict]:
    raw = body if isinstance(body, bytes) else json.dumps(body).encode("utf-8")
    req_headers = {"Content-Type": "application/json"}
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, data=raw, headers=req_headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        return err.code, json.loads(err.read().decode("utf-8"))


def test_compile_valid_plan_returns_files_and_deterministic_sha():
    res1 = compile_plan_files({"team.alica.yaml": VALID_TEAM_YAML}, allowed_libraries=["football_behaviours"])
    res2 = compile_plan_files({"team.alica.yaml": VALID_TEAM_YAML}, allowed_libraries=["football_behaviours"])

    assert res1["ok"] is True
    assert res1["playable"] is True
    assert res1["findings"] == []
    assert res1["masterPlans"] == ["Match"]
    assert res1["roleSets"] == ["RoleSet"]
    assert "Match.pml" in res1["files"]
    assert "RoleSet.rst" in res1["files"]
    assert res1["plansSha256"] == hash_plan_files(res1["files"])
    assert res1["plansSha256"] == res2["plansSha256"]


def test_disallowed_library_marks_plan_unplayable():
    res = compile_plan_files({"team.alica.yaml": VALID_TEAM_YAML}, allowed_libraries=["other_lib"])
    assert res["ok"] is False
    assert res["playable"] is False
    assert res["files"] == {}
    assert res["plansSha256"] is None
    assert any(f["code"] == "disallowed-library" for f in res["findings"])


def test_strict_mode_treats_warnings_as_unplayable():
    non_strict = compile_plan_files({"team.alica.yaml": WARNING_ONLY_YAML}, strict=False)
    assert non_strict["playable"] is True
    assert any(f["severity"] == "warning" for f in non_strict["findings"])

    strict = compile_plan_files({"team.alica.yaml": WARNING_ONLY_YAML}, strict=True)
    assert strict["playable"] is False
    assert strict["files"] == {}


def test_compile_error_returns_structured_finding():
    res = compile_plan_files({"team.alica.yaml": "plans:\n  Bad:\n    states: [not, a, map]\n"})
    assert res["ok"] is False
    assert res["playable"] is False
    assert res["findings"]
    assert all(f["severity"] == "error" for f in res["findings"])


@pytest.mark.parametrize(
    "bad_path",
    [
        "../escape.alica.yaml",
        "/abs.alica.yaml",
        "dir\\win.alica.yaml",
        "bad.txt",
        "a//b.alica.yaml",
        "null\x00.alica.yaml",
    ],
)
def test_rejects_invalid_source_paths(bad_path):
    with pytest.raises(InputValidationError):
        compile_plan_files({bad_path: VALID_TEAM_YAML})


def test_http_server_health_auth_compile_and_limits():
    server = create_server(
        ServerConfig(
            host="127.0.0.1",
            port=0,
            auth_token="secret-token",
            max_body_bytes=4096,
            default_allowed_libraries=("football_behaviours",),
        )
    )
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        base = f"http://127.0.0.1:{port}"
        with urllib.request.urlopen(f"{base}/healthz", timeout=5) as resp:
            assert resp.status == 200
            health = json.loads(resp.read().decode("utf-8"))
            assert health["ok"] is True

        # Missing auth -> 401
        status, data = _post_json(f"{base}/v1/compile", {"files": {"team.alica.yaml": VALID_TEAM_YAML}})
        assert status == 401
        assert data["ok"] is False

        # Valid auth -> 200 playable
        auth = {"Authorization": "Bearer secret-token"}
        status, data = _post_json(
            f"{base}/v1/compile",
            {"files": {"team.alica.yaml": VALID_TEAM_YAML}},
            headers=auth,
        )
        assert status == 200
        assert data["playable"] is True
        assert data["plansSha256"]

        # Request cannot widen server allowlist
        status, data = _post_json(
            f"{base}/v1/compile",
            {
                "files": {"team.alica.yaml": VALID_TEAM_YAML.replace("football_behaviours", "evil_lib")},
                "allowedLibraries": ["evil_lib"],
            },
            headers=auth,
        )
        assert status == 200
        assert data["playable"] is False
        assert any(f["code"] == "disallowed-library" for f in data["findings"])

        # Oversized body -> 413
        status, _ = _post_json(f"{base}/v1/compile", b"x" * 5000, headers=auth)
        assert status == 413

        # Bad path -> 400
        status, _ = _post_json(
            f"{base}/v1/compile",
            {"files": {"../pwn.alica.yaml": VALID_TEAM_YAML}},
            headers=auth,
        )
        assert status == 400

        # Chunked Transfer-Encoding -> 200
        import http.client

        payload = json.dumps({"files": {"team.alica.yaml": VALID_TEAM_YAML}}).encode("utf-8")
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        try:
            conn.putrequest("POST", "/v1/compile")
            conn.putheader("Authorization", "Bearer secret-token")
            conn.putheader("Content-Type", "application/json")
            conn.putheader("Transfer-Encoding", "chunked")
            conn.endheaders()
            mid = len(payload) // 2
            for part in (payload[:mid], payload[mid:]):
                conn.send(f"{len(part):x}\r\n".encode("ascii") + part + b"\r\n")
            conn.send(b"0\r\n\r\n")
            resp = conn.getresponse()
            chunked_data = json.loads(resp.read().decode("utf-8"))
            assert resp.status == 200
            assert chunked_data["playable"] is True
        finally:
            conn.close()
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
