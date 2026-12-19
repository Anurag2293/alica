"""Core in-memory wrapper around alicaplan compile + check with safety validations."""

from __future__ import annotations

import hashlib
import os
import re
import tempfile
from dataclasses import asdict, dataclass
from typing import Iterable, Iterator, Mapping

from alicaplan.check import Finding, check_docs
from alicaplan.compiler import CompileError, compile_dir
from alicaplan.jsonio import EXTENSIONS, Doc, dumps
from alicaplan.source import EXPR_LIBRARY

ALLOWED_SOURCE_SUFFIXES = (".alica.yaml", ".layout.yaml")
MAX_SOURCE_FILES = 64
MAX_COMPILED_PLAN_FILES = 256
DEFAULT_MAX_TOTAL_SOURCE_BYTES = 2 * 1024 * 1024  # 2 MiB
VALID_IDENT_RE = re.compile(r"^[A-Za-z0-9_-]+$")
HOSTED_PLAN_EXTS = frozenset({".pml", ".beh", ".pty", ".tsk", ".cnd", ".rst"})


class InputValidationError(ValueError):
    """Raised when a compile request fails structural or path validation."""


@dataclass(frozen=True)
class SerializedFinding:
    severity: str
    code: str
    file: str
    where: str
    message: str


def validate_source_relpath(relpath: str) -> str:
    """Validate and normalize a relative POSIX path for a YAML source file."""
    if not isinstance(relpath, str) or not relpath:
        raise InputValidationError("source file path must be a non-empty string")
    if "\x00" in relpath or "\\" in relpath:
        raise InputValidationError(f"invalid characters in source path: {relpath!r}")
    if relpath.startswith("/"):
        raise InputValidationError(f"absolute source path is not allowed: {relpath!r}")
    if any(ord(ch) < 32 for ch in relpath):
        raise InputValidationError(f"control characters are not allowed in source path: {relpath!r}")

    parts = relpath.split("/")
    for part in parts:
        if part in ("", ".", ".."):
            raise InputValidationError(f"invalid path segment in source path: {relpath!r}")

    normalized = "/".join(parts)
    if not normalized.endswith(ALLOWED_SOURCE_SUFFIXES):
        raise InputValidationError(
            f"unsupported source file extension for {normalized!r}; "
            f"expected one of {', '.join(ALLOWED_SOURCE_SUFFIXES)}"
        )
    return normalized


def validate_identifier(value: object, label: str) -> str:
    """Validate a strict ASCII identifier used for library, master plan, and roleSet names."""
    if not isinstance(value, str) or not VALID_IDENT_RE.match(value):
        raise InputValidationError(f"invalid {label}: {value!r}")
    return value


def hash_plan_files(files: Mapping[str, str]) -> str:
    """Compute the exact SHA-256 digest matching alica_sim's Match::planHash()."""
    plan_items = sorted(
        ((rel, content) for rel, content in files.items() if os.path.splitext(rel)[1] in EXTENSIONS),
        key=lambda item: item[0],
    )
    sha = hashlib.sha256()
    for rel, content in plan_items:
        encoded = content.encode("utf-8")
        sha.update(f"{rel}\n{len(encoded)}\n".encode("utf-8"))
        sha.update(encoded)
    return sha.hexdigest()


def _iter_library_references(node: object, path: str) -> Iterator[tuple[str, object]]:
    """Recursively yield (location, value) for every libraryName field in a compiled JSON object."""
    if isinstance(node, dict):
        if "libraryName" in node:
            yield path, node["libraryName"]
        for key, value in node.items():
            if key == "libraryName":
                continue
            child_path = f"{path}.{key}" if path else str(key)
            yield from _iter_library_references(value, child_path)
    elif isinstance(node, list):
        for idx, item in enumerate(node):
            yield from _iter_library_references(item, f"{path}[{idx}]")


def _validate_compiled_relpath(relpath: str) -> str | None:
    """Return an error reason if a compiled output path violates the match worker's contract."""
    if not relpath:
        return "compiled output path is empty"
    if "\x00" in relpath or "\\" in relpath or relpath.startswith("/"):
        return f"invalid compiled output path: {relpath!r}"
    if any(ord(ch) < 32 for ch in relpath):
        return f"control characters in compiled output path: {relpath!r}"
    parts = relpath.split("/")
    for part in parts:
        if part in ("", ".", ".."):
            return f"invalid path segment in compiled output path: {relpath!r}"
    _, ext = os.path.splitext(relpath)
    if ext not in HOSTED_PLAN_EXTS:
        return f"unsupported compiled output extension: {relpath!r}"
    return None


