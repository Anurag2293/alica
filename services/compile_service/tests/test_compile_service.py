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


def test_disallowed_library_in_behaviour_and_terminal_state_conditions():
    beh_cond_yaml = """\
task_repository:
  tasks: [Play]

behaviours:
  Chase:
    library: football_behaviours
    frequency: 30
    implementation: GoToBall
    pre:
      library: evil_lib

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
    res_beh = compile_plan_files({"team.alica.yaml": beh_cond_yaml}, allowed_libraries=["football_behaviours"])
    assert res_beh["playable"] is False
    assert any(f["code"] == "disallowed-library" and "evil_lib" in f["message"] for f in res_beh["findings"])

    terminal_post_yaml = """\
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
      Done:
        terminal: success
        post:
          library: evil_lib
    transitions:
      - Run -> Done: { expr: "any_child_success()" }

roleset:
  roles:
    Striker:
      priorities: { Play: 0.9, Attack: 0.9 }
"""
    res_term = compile_plan_files({"team.alica.yaml": terminal_post_yaml}, allowed_libraries=["football_behaviours"])
    assert res_term["playable"] is False
    assert any(f["code"] == "disallowed-library" and "evil_lib" in f["message"] for f in res_term["findings"])


def test_unconditional_hosted_safety_checks_without_allowlist():
    # Path-traversal library name rejected even when allowed_libraries=None.
    traversal_yaml = VALID_TEAM_YAML.replace("football_behaviours", "../../../../tmp/evil")
    res_trav = compile_plan_files({"team.alica.yaml": traversal_yaml}, allowed_libraries=None)
    assert res_trav["playable"] is False
    assert any(f["code"] == "invalid-library-name" for f in res_trav["findings"])

    # Placeholders rejected unconditionally even when allowed_libraries=None.
    placeholder_yaml = """\
task_repository:
  tasks: [Play]

placeholders:
  Slot: {}

plans:
  Match:
    master: true
    entryPoints:
      - { task: Play, state: Active }
    states:
      Active: [Slot]

roleset:
  roles:
    Striker:
      priorities: { Play: 0.9 }
"""
    res_plh = compile_plan_files({"team.alica.yaml": placeholder_yaml}, allowed_libraries=None)
    assert res_plh["playable"] is False
    assert any(f["code"] == "disallowed-placeholder" for f in res_plh["findings"])

    # Master plan / roleset names incompatible with worker identifier regex rejected.
    bad_master_yaml = VALID_TEAM_YAML.replace("  Match:\n", "  Match.v2:\n")
    res_name = compile_plan_files({"team.alica.yaml": bad_master_yaml}, allowed_libraries=["football_behaviours"])
    assert res_name["playable"] is False
    assert any(f["code"] == "invalid-master-plan-name" for f in res_name["findings"])

    # Case-colliding compiled paths (Chase.beh vs chase.beh) rejected.
    collision_yaml = """\
task_repository:
  tasks: [Play]

behaviours:
  Chase:
    library: football_behaviours
    frequency: 30
    implementation: GoToBall
  chase:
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
      Alt: [chase]
    transitions:
      - Active -> Alt: { expr: "global.ball_x > 0" }

roleset:
  roles:
    Striker:
      priorities: { Play: 0.9 }
