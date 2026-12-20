"""Headless match worker bridging Convex match jobs and alica_sim_run.

Convex worker HTTP contract (Bearer ``WORKER_TOKEN``):
- ``POST /api/worker/claim`` with ``{"matchId": str, "claimId": str}``:
  - ``200``: match job JSON payload. Must be idempotent when the same ``claimId``
    re-claims an already-``running`` match (handles lost claim responses on retry).
  - ``409`` with ``{"code": "already_finished"}`` or ``{"status": "completed"|"failed"}``:
    raises ``MatchAlreadyFinishedError`` (CLI exits ``0``).
  - Any other ``409`` (including ``{"code": "already_claimed"}``, ``{"status": "running"}``,
    plain text, or empty body): raises ``MatchClaimConflictError`` (CLI exits ``1``).
- ``POST /api/worker/upload-url`` with ``{"matchId": str}`` -> ``{"uploadUrl": str}``.
- ``POST <uploadUrl>`` (``Content-Type: application/x-ndjson``) -> ``{"storageId": str}``.
- ``POST /api/worker/complete`` with completion or failure payload. Must be
  idempotent or reject terminal-state transitions (the worker will not follow a
  transient or 409 completion error with a ``failed`` report).
"""

from __future__ import annotations

import argparse
import hashlib
import http.client
import json
import math
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass
from typing import Any, Iterable, Iterator

import yaml

VALID_IDENT_RE = re.compile(r"^[A-Za-z0-9_-]+$")
ALLOWED_PLAN_EXTS = frozenset({".pml", ".beh", ".pty", ".tsk", ".cnd", ".rst"})
EXPR_LIBRARY = "alica_expr"
MAX_PLAN_FILES_PER_TEAM = 256
UINT64_MAX = (1 << 64) - 1
INT64_MIN = -(1 << 63)
INT64_MAX = (1 << 63) - 1
MAX_ERROR_CHARS = 2000
TRANSIENT_HTTP_CODES = frozenset({429, 502, 503, 504})


class MatchJobValidationError(ValueError):
    """Raised when a claimed match payload fails schema or safety validation."""


class MatchAlreadyHandledError(Exception):
    """Base error when the backend returns 409 for a match claim."""


class MatchAlreadyFinishedError(MatchAlreadyHandledError):
    """Raised when the match is already completed or failed (worker may exit 0)."""


class MatchClaimConflictError(MatchAlreadyHandledError):
    """Raised when another active worker currently holds the claim (worker must exit non-zero)."""


class WorkerExecutionError(RuntimeError):
    """Raised when executing alica_sim_run or uploading the replay fails."""


class TransientBackendError(WorkerExecutionError):
    """Raised when a transient network or 5xx error prevents talking to Convex."""


@dataclass(frozen=True)
class WorkerConfig:
    match_id: str
    convex_site_url: str
    worker_token: str
    claim_id: str | None = None
    sim_bin: str = "alica_sim_run"
    plugin_paths: tuple[str, ...] = ()
    allowed_libraries: tuple[str, ...] | None = None
    timeout_seconds: float = 120.0
    http_timeout_seconds: float = 30.0


def _validate_identifier(value: Any, field: str) -> str:
    if not isinstance(value, str) or not VALID_IDENT_RE.match(value):
        raise MatchJobValidationError(f"{field} must match {VALID_IDENT_RE.pattern!r}, got {value!r}")
    return value


def _validate_plan_relpath(relpath: Any) -> str:
    if not isinstance(relpath, str) or not relpath:
        raise MatchJobValidationError("plan file path must be a non-empty string")
    if "\x00" in relpath or "\\" in relpath or relpath.startswith("/"):
        raise MatchJobValidationError(f"invalid plan file path: {relpath!r}")
    if any(ord(ch) < 32 for ch in relpath):
        raise MatchJobValidationError(f"control characters in plan file path: {relpath!r}")
    parts = relpath.split("/")
    for part in parts:
        if part in ("", ".", ".."):
            raise MatchJobValidationError(f"invalid path segment in plan file path: {relpath!r}")
    normalized = "/".join(parts)
    _, ext = os.path.splitext(normalized)
    if ext not in ALLOWED_PLAN_EXTS:
        raise MatchJobValidationError(f"disallowed plan file extension: {normalized!r}")
    return normalized


