"""HTTP server for the hosted ALICA plan compile service (Cloud Run ready)."""

from __future__ import annotations

import argparse
import hmac
import json
import os
import sys
from dataclasses import dataclass
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

import alicaplan

from . import __version__
from .compiler_api import DEFAULT_MAX_TOTAL_SOURCE_BYTES, InputValidationError, compile_plan_files


@dataclass(frozen=True)
class ServerConfig:
    host: str = "0.0.0.0"
    port: int = 8080
    auth_token: str | None = None
    max_body_bytes: int = DEFAULT_MAX_TOTAL_SOURCE_BYTES + 256 * 1024
    default_allowed_libraries: tuple[str, ...] | None = None


class PayloadTooLargeError(Exception):
    """Raised when an HTTP request body exceeds the configured byte limit."""


class CompileHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, server_address: tuple[str, int], config: ServerConfig):
        self.config = config
        super().__init__(server_address, CompileRequestHandler)


class CompileRequestHandler(BaseHTTPRequestHandler):
    server: CompileHTTPServer  # type: ignore[assignment]

    def log_message(self, format: str, *args: object) -> None:  # noqa: A002
        # Keep stdout clean for structured logs; emit concise lines to stderr.
        sys.stderr.write(f"[compile-service] {self.address_string()} - {format % args}\n")

    def _send_json(self, status: HTTPStatus, payload: dict[str, object]) -> None:
        body = (json.dumps(payload, separators=(",", ":")) + "\n").encode("utf-8")
        self.send_response(int(status))
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _is_authorized(self) -> bool:
        expected = self.server.config.auth_token
        if not expected:
            return True
        header = self.headers.get("Authorization", "")
        if not header.startswith("Bearer "):
            return False
        supplied = header[len("Bearer ") :]
        return hmac.compare_digest(supplied.encode("utf-8"), expected.encode("utf-8"))

    def _read_chunked_body(self, limit: int) -> bytes:
        chunks: list[bytes] = []
        total = 0
        while True:
            size_line = self.rfile.readline(64 * 1024)
            if not size_line or not size_line.endswith(b"\n"):
                raise ValueError("malformed chunked encoding")
            size_token = size_line.split(b";", 1)[0].strip()
            try:
                chunk_size = int(size_token, 16)
            except ValueError as err:
                raise ValueError("invalid chunk size") from err
            if chunk_size < 0:
                raise ValueError("negative chunk size")
            if chunk_size == 0:
                # Consume trailer lines until blank line.
                while True:
                    trailer = self.rfile.readline(64 * 1024)
                    if trailer in (b"", b"\r\n", b"\n"):
                        break
                break
            total += chunk_size
            if total > limit:
                raise PayloadTooLargeError(f"request body exceeds limit of {limit} bytes")
            data = self.rfile.read(chunk_size)
            if len(data) != chunk_size:
                raise ValueError("truncated chunked body")
            crlf = self.rfile.read(2)
            if crlf != b"\r\n":
                raise ValueError("missing chunk terminator")
            chunks.append(data)
        return b"".join(chunks)

    def _read_body(self) -> bytes:
        limit = self.server.config.max_body_bytes
        transfer_encoding = self.headers.get("Transfer-Encoding", "").lower()
        if "chunked" in transfer_encoding:
            return self._read_chunked_body(limit)
        raw_len = self.headers.get("Content-Length")
        if raw_len is None:
            raise ValueError("Content-Length header is required")
        try:
            content_length = int(raw_len)
        except ValueError as err:
            raise ValueError("invalid Content-Length header") from err
        if content_length < 0:
            raise ValueError("negative Content-Length header")
        if content_length > limit:
            raise PayloadTooLargeError(f"request body exceeds limit of {limit} bytes")
        if content_length == 0:
            return b""
        data = self.rfile.read(content_length)
        if len(data) != content_length:
            raise ValueError("truncated request body")
        return data

    def do_GET(self) -> None:  # noqa: N802
        path = urlsplit(self.path).path
        if path == "/healthz":
            self._send_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "service": "alica-compile-service",
                    "version": __version__,
                    "alicaplanVersion": alicaplan.__version__,
                },
            )
            return
        self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "not found"})

    def do_POST(self) -> None:  # noqa: N802
        path = urlsplit(self.path).path
        if path != "/v1/compile":
            self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "not found"})
            return

        if not self._is_authorized():
            self._send_json(HTTPStatus.UNAUTHORIZED, {"ok": False, "error": "unauthorized"})
            return

        try:
            raw_body = self._read_body()
        except PayloadTooLargeError as err:
            self._send_json(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {"ok": False, "error": str(err)})
            return
        except ValueError as err:
            self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(err)})
            return

        try:
            body = json.loads(raw_body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as err:
            self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": f"invalid JSON body: {err}"})
            return

        if not isinstance(body, dict):
            self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "JSON body must be an object"})
            return

        files = body.get("files")
        strict = body.get("strict", False)
        if not isinstance(strict, bool):
            self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "strict must be a boolean"})
            return

        requested_libs = body.get("allowedLibraries")
        allowed_libs: list[str] | tuple[str, ...] | None
        if requested_libs is not None:
            if not isinstance(requested_libs, list) or not all(
                isinstance(lib, str) and lib and "/" not in lib and "\\" not in lib for lib in requested_libs
            ):
                self._send_json(
                    HTTPStatus.BAD_REQUEST,
                    {"ok": False, "error": "allowedLibraries must be a list of valid library names"},
                )
                return
            if self.server.config.default_allowed_libraries is not None:
                # Never allow a request to widen server-enforced library allowlists.
                allowed_libs = [lib for lib in requested_libs if lib in self.server.config.default_allowed_libraries]
            else:
                allowed_libs = requested_libs
        else:
            allowed_libs = self.server.config.default_allowed_libraries

        try:
            result = compile_plan_files(
                files,
                strict=strict,
                allowed_libraries=allowed_libs,
                max_total_bytes=self.server.config.max_body_bytes,
            )
        except InputValidationError as err:
            self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(err)})
            return
        except Exception as err:  # pragma: no cover - defensive fallback
            self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"ok": False, "error": f"internal error: {err}"})
            return

        self._send_json(HTTPStatus.OK, result)

    def do_PUT(self) -> None:  # noqa: N802
        self._send_json(HTTPStatus.METHOD_NOT_ALLOWED, {"ok": False, "error": "method not allowed"})

    def do_DELETE(self) -> None:  # noqa: N802
        self._send_json(HTTPStatus.METHOD_NOT_ALLOWED, {"ok": False, "error": "method not allowed"})


