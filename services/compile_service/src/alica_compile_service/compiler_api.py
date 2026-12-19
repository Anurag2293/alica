"""Core in-memory wrapper around alicaplan compile + check with safety validations."""

from __future__ import annotations

import hashlib
import os
import tempfile
from dataclasses import asdict, dataclass
from typing import Iterable, Mapping

from alicaplan.check import Finding, check_docs
from alicaplan.compiler import CompileError, compile_dir
from alicaplan.jsonio import EXTENSIONS, Doc, dumps
from alicaplan.source import EXPR_LIBRARY

ALLOWED_SOURCE_SUFFIXES = (".alica.yaml", ".layout.yaml")
MAX_SOURCE_FILES = 64
DEFAULT_MAX_TOTAL_SOURCE_BYTES = 2 * 1024 * 1024  # 2 MiB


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


def _check_allowed_libraries(docs: Iterable[Doc], allowed_libraries: set[str]) -> list[Finding]:
    """Ensure compiled docs only reference allowed runtime libraries or alica_expr."""
    permitted = set(allowed_libraries) | {"", EXPR_LIBRARY}
    findings: list[Finding] = []

    def check_lib(lib: object, doc: Doc, where: str) -> None:
        if isinstance(lib, str) and lib not in permitted:
            findings.append(
                Finding(
                    severity="error",
                    code="disallowed-library",
                    file=doc.relpath,
                    where=where,
                    message=f"library '{lib}' is not allowed on this server",
                )
            )

    for doc in docs:
        data = doc.data if isinstance(doc.data, dict) else {}
        if doc.kind == "behaviour":
            check_lib(data.get("libraryName", ""), doc, f"behaviour '{data.get('name', '')}'")
        elif doc.kind == "plan":
            plan_label = f"plan '{data.get('name', '')}'"
            check_lib(data.get("libraryName", ""), doc, plan_label)
            for cond_key in ("preCondition", "runtimeCondition", "postCondition"):
                cond = data.get(cond_key)
                if isinstance(cond, dict):
                    check_lib(cond.get("libraryName", ""), doc, f"{plan_label} {cond_key}")
            transitions = data.get("transitions")
            if isinstance(transitions, list):
                for tr in transitions:
                    if isinstance(tr, dict):
                        pre = tr.get("preCondition")
                        if isinstance(pre, dict):
                            check_lib(pre.get("libraryName", ""), doc, f"{plan_label} transition preCondition")
        elif doc.kind == "conditionrepository":
            conditions = data.get("conditions")
            if isinstance(conditions, list):
                for cond in conditions:
                    if isinstance(cond, dict):
                        cname = cond.get("name", "")
                        check_lib(cond.get("libraryName", ""), doc, f"condition '{cname}'")
        elif doc.kind == "plantype":
            check_lib(data.get("libraryName", ""), doc, f"plantype '{data.get('name', '')}'")
        elif doc.kind == "placeholder":
            findings.append(
                Finding(
                    severity="error",
                    code="disallowed-placeholder",
                    file=doc.relpath,
                    where=f"placeholder '{data.get('name', '')}'",
                    message="placeholders are not supported in hosted matches",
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
        allowed_set = set()
        for lib in allowed_libraries:
            if not isinstance(lib, str) or not lib or "/" in lib or "\\" in lib:
                raise InputValidationError(f"invalid allowed library name: {lib!r}")
            allowed_set.add(lib)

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
    if allowed_set is not None:
        findings.extend(_check_allowed_libraries(docs, allowed_set))
        order = {"error": 0, "warning": 1}
        findings.sort(key=lambda f: (f.file, order[f.severity], f.code, f.where, f.message))

    has_errors = any(f.severity == "error" for f in findings)
    playable = (not has_errors) and (not (strict and bool(findings)))

    master_plans = sorted(
        doc.data["name"]
        for doc in docs
        if doc.kind == "plan" and isinstance(doc.data, dict) and doc.data.get("masterPlan") is True and isinstance(doc.data.get("name"), str)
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