def _iter_library_names(node: Any, path: str) -> Iterator[tuple[str, Any]]:
    if isinstance(node, dict):
        if "libraryName" in node:
            yield path, node["libraryName"]
        for key, value in node.items():
            if key == "libraryName":
                continue
            child = f"{path}.{key}" if path else str(key)
            yield from _iter_library_names(value, child)
    elif isinstance(node, list):
        for idx, item in enumerate(node):
            yield from _iter_library_names(item, f"{path}[{idx}]")


def _validate_plan_file_content(
    relpath: str,
    content: str,
    *,
    allowed_libraries: set[str] | None,
) -> None:
    """Validate compiled plan JSON structure and ensure every libraryName is safe."""
    try:
        parsed = json.loads(content)
    except json.JSONDecodeError as err:
        raise MatchJobValidationError(f"plan file {relpath!r} is not valid JSON: {err}") from err
    if not isinstance(parsed, dict):
        raise MatchJobValidationError(f"plan file {relpath!r} must contain a JSON object")

    permitted = (allowed_libraries | {EXPR_LIBRARY}) if allowed_libraries is not None else None
    for loc, lib in _iter_library_names(parsed, relpath):
        if lib is None or lib == "":
            continue
        if not isinstance(lib, str) or not VALID_IDENT_RE.match(lib):
            raise MatchJobValidationError(
                f"invalid libraryName {lib!r} at {loc}: must match {VALID_IDENT_RE.pattern!r}"
            )
        if permitted is not None and lib not in permitted:
            raise MatchJobValidationError(f"disallowed libraryName {lib!r} at {loc}")


def _parse_uint64(value: Any, field: str) -> int:
    if isinstance(value, bool):
        raise MatchJobValidationError(f"{field} must be an unsigned 64-bit integer, got bool")
    if isinstance(value, int):
        parsed = value
    elif isinstance(value, str) and re.match(r"^\d+$", value):
        parsed = int(value, 10)
    else:
        raise MatchJobValidationError(f"{field} must be an unsigned 64-bit integer, got {value!r}")
    if parsed < 0 or parsed > UINT64_MAX:
        raise MatchJobValidationError(f"{field} out of uint64 range: {parsed}")
    return parsed


def _parse_int64(value: Any, field: str) -> int:
    if isinstance(value, bool):
        raise MatchJobValidationError(f"{field} must be a 64-bit integer, got bool")
    if isinstance(value, int):
        parsed = value
    elif isinstance(value, str) and re.match(r"^-?\d+$", value):
        parsed = int(value, 10)
    else:
        raise MatchJobValidationError(f"{field} must be a 64-bit integer, got {value!r}")
    if parsed < INT64_MIN or parsed > INT64_MAX:
        raise MatchJobValidationError(f"{field} out of int64 range: {parsed}")
    return parsed


