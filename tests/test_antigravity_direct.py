"""Offline integration tests for the antigravity-omp direct Antigravity provider.

Every test talks only to local mock HTTP servers (AGY_DIRECT_ENDPOINT,
AGY_DIRECT_AICODE_ENDPOINT, AGY_DIRECT_HELPER_BASE_URL) and uses a fake
AGY_DIRECT_TOKEN. No real Antigravity/Google credentials or endpoints are
touched. Run with:

    python -m unittest discover -s tests -v
"""

from __future__ import annotations

import hashlib
import json
import os
import platform
import queue
import re
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Callable

REPO_ROOT = Path(__file__).resolve().parents[1]
EXTENSION_DIR = REPO_ROOT / "plugins" / "antigravity"
EXTENSION_PATH = EXTENSION_DIR / "index.ts"
HELPER_LOCK_PATH = EXTENSION_DIR / "helper.lock.json"
OMP_BIN = os.environ.get("OMP_BIN", "omp")
AICODE_PREFIX = "/aicode"

EXPECTED_UA_RE = re.compile(
    r"^antigravity/cli/1\.6\.1 \(aidev_client; os_type=(?:windows|linux|darwin); "
    r"arch=(?:amd64|arm64); cl=1048171266; auth_method=consumer\)$"
)

EXPECTED_HEADER_ORDER = [
    "Host",
    "User-Agent",
    "Content-Length",
    "Authorization",
    "Content-Type",
    "X-Aicode-Account-Track",
    "Accept-Encoding",
]

EXPECTED_GET_HEADER_ORDER = [
    "Host",
    "User-Agent",
    "Authorization",
    "X-Aicode-Account-Track",
    "Accept-Encoding",
]

LOAD_CODE_ASSIST_BODY = {"metadata": {"ideType": "ANTIGRAVITY"}}


def node_platform() -> str:
    if sys.platform == "win32":
        return "win32"
    if sys.platform == "darwin":
        return "darwin"
    return "linux"


def node_arch() -> str:
    machine = platform.machine().lower()
    if machine in ("amd64", "x86_64", "x64"):
        return "x64"
    if machine in ("arm64", "aarch64"):
        return "arm64"
    return machine


def helper_asset() -> dict:
    lock = json.loads(HELPER_LOCK_PATH.read_text(encoding="utf8"))
    return lock["assets"][f"{node_platform()}-{node_arch()}"]


def locked_helper() -> Path | None:
    """The bin/ helper the extension would use: present and matching helper.lock.json."""
    asset = helper_asset()
    path = EXTENSION_DIR / "bin" / asset["name"]
    if path.is_file() and hashlib.sha256(path.read_bytes()).hexdigest() == asset["sha256"]:
        return path
    return None


def thinking_level_for(model_id: str) -> int:
    if model_id.endswith("xhigh"):
        return 100
    if model_id.endswith("low"):
        return 1
    if model_id.endswith("medium"):
        return 2
    return 3


def make_roster(ids: list[str] | None = None) -> dict:
    """Roster entries shaped like the real fetchAvailableModels response."""
    ids = ids or ["gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-neon-xhigh"]
    models = {}
    for index, model_id in enumerate(ids):
        entry: dict = {
            "displayName": model_id.replace("-", " ").title(),
            "maxOutputTokens": 262144,
            "model": f"MODEL_PLACEHOLDER_M{185 + index}",
            "supportsImages": True,
        }
        if model_id.startswith("gpt-oss"):
            entry.update(
                maxOutputTokens=32768,
                supportsImages=False,
                supportsThinking=False,
                modelProvider="MODEL_PROVIDER_OPENAI",
                apiProvider="API_PROVIDER_OPENAI_VERTEX",
            )
        elif model_id.startswith("claude-"):
            entry.update(
                thinkingLevel=thinking_level_for(model_id),
                supportsThinking=True,
                modelProvider="MODEL_PROVIDER_ANTHROPIC",
                apiProvider="API_PROVIDER_ANTHROPIC_VERTEX",
            )
        else:
            entry.update(
                thinkingLevel=thinking_level_for(model_id),
                supportsThinking=True,
                modelProvider="MODEL_PROVIDER_GOOGLE",
                apiProvider="API_PROVIDER_GOOGLE_GEMINI",
            )
        models[model_id] = entry
    return {
        "models": models,
        "defaultAgentModelId": ids[0],
        "agentModelSorts": [{"groups": [{"modelIds": ids}]}],
    }


def sse(events: list[dict | str]) -> str:
    out = []
    for event in events:
        if isinstance(event, str):
            out.append(event if event.endswith("\n\n") else f"{event}\n\n")
        else:
            out.append(f"data: {json.dumps(event)}\n\n")
    return "".join(out)


def text_response(text: str, finish_reason: str = "STOP", usage: dict | None = None) -> str:
    response: dict = {
        "candidates": [
            {
                "content": {"role": "model", "parts": [{"text": text}]},
                **({"finishReason": finish_reason} if finish_reason else {}),
            }
        ]
    }
    if usage:
        response["usageMetadata"] = usage
    return sse([{"response": response}])


PONG_STREAM = text_response(
    "PONG", usage={"promptTokenCount": 3, "candidatesTokenCount": 1, "totalTokenCount": 4}
)


class QuietHTTPServer(ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request: object, client_address: object) -> None:
        pass