def _check_hosted_constraints(
    docs: list[Doc],
    allowed_libraries: set[str] | None,
) -> list[Finding]:
    """Enforce hosted-match invariants unconditionally so playable implies worker-acceptable."""
    permitted = (set(allowed_libraries) | {"", EXPR_LIBRARY}) if allowed_libraries is not None else None
    findings: list[Finding] = []

    if len(docs) > MAX_COMPILED_PLAN_FILES:
        findings.append(
            Finding(
                severity="error",
                code="too-many-compiled-files",
                file="",
                where="",
                message=(
                    f"compiled plan tree produces {len(docs)} files, "
                    f"exceeding the hosted match limit of {MAX_COMPILED_PLAN_FILES}"
                ),
            )
        )

    seen_lower: dict[str, str] = {}
    master_plan_count = 0
    roleset_count = 0
    for doc in docs:
        data = doc.data if isinstance(doc.data, dict) else {}
        relpath = doc.relpath.replace(os.sep, "/")

        if doc.kind == "placeholder":
            findings.append(
                Finding(
                    severity="error",
                    code="disallowed-placeholder",
                    file=relpath,
                    where=f"placeholder '{data.get('name', '')}'",
                    message="placeholders are not supported in hosted matches",
                )
            )
            continue

        path_err = _validate_compiled_relpath(relpath)
        if path_err is not None:
            findings.append(
                Finding(
                    severity="error",
                    code="invalid-compiled-path",
                    file=relpath,
                    where=f"{doc.kind} '{data.get('name', '')}'",
                    message=path_err,
                )
            )
        else:
            lowered = relpath.lower()
            prev = seen_lower.get(lowered)
            if prev is not None and prev != relpath:
                findings.append(
                    Finding(
                        severity="error",
                        code="compiled-path-collision",
                        file=relpath,
                        where=f"{doc.kind} '{data.get('name', '')}'",
                        message=f"compiled file '{relpath}' collides case-insensitively with '{prev}'",
                    )
                )
            else:
                seen_lower[lowered] = relpath

        if doc.kind == "plan" and data.get("masterPlan") is True:
            master_plan_count += 1
            plan_name = data.get("name", "")
            if not isinstance(plan_name, str) or not VALID_IDENT_RE.match(plan_name):
                findings.append(
                    Finding(
                        severity="error",
                        code="invalid-master-plan-name",
                        file=relpath,
                        where=f"plan '{plan_name}'",
                        message=(
                            f"master plan name {plan_name!r} must match "
                            f"{VALID_IDENT_RE.pattern!r} for hosted matches"
                        ),
                    )
                )
        elif doc.kind == "roleset":
            roleset_count += 1
            rs_name = data.get("name", "")
            if not isinstance(rs_name, str) or not VALID_IDENT_RE.match(rs_name):
                findings.append(
                    Finding(
                        severity="error",
                        code="invalid-roleset-name",
                        file=relpath,
                        where=f"roleset '{rs_name}'",
                        message=(
                            f"roleset name {rs_name!r} must match "
                            f"{VALID_IDENT_RE.pattern!r} for hosted matches"
                        ),
                    )
                )

        # Recursively check every libraryName in the compiled JSON (behaviour, plan,
        # behaviour/plan/state/transition conditions, condition repositories, plantypes).
        root_label = f"{doc.kind} '{data.get('name', '')}'"
        for loc, lib in _iter_library_references(data, root_label):
            if lib is None or lib == "":
                continue
            if not isinstance(lib, str) or not VALID_IDENT_RE.match(lib):
                findings.append(
                    Finding(
                        severity="error",
                        code="invalid-library-name",
                        file=relpath,
                        where=loc,
                        message=(
                            f"library name {lib!r} must match "
                            f"{VALID_IDENT_RE.pattern!r} for hosted matches"
                        ),
                    )
                )
            elif permitted is not None and lib not in permitted:
                findings.append(
                    Finding(
                        severity="error",
                        code="disallowed-library",
                        file=relpath,
                        where=loc,
                        message=f"library '{lib}' is not allowed on this server",
                    )
                )

    if master_plan_count == 0:
        findings.append(
            Finding(
                severity="error",
                code="missing-master-plan",
                file="",
                where="",
                message="a hosted team plan set must define at least one master plan",
            )
        )
    if roleset_count == 0:
        findings.append(
            Finding(
                severity="error",
                code="missing-roleset",
                file="",
                where="",
                message="a hosted team plan set must define at least one roleset",
            )
        )

    return findings


