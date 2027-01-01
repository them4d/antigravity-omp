"""Wire-parity check: the installed official agy vs omp + the agy-direct helper.

Runs both clients against the same kind of local mock and diffs what they send:
User-Agent, header order, envelope/request key order, labels and generationConfig
(key order included), JSON spacing and escaping, sessionId JSON type, and the
multiset of non-stream calls. Neither client reaches
Google's model endpoints: agy is pointed at the mock with CLOUD_CODE_URL and
AICODE_ENDPOINT_URL, omp with AGY_DIRECT_ENDPOINT / AGY_DIRECT_AICODE_ENDPOINT and a
fake AGY_DIRECT_TOKEN in an isolated PI_CODING_AGENT_DIR. agy still authenticates
with the signed-in account (its token reaches only the local mock); Authorization
values are never printed or dumped.

Opt-in, not part of the unit suite. Rerun after every agy update and re-pin the
helper constants from the differences it reports:

    python tools/agy_parity.py [--agy agy] [--omp omp] [--dump DIR]

Exit status: 0 when only known content gaps differ, 1 on any other difference,
2 when a client run fails.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
EXTENSION_PATH = REPO_ROOT / "plugins" / "antigravity" / "index.ts"
PROMPT = "Reply with exactly PONG."
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
# Paths agy routes differently once CLOUD_CODE_URL is overridden (AICode/ACL traffic).
AICODE_PATHS = {"/v1internal:writeTrajectoryAcls", "/v1alpha:fetchConfig", "/v1alpha:fetchLicenses"}
# Labels holding per-conversation random ids: compared by shape, not value.
RANDOM_LABELS = {"cascade_id", "root_cascade_id", "trajectory_id", "request_id"}


def make_roster() -> dict:
    models = {}
    for index, (effort, level) in enumerate((("low", 1), ("medium", 2), ("high", 3), ("xhigh", 100))):
        models[f"gemini-4-neon-{effort}"] = {
            "displayName": f"Gemini 4 Neon ({effort.title()})",
            "thinkingLevel": level,
            "supportsThinking": True,
            "supportsImages": True,
            "maxOutputTokens": 262144,
            "model": f"MODEL_PLACEHOLDER_M{185 + index}",
            "modelProvider": "MODEL_PROVIDER_GOOGLE",
            "apiProvider": "API_PROVIDER_GOOGLE_GEMINI",
        }
    return {
        "models": models,
        "defaultAgentModelId": "gemini-4-neon-low",
        "agentModelSorts": [{"groups": [{"modelIds": list(models)}]}],
    }


PONG_SSE = (
    "data: "
    + json.dumps(
        {
            "response": {
                "candidates": [{"content": {"role": "model", "parts": [{"text": "PONG"}]}, "finishReason": "STOP"}],
                "usageMetadata": {"promptTokenCount": 3, "candidatesTokenCount": 1, "totalTokenCount": 4},
            }
        }
    )
    + "\n\n"
).encode()


class QuietServer(ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request: object, client_address: object) -> None:
        pass  # clients drop keep-alive connections when they exit


class Mock:
    """Cloud Code and AICode mock hosts on separate ports, recording every request."""

    def __init__(self) -> None:
        self.requests: list[dict] = []
        self.lock = threading.Lock()
        self.servers: list[ThreadingHTTPServer] = []

    def _server(self, host: str) -> ThreadingHTTPServer:
        mock = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args: object) -> None:
                pass

            def handle_any(self) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length) if length else b""
                try:
                    body = json.loads(raw) if raw else None
                except ValueError:
                    body = None
                with mock.lock:
                    mock.requests.append(
                        {
                            "host": host,
                            "method": self.command,
                            "path": self.path,
                            "headers": [(name, value) for name, value in self.headers.items()],
                            "body": body,
                            "raw": raw.decode("utf8", "replace"),
                        }
                    )
                content_type = "application/json"
                if "loadCodeAssist" in self.path:
                    out = json.dumps(
                        {
                            "cloudaicompanionProject": "mock-project",
                            "currentTier": {"id": "free-tier"},
                            "allowedTiers": [{"id": "free-tier", "name": "Free", "isDefault": True}],
                            "paidTier": {"id": "paid"},
                        }
                    ).encode()
                elif "fetchAvailableModels" in self.path:
                    out = json.dumps(make_roster()).encode()
                elif "streamGenerateContent" in self.path:
                    out, content_type = PONG_SSE, "text/event-stream"
                else:
                    out = b"{}"
                self.send_response(200)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)

            do_GET = handle_any
            do_POST = handle_any

        server = QuietServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.servers.append(server)
        return server

    def __enter__(self) -> "Mock":
        self.cloud_url = f"http://127.0.0.1:{self._server('cloud').server_address[1]}"
        self.aicode_url = f"http://127.0.0.1:{self._server('aicode').server_address[1]}"
        return self

    def __exit__(self, *exc: object) -> None:
        for server in self.servers:
            server.shutdown()
            server.server_close()


def run_client(name: str, command: list[str], env: dict[str, str], cwd: Path, timeout: int) -> list[dict] | None:
    with Mock() as mock:
        env = {key: value.replace("{cloud}", mock.cloud_url).replace("{aicode}", mock.aicode_url) for key, value in env.items()}
        try:
            result = subprocess.run(command, env=env, cwd=cwd, capture_output=True, text=True, timeout=timeout)
        except (OSError, subprocess.TimeoutExpired) as error:
            print(f"[FAIL] {name}: {error}")
            return None
        if result.returncode != 0 or "PONG" not in result.stdout:
            print(f"[FAIL] {name} exited {result.returncode}; stdout tail: {result.stdout[-400:]!r}; stderr tail: {result.stderr[-400:]!r}")
            return None
        with mock.lock:
            return list(mock.requests)


def is_agent_stream(entry: dict) -> bool:
    return "streamGenerateContent" in entry["path"] and (entry["body"] or {}).get("requestType") == "agent"


def is_aicode_class(entry: dict) -> bool:
    path = entry["path"].split("?")[0]
    return entry["host"] == "aicode" or path in AICODE_PATHS or entry["body"] == {"project": "aicode-consumers"}


def session_id_type(raw: str) -> str:
    match = re.search(r'"sessionId":\s*("?)(-?\d+)', raw)
    if not match:
        return "missing"
    kind = "string" if match.group(1) else "number"
    value = int(match.group(2))
    return f"{kind}/{'int64' if -(1 << 63) <= value < (1 << 63) else 'out-of-range'}"


def json_format(raw: str) -> str:
    # agy's protojson adds a space after every comma when agy's build number (`cl=`) is odd.
    body = json.loads(raw)
    for name, separators in (("compact", (",", ":")), ("space after commas", (", ", ":"))):
        if json.dumps(body, ensure_ascii=False, separators=separators) == raw:
            return name
    return "other spacing, escaping or number format"


def label_view(labels: dict) -> dict:
    view = {}
    for key, value in labels.items():
        if key in RANDOM_LABELS:
            view[key] = "<uuid>" if UUID_RE.match(value) else ("<uuid>-N" if re.match(r"^[0-9a-f-]{36}-\d+$", value) else value)
        else:
            view[key] = value
    return view


def summarize(requests: list[dict]) -> dict:
    streams = [entry for entry in requests if is_agent_stream(entry)]
    first = streams[0] if streams else None
    body = (first or {}).get("body") or {}
    inner = body.get("request") or {}
    return {
        "User-Agent (all requests)": sorted({dict(entry["headers"]).get("User-Agent", "<none>") for entry in requests}),
        "stream header order": [name for name, _ in first["headers"]] if first else None,
        "envelope key order": list(body),
        "request key order": list(inner),
        "labels": label_view(inner.get("labels") or {}),
        "generationConfig": inner.get("generationConfig"),
        "sessionId JSON type": session_id_type(first["raw"]) if first else None,
        "JSON format": json_format(first["raw"]) if first else None,
        "agent stream count": len(streams),
        "cloud startup paths": sorted(
            Counter(
                f"{entry['method']} {entry['path']}"
                for entry in requests
                if "streamGenerateContent" not in entry["path"] and not is_aicode_class(entry)
            ).items()
        ),
    }


def known_gaps(requests: list[dict]) -> dict:
    streams = [entry for entry in requests if is_agent_stream(entry)]
    inner = ((streams[0]["body"] or {}).get("request") or {}) if streams else {}
    tools = inner.get("tools") or []
    return {
        "systemInstruction length": len(json.dumps(inner.get("systemInstruction") or "")),
        "tool names": sorted(
            declaration.get("name", "")
            for tool in tools
            for declaration in (tool.get("functionDeclarations") or [])
        ),
        "first user message": next(
            (part.get("text", "")[:160] for content in inner.get("contents") or [] for part in content.get("parts") or []),
            None,
        ),
        "aicode/ACL calls": sorted(
            Counter(f"{entry['host']} {entry['method']} {entry['path']}" for entry in requests if is_aicode_class(entry)).items()
        ),
        # Only AICode calls are GETs, and agy stops sending them once CLOUD_CODE_URL is set.
        "GET header order": sorted(
            {tuple(name for name, _ in entry["headers"]) for entry in requests if entry["method"] == "GET"}
        ),
        "non-agent streams (checkpoint/title)": sorted(
            (entry["body"] or {}).get("requestType", "?")
            for entry in requests
            if "streamGenerateContent" in entry["path"] and not is_agent_stream(entry)
        ),
    }


def redact(requests: list[dict]) -> list[dict]:
    return [
        {**entry, "headers": [(name, "<redacted>" if name.lower() == "authorization" else value) for name, value in entry["headers"]]}
        for entry in requests
    ]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--agy", default=os.environ.get("AGY_BIN", "agy"))
    parser.add_argument("--omp", default=os.environ.get("OMP_BIN", "omp"))
    parser.add_argument("--agy-model", default="gemini-4-neon-low")
    parser.add_argument("--omp-model", default="antigravity/gemini-4-neon")
    parser.add_argument("--omp-thinking", default="low")
    parser.add_argument("--timeout", type=int, default=180)
    parser.add_argument("--dump", type=Path, help="write both captures (Authorization redacted) as JSON here")
    args = parser.parse_args()

    # agy latches this marker when the server force-disables data collection and from then on
    # adds "datacollection_opt_in=false; telemetry_force_disabled=true" to its User-Agent.
    force_marker = Path.home() / ".gemini" / "antigravity-cli" / "telemetry_force_disabled"
    if force_marker.exists():
        print(f"warning: {force_marker} exists, so agy's User-Agent carries the force-disabled tokens", file=sys.stderr)

    base_env = {key: value for key, value in os.environ.items() if not key.startswith("AGY_DIRECT_")}
    with tempfile.TemporaryDirectory(prefix="agy-parity-", ignore_cleanup_errors=True) as tmp:
        workspace = Path(tmp) / "workspace"
        workspace.mkdir()
        agy = run_client(
            "agy",
            [args.agy, "-p", PROMPT, "--no-server", "--model", args.agy_model],
            {**base_env, "CLOUD_CODE_URL": "{cloud}", "AICODE_ENDPOINT_URL": "{aicode}"},
            workspace,
            args.timeout,
        )
        agent_dir = Path(tmp) / "omp-agent"
        agent_dir.mkdir()
        ours = run_client(
            "omp",
            [
                args.omp, "-p", PROMPT, "--no-session", "--no-lsp", "--no-pty", "--no-extensions",
                "-e", str(EXTENSION_PATH), "--offline", "--model", args.omp_model, "--thinking", args.omp_thinking,
            ],
            {
                **base_env,
                "PI_CODING_AGENT_DIR": str(agent_dir),
                "AGY_DIRECT_ENDPOINT": "{cloud}",
                "AGY_DIRECT_AICODE_ENDPOINT": "{aicode}",
                "AGY_DIRECT_TOKEN": "test-token",
            },
            workspace,
            args.timeout,
        )
    if agy is None or ours is None:
        return 2
    if args.dump:
        args.dump.mkdir(parents=True, exist_ok=True)
        (args.dump / "agy.json").write_text(json.dumps(redact(agy), indent=2), encoding="utf8")
        (args.dump / "omp.json").write_text(json.dumps(redact(ours), indent=2), encoding="utf8")

    differences = 0
    print("== Wire parity (must match) ==")
    agy_summary, our_summary = summarize(agy), summarize(ours)
    for key in agy_summary:
        # Compared as text: dicts are equal in any key order, but the wire is not.
        agy_text, our_text = json.dumps(agy_summary[key]), json.dumps(our_summary[key])
        if agy_text == our_text:
            print(f"[SAME] {key}: {agy_text}")
        else:
            differences += 1
            print(f"[DIFF] {key}\n    agy: {agy_text}\n    omp: {our_text}")

    print("\n== Known content gaps (reported, not failing) ==")
    agy_gaps, our_gaps = known_gaps(agy), known_gaps(ours)
    for key in agy_gaps:
        marker = "SAME" if agy_gaps[key] == our_gaps[key] else "KNOWN"
        print(f"[{marker}] {key}\n    agy: {json.dumps(agy_gaps[key])}\n    omp: {json.dumps(our_gaps[key])}")

    print(f"\n{differences} wire difference(s).")
    return 1 if differences else 0


if __name__ == "__main__":
    sys.exit(main())