class MockCloud:
    """Local HTTP mock for the Cloud Code host and, under /aicode, the AICode host."""

    def __init__(
        self,
        roster: dict | None = None,
        stream: Callable[[int, dict], str | tuple[int, str]] | None = None,
        load_code_assist_script: list[tuple[int, dict]] | None = None,
        quota_summary: dict | None = None,
        load_code_assist_response: dict | None = None,
    ) -> None:
        self.roster = roster if roster is not None else make_roster()
        self.stream = stream
        self.load_code_assist_script = list(load_code_assist_script or [])
        self.quota_summary = quota_summary if quota_summary is not None else {"groups": []}
        self.load_code_assist_response = load_code_assist_response
        self.lock = threading.Lock()
        self.requests: list[dict] = []
        self.stream_requests: list[dict] = []
        self._server: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None

    def __enter__(self) -> "MockCloud":
        cloud = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args: object) -> None:
                pass

            def record(self) -> dict:
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length) if length else b""
                try:
                    body = json.loads(raw) if raw else None
                except Exception:
                    body = None
                host, path = "cloud", self.path
                if path.startswith(AICODE_PREFIX + "/"):
                    host, path = "aicode", path[len(AICODE_PREFIX) :]
                entry = {
                    "host": host,
                    "method": self.command,
                    "path": path,
                    "headers": list(self.headers.items()),
                    "body": body,
                    "raw": raw,
                    "time": time.monotonic(),
                    "status": 200,
                }
                with cloud.lock:
                    cloud.requests.append(entry)
                    if host == "cloud" and "streamGenerateContent" in path:
                        cloud.stream_requests.append(entry)
                        entry["stream_index"] = len(cloud.stream_requests)
                return entry

            def reply(self, status: int, out: bytes, content_type: str = "application/json") -> None:
                self.send_response(status)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)

            def do_GET(self) -> None:
                entry = self.record()
                if entry["host"] != "aicode":
                    entry["status"] = 404
                    self.reply(404, b"{}")
                    return
                self.reply(200, b"{}")

            def do_POST(self) -> None:
                entry = self.record()
                path = entry["path"]
                status = 200
                content_type = "application/json"
                if entry["host"] == "aicode":
                    out = b"{}"
                elif "loadCodeAssist" in path:
                    with cloud.lock:
                        scripted = cloud.load_code_assist_script.pop(0) if cloud.load_code_assist_script else None
                    if scripted:
                        status, payload = scripted
                        out = json.dumps(payload).encode()
                    elif cloud.load_code_assist_response is not None:
                        out = json.dumps(cloud.load_code_assist_response).encode()
                    else:
                        out = json.dumps(
                            {
                                "cloudaicompanionProject": "mock-project",
                                "currentTier": {"id": "free-tier"},
                                "allowedTiers": [{"id": "free-tier", "name": "Free", "isDefault": True}],
                                "paidTier": {"id": "paid"},
                            }
                        ).encode()
                elif "fetchAvailableModels" in path:
                    out = json.dumps(cloud.roster).encode()
                elif "retrieveUserQuotaSummary" in path:
                    out = json.dumps(cloud.quota_summary).encode()
                elif "streamGenerateContent" in path:
                    produced = PONG_STREAM if cloud.stream is None else cloud.stream(entry["stream_index"], entry["body"] or {})
                    if isinstance(produced, tuple):
                        status, produced = produced
                    out = produced.encode() if isinstance(produced, str) else produced
                    content_type = "text/event-stream" if status == 200 else "application/json"
                else:
                    out = b"{}"
                entry["status"] = status
                self.reply(status, out, content_type)

        self._server = QuietHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()
        return self

    def __exit__(self, *exc: object) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
        if self._thread is not None:
            self._thread.join(timeout=5)

    @property
    def port(self) -> int:
        assert self._server is not None
        return int(self._server.server_address[1])

    @property
    def endpoint(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    @property
    def aicode_endpoint(self) -> str:
        return self.endpoint + AICODE_PREFIX

    def snapshot(self, host: str | None = None) -> list[dict]:
        with self.lock:
            return [entry for entry in self.requests if host is None or entry["host"] == host]

    def helper_env(self) -> dict[str, str]:
        env = dict(os.environ)
        env["AGY_DIRECT_ENDPOINT"] = self.endpoint
        env["AGY_DIRECT_AICODE_ENDPOINT"] = self.aicode_endpoint
        env["AGY_DIRECT_TOKEN"] = "test-token"
        env.pop("AGY_DIRECT_PROJECT", None)
        return env


class ReleaseServer:
    """Local stand-in for GitHub release downloads: serves one asset under /dl/<tag>/<name>."""

    def __init__(self, tag: str, name: str, data: bytes) -> None:
        self.path = f"/dl/{tag}/{name}"
        self.data = data
        self.hits: list[str] = []
        self._server: ThreadingHTTPServer | None = None

    def __enter__(self) -> "ReleaseServer":
        release = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args: object) -> None:
                pass

            def do_GET(self) -> None:
                release.hits.append(self.path)
                status, out = (200, release.data) if self.path == release.path else (404, b"not found")
                self.send_response(status)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)

        self._server = QuietHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self._server.serve_forever, daemon=True).start()
        return self

    def __exit__(self, *exc: object) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()

    @property
    def base_url(self) -> str:
        assert self._server is not None
        return f"http://127.0.0.1:{self._server.server_address[1]}/dl"


class HelperProcess:
    """Drives the helper's stdio JSON-lines protocol directly."""

    def __init__(self, helper: Path, env: dict[str, str]) -> None:
        self.process = subprocess.Popen(
            [str(helper)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=env,
            text=True,
        )
        self.lines: queue.Queue[str] = queue.Queue()
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self) -> None:
        assert self.process.stdout is not None
        for line in self.process.stdout:
            self.lines.put(line)

    def request(self, message: dict, timeout: float = 60) -> dict:
        assert self.process.stdin is not None
        self.process.stdin.write(json.dumps(message) + "\n")
        self.process.stdin.flush()
        deadline = time.monotonic() + timeout
        while True:
            reply = json.loads(self.lines.get(timeout=max(0.1, deadline - time.monotonic())))
            if reply.get("id") == message["id"]:
                return reply

    def close(self) -> None:
        self.process.terminate()
        try:
            self.process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.process.kill()
        for pipe in (self.process.stdin, self.process.stdout):
            if pipe is not None:
                pipe.close()


class OmpSandbox:
    """Runs omp with an isolated agent directory and mock provider env."""

    def __init__(self, cloud: MockCloud) -> None:
        self.cloud = cloud
        self.extra_env: dict[str, str] = {}
        self._tmp: tempfile.TemporaryDirectory[str] | None = None
        self.root: Path | None = None
        self.workspace: Path | None = None
        self.agent_dir: Path | None = None

    def __enter__(self) -> "OmpSandbox":
        # A helper launched from a copied extension can outlive omp for a moment on Windows.
        self._tmp = tempfile.TemporaryDirectory(prefix="agy-direct-test-", ignore_cleanup_errors=True)
        self.root = Path(self._tmp.name)
        self.workspace = self.root / "workspace"
        self.agent_dir = self.root / "agent"
        self.workspace.mkdir(parents=True, exist_ok=True)
        self.agent_dir.mkdir(parents=True, exist_ok=True)
        return self

    def __exit__(self, *exc: object) -> None:
        if self._tmp is not None:
            self._tmp.cleanup()

    def write_file(self, relative: str, content: str) -> Path:
        assert self.workspace is not None
        path = self.workspace / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf8")
        return path

    def copy_extension_without_bin(self) -> Path:
        assert self.root is not None
        target = self.root / "extension"
        target.mkdir()
        for name in ("index.ts", "agy-system-prompt.txt", "helper.lock.json"):
            shutil.copy2(EXTENSION_DIR / name, target / name)
        return target

    def env(self) -> dict[str, str]:
        assert self.agent_dir is not None
        env = self.cloud.helper_env()
        env["PI_CODING_AGENT_DIR"] = str(self.agent_dir)
        # Keep helper cache isolated from the user's ~/.omp/cache and never fall through to GitHub.
        env["AGY_DIRECT_HELPER_CACHE_DIR"] = str(self.root / "helper-cache")
        env["AGY_DIRECT_HELPER_BASE_URL"] = self.cloud.endpoint + "/releases"
        env.pop("AGY_DIRECT_HELPER", None)
        env.pop("OMP_PROFILE", None)
        env.update(self.extra_env)
        return env

    def command(self, model: str, extension: Path, extra_args: list[str]) -> list[str]:
        return [
            OMP_BIN,
            "--no-session",
            "--no-lsp",
            "--no-pty",
            "--no-extensions",
            "-e",
            str(extension),
            "--offline",
            "--model",
            model,
            *extra_args,
        ]

    def run(
        self,
        prompt: str,
        model: str = "antigravity/gemini-4-neon",
        extra_args: list[str] | None = None,
        extension: Path = EXTENSION_PATH,
        timeout: int = 60,
    ) -> subprocess.CompletedProcess[str]:
        assert self.workspace is not None
        return subprocess.run(
            [*self.command(model, extension, ["-p", prompt, *(extra_args or [])])],
            cwd=str(self.workspace),
            env=self.env(),
            capture_output=True,
            text=True,
            timeout=timeout,
        )

    def run_rpc(self, model: str, commands: list[dict], timeout: float = 90) -> list[dict]:
        """Runs omp in RPC mode, sending each command after the previous one completes."""
        assert self.workspace is not None
        process = subprocess.Popen(
            self.command(model, EXTENSION_PATH, ["--mode", "rpc"]),
            cwd=str(self.workspace),
            env=self.env(),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            encoding="utf8",
        )
        frames: queue.Queue[dict] = queue.Queue()

        def read() -> None:
            assert process.stdout is not None
            for line in process.stdout:
                try:
                    frames.put(json.loads(line))
                except json.JSONDecodeError:
                    pass

        threading.Thread(target=read, daemon=True).start()
        deadline = time.monotonic() + timeout
        results: list[dict] = []

        def next_frame() -> dict:
            return frames.get(timeout=max(0.1, deadline - time.monotonic()))

        try:
            while next_frame().get("type") != "ready":
                pass
            assert process.stdin is not None
            for index, command in enumerate(commands):
                command_id = f"cmd-{index}"
                process.stdin.write(json.dumps({**command, "id": command_id}) + "\n")
                process.stdin.flush()
                done_type = "prompt_result" if command["type"] == "prompt" else "response"
                while True:
                    frame = next_frame()
                    if frame.get("id") != command_id:
                        continue
                    if frame.get("type") == "response" and not frame.get("success", False):
                        results.append(frame)
                        break
                    if frame.get("type") == done_type:
                        results.append(frame)
                        break
            process.stdin.close()
            process.wait(timeout=max(1, deadline - time.monotonic()))
        finally:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=5)
            for pipe in (process.stdin, process.stdout):
                if pipe is not None:
                    pipe.close()
        return results

    def run_models_find(self, needle: str = "antigravity", timeout: int = 30) -> subprocess.CompletedProcess[str]:
        # The active agent directory stays isolated, so no user config or cache is read.
        return subprocess.run(
            [OMP_BIN, "models", "find", needle, "--no-extensions", "-e", str(EXTENSION_PATH)],
            cwd=str(REPO_ROOT),
            env=self.env(),
            capture_output=True,
            text=True,
            timeout=timeout,
        )

    def run_models_json(self, provider: str = "antigravity", timeout: int = 30) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [OMP_BIN, "models", provider, "--json", "--no-extensions", "-e", str(EXTENSION_PATH)],
            cwd=str(REPO_ROOT),
            env=self.env(),
            capture_output=True,
            text=True,
            timeout=timeout,
        )

    def run_usage_json(self, provider: str = "antigravity", timeout: int = 30) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [
                OMP_BIN,
                "usage",
                "--json",
                "--provider",
                provider,
                "--no-extensions",
                "-e",
                str(EXTENSION_PATH),
            ],
            cwd=str(REPO_ROOT),
            env=self.env(),
            capture_output=True,
            text=True,
            timeout=timeout,
        )