"""
    res_col = compile_plan_files({"team.alica.yaml": collision_yaml}, allowed_libraries=["football_behaviours"])
    assert res_col["playable"] is False
    assert any(f["code"] == "compiled-path-collision" for f in res_col["findings"])

    # >256 compiled files rejected so worker cap is never exceeded.
    beh_lines = "\n".join(
        f"  Beh{i}:\n    library: football_behaviours\n    frequency: 30\n    implementation: GoToBall"
        for i in range(260)
    )
    many_yaml = (
        "task_repository:\n  tasks: [Play]\n\nbehaviours:\n"
        + beh_lines
        + "\n\nplans:\n  Match:\n    master: true\n    entryPoints:\n      - { task: Play, state: Active }\n"
        + "    states:\n      Active: [Beh0]\n\nroleset:\n  roles:\n    Striker:\n      priorities: { Play: 0.9 }\n"
    )
    res_many = compile_plan_files({"team.alica.yaml": many_yaml}, allowed_libraries=["football_behaviours"])
    assert res_many["playable"] is False
    assert any(f["code"] == "too-many-compiled-files" for f in res_many["findings"])


def test_http_server_fails_closed_by_default():
    # Default ServerConfig has no auth_token and empty default_allowed_libraries.
    server = create_server(ServerConfig(host="127.0.0.1", port=0))
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        status, data = _post_json(f"http://127.0.0.1:{port}/v1/compile", {"files": {"team.alica.yaml": VALID_TEAM_YAML}})
        assert status == 401
        assert data["ok"] is False
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)

    # Even with auth enabled, default empty allowlist rejects native libs and request cannot widen it.
    server2 = create_server(ServerConfig(host="127.0.0.1", port=0, auth_token="secret"))
    port2 = server2.server_address[1]
    thread2 = threading.Thread(target=server2.serve_forever, daemon=True)
    thread2.start()
    try:
        status, data = _post_json(
            f"http://127.0.0.1:{port2}/v1/compile",
            {
                "files": {"team.alica.yaml": VALID_TEAM_YAML},
                "allowedLibraries": ["football_behaviours"],
            },
            headers={"Authorization": "Bearer secret"},
        )
        assert status == 200
        assert data["playable"] is False
        assert any(f["code"] == "disallowed-library" for f in data["findings"])
    finally:
        server2.shutdown()
        server2.server_close()
        thread2.join(timeout=5)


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


def test_task_only_submission_is_not_playable():
    res = compile_plan_files({"team.alica.yaml": "task_repository:\n  tasks: [Play]\n"})
    assert res["ok"] is False
    assert res["playable"] is False
    codes = {f["code"] for f in res["findings"]}
    assert "missing-master-plan" in codes
    assert "missing-roleset" in codes


def test_malformed_layout_returns_compile_finding_instead_of_500():
    huge_int = "9" * 400
    for bad_layout in (
        "Match:\n  states: [Active]\n",
        "Match:\n  states:\n    Active: [2026-12-20, 0]\n",
        "Match:\n  states:\n    Active: [.inf, 0]\n",
        f"Match:\n  states:\n    Active: [{huge_int}, 0]\n",
        "Match:\n  transitions:\n    'Active -> Hold': [[true, 1]]\n",
        f"Match:\n  transitions:\n    'Active -> Hold': [[{huge_int}, 1]]\n",
    ):
        res = compile_plan_files(
            {"team.alica.yaml": VALID_TEAM_YAML, "team.layout.yaml": bad_layout},
            allowed_libraries=["football_behaviours"],
        )
        assert res["ok"] is False
        assert res["playable"] is False
        assert any(f["code"] == "compile" and "team.layout.yaml" in f["message"] for f in res["findings"])

    # Also verify via HTTP server (must be 200 with structured finding, never 500).
    server = create_server(
        ServerConfig(
            host="127.0.0.1",
            port=0,
            auth_token="secret",
            default_allowed_libraries=("football_behaviours",),
        )
    )
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        for bad_layout in (
            "Match:\n  states: [Active]\n",
            "Match:\n  states:\n    Active: [2026-12-20, 0]\n",
        ):
            status, data = _post_json(
                f"http://127.0.0.1:{port}/v1/compile",
                {"files": {"team.alica.yaml": VALID_TEAM_YAML, "team.layout.yaml": bad_layout}},
                headers={"Authorization": "Bearer secret"},
            )
            assert status == 200
            assert data["playable"] is False
            assert any("team.layout.yaml" in f["message"] for f in data["findings"])
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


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