def _serialize_finding(finding: Finding) -> dict[str, str]:
    return asdict(
        SerializedFinding(
            severity=finding.severity,
            code=finding.code,
            file=finding.file,
            where=finding.where,
            message=finding.message,
        )
    )


def compile_plan_files(
    files: Mapping[str, str],
    *,
    strict: bool = False,
    allowed_libraries: Iterable[str] | None = None,
    max_total_bytes: int = DEFAULT_MAX_TOTAL_SOURCE_BYTES,
) -> dict[str, object]:
    """Compile and check an in-memory map of YAML source files.

    Raises InputValidationError for malformed request inputs (bad paths, too many
    files, or oversized payloads). Returns a structured result dict for valid
    requests, including compile/checker findings and compiled JSON files when playable.
    """
    if not isinstance(files, Mapping) or not files:
        raise InputValidationError("files must be a non-empty object mapping relative paths to YAML text")
    if len(files) > MAX_SOURCE_FILES:
        raise InputValidationError(f"too many source files ({len(files)} > {MAX_SOURCE_FILES})")

    validated: list[tuple[str, str]] = []
    seen_lower: set[str] = set()
    total_bytes = 0
    has_alica_yaml = False
    for raw_path, content in files.items():
        norm_path = validate_source_relpath(raw_path)
        lowered = norm_path.lower()
        if lowered in seen_lower:
            raise InputValidationError(f"conflicting source file path: {norm_path!r}")
        seen_lower.add(lowered)
        if not isinstance(content, str):
            raise InputValidationError(f"source content for {norm_path!r} must be a string")
        encoded = content.encode("utf-8")
        total_bytes += len(encoded)
        if total_bytes > max_total_bytes:
            raise InputValidationError(f"total source size exceeds {max_total_bytes} bytes")
        if norm_path.endswith(".alica.yaml"):
            has_alica_yaml = True
        validated.append((norm_path, content))

    if not has_alica_yaml:
        raise InputValidationError("at least one *.alica.yaml source file is required")

    allowed_set: set[str] | None = None
    if allowed_libraries is not None:
        allowed_set = {validate_identifier(lib, "allowed library name") for lib in allowed_libraries}

    with tempfile.TemporaryDirectory(prefix="alica_compile_") as tmp_dir:
        for norm_path, content in validated:
            dest = os.path.join(tmp_dir, norm_path)
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            with open(dest, "w", encoding="utf-8", newline="\n") as handle:
                handle.write(content)

        try:
            docs = compile_dir(tmp_dir)
        except CompileError as err:
            return {
                "ok": False,
                "playable": False,
                "findings": [
                    {
                        "severity": "error",
                        "code": "compile",
                        "file": "",
                        "where": "",
                        "message": msg,
                    }
                    for msg in err.messages
                ],
                "files": {},
                "plansSha256": None,
                "masterPlans": [],
                "roleSets": [],
            }

    if not docs:
        return {
            "ok": False,
            "playable": False,
            "findings": [
                {
                    "severity": "error",
                    "code": "empty",
                    "file": "",
                    "where": "",
                    "message": "no ALICA elements were produced from the provided YAML sources",
                }
            ],
            "files": {},
            "plansSha256": None,
            "masterPlans": [],
            "roleSets": [],
        }

    findings = list(check_docs(docs))
    findings.extend(_check_hosted_constraints(docs, allowed_set))
    order = {"error": 0, "warning": 1}
    findings.sort(key=lambda f: (f.file, order.get(f.severity, 2), f.code, f.where, f.message))

    has_errors = any(f.severity == "error" for f in findings)
    playable = (not has_errors) and (not (strict and bool(findings)))

    master_plans = sorted(
        doc.data["name"]
        for doc in docs
        if doc.kind == "plan"
        and isinstance(doc.data, dict)
        and doc.data.get("masterPlan") is True
        and isinstance(doc.data.get("name"), str)
    )
    role_sets = sorted(
        doc.data["name"]
        for doc in docs
        if doc.kind == "roleset" and isinstance(doc.data, dict) and isinstance(doc.data.get("name"), str)
    )

    if playable:
        compiled_files = {doc.relpath.replace(os.sep, "/"): dumps(doc.data) for doc in sorted(docs, key=lambda d: d.relpath)}
        plans_sha = hash_plan_files(compiled_files)
    else:
        compiled_files = {}
        plans_sha = None

    return {
        "ok": playable,
        "playable": playable,
        "findings": [_serialize_finding(f) for f in findings],
        "files": compiled_files,
        "plansSha256": plans_sha,
        "masterPlans": master_plans,
        "roleSets": role_sets,
    }