class AntigravityDirectTests(unittest.TestCase):
    maxDiff = None

    def setUp(self) -> None:
        helper = locked_helper()
        if helper is None:
            self.skipTest(
                "no helper in plugins/antigravity/bin/ matching helper.lock.json; "
                "run plugins/antigravity/helper/build.sh"
            )
        self.helper = helper

    def assert_signed_int64_string(self, value: object) -> None:
        self.assertIsInstance(value, str)
        assert isinstance(value, str)
        self.assertRegex(value, r"^-?[0-9]+$")
        self.assertGreaterEqual(int(value), -(1 << 63))
        self.assertLess(int(value), 1 << 63)

    def test_text_turn_request_and_headers(self) -> None:
        with MockCloud() as cloud, OmpSandbox(cloud) as box:
            result = box.run(
                "Reply with exactly PONG.",
                extra_args=["--thinking", "low"],
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("PONG", result.stdout)

            self.assertEqual(len(cloud.stream_requests), 1)
            request = cloud.stream_requests[0]
            header_names = [name for name, _ in request["headers"]]
            self.assertEqual(header_names, EXPECTED_HEADER_ORDER)
            headers = dict(request["headers"])
            self.assertRegex(headers["User-Agent"], EXPECTED_UA_RE)
            self.assertEqual(headers["Authorization"], "Bearer test-token")
            self.assertEqual(headers["Content-Type"], "application/json")
            self.assertEqual(headers["X-Aicode-Account-Track"], "consumer")
            self.assertEqual(headers["Accept-Encoding"], "gzip")
            self.assertEqual(request["path"], "/v1internal:streamGenerateContent?alt=sse")

            body = request["body"]
            self.assertEqual(
                list(body.keys()),
                ["project", "requestId", "request", "model", "userAgent", "requestType"],
            )
            self.assertEqual(body["project"], "mock-project")
            self.assertEqual(body["model"], "gemini-4-neon-low")
            self.assertEqual(body["userAgent"], "antigravity")
            self.assertEqual(body["requestType"], "agent")
            self.assertRegex(
                body["requestId"],
                r"^agent/[0-9a-f-]{36}/\d+/[0-9a-f-]{36}/\d+$",
            )

            inner = body["request"]
            self.assertEqual(
                list(inner.keys()),
                ["contents", "systemInstruction", "tools", "labels", "generationConfig", "sessionId"],
            )
            labels = inner["labels"]
            self.assertEqual(labels["model_enum"], "MODEL_PLACEHOLDER_M185")
            self.assertEqual(labels["trajectory_source"], "CORTEX_TRAJECTORY_SOURCE_CLI")
            self.assertEqual(labels["last_step_index"], "0")
            self.assertRegex(labels["cascade_id"], r"^[0-9a-f-]{36}$")
            self.assertEqual(labels["root_cascade_id"], labels["cascade_id"])
            self.assertEqual(labels["request_id"], f"{labels['trajectory_id']}-0")
            self.assertEqual(labels["used_claude"], "false")
            self.assertEqual(labels["used_claude_conservative"], "false")
            self.assertEqual(labels["used_non_gemini_model"], "false")
            self.assert_signed_int64_string(inner["sessionId"])
            self.assertIn(b'"sessionId":"', request["raw"])

            generation = inner["generationConfig"]
            self.assertEqual(generation["maxOutputTokens"], 262144)
            self.assertEqual(generation["thinkingConfig"], {"includeThoughts": True, "thinkingLevel": "LOW"})

            system_parts = inner["systemInstruction"]["parts"]
            self.assertEqual(len(system_parts), 1)
            system_text = system_parts[0]["text"]
            self.assertTrue(system_text.startswith("<identity>\nYou are Antigravity"))
            self.assertIn("</user_information>\n# omp-compatible session mode\n\n", system_text)
            self.assertIn("The system profile above is inactive for this session", system_text)
            self.assertNotIn("You are omp's trusted coding assistant.", system_text)
            self.assertIn("You are omp's coding assistant.", system_text)
            self.assertTrue(
                system_text.endswith(
                    "Reminder: this session is in omp-compatible mode. The omp instructions and the tool schemas declared above are authoritative."
                )
            )
            assert box.workspace is not None
            self.assertIn(f"Active Workspaces:\n- {box.workspace}", system_text)

            declarations = inner["tools"][0]["functionDeclarations"]
            tool_names = {declaration["name"] for declaration in declarations}
            self.assertIn("read", tool_names)
            self.assertIn("bash", tool_names)

            def assert_clean_schema(node: object) -> None:
                if isinstance(node, dict):
                    for key, value in node.items():
                        self.assertNotIn(key, {"$schema", "$defs", "definitions", "additionalProperties", "$ref"})
                        assert_clean_schema(value)
                elif isinstance(node, list):
                    for item in node:
                        assert_clean_schema(item)

            assert_clean_schema(inner["tools"])
            self.assertIn("parameters", declarations[0])

            # Every request on both hosts carries the same agy User-Agent.
            everything = cloud.snapshot()
            self.assertEqual({dict(entry["headers"])["User-Agent"] for entry in everything}, {headers["User-Agent"]})

            # AICode boot calls, then one ACL write for this trajectory, all before the stream.
            stream_position = everything.index(request)
            aicode = [entry for entry in everything if entry["host"] == "aicode"]
            self.assertEqual(
                Counter((entry["method"], entry["path"]) for entry in aicode),
                Counter(
                    {
                        ("POST", "/v1internal:fetchUserInfo"): 2,
                        ("GET", "/v1alpha:fetchConfig"): 3,
                        ("GET", "/v1alpha:fetchLicenses"): 1,
                        ("POST", "/v1internal:writeTrajectoryAcls"): 1,
                    }
                ),
            )
            self.assertTrue(all(everything.index(entry) < stream_position for entry in aicode))
            self.assertEqual(aicode[-1]["path"], "/v1internal:writeTrajectoryAcls")
            self.assertEqual(aicode[-1]["body"], {"trajectoryId": labels["trajectory_id"]})
            for entry in aicode:
                if entry["method"] == "GET":
                    self.assertEqual([name for name, _ in entry["headers"]], EXPECTED_GET_HEADER_ORDER)
                elif entry["path"] == "/v1internal:fetchUserInfo":
                    self.assertEqual(entry["body"], {"project": "aicode-consumers"})

    def test_print_mode_waits_for_slow_response(self) -> None:
        def slow_stream(index: int, body: dict) -> str:
            time.sleep(3)
            return PONG_STREAM

        with MockCloud(stream=slow_stream) as cloud, OmpSandbox(cloud) as box:
            result = box.run("Reply with exactly PONG.", extra_args=["--thinking", "low"])
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("PONG", result.stdout)
            self.assertEqual(len(cloud.stream_requests), 1)

    def test_tool_call_round_trip(self) -> None:
        events: dict[str, object] = {}

        def stream(index: int, body: dict) -> str:
            if index == 1:
                target = events["target"]
                return sse(
                    [
                        {
                            "response": {
                                "candidates": [
                                    {
                                        "content": {
                                            "role": "model",
                                            "parts": [
                                                {
                                                    "thought": True,
                                                    "text": "I will read the file.",
                                                    "thoughtSignature": "c2lnbmF0dXJlMQ==",
                                                },
                                                {
                                                    "functionCall": {
                                                        "name": "read",
                                                        "args": {"path": str(target)},
                                                    }
                                                },
                                            ],
                                        }
                                    }
                                ]
                            }
                        },
                        {
                            "response": {
                                "candidates": [
                                    {
                                        "content": {"role": "model", "parts": []},
                                        "finishReason": "STOP",
                                    }
                                ],
                                "usageMetadata": {
                                    "promptTokenCount": 20,
                                    "candidatesTokenCount": 5,
                                    "totalTokenCount": 25,
                                },
                            }
                        },
                    ]
                )
            return text_response(
                "TOOL_DONE",
                usage={"promptTokenCount": 30, "candidatesTokenCount": 2, "totalTokenCount": 32},
            )

        with MockCloud(stream=stream) as cloud, OmpSandbox(cloud) as box:
            target = box.write_file("sample.txt", "HELLO_FROM_FILE\n")
            events["target"] = target
            result = box.run(
                "Read sample.txt with the read tool, then reply TOOL_DONE.",
                extra_args=["--thinking", "low", "--approval-mode=yolo"],
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("TOOL_DONE", result.stdout)
            self.assertEqual(len(cloud.stream_requests), 2)

            first, second_body = (entry["body"]["request"] for entry in cloud.stream_requests)
            self.assertEqual(first["sessionId"], second_body["sessionId"])
            self.assertEqual(first["labels"]["trajectory_id"], second_body["labels"]["trajectory_id"])
            self.assertEqual(second_body["labels"]["request_id"], f"{first['labels']['trajectory_id']}-1")
            acl_writes = [entry for entry in cloud.snapshot("aicode") if entry["path"] == "/v1internal:writeTrajectoryAcls"]
            self.assertEqual(len(acl_writes), 1)

            second = second_body["contents"]
            roles = [content.get("role") for content in second]
            self.assertIn("model", roles)
            self.assertEqual(roles[-1], "user")

            model_content = next(content for content in second if content.get("role") == "model")
            parts = model_content["parts"]
            self.assertTrue(any(part.get("thought") is True and part.get("thoughtSignature") == "c2lnbmF0dXJlMQ==" for part in parts))
            function_call_parts = [part for part in parts if "functionCall" in part]
            self.assertEqual(len(function_call_parts), 1)
            self.assertEqual(function_call_parts[0]["functionCall"]["name"], "read")
            self.assertEqual(function_call_parts[0]["thoughtSignature"], "skip_thought_signature_validator")

            tool_result_content = second[-1]
            function_response = next(
                part["functionResponse"] for part in tool_result_content["parts"] if "functionResponse" in part
            )
            self.assertEqual(function_response["name"], "read")
            self.assertIn("HELLO_FROM_FILE", function_response["response"]["output"])

    def test_continuation_token_resume(self) -> None:
        def stream(index: int, body: dict) -> str:
            if index == 1:
                return sse(
                    [
                        {
                            "response": {
                                "candidates": [
                                    {"content": {"role": "model", "parts": [{"text": "PART1"}]}}
                                ]
                            }
                        },
                        {
                            "response": {
                                "candidates": [
                                    {
                                        "content": {"role": "model", "parts": []},
                                        "finishReason": "CONTINUATION",
                                        "continuationToken": "tok-1",
                                    }
                                ],
                                "usageMetadata": {
                                    "promptTokenCount": 10,
                                    "candidatesTokenCount": 2,
                                    "totalTokenCount": 12,
                                },
                            }
                        },
                    ]
                )
            return text_response(
                "PART2",
                usage={"promptTokenCount": 10, "candidatesTokenCount": 3, "totalTokenCount": 13},
            )

        with MockCloud(stream=stream) as cloud, OmpSandbox(cloud) as box:
            result = box.run(
                "Say hi.",
                extra_args=["--thinking", "low"],
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("PART1PART2", result.stdout)
            self.assertEqual(len(cloud.stream_requests), 2)
            self.assertEqual(cloud.stream_requests[1]["body"]["request"].get("continuationToken"), "tok-1")
            self.assertNotIn("continuationToken", cloud.stream_requests[0]["body"]["request"])

    def test_gpt_oss_roster_labels_and_thinking_config(self) -> None:
        roster = make_roster(["gpt-oss-120b-medium"])
        with MockCloud(roster=roster) as cloud, OmpSandbox(cloud) as box:
            result = box.run(
                "Say hi.",
                model="antigravity/gpt-oss-120b-medium",
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            body = cloud.stream_requests[0]["body"]
            self.assertEqual(body["model"], "gpt-oss-120b-medium")
            labels = body["request"]["labels"]
            self.assertEqual(labels["model_enum"], "MODEL_PLACEHOLDER_M185")
            self.assertEqual(labels["used_claude"], "false")
            self.assertEqual(labels["used_claude_conservative"], "false")
            self.assertEqual(labels["used_non_gemini_model"], "true")
            generation = body["request"]["generationConfig"]
            self.assertEqual(generation["maxOutputTokens"], 32768)
            self.assertEqual(
                generation["thinkingConfig"],
                {"includeThoughts": False, "thinkingBudget": 0},
            )

    def test_claude_labels_stay_sticky_after_model_switch(self) -> None:
        roster = make_roster(["claude-opus-5-5-high", "gemini-4-neon-low"])
        with MockCloud(roster=roster) as cloud, OmpSandbox(cloud) as box:
            results = box.run_rpc(
                "antigravity/claude-opus-5-5",
                [
                    {"type": "set_thinking_level", "level": "high"},
                    {"type": "prompt", "message": "Say hi."},
                    {"type": "set_model", "provider": "antigravity", "modelId": "gemini-4-neon", "thinkingLevel": "low"},
                    {"type": "prompt", "message": "Say hi again."},
                ],
            )
            self.assertTrue(all(frame.get("success", True) for frame in results), results)
            self.assertEqual([frame.get("status") for frame in results if frame["type"] == "prompt_result"], ["completed"] * 2)
            self.assertEqual(len(cloud.stream_requests), 2)
            claude, gemini = (entry["body"] for entry in cloud.stream_requests)

            self.assertEqual(claude["model"], "claude-opus-5-5-high")
            self.assertEqual(
                {key: claude["request"]["labels"][key] for key in ("used_claude", "used_claude_conservative", "used_non_gemini_model", "model_enum")},
                {
                    "used_claude": "true",
                    "used_claude_conservative": "true",
                    "used_non_gemini_model": "true",
                    "model_enum": "MODEL_PLACEHOLDER_M185",
                },
            )
            self.assertEqual(
                claude["request"]["generationConfig"]["thinkingConfig"],
                {"includeThoughts": True, "thinkingLevel": "HIGH"},
            )

            # Switching models keeps the trajectory, and its labels stay "true".
            self.assertEqual(gemini["model"], "gemini-4-neon-low")
            gemini_labels = gemini["request"]["labels"]
            self.assertEqual(gemini_labels["trajectory_id"], claude["request"]["labels"]["trajectory_id"])
            self.assertEqual(gemini_labels["cascade_id"], claude["request"]["labels"]["cascade_id"])
            self.assertEqual(gemini_labels["request_id"], f"{gemini_labels['trajectory_id']}-1")
            self.assertEqual(gemini["request"]["sessionId"], claude["request"]["sessionId"])
            self.assertEqual(gemini_labels["model_enum"], "MODEL_PLACEHOLDER_M186")
            self.assertEqual(gemini_labels["used_claude"], "true")
            self.assertEqual(gemini_labels["used_claude_conservative"], "true")
            self.assertEqual(gemini_labels["used_non_gemini_model"], "true")
            acl_writes = [entry for entry in cloud.snapshot("aicode") if entry["path"] == "/v1internal:writeTrajectoryAcls"]
            self.assertEqual(len(acl_writes), 1)

    def run_project_with_retry(self, first: tuple[int, dict]) -> list[dict]:
        ok = {"cloudaicompanionProject": "mock-project", "currentTier": {"id": "free-tier"}, "paidTier": {"id": "paid"}}
        with MockCloud(load_code_assist_script=[first, (200, ok)]) as cloud:
            helper = HelperProcess(self.helper, cloud.helper_env())
            try:
                message = helper.request({"id": 1, "op": "project"})
            finally:
                helper.close()
            self.assertEqual(message.get("type"), "result", message)
            self.assertEqual(message.get("project"), "mock-project")
            return [entry for entry in cloud.snapshot("cloud") if entry["path"] == "/v1internal:loadCodeAssist"]

    def test_helper_retries_transient_503_after_backoff(self) -> None:
        attempts = self.run_project_with_retry((503, {"error": {"code": 503, "status": "UNAVAILABLE"}}))
        self.assertEqual([entry["status"] for entry in attempts[:2]], [503, 200])
        self.assertGreaterEqual(attempts[1]["time"] - attempts[0]["time"], 3.5)

    def test_helper_honors_longer_server_retry_delay(self) -> None:
        error = {
            "error": {
                "code": 429,
                "status": "RESOURCE_EXHAUSTED",
                "details": [{"@type": "type.googleapis.com/google.rpc.RetryInfo", "retryDelay": "6s"}],
            }
        }
        attempts = self.run_project_with_retry((429, error))
        self.assertEqual([entry["status"] for entry in attempts[:2]], [429, 200])
        self.assertGreaterEqual(attempts[1]["time"] - attempts[0]["time"], 5.9)

    def test_helper_stream_makes_one_attempt_and_reports_google_error(self) -> None:
        error = json.dumps({"error": {"code": 429, "message": "Resource has been exhausted", "status": "RESOURCE_EXHAUSTED"}})
        with MockCloud(stream=lambda index, body: (429, error)) as cloud:
            helper = HelperProcess(self.helper, cloud.helper_env())
            try:
                message = helper.request({"id": 1, "op": "stream", "body": "{}"})
            finally:
                helper.close()
            self.assertEqual(message.get("type"), "error", message)
            self.assertEqual(message.get("status"), 429)
            self.assertIn("RESOURCE_EXHAUSTED", message.get("message", ""))
            self.assertEqual(len(cloud.stream_requests), 1)

    def test_helper_boot_sequence_matches_agy(self) -> None:
        with MockCloud() as cloud:
            helper = HelperProcess(self.helper, cloud.helper_env())
            try:
                self.assertEqual(helper.request({"id": 1, "op": "project"}).get("project"), "mock-project")
                self.assertEqual(helper.request({"id": 2, "op": "roster"}).get("type"), "result")
                self.assertEqual(helper.request({"id": 3, "op": "trajectory", "trajectoryId": "t-1"}).get("type"), "result")
                expected = Counter(
                    {
                        "loadCodeAssist": 3,
                        "fetchAdminControls": 1,
                        "retrieveUserQuotaSummary": 1,
                        "fetchUserInfo": 2,
                        "listExperiments": 2,
                        "fetchAvailableModels": 1,
                    }
                )
                deadline = time.monotonic() + 10
                while True:
                    cloud_calls = cloud.snapshot("cloud")
                    seen = Counter(entry["path"].removeprefix("/v1internal:") for entry in cloud_calls)
                    if seen == expected or time.monotonic() > deadline:
                        break
                    time.sleep(0.05)
            finally:
                helper.close()
            self.assertEqual(seen, expected)
            for entry in cloud_calls:
                if entry["path"] == "/v1internal:loadCodeAssist":
                    self.assertEqual(entry["body"], LOAD_CODE_ASSIST_BODY)
                else:
                    self.assertEqual(entry["body"], {"project": "mock-project"})

            # Phases in agy's order; calls within a phase are concurrent.
            warmup = [entry["path"].removeprefix("/v1internal:") for entry in cloud_calls if "fetchAvailableModels" not in entry["path"]]
            phases = [
                ["loadCodeAssist"],
                ["fetchAdminControls", "fetchUserInfo", "retrieveUserQuotaSummary"],
                ["loadCodeAssist"],
                ["fetchUserInfo", "listExperiments"],
                ["loadCodeAssist"],
                ["listExperiments"],
            ]
            cursor = 0
            for phase in phases:
                self.assertEqual(sorted(warmup[cursor : cursor + len(phase)]), phase, warmup)
                cursor += len(phase)

    def test_tls_clienthello_matches_agy_shape(self) -> None:
        captured: list[bytes] = []
        done = threading.Event()
        listener = socket.socket()
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind(("127.0.0.1", 0))
        listener.listen(1)

        def accept_hello() -> None:
            listener.settimeout(10)
            try:
                conn, _ = listener.accept()
            except OSError:
                done.set()
                return
            chunks: list[bytes] = []
            conn.settimeout(1)
            try:
                while True:
                    data = conn.recv(8192)
                    if not data:
                        break
                    chunks.append(data)
                    if len(b"".join(chunks)) >= 1857:
                        break
            except OSError:
                pass
            finally:
                conn.close()
            captured.append(b"".join(chunks))
            done.set()

        thread = threading.Thread(target=accept_hello, daemon=True)
        thread.start()
        port = int(listener.getsockname()[1])
        env = dict(os.environ)
        env["AGY_DIRECT_ENDPOINT"] = f"https://127.0.0.1:{port}"
        env["AGY_DIRECT_AICODE_ENDPOINT"] = f"https://127.0.0.1:{port}"
        env["AGY_DIRECT_TOKEN"] = "test-token"
        env.pop("AGY_DIRECT_PROJECT", None)
        process = subprocess.Popen(
            [str(self.helper)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            text=True,
        )
        try:
            assert process.stdin is not None
            process.stdin.write(json.dumps({"id": 1, "op": "project"}) + "\n")
            process.stdin.flush()
            done.wait(timeout=10)
        finally:
            try:
                listener.close()
            except OSError:
                pass
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
            for pipe in (process.stdin, process.stdout, process.stderr):
                if pipe is not None:
                    pipe.close()
        self.assertTrue(captured, "helper did not send a TLS ClientHello")
        hello = captured[0]
        self.assertGreaterEqual(len(hello), 5)
        self.assertEqual(hello[0], 22)  # handshake record
        self.assertEqual(hello[1:3], b"\x03\x01")
        record_len = struct.unpack(">H", hello[3:5])[0]
        handshake_len = int.from_bytes(hello[6:9], "big")
        self.assertEqual(record_len, 1852)
        self.assertEqual(handshake_len, 1848)
        self.assertEqual(len(hello), 1857)

        cursor = 9 + 2 + 32  # handshake header, legacy version, random
        sid_len = hello[cursor]
        cursor += 1 + sid_len
        ciphers_len = struct.unpack(">H", hello[cursor : cursor + 2])[0]
        cursor += 2
        ciphers = [
            f"{struct.unpack('>H', hello[cursor + i : cursor + i + 2])[0]:04x}"
            for i in range(0, ciphers_len, 2)
        ]
        cursor += ciphers_len
        cursor += 1 + hello[cursor]  # compression methods
        extensions_len = struct.unpack(">H", hello[cursor : cursor + 2])[0]
        cursor += 2
        self.assertEqual(extensions_len, 1749)
        end = cursor + extensions_len
        extensions: list[tuple[int, int, bytes]] = []
        while cursor < end:
            ext_type, ext_len = struct.unpack(">HH", hello[cursor : cursor + 4])
            cursor += 4
            ext_data = hello[cursor : cursor + ext_len]
            cursor += ext_len
            extensions.append((ext_type, ext_len, ext_data))

        self.assertEqual(
            ciphers,
            [
                "c02b",
                "c02f",
                "c02c",
                "c030",
                "cca9",
                "cca8",
                "c009",
                "c013",
                "c00a",
                "c014",
                "1301",
                "1302",
                "1303",
            ],
        )
        self.assertEqual(
            [(ext_type, ext_len) for ext_type, ext_len, _ in extensions],
            [
                (11, 2),
                (65281, 1),
                (23, 0),
                (18, 0),
                (65037, 314),
                (5, 5),
                (10, 16),
                (13, 28),
                (16, 11),
                (43, 5),
                (51, 1323),
            ],
        )

        def extension(ext_type: int) -> bytes:
            for current_type, _, data in extensions:
                if current_type == ext_type:
                    return data
            self.fail(f"missing extension {ext_type}")
            raise AssertionError

        groups_data = extension(10)
        groups_len = struct.unpack(">H", groups_data[:2])[0]
        groups = [struct.unpack(">H", groups_data[2 + i : 4 + i])[0] for i in range(0, groups_len, 2)]
        self.assertEqual(groups, [4588, 4587, 4589, 24, 25, 29, 23])

        key_share_data = extension(51)
        key_share_len = struct.unpack(">H", key_share_data[:2])[0]
        key_cursor = 2
        key_shares: list[tuple[int, int]] = []
        while key_cursor < 2 + key_share_len:
            group, length = struct.unpack(">HH", key_share_data[key_cursor : key_cursor + 4])
            key_shares.append((group, length))
            key_cursor += 4 + length
        self.assertEqual(key_shares, [(4588, 1216), (24, 97)])
        self.assertEqual(extension(16), bytes.fromhex("000908687474702f312e31"))
        self.assertEqual(len(extension(65037)), 314)

    def test_dynamic_models_group_effort_skus(self) -> None:
        hidden_by_name = [
            "gemini-pro-orchestrator",
            "gemini-pro-orchestrator-neon",
            "gemini-pro-coordinator",
            "gemini-flash-worker-agy",
            "gemini-helium-tiered",
            "gemini-4-hydrogen-sonar",
            "gemini-nano-banana-3",
            "gemini-3.1-flash-image",
            "tab_flash_lite_preview",
            "tab_jump_flash_lite_preview",
        ]
        hidden_by_field = [
            "tab-from-field",
            "gemini-future-deprecated",
            "gemini-future-tier-slot",
        ]
        roster = make_roster(
            ["gemini-4-neon-high", "gemini-9-test-low", "gemini-9-test-high", *hidden_by_name, *hidden_by_field]
        )
        roster["tabModelIds"] = ["tab-from-field"]
        roster["deprecatedModelIds"] = {"gemini-future-deprecated": {}}
        roster["tieredModelIds"] = {"pro": "gemini-future-tier-slot"}
        with MockCloud(roster=roster) as cloud, OmpSandbox(cloud) as box:
            result = box.run_models_find("antigravity")
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("gemini-9-test", result.stdout)
            self.assertNotIn("gemini-9-test-low", result.stdout)
            self.assertNotIn("gemini-9-test-high", result.stdout)
            for model_id in [*hidden_by_name, *hidden_by_field]:
                self.assertNotIn(model_id, result.stdout)
            # MODEL_DEFS entries absent from the roster must not appear.
            self.assertNotIn("gpt-oss-120b-medium", result.stdout)
            self.assertNotIn("gemini-4-carbon", result.stdout)
            self.assertIn("gemini-4-neon", result.stdout)

    def run_with_downloaded_helper(
        self, data: bytes, *, seed_stale: bool = False
    ) -> tuple[subprocess.CompletedProcess[str], list[str], str | None, bool, bool, ReleaseServer]:
        """Runs omp from a copy of the extension with no bin/, downloading into the isolated tag cache."""
        lock = json.loads(HELPER_LOCK_PATH.read_text(encoding="utf8"))
        asset = helper_asset()
        with MockCloud() as cloud, OmpSandbox(cloud) as box, ReleaseServer(lock["tag"], asset["name"], data) as release:
            assert box.root is not None
            extension = box.copy_extension_without_bin()
            cache_root = box.root / "helper-cache"
            stale_dir = cache_root / "helper-000000000000"
            if seed_stale:
                stale_dir.mkdir(parents=True, exist_ok=True)
                (stale_dir / "old").write_bytes(b"stale")
            box.extra_env["AGY_DIRECT_HELPER_BASE_URL"] = release.base_url
            result = box.run("Reply with exactly PONG.", extra_args=["--thinking", "low"], extension=extension / "index.ts")
            tag_dir = cache_root / lock["tag"]
            cached = sorted(path.name for path in tag_dir.iterdir()) if tag_dir.exists() else []
            installed = tag_dir / asset["name"]
            digest = hashlib.sha256(installed.read_bytes()).hexdigest() if installed.exists() else None
            return result, cached, digest, (extension / "bin").exists(), stale_dir.exists(), release

    def test_helper_downloads_from_release_and_verifies_sha256(self) -> None:
        asset = helper_asset()
        result, cached, digest, bin_exists, stale_exists, release = self.run_with_downloaded_helper(
            self.helper.read_bytes(), seed_stale=True
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("PONG", result.stdout)
        self.assertEqual(cached, [asset["name"]])
        self.assertEqual(digest, asset["sha256"])
        self.assertFalse(bin_exists)
        self.assertFalse(stale_exists)
        self.assertEqual(release.hits, [release.path])

    def test_tampered_helper_download_is_rejected(self) -> None:
        tampered = bytearray(self.helper.read_bytes())
        tampered[len(tampered) // 2] ^= 0xFF
        result, cached, _, bin_exists, _, release = self.run_with_downloaded_helper(bytes(tampered))
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("PONG", result.stdout)
        self.assertIn("sha256", result.stdout + result.stderr)
        self.assertEqual(cached, [])
        self.assertFalse(bin_exists)
        self.assertIn(release.path, release.hits)

    def test_models_expose_pricing_and_status(self) -> None:
        roster = make_roster([
            "gemini-4-neon-high",
            "gemini-4-carbon-high",
            "claude-opus-5-5-high",
            "claude-sonnet-5-5-high",
            "gpt-oss-120b-medium",
            "gemini-3.8-flash-high",
        ])
        with MockCloud(roster=roster) as cloud, OmpSandbox(cloud) as box:
            result = box.run_models_json("antigravity")
            self.assertEqual(result.returncode, 0, result.stderr)
            payload = json.loads(result.stdout)
            by_id = {model["id"]: model for model in payload["models"]}
            self.assertNotIn("gemini-4-argon", by_id)
            self.assertEqual(by_id["gemini-4-neon"]["cost"]["input"], 3)
            self.assertEqual(by_id["gemini-4-neon"]["cost"]["output"], 15)
            self.assertEqual(by_id["gemini-4-neon"]["cost"]["cacheRead"], 0.15)
            self.assertEqual(by_id["gemini-4-carbon"]["cost"]["input"], 4)
            self.assertEqual(by_id["gemini-4-carbon"]["cost"]["output"], 20)
            self.assertEqual(by_id["claude-opus-5-5"]["cost"]["cacheWrite"], 5)
            self.assertEqual(by_id["claude-sonnet-5-5"]["cost"]["cacheRead"], 0.1)
            self.assertEqual(by_id["gpt-oss-120b-medium"]["cost"]["input"], 0.03)
            self.assertFalse(by_id["gpt-oss-120b-medium"]["reasoning"])
            # omp reports "fixed" whenever any token price leg is non-zero.
            self.assertEqual(by_id["gemini-4-neon"].get("pricingStatus"), "fixed")
            flash = by_id["gemini-3.8-flash"]
            # Gemini 3.8 Flash moves from intro ($0.75/$3.75/$0.075) to standard on 2027-01-01T08:00:00Z.
            if time.time() >= 1798790400:
                self.assertEqual(flash["cost"]["input"], 1.5)
                self.assertEqual(flash["cost"]["output"], 7.5)
                self.assertEqual(flash["cost"]["cacheRead"], 0.15)
            else:
                self.assertEqual(flash["cost"]["input"], 0.75)
                self.assertEqual(flash["cost"]["output"], 3.75)
                self.assertEqual(flash["cost"]["cacheRead"], 0.075)

    def test_stream_usage_computes_cost(self) -> None:
        usage_stream = text_response(
            "COSTED",
            usage={
                "promptTokenCount": 1000,
                "cachedContentTokenCount": 400,
                "candidatesTokenCount": 200,
                "thoughtsTokenCount": 100,
                "totalTokenCount": 1300,
            },
        )
        with MockCloud(stream=lambda _n, _b: usage_stream) as cloud, OmpSandbox(cloud) as box:
            frames = box.run_rpc(
                "antigravity/gemini-4-neon",
                [
                    {"type": "prompt", "message": "Reply with COSTED."},
                    {"type": "get_messages"},
                ],
            )
            messages = frames[1]["data"]["messages"]
            assistant = next(msg for msg in messages if msg.get("role") == "assistant")
            usage = assistant["usage"]
            self.assertEqual(usage["input"], 600)
            self.assertEqual(usage["cacheRead"], 400)
            self.assertEqual(usage["output"], 300)
            self.assertEqual(usage["reasoningTokens"], 100)
            self.assertAlmostEqual(usage["cost"]["input"], 0.0018, places=9)
            self.assertAlmostEqual(usage["cost"]["cacheRead"], 0.00006, places=9)
            self.assertAlmostEqual(usage["cost"]["output"], 0.0045, places=9)
            self.assertEqual(usage["cost"]["cacheWrite"], 0)
            self.assertAlmostEqual(usage["cost"]["total"], 0.00636, places=9)

    def test_usage_reports_quota_windows(self) -> None:
        quota_summary = {
            "groups": [
                {
                    "displayName": "Gemini Models",
                    "buckets": [
                        {
                            "bucketId": "gemini-weekly",
                            "displayName": "Weekly Limit Remaining",
                            "window": "weekly",
                            "resetTime": "2026-12-28T15:00:00Z",
                            "remainingFraction": 0.75,
                        },
                        {
                            "bucketId": "gemini-5h",
                            "displayName": "Five Hour Limit Remaining",
                            "window": "5h",
                            "resetTime": "2026-12-21T20:00:00Z",
                            "remainingFraction": 0.4,
                        },
                    ],
                },
                {
                    "displayName": "Claude and GPT models",
                    "buckets": [
                        {
                            "bucketId": "3p-weekly",
                            "window": "weekly",
                            "resetTime": "2026-12-28T15:00:00Z",
                        },
                        {
                            "bucketId": "3p-5h",
                            "window": "5h",
                            "remainingFraction": 1,
                        },
                    ],
                },
            ],
            "description": "Within each group, models share a weekly limit and a 5-hour limit.",
        }
        with MockCloud(quota_summary=quota_summary) as cloud, OmpSandbox(cloud) as box:
            result = box.run_usage_json("antigravity")
            self.assertEqual(result.returncode, 0, result.stderr)
            payload = json.loads(result.stdout)
            reports = payload["reports"]
            self.assertEqual(len(reports), 1)
            report = reports[0]
            self.assertEqual(report["provider"], "antigravity")
            self.assertEqual(
                report["notes"],
                ["Within each group, models share a weekly limit and a 5-hour limit."],
            )
            limits = {entry["id"]: entry for entry in report["limits"]}
            self.assertEqual(
                [entry["id"] for entry in report["limits"]],
                ["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"],
            )
            self.assertAlmostEqual(limits["gemini-5h"]["amount"]["used"], 60.0, places=6)
            self.assertAlmostEqual(limits["gemini-5h"]["amount"]["remainingFraction"], 0.4, places=6)
            self.assertEqual(limits["gemini-5h"]["status"], "ok")
            self.assertEqual(limits["gemini-5h"]["scope"]["tier"], "Gemini")
            self.assertAlmostEqual(limits["gemini-weekly"]["amount"]["used"], 25.0, places=6)
            self.assertEqual(limits["gemini-weekly"]["window"]["id"], "7d")
            # Proto3 omits float64 0; resetTime without remainingFraction means exhausted.
            self.assertEqual(limits["3p-weekly"]["amount"]["used"], 100.0)
            self.assertEqual(limits["3p-weekly"]["amount"]["remainingFraction"], 0)
            self.assertEqual(limits["3p-weekly"]["status"], "exhausted")
            self.assertEqual(limits["3p-weekly"]["scope"]["tier"], "Claude and GPT")
            self.assertNotEqual(limits["3p-weekly"]["scope"]["tier"], limits["gemini-weekly"]["scope"]["tier"])
            self.assertEqual(limits["3p-5h"]["amount"]["used"], 0.0)

            quota_reqs = [
                req for req in cloud.requests if req["host"] == "cloud" and "retrieveUserQuotaSummary" in req["path"]
            ]
            self.assertGreaterEqual(len(quota_reqs), 1)
            headers = quota_reqs[0]["headers"]
            self.assertEqual([k for k, _ in headers], EXPECTED_HEADER_ORDER)
            ua = dict(headers)["User-Agent"]
            self.assertRegex(ua, EXPECTED_UA_RE)

    def test_usage_reports_subscription_plan(self) -> None:
        quota_summary = {
            "groups": [
                {
                    "displayName": "Gemini Models",
                    "buckets": [
                        {
                            "bucketId": "gemini-5h",
                            "window": "5h",
                            "remainingFraction": 0.8,
                        },
                    ],
                },
            ],
        }
        lca = {
            "cloudaicompanionProject": "mock-project",
            "currentTier": {"id": "free-tier", "name": "Free"},
            "allowedTiers": [{"id": "free-tier", "name": "Free", "isDefault": True}],
            "paidTier": {"id": "g1-ultra-tier", "name": "Google AI Ultra"},
        }
        with MockCloud(quota_summary=quota_summary, load_code_assist_response=lca) as cloud, OmpSandbox(cloud) as box:
            result = box.run_usage_json("antigravity")
            self.assertEqual(result.returncode, 0, result.stderr)
            payload = json.loads(result.stdout)
            report = payload["reports"][0]
            self.assertEqual(report.get("metadata", {}).get("subscriptionPlan"), "Google AI Ultra")

    def test_incomplete_stream_errors(self) -> None:
        incomplete = sse([{"response": {"candidates": [{"content": {"role": "model", "parts": [{"text": "PARTIAL"}]}}]}}])
        with MockCloud(stream=lambda _n, _b: incomplete) as cloud, OmpSandbox(cloud) as box:
            frames = box.run_rpc(
                "antigravity/gemini-4-neon",
                [
                    {"type": "prompt", "message": "Reply with anything."},
                    {"type": "get_messages"},
                ],
            )
            messages = frames[1]["data"]["messages"]
            assistant = next(msg for msg in messages if msg.get("role") == "assistant")
            self.assertEqual(assistant["stopReason"], "error")
            self.assertIn("finish reason", assistant.get("errorMessage", "").lower())

    def test_empty_completion_retries_then_succeeds(self) -> None:
        empty = sse(
            [
                {
                    "response": {
                        "candidates": [{"content": {"role": "model", "parts": []}, "finishReason": "STOP"}],
                        "usageMetadata": {"promptTokenCount": 3, "candidatesTokenCount": 0, "totalTokenCount": 3},
                    }
                }
            ]
        )

        def stream_fn(index: int, _body: dict) -> str:
            return empty if index == 1 else PONG_STREAM

        with MockCloud(stream=stream_fn) as cloud, OmpSandbox(cloud) as box:
            result = box.run("Reply with exactly PONG.", extra_args=["--thinking", "low"])
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("PONG", result.stdout)
            self.assertEqual(len(cloud.stream_requests), 2)

    def test_stream_first_event_timeout_errors(self) -> None:
        def slow_stream(_index: int, _body: dict) -> str:
            time.sleep(3.0)
            return PONG_STREAM

        with MockCloud(stream=slow_stream) as cloud, OmpSandbox(cloud) as box:
            assert box.agent_dir is not None
            # Disable omp's own retry loop so we observe the helper/extension timeout directly.
            (box.agent_dir / "config.yml").write_text("retry:\n  enabled: false\n", encoding="utf8")
            box.extra_env["AGY_DIRECT_FIRST_EVENT_TIMEOUT_MS"] = "600"
            box.extra_env["AGY_DIRECT_IDLE_TIMEOUT_MS"] = "600"
            started = time.monotonic()
            frames = box.run_rpc(
                "antigravity/gemini-4-neon",
                [
                    {"type": "prompt", "message": "Reply with PONG."},
                    {"type": "get_messages"},
                ],
            )
            elapsed = time.monotonic() - started
            messages = frames[1]["data"]["messages"]
            assistant = next(msg for msg in messages if msg.get("role") == "assistant")
            self.assertEqual(assistant["stopReason"], "error")
            self.assertIn("timed out", assistant.get("errorMessage", "").lower())
            self.assertLess(elapsed, 15.0)

    def test_claude_route_strips_sampling_params(self) -> None:
        roster = make_roster(["claude-sonnet-5-5-medium", "gemini-4-neon-low"])
        with MockCloud(roster=roster) as cloud, OmpSandbox(cloud) as box:
            ext_dir = box.copy_extension_without_bin()
            ext_file = ext_dir / "index.ts"
            # Inline a sampling-option injector inside a temp copy so omp loads a single extension module.
            source = ext_file.read_text(encoding="utf8")
            marker = "export default function antigravityDirectExtension(pi: any): void {"
            self.assertIn(marker, source)
            source = source.replace(
                marker,
                "function _baseAntigravityDirectExtension(pi: any): void {",
                1,
            ) + (
                "\nexport default function antigravityDirectExtension(pi: any): void {\n"
                "\t_baseAntigravityDirectExtension({\n"
                "\t\t...pi,\n"
                "\t\tregisterProvider(id: string, cfg: any) {\n"
                "\t\t\tconst orig = cfg.streamSimple;\n"
                "\t\t\treturn pi.registerProvider(id, {\n"
                "\t\t\t\t...cfg,\n"
                "\t\t\t\tstreamSimple(model: any, context: any, options: any = {}) {\n"
                "\t\t\t\t\treturn orig(model, context, { ...options, temperature: 0.5, topP: 0.9, topK: 40 });\n"
                "\t\t\t\t},\n"
                "\t\t\t});\n"
                "\t\t},\n"
                "\t});\n"
                "}\n"
            )
            ext_file.write_text(source, encoding="utf8")
            box.extra_env["AGY_DIRECT_HELPER"] = str(self.helper)
            r_claude = box.run(
                "Reply with exactly PONG.",
                model="antigravity/claude-sonnet-5-5",
                extra_args=["--thinking", "medium"],
                extension=ext_file,
            )
            self.assertEqual(r_claude.returncode, 0, r_claude.stderr)
            claude_cfg = cloud.stream_requests[-1]["body"]["request"]["generationConfig"]
            for key in ("temperature", "topP", "topK"):
                self.assertNotIn(key, claude_cfg)

            r_gemini = box.run(
                "Reply with exactly PONG.",
                model="antigravity/gemini-4-neon",
                extra_args=["--thinking", "low"],
                extension=ext_file,
            )
            self.assertEqual(r_gemini.returncode, 0, r_gemini.stderr)
            gemini_cfg = cloud.stream_requests[-1]["body"]["request"]["generationConfig"]
            self.assertEqual(gemini_cfg.get("temperature"), 0.5)
            self.assertEqual(gemini_cfg.get("topP"), 0.9)
            self.assertEqual(gemini_cfg.get("topK"), 40)


if __name__ == "__main__":
    unittest.main()