def create_server(config: ServerConfig) -> CompileHTTPServer:
    return CompileHTTPServer((config.host, config.port), config)


def parse_env_allowed_libraries(raw: str | None) -> tuple[str, ...] | None:
    if raw is None:
        return None
    cleaned = [part.strip() for part in raw.split(",") if part.strip()]
    return tuple(cleaned)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run the ALICA plan compile HTTP service.")
    parser.add_argument("--host", default=os.environ.get("HOST", "0.0.0.0"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8080")))
    parser.add_argument("--token", default=os.environ.get("ALICA_COMPILE_TOKEN"))
    parser.add_argument(
        "--max-body-bytes",
        type=int,
        default=int(os.environ.get("ALICA_COMPILE_MAX_BYTES", str(DEFAULT_MAX_TOTAL_SOURCE_BYTES + 256 * 1024))),
    )
    parser.add_argument(
        "--allowed-libraries",
        default=os.environ.get("ALICA_ALLOWED_LIBRARIES"),
        help="Optional comma-separated server-wide allowlist of runtime library names",
    )
    args = parser.parse_args(argv)

    config = ServerConfig(
        host=args.host,
        port=args.port,
        auth_token=args.token or None,
        max_body_bytes=args.max_body_bytes,
        default_allowed_libraries=parse_env_allowed_libraries(args.allowed_libraries),
    )
    server = create_server(config)
    sys.stderr.write(f"[compile-service] listening on http://{config.host}:{config.port}\n")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