def _require_positive_float(value: Any, field: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise MatchJobValidationError(f"{field} must be a positive number")
    val = float(value)
    if not math.isfinite(val) or val <= 0.0:
        raise MatchJobValidationError(f"{field} must be a finite positive number, got {value!r}")
    return val


def validate_match_job(
    job: Any,
    *,
    allowed_libraries: Iterable[str] | None = None,
) -> dict[str, Any]:
    """Validate and normalize a match job payload returned by Convex."""
    if not isinstance(job, dict):
        raise MatchJobValidationError("match job payload must be a JSON object")

    allowed_set: set[str] | None = None
    if allowed_libraries is not None:
        allowed_set = {_validate_identifier(lib, "allowed_libraries") for lib in allowed_libraries}

    match_id = job.get("matchId")
    if not isinstance(match_id, str) or not match_id:
        raise MatchJobValidationError("matchId must be a non-empty string")

    world_plugin = _validate_identifier(job.get("worldPlugin"), "worldPlugin")
    world_params = job.get("worldParams", {})
    if not isinstance(world_params, dict):
        raise MatchJobValidationError("worldParams must be an object")

    seed = _parse_uint64(job.get("seed"), "seed")
    dt = _require_positive_float(job.get("dt"), "dt")
    duration = _require_positive_float(job.get("duration"), "duration")

    record_every = job.get("recordEvery", 1)
    if isinstance(record_every, bool) or not isinstance(record_every, int) or record_every < 1:
        raise MatchJobValidationError("recordEvery must be a positive integer")

    record_agent_states = job.get("recordAgentStates", False)
    if not isinstance(record_agent_states, bool):
        raise MatchJobValidationError("recordAgentStates must be a boolean")

    engine = job.get("engine", {})
    if not isinstance(engine, dict):
        raise MatchJobValidationError("engine must be an object")

    raw_teams = job.get("teams")
    if not isinstance(raw_teams, list) or not raw_teams:
        raise MatchJobValidationError("teams must be a non-empty list")

    teams: list[dict[str, Any]] = []
    seen_team_names: set[str] = set()
    for t_idx, raw_team in enumerate(raw_teams):
        if not isinstance(raw_team, dict):
            raise MatchJobValidationError(f"teams[{t_idx}] must be an object")
        name = raw_team.get("name")
        if not isinstance(name, str) or not name:
            raise MatchJobValidationError(f"teams[{t_idx}].name must be a non-empty string")
        if name in seen_team_names:
            raise MatchJobValidationError(f"duplicate team name: {name!r}")
        seen_team_names.add(name)

        role_set = _validate_identifier(raw_team.get("roleSet"), f"teams[{t_idx}].roleSet")
        master_plan = _validate_identifier(raw_team.get("masterPlan"), f"teams[{t_idx}].masterPlan")

        raw_plan_files = raw_team.get("planFiles")
        if not isinstance(raw_plan_files, dict) or not raw_plan_files:
            raise MatchJobValidationError(f"teams[{t_idx}].planFiles must be a non-empty object")
        if len(raw_plan_files) > MAX_PLAN_FILES_PER_TEAM:
            raise MatchJobValidationError(f"teams[{t_idx}].planFiles exceeds limit of {MAX_PLAN_FILES_PER_TEAM}")

        plan_files: dict[str, str] = {}
        seen_lower: set[str] = set()
        for raw_rel, content in raw_plan_files.items():
            norm_rel = _validate_plan_relpath(raw_rel)
            if norm_rel.lower() in seen_lower:
                raise MatchJobValidationError(f"teams[{t_idx}] conflicting plan file path: {norm_rel!r}")
            seen_lower.add(norm_rel.lower())
            if not isinstance(content, str):
                raise MatchJobValidationError(f"teams[{t_idx}].planFiles[{norm_rel!r}] must be a string")
            _validate_plan_file_content(norm_rel, content, allowed_libraries=allowed_set)
            plan_files[norm_rel] = content

        raw_players = raw_team.get("players")
        if not isinstance(raw_players, list) or not raw_players:
            raise MatchJobValidationError(f"teams[{t_idx}].players must be a non-empty list")

        players: list[dict[str, Any]] = []
        for p_idx, raw_player in enumerate(raw_players):
            if not isinstance(raw_player, dict):
                raise MatchJobValidationError(f"teams[{t_idx}].players[{p_idx}] must be an object")
            p_name = raw_player.get("name")
            if not isinstance(p_name, str) or not p_name:
                raise MatchJobValidationError(f"teams[{t_idx}].players[{p_idx}].name must be a non-empty string")
            p_id = _parse_int64(raw_player.get("id"), f"teams[{t_idx}].players[{p_idx}].id")
            p_obj: dict[str, Any] = {"name": p_name, "id": p_id}
            if "params" in raw_player and raw_player["params"] is not None:
                p_obj["params"] = raw_player["params"]
            if "local" in raw_player and raw_player["local"] is not None:
                if not isinstance(raw_player["local"], dict):
                    raise MatchJobValidationError(f"teams[{t_idx}].players[{p_idx}].local must be an object")
                p_obj["local"] = raw_player["local"]
            players.append(p_obj)

        teams.append(
            {
                "name": name,
                "roleSet": role_set,
                "masterPlan": master_plan,
                "planFiles": plan_files,
                "players": players,
            }
        )

    return {
        "matchId": match_id,
        "worldPlugin": world_plugin,
        "worldParams": world_params,
        "seed": seed,
        "dt": dt,
        "duration": duration,
        "recordEvery": record_every,
        "recordAgentStates": record_agent_states,
        "engine": engine,
        "teams": teams,
    }


def inspect_replay_file(replay_path: str) -> dict[str, Any]:
    """Stream-hash a replay JSONL file and extract its final result line."""
    sha = hashlib.sha256()
    total_bytes = 0
    last_non_empty = b""
    buf = b""

    with open(replay_path, "rb") as handle:
        while True:
            chunk = handle.read(65536)
            if not chunk:
                break
            sha.update(chunk)
            total_bytes += len(chunk)
            combined = buf + chunk
            lines = combined.split(b"\n")
            buf = lines.pop()
            for line in lines:
                stripped = line.strip()
                if stripped:
                    last_non_empty = stripped

    if buf.strip():
        last_non_empty = buf.strip()

    if total_bytes == 0 or not last_non_empty:
        raise WorkerExecutionError("alica_sim_run produced an empty replay file")

    try:
        trailer = json.loads(last_non_empty.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as err:
        raise WorkerExecutionError(f"invalid replay result trailer JSON: {err}") from err

    if not isinstance(trailer, dict) or not isinstance(trailer.get("result"), dict):
        raise WorkerExecutionError("replay trailer is missing result object")
    ticks = trailer.get("ticks")
    if isinstance(ticks, bool) or not isinstance(ticks, int) or ticks < 0:
        raise WorkerExecutionError("replay trailer is missing non-negative integer ticks")

    return {
        "result": trailer["result"],
        "ticks": ticks,
        "replaySha256": sha.hexdigest(),
        "replayBytes": total_bytes,
    }


def _validate_http_url(url: str, label: str) -> str:
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise WorkerExecutionError(f"invalid {label} URL: {url!r}")
    return url


class ConvexWorkerClient:
    """Minimal stdlib HTTP client for Convex worker endpoints."""

    def __init__(
        self,
        base_url: str,
        token: str,
        timeout: float = 30.0,
        max_retries: int = 3,
        retry_backoff_seconds: float = 0.5,
    ):
        self.base_url = _validate_http_url(base_url.rstrip("/"), "Convex site")
        self.token = token
        self.timeout = timeout
        self.max_retries = max(1, max_retries)
        self.retry_backoff_seconds = max(0.0, retry_backoff_seconds)

    def _post_json(self, path: str, payload: dict[str, Any], *, retries: int = 1) -> dict[str, Any]:
        url = f"{self.base_url}{path}"
        body = json.dumps(payload).encode("utf-8")
        attempts = max(1, retries)
        for attempt in range(attempts):
            req = urllib.request.Request(
                url,
                data=body,
                headers={
                    "Content-Type": "application/json",
                    "Authorization": f"Bearer {self.token}",
                },
                method="POST",
            )
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                    raw = resp.read().decode("utf-8")
                    return json.loads(raw) if raw.strip() else {}
            except urllib.error.HTTPError as err:
                err_body = err.read().decode("utf-8", errors="replace")[:500]
                if err.code == 409:
                    conflict_data: dict[str, Any] = {}
                    try:
                        parsed_err = json.loads(err_body)
                        if isinstance(parsed_err, dict):
                            conflict_data = parsed_err
                    except json.JSONDecodeError:
                        pass
                    if conflict_data.get("code") == "already_finished" or conflict_data.get("status") in (
                        "completed",
                        "failed",
                    ):
                        raise MatchAlreadyFinishedError(err_body or "match already finished") from err
                    raise MatchClaimConflictError(err_body or "match claim conflict") from err
                if err.code in TRANSIENT_HTTP_CODES:
                    if attempt + 1 < attempts:
                        time.sleep(self.retry_backoff_seconds * (2**attempt))
                        continue
                    raise TransientBackendError(f"HTTP {err.code} from {path}: {err_body}") from err
                raise WorkerExecutionError(f"HTTP {err.code} from {path}: {err_body}") from err
            except (urllib.error.URLError, http.client.HTTPException, OSError) as err:
                if attempt + 1 < attempts:
                    time.sleep(self.retry_backoff_seconds * (2**attempt))
                    continue
                detail = getattr(err, "reason", None) or str(err) or err.__class__.__name__
                raise TransientBackendError(f"network error calling {path}: {detail}") from err
        raise TransientBackendError(f"exhausted retries calling {path}")  # pragma: no cover

    def claim_match(self, match_id: str, claim_id: str | None = None) -> dict[str, Any]:
        payload: dict[str, Any] = {"matchId": match_id}
        if claim_id:
            payload["claimId"] = claim_id
        # Retrying claim is safe when claimId is supplied because the backend treats
        # identical claimIds for an active claim as idempotent.
        retries = self.max_retries if claim_id else 1
        return self._post_json("/api/worker/claim", payload, retries=retries)

    def create_upload_url(self, match_id: str) -> str:
        data = self._post_json("/api/worker/upload-url", {"matchId": match_id}, retries=self.max_retries)
        upload_url = data.get("uploadUrl")
        if not isinstance(upload_url, str) or not upload_url:
            raise WorkerExecutionError("Convex upload-url endpoint did not return uploadUrl")
        return _validate_http_url(upload_url, "upload")

    def upload_replay(self, upload_url: str, replay_path: str) -> str:
        _validate_http_url(upload_url, "upload")
        file_size = os.path.getsize(replay_path)
        for attempt in range(self.max_retries):
            with open(replay_path, "rb") as handle:
                req = urllib.request.Request(
                    upload_url,
                    data=handle,
                    headers={
                        "Content-Type": "application/x-ndjson",
                        "Content-Length": str(file_size),
                    },
                    method="POST",
                )
                try:
                    with urllib.request.urlopen(req, timeout=max(self.timeout, 60.0)) as resp:
                        data = json.loads(resp.read().decode("utf-8"))
                    break
                except urllib.error.HTTPError as err:
                    err_body = err.read().decode("utf-8", errors="replace")[:500]
                    if err.code in TRANSIENT_HTTP_CODES:
                        if attempt + 1 < self.max_retries:
                            time.sleep(self.retry_backoff_seconds * (2**attempt))
                            continue
                        raise TransientBackendError(f"HTTP {err.code} uploading replay: {err_body}") from err
                    raise WorkerExecutionError(f"HTTP {err.code} uploading replay: {err_body}") from err
                except (urllib.error.URLError, http.client.HTTPException, OSError) as err:
                    if attempt + 1 < self.max_retries:
                        time.sleep(self.retry_backoff_seconds * (2**attempt))
                        continue
                    detail = getattr(err, "reason", None) or str(err) or err.__class__.__name__
                    raise TransientBackendError(f"network error uploading replay: {detail}") from err

        storage_id = data.get("storageId")
        if not isinstance(storage_id, str) or not storage_id:
            raise WorkerExecutionError("replay upload did not return storageId")
        return storage_id

    def complete_match(self, payload: dict[str, Any]) -> None:
        self._post_json("/api/worker/complete", payload, retries=self.max_retries)


def _normalize_replay_header(replay_path: str, team_dirs: list[tuple[int, str]]) -> None:
    """Replace ephemeral temp plan paths in replay header line 1 with stable team_N labels."""
    replacements: list[tuple[bytes, bytes]] = []
    for idx, team_dir in team_dirs:
        stable = json.dumps(f"team_{idx}", ensure_ascii=False).encode("utf-8")
        candidates = {
            os.path.abspath(team_dir),
            os.path.realpath(team_dir),
            os.path.normpath(team_dir),
        }
        for path_str in sorted(candidates, key=len, reverse=True):
            raw_utf8 = json.dumps(path_str, ensure_ascii=False).encode("utf-8")
            ascii_escaped = json.dumps(path_str, ensure_ascii=True).encode("utf-8")
            replacements.append((raw_utf8, stable))
            if ascii_escaped != raw_utf8:
                replacements.append((ascii_escaped, stable))

    tmp_path = f"{replay_path}.norm"
    with open(replay_path, "rb") as src, open(tmp_path, "wb") as dst:
        first_line = src.readline()
        if first_line:
            normalized_header = first_line
            for old_lit, new_lit in replacements:
                normalized_header = normalized_header.replace(old_lit, new_lit)
            # Sanity-check that the header remains valid JSON.
            try:
                json.loads(normalized_header.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError) as err:
                raise WorkerExecutionError(f"replay header is not valid JSON: {err}") from err
            dst.write(normalized_header)
        while True:
            chunk = src.read(65536)
            if not chunk:
                break
            dst.write(chunk)
    os.replace(tmp_path, replay_path)


def execute_match_locally(
    job: dict[str, Any],
    *,
    sim_bin: str,
    plugin_paths: tuple[str, ...],
    allowed_libraries: Iterable[str] | None = None,
    timeout_seconds: float,
    out_replay_path: str,
    work_root: str,
) -> dict[str, Any]:
    """Materialize team plans + match.yaml in work_root and run alica_sim_run."""
    validated = validate_match_job(job, allowed_libraries=allowed_libraries)
    trusted_libs = [os.path.abspath(p) for p in plugin_paths if p]

    yaml_teams: list[dict[str, Any]] = []
    team_dirs: list[tuple[int, str]] = []
    for idx, team in enumerate(validated["teams"]):
        team_dir = os.path.join(work_root, f"team_{idx}")
        team_dirs.append((idx, team_dir))
        os.makedirs(team_dir, exist_ok=True)
        for rel, content in team["planFiles"].items():
            dest = os.path.join(team_dir, rel)
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            with open(dest, "w", encoding="utf-8", newline="\n") as handle:
                handle.write(content)

        team_entry: dict[str, Any] = {
            "name": team["name"],
            "plans": [team_dir],
            "roleSet": team["roleSet"],
            "masterPlan": team["masterPlan"],
            "players": team["players"],
        }
        if trusted_libs:
            team_entry["libraries"] = trusted_libs
        yaml_teams.append(team_entry)

    match_doc: dict[str, Any] = {
        "world": {
            "plugin": validated["worldPlugin"],
            "params": validated["worldParams"],
        },
        "seed": validated["seed"],
        "dt": validated["dt"],
        "duration": validated["duration"],
        "recordEvery": validated["recordEvery"],
        "teams": yaml_teams,
    }
    if validated["recordAgentStates"]:
        match_doc["recordAgentStates"] = True
    if validated["engine"]:
        match_doc["engine"] = validated["engine"]

    match_yaml_path = os.path.join(work_root, "match.yaml")
    with open(match_yaml_path, "w", encoding="utf-8") as handle:
        yaml.safe_dump(match_doc, handle, sort_keys=False)

    sim_work_dir = os.path.join(work_root, "sim_work")
    cmd = [sim_bin, match_yaml_path, "--out", out_replay_path, "--work", sim_work_dir]
    for plugin_dir in trusted_libs:
        cmd.extend(["--plugin-path", plugin_dir])

    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=timeout_seconds,
            check=False,
        )
    except subprocess.TimeoutExpired as err:
        raise WorkerExecutionError(f"match exceeded timeout of {timeout_seconds}s") from err
    except OSError as err:
        raise WorkerExecutionError(f"failed to launch {sim_bin}: {err}") from err

    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip()
        if len(detail) > MAX_ERROR_CHARS:
            detail = detail[-MAX_ERROR_CHARS:]
        raise WorkerExecutionError(f"alica_sim_run exited with status {proc.returncode}: {detail}")

    _normalize_replay_header(out_replay_path, team_dirs)
    return inspect_replay_file(out_replay_path)


def run_match_job(config: WorkerConfig, client: ConvexWorkerClient | None = None) -> dict[str, Any]:
    """Claim a match from Convex, run alica_sim_run, upload replay, and report result."""
    api = client or ConvexWorkerClient(
        config.convex_site_url,
        config.worker_token,
        timeout=config.http_timeout_seconds,
    )
    claim_id = config.claim_id or os.environ.get("CLOUD_RUN_EXECUTION") or str(uuid.uuid4())

    raw_job = api.claim_match(config.match_id, claim_id=claim_id)
    reporting_completion = False
    try:
        validated_job = validate_match_job(raw_job, allowed_libraries=config.allowed_libraries)
        if validated_job["matchId"] != config.match_id:
            raise MatchJobValidationError(
                f"claimed matchId {validated_job['matchId']!r} does not match requested {config.match_id!r}"
            )
        with tempfile.TemporaryDirectory(prefix="alica_worker_") as tmp_dir:
            replay_path = os.path.join(tmp_dir, "replay.jsonl")
            summary = execute_match_locally(
                validated_job,
                sim_bin=config.sim_bin,
                plugin_paths=config.plugin_paths,
                allowed_libraries=config.allowed_libraries,
                timeout_seconds=config.timeout_seconds,
                out_replay_path=replay_path,
                work_root=tmp_dir,
            )
            upload_url = api.create_upload_url(config.match_id)
            storage_id = api.upload_replay(upload_url, replay_path)

        completion = {
            "matchId": config.match_id,
            "status": "completed",
            "replayStorageId": storage_id,
            "replaySha256": summary["replaySha256"],
            "replayBytes": summary["replayBytes"],
            "result": summary["result"],
            "ticks": summary["ticks"],
        }
        reporting_completion = True
        api.complete_match(completion)
        return completion
    except Exception as err:
        if reporting_completion and isinstance(err, (TransientBackendError, MatchAlreadyHandledError)):
            # Do not overwrite a completed match with a permanent failure on transient or 409 completion errors.
            raise
        message = str(err).strip() or err.__class__.__name__
        if len(message) > MAX_ERROR_CHARS:
            message = message[:MAX_ERROR_CHARS]
        try:
            api.complete_match(
                {
                    "matchId": config.match_id,
                    "status": "failed",
                    "error": message,
                }
            )
        except Exception as report_err:
            sys.stderr.write(f"[match-worker] failed to report match failure: {report_err}\n")
        raise


def _parse_plugin_paths(cli_paths: list[str] | None, env_raw: str | None) -> tuple[str, ...]:
    paths: list[str] = []
    if env_raw:
        paths.extend(part for part in env_raw.split(os.pathsep) if part)
    if cli_paths:
        paths.extend(part for part in cli_paths if part)
    return tuple(paths)


def _parse_allowed_libraries(raw: str | None) -> tuple[str, ...] | None:
    if raw is None:
        return None
    cleaned = [part.strip() for part in raw.split(",") if part.strip()]
    for lib in cleaned:
        _validate_identifier(lib, "ALICA_ALLOWED_LIBRARIES")
    return tuple(cleaned)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run a single hosted ALICA match job.")
    parser.add_argument("--match-id", default=os.environ.get("MATCH_ID"))
    parser.add_argument("--convex-url", default=os.environ.get("CONVEX_SITE_URL"))
    parser.add_argument("--token", default=os.environ.get("WORKER_TOKEN"))
    parser.add_argument("--claim-id", default=os.environ.get("CLOUD_RUN_EXECUTION"))
    parser.add_argument("--sim-bin", default=os.environ.get("ALICA_SIM_RUN", "alica_sim_run"))
    parser.add_argument("--plugin-path", action="append", default=[])
    parser.add_argument("--allowed-libraries", default=os.environ.get("ALICA_ALLOWED_LIBRARIES"))
    parser.add_argument("--timeout", type=float, default=float(os.environ.get("MATCH_TIMEOUT_SECONDS", "120")))
    args = parser.parse_args(argv)

    if not args.match_id:
        sys.stderr.write("alica-match-worker: --match-id or MATCH_ID is required\n")
        return 2
    if not args.convex_url:
        sys.stderr.write("alica-match-worker: --convex-url or CONVEX_SITE_URL is required\n")
        return 2
    if not args.token:
        sys.stderr.write("alica-match-worker: --token or WORKER_TOKEN is required\n")
        return 2

    try:
        allowed_libs = _parse_allowed_libraries(args.allowed_libraries)
    except MatchJobValidationError as err:
        sys.stderr.write(f"alica-match-worker: {err}\n")
        return 2

    config = WorkerConfig(
        match_id=args.match_id,
        convex_site_url=args.convex_url,
        worker_token=args.token,
        claim_id=args.claim_id or None,
        sim_bin=args.sim_bin,
        plugin_paths=_parse_plugin_paths(args.plugin_path, os.environ.get("ALICA_PLUGIN_PATH")),
        allowed_libraries=allowed_libs,
        timeout_seconds=args.timeout,
    )

    try:
        result = run_match_job(config)
    except MatchAlreadyFinishedError as err:
        sys.stderr.write(f"[match-worker] match {config.match_id} already finished: {err}\n")
        return 0
    except MatchClaimConflictError as err:
        sys.stderr.write(f"[match-worker] match {config.match_id} active claim conflict: {err}\n")
        return 1
    except Exception as err:
        sys.stderr.write(f"[match-worker] match {config.match_id} failed: {err}\n")
        return 1

    sys.stdout.write(json.dumps(result) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
